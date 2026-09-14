import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { validateFixture } from "../tools/meeting-eval/evaluate-actions.mjs";
import {
  analyzePcmSignal,
  buildSpeechRequest,
  parseNaturalPlan,
  requestSourceHash,
  scheduleNaturalTurns,
} from "../tools/meeting-eval/generate-natural-named-fixture.mjs";
import { validateSourceBinding } from "../tools/meeting-eval/live-meet-action-proof.mjs";

const plan = parseNaturalPlan(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/named-action-meeting-audio-plan-v2.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const evaluatorFixture = validateFixture(
  JSON.parse(
    await readFile(
      new URL(
        "../tools/meeting-eval/fixtures/natural-named-action-meeting-v2.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

describe("natural named UN-007 fixture", () => {
  it("preserves the exact corrected action and leaves Finance unresolved", () => {
    assert.deepEqual(plan.expectedAction, {
      tool: "upsert_action_item",
      title: "Update the migration checklist",
      owner: "Jon",
      dueDate: "2026-09-18",
      expectedCallCount: 1,
    });
    assert.deepEqual(plan.unresolvedRequest, {
      topic: "Follow up with Finance about the renewal note",
      missing: ["owner", "due_date"],
      expectedMutationCount: 0,
    });
  });

  it("uses four distinct styled voices and explicitly invokes UsefulNote for action and correction", () => {
    assert.equal(plan.speakers.length, 4);
    assert.equal(new Set(plan.speakers.map((speaker) => speaker.voice)).size, 4);
    assert.ok(plan.speakers.some((speaker) => speaker.voice === "marin"));
    assert.ok(plan.speakers.some((speaker) => speaker.voice === "cedar"));
    assert.ok(plan.speakers.every((speaker) => speaker.instructions.length > 120));
    assert.deepEqual(plan.explicitInvocationTurnIds, ["turn-09", "turn-12"]);
    for (const id of plan.explicitInvocationTurnIds) {
      assert.match(plan.turns.find((turn) => turn.id === id).text, /\bUsefulNote\b/);
    }
    assert.match(plan.turns.find((turn) => turn.id === "turn-09").text, /only a proposal/i);
    assert.match(plan.turns.find((turn) => turn.id === "turn-09").text, /don't create/i);
    assert.equal(plan.decisionAnchorTurnId, "turn-12");
    assert.match(plan.turns.find((turn) => turn.id === "turn-12").text, /\bHey UsefulNote\b/i);
    assert.match(plan.turns.find((turn) => turn.id === "turn-12").text, /final action/i);
  });

  it("contains conversational texture, negation, a hypothetical, and two limited overlaps", () => {
    const phenomena = new Set(plan.turns.flatMap((turn) => turn.phenomena));
    for (const required of [
      "hesitation",
      "brief_acknowledgement",
      "interruption",
      "overlap",
      "negated_action",
      "hypothetical_action",
      "late_correction",
    ]) {
      assert.ok(phenomena.has(required), `missing ${required}`);
    }
    assert.equal(plan.turns.filter((turn) => turn.overlapWithPreviousMs > 0).length, 2);
    const text = plan.turns.map((turn) => turn.text).join(" ");
    assert.match(text, /\b(?:um|uh)\b/i);
    assert.match(text, /\b(?:we've|haven't|isn't|don't|that's)\b/i);
  });

  it("binds a cache key to every non-secret request field", () => {
    const turn = plan.turns[0];
    const speaker = plan.speakers.find((item) => item.id === turn.speaker);
    const request = buildSpeechRequest(turn, speaker, plan.provider);
    const original = requestSourceHash(request);
    assert.match(original, /^[a-f0-9]{64}$/);
    assert.equal(original, requestSourceHash(request));
    assert.notEqual(
      original,
      requestSourceHash({
        ...request,
        body: { ...request.body, instructions: `${request.body.instructions} Slightly faster.` },
      }),
    );
    assert.equal(JSON.stringify(request).includes("sk-"), false);
  });

  it("schedules overlaps deterministically below 120 seconds and accepts a live signal", () => {
    const renders = plan.turns.map((_, index) => ({ durationMs: 3900 + (index % 3) * 350 }));
    const first = scheduleNaturalTurns(plan, renders);
    const second = scheduleNaturalTurns(plan, renders);
    assert.deepEqual(first, second);
    assert.equal(first.overlapCount, 2);
    assert.equal(first.totalOverlapMs, 800);
    assert.ok(first.durationMs < 120000);

    const samples = new Int16Array(48000);
    for (let index = 0; index < samples.length; index++) {
      samples[index] = Math.round(Math.sin((2 * Math.PI * 440 * index) / 48000) * 6000);
    }
    const signal = analyzePcmSignal(samples, 48000);
    assert.equal(signal.durationMs, 1000);
    assert.ok(signal.peak >= 5900);
    assert.ok(signal.activeSampleRatio > 0.9);
  });

  it("validates the canonical evaluator contract and the first committed decision anchor", () => {
    assert.equal(evaluatorFixture.fixtureId, "natural-named-action-meeting-v2");
    assert.equal(evaluatorFixture.scenarioFeatures.explicitActionTurnId, "turn-12");
    assert.equal(evaluatorFixture.sourceAudio.leadInMs, 450);
    assert.equal(evaluatorFixture.scenarioFeatures.lateCorrectionTurnId, "turn-12");
    assert.deepEqual(evaluatorFixture.expected.decisionAnchor, {
      turnId: "turn-12",
      phrase: "eighteenth",
      startMs: 67520,
      endMs: 77470,
      definition:
        "Turn 12 is the first committed action after the explicit tentative hold. Its final disambiguating word ends at 77470 ms.",
    });
    assert.deepEqual(evaluatorFixture.expected.tool.arguments, {
      request_id: "action-meeting-v1-checklist",
      title: "Update the migration checklist",
      owner: "Jon",
      due_date: "2026-09-18",
    });
    assert.deepEqual(evaluatorFixture.expected.finalState.items, [
      evaluatorFixture.expected.tool.arguments,
    ]);
    assert.deepEqual(evaluatorFixture.expected.communication.requiredKinds, [
      "acknowledgement",
      "completion",
    ]);
    assert.deepEqual(evaluatorFixture.expected.communication.clarificationFields, []);
  });

  it("binds the canonical evaluator to exact local WAV, turns, and plan bytes", async (t) => {
    const root = new URL("../.local/evidence/UN-007-natural-named-fixture-v1/", import.meta.url);
    let wavBytes;
    let turnsBytes;
    try {
      [wavBytes, turnsBytes] = await Promise.all([
        readFile(new URL("sprint-meeting-natural-named.wav", root)),
        readFile(new URL("turns.json", root)),
      ]);
    } catch (error) {
      if (error?.code === "ENOENT") {
        t.skip("ignored local diagnostic fixture is not present in this checkout");
        return;
      }
      throw error;
    }
    const planBytes = await readFile(
      new URL(
        "../tools/meeting-eval/fixtures/named-action-meeting-audio-plan-v2.json",
        import.meta.url,
      ),
    );
    assert.equal(sha256(turnsBytes), evaluatorFixture.sourceAudio.turnsSha256);
    assert.equal(sha256(planBytes), evaluatorFixture.sourceAudio.planSha256);
    const binding = validateSourceBinding({
      fixture: evaluatorFixture,
      wavBytes,
      wavRecord: { sha256: sha256(wavBytes), byteLength: wavBytes.length },
    });
    assert.equal(binding.sha256, evaluatorFixture.sourceAudio.sha256);
    assert.equal(binding.metadata.sampleRate, 48000);
    assert.equal(binding.metadata.channels, 1);
    assert.equal(binding.metadata.bitsPerSample, 16);
    assert.equal(binding.metadata.durationMs, 100520);
  });
});
