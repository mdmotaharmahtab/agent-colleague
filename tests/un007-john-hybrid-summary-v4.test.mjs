import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  encodePcm16MonoWav,
  parseProviderWav,
} from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import {
  appendHybridAudio,
  buildRequestSpeechBody,
  evaluateHybridQaOnce,
  parseHybridV4Fixture,
  QA_SCORE_DIMENSIONS,
  shapeRemoteRequest,
  sha256Json,
  validateQaAssessment,
} from "../tools/meeting-eval/generate-un007-john-hybrid-summary-v4.mjs";

const fixture = parseHybridV4Fixture(
  await readFile(
    new URL("../tools/meeting-eval/fixtures/un007-john-hybrid-summary-v4.json", import.meta.url),
    "utf8",
  ),
);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

describe("UN-007 John hybrid summary V4", () => {
  it("binds the licensed real-human AMI source and its annotations", async () => {
    assert.equal(fixture.realHumanSource.corpus, "AMI Meeting Corpus");
    assert.equal(fixture.realHumanSource.meeting, "ES2004a");
    assert.equal(fixture.realHumanSource.license, "CC BY 4.0");
    assert.deepEqual(fixture.realHumanSource.sourceIntervalSeconds, { start: 845, end: 905 });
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

  it("adds one ordinary remote request without exposing a test schema", () => {
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.audibleSpeaker, false);
    assert.equal(
      fixture.syntheticRequest.text,
      "Hey John, sorry—before we move on, could you give us a quick summary of where we landed?",
    );
    assert.doesNotMatch(
      fixture.syntheticRequest.text,
      /UsefulNote|action|decision|unresolved|field|owner|due date/i,
    );
    assert.equal(fixture.expected.calls.length, 1);
    assert.equal(fixture.expected.calls[0].name, "create_meeting_summary");
  });

  it("builds one non-secret short OpenAI speech request", () => {
    const body = buildRequestSpeechBody(fixture.syntheticRequest);
    assert.equal(body.model, "gpt-4o-mini-tts-2025-12-15");
    assert.equal(body.voice, "sage");
    assert.equal(body.response_format, "wav");
    assert.equal(body.input, fixture.syntheticRequest.text);
    assert.match(sha256Json(body), /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(body), /authorization|Bearer|sk-/i);
  });

  it("preserves the source PCM exactly before the appended request", () => {
    const source = Int16Array.from([1, -2, 3, -4, 5]);
    const request = Int16Array.from([40, -50, 60]);
    const appended = appendHybridAudio({
      sourceSamples: source,
      requestSamples: request,
      gapMs: 2,
      tailMs: 1,
      sampleRate: 1000,
    });
    assert.deepEqual([...appended.samples.slice(0, source.length)], [...source]);
    assert.deepEqual([...appended.samples.slice(source.length, source.length + 2)], [0, 0]);
    assert.deepEqual([...appended.samples.slice(appended.requestStartSample, -1)], [...request]);
    assert.equal(appended.requestStartMs, 7);
  });

  it("shapes the remote clip deterministically without mutating its inputs", () => {
    const source = new Int16Array(32000);
    const request = new Int16Array(32000);
    for (let index = 0; index < source.length; index++) {
      source[index] = Math.round(Math.sin((2 * Math.PI * 240 * index) / 16000) * 6000);
      request[index] =
        index < 2000 || index > 30000
          ? 0
          : Math.round(Math.sin((2 * Math.PI * 440 * index) / 16000) * 8000);
    }
    const before = request.slice();
    const first = shapeRemoteRequest(source, request);
    const second = shapeRemoteRequest(source, request);
    assert.deepEqual(first.samples, second.samples);
    assert.deepEqual(request, before);
    assert.ok(first.removedLeadingSamples > 0);
    assert.ok(first.removedTrailingSamples > 0);
    assert.ok(first.samples.length < request.length);
  });

  it("requires a high QA threshold and a plausible microphone transition", () => {
    const scores = Object.fromEntries(
      QA_SCORE_DIMENSIONS.map((dimension) => [
        dimension,
        { score: 8.5, description: `${dimension} is audibly strong` },
      ]),
    );
    const assessment = validateQaAssessment(
      {
        scores,
        boundaryAssessment: {
          realBodyEndMs: 59471,
          appendedRequestStartMs: 61593,
          perceivedAsDifferentRemoteParticipant: true,
          microphoneChangeFeelsPlausible: true,
          description: "A credible remote participant joins through a different microphone.",
        },
        timestampedExamples: [
          { timestampMs: 1000, observation: "Natural source discussion." },
          { timestampMs: 30000, observation: "Real overlap and backchannels." },
          { timestampMs: 61000, observation: "Plausible remote request." },
        ],
        criticalFailures: [],
        acceptableAsRealOfficeMeeting: true,
        verdictReason: "The complete hybrid sounds like one meeting.",
      },
      { durationMs: 68000, requestStartMs: 60850 },
    );
    assert.equal(assessment.thresholdPassed, true);
    assert.equal(assessment.accepted, true);
    assert.equal(assessment.boundaryAssessment.realBodyEndMs, 60000);
    assert.equal(assessment.boundaryAssessment.appendedRequestStartMs, 60850);
    assert.equal(
      assessment.boundaryAssessment.metadataSource,
      "application_owned_hash_bound_splice",
    );
    scores.overallRealism.score = 7.9;
    const rejected = validateQaAssessment(
      {
        scores,
        boundaryAssessment: assessment.boundaryAssessment,
        timestampedExamples: assessment.timestampedExamples,
        criticalFailures: [],
        acceptableAsRealOfficeMeeting: true,
        verdictReason: "Not high enough.",
      },
      { durationMs: 68000, requestStartMs: 60850 },
    );
    assert.equal(rejected.accepted, false);
  });

  it("persists a redacted raw response before semantic validation can fail", async () => {
    const audioBytes = encodePcm16MonoWav(16000, new Int16Array(16000));
    const secret = "test-gemini-secret-value";
    let persisted = null;
    await assert.rejects(
      evaluateHybridQaOnce({
        audioBytes,
        requestStartMs: 60850,
        apiKey: secret,
        persistRawResponse: async (raw) => {
          persisted = raw;
          return { path: "private/raw.json", sha256: "0".repeat(64) };
        },
        fetchImpl: async () => ({
          ok: true,
          async json() {
            return {
              secret,
              candidates: [
                {
                  finishReason: "STOP",
                  content: { parts: [{ text: JSON.stringify({ malformed: true }) }] },
                },
              ],
            };
          },
        }),
      }),
      /QA assessment is invalid/,
    );
    assert.ok(persisted);
    assert.equal(persisted.secret, "[REDACTED]");
    assert.match(persisted.candidates[0].content.parts[0].text, /malformed/);
  });

  it("confirms the bound source WAV is 60 seconds of mono PCM16", async () => {
    const bytes = await readFile(
      new URL(`../${fixture.realHumanSource.audio.path}`, import.meta.url),
    );
    const wav = parseProviderWav(bytes);
    assert.equal(wav.sampleRate, 16000);
    assert.equal(wav.channels, 1);
    assert.equal(wav.bitsPerSample, 16);
    assert.equal(wav.durationMs, 60000);
  });

  it("binds the in-range hybrid and the valid replacement rejection", async () => {
    assert.equal(fixture.sourceAudio.status, "rendered_rejected_by_perceptual_listening_qa");
    assert.equal(
      fixture.sourceAudio.sha256,
      "4fc422f2fffcc8b1eee7a80c6c7b00ff5ef16a59eee5214bf3c928879dbfb30c",
    );
    assert.equal(fixture.sourceAudio.durationMs, 66808.5625);
    assert.equal(fixture.sourceAudio.durationInTargetWindow, true);
    assert.equal(fixture.sourceAudio.realHumanPcmPrefixExact, true);
    assert.equal(fixture.sourceAudio.tts.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 2);
    assert.equal(fixture.sourceAudio.listeningQa.inputAudioSha256, fixture.sourceAudio.sha256);
    assert.equal(fixture.sourceAudio.listeningQa.rawResponsePersisted, true);
    assert.equal(fixture.sourceAudio.listeningQa.evidenceValidationStatus, "passed");
    assert.equal(fixture.sourceAudio.listeningQa.accepted, false);
    assert.equal(fixture.sourceAudio.listeningQa.scores.sourceBodyRealism, 9.5);
    assert.equal(fixture.sourceAudio.listeningQa.scores.overallRealism, 5.5);
    assert.equal(fixture.sourceAudio.listeningQa.audioVerdict, "rejected");
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.retryPermitted, false);

    const derivativeBytes = await readFile(
      new URL(
        "../.local/evidence/UN-007-john-hybrid-summary-v4/john-hybrid-summary-v4.wav",
        import.meta.url,
      ),
    );
    const sourceBytes = await readFile(
      new URL(
        "../.local/evidence/UN-004-ami-conversation/conversation-845-905.wav",
        import.meta.url,
      ),
    );
    const derivative = parseProviderWav(derivativeBytes);
    const source = parseProviderWav(sourceBytes);
    assert.equal(sha256(derivativeBytes), fixture.sourceAudio.sha256);
    assert.equal(derivative.durationMs, fixture.sourceAudio.durationMs);
    assert.equal(derivative.samples.length > source.samples.length, true);
    for (let index = 0; index < source.samples.length; index++) {
      assert.equal(derivative.samples[index], source.samples[index]);
    }

    const [qaRecordBytes, rawResponseBytes] = await Promise.all([
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-hybrid-summary-v4/listening-qa-attempt-2.json",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-hybrid-summary-v4/listening-qa-attempt-2-raw.json",
          import.meta.url,
        ),
      ),
    ]);
    assert.equal(sha256(qaRecordBytes), fixture.sourceAudio.listeningQa.recordSha256);
    assert.equal(sha256(rawResponseBytes), fixture.sourceAudio.listeningQa.rawResponseSha256);
    const qaRecord = JSON.parse(qaRecordBytes.toString("utf8"));
    assert.equal(qaRecord.audio.sha256, fixture.sourceAudio.sha256);
    assert.equal(qaRecord.cumulativeCalls.listeningQa, 2);
    assert.equal(qaRecord.assessment.boundaryAssessment.realBodyEndMs, 60000);
    assert.equal(qaRecord.assessment.boundaryAssessment.appendedRequestStartMs, 60850);
    assert.equal(qaRecord.assessment.accepted, false);
    assert.equal(qaRecord.audioVerdict, "rejected");
  });
});
