// One session per meeting connection: receives the extension's protocol
// messages (start, audio, stop, ...), wires the helper modules together, and
// owns the session lifecycle from Start through Stop or Abort. The exported
// constants and helpers are the helper program's public API.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { createActionClient } from "./direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_BINDING,
  GENERAL_MEETING_COMPANION_PROMPT,
  GENERAL_MEETING_TOOL_CATALOG,
  sha256Value,
} from "./general-meeting-companion.mjs";
import { CREATE_MEETING_SUMMARY_TOOL } from "./meeting-summary.mjs";
import { createSafeLocalSession as createSafeLocalCapabilitySession } from "../tools/capability-runtime/safe-local-session.mjs";
import "../extension/src/action-state.js";

import {
  PROTOCOL_VERSION,
  ProtocolError,
  boundedLimits,
  parseProtocolMessage,
  requireFiniteTimestamp,
  requireId,
  validateCommonEnvelope,
} from "./protocol.mjs";
import { createCascadePerception } from "./perception.mjs";
import { createMeetingRecorder, normalizeCaptionLines } from "./meeting-record.mjs";
import { DEFAULT_PROJECT_ROOT, createFileCredentialLoader } from "./credentials.mjs";
import { clone, errorDetail, sanitize } from "./redaction.mjs";
import {
  ROUTE_INPUT_SAMPLE_RATES,
  SESSION_MODES,
  TASK_KINDS,
  buildMeetingCompanionInstructions,
  buildSafeLocalCompanionInstructions,
  lookupRoute,
  normalizeApplicationContext,
  optionalMeetingCode,
  readDecisionAnchors,
  requireAllowedCallsShape,
  requireKnownMode,
  requireKnownTaskKind,
  requireLiveStartShape,
} from "./session-start.mjs";
import { createTimedFetch, waitForAll } from "./timeouts.mjs";
import { createCommunicationDelivery } from "./delivery.mjs";
import { createEnvelopeEmitter } from "./outbound.mjs";
import { createProviderEventHandler } from "./provider-events.mjs";
import { TOOL_NAME, createMeetingActions } from "./meeting-actions.mjs";
import { createToolCallQueue } from "./tool-call-queue.mjs";
import { createSafeLocalCalls } from "./safe-local-calls.mjs";
import { reconcileGptLiveEndOfInput, reconcileSafeLocalEndOfInput } from "./reconciliation.mjs";
import { createAudioIntake } from "./audio-intake.mjs";
import { createCascadeInput } from "./transcript-cascade.mjs";
import { openProviderClients } from "./provider-clients.mjs";
import {
  createOutcomeWaiters,
  expectedOutcomeContract as outcomeContractFor,
} from "./outcomes.mjs";

export {
  acknowledgementForAction,
  completionForAction,
  describeWriteArguments,
  naturalizeProviderText,
  safeLocalWriteConfirmation,
  safeLocalWriteFailure,
} from "./chat-text.mjs";
export { createFileCredentialLoader } from "./credentials.mjs";
export {
  ROUTE_INPUT_SAMPLE_RATES,
  SESSION_MODES,
  TASK_KINDS,
  buildMeetingCompanionInstructions,
  normalizeApplicationContext,
} from "./session-start.mjs";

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

export const GENERAL_MEETING_STOP_TIMEOUT_MS = 120_000;
// Safe-local sessions add end-of-input reconciliation and reopened-file
// finalization before the completion message, so their Stop budget is longer.
export const SAFE_LOCAL_STOP_TIMEOUT_MS = 240_000;

