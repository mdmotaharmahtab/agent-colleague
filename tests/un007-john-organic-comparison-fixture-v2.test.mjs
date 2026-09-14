import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  buildTtsPrompt,
  buildTtsRequest,
  sha256Json,
} from "../tools/meeting-eval/generate-un007-john-organic-comparison.mjs";
import { parseJohnOrganicV2 } from "../tools/meeting-eval/generate-un007-john-organic-comparison-v2.mjs";

const fixture = parseJohnOrganicV2(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/un007-john-organic-comparison-v2.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

describe("UN-007 organic John-alias comparison v2", () => {
  it("has only Maya and Priya speaking while John remains silent", () => {
    assert.deepEqual(
      fixture.participants.filter((item) => item.audible).map((item) => item.name),
      ["Maya", "Priya"],
    );
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.audibleSpeaker, false);
    assert.ok(fixture.renderPlan.turns.every((turn) => ["Maya", "Priya"].includes(turn.speaker)));
  });

  it("removes v1 benchmark wording and keeps both requests ordinary", () => {
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join("\n");
    assert.doesNotMatch(dialogue, /\bUsefulNote\b|\bdo not\b|\bdon't\b|\bignore\b/i);
    assert.doesNotMatch(dialogue, /\bJ(?:o)n\b/);
    assert.match(dialogue, /John, can you note that Priya will/i);
    assert.match(dialogue, /John, before we jump, can you put a quick recap in the chat\?/i);
    assert.doesNotMatch(dialogue, /recap.*(?:decision|action|unresolved|question)/i);
  });

  it("contains meeting texture without narrating ground-truth labels", () => {
    const turns = fixture.renderPlan.turns;
    const phenomena = turns.flatMap((turn) => turn.phenomena);
    for (const expected of [
      "meeting_already_in_progress",
      "hesitation",
      "backchannel",
      "false_start",
      "soft_interruption",
      "side_context",
      "implicit_tentative_idea",
    ]) {
      assert.ok(phenomena.includes(expected), `missing ${expected}`);
    }
    assert.equal(phenomena.filter((item) => item === "soft_interruption").length, 1);
    const lengths = turns.map((turn) => turn.text.split(/\s+/).length);
    assert.ok(Math.max(...lengths) >= 6 * Math.min(...lengths));
    assert.match(fixture.renderPlan.direction, /0\.6-1\.5 seconds/);
  });

  it("keeps the corrected action and recap ground truth outside spoken prose", () => {
    assert.deepEqual(fixture.expected.calls[0], {
      name: "upsert_action_item",
      applicationRequestId: "un007-john-organic-v2-action",
      arguments: {
        request_id: "un007-john-organic-v2-action",
        title: "Send the revised launch outline",
        owner: "Priya",
        due_date: "2026-09-17",
      },
    });
    assert.equal(fixture.expected.calls[1].name, "create_meeting_summary");
    assert.equal(fixture.expected.calls[1].applicationRequestId, "un007-john-organic-v2-summary");
    assert.equal(fixture.expected.calls[1].arguments.action_items.length, 1);
    assert.equal(fixture.applicationOwnership.providerReceivesRequestIds, false);
  });

  it("binds the one-shot rejected audio and keeps it ineligible", async () => {
    assert.equal(fixture.sourceAudio.status, "rendered_rejected_by_perceptual_listening_qa");
    assert.equal(
      fixture.sourceAudio.sha256,
      "2738ab93dbe5c9e247255dd1c4ca0710000fba820e7df3ab5f17d773c271defe",
    );
    assert.equal(fixture.sourceAudio.durationMs, 61040);
    assert.equal(fixture.sourceAudio.durationInTargetWindow, false);
    assert.equal(fixture.sourceAudio.ttsCallCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.acceptableAsRealOfficeMeeting, false);
    assert.equal(fixture.sourceAudio.listeningQa.scores.overallRealism, 6.5);
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retriesPermitted, false);
    assert.equal(sha256Json(buildTtsRequest(fixture)), fixture.sourceAudio.ttsRequestSha256);

    const wav = await readFile(
      new URL(
        "../.local/evidence/UN-007-john-organic-comparison-v2/john-organic-comparison-v2.wav",
        import.meta.url,
      ),
    );
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(wav).digest("hex"), fixture.sourceAudio.sha256);
    assert.equal(wav.length, fixture.sourceAudio.byteLength);
  });

  it("builds one two-speaker Gemini request with sparse expressive tags", () => {
    const request = buildTtsRequest(fixture);
    assert.deepEqual(request.generationConfig.responseModalities, ["AUDIO"]);
    assert.deepEqual(
      request.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs,
      [
        { speaker: "Maya", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
        { speaker: "Priya", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } },
      ],
    );
    const prompt = buildTtsPrompt(fixture);
    assert.match(prompt, /\[hesitates\]/);
    assert.match(prompt, /\[softly interrupting\]/);
    assert.equal((prompt.match(/\[/g) || []).length, 2);
    assert.match(sha256Json(request), /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(request), /x-goog-api-key|AIza/);
  });
});
