import { describe, it, expect, afterEach, vi } from "vitest";

import "../extension/src/stt/deepgram.js";
import "../extension/src/stt/assemblyai.js";

const Deepgram = globalThis.UsefulNoteDeepgram;
const AssemblyAI = globalThis.UsefulNoteAssemblyAI;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = FakeWebSocket.CONNECTING;
    this.listeners = new Map();
    this.sent = [];
    this.closeCalls = 0;
    FakeWebSocket.instances.push(this);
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

  emit(type, detail = {}) {
    if (type === "open") this.readyState = FakeWebSocket.OPEN;
    if (type === "close") this.readyState = FakeWebSocket.CLOSED;
    for (const listener of this.listeners.get(type) || []) listener(detail);
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.closeCalls++;
    if (this.readyState !== FakeWebSocket.CLOSED) this.readyState = FakeWebSocket.CLOSING;
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Deepgram.buildStreamUrl", () => {
  it("includes model, encoding, sample rate and diarization", () => {
    const url = Deepgram.buildStreamUrl({ sampleRate: 16000 });
    expect(url).toContain("wss://api.deepgram.com/v1/listen");
    expect(url).toContain("model=nova-3");
    expect(url).toContain("encoding=linear16");
    expect(url).toContain("sample_rate=16000");
    expect(url).toContain("diarize_model=latest");
    expect(Deepgram.MODEL).toBe("nova-3");
  });
});

describe("Deepgram.parseMessage", () => {
  it("extracts transcript, isFinal and speaker", () => {
    const msg = {
      type: "Results",
      is_final: true,
      start: 1.25,
      duration: 0.75,
      channel_index: [0, 1],
      metadata: { request_id: "dg-request-1" },
      channel: {
        alternatives: [
          {
            transcript: "hello team",
            words: [{ word: "hello", speaker: 0, start: 1.25, end: 1.6 }],
          },
        ],
      },
    };
    expect(Deepgram.parseMessage(msg)).toEqual({
      text: "hello team",
      isFinal: true,
      speaker: 0,
      speakerSegments: [{ speaker: 0, text: "hello", startMs: 1250, endMs: 1600 }],
      providerSessionId: "dg-request-1",
      providerEventKey: "channel:0:1:start:1250",
      providerTime: { startMs: 1250, endMs: 2000 },
    });
  });

  it("returns null for non-results or empty transcripts", () => {
    expect(Deepgram.parseMessage({ type: "Metadata" })).toBeNull();
    expect(
      Deepgram.parseMessage({ type: "Results", channel: { alternatives: [{ transcript: "" }] } }),
    ).toBeNull();
    expect(Deepgram.parseMessage(null)).toBeNull();
  });

  it("yields null speaker when words lack a speaker field", () => {
    const msg = {
      type: "Results",
      is_final: false,
      channel: { alternatives: [{ transcript: "hi", words: [{ word: "hi" }] }] },
    };
    expect(Deepgram.parseMessage(msg)).toEqual({
      text: "hi",
      isFinal: false,
      speaker: null,
      speakerSegments: [{ speaker: null, text: "hi" }],
      providerSessionId: null,
      providerEventKey: null,
      providerTime: null,
    });
  });

  it("keeps every speaker change in a result", () => {
    const msg = {
      type: "Results",
      is_final: true,
      channel: {
        alternatives: [
          {
            transcript: "hello team yes",
            words: [
              { punctuated_word: "Hello", speaker: 0, start: 0, end: 0.3 },
              { punctuated_word: "team.", speaker: 0, start: 0.31, end: 0.6 },
              { punctuated_word: "Yes.", speaker: 1, start: 0.7, end: 1 },
            ],
          },
        ],
      },
    };
    expect(Deepgram.parseMessage(msg).speakerSegments).toEqual([
      { speaker: 0, text: "Hello team.", startMs: 0, endMs: 600 },
      { speaker: 1, text: "Yes.", startMs: 700, endMs: 1000 },
    ]);
    expect(Deepgram.parseMessage(msg).speaker).toBeNull();
  });

  it("keeps words whose speaker label is unavailable", () => {
    const parsed = Deepgram.parseMessage({
      type: "Results",
      is_final: false,
      channel: {
        alternatives: [
          {
            transcript: "hello team",
            words: [{ punctuated_word: "hello", speaker: 0 }, { punctuated_word: "team" }],
          },
        ],
      },
    });

    expect(parsed.speakerSegments).toEqual([
      { speaker: 0, text: "hello" },
      { speaker: null, text: "team" },
    ]);
    expect(parsed.speakerSegments.map((part) => part.text).join(" ")).toBe(parsed.text);
  });
});

