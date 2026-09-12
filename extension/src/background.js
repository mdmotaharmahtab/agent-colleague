/**
 * Background service worker: owns the single streaming-STT session and persists
 * its latest bounded transcript. Long capture/provider waits never hold the
 * state-mutation queue, so a correlated STOP can cancel START immediately.
 */

importScripts("meet.js", "stt/state.js");
const Meet = self.UsefulNoteMeet;
const SttState = self.UsefulNoteSttState;

const OFFSCREEN_URL = "src/offscreen.html";
const START_TIMEOUT_MS = 12000;
const OPENAI_START_TIMEOUT_MS = 30000;
const STOP_TIMEOUT_MS = 2500;
const AUDIO_CHECK_TIMEOUT_MS = 6000;
const VALID_ENGINES = new Set(["deepgram", "assemblyai", "openai"]);
const ACTIVE_AUDIO_CHECK_STATUSES = new Set(["starting", "running", "stopping"]);

let offscreenReady = null;
let offscreenOwnerSessionId = null;
let cachedSession = null;
let loadPromise = null;
let recoveryPromise = null;
let recoveryComplete = false;
let stateQueue = Promise.resolve();
let currentAttempt = null;
const cleanupTasks = new Map();
let offscreenAudioCheckRequestId = null;
let currentAudioCheckAttempt = null;
const audioCleanupTasks = new Map();
let audioCheckState = stoppedAudioCheck();

function now() {
  return Date.now();
}

