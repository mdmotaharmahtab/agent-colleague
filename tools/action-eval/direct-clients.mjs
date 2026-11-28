import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";

import { GENERAL_MEETING_COMPANION_PROMPT } from "./general-meeting-companion.mjs";

const OPENAI_LIVE_URL = "wss://api.openai.com/v1/live/sessions";
const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1";
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const MAX_SOCKET_TEXT = 2 * 1024 * 1024;
const MAX_ERROR_TEXT = 512;
const DEFAULT_STOP_TIMEOUT_MS = 1500;
const DEFAULT_MAX_TRANSCRIPT_CHARACTERS = 128 * 1024;
const DEFAULT_TRANSCRIPT_QUIET_INTERVAL_MS = 2_000;

const DEFAULT_COMPANION_INSTRUCTIONS = GENERAL_MEETING_COMPANION_PROMPT;
const DEFAULT_RESPONSES_MODEL = "gpt-5.5";
const DEFAULT_RESPONSES_STEPS = 8;
const MAX_RESPONSES_STEPS = 16;
const RESPONSES_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

export class ResponsesContinuationLimitError extends Error {
  constructor({ maxResponseSteps, responseSteps, toolResults }) {
    super(`OpenAI Responses exceeded ${maxResponseSteps} bounded response steps`);
    this.name = "ResponsesContinuationLimitError";
    this.code = "responses_continuation_limit";
    this.responseSteps = responseSteps;
    this.toolResults = Object.freeze(
      toolResults.map((result) =>
        Object.freeze({
          callId: result.callId,
          name: result.name,
          execution: result.execution,
        }),
      ),
    );
  }
}

function freezeSpec(spec) {
  return Object.freeze({ ...spec });
}

/**
 * Exact candidates approved for the engine comparison. Credential paths are
 * metadata only: this module never reads a credential or puts one in a URL.
 */
