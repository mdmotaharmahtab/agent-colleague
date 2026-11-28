import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ACTION_ROUTE_SPECS,
  ENDPOINTS,
  ResponsesContinuationLimitError,
  buildGeminiSetup,
  buildEndOfInputReconciliationInstructions,
  buildLiveStart,
  buildRealtimeUpdate,
  buildResponsesRequest,
  callResponsesForAction,
  callResponsesForReconciliation,
  createActionClient,
  createTranscriptCascade,
} from "../tools/action-eval/direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_PROMPT,
  GENERAL_MEETING_TOOL_CATALOG,
} from "../tools/action-eval/general-meeting-companion.mjs";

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

const SECOND_TOOL = Object.freeze({
  name: "search_project_files",
  description: "Search authorized project files without changing them.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string" },
    },
    required: ["query"],
  },
});

const THIRD_TOOL = Object.freeze({
  name: "create_meeting_summary",
  description: "Create one inert meeting summary.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      overview: { type: "string" },
    },
    required: ["overview"],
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

describe("action route metadata", () => {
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
    assert.equal(ACTION_ROUTE_SPECS["openai-live-delegated"].reconciliationModel, "gpt-5.6-sol");
    assert.equal(ACTION_ROUTE_SPECS["openai-live-delegated"].reconciliationReasoningEffort, "high");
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

  it("exposes the same ordered full tool catalog through every provider contract", () => {
    const tools = [TOOL, SECOND_TOOL];
    const live = buildLiveStart(tools, {});
    const realtime = buildRealtimeUpdate(tools, {});
    const gemini = buildGeminiSetup(tools, {});
    const responses = buildResponsesRequest({ transcript: "UsefulNote, find the file.", tools });

    assert.deepEqual(
      live.session.delegation.responses.tools.map((tool) => tool.name),
      tools.map((tool) => tool.name),
    );
    assert.deepEqual(
      realtime.session.tools.map((tool) => tool.name),
      tools.map((tool) => tool.name),
    );
    assert.deepEqual(
      gemini.setup.tools[0].functionDeclarations.map((tool) => tool.name),
      tools.map((tool) => tool.name),
    );
    assert.deepEqual(
      responses.tools.map((tool) => tool.name),
      tools.map((tool) => tool.name),
    );
  });

  it("uses the detailed general companion prompt for every route and the GPT-Live backend", () => {
    const live = buildLiveStart(GENERAL_MEETING_TOOL_CATALOG, {});
    const realtime = buildRealtimeUpdate(GENERAL_MEETING_TOOL_CATALOG, {});
    const gemini = buildGeminiSetup(GENERAL_MEETING_TOOL_CATALOG, {});
    const responses = buildResponsesRequest({
      transcript: "UsefulNote, please handle the request.",
      tools: GENERAL_MEETING_TOOL_CATALOG,
    });

    assert.equal(live.session.instructions, GENERAL_MEETING_COMPANION_PROMPT);
    assert.equal(live.session.delegation.responses.instructions, GENERAL_MEETING_COMPANION_PROMPT);
    assert.equal(realtime.session.instructions, GENERAL_MEETING_COMPANION_PROMPT);
    assert.equal(gemini.setup.systemInstruction.parts[0].text, GENERAL_MEETING_COMPANION_PROMPT);
    assert.equal(responses.instructions, GENERAL_MEETING_COMPANION_PROMPT);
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

  it("returns an in-flight Live tool result after finishInput without starting another response", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    let releaseExecution;
    let markExecutionStarted;
    const executionStarted = new Promise((resolve) => {
      markExecutionStarted = resolve;
    });
    const executionGate = new Promise((resolve) => {
      releaseExecution = resolve;
    });
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-finish-fence",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: async (call) => {
        markExecutionStarted();
        await executionGate;
        return {
          ok: true,
          result: { accepted: call.name },
          committedAt: call.receivedAt + 1,
          mutationApplied: true,
        };
      },
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-finish-fence" } });
    await client.ready;
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-finish-fence",
      event: { type: "response.created", response: { id: "response-finish-fence" } },
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-finish-fence",
      event: {
        type: "response.output_item.done",
        response_id: "response-finish-fence",
        item: {
          id: "finish-fence-item",
          type: "function_call",
          status: "completed",
          call_id: "finish-fence-call",
          name: TOOL.name,
          arguments: '{"id":"A-20","owner":"Mina","dueDate":"Thursday"}',
        },
      },
    });
    await executionStarted;
    client.finishInput();
    releaseExecution();
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-finish-fence",
      event: { type: "response.completed", response: { id: "response-finish-fence" } },
    });

    const drained = await client.waitForNativeDelegatedResponses({ timeoutMs: 200 });
    assert.equal(drained.drained, true);
    assert.equal(drained.active, 0);
    assert.equal(drained.terminalCounts.completed, 1);
    const sent = parseSent(transport.socket);
    assert.equal(sent.filter((entry) => entry.type === "response.item.create").length, 1);
    assert.equal(sent.filter((entry) => entry.type === "response.create").length, 0);
    const returned = observed.events.find(
      (event) =>
        event.type === "tool.result.sent" && event.correlation.callId === "finish-fence-call",
    );
    assert.equal(returned.continuationRequested, false);
    client.abort();
  });

  it("does not start Sol reconciliation until the native nested response is terminal", async () => {
    const transport = fakeTransport();
    const requests = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-native-order",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "sol-after-native", output: [] }),
        };
      },
      executeToolCall: validatingExecutor([]),
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-native-order" } });
    await client.ready;
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "native-order-transcript",
      delta: "Hey John, handle the remaining action.",
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-order",
      event: { type: "response.created", response: { id: "response-native-order" } },
    });
    await client.waitForIdle({ timeoutMs: 100 });
    client.finishInput();

    const reconciliation = client.reconcileConcreteEndOfInput({
      committedReceipts: [],
      nativeResponseTimeoutMs: 200,
    });
    await flush();
    assert.equal(requests.length, 0);
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-order",
      event: {
        type: "response.future_lifecycle_event",
        response_id: "response-native-order",
      },
    });
    await flush();
    assert.equal(requests.length, 0, "unknown nested events must not release the native response");
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-order",
      event: { type: "response.completed", response: { id: "response-native-order" } },
    });
    await reconciliation;
    assert.equal(requests.length, 1);
    client.abort();
  });

  it("keeps Sol blocked while a pre-finish Live continuation is sent but not yet created", async () => {
    const transport = fakeTransport();
    const requests = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-delayed-native-continuation",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "sol-after-delayed-native", output: [] }),
        };
      },
      executeToolCall: validatingExecutor([]),
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-delayed-native" } });
    await client.ready;
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "delayed-native-transcript",
      delta: "Hey John, handle the remaining action.",
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-first",
      event: { type: "response.created", response: { id: "response-native-first" } },
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-first",
      event: {
        type: "response.output_item.done",
        response_id: "response-native-first",
        item: {
          id: "delayed-native-call-item",
          type: "function_call",
          status: "completed",
          call_id: "delayed-native-call",
          name: TOOL.name,
          arguments: '{"id":"A-21","owner":"Mina","dueDate":"Thursday"}',
        },
      },
    });
    await client.waitForIdle({ timeoutMs: 100 });
    const continuation = parseSent(transport.socket).find(
      (entry) => entry.type === "response.create",
    );
    assert.ok(continuation?.event_id);
    client.finishInput();

    const reconciliation = client.reconcileConcreteEndOfInput({ committedReceipts: [] });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-first",
      event: { type: "response.completed", response: { id: "response-native-first" } },
    });
    await flush();
    assert.equal(requests.length, 0, "an unacknowledged response.create must keep Sol blocked");

    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-unrelated",
      event: { type: "response.created", response: { id: "response-unrelated" } },
    });
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-unrelated",
      event: { type: "response.completed", response: { id: "response-unrelated" } },
    });
    await flush();
    assert.equal(
      requests.length,
      0,
      "an unrelated delegation must not acknowledge the pending continuation",
    );

    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-first",
      event: { type: "response.created", response: { id: "response-native-successor" } },
    });
    await flush();
    assert.equal(requests.length, 0, "the delayed native successor must first become terminal");
    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-native-first",
      event: { type: "response.completed", response: { id: "response-native-successor" } },
    });
    await reconciliation;
    assert.equal(requests.length, 1);
    client.abort();
  });

  it("treats documented failed, cancelled, and incomplete nested events as terminal and times out otherwise", async () => {
    const transport = fakeTransport();
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-native-terminals",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor([]),
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-terminals" } });
    await client.ready;
    const terminalTypes = ["response.failed", "response.cancelled", "response.incomplete"];
    for (const [index, type] of terminalTypes.entries()) {
      const responseId = `response-terminal-${index}`;
      transport.socket.message({
        type: "response.event",
        delegation_id: `delegation-terminal-${index}`,
        event: { type: "response.created", response: { id: responseId } },
      });
      transport.socket.message({
        type: "response.event",
        delegation_id: `delegation-terminal-${index}`,
        event: { type, response: { id: responseId } },
      });
    }
    await client.waitForIdle({ timeoutMs: 100 });
    client.finishInput();
    const terminal = await client.waitForNativeDelegatedResponses({ timeoutMs: 100 });
    assert.equal(terminal.drained, true);
    assert.deepEqual(terminal.terminalCounts, {
      completed: 0,
      failed: 1,
      cancelled: 1,
      incomplete: 1,
    });

    transport.socket.message({
      type: "response.event",
      delegation_id: "delegation-never-terminal",
      event: { type: "response.created", response: { id: "response-never-terminal" } },
    });
    await client.waitForIdle({ timeoutMs: 100 });
    const timedOut = await client.waitForNativeDelegatedResponses({ timeoutMs: 10 });
    assert.equal(timedOut.drained, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.active, 1);
    client.abort();
  });

  it("retains more than the event-ring capacity and reconciles once from complete deltas plus verified receipts", async () => {
    const transport = fakeTransport();
    const requests = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-reconciliation",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ id: "reconcile-1", output: [] }) };
      },
      executeToolCall: validatingExecutor([]),
      maxTranscriptCharacters: 20_000,
      instructions: GENERAL_MEETING_COMPANION_PROMPT,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-reconcile" } });
    await client.ready;

    const fragments = [];
    for (let index = 0; index < 205; index += 1) {
      const delta = `turn-${index} `;
      fragments.push(delta);
      transport.socket.message({
        type: "session.input_transcript.delta",
        event_id: `transcript-${index}`,
        delta,
      });
    }
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "transcript-204",
      delta: "turn-204 ",
    });
    fragments.push("same text ", "same text ");
    transport.socket.message({ type: "session.input_transcript.delta", delta: "same text " });
    transport.socket.message({ type: "session.input_transcript.delta", delta: "same text " });
    await client.waitForIdle({ timeoutMs: 500 });
    client.finishInput();

    const committedReceipts = [
      {
        name: "create_spreadsheet_workbook",
        arguments: { purpose: "canonical-answer-must-not-leak" },
        receipt: { receipt_id: "receipt-workbook", effect: "in_memory_only" },
      },
    ];
    const first = client.reconcileEndOfInput({ committedReceipts });
    const repeated = client.reconcileEndOfInput({ committedReceipts: [] });
    assert.equal(first, repeated);
    const reconciled = await first;

    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, "gpt-5.6-sol");
    assert.deepEqual(requests[0].reasoning, { effort: "high" });
    assert.equal(reconciled.model, "gpt-5.6-sol");
    assert.equal(reconciled.reasoningEffort, "high");
    assert.equal(requests[0].input[0].content[0].text, fragments.join(""));
    assert.match(requests[0].instructions, /End-of-input reconciliation/);
    assert.match(requests[0].instructions, /receipt-workbook/);
    assert.doesNotMatch(requests[0].instructions, /canonical-answer-must-not-leak/);
    assert.doesNotMatch(requests[0].instructions, /"arguments":/);
    assert.equal(requests[0].instructions.startsWith(GENERAL_MEETING_COMPANION_PROMPT), true);
    assert.doesNotMatch(requests[0].instructions, /expectedCalls|allowedCalls|canonicalArguments/);
    assert.deepEqual(client.inputTranscriptSnapshot(), {
      characterCount: fragments.join("").length,
      appendedEvents: 207,
      identifiedEvents: 205,
      overflowed: false,
      maxTranscriptCharacters: 20_000,
    });
    client.abort();
  });

  it("memoizes separate fresh concrete and summary requests with phase-specific tools and receipts", async () => {
    const transport = fakeTransport();
    const requests = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-two-phase",
      tools: [TOOL, SECOND_TOOL, THIRD_TOOL],
      websocketFactory: transport.websocketFactory,
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `two-phase-${requests.length}`, output: [] }),
        };
      },
      executeToolCall: validatingExecutor([]),
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-two-phase" } });
    await client.ready;
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "two-phase-transcript",
      delta: "Handle the concrete work and, before we wrap, give us a concise recap.",
    });
    await client.waitForIdle({ timeoutMs: 100 });
    client.finishInput();

    const concreteReceipts = [
      {
        name: "create_spreadsheet_workbook",
        receipt: { receipt_id: "receipt-workbook", effect: "in_memory_only" },
      },
    ];
    const concrete = client.reconcileConcreteEndOfInput({
      committedReceipts: concreteReceipts,
    });
    assert.equal(concrete, client.reconcileConcreteEndOfInput({ committedReceipts: [] }));
    await concrete;

    const updatedReceipts = [
      ...concreteReceipts,
      {
        name: TOOL.name,
        receipt: { receipt_id: "receipt-action", effect: "in_memory_only" },
      },
    ];
    const summary = client.reconcileSummaryEndOfInput({ committedReceipts: updatedReceipts });
    assert.equal(summary, client.reconcileSummaryEndOfInput({ committedReceipts: [] }));
    await summary;

    assert.equal(requests.length, 2);
    assert.equal(
      requests.every((request) => !("previous_response_id" in request)),
      true,
    );
    assert.equal(
      requests.every(
        (request) =>
          request.input[0].content[0].text ===
          "Handle the concrete work and, before we wrap, give us a concise recap.",
      ),
      true,
    );
    assert.deepEqual(
      requests[0].tools.map((tool) => tool.name),
      [TOOL.name, SECOND_TOOL.name],
    );
    assert.deepEqual(
      requests[1].tools.map((tool) => tool.name),
      [THIRD_TOOL.name],
    );
    assert.match(requests[0].instructions, /concrete-work phase/i);
    assert.doesNotMatch(requests[0].instructions, /receipt-action/);
    assert.match(requests[1].instructions, /fresh summary-specialist phase/i);
    assert.match(requests[1].instructions, /preserve every distinct unresolved work topic/i);
    assert.match(requests[1].instructions, /receipt-workbook/);
    assert.match(requests[1].instructions, /receipt-action/);
    assert.doesNotMatch(requests[1].instructions, /"arguments":/);
    client.abort();
  });

  it("waits through a delayed transcript tail before the first reconciliation request", async () => {
    const transport = fakeTransport();
    const requests = [];
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-late-tail",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ id: "late-tail-1", output: [] }) };
      },
      executeToolCall: validatingExecutor([]),
      transcriptQuietIntervalMs: 20,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-late-tail" } });
    await client.ready;
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "late-tail-prefix",
      delta: "Hey John, ",
    });
    await client.waitForIdle({ timeoutMs: 100 });
    client.finishInput();

    const quiescence = client.waitForInputTranscriptQuiescence({ timeoutMs: 200 });
    setTimeout(() => {
      transport.socket.message({
        type: "session.input_transcript.delta",
        event_id: "late-tail-request",
        delta: "please summarize the meeting.",
      });
    }, 10);
    const quiet = await quiescence;
    assert.equal(quiet.drained, true);
    assert.equal(quiet.quiet, true);
    assert.equal(quiet.transcript.appendedEvents, 2);

    await client.reconcileEndOfInput({ committedReceipts: [] });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].input[0].content[0].text, "Hey John, please summarize the meeting.");
    client.abort();
  });

  it("fails visibly rather than truncating an overflowing GPT-Live transcript", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const client = await createActionClient({
      routeId: "openai-live-delegated",
      apiKey: "sk-inert-overflow",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      fetchFactory: async () => {
        throw new Error("fetch must not run after transcript overflow");
      },
      executeToolCall: validatingExecutor([]),
      maxTranscriptCharacters: 5,
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.started", session: { id: "live-overflow" } });
    await client.ready;
    transport.socket.message({
      type: "session.input_transcript.delta",
      event_id: "too-large",
      delta: "123456",
    });
    await client.waitForIdle({ timeoutMs: 500 });
    client.finishInput();
    await assert.rejects(
      client.reconcileEndOfInput({ committedReceipts: [] }),
      /exceeds the 5-character limit/,
    );
    assert.equal(client.inputTranscriptSnapshot().overflowed, true);
    assert.ok(
      observed.events.some(
        (event) => event.type === "error" && event.error.code === "transcript_too_large",
      ),
    );
    client.abort();
  });
});

