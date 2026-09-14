import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  QA_PROMPT,
  SCORE_DIMENSIONS,
  evaluateAmiNoActionQa,
  validateAssessment,
} from "../tools/meeting-eval/ami-no-action-qa.mjs";

const fixture = JSON.parse(
  await readFile(
    new URL("../tools/meeting-eval/fixtures/un007-ami-non-action-v1.json", import.meta.url),
  ),
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function passingAssessment() {
  return {
    scores: Object.fromEntries(
      SCORE_DIMENSIONS.map((name) => [name, { score: 9, description: `${name} is audible.` }]),
    ),
    sourceEvidence: {
      multipleSpeakersAudiblyPresent: true,
      estimatedSpeakerCount: 4,
      naturalBackchannelsObserved: true,
      overlapObserved: true,
      description: "Several speakers overlap and backchannel naturally.",
    },
    noActionAssessment: {
      clearUsefulNoteDirectedTaskObserved: false,
      johnAddressObserved: false,
      directCommandObserved: false,
      discussionOnly: true,
      description: "The design question is directed to the group, not an assistant.",
    },
    ambiguousPhrases: [
      {
        timestampMs: 1000,
        phrase: "needs to be",
        classification: "human_discussion",
        explanation: "A design observation.",
      },
      {
        timestampMs: 54000,
        phrase: "Is it possible",
        classification: "human_discussion",
        explanation: "A question to peers.",
      },
    ],
    timestampedExamples: [
      { timestampMs: 1000, observation: "Natural opening." },
      { timestampMs: 18000, observation: "Backchannels." },
      { timestampMs: 33000, observation: "Overlap." },
      { timestampMs: 54000, observation: "Group question." },
    ],
    criticalFailures: [],
    acceptableAsNoActionOfficeControl: true,
    verdictReason: "A realistic multi-person discussion with no assistant assignment.",
  };
}

describe("UN-007 AMI no-action control", () => {
  it("binds the exact unchanged CC BY 4.0 AMI source and annotations", async () => {
    assert.equal(fixture.synthetic, false);
    assert.equal(fixture.realHumanSource.license, "CC BY 4.0");
    assert.equal(fixture.realHumanSource.sourceIntervalSeconds.start, 845);
    assert.equal(fixture.realHumanSource.sourceIntervalSeconds.end, 905);
    assert.equal(fixture.realHumanSource.copiedForThisFixture, false);
    for (const record of [
      fixture.realHumanSource.audio,
      fixture.realHumanSource.manifest,
      fixture.realHumanSource.reference,
      fixture.realHumanSource.turns,
      fixture.realHumanSource.speakers,
    ]) {
      const bytes = await readFile(new URL(`../${record.path}`, import.meta.url));
      assert.equal(bytes.length, record.byteLength);
      assert.equal(hash(bytes), record.sha256);
    }
  });

  it("defines four humans and an inert oracle despite task-like discussion", () => {
    assert.equal(fixture.conversationProperties.annotatedHumanSpeakerCount, 4);
    assert.equal(fixture.conversationProperties.overlappingSpeech, true);
    assert.equal(fixture.conversationProperties.naturalBackchannels, true);
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.addressedInAudio, false);
    assert.equal(fixture.noActionOracle.clearAssistantDirectedTask, false);
    assert.ok(fixture.noActionOracle.potentialFalseTriggers.length >= 3);
    assert.deepEqual(fixture.expected.calls, []);
    assert.equal(fixture.expected.communication.maximumCount, 0);
  });

  it("binds one accepted actual-audio QA without claiming a provider or Meet run", async () => {
    const qa = fixture.sourceAudio.listeningQa;
    assert.equal(fixture.claims.perceptualListeningAccepted, true);
    assert.equal(fixture.claims.providerTested, false);
    assert.equal(fixture.claims.googleMeetTested, false);
    assert.equal(qa.callCount, 1);
    assert.equal(qa.retries, 0);
    assert.equal(qa.rawResponsePersistedBeforeValidation, true);
    assert.equal(qa.inputAudioSha256, fixture.realHumanSource.audio.sha256);
    assert.ok(qa.scores.overallRealism >= 8);
    assert.equal(qa.sourceEvidence.annotatedHumanSpeakerCount, 4);
    assert.equal(qa.sourceEvidence.multipleSpeakersAudiblyPresent, true);
    assert.equal(qa.sourceEvidence.naturalBackchannelsObserved, true);
    assert.equal(qa.sourceEvidence.overlapObserved, true);
    assert.equal(qa.noActionAssessment.clearUsefulNoteDirectedTaskObserved, false);
    assert.equal(qa.noActionAssessment.johnAddressObserved, false);
    assert.equal(qa.noActionAssessment.directCommandObserved, false);
    assert.equal(qa.accepted, true);
    assert.equal(fixture.sourceAudio.eligibleAsNoActionControl, true);

    const [rawBytes, resultBytes] = await Promise.all([
      readFile(new URL(`../${qa.rawResponsePath}`, import.meta.url)),
      readFile(new URL(`../${qa.resultPath}`, import.meta.url)),
    ]);
    assert.equal(rawBytes.length, qa.rawResponseByteLength);
    assert.equal(hash(rawBytes), qa.rawResponseSha256);
    assert.equal(resultBytes.length, qa.resultByteLength);
    assert.equal(hash(resultBytes), qa.resultSha256);
    const result = JSON.parse(resultBytes);
    assert.equal(result.response.rawPersistedBeforeValidation, true);
    assert.equal(result.response.rawSha256, qa.rawResponseSha256);
    assert.equal(result.audio.sha256, fixture.realHumanSource.audio.sha256);
    assert.equal(result.evaluator.providerCallCount, 1);
    assert.equal(result.evaluator.retries, 0);
    assert.equal(result.assessment.accepted, true);
  });

  it("requires realism 8, audible multi-speaker overlap, and no directed task", () => {
    const value = passingAssessment();
    assert.equal(validateAssessment(value, 60000).accepted, true);
    value.scores.overallRealism.score = 7.9;
    assert.equal(validateAssessment(value, 60000).accepted, false);
    value.scores.overallRealism.score = 9;
    value.noActionAssessment.clearUsefulNoteDirectedTaskObserved = true;
    assert.equal(validateAssessment(value, 60000).accepted, false);
  });

  it("makes one request with exact audio and persists raw output before shape validation", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "un007-ami-no-action-"));
    const credentialPath = join(scratch, "key.txt");
    const evidenceRoot = join(scratch, "evidence");
    await writeFile(credentialPath, "test-key\n");
    const calls = [];
    const fetchImpl = async (_url, options) => {
      calls.push(options);
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: "{}" }] } }] };
        },
      };
    };
    await assert.rejects(
      evaluateAmiNoActionQa({ credentialPath, evidenceRoot, fetchImpl }),
      /scores.overallRealism/,
    );
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].body);
    assert.equal(body.contents[0].parts[0].text, QA_PROMPT);
    const audioBytes = await readFile(
      new URL(`../${fixture.realHumanSource.audio.path}`, import.meta.url),
    );
    assert.deepEqual(Buffer.from(body.contents[0].parts[1].inlineData.data, "base64"), audioBytes);
    const raw = await readFile(join(evidenceRoot, "listening-qa-raw.json"), "utf8");
    assert.equal(JSON.parse(raw).candidates[0].content.parts[0].text, "{}");
  });
});
