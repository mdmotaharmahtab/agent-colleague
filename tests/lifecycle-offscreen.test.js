import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../extension/src/audio.js";

const Audio = globalThis.UsefulNoteAudio;

const offscreenSource = readFileSync(
  new URL("../extension/src/offscreen.js", import.meta.url),
  "utf8",
);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function fakeClient(name, overrides = {}) {
  return {
    name,
    sendAudio: vi.fn(),
    close: vi.fn(async () => ({ timedOut: false })),
    abort: vi.fn(),
    ...overrides,
  };
}

function createHarness(providerOverrides = {}) {
  const runtimeListeners = [];
  const runtimeMessages = [];
  const trackListeners = new Map();
  const track = {
    addEventListener: vi.fn((type, listener) => trackListeners.set(type, listener)),
    removeEventListener: vi.fn((type) => trackListeners.delete(type)),
    stop: vi.fn(),
  };
  const mediaStream = {
    getTracks: vi.fn(() => [track]),
    getAudioTracks: vi.fn(() => [track]),
  };
  const sourceNode = { connect: vi.fn(), disconnect: vi.fn() };
  const processor = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
  const analyser = {
    fftSize: 0,
    getFloatTimeDomainData: vi.fn((samples) => {
      samples.fill(providerOverrides.audioSample ?? 0.25);
    }),
    disconnect: vi.fn(),
  };
  const audioContext = {
    state: "running",
    sampleRate: providerOverrides.actualSampleRate || 16000,
    destination: {},
    resume: vi.fn(async () => {}),
    createMediaStreamSource: vi.fn(() => sourceNode),
    createScriptProcessor: vi.fn(() => processor),
    createAnalyser: vi.fn(() => analyser),
    close: vi.fn(async () => {}),
  };
  const deepgram = providerOverrides.deepgram || {
    createClient: vi.fn(async () => fakeClient("deepgram")),
  };
  const assemblyai = providerOverrides.assemblyai || {
    createClient: vi.fn(async () => fakeClient("assemblyai")),
  };
  const openai = {
    INPUT_SAMPLE_RATE: 24000,
    ...(providerOverrides.openai || {
      createClient: vi.fn(async () =>
        fakeClient("openai", {
          model: "gpt-live-transcribe",
          audioTransport: "websocket-pcm16-json",
          pcmSampleRate: 24000,
          inputKind: "captured-tab-pcm16",
          commitAudio: vi.fn(),
        }),
      ),
    }),
  };
  const actionClient =
    providerOverrides.actionClient ||
    fakeClient("action", {
      model: "openai-live-delegated",
      audioTransport: "loopback-websocket-pcm16-json",
      pcmSampleRate: 24000,
      inputKind: "captured-tab-pcm16",
      sourceStarted: vi.fn(() => true),
      finishInput: vi.fn(),
      sendFinalTranscript: vi.fn(() => 0),
      communicationDelivered: vi.fn(() => true),
      requestSnapshot: vi.fn(),
    });
  const actionRelay = providerOverrides.actionRelay || {
    inputSampleRateFor: vi.fn((routeId) =>
      routeId === "assemblyai-cascade" || routeId === "gemini-live-direct" ? 16000 : 24000,
    ),
    createClient: vi.fn(async () => actionClient),
  };
  const getUserMedia = providerOverrides.getUserMedia || vi.fn(async () => mediaStream);
  const chrome = {
    runtime: {
      sendMessage: vi.fn(async (message) => {
        runtimeMessages.push(message);
        return { ok: true };
      }),
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        },
      },
    },
  };

  const AudioContext =
    providerOverrides.AudioContext ||
    vi.fn((options = {}) => {
      audioContext.sampleRate = providerOverrides.actualSampleRate || options.sampleRate || 16000;
      return audioContext;
    });
  const toPcm16 = vi.fn(
    (_input, _inputRate, targetRate) => new ArrayBuffer(targetRate === 24000 ? 4 : 2),
  );

  vm.runInNewContext(offscreenSource, {
    chrome,
    console,
    Promise,
    Map,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    navigator: {
      mediaDevices: { getUserMedia },
    },
    AudioContext,
    self: {
      UsefulNoteAudio: {
        ...Audio,
        toPcm16,
      },
      UsefulNoteDeepgram: deepgram,
      UsefulNoteAssemblyAI: assemblyai,
      UsefulNoteOpenAI: openai,
      UsefulNoteActionRelay: actionRelay,
    },
  });

  function dispatch(message) {
    return new Promise((resolve) => {
      const keepOpen = runtimeListeners[0](message, {}, resolve);
      if (!keepOpen) resolve(undefined);
    });
  }

  return {
    dispatch,
    deepgram,
    assemblyai,
    openai,
    actionRelay,
    actionClient,
    runtimeMessages,
    track,
    trackListeners,
    audioContext,
    AudioContext,
    toPcm16,
    processor,
    sourceNode,
    analyser,
    getUserMedia,
    mediaStream,
  };
}

function startMessage(overrides = {}) {
  return {
    target: "offscreen",
    type: "START",
    sessionId: "session-current",
    tabId: 42,
    meetingCode: "abc-defg-hij",
    streamId: "stream-id",
    engines: ["deepgram"],
    keys: { deepgram: "key" },
    ...overrides,
  };
}

function audioCheckMessage(overrides = {}) {
  return {
    target: "offscreen",
    type: "AUDIO_CHECK_CAPTURE",
    requestId: "audio-check-current",
    tabId: 42,
    streamId: "audio-check-stream",
    ...overrides,
  };
}

