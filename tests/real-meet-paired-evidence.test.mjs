import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { createPairedBinding } from "../tools/meeting-eval/paired-evidence.mjs";
import {
  RealMeetPairedEvidenceError,
  createRealMeetPairedEvidence,
  runRealMeetPairedEvidenceAdapter,
} from "../tools/meeting-eval/real-meet-paired-evidence.mjs";

const AUDIO_SHA = "a".repeat(64);
const FIXTURE_SHA = "b".repeat(64);
const PCM_SHA = "c".repeat(64);
const SCREENSHOT_BYTES = Buffer.from("bounded redacted screenshot fixture");
const SCREENSHOT_SHA = createHash("sha256").update(SCREENSHOT_BYTES).digest("hex");
const CANONICAL_RESULT = Object.freeze({
  request_id: "activation-named-resolved-v1-checklist",
  title: "Update the migration checklist",
  owner: "Jon",
  due_date: "2026-09-18",
});
const EXPECTED_OUTCOME = Object.freeze({
  expectedCallCount: 1,
  committedCallCount: 1,
  returnedResultCount: 1,
  rejectedCallCount: 0,
  unexpectedCallAfterCompletion: false,
  matchesExpected: true,
  reason: "The exact ordered inert outcome committed and every committed result returned.",
});

function directVariant() {
  const prompt = "You are UsefulNote, a capable colleague in this work meeting.";
  const binding = createPairedBinding({
    fixture: {
      id: "activation-named-resolved-v1",
      path: "tools/meeting-eval/fixtures/activation-named-resolved-v1.json",
      sha256: FIXTURE_SHA,
    },
    sourceAudio: {
      path: ".local/evidence/UN-007-activation-scenarios-v1/named-resolved.wav",
      sha256: AUDIO_SHA,
      sampleRate: 48_000,
      declaredLeadingSilenceMs: 500,
    },
    prompt,
    promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
    backendPrompt: prompt,
    backendPromptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
    meetingContext: {
      source: "fixture#meetingDate+participants",
      meetingDate: "2026-09-13",
      participantNames: ["Maya", "Jon", "Priya", "Eli"],
    },
    route: {
      id: "openai-live-delegated",
      provider: "openai",
      kind: "direct-live-audio",
      frontendModel: "gpt-live-1",
      backendModel: "gpt-5.5",
      inputFormat: "pcm_s16le",
      inputSampleRate: 24_000,
      functionMode: "responses-delegation",
    },
    tools: [
      {
        name: "upsert_action_item",
        description: "Inert action item",
        strict: true,
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: { title: { type: "string" } },
          required: ["title"],
        },
      },
    ],
  });
  return {
    schemaVersion: 1,
    variantId: "direct_api_diagnostic",
    runId: "direct-openai-live-named-resolved-v1",
    status: "completed",
    binding,
    input: {
      sourceAudioSha256: AUDIO_SHA,
      declaredLeadingSilenceMs: 500,
      leadingSilenceTreatment: "removed_declared_prefix_only",
      sentSampleRate: 24_000,
      sentPcmSha256: "d".repeat(64),
    },
    output: {
      heardTranscript: "UsefulNote, add the final action.",
      rawToolCalls: [
        {
          name: "upsert_action_item",
          arguments:
            '{"title":"Update the migration checklist","owner":"Jon","due_date":"2026-09-18"}',
        },
      ],
      applicationInjections: [{ fields: { request_id: CANONICAL_RESULT.request_id } }],
      canonicalResult: CANONICAL_RESULT,
      visibleOutput: null,
      errors: [],
      latency: { decisionPointToCommitMs: 800 },
      events: [],
      expectedOutcome: EXPECTED_OUTCOME,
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
        googleMeetTested: false,
        productionExtensionTested: false,
        providerTested: true,
      },
      inputPath: "direct_pcm_stream",
    },
    acceptance: { pass: false, reason: "Diagnostic only." },
  };
}

