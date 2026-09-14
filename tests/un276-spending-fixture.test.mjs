import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  OUTPUT_FILES,
  OUTPUT_ROOT,
  PLAN_PATH,
  parseUn276SpendingPlan,
  scheduleUn276Turns,
} from "../tools/meeting-eval/generate-un276-spending-fixture.mjs";
import { parseProviderWav } from "../tools/meeting-eval/generate-sprint-fixture.mjs";

const planBytes = await readFile(PLAN_PATH);
const plan = parseUn276SpendingPlan(planBytes.toString("utf8"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

describe("UN-276 offline SAPI spending fixture plan", () => {
  it("binds three installed OneCore voices and stays diagnostic-only", () => {
    assert.equal(plan.evidenceClass, "local_sapi_diagnostic_only");
    assert.equal(plan.renderer.networkAllowed, false);
    assert.equal(plan.renderer.playbackAllowed, false);
    assert.deepEqual(
      plan.speakers.map((speaker) => speaker.voiceDisplayName),
      ["Microsoft Catherine", "Microsoft Mark", "Microsoft Heera"],
    );
    assert.equal(new Set(plan.speakers.map((speaker) => speaker.voiceId)).size, 3);
    assert.ok(
      plan.speakers.every((speaker) => speaker.voiceId.includes("Speech_OneCore\\Voices\\Tokens")),
    );
    assert.match(plan.disclosure, /no external provider was called/i);
    assert.match(plan.acceptanceNote, /authenticated real Google Meet/i);
  });

  it("contains natural meeting texture and one bounded interruption", () => {
    const phenomena = new Set(plan.turns.flatMap((turn) => turn.phenomena));
    for (const required of [
      "natural_pause",
      "brief_backchannel",
      "polite_interruption",
      "overlap",
      "explicit_usefulnote_address",
      "project_search_request",
      "progressive_workbook_addition",
      "tentative_value",
      "negated_action",
      "late_correction",
      "share_request",
    ]) {
      assert.ok(phenomena.has(required), `missing ${required}`);
    }
    const overlaps = plan.turns.filter((turn) => turn.overlapWithPreviousMs > 0);
    assert.equal(overlaps.length, 1);
    assert.equal(overlaps[0].id, "turn-07");
    assert.equal(overlaps[0].overlapWithPreviousMs, 340);
    assert.match(plan.turns.map((turn) => turn.text).join(" "), /\bUsefulNote\b/);
  });

  it("freezes the exact search, progressive workbook updates, correction, and non-action", () => {
    assert.deepEqual(
      plan.expectedOrderedToolCalls.map((call) => call.name),
      [
        "search_project_files",
        "upsert_spending_model_component",
        "upsert_spending_model_component",
        "upsert_spending_model_component",
        "upsert_spending_model_component",
      ],
    );
    assert.deepEqual(plan.expectedOrderedToolCalls[0].arguments, {
      query: "latest spending model assumptions",
      scope: "current_project",
      max_results: 5,
    });
    const workbookCalls = plan.expectedOrderedToolCalls.slice(1);
    assert.ok(workbookCalls.every((call) => !Object.hasOwn(call.arguments, "finalize")));
    assert.deepEqual(
      workbookCalls.map((call) => [call.arguments.component, call.arguments.amount]),
      [
        ["Base platform", 120000],
        ["Usage services", 20],
        ["Implementation", 45000],
        ["Usage services", 18.5],
      ],
    );
    assert.equal(plan.expectedNonActions[0].topic, "Support");
    assert.equal(plan.expectedNonActions[0].expectedToolCallCount, 0);
    assert.equal(workbookCalls.filter((call) => call.arguments.component === "Support").length, 0);
    assert.equal(plan.expectedFinalRows.length, 3);
    assert.equal(
      plan.expectedFinalRows.some((row) => row.component === "Support"),
      false,
    );
    assert.equal(
      plan.expectedFinalRows.find((row) => row.component === "Usage services").amount,
      18.5,
    );
    assert.deepEqual(plan.expectedApplicationOutcome, {
      workbookFinalizedByApplication: true,
      verifiedArtifactSharedInMeetChat: true,
      finalRowCount: 3,
      supportRowCount: 0,
    });
  });

  it("schedules the same PCM inputs sample-exactly with the declared anchor order", () => {
    const renders = plan.turns.map((turn, index) => ({
      turnId: turn.id,
      samples: new Int16Array(48000 + (index % 3) * 12000),
    }));
    const first = scheduleUn276Turns(plan, renders);
    const second = scheduleUn276Turns(plan, renders);
    assert.deepEqual(first, second);
    assert.equal(first.sampleRate, 48000);
    assert.ok(first.durationMs < plan.audio.maxDurationMs);
    const overlapped = first.turns.find((turn) => turn.id === "turn-07");
    assert.equal(
      first.turns.find((turn) => turn.id === "turn-06").endSample - overlapped.startSample,
      Math.round((340 * first.sampleRate) / 1000),
    );
    assert.deepEqual(
      plan.decisionAnchors.map((anchor) => anchor.turnId),
      ["turn-03", "turn-05", "turn-06", "turn-08", "turn-10", "turn-15"],
    );
  });
});

describe("generated UN-276 SAPI artifact binding", () => {
  it("binds every artifact and exact non-silent PCM metadata to the manifest", async (t) => {
    let manifestBytes;
    try {
      manifestBytes = await readFile(join(OUTPUT_ROOT, OUTPUT_FILES.manifest));
    } catch (error) {
      if (error?.code === "ENOENT") {
        t.skip("private offline SAPI artifact is not present in this checkout");
        return;
      }
      throw error;
    }
    const manifest = JSON.parse(manifestBytes);
    assert.equal(manifest.fixtureId, plan.id);
    assert.equal(manifest.evidenceClass, "local_sapi_diagnostic_only");
    assert.equal(manifest.renderer.networkUsed, false);
    assert.equal(manifest.renderer.playbackUsed, false);
    assert.equal(manifest.plan.sha256, sha256(planBytes));
    assert.equal(manifest.plan.byteLength, planBytes.length);

    for (const record of manifest.files) {
      const bytes = await readFile(join(OUTPUT_ROOT, record.name));
      assert.equal(bytes.length, record.byteLength, `${record.name} byte length drifted`);
      assert.equal(sha256(bytes), record.sha256, `${record.name} SHA-256 drifted`);
    }

    const wavBytes = await readFile(join(OUTPUT_ROOT, OUTPUT_FILES.audio));
    const wav = parseProviderWav(wavBytes);
    assert.equal(wav.sha256, manifest.sourceWav.sha256);
    assert.equal(wav.byteLength, manifest.sourceWav.byteLength);
    assert.equal(wav.sampleRate, 48000);
    assert.equal(wav.channels, 1);
    assert.equal(wav.bitsPerSample, 16);
    assert.equal(wav.sampleCount, manifest.sourceWav.sampleCount);
    assert.equal(Math.round(wav.durationMs * 1000) / 1000, manifest.sourceWav.durationMs);
    let peak = 0;
    let active = 0;
    for (const sample of wav.samples) {
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
      if (magnitude > 64) active += 1;
    }
    assert.ok(peak > 1000, "mixed SAPI audio is unexpectedly quiet");
    assert.ok(active / wav.samples.length > 0.05, "mixed SAPI audio is mostly empty");

    const turns = JSON.parse(await readFile(join(OUTPUT_ROOT, OUTPUT_FILES.turns), "utf8"));
    assert.equal(turns.length, plan.turns.length);
    assert.equal(turns[0].startMs, plan.audio.leadInMs);
    const finalAnchor = manifest.conversation.decisionAnchors.at(-1);
    assert.equal(finalAnchor.id, "usage-final-correction-and-share");
    assert.equal(finalAnchor.endMs, turns.find((turn) => turn.id === "turn-15").endMs);
    assert.equal(manifest.conversation.overlaps.length, 1);

    const calls = JSON.parse(
      await readFile(join(OUTPUT_ROOT, OUTPUT_FILES.expectedToolCalls), "utf8"),
    );
    assert.deepEqual(calls.orderedCalls, plan.expectedOrderedToolCalls);
    assert.equal(calls.nonActions[0].expectedToolCallCount, 0);
    const rows = JSON.parse(await readFile(join(OUTPUT_ROOT, OUTPUT_FILES.finalRows), "utf8"));
    assert.deepEqual(rows.rows, plan.expectedFinalRows);
    assert.equal(
      rows.rows.some((row) => row.component === "Support"),
      false,
    );
  });
});
