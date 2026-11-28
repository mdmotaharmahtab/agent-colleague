// After the worker restarts, works out whether the session left in storage is
// still running in the offscreen document, and cleans it up when it is not.

/* global BRIDGE_ID_RE, Meet, STOP_TIMEOUT_MS, SttState, withTimeout -- from shared.js */
/* global mergeProviderReadiness, mutateSession, pageSenderIdentity, sessionSnapshot
   -- from session-store.js */
/* global hasOffscreen, offscreenOwnerSessionId, settleSessionAfterCleanup, teardownOffscreen
   -- from offscreen-document.js */
/* global cleanupTasks, currentAttempt, currentConfiguredAttempt -- from session-lifecycle.js */
/* global ensureBridgeRunsLoaded, releaseBridgeRun, verifiedTab -- from audio-bridge.js */
/* exported providersAreReady, reconcileRetainedSession, recoverRetainedPageSession,
   ensureRecovered */

let recoveryPromise = null;
let recoveryComplete = false;

let retainedSessionReconciliationPromise = null;

function providersAreReady(engines, providers) {
  return engines.every((engine) => providers && providers[engine]?.status === "ready");
}

function retainedSessionRuntimeMatches(localSession, remoteSession) {
  if (
    !remoteSession ||
    remoteSession.sessionId !== localSession.sessionId ||
    remoteSession.status !== "running" ||
    !providersAreReady(localSession.engines, remoteSession.providers)
  ) {
    return false;
  }
  if (localSession.mode !== "action") return true;
  return Boolean(
    remoteSession.mode === "action" &&
    remoteSession.action?.runId === localSession.action?.runId &&
    remoteSession.action?.routeId === localSession.action?.routeId &&
    remoteSession.action?.taskKind === localSession.action?.taskKind &&
    remoteSession.providers?.[localSession.action?.routeId]?.status === "ready",
  );
}

async function assessRetainedSession(initial, trigger) {
  if (!SttState.isActiveStatus(initial.status)) return { state: "inactive" };
  if (cleanupTasks.has(initial.sessionId)) {
    return { state: "live", reason: "cleanup_active" };
  }
  if (
    trigger !== "worker_restart_reconciliation" &&
    initial.status === "stopping" &&
    offscreenOwnerSessionId === initial.sessionId
  ) {
    return { state: "live", reason: "late_cleanup_active" };
  }
  if (
    (currentAttempt && currentAttempt.sessionId === initial.sessionId) ||
    (currentConfiguredAttempt && currentConfiguredAttempt.sessionId === initial.sessionId)
  ) {
    return { state: "live", reason: "local_start_active" };
  }

  const ownerTab = Number.isInteger(initial.tabId) ? await verifiedTab(initial.tabId) : null;
  if (!ownerTab) {
    return { state: "stale", reason: "owner_tab_absent", terminalStatus: "stopped" };
  }
  if (Meet.getMeetingCode(ownerTab.url) !== initial.meetingCode) {
    return { state: "stale", reason: "owner_tab_navigated", terminalStatus: "stopped" };
  }

  let exists;
  try {
    exists = await hasOffscreen();
  } catch {
    return { state: "unverified", reason: "offscreen_context_unavailable" };
  }
  if (!exists) {
    return {
      state: "stale",
      reason: "offscreen_missing",
      terminalStatus: initial.status === "stopping" && !initial.error ? "stopped" : "error",
    };
  }

  const remote = await withTimeout(
    chrome.runtime.sendMessage({ target: "offscreen", type: "STATUS" }),
    STOP_TIMEOUT_MS,
    "offscreen_status_timeout",
  ).catch(() => null);
  if (!remote || remote.ok !== true) {
    return { state: "unverified", reason: "offscreen_status_unavailable" };
  }
  if (retainedSessionRuntimeMatches(initial, remote.session)) {
    return { state: "live", reason: "owner_and_runtime_live", remoteSession: remote.session };
  }
  if (!remote.session) {
    return { state: "stale", reason: "offscreen_session_missing", terminalStatus: "error" };
  }
  if (remote.session.sessionId !== initial.sessionId) {
    return { state: "stale", reason: "offscreen_session_mismatch", terminalStatus: "error" };
  }
  if (initial.mode === "action") {
    return { state: "stale", reason: "action_relay_not_live", terminalStatus: "error" };
  }
  return { state: "stale", reason: "capture_runtime_not_live", terminalStatus: "error" };
}