function stoppedSession() {
  return {
    sessionId: null,
    tabId: null,
    meetingCode: null,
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

function stoppedAudioCheck() {
  return {
    requestId: null,
    tabId: null,
    status: "idle",
    result: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: now(),
  };
}

function audioCheckSnapshot() {
  return JSON.parse(JSON.stringify(audioCheckState));
}

function audioCheckError(error) {
  const value = errorText(error);
  if (
    [
      "missing_audio_check_payload",
      "missing_request_id",
      "missing_tab_id",
      "missing_stream_id",
      "stt_busy",
      "audio_check_busy",
      "audio_check_cancelled",
      "audio_check_timeout",
      "capture_track_ended",
      "capture_unavailable",
      "audio_graph_unavailable",
      "audio_measurement_failed",
      "resource_cleanup_pending",
    ].includes(value)
  ) {
    return value;
  }
  return "audio_check_failed";
}

function normalizeAudioCheckResult(result) {
  if (!result || typeof result !== "object") return null;
  if (!["detected", "silent"].includes(result.state)) return null;
  if (
    !Number.isSafeInteger(result.durationMs) ||
    result.durationMs < 0 ||
    result.durationMs > 5000 ||
    !Number.isSafeInteger(result.frameCount) ||
    result.frameCount < 1 ||
    result.frameCount > 128 ||
    typeof result.rms !== "number" ||
    !Number.isFinite(result.rms) ||
    result.rms < 0 ||
    result.rms > 1
  ) {
    return null;
  }
  return {
    state: result.state,
    durationMs: result.durationMs,
    frameCount: result.frameCount,
    rms: result.rms,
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

function errorText(error) {
  if (error && typeof error.message === "string") {
    return error.message;
  }
  return String(error || "unknown_error");
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function providerStartTimeoutMs(engines) {
  return Array.isArray(engines) && engines.includes("openai")
    ? OPENAI_START_TIMEOUT_MS
    : START_TIMEOUT_MS;
}

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) {
    return false;
  }
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function reconcileOffscreenCreation() {
  const owner = offscreenOwnerSessionId;
  if (owner) {
    const terminalStatus = await mutateSession((session) => {
      if (
        session.sessionId !== owner ||
        session.status === "starting" ||
        session.status === "running"
      ) {
        return null;
      }
      const terminal = session.error ? "error" : "stopped";
      session.status = "stopping";
      return terminal;
    });
    if (terminalStatus) {
      const pendingCleanup = cleanupTasks.get(owner);
      if (pendingCleanup) await pendingCleanup.catch(() => {});
      const cleaned = await teardownOffscreen(owner, "late_offscreen_creation");
      if (cleaned) await settleSessionAfterCleanup(owner, terminalStatus);
    }
  }

  const audioOwner = offscreenAudioCheckRequestId;
  if (
    audioOwner &&
    audioCheckState.requestId === audioOwner &&
    !["starting", "running"].includes(audioCheckState.status)
  ) {
    const pendingCleanup = audioCleanupTasks.get(audioOwner);
    if (pendingCleanup) await pendingCleanup.catch(() => {});
    await teardownAudioOffscreen(audioOwner, "late_offscreen_creation").catch(() => false);
  }
}

async function ensureSharedOffscreen() {
  if (await hasOffscreen()) {
    return;
  }
  if (!offscreenReady) {
    const creation = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["USER_MEDIA"],
      justification: "Capture tab audio for transcription or an explicit audio health check.",
    });
    const ready = Promise.resolve(creation).finally(() => {
      if (offscreenReady === ready) {
        offscreenReady = null;
      }
    });
    offscreenReady = ready;
    ready.then(reconcileOffscreenCreation, reconcileOffscreenCreation).catch(() => {});
  }
  await offscreenReady;
}

async function ensureOffscreen(sessionId) {
  if (offscreenAudioCheckRequestId) throw new Error("audio_check_busy");
  offscreenOwnerSessionId = sessionId;
  await ensureSharedOffscreen();
}

async function ensureAudioOffscreen(requestId) {
  if (offscreenOwnerSessionId) throw new Error("stt_busy");
  offscreenAudioCheckRequestId = requestId;
  await ensureSharedOffscreen();
}

async function teardownOffscreen(sessionId, reason) {
  if (cleanupTasks.has(sessionId)) {
    return cleanupTasks.get(sessionId);
  }
  const task = (async () => {
    if (offscreenAudioCheckRequestId) return false;
    let session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    if (offscreenReady) {
      try {
        await withTimeout(offscreenReady, STOP_TIMEOUT_MS, "offscreen_create_stop_timeout");
      } catch {
        return false;
      }
    }
    session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    let exists;
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    if (!exists) {
      if (offscreenOwnerSessionId === sessionId) {
        offscreenOwnerSessionId = null;
      }
      return true;
    }
    await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "STOP",
        sessionId,
        reason: reason || "stopped",
      }),
      STOP_TIMEOUT_MS,
      "offscreen_stop_timeout",
    ).catch(() => null);
    session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    if (!exists) {
      if (offscreenOwnerSessionId === sessionId) {
        offscreenOwnerSessionId = null;
      }
      return true;
    }
    try {
      const closing = chrome.offscreen.closeDocument();
      Promise.resolve(closing)
        .then(() => finishLateOffscreenClose(sessionId))
        .catch(() => {});
      await withTimeout(closing, STOP_TIMEOUT_MS, "offscreen_close_timeout");
    } catch {
      return false;
    }
    if (offscreenOwnerSessionId === sessionId) {
      offscreenOwnerSessionId = null;
    }
    return true;
  })().finally(() => cleanupTasks.delete(sessionId));
  cleanupTasks.set(sessionId, task);
  return task;
}

async function teardownAudioOffscreen(requestId, reason) {
  if (audioCleanupTasks.has(requestId)) return audioCleanupTasks.get(requestId);
  const task = (async () => {
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId)
    ) {
      return true;
    }
    if (offscreenOwnerSessionId) return false;
    if (offscreenReady) {
      try {
        await withTimeout(offscreenReady, STOP_TIMEOUT_MS, "audio_check_offscreen_create_timeout");
      } catch {
        return false;
      }
    }
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId)
    ) {
      return true;
    }
    let exists;
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    if (!exists) {
      if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
      return true;
    }
    await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "AUDIO_CHECK_CANCEL",
        requestId,
        reason: reason || "audio_check_cancelled",
      }),
      STOP_TIMEOUT_MS,
      "audio_check_offscreen_stop_timeout",
    ).catch(() => null);
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId) ||
      offscreenOwnerSessionId
    ) {
      return true;
    }
    try {
      const closing = chrome.offscreen.closeDocument();
      Promise.resolve(closing)
        .then(() => {
          if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
        })
        .catch(() => {});
      await withTimeout(closing, STOP_TIMEOUT_MS, "audio_check_offscreen_close_timeout");
    } catch {
      return false;
    }
    if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
    return true;
  })().finally(() => audioCleanupTasks.delete(requestId));
  audioCleanupTasks.set(requestId, task);
  return task;
}

