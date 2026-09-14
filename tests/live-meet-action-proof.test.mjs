import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { resolve } from "node:path";

import {
  EXPECTED_MEETING_SUMMARY,
  TOOL_NAME as SUMMARY_TOOL_NAME,
  createMeetingSummaryState,
  renderMeetingSummaryChat,
} from "../tools/action-eval/meeting-summary.mjs";
import { createGeneralMeetingCompanionState } from "../tools/action-eval/general-meeting-companion.mjs";

import {
  BROWSER_PUPPETEER_VERSION,
  APPROVED_MEETING_FIXTURES,
  CAPTURE_LIMIT_MS,
  GENERAL_MEETING_STOP_WAIT_MS,
  INPUT_PCM_COMPLETENESS_TOLERANCE_MS,
  LEGACY_ACTION_STOP_WAIT_MS,
  PROVIDER_LIMIT_MS,
  ROUTE_MATRIX,
  SOURCE_TAIL_MS,
  buildEvaluatorRun,
  correlateVisibleCommunications,
  ensureActionSidecar,
  evaluateGeneralMeetingCompanionRun,
  evaluateSafeLocalToolsRun,
  extractFirstAudibleSourceEvent,
  parseCliArgs,
  parsePcm16WavMetadata,
  redactEvidence,
  runCli,
  runLiveMeetActionProof,
  transformSidecarTimeline,
  validateMeetingUrl,
  validateGeneralMeetingCompanionFixture,
  validateGeneralMeetingScreenshotCapture,
  validateInputPcmCompleteness,
  validateSafeLocalToolsFixture,
  validateSourceBinding,
  validateTimeBounds,
} from "../tools/meeting-eval/live-meet-action-proof.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const fixture = JSON.parse(
  await readFile(
    resolve(projectRoot, "tools/meeting-eval/fixtures/action-meeting-v1.json"),
    "utf8",
  ),
);
const summaryFixture = JSON.parse(
  await readFile(
    resolve(projectRoot, "tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json"),
    "utf8",
  ),
);
const safeLocalFixturePlanBytes = await readFile(
  resolve(projectRoot, "tools/meeting-eval/fixtures/un276-spending-model-plan-v1.json"),
);
const safeLocalFixturePlan = JSON.parse(
  safeLocalFixturePlanBytes.toString("utf8").replace(/^\uFEFF/, ""),
);
const naturalSpendingFixturePlanBytes = await readFile(
  resolve(projectRoot, "tools/meeting-eval/fixtures/un276-natural-spending-v1.json"),
);
const naturalSpendingFixturePlan = JSON.parse(
  naturalSpendingFixturePlanBytes.toString("utf8").replace(/^\uFEFF/, ""),
);
// The candidate WAV lives in private local evidence. Keep a missing file from
// tearing down the whole module: only the binding test depends on the bytes.
const naturalSpendingWavBytes = await readFile(
  resolve(
    projectRoot,
    ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
  ),
).catch(() => null);
const generalMeetingFixtureBytes = await readFile(
  resolve(
    projectRoot,
    "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json",
  ),
);
const generalMeetingFixture = JSON.parse(
  generalMeetingFixtureBytes.toString("utf8").replace(/^\uFEFF/, ""),
);
const marker = `sha256:${"a".repeat(64)}`;
const meetingUrl = "https://meet.google.com/abc-defg-hij";
const action = structuredClone(fixture.expected.tool.arguments);
const BLANK_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8l8AAAAASUVORK5CYII=",
  "base64",
);

function generalMeetingEvaluatorRun() {
  const validated = validateGeneralMeetingCompanionFixture(generalMeetingFixture);
  const sourceAudioStartedAtMs = 500_000;
  const state = createGeneralMeetingCompanionState();
  const attempts = [];
  const committedCalls = [];
  for (const [index, expected] of validated.allowedCalls.entries()) {
    const providerArguments = structuredClone(expected.modelArguments);
    const receivedAtMs = sourceAudioStartedAtMs + expected.effectiveAnchorEndMs + 10;
    const invoked = state.invoke(expected.name, providerArguments, {
      applicationRequestId: expected.applicationRequestId,
    });
    assert.equal(invoked.ok, true);
    attempts.push({
      ordinal: index + 1,
      name: expected.name,
      arguments: providerArguments,
      providerArguments,
      applicationInjected: { request_id: expected.applicationRequestId },
      applicationInjections: { request_id: expected.applicationRequestId },
      applicationRequestId: expected.applicationRequestId,
      canonicalArguments: structuredClone(expected.arguments),
      receivedAtMs,
      effectiveReadyAtMs: sourceAudioStartedAtMs + expected.effectiveAnchorEndMs,
      code: "committed",
      committed: true,
      receipt: structuredClone(invoked.receipt),
    });
    committedCalls.push({
      name: expected.name,
      arguments: structuredClone(expected.arguments),
      committedAt: receivedAtMs + 1,
      receipt: structuredClone(invoked.receipt),
    });
  }
  state.stop();
  const communications = validated.allowedCalls.map((expected, index) => ({
    kind: "completion",
    text: `Completed ${expected.name} ${index + 1}.`,
    intent: expected.name,
    verifiedResult: structuredClone(expected.arguments),
    visible: true,
  }));
  const expectedChatTexts = communications.map((entry) => entry.text);
  const point = (observedAtMs) => ({
    observedAtMs,
    messages: expectedChatTexts.map((text) => ({
      requestedText: text,
      observedText: `🤖 UsefulNote: ${text}`,
      matchCount: 1,
    })),
    extension: {
      panelVisible: true,
      toggleVisible: true,
      statusVisible: true,
      toggleText: "Start",
      statusText: "Stopped.",
    },
  });
  const screenshotCapture = validateGeneralMeetingScreenshotCapture(
    {
      bytes: BLANK_PNG,
      domObservation: {
        expectedChatTexts,
        before: point(sourceAudioStartedAtMs + validated.durationMs + 20),
        after: point(sourceAudioStartedAtMs + validated.durationMs + 30),
      },
    },
    expectedChatTexts,
  );
  return {
    fixture: validated,
    run: {
      taskKind: "general_meeting_companion",
      fixtureId: validated.fixtureId,
      routeId: "openai-realtime-direct",
      sourceAudioStartedAtMs,
      generalCompanionState: {
        committedCalls,
        attempts,
        expectedCalls: structuredClone(validated.allowedCalls),
        state: state.snapshot(),
      },
      communications,
      completion: {
        inputComplete: true,
        stopRequested: true,
        stopped: true,
        providerClosed: true,
        communicationsDrained: true,
        resourcesReleased: true,
        pendingOperations: 0,
      },
      evidence: {
        class: "real_meet_e2e",
        claims: { googleMeetTested: true, productionExtensionTested: true },
        meet: {
          screenshot: {
            path: ".local/evidence/UN-007-live-meet-action/v3.chat.png",
            sha256: screenshotCapture.sha256,
            byteLength: screenshotCapture.byteLength,
            chatMessagesVisible: screenshotCapture.chatMessagesVisible,
            extensionStateVisible: screenshotCapture.extensionStateVisible,
            domObservation: screenshotCapture.domObservation,
            domObservationSha256: screenshotCapture.domObservationSha256,
          },
        },
      },
    },
  };
}

function pcmWav({ sampleRate = 8000, durationMs = fixture.durationMs } = {}) {
  const dataBytes = Math.round((sampleRate * durationMs) / 1000) * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVE", 8, "ascii");
  bytes.write("fmt ", 12, "ascii");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "ascii");
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pcmBytesForDuration(durationMs, sampleRate) {
  return Math.ceil((durationMs * sampleRate) / 1000) * 2;
}

