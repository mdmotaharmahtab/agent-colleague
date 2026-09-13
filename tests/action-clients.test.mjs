import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ACTION_ROUTE_SPECS,
  ENDPOINTS,
  buildResponsesRequest,
  callResponsesForAction,
  createActionClient,
  createTranscriptCascade,
} from "../tools/action-eval/direct-clients.mjs";

const TOOL = Object.freeze({
  name: "upsert_action_item",
  description: "Insert or update one inert meeting action item.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string" },
      owner: { type: "string" },
      dueDate: { type: "string" },
    },
    required: ["id", "owner", "dueDate"],
  },
});

class FakeSocket {
  constructor() {
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closeCalls = 0;
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) || [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  removeEventListener(type, listener) {
    this.listeners.set(
      type,
      (this.listeners.get(type) || []).filter((value) => value !== listener),
    );
  }

  emit(type, detail = {}) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const listener of this.listeners.get(type) || []) listener(detail);
  }

  open() {
    this.emit("open");
  }

  message(value) {
    this.emit("message", { data: typeof value === "string" ? value : JSON.stringify(value) });
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.closeCalls++;
    if (this.readyState === 3) return;
    this.readyState = 2;
    queueMicrotask(() => this.emit("close", { code: 1000, reason: "" }));
  }
}

function fakeTransport() {
  const socket = new FakeSocket();
  let connection;
  return {
    socket,
    get connection() {
      return connection;
    },
    async websocketFactory(options) {
      connection = options;
      return socket;
    },
  };
}

function parseSent(socket) {
  return socket.sent.map((value) => JSON.parse(value));
}

function clock(step = 10) {
  let value = 0;
  return () => (value += step);
}

function eventCollector() {
  const events = [];
  return { events, onEvent: (event) => events.push(event) };
}

