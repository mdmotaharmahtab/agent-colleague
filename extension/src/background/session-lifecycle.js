// Starting and stopping a listening session: checking the start request,
// choosing the speech engines or the action route, starting capture in the
// offscreen document, applying transcripts, and stopping the session a Meet
// page owns.

/* global ACTION_RELAY_URL, ACTION_ROUTES, ACTION_TASK_KINDS, ACTIVE_AUDIO_CHECK_STATUSES,
   BRIDGE_ID_RE, errorText, LOCAL_FIELD_FOR_ENGINE, Meet, now, OPENAI_START_TIMEOUT_MS,
   START_TIMEOUT_MS, SttState, VALID_ENGINES, withTimeout -- from shared.js */
/* global mergeProviderReadiness, mutateSession, ownsPageSession, pageSenderIdentity,
   providerStates, providerStreamId, replaceSession, sanitizeOwnedOperationForPage,
   sanitizeSessionForPage, sessionSnapshot -- from session-store.js */
/* global actionContractStartFields, actionSessionContract, actionTaskContract,
   cloneActionContractValue, freshActionState, liveActionContractFor, liveAssistantAlias,
   sameActionContractValue, sameAllowedCallContract -- from action-records.js */
/* global seatIdentity -- from teammate-seats.js */
/* global ensureOffscreen, offscreenAudioCheckRequestId, settleSessionAfterCleanup,
   teardownOffscreen -- from offscreen-document.js */
/* global ensureRecovered, providersAreReady, reconcileRetainedSession
   -- from session-recovery.js */
/* global awaitBridgeRunDrain, bridgeDrainFailureCode, bridgeRunForIdentity, bridgeRuns,
   ensureBridgeRunsLoaded, finishBridgeDrain, releaseBridgeRun, saveBridgeRuns
   -- from audio-bridge.js */
/* global audioCheckState, audioCleanupTasks, currentAudioCheckAttempt -- from audio-check.js */
/* global randomHex -- from development.js */
/* exported currentAttempt, currentConfiguredAttempt, cleanupTasks, cancelConfiguredAttempt,
   startConfiguredStt, startStt, stopStt, failSession, applyTranscript, stopOwnedSession,
   stopOwnedSessionWithBridgeDrain, ownedPageState, stopOwnedPageSession */

let currentAttempt = null;
let currentConfiguredAttempt = null;
const cleanupTasks = new Map();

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