function evidenceHarness(routeId = "openai-live-delegated") {
  const sourceAt = 100_000;
  const decisionAt = sourceAt + fixture.expected.decisionAnchor.endMs;
  const perceptionAt = decisionAt + 20;
  const receivedAt = perceptionAt + 10;
  const committedAt = receivedAt + 20;
  const resultAt = committedAt + 10;
  const ready = {
    version: 1,
    type: "ready",
    runId: "action-run-1",
    sessionId: "session-1",
    eventId: "session-1:1",
    atMs: 99_100,
    routeId,
    taskKind: "action_item",
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    model: ROUTE_MATRIX[routeId].model,
    ...(ROUTE_MATRIX[routeId].backendModel
      ? { backendModel: ROUTE_MATRIX[routeId].backendModel }
      : {}),
  };
  const inputAudioBytes = pcmBytesForDuration(
    fixture.durationMs + SOURCE_TAIL_MS,
    ready.inputSampleRate,
  );
  const sourceEvent = {
    version: 1,
    type: "event",
    runId: "action-run-1",
    sessionId: "session-1",
    eventId: "session-1:2",
    atMs: sourceAt,
    event: { type: "source_audio_started", atMs: sourceAt },
  };
  const provider = (eventId, data) => ({
    version: 1,
    type: "event",
    runId: "action-run-1",
    sessionId: "session-1",
    eventId,
    atMs: data.at,
    event: { type: "provider", data },
  });
  const perceptionEvent =
    routeId === "openai-live-delegated"
      ? provider("session-1:3", {
          type: "delegation.received",
          routeId,
          at: perceptionAt,
          target: "responses",
          offsetMs: fixture.expected.decisionAnchor.endMs + 10,
          correlation: {
            delegationId: "delegation-1",
            responseId: "response-1",
          },
        })
      : provider("session-1:3", {
          type: "input.transcript",
          routeId,
          at: perceptionAt,
          text: "Correction. Jon owns the migration checklist and it is due Friday the eighteenth.",
          isFinal: true,
          correlation: { itemId: "input-8" },
        });
  const sidecarCommunications = [
    {
      eventId: "session-1:clarify",
      kind: "clarification",
      text: "Who should own the finance follow-up, and when is it due?",
      requestedFields: ["owner", "due_date"],
      createdAtMs: 126_500,
      status: "delivered",
      deliveredAtMs: 126_600,
    },
    {
      eventId: "session-1:ack",
      kind: "acknowledgement",
      text: "Yes, I’ll add “Update the migration checklist” for Jon, due September 18, 2026.",
      intent: action,
      createdAtMs: receivedAt + 1,
      status: "delivered",
      deliveredAtMs: receivedAt + 5,
    },
    {
      eventId: "session-1:done",
      kind: "completion",
      text: "I added “Update the migration checklist” for Jon, due September 18, 2026.",
      intent: action,
      verifiedResult: action,
      createdAtMs: committedAt + 1,
      status: "delivered",
      deliveredAtMs: committedAt + 5,
    },
  ];
  const snapshot = {
    schemaVersion: 1,
    protocolVersion: 1,
    runId: "action-run-1",
    sessionId: "session-1",
    fixtureId: fixture.fixtureId,
    taskKind: "action_item",
    routeId,
    status: "closed",
    startedAtMs: 99_000,
    sourceAudioStartedAtMs: sourceAt,
    decisionReadyAtMs: decisionAt,
    decisionAnchorEndMs: fixture.expected.decisionAnchor.endMs,
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    input: {
      audioChunks: 500,
      audioBytes: inputAudioBytes,
      audioFinished: true,
      finalTranscripts: ROUTE_MATRIX[routeId].kind === "transcript-cascade" ? 1 : 0,
    },
    action: {
      schemaVersion: 1,
      tool: fixture.expected.tool.name,
      decisionReadyAtMs: decisionAt,
      items: [action],
      attempts: [
        {
          tool: fixture.expected.tool.name,
          arguments: action,
          atMs: committedAt,
          outcome: "committed",
          code: "action_committed",
          mutated: true,
        },
      ],
      events: [
        {
          type: "tool_attempt_resolved",
          code: "action_committed",
          mutated: true,
          atMs: committedAt,
        },
      ],
      counters: {
        attempted: 1,
        mutationsCommitted: 1,
        events: 1,
        droppedAttempts: 0,
        droppedEvents: 0,
      },
    },
    events: [
      ready,
      sourceEvent,
      perceptionEvent,
      {
        version: 1,
        type: "event",
        runId: "action-run-1",
        sessionId: "session-1",
        eventId: "session-1:4",
        atMs: receivedAt,
        event: {
          type: "tool_call_received",
          name: fixture.expected.tool.name,
          relatedCallId: "call-1",
          receivedAtMs: receivedAt,
          arguments: action,
        },
      },
      {
        version: 1,
        type: "event",
        runId: "action-run-1",
        sessionId: "session-1",
        eventId: "session-1:5",
        atMs: committedAt,
        event: {
          type: "tool_execution",
          name: fixture.expected.tool.name,
          relatedCallId: "call-1",
          receivedAtMs: receivedAt,
          committedAtMs: committedAt,
          mutationApplied: true,
          resultCode: "action_committed",
        },
      },
      provider("session-1:6", {
        type: "tool.result.sent",
        routeId,
        at: resultAt,
        name: fixture.expected.tool.name,
        execution: {
          ok: true,
          result: { code: "action_committed", item: action },
          committedAt,
          mutationApplied: true,
        },
        correlation: { callId: "call-1" },
      }),
      {
        version: 1,
        type: "event",
        runId: "action-run-1",
        sessionId: "session-1",
        eventId: "session-1:7",
        atMs: sourceAt + fixture.durationMs + 50,
        event: { type: "input_finished", audioChunks: 500, audioBytes: inputAudioBytes },
      },
    ],
    communications: sidecarCommunications,
    counters: {
      outboundEvents: 12,
      toolCalls: 1,
      pendingCommunications: 0,
      droppedEvents: 0,
      droppedCommunications: 0,
    },
  };
  const extensionCommunications = sidecarCommunications.map((entry) => ({
    ...entry,
    requestedAtMs: entry.createdAtMs,
    visible: true,
  }));
  const completion = {
    version: 1,
    type: "complete",
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    eventId: "session-1:complete",
    atMs: sourceAt + fixture.durationMs + 100,
    reason: "stopped",
    drain: {
      provider: { drained: true, timedOut: false, closeObserved: true },
      communications: { drained: true, timedOut: false },
    },
    snapshot,
  };
  const sessionState = {
    sessionId: snapshot.sessionId,
    mode: "action",
    status: "stopped",
    running: false,
    action: {
      routeId,
      taskKind: "action_item",
      runId: snapshot.runId,
      inputSampleRate: ready.inputSampleRate,
      model: ready.model,
      backendModel: ready.backendModel || null,
      communications: extensionCommunications,
      completion,
      snapshot,
    },
  };
  const chatObservation = {
    observedAtMs: sourceAt + fixture.durationMs + 80,
    messages: sidecarCommunications.map((entry) => ({
      text: entry.text,
      visible: true,
      observedAtMs: sourceAt + fixture.durationMs + 80,
    })),
  };
  const sourceBinding = {
    fixtureRecord: {
      path: "tools/meeting-eval/fixtures/action-meeting-v1.json",
      sha256: "b".repeat(64),
      byteLength: 100,
    },
    wavRecord: {
      path: fixture.sourceAudio.path,
      sha256: fixture.sourceAudio.sha256,
      byteLength: 1000,
    },
    wavMetadata: { durationMs: fixture.durationMs, sampleRate: 48_000 },
    extensionMarker: marker,
    extensionTreeSha256: "c".repeat(64),
    extensionIntervalFingerprintSha256: "d".repeat(64),
    fixture: structuredClone(fixture),
    wavBytes: Buffer.from([1, 2]),
  };
  return {
    sourceAt,
    snapshot,
    sourceEvent,
    sidecarCommunications,
    extensionCommunications,
    completion,
    sessionState,
    chatObservation,
    sourceBinding,
    firstAudible: { event: sourceEvent, observedAtMs: sourceAt + 10 },
    start: {
      clicked: true,
      visible: true,
      runId: snapshot.runId,
      sessionId: snapshot.sessionId,
      taskKind: "action_item",
      fixtureId: fixture.fixtureId,
    },
    inputCompletedAtMs: sourceAt + fixture.durationMs,
    stop: {
      clicked: true,
      visible: true,
      clickedAtMs: sourceAt + fixture.durationMs + 50,
      observedAtMs: sourceAt + fixture.durationMs + 100,
      state: sessionState,
    },
    cleanup: { resourcesReleased: true },
    sidecarCleanup: { timedOut: false, connectionsBeforeClose: 0 },
  };
}

function summaryEvidenceHarness(routeId = "openai-live-transcribe-cascade") {
  const sourceAt = 300_000;
  const decisionAt =
    sourceAt + summaryFixture.summaryRequest.endMs - summaryFixture.sourceAudio.leadInMs;
  const perceptionAt = decisionAt + 20;
  const receivedAt = perceptionAt + 10;
  const committedAt = receivedAt + 20;
  const resultAt = committedAt + 10;
  const state = createMeetingSummaryState({
    clock: () => committedAt,
    decisionReadyAtMs: decisionAt,
  });
  assert.equal(state.createMeetingSummary(EXPECTED_MEETING_SUMMARY).ok, true);
  const summaryState = state.snapshot();
  const envelope = (eventId, atMs, event) => ({
    version: 1,
    type: "event",
    runId: "summary-run-1",
    sessionId: "summary-session-1",
    eventId,
    atMs,
    event,
  });
  const ready = {
    version: 1,
    type: "ready",
    runId: "summary-run-1",
    sessionId: "summary-session-1",
    eventId: "summary-session-1:1",
    atMs: sourceAt - 100,
    routeId,
    taskKind: "meeting_summary",
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    model: ROUTE_MATRIX[routeId].model,
    ...(ROUTE_MATRIX[routeId].backendModel
      ? { backendModel: ROUTE_MATRIX[routeId].backendModel }
      : {}),
  };
  const inputAudioBytes = pcmBytesForDuration(
    summaryFixture.durationMs - summaryFixture.sourceAudio.leadInMs + SOURCE_TAIL_MS,
    ready.inputSampleRate,
  );
  const sourceEvent = envelope("summary-session-1:2", sourceAt, {
    type: "source_audio_started",
    atMs: sourceAt,
  });
  const communicationText = renderMeetingSummaryChat(summaryState);
  const sidecarCommunications = [
    {
      eventId: "summary-session-1:done",
      kind: "completion",
      text: communicationText,
      verifiedResult: structuredClone(EXPECTED_MEETING_SUMMARY),
      createdAtMs: resultAt,
      status: "delivered",
      deliveredAtMs: resultAt + 5,
    },
  ];
  const snapshot = {
    schemaVersion: 1,
    protocolVersion: 1,
    runId: "summary-run-1",
    sessionId: "summary-session-1",
    fixtureId: summaryFixture.fixtureId,
    taskKind: "meeting_summary",
    routeId,
    status: "closed",
    startedAtMs: sourceAt - 200,
    sourceAudioStartedAtMs: sourceAt,
    decisionReadyAtMs: decisionAt,
    decisionAnchorEndMs: summaryFixture.summaryRequest.endMs - summaryFixture.sourceAudio.leadInMs,
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    input: {
      audioChunks: 500,
      audioBytes: inputAudioBytes,
      audioFinished: true,
      finalTranscripts: 1,
    },
    action: summaryState,
    events: [
      ready,
      sourceEvent,
      envelope("summary-session-1:3", perceptionAt, {
        type: "provider",
        data: {
          type: "input.transcript",
          routeId,
          at: perceptionAt,
          text: "UsefulNote, please summarize this meeting in the chat.",
          isFinal: true,
          correlation: { itemId: "summary-input" },
        },
      }),
      envelope("summary-session-1:4", receivedAt, {
        type: "tool_call_received",
        name: SUMMARY_TOOL_NAME,
        relatedCallId: "summary-call-1",
        receivedAtMs: receivedAt,
        arguments: structuredClone(EXPECTED_MEETING_SUMMARY),
      }),
      envelope("summary-session-1:5", committedAt, {
        type: "tool_execution",
        name: SUMMARY_TOOL_NAME,
        relatedCallId: "summary-call-1",
        receivedAtMs: receivedAt,
        committedAtMs: committedAt,
        mutationApplied: true,
        resultCode: "summary_committed",
      }),
      envelope("summary-session-1:6", resultAt, {
        type: "provider",
        data: {
          type: "tool.result.sent",
          routeId,
          at: resultAt,
          name: SUMMARY_TOOL_NAME,
          execution: {
            ok: true,
            result: { code: "summary_committed", item: EXPECTED_MEETING_SUMMARY },
            committedAt,
            mutationApplied: true,
          },
          correlation: { callId: "summary-call-1" },
        },
      }),
      envelope(
        "summary-session-1:7",
        sourceAt + summaryFixture.durationMs - summaryFixture.sourceAudio.leadInMs + 20,
        {
          type: "input_finished",
          audioChunks: 500,
          audioBytes: inputAudioBytes,
        },
      ),
    ],
    communications: sidecarCommunications,
    counters: {
      outboundEvents: 8,
      toolCalls: 1,
      pendingCommunications: 0,
      droppedEvents: 0,
      droppedCommunications: 0,
    },
  };
  const extensionCommunications = sidecarCommunications.map((entry) => ({
    ...entry,
    requestedAtMs: entry.createdAtMs,
    visible: true,
  }));
  const completion = {
    version: 1,
    type: "complete",
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    eventId: "summary-session-1:complete",
    atMs: sourceAt + summaryFixture.durationMs + 100,
    reason: "stopped",
    drain: {
      provider: { drained: true, timedOut: false, closeObserved: true },
      communications: { drained: true, timedOut: false },
    },
    snapshot,
  };
  const sessionState = {
    sessionId: snapshot.sessionId,
    mode: "action",
    status: "stopped",
    running: false,
    action: {
      routeId,
      taskKind: "meeting_summary",
      runId: snapshot.runId,
      inputSampleRate: ready.inputSampleRate,
      model: ready.model,
      backendModel: ready.backendModel || null,
      communications: extensionCommunications,
      completion,
      snapshot,
    },
  };
  const chatObservation = {
    observedAtMs: sourceAt + summaryFixture.durationMs + 80,
    messages: [{ text: communicationText, visible: true }],
  };
  const sourceBinding = {
    fixtureRecord: {
      path: "tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json",
      sha256: "e".repeat(64),
      byteLength: 100,
    },
    wavRecord: {
      path: summaryFixture.sourceAudio.path,
      sha256: summaryFixture.sourceAudio.sha256,
      byteLength: summaryFixture.sourceAudio.byteLength,
    },
    wavMetadata: { durationMs: summaryFixture.durationMs, sampleRate: 48_000 },
    extensionMarker: marker,
    extensionTreeSha256: "c".repeat(64),
    extensionIntervalFingerprintSha256: "d".repeat(64),
    fixture: structuredClone(summaryFixture),
    wavBytes: Buffer.from([1, 2]),
  };
  return {
    sourceAt,
    snapshot,
    sourceEvent,
    sidecarCommunications,
    extensionCommunications,
    completion,
    sessionState,
    chatObservation,
    sourceBinding,
    firstAudible: { event: sourceEvent, observedAtMs: sourceAt + 10 },
    start: {
      clicked: true,
      visible: true,
      runId: snapshot.runId,
      sessionId: snapshot.sessionId,
      taskKind: "meeting_summary",
      fixtureId: summaryFixture.fixtureId,
    },
    inputCompletedAtMs: sourceAt + summaryFixture.durationMs - summaryFixture.sourceAudio.leadInMs,
    stop: {
      clicked: true,
      visible: true,
      clickedAtMs: sourceAt + summaryFixture.durationMs + 50,
      observedAtMs: sourceAt + summaryFixture.durationMs + 100,
      state: sessionState,
    },
    cleanup: { resourcesReleased: true },
    sidecarCleanup: { timedOut: false, connectionsBeforeClose: 0 },
  };
}

