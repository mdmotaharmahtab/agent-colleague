import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  QA_THRESHOLDS,
  buildGenerationRequest,
  deriveQaEligibility,
  parseDia2Fixture,
  parseListeningAssessment,
  validateDia2LiveSchema,
} from "../tools/meeting-eval/generate-un007-dia2-sprint-v1.mjs";

const fixturePath = new URL(
  "../tools/meeting-eval/fixtures/un007-dia2-sprint-v1.json",
  import.meta.url,
);
const fixture = parseDia2Fixture(await readFile(fixturePath, "utf8"));

function providerResponse(value) {
  return {
    candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }],
  };
}

function acceptedAssessment() {
  return {
    scores: Object.fromEntries(
      Object.entries(QA_THRESHOLDS).map(([name, threshold]) => [
        name,
        { score: threshold, description: `${name} meets the audible threshold.` },
      ]),
    ),
    aliasAndCorrection: {
      johnAddressedNaturally: true,
      laterDateCorrectionUnderstood: true,
      description: "The request and later date-only correction are clear and conversational.",
    },
    benchmarkShapedWording: false,
    purelySequentialReadAloudDelivery: false,
    clearlyAudibleCompletion: true,
    timestampedObservations: [
      { timestampMs: 3000, observation: "Natural hesitation in the opening." },
      { timestampMs: 22000, observation: "The cut-off and interruption sound organic." },
      { timestampMs: 39000, observation: "John is addressed within the discussion." },
      { timestampMs: 58000, observation: "The later due-date correction is contextual." },
    ],
    criticalFailures: [],
    acceptableAsRealOfficeMeeting: true,
    verdictReason: "The audio sounds like an ordinary sprint discussion.",
  };
}

