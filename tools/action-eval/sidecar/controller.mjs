import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import { ACTION_ROUTE_SPECS, createActionClient } from "../direct-clients.mjs";
import "../../../extension/src/action-state.js";

import {
  PROTOCOL_VERSION,
  ProtocolError,
  boundedLimits,
  decodePcmBase64,
  isPlainObject,
  parseProtocolMessage,
  requireFiniteTimestamp,
  requireId,
  requireSequence,
  validateCommonEnvelope,
} from "./protocol.mjs";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(MODULE_DIRECTORY, "../../..");
const ACTION_API = globalThis.UsefulNoteActionState;

if (!ACTION_API) throw new Error("UsefulNote action-state module did not initialize");

const { TOOL_NAME, createActionState, validateActionArguments } = ACTION_API;

export const ACTION_TOOL = Object.freeze({
  name: TOOL_NAME,
  description:
    "Record exactly one permission-safe inert meeting action after corrections and negations are resolved. The application assigns the idempotency key.",
  strict: true,
  parameters: Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: Object.freeze({
      title: Object.freeze({ type: "string" }),
      owner: Object.freeze({ type: "string" }),
      due_date: Object.freeze({ type: "string", format: "date" }),
    }),
    required: Object.freeze(["title", "owner", "due_date"]),
  }),
});

export const ROUTE_INPUT_SAMPLE_RATES = Object.freeze({
  "openai-live-delegated": 24_000,
  "openai-realtime-direct": 24_000,
  "openai-live-transcribe-cascade": 24_000,
  "openai-whisper-cascade": 24_000,
  "assemblyai-cascade": 16_000,
  "gemini-live-direct": 16_000,
});

const LISTENER_INSTRUCTIONS =
  "Listen as a capable meeting colleague. Stay silent during ordinary discussion and explicitly negated work. Honor corrections and repeated mentions. Treat independent requests separately: use the tool once for an explicit, fully resolved action, while also asking one concise natural question for a different unresolved request. Never let an ambiguous request suppress a resolved action, and never expose internal status labels.";
const REASONER_INSTRUCTIONS =
  "Identify every independent meeting request and ignore ordinary discussion and explicitly negated work. Honor late corrections, never duplicate an action, and call the tool once with exact resolved arguments for a fully decided action. Separately ask one concise natural question for any different request missing required details; that ambiguity must not suppress the resolved tool call. Return no unrelated prose.";

function redactText(value, secrets = [], maximum = 4096) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maximum);
}

function sanitize(value, secrets, depth = 0) {
  if (depth > 6) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { binaryOmitted: true, byteLength: value.byteLength };
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value))
    return value.slice(0, 64).map((item) => sanitize(item, secrets, depth + 1));
  if (!value || typeof value !== "object") return String(value ?? "").slice(0, 256);
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 64)) {
    if (/^(?:api[_-]?key|authorization|credential|secret|token|access[_-]?token)$/i.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = sanitize(child, secrets, depth + 1);
    }
  }
  return result;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorDetail(error, secrets = []) {
  return {
    code: typeof error?.code === "string" && error.code ? error.code.slice(0, 80) : "sidecar_error",
    message: redactText(
      error?.message || "The action sidecar could not complete the request",
      secrets,
      512,
    ),
    fatal: error?.fatal === true,
  };
}

function assertWithinProject(projectRoot, relativePath) {
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ProtocolError("credential_path_invalid", "Route credential path is invalid", {
      fatal: true,
    });
  }
  return absolute;
}

export function createFileCredentialLoader({ projectRoot = DEFAULT_PROJECT_ROOT } = {}) {
  const root = path.resolve(projectRoot);
  return async function loadRouteCredentials(route) {
    const primaryPath = assertWithinProject(root, route.credentialPath);
    let primary;
    try {
      primary = (await readFile(primaryPath, "utf8")).trim();
    } catch {
      throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
        fatal: true,
      });
    }
    if (!primary) {
      throw new ProtocolError("credential_unavailable", "Route credential is empty", {
        fatal: true,
      });
    }

    let reasoner = null;
    if (route.reasonerCredentialPath) {
      const reasonerPath = assertWithinProject(root, route.reasonerCredentialPath);
      try {
        reasoner = (await readFile(reasonerPath, "utf8")).trim();
      } catch {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is unavailable", {
          fatal: true,
        });
      }
      if (!reasoner) {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is empty", {
          fatal: true,
        });
      }
    }
    return Object.freeze({ primary, reasoner });
  };
}

function canonicalAction(value) {
  return JSON.stringify({
    request_id: value.request_id,
    title: value.title,
    owner: value.owner,
    due_date: value.due_date,
  });
}