describe("UN-007 real-Meet action proof CLI and route contract", () => {
  it("uses the browser tool's pinned extension-capable Puppeteer runtime", () => {
    assert.equal(BROWSER_PUPPETEER_VERSION, "25.10.0");
  });

  const baseArgs = [
    "--meeting-url",
    meetingUrl,
    "--route",
    "openai-live-delegated",
    "--expected-extension-marker",
    marker,
    "--host-observation",
    "browser_plugin_signed_in_host",
    "--browser-endpoint",
    "ws://127.0.0.1:9222/devtools/browser/task-controlled",
    "--output",
    ".local/evidence/UN-007-live-meet-action/run.json",
  ];

  it("accepts one exact route and one task-controlled browser attachment", () => {
    const parsed = parseCliArgs(baseArgs);
    assert.equal(parsed.route, "openai-live-delegated");
    assert.equal(parsed["task-kind"], "action_item");
    assert.match(parsed.fixture, /natural-named-action-meeting-v2\.json$/);
    assert.equal(parsed["expected-extension-marker"], marker);
    assert.equal(parsed["host-observation"], "browser_plugin_signed_in_host");
    assert.equal(parsed["browser-profile"], undefined);
    assert.equal(validateMeetingUrl(meetingUrl).code, "abc-defg-hij");
  });

  it("selects the separate canonical fixture for --task-kind meeting_summary", () => {
    const parsed = parseCliArgs([...baseArgs, "--task-kind", "meeting_summary"]);
    assert.equal(parsed["task-kind"], "meeting_summary");
    assert.match(parsed.fixture, /natural-named-summary-meeting-v1\.json$/);
    assert.throws(() => parseCliArgs([...baseArgs, "--task-kind", "other"]), /--task-kind must be/);
  });

  it("selects the approved UN-276 safe-local fixture", () => {
    const parsed = parseCliArgs([...baseArgs, "--task-kind", "safe_local_tools"]);
    assert.equal(parsed["task-kind"], "safe_local_tools");
    assert.match(parsed.fixture, /un276-spending-model-plan-v1\.json$/);
  });

  it("rejects fallback-style multiple controls and malformed meeting identity", () => {
    assert.throws(
      () => parseCliArgs([...baseArgs, "--browser-profile", "usefulnote-extension"]),
      /either --browser-endpoint or --browser-profile/,
    );
    assert.throws(
      () => parseCliArgs(baseArgs.with(baseArgs.indexOf("openai-live-delegated"), "unknown")),
      /--route must be one of/,
    );
    assert.throws(
      () => validateMeetingUrl(`${meetingUrl}?authuser=0`),
      /exact Google Meet code URL/,
    );
    assert.throws(
      () =>
        parseCliArgs(
          baseArgs.with(baseArgs.indexOf("browser_plugin_signed_in_host"), "unverified_host"),
        ),
      /--host-observation must be/,
    );
  });

  it("pins all six serious candidates and their exact current models", () => {
    assert.deepEqual(Object.keys(ROUTE_MATRIX), [
      "openai-live-delegated",
      "openai-realtime-direct",
      "openai-live-transcribe-cascade",
      "openai-whisper-cascade",
      "assemblyai-cascade",
      "gemini-live-direct",
    ]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(ROUTE_MATRIX).map(([id, value]) => [id, value.model])),
      {
        "openai-live-delegated": "gpt-live-1",
        "openai-realtime-direct": "gpt-realtime-2.1",
        "openai-live-transcribe-cascade": "gpt-live-transcribe",
        "openai-whisper-cascade": "gpt-realtime-whisper",
        "assemblyai-cascade": "universal-3-5-pro",
        "gemini-live-direct": "gemini-3.1-flash-live-preview",
      },
    );
  });

  it("pins the action, summary, activation, safe-local, and general-meeting fixture contracts", () => {
    assert.deepEqual(Object.keys(APPROVED_MEETING_FIXTURES), [
      "natural-named-action-meeting-v2",
      "activation-named-resolved-v1",
      "activation-ambient-committed-v1",
      "activation-named-unresolved-v1",
      "activation-non-action-bundle-v1",
      "natural-named-summary-meeting-v1",
      "un276-spending-model-plan-v1",
      "un276-natural-spending-v1",
      "un007-elevenlabs-multiaction-clear-v3-selected",
    ]);
    assert.equal(APPROVED_MEETING_FIXTURES["natural-named-action-meeting-v2"].leadInMs, 450);
    assert.equal(APPROVED_MEETING_FIXTURES["activation-named-resolved-v1"].leadInMs, 500);
    assert.equal(
      APPROVED_MEETING_FIXTURES["natural-named-summary-meeting-v1"].taskKind,
      "meeting_summary",
    );
    assert.deepEqual(APPROVED_MEETING_FIXTURES["un276-spending-model-plan-v1"], {
      taskKind: "safe_local_tools",
      planSha256: "3f0df2f270b5d6841184368303ca34e6817abc2457631b15c22ca7c3cd019f4a",
      planSemanticSha256: "212a794f434cf2f74a322e37d22de105f71ecc1d3cc93fea18e011ea88acc2fd",
      sha256: "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0",
      byteLength: 10_798_988,
      durationMs: 112_489,
      sampleRate: 48_000,
      leadInMs: 650,
      decisionAnchorEndMs: 106_046.5,
      progressiveAnchors: [
        { id: "search-request", tool: "search_project_files", endMs: 21_579.875 },
        { id: "base-platform-commit", tool: "upsert_spending_model_component", endMs: 39_147.5 },
        { id: "usage-initial-commit", tool: "upsert_spending_model_component", endMs: 44_960.375 },
        { id: "implementation-commit", tool: "upsert_spending_model_component", endMs: 59_803.188 },
        {
          id: "usage-final-correction-and-share",
          tool: "upsert_spending_model_component",
          endMs: 106_046.5,
        },
      ],
      evidenceClass: "local_sapi_diagnostic_only",
      listeningQaAccepted: false,
      acceptanceRecord: null,
      sourcePath:
        ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav",
    });
    assert.equal(
      createHash("sha256").update(safeLocalFixturePlanBytes).digest("hex"),
      APPROVED_MEETING_FIXTURES["un276-spending-model-plan-v1"].planSha256,
    );
    assert.deepEqual(APPROVED_MEETING_FIXTURES["un276-natural-spending-v1"], {
      taskKind: "safe_local_tools",
      planSha256: "bdb1dcb7c8576379b3bb225388d7485bbe4970c90cd6c1b0b9c57e198fdb2246",
      planSemanticSha256: "f844f53f279a394806dc990e14e6db875773fa81a3c88b3bdc8b0a47ce893043",
      sha256: "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
      byteLength: 5_281_964,
      durationMs: 110_040,
      sampleRate: 24_000,
      leadInMs: 94.792,
      decisionAnchorEndMs: 106_160.208,
      progressiveAnchors: [
        { id: "search-request", tool: "search_project_files", endMs: 19_700.208 },
        { id: "base-platform-commit", tool: "upsert_spending_model_component", endMs: 45_440.208 },
        { id: "usage-initial-commit", tool: "upsert_spending_model_component", endMs: 55_280.208 },
        {
          id: "implementation-commit",
          tool: "upsert_spending_model_component",
          endMs: 72_700.208,
        },
        {
          id: "usage-final-correction-and-share",
          tool: "upsert_spending_model_component",
          endMs: 106_160.208,
        },
      ],
      evidenceClass: "controlled_synthetic_natural_candidate",
      listeningQaAccepted: false,
      acceptanceRecord:
        "work/messages/UN-276-owner-natural-fixture-attempt2-audible-acceptance-20260914T165300Z.json",
      sourcePath: ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
    });
    assert.equal(
      createHash("sha256").update(naturalSpendingFixturePlanBytes).digest("hex"),
      APPROVED_MEETING_FIXTURES["un276-natural-spending-v1"].planSha256,
    );
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(JSON.stringify(naturalSpendingFixturePlan), "utf8"))
        .digest("hex"),
      APPROVED_MEETING_FIXTURES["un276-natural-spending-v1"].planSemanticSha256,
    );
    // Every registered anchor is the aligned WAV offset minus the measured
    // lead-in, so the sidecar can gate from the first audible source sample.
    const wavRelativeAnchorEndMs = [19_795, 45_535, 55_375, 72_795, 106_255];
    const natural = APPROVED_MEETING_FIXTURES["un276-natural-spending-v1"];
    assert.deepEqual(
      natural.progressiveAnchors.map((anchor) => anchor.endMs),
      wavRelativeAnchorEndMs.map((endMs) => Number((endMs - natural.leadInMs).toFixed(3))),
    );
    assert.equal(natural.decisionAnchorEndMs, natural.progressiveAnchors.at(-1).endMs);
    assert.equal(
      natural.progressiveAnchors.every(
        (anchor, index) =>
          index === 0 || anchor.endMs > natural.progressiveAnchors[index - 1].endMs,
      ),
      true,
    );
    assert.deepEqual(APPROVED_MEETING_FIXTURES["un007-elevenlabs-multiaction-clear-v3-selected"], {
      taskKind: "general_meeting_companion",
      planSha256: "72cb57fa226e152fa0161fc1149d76dbf930ed14f4efd68c79c504dd51cb8477",
      planSemanticSha256: "ec46c319e041c43012e5f878bbeaea26d89676e6275a93d52cc385f6333b76e2",
      sha256: "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20",
      byteLength: 5_399_084,
      durationMs: 112_480,
      sampleRate: 24_000,
      leadInMs: 0,
      decisionAnchorEndMs: 108_575,
      requiredTranscriptAnchors: [
        "provider cost plan with one cost plan tab",
        "banner could slip to next sprint",
        "staging handled 50 at a time",
        "production has to stay at 25",
        "retry breakdown Wednesday",
        "sign in copy can wait until support replies",
        "concise recap of where we landed",
      ],
      sourcePath:
        ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/dialogue.wav",
    });
    assert.equal(
      createHash("sha256").update(generalMeetingFixtureBytes).digest("hex"),
      APPROVED_MEETING_FIXTURES["un007-elevenlabs-multiaction-clear-v3-selected"].planSha256,
    );
    assert.equal(LEGACY_ACTION_STOP_WAIT_MS, 45_000);
    assert.equal(GENERAL_MEETING_STOP_WAIT_MS, 130_000);
  });
});

