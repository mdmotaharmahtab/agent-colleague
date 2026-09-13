/**
 * Background service worker: owns the single streaming-STT session and persists
 * its latest bounded transcript. Long capture/provider waits never hold the
 * state-mutation queue, so a correlated STOP can cancel START immediately.
 */

// Autonomous reload proof generation 1: marker-only source change.

importScripts("meet.js", "stt/state.js");
const Meet = self.UsefulNoteMeet;
const SttState = self.UsefulNoteSttState;

const OFFSCREEN_URL = "src/offscreen.html";
const START_TIMEOUT_MS = 12000;
const OPENAI_START_TIMEOUT_MS = 30000;
const STOP_TIMEOUT_MS = 2500;
const AUDIO_CHECK_TIMEOUT_MS = 6000;
const VALID_ENGINES = new Set(["deepgram", "assemblyai", "openai"]);
const LOCAL_FIELD_FOR_ENGINE = Object.freeze({
  deepgram: "deepgramKey",
  assemblyai: "assemblyaiKey",
  openai: "openaiKey",
});
const BRIDGE_SCRIPT_ID = "usefulnote-meet-audio-bridge";
const BRIDGE_RUNS_STORAGE_KEY = "meetAudioBridgeRuns";
const BRIDGE_SCRIPT_SPEC = Object.freeze({
  id: BRIDGE_SCRIPT_ID,
  matches: ["https://meet.google.com/*"],
  js: ["src/meet-audio-bridge.js"],
  runAt: "document_start",
  world: "MAIN",
  persistAcrossSessions: false,
});
const BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;
const BRIDGE_STATES = new Set([
  "hooked",
  "ready",
  "providers_ready",
  "running",
  "complete",
  "error",
  "cleaned",
]);
const ACTIVE_AUDIO_CHECK_STATUSES = new Set(["starting", "running", "stopping"]);
const SOURCE_MARKER =
  "sha256:" + "ed8f17ff31a681ae71794a375338fa19f1c7ee8264bfdc4b4765b216d37ecf79";
const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEV_RELOAD_ACTIVATION_TTL_MS = 8000;
const DEV_RELOAD_DELAY_MS = 250;

let offscreenReady = null;
let offscreenOwnerSessionId = null;
let cachedSession = null;
let loadPromise = null;
let recoveryPromise = null;
let recoveryComplete = false;
let stateQueue = Promise.resolve();
let currentAttempt = null;
let currentConfiguredAttempt = null;
const cleanupTasks = new Map();
let offscreenAudioCheckRequestId = null;
let currentAudioCheckAttempt = null;
const audioCleanupTasks = new Map();
let audioCheckState = stoppedAudioCheck();
const bridgeRuns = new Map();
const bridgeQueues = new Map();
let bridgeRegistrationPromise = null;
let bridgeRegistrationState = { status: "unknown", error: null };
let bridgeRunsLoaded = false;
let bridgeRunsLoadPromise = null;
let bridgeSaveQueue = Promise.resolve();
let devReloadActivation = null;
let acknowledgedDevReload = null;
let devReloadScheduled = false;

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
    error: session.status === "error" ? "transcription_failed" : null,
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

function devReloadSenderIdentity(sender) {
  if (sender?.id !== chrome.runtime.id) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const identity = pageSenderIdentity(sender);
  return identity.ok ? identity : { ok: false, error: "dev_reload_invalid_request" };
}

async function requireDevelopmentInstall() {
  if (!chrome.management?.getSelf) {
    return { ok: false, error: "dev_reload_not_available" };
  }
  try {
    const selfInfo = await chrome.management.getSelf();
    return selfInfo?.installType === "development"
      ? { ok: true }
      : { ok: false, error: "dev_reload_not_development" };
  } catch {
    return { ok: false, error: "dev_reload_not_available" };
  }
}

function validDevReloadBase(message) {
  return Boolean(
    DEV_RELOAD_REQUEST_ID_RE.test(message?.requestId || "") &&
    message.contentSourceMarker === SOURCE_MARKER,
  );
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function devReloadBusy() {
  await Promise.all([ensureRecovered(), ensureBridgeRunsLoaded()]);
  const session = await sessionSnapshot();
  return Boolean(
    SttState.isActiveStatus(session.status) ||
    currentAttempt ||
    currentConfiguredAttempt ||
    cleanupTasks.size > 0 ||
    offscreenOwnerSessionId ||
    ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) ||
    currentAudioCheckAttempt ||
    audioCleanupTasks.size > 0 ||
    offscreenAudioCheckRequestId ||
    bridgeRuns.size > 0 ||
    bridgeQueues.size > 0,
  );
}

