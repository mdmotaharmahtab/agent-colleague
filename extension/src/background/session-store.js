// The listening session record: its normalized shape, the session storage it
// lives in, the queue every change goes through, and the sanitized copy a Meet
// page may see. Also tells which Meet page and meeting a message came from.

/* global ACTION_COMMUNICATION_LIMIT, ACTION_EVENT_LIMIT, ACTION_STOP_TIMEOUT_MS,
   GENERAL_MEETING_STOP_TIMEOUT_MS, GENERAL_MEETING_TASK_KIND, Meet, now,
   SAFE_LOCAL_STOP_TIMEOUT_MS, SAFE_LOCAL_TASK_KIND, STOP_TIMEOUT_MS, SttState, VALID_ENGINES
   -- from shared.js */
/* global normalizeActionState -- from action-records.js */
/* global offscreenOwnerSessionId:writable -- from offscreen-document.js */
/* exported cachedSession, sessionStopTimeoutMs, stoppedSession, providerStreamId, providerStates,
   mergeProviderReadiness, replaceSession, enqueueStateMutation, mutateSession, sessionSnapshot,
   sanitizeSessionForPage, sanitizeOwnedOperationForPage, pageSenderIdentity, ownsPageSession */

let cachedSession = null;
let loadPromise = null;

let stateQueue = Promise.resolve();

function sessionStopTimeoutMs(session) {
  if (session?.mode !== "action") return STOP_TIMEOUT_MS;
  if (session.action?.taskKind === SAFE_LOCAL_TASK_KIND) return SAFE_LOCAL_STOP_TIMEOUT_MS;
  // Safe local tools reconcile application-owned end-of-input work during Stop,
  // so they need the same long drain window the general companion already gets.
  return [GENERAL_MEETING_TASK_KIND, SAFE_LOCAL_TASK_KIND].includes(session.action?.taskKind)
    ? GENERAL_MEETING_STOP_TIMEOUT_MS
    : ACTION_STOP_TIMEOUT_MS;
}

function stoppedSession() {
  return {
    sessionId: null,
    tabId: null,
    meetingCode: null,
    mode: null,
    action: null,
    status: "stopped",
    running: false,
    engines: [],
    transcripts: {},
    providers: {},
    error: null,
    startedAt: null,
    stoppedAt: null,
    updatedAt: now(),
  };
}

function providerStreamId(sessionId, provider) {
  return sessionId ? `${sessionId}:${provider}` : null;
}

function providerStates(engines, status, sessionId, existing) {
  return Object.fromEntries(
    (engines || []).map((engine) => {
      const prior =
        existing?.[engine] && typeof existing[engine] === "object" ? existing[engine] : {};
      return [
        engine,
        {
          ...prior,
          status: typeof prior.status === "string" ? prior.status : status,
          streamId:
            typeof prior.streamId === "string" && prior.streamId
              ? prior.streamId
              : providerStreamId(sessionId, engine),
          lastSequence:
            Number.isSafeInteger(prior.lastSequence) && prior.lastSequence > 0
              ? prior.lastSequence
              : 0,
        },
      ];
    }),
  );
}

function mergeProviderReadiness(engines, sessionId, current, readiness) {
  const merged = Object.fromEntries(
    (engines || []).map((engine) => [
      engine,
      {
        ...(readiness?.[engine] && typeof readiness[engine] === "object" ? readiness[engine] : {}),
        ...(current?.[engine] && typeof current[engine] === "object" ? current[engine] : {}),
        status: "ready",
      },
    ]),
  );
  return providerStates(engines, "ready", sessionId, merged);
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== "object") {
    return stoppedSession();
  }
  const engines = Array.isArray(raw.engines)
    ? raw.engines.filter((engine) => VALID_ENGINES.has(engine))
    : [];
  let status = SttState.isSessionStatus(raw.status)
    ? raw.status
    : raw.running
      ? "running"
      : "stopped";
  if (!raw.sessionId && SttState.isActiveStatus(status)) {
    status = "stopped";
  }
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : null;
  const action = normalizeActionState(raw.action);
  const mode = action
    ? "action"
    : raw.mode === "transcription" || engines.length
      ? "transcription"
      : null;
  const transcripts = {};
  for (const engine of engines) {
    transcripts[engine] = SttState.normalizeEntry(raw.transcripts && raw.transcripts[engine]);
  }
  return {
    ...stoppedSession(),
    ...raw,
    sessionId,
    tabId: Number.isInteger(raw.tabId) ? raw.tabId : null,
    meetingCode: typeof raw.meetingCode === "string" ? raw.meetingCode : null,
    mode,
    action,
    status,
    running: status === "running",
    engines,
    transcripts,
    providers: providerStates(
      engines,
      status === "running" ? "ready" : status,
      sessionId,
      raw.providers,
    ),
    error: raw.error ? String(raw.error) : null,
  };
}

function replaceSession(target, replacement) {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, replacement);
}

async function loadSession() {
  if (cachedSession) {
    return cachedSession;
  }
  if (!loadPromise) {
    loadPromise = chrome.storage.session
      .get(["stt"])
      .then((data) => {
        cachedSession = normalizeSession(data.stt);
        if (!offscreenOwnerSessionId && SttState.isActiveStatus(cachedSession.status)) {
          offscreenOwnerSessionId = cachedSession.sessionId;
        }
        return cachedSession;
      })
      .finally(() => {
        loadPromise = null;
      });
  }
  return loadPromise;
}

