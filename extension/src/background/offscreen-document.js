// The offscreen document, where tab audio is captured and the speech and action
// connections run: creating it once, lending it to one session or one audio
// check at a time, and tearing it down when its owner is done.

/* global now, OFFSCREEN_URL, STOP_TIMEOUT_MS, withTimeout -- from shared.js */
/* global mutateSession, sessionSnapshot, sessionStopTimeoutMs -- from session-store.js */
/* global cleanupTasks -- from session-lifecycle.js */
/* global audioCheckState, audioCleanupTasks -- from audio-check.js */
/* exported offscreenOwnerSessionId, offscreenAudioCheckRequestId, hasOffscreen, ensureOffscreen,
   ensureAudioOffscreen, teardownOffscreen, teardownAudioOffscreen, settleSessionAfterCleanup */

let offscreenReady = null;
let offscreenOwnerSessionId = null;

let offscreenAudioCheckRequestId = null;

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
      justification:
        "Capture meeting audio for transcription, permission-safe actions, or an explicit audio health check.",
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
    let stopTimeoutMs = sessionStopTimeoutMs(session);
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
    stopTimeoutMs = sessionStopTimeoutMs(session);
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
    const stopResponse = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "STOP",
        sessionId,
        reason: reason || "stopped",
      }),
      stopTimeoutMs,
      "offscreen_stop_timeout",
    ).catch(() => null);
    if (session.mode === "action" && stopResponse?.ok !== true) {
      await mutateSession((current) => {
        if (current.sessionId !== sessionId || !current.action) return;
        current.error = stopResponse?.error || "action_drain_failed";
        current.action.error = current.error;
        current.action.status = "error";
      });
    }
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
      await withTimeout(closing, stopTimeoutMs, "offscreen_close_timeout");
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
    if (session.action) {
      session.action.status =
        terminalStatus === "error" ? "error" : session.action.completion ? "complete" : "stopped";
    }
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