describe("source, first-audible, timeline, and model binding", () => {
  it("validates and scores the exact V3 ordered general-companion contract", () => {
    const { fixture: validated, run } = generalMeetingEvaluatorRun();
    assert.equal(validated.fixtureId, "un007-elevenlabs-multiaction-clear-v3-selected");
    assert.deepEqual(
      validated.allowedCalls.map((call) => [
        call.name,
        call.applicationRequestId,
        call.effectiveAnchorEndMs,
      ]),
      [
        ["create_spreadsheet_workbook", "un007-elevenlabs-v3-provider-cost-workbook", 35_510],
        ["create_jira_ticket", "un007-elevenlabs-v3-production-batch-bug", 68_085],
        ["upsert_action_item", "un007-elevenlabs-v3-retry-breakdown-action", 89_260],
        ["create_meeting_summary", "un007-elevenlabs-v3-meeting-recap", 108_575],
      ],
    );
    const accepted = evaluateGeneralMeetingCompanionRun(run, generalMeetingFixture);
    assert.equal(accepted.acceptance.pass, true);
    assert.equal(accepted.observed.rawToolCalls.length, 4);
    assert.equal(accepted.observed.applicationInjections.length, 4);
    assert.equal(accepted.observed.receipts.length, 4);
    assert.equal(
      accepted.observed.perCallLatency.every((entry) => entry.pass),
      true,
    );
    assert.equal(accepted.gates.find((gate) => gate.id === "screenshot_binding").pass, true);

    const screenshotDrift = structuredClone(run);
    screenshotDrift.evidence.meet.screenshot.domObservation.after.messages[0].observedText =
      "🤖 UsefulNote: A different completion.";
    assert.equal(
      evaluateGeneralMeetingCompanionRun(screenshotDrift, generalMeetingFixture).gates.find(
        (gate) => gate.id === "screenshot_binding",
      ).pass,
      false,
    );

    const providerOwnedId = structuredClone(run);
    providerOwnedId.generalCompanionState.attempts[0].providerArguments.request_id =
      "provider-owned";
    assert.equal(
      evaluateGeneralMeetingCompanionRun(providerOwnedId, generalMeetingFixture).gates.find(
        (gate) => gate.id === "application_owned_request_ids",
      ).pass,
      false,
    );

    const premature = structuredClone(run);
    premature.generalCompanionState.attempts[2].receivedAtMs =
      run.sourceAudioStartedAtMs + validated.allowedCalls[2].effectiveAnchorEndMs - 1;
    assert.equal(
      evaluateGeneralMeetingCompanionRun(premature, generalMeetingFixture).gates.find(
        (gate) => gate.id === "per_call_source_latency",
      ).pass,
      false,
    );
  });

  it("rejects semantic drift from the fixed V3 registry entry", () => {
    const changed = structuredClone(generalMeetingFixture);
    changed.expected.calls[0].decisionAnchorEndMs += 1;
    assert.throws(() => validateGeneralMeetingCompanionFixture(changed), /frozen content/);
  });

  it("rejects a valid blank PNG when its immediate DOM observation misses expected chat", () => {
    const expectedChatTexts = ["I created the requested workbook."];
    const point = (observedAtMs, observedText) => ({
      observedAtMs,
      messages: [
        {
          requestedText: expectedChatTexts[0],
          observedText,
          matchCount: observedText ? 1 : 0,
        },
      ],
      extension: {
        panelVisible: true,
        toggleVisible: true,
        statusVisible: true,
        toggleText: "Start",
        statusText: "Stopped.",
      },
    });
    assert.throws(
      () =>
        validateGeneralMeetingScreenshotCapture(
          {
            bytes: BLANK_PNG,
            domObservation: {
              expectedChatTexts,
              before: point(100, null),
              after: point(101, "🤖 UsefulNote: A different message."),
            },
          },
          expectedChatTexts,
        ),
      /expected Meet chat/,
    );

    const bound = validateGeneralMeetingScreenshotCapture(
      {
        bytes: BLANK_PNG,
        domObservation: {
          expectedChatTexts,
          before: point(100, `🤖 UsefulNote: ${expectedChatTexts[0]}`),
          after: point(101, `🤖 UsefulNote: ${expectedChatTexts[0]}`),
        },
      },
      expectedChatTexts,
    );
    assert.equal(bound.chatMessagesVisible, true);
    assert.equal(bound.extensionStateVisible, true);
    assert.match(bound.domObservationSha256, /^[a-f0-9]{64}$/);
  });

  it("binds the frozen UN-276 plan to the exact rendered diagnostic WAV", async () => {
    const wavBytes = await readFile(
      resolve(
        projectRoot,
        ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav",
      ),
    );
    const binding = validateSourceBinding({
      fixture: safeLocalFixturePlan,
      wavBytes,
      wavRecord: {
        sha256: createHash("sha256").update(wavBytes).digest("hex"),
        byteLength: wavBytes.byteLength,
      },
    });
    assert.equal(binding.fixture.fixtureId, "un276-spending-model-plan-v1");
    assert.equal(
      binding.sha256,
      "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0",
    );
    assert.equal(binding.metadata.durationMs, 112_489);
    assert.equal(binding.metadata.sampleRate, 48_000);
  });

  it("normalizes and evaluates the exact UN-276 application-owned workbook contract", () => {
    const normalized = validateSafeLocalToolsFixture(safeLocalFixturePlan);
    assert.equal(normalized.fixtureId, "un276-spending-model-plan-v1");
    assert.equal(normalized.taskKind, "safe_local_tools");
    assert.deepEqual(normalized.decisionAnchor, {
      endMs: 106_046.5,
      progressive: [
        { id: "search-request", tool: "search_project_files", endMs: 21_579.875 },
        { id: "base-platform-commit", tool: "upsert_spending_model_component", endMs: 39_147.5 },
        { id: "usage-initial-commit", tool: "upsert_spending_model_component", endMs: 44_960.375 },
        { id: "implementation-commit", tool: "upsert_spending_model_component", endMs: 59_803.188 },
        {
          id: "usage-final-correction-and-share",
          tool: "upsert_spending_model_component",
          endMs: 106_046.5,
        },
      ],
    });
    assert.deepEqual(normalized.sourceAudio, {
      path: ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav",
      sha256: "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0",
      byteLength: 10_798_988,
      sampleRate: 48_000,
      channels: 1,
      bitsPerSample: 16,
      durationMs: 112_489,
      leadInMs: 650,
    });

    const artifact = {
      path: "outputs/un-276/un276-0123456789abcdef01234567/Spending Model Tracker.revision-0006.xlsx",
      bytes: 5_200,
      sha256: "a".repeat(64),
      revision: 6,
      rowCount: 3,
      verificationDigest: `sha256:${"b".repeat(64)}`,
    };
    const searchMatches = [{ path: "notes/item-276.json", lineNumber: 2 }];
    const providerExecutions = normalized.expectedOrderedToolCalls.map((call, index) => {
      const search = call.name === "search_project_files";
      const path = `outputs/un-276/un276-0123456789abcdef01234567/Spending Model Tracker.revision-${String(index + 1).padStart(4, "0")}.xlsx`;
      return {
        providerCallId: `provider-${index + 1}`,
        applicationInvocationId: `un276:0123456789ab:${String(index + 1).padStart(4, "0")}`,
        name: call.name,
        capabilityId: search ? "project.search" : call.name,
        completedAtMs: 2_000 + index,
        ok: true,
        mutationApplied: !search,
        value: search
          ? { query: call.arguments.query, matches: searchMatches }
          : { path, sha256: "c".repeat(64), finalized: false },
        verification: search
          ? { ok: true, resultCount: 1, digest: `sha256:${"d".repeat(64)}` }
          : { ok: true, path, sha256: "c".repeat(64) },
      };
    });
    const finalization = {
      phase: "application_finalization",
      providerCallId: null,
      applicationInvocationId: "un276:0123456789ab:0006",
      name: "upsert_spending_model_component",
      capabilityId: "upsert_spending_model_component",
      completedAtMs: 3_000,
      ok: true,
      mutationApplied: true,
      value: { ...artifact, finalized: true },
      verification: {
        ok: true,
        path: artifact.path,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        rowCount: artifact.rowCount,
        digest: artifact.verificationDigest,
      },
    };
    const run = {
      runId: "un276-eval-run",
      routeId: "openai-realtime-direct",
      taskKind: "safe_local_tools",
      fixtureId: normalized.fixtureId,
      sourceAudioStartedAtMs: 500,
      timeline: normalized.expectedOrderedToolCalls.map((call, index) => ({
        type: "tool_call_received",
        atMs: 1_000 + index,
        callId: `provider-${index + 1}`,
        tool: call.name,
        arguments: structuredClone(call.arguments),
      })),
      capabilityState: {
        grantProfileId: "un276-safe-local-v1",
        executions: [...providerExecutions, finalization],
        session: {
          workbook: {
            workbooks: [
              {
                finalized: true,
                revision: 6,
                rows: normalized.expectedFinalRows.map((row, index) => ({
                  ...row,
                  structureId: `spending-row-${index + 1}`,
                })),
              },
            ],
          },
        },
      },
      communications: [
        {
          kind: "acknowledgement",
          text: "Yes, I’ll create the spending-model workbook and keep it updated as the details settle.",
          visible: true,
          atMs: 1_500,
        },
        {
          kind: "completion",
          text: `I created the spending-model workbook here: ${artifact.path}. I applied the final corrections and verified the saved file. I also checked the current project and found the latest assumptions at ${searchMatches[0].path}:${searchMatches[0].lineNumber}.`,
          verifiedResult: artifact,
          visible: true,
          atMs: 3_100,
        },
      ],
      artifact: { ok: true, ...artifact },
      completion: {
        inputComplete: true,
        stopRequested: true,
        stopped: true,
        providerClosed: true,
        communicationsDrained: true,
        capabilitiesDrained: true,
        resourcesReleased: true,
        pendingOperations: 0,
      },
      evidence: {
        class: "real_meet_e2e",
        claims: { googleMeetTested: true, productionExtensionTested: true, providerTested: true },
      },
    };
    const accepted = evaluateSafeLocalToolsRun(run, safeLocalFixturePlan);
    assert.equal(accepted.diagnosticPass, true);
    assert.equal(accepted.milestoneAcceptanceEligible, false);
    assert.equal(accepted.acceptance.pass, false);
    assert.match(accepted.acceptance.reason, /diagnostic-only/);
    assert.equal(
      accepted.gates.find((gate) => gate.id === "progressive_per_call_timing").pass,
      true,
    );
    assert.equal(accepted.progressiveTiming.length, 5);

    const heldUntilFinalAnchor = structuredClone(run);
    heldUntilFinalAnchor.capabilityState.executions[0].completedAtMs = 500 + 106_046.5 + 1;
    const held = evaluateSafeLocalToolsRun(heldUntilFinalAnchor, safeLocalFixturePlan);
    assert.equal(held.diagnosticPass, false);
    assert.equal(held.gates.find((gate) => gate.id === "progressive_per_call_timing").pass, false);

    const prematureRejected = structuredClone(run);
    prematureRejected.capabilityState.executions.push({
      providerCallId: null,
      applicationInvocationId: null,
      name: "upsert_spending_model_component",
      receivedAtMs: 900,
      completedAtMs: 901,
      ok: false,
      code: "premature_call",
      mutationApplied: false,
    });
    const premature = evaluateSafeLocalToolsRun(prematureRejected, safeLocalFixturePlan);
    assert.equal(
      premature.gates.find((gate) => gate.id === "progressive_per_call_timing").pass,
      false,
    );

    const modelOwnedFinalization = structuredClone(run);
    modelOwnedFinalization.timeline[1].arguments.finalize = true;
    const rejected = evaluateSafeLocalToolsRun(modelOwnedFinalization, safeLocalFixturePlan);
    assert.equal(rejected.acceptance.pass, false);
    assert.equal(
      rejected.gates.find((gate) => gate.id === "application_owned_execution").pass,
      false,
    );

    const failedSearch = structuredClone(run);
    failedSearch.capabilityState.executions[0].ok = false;
    failedSearch.capabilityState.executions[0].verification.ok = false;
    const failedSearchResult = evaluateSafeLocalToolsRun(failedSearch, safeLocalFixturePlan);
    assert.equal(failedSearchResult.diagnosticPass, false);
    assert.equal(
      failedSearchResult.gates.find((gate) => gate.id === "verified_project_search").pass,
      false,
    );

    const failedWorkbook = structuredClone(run);
    failedWorkbook.capabilityState.executions[2].verification.ok = false;
    const failedWorkbookResult = evaluateSafeLocalToolsRun(failedWorkbook, safeLocalFixturePlan);
    assert.equal(failedWorkbookResult.diagnosticPass, false);
    assert.equal(
      failedWorkbookResult.gates.find((gate) => gate.id === "application_owned_execution").pass,
      false,
    );

    const missingSearch = structuredClone(run);
    missingSearch.capabilityState.executions.splice(0, 1);
    missingSearch.timeline.splice(0, 1);
    const missingSearchResult = evaluateSafeLocalToolsRun(missingSearch, safeLocalFixturePlan);
    assert.equal(missingSearchResult.diagnosticPass, false);
    assert.equal(
      missingSearchResult.gates.find((gate) => gate.id === "verified_project_search").pass,
      false,
    );
  });

  it("rejects changed UN-276 turn text and expected tool arguments", () => {
    const changedTurn = structuredClone(safeLocalFixturePlan);
    changedTurn.turns[2].text = `${changedTurn.turns[2].text} extra`;
    assert.throws(() => validateSafeLocalToolsFixture(changedTurn), /frozen content/);

    const changedArguments = structuredClone(safeLocalFixturePlan);
    changedArguments.expectedOrderedToolCalls[1].arguments.amount = 120_001;
    assert.throws(() => validateSafeLocalToolsFixture(changedArguments), /frozen content/);
  });

  it("normalizes the natural John-alias candidate and binds it to the attempt-2 WAV bytes", () => {
    const normalized = validateSafeLocalToolsFixture(naturalSpendingFixturePlan);
    assert.equal(normalized.fixtureId, "un276-natural-spending-v1");
    assert.equal(normalized.taskKind, "safe_local_tools");
    assert.equal(normalized.evidenceClass, "controlled_synthetic_natural_candidate");
    assert.equal(normalized.durationMs, 110_040);
    assert.deepEqual(normalized.applicationContext, {
      meetingDate: "2026-09-14",
      participantNames: ["Maya", "Priya", "John"],
      assistantAlias: "John",
    });
    assert.equal(normalized.renderPlan.turns.length, 24);
    assert.equal(normalized.expectedOrderedToolCalls.length, 5);
    assert.deepEqual(normalized.decisionAnchor, {
      endMs: 106_160.208,
      progressive: [
        { id: "search-request", tool: "search_project_files", endMs: 19_700.208 },
        { id: "base-platform-commit", tool: "upsert_spending_model_component", endMs: 45_440.208 },
        { id: "usage-initial-commit", tool: "upsert_spending_model_component", endMs: 55_280.208 },
        {
          id: "implementation-commit",
          tool: "upsert_spending_model_component",
          endMs: 72_700.208,
        },
        {
          id: "usage-final-correction-and-share",
          tool: "upsert_spending_model_component",
          endMs: 106_160.208,
        },
      ],
    });
    assert.deepEqual(normalized.sourceAudio, {
      path: ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
      sha256: "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
      byteLength: 5_281_964,
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
      durationMs: 110_040,
      leadInMs: 94.792,
    });

    assert.ok(
      Buffer.isBuffer(naturalSpendingWavBytes),
      "the attempt-2 candidate WAV must be present under .local/evidence",
    );
    const binding = validateSourceBinding({
      fixture: naturalSpendingFixturePlan,
      wavBytes: naturalSpendingWavBytes,
      wavRecord: {
        sha256: createHash("sha256").update(naturalSpendingWavBytes).digest("hex"),
        byteLength: naturalSpendingWavBytes.length,
      },
    });
    assert.equal(binding.fixture.fixtureId, "un276-natural-spending-v1");
    assert.equal(
      binding.sha256,
      "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
    );
    assert.equal(binding.metadata.sampleRate, 24_000);
    assert.equal(binding.metadata.channels, 1);
    assert.equal(Math.round(binding.metadata.durationMs), 110_040);
    assert.throws(
      () =>
        validateSourceBinding({
          fixture: naturalSpendingFixturePlan,
          wavBytes: naturalSpendingWavBytes,
          wavRecord: {
            sha256: "0".repeat(64),
            byteLength: naturalSpendingWavBytes.length,
          },
        }),
      /do not match the fixture binding/,
    );
  });

  it("scores the natural candidate at concept level and never marks it acceptance eligible", () => {
    const normalized = validateSafeLocalToolsFixture(naturalSpendingFixturePlan);
    // The model writes its own wording; only the declared concepts must survive.
    // The search call carries no notes and the second usage line declares an
    // empty concept list, so its notes must stay empty.
    const naturalNotes = [
      undefined,
      "Core platform access, flat monthly.",
      "",
      "Initial configuration plus a phased rollout.",
      "Corrected on the call; supersedes the earlier 20 per active user.",
    ];
    const rowNotes = {
      "Base platform": "Core platform access, flat monthly.",
      "Usage services": "Corrected on the call; supersedes the earlier 20 per active user.",
      Implementation: "Initial configuration plus a phased rollout.",
    };
    const artifact = {
      path: "outputs/un-276/un276-0123456789abcdef01234567/Spending Model Tracker.revision-0006.xlsx",
      bytes: 5_200,
      sha256: "a".repeat(64),
      revision: 6,
      rowCount: 3,
      verificationDigest: `sha256:${"b".repeat(64)}`,
    };
    const searchMatches = [
      { path: "tools/meeting-eval/fixtures/un276-natural-spending-v1.json", lineNumber: 3 },
    ];
    const buildRun = () => {
      const providerExecutions = normalized.expectedOrderedToolCalls.map((call, index) => {
        const search = call.name === "search_project_files";
        const path = `outputs/un-276/un276-0123456789abcdef01234567/Spending Model Tracker.revision-${String(index + 1).padStart(4, "0")}.xlsx`;
        return {
          providerCallId: `provider-${index + 1}`,
          applicationInvocationId: `un276:0123456789ab:${String(index + 1).padStart(4, "0")}`,
          name: call.name,
          capabilityId: search ? "project.search" : call.name,
          completedAtMs: 2_000 + index,
          ok: true,
          mutationApplied: !search,
          value: search
            ? { query: call.arguments.query, matches: searchMatches }
            : { path, sha256: "c".repeat(64), finalized: false },
          verification: search
            ? { ok: true, resultCount: 1, digest: `sha256:${"d".repeat(64)}` }
            : { ok: true, path, sha256: "c".repeat(64) },
        };
      });
      return {
        runId: "un276-natural-eval-run",
        routeId: "openai-realtime-direct",
        taskKind: "safe_local_tools",
        fixtureId: normalized.fixtureId,
        sourceAudioStartedAtMs: 500,
        timeline: normalized.expectedOrderedToolCalls.map((call, index) => {
          const args = structuredClone(call.arguments);
          const notes = naturalNotes[index];
          if (notes === undefined) delete args.notes;
          else args.notes = notes;
          return {
            type: "tool_call_received",
            atMs: 1_000 + index,
            callId: `provider-${index + 1}`,
            tool: call.name,
            arguments: args,
          };
        }),
        capabilityState: {
          grantProfileId: "un276-safe-local-v1",
          executions: [
            ...providerExecutions,
            {
              phase: "application_finalization",
              providerCallId: null,
              applicationInvocationId: "un276:0123456789ab:0006",
              name: "upsert_spending_model_component",
              capabilityId: "upsert_spending_model_component",
              completedAtMs: 3_000,
              ok: true,
              mutationApplied: true,
              value: { ...artifact, finalized: true },
              verification: {
                ok: true,
                path: artifact.path,
                bytes: artifact.bytes,
                sha256: artifact.sha256,
                rowCount: artifact.rowCount,
                digest: artifact.verificationDigest,
              },
            },
          ],
          session: {
            workbook: {
              workbooks: [
                {
                  finalized: true,
                  revision: 6,
                  rows: normalized.expectedFinalRows.map((row, index) => ({
                    component: row.component,
                    costBasis: row.costBasis,
                    amount: row.amount,
                    currency: row.currency,
                    notes: rowNotes[row.component],
                    structureId: `spending-row-${index + 1}`,
                  })),
                },
              ],
            },
          },
        },
        communications: [
          {
            kind: "acknowledgement",
            text: "Sure — I'll start the spending-model workbook and keep it current as you settle the numbers.",
            visible: true,
            atMs: 1_500,
          },
          {
            kind: "completion",
            text: `Here is the spending-model workbook: ${artifact.path}. I applied the usage correction and verified the saved file. The latest assumptions are at ${searchMatches[0].path}:${searchMatches[0].lineNumber}.`,
            verifiedResult: artifact,
            visible: true,
            atMs: 3_100,
          },
        ],
        artifact: { ok: true, ...artifact },
        completion: {
          inputComplete: true,
          stopRequested: true,
          stopped: true,
          providerClosed: true,
          communicationsDrained: true,
          capabilitiesDrained: true,
          resourcesReleased: true,
          pendingOperations: 0,
        },
        evidence: {
          class: "real_meet_e2e",
          claims: { googleMeetTested: true, productionExtensionTested: true, providerTested: true },
        },
      };
    };

    const accepted = evaluateSafeLocalToolsRun(buildRun(), naturalSpendingFixturePlan);
    assert.equal(accepted.fixtureId, "un276-natural-spending-v1");
    assert.equal(accepted.fixtureEvidenceClass, "controlled_synthetic_natural_candidate");
    assert.equal(accepted.diagnosticPass, true);
    assert.equal(accepted.progressiveTiming.length, 5);
    // Eligibility is a declared registry property: the owner audible-acceptance
    // record bound to the attempt-2 hash makes this fixture acceptance-eligible.
    assert.equal(accepted.milestoneAcceptanceEligible, true);
    assert.equal(accepted.acceptance.pass, true);
    assert.match(accepted.acceptance.reason, /acceptance-eligible fixture/);
    assert.equal(
      APPROVED_MEETING_FIXTURES["un276-natural-spending-v1"].acceptanceRecord,
      "work/messages/UN-276-owner-natural-fixture-attempt2-audible-acceptance-20260914T165300Z.json",
    );

    const missingConcept = buildRun();
    missingConcept.capabilityState.session.workbook.workbooks[0].rows[1].notes =
      "Updated on the call.";
    const missingConceptResult = evaluateSafeLocalToolsRun(
      missingConcept,
      naturalSpendingFixturePlan,
    );
    assert.equal(missingConceptResult.diagnosticPass, false);
    assert.equal(
      missingConceptResult.gates.find((gate) => gate.id === "corrected_workbook_state").pass,
      false,
    );

    const missingArgumentConcept = buildRun();
    missingArgumentConcept.timeline[1].arguments.notes = "Flat monthly.";
    const missingArgumentConceptResult = evaluateSafeLocalToolsRun(
      missingArgumentConcept,
      naturalSpendingFixturePlan,
    );
    assert.equal(
      missingArgumentConceptResult.gates.find((gate) => gate.id === "application_owned_execution")
        .pass,
      false,
    );

    const notesWhereNoneExpected = buildRun();
    notesWhereNoneExpected.timeline[2].arguments.notes = "Per active user, not per seat.";
    const notesWhereNoneExpectedResult = evaluateSafeLocalToolsRun(
      notesWhereNoneExpected,
      naturalSpendingFixturePlan,
    );
    assert.equal(
      notesWhereNoneExpectedResult.gates.find((gate) => gate.id === "application_owned_execution")
        .pass,
      false,
    );

    // Non-notes arguments stay exact even for the natural fixture.
    const changedAmount = buildRun();
    changedAmount.timeline[4].arguments.amount = 18.6;
    const changedAmountResult = evaluateSafeLocalToolsRun(
      changedAmount,
      naturalSpendingFixturePlan,
    );
    assert.equal(
      changedAmountResult.gates.find((gate) => gate.id === "application_owned_execution").pass,
      false,
    );

    const heldUntilFinalAnchor = buildRun();
    heldUntilFinalAnchor.capabilityState.executions[0].completedAtMs = 500 + 106_160.208 + 1;
    const held = evaluateSafeLocalToolsRun(heldUntilFinalAnchor, naturalSpendingFixturePlan);
    assert.equal(held.gates.find((gate) => gate.id === "progressive_per_call_timing").pass, false);
  });

  it("rejects any change to the frozen natural-candidate plan content", () => {
    const changedTurn = structuredClone(naturalSpendingFixturePlan);
    changedTurn.renderPlan.turns[2].text = `${changedTurn.renderPlan.turns[2].text} extra`;
    assert.throws(() => validateSafeLocalToolsFixture(changedTurn), /frozen content/);

    const changedConcepts = structuredClone(naturalSpendingFixturePlan);
    changedConcepts.expectedFinalRows[1].notesConcepts = ["corrected"];
    assert.throws(() => validateSafeLocalToolsFixture(changedConcepts), /frozen content/);

    const unknownAlias = structuredClone(naturalSpendingFixturePlan);
    unknownAlias.applicationContext.assistantAlias = "Sam";
    assert.throws(() => validateSafeLocalToolsFixture(unknownAlias), /frozen content/);
  });

  it("binds exact mono PCM16 WAV bytes and timing to the action fixture", async () => {
    const wavBytes = pcmWav();
    const boundFixture = structuredClone(fixture);
    boundFixture.sourceAudio.sampleRate = 8000;
    boundFixture.sourceAudio.sha256 = sha256(wavBytes);
    const binding = validateSourceBinding({
      fixture: boundFixture,
      wavBytes,
      wavRecord: { sha256: sha256(wavBytes), byteLength: wavBytes.length },
    });
    assert.equal(binding.metadata.sampleRate, 8000);
    assert.equal(Math.round(binding.metadata.durationMs), fixture.durationMs);
    assert.equal(parsePcm16WavMetadata(wavBytes).channels, 1);
    assert.throws(
      () =>
        validateSourceBinding({
          fixture: boundFixture,
          wavBytes,
          wavRecord: { sha256: "0".repeat(64), byteLength: wavBytes.length },
        }),
      /do not match the fixture binding/,
    );
  });

  it("uses the single sidecar source_audio_started event, never speaker start time", () => {
    const harness = evidenceHarness();
    assert.deepEqual(extractFirstAudibleSourceEvent(harness.snapshot), {
      eventId: "session-1:2",
      atMs: harness.sourceAt,
    });
    const duplicate = structuredClone(harness.snapshot);
    duplicate.events.push({ ...duplicate.events[1], eventId: "session-1:extra" });
    assert.throws(() => extractFirstAudibleSourceEvent(duplicate), /Exactly one sidecar/);
  });

  it("transforms canonical app-resolved arguments and exact provider timing", () => {
    const harness = evidenceHarness();
    const transformed = transformSidecarTimeline(harness.snapshot);
    assert.deepEqual(
      transformed.timeline.map((entry) => entry.type),
      ["perception_complete", "tool_call_received", "state_committed", "tool_result_returned"],
    );
    assert.deepEqual(transformed.timeline[1].arguments, action);
    assert.equal(transformed.timeline[1].callId, "call-1");
    assert.equal(transformed.timeline[2].atMs, harness.snapshot.action.attempts[0].atMs);
    assert.equal(transformed.timeline[0].sourceBoundary, "gpt_live_delegation");
    assert.equal(transformed.timeline[0].transcriptFinal, false);
  });

  it("uses documented GPT-Live delegation after delta-only input as the perception boundary", () => {
    const harness = evidenceHarness("openai-live-delegated");
    harness.snapshot.events.splice(2, 0, {
      version: 1,
      type: "event",
      runId: harness.snapshot.runId,
      sessionId: harness.snapshot.sessionId,
      eventId: "session-1:delta-only",
      atMs: harness.snapshot.decisionReadyAtMs - 10,
      event: {
        type: "provider",
        data: {
          type: "input.transcript",
          routeId: "openai-live-delegated",
          at: harness.snapshot.decisionReadyAtMs - 10,
          text: "Jon owns it Friday the eighteenth",
          isFinal: false,
        },
      },
    });
    const transformed = transformSidecarTimeline(harness.snapshot);
    assert.equal(
      harness.snapshot.events.some(
        (entry) => entry.event?.data?.type === "input.transcript" && entry.event.data.isFinal,
      ),
      false,
    );
    assert.equal(transformed.timeline[0].type, "perception_complete");
    assert.equal(transformed.timeline[0].sourceBoundary, "gpt_live_delegation");
  });

  it("preserves critical timing when audio receipts roll early events out of the final window", () => {
    const harness = evidenceHarness();
    const observed = structuredClone(harness.snapshot.events);
    const rolled = structuredClone(harness.snapshot);
    rolled.events = Array.from({ length: 192 }, (_value, index) => ({
      version: 1,
      type: "event",
      runId: rolled.runId,
      sessionId: rolled.sessionId,
      eventId: `session-1:audio-${index}`,
      atMs: 160_000 + index,
      event: { type: "audio_receipt", sequence: index, byteLength: 4096 },
    }));
    rolled.counters.droppedEvents = observed.length;
    const transformed = transformSidecarTimeline(rolled, observed);
    assert.equal(transformed.source.atMs, harness.sourceAt);
    assert.deepEqual(
      transformed.timeline.map((entry) => entry.type),
      ["perception_complete", "tool_call_received", "state_committed", "tool_result_returned"],
    );
  });

  it("binds sidecar ready and extension-retained model facts into a passing evaluator run", () => {
    const harness = evidenceHarness();
    const run = buildEvaluatorRun({
      fixture,
      routeId: "openai-live-delegated",
      expectedExtensionMarker: marker,
      profileRole: "owner signed-in profile in task-controlled tabs",
      sourceBinding: harness.sourceBinding,
      start: harness.start,
      sessionState: harness.sessionState,
      firstAudibleObservation: harness.firstAudible,
      sourcePlaybackCompletedAtMs: harness.inputCompletedAtMs,
      stop: harness.stop,
      chatObservation: harness.chatObservation,
      cleanup: harness.cleanup,
      sidecarCleanup: harness.sidecarCleanup,
    });
    assert.equal(run.evidence.meet.route.model, "gpt-live-1");
    assert.equal(run.evidence.meet.route.backendModel, "gpt-5.5");
    assert.deepEqual(run.evidence.meet.inputPcm, {
      format: "pcm16_mono",
      audioBytes: pcmBytesForDuration(fixture.durationMs + SOURCE_TAIL_MS, 24_000),
      sampleRate: 24_000,
      observedPcmFrames: Math.ceil(((fixture.durationMs + SOURCE_TAIL_MS) * 24_000) / 1000),
      observedDurationMs: fixture.durationMs + SOURCE_TAIL_MS,
      expectedAudibleDurationMs: fixture.durationMs,
      expectedTailMs: SOURCE_TAIL_MS,
      expectedCapturedDurationMs: fixture.durationMs + SOURCE_TAIL_MS,
      minimumPcmFrames: Math.ceil(
        ((fixture.durationMs + SOURCE_TAIL_MS - INPUT_PCM_COMPLETENESS_TOLERANCE_MS) * 24_000) /
          1000,
      ),
      minimumDurationMs: fixture.durationMs + SOURCE_TAIL_MS - INPUT_PCM_COMPLETENESS_TOLERANCE_MS,
      toleranceMs: INPUT_PCM_COMPLETENESS_TOLERANCE_MS,
    });
    assert.deepEqual(run.timeline[1].arguments, action);
  });

  it("rejects the funded Meet capture when only 91,563 ms of a 112,480 ms source arrived", () => {
    assert.throws(
      () =>
        validateInputPcmCompleteness({
          audioBytes: 4_395_008,
          inputSampleRate: 24_000,
          readyInputSampleRate: 24_000,
          sourceWavDurationMs: 112_480,
          leadInMs: 0,
        }),
      (error) => {
        assert.equal(error.code, "input_pcm_incomplete");
        assert.equal(Math.round(error.detail.observedDurationMs), 91_563);
        assert.equal(error.detail.minimumDurationMs, 113_480);
        return true;
      },
    );
  });

  it("accepts Meet-compressed pauses only when playback and every semantic endpoint are proven", () => {
    const requiredTranscriptAnchors =
      APPROVED_MEETING_FIXTURES["un007-elevenlabs-multiaction-clear-v3-selected"]
        .requiredTranscriptAnchors;
    const transcriptLedger = {
      retentionComplete: true,
      omittedEvents: 0,
      error: null,
      concatenatedText:
        "Provider cost plan with one cost plan tab. The banner could slip to next sprint. Staging handled fifty at a time, while production has to stay at twenty-five. Make my retry breakdown Wednesday. The sign-in copy can wait until support replies. Give us a concise recap of where we landed.",
    };
    const accepted = validateInputPcmCompleteness({
      audioBytes: pcmBytesForDuration(87_125, 24_000),
      inputSampleRate: 24_000,
      readyInputSampleRate: 24_000,
      sourceWavDurationMs: 112_480,
      semanticCoverage: {
        inputFinishedAfterPlayback: true,
        sourcePlaybackDurationMs: 113_000,
        transcriptLedger,
        requiredTranscriptAnchors,
      },
    });
    assert.equal(accepted.sampleDurationComplete, false);
    assert.equal(accepted.semanticEndpointComplete, true);
    assert.equal(accepted.requiredTranscriptAnchorCount, requiredTranscriptAnchors.length);

    assert.throws(
      () =>
        validateInputPcmCompleteness({
          audioBytes: pcmBytesForDuration(87_125, 24_000),
          inputSampleRate: 24_000,
          readyInputSampleRate: 24_000,
          sourceWavDurationMs: 112_480,
          semanticCoverage: {
            inputFinishedAfterPlayback: true,
            sourcePlaybackDurationMs: 113_000,
            transcriptLedger: {
              ...transcriptLedger,
              concatenatedText: transcriptLedger.concatenatedText.replace(
                "Staging handled fifty at a time, while ",
                "",
              ),
            },
            requiredTranscriptAnchors,
          },
        }),
      (error) =>
        error.code === "input_pcm_incomplete" && error.detail.missingTranscriptAnchorCount === 1,
    );
  });

  it("enforces PCM completeness inside buildEvaluatorRun", () => {
    const harness = evidenceHarness();
    harness.snapshot.input.audioBytes =
      pcmBytesForDuration(
        fixture.durationMs + SOURCE_TAIL_MS - INPUT_PCM_COMPLETENESS_TOLERANCE_MS,
        harness.snapshot.inputSampleRate,
      ) - 2;
    assert.throws(
      () =>
        buildEvaluatorRun({
          fixture,
          routeId: "openai-live-delegated",
          expectedExtensionMarker: marker,
          profileRole: "owner signed-in profile in task-controlled tabs",
          sourceBinding: harness.sourceBinding,
          start: harness.start,
          sessionState: harness.sessionState,
          firstAudibleObservation: harness.firstAudible,
          sourcePlaybackCompletedAtMs: harness.inputCompletedAtMs,
          stop: harness.stop,
          chatObservation: harness.chatObservation,
          cleanup: harness.cleanup,
          sidecarCleanup: harness.sidecarCleanup,
        }),
      (error) => error.code === "input_pcm_incomplete",
    );
  });

  it("applies the PCM scheduling tolerance at the exact frame boundary", () => {
    const sampleRate = 24_000;
    const sourceWavDurationMs = 112_480;
    const minimumDurationMs =
      sourceWavDurationMs + SOURCE_TAIL_MS - INPUT_PCM_COMPLETENESS_TOLERANCE_MS;
    const boundaryBytes = pcmBytesForDuration(minimumDurationMs, sampleRate);
    const accepted = validateInputPcmCompleteness({
      audioBytes: boundaryBytes,
      inputSampleRate: sampleRate,
      readyInputSampleRate: sampleRate,
      sourceWavDurationMs,
    });
    assert.equal(accepted.observedDurationMs, minimumDurationMs);
    assert.equal(accepted.minimumDurationMs, minimumDurationMs);
    assert.throws(
      () =>
        validateInputPcmCompleteness({
          audioBytes: boundaryBytes - 2,
          inputSampleRate: sampleRate,
          readyInputSampleRate: sampleRate,
          sourceWavDurationMs,
        }),
      (error) => error.code === "input_pcm_incomplete",
    );
  });

  it("rejects malformed PCM byte counts and sample-rate drift", () => {
    assert.throws(
      () =>
        validateInputPcmCompleteness({
          audioBytes: 101,
          inputSampleRate: 24_000,
          readyInputSampleRate: 24_000,
          sourceWavDurationMs: 2_000,
        }),
      (error) => error.code === "input_pcm_invalid",
    );
    assert.throws(
      () =>
        validateInputPcmCompleteness({
          audioBytes: 96_000,
          inputSampleRate: 16_000,
          readyInputSampleRate: 24_000,
          sourceWavDurationMs: 2_000,
        }),
      (error) => error.code === "input_pcm_sample_rate_mismatch",
    );
  });

  it("builds separate summary evidence with the request anchor and canonical state", () => {
    const harness = summaryEvidenceHarness();
    const run = buildEvaluatorRun({
      fixture: summaryFixture,
      routeId: "openai-live-transcribe-cascade",
      taskKind: "meeting_summary",
      expectedExtensionMarker: marker,
      profileRole: "owner signed-in profile in task-controlled tabs",
      sourceBinding: harness.sourceBinding,
      start: harness.start,
      sessionState: harness.sessionState,
      firstAudibleObservation: harness.firstAudible,
      sourcePlaybackCompletedAtMs: harness.inputCompletedAtMs,
      stop: harness.stop,
      chatObservation: harness.chatObservation,
      cleanup: harness.cleanup,
      sidecarCleanup: harness.sidecarCleanup,
    });
    assert.equal(run.taskKind, "meeting_summary");
    assert.deepEqual(run.summaryState.committedSummary, EXPECTED_MEETING_SUMMARY);
    assert.equal(Object.hasOwn(run, "actionState"), false);
    assert.equal(
      run.timeline.find((event) => event.type === "state_committed").requestId,
      EXPECTED_MEETING_SUMMARY.request_id,
    );
  });

  it("accepts model readiness only when every route matches its declared frontend and backend", () => {
    for (const routeId of Object.keys(ROUTE_MATRIX)) {
      const harness = evidenceHarness(routeId);
      const run = buildEvaluatorRun({
        fixture,
        routeId,
        expectedExtensionMarker: marker,
        profileRole: "owner signed-in profile in task-controlled tabs",
        sourceBinding: harness.sourceBinding,
        start: harness.start,
        sessionState: harness.sessionState,
        firstAudibleObservation: harness.firstAudible,
        sourcePlaybackCompletedAtMs: harness.inputCompletedAtMs,
        stop: harness.stop,
        chatObservation: harness.chatObservation,
        cleanup: harness.cleanup,
        sidecarCleanup: harness.sidecarCleanup,
      });
      assert.equal(run.evidence.meet.route.model, ROUTE_MATRIX[routeId].model);
      assert.equal(run.evidence.meet.route.backendModel, ROUTE_MATRIX[routeId].backendModel);
    }
    const mismatched = evidenceHarness("openai-live-delegated");
    mismatched.sessionState.action.model = "wrong-model";
    assert.throws(
      () =>
        buildEvaluatorRun({
          fixture,
          routeId: "openai-live-delegated",
          expectedExtensionMarker: marker,
          profileRole: "owner signed-in profile in task-controlled tabs",
          sourceBinding: mismatched.sourceBinding,
          start: mismatched.start,
          sessionState: mismatched.sessionState,
          firstAudibleObservation: mismatched.firstAudible,
          sourcePlaybackCompletedAtMs: mismatched.inputCompletedAtMs,
          stop: mismatched.stop,
          chatObservation: mismatched.chatObservation,
          cleanup: mismatched.cleanup,
          sidecarCleanup: mismatched.sidecarCleanup,
        }),
      /did not retain exact model readiness/,
    );
  });
});