async function devReloadStatus(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (!identity.ok || !validDevReloadBase(message)) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  return { ok: true, backgroundSourceMarker: SOURCE_MARKER };
}

async function activateDevReload(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (
    !identity.ok ||
    !validDevReloadBase(message) ||
    message.currentSourceMarker !== SOURCE_MARKER ||
    !SOURCE_MARKER_RE.test(message.targetSourceMarker || "") ||
    message.targetSourceMarker === SOURCE_MARKER
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  if (devReloadScheduled || acknowledgedDevReload) {
    return { ok: false, error: "dev_reload_busy" };
  }
  if (devReloadActivation?.expiresAt > now()) {
    return { ok: false, error: "dev_reload_activation_busy" };
  }
  devReloadActivation = null;
  if (await devReloadBusy()) return { ok: false, error: "dev_reload_busy" };

  devReloadActivation = {
    requestId: message.requestId,
    activationId: randomHex(16),
    activationToken: randomHex(24),
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    currentSourceMarker: SOURCE_MARKER,
    targetSourceMarker: message.targetSourceMarker,
    expiresAt: now() + DEV_RELOAD_ACTIVATION_TTL_MS,
  };
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    targetSourceMarker: devReloadActivation.targetSourceMarker,
    activationId: devReloadActivation.activationId,
    activationToken: devReloadActivation.activationToken,
    expiresAt: devReloadActivation.expiresAt,
  };
}

async function confirmDevReload(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (!identity.ok || !validDevReloadBase(message)) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  const activation = devReloadActivation;
  if (!activation) {
    return { ok: false, error: "dev_reload_activation_missing_or_used" };
  }
  devReloadActivation = null;
  if (activation.expiresAt <= now()) {
    return { ok: false, error: "dev_reload_activation_expired" };
  }
  if (
    activation.requestId !== message.requestId ||
    activation.activationId !== message.activationId ||
    activation.activationToken !== message.activationToken ||
    activation.tabId !== identity.tabId ||
    activation.meetingCode !== identity.meetingCode ||
    activation.currentSourceMarker !== message.currentSourceMarker ||
    activation.targetSourceMarker !== message.targetSourceMarker
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  if (devReloadScheduled || acknowledgedDevReload || (await devReloadBusy())) {
    return { ok: false, error: "dev_reload_busy" };
  }
  acknowledgedDevReload = {
    activationId: activation.activationId,
    targetSourceMarker: activation.targetSourceMarker,
  };
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    targetSourceMarker: activation.targetSourceMarker,
    activationId: activation.activationId,
    reloadAfterMs: DEV_RELOAD_DELAY_MS,
  };
}

function scheduleAcknowledgedDevReload(activationId) {
  if (acknowledgedDevReload?.activationId !== activationId || devReloadScheduled) return;
  acknowledgedDevReload = null;
  devReloadScheduled = true;
  setTimeout(() => {
    try {
      chrome.runtime.reload();
    } catch {
      devReloadScheduled = false;
    }
  }, DEV_RELOAD_DELAY_MS);
}

function ownsPageSession(session, identity) {
  return session.tabId === identity.tabId && session.meetingCode === identity.meetingCode;
}

function configuredEngines(engineSetting) {
  if (typeof engineSetting !== "string" || !engineSetting) return null;
  const engines = SttState.enginesFor(engineSetting);
  if (
    !Array.isArray(engines) ||
    !engines.length ||
    new Set(engines).size !== engines.length ||
    engines.some((engine) => !VALID_ENGINES.has(engine))
  ) {
    return null;
  }
  return engines;
}

function configuredAttemptOwnedBy(identity) {
  return Boolean(
    currentConfiguredAttempt &&
    currentConfiguredAttempt.tabId === identity.tabId &&
    currentConfiguredAttempt.meetingCode === identity.meetingCode,
  );
}

function cancelConfiguredAttempt(tabId, meetingCode) {
  if (
    currentConfiguredAttempt &&
    currentConfiguredAttempt.tabId === tabId &&
    (!meetingCode || currentConfiguredAttempt.meetingCode === meetingCode)
  ) {
    currentConfiguredAttempt.cancelled = true;
    return true;
  }
  return false;
}

function persistedBridgeRun(run) {
  return {
    runId: run.runId,
    mode: run.mode,
    tabId: run.tabId,
    meetingCode: run.meetingCode,
    state: run.state,
    sessionId: run.sessionId || null,
    expectedSequence: run.expectedSequence,
    previousMuted: run.previousMuted,
    muteVerified: Boolean(run.muteVerified),
    muteOwned: Boolean(run.muteOwned),
    error: run.error || null,
    createdAt: run.createdAt,
    expiresAt: run.expiresAt,
  };
}

