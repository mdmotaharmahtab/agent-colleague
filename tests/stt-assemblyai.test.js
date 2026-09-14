import { afterEach, describe, expect, it, vi } from "vitest";

import "../extension/src/stt/assemblyai.js";

const AssemblyAI = globalThis.UsefulNoteAssemblyAI;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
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

async function openClient(overrides = {}) {
  const onTranscript = overrides.onTranscript || vi.fn();
  const pending = AssemblyAI.createClient({
    apiKey: "assembly-secret",
    onTranscript,
    ...overrides,
  });
  await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const socket = FakeWebSocket.instances[0];
  socket.emit("open");
  return { client: await pending, socket, onTranscript };
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
});

describe("AssemblyAI provider failures", () => {
  it("forwards the JSON Error cause before close and redacts credentials", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: "temporary-secret" }) }),
    );
    const order = [];
    const onError = vi.fn((error) => order.push(`error:${error.code}`));
    const onClose = vi.fn((detail) => order.push(`close:${detail.code}`));
    const { client, socket } = await openClient({ onError, onClose });

    socket.emit("message", {
      data: JSON.stringify({
        type: "Error",
        error_code: 3007,
        error:
          "Audio duration must be between 50 and 1000 milliseconds; token=temporary-secret assembly-secret",
      }),
    });
    socket.emit("close", { code: 3007, reason: "See Error message for details" });

    expect(order).toEqual(["error:3007", "close:3007"]);
    expect(onError).toHaveBeenCalledOnce();
    const [error] = onError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("3007");
    expect(error.message).toContain("Audio duration must be between 50 and 1000 milliseconds");
    expect(error.message).not.toContain("temporary-secret");
    expect(error.message).not.toContain("assembly-secret");
    expect(onClose).toHaveBeenCalledWith({
      code: 3007,
      reason: "See Error message for details",
    });
    expect(
      AssemblyAI.providerError({ type: "Error", code: 3008, error: "fallback code" }, []),
    ).toMatchObject({ code: "3008", message: "AssemblyAI provider error (3008): fallback code" });
    await expect(client.close({ timeoutMs: 10 })).resolves.toEqual({ timedOut: false });
  });

  it("preserves the Terminate, Termination, and physical-close handshake", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: "temporary" }) }),
    );
    const onClose = vi.fn();
    const { client, socket } = await openClient({ onClose });

    const closing = client.close({ timeoutMs: 100 });
    expect(socket.sent.map((value) => JSON.parse(value))).toEqual([{ type: "Terminate" }]);
    socket.emit("message", { data: JSON.stringify({ type: "Termination" }) });
    expect(socket.closeCalls).toBe(1);
    socket.emit("close", { code: 1000, reason: "complete" });

    await expect(closing).resolves.toEqual({ timedOut: false, code: 1000 });
    expect(onClose).toHaveBeenCalledWith({ code: 1000, reason: "complete" });
  });
});
