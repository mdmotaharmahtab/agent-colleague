import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../extension/src/stt/openai.js";

const OpenAI = globalThis.UsefulNoteOpenAI;

class FakeEventTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      listeners.filter((candidate) => candidate !== listener),
    );
  }

  emit(type, payload = {}) {
    for (const listener of [...(this.listeners.get(type) || [])]) listener(payload);
  }
}

class FakeDataChannel extends FakeEventTarget {
  constructor(label) {
    super();
    this.label = label;
    this.readyState = "connecting";
    this.close = vi.fn(() => {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      this.emit("close");
    });
  }

  open() {
    this.readyState = "open";
    this.emit("open");
  }

  message(value) {
    this.emit("message", { data: JSON.stringify(value) });
  }
}

class FakePeerConnection extends FakeEventTarget {
  static instances = [];
  static nextIceGatheringState = "complete";

  constructor() {
    super();
    this.connectionState = "new";
    this.iceGatheringState = FakePeerConnection.nextIceGatheringState;
    this.localDescription = null;
    this.remoteDescription = null;
    this.addTrack = vi.fn();
    this.channel = null;
    this.close = vi.fn(() => {
      this.connectionState = "closed";
    });
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label) {
    this.channel = new FakeDataChannel(label);
    return this.channel;
  }

  async createOffer() {
    return { type: "offer", sdp: "v=0\r\na=usefulnote-test-offer" };
  }

  async setLocalDescription(description) {
    this.localDescription = description;
  }

  async setRemoteDescription(description) {
    this.remoteDescription = description;
    this.connectionState = "connected";
    this.channel.open();
  }
}

class FakeWebSocket extends FakeEventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, protocols) {
    super();
    this.url = url;
    this.protocols = protocols;
    this.readyState = FakeWebSocket.CONNECTING;
    this.send = vi.fn();
    this.close = vi.fn(() => {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSING;
    });
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  message(value) {
    this.emit("message", { data: JSON.stringify(value) });
  }

  serverClose(code = 1000, reason = "") {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code, reason });
  }
}

function source() {
  const track = { kind: "audio", stop: vi.fn() };
  const mediaStream = {
    getAudioTracks: vi.fn(() => [track]),
    getTracks: vi.fn(() => [track]),
  };
  return { track, mediaStream };
}

function successResponse() {
  return { ok: true, status: 200, text: vi.fn(async () => "v=0\r\na=openai-test-answer") };
}

function clientSecretResponse(value = "ek_unit-test-ephemeral-token") {
  return { ok: true, status: 200, json: vi.fn(async () => ({ value })) };
}

