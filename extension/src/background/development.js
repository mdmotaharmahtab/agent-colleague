// Development-only tools: reloading the extension when the source on disk
// changes, bringing a task-owned Meet tab to the front, and serving the
// hash-checked test recordings. Each refuses unless the extension is an
// unpacked development install.

/* global ACTIVE_AUDIO_CHECK_STATUSES, BRIDGE_ID_RE, DEV_RELOAD_ACTIVATION_TTL_MS,
   DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS, DEV_RELOAD_BROKER_ALARM,
   DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS, DEV_RELOAD_BROKER_PERIOD_MINUTES,
   DEV_RELOAD_BROKER_RECEIPT_KEY, DEV_RELOAD_BROKER_URL, DEV_RELOAD_DELAY_MS,
   DEV_RELOAD_REQUEST_ID_RE, Meet, now, SOURCE_MARKER_RE, SttState, TERMINAL_BRIDGE_STATES,
   withTimeout -- from shared.js */
/* global DEFAULT_ACTION_FIXTURE_IDS, DEV_ACTION_FIXTURE_MAX_BYTES -- from fixture-contracts.js */
/* global pageSenderIdentity, sessionSnapshot -- from session-store.js */
/* global actionTaskContract -- from action-records.js */
/* global offscreenAudioCheckRequestId, offscreenOwnerSessionId -- from offscreen-document.js */
/* global ensureRecovered, reconcileRetainedSession -- from session-recovery.js */
/* global cleanupTasks, currentAttempt, currentConfiguredAttempt -- from session-lifecycle.js */
/* global bridgeQueues, bridgeRuns, ensureBridgeRunsLoaded, releaseBridgeRun, verifiedTab
   -- from audio-bridge.js */
/* global audioCheckState, audioCleanupTasks, currentAudioCheckAttempt -- from audio-check.js */
/* global actionEventQueues -- from action-relay.js */
/* global demoRun, pollDemoCommand -- from demo-runner.js */
/* global SOURCE_MARKER -- from background.js */
/* exported acknowledgedDevReload, devReloadScheduled, requireDevelopmentInstall, activateDevTab,
   randomHex, checkDevReloadBroker, initializeDevReloadBroker, fetchApprovedActionFixture,
   devReloadStatus, activateDevReload, confirmDevReload, scheduleAcknowledgedDevReload */

let devReloadActivation = null;
let acknowledgedDevReload = null;
let devReloadScheduled = false;
let devReloadBrokerCheckPromise = null;

const devReloadBridgeCleanupTasks = new Map();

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

// Development-only tab control. Google Meet only finishes joining a visible
// tab and the external browser tools cannot front a tab, so a task-owned Meet
// tab may ask the extension to activate itself or the other UsefulNote tab
// in the same meeting and window. Nothing outside the sender's meeting is
// ever touched.
const DEV_TAB_ACTIVATE_TARGETS = new Set(["self", "other"]);

async function activateDevTab(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (
    !identity.ok ||
    !validDevReloadBase(message) ||
    !DEV_TAB_ACTIVATE_TARGETS.has(message.target)
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  let target = sender.tab;
  if (message.target === "other") {
    let candidates = [];
    try {
      candidates = await chrome.tabs.query({ url: "https://meet.google.com/*" });
    } catch {
      return { ok: false, error: "dev_tab_not_found" };
    }
    const meetingCode = Meet.getMeetingCode(sender.tab.url);
    target =
      candidates.find(
        (tab) =>
          tab?.id !== sender.tab.id &&
          (sender.tab.windowId === undefined || tab.windowId === sender.tab.windowId) &&
          typeof tab.url === "string" &&
          Meet.getMeetingCode(tab.url) === meetingCode,
      ) || null;
    if (!target) return { ok: false, error: "dev_tab_not_found" };
  }
  try {
    await chrome.tabs.update(target.id, { active: true });
    if (chrome.windows?.update && Number.isSafeInteger(target.windowId)) {
      await chrome.windows.update(target.windowId, { focused: true });
    }
  } catch {
    return { ok: false, error: "dev_tab_not_found" };
  }
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    activatedTabId: target.id,
    activatedTarget: message.target,
  };
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function devReloadBusy(bridgeCleanupAttempts = new Set()) {
  await Promise.all([ensureRecovered(), ensureBridgeRunsLoaded()]);
  await reconcileRetainedSession("development_reload");
  const session = await sessionSnapshot();
  reconcileActionEventQueuesForReload(session);
  // Never let reload housekeeping touch a speaker/listener bridge while an
  // owned capture or action session is still active. A completed speaker is
  // still part of the same evidence lifecycle until the listener stops.
  if (
    SttState.isActiveStatus(session.status) ||
    currentAttempt ||
    currentConfiguredAttempt ||
    cleanupTasks.size > 0 ||
    offscreenOwnerSessionId ||
    ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) ||
    currentAudioCheckAttempt ||
    audioCleanupTasks.size > 0 ||
    offscreenAudioCheckRequestId
  ) {
    return true;
  }
  const releasableBridgeRunIds = await reconcileBridgeRunsForReload(bridgeCleanupAttempts);
  const activeBridgeRuns = [...bridgeRuns.values()].filter(
    (run) => !TERMINAL_BRIDGE_STATES.has(run.state) && !releasableBridgeRunIds.has(run.runId),
  );
  return Boolean(activeBridgeRuns.length > 0 || bridgeQueues.size > 0);
}