function normalizePersistedBridgeRun(raw) {
  if (
    !raw ||
    !BRIDGE_ID_RE.test(raw.runId || "") ||
    !["listener", "speaker"].includes(raw.mode) ||
    !Number.isInteger(raw.tabId) ||
    typeof raw.meetingCode !== "string" ||
    Meet.getMeetingCode(`https://meet.google.com/${raw.meetingCode}`) !== raw.meetingCode ||
    !BRIDGE_STATES.has(raw.state) ||
    !Number.isSafeInteger(raw.expectedSequence) ||
    raw.expectedSequence < 1 ||
    !Number.isFinite(raw.expiresAt)
  ) {
    return null;
  }
  return {
    runId: raw.runId,
    mode: raw.mode,
    tabId: raw.tabId,
    meetingCode: raw.meetingCode,
    state: raw.state,
    sessionId: BRIDGE_ID_RE.test(raw.sessionId || "") ? raw.sessionId : null,
    expectedSequence: raw.expectedSequence,
    previousMuted: typeof raw.previousMuted === "boolean" ? raw.previousMuted : null,
    muteVerified: Boolean(raw.muteVerified),
    muteOwned: Boolean(raw.muteOwned),
    error: typeof raw.error === "string" ? raw.error.slice(0, 64) : null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
    expiresAt: raw.expiresAt,
  };
}

async function saveBridgeRuns() {
  const snapshot = [...bridgeRuns.values()].map(persistedBridgeRun);
  const operation = bridgeSaveQueue
    .catch(() => {})
    .then(() =>
      chrome.storage.session.set({
        [BRIDGE_RUNS_STORAGE_KEY]: snapshot,
      }),
    );
  bridgeSaveQueue = operation.catch(() => {});
  await operation;
}

async function ensureBridgeRunsLoaded() {
  if (bridgeRunsLoaded) return;
  if (!bridgeRunsLoadPromise) {
    const pending = (async () => {
      const data = await chrome.storage.session.get([BRIDGE_RUNS_STORAGE_KEY]);
      const stored = Array.isArray(data[BRIDGE_RUNS_STORAGE_KEY])
        ? data[BRIDGE_RUNS_STORAGE_KEY]
        : [];
      for (const value of stored) {
        const run = normalizePersistedBridgeRun(value);
        if (run) bridgeRuns.set(run.runId, run);
      }
      bridgeRunsLoaded = true;
      const expired = [...bridgeRuns.values()].filter((run) => run.expiresAt <= now());
      for (const run of expired) {
        await releaseBridgeRun(run.runId, "bridge_expired");
      }
    })().finally(() => {
      if (bridgeRunsLoadPromise === pending) bridgeRunsLoadPromise = null;
    });
    bridgeRunsLoadPromise = pending;
  }
  await bridgeRunsLoadPromise;
}

function bridgeSpecMatches(script) {
  return Boolean(
    script &&
    script.id === BRIDGE_SCRIPT_SPEC.id &&
    script.runAt === BRIDGE_SCRIPT_SPEC.runAt &&
    script.world === BRIDGE_SCRIPT_SPEC.world &&
    script.persistAcrossSessions === false &&
    JSON.stringify(script.matches) === JSON.stringify(BRIDGE_SCRIPT_SPEC.matches) &&
    JSON.stringify(script.js) === JSON.stringify(BRIDGE_SCRIPT_SPEC.js),
  );
}

async function ensureBridgeRegistration() {
  if (!chrome.scripting?.registerContentScripts) {
    bridgeRegistrationState = { status: "unavailable", error: "registration_unavailable" };
    return { ok: false, ...bridgeRegistrationState };
  }
  if (!bridgeRegistrationPromise) {
    const pending = (async () => {
      try {
        const scripts = await chrome.scripting.getRegisteredContentScripts({
          ids: [BRIDGE_SCRIPT_ID],
        });
        if (scripts.length !== 1 || !bridgeSpecMatches(scripts[0])) {
          if (scripts.length) {
            await chrome.scripting.unregisterContentScripts({ ids: [BRIDGE_SCRIPT_ID] });
          }
          await chrome.scripting.registerContentScripts([{ ...BRIDGE_SCRIPT_SPEC }]);
        }
        bridgeRegistrationState = { status: "registered", error: null };
        return { ok: true, ...bridgeRegistrationState };
      } catch {
        bridgeRegistrationState = { status: "error", error: "registration_failed" };
        return { ok: false, ...bridgeRegistrationState };
      }
    })().finally(() => {
      if (bridgeRegistrationPromise === pending) bridgeRegistrationPromise = null;
    });
    bridgeRegistrationPromise = pending;
  }
  return bridgeRegistrationPromise;
}