function validatingExecutor(calls, overrides = {}) {
  return async (call) => {
    calls.push(call);
    try {
      const args = JSON.parse(call.arguments);
      if (call.name !== TOOL.name) throw new Error("unknown_tool");
      return {
        ok: true,
        result: { item: args },
        committedAt: call.receivedAt + 5,
        mutationApplied: true,
        ...overrides,
      };
    } catch {
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "invalid_tool_arguments",
      };
    }
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, message = "condition") {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

describe("UN-007 route metadata", () => {
  it("binds every approved route to the exact model and a key path, never a key URL", () => {
    assert.deepEqual(Object.keys(ACTION_ROUTE_SPECS), [
      "openai-live-delegated",
      "openai-realtime-direct",
      "openai-live-transcribe-cascade",
      "openai-whisper-cascade",
      "assemblyai-cascade",
      "gemini-live-direct",
    ]);
    assert.equal(ACTION_ROUTE_SPECS["openai-live-delegated"].frontendModel, "gpt-live-1");
    assert.equal(ACTION_ROUTE_SPECS["openai-live-delegated"].backendModel, "gpt-5.5");
    assert.equal(ACTION_ROUTE_SPECS["openai-live-delegated"].parallelToolCalls, false);
    assert.equal(ACTION_ROUTE_SPECS["openai-realtime-direct"].model, "gpt-realtime-2.1");
    assert.equal(
      ACTION_ROUTE_SPECS["openai-realtime-direct"].transcriptModel,
      "gpt-realtime-whisper",
    );
    assert.equal(
      ACTION_ROUTE_SPECS["openai-live-transcribe-cascade"].perceptionModel,
      "gpt-live-transcribe",
    );
    assert.equal(
      ACTION_ROUTE_SPECS["openai-whisper-cascade"].perceptionModel,
      "gpt-realtime-whisper",
    );
    assert.equal(ACTION_ROUTE_SPECS["assemblyai-cascade"].perceptionModel, "universal-3-5-pro");
    assert.equal(
      ACTION_ROUTE_SPECS["gemini-live-direct"].credentialPath,
      "secrets/gemini_api_key/api_key.txt",
    );
    for (const endpoint of Object.values(ENDPOINTS)) {
      assert.doesNotMatch(endpoint, /(?:api_key|access_token|key)=/i);
    }
  });
});

describe("GPT-Live Responses delegation", () => {
  it("uses the exact session contract and executes only nested completed function items", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const calls = [];
    const apiKey = "sk-inert-live-test";
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey,
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor(calls),
      now: clock(),
      onEvent: observed.onEvent,
    });

    assert.equal(transport.connection.url, ENDPOINTS.openAiLive);
    assert.equal(transport.connection.headers.Authorization, `Bearer ${apiKey}`);
    assert.doesNotMatch(transport.connection.url, new RegExp(apiKey));
    transport.socket.open();
    const start = parseSent(transport.socket)[0];
    assert.equal(start.type, "session.start");
    assert.equal(start.session.model, "gpt-live-1");
    assert.equal(start.session.audio.format.rate, 24000);
    assert.equal(start.session.delegation.type, "responses");
    assert.equal(start.session.delegation.responses.model, "gpt-5.5");
    assert.equal(start.session.delegation.responses.tool_choice, "auto");
    assert.equal(start.session.delegation.responses.parallel_tool_calls, false);
    assert.deepEqual(start.session.delegation.responses.tools, [{ type: "function", ...TOOL }]);

    const started = JSON.stringify({ type: "session.started", session: { id: "live-session" } });
    transport.socket.message(started.slice(0, 21));
    transport.socket.message(started.slice(21));
    const ready = await client.ready;
    assert.equal(ready.correlation.sessionId, "live-session");

    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "speech-1",
      delta: "Assign it Friday",
      start_ms: 900,
      end_ms: 1310,
    });
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "speech-2",
      delta: "—Thursday, not Friday",
      start_ms: 1320,
      end_ms: 1680,
    });
    transport.socket.message({
      type: "session.delegation.created",
      event_id: "delegation-event",
      delegation_id: "delegation-1",
      response_id: "response-1",
      offset_ms: 1690,
      delegation: { id: "delegation-1", target: "responses" },
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-1",
      event: { type: "response.created", response: { id: "response-1" } },
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-1",
      event: {
        type: "response.function_call_arguments.done",
        item_id: "function-item",
        arguments: '{"id":"A-1"}',
      },
    });
    transport.socket.message({
      type: "session.output_audio.delta",
      event_id: "audio-1",
      delta: Buffer.from("generated voice").toString("base64"),
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-1",
      event: {
        type: "response.output_item.done",
        response_id: "response-1",
        item: {
          id: "function-item",
          type: "function_call",
          status: "completed",
          call_id: "call-1",
          name: TOOL.name,
          arguments: '{"id":"A-1","owner":"Mina","dueDate":"Thursday"}',
        },
      },
    });
    await flush();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].callId, "call-1");
    assert.equal(calls[0].arguments, '{"id":"A-1","owner":"Mina","dueDate":"Thursday"}');
    const messages = parseSent(transport.socket);
    const output = messages.find((message) => message.type === "response.item.create");
    assert.equal(output.item.call_id, "call-1");
    assert.deepEqual(JSON.parse(output.item.output), {
      ok: true,
      result: { item: { id: "A-1", owner: "Mina", dueDate: "Thursday" } },
      committedAt: calls[0].receivedAt + 5,
      mutationApplied: true,
    });
    assert.ok(messages.some((message) => message.type === "response.create"));

    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          status: "completed",
          call_id: "call-1",
          name: TOOL.name,
          arguments: '{"id":"A-1"}',
        },
      },
    });
    await flush();
    assert.equal(calls.length, 1);
    assert.ok(observed.events.some((event) => event.type === "tool.call.duplicate"));

    const corrections = observed.events.filter((event) => event.type === "input.transcript");
    assert.deepEqual(
      corrections.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })),
      [
        { text: "Assign it Friday", startMs: 900, endMs: 1310 },
        { text: "—Thursday, not Friday", startMs: 1320, endMs: 1680 },
      ],
    );
    assert.equal(
      corrections.every((event) => event.isFinal === false),
      true,
    );
    assert.ok(
      observed.events.some(
        (event) =>
          event.type === "delegation.received" &&
          event.correlation.delegationId === "delegation-1" &&
          event.correlation.responseId === "response-1",
      ),
    );
    assert.ok(
      observed.events.some(
        (event) =>
          event.type === "reasoner.requested" && event.correlation.responseId === "response-1",
      ),
    );
    const dropped = observed.events.find((event) => event.type === "output.audio.dropped");
    assert.equal(dropped.byteLength, Buffer.byteLength("generated voice"));
    assert.equal("audio" in dropped, false);

    const stopping = client.stop({ timeoutMs: 200 });
    await waitFor(
      () => parseSent(transport.socket).some((message) => message.type === "session.close"),
      "Live close command",
    );
    transport.socket.message({ type: "session.closed", usage: { duration_seconds: 2.5 } });
    const stopped = await stopping;
    assert.equal(stopped.drained, true);
    assert.equal(stopped.protocolFinalized, true);
    assert.equal(stopped.timedOut, false);
  });

  it("returns malformed completed arguments to the validator without mutating state", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const calls = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor(calls),
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-session" } });
    await client.ready;
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-bad",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          status: "completed",
          call_id: "bad-call",
          name: TOOL.name,
          arguments: '{"id":',
        },
      },
    });
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments, '{"id":');
    const sent = parseSent(transport.socket).find(
      (message) => message.type === "response.item.create",
    );
    assert.deepEqual(JSON.parse(sent.item.output), {
      ok: false,
      result: null,
      committedAt: null,
      mutationApplied: false,
      error: "invalid_tool_arguments",
    });
    assert.equal(
      observed.events.find((event) => event.type === "tool.result.sent").execution.mutationApplied,
      false,
    );
    client.abort();
  });
});

