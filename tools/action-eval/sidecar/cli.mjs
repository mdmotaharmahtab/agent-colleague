import { Buffer } from "node:buffer";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";

import { createActionSidecarServer } from "./server.mjs";

const CAPTURE_SYNTHETIC_PCM = process.env.USEFULNOTE_CAPTURE_SYNTHETIC_PCM === "1";
const SYNTHETIC_CAPTURE_DIRECTORY = path.resolve(".local/evidence/UN-007-live-audio-diagnostics");
export const MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES = 64;
export const SYNTHETIC_TOOL_LEDGER_SESSION_TTL_MS = 30 * 60 * 1000;
export const MAX_SYNTHETIC_INPUT_TRANSCRIPT_EVENTS = 4_096;
export const MAX_SYNTHETIC_INPUT_TRANSCRIPT_CHARACTERS = 128 * 1024;
const MAX_SYNTHETIC_TOOL_LEDGER_SESSIONS = 64;
const syntheticCaptures = new Map();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sessionKey(envelope) {
  if (typeof envelope?.runId !== "string" || typeof envelope?.sessionId !== "string") {
    return null;
  }
  return JSON.stringify([envelope.runId, envelope.sessionId]);
}

function toolEvent(envelope) {
  if (envelope?.type !== "event") return null;
  if (["tool_call_received", "tool_execution"].includes(envelope.event?.type)) {
    return { phase: envelope.event.type, event: envelope.event };
  }
  if (envelope.event?.type === "provider" && envelope.event.data?.type === "tool.result.sent") {
    return { phase: "tool.result.sent", event: envelope.event.data };
  }
  return null;
}

function callIdentity(envelope, event) {
  const candidates = [
    ["relatedCallId", event?.relatedCallId],
    ["relatedCallId", envelope?.event?.relatedCallId],
    ["relatedCallId", envelope?.relatedCallId],
    ["correlation.callId", event?.correlation?.callId],
    ["correlation.callId", envelope?.event?.correlation?.callId],
    ["correlation.callId", envelope?.correlation?.callId],
    ["applicationRequestId", event?.applicationRequestId],
    ["applicationRequestId", envelope?.event?.applicationRequestId],
    ["applicationRequestId", envelope?.applicationRequestId],
    ["eventId", envelope?.eventId],
  ];
  for (const [source, value] of candidates) {
    if (typeof value === "string" && value) return { value, source };
  }
  return null;
}

function toolObservation(envelope) {
  const selected = toolEvent(envelope);
  if (!selected) return null;
  const identity = callIdentity(envelope, selected.event);
  if (!identity) return null;
  const execution =
    selected.phase === "tool.result.sent" && selected.event.execution
      ? selected.event.execution
      : selected.event;
  const committedAtMs = Number.isFinite(execution?.committedAtMs)
    ? execution.committedAtMs
    : Number.isFinite(execution?.committedAt)
      ? execution.committedAt
      : null;
  const resultCode =
    selected.phase === "tool.result.sent"
      ? execution?.result?.code || execution?.error || (execution?.ok === true ? "ok" : null)
      : selected.event.resultCode || null;
  return {
    phase: selected.phase,
    callIdentity: identity.value,
    identitySource: identity.source,
    eventId: envelope.eventId || null,
    atMs: Number.isFinite(envelope.atMs) ? envelope.atMs : null,
    name: selected.event.name || null,
    ...(selected.phase === "tool_call_received"
      ? {
          providerArguments:
            selected.event.rawProviderArguments ??
            selected.event.providerArguments ??
            selected.event.arguments ??
            null,
          canonicalArguments: selected.event.canonicalArguments ?? selected.event.arguments ?? null,
          applicationInjections: selected.event.applicationInjections || {},
        }
      : {}),
    ...(selected.phase !== "tool_call_received"
      ? {
          resultCode,
          committedAtMs,
          committed:
            execution?.committed === true ||
            execution?.mutationApplied === true ||
            committedAtMs !== null,
          mutationApplied: execution?.mutationApplied === true,
        }
      : {}),
    ...(selected.phase === "tool.result.sent"
      ? {
          resultSent: true,
          result: execution?.result ?? null,
          error: execution?.error ?? null,
        }
      : {}),
    envelope: clone(envelope),
  };
}

