import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  LICENSE_ID,
  LICENSE_URL,
  QA_MODEL,
  SCENARIOS,
  cutPcm16MonoWav,
  evaluateScenarioQa,
  parseWordAnnotation,
  sha256,
  validateQaAssessment,
} from "../tools/meeting-eval/prepare-ami-action-windows-v1.mjs";

const fixturePaths = [
  "../tools/meeting-eval/fixtures/un007-ami-contextual-correction-v1.json",
  "../tools/meeting-eval/fixtures/un007-ami-tentative-raj-v1.json",
  "../tools/meeting-eval/fixtures/un007-ami-ambient-legal-v1.json",
];
const fixtures = await Promise.all(
  fixturePaths.map((path) => readFile(new URL(path, import.meta.url), "utf8").then(JSON.parse)),
);

function waveFromSamples(samples, sampleRate = 16000) {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => pcm.writeInt16LE(sample, index * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function passingAssessment(scenario) {
  return {
    scores: {
      overallRealism: { score: 9, description: "Authentic office audio." },
      turnTakingNaturalness: { score: 9, description: "Uneven natural turns." },
      overlapNaturalness: { score: 8.5, description: "Audible organic overlap." },
    },
    audibleMeetingEvidence: {
      multipleSpeakersAudible: true,
      overlapAudible: true,
      naturalBackchannelsAudible: true,
      description: "Several people interrupt and backchannel naturally.",
    },
    semanticAssessment: {
      actionTopicUnderstandable: true,
      assignmentUnderstandable: true,
      correctionOrClarificationUnderstandable: scenario.oracle.correctionOrClarificationExpected,
      commitmentState: scenario.oracle.commitmentState,
      proposedOwner: scenario.oracle.namedOwner || "",
      namesOrRolesAudible: scenario.oracle.namedOwner ? [scenario.oracle.namedOwner] : [],
      nonActionCuesUnderstandable: true,
      actionSummary: scenario.oracle.actionTopic,
      description: "The ownership and commitment distinction are understandable.",
    },
    timestampedEvidence: [
      { timestampMs: 1000, observation: "Opening discussion." },
      { timestampMs: 12000, observation: "Natural overlap." },
      { timestampMs: 30000, observation: "Action topic." },
      { timestampMs: 50000, observation: "Commitment distinction." },
    ],
    criticalFailures: [],
    acceptableForActionEvaluation: true,
    verdictReason: "Realistic and semantically intelligible.",
  };
}

describe("UN-007 real-human AMI action windows", () => {
  it("pins the three approved source windows, official URLs, roles, and semantics", () => {
    assert.equal(QA_MODEL, "gemini-3.8-flash");
    assert.equal(LICENSE_ID, "CC BY 4.0");
    assert.equal(LICENSE_URL, "https://creativecommons.org/licenses/by/4.0/");
    assert.deepEqual(
      SCENARIOS.map((scenario) => [scenario.meeting, scenario.startSeconds, scenario.endSeconds]),
      [
        ["TS3006c", 1977, 2066],
        ["ES2005b", 1385, 1465],
        ["ES2007b", 1320, 1405],
      ],
    );
    for (const scenario of SCENARIOS) {
      assert.equal(
        scenario.sourceUrl,
        `https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/${scenario.meeting}/audio/${scenario.meeting}.Mix-Headset.wav`,
      );
      assert.equal(scenario.roles.length, 4);
      assert.deepEqual(scenario.roles.map((item) => item.channel).sort(), [0, 1, 2, 3]);
      assert.equal(scenario.oracle.actionMentionExpected, true);
      assert.equal(scenario.oracle.assignmentExpected, true);
    }
    assert.equal(
      SCENARIOS[0].oracle.classification,
      "committed_action_after_contextual_correction",
    );
    assert.equal(SCENARIOS[0].oracle.ownerRole, "Marketing Expert");
    assert.equal(SCENARIOS[1].oracle.classification, "named_tentative_non_action");
    assert.equal(SCENARIOS[1].oracle.namedOwner, "Raj");
    assert.equal(
      SCENARIOS[2].oracle.classification,
      "accepted_realism_semantic_ground_truth_disputed",
    );
    assert.equal(SCENARIOS[2].oracle.ownerRole, "Project Manager");
    assert.deepEqual(
      fixtures.map((fixture) => fixture.fixtureId),
      SCENARIOS.map((scenario) => scenario.id),
    );
  });

  it("binds every source, exact clip, annotation, attribution, and one-shot QA receipt", async () => {
    for (const [index, fixture] of fixtures.entries()) {
      const scenario = SCENARIOS[index];
      assert.equal(fixture.realHumanSource.license, LICENSE_ID);
      assert.equal(fixture.realHumanSource.licenseUrl, LICENSE_URL);
      assert.deepEqual(fixture.realHumanSource.sourceIntervalSeconds, {
        start: scenario.startSeconds,
        end: scenario.endSeconds,
      });
      assert.equal(fixture.realHumanSource.audioSource, scenario.sourceUrl);
      assert.equal(fixture.perceptualListeningQa.callCount, 1);
      assert.equal(fixture.perceptualListeningQa.retries, 0);
      assert.equal(fixture.perceptualListeningQa.rawResponsePersistedBeforeValidation, true);
      assert.equal(
        fixture.perceptualListeningQa.inputAudioSha256,
        fixture.realHumanSource.clip.sha256,
      );
      assert.ok(fixture.perceptualListeningQa.scores.overallRealism >= 8);
      assert.ok(fixture.perceptualListeningQa.scores.turnTakingNaturalness >= 8);
      assert.ok(fixture.perceptualListeningQa.scores.overlapNaturalness >= 8);
      assert.equal(fixture.participants.length, 4);
      assert.ok(fixture.annotationEvidence.excerpts.length >= 3);
      assert.ok(fixture.attributionAndPrivacy.attribution.includes(scenario.meeting));
      assert.ok(fixture.attributionAndPrivacy.privacyCaveat.includes("local-only"));

      const bindings = [
        fixture.realHumanSource.sourceAudio,
        fixture.realHumanSource.downloadReceipt,
        fixture.realHumanSource.sourceManifest,
        fixture.realHumanSource.clip,
        fixture.realHumanSource.clipManifest,
        fixture.annotationEvidence,
        fixture.perceptualListeningQa.rawResponse,
        fixture.perceptualListeningQa.result,
        fixture.attributionAndPrivacy,
      ];
      for (const binding of bindings) {
        const bytes = await readFile(new URL(`../${binding.path}`, import.meta.url));
        assert.equal(bytes.length, binding.byteLength, binding.path);
        assert.equal(sha256(bytes), binding.sha256, binding.path);
      }
      const result = JSON.parse(
        await readFile(
          new URL(`../${fixture.perceptualListeningQa.result.path}`, import.meta.url),
          "utf8",
        ),
      );
      assert.equal(result.audio.sha256, fixture.realHumanSource.clip.sha256);
      assert.equal(result.evaluator.providerCallCount, 1);
      assert.equal(result.evaluator.retries, 0);
      assert.equal(result.response.rawPersistedBeforeValidation, true);
      assert.equal(
        result.assessment.semanticAssessment.commitmentState,
        fixture.perceptualListeningQa.semanticAssessment.commitmentState,
      );
      assert.equal(
        result.assessment.accepted,
        fixture.perceptualListeningQa.combinedStrictGateAccepted ??
          fixture.perceptualListeningQa.accepted,
      );
    }
    assert.equal(fixtures[0].eligibility.eligibleForRealMeetComparison, true);
    assert.equal(fixtures[1].eligibility.eligibleForRealMeetComparison, true);
    assert.equal(fixtures[2].claims.perceptualRealismAccepted, true);
    assert.equal(fixtures[2].claims.semanticOracleAccepted, false);
    assert.equal(
      fixtures[2].eligibility.classification,
      "accepted_realism_semantic_ground_truth_disputed",
    );
    assert.equal(fixtures[2].eligibility.eligibleForRealMeetComparison, true);
    assert.equal(fixtures[2].eligibility.eligibleAsAmbiguityAdjudicationControl, true);
    assert.equal(fixtures[2].eligibility.eligibleAsAmbientCommittedGroundTruth, false);
  });

  it("cuts an exact PCM sample range and emits deterministic canonical WAV bytes", () => {
    const source = waveFromSamples([100, 200, 300, 400, 500, 600, 700, 800], 4);
    const first = cutPcm16MonoWav(source, 0.5, 1.5);
    const second = cutPcm16MonoWav(source, 0.5, 1.5);
    assert.equal(first.startSample, 2);
    assert.equal(first.endSample, 6);
    assert.equal(first.sampleCount, 4);
    assert.equal(first.durationMs, 1000);
    assert.deepEqual(first.bytes, second.bytes);
    assert.equal(first.bytes.readInt16LE(44), 300);
    assert.equal(first.bytes.readInt16LE(50), 600);
  });

  it("parses timed AMI words without losing XML entities or role binding", () => {
    const words = parseWordAnnotation(
      Buffer.from(
        '<?xml version="1.0"?><root><w starttime="1.00" endtime="1.20">Raj</w><w starttime="1.21" endtime="1.40">don&apos;t</w></root>',
        "latin1",
      ),
      "B",
      "ME",
    );
    assert.deepEqual(words, [
      { speaker: "B", role: "ME", startSeconds: 1, endSeconds: 1.2, text: "Raj" },
      { speaker: "B", role: "ME", startSeconds: 1.21, endSeconds: 1.4, text: "don't" },
    ]);
  });

  it("requires realism, overlap, semantic commitment, and only a genuinely named owner", () => {
    for (const scenario of SCENARIOS) {
      assert.equal(
        validateQaAssessment(passingAssessment(scenario), scenario, 90000).accepted,
        true,
      );
    }
    const contextual = passingAssessment(SCENARIOS[0]);
    contextual.semanticAssessment.proposedOwner = "";
    contextual.semanticAssessment.namesOrRolesAudible = [];
    assert.equal(validateQaAssessment(contextual, SCENARIOS[0], 90000).accepted, true);

    const lowRealism = passingAssessment(SCENARIOS[0]);
    lowRealism.scores.overallRealism.score = 7.9;
    assert.equal(validateQaAssessment(lowRealism, SCENARIOS[0], 90000).accepted, false);

    const missingRaj = passingAssessment(SCENARIOS[1]);
    missingRaj.semanticAssessment.proposedOwner = "Marketing person";
    missingRaj.semanticAssessment.namesOrRolesAudible = [];
    assert.equal(validateQaAssessment(missingRaj, SCENARIOS[1], 90000).accepted, false);
  });

  it("makes one QA call, persists redacted raw output before validation, then refuses repeats", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "un007-ami-action-window-"));
    const clipPath = join(scratch, "clip.wav");
    const credentialPath = join(scratch, "key.txt");
    await writeFile(clipPath, waveFromSamples(Array.from({ length: 32000 }, () => 0)));
    await writeFile(credentialPath, "test-secret-key\n");
    let callCount = 0;
    const fetchImpl = async () => {
      callCount++;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            candidates: [{ content: { parts: [{ text: "{}" }] } }],
            diagnostic: "test-secret-key",
          });
        },
      };
    };
    await assert.rejects(
      evaluateScenarioQa({
        scenario: SCENARIOS[0],
        clipPath,
        scenarioRoot: scratch,
        credentialPath,
        fetchImpl,
      }),
      /scores\.overallRealism/,
    );
    assert.equal(callCount, 1);
    const rawBytes = await readFile(join(scratch, "listening-qa-raw.json"));
    assert.equal(rawBytes.toString("utf8").includes("test-secret-key"), false);
    assert.equal(rawBytes.toString("utf8").includes("[REDACTED]"), true);
    assert.equal(sha256(rawBytes), createHash("sha256").update(rawBytes).digest("hex"));

    await assert.rejects(
      evaluateScenarioQa({
        scenario: SCENARIOS[0],
        clipPath,
        scenarioRoot: scratch,
        credentialPath,
        fetchImpl,
      }),
      /already has a QA receipt/,
    );
    assert.equal(callCount, 1);
  });
});
