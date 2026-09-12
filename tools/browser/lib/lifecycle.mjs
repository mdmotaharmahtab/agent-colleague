import {
  appendSessionSnapshot,
  disconnectBrowserWithTimeout,
  inspectProcessIdentity,
  isSameLiveProcess,
  updateActiveState,
  validateDedicatedState,
  validateRecordId,
} from "./runtime.mjs";

function errorKind(reason) {
  return reason instanceof Error ? reason.name : "UnknownError";
}

async function persistFinalState(state, suffix, name, guards, persistSnapshot, persistState) {
  const [snapshot, journal] = await Promise.allSettled([
    persistSnapshot(state, suffix, name),
    persistState(state, name, guards),
  ]);
  const errors = [snapshot, journal]
    .filter((result) => result.status === "rejected")
    .map((result) => errorKind(result.reason));
  return {
    finalized: errors.length === 0,
    snapshotPath: snapshot.status === "fulfilled" ? snapshot.value : null,
    stateRecordPath: journal.status === "fulfilled" ? journal.value : null,
    finalizationErrors: errors,
  };
}

export async function waitForProcessExit(
  recordedIdentity,
  {
    inspectProcess = inspectProcessIdentity,
    wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    timeoutMs = 5_000,
    intervalMs = 100,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let observed;
  let keepWaiting = true;
  while (keepWaiting) {
    observed = await inspectProcess(recordedIdentity.pid);
    if (observed.alive === false) return { verified: true, observed };
    if (observed.alive === null) {
      return { verified: false, reason: observed.reason || "identity_unavailable", observed };
    }
    if (typeof observed.startTicks !== "string") {
      return { verified: false, reason: "identity_unavailable", observed };
    }
    if (!isSameLiveProcess(recordedIdentity, observed)) {
      return { verified: true, observed };
    }
    keepWaiting = Date.now() < deadline;
    if (keepWaiting) await wait(intervalMs);
  }
  return { verified: false, reason: "process_still_live", observed };
}

export async function assertNoRecordedBrowserProcessIsLive(
  state,
  { inspectProcess = inspectProcessIdentity } = {},
) {
  for (const [label, pid, startTicks] of [
    ["browser host", state?.hostPid, state?.hostProcessStartTicks],
    ["Chrome", state?.browserPid, state?.browserProcessStartTicks],
  ]) {
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    const observed = await inspectProcess(pid);
    if (observed.alive === null) {
      throw new Error(`Recorded ${label} identity is unavailable; refusing another launch.`);
    }
    if (observed.alive === true && (!startTicks || startTicks === observed.startTicks)) {
      throw new Error(`Recorded ${label} is still live; refusing another launch.`);
    }
  }
}

export async function closeBrowserWithTimeout(browser, timeoutMs = 5_000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => browser.close())
        .then(() => ({ resolved: true })),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ resolved: false, errorKind: "CloseTimeout" }),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    return { resolved: false, errorKind: errorKind(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function cleanupFailedBrowserLaunch({
  browser,
  state,
  name,
  recordedIdentity,
  failure,
  persistSnapshot = appendSessionSnapshot,
  persistState = updateActiveState,
  inspectProcess = inspectProcessIdentity,
  wait,
  closeTimeoutMs = 5_000,
  disconnectTimeoutMs = 1_000,
  exitTimeoutMs = 5_000,
}) {
  validateRecordId(state?.sessionId, "browser launch session ID");
  validateRecordId(state?.lifecycleFence, "browser launch lifecycle fence");
  const close = await closeBrowserWithTimeout(browser, closeTimeoutMs);
  const disconnect = await disconnectBrowserWithTimeout(browser, disconnectTimeoutMs);
  let exit;
  if (
    Number.isSafeInteger(recordedIdentity?.pid) &&
    recordedIdentity.pid > 1 &&
    /^\d+$/.test(recordedIdentity.startTicks || "")
  ) {
    try {
      exit = await waitForProcessExit(recordedIdentity, {
        inspectProcess,
        ...(wait ? { wait } : {}),
        timeoutMs: exitTimeoutMs,
      });
    } catch (error) {
      exit = {
        verified: false,
        reason: "process_identity_check_failed",
        errorKind: errorKind(error),
      };
    }
  } else {
    exit = { verified: false, reason: "process_identity_was_not_recorded" };
  }
  const processExitReason =
    exit.reason ||
    exit.observed?.reason ||
    (exit.verified ? "recorded_process_replaced" : "process_exit_unverified");
  const cleanupState = {
    ...state,
    ...(recordedIdentity?.pid ? { browserPid: recordedIdentity.pid } : {}),
    ...(recordedIdentity?.startTicks
      ? { browserProcessStartTicks: recordedIdentity.startTicks }
      : {}),
    status: exit.verified ? "launch_cleanup_verified" : "launch_cleanup_uncertain",
    processExitVerified: exit.verified,
    retryable: !exit.verified,
    closeResolved: close.resolved,
    connectionDisconnectResolved: disconnect.resolved,
    ...(close.errorKind ? { closeErrorKind: close.errorKind } : {}),
    ...(disconnect.errorKind ? { disconnectErrorKind: disconnect.errorKind } : {}),
    processExitReason,
    launchFailureKind: errorKind(failure),
    cleanupFinishedAt: new Date().toISOString(),
  };
  const final = await persistFinalState(
    cleanupState,
    cleanupState.status,
    name,
    {
      expectedSessionId: state.sessionId,
      expectedLifecycleFence: state.lifecycleFence,
    },
    persistSnapshot,
    persistState,
  );
  return {
    cleanupState,
    processExitVerified: exit.verified,
    retryable: !exit.verified,
    close,
    disconnect,
    exit,
    ...final,
  };
}

function validateStopState(state, name, fenceToken) {
  validateRecordId(fenceToken, "lifecycle fence");
  validateDedicatedState(state, name, {
    allowedStatuses: ["running", "stopping", "stop_uncertain"],
  });
  if (!/^\d+$/.test(state.browserProcessStartTicks || "")) {
    throw new Error("Recorded Chrome process start identity is missing; refusing to close.");
  }
  return {
    pid: state.browserPid,
    startTicks: state.browserProcessStartTicks,
  };
}

export async function prepareControlledBrowserStop({
  state,
  name,
  fenceToken,
  persistSnapshot = appendSessionSnapshot,
  persistState = updateActiveState,
  inspectProcess = inspectProcessIdentity,
}) {
  const recordedIdentity = validateStopState(state, name, fenceToken);
  const observed = await inspectProcess(recordedIdentity.pid);
  if (isSameLiveProcess(recordedIdentity, observed)) {
    return { action: "reconnect", recordedIdentity, observed };
  }

  const identityKnownGone =
    observed?.alive === false ||
    (observed?.alive === true &&
      typeof observed.startTicks === "string" &&
      observed.startTicks !== recordedIdentity.startTicks);
  const processExitReason = identityKnownGone
    ? observed.alive === false
      ? "process_absent_before_reconnect"
      : "process_replaced_before_reconnect"
    : observed?.reason || "identity_unavailable_before_reconnect";
  const finishedState = {
    ...state,
    lifecycleFence: fenceToken,
    status: identityKnownGone ? "stopped" : "stop_uncertain",
    processExitVerified: identityKnownGone,
    retryable: !identityKnownGone,
    recoveredWithoutReconnect: identityKnownGone,
    processExitReason,
    finishedAt: new Date().toISOString(),
  };
  const final = await persistFinalState(
    finishedState,
    identityKnownGone ? "stopped-recovered" : "stop-uncertain-retry",
    name,
    {
      expectedSessionId: state.sessionId,
      expectedLifecycleFence: state.lifecycleFence ?? null,
    },
    persistSnapshot,
    persistState,
  );
  return {
    action: identityKnownGone ? "finalized_without_reconnect" : "identity_uncertain",
    stopped: identityKnownGone,
    processExitVerified: identityKnownGone,
    retryable: !identityKnownGone,
    exit: { verified: identityKnownGone, reason: processExitReason, observed },
    ...final,
  };
}

export async function stopControlledBrowser({
  browser,
  state,
  name,
  fenceToken,
  persistSnapshot = appendSessionSnapshot,
  persistState = updateActiveState,
  inspectProcess = inspectProcessIdentity,
  wait,
  closeTimeoutMs = 5_000,
  disconnectTimeoutMs = 1_000,
  exitTimeoutMs = 5_000,
}) {
  let disconnect;
  async function releaseConnection() {
    disconnect ??= await disconnectBrowserWithTimeout(browser, disconnectTimeoutMs);
    return disconnect;
  }

  try {
    const recordedIdentity = validateStopState(state, name, fenceToken);

    const observedBeforeClose = await inspectProcess(state.browserPid);
    if (!isSameLiveProcess(recordedIdentity, observedBeforeClose)) {
      throw new Error("Recorded Chrome process identity cannot be verified; refusing to close.");
    }

    const stopRequestedState = {
      ...state,
      lifecycleFence: fenceToken,
      browserProcessStartTicks: recordedIdentity.startTicks,
      status: "stopping",
      stopRequestedAt: new Date().toISOString(),
    };
    const initialGuards = {
      expectedSessionId: state.sessionId,
      expectedLifecycleFence: state.lifecycleFence ?? null,
    };

    // Persist intent before Browser.close. A failed fenced state write leaves the
    // verified browser running and cannot overwrite a replacement session.
    const requestSnapshotPath = await persistSnapshot(stopRequestedState, "stop-requested", name);
    const requestStateRecordPath = await persistState(stopRequestedState, name, initialGuards);

    const close = await closeBrowserWithTimeout(browser, closeTimeoutMs);
    await releaseConnection();
    const exit = await waitForProcessExit(recordedIdentity, {
      inspectProcess,
      ...(wait ? { wait } : {}),
      timeoutMs: exitTimeoutMs,
    });
    const stopped = exit.verified;
    const finishedState = {
      ...stopRequestedState,
      status: stopped ? "stopped" : "stop_uncertain",
      processExitVerified: stopped,
      retryable: !stopped,
      closeResolved: close.resolved,
      connectionDisconnectResolved: disconnect.resolved,
      ...(close.errorKind ? { closeErrorKind: close.errorKind } : {}),
      ...(disconnect.errorKind ? { disconnectErrorKind: disconnect.errorKind } : {}),
      ...(exit.reason ? { processExitReason: exit.reason } : {}),
      finishedAt: new Date().toISOString(),
    };
    const final = await persistFinalState(
      finishedState,
      stopped ? "stopped" : "stop-uncertain",
      name,
      {
        expectedSessionId: state.sessionId,
        expectedLifecycleFence: fenceToken,
      },
      persistSnapshot,
      persistState,
    );
    return {
      stopped,
      processExitVerified: stopped,
      retryable: !stopped,
      close,
      disconnect,
      exit,
      requestSnapshotPath,
      requestStateRecordPath,
      ...final,
    };
  } finally {
    await releaseConnection();
  }
}
