import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";

const OPENAI_LIVE_URL = "wss://api.openai.com/v1/live/sessions";
const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1";
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const MAX_SOCKET_TEXT = 2 * 1024 * 1024;
const MAX_ERROR_TEXT = 512;
const DEFAULT_STOP_TIMEOUT_MS = 1500;

const DEFAULT_LIVE_INSTRUCTIONS =
  "Listen to the meeting. Delegate only when the speakers request an action or when a clarification is required. Do not invent actions.";
const DEFAULT_ACTION_INSTRUCTIONS =
  "Decide whether the final meeting transcript requires the provided tool. Honor corrections and negations. Never repeat an already completed action.";

function freezeSpec(spec) {
  return Object.freeze({ ...spec });
}

/**
 * Exact candidates approved for the UN-007 comparison. Credential paths are
 * metadata only: this module never reads a credential or puts one in a URL.
 */
export const ACTION_ROUTE_SPECS = Object.freeze({
  "openai-live-delegated": freezeSpec({
    id: "openai-live-delegated",
    provider: "openai",
    kind: "direct-live-audio",
    frontendModel: "gpt-live-1",
    backendModel: "gpt-5.5",
    inputFormat: "pcm_s16le",
    inputSampleRate: 24000,
    outputMode: "audio-discarded",
    functionMode: "responses-delegation",
    toolChoice: "auto",
    parallelToolCalls: false,
    websocketUrl: OPENAI_LIVE_URL,
    credentialPath: "secrets/openai_api_key/api_key.txt",
  }),
  "openai-realtime-direct": freezeSpec({
    id: "openai-realtime-direct",
    provider: "openai",
    kind: "direct-live-audio",
    model: "gpt-realtime-2.1",
    transcriptModel: "gpt-realtime-whisper",
    inputFormat: "pcm_s16le",
    inputSampleRate: 24000,
    outputModalities: Object.freeze(["text"]),
    functionMode: "direct",
    toolChoice: "auto",
    websocketUrl: OPENAI_REALTIME_URL,
    credentialPath: "secrets/openai_api_key/api_key.txt",
  }),
  "openai-live-transcribe-cascade": freezeSpec({
    id: "openai-live-transcribe-cascade",
    provider: "openai",
    kind: "transcript-cascade",
    perceptionModel: "gpt-live-transcribe",
    backendModel: "gpt-5.5",
    sttAdapterPath: "extension/src/stt/openai.js",
    sttClient: "existing-adapter",
    credentialPath: "secrets/openai_api_key/api_key.txt",
  }),
  "openai-whisper-cascade": freezeSpec({
    id: "openai-whisper-cascade",
    provider: "openai",
    kind: "transcript-cascade",
    perceptionModel: "gpt-realtime-whisper",
    backendModel: "gpt-5.5",
    sttAdapterPath: null,
    sttClient: "injected-final-transcript-source",
    credentialPath: "secrets/openai_api_key/api_key.txt",
  }),
  "assemblyai-cascade": freezeSpec({
    id: "assemblyai-cascade",
    provider: "assemblyai",
    kind: "transcript-cascade",
    perceptionModel: "universal-3-5-pro",
    backendModel: "gpt-5.5",
    sttAdapterPath: "extension/src/stt/assemblyai.js",
    sttClient: "existing-adapter",
    credentialPath: "secrets/assembly_ai_api_key/api_key.txt",
    reasonerCredentialPath: "secrets/openai_api_key/api_key.txt",
  }),
  "gemini-live-direct": freezeSpec({
    id: "gemini-live-direct",
    provider: "gemini",
    kind: "direct-live-audio",
    model: "gemini-3.1-flash-live-preview",
    inputFormat: "pcm_s16le",
    inputSampleRate: 16000,
    outputMode: "audio-discarded",
    functionMode: "synchronous",
    websocketUrl: GEMINI_LIVE_URL,
    credentialPath: "secrets/gemini_api_key/api_key.txt",
  }),
});

export const ROUTE_SPECS = ACTION_ROUTE_SPECS;

const CALLBACK_NAMES = Object.freeze({
  "session.ready": "onSessionReady",
  "input.transcript": "onInputTranscript",
  "delegation.received": "onDelegationReceived",
  "reasoner.requested": "onReasonerRequested",
  "tool.call.completed": "onCompletedToolCall",
  "tool.result.sent": "onToolResultSent",
  usage: "onUsage",
  error: "onError",
  close: "onClose",
  "model.text.delta": "onModelText",
  "model.text.completed": "onModelText",
  "model.output_transcript": "onModelOutputTranscript",
});

function fail(message) {
  throw new Error(message);
}

function requireFunction(value, label) {
  if (typeof value !== "function") fail(`${label} must be a function`);
  return value;
}

function requireRoute(routeId, kind = null) {
  const route = ACTION_ROUTE_SPECS[routeId];
  if (!route) fail(`Unknown action route: ${routeId}`);
  if (kind && route.kind !== kind) fail(`${routeId} is not a ${kind} route`);
  return route;
}