function observation() {
  const chatMessages = [
    "UsefulNote: Yes, I’ll add the corrected checklist action.",
    "UsefulNote: I added Jon’s checklist action for September 18.",
  ];
  return {
    schemaVersion: 1,
    runId: "real-meet-openai-live-named-resolved-v1",
    binding: {
      fixtureId: "activation-named-resolved-v1",
      fixtureSha256: FIXTURE_SHA,
      sourceAudioSha256: AUDIO_SHA,
    },
    host: {
      authenticated: true,
      signedIn: true,
      hostControlsObserved: true,
      meetRole: "host",
      browserProfileRole: "authorized existing signed-in Chrome host",
    },
    extension: {
      productionExtension: true,
      loadedSourceMarker: `sha256:${"e".repeat(64)}`,
      visibleStartObserved: true,
      visibleStopObserved: true,
    },
    speaker: {
      role: "controlled_remote_participant",
      sourceAudioSha256: AUDIO_SHA,
      playbackStarted: true,
      playbackCompleted: true,
      playbackDurationMs: 39_200,
      released: true,
    },
    remotePcm: {
      format: "pcm_s16le_mono",
      captureCompleted: true,
      sha256: PCM_SHA,
      sampleRate: 24_000,
      byteLength: 1_881_600,
      durationMs: 39_200,
      leadingSilenceTreatment: "preserved_in_meet_playback_and_remote_capture",
    },
    chat: {
      observationCompleted: true,
      expectedMessages: chatMessages,
      observedMessages: chatMessages.map((text) => ({
        text,
        independentlyObservedInMeetDom: true,
        outsideExtensionPanel: true,
      })),
    },
    output: {
      heardTranscript: null,
      heardTranscriptAvailability: {
        available: false,
        reason: "The provider did not expose a complete heard transcript in this run.",
      },
      rawToolCalls: [],
      rawToolCallsAvailability: {
        available: false,
        reason: "The production sidecar exposed canonical state but not raw tool arguments.",
      },
      applicationInjections: [{ fields: { request_id: CANONICAL_RESULT.request_id } }],
      canonicalResult: CANONICAL_RESULT,
      expectedOutcome: EXPECTED_OUTCOME,
      errors: [],
      latency: {
        decisionPointToCommitMs: 1_120,
        toolReceiptToCommitMs: 2,
      },
      events: [],
    },
    providerSession: {
      providerTested: true,
      stopped: true,
      drained: true,
      communicationsDrained: true,
      protocolFinalizationRequired: true,
      protocolFinalized: true,
      physicalCloseObserved: true,
    },
    listenerBridge: {
      cleanupRequested: true,
      cleaned: true,
      backgroundRegistrationReleased: true,
    },
    screenshot: {
      path: ".local/evidence/UN-007-paired/redacted-chat-proof.png",
      sha256: SCREENSHOT_SHA,
      chatMessagesVisible: true,
      extensionStateVisible: true,
      meetingIdentityRedacted: true,
    },
  };
}

async function build(overrides = {}) {
  return createRealMeetPairedEvidence({
    directApi: overrides.directApi || directVariant(),
    observation: overrides.observation || observation(),
    projectRoot: "C:/workspace/UsefulNote",
    readArtifact: overrides.readArtifact || (async () => SCREENSHOT_BYTES),
  });
}