async function cleanupRetainedSession(initial, assessment, trigger) {
  const sessionId = initial.sessionId;
  await ensureBridgeRunsLoaded();
  let ownedBridgeRunId = null;
  const admitted = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !SttState.isActiveStatus(session.status)) return false;
    if (currentAttempt?.sessionId === sessionId) currentAttempt.cancelled = true;
    if (currentConfiguredAttempt?.sessionId === sessionId) {
      currentConfiguredAttempt.cancelled = true;
    }
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) ownedBridgeRunId = session.bridgeRunId;
    session.status = "stopping";
    if (assessment.terminalStatus === "error" && !session.error) {
      session.error =
        trigger === "worker_restart_reconciliation"
          ? assessment.reason === "offscreen_missing"
            ? "capture_context_missing_after_worker_restart"
            : assessment.reason === "offscreen_session_mismatch"
              ? "capture_context_mismatch_after_worker_restart"
              : "capture_state_interrupted_by_worker_restart"
          : `retained_session_${assessment.reason}`;
    }
    return true;
  });
  if (!admitted) return { state: "changed", recovered: false };

  const cleaned = await teardownOffscreen(
    sessionId,
    `${trigger || "retained_session_recovery"}:${assessment.reason}`,
  );
  if (cleaned) {
    const afterCleanup = await sessionSnapshot();
    await settleSessionAfterCleanup(
      sessionId,
      afterCleanup.error ? "error" : assessment.terminalStatus,
    );
  }
  let bridgeReleased = true;
  if (ownedBridgeRunId) {
    const released = await releaseBridgeRun(ownedBridgeRunId, assessment.reason, {
      tabClosed: assessment.reason === "owner_tab_absent",
      sendControl: false,
    });
    bridgeReleased = released?.ok === true;
  }
  return {
    state: cleaned && bridgeReleased ? "recovered" : "cleanup_pending",
    recovered: cleaned && bridgeReleased,
    reason: assessment.reason,
  };
}

async function runRetainedSessionReconciliation(trigger) {
  const initial = await sessionSnapshot();
  const assessment = await assessRetainedSession(initial, trigger);
  if (assessment.state === "live" && assessment.remoteSession && initial.status === "starting") {
    await mutateSession((session) => {
      if (session.sessionId === initial.sessionId && session.status === "starting") {
        session.status = "running";
        session.providers = mergeProviderReadiness(
          initial.engines,
          initial.sessionId,
          session.providers,
          assessment.remoteSession?.providers,
        );
      }
    });
  }
  if (assessment.state !== "stale") return assessment;
  return cleanupRetainedSession(initial, assessment, trigger);
}

function reconcileRetainedSession(trigger = "retained_session_recovery") {
  if (retainedSessionReconciliationPromise) return retainedSessionReconciliationPromise;
  const pending = runRetainedSessionReconciliation(trigger).finally(() => {
    if (retainedSessionReconciliationPromise === pending) {
      retainedSessionReconciliationPromise = null;
    }
  });
  retainedSessionReconciliationPromise = pending;
  return pending;
}

async function reconcilePersistedSession() {
  const result = await reconcileRetainedSession("worker_restart_reconciliation");
  return !["unverified", "cleanup_pending"].includes(result.state);
}

async function recoverRetainedPageSession(sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const result = await reconcileRetainedSession("page_recovery");
  if (!["unverified", "cleanup_pending"].includes(result.state)) recoveryComplete = true;
  if (result.state === "inactive" || result.state === "changed") {
    return { ok: true, recovered: false, inactive: true };
  }
  if (result.state === "recovered") {
    return { ok: true, recovered: true, reason: result.reason };
  }
  if (result.state === "live") {
    return { ok: false, error: "retained_session_live" };
  }
  return { ok: false, error: "retained_session_cleanup_pending" };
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
