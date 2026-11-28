// The Meet audio bridge: a script inside the Meet page that either captures the
// meeting's audio (listener) or plays a test recording into the call (speaker).
// Registers that script, tracks each bridge run, relays its audio to the
// offscreen document, and drains it when a session stops.

/* global BRIDGE_DRAIN_TIMEOUT_MS, BRIDGE_ID_RE, BRIDGE_MAX_PCM_BASE64_CHARS,
   BRIDGE_RUNS_STORAGE_KEY, BRIDGE_SCRIPT_ID, BRIDGE_SCRIPT_SPEC,
   BRIDGE_SEQUENCE_PERSIST_INTERVAL, BRIDGE_STATES, Meet, now, SttState, TERMINAL_BRIDGE_STATES,
   withTimeout -- from shared.js */
/* global mutateSession, ownsPageSession, pageSenderIdentity, sessionSnapshot
   -- from session-store.js */
/* global ensureRecovered -- from session-recovery.js */
/* global stopStt -- from session-lifecycle.js */
/* exported bridgeRuns, bridgeQueues, saveBridgeRuns, ensureBridgeRunsLoaded,
   ensureBridgeRegistration, bridgeRunForIdentity, verifiedTab, releaseBridgeRun,
   releaseBridgeRunsForTab, registerBridgePage, bridgeStateForSender, bridgeDrainFailureCode,
   awaitBridgeRunDrain, finishBridgeDrain, updateBridgeStatus, relayBridgePcm */

const bridgeRuns = new Map();
const bridgeQueues = new Map();

let bridgeRegistrationPromise = null;
let bridgeRegistrationState = { status: "unknown", error: null };
let bridgeRunsLoaded = false;
let bridgeRunsLoadPromise = null;
let bridgeSaveQueue = Promise.resolve();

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
    draining: false,
    drainVerified: false,
    drainFailed: false,
    lastPersistedExpectedSequence: raw.expectedSequence,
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
    drainVerified: run.mode === "listener" ? run.drainVerified === true : null,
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
  if (otherForTab) {
    // Preparing a fixture role reloads the tab, so a second announcement from
    // the same tab means the earlier run's page is gone. Keep the busy guard
    // only while that run still owns a live capture/action session; otherwise
    // release the superseded record (restoring any speaker mute it owns) so the
    // new role replaces it cleanly instead of being refused forever.
    await ensureRecovered();
    const currentSession = await sessionSnapshot();
    const ownsLiveSession = Boolean(
      SttState.isActiveStatus(currentSession.status) &&
      currentSession.bridgeRunId === otherForTab.runId &&
      currentSession.tabId === otherForTab.tabId,
    );
    if (ownsLiveSession) return { ok: false, error: "bridge_tab_busy" };
    const superseded = await releaseBridgeRun(otherForTab.runId, "bridge_run_superseded", {
      sendControl: false,
    });
    if (!superseded.ok) return { ok: false, error: "bridge_tab_busy" };
  }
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
    draining: false,
    drainVerified: false,
    drainFailed: false,
    lastPersistedExpectedSequence: 1,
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

function bridgeDrainFailureCode(value) {
  return ["bridge_drain_timeout", "bridge_sequence_invalid", "bridge_drain_incomplete"].includes(
    value,
  )
    ? value
    : "bridge_drain_incomplete";
}

async function awaitBridgeRunDrain(run, finalSequence, options = {}) {
  run.draining = true;
  run.drainVerified = false;
  run.drainFailed = false;
  const tail = bridgeQueues.get(run.runId) || Promise.resolve();
  try {
    await withTimeout(tail, BRIDGE_DRAIN_TIMEOUT_MS, "bridge_drain_timeout");
  } catch {
    run.drainFailed = true;
    return { ok: false, error: "bridge_drain_timeout" };
  }
  if (bridgeRuns.get(run.runId) !== run || run.drainFailed) {
    return { ok: false, error: "bridge_drain_incomplete" };
  }
  const deliveredSequence = run.expectedSequence - 1;
  // A page that has already left the meeting cannot report its own final
  // sequence. Accepting what the background actually delivered keeps that exit
  // on the normal drain/finalize path instead of failing a healthy session on a
  // count the departing page can never send.
  const claimedSequence = options.acceptDelivered === true ? deliveredSequence : finalSequence;
  if (!Number.isSafeInteger(claimedSequence) || claimedSequence < 0) {
    run.drainFailed = true;
    return { ok: false, error: "bridge_sequence_invalid", deliveredSequence };
  }
  if (claimedSequence !== deliveredSequence) {
    run.drainFailed = true;
    return {
      ok: false,
      error: "bridge_sequence_invalid",
      finalSequence: claimedSequence,
      deliveredSequence,
    };
  }
  run.drainVerified = true;
  run.state = "cleaned";
  run.error = null;
  run.lastPersistedExpectedSequence = run.expectedSequence;
  try {
    await saveBridgeRuns();
  } catch {
    run.drainVerified = false;
    run.drainFailed = true;
    return {
      ok: false,
      error: "bridge_drain_incomplete",
      finalSequence: claimedSequence,
      deliveredSequence,
    };
  }
  return { ok: true, finalSequence: claimedSequence, deliveredSequence };
}

async function recordBridgeDrainFailure(run, error) {
  run.draining = true;
  run.drainVerified = false;
  run.drainFailed = true;
  run.state = "error";
  run.error = bridgeDrainFailureCode(error);
  await saveBridgeRuns().catch(() => {});
  await mutateSession((session) => {
    if (
      session.sessionId !== run.sessionId ||
      session.tabId !== run.tabId ||
      session.meetingCode !== run.meetingCode
    ) {
      return false;
    }
    session.error = "bridge_drain_incomplete";
    if (session.action) {
      session.action.status = "error";
      session.action.error = "bridge_drain_incomplete";
    }
    return true;
  });
}