export const ACTION_ROUTE_SPECS = Object.freeze({
  "openai-live-delegated": freezeSpec({
    id: "openai-live-delegated",
    provider: "openai",
    kind: "direct-live-audio",
    frontendModel: "gpt-live-1",
    backendModel: "gpt-5.5",
    reconciliationModel: "gpt-5.6-sol",
    reconciliationReasoningEffort: "high",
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
    sttAdapterPath: "extension/src/stt/openai.js",
    sttClient: "existing-adapter",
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

function requireTools(value) {
  const tools = Array.isArray(value) ? value : [value];
  if (!tools.length) fail("At least one function tool is required");
  const normalized = tools.map(requireTool);
  const names = new Set();
  for (const tool of normalized) {
    if (names.has(tool.name)) fail(`Duplicate function tool: ${tool.name}`);
    names.add(tool.name);
  }
  return normalized;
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

function openAiRealtimeTool(tool) {
  const normalized = openAiTool(tool);
  return {
    type: normalized.type,
    name: normalized.name,
    description: normalized.description,
    parameters: normalized.parameters,
  };
}

function geminiTool(tool) {
  const value = requireTool(tool);
  const sanitizeSchema = (schema) => {
    if (Array.isArray(schema)) return schema.map(sanitizeSchema);
    if (!schema || typeof schema !== "object") return schema;
    return Object.fromEntries(
      Object.entries(schema)
        .filter(([key]) => key !== "additionalProperties")
        .map(([key, child]) => [key, sanitizeSchema(child)]),
    );
  };
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : "",
    parameters: sanitizeSchema(value.parameters),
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

function modelTextPartsFromResponse(response) {
  const parts = [];
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (item?.type !== "message") continue;
    const contentParts = Array.isArray(item.content) ? item.content : [];
    for (let contentIndex = 0; contentIndex < contentParts.length; contentIndex += 1) {
      const content = contentParts[contentIndex];
      if (content?.type === "output_text" && typeof content.text === "string") {
        parts.push({
          text: content.text,
          itemId: item.id || "unknown-item",
          contentIndex,
        });
      }
    }
  }
  return parts;
}

function modelTextFromResponse(response) {
  return modelTextPartsFromResponse(response)
    .map((part) => part.text)
    .join("\n")
    .trim();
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

function boundedResponsesSteps(value) {
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_RESPONSES_STEPS)
    : DEFAULT_RESPONSES_STEPS;
}

function responsesModel(value) {
  const model = value ?? DEFAULT_RESPONSES_MODEL;
  if (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(model)) {
    fail("Responses model is invalid");
  }
  return model;
}

function responsesReasoningEffort(value) {
  if (value === undefined || value === null) return null;
  if (!RESPONSES_REASONING_EFFORTS.has(value)) fail("Responses reasoning effort is unsupported");
  return value;
}

/**
 * GPT-Live currently emits input transcript deltas without a final aggregate.
 * Keep those exact deltas outside any diagnostic event ring so end-of-input
 * reconciliation can use the complete meeting. Repeated text remains meaningful;
 * only a provider event identity that was already observed is deduplicated.
 */
export function createInputTranscriptAccumulator({
  maxTranscriptCharacters = DEFAULT_MAX_TRANSCRIPT_CHARACTERS,
} = {}) {
  if (!Number.isSafeInteger(maxTranscriptCharacters) || maxTranscriptCharacters <= 0) {
    fail("maxTranscriptCharacters must be a positive integer");
  }
  let text = "";
  let appendedEvents = 0;
  let overflowError = null;
  const providerEvents = new Map();

  function append(event) {
    if (overflowError) throw overflowError;
    const fragment = typeof event?.text === "string" ? event.text : "";
    const identity =
      typeof event?.correlation?.providerEventId === "string" && event.correlation.providerEventId
        ? event.correlation.providerEventId
        : typeof event?.providerEventKey === "string" && event.providerEventKey
          ? event.providerEventKey
          : null;
    if (identity && providerEvents.has(identity)) {
      if (providerEvents.get(identity) !== fragment) {
        const error = new Error("Input transcript provider event identity changed payload");
        error.code = "transcript_event_identity_conflict";
        throw error;
      }
      return { appended: false, duplicate: true, characterCount: text.length };
    }
    if (text.length + fragment.length > maxTranscriptCharacters) {
      overflowError = new Error(
        `Input transcript exceeds the ${maxTranscriptCharacters}-character limit`,
      );
      overflowError.code = "transcript_too_large";
      throw overflowError;
    }
    if (identity) providerEvents.set(identity, fragment);
    text += fragment;
    appendedEvents += 1;
    return { appended: true, duplicate: false, characterCount: text.length };
  }

  function value() {
    if (overflowError) throw overflowError;
    return text;
  }

  function snapshot() {
    return Object.freeze({
      characterCount: text.length,
      appendedEvents,
      identifiedEvents: providerEvents.size,
      overflowed: Boolean(overflowError),
      maxTranscriptCharacters,
    });
  }

  return Object.freeze({ append, value, snapshot });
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

function buildLiveStart(toolsOrTool, options) {
  const tools = requireTools(toolsOrTool);
  return {
    type: "session.start",
    event_id: "usefulnote_live_start",
    session: {
      model: "gpt-live-1",
      instructions: options.instructions || DEFAULT_COMPANION_INSTRUCTIONS,
      audio: {
        format: { type: "audio/pcm", rate: 24000 },
        output: { voice: options.voice || "marin" },
      },
      delegation: {
        type: "responses",
        responses: {
          model: "gpt-5.5",
          instructions:
            options.backendInstructions || options.instructions || DEFAULT_COMPANION_INSTRUCTIONS,
          tools: tools.map(openAiTool),
          tool_choice: "auto",
          parallel_tool_calls: false,
        },
      },
    },
  };
}

function buildRealtimeUpdate(toolsOrTool, options) {
  const tools = requireTools(toolsOrTool);
  return {
    type: "session.update",
    event_id: "usefulnote_realtime_update",
    session: {
      type: "realtime",
      model: "gpt-realtime-2.1",
      output_modalities: ["text"],
      instructions: options.instructions || DEFAULT_COMPANION_INSTRUCTIONS,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: "gpt-realtime-whisper" },
          turn_detection: null,
        },
      },
      tools: tools.map(openAiRealtimeTool),
      tool_choice: "auto",
    },
  };
}

function buildGeminiSetup(toolsOrTool, options) {
  const tools = requireTools(toolsOrTool);
  return {
    setup: {
      model: "models/gemini-3.1-flash-live-preview",
      generationConfig: { responseModalities: ["AUDIO"] },
      systemInstruction: {
        parts: [{ text: options.instructions || DEFAULT_COMPANION_INSTRUCTIONS }],
      },
      tools: [{ functionDeclarations: tools.map(geminiTool) }],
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
  const realtimeActiveResponses = new Set();
  const realtimeCompletedCalls = new Map();
  const realtimeSentCalls = new Set();
  const realtimeCompletedText = new Set();
  const liveResponseIds = new Set();
  const liveActiveResponses = new Map();
  const liveTerminalResponses = new Map();
  const liveDelegationResponses = new Map();
  const livePendingResponseCreates = new Map();
  const liveResponseWaiters = new Set();
  let liveResponseCreatesSent = 0;
  let liveResponseCreatesAcknowledged = 0;
  let liveResponseCreateErrors = 0;
  let liveInputFinished = false;

  const liveTerminalTypes = new Map([
    ["response.completed", "completed"],
    ["response.failed", "failed"],
    ["response.cancelled", "cancelled"],
    ["response.canceled", "cancelled"],
    ["response.incomplete", "incomplete"],
  ]);

  function liveResponseSnapshot() {
    const terminalCounts = { completed: 0, failed: 0, cancelled: 0, incomplete: 0 };
    for (const status of liveTerminalResponses.values()) {
      if (status in terminalCounts) terminalCounts[status] += 1;
    }
    return {
      created: liveResponseIds.size,
      terminal: liveTerminalResponses.size,
      active: liveActiveResponses.size,
      pendingCreates: livePendingResponseCreates.size,
      responseCreatesSent: liveResponseCreatesSent,
      responseCreatesAcknowledged: liveResponseCreatesAcknowledged,
      responseCreateErrors: liveResponseCreateErrors,
      terminalCounts,
      inputFinished: liveInputFinished,
    };
  }

  function resolveLiveResponseWaiters({ closed = false } = {}) {
    if (!closed && (liveActiveResponses.size || livePendingResponseCreates.size)) return;
    for (const waiter of liveResponseWaiters) {
      clearTimeout(waiter.timer);
      liveResponseWaiters.delete(waiter);
      waiter.resolve({
        ...liveResponseSnapshot(),
        drained: liveActiveResponses.size === 0 && livePendingResponseCreates.size === 0,
        timedOut: false,
        ...(closed && liveActiveResponses.size ? { closed: true } : {}),
      });
    }
  }

  function trackLiveResponseCreate(eventId, callId, delegationId = null) {
    livePendingResponseCreates.set(eventId, {
      callId,
      delegationId: typeof delegationId === "string" && delegationId ? delegationId : null,
    });
    liveResponseCreatesSent += 1;
  }

  function acknowledgeLiveResponseCreate(clientEventId = null, delegationId = null) {
    let eventId = null;
    if (typeof clientEventId === "string" && livePendingResponseCreates.has(clientEventId)) {
      const pending = livePendingResponseCreates.get(clientEventId);
      if (!pending.delegationId || !delegationId || pending.delegationId === delegationId) {
        eventId = clientEventId;
      }
    } else if (typeof delegationId === "string" && delegationId) {
      // client_event_id is optional. Fall back only within the same Live
      // delegation so an unrelated spontaneous response cannot consume a
      // continuation command and open a false zero-active gap.
      eventId = [...livePendingResponseCreates.entries()].find(
        ([, pending]) => pending.delegationId === delegationId,
      )?.[0];
    }
    if (!eventId) return false;
    livePendingResponseCreates.delete(eventId);
    liveResponseCreatesAcknowledged += 1;
    return true;
  }

  function rejectLiveResponseCreate(clientEventId) {
    if (typeof clientEventId !== "string" || !livePendingResponseCreates.has(clientEventId)) {
      return false;
    }
    livePendingResponseCreates.delete(clientEventId);
    liveResponseCreateErrors += 1;
    resolveLiveResponseWaiters();
    return true;
  }

  function trackLiveResponse(responseId, delegationId = null) {
    if (typeof responseId !== "string" || !responseId) return;
    liveResponseIds.add(responseId);
    if (!liveTerminalResponses.has(responseId)) {
      liveActiveResponses.set(responseId, delegationId || null);
    }
    if (typeof delegationId === "string" && delegationId) {
      liveDelegationResponses.set(delegationId, responseId);
    }
  }

  function settleLiveResponse(responseId, status) {
    if (typeof responseId !== "string" || !responseId) return;
    liveResponseIds.add(responseId);
    liveActiveResponses.delete(responseId);
    if (!liveTerminalResponses.has(responseId)) liveTerminalResponses.set(responseId, status);
    resolveLiveResponseWaiters();
  }

  function waitForLiveResponses({ timeoutMs }) {
    const snapshot = liveResponseSnapshot();
    if (!snapshot.active && !snapshot.pendingCreates) {
      return Promise.resolve({ ...snapshot, drained: true, timedOut: false });
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        liveResponseWaiters.delete(waiter);
        resolve({ ...liveResponseSnapshot(), drained: false, timedOut: true });
      }, timeoutMs);
      liveResponseWaiters.add(waiter);
      resolveLiveResponseWaiters();
    });
  }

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
    const continuationRequested = !liveInputFinished;
    if (continuationRequested) {
      const eventId = safeEventId("usefulnote_continue", completed.callId);
      trackLiveResponseCreate(
        eventId,
        completed.callId,
        completed.correlation?.delegationId || null,
      );
      try {
        send({
          type: "response.create",
          event_id: eventId,
        });
      } catch (error) {
        livePendingResponseCreates.delete(eventId);
        throw error;
      }
    }
    coordinator.emitSent(completed, { continuationRequested });
  }

  function sendRealtimeResults(completedResults, previousResponseId) {
    const unsent = completedResults.filter(
      (completed) => completed && !realtimeSentCalls.has(completed.callId),
    );
    if (!unsent.length) return;
    if (realtimeActiveResponses.size > 0) {
      fail("Realtime continuation cannot start while a response is active");
    }
    for (const completed of unsent) {
      send({
        type: "conversation.item.create",
        event_id: safeEventId("usefulnote_tool_result", completed.callId),
        item: {
          type: "function_call_output",
          call_id: completed.callId,
          output: toolResultOutput(completed.execution),
        },
      });
      realtimeSentCalls.add(completed.callId);
      coordinator.emitSent(completed, {
        continuationRequested: true,
        continuationBatchSize: unsent.length,
        previousResponseId,
      });
    }
    // A single continuation consumes the complete output batch. Sending one
    // response.create per function output races the still-active response and
    // is rejected by the Realtime protocol.
    send({ type: "response.create", response: { output_modalities: ["text"] } });
  }

  function emitRealtimeCompletedText(text, correlation, identity) {
    if (!text) return;
    const key = `${correlation.responseId || "unknown-response"}\u0000${identity}\u0000${text}`;
    if (realtimeCompletedText.has(key)) return;
    realtimeCompletedText.add(key);
    emitter.emit("model.text.completed", { text, correlation });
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
      const target = message.delegation?.target || message.target || null;
      const delegationId = message.delegation?.id || message.delegation_id || null;
      if (target === "responses") trackLiveResponse(message.response_id, delegationId);
      emitter.emit("delegation.received", {
        target,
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
      const delegationId = message.delegation_id || null;
      const responseId =
        nested.response?.id ||
        nested.response_id ||
        message.response_id ||
        liveDelegationResponses.get(delegationId) ||
        null;
      const correlation = correlationFrom(message, {
        sessionId,
        responseId,
        itemId: nested.item?.id || nested.item_id || null,
      });
      if (nested.type === "response.created") {
        trackLiveResponse(responseId, delegationId);
        acknowledgeLiveResponseCreate(
          message.client_event_id || nested.client_event_id || null,
          delegationId,
        );
        emitter.emit("reasoner.requested", { correlation });
      } else if (liveTerminalTypes.has(nested.type)) {
        const status = liveTerminalTypes.get(nested.type);
        settleLiveResponse(responseId, status);
        emitter.emit("reasoner.terminal", { status, correlation });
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
      resolveLiveResponseWaiters({ closed: true });
      protocolClosedResolve({ usage: message.usage || null });
      return { protocolClosed: true };
    }
    if (message.type === "session.usage.updated") {
      emitUsage(message.usage, correlationFrom(message, { sessionId }));
      return null;
    }
    if (message.type === "error") {
      rejectLiveResponseCreate(message.client_event_id || message.error?.client_event_id || null);
      emitter.emit("error", {
        error: errorDetail(message.error || message, secrets, "provider_error"),
        correlation: correlationFrom(message, { sessionId }),
      });
    }
    return null;
  }

  async function processRealtimeCall(item, message, responseId = null) {
    if (item?.type !== "function_call" || (item.status && item.status !== "completed")) return;
    if (typeof item.call_id === "string" && realtimeCompletedCalls.has(item.call_id)) {
      return realtimeCompletedCalls.get(item.call_id);
    }
    const correlation = correlationFrom(message, {
      sessionId,
      responseId,
      itemId: item.id || message.item_id || null,
    });
    const completed = await coordinator.execute(
      { callId: item.call_id, name: item.name, arguments: item.arguments },
      correlation,
    );
    if (completed) realtimeCompletedCalls.set(completed.callId, completed);
    return completed;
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
      const responseId = message.response?.id || message.response_id || null;
      if (responseId) realtimeActiveResponses.add(responseId);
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
      if (responseId) realtimeActiveResponses.delete(responseId);
      const responseItems = Array.isArray(message.response?.output) ? message.response.output : [];
      const completedResults = [];
      for (const item of responseItems) {
        const completed = await processRealtimeCall(item, message, responseId);
        if (completed) completedResults.push(completed);
      }
      for (const completed of realtimeCompletedCalls.values()) {
        if (
          completed.correlation.responseId === responseId &&
          !completedResults.includes(completed)
        ) {
          completedResults.push(completed);
        }
      }
      for (const part of modelTextPartsFromResponse(message.response)) {
        emitRealtimeCompletedText(
          part.text,
          {
            ...correlationFrom(message, {
              sessionId,
              responseId,
              itemId: part.itemId,
            }),
            contentIndex: part.contentIndex,
          },
          `${part.itemId}:${part.contentIndex}`,
        );
      }
      emitUsage(message.response?.usage, correlationFrom(message, { sessionId, responseId }));
      sendRealtimeResults(completedResults, responseId);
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
      const correlation = {
        ...correlationFrom(message, { sessionId }),
        contentIndex: Number.isInteger(message.content_index) ? message.content_index : null,
      };
      emitRealtimeCompletedText(
        message.text || "",
        correlation,
        `${correlation.itemId || "unknown-item"}:${correlation.contentIndex ?? "unknown-content"}`,
      );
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
    beginInputFinish() {
      liveInputFinished = true;
    },
    liveResponseSnapshot,
    waitForLiveResponses,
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
  const tools = requireTools(options.tools ?? options.tool);
  const websocketFactory = requireFunction(options.websocketFactory, "websocketFactory");
  const executeToolCall = requireFunction(options.executeToolCall, "executeToolCall");
  if (typeof options.apiKey !== "string" || !options.apiKey) fail("API key is required");
  const secrets = [options.apiKey];
  const emitter = createEmitter(routeId, options);
  const inputTranscriptAccumulator =
    routeId === "openai-live-delegated"
      ? createInputTranscriptAccumulator({
          maxTranscriptCharacters:
            options.maxTranscriptCharacters ?? DEFAULT_MAX_TRANSCRIPT_CHARACTERS,
        })
      : null;
  const transcriptWaiters = new Set();
  let transcriptRevision = 0;
  let lastTranscriptAt = null;
  let inputFinishedAt = null;

  function notifyTranscriptWaiters() {
    for (const waiter of transcriptWaiters) {
      clearTimeout(waiter.timer);
      transcriptWaiters.delete(waiter);
      waiter.resolve(true);
    }
  }

  const processorEmitter = inputTranscriptAccumulator
    ? {
        emit(type, detail = {}) {
          if (type === "input.transcript") {
            const appended = inputTranscriptAccumulator.append({ type, ...detail });
            if (appended.appended) {
              transcriptRevision += 1;
              lastTranscriptAt = performance.now();
              notifyTranscriptWaiters();
            }
          }
          return emitter.emit(type, detail);
        },
        timestamp: emitter.timestamp,
      }
    : emitter;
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
  let concreteReconciliationPromise = null;
  let summaryReconciliationPromise = null;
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
    emitter: processorEmitter,
    secrets,
  });
  const removers = [];
  let processingChain = Promise.resolve();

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
          ? buildLiveStart(tools, options)
          : routeId === "openai-realtime-direct"
            ? buildRealtimeUpdate(tools, options)
            : buildGeminiSetup(tools, options);
      processor.send(startMessage);
    } catch (error) {
      const detail = reportError(error, "session_start_failed");
      rejectReady(new Error(detail.message));
    }
  }

  const decoder = createJsonDecoder(
    (message) => {
      const task = processingChain
        .then(() => processor.process(message))
        .then((result) => {
          if (result?.ready) resolveReady(result);
        })
        .catch((error) => reportError(error, "provider_event_failed"));
      // Preserve provider event order across asynchronous tool executors. In
      // particular, response.done must observe every preceding output-item
      // completion before returning the buffered outputs.
      processingChain = task.then(() => undefined);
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
    notifyTranscriptWaiters();
    emitter.emit("close", { code, reason, intentional: closing });
    // The close code and (redacted) reason are the only clue when the provider
    // refuses a session, so they travel with the error.
    rejectReady(
      new Error(
        `Provider socket closed before session readiness (close ${code ?? "unknown"}${
          reason ? `: ${reason.slice(0, 200)}` : ""
        })`,
      ),
    );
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
    inputFinishedAt = performance.now();
    if (routeId === "openai-live-delegated") processor.beginInputFinish();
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

  async function waitForNativeDelegatedResponses({ timeoutMs = DEFAULT_STOP_TIMEOUT_MS } = {}) {
    if (routeId !== "openai-live-delegated") {
      fail("Native delegated response draining is available only for GPT-Live");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      fail("timeoutMs must be a positive integer");
    }
    const startedAt = performance.now();
    const remaining = () => Math.max(0, timeoutMs - (performance.now() - startedAt));
    const processingDrained = await drainPending(processor.coordinator.pending, remaining());
    if (!processingDrained) {
      return {
        ...processor.liveResponseSnapshot(),
        drained: false,
        timedOut: true,
      };
    }
    const lifecycle = await processor.waitForLiveResponses({ timeoutMs: remaining() });
    if (!lifecycle.drained) return lifecycle;
    const finalProcessingDrained = await drainPending(processor.coordinator.pending, remaining());
    const snapshot = processor.liveResponseSnapshot();
    return {
      ...snapshot,
      drained: finalProcessingDrained && snapshot.active === 0 && snapshot.pendingCreates === 0,
      timedOut: !finalProcessingDrained,
    };
  }

  function waitForTranscriptChange(revision, timeoutMs) {
    if (transcriptRevision !== revision) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        transcriptWaiters.delete(waiter);
        resolve(false);
      }, timeoutMs);
      transcriptWaiters.add(waiter);
      if (transcriptRevision !== revision) notifyTranscriptWaiters();
    });
  }

  async function waitForInputTranscriptQuiescence({
    quietIntervalMs = options.transcriptQuietIntervalMs ?? DEFAULT_TRANSCRIPT_QUIET_INTERVAL_MS,
    timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  } = {}) {
    if (routeId !== "openai-live-delegated") {
      fail("Input transcript quiescence is available only for GPT-Live");
    }
    if (!inputFinished) fail("Finish input before waiting for transcript quiescence");
    if (!Number.isSafeInteger(quietIntervalMs) || quietIntervalMs <= 0) {
      fail("quietIntervalMs must be a positive integer");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      fail("timeoutMs must be a positive integer");
    }

    const deadline = performance.now() + timeoutMs;
    while (true) {
      const beforeIdle = Math.max(0, deadline - performance.now());
      if (beforeIdle <= 0) return { drained: false, timedOut: true, quiet: false };
      const idle = await waitForIdle({ timeoutMs: beforeIdle });
      if (!idle.drained) return { drained: false, timedOut: true, quiet: false };
      if (closing || closed) {
        return { drained: false, timedOut: false, quiet: false, closed: true };
      }

      const revision = transcriptRevision;
      const lastActivityAt = lastTranscriptAt ?? inputFinishedAt ?? performance.now();
      const quietRemaining = Math.max(0, quietIntervalMs - (performance.now() - lastActivityAt));
      if (quietRemaining <= 0) {
        return {
          drained: true,
          timedOut: false,
          quiet: true,
          quietIntervalMs,
          transcript: inputTranscriptAccumulator.snapshot(),
        };
      }
      const deadlineRemaining = Math.max(0, deadline - performance.now());
      if (deadlineRemaining <= 0) return { drained: false, timedOut: true, quiet: false };
      const changed = await waitForTranscriptChange(
        revision,
        Math.max(1, Math.min(quietRemaining, deadlineRemaining)),
      );
      if (!changed && performance.now() >= deadline) {
        return { drained: false, timedOut: true, quiet: false };
      }
    }
  }

  async function runReconciliationPhase(
    phase,
    committedReceipts,
    nativeResponseTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  ) {
    if (routeId !== "openai-live-delegated") {
      fail("End-of-input reconciliation is available only for GPT-Live");
    }
    if (!inputFinished) fail("Finish input before end-of-input reconciliation");
    if (closing || closed) fail("Action client is already closing");
    const nativeResponses = await waitForNativeDelegatedResponses({
      timeoutMs: nativeResponseTimeoutMs,
    });
    if (!nativeResponses.drained) {
      const error = new Error("GPT-Live native delegated responses did not reach a terminal event");
      error.name = "NativeDelegatedResponseDrainError";
      error.code = nativeResponses.timedOut
        ? "native_delegated_response_timeout"
        : "native_delegated_response_incomplete";
      error.nativeResponses = nativeResponses;
      throw error;
    }
    const transcript = inputTranscriptAccumulator.value();
    if (!transcript.trim()) fail("Complete GPT-Live input transcript is required");
    const phaseTools =
      phase === "summary"
        ? tools.filter((tool) => tool.name === "create_meeting_summary")
        : tools.filter((tool) => tool.name !== "create_meeting_summary");
    if (!phaseTools.length) fail(`No tools are available for the ${phase} reconciliation phase`);
    return callResponsesForReconciliation({
      routeId,
      apiKey: options.apiKey,
      transcript,
      tools: phaseTools,
      model: route.reconciliationModel,
      reasoningEffort: route.reconciliationReasoningEffort,
      fetchFactory: options.fetchFactory,
      executeToolCall,
      emitter,
      instructions: buildEndOfInputReconciliationInstructions({
        instructions:
          options.backendInstructions || options.instructions || DEFAULT_COMPANION_INSTRUCTIONS,
        committedReceipts,
        phase,
      }),
      correlationId: options.reconciliationCorrelationId || `end-of-input-${phase}-reconciliation`,
      maxResponseSteps: options.maxResponseSteps,
    });
  }

  function reconcileConcreteEndOfInput({
    committedReceipts = [],
    nativeResponseTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  } = {}) {
    concreteReconciliationPromise ||= runReconciliationPhase(
      "concrete",
      committedReceipts,
      nativeResponseTimeoutMs,
    );
    return concreteReconciliationPromise;
  }

  function reconcileSummaryEndOfInput({
    committedReceipts = [],
    nativeResponseTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  } = {}) {
    summaryReconciliationPromise ||= runReconciliationPhase(
      "summary",
      committedReceipts,
      nativeResponseTimeoutMs,
    );
    return summaryReconciliationPromise;
  }

  function reconcileEndOfInput(options = {}) {
    return reconcileConcreteEndOfInput(options);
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
      const outcome = await waitWithTimeout(physicalClose, Math.min(timeoutMs, 2_000));
      timedOut ||= outcome.timedOut;
    }
    return { drained, protocolFinalized, timedOut, closeObserved };
  }

  function abort() {
    if (closed) return;
    closing = true;
    notifyTranscriptWaiters();
    socket.close?.();
  }

  return Object.freeze({
    routeId,
    metadata: route,
    ready,
    sendAudio,
    finishInput,
    waitForIdle,
    ...(routeId === "openai-live-delegated"
      ? {
          reconcileEndOfInput,
          reconcileConcreteEndOfInput,
          reconcileSummaryEndOfInput,
          inputTranscriptSnapshot: () => inputTranscriptAccumulator.snapshot(),
          waitForInputTranscriptQuiescence,
          waitForNativeDelegatedResponses,
        }
      : {}),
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
  tools,
  instructions,
  model,
  reasoningEffort,
  previousResponseId,
  outputs,
}) {
  const normalizedTools = requireTools(tools ?? tool);
  const request = {
    model: responsesModel(model),
    instructions: instructions || DEFAULT_COMPANION_INSTRUCTIONS,
    tools: normalizedTools.map(openAiTool),
    tool_choice: "auto",
    parallel_tool_calls: false,
  };
  const normalizedReasoningEffort = responsesReasoningEffort(reasoningEffort);
  if (normalizedReasoningEffort) {
    request.reasoning = { effort: normalizedReasoningEffort };
  }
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

function normalizeCommittedReceipts(value) {
  if (!Array.isArray(value)) fail("committedReceipts must be an array");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("Each committed receipt must be an object");
    }
    if (typeof entry.name !== "string" || !entry.name) {
      fail("Each committed receipt requires a tool name");
    }
    if (!entry.receipt || typeof entry.receipt !== "object" || Array.isArray(entry.receipt)) {
      fail("Each committed receipt requires a verified application receipt");
    }
    return {
      name: entry.name,
      receipt: entry.receipt,
    };
  });
}