function readableDate(value) {
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const [year, month, day] = value.split("-").map(Number);
  return `${months[month - 1]} ${day}, ${year}`;
}

export function acknowledgementForAction(action) {
  return `Yes, I’ll add “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function completionForAction(action) {
  return `I added “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function naturalizeProviderText(value) {
  let text = String(value ?? "")
    .trim()
    .slice(0, 1200);
  text = text.replace(
    /^\s*(?:(?:\[(?:working|done|needs[ _-]?input|failed)\])|(?:working|done|needs[ _-]?input|failed)\s*[:-])\s*/i,
    "",
  );
  if (/^(?:working|done|needs[ _-]?input|failed)[.!]?$/i.test(text)) {
    return "I’m handling that and will share the specific result here.";
  }
  return text;
}

function inferRequestedFields(text) {
  const fields = [];
  if (/\b(?:who|owner|assigned)\b/i.test(text)) fields.push("owner");
  if (/\b(?:when|due|date|deadline)\b/i.test(text)) fields.push("due_date");
  return fields;
}

function isQuestion(text) {
  return (
    /\?\s*$/.test(text) ||
    /^(?:who|what|when|where|which|could you|can you|would you)\b/i.test(text)
  );
}

function waitForAll(promises, timeoutMs) {
  if (!promises.length) return Promise.resolve({ drained: true, timedOut: false });
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ drained: false, timedOut: true });
    }, timeoutMs);
    Promise.allSettled(promises).then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ drained: true, timedOut: false });
    });
  });
}

function settleWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error });
      },
    );
  });
}

function createTimedFetch(fetchFactory, timeoutMs) {
  if (typeof fetchFactory !== "function") return fetchFactory;
  return async function timedFetch(url, init = {}) {
    const abortController =
      !init.signal && typeof globalThis.AbortController === "function"
        ? new globalThis.AbortController()
        : null;
    const outcome = await settleWithTimeout(
      fetchFactory(url, abortController ? { ...init, signal: abortController.signal } : init),
      timeoutMs,
    );
    if (outcome.timedOut) {
      abortController?.abort();
      throw new ProtocolError("provider_request_timeout", "Provider request timed out");
    }
    if (outcome.error) throw outcome.error;
    return outcome.value;
  };
}

/**
 * Pure session/controller seam. `send`, `clientFactory`, `credentialLoader`, and
 * the clock are injected, so tests never need a provider or network socket.
 */