function providerStartTimeoutMs(engines, action = null) {
  return action || (Array.isArray(engines) && engines.includes("openai"))
    ? OPENAI_START_TIMEOUT_MS
    : START_TIMEOUT_MS;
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
  if (payload.action) {
    const action = payload.action;
    const taskKind = action.taskKind || "action_item";
    const live = action.mode === "live";
    const contract = live
      ? liveActionContractFor(taskKind, action.applicationContext)
      : actionTaskContract(taskKind, action.fixtureId);
    const expectedEngines = [];
    const suppliedKeys = payload.keys && typeof payload.keys === "object" ? payload.keys : {};
    if (
      !contract ||
      !ACTION_ROUTES.has(action.routeId) ||
      !BRIDGE_ID_RE.test(action.runId || "") ||
      action.relayUrl !== ACTION_RELAY_URL ||
      action.taskKind !== contract.taskKind ||
      (live
        ? action.fixtureId !== undefined ||
          action.decisionAnchor !== undefined ||
          action.allowedCalls !== undefined
        : action.mode !== undefined ||
          action.fixtureId !== contract.fixtureId ||
          action.decisionAnchor?.endMs !== contract.decisionAnchor.endMs ||
          !sameAllowedCallContract(action.taskKind, action.allowedCalls, contract.allowedCalls)) ||
      !sameActionContractValue(action.applicationContext, contract.applicationContext) ||
      action.perceptionEngine !== undefined ||
      action.perceptionModel !== undefined ||
      !Array.isArray(payload.engines) ||
      JSON.stringify(payload.engines) !== JSON.stringify(expectedEngines) ||
      Object.keys(suppliedKeys).sort().join(",") !== expectedEngines.slice().sort().join(",") ||
      expectedEngines.some(
        (engine) => typeof suppliedKeys[engine] !== "string" || !suppliedKeys[engine],
      )
    ) {
      return "invalid_action_configuration";
    }
    return null;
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
  const actionRoute = ACTION_ROUTES.has(request.engineSetting) ? request.engineSetting : null;
  const taskKind = actionRoute ? request.taskKind || "action_item" : null;
  // No fixtureId means a live meeting, never a silent fallback to a recording.
  // A teammate seat's install speaks under the seat's own name.
  const assistantAlias = taskKind ? liveAssistantAlias(await seatIdentity()) : null;
  const actionContract = taskKind
    ? actionSessionContract(taskKind, request.fixtureId, assistantAlias)
    : null;
  if (actionRoute && !ACTION_TASK_KINDS.has(taskKind)) {
    return { ok: false, error: "invalid_action_task_kind" };
  }
  if (actionRoute && !actionContract) {
    return {
      ok: false,
      error: request.fixtureId ? "invalid_action_fixture" : "action_fixture_required",
    };
  }
  const engines = actionRoute ? [] : configuredEngines(request.engineSetting);
  if (!actionRoute && !engines) return { ok: false, error: "invalid_engines" };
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
    await reconcileRetainedSession("configured_start");
    await ensureBridgeRunsLoaded();
    if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
      return { ok: false, error: "start_cancelled" };
    }
    const existing = await sessionSnapshot();
    if (SttState.isActiveStatus(existing.status)) {
      return { ok: false, error: "session_busy" };
    }

    let keys = {};
    if (engines.length) {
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
      keys = Object.fromEntries(
        engines.map((engine) => {
          const value = settings?.[LOCAL_FIELD_FOR_ENGINE[engine]];
          return [engine, typeof value === "string" ? value.trim() : ""];
        }),
      );
      if (engines.some((engine) => !keys[engine])) {
        return { ok: false, error: "missing_api_key" };
      }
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
      ...(actionRoute
        ? {
            action: {
              routeId: actionRoute,
              taskKind: actionContract.taskKind,
              runId: `action-${now()}-${randomHex(6)}`,
              relayUrl: ACTION_RELAY_URL,
              ...actionContractStartFields(actionContract),
            },
          }
        : {}),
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
  await reconcileRetainedSession("session_start");
  payload = {
    ...payload,
    engines: payload.engines.slice(),
    keys: Object.fromEntries(payload.engines.map((engine) => [engine, payload.keys[engine]])),
    ...(payload.action ? { action: cloneActionContractValue(payload.action) } : {}),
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
      mode: payload.action ? "action" : "transcription",
      inputKind: payload.bridgeInput ? "meet-page-pcm16" : "meet-tab-audio",
      bridgeRunId: payload.bridgeInput ? payload.bridgeRunId : null,
      status: "starting",
      running: false,
      engines: payload.engines.slice(),
      transcripts: SttState.emptyTranscripts(payload.engines),
      providers: providerStates(payload.engines, "starting", payload.sessionId),
      action: payload.action
        ? freshActionState(
            payload.action.routeId,
            payload.action.runId,
            payload.action.taskKind,
            payload.action.fixtureId,
            payload.action.mode === "live" ? payload.action.applicationContext : null,
          )
        : null,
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
      providerStartTimeoutMs(payload.engines, payload.action),
      "offscreen_start_timeout",
    );
    if (!ready || !ready.ok || ready.sessionId !== payload.sessionId) {
      throw new Error((ready && ready.error) || "offscreen_not_ready");
    }
    const allReady = payload.action
      ? ready.action?.status === "ready" &&
        ready.action.routeId === payload.action.routeId &&
        ready.action.taskKind === payload.action.taskKind &&
        ready.action.runId === payload.action.runId &&
        [16000, 24000].includes(ready.action.inputSampleRate) &&
        providersAreReady(payload.engines, ready.providers)
      : providersAreReady(payload.engines, ready.providers);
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
      if (payload.action) {
        session.action.status = "running";
        session.action.inputSampleRate = ready.action.inputSampleRate;
        session.action.model =
          typeof ready.action.model === "string" ? ready.action.model.slice(0, 100) : null;
        session.action.backendModel =
          typeof ready.action.backendModel === "string"
            ? ready.action.backendModel.slice(0, 100)
            : null;
      } else {
        session.providers = mergeProviderReadiness(
          payload.engines,
          payload.sessionId,
          session.providers,
          ready.providers,
        );
      }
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
          if (session.action) {
            session.action.status = "error";
            session.action.error = message;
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
  const beforeTerminal = await sessionSnapshot();
  const actionDrainFailed = Boolean(
    beforeTerminal.sessionId === sessionId && beforeTerminal.action?.error,
  );
  if (cleaned) {
    await settleSessionAfterCleanup(sessionId, actionDrainFailed ? "error" : "stopped");
  }
  if (ownedBridgeRunId) {
    await releaseBridgeRun(ownedBridgeRunId, request.reason || "stt_stopped", {
      sendControl: request.skipBridgeControl !== true,
    });
  }
  return {
    ok: cleaned && !actionDrainFailed,
    ...(cleaned && !actionDrainFailed
      ? {}
      : { error: actionDrainFailed ? "action_drain_failed" : "resource_cleanup_pending" }),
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
    if (session.action) {
      session.action.status = "error";
      session.action.error = failure;
    }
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

// A content-script presence notice must finish an owned listener bridge exactly
// the way the visible Stop control does: flush the PCM already queued for the
// offscreen provider, mark the run cleaned, then stop. Tearing the session down
// directly abandons audio the bridge already delivered and reports the run as
// aborted instead of drained.
async function stopOwnedSessionWithBridgeDrain(tabId, meetingCode, reason) {
  await ensureBridgeRunsLoaded();
  const session = await sessionSnapshot();
  if (
    !SttState.isActiveStatus(session.status) ||
    session.tabId !== tabId ||
    (meetingCode && session.meetingCode !== meetingCode)
  ) {
    return { ok: true, stale: true };
  }
  const ownedRun = BRIDGE_ID_RE.test(session.bridgeRunId || "")
    ? bridgeRuns.get(session.bridgeRunId)
    : null;
  if (
    !ownedRun ||
    ownedRun.mode !== "listener" ||
    ownedRun.sessionId !== session.sessionId ||
    ownedRun.tabId !== tabId ||
    ownedRun.meetingCode !== session.meetingCode ||
    ownedRun.drainVerified === true ||
    ownedRun.drainFailed === true
  ) {
    return stopStt({ sessionId: session.sessionId, reason });
  }
  const drain = await awaitBridgeRunDrain(ownedRun, null, { acceptDelivered: true });
  return finishBridgeDrain(ownedRun, drain, reason || "meeting_left");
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

async function stopOwnedPageSession(sender, request = {}) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const cancelled = cancelConfiguredAttempt(identity.tabId, identity.meetingCode);
  await ensureRecovered();
  await ensureBridgeRunsLoaded();
  const session = await sessionSnapshot();
  if (session.sessionId && !ownsPageSession(session, identity)) {
    if (cancelled) {
      return { ok: true, session: pendingPageSession(null, "stopped") };
    }
    return { ok: false, error: "not_session_owner" };
  }
  if (SttState.isActiveStatus(session.status)) {
    const expectedSessionId = session.sessionId;
    const requestedDrainFailure = request?.bridgeDrainFailure;
    const ownedRun = BRIDGE_ID_RE.test(session.bridgeRunId || "")
      ? bridgeRuns.get(session.bridgeRunId)
      : null;
    const exactDrainFailure = Boolean(
      requestedDrainFailure &&
      ownedRun &&
      requestedDrainFailure.runId === ownedRun.runId &&
      requestedDrainFailure.sessionId === ownedRun.sessionId &&
      ownsPageSession(ownedRun, identity),
    );
    const listenerDrainRequired = Boolean(
      ownedRun &&
      ownedRun.mode === "listener" &&
      ownedRun.sessionId === expectedSessionId &&
      ownsPageSession(ownedRun, identity),
    );
    let result;
    if (exactDrainFailure) {
      result = await finishBridgeDrain(
        ownedRun,
        { ok: false, error: bridgeDrainFailureCode(requestedDrainFailure.error) },
        "bridge_content_drain_failed",
      );
    } else if (listenerDrainRequired && ownedRun.drainVerified !== true) {
      result = await finishBridgeDrain(
        ownedRun,
        { ok: false, error: "bridge_drain_incomplete" },
        "bridge_drain_missing",
      );
    } else {
      result = await stopStt({
        sessionId: expectedSessionId,
        reason: "page_user_stopped",
        skipBridgeControl: listenerDrainRequired,
      });
    }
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