export function buildEndOfInputReconciliationInstructions({
  instructions,
  committedReceipts,
  phase = "concrete",
}) {
  if (!new Set(["concrete", "summary"]).has(phase)) fail("Reconciliation phase is invalid");
  const base =
    typeof instructions === "string" && instructions.trim()
      ? instructions
      : DEFAULT_COMPANION_INSTRUCTIONS;
  const committed = normalizeCommittedReceipts(committedReceipts);
  const phaseInstruction =
    phase === "summary"
      ? "This is a fresh summary-specialist phase. The only available tool is create_meeting_summary. Call it only when the complete transcript explicitly requests a summary, and apply the generalized summary-classification rules above. Before calling it, make a complete pass over the transcript and preserve every distinct unresolved work topic separately, even when several topics await the same person or external reply. Do not repeat concrete work."
      : "This is the concrete-work phase. Complete only requested missing concrete tools. Do not create a meeting summary; the application handles any explicitly requested summary in a separate fresh phase.";
  return `${base}

End-of-input reconciliation (application-owned):
The meeting input is complete. The verified committed receipts below are authoritative completed work; never repeat them. Review the complete meeting transcript and apply its final corrections. ${phaseInstruction} If every warranted request in this phase is already complete, make no tool call. Return no user-facing prose from this reconciliation response; the application communicates verified results naturally.
Verified committed receipts:
${JSON.stringify(committed)}`;
}