export function createSyntheticToolCallLedger({
  maxEntries = MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES,
  sessionTtlMs = SYNTHETIC_TOOL_LEDGER_SESSION_TTL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 64) {
    throw new TypeError("Synthetic tool-call ledger maxEntries must be between 1 and 64");
  }
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1) {
    throw new TypeError("Synthetic tool-call ledger sessionTtlMs must be positive");
  }
  const sessions = new Map();

  function forgetSession(key) {
    const state = key ? sessions.get(key) : null;
    if (!state) return null;
    if (state.expirationTimer) clearTimeoutFn(state.expirationTimer);
    sessions.delete(key);
    return state;
  }

  function scheduleExpiration(key, state) {
    if (state.expirationTimer) clearTimeoutFn(state.expirationTimer);
    state.expirationTimer = setTimeoutFn(() => {
      if (sessions.get(key) === state) sessions.delete(key);
    }, sessionTtlMs);
    state.expirationTimer?.unref?.();
  }

  function resetSession(envelope) {
    const key = sessionKey(envelope);
    if (key) forgetSession(key);
  }

  function observe(envelope) {
    const key = sessionKey(envelope);
    const observation = toolObservation(envelope);
    if (!key || !observation) return false;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_SYNTHETIC_TOOL_LEDGER_SESSIONS) {
        forgetSession(sessions.keys().next().value);
      }
      state = {
        totalEnvelopes: 0,
        omittedEnvelopes: 0,
        observations: [],
        expirationTimer: null,
      };
      sessions.set(key, state);
    }
    state.totalEnvelopes += 1;
    scheduleExpiration(key, state);
    if (state.observations.length >= maxEntries) {
      state.omittedEnvelopes += 1;
      return true;
    }
    observation.ordinal = state.observations.length + 1;
    state.observations.push(observation);
    return true;
  }

  function completeSession(envelope) {
    const key = sessionKey(envelope);
    const state = key ? forgetSession(key) : null;
    const observations = state?.observations || [];
    const callsByIdentity = new Map();
    for (const observation of observations) {
      let call = callsByIdentity.get(observation.callIdentity);
      if (!call) {
        call = {
          callIdentity: observation.callIdentity,
          identitySources: [],
          name: observation.name,
          firstOrdinal: observation.ordinal,
          observations: [],
        };
        callsByIdentity.set(observation.callIdentity, call);
      }
      if (!call.name && observation.name) call.name = observation.name;
      if (!call.identitySources.includes(observation.identitySource)) {
        call.identitySources.push(observation.identitySource);
      }
      call.observations.push(observation);
    }
    const calls = [...callsByIdentity.values()];
    const pairedCalls = calls.filter((call) =>
      call.identitySources.some((source) => source !== "eventId"),
    ).length;
    const unpairedEnvelopes = observations.filter(
      (observation) => observation.identitySource === "eventId",
    ).length;
    const unresolvedCallGroups = calls.filter((call) =>
      call.identitySources.every((source) => source === "eventId"),
    ).length;
    const fullyObservedCalls = calls.filter((call) => {
      const phases = new Set(call.observations.map((observation) => observation.phase));
      return ["tool_call_received", "tool_execution", "tool.result.sent"].every((phase) =>
        phases.has(phase),
      );
    }).length;
    const expectedToolCalls = Number.isSafeInteger(envelope?.snapshot?.counters?.toolCalls)
      ? envelope.snapshot.counters.toolCalls
      : null;
    const cardinalityMismatch = expectedToolCalls !== null && expectedToolCalls !== pairedCalls;
    const omittedEnvelopes = state?.omittedEnvelopes || 0;
    const pairingComplete = unresolvedCallGroups === 0 && fullyObservedCalls === pairedCalls;
    return {
      schemaVersion: 1,
      maxEntries,
      totalEnvelopes: state?.totalEnvelopes || 0,
      retainedEnvelopes: observations.length,
      omittedEnvelopes,
      pairedCalls,
      fullyObservedCalls,
      unpairedEnvelopes,
      unresolvedCallGroups,
      pairingComplete,
      expectedToolCalls,
      cardinalityMismatch,
      retentionComplete: omittedEnvelopes === 0 && !cardinalityMismatch && pairingComplete,
      calls,
    };
  }

  return Object.freeze({
    observe,
    completeSession,
    resetSession,
    get activeSessions() {
      return sessions.size;
    },
  });
}