describe("provider connection lifecycle", () => {
  it("does not report Deepgram ready until the WebSocket opens", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    let resolved = false;
    const pending = Deepgram.createClient({
      apiKey: "test-key",
      onTranscript: vi.fn(),
    }).then((client) => {
      resolved = true;
      return client;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    const client = await pending;
    expect(resolved).toBe(true);
    expect(client).toMatchObject({
      model: "nova-3",
      speakerLabels: true,
      audioTransport: "websocket-pcm16-binary",
      pcmSampleRate: 16000,
    });
    client.abort();
    socket.emit("close", { code: 1000 });
  });

  it("rejects Deepgram readiness when the socket fails before open", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const pending = Deepgram.createClient({
      apiKey: "bad-key",
      onTranscript: vi.fn(),
      onError: vi.fn(),
    });
    FakeWebSocket.instances[0].emit("error");
    await expect(pending).rejects.toThrow("Deepgram WebSocket error");
  });

  it("waits for Deepgram final events before resolving graceful close", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onTranscript = vi.fn();
    const pending = Deepgram.createClient({ apiKey: "test-key", onTranscript });
    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    const client = await pending;

    let closed = false;
    const closing = client.close({ timeoutMs: 100 }).then((result) => {
      closed = true;
      return result;
    });
    expect(socket.sent).toContain(JSON.stringify({ type: "CloseStream" }));
    await Promise.resolve();
    expect(closed).toBe(false);

    socket.emit("message", {
      data: JSON.stringify({
        type: "Results",
        is_final: true,
        channel: { alternatives: [{ transcript: "final tail", words: [] }] },
      }),
    });
    socket.emit("close", { code: 1000 });
    await expect(closing).resolves.toMatchObject({ timedOut: false });
    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepgram", text: "final tail", isFinal: true }),
    );
  });

  it("bounds Deepgram finalization when the provider never closes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const pending = Deepgram.createClient({ apiKey: "test-key", onTranscript: vi.fn() });
    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    const client = await pending;

    const closing = client.close({ timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);

    await expect(closing).resolves.toEqual({ timedOut: true });
    expect(socket.closeCalls).toBeGreaterThan(0);
    socket.emit("close", { code: 1000 });
  });

  it("waits for AssemblyAI open after obtaining its temporary token", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: "temporary" }) }),
    );
    let resolved = false;
    const pending = AssemblyAI.createClient({
      apiKey: "test-key",
      onTranscript: vi.fn(),
    }).then((client) => {
      resolved = true;
      return client;
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(resolved).toBe(false);

    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    const client = await pending;
    expect(resolved).toBe(true);
    expect(client).toMatchObject({
      model: "universal-3-5-pro",
      speakerLabels: true,
      audioTransport: "websocket-pcm16-binary",
      pcmSampleRate: 16000,
    });
    client.abort();
    socket.emit("close", { code: 1000 });
  });

  it("attaches the AssemblyAI Begin session id to subsequent turns", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: "temporary" }) }),
    );
    const onTranscript = vi.fn();
    const pending = AssemblyAI.createClient({ apiKey: "test-key", onTranscript });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    socket.emit("open");
    const client = await pending;

    socket.emit("message", { data: JSON.stringify({ type: "Begin", id: "aai-session-7" }) });
    socket.emit("message", {
      data: JSON.stringify({
        type: "Turn",
        transcript: "hello",
        end_of_turn: false,
        turn_order: 3,
      }),
    });

    expect(onTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "assemblyai",
        providerSessionId: "aai-session-7",
        providerTurnId: 3,
      }),
    );
    client.abort();
    socket.emit("close", { code: 1000 });
  });
});

describe("AssemblyAI.buildStreamUrl", () => {
  it("pins Universal-3.5 Pro, diarization, token, sample rate and formatted turns", () => {
    const url = AssemblyAI.buildStreamUrl("tok123", { sampleRate: 16000 });
    expect(url).toContain("wss://streaming.assemblyai.com/v3/ws");
    expect(url).toContain("token=tok123");
    expect(url).toContain("sample_rate=16000");
    expect(url).toContain("format_turns=true");
    expect(url).toContain("speech_model=universal-3-5-pro");
    expect(url).toContain("speaker_labels=true");
    expect(AssemblyAI.MODEL).toBe("universal-3-5-pro");
    expect(AssemblyAI.SPEAKER_LABELS).toBe(true);
  });
});

describe("AssemblyAI.parseMessage", () => {
  it("extracts transcript and end_of_turn as isFinal", () => {
    expect(
      AssemblyAI.parseMessage({
        type: "Turn",
        transcript: "hi there",
        end_of_turn: true,
        turn_order: 2,
        speaker_label: "A",
        words: [
          { text: "hi", start: 100, end: 250, speaker_label: "A" },
          { text: "there", start: 260, end: 500, speaker_label: "A" },
        ],
      }),
    ).toEqual({
      text: "hi there",
      isFinal: true,
      turnOrder: 2,
      providerTurnId: 2,
      providerEventKey: "turn:2",
      providerTime: { startMs: 100, endMs: 500 },
      speaker: "A",
      speakerSegments: [{ speaker: "A", text: "hi there", startMs: 100, endMs: 500 }],
    });
  });

  it("returns null for non-Turn or empty transcripts", () => {
    expect(AssemblyAI.parseMessage({ type: "Begin" })).toBeNull();
    expect(AssemblyAI.parseMessage({ type: "Turn", transcript: "" })).toBeNull();
    expect(AssemblyAI.parseMessage(null)).toBeNull();
  });

  it("defaults turnOrder to null when missing", () => {
    expect(
      AssemblyAI.parseMessage({ type: "Turn", transcript: "hey", end_of_turn: false }),
    ).toEqual({
      text: "hey",
      isFinal: false,
      turnOrder: null,
      providerTurnId: null,
      providerEventKey: null,
      providerTime: null,
      speaker: null,
      speakerSegments: [],
    });
  });
});