async function finishLateOffscreenClose(sessionId) {
  const session = await sessionSnapshot();
  if (session.sessionId !== sessionId || offscreenOwnerSessionId !== sessionId) {
    return;
  }
  offscreenOwnerSessionId = null;
  if (session.status === "stopping") {
    await settleSessionAfterCleanup(sessionId, session.error ? "error" : "stopped");
  }
}

async function settleSessionAfterCleanup(sessionId, terminalStatus) {
  return mutateSession((session) => {
    if (session.sessionId !== sessionId || session.status !== "stopping") {
      return false;
    }
    session.status = terminalStatus;
    session.stoppedAt = now();
    for (const provider of Object.values(session.providers)) {
      if (terminalStatus === "error") {
        if (provider.status !== "error") provider.status = "stopped";
      } else if (provider.status !== "error") {
        provider.status = "stopped";
      }
    }
    return true;
  });
}

function providersAreReady(engines, providers) {
  return engines.every((engine) => providers && providers[engine]?.status === "ready");
}

async function reconcilePersistedSession() {
  const initial = await sessionSnapshot();
  if (!SttState.isActiveStatus(initial.status)) {
    return true;
  }
  const sessionId = initial.sessionId;
  offscreenOwnerSessionId = sessionId;

  let exists;
  try {
    exists = await hasOffscreen();
  } catch {
    return false;
  }

  if (!exists) {
    const terminalStatus = initial.status === "stopping" && !initial.error ? "stopped" : "error";
    await mutateSession((session) => {
      if (session.sessionId !== sessionId || !SttState.isActiveStatus(session.status)) return;
      if (terminalStatus === "error" && !session.error) {
        session.error = "capture_context_missing_after_worker_restart";
      }
      session.status = "stopping";
      for (const provider of Object.values(session.providers)) {
        provider.status = terminalStatus === "error" ? "error" : "stopped";
      }
    });
    offscreenOwnerSessionId = null;
    await settleSessionAfterCleanup(sessionId, terminalStatus);
    return true;
  }

  const remote = await withTimeout(
    chrome.runtime.sendMessage({ target: "offscreen", type: "STATUS" }),
    STOP_TIMEOUT_MS,
    "offscreen_status_timeout",
  ).catch(() => null);
  const remoteSession = remote && remote.ok ? remote.session : null;
  const sameSession = remoteSession && remoteSession.sessionId === sessionId;
  if (
    initial.status === "running" &&
    sameSession &&
    remoteSession.status === "running" &&
    providersAreReady(initial.engines, remoteSession.providers)
  ) {
    return true;
  }
  if (
    initial.status === "starting" &&
    sameSession &&
    remoteSession.status === "running" &&
    providersAreReady(initial.engines, remoteSession.providers)
  ) {
    await mutateSession((session) => {
      if (session.sessionId === sessionId && session.status === "starting") {
        session.status = "running";
        session.providers = mergeProviderReadiness(
          initial.engines,
          sessionId,
          session.providers,
          remoteSession.providers,
        );
      }
    });
    return true;
  }

  const terminalStatus = initial.status === "stopping" && !initial.error ? "stopped" : "error";
  await mutateSession((session) => {
    if (session.sessionId !== sessionId || !SttState.isActiveStatus(session.status)) return;
    session.status = "stopping";
    if (terminalStatus === "error" && !session.error) {
      session.error = sameSession
        ? "capture_state_interrupted_by_worker_restart"
        : "capture_context_mismatch_after_worker_restart";
    }
  });
  const cleaned = await teardownOffscreen(sessionId, "worker_restart_reconciliation");
  if (cleaned) {
    await settleSessionAfterCleanup(sessionId, terminalStatus);
  }
  return cleaned;
}

