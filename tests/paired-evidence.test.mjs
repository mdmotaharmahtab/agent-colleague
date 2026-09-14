import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PAIRED_VARIANTS,
  PairedEvidenceError,
  createPairedBinding,
  evaluatePairedExperiment,
  sha256Value,
  validatePairedBinding,
  validatePairedVariant,
} from "../tools/meeting-eval/paired-evidence.mjs";

const AUDIO_SHA = "a".repeat(64);
const FIXTURE_SHA = "b".repeat(64);
const PCM_SHA = "c".repeat(64);
const ROUTE = Object.freeze({
  id: "openai-live-delegated",
  provider: "openai",
  kind: "direct-live-audio",
  frontendModel: "gpt-live-1",
  backendModel: "gpt-5.5",
  inputFormat: "pcm_s16le",
  inputSampleRate: 24_000,
  functionMode: "responses-delegation",
  credentialPath: "secrets/never-bind-this.txt",
});
const TOOL = Object.freeze({
  name: "upsert_action_item",
  strict: true,
  description: "Inert action",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: { title: { type: "string" } },
    required: ["title"],
  },
});

function binding(prompt = "Listen to the exact meeting and call the inert tool once.") {
  return createPairedBinding({
    fixture: {
      id: "natural-named-action-meeting-v2",
      path: "tools/meeting-eval/fixtures/natural-named-action-meeting-v2.json",
      sha256: FIXTURE_SHA,
    },
    sourceAudio: {
      path: ".local/evidence/UN-007-natural-named-fixture-v1/test.wav",
      sha256: AUDIO_SHA,
      sampleRate: 48_000,
      declaredLeadingSilenceMs: 450,
    },
    prompt,
    promptSource: "tools/example.mjs#PROMPT",
    backendPrompt: prompt,
    backendPromptSource: "tools/example.mjs#PROMPT",
    meetingContext: {
      source: "tools/example-fixture.json#meetingDate+participants",
      meetingDate: "2026-09-13",
      participantNames: ["Maya", "Jon", "Priya", "Eli"],
    },
    route: ROUTE,
    tool: TOOL,
  });
}

function variant(variantId, sharedBinding, overrides = {}) {
  const realMeet = variantId === PAIRED_VARIANTS.REAL_MEET;
  return {
    schemaVersion: 1,
    variantId,
    runId: `${variantId}-run-1`,
    status: "completed",
    binding: sharedBinding,
    input: {
      sourceAudioSha256: AUDIO_SHA,
      declaredLeadingSilenceMs: 450,
      leadingSilenceTreatment: realMeet
        ? "preserved_in_meet_playback_anchor_normalized"
        : "removed_declared_prefix_only",
      sentSampleRate: 24_000,
      sentPcmSha256: PCM_SHA,
    },
    output: {
      heardTranscript: "UsefulNote, add the checklist action for Jon by Friday.",
      rawToolCalls: [
        {
          name: "upsert_action_item",
          arguments: '{"title":"Update the migration checklist"}',
        },
      ],
      applicationInjections: [{ callId: "call-1", fields: { request_id: "app-1" } }],
      canonicalResult: { title: "Update the migration checklist" },
      visibleOutput: realMeet ? "I added the checklist action for Jon." : null,
      errors: [],
      latency: { decisionPointToCommitMs: realMeet ? 830 : 510 },
      events: [],
      expectedOutcome: {
        expectedCallCount: 1,
        committedCallCount: 1,
        returnedResultCount: 1,
        rejectedCallCount: 0,
        unexpectedCallAfterCompletion: false,
        matchesExpected: true,
        reason: "The exact inert outcome committed.",
      },
    },
    cleanup: {
      stopAttempted: true,
      stopCompleted: true,
      idleDrained: true,
      protocolFinalizationRequired: true,
      protocolFinalized: true,
      physicalCloseObserved: true,
      resourcesReleased: true,
    },
    evidence: {
      claims: {
        googleMeetTested: realMeet,
        productionExtensionTested: realMeet,
        providerTested: true,
      },
      inputPath: realMeet ? "remote_participant_audio" : "direct_pcm_stream",
    },
    acceptance: {
      pass: realMeet,
      reason: realMeet
        ? "Bound authenticated real-Meet production evidence passed."
        : "Diagnostic only.",
    },
    ...overrides,
  };
}

