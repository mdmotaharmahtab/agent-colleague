import { readFileSync } from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const bridgeSource = readFileSync(
  new URL("../extension/src/meet-audio-bridge.js", import.meta.url),
  "utf8",
);
const ACTIVATION_KEY = "usefulnote.meetAudioBridge.v1";
const ACTIVATION_MARKER = "usefulnote-meet-audio-activation-v1";
const MESSAGE_MARKER = "usefulnote-meet-audio-bridge-v1";
const currentSourceMarkerMatch = bridgeSource.match(
  /const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/,
);
const CURRENT_SOURCE_MARKER = `sha256:${currentSourceMarkerMatch?.[1] || currentSourceMarkerMatch?.[2]}`;

class FakeTrack {
  constructor(id, kind = "audio") {
    this.id = id;
    this.kind = kind;
    this.readyState = "live";
    this.listeners = new Map();
    this.stop = vi.fn(() => {
      this.readyState = "ended";
    });
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  removeEventListener(type) {
    this.listeners.delete(type);
  }

  clone() {
    return new FakeTrack(`${this.id}-clone`);
  }
}

class FakeMediaStream {
  constructor(tracks = []) {
    this.tracks = [...tracks];
  }

  getTracks() {
    return [...this.tracks];
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }

  addTrack(track) {
    this.tracks.push(track);
  }