function enqueueStateMutation(mutator) {
  const operation = stateQueue.catch(() => {}).then(mutator);
  stateQueue = operation.catch(() => {});
  return operation;
}

function mutateSession(mutator) {
  return enqueueStateMutation(async () => {
    const session = await loadSession();
    const result = await mutator(session);
    session.running = session.status === "running";
    session.updatedAt = now();
    await chrome.storage.session.set({ stt: session });
    return result;
  });
}

async function sessionSnapshot() {
  await stateQueue.catch(() => {});
  const session = await loadSession();
  return JSON.parse(JSON.stringify(session));
}

function sanitizeProviderForPage(provider) {
  if (!provider || typeof provider !== "object") return {};
  const safe = {};
  for (const field of ["status", "streamId", "model", "transport", "inputKind"]) {
    if (typeof provider[field] === "string") safe[field] = provider[field];
  }
  for (const field of ["lastSequence", "lastTranscriptAt", "lastTurnId", "pcmSampleRate"]) {
    if (Number.isFinite(provider[field])) safe[field] = provider[field];
  }
  if (typeof provider.speakerLabels === "boolean") safe.speakerLabels = provider.speakerLabels;
  if (Array.isArray(provider.lastSpeakerLabels)) {
    safe.lastSpeakerLabels = provider.lastSpeakerLabels
      .filter((value) => typeof value === "string" || Number.isFinite(value))
      .slice(-64);
  }
  return safe;
}

function sanitizeSessionForPage(raw) {
  const session = normalizeSession(raw);
  const engines = session.engines.filter((engine) => VALID_ENGINES.has(engine));
  return {
    sessionId: session.sessionId,
    mode: session.mode,
    inputKind: session.sessionId
      ? ["meet-tab-audio", "meet-page-pcm16"].includes(session.inputKind)
        ? session.inputKind
        : "meet-tab-audio"
      : null,
    status: session.status,
    running: session.running,
    engines,
    transcripts: Object.fromEntries(
      engines.map((engine) => [engine, SttState.normalizeEntry(session.transcripts[engine])]),
    ),
    providers: Object.fromEntries(
      engines.map((engine) => [engine, sanitizeProviderForPage(session.providers[engine])]),
    ),
    action: session.action
      ? {
          routeId: session.action.routeId,
          runId: session.action.runId,
          taskKind: session.action.taskKind,
          fixtureId: session.action.fixtureId,
          status: session.action.status,
          inputSampleRate: session.action.inputSampleRate,
          model: session.action.model,
          backendModel: session.action.backendModel,
          perception: session.action.perception,
          events: session.action.events.slice(-ACTION_EVENT_LIMIT),
          communications: session.action.communications.slice(-ACTION_COMMUNICATION_LIMIT),
          snapshot: session.action.snapshot,
          completion: session.action.completion,
          error: session.action.error ? "action_failed" : null,
          counters: { ...session.action.counters },
        }
      : null,
    error:
      session.status === "error"
        ? session.mode === "action"
          ? "action_failed"
          : "transcription_failed"
        : null,
    startedAt: Number.isFinite(session.startedAt) ? session.startedAt : null,
    stoppedAt: Number.isFinite(session.stoppedAt) ? session.stoppedAt : null,
    updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : null,
  };
}

function sanitizeOperationForPage(result) {
  if (!result || typeof result !== "object") return { ok: false, error: "operation_failed" };
  const allowedErrors = new Set([
    "audio_check_busy",
    "configured_start_busy",
    "missing_api_key",
    "resource_cleanup_pending",
    "session_busy",
    "start_cancelled",
    "action_relay_unavailable",
    "action_relay_websocket_unavailable",
    "action_relay_connection_failed",
    "action_relay_ready_timeout",
    "action_relay_readiness_mismatch",
    "action_drain_failed",
    "bridge_drain_incomplete",
    "action_transcript_incomplete",
    "action_transcript_submit_failed",
    "invalid_action_configuration",
    "invalid_action_fixture",
    "invalid_action_task_kind",
  ]);
  return {
    ok: result.ok === true,
    ...(result.already === true ? { already: true } : {}),
    ...(result.stale === true ? { stale: true } : {}),
    ...(typeof result.error === "string"
      ? { error: allowedErrors.has(result.error) ? result.error : "operation_failed" }
      : {}),
    ...(result.session ? { session: sanitizeSessionForPage(result.session) } : {}),
  };
}

function sanitizeOwnedOperationForPage(result, identity, expectedSessionId, fallbackSession) {
  if (result?.session) {
    const session = normalizeSession(result.session);
    if (session.sessionId !== expectedSessionId || !ownsPageSession(session, identity)) {
      if (fallbackSession) {
        return sanitizeOperationForPage({ ...result, session: fallbackSession });
      }
      return { ok: false, error: "not_session_owner" };
    }
  }
  return sanitizeOperationForPage(result);
}

function pageSenderIdentity(sender) {
  if (!sender?.tab || !Number.isInteger(sender.tab.id) || sender.frameId !== 0) {
    return { ok: false, error: "invalid_page_sender" };
  }
  const documentCode = Meet.getMeetingCode(sender.url);
  const tabCode = Meet.getMeetingCode(sender.tab.url);
  if (!documentCode || !tabCode || documentCode !== tabCode) {
    return { ok: false, error: "invalid_page_sender" };
  }
  return { ok: true, tabId: sender.tab.id, meetingCode: documentCode };
}

function ownsPageSession(session, identity) {
  return session.tabId === identity.tabId && session.meetingCode === identity.meetingCode;
}
