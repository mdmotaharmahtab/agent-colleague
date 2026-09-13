import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { resolve } from "node:path";

import {
  BROWSER_PUPPETEER_VERSION,
  CAPTURE_LIMIT_MS,
  PROVIDER_LIMIT_MS,
  ROUTE_MATRIX,
  buildEvaluatorRun,
  correlateVisibleCommunications,
  ensureActionSidecar,
  extractFirstAudibleSourceEvent,
  parseCliArgs,
  parsePcm16WavMetadata,
  redactEvidence,
  runCli,
  runLiveMeetActionProof,
  transformSidecarTimeline,
  validateMeetingUrl,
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
const marker = `sha256:${"a".repeat(64)}`;
const meetingUrl = "https://meet.google.com/abc-defg-hij";
const action = structuredClone(fixture.expected.tool.arguments);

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
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    model: ROUTE_MATRIX[routeId].model,
    ...(ROUTE_MATRIX[routeId].backendModel
      ? { backendModel: ROUTE_MATRIX[routeId].backendModel }
      : {}),
  };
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
    routeId,
    status: "closed",
    startedAtMs: 99_000,
    sourceAudioStartedAtMs: sourceAt,
    decisionReadyAtMs: decisionAt,
    decisionAnchorEndMs: fixture.expected.decisionAnchor.endMs,
    inputSampleRate: ROUTE_MATRIX[routeId].inputSampleRate,
    input: {
      audioChunks: 500,
      audioBytes: 1_000_000,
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
        event: { type: "input_finished", audioChunks: 500, audioBytes: 1_000_000 },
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
    assert.equal(parsed["expected-extension-marker"], marker);
    assert.equal(parsed["host-observation"], "browser_plugin_signed_in_host");
    assert.equal(parsed["browser-profile"], undefined);
    assert.equal(validateMeetingUrl(meetingUrl).code, "abc-defg-hij");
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
});

describe("source, first-audible, timeline, and model binding", () => {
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
    assert.deepEqual(run.timeline[1].arguments, action);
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
  function dependencies({ failStart = false } = {}) {
    const harness = evidenceHarness();
    const calls = [];
    const adapter = {
      async openTaskTabs() {
        calls.push("open");
      },
      async prepare() {
        calls.push("prepare");
        return { authenticated: true };
      },
      async clickVisibleStart() {
        calls.push("start");
        if (failStart) throw new Error("provider secret abc-defg-hij");
        return {
          clicked: true,
          visible: true,
          sessionId: harness.snapshot.sessionId,
          runId: harness.snapshot.runId,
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