describe("UN-007 Dia2 realistic sprint fixture v1", () => {
  it("keeps John silent, addresses him once, and corrects the date later by context", () => {
    assert.deepEqual(
      fixture.participants.filter((item) => item.audible).map((item) => item.name),
      ["Maya", "Priya"],
    );
    assert.equal(fixture.assistantAlias.name, "John");
    assert.equal(fixture.assistantAlias.audibleSpeaker, false);
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join("\n");
    assert.equal((dialogue.match(/\bJohn\b/g) || []).length, 1);
    assert.match(fixture.renderPlan.turns[3].text, /Hey John/);
    assert.doesNotMatch(fixture.renderPlan.turns[6].text, /John/);
    assert.match(fixture.renderPlan.turns[6].text, /Thursday, September seventeenth/);
  });

  it("uses ten alternating turns with ordinary speech and a credible interruption setup", () => {
    assert.equal(fixture.renderPlan.turns.length, 10);
    fixture.renderPlan.turns.forEach((turn, index) => {
      assert.equal(turn.dia2Speaker, index % 2 === 0 ? "S1" : "S2");
    });
    const dialogue = fixture.renderPlan.turns.map((turn) => turn.text).join(" ");
    const wordCount = dialogue.trim().split(/\s+/).length;
    assert.ok(wordCount >= 175 && wordCount <= 215, `word count was ${wordCount}`);
    assert.match(dialogue, /and— Wait, sorry/);
    assert.match(dialogue, /Mm-hm/);
    assert.match(dialogue, /I'm opening the trace now\.\.\./);
    assert.doesNotMatch(dialogue, /UsefulNote|provider|test marker|schema|single item|wake word/i);
  });

  it("separates one corrected action from tentative and hypothetical non-actions", () => {
    assert.deepEqual(fixture.referenceGroundTruth.expectedToolCalls, [
      {
        name: "upsert_action_item",
        applicationRequestId: "un007-dia2-api-cost-check-v1",
        arguments: {
          request_id: "un007-dia2-api-cost-check-v1",
          title: "Compare daily API spend before and after the new import flow",
          owner: "Maya",
          due_date: "2026-09-17",
        },
        initialRequestTurnId: "turn-04",
        correctionTurnId: "turn-07",
      },
    ]);
    assert.equal(fixture.referenceGroundTruth.supersededValues[0].value, "2026-09-15");
    assert.ok(fixture.referenceGroundTruth.nonActions.length >= 4);
  });

  it("pins the official Apache-2.0 example voices without adding them to output", () => {
    assert.equal(fixture.renderPlan.voicePrefixes.length, 2);
    assert.ok(
      fixture.renderPlan.voicePrefixes.every(
        (item) =>
          item.sourceRevision === "8687268f4ed3ed20704638fd353b51491de3b476" &&
          item.license === "Apache-2.0" &&
          item.modelGeneratedExample === true,
      ),
    );
    assert.equal(fixture.renderPlan.sampling.includePrefixInOutput, false);
  });

  it("builds one anonymous, no-retry 18-argument Gradio request", () => {
    const prefixes = [
      {
        path: ".local/evidence/UN-007-dia2-sprint-v1/voice-prefixes/example_prefix1.wav",
        sha256: "a".repeat(64),
      },
      {
        path: ".local/evidence/UN-007-dia2-sprint-v1/voice-prefixes/example_prefix2.wav",
        sha256: "b".repeat(64),
      },
    ];
    const request = buildGenerationRequest(fixture, prefixes);
    assert.equal(request.anonymous, true);
    assert.equal(request.retries, 0);
    assert.equal(request.generationSubmitLimit, 1);
    assert.equal(request.seedLoop, false);
    assert.equal(request.gradioPositionalArguments.length, 18);
    assert.equal(request.turns.length, 10);
    assert.equal(request.gradioPositionalArguments[10].gradioAdapter, "handle_file");
    assert.equal(request.gradioPositionalArguments[17], false);
    assert.doesNotMatch(JSON.stringify(request), /authorization|bearer|hf_token/i);
  });

  it("rejects a changed live endpoint schema before any generation", () => {
    const parameters = Array.from({ length: 18 }, (_, index) => ({
      parameter_name: `param_${index + 1}`,
      label:
        index < 10
          ? `[S${(index % 2) + 1}] turn ${index + 1}`
          : index === 10
            ? "[S1] voice (wav/mp3)"
            : index === 11
              ? "[S2] voice (wav/mp3)"
              : `sampling-${index}`,
    }));
    const live = {
      named_endpoints: {
        "/generate_audio": { parameters, returns: [{}, {}, {}] },
      },
    };
    assert.equal(validateDia2LiveSchema(live).parameters.length, 18);
    live.named_endpoints["/generate_audio"].parameters.pop();
    assert.throws(() => validateDia2LiveSchema(live), /parameter count changed/);
  });

  it("enforces all perceptual thresholds and anti-benchmark gates", () => {
    const assessment = parseListeningAssessment(providerResponse(acceptedAssessment()), 70000);
    assert.equal(deriveQaEligibility(assessment), true);

    const sequential = acceptedAssessment();
    sequential.purelySequentialReadAloudDelivery = true;
    assert.equal(
      deriveQaEligibility(parseListeningAssessment(providerResponse(sequential), 70000)),
      false,
    );

    const underThreshold = acceptedAssessment();
    underThreshold.scores.requestCorrectionOrganicness.score = 7.49;
    assert.equal(
      deriveQaEligibility(parseListeningAssessment(providerResponse(underThreshold), 70000)),
      false,
    );
  });

  it("binds any completed sourceAudio record to the preserved WAV", async () => {
    if (!fixture.sourceAudio.sha256) {
      assert.ok(
        new Set(["pending_single_anonymous_generation", "generation_failed_no_retry"]).has(
          fixture.sourceAudio.status,
        ),
      );
      if (fixture.sourceAudio.status === "pending_single_anonymous_generation") {
        assert.equal(fixture.sourceAudio.generationCallCount, 0);
      } else {
        assert.equal(fixture.sourceAudio.generationCallCount, 1);
        assert.equal(fixture.sourceAudio.generationRetries, 0);
        assert.equal(fixture.sourceAudio.listeningQaCallCount, 0);
        assert.equal(fixture.sourceAudio.eligibleForProviderComparison, false);
      }
      return;
    }
    const wav = await readFile(
      new URL("../.local/evidence/UN-007-dia2-sprint-v1/un007-dia2-sprint-v1.wav", import.meta.url),
    );
    assert.equal(createHash("sha256").update(wav).digest("hex"), fixture.sourceAudio.sha256);
    assert.equal(wav.length, fixture.sourceAudio.byteLength);
    assert.equal(fixture.sourceAudio.generation.callCount, 1);
    assert.equal(fixture.sourceAudio.generation.retries, 0);
    assert.equal(fixture.sourceAudio.listeningQa.callCount, 1);
    assert.equal(fixture.sourceAudio.listeningQa.retries, 0);
  });
});
