import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  buildTtsPrompt,
  buildTtsRequest,
  parseJohnOrganicFixture,
  pcmBytesToSamples,
  renderTtsOnce,
  sha256Json,
  TTS_ENDPOINT,
  TTS_MODEL,
} from "../tools/meeting-eval/generate-un007-john-organic-comparison.mjs";

const fixture = parseJohnOrganicFixture(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/un007-john-organic-comparison-v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

describe("UN-007 John-alias organic comparison fixture", () => {
  it("keeps John silent and contains only natural Maya/Priya dialogue", () => {
    assert.deepEqual(
      fixture.participants.filter((participant) => participant.audible).map((item) => item.name),
      ["Maya", "Priya"],
    );
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.audibleSpeaker, false);
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join("\n");
    assert.doesNotMatch(dialogue, /\bUsefulNote\b/i);
    assert.match(dialogue, /\bJohn, could you\b/i);
    assert.match(dialogue, /\bHey John\b/i);
    assert.doesNotMatch(dialogue, /\bdo exactly\b|\bdon't do\b|\bground truth\b/i);
  });

  it("freezes an uneven meeting-in-progress script with one organic interruption", () => {
    const turns = fixture.renderPlan.turns;
    const lengths = turns.map((turn) => turn.text.split(/\s+/).length);
    assert.ok(Math.max(...lengths) >= 4 * Math.min(...lengths));
    assert.equal(turns.filter((turn) => turn.phenomena.includes("natural_interruption")).length, 1);
    assert.match(turns[0].text, /^\.\.\.okay, picking this back up/);
    assert.match(turns[4].text, /—$/);
    assert.match(turns[5].text, /^Sorry, one second/);
    assert.ok(turns.some((turn) => turn.phenomena.includes("backchannel")));
    assert.ok(turns.some((turn) => turn.phenomena.includes("implicit_tentative_idea")));
  });

  it("expects the corrected action first and the requested recap second", () => {
    assert.deepEqual(
      fixture.expected.calls.map((call) => [call.name, call.applicationRequestId]),
      [
        ["upsert_action_item", "un007-john-organic-v1-action"],
        ["create_meeting_summary", "un007-john-organic-v1-summary"],
      ],
    );
    assert.deepEqual(fixture.expected.calls[0].arguments, {
      request_id: "un007-john-organic-v1-action",
      title: "Update the launch checklist",
      owner: "Jon",
      due_date: "2026-09-17",
    });
    assert.deepEqual(fixture.expected.calls[1].arguments.action_items, [
      { title: "Update the launch checklist", owner: "Jon", due_date: "2026-09-17" },
    ]);
    assert.equal(fixture.applicationOwnership.requestIds, true);
    assert.equal(fixture.applicationOwnership.toolFinalization, true);
    assert.equal(fixture.applicationOwnership.providerReceivesRequestIds, false);
  });

  it("binds the single rejected render and never promotes it to comparison input", async () => {
    assert.equal(fixture.sourceAudio.status, "rendered_rejected_by_perceptual_listening_qa");
    assert.equal(
      fixture.sourceAudio.sha256,
      "da5439ea622508516cc964d9e5193f9e60c908838a6b9c9a423e65fbd26d756b",
    );
    assert.equal(fixture.sourceAudio.durationMs, 85560);
    assert.equal(fixture.sourceAudio.durationInTargetWindow, false);
    assert.equal(fixture.sourceAudio.ttsCallCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.acceptableAsRealOfficeMeeting, false);
    assert.equal(fixture.sourceAudio.listeningQa.scores.overallRealism, 4);
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retriesPermitted, false);

    const wav = await readFile(
      new URL(
        "../.local/evidence/UN-007-john-organic-comparison-v1/john-organic-comparison.wav",
        import.meta.url,
      ),
    );
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(wav).digest("hex"), fixture.sourceAudio.sha256);
    assert.equal(wav.length, fixture.sourceAudio.byteLength);
  });

  it("builds one current Gemini two-speaker AUDIO request without a John voice", () => {
    const request = buildTtsRequest(fixture);
    assert.deepEqual(request.generationConfig.responseModalities, ["AUDIO"]);
    assert.deepEqual(
      request.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs,
      [
        { speaker: "Maya", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
        { speaker: "Priya", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
      ],
    );
    assert.doesNotMatch(JSON.stringify(request), /x-goog-api-key|AIza/);
    assert.match(buildTtsPrompt(fixture), /one continuous 78-82 second recording/);
    assert.match(sha256Json(request), /^[a-f0-9]{64}$/);
  });

  it("makes exactly one TTS request and accepts bounded raw PCM16", async () => {
    const rawPcm = Buffer.alloc(4800);
    for (let offset = 0; offset < rawPcm.length; offset += 2) {
      rawPcm.writeInt16LE((offset % 200) - 100, offset);
    }
    const calls = [];
    const result = await renderTtsOnce({
      fixture,
      apiKey: "test-only-key",
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [
                {
                  finishReason: "STOP",
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: "audio/L16;codec=pcm;rate=24000",
                          data: rawPcm.toString("base64"),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          },
        };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, TTS_ENDPOINT);
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[0].options.headers["x-goog-api-key"], "test-only-key");
    assert.equal(JSON.parse(calls[0].options.body).generationConfig.responseModalities[0], "AUDIO");
    assert.equal(result.pcm.length, rawPcm.length);
    assert.equal(result.request.contents.length, 1);
    assert.equal(fixture.renderPlan.model, TTS_MODEL);
  });

  it("decodes little-endian PCM without sharing provider buffer state", () => {
    const bytes = Buffer.alloc(6);
    bytes.writeInt16LE(-32768, 0);
    bytes.writeInt16LE(0, 2);
    bytes.writeInt16LE(32767, 4);
    const samples = pcmBytesToSamples(bytes);
    assert.deepEqual([...samples], [-32768, 0, 32767]);
    bytes.writeInt16LE(7, 0);
    assert.equal(samples[0], -32768);
  });
});