function requireTool(tool) {
  if (!tool || typeof tool !== "object") fail("One function tool is required");
  if (typeof tool.name !== "string" || !tool.name.trim()) fail("Tool name is required");
  if (!tool.parameters || typeof tool.parameters !== "object") {
    fail("Tool JSON schema is required");
  }
  return tool;
}

function openAiTool(tool) {
  const value = requireTool(tool);
  const normalized = {
    type: "function",
    name: value.name,
    description: typeof value.description === "string" ? value.description : "",
    parameters: value.parameters,
  };
  if (typeof value.strict === "boolean") normalized.strict = value.strict;
  return normalized;
}

function geminiTool(tool) {
  const value = requireTool(tool);
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : "",
    parameters: value.parameters,
  };
}

function defaultClock() {
  return performance.now();
}

function createEmitter(routeId, options) {
  const now = options.now || defaultClock;
  requireFunction(now, "now");
  let lastTimestamp = Number.NEGATIVE_INFINITY;

  function timestamp() {
    const value = Number(now());
    if (!Number.isFinite(value)) fail("Monotonic clock returned a non-finite timestamp");
    lastTimestamp = Math.max(lastTimestamp, value);
    return lastTimestamp;
  }

  function emit(type, detail = {}) {
    const event = Object.freeze({ type, routeId, at: timestamp(), ...detail });
    if (typeof options.onEvent === "function") options.onEvent(event);
    const callbackName = CALLBACK_NAMES[type];
    const callback = callbackName && (options.callbacks?.[callbackName] || options[callbackName]);
    if (typeof callback === "function") callback(event);
    return event;
  }

  return { emit, timestamp };
}

function boundedString(value, fallback = "") {
  return typeof value === "string" ? value.slice(0, MAX_ERROR_TEXT) : fallback;
}

function redact(value, secrets = []) {
  let text = boundedString(value, "provider_error");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .slice(0, MAX_ERROR_TEXT);
}

function errorDetail(error, secrets = [], fallback = "provider_error") {
  const source =
    error instanceof Error || typeof error?.message === "string"
      ? error.message
      : typeof error === "string"
        ? error
        : fallback;
  return {
    code: boundedString(error?.code, fallback),
    message: redact(source || fallback, secrets),
  };
}

function correlationFrom(source = {}, overrides = {}) {
  const response = source.response && typeof source.response === "object" ? source.response : {};
  const session = source.session && typeof source.session === "object" ? source.session : {};
  const values = {
    sessionId: session.id || source.session_id || null,
    delegationId: source.delegation_id || source.delegation?.id || null,
    responseId: response.id || source.response_id || null,
    callId: source.call_id || source.id || null,
    itemId: source.item_id || source.item?.id || null,
    providerEventId: source.event_id || null,
    ...overrides,
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null));
}

function base64Bytes(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString("base64");
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  }
  if (Buffer.isBuffer(value)) return value.toString("base64");
  fail("Audio must be an ArrayBuffer or byte view");
}

function base64ByteLength(value) {
  if (typeof value !== "string" || !value) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

function socketPayload(args) {
  const first = args[0];
  if (first && typeof first === "object" && "data" in first) return first.data;
  return first;
}

function payloadText(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString("utf8");
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  }
  return null;
}

function addSocketListener(socket, type, listener) {
  if (typeof socket.addEventListener === "function") {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }
  if (typeof socket.on === "function") {
    socket.on(type, listener);
    return () => {
      if (typeof socket.off === "function") socket.off(type, listener);
      else socket.removeListener?.(type, listener);
    };
  }
  const property = `on${type}`;
  const previous = socket[property];
  socket[property] = listener;
  return () => {
    if (socket[property] === listener) socket[property] = previous || null;
  };
}

function createJsonDecoder(onValue, onMalformed) {
  let buffer = "";

  function consume() {
    let cursor = 0;
    while (cursor < buffer.length && /\s/.test(buffer[cursor])) cursor++;
    if (cursor) buffer = buffer.slice(cursor);
    if (!buffer) return;
    if (buffer[0] !== "{") {
      onMalformed("provider_message_not_json_object");
      buffer = "";
      return;
    }

    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < buffer.length; index++) {
      const char = buffer[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}") depth--;

      if (depth < 0) {
        onMalformed("provider_message_malformed_json");
        buffer = "";
        return;
      }
      if (depth === 0) {
        const candidate = buffer.slice(0, index + 1);
        buffer = buffer.slice(index + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            onMalformed("provider_message_not_json_object");
          } else {
            onValue(parsed);
          }
        } catch {
          onMalformed("provider_message_malformed_json");
        }
        consume();
        return;
      }
    }

    if (buffer.length > MAX_SOCKET_TEXT) {
      onMalformed("provider_message_too_large");
      buffer = "";
    }
  }

  return {
    push(value) {
      if (
        value &&
        typeof value === "object" &&
        !Buffer.isBuffer(value) &&
        !(value instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(value)
      ) {
        onValue(value);
        return;
      }
      const text = payloadText(value);
      if (text === null) {
        onMalformed("provider_message_unsupported_type");
        return;
      }
      buffer += text;
      consume();
    },
  };
}