function inputTranscriptObservation(envelope, routeId = null) {
  if (envelope?.type !== "event" || envelope.event?.type !== "provider") return null;
  const data = envelope.event.data || {};
  if (data.type !== "input.transcript") return null;
  const effectiveRouteId = data.routeId || routeId;
  if (effectiveRouteId !== "openai-live-delegated") return null;

  const providerEventId = data.correlation?.providerEventId;
  const providerEventKey = data.providerEventKey;
  const identity =
    typeof providerEventId === "string" && providerEventId
      ? { source: "providerEventId", value: providerEventId }
      : typeof providerEventKey === "string" && providerEventKey
        ? { source: "providerEventKey", value: providerEventKey }
        : typeof envelope.eventId === "string" && envelope.eventId
          ? { source: "envelopeEventId", value: envelope.eventId }
          : null;
  return {
    routeId: effectiveRouteId,
    identity,
    invalid: typeof data.text !== "string" || data.truncated === true,
    fragment: {
      text: typeof data.text === "string" ? data.text : "",
      isFinal: data.isFinal === true,
      startMs: Number.isFinite(data.startMs) ? data.startMs : null,
      endMs: Number.isFinite(data.endMs) ? data.endMs : null,
    },
  };
}

/**
 * Diagnostic-only retention for the exact GPT-Live transcript stream. The
 * controller intentionally keeps only a 192-event operational snapshot, so
 * this ledger lives beside (not inside) production state and is emitted only
 * to the already-local synthetic diagnostic stdout stream.
 */