/** Shared route-neutral Responses tool loop. */
async function callResponsesToolLoop(options, route) {
  const tools = requireTools(options.tools ?? options.tool);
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
  const maxResponseSteps = boundedResponsesSteps(options.maxResponseSteps);
  const model = responsesModel(options.model ?? route.backendModel);
  const reasoningEffort = responsesReasoningEffort(options.reasoningEffort);
  emitter.emit("reasoner.requested", { correlation: { requestId } });

  let response;
  try {
    response = await fetchResponses({
      fetchFactory,
      apiKey: options.apiKey,
      body: buildResponsesRequest({
        transcript: options.transcript,
        tools,
        instructions: options.instructions,
        model,
        reasoningEffort,
      }),
      secrets,
    });
  } catch (error) {
    const detail = errorDetail(error, secrets, "responses_request_failed");
    emitter.emit("error", { error: detail, correlation: { requestId } });
    throw new Error(detail.message);
  }

  const firstResponseId = typeof response?.id === "string" ? response.id : null;
  let continuationResponseId = null;
  let lastModelText = "";
  const allCompleted = [];

  for (let responseStep = 0; responseStep < maxResponseSteps; responseStep += 1) {
    const currentResponseId = typeof response?.id === "string" ? response.id : null;
    if (responseStep > 0) continuationResponseId = currentResponseId;
    const correlation = {
      requestId,
      ...(firstResponseId ? { responseId: firstResponseId } : {}),
      ...(responseStep > 0 && currentResponseId
        ? { continuationResponseId: currentResponseId }
        : {}),
      responseStep,
    };
    if (responseUsage(response)) {
      emitter.emit("usage", { usage: response.usage, correlation });
    }
    const modelText = modelTextFromResponse(response);
    if (modelText) {
      lastModelText = modelText;
      emitter.emit("model.text.completed", { text: modelText, correlation });
    }

    const calls = callsFromResponse(response);
    if (!calls.length) {
      return {
        routeId: route.id,
        model,
        reasoningEffort,
        responseId: firstResponseId,
        continuationResponseId,
        toolResults: allCompleted.map((result) => ({
          callId: result.callId,
          name: result.name,
          execution: result.execution,
        })),
        modelText: lastModelText,
        responseSteps: responseStep + 1,
      };
    }
    if (!currentResponseId) {
      const detail = {
        code: "responses_missing_id",
        message: "OpenAI Responses tool call is missing its response ID",
      };
      emitter.emit("error", { error: detail, correlation });
      throw new Error(detail.message);
    }

    const completed = [];
    for (const call of calls) {
      const result = await coordinator.execute(call, {
        ...correlation,
        itemId: call.itemId || undefined,
      });
      if (result) {
        completed.push(result);
        allCompleted.push(result);
      }
    }
    const outputs = completed.map((result) => ({
      type: "function_call_output",
      call_id: result.callId,
      output: toolResultOutput(result.execution),
    }));
    if (responseStep + 1 >= maxResponseSteps) {
      const error = new ResponsesContinuationLimitError({
        maxResponseSteps,
        responseSteps: responseStep + 1,
        toolResults: allCompleted,
      });
      emitter.emit("error", { error: errorDetail(error, secrets), correlation });
      throw error;
    }

    emitter.emit("reasoner.requested", {
      correlation: {
        requestId,
        responseId: firstResponseId || currentResponseId,
        previousResponseId: currentResponseId,
        responseStep: responseStep + 1,
      },
    });
    try {
      response = await fetchResponses({
        fetchFactory,
        apiKey: options.apiKey,
        body: buildResponsesRequest({
          tools,
          instructions: options.instructions,
          model,
          reasoningEffort,
          previousResponseId: currentResponseId,
          outputs,
        }),
        secrets,
      });
    } catch (error) {
      const detail = errorDetail(error, secrets, "responses_result_return_failed");
      emitter.emit("error", { error: detail, correlation });
      throw new Error(detail.message);
    }
    for (const result of completed) {
      coordinator.emitSent(result, {
        transport: "responses",
        continuationRequested: true,
        responseStep,
      });
    }
  }

  throw new Error("OpenAI Responses continuation terminated unexpectedly");
}

/**
 * Run one final transcript through the common gpt-5.5 Responses reasoner.
 * `fetchFactory` has the standard `(url, init) => Promise<Response>` shape.
 */
export async function callResponsesForAction(options) {
  const route = requireRoute(options.routeId, "transcript-cascade");
  return callResponsesToolLoop(options, route);
}

/**
 * Run an application-owned end-of-input reconciliation for any configured
 * route while preserving the route identity in events and tool executions.
 */
export async function callResponsesForReconciliation(options) {
  const route = requireRoute(options.routeId);
  return callResponsesToolLoop(options, route);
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