  removeTrack(track) {
    this.tracks = this.tracks.filter((candidate) => candidate !== track);
  }
}

function digestBuffer(hex) {
  return Uint8Array.from(hex.match(/../g), (value) => Number.parseInt(value, 16)).buffer;
}

function createHarness(options = {}) {
  const dom = new JSDOM(
    `<html><body>${
      options.body ??
      (options.joined === false ? "" : '<button aria-label="Leave call">Leave</button>')
    }</body></html>`,
    { url: options.url || "https://meet.google.com/abc-defg-hij" },
  );
  for (const element of dom.window.document.querySelectorAll("button, h1, h2, [role]")) {
    element.getClientRects = () => [{}];
  }
  const storage = new Map();
  const posted = [];
  const windowListeners = new Map();
  const peerInstances = [];
  const sourceNodes = [];
  const gainNodes = [];
  const processors = [];
  const bufferSources = [];
  const mediaStreamDestinations = [];
  const nativeAudioConnect = vi.fn(function (destination) {
    if (this.connectError) throw this.connectError;
    return Object.hasOwn(this, "connectResult") ? this.connectResult : destination;
  });
  const nativeAudioDisconnect = vi.fn(function () {
    if (this.disconnectError) throw this.disconnectError;
    return Object.hasOwn(this, "disconnectResult") ? this.disconnectResult : undefined;
  });
  class FakeAudioNode {
    constructor(context, extra = {}) {
      this.context = context;
      this.numberOfInputs = 1;
      this.numberOfOutputs = 1;
      Object.assign(this, extra);
    }
  }
  Object.defineProperty(FakeAudioNode.prototype, "connect", {
    configurable: !options.immutableAudioConnect,
    enumerable: false,
    writable: !options.immutableAudioConnect,
    value: nativeAudioConnect,
  });
  Object.defineProperty(FakeAudioNode.prototype, "disconnect", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: nativeAudioDisconnect,
  });
  class FakeMediaStreamAudioSourceNode extends FakeAudioNode {
    constructor(context, stream) {
      super(context, { numberOfInputs: 0, numberOfOutputs: 1 });
      this.mediaStream = stream;
    }
  }
  class FakeAudioWorkletNode extends FakeAudioNode {
    constructor(context, { numberOfInputs = 1, numberOfOutputs = 1 } = {}) {
      super(context, { numberOfInputs, numberOfOutputs });
    }
  }
  class FakeMediaStreamAudioDestinationNode extends FakeAudioNode {
    constructor(context, trackId) {
      super(context, { numberOfInputs: 1, numberOfOutputs: 0 });
      this.stream = new FakeMediaStream([new FakeTrack(trackId)]);
    }
  }
  function createDestination(context, prefix = "bridge-destination") {
    const node = new FakeMediaStreamAudioDestinationNode(
      context,
      `${prefix}-${mediaStreamDestinations.length + 1}`,
    );
    mediaStreamDestinations.push(node);
    return node;
  }
  const setRemoteDescriptionImpl =
    options.setRemoteDescription || vi.fn(async () => options.remoteDescriptionResult);
  const audioContext = {
    state: options.contextState || "running",
    sampleRate: options.sampleRate || 48000,
    destination: {},
    createGain: vi.fn(() => {
      const node = new FakeAudioNode(audioContext, { gain: { value: 1 } });
      gainNodes.push(node);
      return node;
    }),
    createScriptProcessor: vi.fn(() => {
      const node = new FakeAudioNode(audioContext, { onaudioprocess: null });
      processors.push(node);
      return node;
    }),
    createMediaStreamSource: vi.fn((stream) => {
      const node = new FakeMediaStreamAudioSourceNode(audioContext, stream);
      sourceNodes.push(node);
      return node;
    }),
    createMediaStreamDestination: vi.fn(() => createDestination(audioContext)),
    createConstantSource: vi.fn(
      () => new FakeAudioNode(audioContext, { start: vi.fn(), stop: vi.fn() }),
    ),
    createBufferSource: vi.fn(() => {
      const node = new FakeAudioNode(audioContext, {
        buffer: null,
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      });
      bufferSources.push(node);
      return node;
    }),
    decodeAudioData: vi.fn(async () => ({
      numberOfChannels: options.channels || 1,
      duration: options.durationSeconds || 1,
    })),
    resume: vi.fn(async () => {
      audioContext.state = options.resumeStaysSuspended ? "suspended" : "running";
    }),
    close: vi.fn(async () => {}),
  };
  const AudioContext = vi.fn(() => audioContext);
  class FakePeerConnection {
    constructor() {
      this.listeners = new Map();
      this.senders = [];
      this.receivers = (options.initialReceiverTracks || []).map((track) => ({ track }));
      peerInstances.push(this);
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    removeEventListener(type, listener) {
      if (this.listeners.get(type) === listener) this.listeners.delete(type);
    }

    getSenders() {
      return this.senders;
    }

    getReceivers() {
      return [...this.receivers];
    }

    setRemoteDescription(...args) {
      return setRemoteDescriptionImpl.apply(this, args);
    }

    emitTrack(track, { registerReceiver = true } = {}) {
      const receiver = { track };
      if (registerReceiver) this.receivers.push(receiver);
      this.listeners.get("track")?.({ track, receiver, streams: [new FakeMediaStream([track])] });
    }
  }
  const nativeSetRemoteDescription = FakePeerConnection.prototype.setRemoteDescription;
  const nativeSetRemoteDescriptionDescriptor = Object.getOwnPropertyDescriptor(
    FakePeerConnection.prototype,
    "setRemoteDescription",
  );
  const gumStream = options.gumStream || new FakeMediaStream([new FakeTrack("local-mic")]);
  const getUserMedia = vi.fn(async () => gumStream);
  const mediaDevices = { getUserMedia };
  const pageWindow = {
    AudioNode: FakeAudioNode,
    MediaStreamAudioSourceNode: FakeMediaStreamAudioSourceNode,
    AudioWorkletNode: FakeAudioWorkletNode,
    AudioContext,
    RTCPeerConnection: FakePeerConnection,
    postMessage: vi.fn((message, targetOrigin) => posted.push({ message, targetOrigin })),
    addEventListener: vi.fn((type, listener) => windowListeners.set(type, listener)),
    removeEventListener: vi.fn((type, listener) => {
      if (windowListeners.get(type) === listener) windowListeners.delete(type);
    }),
  };
  const nativePeerConnectionWindowDescriptor = Object.getOwnPropertyDescriptor(
    pageWindow,
    "RTCPeerConnection",
  );
  const sessionStorage = {
    getItem: vi.fn((name) => storage.get(name) ?? null),
    setItem: vi.fn((name, value) => storage.set(name, value)),
    removeItem: vi.fn((name) => storage.delete(name)),
  };
  const now = Date.now();
  if (options.activation !== null) {
    const activation = {
      marker: ACTIVATION_MARKER,
      runId: "bridge-run",
      mode: options.mode || "listener",
      expiresAt: now + 60000,
      meetingPath: dom.window.location.pathname,
      maxDurationMs: 120000,
      ...(options.mode === "speaker" || options.activation?.mode === "speaker"
        ? { expectedSha256: "ab".repeat(32) }
        : {}),
      ...(options.activation || {}),
    };
    storage.set(ACTIVATION_KEY, JSON.stringify(activation));
  }
  const context = {
    window: pageWindow,
    document: dom.window.document,
    location: dom.window.location,
    sessionStorage,
    navigator: { mediaDevices },
    MediaStream: FakeMediaStream,
    Uint8Array,
    Float32Array,
    DataView,
    Date,
    Math,
    JSON,
    Promise,
    Object,
    Number,
    String,
    RegExp,
    Array,
    Map,
    Set,
    Error,
    crypto: {
      subtle: {
        digest: vi.fn(async () => digestBuffer(options.digestHex || "ab".repeat(32))),
      },
    },
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    getComputedStyle: (element) => dom.window.getComputedStyle(element),
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(bridgeSource, context);

  function createPlaybackContext() {
    const playbackContext = {
      destinations: [],
      createMediaStreamDestination: vi.fn(() => {
        const node = createDestination(playbackContext, "output-tap");
        playbackContext.destinations.push(node);
        return node;
      }),
    };
    return playbackContext;
  }

  function createPlaybackSource(playbackContext, track = new FakeTrack("meet-output")) {
    return new FakeMediaStreamAudioSourceNode(playbackContext, new FakeMediaStream([track]));
  }

  function createPlaybackWorklet(playbackContext, nodeOptions = {}) {
    return new FakeAudioWorkletNode(playbackContext, nodeOptions);
  }

  function dispatchControl(fields, overrides = {}) {
    windowListeners.get("message")?.({
      source: overrides.source || pageWindow,
      origin: overrides.origin || dom.window.location.origin,
      data: {
        marker: MESSAGE_MARKER,
        direction: "content-to-main",
        type: "BRIDGE_CONTROL",
        runId: "bridge-run",
        mode: options.mode || "listener",
        sessionId: null,
        ...fields,
      },
    });
  }

  return {
    dom,
    window: pageWindow,
    sessionStorage,
    storage,
    posted,
    getUserMedia,
    mediaDevices,
    AudioContext,
    audioContext,
    processors,
    sourceNodes,
    gainNodes,
    bufferSources,
    peerInstances,
    mediaStreamDestinations,
    get destinationTrack() {
      return mediaStreamDestinations[0]?.stream.getAudioTracks()[0] || null;
    },
    AudioNode: FakeAudioNode,
    nativeAudioConnect,
    nativeAudioDisconnect,
    createPlaybackContext,
    createPlaybackSource,
    createPlaybackWorklet,
    NativePeerConnection: FakePeerConnection,
    nativePeerConnectionWindowDescriptor,
    nativeSetRemoteDescription,
    nativeSetRemoteDescriptionDescriptor,
    setRemoteDescriptionImpl,
    dispatchControl,
  };
}

function bridgeMessages(harness, type) {
  return harness.posted.map((item) => item.message).filter((message) => message.type === type);
}

function connectQualifyingPlaybackGraph(harness) {
  const context = harness.createPlaybackContext();
  const worklet = harness.createPlaybackWorklet(context, {
    numberOfInputs: 5,
    numberOfOutputs: 0,
  });
  const tracks = [new FakeTrack("meet-output-one"), new FakeTrack("meet-output-two")];
  const sources = tracks.map((track) => harness.createPlaybackSource(context, track));
  sources[0].connect(worklet, 0, 0);
  sources[1].connect(worklet, 0, 1);
  return { context, worklet, sources, tracks };
}

function minimalWavBase64() {
  const bytes = Buffer.alloc(44);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(36, 4);
  bytes.write("WAVE", 8, "ascii");
  return bytes.toString("base64");
}

async function preparedSpeakerHarness(options = {}) {
  const harness = createHarness({ mode: "speaker", ...options });
  const api = harness.window.__usefulNoteMeetAudioBridge;
  api.appendChunk("bridge-run", 1, minimalWavBase64());
  await api.finishLoad("bridge-run", 1);
  harness.dispatchControl({ state: "background_ready" });
  const peer = new harness.window.RTCPeerConnection();
  return { harness, api, peer };
}

describe("MAIN-world Meet audio bridge", () => {
  afterEach(() => vi.useRealTimers());
  it("is inert without a valid activation or when expiry/path validation fails", () => {
    for (const options of [
      { activation: null },
      { activation: { expiresAt: Date.now() - 1 } },
      { activation: { meetingPath: "/xyz-abcd-efg" } },
      { activation: { expiresAt: Date.now() + 60 * 60 * 1000 } },
      { activation: { maxDurationMs: 300001 } },
    ]) {
      const harness = createHarness(options);
      expect(harness.window.__usefulNoteMeetAudioBridge).toBeUndefined();
      expect(harness.mediaDevices.getUserMedia).toBe(harness.getUserMedia);
      expect(harness.window.addEventListener).not.toHaveBeenCalled();
      expect(harness.posted).toEqual([]);
    }
  });

  it("accepts the bounded five-minute general-companion bridge lifetime", () => {
    const harness = createHarness({ activation: { maxDurationMs: 300000 } });
    expect(harness.window.__usefulNoteMeetAudioBridge).toBeDefined();
    expect(harness.storage.has(ACTIVATION_KEY)).toBe(true);
  });

  it("automatically cleans hooks at expiry and uses native media if a call beats the timer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T03:00:00Z"));
    const automatic = createHarness({
      mode: "listener",
      activation: { expiresAt: Date.now() + 1000 },
    });
    const automaticApi = automatic.window.__usefulNoteMeetAudioBridge;
    expect(automatic.mediaDevices.getUserMedia).not.toBe(automatic.getUserMedia);
    expect(automatic.window.RTCPeerConnection).not.toBe(automatic.NativePeerConnection);

    await vi.advanceTimersByTimeAsync(1000);
    expect(automatic.mediaDevices.getUserMedia).toBe(automatic.getUserMedia);
    expect(automatic.window.RTCPeerConnection).toBe(automatic.NativePeerConnection);
    expect(automatic.window.__usefulNoteMeetAudioBridge).toBeUndefined();
    expect(automatic.storage.has(ACTIVATION_KEY)).toBe(false);
    expect(automaticApi.status("bridge-run")).toMatchObject({ ok: true, state: "cleaned" });
    expect(bridgeMessages(automatic, "BRIDGE_STATUS").at(-1)).toMatchObject({ state: "cleaned" });

    const guarded = createHarness({
      mode: "speaker",
      activation: { expiresAt: Date.now() + 1000 },
    });
    const wrappedGetUserMedia = guarded.mediaDevices.getUserMedia;
    vi.setSystemTime(new Date(Date.now() + 1001));
    const nativeStream = await wrappedGetUserMedia({ audio: true });
    expect(nativeStream).toBeTruthy();
    expect(guarded.getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(guarded.mediaDevices.getUserMedia).toBe(guarded.getUserMedia);
    expect(guarded.window.RTCPeerConnection).toBe(guarded.NativePeerConnection);
    expect(guarded.window.__usefulNoteMeetAudioBridge).toBeUndefined();
    expect(guarded.storage.has(ACTIVATION_KEY)).toBe(false);
    expect(bridgeMessages(guarded, "BRIDGE_STATUS").at(-1)).toMatchObject({ state: "cleaned" });
  });