export function createSyntheticInputTranscriptLedger({
  maxEvents = MAX_SYNTHETIC_INPUT_TRANSCRIPT_EVENTS,
  maxCharacters = MAX_SYNTHETIC_INPUT_TRANSCRIPT_CHARACTERS,
  sessionTtlMs = SYNTHETIC_TOOL_LEDGER_SESSION_TTL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 4_096) {
    throw new TypeError("Synthetic input-transcript maxEvents must be between 1 and 4096");
  }
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 1 || maxCharacters > 128 * 1024) {
    throw new TypeError("Synthetic input-transcript maxCharacters must be between 1 and 131072");
  }
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1) {
    throw new TypeError("Synthetic input-transcript sessionTtlMs must be positive");
  }
  const sessions = new Map();

  function forgetSession(key) {
    const state = key ? sessions.get(key) : null;
    if (!state) return null;
    if (state.expirationTimer) clearTimeoutFn(state.expirationTimer);
    sessions.delete(key);
    return state;
  }

  function scheduleExpiration(key, state) {
    if (state.expirationTimer) clearTimeoutFn(state.expirationTimer);
    state.expirationTimer = setTimeoutFn(() => {
      if (sessions.get(key) === state) sessions.delete(key);
    }, sessionTtlMs);
    state.expirationTimer?.unref?.();
  }

  function newState(routeId) {
    return {
      routeId,
      totalEvents: 0,
      duplicateEvents: 0,
      characterCount: 0,
      fragments: [],
      identities: new Map(),
      failure: null,
      expirationTimer: null,
    };
  }

  function retainSession(key, state) {
    if (!sessions.has(key) && sessions.size >= MAX_SYNTHETIC_TOOL_LEDGER_SESSIONS) {
      forgetSession(sessions.keys().next().value);
    }
    sessions.set(key, state);
    scheduleExpiration(key, state);
    return state;
  }

  function resetSession(envelope) {
    const key = sessionKey(envelope);
    if (!key) return false;
    forgetSession(key);
    if (envelope?.routeId === "openai-live-delegated") {
      retainSession(key, newState(envelope.routeId));
    }
    return true;
  }

  function failRetention(state, code, message) {
    if (!state.failure) state.failure = { code, message };
    return state.failure;
  }

  function observe(envelope) {
    const key = sessionKey(envelope);
    if (!key) return { observed: false, failure: null, newFailure: false };
    let state = sessions.get(key);
    const observation = inputTranscriptObservation(envelope, state?.routeId || null);
    if (!observation) return { observed: false, failure: null, newFailure: false };
    if (!state) state = retainSession(key, newState(observation.routeId));
    state.totalEvents += 1;
    scheduleExpiration(key, state);
    if (state.failure) {
      return { observed: true, failure: state.failure, newFailure: false };
    }

    if (observation.invalid) {
      const failure = failRetention(
        state,
        "transcript_event_invalid",
        "GPT-Live input transcript event was truncated or did not contain text",
      );
      return { observed: true, failure, newFailure: true };
    }

    const signature = JSON.stringify(observation.fragment);
    if (observation.identity && state.identities.has(observation.identity.value)) {
      const prior = state.identities.get(observation.identity.value);
      if (prior.signature !== signature || prior.source !== observation.identity.source) {
        const failure = failRetention(
          state,
          "transcript_event_identity_conflict",
          "GPT-Live input transcript event identity changed payload",
        );
        return { observed: true, failure, newFailure: true };
      }
      state.duplicateEvents += 1;
      return { observed: true, duplicate: true, failure: null, newFailure: false };
    }

    if (state.fragments.length >= maxEvents) {
      const failure = failRetention(
        state,
        "transcript_event_limit_exceeded",
        `GPT-Live input transcript exceeds the ${maxEvents}-event diagnostic limit`,
      );
      return { observed: true, failure, newFailure: true };
    }
    if (state.characterCount + observation.fragment.text.length > maxCharacters) {
      const failure = failRetention(
        state,
        "transcript_too_large",
        `GPT-Live input transcript exceeds the ${maxCharacters}-character diagnostic limit`,
      );
      return { observed: true, failure, newFailure: true };
    }

    if (observation.identity) {
      state.identities.set(observation.identity.value, {
        source: observation.identity.source,
        signature,
      });
    }
    state.fragments.push(observation.fragment);
    state.characterCount += observation.fragment.text.length;
    return { observed: true, appended: true, failure: null, newFailure: false };
  }

  function completeSession(envelope) {
    const key = sessionKey(envelope);
    const state = key ? forgetSession(key) : null;
    const routeId = state?.routeId || envelope?.snapshot?.routeId || null;
    if (routeId !== "openai-live-delegated") return null;
    const fragments = state?.fragments || [];
    const failure =
      state?.failure ||
      (!state
        ? {
            code: "transcript_session_missing",
            message: "GPT-Live input transcript diagnostic session was not initialized",
          }
        : null);
    const totalEvents = state?.totalEvents || 0;
    const duplicateEvents = state?.duplicateEvents || 0;
    const retainedEvents = fragments.length;
    return {
      schemaVersion: 1,
      routeId,
      maxEvents,
      maxCharacters,
      totalEvents,
      retainedEvents,
      duplicateEvents,
      omittedEvents: Math.max(0, totalEvents - retainedEvents - duplicateEvents),
      identifiedEvents: state?.identities.size || 0,
      characterCount: state?.characterCount || 0,
      retentionComplete: !failure,
      error: failure,
      concatenatedText: fragments.map((fragment) => fragment.text).join(""),
      fragments,
    };
  }

  return Object.freeze({
    observe,
    completeSession,
    resetSession,
    get activeSessions() {
      return sessions.size;
    },
  });
}

function syntheticCaptureKey(runId, sessionId) {
  return `${runId}:${sessionId}`;
}