describe("real-Meet paired evidence adapter", () => {
  it("strengthens a validated direct control with complete bound real-Meet proof", async () => {
    const { realMeet, evaluation } = await build();
    assert.equal(realMeet.variantId, "real_meet_e2e");
    assert.equal(realMeet.binding.sha256, directVariant().binding.sha256);
    assert.equal(realMeet.input.sentPcmSha256, PCM_SHA);
    assert.equal(realMeet.output.heardTranscript, null);
    assert.deepEqual(realMeet.output.rawToolCalls, []);
    assert.equal(realMeet.output.availability.heardTranscript.available, false);
    assert.match(realMeet.output.availability.heardTranscript.reason, /did not expose/);
    assert.equal(realMeet.output.availability.rawToolCalls.available, false);
    assert.deepEqual(realMeet.output.canonicalResult, CANONICAL_RESULT);
    assert.equal(realMeet.evidence.realMeet.chat.observedMessages.length, 2);
    assert.equal(realMeet.evidence.realMeet.listenerBridge.cleaned, true);
    assert.equal(realMeet.cleanup.speakerReleased, true);
    assert.match(realMeet.evidence.realMeet.proofSha256, /^[a-f0-9]{64}$/);
    assert.equal(evaluation.bindingExact, true);
    assert.equal(evaluation.acceptance.pass, true);
    assert.equal(evaluation.comparison.rawToolCallsExact, false);
  });

  it("rejects fixture or source drift from the direct binding", async () => {
    const fixtureDrift = observation();
    fixtureDrift.binding.fixtureSha256 = "f".repeat(64);
    await assert.rejects(
      () => build({ observation: fixtureDrift }),
      /fixture SHA-256 binding mismatch/,
    );

    const sourceDrift = observation();
    sourceDrift.speaker.sourceAudioSha256 = "f".repeat(64);
    await assert.rejects(() => build({ observation: sourceDrift }), /speaker source WAV SHA-256/);
  });

  it("rejects meeting identifiers and credential-bearing observation data", async () => {
    const meetingIdentifier = observation();
    meetingIdentifier.host.note = "https://meet.google.com/abc-defg-hij";
    await assert.rejects(
      () => build({ observation: meetingIdentifier }),
      /must not persist a Google Meet URL or meeting code/,
    );

    const credential = observation();
    credential.providerSession.apiKey = "not-even-a-real-key";
    await assert.rejects(() => build({ observation: credential }), RealMeetPairedEvidenceError);
  });

  it("requires exact independently observed chat outside the extension panel", async () => {
    const mismatched = observation();
    mismatched.chat.observedMessages[1].text = "A different result";
    await assert.rejects(() => build({ observation: mismatched }), /must exactly equal/);

    const panelOnly = observation();
    panelOnly.chat.observedMessages[0].outsideExtensionPanel = false;
    await assert.rejects(
      () => build({ observation: panelOnly }),
      /outsideExtensionPanel must be true/,
    );
  });

  it("requires explicit empty values and reasons for unavailable provider data", async () => {
    const inventedTranscript = observation();
    inventedTranscript.output.heardTranscript = "A guessed transcript";
    await assert.rejects(
      () => build({ observation: inventedTranscript }),
      /unavailable data must use its explicit empty representation/,
    );

    const inventedRawCall = observation();
    inventedRawCall.output.rawToolCalls.push({ name: "upsert_action_item" });
    await assert.rejects(
      () => build({ observation: inventedRawCall }),
      /unavailable data must use its explicit empty representation/,
    );
  });

  it("rejects inconsistent remote PCM metrics and unbound screenshot bytes", async () => {
    const badDuration = observation();
    badDuration.remotePcm.durationMs = 39_000;
    await assert.rejects(() => build({ observation: badDuration }), /duration is inconsistent/);

    await assert.rejects(
      () => build({ readArtifact: async () => Buffer.from("different screenshot") }),
      /screenshot SHA-256 does not match/,
    );
  });

  it("requires provider drain, listener cleanup, and speaker release", async () => {
    for (const mutate of [
      (value) => (value.providerSession.drained = false),
      (value) => (value.listenerBridge.cleaned = false),
      (value) => (value.speaker.released = false),
    ]) {
      const incomplete = observation();
      mutate(incomplete);
      await assert.rejects(() => build({ observation: incomplete }), /must be true/);
    }
  });

  it("loads and writes separate real and comparison records through the reusable adapter", async () => {
    const writes = [];
    const summary = await runRealMeetPairedEvidenceAdapter(
      {
        projectRoot: "C:/workspace/UsefulNote",
        directPath: ".local/evidence/UN-007-paired/direct.json",
        observationPath: ".local/evidence/UN-007-paired/observation.json",
        realOutputPath: ".local/evidence/UN-007-paired/real.json",
        evaluationOutputPath: ".local/evidence/UN-007-paired/evaluation.json",
      },
      {
        readJson: async (file) => (file.endsWith("direct.json") ? directVariant() : observation()),
        readArtifact: async () => SCREENSHOT_BYTES,
        writeJson: async (file, value) => writes.push({ file, value }),
      },
    );
    assert.equal(summary.acceptancePass, true);
    assert.equal(writes.length, 2);
    assert.equal(writes[0].value.variantId, "real_meet_e2e");
    assert.equal(writes[1].value.evaluationKind, "paired_real_meet_and_direct_api");
  });
});