function normalizeExecutionResult(value, receivedAt, secrets = []) {
  if (!value || typeof value !== "object") {
    return {
      ok: false,
      result: null,
      committedAt: null,
      mutationApplied: false,
      error: "invalid_tool_executor_result",
      receivedAt,
    };
  }
  return {
    ok: value.ok === true,
    result: value.result ?? null,
    committedAt: Number.isFinite(value.committedAt) ? value.committedAt : null,
    mutationApplied: value.mutationApplied === true,
    ...(value.error ? { error: redact(value.error, secrets) } : {}),
    receivedAt,
  };
}

function toolResultOutput(execution) {
  return JSON.stringify({
    ok: execution.ok,
    result: execution.result,
    committedAt: execution.committedAt,
    mutationApplied: execution.mutationApplied,
    ...(execution.error ? { error: execution.error } : {}),
  });
}

function safeEventId(prefix, value) {
  const suffix = String(value || "unknown")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(-80);
  return `${prefix}_${suffix}`;
}

function createToolCoordinator({ routeId, executeToolCall, emitter, secrets }) {
  requireFunction(executeToolCall, "executeToolCall");
  const handled = new Set();
  const pending = new Set();

  function track(promise) {
    pending.add(promise);
    promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  }

  async function execute(call, correlation = {}) {
    const callId = typeof call?.callId === "string" ? call.callId : "";
    const name = typeof call?.name === "string" ? call.name : "";
    const serializedArguments =
      typeof call?.arguments === "string"
        ? call.arguments
        : call && "arguments" in call
          ? JSON.stringify(call.arguments)
          : "";
    const argumentString = typeof serializedArguments === "string" ? serializedArguments : "";

    if (!callId) {
      emitter.emit("error", {
        error: { code: "invalid_tool_call", message: "Completed tool call is missing call ID" },
        correlation,
      });
      return null;
    }
    if (handled.has(callId)) {
      emitter.emit("tool.call.duplicate", {
        name,
        correlation: { ...correlation, callId },
      });
      return null;
    }
    handled.add(callId);
    const completed = emitter.emit("tool.call.completed", {
      name,
      arguments: argumentString,
      correlation: { ...correlation, callId },
    });

    let rawResult;
    try {
      rawResult = await executeToolCall({
        routeId,
        callId,
        name,
        arguments: argumentString,
        receivedAt: completed.at,
      });
    } catch (error) {
      rawResult = {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: errorDetail(error, secrets, "tool_executor_failed").message,
      };
    }
    return {
      callId,
      name,
      execution: normalizeExecutionResult(rawResult, completed.at, secrets),
      correlation: { ...correlation, callId },
    };
  }

  return {
    execute(call, correlation) {
      return track(execute(call, correlation));
    },
    emitSent(completed, detail = {}) {
      return emitter.emit("tool.result.sent", {
        name: completed.name,
        execution: completed.execution,
        correlation: completed.correlation,
        ...detail,
      });
    },
    pending,
  };
}

function waitWithTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return promise.then((value) => ({ value }));
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) resolve({ timedOut: true });
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ value, timedOut: false });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ error, timedOut: false });
      },
    );
  });
}

async function drainPending(pending, timeoutMs) {
  const started = performance.now();
  while (pending.size) {
    const elapsed = performance.now() - started;
    const remaining = Math.max(0, timeoutMs - elapsed);
    const outcome = await waitWithTimeout(Promise.allSettled([...pending]), remaining);
    if (outcome.timedOut) return false;
  }
  return true;
}

function modelTextFromResponse(response) {
  const parts = [];
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (item?.type !== "message") continue;
    for (const content of Array.isArray(item.content) ? item.content : []) {
      if (content?.type === "output_text" && typeof content.text === "string") {
        parts.push(content.text);
      }
    }
  }
  return parts.join("\n").trim();
}

function callsFromResponse(response) {
  return (Array.isArray(response?.output) ? response.output : [])
    .filter(
      (item) =>
        item?.type === "function_call" &&
        (!item.status || item.status === "completed") &&
        typeof item.call_id === "string",
    )
    .map((item) => ({
      callId: item.call_id,
      name: item.name,
      arguments: item.arguments,
      itemId: item.id || null,
    }));
}

function responseUsage(response) {
  return response?.usage && typeof response.usage === "object" ? response.usage : null;
}

function websocketHeaders(route, apiKey) {
  if (route.provider === "openai") return { Authorization: `Bearer ${apiKey}` };
  return {};
}

function websocketUrl(route, apiKey) {
  if (route.provider !== "gemini") return route.websocketUrl;
  const url = new URL(route.websocketUrl);
  // Gemini's raw Live WebSocket contract authenticates API keys through the
  // query string. This URL exists only inside the trusted sidecar connection
  // setup and is scrubbed from every error/evidence path.
  url.searchParams.set("key", apiKey);
  return url.href;
}

function socketIsOpen(socket) {
  return socket.readyState === undefined || socket.readyState === 1;
}