async function ensureRecovered() {
  if (recoveryComplete) return;
  if (!recoveryPromise) {
    const pending = reconcilePersistedSession()
      .then((complete) => {
        recoveryComplete = complete;
      })
      .finally(() => {
        if (recoveryPromise === pending) recoveryPromise = null;
      });
    recoveryPromise = pending;
  }
  await recoveryPromise;
}

function validateStart(payload) {
  if (!payload || typeof payload !== "object") return "missing_start_payload";
  if (!payload.sessionId || typeof payload.sessionId !== "string") return "missing_session_id";
  if (!Number.isInteger(payload.tabId)) return "missing_tab_id";
  if (
    typeof payload.meetingCode !== "string" ||
    Meet.getMeetingCode(`https://meet.google.com/${payload.meetingCode}`) !== payload.meetingCode
  ) {
    return "invalid_meeting_code";
  }
  if (!payload.streamId || typeof payload.streamId !== "string") return "missing_stream_id";
  if (!Array.isArray(payload.engines) || !payload.engines.length) return "missing_engines";
  const engines = [...new Set(payload.engines)];
  if (engines.length !== payload.engines.length || engines.some((e) => !VALID_ENGINES.has(e))) {
    return "invalid_engines";
  }
  if (!payload.keys || engines.some((engine) => !payload.keys[engine])) return "missing_api_key";
  return null;
}

async function startStt(payload) {
  const invalid = validateStart(payload);
  if (invalid) {
    return { ok: false, error: invalid };
  }
  payload = {
    ...payload,
    engines: payload.engines.slice(),
    keys: Object.fromEntries(payload.engines.map((engine) => [engine, payload.keys[engine]])),
  };

  let attempt;
  const admission = await mutateSession((session) => {
    if (
      ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) ||
      currentAudioCheckAttempt ||
      audioCleanupTasks.size > 0 ||
      offscreenAudioCheckRequestId
    ) {
      return "audio_check_busy";
    }
    if (cleanupTasks.size > 0) {
      return "resource_cleanup_pending";
    }
    if (SttState.isActiveStatus(session.status)) {
      if (session.sessionId === payload.sessionId && session.status === "running") {
        return "already_running";
      }
      return "session_busy";
    }
    attempt = { sessionId: payload.sessionId, cancelled: false };
    currentAttempt = attempt;
    const startedAt = now();
    replaceSession(session, {
      sessionId: payload.sessionId,
      tabId: payload.tabId,
      meetingCode: payload.meetingCode,
      status: "starting",
      running: false,
      engines: payload.engines.slice(),
      transcripts: SttState.emptyTranscripts(payload.engines),
      providers: providerStates(payload.engines, "starting", payload.sessionId),
      error: null,
      startedAt,
      stoppedAt: null,
      updatedAt: startedAt,
    });
    return "start";
  });

  if (admission === "already_running") {
    return { ok: true, already: true, session: await sessionSnapshot() };
  }
  if (admission !== "start") {
    return { ok: false, error: admission };
  }

  try {
    await withTimeout(
      ensureOffscreen(payload.sessionId),
      START_TIMEOUT_MS,
      "offscreen_create_timeout",
    );
    if (attempt.cancelled) {
      throw new Error("start_cancelled");
    }
    const ready = await withTimeout(
      chrome.runtime.sendMessage({ target: "offscreen", type: "START", ...payload }),
      providerStartTimeoutMs(payload.engines),
      "offscreen_start_timeout",
    );
    if (!ready || !ready.ok || ready.sessionId !== payload.sessionId) {
      throw new Error((ready && ready.error) || "offscreen_not_ready");
    }
    const allReady = providersAreReady(payload.engines, ready.providers);
    if (!allReady) {
      throw new Error("provider_readiness_incomplete");
    }
    if (attempt.cancelled) {
      throw new Error("start_cancelled");
    }

    const promoted = await mutateSession((session) => {
      if (
        currentAttempt !== attempt ||
        attempt.cancelled ||
        session.sessionId !== payload.sessionId ||
        session.status !== "starting"
      ) {
        return false;
      }
      session.status = "running";
      session.providers = mergeProviderReadiness(
        payload.engines,
        payload.sessionId,
        session.providers,
        ready.providers,
      );
      return true;
    });
    if (!promoted) {
      throw new Error("start_cancelled");
    }
    return { ok: true, session: await sessionSnapshot() };
  } catch (error) {
    const message = attempt.cancelled ? "start_cancelled" : errorText(error);
    if (!attempt.cancelled) {
      await mutateSession((session) => {
        if (session.sessionId === payload.sessionId && session.status === "starting") {
          session.status = "stopping";
          session.error = message;
          for (const provider of Object.values(session.providers)) {
            provider.status = "error";
          }
        }
      });
    }
    const cleaned = await teardownOffscreen(payload.sessionId, message);
    if (!attempt.cancelled) {
      if (cleaned) await settleSessionAfterCleanup(payload.sessionId, "error");
    }
    return { ok: false, error: message, sessionId: payload.sessionId };
  } finally {
    if (currentAttempt === attempt) {
      currentAttempt = null;
    }
  }
}