describe("paired UN-007 evidence", () => {
  it("binds gpt-live-1, prompt text, tool schema, fixture, and WAV without credentials", () => {
    const value = binding();
    assert.deepEqual(value.route.descriptor, {
      id: "openai-live-delegated",
      provider: "openai",
      kind: "direct-live-audio",
      primaryModel: "gpt-live-1",
      backendModel: "gpt-5.5",
      transcriptModel: null,
      inputFormat: "pcm_s16le",
      inputSampleRate: 24_000,
      functionMode: "responses-delegation",
    });
    assert.match(value.prompt.sha256, /^[a-f0-9]{64}$/);
    assert.equal(value.backendPrompt.text, value.prompt.text);
    assert.equal(value.backendPrompt.sha256, value.prompt.sha256);
    assert.deepEqual(value.meetingContext.participantNames, ["Maya", "Jon", "Priya", "Eli"]);
    assert.equal(value.meetingContext.meetingDate, "2026-09-13");
    assert.match(value.meetingContext.sha256, /^[a-f0-9]{64}$/);
    assert.equal(value.toolCatalog.sha256, sha256Value([TOOL]));
    assert.deepEqual(value.toolCatalog.names, [TOOL.name]);
    assert.equal(JSON.stringify(value).includes("credentialPath"), false);
    assert.deepEqual(validatePairedBinding(value), value);
  });

  it("compares both exact variants while allowing only Meet to satisfy acceptance", () => {
    const shared = binding();
    const evaluation = evaluatePairedExperiment({
      realMeet: variant(PAIRED_VARIANTS.REAL_MEET, shared),
      directApi: variant(PAIRED_VARIANTS.DIRECT_API, shared),
    });

    assert.equal(evaluation.bindingExact, true);
    assert.equal(evaluation.comparison.rawToolCallsExact, true);
    assert.equal(evaluation.comparison.applicationInjectionsExact, true);
    assert.equal(evaluation.comparison.canonicalResultExact, true);
    assert.deepEqual(evaluation.comparison.latency.decisionPointToCommitMs, {
      realMeetMs: 830,
      directApiMs: 510,
      deltaMs: 320,
    });
    assert.deepEqual(evaluation.comparison.audioTransport, {
      sourceSampleRate: 48_000,
      providerInputSampleRate: 24_000,
      declaredLeadingSilenceMs: 450,
      realMeetTreatment: "preserved_in_meet_playback_anchor_normalized",
      directApiTreatment: "removed_declared_prefix_only",
    });
    assert.deepEqual(evaluation.acceptance, {
      pass: true,
      decisiveVariant: "real_meet_e2e",
      directApiCanSatisfyMilestone: false,
      reason: "UN-007 acceptance comes from the bound authenticated real-Meet production path.",
    });
  });

  it("diagnoses a healthy direct control without turning it into milestone evidence", () => {
    const shared = binding();
    const meet = variant(PAIRED_VARIANTS.REAL_MEET, shared, {
      status: "failed",
      output: {
        heardTranscript: null,
        rawToolCalls: [],
        applicationInjections: [],
        canonicalResult: null,
        visibleOutput: null,
        errors: [{ code: "capture_failed", message: "No captured PCM" }],
        latency: { decisionPointToCommitMs: null },
        events: [],
        expectedOutcome: {
          expectedCallCount: 1,
          committedCallCount: 0,
          returnedResultCount: 0,
          rejectedCallCount: 0,
          unexpectedCallAfterCompletion: false,
          matchesExpected: false,
          reason: "Expected outcome was not reached.",
        },
      },
      cleanup: {
        stopAttempted: true,
        stopCompleted: true,
        idleDrained: true,
        protocolFinalizationRequired: true,
        protocolFinalized: true,
        physicalCloseObserved: true,
        resourcesReleased: true,
      },
      acceptance: { pass: false, reason: "Meet path failed." },
    });
    const evaluation = evaluatePairedExperiment({
      realMeet: meet,
      directApi: variant(PAIRED_VARIANTS.DIRECT_API, shared),
    });

    assert.equal(
      evaluation.diagnosis,
      "provider_path_healthy_in_direct_control_investigate_meet_capture_or_extension",
    );
    assert.equal(evaluation.acceptance.pass, false);
    assert.equal(evaluation.acceptance.directApiCanSatisfyMilestone, false);
  });

  it("rejects drift in any binding field instead of comparing unlike experiments", () => {
    const shared = binding();
    assert.throws(
      () =>
        evaluatePairedExperiment({
          realMeet: variant(PAIRED_VARIANTS.REAL_MEET, shared),
          directApi: variant(
            PAIRED_VARIANTS.DIRECT_API,
            binding("A subtly different model prompt."),
          ),
        }),
      /exact same fixture, WAV, prompt, route, and tool catalog/,
    );
  });

  it("rejects a completed variant without semantic success or finalization", () => {
    const shared = binding();
    const semanticFailure = variant(PAIRED_VARIANTS.DIRECT_API, shared);
    semanticFailure.output.expectedOutcome.matchesExpected = false;
    semanticFailure.output.expectedOutcome.reason = "No expected commit.";
    assert.throws(
      () => validatePairedVariant(semanticFailure),
      /must match the expected inert outcome/,
    );

    const finalizationFailure = variant(PAIRED_VARIANTS.DIRECT_API, shared);
    finalizationFailure.cleanup.protocolFinalized = false;
    assert.throws(
      () => validatePairedVariant(finalizationFailure),
      /clean idle, protocol finalization, and resource release/,
    );
  });

  it("rejects a direct diagnostic that claims Meet or extension evidence", () => {
    const direct = variant(PAIRED_VARIANTS.DIRECT_API, binding());
    direct.evidence.claims.googleMeetTested = true;
    assert.throws(() => validatePairedVariant(direct), PairedEvidenceError);
    assert.throws(() => validatePairedVariant(direct), /must not claim Meet or extension use/);
  });
});