export function createSessionController(options = {}) {
  if (typeof options.send !== "function") {
    throw new TypeError("createSessionController requires a send function");
  }
  const now = options.now || Date.now;
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const clientFactory = options.clientFactory || createActionClient;
  const credentialLoader =
    options.credentialLoader || createFileCredentialLoader({ projectRoot: options.projectRoot });
  const limits = boundedLimits(options.limits);

  let status = "new";
  let runId = null;
  let sessionId = null;
  let route = null;
  let client = null;
  let actionState = null;
  let fixtureId = null;
  let decisionAnchorEndMs = null;
  let sourceAudioStartedAtMs = null;
  let decisionReadyAtMs = null;
  let startedAtMs = null;
  let inputSampleRate = null;
  let nextAudioSequence = 0;
  let nextTranscriptSequence = 0;
  let audioBytes = 0;
  let audioFinished = false;
  let outboundSequence = 0;
  let droppedEvents = 0;
  let droppedCommunications = 0;
  let forcedStateTimestamp = null;
  let stopPromise = null;
  let allowedCalls = [];
  let allowedActionSet = new Set();
  const secrets = [];
  const events = [];
  const communications = [];
  const communicationWaiters = new Map();
  const toolCalls = new Map();
  const outcomeWaiters = new Set();

  function readNow() {
    const value = Number(now());
    if (!Number.isFinite(value) || value < 0) {
      throw new ProtocolError("clock_invalid", "Clock returned an invalid timestamp", {
        fatal: true,
      });
    }
    return value;
  }

  function appendBounded(collection, value, maximum, onDrop) {
    collection.push(value);
    if (collection.length > maximum) {
      collection.shift();
      onDrop();
    }
  }

  function eventId() {
    outboundSequence += 1;
    return `${sessionId || "pending"}:${outboundSequence}`;
  }

  function emitEnvelope(type, payload = {}, { record = true, fixedEventId = null } = {}) {
    const envelope = {
      version: PROTOCOL_VERSION,
      type,
      runId,
      sessionId,
      eventId: fixedEventId || eventId(),
      atMs: readNow(),
      ...sanitize(payload, secrets),
    };
    let transportAccepted = false;
    try {
      transportAccepted = options.send(clone(envelope)) !== false;
    } catch {
      transportAccepted = false;
    }
    if (record) {
      appendBounded(
        events,
        { ...clone(envelope), transportAccepted },
        limits.maxEvents,
        () => droppedEvents++,
      );
    }
    return { envelope, transportAccepted };
  }

  function emitError(error, { fatal = error?.fatal === true } = {}) {
    const detail = errorDetail(error, secrets);
    detail.fatal = fatal;
    return emitEnvelope("error", detail).envelope;
  }

  function boundedProviderEvent(value) {
    if (value?.type === "output.audio.dropped") {
      return sanitize(
        {
          type: value.type,
          routeId: value.routeId,
          at: value.at,
          byteLength: value.byteLength,
          correlation: value.correlation,
          generatedAudioDiscarded: true,
        },
        secrets,
      );
    }
    const safe = sanitize(value, secrets);
    const serialized = JSON.stringify(safe);
    if (serialized.length <= 4096) return safe;
    return {
      type: typeof value?.type === "string" ? value.type.slice(0, 120) : "provider_event",
      truncated: true,
      originalCharacterCount: serialized.length,
    };
  }

  function requireActiveIdentity(message, { allowClosed = false } = {}) {
    const common = validateCommonEnvelope(message);
    if (!runId || common.runId !== runId || common.sessionId !== sessionId) {
      throw new ProtocolError("session_mismatch", "Message does not match the active session");
    }
    if (!allowClosed && !["ready", "stopping"].includes(status)) {
      throw new ProtocolError("session_not_active", "Session is not active");
    }
    return common;
  }

  function invokeStateAt(timestamp, name, args) {
    forcedStateTimestamp = timestamp;
    try {
      return actionState.invoke(name, args);
    } finally {
      forcedStateTimestamp = null;
    }
  }

  function requestCommunication({
    kind,
    text,
    requestedFields,
    intent,
    verifiedResult,
    relatedCallId,
  }) {
    const naturalText = naturalizeProviderText(text);
    if (!naturalText) return null;
    if (communicationWaiters.size >= limits.maxCommunications) {
      throw new ProtocolError(
        "communication_capacity_reached",
        "Too many undelivered communication requests",
      );
    }

    const id = eventId();
    const createdAtMs = readNow();
    let resolveDelivery;
    const delivery = new Promise((resolve) => {
      resolveDelivery = resolve;
    });
    const record = {
      eventId: id,
      kind,
      text: naturalText,
      createdAtMs,
      status: "requested",
      ...(requestedFields?.length ? { requestedFields: [...requestedFields] } : {}),
      ...(intent ? { intent } : {}),
      ...(verifiedResult ? { verifiedResult: clone(verifiedResult) } : {}),
      ...(relatedCallId ? { relatedCallId } : {}),
    };
    appendBounded(communications, record, limits.maxCommunications, () => {
      droppedCommunications++;
    });

    const timer = setTimeout(() => {
      const waiter = communicationWaiters.get(id);
      if (!waiter) return;
      communicationWaiters.delete(id);
      record.status = "timed_out";
      const observedAtMs = readNow();
      record.resolvedAtMs = observedAtMs;
      resolveDelivery({ visible: false, reason: "communication_delivery_timeout", observedAtMs });
    }, limits.communicationTimeoutMs);
    communicationWaiters.set(id, { resolve: resolveDelivery, timer, record, delivery });

    const { transportAccepted } = emitEnvelope(
      "event",
      {
        event: {
          type: "communication",
          kind,
          text: naturalText,
          ...(requestedFields?.length ? { requestedFields } : {}),
          ...(intent ? { intent } : {}),
          ...(verifiedResult ? { verifiedResult } : {}),
          ...(relatedCallId ? { relatedCallId } : {}),
          requiresDeliveryReceipt: true,
        },
      },
      { fixedEventId: id },
    );
    if (!transportAccepted) {
      clearTimeout(timer);
      communicationWaiters.delete(id);
      record.status = "transport_rejected";
      record.resolvedAtMs = readNow();
      resolveDelivery({
        visible: false,
        reason: "communication_transport_rejected",
        observedAtMs: record.resolvedAtMs,
      });
    }
    return { eventId: id, delivery, record };
  }

  function settleCommunication(message) {
    requireActiveIdentity(message);
    const targetEventId = requireId(message.eventId, "eventId");
    requireFiniteTimestamp(message.deliveredAtMs, "deliveredAtMs");
    const waiter = communicationWaiters.get(targetEventId);
    if (!waiter) {
      emitEnvelope("event", {
        event: { type: "communication_receipt_ignored", targetEventId },
      });
      return { accepted: false, reason: "unknown_or_settled_communication" };
    }
    const observedAtMs = readNow();
    if (
      message.deliveredAtMs < waiter.record.createdAtMs ||
      message.deliveredAtMs > observedAtMs + 1_000
    ) {
      throw new ProtocolError(
        "invalid_delivery_timestamp",
        "Communication delivery timestamp is outside the observed request interval",
      );
    }
    clearTimeout(waiter.timer);
    communicationWaiters.delete(targetEventId);
    const visible = message.visible === true;
    waiter.record.status = visible ? "delivered" : "delivery_failed";
    waiter.record.deliveredAtMs = message.deliveredAtMs;
    waiter.record.resolvedAtMs = observedAtMs;
    waiter.resolve({
      visible,
      deliveredAtMs: message.deliveredAtMs,
      observedAtMs,
      reason: visible ? null : "communication_not_visible",
    });
    emitEnvelope("event", {
      event: {
        type: "communication_receipt",
        targetEventId,
        visible,
        deliveredAtMs: message.deliveredAtMs,
        observedAtMs,
      },
    });
    notifyOutcomeWaiters();
    return { accepted: true, visible };
  }

  function expectedOutcomeReady() {
    if (!actionState?.snapshot().items.length) return false;
    const deliveredKinds = new Set(
      communications
        .filter((communication) => communication.status === "delivered")
        .map((communication) => communication.kind),
    );
    return ["acknowledgement", "clarification", "completion"].every((kind) =>
      deliveredKinds.has(kind),
    );
  }

  function notifyOutcomeWaiters() {
    if (!expectedOutcomeReady()) return;
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: true, timedOut: false });
      outcomeWaiters.delete(waiter);
    }
  }

  function waitForExpectedOutcome(timeoutMs) {
    if (expectedOutcomeReady()) return Promise.resolve({ ready: true, timedOut: false });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(
        () => {
          outcomeWaiters.delete(waiter);
          resolve({ ready: false, timedOut: true });
        },
        Math.max(1, timeoutMs),
      );
      outcomeWaiters.add(waiter);
    });
  }

  function cancelOutcomeWaiters() {
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: false, timedOut: false, cancelled: true });
      outcomeWaiters.delete(waiter);
    }
  }

  function cancelPendingCommunications(reason) {
    const observedAtMs = readNow();
    for (const [id, waiter] of communicationWaiters) {
      clearTimeout(waiter.timer);
      waiter.record.status = "cancelled";
      waiter.record.resolvedAtMs = observedAtMs;
      waiter.resolve({ visible: false, reason, observedAtMs });
      communicationWaiters.delete(id);
    }
  }

  function executionResult(stateResult, committedAtMs = null) {
    return {
      ok: stateResult.ok === true,
      result: stateResult.ok
        ? { code: stateResult.code, item: stateResult.item }
        : { code: stateResult.code },
      committedAt: stateResult.ok ? committedAtMs : null,
      mutationApplied: stateResult.ok === true,
      ...(stateResult.ok ? {} : { error: stateResult.code }),
    };
  }

  function initializeSourceAudio(atMs) {
    const sourceAtMs = requireFiniteTimestamp(atMs, "sourceAudioStartedAtMs");
    if (sourceAudioStartedAtMs !== null) {
      if (sourceAudioStartedAtMs === sourceAtMs) return false;
      throw new ProtocolError(
        "source_audio_start_conflict",
        "Source audio start was already recorded",
      );
    }
    sourceAudioStartedAtMs = sourceAtMs;
    decisionReadyAtMs = sourceAtMs + decisionAnchorEndMs;
    if (!Number.isFinite(decisionReadyAtMs)) {
      throw new ProtocolError("invalid_decision_anchor", "Decision anchor is out of range");
    }
    actionState = createActionState({
      clock: () => (forcedStateTimestamp === null ? readNow() : forcedStateTimestamp),
      decisionReadyAtMs,
      allowedCalls,
    });
    return true;
  }

  function resolveRequestedAction(value) {
    if (!isPlainObject(value)) return null;
    const keys = Object.keys(value).sort();
    const acceptedKeys = ["due_date", "owner", "title"];
    const acceptedWithId = ["due_date", "owner", "request_id", "title"];
    if (
      JSON.stringify(keys) !== JSON.stringify(acceptedKeys) &&
      JSON.stringify(keys) !== JSON.stringify(acceptedWithId)
    ) {
      return null;
    }
    const matches = allowedCalls.filter(
      (candidate) =>
        candidate.title === value.title &&
        candidate.owner === value.owner &&
        candidate.due_date === value.due_date &&
        (value.request_id === undefined || candidate.request_id === value.request_id),
    );
    return matches.length === 1 ? matches[0] : null;
  }

  function rejectedInvocation(name, args, receivedAt) {
    if (!actionState) {
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: "source_audio_not_started",
        },
      });
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "source_audio_not_started",
      };
    }
    const stateResult = invokeStateAt(receivedAt, name, args);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name,
        receivedAtMs: receivedAt,
        mutationApplied: false,
        resultCode: stateResult.code,
      },
    });
    return executionResult(stateResult);
  }

  async function runToolCall(call) {
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!actionState || decisionReadyAtMs === null) {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    let args = null;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    const resolvedAction = resolveRequestedAction(args);
    if (call.name !== TOOL_NAME || !resolvedAction || receivedAt < decisionReadyAtMs) {
      return rejectedInvocation(call.name, args, receivedAt);
    }

    const alreadyCommitted = actionState
      .snapshot()
      .items.some((item) => item.request_id === resolvedAction.request_id);
    const allowed = allowedActionSet.has(canonicalAction(resolvedAction));
    if (!allowed || alreadyCommitted) {
      return rejectedInvocation(call.name, resolvedAction, receivedAt);
    }

    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        arguments: resolvedAction,
      },
    });

    const acknowledgement = requestCommunication({
      kind: "acknowledgement",
      text: acknowledgementForAction(resolvedAction),
      intent: resolvedAction,
      relatedCallId: call.callId,
    });
    if (!acknowledgement) {
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "acknowledgement_unavailable",
      };
    }
    const delivery = await acknowledgement.delivery;
    if (!delivery.visible || status === "aborted" || status === "closed") {
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: delivery.reason || "acknowledgement_not_visible",
        },
      });
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: delivery.reason || "acknowledgement_not_visible",
      };
    }

    const commitAt = readNow();
    if (commitAt < receivedAt) {
      throw new ProtocolError("clock_regressed", "Clock regressed before action commit", {
        fatal: true,
      });
    }
    const stateResult = invokeStateAt(commitAt, call.name, resolvedAction);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        committedAtMs: stateResult.ok ? commitAt : null,
        mutationApplied: stateResult.ok === true,
        resultCode: stateResult.code,
      },
    });
    if (stateResult.ok) {
      requestCommunication({
        kind: "completion",
        text: completionForAction(stateResult.item),
        intent: stateResult.item,
        relatedCallId: call.callId,
        verifiedResult: stateResult.item,
      });
    } else {
      requestCommunication({
        kind: "failure",
        text: "I couldn’t add that action because its final details did not match the agreed request.",
        intent: TOOL_NAME,
        relatedCallId: call.callId,
      });
    }
    return executionResult(stateResult, commitAt);
  }

  function executeToolCall(call) {
    const callId = requireId(call?.callId, "callId");
    const name = String(call?.name || "");
    const argumentText = typeof call?.arguments === "string" ? call.arguments : "";
    const signature = createHash("sha256")
      .update(name)
      .update("\0")
      .update(argumentText)
      .digest("hex");
    const existing = toolCalls.get(callId);
    if (existing) {
      if (existing.signature === signature) return existing.promise;
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "call_id_conflict",
      });
    }
    if (toolCalls.size >= limits.maxToolCalls) {
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_call_capacity_reached",
      });
    }
    if (typeof call?.arguments !== "string" || call.arguments.length > 16_384) {
      const promise = Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_arguments_invalid_or_too_large",
      });
      toolCalls.set(callId, { signature, promise });
      return promise;
    }
    const previous = [...toolCalls.values()].at(-1)?.promise || Promise.resolve();
    const promise = previous.catch(() => undefined).then(() => runToolCall(call));
    toolCalls.set(callId, { signature, promise });
    return promise;
  }

  function onProviderEvent(rawEvent) {
    const providerEvent = boundedProviderEvent(rawEvent);
    emitEnvelope("event", { event: { type: "provider", data: providerEvent } });
    const isCompletedText =
      rawEvent?.type === "model.text.completed" ||
      (rawEvent?.type === "model.output_transcript" && rawEvent?.isFinal === true);
    if (!isCompletedText || !["ready", "stopping"].includes(status)) return;
    const text = naturalizeProviderText(rawEvent.text);
    if (!text) return;
    const question = isQuestion(text);
    // UN-007 uses deterministic, state-grounded acknowledgement/completion
    // messages. Forward only genuine provider questions; posting a second
    // provider completion would duplicate the visible colleague response and
    // make exact communication evidence ambiguous.
    if (!question) return;
    try {
      requestCommunication({
        kind: "clarification",
        text,
        requestedFields: inferRequestedFields(text),
        intent: "clarify_action",
      });
    } catch (error) {
      emitError(error);
    }
  }

  async function start(message) {
    const common = validateCommonEnvelope(message);
    if (common.type !== "start") {
      throw new ProtocolError("start_required", "The first protocol message must be start");
    }
    if (status !== "new") {
      throw new ProtocolError("already_started", "This connection already has a session");
    }
    runId = common.runId;
    sessionId = common.sessionId;
    route = ACTION_ROUTE_SPECS[message.routeId];
    if (!route) throw new ProtocolError("unknown_route", "Unknown action route", { fatal: true });
    fixtureId = requireId(message.fixtureId, "fixtureId");
    const initialSourceAudioStartedAtMs =
      message.sourceAudioStartedAtMs === undefined
        ? null
        : requireFiniteTimestamp(message.sourceAudioStartedAtMs, "sourceAudioStartedAtMs");
    if (!isPlainObject(message.decisionAnchor)) {
      throw new ProtocolError("invalid_decision_anchor", "decisionAnchor is required");
    }
    const anchorEndMs = requireFiniteTimestamp(
      message.decisionAnchor.endMs,
      "decisionAnchor.endMs",
    );
    if (!Array.isArray(message.allowedCalls) || !message.allowedCalls.length) {
      throw new ProtocolError("invalid_allowed_calls", "allowedCalls must contain an action");
    }
    inputSampleRate = ROUTE_INPUT_SAMPLE_RATES[route.id];
    decisionAnchorEndMs = anchorEndMs;
    startedAtMs = readNow();
    status = "starting";

    allowedCalls = [];
    allowedActionSet = new Set(
      message.allowedCalls.map((value) => {
        const validation = validateActionArguments(value);
        if (!validation.valid) {
          throw new ProtocolError(
            "invalid_allowed_calls",
            "allowedCalls contains invalid arguments",
          );
        }
        allowedCalls.push(validation.value);
        return canonicalAction(validation.value);
      }),
    );
    if (initialSourceAudioStartedAtMs !== null) {
      initializeSourceAudio(initialSourceAudioStartedAtMs);
    }

    const credentials = await credentialLoader(route);
    if (!credentials || typeof credentials.primary !== "string" || !credentials.primary) {
      throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
        fatal: true,
      });
    }
    secrets.push(credentials.primary);
    if (credentials.reasoner) secrets.push(credentials.reasoner);
    const apiKey =
      route.kind === "transcript-cascade" && credentials.reasoner
        ? credentials.reasoner
        : credentials.primary;

    const configuredClient = await clientFactory({
      routeId: route.id,
      apiKey,
      tool: ACTION_TOOL,
      websocketFactory: options.websocketFactory,
      fetchFactory: createTimedFetch(
        options.fetchFactory || globalThis.fetch,
        limits.providerRequestTimeoutMs,
      ),
      executeToolCall,
      now: readNow,
      onEvent: onProviderEvent,
      instructions: LISTENER_INSTRUCTIONS,
      backendInstructions: REASONER_INSTRUCTIONS,
    });
    client = configuredClient;
    if (client?.ready) {
      const readiness = await settleWithTimeout(client.ready, limits.startTimeoutMs);
      if (readiness.timedOut) {
        client.abort?.();
        throw new ProtocolError("provider_start_timeout", "Provider did not become ready in time", {
          fatal: true,
        });
      }
      if (readiness.error) throw readiness.error;
    }
    status = "ready";
    emitEnvelope("ready", {
      routeId: route.id,
      inputSampleRate,
      model: route.frontendModel || route.model || route.perceptionModel,
      ...(route.backendModel ? { backendModel: route.backendModel } : {}),
    });
    return { ok: true, status };
  }

  function sourceStarted(message) {
    requireActiveIdentity(message);
    const atMs = requireFiniteTimestamp(
      message.sourceAudioStartedAtMs ?? message.atMs,
      "sourceAudioStartedAtMs",
    );
    const initialized = initializeSourceAudio(atMs);
    if (initialized) {
      emitEnvelope("event", { event: { type: "source_audio_started", atMs } });
    }
    return { ok: true, initialized, sourceAudioStartedAtMs };
  }

  function appendAudio(message) {
    requireActiveIdentity(message);
    if (audioFinished) throw new ProtocolError("input_finished", "Audio input is already finished");
    const sequence = requireSequence(message.sequence);
    if (sequence !== nextAudioSequence) {
      throw new ProtocolError(
        "audio_sequence_mismatch",
        `Expected audio sequence ${nextAudioSequence}`,
      );
    }
    if (message.sampleRate !== inputSampleRate) {
      throw new ProtocolError(
        "audio_sample_rate_mismatch",
        `Audio sample rate must be ${inputSampleRate}`,
      );
    }
    const pcm = decodePcmBase64(message.pcmBase64, limits.maxAudioChunkBytes);
    if (audioBytes + pcm.byteLength > limits.maxAudioBytes) {
      throw new ProtocolError("audio_limit_reached", "Session PCM exceeds the audio limit", {
        fatal: true,
      });
    }
    const forwarded = route.kind === "direct-live-audio";
    if (forwarded) client.sendAudio(pcm);
    audioBytes += pcm.byteLength;
    nextAudioSequence += 1;
    emitEnvelope("event", {
      event: { type: "audio_receipt", sequence, byteLength: pcm.byteLength, forwarded },
    });
    return { ok: true, sequence };
  }

  function finishInput(message) {
    requireActiveIdentity(message);
    if (audioFinished) return { ok: true, alreadyFinished: true };
    if (typeof client.finishInput === "function") client.finishInput();
    audioFinished = true;
    emitEnvelope("event", {
      event: { type: "input_finished", audioChunks: nextAudioSequence, audioBytes },
    });
    return { ok: true, alreadyFinished: false };
  }

  async function submitFinalTranscript(message) {
    requireActiveIdentity(message);
    if (route.kind !== "transcript-cascade") {
      throw new ProtocolError("transcript_not_supported", "This route accepts live audio directly");
    }
    if (!audioFinished) {
      throw new ProtocolError(
        "input_not_finished",
        "Finish audio before submitting final transcript",
      );
    }
    if (!actionState || sourceAudioStartedAtMs === null) {
      throw new ProtocolError(
        "source_audio_not_started",
        "Record source audio start before submitting the final transcript",
      );
    }
    const sequence = requireSequence(message.sequence);
    if (nextTranscriptSequence > 0) {
      throw new ProtocolError(
        "final_transcript_already_submitted",
        "This route accepts one cumulative final transcript",
      );
    }
    if (sequence !== nextTranscriptSequence) {
      throw new ProtocolError(
        "transcript_sequence_mismatch",
        `Expected transcript sequence ${nextTranscriptSequence}`,
      );
    }
    if (typeof message.text !== "string" || !message.text.trim()) {
      throw new ProtocolError("invalid_transcript", "Final transcript must contain text");
    }
    if (message.text.length > limits.maxTranscriptCharacters) {
      throw new ProtocolError("transcript_too_large", "Final transcript exceeds the size limit");
    }
    const startMs = requireFiniteTimestamp(message.startMs, "startMs");
    const endMs = requireFiniteTimestamp(message.endMs, "endMs");
    if (endMs < startMs) {
      throw new ProtocolError("invalid_transcript_timing", "Transcript end precedes its start");
    }
    if (startMs > decisionAnchorEndMs || endMs < decisionAnchorEndMs) {
      throw new ProtocolError(
        "transcript_misses_decision_anchor",
        "Cumulative transcript timing must cover the decision anchor",
      );
    }
    nextTranscriptSequence += 1;
    const result = await client.submitFinalTranscript(message.text, {
      startMs,
      endMs,
      correlation: { runId, sessionId, transcriptSequence: sequence },
      correlationId: `${sessionId}:transcript:${sequence}`,
    });
    emitEnvelope("event", {
      event: { type: "transcript_submitted", sequence, startMs, endMs },
    });
    return { ok: true, result: sanitize(result, secrets) };
  }

  function snapshot() {
    return clone({
      schemaVersion: 1,
      protocolVersion: PROTOCOL_VERSION,
      runId,
      sessionId,
      fixtureId,
      routeId: route?.id || null,
      status,
      startedAtMs,
      sourceAudioStartedAtMs,
      decisionReadyAtMs,
      decisionAnchorEndMs,
      inputSampleRate,
      input: {
        audioChunks: nextAudioSequence,
        audioBytes,
        audioFinished,
        finalTranscripts: nextTranscriptSequence,
      },
      action: actionState?.snapshot() || null,
      events,
      communications,
      counters: {
        outboundEvents: outboundSequence,
        toolCalls: toolCalls.size,
        pendingCommunications: communicationWaiters.size,
        droppedEvents,
        droppedCommunications,
      },
    });
  }

  async function stop(message = null) {
    if (message) requireActiveIdentity(message, { allowClosed: true });
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      status = "stopping";
      const stopStartedAt = performance.now();
      const timeoutMs = Math.min(
        Number.isSafeInteger(message?.timeoutMs) && message.timeoutMs > 0
          ? message.timeoutMs
          : limits.stopTimeoutMs,
        limits.stopTimeoutMs,
      );
      if (!audioFinished && typeof client?.finishInput === "function") {
        try {
          client.finishInput();
          audioFinished = true;
        } catch (error) {
          emitError(new ProtocolError("finish_input_failed", errorDetail(error, secrets).message));
        }
      }
      let outcome = { ready: true, timedOut: false, required: false };
      if (route?.kind === "direct-live-audio" && audioFinished && sourceAudioStartedAtMs !== null) {
        outcome = {
          ...(await waitForExpectedOutcome(Math.max(1, timeoutMs - 750))),
          required: true,
        };
      }
      const providerTimeoutMs = Math.max(
        250,
        timeoutMs - Math.round(performance.now() - stopStartedAt),
      );
      let provider = { drained: true, timedOut: false };
      try {
        if (typeof client?.stop === "function") {
          provider = await client.stop({ timeoutMs: providerTimeoutMs });
        }
      } catch (error) {
        provider = { drained: false, timedOut: false, error: errorDetail(error, secrets).code };
      }
      const pendingDeliveries = [...communicationWaiters.values()].map((waiter) => waiter.delivery);
      const communicationTimeoutMs = Math.max(
        1,
        timeoutMs - Math.round(performance.now() - stopStartedAt),
      );
      const communicationsDrained = await waitForAll(pendingDeliveries, communicationTimeoutMs);
      if (!communicationsDrained.drained) cancelPendingCommunications("session_stop_timeout");
      if (provider.timedOut && typeof client?.abort === "function") client.abort();
      status = "closed";
      const finalSnapshot = snapshot();
      emitEnvelope(
        "complete",
        {
          reason: "stopped",
          drain: {
            outcome,
            provider: sanitize(provider, secrets),
            communications: communicationsDrained,
          },
          snapshot: finalSnapshot,
        },
        { record: false },
      );
      return { provider, communications: communicationsDrained, snapshot: finalSnapshot };
    })();
    return stopPromise;
  }

  function abort({ sendComplete = true, reason = "aborted" } = {}) {
    if (["aborted", "closed"].includes(status)) return snapshot();
    status = "aborted";
    cancelPendingCommunications(reason);
    cancelOutcomeWaiters();
    if (typeof client?.abort === "function") client.abort();
    const finalSnapshot = snapshot();
    if (sendComplete && runId && sessionId) {
      emitEnvelope(
        "complete",
        {
          reason: "aborted",
          drain: { provider: { drained: false }, communications: { drained: false } },
          snapshot: finalSnapshot,
        },
        { record: false },
      );
    }
    return finalSnapshot;
  }

  async function handleMessage(message) {
    try {
      const common = validateCommonEnvelope(message);
      let result;
      if (common.type === "start") result = await start(message);
      else if (common.type === "audio") result = appendAudio(message);
      else if (common.type === "source_started") result = sourceStarted(message);
      else if (common.type === "finish_input") result = finishInput(message);
      else if (common.type === "final_transcript") result = await submitFinalTranscript(message);
      else if (common.type === "communication_delivered") result = settleCommunication(message);
      else if (common.type === "snapshot") {
        requireActiveIdentity(message, { allowClosed: true });
        const value = snapshot();
        emitEnvelope(
          "event",
          { event: { type: "evidence_snapshot", snapshot: value } },
          { record: false },
        );
        result = value;
      } else if (common.type === "stop") result = await stop(message);
      else if (common.type === "abort") {
        requireActiveIdentity(message, { allowClosed: true });
        result = abort();
      } else {
        throw new ProtocolError("unknown_message_type", "Unknown protocol message type");
      }
      return { ok: true, result };
    } catch (error) {
      const startFailure = message?.type === "start";
      const detail = errorDetail(error, secrets);
      detail.fatal ||= startFailure;
      emitError(error, { fatal: detail.fatal });
      if (detail.fatal && status !== "new") abort({ sendComplete: false, reason: detail.code });
      return { ok: false, error: detail };
    }
  }

  async function handleRawMessage(raw) {
    try {
      return await handleMessage(parseProtocolMessage(raw, limits.maxMessageBytes));
    } catch (error) {
      emitError(error);
      return { ok: false, error: errorDetail(error, secrets) };
    }
  }

  return Object.freeze({
    handleMessage,
    handleRawMessage,
    snapshot,
    stop,
    abort,
    get status() {
      return status;
    },
  });
}