function sanitizeBridgeRun(run) {
  return {
    runId: run.runId,
    mode: run.mode,
    state: run.state,
    sessionId: run.sessionId || null,
    expectedSequence: run.expectedSequence,
    muteVerified: run.mode === "speaker" ? Boolean(run.muteVerified) : null,
    error: run.error || null,
  };
}

function bridgeStateSnapshot(runs = [...bridgeRuns.values()]) {
  return {
    registration: { ...bridgeRegistrationState },
    runs: runs.map(sanitizeBridgeRun),
  };
}

function bridgeRunForIdentity(identity, mode) {
  return [...bridgeRuns.values()].find(
    (run) =>
      run.tabId === identity.tabId &&
      run.meetingCode === identity.meetingCode &&
      (!mode || run.mode === mode),
  );
}

async function verifiedTab(tabId) {
  if (!chrome.tabs?.get) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function muteSpeakerRun(run, senderTab) {
  const before = (await verifiedTab(run.tabId)) || senderTab;
  run.previousMuted = Boolean(before?.mutedInfo?.muted);
  if (run.previousMuted) {
    run.muteVerified = true;
    run.muteOwned = false;
    return true;
  }
  let updated;
  try {
    updated = await chrome.tabs.update(run.tabId, { muted: true });
  } catch {
    return false;
  }
  const after = updated?.mutedInfo?.muted ? updated : await verifiedTab(run.tabId);
  run.muteVerified = Boolean(after?.mutedInfo?.muted);
  run.muteOwned = Boolean(run.muteVerified && after?.mutedInfo?.extensionId === chrome.runtime.id);
  if (run.muteVerified && run.muteOwned) return true;
  try {
    await chrome.tabs.update(run.tabId, { muted: false });
  } catch {
    // The failed verification remains visible and cleanup retains the run.
  }
  run.muteVerified = false;
  run.muteOwned = false;
  return false;
}

async function restoreSpeakerMute(run, tabClosed) {
  if (run.mode !== "speaker" || !run.muteOwned || run.previousMuted || tabClosed) return true;
  const tab = await verifiedTab(run.tabId);
  if (!tab) return tabClosed;
  if (!tab.mutedInfo?.muted || tab.mutedInfo.extensionId !== chrome.runtime.id) return true;
  try {
    const updated = await chrome.tabs.update(run.tabId, { muted: false });
    return updated?.mutedInfo?.muted === false;
  } catch {
    return false;
  }
}

async function releaseBridgeRun(runId, reason, options = {}) {
  const run = bridgeRuns.get(runId);
  if (!run) return { ok: true, stale: true };
  if (options.sendControl !== false && !options.tabClosed) {
    try {
      await chrome.tabs.sendMessage(run.tabId, {
        type: "BRIDGE_CONTROL",
        payload: {
          runId: run.runId,
          mode: run.mode,
          sessionId: run.sessionId || null,
          state: "cleanup",
        },
      });
    } catch {
      // Navigation may already have removed the content script.
    }
  }
  const muteRestored = await restoreSpeakerMute(run, Boolean(options.tabClosed));
  if (!muteRestored) {
    run.state = "error";
    run.error = "mute_restore_failed";
    await saveBridgeRuns();
    return { ok: false, error: run.error };
  }
  bridgeRuns.delete(runId);
  bridgeQueues.delete(runId);
  await saveBridgeRuns();
  return { ok: true, reason: typeof reason === "string" ? reason : "bridge_released" };
}

async function releaseBridgeRunsForTab(tabId, meetingCode, reason, options = {}) {
  await ensureBridgeRunsLoaded();
  const runs = [...bridgeRuns.values()].filter(
    (run) => run.tabId === tabId && (!meetingCode || run.meetingCode === meetingCode),
  );
  return Promise.all(runs.map((run) => releaseBridgeRun(run.runId, reason, options)));
}

async function registerBridgePage(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (
    !payload ||
    !BRIDGE_ID_RE.test(payload.runId || "") ||
    !["listener", "speaker"].includes(payload.mode) ||
    payload.state !== "hooked"
  ) {
    return { ok: false, error: "invalid_bridge_ready" };
  }
  await ensureBridgeRunsLoaded();
  const registration = await ensureBridgeRegistration();
  if (!registration.ok) return registration;
  const existing = bridgeRuns.get(payload.runId);
  if (
    existing &&
    (existing.tabId !== identity.tabId ||
      existing.meetingCode !== identity.meetingCode ||
      existing.mode !== payload.mode)
  ) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  const otherForTab = [...bridgeRuns.values()].find(
    (run) => run.runId !== payload.runId && run.tabId === identity.tabId,
  );
  if (otherForTab) return { ok: false, error: "bridge_tab_busy" };
  const run = existing || {
    runId: payload.runId,
    mode: payload.mode,
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    state: "hooked",
    sessionId: null,
    expectedSequence: 1,
    previousMuted: null,
    muteVerified: false,
    muteOwned: false,
    error: null,
    createdAt: now(),
    expiresAt: now() + 15 * 60 * 1000,
  };
  bridgeRuns.set(run.runId, run);
  if (run.mode === "speaker" && !run.muteVerified) {
    if (!(await muteSpeakerRun(run, sender.tab))) {
      run.state = "error";
      run.error = "mute_verification_failed";
      await saveBridgeRuns();
      return { ok: false, error: run.error, bridge: sanitizeBridgeRun(run) };
    }
  }
  run.state = "ready";
  run.error = null;
  await saveBridgeRuns();
  return { ok: true, bridge: sanitizeBridgeRun(run), registration: { ...bridgeRegistrationState } };
}

async function bridgeStateForSender(sender) {
  await ensureBridgeRunsLoaded();
  if (!sender?.tab) return bridgeStateSnapshot();
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  return bridgeStateSnapshot(
    [...bridgeRuns.values()].filter(
      (run) => run.tabId === identity.tabId && run.meetingCode === identity.meetingCode,
    ),
  );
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
  if (payload.bridgeInput === true) {
    if (!BRIDGE_ID_RE.test(payload.bridgeRunId || "")) return "missing_bridge_run_id";
  } else if (!payload.streamId || typeof payload.streamId !== "string") {
    return "missing_stream_id";
  }
  if (!Array.isArray(payload.engines) || !payload.engines.length) return "missing_engines";
  const engines = [...new Set(payload.engines)];
  if (engines.length !== payload.engines.length || engines.some((e) => !VALID_ENGINES.has(e))) {
    return "invalid_engines";
  }
  if (!payload.keys || engines.some((engine) => !payload.keys[engine])) return "missing_api_key";
  return null;
}

async function startConfiguredStt(request, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (!request || typeof request !== "object") {
    return { ok: false, error: "missing_start_payload" };
  }
  if (
    typeof request.sessionId !== "string" ||
    !request.sessionId ||
    request.sessionId.length > 200
  ) {
    return { ok: false, error: "missing_session_id" };
  }
  const engines = configuredEngines(request.engineSetting);
  if (!engines) return { ok: false, error: "invalid_engines" };
  if (currentConfiguredAttempt) return { ok: false, error: "configured_start_busy" };

  const attempt = {
    sessionId: request.sessionId,
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    cancelled: false,
  };
  currentConfiguredAttempt = attempt;
  try {
    await ensureRecovered();
    await ensureBridgeRunsLoaded();
    if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
      return { ok: false, error: "start_cancelled" };
    }
    const existing = await sessionSnapshot();
    if (SttState.isActiveStatus(existing.status)) {
      return { ok: false, error: "session_busy" };
    }

    const fields = engines.map((engine) => LOCAL_FIELD_FOR_ENGINE[engine]);
    let settings;
    try {
      settings = await chrome.storage.local.get(fields);
    } catch {
      return { ok: false, error: "settings_unavailable" };
    }
    if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
      return { ok: false, error: "start_cancelled" };
    }
    const keys = Object.fromEntries(
      engines.map((engine) => {
        const value = settings?.[LOCAL_FIELD_FOR_ENGINE[engine]];
        return [engine, typeof value === "string" ? value.trim() : ""];
      }),
    );
    if (engines.some((engine) => !keys[engine])) {
      return { ok: false, error: "missing_api_key" };
    }

    const bridge = bridgeRunForIdentity(identity, "listener");
    let streamId = null;
    if (bridge) {
      if (bridge.state !== "ready" || bridge.sessionId) {
        return { ok: false, error: "bridge_not_ready" };
      }
    } else {
      try {
        streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: identity.tabId });
      } catch {
        return { ok: false, error: "tab_capture_unavailable" };
      }
      if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
        return { ok: false, error: "start_cancelled" };
      }
      if (typeof streamId !== "string" || !streamId) {
        return { ok: false, error: "tab_capture_unavailable" };
      }
    }

    const result = await startStt({
      sessionId: attempt.sessionId,
      tabId: identity.tabId,
      meetingCode: identity.meetingCode,
      streamId,
      engines,
      keys,
      ...(bridge ? { bridgeInput: true, bridgeRunId: bridge.runId } : {}),
    });
    if (bridge && result.ok) {
      bridge.sessionId = attempt.sessionId;
      bridge.state = "providers_ready";
      await saveBridgeRuns();
      let controlled = false;
      try {
        const response = await chrome.tabs.sendMessage(identity.tabId, {
          type: "BRIDGE_CONTROL",
          payload: {
            runId: bridge.runId,
            mode: "listener",
            sessionId: attempt.sessionId,
            state: "start",
          },
        });
        controlled = response?.ok === true;
      } catch {
        controlled = false;
      }
      if (!controlled) {
        await stopStt({ sessionId: attempt.sessionId, reason: "bridge_control_unavailable" });
        await releaseBridgeRun(bridge.runId, "bridge_control_unavailable");
        return { ok: false, error: "bridge_control_unavailable" };
      }
    }
    return sanitizeOwnedOperationForPage(result, identity, attempt.sessionId);
  } finally {
    if (currentConfiguredAttempt === attempt) currentConfiguredAttempt = null;
  }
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
      inputKind: payload.bridgeInput ? "meet-page-pcm16" : "meet-tab-audio",
      bridgeRunId: payload.bridgeInput ? payload.bridgeRunId : null,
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
  await ensureBridgeRunsLoaded();

  let ownedBridgeRunId = null;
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
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) {
      ownedBridgeRunId = session.bridgeRunId;
    }
    session.status = "stopping";
    return "stop";
  });

  if (admission !== "stop") {
    return { ok: true, stale: admission === "stale", session: await sessionSnapshot() };
  }

  const cleaned = await teardownOffscreen(sessionId, request.reason);
  if (cleaned) await settleSessionAfterCleanup(sessionId, "stopped");
  if (ownedBridgeRunId) {
    await releaseBridgeRun(ownedBridgeRunId, request.reason || "stt_stopped");
  }
  return {
    ok: cleaned,
    ...(cleaned ? {} : { error: "resource_cleanup_pending" }),
    session: await sessionSnapshot(),
  };
}