describe("independent Meet-chat visibility, bounds, and redaction", () => {
  it("requires sidecar receipt, extension delivery, and an actual DOM observation", () => {
    const harness = evidenceHarness();
    const visible = correlateVisibleCommunications(
      harness.sidecarCommunications,
      harness.extensionCommunications,
      harness.chatObservation,
    );
    assert.equal(
      visible.every((entry) => entry.visible),
      true,
    );
    const withoutDom = correlateVisibleCommunications(
      harness.sidecarCommunications,
      harness.extensionCommunications,
      { messages: [] },
    );
    assert.equal(
      withoutDom.some((entry) => entry.visible),
      false,
    );

    const groundedExtension = structuredClone(harness.extensionCommunications);
    groundedExtension[0].text = `${groundedExtension[0].text} Grounded project result at notes/item-276.json:2.`;
    const grounded = correlateVisibleCommunications(
      harness.sidecarCommunications,
      groundedExtension,
      { messages: [{ text: groundedExtension[0].text, visible: true }] },
    );
    assert.equal(grounded[0].visible, true);
    assert.equal(grounded[0].text, groundedExtension[0].text);
    assert.equal(grounded[0].providerText, harness.sidecarCommunications[0].text);
  });

  it("enforces the 120-second capture and 600-second provider caps", () => {
    assert.deepEqual(
      validateTimeBounds({
        sourceAudioStartedAtMs: 1000,
        inputCompletedAtMs: 1000 + CAPTURE_LIMIT_MS,
        providerStartedAtMs: 500,
        providerStoppedAtMs: 500 + PROVIDER_LIMIT_MS,
      }),
      {
        captureMs: CAPTURE_LIMIT_MS,
        providerMs: PROVIDER_LIMIT_MS,
        captureLimitMs: CAPTURE_LIMIT_MS,
        providerLimitMs: PROVIDER_LIMIT_MS,
      },
    );
    assert.throws(
      () =>
        validateTimeBounds({
          sourceAudioStartedAtMs: 1000,
          inputCompletedAtMs: 1001 + CAPTURE_LIMIT_MS,
          providerStartedAtMs: 500,
          providerStoppedAtMs: 600,
        }),
      /capture exceeded 120 seconds/,
    );
  });

  it("redacts meeting identities, CDP tokens, credential-like fields, and bearer strings", () => {
    const result = redactEvidence(
      {
        error: `Failed at ${meetingUrl} with Bearer super-secret`,
        browser: "ws://127.0.0.1:9222/devtools/browser/private-token",
        apiKey: "super-secret",
      },
      [meetingUrl, "super-secret"],
    );
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /abc-defg-hij|private-token|super-secret/);
    assert.equal(result.apiKey, "[REDACTED]");
  });
});