function releaseBridgeRunForDevReload(run, reason, options) {
  const existing = devReloadBridgeCleanupTasks.get(run.runId);
  if (existing) return existing;
  const pending = withTimeout(
    releaseBridgeRun(run.runId, reason, options),
    DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS,
    "dev_reload_bridge_cleanup_timeout",
  )
    .catch(() => null)
    .finally(() => {
      if (devReloadBridgeCleanupTasks.get(run.runId) === pending) {
        devReloadBridgeCleanupTasks.delete(run.runId);
      }
    });
  devReloadBridgeCleanupTasks.set(run.runId, pending);
  return pending;
}

async function reconcileBridgeRunsForReload(bridgeCleanupAttempts) {
  const releasableRunIds = new Set();
  for (const run of [...bridgeRuns.values()]) {
    const tab = await verifiedTab(run.tabId);
    const currentCode = tab?.url ? Meet.getMeetingCode(tab.url) : null;
    const terminal = TERMINAL_BRIDGE_STATES.has(run.state);
    if (tab && currentCode === run.meetingCode && run.expiresAt > now() && !terminal) continue;
    releasableRunIds.add(run.runId);
    if (!bridgeCleanupAttempts.has(run.runId)) {
      bridgeCleanupAttempts.add(run.runId);
      await releaseBridgeRunForDevReload(
        run,
        terminal
          ? `bridge_${run.state}`
          : run.expiresAt <= now()
            ? "bridge_expired"
            : "bridge_tab_absent_or_navigated",
        {
          tabClosed: !tab,
          sendControl: terminal && run.state !== "cleaned",
        },
      );
    }
  }
  for (const runId of bridgeQueues.keys()) {
    const run = bridgeRuns.get(runId);
    if (!run || TERMINAL_BRIDGE_STATES.has(run.state) || releasableRunIds.has(runId)) {
      bridgeQueues.delete(runId);
    }
  }
  return releasableRunIds;
}

function reconcileActionEventQueuesForReload(session) {
  const activeSessionId = SttState.isActiveStatus(session?.status) ? session.sessionId : null;
  for (const sessionId of actionEventQueues.keys()) {
    if (sessionId !== activeSessionId) actionEventQueues.delete(sessionId);
  }
}

function devReloadReserved() {
  return Boolean(
    devReloadScheduled ||
    acknowledgedDevReload ||
    (devReloadActivation && devReloadActivation.expiresAt > now()),
  );
}