describe("GPT-Realtime direct tools", () => {
  it("uses text output, ignores argument deltas, and round-trips a completed call", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const calls = [];
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey: "sk-realtime-inert",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor(calls),
      now: clock(),
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    const update = parseSent(transport.socket)[0];
    assert.equal(update.type, "session.update");
    assert.equal(update.session.model, "gpt-realtime-2.1");
    assert.deepEqual(update.session.output_modalities, ["text"]);
    assert.equal(update.session.audio.input.transcription.model, "gpt-realtime-whisper");
    assert.deepEqual(update.session.tools, [{ type: "function", ...TOOL }]);
    transport.socket.message({ type: "session.created", session: { id: "rt-session" } });
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;

    client.sendAudio(Uint8Array.from([1, 0, 2, 0]));
    assert.equal(parseSent(transport.socket).at(-1).type, "input_audio_buffer.append");
    client.finishInput();
    assert.deepEqual(
      parseSent(transport.socket)
        .slice(-2)
        .map((message) => message.type),
      ["input_audio_buffer.commit", "response.create"],
    );

    transport.socket.message({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "speech-item",
      transcript: "Thursday, not Friday",
    });
    transport.socket.message({
      type: "response.function_call_arguments.delta",
      response_id: "rt-response",
      item_id: "rt-item",
      call_id: "rt-call",
      delta: '{"id":"A-2"',
    });
    await flush();
    assert.equal(calls.length, 0);

    const completedItem = {
      id: "rt-item",
      type: "function_call",
      status: "completed",
      call_id: "rt-call",
      name: TOOL.name,
      arguments: '{"id":"A-2","owner":"Omar","dueDate":"Thursday"}',
    };
    transport.socket.message({
      type: "response.output_item.done",
      response_id: "rt-response",
      item: completedItem,
    });
    await flush();
    assert.equal(calls.length, 1);
    const sent = parseSent(transport.socket);
    const result = sent.find((message) => message.type === "conversation.item.create");
    assert.equal(result.item.call_id, "rt-call");
    assert.ok(
      sent.some(
        (message) =>
          message.type === "response.create" &&
          JSON.stringify(message.response?.output_modalities) === '["text"]',
      ),
    );

    transport.socket.message({
      type: "response.done",
      response: {
        id: "rt-response",
        status: "completed",
        output: [
          completedItem,
          {
            type: "message",
            content: [{ type: "output_text", text: "I recorded the corrected action." }],
          },
        ],
        usage: { total_tokens: 42 },
      },
    });
    await flush();
    assert.equal(calls.length, 1);
    assert.ok(
      observed.events.some(
        (event) =>
          event.type === "model.text.completed" &&
          event.text === "I recorded the corrected action.",
      ),
    );
    assert.ok(observed.events.some((event) => event.type === "usage"));
    const stopped = await client.stop();
    assert.equal(stopped.drained, true);
    assert.equal(stopped.closeObserved, true);
  });

  it("drains an in-flight executor before closing the provider socket", async () => {
    const transport = fakeTransport();
    let release;
    const pendingExecution = new Promise((resolve) => {
      release = resolve;
    });
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey: "sk-realtime-inert",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: async () => pendingExecution,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;
    transport.socket.message({
      type: "response.output_item.done",
      response_id: "rt-response",
      item: {
        type: "function_call",
        status: "completed",
        call_id: "slow-call",
        name: TOOL.name,
        arguments: '{"id":"A-3","owner":"Kai","dueDate":"Monday"}',
      },
    });
    await flush();
    const stopping = client.stop({ timeoutMs: 500 });
    await flush();
    assert.equal(transport.socket.closeCalls, 0);
    release({
      ok: true,
      result: { id: "A-3" },
      committedAt: 99,
      mutationApplied: true,
    });
    const stopped = await stopping;
    assert.equal(stopped.drained, true);
    assert.equal(transport.socket.closeCalls, 1);
    const types = parseSent(transport.socket).map((message) => message.type);
    assert.ok(types.indexOf("conversation.item.create") < types.length);
  });
});