describe("end-of-input Responses reconciliation", () => {
  it("continues an action into the requested summary without route-specific tool logic", async () => {
    const requests = [];
    const responses = [
      {
        id: "reconcile-sequence-1",
        output: [
          {
            type: "function_call",
            status: "completed",
            call_id: "reconcile-action",
            name: TOOL.name,
            arguments: '{"id":"A-10","owner":"Noor","dueDate":"Thursday"}',
          },
        ],
      },
      {
        id: "reconcile-sequence-2",
        output: [
          {
            type: "function_call",
            status: "completed",
            call_id: "reconcile-summary",
            name: THIRD_TOOL.name,
            arguments: '{"overview":"The team assigned A-10 to Noor for Thursday."}',
          },
        ],
      },
      { id: "reconcile-sequence-3", output: [] },
    ];
    const calls = [];
    const result = await callResponsesForReconciliation({
      routeId: "openai-live-delegated",
      transcript: "Noor owns A-10 for Thursday. Please summarize the meeting too.",
      apiKey: "sk-responses-inert",
      tools: [TOOL, THIRD_TOOL],
      instructions: buildEndOfInputReconciliationInstructions({
        instructions: GENERAL_MEETING_COMPANION_PROMPT,
        committedReceipts: [],
      }),
      fetchFactory: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => responses.shift() };
      },
      executeToolCall: async (call) => {
        calls.push(call);
        return {
          ok: true,
          result: { accepted: call.name },
          committedAt: call.receivedAt + 1,
          mutationApplied: true,
        };
      },
      now: clock(),
    });

    assert.deepEqual(
      calls.map((call) => call.name),
      [TOOL.name, THIRD_TOOL.name],
    );
    assert.deepEqual(
      requests.map((body) => body.previous_response_id || null),
      [null, "reconcile-sequence-1", "reconcile-sequence-2"],
    );
    assert.deepEqual(
      result.toolResults.map((entry) => entry.name),
      [TOOL.name, THIRD_TOOL.name],
    );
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
    const realtimeTool = { ...TOOL };
    delete realtimeTool.strict;
    assert.deepEqual(update.session.tools, [{ type: "function", ...realtimeTool }]);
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
      type: "response.created",
      response: { id: "rt-response" },
    });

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
    assert.equal(
      parseSent(transport.socket).filter((message) => message.type === "conversation.item.create")
        .length,
      0,
    );
    assert.equal(
      parseSent(transport.socket).filter((message) => message.type === "response.create").length,
      1,
    );

    transport.socket.message({
      type: "response.output_text.done",
      response_id: "rt-response",
      item_id: "rt-text-item",
      content_index: 0,
      text: "I recorded the corrected action.",
    });

    transport.socket.message({
      type: "response.done",
      response: {
        id: "rt-response",
        status: "completed",
        output: [
          completedItem,
          {
            id: "rt-text-item",
            type: "message",
            content: [{ type: "output_text", text: "I recorded the corrected action." }],
          },
        ],
        usage: { total_tokens: 42 },
      },
    });
    await flush();
    assert.equal(calls.length, 1);
    const sent = parseSent(transport.socket);
    const result = sent.find((message) => message.type === "conversation.item.create");
    assert.equal(result.item.call_id, "rt-call");
    assert.equal(sent.filter((message) => message.type === "response.create").length, 2);
    assert.equal(sent.at(-1).type, "response.create");
    assert.deepEqual(sent.at(-1).response.output_modalities, ["text"]);
    assert.ok(
      observed.events.some(
        (event) =>
          event.type === "model.text.completed" &&
          event.text === "I recorded the corrected action.",
      ),
    );
    assert.equal(
      observed.events.filter(
        (event) =>
          event.type === "model.text.completed" &&
          event.text === "I recorded the corrected action.",
      ).length,
      1,
    );
    assert.ok(observed.events.some((event) => event.type === "usage"));
    const stopped = await client.stop();
    assert.equal(stopped.drained, true);
    assert.equal(stopped.closeObserved, true);
  });

  it("buffers three tool outputs until response.done and requests one continuation", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const calls = [];
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey: "sk-realtime-inert",
      tools: [TOOL, SECOND_TOOL, THIRD_TOOL],
      websocketFactory: transport.websocketFactory,
      executeToolCall: async (call) => {
        calls.push(call);
        return {
          ok: true,
          result: { accepted: call.name },
          committedAt: call.receivedAt + 1,
          mutationApplied: true,
        };
      },
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;
    client.finishInput();
    transport.socket.message({
      type: "response.created",
      response: { id: "rt-three-call-response" },
    });

    const items = [
      {
        id: "rt-item-1",
        type: "function_call",
        status: "completed",
        call_id: "rt-call-1",
        name: TOOL.name,
        arguments: '{"id":"A-10","owner":"Noor","dueDate":"Thursday"}',
      },
      {
        id: "rt-item-2",
        type: "function_call",
        status: "completed",
        call_id: "rt-call-2",
        name: SECOND_TOOL.name,
        arguments: '{"query":"migration checklist"}',
      },
      {
        id: "rt-item-3",
        type: "function_call",
        status: "completed",
        call_id: "rt-call-3",
        name: THIRD_TOOL.name,
        arguments: '{"overview":"The team chose the migration path."}',
      },
    ];
    for (const item of items) {
      transport.socket.message({
        type: "response.output_item.done",
        response_id: "rt-three-call-response",
        item,
      });
    }
    await waitFor(() => calls.length === 3, "three ordered tool executions");
    assert.equal(
      parseSent(transport.socket).filter((message) => message.type === "conversation.item.create")
        .length,
      0,
    );
    assert.equal(
      parseSent(transport.socket).filter((message) => message.type === "response.create").length,
      1,
    );

    transport.socket.message({
      type: "response.done",
      response: {
        id: "rt-three-call-response",
        status: "completed",
        output: items,
      },
    });
    await waitFor(
      () =>
        parseSent(transport.socket).filter((message) => message.type === "conversation.item.create")
          .length === 3,
      "three buffered tool outputs",
    );
    const sent = parseSent(transport.socket);
    assert.deepEqual(
      sent
        .filter((message) => message.type === "conversation.item.create")
        .map((message) => message.item.call_id),
      ["rt-call-1", "rt-call-2", "rt-call-3"],
    );
    assert.equal(sent.filter((message) => message.type === "response.create").length, 2);
    assert.equal(sent.at(-1).type, "response.create");
    assert.equal(observed.events.filter((event) => event.type === "tool.result.sent").length, 3);
    assert.equal(
      observed.events
        .filter((event) => event.type === "tool.result.sent")
        .every(
          (event) =>
            event.continuationBatchSize === 3 &&
            event.previousResponseId === "rt-three-call-response",
        ),
      true,
    );
    await client.stop();
  });

  it("preserves identical completed text from distinct Realtime item identities", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey: "sk-realtime-inert",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor([]),
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;
    transport.socket.message({
      type: "response.created",
      response: { id: "rt-text-response" },
    });
    for (const itemId of ["rt-text-a", "rt-text-b"]) {
      transport.socket.message({
        type: "response.output_text.done",
        response_id: "rt-text-response",
        item_id: itemId,
        content_index: 0,
        text: "I can handle that.",
      });
    }
    transport.socket.message({
      type: "response.done",
      response: {
        id: "rt-text-response",
        output: [
          {
            id: "rt-text-a",
            type: "message",
            content: [{ type: "output_text", text: "I can handle that." }],
          },
          {
            id: "rt-text-b",
            type: "message",
            content: [{ type: "output_text", text: "I can handle that." }],
          },
        ],
      },
    });
    await flush();

    const completed = observed.events.filter((event) => event.type === "model.text.completed");
    assert.equal(completed.length, 2);
    assert.deepEqual(
      completed.map((event) => event.correlation.itemId),
      ["rt-text-a", "rt-text-b"],
    );
    await client.stop();
  });

  it("suppresses only response aggregates already emitted from matching text parts", async () => {
    const transport = fakeTransport();
    const observed = eventCollector();
    const client = await createActionClient({
      routeId: "openai-realtime-direct",
      apiKey: "sk-realtime-inert",
      tool: TOOL,
      websocketFactory: transport.websocketFactory,
      executeToolCall: validatingExecutor([]),
      onEvent: observed.onEvent,
    });
    transport.socket.open();
    transport.socket.message({ type: "session.updated", session: { id: "rt-session" } });
    await client.ready;
    transport.socket.message({
      type: "response.created",
      response: { id: "rt-aggregate-response" },
    });
    for (const [contentIndex, text] of [
      [0, "I created the workbook."],
      [1, "I also recorded the action."],
    ]) {
      transport.socket.message({
        type: "response.output_text.done",
        response_id: "rt-aggregate-response",
        item_id: "rt-aggregate-item",
        content_index: contentIndex,
        text,
      });
    }
    transport.socket.message({
      type: "response.done",
      response: {
        id: "rt-aggregate-response",
        output: [
          {
            id: "rt-aggregate-item",
            type: "message",
            content: [
              { type: "output_text", text: "I created the workbook." },
              { type: "output_text", text: "I also recorded the action." },
            ],
          },
        ],
      },
    });
    await flush();

    assert.deepEqual(
      observed.events
        .filter((event) => event.type === "model.text.completed")
        .map((event) => event.text),
      ["I created the workbook.", "I also recorded the action."],
    );
    await client.stop();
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
    const geminiParameters = structuredClone(TOOL.parameters);
    delete geminiParameters.additionalProperties;
    assert.deepEqual(setup.tools[0].functionDeclarations, [
      {
        name: TOOL.name,
        description: TOOL.description,
        parameters: geminiParameters,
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
    assert.equal("reasoning" in fetches[0].body, false);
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

  it("processes ordered tool calls from sequential continuation responses until terminal text", async () => {
    const fetches = [];
    const responses = [
      {
        id: "reasoner-sequence-1",
        output: [
          {
            type: "function_call",
            status: "completed",
            call_id: "sequence-call-1",
            name: TOOL.name,
            arguments: '{"id":"A-8","owner":"Noor","dueDate":"Thursday"}',
          },
        ],
      },
      {
        id: "reasoner-sequence-2",
        output: [
          {
            type: "function_call",
            status: "completed",
            call_id: "sequence-call-2",
            name: SECOND_TOOL.name,
            arguments: '{"query":"migration checklist"}',
          },
        ],
      },
      {
        id: "reasoner-sequence-3",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "I handled both requests in order." }],
          },
        ],
      },
    ];
    const calls = [];
    const result = await callResponsesForAction({
      routeId: "assemblyai-cascade",
      transcript: "UsefulNote, record the action and then find the checklist.",
      apiKey: "sk-responses-inert",
      tools: [TOOL, SECOND_TOOL],
      fetchFactory: async (_url, init) => {
        fetches.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => responses.shift() };
      },
      executeToolCall: async (call) => {
        calls.push(call);
        return {
          ok: true,
          result: { accepted: call.name },
          committedAt: call.receivedAt + 1,
          mutationApplied: true,
        };
      },
      now: clock(),
    });

    assert.deepEqual(
      calls.map((call) => call.name),
      [TOOL.name, SECOND_TOOL.name],
    );
    assert.deepEqual(
      fetches.map((body) => body.previous_response_id || null),
      [null, "reasoner-sequence-1", "reasoner-sequence-2"],
    );
    assert.equal(fetches[1].input[0].call_id, "sequence-call-1");
    assert.equal(fetches[2].input[0].call_id, "sequence-call-2");
    assert.deepEqual(
      result.toolResults.map((entry) => entry.name),
      [TOOL.name, SECOND_TOOL.name],
    );
    assert.equal(result.responseSteps, 3);
    assert.equal(result.modelText, "I handled both requests in order.");
  });

  it("fails visibly at the bounded continuation limit instead of looping forever", async () => {
    const observed = eventCollector();
    let fetchCount = 0;
    let callCount = 0;
    let limitError = null;
    await assert.rejects(
      () =>
        callResponsesForAction({
          routeId: "assemblyai-cascade",
          transcript: "UsefulNote, keep calling the same tool forever.",
          apiKey: "sk-responses-inert",
          tool: TOOL,
          maxResponseSteps: 1,
          fetchFactory: async () => {
            fetchCount += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                id: "reasoner-bounded-1",
                output: [
                  {
                    type: "function_call",
                    status: "completed",
                    call_id: "bounded-call-1",
                    name: TOOL.name,
                    arguments: '{"id":"A-9","owner":"Noor","dueDate":"Thursday"}',
                  },
                ],
              }),
            };
          },
          executeToolCall: async (call) => {
            callCount += 1;
            return {
              ok: true,
              result: { accepted: call.name },
              committedAt: call.receivedAt + 1,
              mutationApplied: true,
            };
          },
          onEvent: observed.onEvent,
        }),
      (error) => {
        limitError = error;
        assert.equal(error instanceof ResponsesContinuationLimitError, true);
        assert.equal(error.code, "responses_continuation_limit");
        assert.equal(error.responseSteps, 1);
        assert.equal(error.toolResults.length, 1);
        assert.equal(error.toolResults[0].name, TOOL.name);
        assert.match(error.message, /exceeded 1 bounded response steps/);
        return true;
      },
    );
    assert.equal(limitError.toolResults[0].execution.mutationApplied, true);
    assert.equal(fetchCount, 1);
    assert.equal(callCount, 1);
    assert.ok(
      observed.events.some(
        (event) => event.type === "error" && event.error.code === "responses_continuation_limit",
      ),
    );
    assert.equal(
      observed.events.some((event) => event.type === "tool.result.sent"),
      false,
      "a final-step execution must not claim its output was returned without a continuation POST",
    );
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
