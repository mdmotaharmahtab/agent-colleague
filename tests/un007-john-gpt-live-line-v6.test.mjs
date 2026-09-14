import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  appendLine,
  buildLiveStart,
  parseV6Fixture,
  processRemoteLine,
  validateGeneratedQuestion,
} from "../tools/meeting-eval/generate-un007-john-gpt-live-line-v6.mjs";

const fixture = parseV6Fixture(
  await readFile(
    new URL("../tools/meeting-eval/fixtures/un007-john-gpt-live-line-v6.json", import.meta.url),
    "utf8",
  ),
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

describe("UN-007 GPT-Live contextual line V6", () => {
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

  it("starts one client-delegated Live session with no input audio", () => {
    const start = buildLiveStart(fixture);
    assert.equal(start.type, "session.start");
    assert.equal(start.session.model, "gpt-live-1");
    assert.deepEqual(start.session.delegation, { type: "client" });
    assert.deepEqual(start.session.audio.format, { type: "audio/pcm", rate: 24000 });
    assert.equal(fixture.gptLiveGeneration.inputAudio, false);
    assert.equal(fixture.gptLiveGeneration.turnLimitMs, 12000);
    assert.doesNotMatch(JSON.stringify(start), /authorization|Bearer|sk-/i);
  });

  it("admits exactly one casual topical John question", () => {
    const result = validateGeneratedQuestion(
      "Um, John, could you capture where we landed on the simple menu and the large-print idea?",
    );
    assert.equal(result.accepted, true);
    assert.deepEqual(result.issues, []);
  });

  it("rejects missing context, answers, extra speech, and implementation language", () => {
    assert.match(
      validateGeneratedQuestion("John, could you jot that down?").issues.join(","),
      /menu_topic_missing|large_print_topic_missing/,
    );
    assert.match(
      validateGeneratedQuestion(
        "John, we decided the menu stays simple and large-print is included, right?",
      ).issues.join(","),
      /added_answer_or_summary/,
    );
    assert.match(
      validateGeneratedQuestion(
        "John, could you note the menu? Great. Could you also note the large-print idea?",
      ).issues.join(","),
      /not_exactly_one_question|extra_spoken_content/,
    );
    assert.match(
      validateGeneratedQuestion(
        "John, can you test the GPT model and note the menu and large-print idea?",
      ).issues.join(","),
      /implementation_language_spoken/,
    );
  });

  it("lightly and deterministically processes a remote line", () => {
    const source = new Int16Array(32000);
    const output = new Int16Array(48000);
    for (let index = 0; index < source.length; index++) {
      source[index] = Math.round(Math.sin((2 * Math.PI * 220 * index) / 16000) * 6000);
    }
    for (let index = 0; index < output.length; index++) {
      output[index] = Math.round(Math.sin((2 * Math.PI * 300 * index) / 24000) * 7000);
    }
    const first = processRemoteLine(source, output);
    const second = processRemoteLine(source, output);
    assert.deepEqual(first.samples, second.samples);
    assert.ok(first.gain >= 0.5 && first.gain <= 1.35);
    assert.match(first.filter, /six-percent/);
  });

  it("appends without altering the real-human PCM prefix", () => {
    const source = Int16Array.from([1, -2, 3, -4]);
    const line = Int16Array.from([7, -8]);
    const appended = appendLine({ sourceSamples: source, lineSamples: line, gapMs: 1, tailMs: 1 });
    assert.deepEqual([...appended.samples.slice(0, source.length)], [...source]);
    assert.equal(appended.lineStartMs, 1.25);
    assert.deepEqual([...appended.samples.slice(4, 20)], new Array(16).fill(0));
    assert.deepEqual([...appended.samples.slice(20, 22)], [...line]);
  });

  it("keeps one application-owned summary expectation", () => {
    assert.equal(fixture.expected.calls.length, 1);
    assert.equal(fixture.expected.calls[0].name, "create_meeting_summary");
    assert.equal(
      fixture.expected.calls[0].arguments.request_id,
      fixture.expected.calls[0].applicationRequestId,
    );
    assert.equal(fixture.applicationOwnership.providerReceivesRequestIds, false);
  });

  it("binds the one clean no-output session without claiming a derivative or QA", async () => {
    assert.equal(fixture.sourceAudio.status, "gpt_live_no_output_before_derivative");
    assert.equal(fixture.sourceAudio.created, false);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.sessionCount, 1);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.retries, 0);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.inputAudioSent, false);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.outputPcmByteLength, 0);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.transcript, "");
    assert.equal(fixture.sourceAudio.gptLiveAttempt.usage.seconds, 0);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.cleanup.sessionClosedReceived, true);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.cleanup.physicalCloseObserved, true);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 0);
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retryPermitted, false);

    const [resultBytes, eventBytes] = await Promise.all([
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-line-v6/gpt-live-result.json",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-line-v6/gpt-live-events.jsonl",
          import.meta.url,
        ),
      ),
    ]);
    assert.equal(sha256(resultBytes), fixture.sourceAudio.gptLiveAttempt.resultSha256);
    assert.equal(sha256(eventBytes), fixture.sourceAudio.gptLiveAttempt.rawEventsSha256);
    const result = JSON.parse(resultBytes.toString("utf8"));
    assert.equal(result.status, "rejected_no_retry");
    assert.equal(result.outputPcmByteLength, 0);
    assert.equal(result.eventTypes["session.started"], 1);
    assert.equal(result.eventTypes["session.closed"], 1);
    assert.equal(result.cleanup.protocolClosed, true);
    assert.equal(result.cleanup.physicalCloseObserved, true);
  });
});