// The Stop budget: what the extension asked for, capped by the task kind's limit.
function stopTimeoutFor(taskKind, limits, requestedMs) {
  const stopTimeoutLimitMs =
    taskKind === TASK_KINDS.safeLocalTools
      ? SAFE_LOCAL_STOP_TIMEOUT_MS
      : taskKind === TASK_KINDS.generalMeetingCompanion
        ? GENERAL_MEETING_STOP_TIMEOUT_MS
        : limits.stopTimeoutMs;
  return Math.min(
    Number.isSafeInteger(requestedMs) && requestedMs > 0 ? requestedMs : stopTimeoutLimitMs,
    stopTimeoutLimitMs,
  );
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
  const perceptionFactory = options.perceptionFactory || createCascadePerception;
  const capabilitySessionFactory =
    options.capabilitySessionFactory || createSafeLocalCapabilitySession;
  if (typeof capabilitySessionFactory !== "function") {
    throw new TypeError("capabilitySessionFactory must be a function");
  }
  const credentialLoader =
    options.credentialLoader || createFileCredentialLoader({ projectRoot: options.projectRoot });
  const limits = boundedLimits(options.limits);
  const onPcmChunk = typeof options.onPcmChunk === "function" ? options.onPcmChunk : null;

  let status = "new";
  let runId = null;
  let sessionId = null;
  let route = null;
  let client = null;
  let providerTools = GENERAL_MEETING_TOOL_CATALOG;
  let taskKind = TASK_KINDS.actionItem;
  let sessionMode = SESSION_MODES.fixture;
  let fixtureId = null;
  let applicationContext = null;
  let providerInstructions = GENERAL_MEETING_COMPANION_PROMPT;
  let decisionAnchorEndMs = null;
  let sourceAudioStartedAtMs = null;
  let decisionReadyAtMs = null;
  let startedAtMs = null;
  let inputSampleRate = null;
  let stopPromise = null;
  let abortPromise = null;
  let terminalCompleteEmitted = false;
  const secrets = [];
  const providerAbortController = new globalThis.AbortController();
  const capabilityAbortController = new globalThis.AbortController();
  // One durable local record per meeting for the dashboard. Created at
  // start unless the host disables it; every write is guarded inside the recorder.
  let recorder = null;
  let meetingCode = null;

  // Read-only view of the session facts the helper modules read. Only this
  // controller changes them.
  const session = Object.freeze({
    get runId() {
      return runId;
    },
    get sessionId() {
      return sessionId;
    },
    get status() {
      return status;
    },
    get route() {
      return route;
    },
    get inputSampleRate() {
      return inputSampleRate;
    },
    get taskKind() {
      return taskKind;
    },
    get sessionMode() {
      return sessionMode;
    },
    get decisionAnchorEndMs() {
      return decisionAnchorEndMs;
    },
    get sourceAudioStartedAtMs() {
      return sourceAudioStartedAtMs;
    },
    get decisionReadyAtMs() {
      return decisionReadyAtMs;
    },
    get terminalCompleteEmitted() {
      return terminalCompleteEmitted;
    },
  });

  // Outbound envelopes, and the chat lines John asks the extension to post.
  const outbound = createEnvelopeEmitter({
    send: options.send,
    limits,
    readNow,
    secrets,
    session,
    getRecorder: () => recorder,
  });
  const { eventId, emitEnvelope, emitError } = outbound;
  const delivery = createCommunicationDelivery({
    limits,
    readNow,
    eventId,
    emitEnvelope,
    onSettled: () => notifyOutcomeWaiters(),
  });
  const requestCommunication = delivery.request;
  // Stop waits here until the task kind's expected outcome is reached.
  const outcomeWaiters = createOutcomeWaiters(() => expectedOutcomeReady());
  const notifyOutcomeWaiters = outcomeWaiters.notify;
  const waitForExpectedOutcome = outcomeWaiters.wait;

  // What the model sends: events, and tool calls, run one at a time by the
  // handler for this session's task kind (see runToolCall).
  const providerEvents = createProviderEventHandler({
    session,
    secrets,
    readNow,
    getRecorder: () => recorder,
    emitEnvelope,
    emitError,
    requestCommunication,
    expectedOutcomeContract,
  });
  const onProviderEvent = providerEvents.onProviderEvent;
  const meetingActions = createMeetingActions({
    session,
    readNow,
    emitEnvelope,
    requestCommunication,
    notifyOutcomeWaiters,
    expectedOutcomeContract,
  });
  const safeLocal = createSafeLocalCalls({
    session,
    readNow,
    emitEnvelope,
    emitError,
    requestCommunication,
    capabilityAbortController,
  });
  const toolCallQueue = createToolCallQueue({
    limits,
    run: runToolCall,
    refusesNewCalls: () =>
      [TASK_KINDS.safeLocalTools, TASK_KINDS.generalMeetingCompanion].includes(taskKind) &&
      ["aborted", "closed"].includes(status),
  });
  const executeToolCall = toolCallQueue.execute;
  const drainToolCallChain = toolCallQueue.drain;

  // Meeting audio coming in, and on cascade routes the speech-to-text side.
  const audio = createAudioIntake(limits);
  const cascade = createCascadeInput({
    session,
    limits,
    secrets,
    emitEnvelope,
    emitError,
    onProviderEvent,
    requireActiveIdentity,
    getClient: () => client,
    audio,
    hasDecisionState: meetingActions.hasDecisionState,
    abortProvider: () => providerAbortController.abort(),
  });

  function readNow() {
    const value = Number(now());
    if (!Number.isFinite(value) || value < 0) {
      throw new ProtocolError("clock_invalid", "Clock returned an invalid timestamp", {
        fatal: true,
      });
    }
    return value;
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

  async function runToolCall(call) {
    if (taskKind === TASK_KINDS.safeLocalTools) return safeLocal.runCall(call);
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      return meetingActions.runGeneralCall(call);
    }
    return meetingActions.runActionCall(call);
  }

  function settleCommunication(message) {
    requireActiveIdentity(message);
    return delivery.settle(message);
  }

  function cancelPendingCommunications(reason) {
    providerEvents.discardPendingRemark();
    delivery.cancelPending(reason);
  }

  function expectedOutcomeContract() {
    return outcomeContractFor({ taskKind, sessionMode, fixtureId });
  }

  function expectedOutcomeReady() {
    const communications = delivery.communications;
    if (taskKind === TASK_KINDS.safeLocalTools) return safeLocal.outcomeReady(communications);
    return meetingActions.outcomeReady(communications, delivery.hasPendingRequired);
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
    meetingActions.startDecisions();
    return true;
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
    taskKind = message.taskKind ?? TASK_KINDS.actionItem;
    requireKnownTaskKind(taskKind);
    route = lookupRoute(message.routeId);
    sessionMode = message.mode === undefined ? SESSION_MODES.fixture : message.mode;
    requireKnownMode(sessionMode);
    const live = sessionMode === SESSION_MODES.live;
    requireLiveStartShape(message, { live, taskKind });
    fixtureId = live ? null : requireId(message.fixtureId, "fixtureId");
    applicationContext = normalizeApplicationContext(message.applicationContext);
    providerInstructions =
      taskKind === TASK_KINDS.safeLocalTools
        ? buildSafeLocalCompanionInstructions(applicationContext)
        : buildMeetingCompanionInstructions(applicationContext);
    const initialSourceAudioStartedAtMs =
      message.sourceAudioStartedAtMs === undefined
        ? null
        : requireFiniteTimestamp(message.sourceAudioStartedAtMs, "sourceAudioStartedAtMs");
    const { anchorEndMs, progressiveAnchors } = readDecisionAnchors(message, { live, taskKind });
    requireAllowedCallsShape(message, { live, taskKind });
    inputSampleRate = ROUTE_INPUT_SAMPLE_RATES[route.id];
    decisionAnchorEndMs = anchorEndMs;
    safeLocal.setProgressiveAnchors(progressiveAnchors);
    startedAtMs = readNow();
    status = "starting";
    meetingCode = optionalMeetingCode(message.meetingCode);
    if (options.meetingRecords === true) {
      try {
        recorder = createMeetingRecorder({
          root: options.meetingRecordRoot,
          projectRoot: options.projectRoot || DEFAULT_PROJECT_ROOT,
          runId,
          sessionId,
          meetingCode,
          applicationContext,
          routeId: route.id,
          taskKind,
          startedAtMs,
          now: readNow,
          snapshot: () => snapshot(),
        });
      } catch {
        recorder = null;
      }
    }

    const requireStartActive = () => {
      if (status !== "starting" || providerAbortController.signal.aborted) {
        throw new ProtocolError("start_cancelled", "Provider start was cancelled", { fatal: true });
      }
    };

    if (taskKind === TASK_KINDS.safeLocalTools) {
      providerTools = await safeLocal.openSession({
        capabilitySessionFactory,
        projectRoot: options.projectRoot || DEFAULT_PROJECT_ROOT,
        requireStartActive,
      });
    } else {
      meetingActions.expectCalls(message, { live });
      if (taskKind !== TASK_KINDS.generalMeetingCompanion) {
        // The action-item and summary tasks check a summary in the
        // meeting-summary format, so the model is offered that format, not the
        // companion catalog's differently shaped tool of the same name.
        const catalog = GENERAL_MEETING_TOOL_CATALOG.map((tool) =>
          tool.name === CREATE_MEETING_SUMMARY_TOOL.name ? CREATE_MEETING_SUMMARY_TOOL : tool,
        );
        // A live session accepts only its task's own tool, so it offers only
        // that one. A recording keeps the whole catalog: its fingerprint names it.
        const acceptedTool =
          taskKind === TASK_KINDS.meetingSummary ? CREATE_MEETING_SUMMARY_TOOL.name : TOOL_NAME;
        providerTools = live ? catalog.filter((tool) => tool.name === acceptedTool) : catalog;
      }
    }
    if (initialSourceAudioStartedAtMs !== null) {
      initializeSourceAudio(initialSourceAudioStartedAtMs);
    }

    await openProviderClients({
      route,
      credentialLoader,
      secrets,
      requireStartActive,
      startTimeoutMs: limits.startTimeoutMs,
      openPerception: (apiKey) =>
        perceptionFactory({
          routeId: route.id,
          apiKey,
          sampleRate: inputSampleRate,
          sessionId,
          maxTranscriptCharacters: limits.maxTranscriptCharacters,
          signal: providerAbortController.signal,
          onTranscript: cascade.onTranscript,
          onError: cascade.onError,
        }),
      openClient: (apiKey) =>
        clientFactory({
          routeId: route.id,
          apiKey,
          tools: providerTools,
          websocketFactory: options.websocketFactory,
          fetchFactory: createTimedFetch(
            options.fetchFactory || globalThis.fetch,
            limits.providerRequestTimeoutMs,
            providerAbortController.signal,
          ),
          executeToolCall,
          now: readNow,
          onEvent: onProviderEvent,
          maxTranscriptCharacters: limits.maxTranscriptCharacters,
          transcriptQuietIntervalMs: options.gptLiveTranscriptQuietIntervalMs,
          instructions: providerInstructions,
          // GPT-Live delegates reasoning to Responses. Pass the exact same detailed
          // companion contract explicitly so the backend can never fall back to a
          // legacy one-action prompt while the frontend appears correctly bound.
          backendInstructions: providerInstructions,
        }),
      onPerceptionClient: cascade.setPerceptionClient,
      onClient: (value) => {
        client = value;
      },
    });
    requireStartActive();
    status = "ready";
    const perceptionClient = cascade.perceptionClient;
    emitEnvelope("ready", {
      routeId: route.id,
      taskKind,
      inputSampleRate,
      model: route.frontendModel || route.model || route.perceptionModel,
      ...(route.backendModel ? { backendModel: route.backendModel } : {}),
      ...(perceptionClient
        ? {
            perception: {
              provider: perceptionClient.provider,
              model: perceptionClient.model,
              inputSampleRate: perceptionClient.sampleRate,
              location: "loopback-sidecar",
            },
          }
        : {}),
      companionBinding: companionBinding(),
      ...(taskKind === TASK_KINDS.safeLocalTools
        ? {
            capability: {
              grantProfileId: safeLocal.grantProfileId,
              providerTools: safeLocal.providerToolNames(),
            },
          }
        : {}),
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
    recorder?.noteSourceAudioStarted(atMs);
    if (initialized) {
      emitEnvelope("event", { event: { type: "source_audio_started", atMs } });
    }
    return { ok: true, initialized, sourceAudioStartedAtMs };
  }

  function appendAudio(message) {
    requireActiveIdentity(message);
    const { sequence, pcm } = audio.acceptChunk(message, inputSampleRate);
    const audioTarget = route.kind === "transcript-cascade" ? cascade.perceptionClient : client;
    const forwarded = Boolean(audioTarget);
    if (audioTarget) audioTarget.sendAudio(pcm);
    if (onPcmChunk) {
      try {
        onPcmChunk(Buffer.from(pcm), {
          runId,
          sessionId,
          sequence,
          sampleRate: inputSampleRate,
        });
      } catch {
        // Optional local diagnostics must never change provider transport behavior.
      }
    }
    audio.recordChunk(pcm);
    // The rolling byte count and SHA bind input exactly; retaining one receipt
    // per audio frame would evict the semantically important end-of-run events.
    emitEnvelope(
      "event",
      { event: { type: "audio_receipt", sequence, byteLength: pcm.byteLength, forwarded } },
      { record: false },
    );
    return { ok: true, sequence };
  }

  function finishInput(message) {
    requireActiveIdentity(message);
    if (audio.finished) return { ok: true, alreadyFinished: true };
    if (route.kind === "direct-live-audio" && typeof client.finishInput === "function") {
      client.finishInput();
    }
    audio.finish();
    emitEnvelope("event", {
      event: {
        type: "input_finished",
        audioChunks: audio.chunks,
        audioBytes: audio.bytes,
        audioEnergy: audio.energySnapshot(),
      },
    });
    return { ok: true, alreadyFinished: false };
  }

  function reconciliationContext() {
    return {
      client,
      route,
      secrets,
      emitError,
      drainToolCalls: drainToolCallChain,
      abortProvider: () => providerAbortController.abort(),
    };
  }

  // Binds the model instructions (and for safe-local sessions the granted
  // tools) that this session runs with, by hash.
  function companionBinding() {
    const providerInstructionsSha256 = createHash("sha256")
      .update(providerInstructions, "utf8")
      .digest("hex");
    return taskKind === TASK_KINDS.safeLocalTools && safeLocal.hasSession()
      ? safeLocal.companionBinding(providerInstructionsSha256)
      : {
          ...GENERAL_MEETING_COMPANION_BINDING,
          // Fingerprint the tools this session actually offered the model.
          toolCatalogSha256: sha256Value(providerTools),
          providerInstructionsSha256,
        };
  }

  function snapshot() {
    return clone({
      schemaVersion: 1,
      protocolVersion: PROTOCOL_VERSION,
      runId,
      sessionId,
      mode: sessionMode,
      fixtureId,
      taskKind,
      applicationContext,
      companionBinding: companionBinding(),
      routeId: route?.id || null,
      meetingCode,
      meetingRecord: recorder ? recorder.summary() : null,
      status,
      startedAtMs,
      sourceAudioStartedAtMs,
      decisionReadyAtMs,
      decisionAnchorEndMs,
      inputSampleRate,
      input: {
        audioChunks: audio.chunks,
        audioBytes: audio.bytes,
        pcmSha256: audio.pcmSha256,
        audioFinished: audio.finished,
        audioEnergy: audio.energySnapshot(),
        finalTranscripts: cascade.transcriptsSubmitted,
        finalTranscriptSource: cascade.transcriptSource,
      },
      perception: cascade.perceptionClient?.snapshot?.() || null,
      action: meetingActions.snapshotAction(),
      ...(taskKind === TASK_KINDS.safeLocalTools
        ? {
            capability: safeLocal.snapshot(),
          }
        : {}),
      events: outbound.events,
      communications: delivery.communications,
      counters: {
        outboundEvents: outbound.outboundSequence,
        toolCalls: toolCallQueue.size,
        pendingCommunications: delivery.pendingCount,
        droppedEvents: outbound.droppedEvents,
        droppedCommunications: delivery.droppedCommunications,
        providerEvents: { ...providerEvents.providerEventCounts },
        generatedAudioBytesDropped: providerEvents.generatedAudioBytesDropped,
      },
    });
  }

  async function stop(message = null) {
    if (message) requireActiveIdentity(message, { allowClosed: true });
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      status = "stopping";
      const stopStartedAt = performance.now();
      const timeoutMs = stopTimeoutFor(taskKind, limits, message?.timeoutMs);
      // What is left of the Stop budget; each phase below takes from it.
      const remainingMs = () => timeoutMs - Math.round(performance.now() - stopStartedAt);
      if (!audio.finished) {
        try {
          if (route?.kind === "direct-live-audio" && typeof client?.finishInput === "function") {
            client.finishInput();
          }
          audio.finish();
        } catch (error) {
          emitError(new ProtocolError("finish_input_failed", errorDetail(error, secrets).message));
        }
      }
      const perception = await cascade.finishAtStop(remainingMs);
      let reconciliation = { required: false, attempted: false };
      if (
        taskKind === TASK_KINDS.generalMeetingCompanion &&
        route?.id === "openai-live-delegated" &&
        audio.finished &&
        sourceAudioStartedAtMs !== null
      ) {
        reconciliation = await reconcileGptLiveEndOfInput(Math.max(1, remainingMs()), {
          ...reconciliationContext(),
          taskKind,
          expectedNames: meetingActions.expectedCallNames(),
          committedCalls: meetingActions.committedGeneralCalls,
        });
      } else if (
        taskKind === TASK_KINDS.safeLocalTools &&
        route?.id === "openai-live-delegated" &&
        audio.finished &&
        sourceAudioStartedAtMs !== null
      ) {
        reconciliation = await reconcileSafeLocalEndOfInput(Math.max(1, remainingMs()), {
          ...reconciliationContext(),
          committedReceipts: safeLocal.committedReceipts,
        });
      }
      let outcome = { ready: true, timedOut: false, required: false };
      if (
        reconciliation.required === true &&
        reconciliation.ready !== true &&
        reconciliation.nonFatal !== true
      ) {
        outcome = {
          ready: false,
          timedOut: reconciliation.timedOut === true,
          required: true,
          reason: reconciliation.error || "end_of_input_reconciliation_incomplete",
        };
      } else if (
        taskKind !== TASK_KINDS.safeLocalTools &&
        audio.finished &&
        sourceAudioStartedAtMs !== null &&
        (route?.kind === "direct-live-audio" || cascade.transcriptsSubmitted > 0)
      ) {
        outcome = {
          ...(await waitForExpectedOutcome(Math.max(1, remainingMs() - 500))),
          required: true,
        };
      } else if (route?.kind === "transcript-cascade") {
        outcome = {
          ready: false,
          timedOut: false,
          required: true,
          reason: cascade.perceptionFailure ? "perception_failed" : "final_transcript_unavailable",
        };
      }
      const providerRemainingMs = Math.max(1, remainingMs());
      const providerTimeoutMs =
        taskKind === TASK_KINDS.safeLocalTools
          ? Math.max(1, providerRemainingMs - Math.min(5_000, Math.floor(timeoutMs / 2)))
          : Math.max(250, providerRemainingMs);
      let provider = { drained: true, timedOut: false };
      try {
        if (typeof client?.stop === "function") {
          provider = await client.stop({ timeoutMs: providerTimeoutMs });
        }
      } catch (error) {
        provider = { drained: false, timedOut: false, error: errorDetail(error, secrets).code };
      }
      let capabilityDrain = { required: false, drained: true, timedOut: false, count: 0 };
      let capabilityFinalization = { required: false, ready: true, timedOut: false };
      if (taskKind === TASK_KINDS.safeLocalTools) {
        ({ capabilityDrain, capabilityFinalization } = await safeLocal.drainAndFinalize({
          provider,
          remainingMs,
          drainToolCalls: drainToolCallChain,
        }));
        if (capabilityFinalization.ready) {
          outcome = {
            ...(await waitForExpectedOutcome(Math.max(1, remainingMs()))),
            required: true,
          };
        } else {
          outcome = {
            ready: false,
            timedOut: capabilityFinalization.timedOut === true,
            required: true,
            reason: capabilityFinalization.reason || "capability_finalization_incomplete",
          };
        }
      }
      providerEvents.flushPendingRemark();
      const pendingDeliveries = delivery.pendingRequiredDeliveries();
      const communicationTimeoutMs = Math.max(1, remainingMs());
      const communicationsDrained = await waitForAll(pendingDeliveries, communicationTimeoutMs);
      if (!communicationsDrained.drained) cancelPendingCommunications("session_stop_timeout");
      cancelPendingCommunications("session_stopped_before_delivery");
      if (provider.timedOut && typeof client?.abort === "function") client.abort();
      if (provider.timedOut) providerAbortController.abort();
      if (taskKind === TASK_KINDS.safeLocalTools && !capabilityAbortController.signal.aborted) {
        capabilityAbortController.abort();
      }
      if (taskKind === TASK_KINDS.generalMeetingCompanion) {
        meetingActions.stopGeneralExecutor();
      }
      status = "closed";
      const finalSnapshot = snapshot();
      recorder?.finalize({
        snapshot: finalSnapshot,
        reason: "stopped",
        drain: {
          outcome,
          perception,
          reconciliation,
          provider: sanitize(provider, secrets),
          communications: communicationsDrained,
        },
      });
      emitEnvelope(
        "complete",
        {
          reason: "stopped",
          drain: {
            outcome,
            perception,
            reconciliation,
            provider: sanitize(provider, secrets),
            communications: communicationsDrained,
            ...(taskKind === TASK_KINDS.safeLocalTools
              ? {
                  capabilities: {
                    calls: capabilityDrain,
                    finalization: capabilityFinalization,
                  },
                }
              : {}),
          },
          snapshot: finalSnapshot,
        },
        { record: false },
      );
      terminalCompleteEmitted = true;
      return { provider, communications: communicationsDrained, snapshot: finalSnapshot };
    })();
    return stopPromise;
  }

  function abort({ sendComplete = true, reason = "aborted" } = {}) {
    if (abortPromise) return abortPromise;
    if (["aborted", "closed"].includes(status)) return snapshot();
    status = "aborted";
    cancelPendingCommunications(reason);
    outcomeWaiters.cancel();
    providerAbortController.abort();
    capabilityAbortController.abort();
    cascade.perceptionClient?.abort?.();
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      meetingActions.stopGeneralExecutor();
    }
    if (typeof client?.abort === "function") client.abort();
    else if (typeof client?.stop === "function") void client.stop({ timeoutMs: 0 });

    if (taskKind === TASK_KINDS.safeLocalTools) {
      abortPromise = (async () => {
        const capabilityDrain = await drainToolCallChain(limits.stopTimeoutMs);
        cancelPendingCommunications(reason);
        const finalSnapshot = snapshot();
        recorder?.finalize({ snapshot: finalSnapshot, reason: "aborted", drain: { reason } });
        if (sendComplete && runId && sessionId) {
          emitEnvelope(
            "complete",
            {
              reason: "aborted",
              drain: {
                perception: { drained: false },
                provider: { drained: false },
                communications: { drained: delivery.pendingCount === 0 },
                capabilities: {
                  calls: { required: true, ...capabilityDrain },
                  finalization: {
                    required: true,
                    ready: false,
                    timedOut: false,
                    reason: "aborted",
                  },
                },
              },
              snapshot: finalSnapshot,
            },
            { record: false },
          );
          terminalCompleteEmitted = true;
        }
        return finalSnapshot;
      })();
      return abortPromise;
    }

    const finalSnapshot = snapshot();
    recorder?.finalize({ snapshot: finalSnapshot, reason: "aborted", drain: { reason } });
    if (sendComplete && runId && sessionId) {
      emitEnvelope(
        "complete",
        {
          reason: "aborted",
          drain: {
            perception: { drained: false },
            provider: { drained: false },
            communications: { drained: false },
          },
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
      if (common.type !== "audio" && common.type !== "captions") recorder?.appendInbound(message);
      let result;
      if (common.type === "start") result = await start(message);
      else if (common.type === "audio") result = appendAudio(message);
      else if (common.type === "source_started") result = sourceStarted(message);
      else if (common.type === "finish_input") result = finishInput(message);
      else if (common.type === "final_transcript") result = await cascade.submitExternal(message);
      else if (common.type === "communication_delivered") result = settleCommunication(message);
      else if (common.type === "captions") {
        // Meet caption lines (who said what) relayed by the extension for the
        // meeting record; the model never sees them, so they are never a prompt.
        // Accepted for the whole recorded session, including while the session
        // is still starting, so the first batch after Start is not refused as
        // "not active" and lost.
        requireActiveIdentity(message, { allowClosed: true });
        let lines;
        try {
          lines = normalizeCaptionLines(message.lines);
        } catch (error) {
          throw new ProtocolError(String(error?.message || "captions_invalid"), "Invalid captions");
        }
        result = { ok: true, accepted: recorder ? recorder.appendCaptions(lines) : 0 };
      } else if (common.type === "snapshot") {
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
        result = await abort();
      } else {
        throw new ProtocolError("unknown_message_type", "Unknown protocol message type");
      }
      return { ok: true, result };
    } catch (error) {
      const startFailure = message?.type === "start";
      const detail = errorDetail(error, secrets);
      detail.fatal ||= startFailure;
      emitError(error, { fatal: detail.fatal });
      if (detail.fatal && status !== "new") {
        void abort({ sendComplete: false, reason: detail.code });
      }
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