function bridgeStartMessage(overrides = {}) {
  return startMessage({
    streamId: null,
    bridgeInput: true,
    bridgeRunId: "listener-run",
    ...overrides,
  });
}

function actionStartMessage(routeId = "openai-live-delegated", overrides = {}) {
  return bridgeStartMessage({
    engines: [],
    keys: {},
    action: {
      routeId,
      taskKind: "action_item",
      runId: "action-run-1",
      relayUrl: "ws://127.0.0.1:43127/v1/action",
      fixtureId: "action-meeting-v1",
      decisionAnchor: { endMs: 1 },
      allowedCalls: [
        {
          request_id: "action-meeting-v1-checklist",
          title: "Update the migration checklist",
          owner: "Jon",
          due_date: "2026-09-18",
        },
      ],
      applicationContext: {
        meetingDate: "2026-09-13",
        participantNames: ["Maya", "Jon", "Priya", "Eli"],
      },
    },
    ...overrides,
  });
}

function pcmBase64(samples) {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2));
  return bytes.toString("base64");
}

function processAudioFrame(harness, value, length = 4096) {
  const input = new Float32Array(length);
  input.fill(value);
  harness.processor.onaudioprocess({ inputBuffer: { getChannelData: () => input } });
  return input;
}

describe("offscreen capture lifecycle", () => {
  afterEach(() => vi.useRealTimers());

  it("reports the correlated active session for worker recovery", async () => {
    const harness = createHarness();
    await expect(harness.dispatch({ target: "offscreen", type: "STATUS" })).resolves.toEqual({
      ok: true,
      session: null,
    });

    await harness.dispatch(startMessage());

    await expect(harness.dispatch({ target: "offscreen", type: "STATUS" })).resolves.toEqual({
      ok: true,
      session: {
        sessionId: "session-current",
        status: "running",
        providers: { deepgram: { status: "ready" } },
      },
    });
  });

  it("passes the meeting code to the relay and forwards caption lines for the meeting record", async () => {
    const harness = createHarness();
    const start = actionStartMessage();
    await expect(harness.dispatch(start)).resolves.toMatchObject({ ok: true });
    const relayOptions = harness.actionRelay.createClient.mock.calls[0][0];
    expect(relayOptions.meetingCode).toBe(start.meetingCode);

    harness.actionClient.sendCaptions = vi.fn(() => 2);
    const lines = [
      { atMs: 1000, speaker: "Maya", text: "John, start a tracker." },
      { atMs: 2000, speaker: null, text: "Usage is twenty a user." },
    ];
    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "ACTION_CAPTIONS",
        sessionId: start.sessionId,
        lines,
      }),
    ).resolves.toEqual({ ok: true, sessionId: start.sessionId, accepted: 2 });
    expect(harness.actionClient.sendCaptions).toHaveBeenCalledWith(lines);

    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "ACTION_CAPTIONS",
        sessionId: "someone-else",
        lines,
      }),
    ).resolves.toMatchObject({ ok: false, error: "action_session_mismatch" });

    harness.actionClient.sendCaptions = vi.fn(() => {
      throw new Error("action_relay_not_open");
    });
    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "ACTION_CAPTIONS",
        sessionId: start.sessionId,
        lines,
      }),
    ).resolves.toMatchObject({ ok: false, error: "action_relay_not_open" });
  });

  it("runs a direct action route over the existing bridge and relays visible chat receipts", async () => {
    const harness = createHarness();
    await expect(harness.dispatch(actionStartMessage())).resolves.toMatchObject({
      ok: true,
      sessionId: "session-current",
      action: {
        status: "ready",
        routeId: "openai-live-delegated",
        taskKind: "action_item",
        runId: "action-run-1",
        inputSampleRate: 24000,
      },
    });
    const relayOptions = harness.actionRelay.createClient.mock.calls[0][0];
    expect(relayOptions).not.toHaveProperty("apiKey");
    expect(relayOptions.taskKind).toBe("action_item");
    expect(relayOptions.applicationContext).toEqual({
      meetingDate: "2026-09-13",
      participantNames: ["Maya", "Jon", "Priya", "Eli"],
    });

    for (let index = 1; index <= 100; index++) {
      relayOptions.onEvent({
        version: 1,
        runId: "action-run-1",
        sessionId: "session-current",
        eventId: `audio-drop-${index}`,
        atMs: 1100 + index,
        type: "event",
        event: { type: "provider", data: { type: "output.audio.dropped" } },
      });
      relayOptions.onEvent({
        version: 1,
        runId: "action-run-1",
        sessionId: "session-current",
        eventId: `text-delta-${index}`,
        atMs: 1200 + index,
        type: "event",
        event: { type: "provider", data: { type: "model.text.delta", text: "partial" } },
      });
    }
    await vi.waitFor(() =>
      expect(
        harness.runtimeMessages
          .filter(
            (message) =>
              message.type === "ACTION_RELAY_EVENT" &&
              message.payload.event?.extensionAggregate?.kind === "droppedOutputAudio",
          )
          .map((message) => message.payload.event.extensionAggregate.observedCount),
      ).toEqual([1, 50, 100]),
    );
    expect(
      harness.runtimeMessages.some(
        (message) => message.payload?.event?.data?.type === "model.text.delta",
      ),
    ).toBe(false);

    await harness.dispatch({
      target: "offscreen",
      type: "BRIDGE_PCM",
      runId: "listener-run",
      sessionId: "session-current",
      sequence: 1,
      sampleRate: 16000,
      pcmBase64: pcmBase64([0, 0, 0, 0]),
    });
    expect(harness.actionClient.sourceStarted).not.toHaveBeenCalled();
    expect(harness.actionClient.sendAudio).not.toHaveBeenCalled();

    await harness.dispatch({
      target: "offscreen",
      type: "BRIDGE_PCM",
      runId: "listener-run",
      sessionId: "session-current",
      sequence: 2,
      sampleRate: 16000,
      pcmBase64: pcmBase64([10000, 10000, 10000, 10000]),
    });
    expect(harness.actionClient.sendAudio).toHaveBeenCalledOnce();
    expect(harness.actionClient.sourceStarted).toHaveBeenCalledWith(expect.any(Number));
    expect(harness.toPcm16).toHaveBeenCalledWith(expect.anything(), 16000, 24000);

    relayOptions.onEvent({
      version: 1,
      runId: "action-run-1",
      sessionId: "session-current",
      eventId: "communication-1",
      atMs: 1200,
      type: "event",
      event: {
        type: "communication",
        kind: "acknowledgement",
        text: "Yes, I will update the migration checklist.",
        requiresDeliveryReceipt: true,
      },
    });
    await vi.waitFor(() =>
      expect(harness.runtimeMessages.some((message) => message.type === "ACTION_RELAY_EVENT")).toBe(
        true,
      ),
    );
    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "ACTION_COMMUNICATION_DELIVERED",
        sessionId: "session-current",
        eventId: "communication-1",
        deliveredAtMs: 1300,
      }),
    ).resolves.toEqual({
      ok: true,
      sessionId: "session-current",
      eventId: "communication-1",
    });
    expect(harness.actionClient.communicationDelivered).toHaveBeenCalledWith(
      "communication-1",
      1300,
      { visible: true },
    );
    await expect(
      harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" }),
    ).resolves.toEqual({ ok: true, sessionId: "session-current" });
    expect(harness.actionClient.close).toHaveBeenCalledWith({ timeoutMs: 15000 });
  });

  it("propagates meeting_summary through the offscreen relay and ready contract", async () => {
    const harness = createHarness();
    const start = actionStartMessage();
    start.action.taskKind = "meeting_summary";
    start.action.fixtureId = "natural-named-summary-meeting-v1";
    start.action.decisionAnchor = { endMs: 104670 };
    const response = await harness.dispatch(start);
    expect(response).toMatchObject({
      ok: true,
      action: {
        taskKind: "meeting_summary",
      },
    });
    const relayOptions = harness.actionRelay.createClient.mock.calls[0][0];
    expect(relayOptions.taskKind).toBe("meeting_summary");
    expect(relayOptions.fixtureId).toBe("natural-named-summary-meeting-v1");
  });

  it("uses the bounded 120-second drain only for a general meeting companion", async () => {
    const harness = createHarness();
    const start = actionStartMessage();
    start.action.taskKind = "general_meeting_companion";
    start.action.fixtureId = "un007-elevenlabs-multiaction-clear-v3-selected";
    start.action.decisionAnchor = { endMs: 108575 };
    start.action.allowedCalls = [
      {
        name: "create_document",
        applicationRequestId: "general-document",
        decisionAnchorEndMs: 100000,
        arguments: {
          request_id: "general-document",
          filename: "Decision log.docx",
          title: "Decision log",
          purpose: "Record final decisions.",
          sections: ["Decisions"],
        },
      },
    ];
    await expect(harness.dispatch(start)).resolves.toMatchObject({
      ok: true,
      action: { taskKind: "general_meeting_companion" },
    });
    await expect(
      harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" }),
    ).resolves.toEqual({ ok: true, sessionId: "session-current" });
    expect(harness.actionClient.close).toHaveBeenCalledWith({ timeoutMs: 120000 });
  });

  it("sends cascade PCM only to the sidecar and never starts or closes local STT", async () => {
    const assemblyai = { INPUT_SAMPLE_RATE: 16000, createClient: vi.fn() };
    const actionClient = fakeClient("action", {
      model: "assemblyai-cascade",
      audioTransport: "loopback-websocket-pcm16-json",
      pcmSampleRate: 16000,
      inputKind: "captured-tab-pcm16",
      sourceStarted: vi.fn(() => true),
      communicationDelivered: vi.fn(() => true),
      requestSnapshot: vi.fn(),
    });
    const harness = createHarness({ assemblyai, actionClient });
    await harness.dispatch(actionStartMessage("assemblyai-cascade"));
    await harness.dispatch({
      target: "offscreen",
      type: "BRIDGE_PCM",
      runId: "listener-run",
      sessionId: "session-current",
      sequence: 1,
      sampleRate: 16000,
      pcmBase64: pcmBase64(new Array(160).fill(10000)),
    });
    await expect(
      harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" }),
    ).resolves.toEqual({ ok: true, sessionId: "session-current" });

    expect(assemblyai.createClient).not.toHaveBeenCalled();
    expect(actionClient.sendAudio).toHaveBeenCalledOnce();
    expect(actionClient.close).toHaveBeenCalledWith({ timeoutMs: 15000 });
    const relayOptions = harness.actionRelay.createClient.mock.calls[0][0];
    expect(relayOptions.connectTimeoutMs).toBe(30000);
  });

  it("starts bridge providers without tab capture and relays sequential PCM", async () => {
    const deepgramClient = fakeClient("deepgram", {
      audioTransport: "websocket-pcm16-binary",
      pcmSampleRate: 16000,
    });
    const harness = createHarness({
      deepgram: { createClient: vi.fn(async () => deepgramClient) },
    });

    await expect(harness.dispatch(bridgeStartMessage())).resolves.toMatchObject({
      ok: true,
      sessionId: "session-current",
      providers: { deepgram: { status: "ready" } },
    });
    expect(harness.getUserMedia).not.toHaveBeenCalled();
    expect(harness.AudioContext).not.toHaveBeenCalled();

    const first = pcmBase64([0, 16384, -16384]);
    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "BRIDGE_PCM",
        runId: "listener-run",
        sessionId: "session-current",
        sequence: 1,
        sampleRate: 48000,
        pcmBase64: first,
      }),
    ).resolves.toEqual({ ok: true, sessionId: "session-current", sequence: 1 });
    expect(harness.toPcm16).toHaveBeenCalledOnce();
    expect(harness.toPcm16.mock.calls[0][0]).toEqual(
      expect.objectContaining({ 0: 0, 1: expect.closeTo(0.5, 3), 2: expect.closeTo(-0.5, 3) }),
    );
    expect(harness.toPcm16.mock.calls[0].slice(1)).toEqual([48000, 16000]);
    expect(deepgramClient.sendAudio).toHaveBeenCalledOnce();
  });

  it("fails closed on bridge sequence, sample-rate, format, and late-session errors", async () => {
    for (const [label, message, error] of [
      [
        "sequence",
        { sequence: 2, sampleRate: 16000, pcmBase64: "AAAA" },
        "bridge_sequence_invalid",
      ],
      [
        "sample rate",
        { sequence: 1, sampleRate: 7999, pcmBase64: "AAAA" },
        "bridge_sample_rate_invalid",
      ],
      ["format", { sequence: 1, sampleRate: 16000, pcmBase64: "%%%=" }, "bridge_pcm_invalid"],
    ]) {
      const harness = createHarness();
      await harness.dispatch(bridgeStartMessage());
      await expect(
        harness.dispatch({
          target: "offscreen",
          type: "BRIDGE_PCM",
          runId: "listener-run",
          sessionId: "session-current",
          ...message,
        }),
        label,
      ).resolves.toMatchObject({ ok: false, error });
      expect(
        harness.runtimeMessages.some(
          (runtimeMessage) =>
            runtimeMessage.type === "STT_SESSION_FAILED" && runtimeMessage.error === error,
        ),
      ).toBe(true);
    }

    const stopped = createHarness();
    await stopped.dispatch(bridgeStartMessage());
    await stopped.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" });
    await expect(
      stopped.dispatch({
        target: "offscreen",
        type: "BRIDGE_PCM",
        runId: "listener-run",
        sessionId: "session-current",
        sequence: 1,
        sampleRate: 16000,
        pcmBase64: "AAAA",
      }),
    ).resolves.toEqual({
      ok: false,
      sessionId: "session-current",
      error: "bridge_session_mismatch",
    });
  });

  it("keeps legacy PCM at 120 seconds and permits five minutes only for the general companion", async () => {
    const harness = createHarness();
    await harness.dispatch(bridgeStartMessage());
    const chunk = pcmBase64(Array(12000).fill(1000));
    for (let sequence = 1; sequence <= 80; sequence++) {
      await expect(
        harness.dispatch({
          target: "offscreen",
          type: "BRIDGE_PCM",
          runId: "listener-run",
          sessionId: "session-current",
          sequence,
          sampleRate: 8000,
          pcmBase64: chunk,
        }),
      ).resolves.toMatchObject({ ok: true, sequence });
    }
    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "BRIDGE_PCM",
        runId: "listener-run",
        sessionId: "session-current",
        sequence: 81,
        sampleRate: 8000,
        pcmBase64: chunk,
      }),
    ).resolves.toMatchObject({ ok: false, error: "bridge_duration_exceeded" });

    const general = createHarness();
    const generalStart = actionStartMessage();
    generalStart.action.taskKind = "general_meeting_companion";
    generalStart.action.fixtureId = "un007-elevenlabs-multiaction-clear-v3-selected";
    generalStart.action.decisionAnchor = { endMs: 108575 };
    generalStart.action.allowedCalls = [
      {
        name: "create_document",
        applicationRequestId: "general-document",
        decisionAnchorEndMs: 100000,
        arguments: {
          request_id: "general-document",
          filename: "Decision log.docx",
          title: "Decision log",
          purpose: "Record final decisions.",
          sections: ["Decisions"],
        },
      },
    ];
    await general.dispatch(generalStart);
    for (let sequence = 1; sequence <= 200; sequence++) {
      await expect(
        general.dispatch({
          target: "offscreen",
          type: "BRIDGE_PCM",
          runId: "listener-run",
          sessionId: "session-current",
          sequence,
          sampleRate: 8000,
          pcmBase64: chunk,
        }),
      ).resolves.toMatchObject({ ok: true, sequence });
    }
    await expect(
      general.dispatch({
        target: "offscreen",
        type: "BRIDGE_PCM",
        runId: "listener-run",
        sessionId: "session-current",
        sequence: 201,
        sampleRate: 8000,
        pcmBase64: chunk,
      }),
    ).resolves.toMatchObject({ ok: false, error: "bridge_duration_exceeded" });
  });

  it("keeps a legacy-only PCM graph and client at 16 kHz", async () => {
    let providerConfig;
    const deepgramClient = fakeClient("deepgram");
    const harness = createHarness({
      deepgram: {
        createClient: vi.fn(async (config) => {
          providerConfig = config;
          return deepgramClient;
        }),
      },
    });

    await harness.dispatch(startMessage());
    expect(harness.AudioContext).toHaveBeenCalledWith({ sampleRate: Audio.TARGET_SAMPLE_RATE });
    expect(providerConfig.sampleRate).toBe(Audio.TARGET_SAMPLE_RATE);
    const input = new Float32Array([0.25]);
    harness.processor.onaudioprocess({ inputBuffer: { getChannelData: () => input } });
    expect(harness.toPcm16).toHaveBeenCalledOnce();
    expect(harness.toPcm16).toHaveBeenCalledWith(
      input,
      Audio.TARGET_SAMPLE_RATE,
      Audio.TARGET_SAMPLE_RATE,
    );
    expect(deepgramClient.sendAudio).toHaveBeenCalledOnce();
  });

  it("runs OpenAI on a 24 kHz captured-tab PCM bridge", async () => {
    let providerConfig;
    const openaiClient = fakeClient("openai", {
      model: "gpt-live-transcribe",
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
      inputKind: "captured-tab-pcm16",
      commitAudio: vi.fn(),
    });
    const harness = createHarness({
      openai: {
        createClient: vi.fn(async (config) => {
          providerConfig = config;
          return openaiClient;
        }),
      },
    });

    const result = await harness.dispatch(
      startMessage({
        engines: ["openai"],
        keys: {
          openai: "openai-key",
          deepgram: "unexpected-deepgram-key",
          assemblyai: "unexpected-assembly-key",
        },
      }),
    );

    expect(result).toEqual({
      ok: true,
      sessionId: "session-current",
      providers: {
        openai: {
          status: "ready",
          model: "gpt-live-transcribe",
          transport: "websocket-pcm16-json",
          inputKind: "captured-tab-pcm16",
          pcmSampleRate: 24000,
        },
      },
    });
    expect(harness.getUserMedia).toHaveBeenCalledOnce();
    expect(harness.getUserMedia).toHaveBeenCalledWith({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: "stream-id",
        },
      },
    });
    expect(providerConfig).toMatchObject({
      apiKey: "openai-key",
      mediaStream: harness.mediaStream,
      sampleRate: 24000,
    });
    expect(harness.deepgram.createClient).not.toHaveBeenCalled();
    expect(harness.assemblyai.createClient).not.toHaveBeenCalled();
    expect(harness.AudioContext).toHaveBeenCalledWith({ sampleRate: 24000 });
    expect(harness.audioContext.createScriptProcessor).toHaveBeenCalledOnce();
    expect(harness.sourceNode.connect).toHaveBeenCalledWith(harness.audioContext.destination);

    const input = new Float32Array([0.25]);
    harness.processor.onaudioprocess({ inputBuffer: { getChannelData: () => input } });
    expect(harness.toPcm16).toHaveBeenCalledWith(input, 24000, 24000);
    expect(openaiClient.sendAudio).toHaveBeenCalledWith(expect.any(ArrayBuffer));
    expect(openaiClient.sendAudio.mock.calls[0][0]).toHaveProperty("byteLength", 4);

    providerConfig.onTranscript({
      provider: "openai",
      text: "captured tab speech",
      isFinal: true,
      providerSessionId: "openai-session",
      providerEventKey: "item:item-1:content:0",
      providerTurnId: "item-1",
    });
    expect(
      harness.runtimeMessages.find((message) => message.type === "STT_TRANSCRIPT"),
    ).toMatchObject({
      sessionId: "session-current",
      payload: {
        provider: "openai",
        text: "captured tab speech",
        inputSource: { kind: "meet-tab-audio", tabId: 42 },
        sequence: 1,
        finality: "final",
      },
    });

    await harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" });
    expect(openaiClient.close).toHaveBeenCalledWith({ timeoutMs: 1500 });
    expect(harness.track.stop).toHaveBeenCalledOnce();
  });

  it("does not send or commit idle silence to a commit-capable client", async () => {
    const openaiClient = fakeClient("openai", {
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
      commitAudio: vi.fn(),
    });
    const harness = createHarness({
      openai: { createClient: vi.fn(async () => openaiClient) },
    });
    await harness.dispatch(startMessage({ engines: ["openai"], keys: { openai: "openai-key" } }));

    for (let index = 0; index < 6; index++) processAudioFrame(harness, 0);
    expect(openaiClient.sendAudio).not.toHaveBeenCalled();
    expect(openaiClient.commitAudio).not.toHaveBeenCalled();
  });

  it("commits once after speech silence, ignores idle silence, and commits resumed speech", async () => {
    const openaiClient = fakeClient("openai", {
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
      commitAudio: vi.fn(),
    });
    const harness = createHarness({
      openai: { createClient: vi.fn(async () => openaiClient) },
    });
    await harness.dispatch(startMessage({ engines: ["openai"], keys: { openai: "openai-key" } }));

    processAudioFrame(harness, 0.25);
    for (let index = 0; index < 4; index++) processAudioFrame(harness, 0);
    expect(openaiClient.commitAudio).not.toHaveBeenCalled();
    processAudioFrame(harness, 0);
    expect(openaiClient.sendAudio).toHaveBeenCalledTimes(6);
    expect(openaiClient.commitAudio).toHaveBeenCalledOnce();

    for (let index = 0; index < 4; index++) processAudioFrame(harness, 0);
    expect(openaiClient.sendAudio).toHaveBeenCalledTimes(6);
    expect(openaiClient.commitAudio).toHaveBeenCalledOnce();

    processAudioFrame(harness, 0.25);
    for (let index = 0; index < 5; index++) processAudioFrame(harness, 0);
    expect(openaiClient.sendAudio).toHaveBeenCalledTimes(12);
    expect(openaiClient.commitAudio).toHaveBeenCalledTimes(2);
  });

  it("fails before provider setup if the OpenAI graph cannot supply 24 kHz", async () => {
    const openai = { createClient: vi.fn() };
    const harness = createHarness({ openai, actualSampleRate: 16000 });

    await expect(
      harness.dispatch(
        startMessage({
          engines: ["openai"],
          keys: { openai: "openai-key" },
        }),
      ),
    ).resolves.toEqual({
      ok: false,
      sessionId: "session-current",
      error: "audio_graph_sample_rate_unavailable",
    });
    expect(openai.createClient).not.toHaveBeenCalled();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.audioContext.close).toHaveBeenCalledOnce();
  });

  it("feeds OpenAI at 24 kHz and a comparison provider at 16 kHz from one graph", async () => {
    const openaiClient = fakeClient("openai", {
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
      commitAudio: vi.fn(),
    });
    const assemblyClient = fakeClient("assemblyai");
    const harness = createHarness({
      openai: { createClient: vi.fn(async () => openaiClient) },
      assemblyai: { createClient: vi.fn(async () => assemblyClient) },
    });

    await harness.dispatch(
      startMessage({
        engines: ["openai", "assemblyai"],
        keys: { openai: "openai-key", assemblyai: "assembly-key" },
      }),
    );
    expect(harness.AudioContext).toHaveBeenCalledWith({ sampleRate: 24000 });
    expect(harness.audioContext.createScriptProcessor).toHaveBeenCalledOnce();

    const input = processAudioFrame(harness, 0.25);
    for (let index = 0; index < 5; index++) processAudioFrame(harness, 0);
    processAudioFrame(harness, 0);
    expect(assemblyClient.sendAudio).toHaveBeenCalledTimes(7);
    expect(openaiClient.sendAudio).toHaveBeenCalledTimes(6);
    expect(openaiClient.commitAudio).toHaveBeenCalledOnce();
    expect(harness.toPcm16).toHaveBeenCalledTimes(13);
    expect(harness.toPcm16).toHaveBeenCalledWith(input, 24000, 24000);
    expect(harness.toPcm16).toHaveBeenCalledWith(input, 24000, 16000);
    expect(openaiClient.sendAudio.mock.calls[0][0]).toHaveProperty("byteLength", 4);
    expect(assemblyClient.sendAudio.mock.calls[0][0]).toHaveProperty("byteLength", 2);
  });

  it("keeps a retained WebRTC OpenAI client off the PCM bridge", async () => {
    const openaiClient = fakeClient("openai", {
      audioTransport: "webrtc-track",
      inputKind: "captured-tab-audio-track",
    });
    const harness = createHarness({
      openai: { createClient: vi.fn(async () => openaiClient) },
    });

    await harness.dispatch(
      startMessage({
        engines: ["openai"],
        keys: { openai: "openai-key" },
      }),
    );

    expect(harness.audioContext.createScriptProcessor).not.toHaveBeenCalled();
    expect(openaiClient.sendAudio).not.toHaveBeenCalled();
  });

  it("aborts a ready OpenAI client when its comparison provider rejects startup", async () => {
    const openaiClient = fakeClient("openai", {
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
    });
    const harness = createHarness({
      openai: { createClient: vi.fn(async () => openaiClient) },
      assemblyai: {
        createClient: vi.fn(async () => Promise.reject(new Error("assembly auth rejected"))),
      },
    });

    const result = await harness.dispatch(
      startMessage({
        engines: ["openai", "assemblyai"],
        keys: { openai: "openai-key", assemblyai: "bad" },
      }),
    );

    expect(result).toMatchObject({ ok: false, sessionId: "session-current" });
    expect(result.error).toContain("assembly auth rejected");
    expect(openaiClient.abort).toHaveBeenCalledOnce();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.audioContext.createScriptProcessor).not.toHaveBeenCalled();
  });

  it("acknowledges compare readiness only after every provider opens", async () => {
    const deepgramReady = deferred();
    const assemblyReady = deferred();
    const harness = createHarness({
      deepgram: { createClient: vi.fn(() => deepgramReady.promise) },
      assemblyai: { createClient: vi.fn(() => assemblyReady.promise) },
    });
    let acknowledged = false;
    const starting = harness
      .dispatch(
        startMessage({
          engines: ["deepgram", "assemblyai"],
          keys: { deepgram: "dg", assemblyai: "aai" },
        }),
      )
      .then((result) => {
        acknowledged = true;
        return result;
      });

    deepgramReady.resolve(fakeClient("deepgram"));
    await Promise.resolve();
    expect(acknowledged).toBe(false);
    assemblyReady.resolve(fakeClient("assemblyai"));

    await expect(starting).resolves.toEqual({
      ok: true,
      sessionId: "session-current",
      providers: { deepgram: { status: "ready" }, assemblyai: { status: "ready" } },
    });
    expect(harness.audioContext.createScriptProcessor).toHaveBeenCalledOnce();
  });

  it("fails compare startup and releases the media graph when one provider fails", async () => {
    const deepgramClient = fakeClient("deepgram");
    const harness = createHarness({
      deepgram: { createClient: vi.fn(async () => deepgramClient) },
      assemblyai: { createClient: vi.fn(async () => Promise.reject(new Error("auth rejected"))) },
    });

    const result = await harness.dispatch(
      startMessage({
        engines: ["deepgram", "assemblyai"],
        keys: { deepgram: "dg", assemblyai: "bad" },
      }),
    );

    expect(result).toMatchObject({ ok: false, sessionId: "session-current" });
    expect(result.error).toContain("auth rejected");
    expect(deepgramClient.abort).toHaveBeenCalledOnce();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.audioContext.close).toHaveBeenCalledOnce();
  });

  it("releases a compare client that becomes ready after its peer has failed", async () => {
    const deepgramReady = deferred();
    const lateClient = fakeClient("deepgram");
    const harness = createHarness({
      deepgram: { createClient: vi.fn(() => deepgramReady.promise) },
      assemblyai: { createClient: vi.fn(async () => Promise.reject(new Error("auth rejected"))) },
    });

    await expect(
      harness.dispatch(
        startMessage({
          engines: ["deepgram", "assemblyai"],
          keys: { deepgram: "dg", assemblyai: "bad" },
        }),
      ),
    ).resolves.toMatchObject({ ok: false, sessionId: "session-current" });

    deepgramReady.resolve(lateClient);
    await vi.waitFor(() => expect(lateClient.abort).toHaveBeenCalledOnce());
  });

  it.each([
    ["Deepgram", "deepgram", "assemblyai"],
    ["AssemblyAI", "assemblyai", "deepgram"],
  ])(
    "fails compare startup when ready %s closes while its peer is pending",
    async (_label, readyProvider, pendingProvider) => {
      let readyConfig;
      const readyClient = fakeClient(readyProvider);
      const pending = {
        createClient: vi.fn(
          ({ signal }) =>
            new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(new Error("peer cancelled")), {
                once: true,
              });
            }),
        ),
      };
      const first = {
        createClient: vi.fn(async (config) => {
          readyConfig = config;
          return readyClient;
        }),
      };
      const harness = createHarness({
        [readyProvider]: first,
        [pendingProvider]: pending,
      });
      const starting = harness.dispatch(
        startMessage({
          engines: ["deepgram", "assemblyai"],
          keys: { deepgram: "dg", assemblyai: "aai" },
        }),
      );
      await vi.waitFor(() => {
        expect(readyConfig).toBeDefined();
        expect(pending.createClient).toHaveBeenCalledOnce();
      });
      await vi.waitFor(async () => {
        const snapshot = await harness.dispatch({ target: "offscreen", type: "STATUS" });
        expect(snapshot.session.providers[readyProvider]).toEqual({ status: "ready" });
      });

      readyConfig.onClose({ code: 1006 });

      const result = await starting;
      expect(result).toMatchObject({
        ok: false,
        sessionId: "session-current",
      });
      expect(result.error).toContain(`${readyProvider}: provider_connection_closed`);
      expect(readyClient.abort).toHaveBeenCalledOnce();
      expect(harness.track.stop).toHaveBeenCalledOnce();
      expect(harness.audioContext.createScriptProcessor).not.toHaveBeenCalled();
    },
  );

  it("cancels pending provider setup without waiting for it before STOP completes", async () => {
    const provider = {
      createClient: vi.fn(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("provider cancelled")), {
              once: true,
            });
          }),
      ),
    };
    const harness = createHarness({ deepgram: provider });
    const starting = harness.dispatch(startMessage());
    await vi.waitFor(() => expect(provider.createClient).toHaveBeenCalledOnce());

    await expect(
      harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" }),
    ).resolves.toMatchObject({ ok: true, sessionId: "session-current" });
    await expect(starting).resolves.toMatchObject({ ok: false, sessionId: "session-current" });
    expect(harness.track.stop).toHaveBeenCalledOnce();
  });

  it("stops every media track that arrives after cancellation has completed", async () => {
    const mediaReady = deferred();
    const lateTracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    const getUserMedia = vi.fn(() => mediaReady.promise);
    const harness = createHarness({ getUserMedia });
    const starting = harness.dispatch(startMessage());
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());

    await expect(
      harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" }),
    ).resolves.toMatchObject({ ok: true, sessionId: "session-current" });
    mediaReady.resolve({ getTracks: () => lateTracks });

    await expect(starting).resolves.toMatchObject({
      ok: false,
      sessionId: "session-current",
      error: "start_cancelled",
    });
    for (const track of lateTracks) {
      expect(track.stop).toHaveBeenCalledOnce();
    }
    expect(harness.deepgram.createClient).not.toHaveBeenCalled();
  });

  it("forwards a final tail before acknowledging STOP teardown", async () => {
    let providerConfig;
    const client = fakeClient("deepgram", {
      close: vi.fn(async () => {
        providerConfig.onTranscript({ provider: "deepgram", text: "final tail", isFinal: true });
        return { timedOut: false };
      }),
    });
    const harness = createHarness({
      deepgram: {
        createClient: vi.fn(async (config) => {
          providerConfig = config;
          return client;
        }),
      },
    });
    await harness.dispatch(startMessage());

    await harness.dispatch({ target: "offscreen", type: "STOP", sessionId: "session-current" });

    expect(client.close).toHaveBeenCalledWith({ timeoutMs: 1500 });
    const forwarded = harness.runtimeMessages.find((message) => message.type === "STT_TRANSCRIPT");
    expect(forwarded).toMatchObject({
      type: "STT_TRANSCRIPT",
      sessionId: "session-current",
      payload: {
        eventId: "session-current:deepgram:1",
        meetingCode: "abc-defg-hij",
        captureSessionId: "session-current",
        provider: "deepgram",
        providerStreamId: "session-current:deepgram",
        inputSource: { kind: "meet-tab-audio", tabId: 42 },
        participant: {
          status: "unknown",
          id: null,
          name: null,
          providerSpeakerId: null,
        },
        sequence: 1,
        finality: "final",
        text: "final tail",
        isFinal: true,
        rawEvidenceRef: null,
      },
    });
    expect(forwarded.payload.receivedAtMs).toEqual(expect.any(Number));
    expect(harness.track.stop).toHaveBeenCalledOnce();
  });

  it("terminates and reports a correlated provider failure after readiness", async () => {
    let providerConfig;
    const client = fakeClient("deepgram");
    const harness = createHarness({
      deepgram: {
        createClient: vi.fn(async (config) => {
          providerConfig = config;
          return client;
        }),
      },
    });
    await harness.dispatch(startMessage());

    providerConfig.onClose({ code: 1006 });
    await vi.waitFor(() => {
      expect(harness.runtimeMessages).toContainEqual({
        type: "STT_SESSION_FAILED",
        sessionId: "session-current",
        provider: "deepgram",
        error: "deepgram: provider_connection_closed (1006)",
      });
    });
    await vi.waitFor(() => expect(client.abort).toHaveBeenCalledOnce());
    expect(harness.track.stop).toHaveBeenCalledOnce();
  });

  it("ignores a stale STOP instead of tearing down the current capture", async () => {
    const harness = createHarness();
    await harness.dispatch(startMessage());

    const result = await harness.dispatch({
      target: "offscreen",
      type: "STOP",
      sessionId: "older-session",
    });

    expect(result).toMatchObject({ ok: true, stale: true });
    expect(harness.track.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["detected", 0.25],
    ["silent", 0],
  ])("runs a provider-free production audio check and reports %s", async (state, audioSample) => {
    vi.useFakeTimers();
    const harness = createHarness({ audioSample });

    const checking = harness.dispatch(audioCheckMessage());
    await vi.advanceTimersByTimeAsync(1800);
    const result = await checking;

    expect(result).toEqual({
      ok: true,
      requestId: "audio-check-current",
      result: {
        state,
        durationMs: 1800,
        frameCount: expect.any(Number),
        rms: audioSample,
      },
    });
    expect(result.result.frameCount).toBeGreaterThan(0);
    expect(result.result.frameCount).toBeLessThanOrEqual(Audio.AUDIO_HEALTH_MAX_FRAMES);
    expect(Object.keys(result.result).sort()).toEqual(["durationMs", "frameCount", "rms", "state"]);
    expect(harness.sourceNode.connect).toHaveBeenCalledWith(harness.analyser);
    expect(harness.sourceNode.connect).toHaveBeenCalledWith(harness.audioContext.destination);
    expect(harness.sourceNode.disconnect).toHaveBeenCalledOnce();
    expect(harness.analyser.disconnect).toHaveBeenCalledOnce();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.audioContext.close).toHaveBeenCalledOnce();
    expect(harness.deepgram.createClient).not.toHaveBeenCalled();
    expect(harness.assemblyai.createClient).not.toHaveBeenCalled();
    expect(harness.openai.createClient).not.toHaveBeenCalled();
  });

  it("ends an audio check on track loss and releases the complete graph", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const checking = harness.dispatch(audioCheckMessage());
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.trackListeners.has("ended")).toBe(true);

    harness.trackListeners.get("ended")();
    await expect(checking).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "capture_track_ended",
    });
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.sourceNode.disconnect).toHaveBeenCalledOnce();
    expect(harness.analyser.disconnect).toHaveBeenCalledOnce();
    expect(harness.audioContext.close).toHaveBeenCalledOnce();
  });

  it("returns bounded media and graph failures while releasing acquired tracks", async () => {
    const mediaHarness = createHarness({
      getUserMedia: vi.fn(async () => Promise.reject(new Error("private device detail"))),
    });
    await expect(mediaHarness.dispatch(audioCheckMessage())).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "capture_unavailable",
    });

    const graphHarness = createHarness({
      AudioContext: vi.fn(() => {
        throw new Error("private graph detail");
      }),
    });
    const graphResult = await graphHarness.dispatch(audioCheckMessage());
    expect(graphResult).toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "audio_graph_unavailable",
    });
    expect(graphHarness.track.stop).toHaveBeenCalledOnce();
    expect(JSON.stringify(graphResult)).not.toContain("private graph detail");
  });

  it("cancels a pending audio check and stops tracks returned after cancellation", async () => {
    const mediaReady = deferred();
    const lateTracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    const harness = createHarness({ getUserMedia: vi.fn(() => mediaReady.promise) });
    const checking = harness.dispatch(audioCheckMessage());
    await vi.waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledOnce());

    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "AUDIO_CHECK_CANCEL",
        requestId: "audio-check-current",
      }),
    ).resolves.toEqual({ ok: true, requestId: "audio-check-current" });
    mediaReady.resolve({ getTracks: () => lateTracks });

    await expect(checking).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "audio_check_cancelled",
    });
    for (const track of lateTracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
  });

  it("keeps STT and audio-check ownership mutually exclusive", async () => {
    vi.useFakeTimers();
    const sttHarness = createHarness();
    await sttHarness.dispatch(startMessage());
    await expect(sttHarness.dispatch(audioCheckMessage())).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "stt_busy",
    });

    const checkHarness = createHarness();
    const checking = checkHarness.dispatch(audioCheckMessage());
    await vi.advanceTimersByTimeAsync(0);
    await expect(checkHarness.dispatch(startMessage())).resolves.toEqual({
      ok: false,
      sessionId: "session-current",
      error: "audio_check_busy",
    });
    await checkHarness.dispatch({
      target: "offscreen",
      type: "AUDIO_CHECK_CANCEL",
      requestId: "audio-check-current",
    });
    await checking;
  });

  it("does not let a stale audio cancel tear down the current check", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const checking = harness.dispatch(audioCheckMessage());
    await vi.advanceTimersByTimeAsync(0);

    await expect(
      harness.dispatch({
        target: "offscreen",
        type: "AUDIO_CHECK_CANCEL",
        requestId: "older-check",
      }),
    ).resolves.toEqual({ ok: true, requestId: "older-check", stale: true });
    expect(harness.track.stop).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1800);
    await expect(checking).resolves.toMatchObject({ ok: true });
  });
});