  it("mixes only the playback output tap, ignores receiver/local tracks, and emits PCM", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    expect(api).toBeDefined();
    expect(bridgeMessages(harness, "BRIDGE_READY")).toHaveLength(1);
    expect(bridgeMessages(harness, "BRIDGE_READY")[0].sourceMarker).toBe(CURRENT_SOURCE_MARKER);
    harness.dispatchControl({ type: "BRIDGE_DISCOVER" });
    expect(bridgeMessages(harness, "BRIDGE_READY")).toHaveLength(2);
    expect(bridgeMessages(harness, "BRIDGE_READY")[1].sourceMarker).toBe(CURRENT_SOURCE_MARKER);

    const localStream = await harness.mediaDevices.getUserMedia({ audio: true });
    expect(localStream).toBeTruthy();
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    const peer = new harness.window.RTCPeerConnection();
    const remote = new FakeTrack("remote-track");
    peer.emitTrack(remote);
    peer.emitTrack(remote);
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    const playback = connectQualifyingPlaybackGraph(harness);
    expect(harness.audioContext.createMediaStreamSource).toHaveBeenCalledOnce();
    const mixedTrack = harness.audioContext.createMediaStreamSource.mock.calls[0][0]
      .getAudioTracks()
      .at(0);
    expect(mixedTrack).toBe(playback.context.destinations[0].stream.getAudioTracks()[0]);
    expect(mixedTrack).not.toBe(remote);
    expect(mixedTrack).not.toBe(localStream.getAudioTracks()[0]);
    expect(harness.gainNodes[0].gain.value).toBe(4);
    expect(harness.gainNodes[1].gain.value).toBe(0);

    harness.dispatchControl({ state: "background_ready" }, { source: {} });
    expect(api.status("bridge-run").backgroundReady).toBe(false);
    harness.dispatchControl({ state: "background_ready" });
    harness.dispatchControl({ state: "start", sessionId: "stt-session" });
    await vi.waitFor(() => expect(api.status("bridge-run").state).toBe("running"));
    expect(api.status("bridge-run")).toMatchObject({
      frameCount: 0,
      nonSilentFrameCount: 0,
      lastRms: 0,
      peakRms: 0,
      outputTapSourceCount: 2,
      outputTapReady: true,
    });
    const silence = new Float32Array(4);
    const rawFrame = new Float32Array([0.004236, -0.004236, 0.004236, -0.004236]);
    const rawRms = Math.sqrt(rawFrame.reduce((sum, value) => sum + value * value, 0) / 4);
    expect(rawRms).toBeLessThan(0.005);
    const frame = Float32Array.from(rawFrame, (value) => value * harness.gainNodes[0].gain.value);
    harness.processors[0].onaudioprocess({ inputBuffer: { getChannelData: () => silence } });
    harness.processors[0].onaudioprocess({ inputBuffer: { getChannelData: () => frame } });
    const chunks = bridgeMessages(harness, "BRIDGE_PCM");
    expect(chunks.map((chunk) => chunk.sequence)).toEqual([1, 2]);
    expect(chunks[0]).toMatchObject({
      runId: "bridge-run",
      mode: "listener",
      sessionId: "stt-session",
      state: "chunk",
      sampleRate: 48000,
    });
    expect(chunks[0].pcmBase64.length).toBeLessThanOrEqual(32768);
    expect(chunks.every((chunk) => chunk.sourceMarker === CURRENT_SOURCE_MARKER)).toBe(true);
    expect(
      bridgeMessages(harness, "BRIDGE_STATUS").every(
        (message) => message.sourceMarker === CURRENT_SOURCE_MARKER,
      ),
    ).toBe(true);
    expect(Buffer.from(chunks[0].pcmBase64, "base64").every((value) => value === 0)).toBe(true);
    expect(JSON.stringify(chunks)).not.toMatch(/key|token|transcript|participant/i);
    expect(JSON.stringify(harness.posted)).not.toMatch(
      /frameCount|nonSilentFrameCount|lastRms|peakRms|outputTap/,
    );
    const energy = api.status("bridge-run");
    expect(energy).toMatchObject({ frameCount: 2, nonSilentFrameCount: 1 });
    expect(energy.lastRms).toBeGreaterThan(0.005);
    expect(energy.lastRms).toBeCloseTo(rawRms * 4, 6);
    expect(energy.peakRms).toBe(energy.lastRms);
    expect(Number.isFinite(energy.lastRms)).toBe(true);
    expect(energy.lastRms).toBeGreaterThanOrEqual(0);
    expect(energy.peakRms).toBeLessThanOrEqual(1);

    const processorCallback = harness.processors[0].onaudioprocess;
    await expect(api.cleanup("bridge-run")).resolves.toMatchObject({
      ok: true,
      state: "cleaned",
      finalSequence: 2,
    });
    expect(bridgeMessages(harness, "BRIDGE_STATUS").at(-1)).toMatchObject({
      state: "cleaned",
      finalSequence: 2,
    });
    expect(harness.processors[0].onaudioprocess).toBeNull();
    processorCallback({ inputBuffer: { getChannelData: () => frame } });
    expect(bridgeMessages(harness, "BRIDGE_PCM")).toHaveLength(2);
    expect(api.status("bridge-run")).toMatchObject({
      frameCount: 0,
      nonSilentFrameCount: 0,
      lastRms: 0,
      peakRms: 0,
    });
    expect(harness.mediaDevices.getUserMedia).toBe(harness.getUserMedia);
    expect(harness.audioContext.close).toHaveBeenCalledOnce();
    expect(
      harness.nativeAudioDisconnect.mock.contexts.filter(
        (context) => context === harness.gainNodes[0],
      ),
    ).toHaveLength(1);
    expect(remote.stop).not.toHaveBeenCalled();
    expect(localStream.getAudioTracks()[0].stop).not.toHaveBeenCalled();
    for (const track of playback.tracks) expect(track.stop).not.toHaveBeenCalled();
  });