async function failSession(message) {
  const sessionId = message && message.sessionId;
  const failure = errorText(message && message.error);
  await ensureBridgeRunsLoaded();
  let ownedBridgeRunId = null;
  const shouldTeardown = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !["starting", "running"].includes(session.status)) {
      return false;
    }
    if (currentAttempt && currentAttempt.sessionId === sessionId) {
      currentAttempt.cancelled = true;
    }
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) {
      ownedBridgeRunId = session.bridgeRunId;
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
    if (ownedBridgeRunId) {
      await releaseBridgeRun(ownedBridgeRunId, "provider_session_failed");
    }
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
      inputSource: { kind: session.inputKind || "meet-tab-audio", tabId: session.tabId },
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

function pendingPageSession(attempt, status = "starting") {
  return sanitizeSessionForPage({
    sessionId: attempt?.sessionId || null,
    tabId: attempt?.tabId || null,
    meetingCode: attempt?.meetingCode || null,
    status,
    running: false,
    engines: [],
    transcripts: {},
    providers: {},
    error: null,
    startedAt: null,
    stoppedAt: status === "stopped" ? now() : null,
    updatedAt: now(),
  });
}

async function ownedPageState(sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  await ensureRecovered();
  const session = await sessionSnapshot();
  if (configuredAttemptOwnedBy(identity)) {
    if (
      session.sessionId === currentConfiguredAttempt.sessionId &&
      ownsPageSession(session, identity)
    ) {
      return sanitizeSessionForPage(session);
    }
    return pendingPageSession(currentConfiguredAttempt);
  }
  if (currentConfiguredAttempt || (session.sessionId && !ownsPageSession(session, identity))) {
    return { ok: false, error: "not_session_owner" };
  }
  return sanitizeSessionForPage(session);
}

async function stopOwnedPageSession(sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const cancelled = cancelConfiguredAttempt(identity.tabId, identity.meetingCode);
  await ensureRecovered();
  const session = await sessionSnapshot();
  if (session.sessionId && !ownsPageSession(session, identity)) {
    if (cancelled) {
      return { ok: true, session: pendingPageSession(null, "stopped") };
    }
    return { ok: false, error: "not_session_owner" };
  }
  if (SttState.isActiveStatus(session.status)) {
    const expectedSessionId = session.sessionId;
    const result = await stopStt({ sessionId: expectedSessionId, reason: "page_user_stopped" });
    const fallbackStatus = result.ok ? "stopped" : "stopping";
    const fallbackSession = {
      ...session,
      status: fallbackStatus,
      running: false,
      providers: Object.fromEntries(
        session.engines.map((engine) => [
          engine,
          { ...session.providers[engine], status: fallbackStatus },
        ]),
      ),
      stoppedAt: fallbackStatus === "stopped" ? now() : session.stoppedAt,
      updatedAt: now(),
    };
    return sanitizeOwnedOperationForPage(result, identity, expectedSessionId, fallbackSession);
  }
  if (cancelled && !session.sessionId) {
    return { ok: true, session: pendingPageSession(null, "stopped") };
  }
  return { ok: true, session: sanitizeSessionForPage(session) };
}

async function updateBridgeStatus(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (
    !payload ||
    !BRIDGE_ID_RE.test(payload.runId || "") ||
    !["listener", "speaker"].includes(payload.mode) ||
    !BRIDGE_STATES.has(payload.state)
  ) {
    return { ok: false, error: "invalid_bridge_status" };
  }
  await ensureBridgeRunsLoaded();
  const run = bridgeRuns.get(payload.runId);
  if (!run || !ownsPageSession(run, identity) || run.mode !== payload.mode) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (run.sessionId && payload.sessionId !== run.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  if (!run.sessionId && payload.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  run.state = payload.state;
  run.error = payload.state === "error" ? "bridge_page_failed" : null;
  await saveBridgeRuns();
  if (payload.state === "error") {
    if (run.sessionId) {
      const session = await sessionSnapshot();
      if (session.sessionId === run.sessionId && ownsPageSession(session, identity)) {
        await stopStt({ sessionId: run.sessionId, reason: "bridge_page_failed" });
      }
    }
    await releaseBridgeRun(run.runId, "bridge_page_failed", { sendControl: false });
  } else if (payload.state === "cleaned") {
    if (run.sessionId) {
      const session = await sessionSnapshot();
      if (session.sessionId === run.sessionId && ownsPageSession(session, identity)) {
        await stopStt({ sessionId: run.sessionId, reason: "bridge_page_cleaned" });
      }
    }
    await releaseBridgeRun(run.runId, "bridge_page_cleaned", { sendControl: false });
  }
  return { ok: true, bridge: sanitizeBridgeRun(run) };
}

function validBridgePcm(payload) {
  return Boolean(
    payload &&
    BRIDGE_ID_RE.test(payload.runId || "") &&
    BRIDGE_ID_RE.test(payload.sessionId || "") &&
    Number.isSafeInteger(payload.sequence) &&
    payload.sequence > 0 &&
    Number.isSafeInteger(payload.sampleRate) &&
    payload.sampleRate >= 8000 &&
    payload.sampleRate <= 96000 &&
    typeof payload.pcmBase64 === "string" &&
    payload.pcmBase64.length > 0 &&
    payload.pcmBase64.length <= BRIDGE_MAX_PCM_BASE64_CHARS &&
    payload.pcmBase64.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(payload.pcmBase64),
  );
}

function relayBridgePcm(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return Promise.resolve(identity);
  if (!validBridgePcm(payload)) {
    return ensureBridgeRunsLoaded().then(async () => {
      const run = bridgeRuns.get(payload?.runId);
      if (
        run?.mode === "listener" &&
        ownsPageSession(run, identity) &&
        run.sessionId === payload?.sessionId
      ) {
        run.state = "error";
        run.error = "invalid_bridge_pcm";
        await saveBridgeRuns();
        await stopStt({ sessionId: run.sessionId, reason: run.error });
      }
      return { ok: false, error: "invalid_bridge_pcm" };
    });
  }
  const prior = bridgeQueues.get(payload.runId) || Promise.resolve();
  const operation = prior
    .catch(() => {})
    .then(async () => {
      await ensureBridgeRunsLoaded();
      const run = bridgeRuns.get(payload.runId);
      if (
        !run ||
        run.mode !== "listener" ||
        !ownsPageSession(run, identity) ||
        run.sessionId !== payload.sessionId ||
        !["providers_ready", "running"].includes(run.state)
      ) {
        return { ok: false, error: "bridge_owner_mismatch" };
      }
      if (payload.sequence !== run.expectedSequence) {
        run.state = "error";
        run.error = "bridge_sequence_invalid";
        await saveBridgeRuns();
        await stopStt({ sessionId: run.sessionId, reason: run.error });
        return { ok: false, error: "bridge_sequence_invalid" };
      }
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "BRIDGE_PCM",
          runId: run.runId,
          sessionId: run.sessionId,
          sequence: payload.sequence,
          sampleRate: payload.sampleRate,
          pcmBase64: payload.pcmBase64,
        });
      } catch {
        response = { ok: false, error: "bridge_input_failed" };
      }
      if (!response?.ok) {
        run.state = "error";
        run.error = "bridge_input_failed";
        await stopStt({ sessionId: run.sessionId, reason: run.error });
        return { ok: false, error: run.error };
      }
      run.expectedSequence += 1;
      run.state = "running";
      await saveBridgeRuns();
      return { ok: true, sequence: payload.sequence };
    });
  bridgeQueues.set(
    payload.runId,
    operation.catch(() => {}),
  );
  return operation;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  let operation = null;
  if (message.type === "DEV_RELOAD_STATUS") operation = devReloadStatus(message, sender);
  if (message.type === "DEV_RELOAD_ACTIVATE") operation = activateDevReload(message, sender);
  if (message.type === "DEV_RELOAD_CONFIRM") operation = confirmDevReload(message, sender);
  if (message.type === "BRIDGE_ENSURE_REGISTERED") operation = ensureBridgeRegistration();
  if (message.type === "BRIDGE_GET_STATE")
    operation = Promise.resolve(bridgeStateForSender(sender));
  if (message.type === "BRIDGE_PAGE_READY") operation = registerBridgePage(message.payload, sender);
  if (message.type === "BRIDGE_STATUS") operation = updateBridgeStatus(message.payload, sender);
  if (message.type === "BRIDGE_PCM") operation = relayBridgePcm(message.payload, sender);
  if (message.type === "STT_START_CONFIGURED") {
    operation = startConfiguredStt(message.payload, sender);
  }
  if (message.type === "STT_STOP_OWNED") {
    const identity = pageSenderIdentity(sender);
    if (identity.ok) cancelConfiguredAttempt(identity.tabId, identity.meetingCode);
    operation = stopOwnedPageSession(sender);
  }
  if (message.type === "STT_GET_OWNED_STATE") operation = ownedPageState(sender);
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
    cancelConfiguredAttempt(sender.tab.id, message.meetingCode);
    operation = ensureRecovered().then(async () => {
      const result = await stopOwnedSession(sender.tab.id, message.meetingCode, message.reason);
      await releaseBridgeRunsForTab(
        sender.tab.id,
        message.meetingCode,
        message.reason || "meeting_left",
      );
      return result;
    });
  }
  if (!operation) {
    return false;
  }
  operation
    .then((result) => {
      sendResponse(result);
      if (message.type === "DEV_RELOAD_CONFIRM" && result?.ok === true) {
        scheduleAcknowledgedDevReload(result.activationId);
      }
    })
    .catch((error) => sendResponse({ ok: false, error: errorText(error) }));
  return true;
});

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    cancelConfiguredAttempt(tabId, null);
    ensureRecovered()
      .then(async () => {
        await Promise.all([
          stopOwnedSession(tabId, null, "tab_closed"),
          stopOwnedAudioCheck(tabId, "tab_closed"),
        ]);
        await releaseBridgeRunsForTab(tabId, null, "tab_closed", { tabClosed: true });
      })
      .catch(() => {});
  });
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (typeof changeInfo.url !== "string") {
      return;
    }
    const nextCode = Meet.getMeetingCode(changeInfo.url);
    if (
      currentConfiguredAttempt?.tabId === tabId &&
      nextCode !== currentConfiguredAttempt.meetingCode
    ) {
      cancelConfiguredAttempt(tabId, currentConfiguredAttempt.meetingCode);
    }
    ensureRecovered()
      .then(ensureBridgeRunsLoaded)
      .then(sessionSnapshot)
      .then((session) => {
        const audioStop = stopOwnedAudioCheck(tabId, "tab_navigated");
        const activeSessionWillReleaseBridge =
          SttState.isActiveStatus(session.status) &&
          session.tabId === tabId &&
          nextCode !== session.meetingCode;
        const bridgeStop = Promise.all(
          [...bridgeRuns.values()]
            .filter(
              (run) =>
                run.tabId === tabId &&
                run.meetingCode !== nextCode &&
                !(activeSessionWillReleaseBridge && run.runId === session.bridgeRunId),
            )
            .map((run) => releaseBridgeRun(run.runId, "tab_navigated")),
        );
        if (activeSessionWillReleaseBridge) {
          return Promise.all([
            stopStt({ sessionId: session.sessionId, reason: "tab_navigated" }),
            audioStop,
            bridgeStop,
          ]);
        }
        return Promise.all([audioStop, bridgeStop]);
      })
      .catch(() => {});
  });
}

if (chrome.scripting?.registerContentScripts) {
  ensureBridgeRegistration().catch(() => {});
}
