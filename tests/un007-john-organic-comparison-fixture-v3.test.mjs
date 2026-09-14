import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  buildClipRequest,
  createRoomTone,
  parseJohnOrganicV3,
  scheduleClipTurns,
  sha256Json,
} from "../tools/meeting-eval/generate-un007-john-organic-comparison-v3.mjs";

const fixture = parseJohnOrganicV3(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/un007-john-organic-comparison-v3.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

describe("UN-007 organic John-alias comparison v3", () => {
  it("uses two human speakers and one silent John alias", () => {
    assert.deepEqual(
      fixture.participants.filter((item) => item.audible).map((item) => item.name),
      ["Maya", "Priya"],
    );
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.audibleSpeaker, false);
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join("\n");
    assert.equal((dialogue.match(/\bJohn\b/g) || []).length, 1);
    assert.doesNotMatch(dialogue, /\bUsefulNote\b|\bJ(?:o)n\b/i);
  });

  it("sounds like ordinary discussion rather than an output-schema benchmark", () => {
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join("\n");
    assert.match(dialogue, /^\.\.\.if the release note/);
    assert.match(dialogue, /John, can you put Priya down/);
    assert.doesNotMatch(dialogue, /\bdo not\b|\bdon't\b|\bignore\b|\bsummary\b|\brecap\b/i);
    assert.doesNotMatch(dialogue, /owner|due date|decision|unresolved/i);
  });

  it("plans varied pauses and exactly one physical overlap", () => {
    const turns = fixture.renderPlan.turns;
    const gaps = turns
      .slice(1)
      .filter((turn) => !turn.overlapWithPreviousMs)
      .map((turn) => turn.gapBeforeMs);
    assert.ok(gaps.every((gap) => gap >= 600 && gap <= 1500));
    assert.ok(new Set(gaps).size >= 8);
    assert.equal(turns.filter((turn) => turn.overlapWithPreviousMs > 0).length, 1);
    assert.equal(turns[7].overlapWithPreviousMs, 420);
    const clips = turns.map((_, index) => ({ samples: new Int16Array(48000 + index * 1200) }));
    const schedule = scheduleClipTurns(fixture.renderPlan, clips);
    assert.equal(schedule.turns[7].startMs, schedule.turns[6].endMs - 420);
    assert.ok(schedule.turns[7].startMs < schedule.turns[6].endMs);
    assert.ok(schedule.durationMs > 40000);
  });

  it("keeps exactly one application-owned action with the later Friday correction", () => {
    assert.deepEqual(fixture.expected.calls, [
      {
        name: "upsert_action_item",
        applicationRequestId: "un007-john-organic-v3-action",
        arguments: {
          request_id: "un007-john-organic-v3-action",
          title: "Send the rollout note",
          owner: "Priya",
          due_date: "2026-09-18",
        },
      },
    ]);
    assert.equal(fixture.expected.superseded.due_date, "2026-09-17");
    assert.equal(fixture.applicationOwnership.providerReceivesRequestIds, false);
  });

  it("binds the single rejected clip mix and keeps it ineligible", async () => {
    assert.equal(fixture.sourceAudio.status, "rendered_rejected_by_perceptual_listening_qa");
    assert.equal(
      fixture.sourceAudio.sha256,
      "b7d372fb5092f1c5b0d408ce4024e714067d855ee3c68197b0c481a912d1c8f6",
    );
    assert.equal(fixture.sourceAudio.durationMs, 82580);
    assert.equal(fixture.sourceAudio.durationInTargetWindow, false);
    assert.equal(fixture.sourceAudio.ttsCallCount, 15);
    assert.equal(fixture.sourceAudio.ttsRetries, 0);
    assert.equal(fixture.sourceAudio.physicalOverlap.durationMs, 420);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.acceptableAsRealOfficeMeeting, false);
    assert.equal(fixture.sourceAudio.listeningQa.scores.overallRealism, 4);
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retriesPermitted, false);

    const wav = await readFile(
      new URL(
        "../.local/evidence/UN-007-john-organic-comparison-v3/john-organic-comparison-v3.wav",
        import.meta.url,
      ),
    );
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(wav).digest("hex"), fixture.sourceAudio.sha256);
    assert.equal(wav.length, fixture.sourceAudio.byteLength);
  });

  it("builds one non-secret OpenAI WAV request per turn", () => {
    const voiceBySpeaker = new Map(fixture.renderPlan.voices.map((item) => [item.speaker, item]));
    const requests = fixture.renderPlan.turns.map((turn) =>
      buildClipRequest(turn, voiceBySpeaker.get(turn.speaker), fixture.renderPlan),
    );
    assert.equal(requests.length, fixture.renderPlan.turns.length);
    assert.ok(requests.every((request) => request.model === "gpt-4o-mini-tts-2025-12-15"));
    assert.ok(requests.every((request) => request.response_format === "wav"));
    assert.deepEqual(
      new Set(requests.map((request) => request.voice)),
      new Set(["marin", "coral"]),
    );
    assert.ok(requests.every((request) => /^[a-f0-9]{64}$/.test(sha256Json(request))));
    assert.doesNotMatch(JSON.stringify(requests), /authorization|Bearer|sk-/i);
  });

  it("creates deterministic low-level non-silent room tone", () => {
    const first = createRoomTone(4800, 37007);
    const second = createRoomTone(4800, 37007);
    assert.deepEqual(first, second);
    assert.ok(first.some((sample) => sample !== 0));
    assert.ok(Math.max(...first.map((sample) => Math.abs(sample))) < 100);
  });
});
