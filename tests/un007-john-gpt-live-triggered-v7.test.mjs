import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { parseProviderWav } from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import {
  buildLiveStart,
  extractHumanTrigger,
  interpretPersistedV7QaRaw,
  parseV7Fixture,
  validateV7NaturalRequest,
  validateV7QaAssessment,
  V7_QA_SCORE_DIMENSIONS,
} from "../tools/meeting-eval/generate-un007-john-gpt-live-triggered-v7.mjs";

const fixture = parseV7Fixture(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/un007-john-gpt-live-triggered-v7.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

describe("UN-007 human-triggered GPT-Live V7", () => {
  it("binds the licensed AMI body and annotated human trigger", async () => {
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
    const turns = JSON.parse(
      await readFile(new URL(`../${fixture.realHumanSource.turns.path}`, import.meta.url), "utf8"),
    );
    assert.deepEqual(
      turns.find((turn) => turn.id === "t03"),
      {
        id: "t03",
        speaker: "B",
        startMs: 17288,
        endMs: 17800,
        text: "Mm.",
      },
    );
    assert.equal(fixture.humanTrigger.license, "CC BY 4.0");
  });

  it("extracts the exact 512ms human backchannel", async () => {
    const sourceBytes = await readFile(
      new URL(`../${fixture.realHumanSource.audio.path}`, import.meta.url),
    );
    const source = parseProviderWav(sourceBytes);
    const trigger = extractHumanTrigger(source.samples, fixture.humanTrigger);
    assert.equal(trigger.samples.length, 8192);
    assert.equal(trigger.startSample, 276608);
    assert.equal(trigger.endSample, 284800);
    assert.ok(trigger.samples.some((sample) => sample !== 0));
  });

  it("uses one client-delegated session with the minimal trigger contract", () => {
    const start = buildLiveStart(fixture);
    assert.equal(start.type, "session.start");
    assert.equal(start.session.model, "gpt-live-1");
    assert.deepEqual(start.session.delegation, { type: "client" });
    assert.deepEqual(start.session.audio.format, { type: "audio/pcm", rate: 24000 });
    assert.equal(fixture.gptLiveGeneration.postTriggerSilenceMs, 700);
    assert.equal(fixture.gptLiveGeneration.turnLimitMs, 12000);
    assert.doesNotMatch(JSON.stringify(start), /authorization|Bearer|sk-/i);
  });

  it("admits the captured natural request without using punctuation as audio proof", () => {
    const captured = validateV7NaturalRequest(
      "Hey John, um, could you just jot down where we landed on the menu",
    );
    assert.equal(captured.accepted, true);
    assert.equal(captured.punctuationEstablishesCompletion, false);
    assert.equal(captured.audibleCompletionRequiresQa, true);
    assert.deepEqual(captured.issues, []);
    assert.equal(validateV7NaturalRequest("Mm.").accepted, false);
    assert.match(
      validateV7NaturalRequest("John, we decided the menu is simple.").issues.join(","),
      /not_one_clear_request_intent|added_answer_or_summary/,
    );
    assert.match(
      validateV7NaturalRequest("John, could you jot this down and recap the menu?").issues.join(
        ",",
      ),
      /not_one_clear_request_intent|multiple_or_extra_request_content/,
    );
  });

  it("requires audible completion and high topical/realism scores", () => {
    const scores = Object.fromEntries(
      V7_QA_SCORE_DIMENSIONS.map((dimension) => [
        dimension,
        { score: 8.5, description: `${dimension} is audibly strong` },
      ]),
    );
    const value = {
      scores,
      boundaryAssessment: {
        perceivedAsDifferentRemoteParticipant: true,
        microphoneChangeFeelsPlausible: true,
        appendedUtteranceAudiblyComplete: true,
        description: "The request ends naturally and sounds like another remote participant.",
      },
      timestampedExamples: [
        { timestampMs: 1000, observation: "Natural human discussion." },
        { timestampMs: 30000, observation: "Organic overlap and hesitation." },
        { timestampMs: 62000, observation: "Complete contextual request." },
      ],
      criticalFailures: [],
      acceptableAsRealOfficeMeeting: true,
      verdictReason: "The complete hybrid remains realistic.",
    };
    const accepted = validateV7QaAssessment(value, {
      durationMs: 65050,
      lineStartMs: 60650,
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.boundaryAssessment.realBodyEndMs, 60000);
    assert.equal(accepted.boundaryAssessment.appendedRequestStartMs, 60650);
    value.boundaryAssessment.appendedUtteranceAudiblyComplete = false;
    assert.equal(
      validateV7QaAssessment(value, { durationMs: 65050, lineStartMs: 60650 }).accepted,
      false,
    );
  });

  it("accepts two concrete timestamps and interprets the persisted QA rejection", async () => {
    const raw = JSON.parse(
      await readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-triggered-v7/listening-qa-raw.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const assessment = interpretPersistedV7QaRaw(raw, {
      durationMs: 65050,
      lineStartMs: 60650,
    });
    assert.equal(assessment.timestampedExamples.length, 2);
    assert.equal(assessment.boundaryAssessment.appendedUtteranceAudiblyComplete, false);
    assert.equal(assessment.scores.audibleCompletion.score, 2);
    assert.equal(assessment.scores.overallRealism.score, 4.5);
    assert.equal(assessment.acceptableAsRealOfficeMeeting, false);
    assert.equal(assessment.thresholdPassed, false);
    assert.equal(assessment.accepted, false);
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

  it("binds the corrected semantic admission and the audible cutoff rejection", async () => {
    assert.equal(fixture.sourceAudio.status, "rendered_rejected_by_perceptual_listening_qa");
    assert.equal(
      fixture.sourceAudio.sha256,
      "44181e427f0b8870d830bbcecd5d8a300013091b424b488abb4fbc7848ce754d",
    );
    assert.equal(fixture.sourceAudio.durationMs, 65050);
    assert.equal(fixture.sourceAudio.durationInTargetWindow, true);
    assert.equal(fixture.sourceAudio.realHumanPcmPrefixExact, true);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.originalSemanticGateAccepted, false);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.correctedSemanticGateAccepted, true);
    assert.equal(fixture.sourceAudio.gptLiveAttempt.semanticGateCorrection.providerRetry, false);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.inputAudioSha256, fixture.sourceAudio.sha256);
    assert.equal(fixture.sourceAudio.listeningQa.accepted, false);
    assert.equal(fixture.sourceAudio.listeningQa.scores.audibleCompletion, 2);
    assert.equal(fixture.sourceAudio.listeningQa.scores.overallRealism, 4.5);
    assert.equal(
      fixture.sourceAudio.listeningQa.boundaryAssessment.appendedUtteranceAudiblyComplete,
      false,
    );
    assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
    assert.equal(fixture.sourceAudio.gptLiveFixturePathStopped, true);

    const [audioBytes, qaBytes, rawBytes, semanticBytes] = await Promise.all([
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-triggered-v7/john-gpt-live-triggered-v7.wav",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-triggered-v7/listening-qa-result.json",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-triggered-v7/listening-qa-raw.json",
          import.meta.url,
        ),
      ),
      readFile(
        new URL(
          "../.local/evidence/UN-007-john-gpt-live-triggered-v7/semantic-gate-correction.json",
          import.meta.url,
        ),
      ),
    ]);
    assert.equal(sha256(audioBytes), fixture.sourceAudio.sha256);
    assert.equal(sha256(qaBytes), fixture.sourceAudio.listeningQa.resultSha256);
    assert.equal(sha256(rawBytes), fixture.sourceAudio.listeningQa.rawResponseSha256);
    assert.equal(
      sha256(semanticBytes),
      fixture.sourceAudio.gptLiveAttempt.semanticGateCorrection.sha256,
    );
    const audio = parseProviderWav(audioBytes);
    assert.equal(audio.durationMs, 65050);
  });
});