async function stopStt(request) {
  const sessionId = request && request.sessionId;
  if (!sessionId) {
    return { ok: false, error: "missing_session_id" };
  }

  const admission = await mutateSession((session) => {
    if (session.sessionId !== sessionId) {
      return "stale";
    }
    if (!SttState.isActiveStatus(session.status)) {
      return "already_stopped";
    }
    if (currentAttempt && currentAttempt.sessionId === sessionId) {
      currentAttempt.cancelled = true;
    }
    session.status = "stopping";
    return "stop";
  });

  if (admission !== "stop") {
    return { ok: true, stale: admission === "stale", session: await sessionSnapshot() };
  }

  const cleaned = await teardownOffscreen(sessionId, request.reason);
  if (cleaned) await settleSessionAfterCleanup(sessionId, "stopped");
  return {
    ok: cleaned,
    ...(cleaned ? {} : { error: "resource_cleanup_pending" }),
    session: await sessionSnapshot(),
  };
}

async function failSession(message) {
  const sessionId = message && message.sessionId;
  const failure = errorText(message && message.error);
  const shouldTeardown = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !["starting", "running"].includes(session.status)) {
      return false;
    }
    if (currentAttempt && currentAttempt.sessionId === sessionId) {
      currentAttempt.cancelled = true;
    }
    // Keep the session busy until its owned offscreen resources are gone; a new
    // START must not race the old cleanup and have its document closed.
    session.status = "stopping";
    session.error = failure;
    if (message.provider && session.providers[message.provider]) {
      session.providers[message.provider] = {
        ...session.providers[message.provider],
        status: "error",
        error: failure,
      };
    }
    return true;
  });
  if (shouldTeardown) {
    const cleaned = await teardownOffscreen(sessionId, failure);
    if (cleaned) await settleSessionAfterCleanup(sessionId, "error");
    return { ok: cleaned, stale: false, ...(cleaned ? {} : { error: "resource_cleanup_pending" }) };
  }
  return { ok: false, stale: true };
}

