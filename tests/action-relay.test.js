import { readFileSync } from "node:fs";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

const relaySource = readFileSync(
  new URL("../extension/src/action/relay.js", import.meta.url),
  "utf8",
);

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type, value = {}) {
    for (const listener of this.listeners.get(type) || []) listener(value);
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  receive(value) {
    this.emit("message", { data: JSON.stringify(value) });
  }

  send(value) {
    this.sent.push(JSON.parse(value));
  }

  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
}

function loadRelay() {
  FakeWebSocket.instances = [];
  const self = {
    WebSocket: FakeWebSocket,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
  };
  vm.runInNewContext(relaySource, {
    self,
    globalThis: self,
    URL,
    Promise,
    Date,
    ArrayBuffer,
    Uint8Array,
    JSON,
    Error,
    TypeError,
    Set,
    Object,
    String,
    Number,
    setTimeout,
    clearTimeout,
  });
  return self.UsefulNoteActionRelay;
}

function options(overrides = {}) {
  return {
    routeId: "openai-live-delegated",
    runId: "action-run-1",
    sessionId: "page-session-1",
    fixtureId: "action-meeting-v1",
    decisionAnchor: { endMs: 55080 },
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
    ...overrides,
  };
}

function envelope(type, fields = {}) {
  return {
    version: 1,
    runId: "action-run-1",
    sessionId: "page-session-1",
    eventId: `${type}-1`,
    atMs: 1100,
    type,
    ...fields,
  };
}

async function readyClient(relay, overrides = {}) {
  const pending = relay.createClient(options(overrides));
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  socket.receive(
    envelope("ready", {
      routeId: overrides.routeId || "openai-live-delegated",
      taskKind: overrides.taskKind || "action_item",
      inputSampleRate: relay.inputSampleRateFor(overrides.routeId || "openai-live-delegated"),
      model: overrides.routeId || "gpt-live-1",
      ...(overrides.routeId ? {} : { backendModel: "gpt-5.5" }),
    }),
  );
  return { client: await pending, socket };
}