describe("Gemini Live direct tools", () => {
  it("streams 16 kHz PCM, discards generated audio, and returns the matching function ID", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const calls = [];
    const apiKey = "gemini-inert-key";
    const client = await createActionClient({
      routeId: "gemini-live-direct",
      apiKey,
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor(calls),
      now: clock(),
      onEvent: observed.onEvent,
    });
    const authenticatedUrl = new URL(transport.connection.url);
    const publicEndpoint = new URL(ENDPOINTS.geminiLive);
    assert.equal(authenticatedUrl.origin, publicEndpoint.origin);
    assert.equal(authenticatedUrl.pathname, publicEndpoint.pathname);
    assert.equal(authenticatedUrl.searchParams.get("key"), apiKey);
    assert.deepEqual(transport.connection.headers, {});
    transport.socket.open();
    const setup = parseSent(transport.socket)[0].setup;
    assert.equal(setup.model, "models/gemini-3.1-flash-live-preview");
    assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
    assert.deepEqual(setup.tools[0].functionDeclarations, [
      {
        name: TOOL.name,
        description: TOOL.description,
        parameters: TOOL.parameters,
      },
    ]);
    transport.socket.message({ setupComplete: {} });
    await client.ready;
    client.sendAudio(Uint8Array.from([5, 0, 6, 0]));
    assert.equal(
      parseSent(transport.socket).at(-1).realtimeInput.audio.mimeType,
      "audio/pcm;rate=16000",
    );
    transport.socket.message({
      serverContent: {
        interimInputTranscription: { text: "Assign it Fri" },
        modelTurn: {
          parts: [
            {
              inlineData: {
                data: Buffer.from("gemini voice").toString("base64"),
                mimeType: "audio/pcm;rate=24000",
              },
            },
          ],
        },
      },
      usageMetadata: { totalTokenCount: 8 },
    });
    transport.socket.message({
      serverContent: { inputTranscription: { text: "Assign it Thursday, not Friday" } },
    });
    transport.socket.message({
      toolCall: {
        functionCalls: [
          {
            id: "gemini-call",
            name: TOOL.name,
            args: { id: "A-4", owner: "Lee", dueDate: "Thursday" },
          },
        ],
      },
    });
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].arguments,
      JSON.stringify({ id: "A-4", owner: "Lee", dueDate: "Thursday" }),
    );
    const response = parseSent(transport.socket).find((message) => message.toolResponse);
    assert.equal(response.toolResponse.functionResponses[0].id, "gemini-call");
    assert.equal(response.toolResponse.functionResponses[0].name, TOOL.name);
    assert.equal(response.toolResponse.functionResponses[0].response.mutationApplied, true);
    const dropped = observed.events.find((event) => event.type === "output.audio.dropped");
    assert.equal(dropped.byteLength, Buffer.byteLength("gemini voice"));
    assert.equal("audio" in dropped, false);
    client.finishInput();
    assert.deepEqual(parseSent(transport.socket).at(-1), {
      realtimeInput: { audioStreamEnd: true },
    });
    await client.stop();
  });
});