async function applyTranscript(message) {
  const sessionId = message && message.sessionId;
  const payload = message && message.payload;
  const applied = await mutateSession((session) => {
    if (
      session.sessionId !== sessionId ||
      !["starting", "running", "stopping"].includes(session.status) ||
      !payload ||
      !session.engines.includes(payload.provider)
    ) {
      return false;
    }
    const provider = session.providers[payload.provider] || { status: "ready" };
    const streamId = provider.streamId || providerStreamId(session.sessionId, payload.provider);
    if (
      (payload.captureSessionId && payload.captureSessionId !== session.sessionId) ||
      (payload.meetingCode && payload.meetingCode !== session.meetingCode) ||
      (payload.providerStreamId && payload.providerStreamId !== streamId)
    ) {
      return false;
    }
    const sequence =
      Number.isSafeInteger(payload.sequence) && payload.sequence > 0
        ? payload.sequence
        : (provider.lastSequence || 0) + 1;
    if (sequence <= (provider.lastSequence || 0)) {
      return false;
    }
    const receivedAtMs =
      typeof payload.receivedAtMs === "number" && Number.isFinite(payload.receivedAtMs)
        ? payload.receivedAtMs
        : now();
    const speaker =
      (typeof payload.participant?.providerSpeakerId === "number" &&
        Number.isFinite(payload.participant.providerSpeakerId)) ||
      (typeof payload.participant?.providerSpeakerId === "string" &&
        payload.participant.providerSpeakerId)
        ? payload.participant.providerSpeakerId
        : (typeof payload.speaker === "number" && Number.isFinite(payload.speaker)) ||
            (typeof payload.speaker === "string" && payload.speaker)
          ? payload.speaker
          : null;
    const correlated = {
      ...payload,
      eventId: `${streamId}:${sequence}`,
      meetingCode: session.meetingCode,
      captureSessionId: session.sessionId,
      providerStreamId: streamId,
      inputSource: { kind: "meet-tab-audio", tabId: session.tabId },
      participant: {
        status: "unknown",
        id: null,
        name: null,
        providerSpeakerId: speaker,
      },
      sequence,
      receivedAtMs,
      finality: payload.finality === "final" || payload.isFinal ? "final" : "interim",
      rawEvidenceRef: typeof payload.rawEvidenceRef === "string" ? payload.rawEvidenceRef : null,
    };
    SttState.applyTranscript(session.transcripts, correlated);
    provider.streamId = streamId;
    provider.lastSequence = sequence;
    provider.lastTranscriptAt = receivedAtMs;
    const turnId = payload.providerTurnId ?? payload.turnOrder;
    if (typeof turnId === "number" || (typeof turnId === "string" && turnId)) {
      provider.lastTurnId = turnId;
    }
    const speakers = Array.isArray(payload.speakerSegments)
      ? [
          ...new Set(
            payload.speakerSegments
              .map((part) => part.speaker)
              .filter(
                (value) =>
                  (typeof value === "number" && Number.isFinite(value)) ||
                  (typeof value === "string" && Boolean(value)),
              ),
          ),
        ]
      : speaker !== null
        ? [speaker]
        : [];
    if (speakers.length) provider.lastSpeakerLabels = speakers;
    session.providers[payload.provider] = provider;
    return true;
  });
  return { ok: applied, stale: !applied };
}

function validateAudioCheck(payload) {
  if (!payload || typeof payload !== "object") return "missing_audio_check_payload";
  if (
    typeof payload.requestId !== "string" ||
    !payload.requestId ||
    payload.requestId.length > 128
  ) {
    return "missing_request_id";
  }
  if (!Number.isInteger(payload.tabId)) return "missing_tab_id";
  if (typeof payload.streamId !== "string" || !payload.streamId) return "missing_stream_id";
  return null;
}

function replaceAudioCheck(replacement) {
  audioCheckState = replacement;
}

function updateAudioCheck(mutator) {
  return enqueueStateMutation(() => {
    const result = mutator(audioCheckState);
    audioCheckState.updatedAt = now();
    return result;
  });
}