function captureSyntheticPcm(pcm, detail) {
  if (
    !CAPTURE_SYNTHETIC_PCM ||
    !Buffer.isBuffer(pcm) ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(detail?.runId || "") ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(detail?.sessionId || "") ||
    !Number.isSafeInteger(detail?.sequence) ||
    !Number.isSafeInteger(detail?.sampleRate)
  ) {
    return;
  }
  const key = syntheticCaptureKey(detail.runId, detail.sessionId);
  let capture = syntheticCaptures.get(key);
  if (!capture) {
    mkdirSync(SYNTHETIC_CAPTURE_DIRECTORY, { recursive: true });
    const absolutePath = path.join(
      SYNTHETIC_CAPTURE_DIRECTORY,
      `${detail.runId}-${detail.sessionId}.pcm16le`,
    );
    writeFileSync(absolutePath, pcm, { flag: "wx" });
    capture = {
      absolutePath,
      relativePath: path.relative(process.cwd(), absolutePath).replaceAll("\\", "/"),
      sampleRate: detail.sampleRate,
      bytes: pcm.byteLength,
    };
    syntheticCaptures.set(key, capture);
    return;
  }
  if (capture.sampleRate !== detail.sampleRate) return;
  appendFileSync(capture.absolutePath, pcm);
  capture.bytes += pcm.byteLength;
}

function syntheticCaptureFor(envelope) {
  const capture = syntheticCaptures.get(
    syntheticCaptureKey(envelope?.runId || "", envelope?.sessionId || ""),
  );
  return capture
    ? {
        pcmPath: capture.relativePath,
        sampleRate: capture.sampleRate,
        bytes: capture.bytes,
      }
    : null;
}

function counted(values) {
  return Object.fromEntries(
    [...new Set(values)]
      .sort()
      .map((value) => [value, values.filter((item) => item === value).length]),
  );
}

const OPERATIONAL_DRAIN_FIELDS = new Set([
  "required",
  "ready",
  "drained",
  "timedOut",
  "closeObserved",
  "cancelled",
  "count",
  "reason",
  "code",
  "reasoningTimedOut",
  "reasoningError",
]);
const OPERATIONAL_DRAIN_SECTIONS = new Set([
  "outcome",
  "perception",
  "provider",
  "communications",
  "capabilities",
  "calls",
  "finalization",
]);

function operationalDrain(value, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return null;
  const projected = {};
  for (const [key, child] of Object.entries(value)) {
    if (OPERATIONAL_DRAIN_FIELDS.has(key)) {
      if (["string", "boolean", "number"].includes(typeof child) || child === null) {
        projected[key] = child;
      }
    } else if (OPERATIONAL_DRAIN_SECTIONS.has(key)) {
      const nested = operationalDrain(child, depth + 1);
      if (nested) projected[key] = nested;
    }
  }
  return Object.keys(projected).length ? projected : null;
}