  it("does not let local getUserMedia or outbound sender tracks satisfy listener Start", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const localStream = await harness.mediaDevices.getUserMedia({ audio: true });
    const localTrack = localStream.getAudioTracks()[0];
    const peer = new harness.window.RTCPeerConnection();
    peer.senders = [{ track: localTrack }];
    harness.dispatchControl({ state: "background_ready" });

    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(api.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        error: "listener_output_tap_unavailable",
      }),
    );
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    expect(localTrack.stop).not.toHaveBeenCalled();
    await api.cleanup("bridge-run");
  });

  it("discovers receivers for diagnostics but does not let them satisfy listener Start", async () => {
    const immediateTrack = new FakeTrack("receiver-at-construction");
    const immediate = createHarness({
      mode: "listener",
      initialReceiverTracks: [immediateTrack],
    });
    const immediateApi = immediate.window.__usefulNoteMeetAudioBridge;
    new immediate.window.RTCPeerConnection();
    expect(immediate.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    immediate.dispatchControl({ state: "background_ready" });
    immediate.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(immediateApi.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        error: "listener_output_tap_unavailable",
      }),
    );
    await immediateApi.cleanup("bridge-run");
    expect(immediateTrack.stop).not.toHaveBeenCalled();

    const beforeStart = createHarness({ mode: "listener" });
    const beforeStartApi = beforeStart.window.__usefulNoteMeetAudioBridge;
    const peer = new beforeStart.window.RTCPeerConnection();
    const receiverTrack = new FakeTrack("receiver-before-start");
    peer.receivers = [{ track: receiverTrack }];
    expect(beforeStart.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    beforeStart.dispatchControl({ state: "background_ready" });
    beforeStart.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(beforeStartApi.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        error: "listener_output_tap_unavailable",
      }),
    );
    expect(beforeStart.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    await beforeStartApi.cleanup("bridge-run");
    expect(receiverTrack.stop).not.toHaveBeenCalled();
  });

  it("tees the exact Meet playback graph once and preserves native connect results", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const context = harness.createPlaybackContext();
    const worklet = harness.createPlaybackWorklet(context, {
      numberOfInputs: 5,
      numberOfOutputs: 0,
    });
    const first = harness.createPlaybackSource(context, new FakeTrack("meet-owned-first"));
    const second = harness.createPlaybackSource(context, new FakeTrack("meet-owned-second"));
    const firstResult = { native: "first" };
    const secondResult = { native: "second" };
    first.connectResult = firstResult;
    second.connectResult = secondResult;

    expect(first.connect(worklet, 0, 0)).toBe(firstResult);
    expect(api.status("bridge-run")).toMatchObject({
      outputTapSourceCount: 0,
      outputTapReady: false,
    });
    expect(second.connect(worklet, 0, 1)).toBe(secondResult);
    expect(api.status("bridge-run")).toMatchObject({
      outputTapSourceCount: 2,
      outputTapReady: true,
    });
    expect(context.createMediaStreamDestination).toHaveBeenCalledOnce();
    expect(harness.audioContext.createMediaStreamSource).toHaveBeenCalledOnce();

    const destination = context.destinations[0];
    const firstTeeCalls = harness.nativeAudioConnect.mock.calls.filter(
      (call, index) =>
        harness.nativeAudioConnect.mock.contexts[index] === first && call[0] === destination,
    );
    const secondTeeCalls = harness.nativeAudioConnect.mock.calls.filter(
      (call, index) =>
        harness.nativeAudioConnect.mock.contexts[index] === second && call[0] === destination,
    );
    expect(firstTeeCalls).toHaveLength(1);
    expect(secondTeeCalls).toHaveLength(1);

    expect(first.connect(worklet, 0, 0)).toBe(firstResult);
    expect(context.createMediaStreamDestination).toHaveBeenCalledOnce();
    expect(api.status("bridge-run").outputTapSourceCount).toBe(2);
    expect(
      harness.nativeAudioConnect.mock.calls.filter(
        (call, index) =>
          harness.nativeAudioConnect.mock.contexts[index] === first && call[0] === destination,
      ),
    ).toHaveLength(1);

    harness.dispatchControl({ state: "background_ready" });
    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() => expect(api.status("bridge-run").state).toBe("running"));
    await api.cleanup("bridge-run");
  });

  it("keeps Start pending until the playback graph appears, then permits retry", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    harness.dispatchControl({ state: "background_ready" });

    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(api.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        error: "listener_output_tap_unavailable",
        outputTapReady: false,
      }),
    );

    connectQualifyingPlaybackGraph(harness);
    await vi.waitFor(() =>
      expect(api.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        outputTapSourceCount: 2,
        outputTapReady: true,
      }),
    );
    expect(api.status("bridge-run")).not.toHaveProperty("error");

    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(api.status("bridge-run")).toMatchObject({ ok: true, state: "running" }),
    );
    await api.cleanup("bridge-run");
  });

  it("drops stale tap readiness on disconnect and re-tees after native reconnect", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const playback = connectQualifyingPlaybackGraph(harness);
    const [first, second] = playback.sources;
    const destination = playback.context.destinations[0];
    harness.dispatchControl({ state: "background_ready" });
    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() => expect(api.status("bridge-run").state).toBe("running"));

    const disconnectResult = { native: "disconnect" };
    first.disconnectResult = disconnectResult;
    expect(first.disconnect(playback.worklet, 0, 0)).toBe(disconnectResult);
    expect(api.status("bridge-run")).toMatchObject({
      state: "ready",
      error: "listener_output_tap_unavailable",
      outputTapSourceCount: 0,
      outputTapReady: false,
    });

    first.connect(playback.worklet, 0, 0);
    expect(api.status("bridge-run")).toMatchObject({
      state: "running",
      outputTapSourceCount: 2,
      outputTapReady: true,
    });
    expect(api.status("bridge-run")).not.toHaveProperty("error");
    for (const source of [first, second]) {
      expect(
        harness.nativeAudioConnect.mock.calls.filter(
          (call, index) =>
            harness.nativeAudioConnect.mock.contexts[index] === source && call[0] === destination,
        ),
      ).toHaveLength(2);
    }

    const nativeError = new Error("native disconnect failure");
    first.disconnectError = nativeError;
    expect(() => first.disconnect(playback.worklet, 0, 0)).toThrow(nativeError);
    expect(api.status("bridge-run")).toMatchObject({
      state: "running",
      outputTapSourceCount: 2,
      outputTapReady: true,
    });
    await api.cleanup("bridge-run");
  });

  it("ignores local microphone and non-exact playback graphs", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const context = harness.createPlaybackContext();
    for (const nodeOptions of [
      { numberOfInputs: 1, numberOfOutputs: 1 },
      { numberOfInputs: 4, numberOfOutputs: 0 },
      { numberOfInputs: 5, numberOfOutputs: 1 },
    ]) {
      const target = harness.createPlaybackWorklet(context, nodeOptions);
      harness.createPlaybackSource(context, new FakeTrack("local-mic-one")).connect(target, 0, 0);
      harness.createPlaybackSource(context, new FakeTrack("local-mic-two")).connect(target, 0, 1);
    }
    const unconfirmedTarget = harness.createPlaybackWorklet(context, {
      numberOfInputs: 5,
      numberOfOutputs: 0,
    });
    harness
      .createPlaybackSource(context, new FakeTrack("single-unconfirmed-source"))
      .connect(unconfirmedTarget, 0, 0);

    expect(context.createMediaStreamDestination).not.toHaveBeenCalled();
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    expect(api.status("bridge-run")).toMatchObject({
      outputTapSourceCount: 0,
      outputTapReady: false,
    });
    await api.cleanup("bridge-run");
  });

  it("preserves native connect throws without creating a playback tap", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const context = harness.createPlaybackContext();
    const worklet = harness.createPlaybackWorklet(context, {
      numberOfInputs: 5,
      numberOfOutputs: 0,
    });
    const source = harness.createPlaybackSource(context, new FakeTrack("throwing-source"));
    const nativeError = new Error("native connect failure");
    source.connectError = nativeError;

    expect(() => source.connect(worklet, 0, 0)).toThrow(nativeError);
    expect(context.createMediaStreamDestination).not.toHaveBeenCalled();
    expect(api.status("bridge-run").outputTapSourceCount).toBe(0);
    await api.cleanup("bridge-run");
  });

  it("stays inert when connect is immutable and after immutable cleanup", async () => {
    const initiallyImmutable = createHarness({
      mode: "listener",
      immutableAudioConnect: true,
    });
    expect(initiallyImmutable.AudioNode.prototype.connect).toBe(
      initiallyImmutable.nativeAudioConnect,
    );
    connectQualifyingPlaybackGraph(initiallyImmutable);
    expect(
      initiallyImmutable.window.__usefulNoteMeetAudioBridge.status("bridge-run"),
    ).toMatchObject({ outputTapSourceCount: 0, outputTapReady: false });
    await initiallyImmutable.window.__usefulNoteMeetAudioBridge.cleanup("bridge-run");

    const late = createHarness({ mode: "listener" });
    const api = late.window.__usefulNoteMeetAudioBridge;
    connectQualifyingPlaybackGraph(late);
    expect(api.status("bridge-run").outputTapSourceCount).toBe(2);
    const installedWrapper = late.AudioNode.prototype.connect;
    Object.defineProperty(late.AudioNode.prototype, "connect", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: installedWrapper,
    });
    await api.cleanup("bridge-run");
    expect(late.AudioNode.prototype.connect).toBe(installedWrapper);
    expect(api.status("bridge-run")).toMatchObject({
      state: "cleaned",
      outputTapSourceCount: 0,
      outputTapReady: false,
    });

    const lateContext = late.createPlaybackContext();
    const lateWorklet = late.createPlaybackWorklet(lateContext, {
      numberOfInputs: 5,
      numberOfOutputs: 0,
    });
    late.createPlaybackSource(lateContext).connect(lateWorklet, 0, 0);
    late.createPlaybackSource(lateContext).connect(lateWorklet, 0, 1);
    expect(lateContext.createMediaStreamDestination).not.toHaveBeenCalled();
    expect(api.status("bridge-run").outputTapSourceCount).toBe(0);
  });

  it("cleans only bridge tee resources and never stops Meet-owned tracks", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const playback = connectQualifyingPlaybackGraph(harness);
    const destination = playback.context.destinations[0];
    const destinationTrack = destination.stream.getAudioTracks()[0];
    const remote = new FakeTrack("receiver-diagnostic");
    const peer = new harness.window.RTCPeerConnection();
    peer.emitTrack(remote);

    await api.cleanup("bridge-run");

    for (const source of playback.sources) {
      const disconnects = harness.nativeAudioDisconnect.mock.calls.filter(
        (call, index) => harness.nativeAudioDisconnect.mock.contexts[index] === source,
      );
      expect(disconnects).toEqual([[destination]]);
    }
    for (const track of playback.tracks) expect(track.stop).not.toHaveBeenCalled();
    expect(remote.stop).not.toHaveBeenCalled();
    expect(destinationTrack.stop).toHaveBeenCalledOnce();
    expect(api.status("bridge-run")).toMatchObject({
      state: "cleaned",
      outputTapSourceCount: 0,
      outputTapReady: false,
    });
  });

  it("rescans receivers after a successful remote description without needing a track event", async () => {
    const nativeResult = { applied: true };
    const harness = createHarness({
      mode: "listener",
      remoteDescriptionResult: nativeResult,
    });
    const peer = new harness.window.RTCPeerConnection();
    const remote = new FakeTrack("receiver-after-description");
    peer.receivers = [{ track: remote }];

    await expect(peer.setRemoteDescription({ type: "answer", sdp: "test" })).resolves.toBe(
      nativeResult,
    );
    expect(harness.setRemoteDescriptionImpl).toHaveBeenCalledOnce();
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    await harness.window.__usefulNoteMeetAudioBridge.cleanup("bridge-run");
    expect(remote.stop).not.toHaveBeenCalled();
  });

  it("ignores video, ended receiver, local microphone, and sender-only tracks", async () => {
    const harness = createHarness({ mode: "listener" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const localStream = await harness.mediaDevices.getUserMedia({ audio: true });
    const peer = new harness.window.RTCPeerConnection();
    const ended = new FakeTrack("ended-receiver");
    ended.readyState = "ended";
    peer.receivers = [{ track: new FakeTrack("remote-video", "video") }, { track: ended }];
    peer.senders = [
      { track: localStream.getAudioTracks()[0] },
      { track: new FakeTrack("sender-only") },
    ];

    await peer.setRemoteDescription({ type: "answer", sdp: "test" });
    harness.dispatchControl({ state: "background_ready" });
    harness.dispatchControl({ state: "start", sessionId: "listener-session" });
    await vi.waitFor(() =>
      expect(api.status("bridge-run")).toMatchObject({
        ok: true,
        state: "ready",
        error: "listener_output_tap_unavailable",
      }),
    );
    expect(harness.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    await api.cleanup("bridge-run");
  });

  it("preserves remote-description rejection and ignores fulfillment after cleanup", async () => {
    const rejection = new Error("native description rejected");
    const rejected = createHarness({
      mode: "listener",
      setRemoteDescription: vi.fn(async () => {
        throw rejection;
      }),
    });
    const rejectedPeer = new rejected.window.RTCPeerConnection();
    rejectedPeer.receivers = [{ track: new FakeTrack("must-not-observe-after-rejection") }];
    await expect(rejectedPeer.setRemoteDescription({ type: "answer" })).rejects.toBe(rejection);
    expect(rejected.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    await rejected.window.__usefulNoteMeetAudioBridge.cleanup("bridge-run");

    let resolveDescription;
    const late = createHarness({
      mode: "listener",
      setRemoteDescription: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveDescription = resolve;
          }),
      ),
    });
    const lateApi = late.window.__usefulNoteMeetAudioBridge;
    const latePeer = new late.window.RTCPeerConnection();
    const lateRemote = new FakeTrack("late-receiver");
    latePeer.receivers = [{ track: lateRemote }];
    const pending = latePeer.setRemoteDescription({ type: "answer" });
    await lateApi.cleanup("bridge-run");
    const nativeResult = { applied: "late" };
    resolveDescription(nativeResult);
    await expect(pending).resolves.toBe(nativeResult);
    expect(late.audioContext.createMediaStreamSource).not.toHaveBeenCalled();
    expect(lateRemote.stop).not.toHaveBeenCalled();
  });

  it("restores only its own remote-description prototype hook during cleanup", async () => {
    const restored = createHarness({ mode: "listener" });
    const restoredPrototype = restored.NativePeerConnection.prototype;
    expect(restoredPrototype.setRemoteDescription).not.toBe(restored.nativeSetRemoteDescription);
    expect(restored.window.RTCPeerConnection).not.toBe(restored.NativePeerConnection);
    await restored.window.__usefulNoteMeetAudioBridge.cleanup("bridge-run");
    expect(Object.getOwnPropertyDescriptor(restored.window, "RTCPeerConnection")).toEqual(
      restored.nativePeerConnectionWindowDescriptor,
    );
    expect(Object.getOwnPropertyDescriptor(restoredPrototype, "setRemoteDescription")).toEqual(
      restored.nativeSetRemoteDescriptionDescriptor,
    );

    const preserved = createHarness({ mode: "listener" });
    const preservedPrototype = preserved.NativePeerConnection.prototype;
    const subsequentWrapper = vi.fn(async () => "subsequent");
    Object.defineProperty(preservedPrototype, "setRemoteDescription", {
      ...preserved.nativeSetRemoteDescriptionDescriptor,
      value: subsequentWrapper,
    });
    await preserved.window.__usefulNoteMeetAudioBridge.cleanup("bridge-run");
    expect(preservedPrototype.setRemoteDescription).toBe(subsequentWrapper);
  });

  it("finishes cleanup when the host makes its installed constructor read-only", async () => {
    const remote = new FakeTrack("remote-on-read-only-host");
    const harness = createHarness({
      mode: "listener",
      initialReceiverTracks: [remote],
    });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    new harness.window.RTCPeerConnection();
    const installedWrapper = harness.window.RTCPeerConnection;
    Object.defineProperty(harness.window, "RTCPeerConnection", {
      configurable: false,
      enumerable: true,
      writable: false,
      value: installedWrapper,
    });

    await expect(api.cleanup("bridge-run")).resolves.toEqual({
      ok: true,
      state: "cleaned",
      finalSequence: 0,
    });
    expect(api.status("bridge-run")).toMatchObject({ ok: true, state: "cleaned" });
    expect(harness.window.RTCPeerConnection).toBe(installedWrapper);
    expect(
      Object.getOwnPropertyDescriptor(
        harness.NativePeerConnection.prototype,
        "setRemoteDescription",
      ),
    ).toEqual(harness.nativeSetRemoteDescriptionDescriptor);
    expect(harness.audioContext.close).not.toHaveBeenCalled();
    expect(harness.storage.has(ACTIVATION_KEY)).toBe(false);
    expect(harness.window.__usefulNoteMeetAudioBridge).toBeUndefined();
    expect(remote.stop).not.toHaveBeenCalled();
    const sourceCountAfterCleanup = harness.audioContext.createMediaStreamSource.mock.calls.length;
    const postCleanupPeer = new harness.window.RTCPeerConnection();
    postCleanupPeer.emitTrack(new FakeTrack("post-cleanup-remote"));
    expect(harness.audioContext.createMediaStreamSource).toHaveBeenCalledTimes(
      sourceCountAfterCleanup,
    );
  });

  it("substitutes speaker input, verifies the WAV hash, starts once after join, and cleans up", async () => {
    const harness = createHarness({ mode: "speaker" });
    const api = harness.window.__usefulNoteMeetAudioBridge;
    const stream = await harness.mediaDevices.getUserMedia({ audio: true, video: false });
    expect(harness.gainNodes[0].gain.value).toBe(0);
    expect(harness.getUserMedia).not.toHaveBeenCalled();
    expect(stream.getAudioTracks()).toHaveLength(1);
    expect(stream.getAudioTracks()[0].id).toContain("bridge-destination");

    const peer = new harness.window.RTCPeerConnection();
    peer.senders = [{ track: stream.getAudioTracks()[0] }];
    const wav = minimalWavBase64();
    expect(api.appendChunk("bridge-run", 1, wav)).toMatchObject({ ok: true, sequence: 1 });
    await expect(api.finishLoad("bridge-run", 1)).resolves.toMatchObject({
      ok: true,
      state: "ready",
      durationMs: 1000,
    });
    await expect(api.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "background_not_ready",
    });

    // A failed precondition must not consume the one allowed playback start.
    const fresh = createHarness({ mode: "speaker" });
    const freshApi = fresh.window.__usefulNoteMeetAudioBridge;
    const freshStream = await fresh.mediaDevices.getUserMedia({ audio: true });
    const freshPeer = new fresh.window.RTCPeerConnection();
    freshPeer.senders = [{ track: freshStream.getAudioTracks()[0] }];
    freshApi.appendChunk("bridge-run", 1, wav);
    await freshApi.finishLoad("bridge-run", 1);
    fresh.dispatchControl({ state: "background_ready" });
    await expect(freshApi.start("bridge-run")).resolves.toMatchObject({
      ok: true,
      state: "running",
      senderCount: 1,
      substitutedSenderCount: 1,
    });
    expect(fresh.bufferSources[0].start).toHaveBeenCalledOnce();
    await expect(freshApi.start("bridge-run")).resolves.toMatchObject({
      ok: false,
      error: "bridge_start_repeated",
    });
    await expect(freshApi.cleanup("bridge-run")).resolves.toMatchObject({
      ok: true,
      state: "cleaned",
    });
    expect(fresh.destinationTrack.stop).toHaveBeenCalled();
    expect(fresh.audioContext.close).toHaveBeenCalledOnce();
    expect(fresh.storage.has(ACTIVATION_KEY)).toBe(false);
    expect(fresh.mediaDevices.getUserMedia).toBe(fresh.getUserMedia);
  });

  it("accepts correlated visible speaker load and start messages from the content script", async () => {
    const harness = createHarness({ mode: "speaker" });
    const stream = await harness.mediaDevices.getUserMedia({ audio: true, video: false });
    const peer = new harness.window.RTCPeerConnection();
    peer.senders = [{ track: stream.getAudioTracks()[0] }];
    const wav = minimalWavBase64();

    harness.dispatchControl({
      type: "BRIDGE_SPEAKER_CHUNK",
      requestId: "visible-speaker-chunk-1",
      sequence: 1,
      wavBase64: wav,
    });
    expect(bridgeMessages(harness, "BRIDGE_SPEAKER_RESULT").at(-1)).toMatchObject({
      requestId: "visible-speaker-chunk-1",
      operation: "append",
      ok: true,
      sequence: 1,
      bytes: 44,
    });

    harness.dispatchControl({
      type: "BRIDGE_SPEAKER_FINISH",
      requestId: "visible-speaker-finish-1",
      finalSequence: 1,
    });
    await vi.waitFor(() =>
      expect(bridgeMessages(harness, "BRIDGE_SPEAKER_RESULT").at(-1)).toMatchObject({
        requestId: "visible-speaker-finish-1",
        operation: "finish",
        ok: true,
        durationMs: 1000,
      }),
    );

    harness.dispatchControl({ state: "background_ready" });
    harness.dispatchControl({
      type: "BRIDGE_SPEAKER_START",
      requestId: "visible-speaker-start-1",
    });
    await vi.waitFor(() =>
      expect(bridgeMessages(harness, "BRIDGE_SPEAKER_RESULT").at(-1)).toMatchObject({
        requestId: "visible-speaker-start-1",
        operation: "start",
        ok: true,
      }),
    );
    expect(harness.bufferSources[0].start).toHaveBeenCalledOnce();
  });

  it("replaces one native speaker sender with an owned bridge clone and stops it on cleanup", async () => {
    const { api, peer } = await preparedSpeakerHarness();
    const sender = {
      track: new FakeTrack("native-sender"),
      replaceTrack: vi.fn(async (replacement) => {
        sender.track = replacement;
      }),
    };
    peer.senders = [sender];

    await expect(api.start("bridge-run")).resolves.toMatchObject({
      ok: true,
      state: "running",
      senderCount: 1,
      substitutedSenderCount: 1,
    });
    expect(sender.replaceTrack).toHaveBeenCalledOnce();
    const replacement = sender.replaceTrack.mock.calls[0][0];
    expect(replacement.id).toContain("bridge-destination");
    expect(sender.track).toBe(replacement);

    await api.cleanup("bridge-run");
    expect(replacement.stop).toHaveBeenCalledOnce();
  });

  it("replaces two legitimate audio senders and stops both owned clones on cleanup", async () => {
    const { api, peer } = await preparedSpeakerHarness();
    const senders = ["native-one", "native-two"].map((id) => {
      const sender = {
        track: new FakeTrack(id),
        replaceTrack: vi.fn(async (replacement) => {
          sender.track = replacement;
        }),
      };
      return sender;
    });
    peer.senders = senders;

    await expect(api.start("bridge-run")).resolves.toMatchObject({
      ok: true,
      state: "running",
      senderCount: 2,
      substitutedSenderCount: 2,
    });
    const replacements = senders.map((sender) => sender.replaceTrack.mock.calls[0][0]);
    expect(replacements[0]).not.toBe(replacements[1]);
    expect(senders.every((sender) => sender.track.id.includes("bridge-destination"))).toBe(true);

    await api.cleanup("bridge-run");
    for (const replacement of replacements) expect(replacement.stop).toHaveBeenCalledOnce();
  });

  it("rejects failed or unsupported native sender replacement", async () => {
    const rejected = await preparedSpeakerHarness();
    const rejectedSender = {
      track: new FakeTrack("native-rejected"),
      replaceTrack: vi.fn(async () => {
        throw new Error("replacement rejected");
      }),
    };
    rejected.peer.senders = [rejectedSender];
    await expect(rejected.api.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "speaker_sender_invalid",
    });
    const rejectedClone = rejectedSender.replaceTrack.mock.calls[0][0];
    expect(rejectedClone.stop).toHaveBeenCalledOnce();
    await rejected.api.cleanup("bridge-run");

    const unsupported = await preparedSpeakerHarness();
    unsupported.peer.senders = [{ track: new FakeTrack("native-unsupported") }];
    await expect(unsupported.api.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "speaker_sender_invalid",
    });
    expect(unsupported.harness.bufferSources).toHaveLength(0);
    await unsupported.api.cleanup("bridge-run");
  });

  it("nulls every reachable sender and stops clones after a partial replacement failure", async () => {
    const partial = await preparedSpeakerHarness();
    const first = {
      track: new FakeTrack("native-first"),
      replaceTrack: vi.fn(async (replacement) => {
        first.track = replacement;
      }),
    };
    const second = {
      track: new FakeTrack("native-second"),
      replaceTrack: vi.fn(async (replacement) => {
        if (replacement) throw new Error("second replacement rejected");
        second.track = null;
      }),
    };
    partial.peer.senders = [first, second];

    await expect(partial.api.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "speaker_sender_invalid",
    });
    expect(first.replaceTrack).toHaveBeenLastCalledWith(null);
    expect(second.replaceTrack).toHaveBeenLastCalledWith(null);
    const clones = [first.replaceTrack.mock.calls[0][0], second.replaceTrack.mock.calls[0][0]];
    for (const clone of clones) expect(clone.stop).toHaveBeenCalledOnce();
    expect(partial.harness.bufferSources).toHaveLength(0);
    await partial.api.cleanup("bridge-run");
  });

  it("ignores closed peers and rejects more than four live audio senders", async () => {
    const closed = await preparedSpeakerHarness();
    closed.peer.connectionState = "closed";
    const closedReplace = vi.fn(async () => {});
    closed.peer.senders = [{ track: new FakeTrack("closed-native"), replaceTrack: closedReplace }];
    const activePeer = new closed.harness.window.RTCPeerConnection();
    const activeSender = {
      track: new FakeTrack("active-native"),
      replaceTrack: vi.fn(async (replacement) => {
        activeSender.track = replacement;
      }),
    };
    activePeer.senders = [activeSender];
    await expect(closed.api.start("bridge-run")).resolves.toMatchObject({
      ok: true,
      senderCount: 1,
      substitutedSenderCount: 1,
    });
    expect(closedReplace).not.toHaveBeenCalled();
    await closed.api.cleanup("bridge-run");

    const overLimit = await preparedSpeakerHarness();
    const senders = Array.from({ length: 5 }, (_, index) => {
      const sender = {
        track: new FakeTrack(`native-${index}`),
        replaceTrack: vi.fn(async (replacement) => {
          sender.track = replacement;
        }),
      };
      return sender;
    });
    overLimit.peer.senders = senders;
    await expect(overLimit.api.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "speaker_sender_invalid",
    });
    for (const sender of senders) {
      expect(sender.replaceTrack).toHaveBeenCalledOnce();
      expect(sender.replaceTrack).toHaveBeenCalledWith(null);
    }
    expect(overLimit.harness.bufferSources).toHaveLength(0);
    await overLimit.api.cleanup("bridge-run");
  });

  it("rejects out-of-order chunks, hash mismatch, non-mono audio, and hidden join state", async () => {
    const outOfOrder = createHarness({ mode: "speaker" });
    expect(
      outOfOrder.window.__usefulNoteMeetAudioBridge.appendChunk(
        "bridge-run",
        2,
        minimalWavBase64(),
      ),
    ).toEqual({ ok: false, error: "audio_sequence_invalid" });

    const badHash = createHarness({ mode: "speaker", digestHex: "cd".repeat(32) });
    badHash.window.__usefulNoteMeetAudioBridge.appendChunk("bridge-run", 1, minimalWavBase64());
    await expect(
      badHash.window.__usefulNoteMeetAudioBridge.finishLoad("bridge-run", 1),
    ).resolves.toEqual({ ok: false, error: "audio_hash_mismatch" });

    const stereo = createHarness({ mode: "speaker", channels: 2 });
    stereo.window.__usefulNoteMeetAudioBridge.appendChunk("bridge-run", 1, minimalWavBase64());
    await expect(
      stereo.window.__usefulNoteMeetAudioBridge.finishLoad("bridge-run", 1),
    ).resolves.toEqual({ ok: false, error: "audio_duration_invalid" });

    const tooLong = createHarness({ mode: "speaker", durationSeconds: 121 });
    tooLong.window.__usefulNoteMeetAudioBridge.appendChunk("bridge-run", 1, minimalWavBase64());
    await expect(
      tooLong.window.__usefulNoteMeetAudioBridge.finishLoad("bridge-run", 1),
    ).resolves.toEqual({ ok: false, error: "audio_duration_invalid" });

    const hidden = createHarness({ mode: "speaker", joined: false });
    const hiddenApi = hidden.window.__usefulNoteMeetAudioBridge;
    const hiddenStream = await hidden.mediaDevices.getUserMedia({ audio: true });
    const hiddenPeer = new hidden.window.RTCPeerConnection();
    hiddenPeer.senders = [{ track: hiddenStream.getAudioTracks()[0] }];
    hiddenApi.appendChunk("bridge-run", 1, minimalWavBase64());
    await hiddenApi.finishLoad("bridge-run", 1);
    hidden.dispatchControl({ state: "background_ready" });
    await expect(hiddenApi.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "bridge_not_joined",
    });

    const retained = createHarness({
      mode: "speaker",
      body: `
        <div aria-hidden="true" style="display:none">
          <button aria-label="Leave call">Leave</button>
        </div>
        <main><h1>You've left the meeting</h1></main>
      `,
    });
    const retainedApi = retained.window.__usefulNoteMeetAudioBridge;
    const retainedStream = await retained.mediaDevices.getUserMedia({ audio: true });
    const retainedPeer = new retained.window.RTCPeerConnection();
    retainedPeer.senders = [{ track: retainedStream.getAudioTracks()[0] }];
    retainedApi.appendChunk("bridge-run", 1, minimalWavBase64());
    await retainedApi.finishLoad("bridge-run", 1);
    retained.dispatchControl({ state: "background_ready" });
    await expect(retainedApi.start("bridge-run")).resolves.toEqual({
      ok: false,
      error: "bridge_not_joined",
    });
    expect(retained.bufferSources).toHaveLength(0);
  });
});