describe("OpenAI realtime transcription adapter", () => {
  beforeEach(() => {
    FakePeerConnection.instances = [];
    FakePeerConnection.nextIceGatheringState = "complete";
    FakeWebSocket.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("builds the exact low-delay transcription config with bounded context", () => {
    const config = OpenAI.buildSessionConfig({
      prompt: `  ${"p".repeat(OpenAI.MAX_PROMPT_CHARS + 20)}\nignored tail  `,
      keywords: [
        "UsefulNote",
        "UsefulNote",
        "bad<term",
        "line\nbreak",
        ...Array.from({ length: 30 }, (_, index) => `term-${index}`),
      ],
    });

    expect(config).toMatchObject({
      type: "transcription",
      audio: {
        input: {
          transcription: {
            model: "gpt-live-transcribe",
            delay: "low",
          },
          format: { type: "audio/pcm", rate: 24000 },
          turn_detection: null,
        },
      },
    });
    expect(config.audio.input.transcription.prompt).toHaveLength(OpenAI.MAX_PROMPT_CHARS);
    expect(config.audio.input.transcription.prompt).not.toMatch(/[\r\n]/);
    expect(config.audio.input.transcription.keywords).toHaveLength(OpenAI.MAX_KEYWORDS);
    expect(config.audio.input.transcription.keywords).toEqual([
      "UsefulNote",
      ...Array.from({ length: 15 }, (_, index) => `term-${index}`),
    ]);
    expect(JSON.stringify(config)).not.toMatch(/api[_-]?key|authorization/i);
  });

  it("exports an immutable exact model allowlist and preserves the existing default", () => {
    expect(OpenAI.MODEL).toBe("gpt-live-transcribe");
    expect(OpenAI.REALTIME_WHISPER_MODEL).toBe("gpt-realtime-whisper");
    expect(OpenAI.SUPPORTED_MODELS).toEqual(["gpt-live-transcribe", "gpt-realtime-whisper"]);
    expect(Object.isFrozen(OpenAI.SUPPORTED_MODELS)).toBe(true);
    expect(OpenAI.resolveModel()).toBe("gpt-live-transcribe");
    expect(OpenAI.buildClientSecretRequest().session).toEqual(OpenAI.buildSessionConfig());
  });

  it("builds a model-appropriate Realtime Whisper session without unsupported context fields", () => {
    const secretMarker = "must-not-enter-whisper-session";
    const request = OpenAI.buildClientSecretRequest({
      model: "gpt-realtime-whisper",
      prompt: secretMarker,
      keywords: [secretMarker],
    });

    expect(request).toEqual({
      expires_after: { anchor: "created_at", seconds: 60 },
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            transcription: {
              model: "gpt-realtime-whisper",
              delay: "low",
            },
            turn_detection: null,
          },
        },
      },
    });
    expect(JSON.stringify(request)).not.toContain(secretMarker);
    expect(request.session.audio.input.transcription).not.toHaveProperty("prompt");
    expect(request.session.audio.input.transcription).not.toHaveProperty("keywords");
  });

  it("rejects an unknown model before network or transport setup without echoing it", async () => {
    const fetchMock = vi.fn();
    const privateModelValue = "unknown-model-with-private-marker";
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      OpenAI.createClient({
        apiKey: "unit-test-project-key",
        model: privateModelValue,
        onTranscript: vi.fn(),
      }),
    ).rejects.toThrow("OpenAI transcription model unsupported");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
    await expect(
      OpenAI.createClient({
        apiKey: "unit-test-project-key",
        model: privateModelValue,
        onTranscript: vi.fn(),
      }).catch((error) => error.message),
    ).resolves.not.toContain(privateModelValue);
  });

  it("reports Realtime Whisper metadata and parses its standard transcript events", async () => {
    const fetchMock = vi.fn(async () => clientSecretResponse());
    const onTranscript = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      model: "gpt-realtime-whisper",
      prompt: "not-supported-for-this-model",
      keywords: ["not-supported-for-this-model"],
      onTranscript,
    });

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const request = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(request.session.audio.input.transcription).toEqual({
      model: "gpt-realtime-whisper",
      delay: "low",
    });
    expect(fetchMock.mock.calls[0][1].body).not.toContain("unit-test-project-key");
    expect(fetchMock.mock.calls[0][1].body).not.toContain("not-supported-for-this-model");
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-whisper" } });
    const client = await pending;
    expect(client.model).toBe("gpt-realtime-whisper");

    socket.message({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "whisper-turn",
      content_index: 0,
      delta: "Create ",
    });
    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "whisper-turn",
      content_index: 0,
      transcript: "Create the ticket.",
    });
    expect(onTranscript).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        provider: "openai",
        providerSessionId: "sess-whisper",
        providerTurnId: "whisper-turn",
        text: "Create ",
        isFinal: false,
      }),
    );
    expect(onTranscript).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        provider: "openai",
        providerSessionId: "sess-whisper",
        providerTurnId: "whisper-turn",
        text: "Create the ticket.",
        isFinal: true,
      }),
    );
    const closing = client.close();
    socket.serverClose(1000, "normal close");
    await expect(closing).resolves.toMatchObject({
      timedOut: false,
      websocketClosed: true,
      closeObserved: true,
    });
  });

  it("accumulates deltas by item and emits a correlated final transcript", () => {
    const state = OpenAI.createTranscriptState();
    expect(OpenAI.parseMessage({ type: "session.created", session: { id: "sess-1" } }, state)).toBe(
      null,
    );
    expect(
      OpenAI.parseMessage(
        {
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "item-1",
          content_index: 0,
          delta: "Hello ",
        },
        state,
      ),
    ).toMatchObject({
      provider: "openai",
      providerSessionId: "sess-1",
      providerEventKey: "item:item-1:content:0",
      providerTurnId: "item-1",
      providerItemOrdinal: 1,
      text: "Hello ",
      isFinal: false,
    });
    expect(
      OpenAI.parseMessage(
        {
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "item-1",
          content_index: 0,
          delta: "team",
        },
        state,
      ).text,
    ).toBe("Hello team");
    expect(
      OpenAI.parseMessage(
        {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "item-1",
          content_index: 0,
          transcript: "Hello team.",
        },
        state,
      ),
    ).toEqual({
      provider: "openai",
      text: "Hello team.",
      isFinal: true,
      providerSessionId: "sess-1",
      providerEventKey: "item:item-1:content:0",
      providerTurnId: "item-1",
      providerItemOrdinal: 1,
      providerTime: null,
      speaker: null,
      speakerSegments: [],
    });
    expect(state.partials.size).toBe(0);
  });

  it("keeps the first-seen item ordinal when completions and corrections arrive later", () => {
    const state = OpenAI.createTranscriptState();
    expect(
      OpenAI.parseMessage(
        { type: "conversation.item.created", item: { id: "spoken-first" } },
        state,
      ),
    ).toBeNull();
    expect(
      OpenAI.parseMessage(
        { type: "conversation.item.created", item: { id: "spoken-second" } },
        state,
      ),
    ).toBeNull();

    const second = OpenAI.parseMessage(
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "spoken-second",
        transcript: "second",
      },
      state,
    );
    const first = OpenAI.parseMessage(
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "spoken-first",
        transcript: "first",
      },
      state,
    );
    const corrected = OpenAI.parseMessage(
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "spoken-second",
        transcript: "second corrected",
      },
      state,
    );

    expect(first.providerItemOrdinal).toBe(1);
    expect(second.providerItemOrdinal).toBe(2);
    expect(corrected.providerItemOrdinal).toBe(2);
    expect(state.nextItemOrdinal).toBe(3);
  });

  it("mints an ephemeral transcription credential and waits for the WebSocket session", async () => {
    const apiKey = "unit-test-project-key";
    const ephemeralToken = "ek_unit-test-ephemeral-token";
    const fetchMock = vi.fn(async () => clientSecretResponse(ephemeralToken));
    const onOpen = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let resolved = false;

    const pending = OpenAI.createClient({
      apiKey,
      sampleRate: 24000,
      onTranscript: vi.fn(),
      onOpen,
    });
    pending.then(() => {
      resolved = true;
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    await Promise.resolve();
    expect(resolved).toBe(false);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    });
    const request = JSON.parse(init.body);
    expect(request).toMatchObject({
      expires_after: { anchor: "created_at", seconds: 60 },
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            transcription: {
              model: "gpt-live-transcribe",
              delay: "low",
              prompt: OpenAI.DEFAULT_PROMPT,
              keywords: [...OpenAI.DEFAULT_KEYWORDS],
            },
            turn_detection: null,
          },
        },
      },
    });
    expect(init.body).not.toContain(apiKey);
    expect(socket.url).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
    expect(socket.protocols).toEqual(["realtime", `openai-insecure-api-key.${ephemeralToken}`]);
    expect(`${socket.url} ${socket.protocols.join(" ")}`).not.toContain(apiKey);

    socket.message({ type: "session.created", session: { id: "sess-ws" } });
    const client = await pending;
    expect(onOpen).toHaveBeenCalledOnce();
    expect(client).toMatchObject({
      name: "openai",
      model: "gpt-live-transcribe",
      audioTransport: "websocket-pcm16-json",
      pcmSampleRate: 24000,
      inputKind: "captured-tab-pcm16",
      authenticationBoundary: "ephemeral-client-secret-websocket",
    });

    const firstClose = client.close();
    const secondClose = client.close();
    expect(secondClose).toBe(firstClose);
    let closeResolved = false;
    firstClose.then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    socket.serverClose(1000, "normal close");
    await expect(firstClose).resolves.toMatchObject({
      timedOut: false,
      transport: "websocket-pcm16-json",
      websocketClosed: true,
      closeObserved: true,
    });
    expect(socket.close).toHaveBeenCalledOnce();
    client.abort();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("appends base64 PCM and forwards transcript events before a sanitized terminal error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const onTranscript = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript,
      onError,
      onClose,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-live" } });
    const client = await pending;

    client.sendAudio(Uint8Array.from([1, 2, 3, 4]).buffer);
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({
      type: "input_audio_buffer.append",
      audio: "AQIDBA==",
    });
    socket.message({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item-live",
      content_index: 0,
      delta: "UsefulNote",
    });
    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        providerSessionId: "sess-live",
        text: "UsefulNote",
        isFinal: false,
      }),
    );

    socket.message({
      type: "conversation.item.input_audio_transcription.failed",
      item_id: "private item detail",
      error: { message: "unit-test-project-key private provider response" },
    });
    socket.message({ type: "error", error: { message: "second private response" } });
    socket.emit("error");
    socket.serverClose(1006, "private close detail");

    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toEqual(new Error("OpenAI transcription failed"));
    expect(JSON.stringify(onError.mock.calls)).not.toMatch(
      /project-key|private provider|private item/,
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("reports an unexpected remote close exactly once even if cleanup follows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const onClose = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript: vi.fn(),
      onClose,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-remote-close" } });
    const client = await pending;

    socket.serverClose(1006, "private remote reason");
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledWith({ code: 1006, reason: "websocket_closed" });
    expect(JSON.stringify(onClose.mock.calls)).not.toContain("private remote reason");

    await expect(client.close({ timeoutMs: 10 })).resolves.toMatchObject({
      timedOut: false,
      websocketClosed: true,
      closeObserved: true,
      code: 1006,
    });
    socket.serverClose(1006, "duplicate remote reason");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("commits only ready, open, nonempty audio and allows the next turn", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript: vi.fn(),
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-turns" } });
    const client = await pending;

    expect(client.commitAudio()).toBe(false);
    client.sendAudio(Uint8Array.from([1, 2]).buffer);
    expect(client.commitAudio()).toBe(true);
    expect(client.commitAudio()).toBe(false);
    client.sendAudio(Uint8Array.from([3, 4]).buffer);
    expect(client.commitAudio()).toBe(true);
    expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
      { type: "input_audio_buffer.append", audio: "AQI=" },
      { type: "input_audio_buffer.commit" },
      { type: "input_audio_buffer.append", audio: "AwQ=" },
      { type: "input_audio_buffer.commit" },
    ]);

    client.abort();
    expect(client.commitAudio()).toBe(false);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("graceful close waits for an already committed automatic turn without recommitting", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript: vi.fn(),
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-auto-commit" } });
    const client = await pending;
    client.sendAudio(Uint8Array.from([5, 6]).buffer);
    expect(client.commitAudio()).toBe(true);

    const closing = client.close({ timeoutMs: 100 });
    expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
      { type: "input_audio_buffer.append", audio: "BQY=" },
      { type: "input_audio_buffer.commit" },
    ]);
    expect(socket.close).not.toHaveBeenCalled();

    socket.message({ type: "input_audio_buffer.committed", item_id: "auto-tail" });
    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "older-item",
      transcript: "older turn",
    });
    expect(socket.close).not.toHaveBeenCalled();
    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "auto-tail",
      transcript: "automatic tail",
    });

    socket.serverClose(1000, "normal close");
    await expect(closing).resolves.toMatchObject({ timedOut: false, websocketClosed: true });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("waits for every snapshotted commit when the newest transcription finishes first", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const onTranscript = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-two-pending" } });
    const client = await pending;

    client.sendAudio(Uint8Array.from([1, 1]).buffer);
    expect(client.commitAudio()).toBe(true);
    socket.message({ type: "input_audio_buffer.committed", item_id: "older-pending" });
    client.sendAudio(Uint8Array.from([2, 2]).buffer);
    expect(client.commitAudio()).toBe(true);
    socket.message({ type: "input_audio_buffer.committed", item_id: "newer-pending" });

    const closing = client.close({ timeoutMs: 100 });
    let closeResolved = false;
    closing.then(() => {
      closeResolved = true;
    });
    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "newer-pending",
      transcript: "newer completes first",
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    expect(socket.close).not.toHaveBeenCalled();
    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ text: "newer completes first", isFinal: true }),
    );

    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "older-pending",
      transcript: "older completes last",
    });
    socket.serverClose(1000, "normal close");
    await expect(closing).resolves.toMatchObject({ timedOut: false, websocketClosed: true });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
      { type: "input_audio_buffer.append", audio: "AQE=" },
      { type: "input_audio_buffer.commit" },
      { type: "input_audio_buffer.append", audio: "AgI=" },
      { type: "input_audio_buffer.commit" },
    ]);
  });

  it("commits once, forwards the final tail, and closes once across repeated cleanup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const onTranscript = vi.fn();
    const onClose = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript,
      onClose,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-tail" } });
    const client = await pending;
    client.sendAudio(Uint8Array.from([9, 8]).buffer);

    const firstClose = client.close({ timeoutMs: 100 });
    const secondClose = client.close({ timeoutMs: 1 });
    let closeResolved = false;
    firstClose.then(() => {
      closeResolved = true;
    });
    expect(secondClose).toBe(firstClose);
    expect(socket.send.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
      { type: "input_audio_buffer.append", audio: "CQg=" },
      { type: "input_audio_buffer.commit" },
    ]);

    socket.message({ type: "input_audio_buffer.committed", item_id: "item-tail" });
    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "older-item",
      transcript: "older completed turn",
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    expect(socket.close).not.toHaveBeenCalled();

    socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-tail",
      transcript: "final tail",
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    socket.serverClose(1000, "private close reason");
    await expect(firstClose).resolves.toMatchObject({
      timedOut: false,
      websocketClosed: true,
      closeObserved: true,
    });
    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ text: "final tail", isFinal: true }),
    );
    expect(socket.close).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledWith({ code: 1000, reason: "client_closed" });
    expect(JSON.stringify(onClose.mock.calls)).not.toContain("private close reason");
    socket.serverClose(1000, "duplicate close event");
    expect(onClose).toHaveBeenCalledOnce();
    client.abort();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("closes graceful stop when the matching committed tail transcription fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const onError = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript: vi.fn(),
      onError,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: "session.created", session: { id: "sess-tail-failure" } });
    const client = await pending;
    client.sendAudio(Uint8Array.from([7, 6]).buffer);

    const closing = client.close({ timeoutMs: 100 });
    socket.message({ type: "input_audio_buffer.committed", item_id: "failed-tail" });
    socket.message({
      type: "conversation.item.input_audio_transcription.failed",
      item_id: "failed-tail",
      error: { message: "private provider detail" },
    });

    socket.serverClose(1000, "normal close");
    await expect(closing).resolves.toMatchObject({
      timedOut: false,
      websocketClosed: true,
      tailFailed: true,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("cancels a pending client-secret request without opening a WebSocket", async () => {
    let requestSignal;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, init) =>
          new Promise((_, reject) => {
            requestSignal = init.signal;
            init.signal.addEventListener("abort", () => reject(new Error("private abort detail")), {
              once: true,
            });
          }),
      ),
    );
    const controller = new AbortController();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      signal: controller.signal,
      onTranscript: vi.fn(),
    });
    const rejected = pending.catch((error) => error);
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort();

    await expect(rejected).resolves.toEqual(new Error("OpenAI start cancelled"));
    expect(requestSignal.aborted).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("does not open a late WebSocket when a cancelled fetch ignores its abort signal", async () => {
    let resolveFetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );
    const controller = new AbortController();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      signal: controller.signal,
      onTranscript: vi.fn(),
    });
    const rejected = pending.catch((error) => error);
    await vi.waitFor(() => expect(resolveFetch).toBeDefined());
    controller.abort();
    await expect(rejected).resolves.toEqual(new Error("OpenAI start cancelled"));

    resolveFetch(clientSecretResponse());
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("closes one WebSocket when startup is cancelled before session.created", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => clientSecretResponse()),
    );
    const controller = new AbortController();
    const onError = vi.fn();
    const onClose = vi.fn();
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      signal: controller.signal,
      onTranscript: vi.fn(),
      onError,
      onClose,
    });
    const rejected = pending.catch((error) => error);
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    controller.abort();

    await expect(rejected).resolves.toEqual(new Error("OpenAI start cancelled"));
    expect(socket.close).toHaveBeenCalledOnce();
    socket.emit("error");
    socket.serverClose(1006, "private close detail");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("bounds hanging setup and exposes only sanitized client-secret failures", async () => {
    vi.useFakeTimers();
    let requestSignal;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, init) =>
          new Promise((_, reject) => {
            requestSignal = init.signal;
            init.signal.addEventListener("abort", () => reject(new Error("private abort detail")), {
              once: true,
            });
          }),
      ),
    );
    const pending = OpenAI.createClient({
      apiKey: "unit-test-project-key",
      onTranscript: vi.fn(),
    });
    const rejected = pending.catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(OpenAI.SETUP_TIMEOUT_MS);

    await expect(rejected).resolves.toEqual(new Error("OpenAI startup timeout"));
    expect(requestSignal.aborted).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("does not consume or echo rejected client-secret response bodies", async () => {
    const json = vi.fn(async () => ({ value: "private-response-token" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, json })),
    );

    await expect(
      OpenAI.createClient({
        apiKey: "never-echo-this-project-key",
        onTranscript: vi.fn(),
      }),
    ).rejects.toThrow("OpenAI client secret failed (401)");
    expect(json).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("uses one supplied tab track and keeps the prototype key out of URL, SDP, and session body", async () => {
    const fetchMock = vi.fn(async () => successResponse());
    const getUserMedia = vi.fn(() => {
      throw new Error("microphone must not be opened");
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const { track, mediaStream } = source();
    const apiKey = "unit-test-secret-openai-key";
    const onTranscript = vi.fn();

    const client = await OpenAI.createWebRtcClient({ apiKey, mediaStream, onTranscript });
    const peer = FakePeerConnection.instances[0];

    expect(peer.addTrack).toHaveBeenCalledOnce();
    expect(peer.addTrack).toHaveBeenCalledWith(track, mediaStream);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(peer.channel.label).toBe("oai-events");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/calls");
    expect(url).not.toContain(apiKey);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: `Bearer ${apiKey}` });
    expect(init.body.get("sdp")).toBe("v=0\r\na=usefulnote-test-offer");
    expect(init.body.get("sdp")).not.toContain(apiKey);
    const session = JSON.parse(init.body.get("session"));
    expect(session.audio.input.transcription).toMatchObject({
      model: "gpt-live-transcribe",
      delay: "low",
      prompt: OpenAI.DEFAULT_PROMPT,
      keywords: [...OpenAI.DEFAULT_KEYWORDS],
    });
    expect(init.body.get("session")).not.toContain(apiKey);
    expect(peer.remoteDescription).toEqual({ type: "answer", sdp: "v=0\r\na=openai-test-answer" });
    expect(client).toMatchObject({
      name: "openai",
      model: "gpt-live-transcribe",
      audioTransport: "webrtc-track",
      inputKind: "captured-tab-audio-track",
      authenticationBoundary: "prototype-direct-project-key",
    });

    peer.channel.message({ type: "session.created", session: { id: "sess-live" } });
    peer.channel.message({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "item-live",
      content_index: 0,
      delta: "UsefulNote",
    });
    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        providerSessionId: "sess-live",
        text: "UsefulNote",
        isFinal: false,
      }),
    );

    await expect(client.close({ timeoutMs: 1500 })).resolves.toEqual({
      timedOut: false,
      transport: "webrtc-track",
      dataChannelClosed: true,
      peerClosed: true,
    });
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("cancels pending ICE gathering without a network call or source-track stop", async () => {
    FakePeerConnection.nextIceGatheringState = "gathering";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { track, mediaStream } = source();

    const pending = OpenAI.createWebRtcClient({
      apiKey: "unit-test-key",
      mediaStream,
      signal: controller.signal,
      onTranscript: vi.fn(),
    });
    await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(1));
    controller.abort();

    await expect(pending).rejects.toThrow("OpenAI start cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances[0].close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("owns a shorter startup timeout and aborts hanging setup exactly once", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("private fetch abort detail")), {
            once: true,
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { track, mediaStream } = source();
    const onError = vi.fn();
    const onClose = vi.fn();
    const pending = OpenAI.createWebRtcClient({
      apiKey: "unit-test-key",
      mediaStream,
      onTranscript: vi.fn(),
      onError,
      onClose,
    });
    const rejected = expect(pending).rejects.toThrow("OpenAI startup timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const peer = FakePeerConnection.instances[0];

    await vi.advanceTimersByTimeAsync(OpenAI.SETUP_TIMEOUT_MS - 1);
    expect(peer.channel.close).not.toHaveBeenCalled();
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;

    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(OpenAI.SETUP_TIMEOUT_MS);
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("redacts API rejection details and closes both WebRTC resources", async () => {
    const body = vi.fn(async () => "private provider response");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, text: body })),
    );
    const { track, mediaStream } = source();

    await expect(
      OpenAI.createWebRtcClient({
        apiKey: "never-echo-this-secret",
        mediaStream,
        onTranscript: vi.fn(),
      }),
    ).rejects.toThrow("OpenAI session init failed (401)");
    const peer = FakePeerConnection.instances[0];
    expect(body).not.toHaveBeenCalled();
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("reports one unexpected data-channel terminal and ignores deliberate cleanup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => successResponse()),
    );
    const { mediaStream } = source();
    const onClose = vi.fn();
    const onError = vi.fn();
    const client = await OpenAI.createWebRtcClient({
      apiKey: "unit-test-key",
      mediaStream,
      onTranscript: vi.fn(),
      onClose,
      onError,
    });
    const peer = FakePeerConnection.instances[0];

    peer.channel.close();
    peer.channel.emit("error");
    peer.connectionState = "failed";
    peer.emit("connectionstatechange");

    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledWith({ code: 0, reason: "data_channel_closed" });
    expect(onError).not.toHaveBeenCalled();
    await client.close();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("reports one peer failure and closes locally without stopping the source track", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => successResponse()),
    );
    const { track, mediaStream } = source();
    const onClose = vi.fn();
    const onError = vi.fn();
    await OpenAI.createWebRtcClient({
      apiKey: "unit-test-key",
      mediaStream,
      onTranscript: vi.fn(),
      onClose,
      onError,
    });
    const peer = FakePeerConnection.instances[0];

    peer.connectionState = "failed";
    peer.emit("connectionstatechange");
    peer.channel.emit("error");

    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toEqual(new Error("OpenAI peer connection failed"));
    expect(onClose).not.toHaveBeenCalled();
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("turns a transcription-specific failure into one sanitized terminal error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => successResponse()),
    );
    const { track, mediaStream } = source();
    const onTranscript = vi.fn();
    const onClose = vi.fn();
    const onError = vi.fn();
    await OpenAI.createWebRtcClient({
      apiKey: "unit-test-key",
      mediaStream,
      onTranscript,
      onClose,
      onError,
    });
    const peer = FakePeerConnection.instances[0];

    peer.channel.message({
      type: "conversation.item.input_audio_transcription.failed",
      item_id: "private item content",
      error: { message: "unit-test-key and private provider detail" },
    });
    peer.channel.message({ type: "error", error: { message: "another private detail" } });
    peer.channel.emit("error");
    peer.channel.emit("close");

    expect(onTranscript).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0].message).toBe("OpenAI transcription failed");
    expect(JSON.stringify(onError.mock.calls[0])).not.toMatch(
      /unit-test-key|private provider|private item/,
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(peer.channel.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });
});