export function completionDiagnostic(
  envelope,
  {
    includeSyntheticArguments = process.env.USEFULNOTE_SYNTHETIC_DIAGNOSTICS === "1",
    syntheticToolCallLedger = null,
    syntheticInputTranscriptLedger = null,
  } = {},
) {
  const snapshot = envelope.snapshot || {};
  const providerTypes = [];
  const providerErrorCodes = [];
  const toolExecutions = [];
  const syntheticToolArguments = [];
  const syntheticInputTranscripts = [];
  for (const entry of snapshot.events || []) {
    if (entry?.event?.type === "provider") {
      const data = entry.event.data || {};
      if (typeof data.type === "string") providerTypes.push(data.type);
      if (data.type === "error" && typeof data.error?.code === "string") {
        providerErrorCodes.push(data.error.code);
      }
      if (
        includeSyntheticArguments &&
        data.type === "tool.call.completed" &&
        typeof data.arguments === "string"
      ) {
        try {
          syntheticToolArguments.push(JSON.parse(data.arguments));
        } catch {
          syntheticToolArguments.push({ parseError: true });
        }
      }
      if (
        includeSyntheticArguments &&
        data.type === "input.transcript" &&
        typeof data.text === "string" &&
        data.text.trim()
      ) {
        syntheticInputTranscripts.push({
          text: data.text,
          isFinal: data.isFinal === true,
          startMs: Number.isFinite(data.startMs) ? data.startMs : null,
          endMs: Number.isFinite(data.endMs) ? data.endMs : null,
        });
      }
    }
    if (entry?.event?.type === "tool_execution") {
      const identity = callIdentity(entry, entry.event);
      toolExecutions.push({
        callId: identity?.value || null,
        name: entry.event.name || null,
        resultCode: entry.event.resultCode || null,
        committed:
          entry.event.committed === true ||
          entry.event.mutationApplied === true ||
          Number.isFinite(entry.event.committedAtMs),
        mutationApplied: entry.event.mutationApplied === true,
      });
    }
  }
  const state = snapshot.action || {};
  return {
    stage: "sidecar_session_complete",
    routeId: snapshot.routeId || null,
    taskKind: snapshot.taskKind || null,
    fixtureId: snapshot.fixtureId || null,
    companionBinding: snapshot.companionBinding || null,
    ...(includeSyntheticArguments
      ? { applicationContext: snapshot.applicationContext || null }
      : {}),
    providerEvents: snapshot.counters?.providerEvents || counted(providerTypes),
    generatedAudioBytesDropped: snapshot.counters?.generatedAudioBytesDropped || 0,
    providerErrorCodes: [...new Set(providerErrorCodes)].sort(),
    toolExecutions,
    input: {
      ...(snapshot.input || {}),
      sampleRate: snapshot.inputSampleRate || null,
      observedPcmDurationMs:
        Number.isFinite(snapshot.input?.audioBytes) && snapshot.inputSampleRate
          ? Math.round((snapshot.input.audioBytes * 1000) / (2 * snapshot.inputSampleRate))
          : null,
      sourceAudioStartedAtMs: snapshot.sourceAudioStartedAtMs || null,
      decisionReadyAtMs: snapshot.decisionReadyAtMs || null,
      decisionAnchorEndMs: snapshot.decisionAnchorEndMs || null,
    },
    counters: snapshot.counters || null,
    ...(includeSyntheticArguments
      ? {
          syntheticToolArguments,
          syntheticInputTranscript:
            syntheticInputTranscriptLedger?.concatenatedText ??
            syntheticInputTranscripts.map((fragment) => fragment.text).join(""),
          syntheticInputTranscripts:
            syntheticInputTranscriptLedger?.fragments ?? syntheticInputTranscripts,
          inputTranscriptLedger: syntheticInputTranscriptLedger,
          toolCallLedger: syntheticToolCallLedger,
        }
      : {}),
    state: {
      tool: state.tool || null,
      attempts: (state.attempts || []).map((attempt) => {
        const mutationApplied =
          attempt.committed === true ||
          attempt.mutated === true ||
          attempt.mutationApplied === true;
        return {
          callId:
            typeof attempt.relatedCallId === "string"
              ? attempt.relatedCallId
              : typeof attempt.applicationRequestId === "string"
                ? attempt.applicationRequestId
                : null,
          name: attempt.name || attempt.tool || state.tool || null,
          resultCode: attempt.code || null,
          committed: attempt.committed === true || mutationApplied,
          mutationApplied,
          mutated: mutationApplied,
        };
      }),
      counters: state.counters || state.state?.counters || null,
    },
    communications: (snapshot.communications || []).map((entry) => ({
      kind: entry.kind,
      status: entry.status,
    })),
    drain: includeSyntheticArguments ? envelope.drain || null : operationalDrain(envelope.drain),
  };
}

