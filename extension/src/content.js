/**
 * Content script injected into Google Meet pages.
 *
 * Responsibilities:
 *  - detect that we are inside a meeting and show an "active" presence badge,
 *  - show the in-meeting panel and start or stop John's session from it,
 *  - relay the Meet audio bridge's messages to the background,
 *  - answer popup requests for status/transcript and post messages to chat.
 *
 * Uses helpers from meet.js and transcript.js, and builds the parts kept in
 * content/ (test recordings, development controls, caption relay, lobby
 * admission, demo steps); the manifest loads all of them before this file.
 */
(function () {
  "use strict";

  // Guard against double-injection (manifest auto-inject + popup on-demand inject).
  if (self.__usefulNoteContentLoaded) {
    return;
  }
  self.__usefulNoteContentLoaded = true;

  const Meet = self.UsefulNoteMeet;
  const Transcript = self.UsefulNoteTranscript;
  const {
    GENERAL_MEETING_TASK_KIND,
    TASK_KINDS,
    FIXTURE_CONTRACTS,
    LIVE_MEETING_OPTION,
    fixtureContract,
    setFixtureOptions,
  } = self.UsefulNoteFixtures;
  const BADGE_ID = "usefulnote-badge";
  const PANEL_ID = "usefulnote-stt-panel";
  const ENGINE_ID = "usefulnote-engine";
  const TASK_KIND_ID = "usefulnote-task-kind";
  const ACTION_FIXTURE_ID = "usefulnote-action-fixture";
  const TOGGLE_ID = "usefulnote-stt-toggle";
  const STATUS_ID = "usefulnote-stt-status";
  const TRANSCRIPTS_ID = "usefulnote-stt-transcripts";
  const EVIDENCE_ID = "usefulnote-stt-evidence";
  const DEV_RELOAD_CONTROL_ID = "usefulnote-dev-reload";
  const DEV_RELOAD_INPUT_ID = "usefulnote-dev-reload-target";
  const DEV_RELOAD_BUTTON_ID = "usefulnote-dev-reload-apply";
  const DEV_RELOAD_STATUS_ID = "usefulnote-dev-reload-visible-status";
  const DEV_FIXTURE_MODE_ID = "usefulnote-dev-fixture-mode";
  const DEV_FIXTURE_SHA_ID = "usefulnote-dev-fixture-sha";
  const DEV_FIXTURE_PREPARE_ID = "usefulnote-dev-fixture-prepare";
  const DEV_FIXTURE_FILE_ID = "usefulnote-dev-fixture-file";
  const DEV_FIXTURE_LOAD_ID = "usefulnote-dev-fixture-load";
  const DEV_FIXTURE_REPOSITORY_LOAD_ID = "usefulnote-dev-fixture-repository-load";
  const DEV_FIXTURE_PLAY_ID = "usefulnote-dev-fixture-play";
  const DEV_FIXTURE_STATUS_ID = "usefulnote-dev-fixture-status";
  const SOURCE_MARKER =
    "sha256:" + "e014da671bc97b41bc75d4e58bdd819aff2eed863d244419fde629e82004a727";
  const BRIDGE_MARKER = "usefulnote-meet-audio-bridge-v1";
  const BRIDGE_ACTIVATION_KEY = "usefulnote.meetAudioBridge.v1";
  const BRIDGE_ACTIVATION_MARKER = "usefulnote-meet-audio-activation-v1";
  const BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
  const ACTION_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
  const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;
  // The background owns a 15-second queue-drain bound. Leave enough room for
  // its explicit failure acknowledgement before the page declares its own
  // bounded drain timeout and requests cleanup.
  const BRIDGE_DRAIN_TIMEOUT_MS = 20000;
  const DEFAULT_BRIDGE_MAX_DURATION_MS = 120000;
  const GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS = 5 * 60 * 1000;
  const BRIDGE_STATES_FOR_CONTENT = new Set([
    "hooking",
    "hooked",
    "loading",
    "ready",
    "providers_ready",
    "running",
    "complete",
    "error",
    "cleaned",
  ]);
  const TICK_MS = 2000;
  const ENGINE_SETTINGS = [
    ["deepgram", "Deepgram"],
    ["assemblyai", "AssemblyAI"],
    ["openai", "OpenAI"],
    ["compare", "Deepgram + AssemblyAI"],
    ["compare-openai", "OpenAI + AssemblyAI"],
    ["openai-live-delegated", "GPT-Live + GPT-5.5 actions"],
    ["openai-realtime-direct", "GPT-Realtime 2.1 actions"],
    ["openai-live-transcribe-cascade", "GPT-Live-Transcribe + GPT-5.5 actions"],
    ["openai-whisper-cascade", "GPT-Realtime-Whisper + GPT-5.5 actions"],
    ["assemblyai-cascade", "AssemblyAI + GPT-5.5 actions"],
    ["gemini-live-direct", "Gemini Live actions"],
  ];
  const ACTION_ROUTE_VALUES = new Set([
    "openai-live-delegated",
    "openai-realtime-direct",
    "openai-live-transcribe-cascade",
    "openai-whisper-cascade",
    "assemblyai-cascade",
    "gemini-live-direct",
  ]);
  const ENGINE_SETTING_VALUES = new Set(ENGINE_SETTINGS.map(([value]) => value));

  const merger = Transcript.createTranscriptMerger({ maxLines: 500 });
  const PROCESS_DEBOUNCE_MS = 300;
  let captionObserver = null;
  let processTimer = null;
  let active = false;
  let currentCode = null;
  let audioCheckText = null;
  let engineSettingLoaded = false;
  let engineSettingLoading = false;
  let engineLoadToken = 0;
  let sttStatus = "stopped";
  let pendingSessionId = null;
  let uiGeneration = 0;
  let pollInFlight = false;
  let retainedRecoveryInFlight = false;
  let retainedRecoveryRetryAt = 0;
  let bridgePage = null;
  let bridgeRelay = Promise.resolve();
  let bridgeDrainWaiter = null;
  let renderedSession = null;
  let chatPostQueue = Promise.resolve();
  const pendingFixtureRequests = new Map();

  // The parts in content/ see this page through `host`: the live state above
  // through getters (so they always read the current value), plus the element
  // IDs, constants and functions they share with this file.
  const host = {
    get active() {
      return active;
    },
    get currentCode() {
      return currentCode;
    },
    get sttStatus() {
      return sttStatus;
    },
    get bridgePage() {
      return bridgePage;
    },
    get renderedSession() {
      return renderedSession;
    },
    ids: {
      ENGINE_ID,
      TASK_KIND_ID,
      ACTION_FIXTURE_ID,
      DEV_RELOAD_CONTROL_ID,
      DEV_RELOAD_INPUT_ID,
      DEV_RELOAD_BUTTON_ID,
      DEV_RELOAD_STATUS_ID,
      DEV_FIXTURE_MODE_ID,
      DEV_FIXTURE_SHA_ID,
      DEV_FIXTURE_PREPARE_ID,
      DEV_FIXTURE_FILE_ID,
      DEV_FIXTURE_LOAD_ID,
      DEV_FIXTURE_REPOSITORY_LOAD_ID,
      DEV_FIXTURE_PLAY_ID,
      DEV_FIXTURE_STATUS_ID,
    },
    Meet,
    merger,
    SOURCE_MARKER,
    BRIDGE_ACTIVATION_KEY,
    BRIDGE_ACTIVATION_MARKER,
    DEFAULT_BRIDGE_MAX_DURATION_MS,
    GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS,
    pendingFixtureRequests,
    sendRuntimeMessage,
    postBridgeMessage,
    currentMeetingCode,
    startConfiguredStt,
    stopConfiguredStt,
  };
  const testPanel = self.UsefulNoteTestPanel.create(host);
  const {
    buildDevControls,
    revealVisibleDevReload,
    handleDevReloadWindowMessage,
    setFixtureStatus,
    storedBridgeFixtureSelection,
    updateFixtureControls,
  } = testPanel;
  const { seedCaptionRelay, flushCaptionRelay, resetCaptionRelay, processCaptions } =
    self.UsefulNoteCaptionRelay.create(host);
  const lobby = self.UsefulNoteLobbyAdmission.create(host);
  const { processLobbyRequests } = lobby;
  const { handleDemoMessage } = self.UsefulNoteDemoDriver.create(host, { testPanel, lobby });

  function currentMeetingCode() {
    return Meet.getMeetingCode(location.href);
  }

  function ensureBadge() {
    if (document.getElementById(BADGE_ID) || !document.body) {
      return;
    }
    const badge = document.createElement("div");
    badge.id = BADGE_ID;
    badge.setAttribute("role", "status");
    badge.setAttribute("aria-live", "polite");
    badge.textContent = audioCheckText
      ? `UsefulNote active - ${audioCheckText}`
      : "UsefulNote active";
    Object.assign(badge.style, {
      position: "fixed",
      bottom: "16px",
      left: "16px",
      zIndex: "2147483647",
      padding: "6px 10px",
      borderRadius: "6px",
      background: "rgba(26, 115, 232, 0.92)",
      color: "#fff",
      font: "500 12px/1.2 'Google Sans', Roboto, Arial, sans-serif",
      boxShadow: "0 1px 4px rgba(0,0,0,0.3)",
      pointerEvents: "none",
    });
    document.body.appendChild(badge);
  }

  function normalizeEngineSetting(value) {
    return ENGINE_SETTING_VALUES.has(value) ? value : "deepgram";
  }

  function isActionSetting(value) {
    return ACTION_ROUTE_VALUES.has(value);
  }

  function setControlState(status) {
    const previous = sttStatus;
    sttStatus = status;
    // A new session starts: captions already on screen are pre-meeting talk
    // and stay out of the meeting record.
    if (status === "starting" && previous !== "starting" && previous !== "running") {
      seedCaptionRelay();
    }
    const toggle = document.getElementById(TOGGLE_ID);
    const engine = document.getElementById(ENGINE_ID);
    const taskKind = document.getElementById(TASK_KIND_ID);
    const fixture = document.getElementById(ACTION_FIXTURE_ID);
    if (!toggle || !engine) return;
    if (bridgePage?.mode === "speaker") {
      toggle.textContent = "Start";
      toggle.disabled = true;
      engine.disabled = true;
      if (taskKind) taskKind.disabled = true;
      if (fixture) fixture.disabled = true;
      updateAutomationEvidence();
      updateFixtureControls();
      return;
    }
    if (status === "starting" || status === "running") {
      toggle.textContent = "Stop";
      toggle.disabled = false;
    } else if (status === "stopping") {
      toggle.textContent = "Stopping…";
      toggle.disabled = true;
    } else {
      toggle.textContent = "Start";
      toggle.disabled = !engineSettingLoaded;
    }
    engine.disabled = ["starting", "running", "stopping"].includes(status);
    if (taskKind) {
      taskKind.disabled =
        !isActionSetting(engine.value) || ["starting", "running", "stopping"].includes(status);
    }
    if (fixture) fixture.disabled = taskKind?.disabled !== false;
    updateAutomationEvidence();
    updateFixtureControls();
  }

  function setSttStatus(text, isError) {
    const status = document.getElementById(STATUS_ID);
    if (!status) return;
    status.textContent = text;
    status.style.color = isError ? "#f28b82" : "#e8eaed";
  }

  function updateAutomationEvidence(session = renderedSession) {
    const panel = document.getElementById(PANEL_ID);
    const evidence = document.getElementById(EVIDENCE_ID);
    if (!panel || !evidence) return;
    const engine = document.getElementById(ENGINE_ID);
    const engines = Array.isArray(session?.engines)
      ? session.engines.filter((value) => ["deepgram", "assemblyai", "openai"].includes(value))
      : [];
    const selectedEngine = normalizeEngineSetting(engine?.value);
    const providerStatuses = engines
      .map((value) => {
        const status = session?.providers?.[value]?.status;
        return `${value}:${typeof status === "string" ? status.slice(0, 32) : "unknown"}`;
      })
      .join(",");
    let finalEvents = 0;
    let interimEvents = 0;
    for (const value of engines) {
      const events = Array.isArray(session?.transcripts?.[value]?.events)
        ? session.transcripts[value].events.slice(-500)
        : [];
      for (const event of events) {
        if (event?.finality === "final" || event?.isFinal === true) finalEvents += 1;
        else interimEvents += 1;
      }
    }
    const inputKind =
      session?.inputKind === "meet-page-pcm16" || bridgePage?.mode === "listener"
        ? "meet-page-pcm16"
        : bridgePage?.mode === "speaker"
          ? "meet-speaker-injection"
          : session?.inputKind === "meet-tab-audio"
            ? "meet-tab-audio"
            : "none";
    const bridgeState = bridgePage?.state || "inactive";
    const bridgeSequence = Number.isSafeInteger(bridgePage?.lastSequence)
      ? bridgePage.lastSequence
      : 0;
    const bridgeError = bridgePage?.error || "none";
    const sessionPresent = Boolean(session?.sessionId || bridgePage?.sessionId);
    const actionEvents = Array.isArray(session?.action?.events) ? session.action.events.length : 0;
    const deliveredCommunications = Array.isArray(session?.action?.communications)
      ? session.action.communications.filter((entry) => entry?.status === "delivered").length
      : 0;
    const muteState =
      bridgePage?.mode === "speaker"
        ? bridgePage.muteVerified
          ? "verified"
          : "unverified"
        : "not-applicable";
    const values = {
      "data-usefulnote-input-kind": inputKind,
      "data-usefulnote-mode": session?.mode === "action" ? "action" : "transcription",
      "data-usefulnote-bridge-state": bridgeState.slice(0, 32),
      "data-usefulnote-stt-state": String(session?.status || sttStatus).slice(0, 32),
      "data-usefulnote-engine": selectedEngine,
      "data-usefulnote-action-route": session?.action?.routeId || "none",
      "data-usefulnote-action-task-kind": session?.action?.taskKind || "none",
      "data-usefulnote-action-fixture":
        session?.action?.fixtureId || document.getElementById(ACTION_FIXTURE_ID)?.value || "none",
      "data-usefulnote-action-events": String(Math.min(actionEvents, 1000)),
      "data-usefulnote-chat-delivered": String(Math.min(deliveredCommunications, 1000)),
      "data-usefulnote-communications": (Array.isArray(session?.action?.communications)
        ? session.action.communications.slice(-12)
        : []
      )
        .map((entry) => `${entry?.kind}:${entry?.status}${entry?.error ? `:${entry.error}` : ""}`)
        .join("|")
        .slice(0, 400),
      "data-usefulnote-provider-status": providerStatuses.slice(0, 160) || "none",
      "data-usefulnote-session-present": sessionPresent ? "true" : "false",
      "data-usefulnote-final-events": String(Math.min(finalEvents, 1500)),
      "data-usefulnote-interim-events": String(Math.min(interimEvents, 1500)),
      "data-usefulnote-bridge-sequence": String(Math.min(bridgeSequence, 1000000)),
      "data-usefulnote-bridge-error": String(bridgeError).slice(0, 64),
      "data-usefulnote-mute-state": muteState,
    };
    for (const [name, value] of Object.entries(values)) panel.setAttribute(name, value);
    evidence.textContent =
      session?.mode === "action"
        ? `Input ${inputKind}; bridge ${bridgeState}; action events ${actionEvents}; chat messages delivered ${deliveredCommunications}; mute ${muteState}.`
        : `Input ${inputKind}; bridge ${bridgeState}; session ${
            sessionPresent ? "present" : "absent"
          }; events ${finalEvents} final/${interimEvents} interim; mute ${muteState}.`;
  }

  function renderTranscripts(session) {
    const output = document.getElementById(TRANSCRIPTS_ID);
    if (!output) return;
    const lines = [];
    const engines = Array.isArray(session?.engines)
      ? session.engines.filter((engine) => ["deepgram", "assemblyai", "openai"].includes(engine))
      : [];
    for (const engine of engines) {
      const provider = session.providers?.[engine];
      const entry = session.transcripts?.[engine];
      const providerStatus =
        typeof provider?.status === "string" ? provider.status : session.status;
      lines.push(`${engine} [${providerStatus || "idle"}]`);
      const segments = Array.isArray(entry?.segments) ? entry.segments.slice(-200) : [];
      const renderedSegments = [];
      for (const segment of segments) {
        if (!segment || typeof segment.text !== "string" || !segment.text) continue;
        const speakerParts = Array.isArray(segment.speakerSegments)
          ? segment.speakerSegments.slice(-200)
          : [];
        if (speakerParts.length) {
          for (const part of speakerParts) {
            if (!part || typeof part.text !== "string" || !part.text) continue;
            const speaker =
              typeof part.speaker === "string" || Number.isFinite(part.speaker)
                ? String(part.speaker)
                : "unavailable";
            renderedSegments.push(`Provider speaker ${speaker}: ${part.text}`);
          }
        } else {
          const providerSpeaker = segment.participant?.providerSpeakerId;
          const speaker =
            typeof providerSpeaker === "string" || Number.isFinite(providerSpeaker)
              ? String(providerSpeaker)
              : "unavailable";
          renderedSegments.push(`Provider speaker ${speaker}: ${segment.text}`);
        }
      }
      const finalText = renderedSegments.length
        ? renderedSegments.join("\n").slice(-20000)
        : typeof entry?.finalText === "string"
          ? `Provider speaker unavailable: ${entry.finalText.slice(-20000)}`
          : "";
      const partial = typeof entry?.partial === "string" ? entry.partial.slice(-4000) : "";
      if (finalText) lines.push(finalText);
      if (partial) {
        const partialSpeaker = entry.partialMetadata?.participant?.providerSpeakerId;
        const speaker =
          typeof partialSpeaker === "string" || Number.isFinite(partialSpeaker)
            ? String(partialSpeaker)
            : "unavailable";
        lines.push(`… Provider speaker ${speaker}: ${partial}`);
      }
      if (!finalText && !partial) lines.push("Waiting for speech…");
    }
    output.textContent = lines.length ? lines.join("\n") : "No transcript yet.";
  }

  function renderActionSession(session) {
    const output = document.getElementById(TRANSCRIPTS_ID);
    if (!output) return;
    const communications = Array.isArray(session?.action?.communications)
      ? session.action.communications.slice(-12)
      : [];
    const visible = communications
      .filter((entry) => entry?.status === "delivered" && typeof entry.text === "string")
      .map((entry) => entry.text);
    output.textContent = visible.length
      ? visible.join("\n")
      : "Listening for a request from the meeting.";
  }

  function renderSession(session) {
    if (!session || typeof session !== "object") return;
    renderedSession = session;
    const status = typeof session.status === "string" ? session.status : "stopped";
    setControlState(status);
    if (session.mode === "action") renderActionSession(session);
    else renderTranscripts(session);
    if (status === "running") {
      setSttStatus(
        session.mode === "action"
          ? "UsefulNote is listening for requests."
          : "Transcribing this meeting.",
      );
    } else if (status === "starting") {
      setSttStatus(
        session.mode === "action" ? "Connecting to the action runner…" : "Starting transcription…",
      );
    } else if (status === "stopping") {
      setSttStatus(
        session.mode === "action" ? "Finishing the current request…" : "Stopping transcription…",
      );
    } else if (status === "error") {
      setSttStatus(
        session.mode === "action"
          ? "UsefulNote could not finish this request."
          : "Transcription stopped with an error.",
        true,
      );
    } else if (session.sessionId) {
      setSttStatus(
        session.mode === "action"
          ? "Stopped. Latest action result retained."
          : "Stopped. Latest transcript retained.",
      );
    } else {
      setSttStatus("Ready.");
    }
    updateAutomationEvidence(session);
  }

  function sendRuntimeMessage(message) {
    try {
      const pending = chrome.runtime.sendMessage(message);
      return pending && typeof pending.then === "function"
        ? pending.catch(() => null)
        : Promise.resolve(pending);
    } catch {
      return Promise.resolve(null);
    }
  }

  function postBridgeMessage(fields) {
    window.postMessage(
      {
        marker: BRIDGE_MARKER,
        direction: "content-to-main",
        ...fields,
      },
      location.origin,
    );
  }

  function discoverBridge() {
    postBridgeMessage({ type: "BRIDGE_DISCOVER" });
  }

  function bridgeFailure(error) {
    if (!bridgePage) return;
    bridgePage.state = "error";
    bridgePage.error = typeof error === "string" ? error.slice(0, 64) : "bridge_relay_failed";
    updateAutomationEvidence();
    if (bridgePage.mode === "listener") {
      setSttStatus("Meeting audio bridge failed.", true);
    } else {
      setFixtureStatus(`Fixture failed: ${bridgePage.error}.`, true);
      updateFixtureControls();
    }
  }

  function relayBridge(task) {
    const operation = bridgeRelay.catch(() => {}).then(task);
    bridgeRelay = operation.catch(() => {});
    return operation;
  }

  function settleBridgeDrain(runId, sessionId, result) {
    const waiter = bridgeDrainWaiter;
    if (!waiter || waiter.runId !== runId || waiter.sessionId !== sessionId) return;
    bridgeDrainWaiter = null;
    clearTimeout(waiter.timeout);
    waiter.resolve(result);
  }

  function beginListenerBridgeDrain() {
    const page = bridgePage;
    if (
      !page ||
      page.mode !== "listener" ||
      !BRIDGE_ID_RE.test(page.runId || "") ||
      !BRIDGE_ID_RE.test(page.sessionId || "") ||
      !["providers_ready", "running"].includes(page.state)
    ) {
      return Promise.resolve({ ok: true, skipped: true });
    }
    if (
      bridgeDrainWaiter &&
      bridgeDrainWaiter.runId === page.runId &&
      bridgeDrainWaiter.sessionId === page.sessionId
    ) {
      return bridgeDrainWaiter.promise;
    }

    page.drainRequested = true;
    const promise = new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (bridgePage === page) bridgeFailure("bridge_drain_timeout");
        settleBridgeDrain(page.runId, page.sessionId, {
          ok: false,
          error: "bridge_drain_timeout",
          runId: page.runId,
          sessionId: page.sessionId,
        });
      }, BRIDGE_DRAIN_TIMEOUT_MS);
      bridgeDrainWaiter = {
        runId: page.runId,
        sessionId: page.sessionId,
        promise: null,
        resolve,
        timeout,
      };
    });
    bridgeDrainWaiter.promise = promise;
    postBridgeMessage({
      type: "BRIDGE_CONTROL",
      runId: page.runId,
      mode: page.mode,
      sessionId: page.sessionId,
      state: "cleanup",
    });
    updateAutomationEvidence();
    return promise;
  }

  function isCurrentActivePcmRelay(relay) {
    return Boolean(
      active &&
      bridgePage === relay.page &&
      uiGeneration === relay.uiGeneration &&
      bridgePage.runId === relay.runId &&
      bridgePage.mode === "listener" &&
      bridgePage.sessionId === relay.sessionId &&
      bridgePage.cleanupRequested !== true &&
      ["starting", "running"].includes(sttStatus) &&
      ["providers_ready", "running"].includes(bridgePage.state),
    );
  }

  function validBridgeEnvelope(message) {
    return Boolean(
      message &&
      message.marker === BRIDGE_MARKER &&
      message.direction === "main-to-content" &&
      message.sourceMarker === SOURCE_MARKER &&
      BRIDGE_ID_RE.test(message.runId || "") &&
      ["listener", "speaker"].includes(message.mode),
    );
  }

  function handleBridgeWindowMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!validBridgeEnvelope(message)) return;
    if (message.type === "BRIDGE_READY") {
      if (!BRIDGE_STATES_FOR_CONTENT.has(message.state)) return;
      if (bridgePage && (bridgePage.runId !== message.runId || bridgePage.mode !== message.mode)) {
        return;
      }
      bridgePage ||= {
        runId: message.runId,
        mode: message.mode,
        state: message.state,
        sessionId: null,
        expectedSequence: 1,
        lastSequence: 0,
        error: null,
        muteVerified: false,
        sourceMarker: message.sourceMarker,
        cleanupRequested: false,
        drainRequested: false,
        fixtureLoaded: false,
      };
      bridgePage.state = message.state;
      void relayBridge(async () => {
        const response = await sendRuntimeMessage({
          type: "BRIDGE_PAGE_READY",
          payload: {
            runId: bridgePage.runId,
            mode: bridgePage.mode,
            state: "hooked",
          },
        });
        if (!response?.ok) {
          bridgeFailure(response?.error || "bridge_registration_failed");
          return;
        }
        bridgePage.state = "ready";
        bridgePage.muteVerified = response.bridge?.muteVerified === true;
        postBridgeMessage({
          type: "BRIDGE_CONTROL",
          runId: bridgePage.runId,
          mode: bridgePage.mode,
          sessionId: bridgePage.sessionId,
          state: "background_ready",
        });
        if (bridgePage.mode === "speaker") {
          setControlState("stopped");
          setSttStatus("UsefulNote speaker audio bridge ready.");
        }
        updateAutomationEvidence();
        updateFixtureControls();
      });
      return;
    }
    if (!bridgePage || bridgePage.runId !== message.runId || bridgePage.mode !== message.mode) {
      return;
    }
    if (message.type === "BRIDGE_STATUS") {
      if (!BRIDGE_STATES_FOR_CONTENT.has(message.state)) return;
      if (bridgePage.sessionId && message.sessionId !== bridgePage.sessionId) return;
      if (!bridgePage.sessionId && message.sessionId) return;
      const drainTerminal =
        bridgePage.mode === "listener" &&
        bridgePage.drainRequested === true &&
        ["cleaned", "error"].includes(message.state);
      bridgePage.state = message.state;
      bridgePage.error =
        typeof message.error === "string" && /^[a-z0-9_]{1,64}$/.test(message.error)
          ? message.error
          : null;
      if (message.state === "cleaned") {
        bridgePage.cleanupRequested = true;
        bridgePage.drainRequested = true;
      }
      updateAutomationEvidence();
      updateFixtureControls();
      const relay = {
        page: bridgePage,
        runId: bridgePage.runId,
        mode: bridgePage.mode,
        sessionId: bridgePage.sessionId,
        state: bridgePage.state,
        error: bridgePage.error,
        finalSequence: message.finalSequence,
      };
      void relayBridge(async () => {
        const response = await sendRuntimeMessage({
          type: "BRIDGE_STATUS",
          payload: {
            runId: relay.runId,
            mode: relay.mode,
            sessionId: relay.sessionId,
            state: relay.state,
            ...(relay.error ? { error: relay.error } : {}),
            ...(relay.state === "cleaned" ? { finalSequence: relay.finalSequence } : {}),
          },
        });
        if (!response?.ok && bridgePage === relay.page) {
          bridgeFailure(response?.error || "bridge_drain_incomplete");
        }
        if (drainTerminal) {
          settleBridgeDrain(relay.runId, relay.sessionId, {
            ok: response?.ok === true,
            ...(response?.ok === true
              ? { finalSequence: relay.finalSequence }
              : { error: response?.error || "bridge_drain_incomplete" }),
            runId: relay.runId,
            sessionId: relay.sessionId,
          });
        }
      });
      return;
    }
    if (message.type === "BRIDGE_SPEAKER_RESULT" && bridgePage.mode === "speaker") {
      if (!BRIDGE_ID_RE.test(message.requestId || "")) return;
      const pending = pendingFixtureRequests.get(message.requestId);
      if (!pending) return;
      pendingFixtureRequests.delete(message.requestId);
      clearTimeout(pending.timeout);
      pending.resolve({
        ok: message.ok === true,
        ...(typeof message.error === "string" ? { error: message.error } : {}),
        ...(Number.isSafeInteger(message.sequence) ? { sequence: message.sequence } : {}),
        ...(Number.isSafeInteger(message.bytes) ? { bytes: message.bytes } : {}),
        ...(Number.isSafeInteger(message.durationMs) ? { durationMs: message.durationMs } : {}),
      });
      return;
    }
    if (message.type !== "BRIDGE_PCM" || bridgePage.mode !== "listener") return;
    // `drainRequested` only means the user has asked MAIN to stop producing.
    // PCM messages posted before MAIN processes that control can still arrive
    // before its terminal cleaned marker and must remain in the FIFO. Once the
    // terminal marker arrives, any later PCM is stale and is ignored without
    // corrupting an already-clean Stop result.
    if (bridgePage.cleanupRequested === true) return;
    const sequenceInvalid = message.sequence !== bridgePage.expectedSequence;
    const pcmInvalid =
      message.sessionId !== bridgePage.sessionId ||
      message.state !== "chunk" ||
      !Number.isSafeInteger(message.sampleRate) ||
      message.sampleRate < 8000 ||
      message.sampleRate > 96000 ||
      typeof message.pcmBase64 !== "string" ||
      !message.pcmBase64 ||
      message.pcmBase64.length > BRIDGE_MAX_PCM_BASE64_CHARS ||
      message.pcmBase64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(message.pcmBase64);
    if (sequenceInvalid || pcmInvalid) {
      bridgeFailure(sequenceInvalid ? "bridge_sequence_invalid" : "invalid_bridge_pcm");
      void relayBridge(() =>
        sendRuntimeMessage({
          type: "BRIDGE_STATUS",
          payload: {
            runId: bridgePage.runId,
            mode: bridgePage.mode,
            sessionId: bridgePage.sessionId,
            state: "error",
            error: bridgePage.error,
          },
        }),
      );
      return;
    }
    bridgePage.lastSequence = message.sequence;
    bridgePage.expectedSequence += 1;
    updateAutomationEvidence();
    const relay = {
      page: bridgePage,
      uiGeneration,
      runId: message.runId,
      sessionId: message.sessionId,
    };
    void relayBridge(async () => {
      const response = await sendRuntimeMessage({
        type: "BRIDGE_PCM",
        payload: {
          runId: relay.runId,
          sessionId: relay.sessionId,
          sequence: message.sequence,
          sampleRate: message.sampleRate,
          pcmBase64: message.pcmBase64,
        },
      });
      if (!response?.ok && isCurrentActivePcmRelay(relay)) bridgeFailure(response?.error);
    });
  }

  function handleWindowMessage(event) {
    handleBridgeWindowMessage(event);
    handleDevReloadWindowMessage(event);
  }

  function newSessionId() {
    return `page-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  async function startConfiguredStt(request = {}) {
    if (
      !active ||
      (!engineSettingLoaded && !ACTION_ROUTE_VALUES.has(request.engineSetting)) ||
      ["starting", "running", "stopping"].includes(sttStatus)
    ) {
      return { ok: false, error: "session_busy" };
    }
    const engine = document.getElementById(ENGINE_ID);
    if (!engine) return { ok: false, error: "controls_unavailable" };
    const engineSetting = normalizeEngineSetting(request.engineSetting || engine.value);
    if (request.engineSetting) engine.value = engineSetting;
    const actionMode = isActionSetting(engineSetting);
    const taskControl = document.getElementById(TASK_KIND_ID);
    const requestedTaskKind = request.taskKind || taskControl?.value || "action_item";
    const taskKind = TASK_KINDS.has(requestedTaskKind) ? requestedTaskKind : "action_item";
    if (taskControl) taskControl.value = taskKind;
    const fixtureControl = document.getElementById(ACTION_FIXTURE_ID);
    // An explicit `fixtureId: null` (a teammate seat's start) asks for a live
    // meeting whatever recording the panel menu shows.
    const selection =
      request.fixtureId === null
        ? LIVE_MEETING_OPTION
        : request.fixtureId || fixtureControl?.value || LIVE_MEETING_OPTION;
    const requestedFixtureId = selection === LIVE_MEETING_OPTION ? null : selection;
    if (actionMode && requestedFixtureId && !fixtureContract(requestedFixtureId, taskKind)) {
      return { ok: false, error: "invalid_action_fixture" };
    }
    if (fixtureControl) fixtureControl.value = selection;
    const generation = ++uiGeneration;
    const sessionId =
      typeof request.sessionId === "string" && request.sessionId
        ? request.sessionId.slice(0, 200)
        : newSessionId();
    pendingSessionId = sessionId;
    setControlState("starting");
    setSttStatus(actionMode ? "Connecting to the action runner…" : "Starting transcription…");
    renderedSession = {
      sessionId,
      status: "starting",
      mode: actionMode ? "action" : "transcription",
      action: actionMode
        ? {
            routeId: engineSetting,
            taskKind,
            fixtureId: requestedFixtureId,
            events: [],
            communications: [],
          }
        : null,
      inputKind: bridgePage?.mode === "listener" ? "meet-page-pcm16" : "meet-tab-audio",
      engines: [],
      transcripts: {},
      providers: {},
    };
    updateAutomationEvidence(renderedSession);
    const response = await sendRuntimeMessage({
      type: "STT_START_CONFIGURED",
      payload: {
        sessionId,
        engineSetting,
        ...(actionMode
          ? { taskKind, ...(requestedFixtureId ? { fixtureId: requestedFixtureId } : {}) }
          : {}),
      },
    });
    if (!active || generation !== uiGeneration || pendingSessionId !== sessionId) {
      return { ok: false, error: "start_cancelled" };
    }
    pendingSessionId = null;
    if (response?.ok && response.session) {
      renderSession(response.session);
      return response;
    } else {
      setControlState("error");
      const message =
        response?.error === "missing_api_key"
          ? "The selected provider is not configured. Save it in the extension popup."
          : response?.error === "tab_capture_unavailable"
            ? "Tab capture was not granted. Open UsefulNote with Ctrl+Shift+U and try again."
            : response?.error === "start_cancelled"
              ? "Start cancelled."
              : response?.error === "action_relay_ready_timeout"
                ? "The local action runner did not become ready."
                : actionMode
                  ? "Could not start UsefulNote actions."
                  : "Could not start transcription.";
      setSttStatus(message, response?.error !== "start_cancelled");
      return response || { ok: false, error: "no_response" };
    }
  }

  async function stopConfiguredStt() {
    if (!active || sttStatus === "stopping") return;
    // The closing sentence must reach the meeting record before Stop.
    await flushCaptionRelay();
    if (!active || sttStatus === "stopping") return;
    const generation = ++uiGeneration;
    pendingSessionId = null;
    setControlState("stopping");
    setSttStatus(
      renderedSession?.mode === "action"
        ? "Finishing the current request…"
        : "Stopping transcription…",
    );
    const drain = await beginListenerBridgeDrain();
    if (!active || generation !== uiGeneration) return;
    const stopMessage = { type: "STT_STOP_OWNED" };
    if (!drain.ok && drain.runId && drain.sessionId) {
      stopMessage.bridgeDrainFailure = {
        runId: drain.runId,
        sessionId: drain.sessionId,
        error: drain.error || "bridge_drain_incomplete",
      };
    }
    const response = await sendRuntimeMessage(stopMessage);
    if (!active || generation !== uiGeneration) return;
    if (!drain.ok) {
      if (response?.session) renderSession(response.session);
      setControlState("error");
      setSttStatus(
        drain.error === "bridge_drain_timeout"
          ? "Meeting audio drain timed out; transcription stopped with an error."
          : "Meeting audio was incomplete when transcription stopped.",
        true,
      );
      return;
    }
    if (response?.session && (response.ok || response.session.status === "error")) {
      renderSession(response.session);
    } else {
      setControlState("error");
      setSttStatus("Could not stop transcription.", true);
    }
  }

  function toggleConfiguredStt() {
    if (sttStatus === "starting" || sttStatus === "running") {
      void stopConfiguredStt();
    } else if (sttStatus !== "stopping") {
      void startConfiguredStt();
    }
  }

  function loadEngineSetting() {
    if (engineSettingLoaded || engineSettingLoading || !chrome.storage?.local) return;
    engineSettingLoading = true;
    const token = ++engineLoadToken;
    chrome.storage.local.get(["engine"], (data) => {
      if (token !== engineLoadToken) return;
      engineSettingLoading = false;
      if (!active) return;
      const engine = document.getElementById(ENGINE_ID);
      if (!engine) return;
      engine.value = normalizeEngineSetting(data?.engine);
      engineSettingLoaded = true;
      setControlState(sttStatus);
    });
  }

  function ensureSttPanel() {
    if (document.getElementById(PANEL_ID) || !document.body) return;
    const panel = document.createElement("section");
    panel.id = PANEL_ID;
    panel.setAttribute("aria-label", "UsefulNote transcription");
    Object.assign(panel.style, {
      position: "fixed",
      bottom: "48px",
      left: "16px",
      zIndex: "2147483647",
      width: "280px",
      padding: "10px",
      borderRadius: "8px",
      background: "rgba(32, 33, 36, 0.96)",
      color: "#e8eaed",
      font: "500 12px/1.35 'Google Sans', Roboto, Arial, sans-serif",
      boxShadow: "0 2px 8px rgba(0,0,0,0.4)",
    });

    const controls = document.createElement("div");
    Object.assign(controls.style, { display: "flex", gap: "6px" });
    const engine = document.createElement("select");
    engine.id = ENGINE_ID;
    engine.setAttribute("aria-label", "Transcription engine");
    engine.style.flex = "1";
    for (const [value, label] of ENGINE_SETTINGS) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      engine.appendChild(option);
    }
    engine.addEventListener("change", () => {
      engine.value = normalizeEngineSetting(engine.value);
      if (chrome.storage?.local) chrome.storage.local.set({ engine: engine.value });
      setControlState(sttStatus);
      updateAutomationEvidence();
    });
    const taskKind = document.createElement("select");
    taskKind.id = TASK_KIND_ID;
    taskKind.setAttribute("aria-label", "UsefulNote task");
    taskKind.style.flex = "0 0 118px";
    for (const [value, label] of [
      ["action_item", "Action item"],
      ["meeting_summary", "Meeting summary"],
      [GENERAL_MEETING_TASK_KIND, "Meeting companion"],
      ["safe_local_tools", "Spending tools"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      taskKind.appendChild(option);
    }
    const storedFixtureSelection = storedBridgeFixtureSelection();
    taskKind.value = storedFixtureSelection?.taskKind || "action_item";
    taskKind.addEventListener("change", () => {
      if (!TASK_KINDS.has(taskKind.value)) taskKind.value = "action_item";
      const selectedFixtureId = setFixtureOptions(actionFixture, taskKind.value);
      const fixtureSha = document.getElementById(DEV_FIXTURE_SHA_ID);
      if (fixtureSha) fixtureSha.value = FIXTURE_CONTRACTS[selectedFixtureId]?.sha256 || "";
      updateAutomationEvidence();
    });
    const actionFixture = document.createElement("select");
    actionFixture.id = ACTION_FIXTURE_ID;
    actionFixture.setAttribute("aria-label", "Test meeting");
    actionFixture.style.flex = "0 0 112px";
    setFixtureOptions(actionFixture, taskKind.value, storedFixtureSelection?.fixtureId || null);
    actionFixture.addEventListener("change", () => {
      const contract = fixtureContract(actionFixture.value, taskKind.value);
      if (!contract) {
        setFixtureOptions(actionFixture, taskKind.value);
      }
      const selected = FIXTURE_CONTRACTS[actionFixture.value];
      const fixtureSha = document.getElementById(DEV_FIXTURE_SHA_ID);
      if (fixtureSha && selected) fixtureSha.value = selected.sha256;
      updateAutomationEvidence();
    });
    const toggle = document.createElement("button");
    toggle.id = TOGGLE_ID;
    toggle.type = "button";
    toggle.textContent = "Start";
    toggle.addEventListener("click", toggleConfiguredStt);
    controls.appendChild(engine);
    controls.appendChild(taskKind);
    controls.appendChild(actionFixture);
    controls.appendChild(toggle);

    const status = document.createElement("div");
    status.id = STATUS_ID;
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = "Ready.";
    status.style.marginTop = "6px";

    const evidence = document.createElement("div");
    evidence.id = EVIDENCE_ID;
    evidence.textContent = "Input none; bridge inactive; session absent; events 0 final/0 interim.";
    Object.assign(evidence.style, {
      marginTop: "4px",
      color: "#bdc1c6",
      font: "400 10px/1.3 Roboto, Arial, sans-serif",
    });

    const transcripts = document.createElement("pre");
    transcripts.id = TRANSCRIPTS_ID;
    transcripts.textContent = "No transcript yet.";
    Object.assign(transcripts.style, {
      margin: "6px 0 0",
      maxHeight: "160px",
      overflow: "auto",
      whiteSpace: "pre-wrap",
      font: "400 11px/1.35 Roboto, Arial, sans-serif",
    });

    const { devReload, devReloadInput, devReloadButton } = buildDevControls(actionFixture);

    panel.appendChild(controls);
    panel.appendChild(status);
    panel.appendChild(evidence);
    panel.appendChild(transcripts);
    panel.appendChild(devReload);
    document.body.appendChild(panel);
    void revealVisibleDevReload(devReload, devReloadInput, devReloadButton);
    updateFixtureControls();
    setControlState(sttStatus);
    loadEngineSetting();
    updateAutomationEvidence();
  }

  function removeSttPanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
  }

  async function recoverRetainedSession() {
    if (!active || retainedRecoveryInFlight || Date.now() < retainedRecoveryRetryAt) return;
    retainedRecoveryInFlight = true;
    retainedRecoveryRetryAt = Date.now() + 10000;
    const generation = uiGeneration;
    const meetingCode = currentCode;
    setSttStatus("Checking whether the retained session is still active…");
    const response = await sendRuntimeMessage({ type: "STT_RECOVER_RETAINED_SESSION" });
    retainedRecoveryInFlight = false;
    if (!active || generation !== uiGeneration || currentCode !== meetingCode) return;
    if (response?.ok === true && (response.recovered === true || response.inactive === true)) {
      retainedRecoveryRetryAt = 0;
      pendingSessionId = null;
      renderedSession = null;
      setControlState("stopped");
      updateAutomationEvidence(null);
      setSttStatus(
        response.recovered === true
          ? "Recovered an abandoned session. Ready."
          : "The retained session is already clear. Ready.",
      );
      return;
    }
    setControlState("stopped");
    setSttStatus(
      response?.error === "retained_session_live"
        ? "Another Meet tab owns a live UsefulNote session."
        : "Could not safely verify or clear the retained session yet.",
      response?.error !== "retained_session_live",
    );
  }

  async function refreshSttState() {
    if (!active || pollInFlight || bridgePage?.mode === "speaker") return;
    pollInFlight = true;
    const generation = uiGeneration;
    const meetingCode = currentCode;
    const state = await sendRuntimeMessage({ type: "STT_GET_OWNED_STATE" });
    pollInFlight = false;
    if (!active || generation !== uiGeneration || currentCode !== meetingCode || !state) return;
    if (state.ok === false) {
      if (!pendingSessionId) {
        setControlState("stopped");
        if (state.error === "not_session_owner") {
          setSttStatus("Checking whether another Meet tab still owns this session…");
          void recoverRetainedSession();
        } else {
          setSttStatus("Could not read the current UsefulNote session.", true);
        }
      }
      return;
    }
    if (pendingSessionId && state.sessionId !== pendingSessionId) return;
    renderSession(state);
  }

  function updateAudioCheckStatus(payload) {
    if (!active || !payload || typeof payload !== "object") return false;
    let text;
    if (payload.status === "starting" || payload.status === "running") {
      text = "checking tab audio";
    } else if (payload.status === "stopping") {
      text = "stopping tab audio check";
    } else if (payload.status === "complete" && payload.result) {
      const { state, durationMs, frameCount, rms } = payload.result;
      if (
        !["detected", "silent"].includes(state) ||
        !Number.isSafeInteger(durationMs) ||
        durationMs < 0 ||
        durationMs > 5000 ||
        !Number.isSafeInteger(frameCount) ||
        frameCount < 1 ||
        frameCount > 128 ||
        typeof rms !== "number" ||
        !Number.isFinite(rms) ||
        rms < 0 ||
        rms > 1
      ) {
        return false;
      }
      text = `${state === "detected" ? "tab audio detected" : "tab capture worked; silence observed"} (${durationMs} ms, ${frameCount} frames, RMS ${rms})`;
    } else if (payload.status === "cancelled") {
      text = "tab audio check cancelled";
    } else if (payload.status === "error") {
      text = "tab audio check failed";
    } else {
      return false;
    }
    audioCheckText = text;
    const badge = document.getElementById(BADGE_ID);
    if (badge) badge.textContent = `UsefulNote active - ${text}`;
    return true;
  }

  function removeBadge() {
    const badge = document.getElementById(BADGE_ID);
    if (badge) {
      badge.remove();
    }
  }

  function scheduleProcess() {
    if (processTimer !== null) {
      return;
    }
    processTimer = setTimeout(() => {
      processTimer = null;
      processCaptions();
      void processLobbyRequests();
    }, PROCESS_DEBOUNCE_MS);
  }

  function startCaptionObserver() {
    if (captionObserver || !document.body) {
      return;
    }
    // Observe broadly (the caption region mounts/unmounts as captions toggle),
    // but coalesce the frequent Meet DOM mutations with a debounce.
    captionObserver = new MutationObserver(scheduleProcess);
    captionObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function stopCaptionObserver() {
    if (captionObserver) {
      captionObserver.disconnect();
      captionObserver = null;
    }
    if (processTimer !== null) {
      clearTimeout(processTimer);
      processTimer = null;
    }
  }

  function activate() {
    if (active) {
      ensureBadge();
      ensureSttPanel();
      return;
    }
    active = true;
    ensureBadge();
    ensureSttPanel();
    startCaptionObserver();
    void refreshSttState();
    console.info("[UsefulNote] active in meeting", currentCode);
  }

  function notifyMeetingLeft(meetingCode, reason) {
    if (!meetingCode) {
      return;
    }
    try {
      const pending = chrome.runtime.sendMessage({
        type: "STT_MEETING_LEFT",
        meetingCode,
        reason: reason || "meeting_left",
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
      }
    } catch {
      // The extension may already be unloading; tab lifecycle listeners also stop capture.
    }
  }

  function deactivate(reason) {
    if (!active) {
      return;
    }
    const departedCode = currentCode;
    if (bridgeDrainWaiter) {
      settleBridgeDrain(bridgeDrainWaiter.runId, bridgeDrainWaiter.sessionId, {
        ok: false,
        error: "meeting_not_active",
        runId: bridgeDrainWaiter.runId,
        sessionId: bridgeDrainWaiter.sessionId,
      });
    }
    active = false;
    if (bridgePage) {
      postBridgeMessage({
        type: "BRIDGE_CONTROL",
        runId: bridgePage.runId,
        mode: bridgePage.mode,
        sessionId: bridgePage.sessionId,
        state: "cleanup",
      });
    }
    uiGeneration++;
    for (const pending of pendingFixtureRequests.values()) {
      clearTimeout(pending.timeout);
      pending.resolve({ ok: false, error: "meeting_not_active" });
    }
    pendingFixtureRequests.clear();
    pendingSessionId = null;
    pollInFlight = false;
    retainedRecoveryInFlight = false;
    retainedRecoveryRetryAt = 0;
    sttStatus = "stopped";
    renderedSession = null;
    engineSettingLoaded = false;
    engineSettingLoading = false;
    engineLoadToken++;
    stopCaptionObserver();
    removeBadge();
    removeSttPanel();
    audioCheckText = null;
    merger.reset();
    resetCaptionRelay();
    notifyMeetingLeft(departedCode, reason);
    console.info("[UsefulNote] left meeting");
  }

  function syncPresence() {
    const code = currentMeetingCode();
    const joined = Boolean(code && Meet.isInMeeting(document));
    if (joined) {
      if (active && code !== currentCode) {
        deactivate("meeting_changed");
      }
      currentCode = code;
      activate();
      void refreshSttState();
    } else {
      deactivate("meeting_presence_lost");
      currentCode = code;
    }
  }

  function handleMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== "string") {
      return false;
    }
    if (message.type.startsWith("DEMO_")) {
      handleDemoMessage(message)
        .then(sendResponse)
        .catch((error) =>
          sendResponse({ ok: false, error: String(error?.message || error).slice(0, 120) }),
        );
      return true;
    }
    if (message.type === "GET_STATUS") {
      syncPresence();
      const code = currentMeetingCode();
      sendResponse({
        active: Boolean(code && Meet.isInMeeting(document)),
        meetingCode: code,
        transcript: merger.lines(),
      });
      return false;
    }
    if (message.type === "POST_CHAT") {
      // postChatMessage is async (it may wait for the chat panel to open), so
      // keep the message channel open by returning true. Prefix marks the
      // message as coming from the assistant (identity model "A").
      const eventId = ACTION_EVENT_ID_RE.test(message.eventId || "") ? message.eventId : null;
      const meetingCode = currentCode;
      const operation = chatPostQueue
        .catch(() => {})
        .then(async () => {
          if (
            !active ||
            currentCode !== meetingCode ||
            !currentMeetingCode() ||
            !Meet.isInMeeting(document)
          ) {
            return { ok: false, eventId, reason: "meeting_not_active" };
          }
          const result = await Meet.postChatMessage(document, Meet.withAgentPrefix(message.text));
          return {
            ...result,
            eventId,
            ...(result?.ok ? { postedAtMs: Date.now() } : {}),
          };
        });
      chatPostQueue = operation.catch(() => {});
      operation
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, eventId, reason: "chat_post_failed" }));
      return true;
    }
    if (message.type === "ACTION_START_CONFIGURED") {
      const payload = message.payload;
      const requestedTaskKind = payload?.taskKind || "action_item";
      if (
        !active ||
        !payload ||
        !ACTION_ROUTE_VALUES.has(payload.engineSetting) ||
        !TASK_KINDS.has(requestedTaskKind) ||
        (payload.fixtureId !== undefined &&
          !fixtureContract(payload.fixtureId, requestedTaskKind)) ||
        typeof payload.sessionId !== "string" ||
        !payload.sessionId ||
        payload.sessionId.length > 200
      ) {
        sendResponse({ ok: false, error: "invalid_action_start" });
        return false;
      }
      void startConfiguredStt({ ...payload, taskKind: requestedTaskKind }).then(sendResponse);
      return true;
    }
    if (message.type === "AUDIO_CHECK_STATUS") {
      sendResponse({ ok: updateAudioCheckStatus(message.payload) });
      return false;
    }
    if (message.type === "BRIDGE_CONTROL") {
      const payload = message.payload;
      if (
        !bridgePage ||
        !payload ||
        payload.runId !== bridgePage.runId ||
        payload.mode !== bridgePage.mode ||
        !["start", "cleanup"].includes(payload.state) ||
        (payload.state === "start" && !BRIDGE_ID_RE.test(payload.sessionId || ""))
      ) {
        sendResponse({ ok: false, error: "bridge_control_rejected" });
        return false;
      }
      if (payload.state === "start") {
        bridgePage.sessionId = payload.sessionId;
        bridgePage.state = "providers_ready";
        bridgePage.cleanupRequested = false;
        bridgePage.drainRequested = false;
      } else {
        bridgePage.cleanupRequested = true;
        bridgePage.drainRequested = true;
      }
      postBridgeMessage({
        type: "BRIDGE_CONTROL",
        runId: bridgePage.runId,
        mode: bridgePage.mode,
        sessionId: bridgePage.sessionId,
        state: payload.state,
      });
      updateAutomationEvidence();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(handleMessage);
  addEventListener("message", handleWindowMessage);
  addEventListener("pagehide", () => deactivate("page_hidden"), { once: true });

  syncPresence();
  discoverBridge();
  // Meet is a single-page app; re-check as the user navigates in/out of meetings.
  setInterval(syncPresence, TICK_MS);

  // A teammate's own window is opened first on a Meet page carrying
  // ?usefulnote-seat=<name>; that tells this plugin install which seat it is,
  // so it only takes commands addressed to that seat. The user's window never
  // carries the parameter.
  let seatParams = null;
  try {
    seatParams = new URLSearchParams(location.search);
  } catch {
    seatParams = null;
  }
  const seatName = seatParams?.get("usefulnote-seat");
  if (seatName && /^[a-z0-9][a-z0-9-]{0,39}$/.test(seatName)) {
    // The same page may name the meeting the seat is about to open. The
    // listener audio bridge is then armed for that meeting here, so it is
    // live from the meeting page's first load and the seat never has to
    // reload (which would cancel its knock) as the user's tab does.
    try {
      const meeting = seatParams.get("usefulnote-meeting");
      const requestedTask = seatParams.get("usefulnote-task");
      const taskKind = TASK_KINDS.has(requestedTask) ? requestedTask : "safe_local_tools";
      if (meeting && /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meeting)) {
        sessionStorage.setItem(
          BRIDGE_ACTIVATION_KEY,
          JSON.stringify({
            marker: BRIDGE_ACTIVATION_MARKER,
            runId: `seat-listener-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
            mode: "listener",
            expiresAt: Date.now() + 10 * 60 * 1000,
            meetingPath: `/${meeting}`,
            maxDurationMs: ["general_meeting_companion", "safe_local_tools"].includes(taskKind)
              ? GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS
              : DEFAULT_BRIDGE_MAX_DURATION_MS,
            taskKind,
          }),
        );
      }
    } catch {
      // Storage unavailable: the seat session will report the bridge as missing.
    }
    try {
      void Promise.resolve(sendRuntimeMessage({ type: "SEAT_IDENTITY_SET", seat: seatName })).catch(
        () => {},
      );
    } catch {
      // No runtime yet: nothing to record.
    }
  }
})();