describe("injected one-attempt orchestration and cleanup", () => {
  function dependencies({ failStart = false, taskKind = "action_item" } = {}) {
    const harness = taskKind === "meeting_summary" ? summaryEvidenceHarness() : evidenceHarness();
    const calls = [];
    const adapter = {
      async openTaskTabs() {
        calls.push("open");
      },
      async prepare() {
        calls.push("prepare");
        return { authenticated: true };
      },
      async clickVisibleStart(_routeId, selectedTaskKind, selectedFixtureId) {
        calls.push(`select:${selectedTaskKind}`);
        calls.push(`fixture:${selectedFixtureId}`);
        calls.push("start");
        if (failStart) throw new Error("provider secret abc-defg-hij");
        return {
          clicked: true,
          visible: true,
          sessionId: harness.snapshot.sessionId,
          runId: harness.snapshot.runId,
          taskKind,
          fixtureId: harness.snapshot.fixtureId,
        };
      },
      async startSpeaker() {
        calls.push("speaker");
      },
      async waitForFirstAudible() {
        calls.push("first-audible");
        return harness.firstAudible;
      },
      async waitForInputComplete() {
        calls.push("input-complete");
        return { observedAtMs: harness.inputCompletedAtMs };
      },
      async clickVisibleStop() {
        calls.push("stop");
        return harness.stop;
      },
      async readState() {
        return harness.sessionState;
      },
      async observeChat() {
        calls.push("chat");
        return harness.chatObservation;
      },
      async cleanup() {
        calls.push("cleanup");
        return harness.cleanup;
      },
    };
    return {
      calls,
      harness,
      injected: {
        now: (() => {
          let value = 90_000;
          return () => (value += 10);
        })(),
        sleep: async () => {},
        bindSources: async () => harness.sourceBinding,
        ensureSidecar: async () => ({
          ownership: "started_by_proof",
          url: "ws://127.0.0.1:43127/v1/action",
          close: async () => {
            calls.push("sidecar-close");
            return harness.sidecarCleanup;
          },
        }),
        connectBrowser: async () => ({
          browser: {},
          profileRole: "owner signed-in profile in task-controlled tabs",
          connectionKind: "injected-test-browser",
          release: async () => {
            calls.push("browser-release");
            return { resolved: true };
          },
        }),
        createMeetAdapter: () => adapter,
      },
    };
  }

  it("runs exactly one route, evaluates it, and releases every owned surface", async () => {
    const test = dependencies();
    const result = await runLiveMeetActionProof(
      {
        meetingUrl,
        routeId: "openai-live-delegated",
        expectedExtensionMarker: marker,
      },
      test.injected,
    );
    assert.equal(result.evaluation.acceptance.pass, true);
    assert.deepEqual(result.proof.attempt, { ordinal: 1, maximum: 1 });
    assert.equal(test.calls.filter((entry) => entry === "start").length, 1);
    assert.deepEqual(test.calls.slice(-3), ["cleanup", "browser-release", "sidecar-close"]);
  });

  it("runs meeting_summary through the same visible lifecycle without action ranking", async () => {
    const test = dependencies({ taskKind: "meeting_summary" });
    const result = await runLiveMeetActionProof(
      {
        meetingUrl,
        routeId: "openai-live-transcribe-cascade",
        taskKind: "meeting_summary",
        expectedExtensionMarker: marker,
      },
      test.injected,
    );
    assert.equal(result.evaluation.acceptance.pass, true);
    assert.equal(result.evaluation.evaluationKind, "inert_meeting_summary");
    assert.equal(result.evaluation.latencyRankingEligible, false);
    assert.ok(test.calls.includes("select:meeting_summary"));
    assert.ok(test.calls.includes("fixture:natural-named-summary-meeting-v1"));
    assert.deepEqual(test.calls.slice(-3), ["cleanup", "browser-release", "sidecar-close"]);
  });

  it("still releases adapter, browser, and sidecar after a mid-run failure", async () => {
    const test = dependencies({ failStart: true });
    await assert.rejects(
      runLiveMeetActionProof(
        {
          meetingUrl,
          routeId: "openai-live-delegated",
          expectedExtensionMarker: marker,
        },
        test.injected,
      ),
      (error) => {
        const serialized = JSON.stringify(error.detail.publicReport);
        assert.doesNotMatch(serialized, /abc-defg-hij/);
        assert.match(serialized, /\[REDACTED/);
        return true;
      },
    );
    assert.deepEqual(test.calls.slice(-3), ["cleanup", "browser-release", "sidecar-close"]);
  });

  it("injects browser, network/sidecar, output, and process streams through the CLI", async () => {
    const test = dependencies();
    let written = null;
    let stdout = "";
    const code = await runCli(
      [
        "--meeting-url",
        meetingUrl,
        "--route",
        "openai-live-delegated",
        "--expected-extension-marker",
        marker,
        "--host-observation",
        "browser_plugin_signed_in_host",
        "--browser-endpoint",
        "ws://127.0.0.1:9222/devtools/browser/task-controlled",
        "--output",
        ".local/evidence/UN-007-live-meet-action/injected.json",
      ],
      {
        stdout(value) {
          stdout += value;
        },
        stderr() {},
        dependencies: test.injected,
        async writeEvidence(path, value) {
          written = { path, value };
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(written.value.evaluation.acceptance.pass, true);
    assert.match(written.path, /UN-007-live-meet-action[\\/]injected\.json$/);
    assert.match(stdout, /"evidence_written"/);
  });

  it("starts or attaches to the fixed loopback sidecar without a live socket", async () => {
    let closed = 0;
    const started = await ensureActionSidecar({
      serverFactory: async () => ({
        url: "ws://127.0.0.1:43127/v1/action",
        activeConnections: 0,
        async close() {
          closed += 1;
          return { timedOut: false };
        },
      }),
    });
    assert.equal(started.ownership, "started_by_proof");
    assert.deepEqual(await started.close(), { timedOut: false, connectionsBeforeClose: 0 });
    assert.equal(closed, 1);

    let probed = 0;
    const attached = await ensureActionSidecar({
      serverFactory: async () => {
        const error = new Error("busy");
        error.code = "EADDRINUSE";
        throw error;
      },
      probe: async () => {
        probed += 1;
      },
    });
    assert.equal(attached.ownership, "attached_existing_loopback");
    assert.equal(probed, 1);
    assert.equal((await attached.close()).attachedServerLeftRunning, true);
  });
});
