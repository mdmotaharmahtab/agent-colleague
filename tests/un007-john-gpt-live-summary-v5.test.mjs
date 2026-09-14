import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { parseProviderWav } from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import {
  appendAcceptedRequest,
  buildEndInstruction,
  buildLiveStart,
  parseV5Fixture,
  sha256Json,
  validateLiveRequestOutput,
} from "../tools/meeting-eval/generate-un007-john-gpt-live-summary-v5.mjs";

const fixture = parseV5Fixture(
  await readFile(
    new URL("../tools/meeting-eval/fixtures/un007-john-gpt-live-summary-v5.json", import.meta.url),
    "utf8",
  ),
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

describe("UN-007 GPT-Live John request V5", () => {
  it("binds the unchanged licensed AMI source", async () => {
    assert.equal(fixture.realHumanSource.license, "CC BY 4.0");
    for (const record of [
      fixture.realHumanSource.audio,
      fixture.realHumanSource.manifest,
      fixture.realHumanSource.reference,
      fixture.realHumanSource.turns,
      fixture.realHumanSource.speakers,
    ]) {
      const bytes = await readFile(new URL(`../${record.path}`, import.meta.url));
      assert.equal(bytes.length, record.byteLength);
      assert.equal(sha256(bytes), record.sha256);
    }
  });

  it("uses the official GPT-Live client-delegation session contract", () => {
    const start = buildLiveStart(fixture);
    assert.equal(start.type, "session.start");
    assert.equal(start.session.model, "gpt-live-1");
    assert.deepEqual(start.session.audio.format, { type: "audio/pcm", rate: 24000 });
    assert.equal(start.session.audio.output.voice, "marin");
    assert.deepEqual(start.session.delegation, { type: "client" });
    assert.match(start.session.instructions, /Stay completely silent/);
    assert.match(sha256Json(start), /^[a-f0-9]{64}$/);
    const end = buildEndInstruction(fixture);
    assert.deepEqual(end, {
      type: "session.instructions.append",
      event_id: "un007_v5_meeting_body_ended",
      delegation_id: null,
      content: "The meeting body has ended. Ask the single brief John-directed question now.",
    });
  });

  it("admits one concise topical John request only after the body", () => {
    const accepted = validateLiveRequestOutput({
      transcript:
        "John, could you capture where we landed on keeping the menu simple and including a large-print option?",
      firstOutputAtMs: 61000,
      bodyCompletedAtMs: 60020,
    });
    assert.equal(accepted.accepted, true);
    assert.deepEqual(accepted.issues, []);
  });

  it("rejects early, missing, answer-like, and multi-request speech", () => {
    assert.match(
      validateLiveRequestOutput({
        transcript:
          "John, could you capture where we landed on the simple menu and large-print option?",
        firstOutputAtMs: 59000,
        bodyCompletedAtMs: 60000,
      }).issues.join(","),
      /spoke_before_meeting_body_ended/,
    );
    assert.match(
      validateLiveRequestOutput({
        transcript: "Could someone note the menu and large-print option?",
        firstOutputAtMs: 61000,
        bodyCompletedAtMs: 60000,
      }).issues.join(","),
      /john_missing_or_repeated/,
    );
    assert.match(
      validateLiveRequestOutput({
        transcript:
          "John, we decided the menu stays simple and the large-print option is included, right?",
        firstOutputAtMs: 61000,
        bodyCompletedAtMs: 60000,
      }).issues.join(","),
      /added_summary_or_answer/,
    );
    assert.match(
      validateLiveRequestOutput({
        transcript:
          "John, can you note the simple menu? Could you also capture the large-print option?",
        firstOutputAtMs: 61000,
        bodyCompletedAtMs: 60000,
      }).issues.join(","),
      /not_exactly_one_question|more_than_one_concise_request/,
    );
  });

  it("preserves the source PCM exactly when an accepted request is appended", () => {
    const source = Int16Array.from([1, -2, 3, -4]);
    const request = Int16Array.from([8, -9]);
    const appended = appendAcceptedRequest({
      sourceSamples: source,
      requestSamples: request,
      gapMs: 1,
      tailMs: 1,
    });
    assert.deepEqual([...appended.samples.slice(0, source.length)], [...source]);
    assert.equal(appended.requestStartMs, 1.25);
    assert.deepEqual(
      [...appended.samples.slice(source.length, appended.requestStartMs * 16)],
      new Array(16).fill(0),
    );
    assert.deepEqual(
      [...appended.samples.slice(appended.requestStartMs * 16, appended.requestStartMs * 16 + 2)],
      [...request],
    );
  });

  it("keeps exactly one application-owned summary expectation", () => {
    assert.equal(fixture.expected.calls.length, 1);
    assert.equal(fixture.expected.calls[0].name, "create_meeting_summary");
    assert.equal(
      fixture.expected.calls[0].arguments.request_id,
      fixture.expected.calls[0].applicationRequestId,
    );
    assert.equal(fixture.applicationOwnership.providerReceivesRequestIds, false);
  });

  it("binds the rejected one-session output without creating a derivative or QA call", async () => {
    assert.equal(fixture.sourceAudio.status, "gpt_live_request_rejected_before_derivative");
    assert.equal(fixture.sourceAudio.created, false);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.sessionCount, 1);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.retries, 0);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.usage.seconds, 63);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.semanticAccepted, false);
    assert.ok(
      fixture.sourceAudio.gptLiveAttempt.semanticIssues.includes("spoke_before_meeting_body_ended"),
    );
    assert.ok(
      fixture.sourceAudio.gptLiveAttempt.firstOutputAfterInputStartMs <
        fixture.sourceAudio.gptLiveAttempt.bodyCompletedAfterInputStartMs,
    );
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 0);
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retryPermitted, false);

    const [resultBytes, eventBytes, outputBytes] = await Promise.all([
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-summary-v5/gpt-live-result.json",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-summary-v5/gpt-live-events.jsonl",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-summary-v5/gpt-live-output.wav",
          import.meta.url,
        ),
      ),
    ]);
    assert.equal(sha256(resultBytes), fixture.sourceAudio.gptLiveAttempt.resultSha256);
    assert.equal(sha256(eventBytes), fixture.sourceAudio.gptLiveAttempt.rawEventsSha256);
    assert.equal(sha256(outputBytes), fixture.sourceAudio.gptLiveAttempt.outputAudio.sha256);
    const output = parseProviderWav(outputBytes);
    assert.equal(output.durationMs, 62600);
    assert.equal(output.sampleRate, 24000);
    const result = JSON.parse(resultBytes.toString("utf8"));
    assert.equal(result.output.transcript, fixture.sourceAudio.gptLiveAttempt.outputTranscript);
    assert.equal(result.cleanup.protocolClosed, true);
    assert.equal(result.rawEvents.persistedBeforeParsing, true);
  });
});