async function finishBridgeDrain(run, drain, reason) {
  if (!drain.ok) await recordBridgeDrainFailure(run, drain.error);
  else {
    run.state = "cleaned";
    run.error = null;
    await saveBridgeRuns().catch(() => {});
  }

  const session = await sessionSnapshot();
  let stopped = { ok: true, stale: true, session };
  if (
    SttState.isActiveStatus(session.status) &&
    session.sessionId === run.sessionId &&
    session.tabId === run.tabId &&
    session.meetingCode === run.meetingCode
  ) {
    stopped = await stopStt({
      sessionId: run.sessionId,
      reason: drain.ok ? reason || "bridge_page_cleaned" : "bridge_drain_incomplete",
      skipBridgeControl: true,
    });
  }
  await releaseBridgeRun(run.runId, reason || "bridge_page_cleaned", { sendControl: false });

  if (!drain.ok) {
    return {
      ok: false,
      error: "bridge_drain_incomplete",
      drainError: bridgeDrainFailureCode(drain.error),
      bridge: sanitizeBridgeRun(run),
      session: stopped.session || (await sessionSnapshot()),
    };
  }
  if (stopped.ok === false) {
    return {
      ok: false,
      error: stopped.error || "resource_cleanup_pending",
      bridge: sanitizeBridgeRun(run),
      session: stopped.session || (await sessionSnapshot()),
    };
  }
  return {
    ok: true,
    bridge: sanitizeBridgeRun(run),
    session: stopped.session || (await sessionSnapshot()),
  };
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
  if (!run) {
    // A released or superseded run has no owner left to violate. Its page still
    // reports the terminal notice it owes (a speaker `complete` when playback
    // ends, or `cleaned`/`error` after cleanup), so acknowledge that harmlessly
    // instead of painting an ownership failure over an otherwise healthy meeting.
    if (TERMINAL_BRIDGE_STATES.has(payload.state)) {
      return { ok: true, stale: true, runId: payload.runId, state: payload.state };
    }
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (!ownsPageSession(run, identity) || run.mode !== payload.mode) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (run.sessionId && payload.sessionId !== run.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  if (!run.sessionId && payload.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  if (payload.state === "cleaned" && run.mode === "listener" && run.sessionId) {
    const drain = await awaitBridgeRunDrain(run, payload.finalSequence);
    if (!drain.ok) {
      await recordBridgeDrainFailure(run, drain.error);
      return {
        ok: false,
        error: "bridge_drain_incomplete",
        drainError: bridgeDrainFailureCode(drain.error),
        bridge: sanitizeBridgeRun(run),
      };
    }
    return { ok: true, drain, bridge: sanitizeBridgeRun(run) };
  }
  run.state = payload.state;
  run.error = payload.state === "error" ? "bridge_page_failed" : null;
  await saveBridgeRuns();
  if (payload.state === "error") {
    if (run.sessionId) {
      const session = await sessionSnapshot();
      if (session.sessionId === run.sessionId && ownsPageSession(session, identity)) {
        // The MAIN listener bridge ends itself at its own capture duration cap
        // and reports `error` immediately before its final `cleaned` notice. PCM
        // it already delivered is real meeting audio, so flush the relay queue
        // before stopping. Tearing the provider down mid-stream abandons the
        // finalized action result for audio the meeting actually produced.
        if (run.mode === "listener") {
          await awaitBridgeRunDrain(run, null, { acceptDelivered: true });
          run.state = "error";
          run.error = "bridge_page_failed";
        }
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

async function relayBridgePcm(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (!validBridgePcm(payload)) {
    await ensureBridgeRunsLoaded();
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
  }
  await ensureBridgeRunsLoaded();
  const admittedRun = bridgeRuns.get(payload.runId);
  if (
    !admittedRun ||
    admittedRun.mode !== "listener" ||
    !ownsPageSession(admittedRun, identity) ||
    admittedRun.sessionId !== payload.sessionId ||
    !["providers_ready", "running"].includes(admittedRun.state)
  ) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (admittedRun.draining === true || admittedRun.drainFailed === true) {
    return { ok: false, error: "bridge_drain_started" };
  }
  const prior = bridgeQueues.get(payload.runId) || Promise.resolve();
  const operation = prior
    .catch(() => {})
    .then(async () => {
      const run = bridgeRuns.get(payload.runId);
      if (
        run !== admittedRun ||
        !ownsPageSession(run, identity) ||
        run.sessionId !== payload.sessionId ||
        !["providers_ready", "running"].includes(run.state) ||
        run.drainFailed === true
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
      if (run.drainFailed === true || bridgeRuns.get(run.runId) !== run) {
        return { ok: false, error: "bridge_drain_incomplete" };
      }
      run.expectedSequence += 1;
      run.state = "running";
      const lastPersisted = Number.isSafeInteger(run.lastPersistedExpectedSequence)
        ? run.lastPersistedExpectedSequence
        : 1;
      if (
        run.expectedSequence === 2 ||
        run.expectedSequence - lastPersisted >= BRIDGE_SEQUENCE_PERSIST_INTERVAL
      ) {
        run.lastPersistedExpectedSequence = run.expectedSequence;
        await saveBridgeRuns();
      }
      return { ok: true, sequence: payload.sequence };
    });
  bridgeQueues.set(
    payload.runId,
    operation.catch(() => {}),
  );
  return operation;
}