function mirrorAudioCheck() {
  if (!Number.isInteger(audioCheckState.tabId)) return Promise.resolve();
  const payload = {
    requestId: audioCheckState.requestId,
    status: audioCheckState.status,
    result: audioCheckState.result ? { ...audioCheckState.result } : null,
    error: audioCheckState.error,
  };
  try {
    return Promise.resolve(
      chrome.tabs.sendMessage(audioCheckState.tabId, { type: "AUDIO_CHECK_STATUS", payload }),
    ).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

async function startAudioCheck(payload) {
  const invalid = validateAudioCheck(payload);
  if (invalid) return { ok: false, error: invalid };

  let attempt;
  const admission = await updateAudioCheck((check) => {
    const session = cachedSession || stoppedSession();
    if (
      SttState.isActiveStatus(session.status) ||
      currentAttempt ||
      cleanupTasks.size > 0 ||
      offscreenOwnerSessionId
    ) {
      return "stt_busy";
    }
    if (
      ACTIVE_AUDIO_CHECK_STATUSES.has(check.status) ||
      currentAudioCheckAttempt ||
      audioCleanupTasks.size > 0
    ) {
      return "audio_check_busy";
    }
    attempt = { requestId: payload.requestId, cancelled: false };
    currentAudioCheckAttempt = attempt;
    const startedAt = now();
    replaceAudioCheck({
      requestId: payload.requestId,
      tabId: payload.tabId,
      status: "starting",
      result: null,
      error: null,
      startedAt,
      finishedAt: null,
      updatedAt: startedAt,
    });
    return "start";
  });
  if (admission !== "start") return { ok: false, requestId: payload.requestId, error: admission };
  await mirrorAudioCheck();

  try {
    await withTimeout(
      ensureAudioOffscreen(payload.requestId),
      START_TIMEOUT_MS,
      "audio_check_timeout",
    );
    if (attempt.cancelled) throw new Error("audio_check_cancelled");
    await updateAudioCheck((check) => {
      if (check.requestId === payload.requestId && check.status === "starting") {
        check.status = "running";
      }
    });
    await mirrorAudioCheck();

    const response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "AUDIO_CHECK_CAPTURE",
        requestId: payload.requestId,
        tabId: payload.tabId,
        streamId: payload.streamId,
      }),
      AUDIO_CHECK_TIMEOUT_MS,
      "audio_check_timeout",
    );
    if (attempt.cancelled) throw new Error("audio_check_cancelled");
    if (!response || response.requestId !== payload.requestId) {
      throw new Error("audio_check_failed");
    }
    if (!response.ok) throw new Error(audioCheckError(response.error));
    const result = normalizeAudioCheckResult(response.result);
    if (!result) throw new Error("audio_check_failed");

    await updateAudioCheck((check) => {
      if (check.requestId === payload.requestId && check.status === "running") {
        check.status = "stopping";
      }
    });
    const cleaned = await teardownAudioOffscreen(payload.requestId, "audio_check_complete");
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = cleaned ? "complete" : "error";
      check.result = cleaned ? result : null;
      check.error = cleaned ? null : "resource_cleanup_pending";
      check.finishedAt = now();
    });
    await mirrorAudioCheck();
    return cleaned
      ? { ok: true, requestId: payload.requestId, result }
      : { ok: false, requestId: payload.requestId, error: "resource_cleanup_pending" };
  } catch (error) {
    const failure = attempt.cancelled ? "audio_check_cancelled" : audioCheckError(error);
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = "stopping";
      check.result = null;
      check.error = failure;
    });
    const cleaned = await teardownAudioOffscreen(payload.requestId, failure);
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = failure === "audio_check_cancelled" ? "cancelled" : "error";
      check.error = cleaned ? failure : "resource_cleanup_pending";
      check.finishedAt = now();
    });
    await mirrorAudioCheck();
    return {
      ok: false,
      requestId: payload.requestId,
      error: cleaned ? failure : "resource_cleanup_pending",
    };
  } finally {
    if (currentAudioCheckAttempt === attempt) currentAudioCheckAttempt = null;
  }
}