function buildLiveStart(tool, options) {
  return {
    type: "session.start",
    event_id: "usefulnote_live_start",
    session: {
      model: "gpt-live-1",
      instructions: options.instructions || DEFAULT_LIVE_INSTRUCTIONS,
      audio: {
        format: { type: "audio/pcm", rate: 24000 },
        output: { voice: options.voice || "marin" },
      },
      delegation: {
        type: "responses",
        responses: {
          model: "gpt-5.5",
          instructions: options.backendInstructions || DEFAULT_ACTION_INSTRUCTIONS,
          tools: [openAiTool(tool)],
          tool_choice: "auto",
          parallel_tool_calls: false,
        },
      },
    },
  };
}

function buildRealtimeUpdate(tool, options) {
  return {
    type: "session.update",
    event_id: "usefulnote_realtime_update",
    session: {
      type: "realtime",
      model: "gpt-realtime-2.1",
      output_modalities: ["text"],
      instructions: options.instructions || DEFAULT_ACTION_INSTRUCTIONS,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: "gpt-realtime-whisper" },
          turn_detection: null,
        },
      },
      tools: [openAiTool(tool)],
      tool_choice: "auto",
    },
  };
}

function buildGeminiSetup(tool, options) {
  return {
    setup: {
      model: "models/gemini-3.1-flash-live-preview",
      generationConfig: { responseModalities: ["AUDIO"] },
      systemInstruction: {
        parts: [{ text: options.instructions || DEFAULT_ACTION_INSTRUCTIONS }],
      },
      tools: [{ functionDeclarations: [geminiTool(tool)] }],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

export { buildGeminiSetup, buildLiveStart, buildRealtimeUpdate };

function createSocketProcessor({ route, socket, executeToolCall, emitter, secrets }) {
  let sessionId = null;
  let protocolClosedResolve;
  const protocolClosed = new Promise((resolve) => {
    protocolClosedResolve = resolve;
  });
  const coordinator = createToolCoordinator({
    routeId: route.id,
    executeToolCall,
    emitter,
    secrets,
  });

  function send(payload) {
    if (!socketIsOpen(socket)) fail("Provider socket is not open");
    socket.send(JSON.stringify(payload));
  }

  function emitUsage(usage, correlation = {}) {
    if (usage && typeof usage === "object") emitter.emit("usage", { usage, correlation });
  }

  async function sendOpenAiLiveResult(completed) {
    send({
      type: "response.item.create",
      event_id: safeEventId("usefulnote_tool_result", completed.callId),
      item: {
        type: "function_call_output",
        call_id: completed.callId,
        output: toolResultOutput(completed.execution),
      },
    });
    send({
      type: "response.create",
      event_id: safeEventId("usefulnote_continue", completed.callId),
    });
    coordinator.emitSent(completed, { continuationRequested: true });
  }

  async function sendRealtimeResult(completed) {
    send({
      type: "conversation.item.create",
      event_id: safeEventId("usefulnote_tool_result", completed.callId),
      item: {
        type: "function_call_output",
        call_id: completed.callId,
        output: toolResultOutput(completed.execution),
      },
    });
    send({ type: "response.create", response: { output_modalities: ["text"] } });
    coordinator.emitSent(completed, { continuationRequested: true });
  }

  async function processLive(message) {
    if (message.type === "session.started") {
      sessionId = message.session?.id || null;
      return { ready: true, sessionId };
    }
    if (message.type === "session.input_transcript.delta") {
      emitter.emit("input.transcript", {
        text: typeof message.delta === "string" ? message.delta : "",
        isFinal: false,
        startMs: Number.isFinite(message.start_ms) ? message.start_ms : null,
        endMs: Number.isFinite(message.end_ms) ? message.end_ms : null,
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "session.output_transcript.delta") {
      emitter.emit("model.output_transcript", {
        text: typeof message.delta === "string" ? message.delta : "",
        isFinal: false,
        startMs: Number.isFinite(message.start_ms) ? message.start_ms : null,
        endMs: Number.isFinite(message.end_ms) ? message.end_ms : null,
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "session.output_audio.delta") {
      emitter.emit("output.audio.dropped", {
        byteLength: base64ByteLength(message.delta),
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "session.delegation.created") {
      emitter.emit("delegation.received", {
        target: message.delegation?.target || message.target || null,
        offsetMs: Number.isFinite(message.offset_ms) ? message.offset_ms : null,
        correlation: correlationFrom(message, {
          sessionId,
          responseId: message.response_id || null,
        }),
      });
      return null;
    }
    if (message.type === "response.event" && message.event && typeof message.event === "object") {
      const nested = message.event;
      const correlation = correlationFrom(message, {
        sessionId,
        responseId: nested.response?.id || nested.response_id || message.response_id || null,
        itemId: nested.item?.id || nested.item_id || null,
      });
      if (nested.type === "response.created") {
        emitter.emit("reasoner.requested", { correlation });
      } else if (
        nested.type === "response.output_item.done" &&
        nested.item?.type === "function_call"
      ) {
        const completed = await coordinator.execute(
          {
            callId: nested.item.call_id,
            name: nested.item.name,
            arguments: nested.item.arguments,
          },
          correlation,
        );
        if (completed) await sendOpenAiLiveResult(completed);
      } else if (nested.type === "response.output_text.delta") {
        emitter.emit("model.text.delta", { text: nested.delta || "", correlation });
      } else if (nested.type === "response.output_text.done") {
        emitter.emit("model.text.completed", { text: nested.text || "", correlation });
      }
      emitUsage(nested.response?.usage || nested.usage, correlation);
      return null;
    }
    if (message.type === "session.closed") {
      emitUsage(message.usage, correlationFrom(message, { sessionId }));
      protocolClosedResolve({ usage: message.usage || null });
      return { protocolClosed: true };
    }
    if (message.type === "session.usage.updated") {
      emitUsage(message.usage, correlationFrom(message, { sessionId }));
      return null;
    }
    if (message.type === "error") {
      emitter.emit("error", {
        error: errorDetail(message.error || message, secrets, "provider_error"),
        correlation: correlationFrom(message, { sessionId }),
      });
    }
    return null;
  }

  async function processRealtimeCall(item, message, responseId = null) {
    if (item?.type !== "function_call" || (item.status && item.status !== "completed")) return;
    const correlation = correlationFrom(message, {
      sessionId,
      responseId,
      itemId: item.id || message.item_id || null,
    });
    const completed = await coordinator.execute(
      { callId: item.call_id, name: item.name, arguments: item.arguments },
      correlation,
    );
    if (completed) await sendRealtimeResult(completed);
  }

  async function processRealtime(message) {
    if (message.type === "session.created") {
      sessionId = message.session?.id || null;
      return null;
    }
    if (message.type === "session.updated") {
      sessionId ||= message.session?.id || null;
      return { ready: true, sessionId };
    }
    if (
      message.type === "conversation.item.input_audio_transcription.delta" ||
      message.type === "conversation.item.input_audio_transcription.completed"
    ) {
      emitter.emit("input.transcript", {
        text: typeof message.delta === "string" ? message.delta : message.transcript || "",
        isFinal: message.type.endsWith(".completed"),
        startMs: Number.isFinite(message.start_ms) ? message.start_ms : null,
        endMs: Number.isFinite(message.end_ms) ? message.end_ms : null,
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "response.created") {
      emitter.emit("reasoner.started", {
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "response.output_item.done") {
      await processRealtimeCall(message.item, message, message.response_id || null);
      return null;
    }
    if (message.type === "response.done") {
      const responseId = message.response?.id || null;
      for (const item of Array.isArray(message.response?.output) ? message.response.output : []) {
        await processRealtimeCall(item, message, responseId);
      }
      const text = modelTextFromResponse(message.response);
      if (text) {
        emitter.emit("model.text.completed", {
          text,
          correlation: correlationFrom(message, { sessionId, responseId }),
        });
      }
      emitUsage(message.response?.usage, correlationFrom(message, { sessionId, responseId }));
      return null;
    }
    if (message.type === "response.output_text.delta") {
      emitter.emit("model.text.delta", {
        text: message.delta || "",
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "response.output_text.done") {
      emitter.emit("model.text.completed", {
        text: message.text || "",
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "response.output_audio.delta") {
      emitter.emit("output.audio.dropped", {
        byteLength: base64ByteLength(message.delta),
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "rate_limits.updated") {
      emitter.emit("usage", {
        usage: { rateLimits: message.rate_limits || [] },
        correlation: correlationFrom(message, { sessionId }),
      });
      return null;
    }
    if (message.type === "error") {
      emitter.emit("error", {
        error: errorDetail(message.error || message, secrets, "provider_error"),
        correlation: correlationFrom(message, { sessionId }),
      });
    }
    // `response.function_call_arguments.*` is intentionally observation-only.
    // Execution happens only from completed function items above.
    return null;
  }

  function geminiAudioParts(message) {
    const parts = Array.isArray(message.serverContent?.modelTurn?.parts)
      ? message.serverContent.modelTurn.parts
      : [];
    const values = [];
    if (typeof message.data === "string") values.push(message.data);
    for (const part of parts) {
      if (typeof part?.inlineData?.data === "string") values.push(part.inlineData.data);
    }
    return values;
  }

  async function processGemini(message) {
    if (message.setupComplete) return { ready: true, sessionId: null };
    const content = message.serverContent;
    if (content?.interimInputTranscription || content?.inputTranscription) {
      const transcript = content.interimInputTranscription || content.inputTranscription;
      emitter.emit("input.transcript", {
        text: transcript.text || "",
        languageCode: transcript.languageCode || null,
        isFinal: Boolean(content.inputTranscription),
        startMs: null,
        endMs: null,
        correlation: {},
      });
    }
    if (content?.outputTranscription) {
      emitter.emit("model.output_transcript", {
        text: content.outputTranscription.text || "",
        languageCode: content.outputTranscription.languageCode || null,
        isFinal: Boolean(content.turnComplete),
        correlation: {},
      });
    }
    for (const part of Array.isArray(content?.modelTurn?.parts) ? content.modelTurn.parts : []) {
      if (typeof part?.text === "string" && part.text) {
        emitter.emit(content.turnComplete ? "model.text.completed" : "model.text.delta", {
          text: part.text,
          correlation: {},
        });
      }
    }
    for (const audio of geminiAudioParts(message)) {
      emitter.emit("output.audio.dropped", {
        byteLength: base64ByteLength(audio),
        correlation: {},
      });
    }
    if (message.toolCall?.functionCalls?.length) {
      const results = [];
      for (const call of message.toolCall.functionCalls) {
        const completed = await coordinator.execute(
          {
            callId: call.id,
            name: call.name,
            arguments: call.args,
          },
          { callId: call.id },
        );
        if (completed) results.push(completed);
      }
      if (results.length) {
        send({
          toolResponse: {
            functionResponses: results.map((completed) => ({
              id: completed.callId,
              name: completed.name,
              response: JSON.parse(toolResultOutput(completed.execution)),
            })),
          },
        });
        for (const completed of results) coordinator.emitSent(completed);
      }
    }
    if (message.toolCallCancellation?.ids) {
      for (const callId of message.toolCallCancellation.ids) {
        emitter.emit("tool.call.cancelled", { correlation: { callId } });
      }
    }
    emitUsage(message.usageMetadata, {});
    return null;
  }

  return {
    coordinator,
    protocolClosed,
    send,
    process:
      route.id === "openai-live-delegated"
        ? processLive
        : route.id === "openai-realtime-direct"
          ? processRealtime
          : processGemini,
  };
}

async function createSocketClient(routeId, options) {
  const route = requireRoute(routeId, "direct-live-audio");
  const tool = requireTool(options.tool);
  const websocketFactory = requireFunction(options.websocketFactory, "websocketFactory");
  const executeToolCall = requireFunction(options.executeToolCall, "executeToolCall");
  if (typeof options.apiKey !== "string" || !options.apiKey) fail("API key is required");
  const secrets = [options.apiKey];
  const emitter = createEmitter(routeId, options);
  let socket;
  try {
    socket = await websocketFactory({
      routeId,
      provider: route.provider,
      url: websocketUrl(route, options.apiKey),
      headers: websocketHeaders(route, options.apiKey),
    });
  } catch (error) {
    fail(errorDetail(error, secrets, "websocket_setup_failed").message);
  }
  if (!socket || typeof socket.send !== "function") fail("websocketFactory returned no socket");

  let readyResolve;
  let readyReject;
  let readySettled = false;
  let readySucceeded = false;
  let closing = false;
  let closed = false;
  let inputFinished = false;
  let closeObserved = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let physicalCloseResolve;
  const physicalClose = new Promise((resolve) => {
    physicalCloseResolve = resolve;
  });

  const processor = createSocketProcessor({
    route,
    socket,
    executeToolCall,
    emitter,
    secrets,
  });
  const removers = [];

  function rejectReady(error) {
    if (readySettled) return;
    readySettled = true;
    readyReject(error);
  }

  function resolveReady(detail) {
    if (readySettled) return;
    readySettled = true;
    readySucceeded = true;
    const event = emitter.emit("session.ready", {
      provider: route.provider,
      model: route.frontendModel || route.model,
      correlation: detail?.sessionId ? { sessionId: detail.sessionId } : {},
    });
    readyResolve(event);
  }

  function reportError(error, fallback = "provider_error") {
    const detail = errorDetail(error, secrets, fallback);
    emitter.emit("error", { error: detail, correlation: {} });
    return detail;
  }

  function onOpen() {
    try {
      const startMessage =
        routeId === "openai-live-delegated"
          ? buildLiveStart(tool, options)
          : routeId === "openai-realtime-direct"
            ? buildRealtimeUpdate(tool, options)
            : buildGeminiSetup(tool, options);
      processor.send(startMessage);
    } catch (error) {
      const detail = reportError(error, "session_start_failed");
      rejectReady(new Error(detail.message));
    }
  }

  const decoder = createJsonDecoder(
    (message) => {
      const task = Promise.resolve(processor.process(message))
        .then((result) => {
          if (result?.ready) resolveReady(result);
        })
        .catch((error) => reportError(error, "provider_event_failed"));
      processor.coordinator.pending.add(task);
      task.finally(() => processor.coordinator.pending.delete(task));
    },
    (code) => reportError({ code, message: code }, code),
  );

  function onMessage(...args) {
    decoder.push(socketPayload(args));
  }

  function onError(error) {
    const detail = reportError(error, "websocket_error");
    rejectReady(new Error(detail.message));
  }

  function onClose(...args) {
    if (closeObserved) return;
    closeObserved = true;
    closed = true;
    const value = args[0] && typeof args[0] === "object" ? args[0] : null;
    const code = Number.isInteger(value?.code)
      ? value.code
      : Number.isInteger(args[0])
        ? args[0]
        : null;
    const rawReason = value?.reason ?? payloadText(args[1]) ?? args[1] ?? "";
    const reason = redact(String(rawReason), secrets);
    emitter.emit("close", { code, reason, intentional: closing });
    rejectReady(new Error("Provider socket closed before session readiness"));
    physicalCloseResolve({ code, reason });
    for (const remove of removers.splice(0)) remove();
  }

  removers.push(addSocketListener(socket, "open", onOpen));
  removers.push(addSocketListener(socket, "message", onMessage));
  removers.push(addSocketListener(socket, "error", onError));
  removers.push(addSocketListener(socket, "close", onClose));
  if (socket.readyState === 1) Promise.resolve().then(onOpen);

  function sendAudio(bytes) {
    if (!readySucceeded || closing || closed) fail("Action client is not accepting audio");
    const encoded = base64Bytes(bytes);
    if (routeId === "openai-live-delegated") {
      processor.send({ type: "session.input_audio.append", audio: encoded });
    } else if (routeId === "openai-realtime-direct") {
      processor.send({ type: "input_audio_buffer.append", audio: encoded });
    } else {
      processor.send({
        realtimeInput: {
          audio: { data: encoded, mimeType: "audio/pcm;rate=16000" },
        },
      });
    }
  }

  function finishInput() {
    if (inputFinished || closing || closed) return false;
    if (!readySucceeded) fail("Action client is not ready");
    inputFinished = true;
    if (routeId === "openai-realtime-direct") {
      processor.send({ type: "input_audio_buffer.commit" });
      processor.send({ type: "response.create", response: { output_modalities: ["text"] } });
      emitter.emit("reasoner.requested", { correlation: { requestId: "finish-input" } });
    } else if (routeId === "gemini-live-direct") {
      processor.send({ realtimeInput: { audioStreamEnd: true } });
      emitter.emit("reasoner.requested", { correlation: { requestId: "finish-input" } });
    }
    return true;
  }

  async function waitForIdle({ timeoutMs = DEFAULT_STOP_TIMEOUT_MS } = {}) {
    const drained = await drainPending(processor.coordinator.pending, timeoutMs);
    return { drained, timedOut: !drained };
  }

  async function stop({ timeoutMs = DEFAULT_STOP_TIMEOUT_MS } = {}) {
    if (closed) return { drained: true, timedOut: false, closeObserved: true };
    closing = true;
    const drained = await drainPending(processor.coordinator.pending, timeoutMs);
    let protocolFinalized = routeId !== "openai-live-delegated";
    let timedOut = !drained;

    if (routeId === "openai-live-delegated" && socketIsOpen(socket)) {
      try {
        processor.send({ type: "session.close" });
        const outcome = await waitWithTimeout(processor.protocolClosed, timeoutMs);
        protocolFinalized = !outcome.timedOut;
        timedOut ||= outcome.timedOut;
      } catch (error) {
        reportError(error, "session_close_failed");
        timedOut = true;
      }
    }
    if (!closed) socket.close?.();
    if (!closeObserved) {
      const outcome = await waitWithTimeout(physicalClose, Math.min(timeoutMs, 100));
      timedOut ||= outcome.timedOut;
    }
    return { drained, protocolFinalized, timedOut, closeObserved };
  }

  function abort() {
    if (closed) return;
    closing = true;
    socket.close?.();
  }

  return Object.freeze({
    routeId,
    metadata: route,
    ready,
    sendAudio,
    finishInput,
    waitForIdle,
    stop,
    abort,
    get closed() {
      return closed;
    },
  });
}

export function buildResponsesRequest({
  transcript,
  tool,
  instructions,
  previousResponseId,
  outputs,
}) {
  const request = {
    model: "gpt-5.5",
    instructions: instructions || DEFAULT_ACTION_INSTRUCTIONS,
    tools: [openAiTool(tool)],
    tool_choice: "auto",
    parallel_tool_calls: false,
  };
  if (previousResponseId) {
    request.previous_response_id = previousResponseId;
    request.input = outputs;
  } else {
    request.input = [
      {
        role: "user",
        content: [{ type: "input_text", text: transcript }],
      },
    ];
  }
  return request;
}

async function fetchResponses({ fetchFactory, apiKey, body, secrets }) {
  const response = await fetchFactory(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response?.ok) {
    const status = Number.isInteger(response?.status) ? response.status : 0;
    fail(`OpenAI Responses request failed (${status})`);
  }
  try {
    return await response.json();
  } catch (error) {
    fail(errorDetail(error, secrets, "responses_invalid_json").message);
  }
}

/**
 * Run one final transcript through the common gpt-5.5 Responses reasoner.
 * `fetchFactory` has the standard `(url, init) => Promise<Response>` shape.
 */
export async function callResponsesForAction(options) {
  const route = requireRoute(options.routeId, "transcript-cascade");
  const tool = requireTool(options.tool);
  const fetchFactory = requireFunction(options.fetchFactory, "fetchFactory");
  const executeToolCall = requireFunction(options.executeToolCall, "executeToolCall");
  if (typeof options.apiKey !== "string" || !options.apiKey) fail("OpenAI API key is required");
  if (typeof options.transcript !== "string" || !options.transcript.trim()) {
    fail("Final transcript is required");
  }
  const secrets = [options.apiKey];
  const emitter = options.emitter || createEmitter(route.id, options);
  const coordinator = createToolCoordinator({
    routeId: route.id,
    executeToolCall,
    emitter,
    secrets,
  });
  const requestId = options.correlationId || `cascade-${Math.round(emitter.timestamp())}`;
  emitter.emit("reasoner.requested", { correlation: { requestId } });

  let first;
  try {
    first = await fetchResponses({
      fetchFactory,
      apiKey: options.apiKey,
      body: buildResponsesRequest({
        transcript: options.transcript,
        tool,
        instructions: options.instructions,
      }),
      secrets,
    });
  } catch (error) {
    const detail = errorDetail(error, secrets, "responses_request_failed");
    emitter.emit("error", { error: detail, correlation: { requestId } });
    throw new Error(detail.message);
  }

  const responseId = typeof first?.id === "string" ? first.id : null;
  const baseCorrelation = { requestId, ...(responseId ? { responseId } : {}) };
  if (responseUsage(first))
    emitter.emit("usage", { usage: first.usage, correlation: baseCorrelation });
  const firstText = modelTextFromResponse(first);
  if (firstText) {
    emitter.emit("model.text.completed", { text: firstText, correlation: baseCorrelation });
  }

  const completed = [];
  for (const call of callsFromResponse(first)) {
    const result = await coordinator.execute(call, {
      ...baseCorrelation,
      itemId: call.itemId || undefined,
    });
    if (result) completed.push(result);
  }
  if (!completed.length) {
    return { routeId: route.id, responseId, toolResults: [], modelText: firstText };
  }
  if (!responseId) {
    const detail = {
      code: "responses_missing_id",
      message: "OpenAI Responses tool call is missing its response ID",
    };
    emitter.emit("error", { error: detail, correlation: { requestId } });
    throw new Error(detail.message);
  }

  const outputs = completed.map((result) => ({
    type: "function_call_output",
    call_id: result.callId,
    output: toolResultOutput(result.execution),
  }));
  for (const result of completed) {
    coordinator.emitSent(result, { transport: "responses", continuationRequested: true });
  }

  let continuation;
  try {
    continuation = await fetchResponses({
      fetchFactory,
      apiKey: options.apiKey,
      body: buildResponsesRequest({
        tool,
        instructions: options.instructions,
        previousResponseId: responseId,
        outputs,
      }),
      secrets,
    });
  } catch (error) {
    const detail = errorDetail(error, secrets, "responses_result_return_failed");
    emitter.emit("error", { error: detail, correlation: baseCorrelation });
    throw new Error(detail.message);
  }
  const continuationId = typeof continuation?.id === "string" ? continuation.id : null;
  const continuationCorrelation = {
    ...baseCorrelation,
    ...(continuationId ? { continuationResponseId: continuationId } : {}),
  };
  if (responseUsage(continuation)) {
    emitter.emit("usage", { usage: continuation.usage, correlation: continuationCorrelation });
  }
  const continuationText = modelTextFromResponse(continuation);
  if (continuationText) {
    emitter.emit("model.text.completed", {
      text: continuationText,
      correlation: continuationCorrelation,
    });
  }
  return {
    routeId: route.id,
    responseId,
    continuationResponseId: continuationId,
    toolResults: completed.map((result) => ({
      callId: result.callId,
      name: result.name,
      execution: result.execution,
    })),
    modelText: continuationText || firstText,
  };
}

export function createTranscriptCascade(options) {
  const route = requireRoute(options.routeId, "transcript-cascade");
  const emitter = createEmitter(route.id, options);
  let stopped = false;
  return Object.freeze({
    routeId: route.id,
    metadata: route,
    async submitFinalTranscript(transcript, detail = {}) {
      if (stopped) fail("Transcript cascade is stopped");
      const observed = emitter.emit("input.transcript", {
        text: transcript,
        isFinal: true,
        startMs: Number.isFinite(detail.startMs) ? detail.startMs : null,
        endMs: Number.isFinite(detail.endMs) ? detail.endMs : null,
        correlation: detail.correlation || {},
      });
      return callResponsesForAction({
        ...options,
        transcript,
        emitter,
        correlationId: detail.correlationId || `transcript-${Math.round(observed.at)}`,
      });
    },
    async stop() {
      stopped = true;
      const event = emitter.emit("close", {
        code: null,
        reason: "",
        intentional: true,
      });
      return { drained: true, timedOut: false, closeObserved: true, event };
    },
  });
}

export async function createActionClient(options) {
  const route = requireRoute(options.routeId);
  return route.kind === "transcript-cascade"
    ? createTranscriptCascade(options)
    : createSocketClient(route.id, options);
}

export const ENDPOINTS = Object.freeze({
  openAiLive: OPENAI_LIVE_URL,
  openAiRealtime: OPENAI_REALTIME_URL,
  openAiResponses: OPENAI_RESPONSES_URL,
  geminiLive: GEMINI_LIVE_URL,
});
