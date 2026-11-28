/**
 * Background service worker: owns the single streaming-STT session and persists
 * its latest bounded transcript. Long capture/provider waits never hold the
 * state-mutation queue, so a correlated STOP can cancel START immediately.
 *
 * This file loads the worker's other files, in dependency order, and routes
 * every runtime message and browser event to them. They are classic scripts
 * sharing one global scope, so a name declared in one is visible in all; the
 * `global` and `exported` comments at the top of each file list the names it
 * takes from or offers to the others.
 */

importScripts(
  "meet.js",
  "stt/state.js",
  "background/shared.js",
  "background/fixture-contracts.js",
  "background/session-store.js",
  "background/action-records.js",
  "background/offscreen-document.js",
  "background/session-recovery.js",
  "background/session-lifecycle.js",
  "background/audio-bridge.js",
  "background/audio-check.js",
  "background/action-relay.js",
  "background/development.js",
  "background/teammate-seats.js",
  "background/demo-runner.js",
);

/* global DEV_RELOAD_BROKER_ALARM, errorText, Meet, SttState -- from shared.js */
/* global pageSenderIdentity, sessionSnapshot -- from session-store.js */
/* global ensureRecovered, recoverRetainedPageSession -- from session-recovery.js */
/* global applyTranscript, cancelConfiguredAttempt, currentConfiguredAttempt, failSession,
   ownedPageState, startConfiguredStt, startStt, stopOwnedPageSession, stopOwnedSession,
   stopOwnedSessionWithBridgeDrain, stopStt -- from session-lifecycle.js */
/* global bridgeRuns, bridgeStateForSender, ensureBridgeRegistration, ensureBridgeRunsLoaded,
   registerBridgePage, relayBridgePcm, releaseBridgeRun, releaseBridgeRunsForTab,
   updateBridgeStatus -- from audio-bridge.js */
/* global audioCheckSnapshot, startAudioCheck, stopAudioCheck, stopOwnedAudioCheck
   -- from audio-check.js */
/* global applyActionRelayEvent, relayPageCaptions -- from action-relay.js */
/* global activateDevReload, activateDevTab, checkDevReloadBroker, confirmDevReload,
   devReloadStatus, fetchApprovedActionFixture, initializeDevReloadBroker,
   scheduleAcknowledgedDevReload -- from development.js */
/* global decideLobbyAdmissions, setSeatIdentity -- from teammate-seats.js */
/* global pollDemoCommand -- from demo-runner.js */
/* exported SOURCE_MARKER */

const SOURCE_MARKER =
  "sha256:" + "1fee0d2e83ed1fa8e7ee9d2793d6fff94dc6c29ce407b59982e7f10720b0fe94";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  let operation = null;
  if (message.type === "DEV_RELOAD_STATUS") operation = devReloadStatus(message, sender);
  if (message.type === "DEV_RELOAD_ACTIVATE") operation = activateDevReload(message, sender);
  if (message.type === "DEV_RELOAD_CONFIRM") operation = confirmDevReload(message, sender);
  if (message.type === "DEV_TAB_ACTIVATE") operation = activateDevTab(message, sender);
  if (message.type === "DEV_ACTION_FIXTURE_GET") {
    operation = fetchApprovedActionFixture(message, sender);
  }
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
    operation = stopOwnedPageSession(sender, message);
  }
  if (message.type === "STT_GET_OWNED_STATE") operation = ownedPageState(sender);
  if (message.type === "STT_RECOVER_RETAINED_SESSION") {
    operation = recoverRetainedPageSession(sender);
  }
  if (message.type === "STT_START")
    operation = ensureRecovered().then(() => startStt(message.payload));
  if (message.type === "STT_STOP")
    operation = ensureRecovered().then(() => stopStt(message.payload));
  if (message.type === "STT_GET_STATE") operation = ensureRecovered().then(sessionSnapshot);
  if (message.type === "STT_TRANSCRIPT")
    operation = ensureRecovered().then(() => applyTranscript(message));
  if (message.type === "STT_CAPTIONS")
    operation = ensureRecovered().then(() => relayPageCaptions(message, sender));
  if (message.type === "LOBBY_REQUEST") operation = decideLobbyAdmissions(message);
  if (message.type === "SEAT_IDENTITY_SET") operation = setSeatIdentity(message);
  if (message.type === "ACTION_RELAY_EVENT")
    operation = ensureRecovered().then(() => applyActionRelayEvent(message));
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
      const result = await stopOwnedSessionWithBridgeDrain(
        sender.tab.id,
        message.meetingCode,
        message.reason,
      );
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

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === DEV_RELOAD_BROKER_ALARM) {
      void checkDevReloadBroker().then(() => pollDemoCommand());
    }
  });
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => void initializeDevReloadBroker());
}

void initializeDevReloadBroker();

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
