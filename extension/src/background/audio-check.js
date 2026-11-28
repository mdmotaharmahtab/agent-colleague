// The tab audio check: a short capture in the offscreen document that tells
// whether the Meet tab is producing sound, with its state mirrored to the page.

/* global ACTIVE_AUDIO_CHECK_STATUSES, AUDIO_CHECK_TIMEOUT_MS, errorText, now, START_TIMEOUT_MS,
   SttState, withTimeout -- from shared.js */
/* global cachedSession, enqueueStateMutation, stoppedSession -- from session-store.js */
/* global ensureAudioOffscreen, offscreenOwnerSessionId, teardownAudioOffscreen
   -- from offscreen-document.js */
/* global cleanupTasks, currentAttempt -- from session-lifecycle.js */
/* exported currentAudioCheckAttempt, audioCleanupTasks, audioCheckState, audioCheckSnapshot,
   startAudioCheck, stopAudioCheck, stopOwnedAudioCheck */

let currentAudioCheckAttempt = null;
const audioCleanupTasks = new Map();
let audioCheckState = stoppedAudioCheck();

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