async function fetchDevReloadBrokerTarget() {
  if (typeof fetch !== "function") return null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = controller
    ? setTimeout(() => controller.abort(), DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS)
    : null;
  try {
    const response = await fetch(DEV_RELOAD_BROKER_URL, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return payload?.schemaVersion === 1 &&
      payload.ok === true &&
      SOURCE_MARKER_RE.test(payload.targetSourceMarker || "")
      ? payload.targetSourceMarker
      : null;
  } catch {
    return null;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

async function recordDevReloadBrokerReceipt(targetSourceMarker) {
  if (!chrome.storage?.local?.set) return false;
  try {
    await chrome.storage.local.set({
      [DEV_RELOAD_BROKER_RECEIPT_KEY]: {
        schemaVersion: 1,
        kind: "development_extension_reload",
        currentSourceMarker: SOURCE_MARKER,
        targetSourceMarker,
        broker: "127.0.0.1:43128/v1/extension-reload-target",
        observedAtMs: now(),
      },
    });
    return true;
  } catch {
    return false;
  }
}

async function runDevReloadBrokerCheck(developmentConfirmed = false) {
  const bridgeCleanupAttempts = new Set();
  if (demoRun) return { status: "demo_running" };
  if (devReloadReserved()) return { status: "reload_reserved" };
  if (!developmentConfirmed) {
    const development = await requireDevelopmentInstall();
    if (!development.ok) return { status: "not_development" };
  }
  if (await devReloadBusy(bridgeCleanupAttempts)) return { status: "busy" };

  const targetSourceMarker = await fetchDevReloadBrokerTarget();
  if (!targetSourceMarker) return { status: "target_unavailable" };
  if (targetSourceMarker === SOURCE_MARKER) return { status: "current" };
  if (devReloadReserved() || (await devReloadBusy(bridgeCleanupAttempts))) {
    return { status: "busy" };
  }
  if (!(await recordDevReloadBrokerReceipt(targetSourceMarker))) {
    return { status: "receipt_unavailable" };
  }
  if (devReloadReserved() || (await devReloadBusy(bridgeCleanupAttempts))) {
    return { status: "busy" };
  }

  devReloadScheduled = true;
  try {
    chrome.runtime.reload();
    return { status: "reload_requested" };
  } catch {
    devReloadScheduled = false;
    return { status: "reload_failed" };
  }
}

function checkDevReloadBroker(developmentConfirmed = false) {
  if (devReloadBrokerCheckPromise) return devReloadBrokerCheckPromise;
  const pending = runDevReloadBrokerCheck(developmentConfirmed).finally(() => {
    if (devReloadBrokerCheckPromise === pending) devReloadBrokerCheckPromise = null;
  });
  devReloadBrokerCheckPromise = pending;
  return pending;
}

async function ensureDevReloadBrokerAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  try {
    const existing = await chrome.alarms.get(DEV_RELOAD_BROKER_ALARM);
    if (!existing) {
      await chrome.alarms.create(DEV_RELOAD_BROKER_ALARM, {
        periodInMinutes: DEV_RELOAD_BROKER_PERIOD_MINUTES,
      });
    }
  } catch {
    // A missing alarm must not affect normal extension behavior.
  }
}

async function initializeDevReloadBroker() {
  if (typeof fetch !== "function" || !chrome.alarms?.onAlarm) return;
  const development = await requireDevelopmentInstall();
  if (!development.ok) return;
  await ensureDevReloadBrokerAlarm();
  await checkDevReloadBroker(true);
  await pollDemoCommand();
}

function base64FromBytes(bytes) {
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  }
  return btoa(parts.join(""));
}

async function fetchApprovedActionFixture(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  const taskKind = message.taskKind || "action_item";
  const fixtureId = message.fixtureId || DEFAULT_ACTION_FIXTURE_IDS[taskKind];
  const contract = actionTaskContract(taskKind, fixtureId);
  if (
    !identity.ok ||
    !contract ||
    message.contentSourceMarker !== SOURCE_MARKER ||
    message.expectedSha256 !== contract.fixtureSha256 ||
    !BRIDGE_ID_RE.test(message.runId || "")
  ) {
    return { ok: false, error: "approved_fixture_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  await ensureBridgeRunsLoaded();
  const run = bridgeRuns.get(message.runId);
  if (
    !run ||
    run.mode !== "speaker" ||
    run.tabId !== identity.tabId ||
    run.meetingCode !== identity.meetingCode ||
    run.state !== "ready" ||
    !run.muteVerified
  ) {
    return { ok: false, error: "approved_fixture_bridge_not_ready" };
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 5000) : null;
  try {
    const response = await fetch(contract.fixtureUrl, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: { Accept: "audio/wav" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const contentLength = Number(response?.headers?.get?.("content-length"));
    if (
      !response?.ok ||
      response.headers.get("content-type") !== "audio/wav" ||
      response.headers.get("x-usefulnote-sha256") !== contract.fixtureSha256 ||
      !Number.isSafeInteger(contentLength) ||
      contentLength < 44 ||
      contentLength > DEV_ACTION_FIXTURE_MAX_BYTES
    ) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== contentLength) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = [...new Uint8Array(digest)]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
    if (sha256 !== contract.fixtureSha256) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    return {
      ok: true,
      sourceMarker: SOURCE_MARKER,
      taskKind,
      fixtureId: contract.fixtureId,
      sha256,
      bytes: bytes.length,
      wavBase64: base64FromBytes(bytes),
    };
  } catch {
    return { ok: false, error: "approved_fixture_not_ready" };
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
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