export async function startActionSidecarCli() {
  const includeSyntheticArguments = process.env.USEFULNOTE_SYNTHETIC_DIAGNOSTICS === "1";
  const syntheticToolCallLedger = createSyntheticToolCallLedger();
  const syntheticInputTranscriptLedger = includeSyntheticArguments
    ? createSyntheticInputTranscriptLedger()
    : null;
  const server = await createActionSidecarServer({
    onPcmChunk: captureSyntheticPcm,
    onEnvelope(envelope) {
      if (includeSyntheticArguments && envelope?.type === "ready") {
        syntheticToolCallLedger.resetSession(envelope);
        syntheticInputTranscriptLedger.resetSession(envelope);
      }
      if (includeSyntheticArguments) syntheticToolCallLedger.observe(envelope);
      const transcriptObservation = includeSyntheticArguments
        ? syntheticInputTranscriptLedger.observe(envelope)
        : null;
      if (transcriptObservation?.newFailure) {
        process.stdout.write(
          `${JSON.stringify({
            stage: "sidecar_synthetic_diagnostic_error",
            runId: envelope.runId || null,
            sessionId: envelope.sessionId || null,
            diagnostic: "gpt_live_input_transcript",
            code: transcriptObservation.failure.code,
            message: transcriptObservation.failure.message,
          })}\n`,
        );
      }
      if (envelope?.type === "complete") {
        const toolCallLedger = includeSyntheticArguments
          ? syntheticToolCallLedger.completeSession(envelope)
          : null;
        const inputTranscriptLedger = includeSyntheticArguments
          ? syntheticInputTranscriptLedger.completeSession(envelope)
          : null;
        process.stdout.write(
          `${JSON.stringify(
            completionDiagnostic(envelope, {
              includeSyntheticArguments,
              syntheticToolCallLedger: toolCallLedger,
              syntheticInputTranscriptLedger: inputTranscriptLedger,
            }),
          )}\n`,
        );
      } else if (
        includeSyntheticArguments &&
        envelope?.type === "event" &&
        envelope.event?.type === "input_finished"
      ) {
        process.stdout.write(
          `${JSON.stringify({
            stage: "sidecar_synthetic_input_finished",
            runId: envelope.runId || null,
            sessionId: envelope.sessionId || null,
            audioChunks: envelope.event.audioChunks || 0,
            audioBytes: envelope.event.audioBytes || 0,
            audioEnergy: envelope.event.audioEnergy || null,
            syntheticCapture: syntheticCaptureFor(envelope),
          })}\n`,
        );
      } else if (envelope?.type === "error") {
        process.stdout.write(
          `${JSON.stringify({
            stage: "sidecar_session_error",
            code: envelope.code || "sidecar_error",
            // Already redacted of route secrets by the controller.
            message: typeof envelope.message === "string" ? envelope.message.slice(0, 512) : null,
            fatal: envelope.fatal === true,
          })}\n`,
        );
        if (includeSyntheticArguments && envelope.fatal === true) {
          syntheticToolCallLedger.resetSession(envelope);
          syntheticInputTranscriptLedger.resetSession(envelope);
        }
      }
    },
  });
  process.stdout.write(`UsefulNote action sidecar listening at ${server.url}\n`);

  // The dashboard rides along with the sidecar so one process serves both the
  // meeting sessions and the pages that show them. Best effort: a port clash
  // is reported and the sidecar keeps running. USEFULNOTE_DASHBOARD=0 disables it.
  let dashboard = null;
  if (process.env.USEFULNOTE_DASHBOARD !== "0") {
    try {
      const { startDashboardServer } = await import("../../dashboard/server.mjs");
      // UN-285: teammate seats (a teammate's own browser window) are driven from
      // the dashboard's Teammates page through this helper.
      const { createSeatManager } = await import("./teammate-seats.mjs");
      // A teammate seat's own listening session normally runs on the default
      // engine; USEFULNOTE_SEAT_ENGINE picks another route (for example to try a
      // different provider).
      dashboard = await startDashboardServer({
        seats: createSeatManager(
          process.env.USEFULNOTE_SEAT_ENGINE
            ? { engineSetting: process.env.USEFULNOTE_SEAT_ENGINE }
            : {},
        ),
      });
      process.stdout.write(`UsefulNote dashboard at ${dashboard.url}\n`);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ stage: "dashboard_unavailable", message: String(error?.message || error).slice(0, 200) })}\n`,
      );
    }
  }

  let closing = false;
  async function close(signal) {
    if (closing) return;
    closing = true;
    dashboard?.server.close();
    const outcome = await server.close();
    process.stdout.write(
      `UsefulNote action sidecar stopped after ${signal}${outcome.timedOut ? " (forced transport close)" : ""}\n`,
    );
    process.exitCode = outcome.timedOut ? 1 : 0;
  }

  process.once("SIGINT", () => void close("SIGINT"));
  process.once("SIGTERM", () => void close("SIGTERM"));
  return server;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) await startActionSidecarCli();