async function stopAudioCheck(request) {
  const requestId = request && request.requestId;
  if (!requestId) return { ok: false, error: "missing_request_id" };
  const admission = await updateAudioCheck((check) => {
    if (check.requestId !== requestId) return "stale";
    if (!ACTIVE_AUDIO_CHECK_STATUSES.has(check.status)) return "already_stopped";
    if (currentAudioCheckAttempt?.requestId === requestId) {
      currentAudioCheckAttempt.cancelled = true;
    }
    check.status = "stopping";
    check.error = "audio_check_cancelled";
    return "stop";
  });
  if (admission !== "stop") {
    return { ok: true, stale: admission === "stale", check: audioCheckSnapshot() };
  }
  const cleaned = await teardownAudioOffscreen(requestId, request.reason);
  await updateAudioCheck((check) => {
    if (check.requestId !== requestId) return;
    check.status = cleaned ? "cancelled" : "error";
    check.error = cleaned ? "audio_check_cancelled" : "resource_cleanup_pending";
    check.finishedAt = now();
  });
  await mirrorAudioCheck();
  return {
    ok: cleaned,
    ...(cleaned ? {} : { error: "resource_cleanup_pending" }),
    check: audioCheckSnapshot(),
  };
}

async function stopOwnedAudioCheck(tabId, reason) {
  if (!ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) || audioCheckState.tabId !== tabId) {
    return { ok: true, stale: true };
  }
  return stopAudioCheck({ requestId: audioCheckState.requestId, reason });
}

async function stopOwnedSession(tabId, meetingCode, reason) {
  const session = await sessionSnapshot();
  if (
    !SttState.isActiveStatus(session.status) ||
    session.tabId !== tabId ||
    (meetingCode && session.meetingCode !== meetingCode)
  ) {
    return { ok: true, stale: true };
  }
  return stopStt({ sessionId: session.sessionId, reason });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  let operation = null;
  if (message.type === "STT_START")
    operation = ensureRecovered().then(() => startStt(message.payload));
  if (message.type === "STT_STOP")
    operation = ensureRecovered().then(() => stopStt(message.payload));
  if (message.type === "STT_GET_STATE") operation = ensureRecovered().then(sessionSnapshot);
  if (message.type === "STT_TRANSCRIPT")
    operation = ensureRecovered().then(() => applyTranscript(message));
  if (message.type === "STT_SESSION_FAILED")
    operation = ensureRecovered().then(() => failSession(message));
  if (message.type === "AUDIO_CHECK_START")
    operation = ensureRecovered().then(() => startAudioCheck(message.payload));
  if (message.type === "AUDIO_CHECK_STOP")
    operation = ensureRecovered().then(() => stopAudioCheck(message.payload));
  if (message.type === "AUDIO_CHECK_GET_STATE")
    operation = ensureRecovered().then(audioCheckSnapshot);
  if (message.type === "STT_MEETING_LEFT" && sender.tab) {
    operation = ensureRecovered().then(() =>
      stopOwnedSession(sender.tab.id, message.meetingCode, message.reason),
    );
  }
  if (!operation) {
    return false;
  }
  operation
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ ok: false, error: errorText(error) }));
  return true;
});

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    ensureRecovered()
      .then(() =>
        Promise.all([
          stopOwnedSession(tabId, null, "tab_closed"),
          stopOwnedAudioCheck(tabId, "tab_closed"),
        ]),
      )
      .catch(() => {});
  });
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (typeof changeInfo.url !== "string") {
      return;
    }
    ensureRecovered()
      .then(sessionSnapshot)
      .then((session) => {
        const nextCode = Meet.getMeetingCode(changeInfo.url);
        const audioStop = stopOwnedAudioCheck(tabId, "tab_navigated");
        if (
          SttState.isActiveStatus(session.status) &&
          session.tabId === tabId &&
          nextCode !== session.meetingCode
        ) {
          return Promise.all([
            stopStt({ sessionId: session.sessionId, reason: "tab_navigated" }),
            audioStop,
          ]);
        }
        return audioStop;
      })
      .catch(() => {});
  });
}