describe("action loopback relay", () => {
  it("restricts the transport to the configured loopback endpoint and exposes route rates", async () => {
    const relay = loadRelay();
    expect(relay.isLoopbackRelayUrl("ws://127.0.0.1:43127/v1/action")).toBe(true);
    expect(relay.isLoopbackRelayUrl("ws://localhost:43127/v1/action")).toBe(true);
    expect(relay.isLoopbackRelayUrl("wss://example.com/v1/action")).toBe(false);
    expect(relay.isLoopbackRelayUrl("ws://127.0.0.1:9000/v1/action")).toBe(false);
    expect(relay.inputSampleRateFor("openai-realtime-direct")).toBe(24000);
    expect(relay.inputSampleRateFor("gemini-live-direct")).toBe(16000);
    await expect(
      relay.createClient(options({ url: "ws://example.com:43127/v1/action" })),
    ).rejects.toThrow("loopback");
    await expect(relay.createClient(options({ applicationContext: null }))).rejects.toThrow(
      "application context",
    );
  });

  it("sends correlated zero-based PCM, receipts, and a graceful drain without credentials", async () => {
    const relay = loadRelay();
    const { client, socket } = await readyClient(relay);
    expect(client.model).toBe("gpt-live-1");
    expect(client.backendModel).toBe("gpt-5.5");
    expect(socket.sent[0]).toMatchObject({
      version: 1,
      type: "start",
      routeId: "openai-live-delegated",
      taskKind: "action_item",
      runId: "action-run-1",
      sessionId: "page-session-1",
      applicationContext: {
        meetingDate: "2026-09-13",
        participantNames: ["Maya", "Jon", "Priya", "Eli"],
      },
    });
    expect(socket.sent[0]).not.toHaveProperty("sourceAudioStartedAtMs");
    expect(JSON.stringify(socket.sent[0])).not.toMatch(/api.?key|authorization|secret/i);

    expect(client.sourceStarted(1000)).toBe(true);
    expect(client.sourceStarted(1001)).toBe(false);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "source_started",
      sourceAudioStartedAtMs: 1000,
    });
    client.sendAudio(new Int16Array([1, -2, 3]));
    client.sendAudio(new Int16Array([4]));
    expect(socket.sent.filter((message) => message.type === "audio")).toMatchObject([
      { sequence: 0, sampleRate: 24000, pcmBase64: expect.any(String) },
      { sequence: 1, sampleRate: 24000, pcmBase64: expect.any(String) },
    ]);

    expect(client.communicationDelivered("communication-7", 1250)).toBe(true);
    expect(client.communicationDelivered("communication-7", 1251)).toBe(false);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "communication_delivered",
      eventId: "communication-7",
      visible: true,
      deliveredAtMs: 1250,
    });
    expect(socket.sent.at(-1).reason).toBeUndefined();
    expect(
      client.communicationDelivered("communication-8", 1260, {
        visible: false,
        reason: "completion_before_commit",
      }),
    ).toBe(true);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "communication_delivered",
      eventId: "communication-8",
      visible: false,
      deliveredAtMs: 1260,
      reason: "completion_before_commit",
    });

    const closing = client.close({ timeoutMs: 500 });
    expect(socket.sent.slice(-2).map((message) => message.type)).toEqual(["finish_input", "stop"]);
    socket.receive(envelope("complete", { eventId: "complete-9", snapshot: { ok: true } }));
    await expect(closing).resolves.toMatchObject({
      timedOut: false,
      completion: { type: "complete", eventId: "complete-9" },
    });
    expect(socket.readyState).toBe(3);
  });

  it("deduplicates inbound events and exposes cascade final transcripts", async () => {
    const relay = loadRelay();
    const onEvent = vi.fn();
    const { client, socket } = await readyClient(relay, {
      routeId: "assemblyai-cascade",
      onEvent,
    });
    const communication = envelope("event", {
      eventId: "communication-1",
      event: {
        type: "communication",
        kind: "acknowledgement",
        text: "Yes, I will update the migration checklist.",
      },
    });
    socket.receive(communication);
    socket.receive(communication);
    expect(onEvent).toHaveBeenCalledTimes(2); // ready plus one unique event

    client.finishInput();
    expect(client.sendFinalTranscript({ text: "Final words", startMs: 10, endMs: 20 })).toBe(0);
    expect(socket.sent.at(-1)).toMatchObject({
      type: "final_transcript",
      sequence: 0,
      text: "Final words",
      startMs: 10,
      endMs: 20,
    });
  });

  it("propagates a separate meeting-summary task kind", async () => {
    const relay = loadRelay();
    const { socket } = await readyClient(relay, {
      taskKind: "meeting_summary",
      fixtureId: "natural-named-summary-meeting-v1",
    });
    expect(socket.sent[0]).toMatchObject({
      type: "start",
      taskKind: "meeting_summary",
      fixtureId: "natural-named-summary-meeting-v1",
    });
    await expect(relay.createClient(options({ taskKind: "unknown" }))).rejects.toThrow("task kind");
  });

  it("keeps the safe-local capability allowlist application-owned", async () => {
    const relay = loadRelay();
    const { socket } = await readyClient(relay, {
      taskKind: "safe_local_tools",
      fixtureId: "un276-spending-model-plan-v1",
      allowedCalls: [],
    });
    expect(socket.sent[0]).toMatchObject({
      type: "start",
      taskKind: "safe_local_tools",
      fixtureId: "un276-spending-model-plan-v1",
      allowedCalls: [],
    });
    await expect(
      relay.createClient(
        options({
          taskKind: "safe_local_tools",
          fixtureId: "un276-spending-model-plan-v1",
          allowedCalls: [{ finalize: true }],
        }),
      ),
    ).rejects.toThrow("application-owned");
  });

  it("preserves an ordered general-companion contract without interpreting it", async () => {
    const relay = loadRelay();
    const allowedCalls = [
      {
        name: "create_document",
        applicationRequestId: "general-document",
        decisionAnchorEndMs: 200,
        arguments: {
          request_id: "general-document",
          filename: "Decision log.docx",
          title: "Decision log",
          purpose: "Record final decisions.",
          sections: ["Decisions"],
        },
      },
      {
        name: "create_presentation",
        applicationRequestId: "general-slides",
        decisionAnchorEndMs: 500,
        arguments: {
          request_id: "general-slides",
          filename: "Readout.pptx",
          title: "Sprint readout",
          audience: "Product",
          slide_outline: ["Decisions"],
        },
      },
    ];
    const { socket } = await readyClient(relay, {
      taskKind: "general_meeting_companion",
      fixtureId: "generic-general-meeting",
      decisionAnchor: { endMs: 500 },
      allowedCalls,
    });
    expect(socket.sent[0]).toMatchObject({
      type: "start",
      taskKind: "general_meeting_companion",
      fixtureId: "generic-general-meeting",
      decisionAnchor: { endMs: 500 },
      allowedCalls,
    });
  });

  it("starts a live session with no fixture contract and rejects a mixed one", async () => {
    const relay = loadRelay();
    const live = {
      mode: "live",
      fixtureId: undefined,
      decisionAnchor: undefined,
      allowedCalls: undefined,
      applicationContext: {
        meetingDate: "2026-11-27",
        participantNames: ["John"],
        assistantAlias: "John",
      },
    };
    const { socket } = await readyClient(relay, live);
    expect(socket.sent[0]).toMatchObject({ type: "start", mode: "live", taskKind: "action_item" });
    for (const key of ["fixtureId", "decisionAnchor", "allowedCalls"]) {
      expect(socket.sent[0]).not.toHaveProperty(key);
    }
    await expect(
      relay.createClient(options({ ...live, fixtureId: "action-meeting-v1" })),
    ).rejects.toThrow("no fixture contract");
    await expect(
      relay.createClient(options({ ...live, taskKind: "general_meeting_companion" })),
    ).rejects.toThrow("needs a fixture");
    await expect(relay.createClient(options({ mode: "replay" }))).rejects.toThrow("mode");
  });

  it("propagates every approved activation fixture id without changing action_item", async () => {
    const relay = loadRelay();
    for (const fixtureId of [
      "activation-named-resolved-v1",
      "activation-ambient-committed-v1",
      "activation-named-unresolved-v1",
      "activation-non-action-bundle-v1",
    ]) {
      const { socket } = await readyClient(relay, { fixtureId });
      expect(socket.sent[0]).toMatchObject({
        type: "start",
        taskKind: "action_item",
        fixtureId,
      });
    }
  });

  it("fails readiness on a miscorrelated or sample-rate-mismatched response", async () => {
    const relay = loadRelay();
    const onError = vi.fn();
    const pending = relay.createClient(options({ onError }));
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.receive(envelope("ready", { routeId: "openai-live-delegated", inputSampleRate: 16000 }));
    await expect(pending).rejects.toThrow("readiness_mismatch");
    expect(onError).toHaveBeenCalled();
  });

  it("passes the meeting code at start and relays bounded caption lines for the meeting record", async () => {
    const relay = loadRelay();
    const { client, socket } = await readyClient(relay, { meetingCode: "abc-defg-hij" });
    expect(socket.sent[0]).toMatchObject({ type: "start", meetingCode: "abc-defg-hij" });

    const accepted = client.sendCaptions([
      { atMs: 1000.4, speaker: "  Maya ", text: "  John, start a tracker.  " },
      { atMs: 2000, speaker: "", text: "x".repeat(700) },
    ]);
    expect(accepted).toBe(2);
    const captions = socket.sent.find((entry) => entry.type === "captions");
    expect(captions).toMatchObject({
      version: 1,
      runId: "action-run-1",
      sessionId: "page-session-1",
    });
    expect(captions.lines[0]).toEqual({
      atMs: 1000,
      speaker: "Maya",
      text: "John, start a tracker.",
    });
    expect(captions.lines[1].speaker).toBeNull();
    expect(captions.lines[1].text).toHaveLength(600);

    expect(() => client.sendCaptions([])).toThrow("invalid caption lines");
    expect(() => client.sendCaptions([{ atMs: -1, text: "a" }])).toThrow("invalid caption line");
  });

  it("omits a malformed meeting code from start instead of failing", async () => {
    const relay = loadRelay();
    const { socket } = await readyClient(relay, { meetingCode: "not a code" });
    expect(socket.sent[0]).not.toHaveProperty("meetingCode");
  });
});