describe("final-transcript cascades", () => {
  it("uses one common gpt-5.5 Responses helper and returns validated tool output", async () => {
    const fetches = [];
    const responses = [
      {
        id: "reasoner-1",
        output: [
          {
            id: "response-item",
            type: "function_call",
            status: "completed",
            call_id: "cascade-call",
            name: TOOL.name,
            arguments: '{"id":"A-5","owner":"Noor","dueDate":"Thursday"}',
          },
        ],
        usage: { total_tokens: 31 },
      },
      {
        id: "reasoner-2",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "The corrected action is recorded." }],
          },
        ],
        usage: { total_tokens: 12 },
      },
    ];
    const fetchFactory = async (url, init) => {
      fetches.push({ url, init, body: JSON.parse(init.body) });
      const value = responses.shift();
      return { ok: true, status: 200, json: async () => value };
    };
    const calls = [];
    const observed = eventCollector();
    const result = await callResponsesForAction({
      routeId: "assemblyai-cascade",
      transcript: "Assign A-5 to Noor Friday. Correction: Thursday, not Friday.",
      apiKey: "sk-responses-inert",
      tool: TOOL,
      fetchFactory,
      executeToolCall: validatingExecutor(calls),
      now: clock(),
      onEvent: observed.onEvent,
      correlationId: "scenario-1",
    });

    assert.equal(fetches.length, 2);
    assert.equal(fetches[0].url, ENDPOINTS.openAiResponses);
    assert.equal(fetches[0].body.model, "gpt-5.5");
    assert.equal(fetches[0].body.parallel_tool_calls, false);
    assert.equal(fetches[0].body.tool_choice, "auto");
    assert.deepEqual(fetches[0].body.tools, [{ type: "function", ...TOOL }]);
    assert.equal(fetches[1].body.previous_response_id, "reasoner-1");
    assert.equal(fetches[1].body.input[0].call_id, "cascade-call");
    assert.equal(calls.length, 1);
    assert.equal(result.toolResults[0].execution.mutationApplied, true);
    assert.equal(result.modelText, "The corrected action is recorded.");
    assert.ok(observed.events.some((event) => event.type === "reasoner.requested"));
    assert.ok(observed.events.some((event) => event.type === "tool.call.completed"));
    assert.ok(observed.events.some((event) => event.type === "tool.result.sent"));
    assert.ok(
      observed.events.some(
        (event) =>
          event.type === "model.text.completed" &&
          event.text === "The corrected action is recorded.",
      ),
    );
  });

  it("accepts finalized STT text without opening or reimplementing an STT connection", async () => {
    const fetches = [];
    const observed = eventCollector();
    const cascade = createTranscriptCascade({
      routeId: "openai-whisper-cascade",
      apiKey: "sk-responses-inert",
      tool: TOOL,
      fetchFactory: async (url, init) => {
        fetches.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ id: "no-action", output: [] }) };
      },
      executeToolCall: validatingExecutor([]),
      now: clock(),
      onEvent: observed.onEvent,
    });
    await cascade.submitFinalTranscript("No action is requested in this discussion.", {
      startMs: 100,
      endMs: 800,
      correlation: { providerTurnId: "turn-9" },
    });
    assert.equal(fetches.length, 1);
    assert.equal(cascade.metadata.perceptionModel, "gpt-realtime-whisper");
    const transcript = observed.events.find((event) => event.type === "input.transcript");
    assert.deepEqual(
      {
        text: transcript.text,
        isFinal: transcript.isFinal,
        startMs: transcript.startMs,
        endMs: transcript.endMs,
        providerTurnId: transcript.correlation.providerTurnId,
      },
      {
        text: "No action is requested in this discussion.",
        isFinal: true,
        startMs: 100,
        endMs: 800,
        providerTurnId: "turn-9",
      },
    );
    await cascade.stop();
  });

  it("builds an explicit continuation request without repeating transcript input", () => {
    const request = buildResponsesRequest({
      tool: TOOL,
      previousResponseId: "reasoner-previous",
      outputs: [
        {
          type: "function_call_output",
          call_id: "call-6",
          output: '{"ok":true}',
        },
      ],
    });
    assert.equal(request.model, "gpt-5.5");
    assert.equal(request.previous_response_id, "reasoner-previous");
    assert.equal(request.input[0].type, "function_call_output");
    assert.equal("transcript" in request, false);
  });
});

describe("provider failures", () => {
  it("scrubs a Gemini API key even when connection setup reports the authenticated URL", async () => {
    const apiKey = "gemini-secret-must-not-escape";
    let observedUrl = null;
    await assert.rejects(
      () =>
        createActionClient({
          routeId: "gemini-live-direct",
          apiKey,
          tool: TOOL,
          websocketFactory: async ({ url }) => {
            observedUrl = url;
            throw new Error(`Could not connect to ${url}`);
          },
          executeToolCall: validatingExecutor([]),
        }),
      (error) => {
        assert.doesNotMatch(error.message, new RegExp(apiKey));
        assert.match(error.message, /\[REDACTED\]/);
        return true;
      },
    );
    assert.equal(new URL(observedUrl).searchParams.get("key"), apiKey);
  });

  it("redacts credentials from provider errors and close reasons", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const apiKey = "sk-secret-must-not-escape";
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey,
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor([]),
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;
    transport.socket.message({
      type: "error",
      error: {
        code: "bad_request",
        message: `Rejected Bearer ${apiKey} at ?api_key=${apiKey}`,
      },
    });
    transport.socket.emit("close", { code: 1011, reason: `failed ${apiKey}` });
    await flush();
    const serialized = JSON.stringify(observed.events);
    assert.doesNotMatch(serialized, new RegExp(apiKey));
    assert.match(serialized, /\[REDACTED\]/);
  });
});
