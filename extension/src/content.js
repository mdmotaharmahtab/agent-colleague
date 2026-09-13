/**
 * Content script injected into Google Meet pages.
 *
 * Responsibilities:
 *  - detect that we are inside a meeting and show an "active" presence badge,
 *  - continuously merge live captions into a rolling transcript (Step 2),
 *  - answer popup requests for status/transcript and post messages to chat.
 *
 * Uses helpers from meet.js and transcript.js (loaded first).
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
  const BADGE_ID = "usefulnote-badge";
  const PANEL_ID = "usefulnote-stt-panel";
  const ENGINE_ID = "usefulnote-engine";
  const TOGGLE_ID = "usefulnote-stt-toggle";
  const STATUS_ID = "usefulnote-stt-status";
  const TRANSCRIPTS_ID = "usefulnote-stt-transcripts";
  const EVIDENCE_ID = "usefulnote-stt-evidence";
  const DEV_RELOAD_CONTROL_ID = "usefulnote-dev-reload";
  const DEV_RELOAD_INPUT_ID = "usefulnote-dev-reload-target";
  const DEV_RELOAD_BUTTON_ID = "usefulnote-dev-reload-apply";
  const DEV_RELOAD_STATUS_ID = "usefulnote-dev-reload-visible-status";
  const SOURCE_MARKER =
    "sha256:" + "35d61fda3682cbaafd4e4ee2e868cbc879a9f9111112314e267af7b96af93902";
  const DEV_RELOAD_MARKER = "usefulnote-dev-reload-v1";
  const DEV_RELOAD_DIRECTION_IN = "controller-to-content";
  const DEV_RELOAD_DIRECTION_OUT = "content-to-controller";
  const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
  const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
  const DEV_RELOAD_TYPES = new Set([
    "DEV_RELOAD_STATUS",
    "DEV_RELOAD_ACTIVATE",
    "DEV_RELOAD_CONFIRM",
  ]);
  const DEV_RELOAD_ERRORS = new Set([
    "dev_reload_busy",
    "dev_reload_not_available",
    "dev_reload_not_development",
    "dev_reload_source_mismatch",
    "dev_reload_invalid_request",
    "dev_reload_activation_busy",
    "dev_reload_activation_expired",
    "dev_reload_activation_missing_or_used",
  ]);
  const BRIDGE_MARKER = "usefulnote-meet-audio-bridge-v1";
  const BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
  const ACTION_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
  const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;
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
  let bridgePage = null;
  let bridgeRelay = Promise.resolve();
  let renderedSession = null;
  let chatPostQueue = Promise.resolve();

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
    sttStatus = status;
    const toggle = document.getElementById(TOGGLE_ID);
    const engine = document.getElementById(ENGINE_ID);
    if (!toggle || !engine) return;
    if (bridgePage?.mode === "speaker") {
      toggle.textContent = "Start";
      toggle.disabled = true;
      engine.disabled = true;
      updateAutomationEvidence();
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
    updateAutomationEvidence();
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
      "data-usefulnote-action-events": String(Math.min(actionEvents, 1000)),
      "data-usefulnote-chat-delivered": String(Math.min(deliveredCommunications, 1000)),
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

  function newDevReloadRequestId() {
    return `visible-reload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function setVisibleDevReloadStatus(text, isError = false) {
    const status = document.getElementById(DEV_RELOAD_STATUS_ID);
    if (!status) return;
    status.textContent = text;
    status.style.color = isError ? "#f28b82" : "#bdc1c6";
  }

  function validDevReloadActivation(response, targetSourceMarker) {
    return Boolean(
      response?.ok === true &&
      response.backgroundSourceMarker === SOURCE_MARKER &&
      response.targetSourceMarker === targetSourceMarker &&
      DEV_RELOAD_REQUEST_ID_RE.test(response.activationId || "") &&
      /^[a-f0-9]{48}$/.test(response.activationToken || "") &&
      Number.isSafeInteger(response.expiresAt) &&
      response.expiresAt > Date.now(),
    );
  }

  async function applyVisibleDevReload() {
    const control = document.getElementById(DEV_RELOAD_CONTROL_ID);
    const input = document.getElementById(DEV_RELOAD_INPUT_ID);
    const button = document.getElementById(DEV_RELOAD_BUTTON_ID);
    if (!active || !control || control.hidden || !input || !button || button.disabled) return;

    const targetSourceMarker = input.value;
    if (!SOURCE_MARKER_RE.test(targetSourceMarker)) {
      setVisibleDevReloadStatus("Enter an exact sha256 source marker.", true);
      return;
    }
    if (targetSourceMarker === SOURCE_MARKER) {
      setVisibleDevReloadStatus("That source is already active.", true);
      return;
    }

    const requestId = newDevReloadRequestId();
    const meetingCode = currentCode;
    button.disabled = true;
    input.disabled = true;
    setVisibleDevReloadStatus("Starting development update…");
    const activation = await sendRuntimeMessage({
      type: "DEV_RELOAD_ACTIVATE",
      requestId,
      contentSourceMarker: SOURCE_MARKER,
      currentSourceMarker: SOURCE_MARKER,
      targetSourceMarker,
    });
    if (!validDevReloadActivation(activation, targetSourceMarker)) {
      button.disabled = false;
      input.disabled = false;
      setVisibleDevReloadStatus("Development update could not start.", true);
      return;
    }
    if (
      !active ||
      currentCode !== meetingCode ||
      !currentMeetingCode() ||
      !Meet.isInMeeting(document) ||
      document.getElementById(DEV_RELOAD_CONTROL_ID) !== control
    ) {
      return;
    }

    setVisibleDevReloadStatus("Confirming development update…");
    const confirmation = await sendRuntimeMessage({
      type: "DEV_RELOAD_CONFIRM",
      requestId,
      contentSourceMarker: SOURCE_MARKER,
      currentSourceMarker: SOURCE_MARKER,
      targetSourceMarker,
      activationId: activation.activationId,
      activationToken: activation.activationToken,
    });
    if (
      confirmation?.ok === true &&
      confirmation.backgroundSourceMarker === SOURCE_MARKER &&
      confirmation.targetSourceMarker === targetSourceMarker &&
      confirmation.activationId === activation.activationId
    ) {
      setVisibleDevReloadStatus("Update accepted. Reloading…");
      return;
    }
    button.disabled = false;
    input.disabled = false;
    setVisibleDevReloadStatus("Development update was not confirmed.", true);
  }

  async function revealVisibleDevReload(control, input, button) {
    const meetingCode = currentCode;
    const response = await sendRuntimeMessage({
      type: "DEV_RELOAD_STATUS",
      requestId: newDevReloadRequestId(),
      contentSourceMarker: SOURCE_MARKER,
    });
    if (
      response?.ok !== true ||
      response.backgroundSourceMarker !== SOURCE_MARKER ||
      !active ||
      currentCode !== meetingCode ||
      document.getElementById(DEV_RELOAD_CONTROL_ID) !== control
    ) {
      return;
    }
    control.hidden = false;
    input.disabled = false;
    button.disabled = false;
  }

  function postDevReloadResponse(requestId, type, response) {
    const message = {
      marker: DEV_RELOAD_MARKER,
      direction: DEV_RELOAD_DIRECTION_OUT,
      type,
      requestId,
      ok: response?.ok === true,
      contentSourceMarker: SOURCE_MARKER,
    };
    if (SOURCE_MARKER_RE.test(response?.backgroundSourceMarker || "")) {
      message.backgroundSourceMarker = response.backgroundSourceMarker;
    }
    if (SOURCE_MARKER_RE.test(response?.targetSourceMarker || "")) {
      message.targetSourceMarker = response.targetSourceMarker;
    }
    if (bridgePage?.sourceMarker === SOURCE_MARKER) {
      message.mainBridgeSourceMarker = bridgePage.sourceMarker;
    }
    if (DEV_RELOAD_REQUEST_ID_RE.test(response?.activationId || "")) {
      message.activationId = response.activationId;
    }
    if (/^[a-f0-9]{48}$/.test(response?.activationToken || "")) {
      message.activationToken = response.activationToken;
    }
    if (Number.isSafeInteger(response?.expiresAt)) message.expiresAt = response.expiresAt;
    if (Number.isSafeInteger(response?.reloadAfterMs)) {
      message.reloadAfterMs = response.reloadAfterMs;
    }
    if (response?.ok !== true) {
      message.error = DEV_RELOAD_ERRORS.has(response?.error)
        ? response.error
        : "dev_reload_not_available";
    }
    window.postMessage(message, location.origin);
  }

  function validDevReloadWindowMessage(event) {
    const message = event?.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      location.origin !== "https://meet.google.com" ||
      !active ||
      !currentMeetingCode() ||
      !Meet.isInMeeting(document) ||
      !message ||
      message.marker !== DEV_RELOAD_MARKER ||
      message.direction !== DEV_RELOAD_DIRECTION_IN ||
      !DEV_RELOAD_TYPES.has(message.type) ||
      !DEV_RELOAD_REQUEST_ID_RE.test(message.requestId || "")
    ) {
      return false;
    }
    if (message.type === "DEV_RELOAD_STATUS") return true;
    if (
      !SOURCE_MARKER_RE.test(message.currentSourceMarker || "") ||
      !SOURCE_MARKER_RE.test(message.targetSourceMarker || "")
    ) {
      return false;
    }
    if (message.type === "DEV_RELOAD_ACTIVATE") return true;
    return (
      DEV_RELOAD_REQUEST_ID_RE.test(message.activationId || "") &&
      /^[a-f0-9]{48}$/.test(message.activationToken || "")
    );
  }

  function handleDevReloadWindowMessage(event) {
    if (!validDevReloadWindowMessage(event)) return;
    const request = event.data;
    const runtimeMessage = {
      type: request.type,
      requestId: request.requestId,
      contentSourceMarker: SOURCE_MARKER,
    };
    if (request.type !== "DEV_RELOAD_STATUS") {
      runtimeMessage.currentSourceMarker = request.currentSourceMarker;
      runtimeMessage.targetSourceMarker = request.targetSourceMarker;
    }
    if (request.type === "DEV_RELOAD_CONFIRM") {
      runtimeMessage.activationId = request.activationId;
      runtimeMessage.activationToken = request.activationToken;
    }
    void sendRuntimeMessage(runtimeMessage).then((response) => {
      postDevReloadResponse(request.requestId, `${request.type}_RESULT`, response);
    });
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
    }
  }

  function relayBridge(task) {
    const operation = bridgeRelay.catch(() => {}).then(task);
    bridgeRelay = operation.catch(() => {});
    return operation;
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
      bridgePage.state = message.state;
      bridgePage.error =
        typeof message.error === "string" && /^[a-z0-9_]{1,64}$/.test(message.error)
          ? message.error
          : null;
      if (message.state === "cleaned") bridgePage.cleanupRequested = true;
      updateAutomationEvidence();
      void relayBridge(async () => {
        const response = await sendRuntimeMessage({
          type: "BRIDGE_STATUS",
          payload: {
            runId: bridgePage.runId,
            mode: bridgePage.mode,
            sessionId: bridgePage.sessionId,
            state: bridgePage.state,
            ...(bridgePage.error ? { error: bridgePage.error } : {}),
          },
        });
        if (!response?.ok && bridgePage.state !== "cleaned") bridgeFailure(response?.error);
      });
      return;
    }
    if (message.type !== "BRIDGE_PCM" || bridgePage.mode !== "listener") return;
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
      action: actionMode ? { routeId: engineSetting, events: [], communications: [] } : null,
      inputKind: bridgePage?.mode === "listener" ? "meet-page-pcm16" : "meet-tab-audio",
      engines: [],
      transcripts: {},
      providers: {},
    };
    updateAutomationEvidence(renderedSession);
    const response = await sendRuntimeMessage({
      type: "STT_START_CONFIGURED",
      payload: { sessionId, engineSetting },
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
    const generation = ++uiGeneration;
    pendingSessionId = null;
    setControlState("stopping");
    setSttStatus(
      renderedSession?.mode === "action"
        ? "Finishing the current request…"
        : "Stopping transcription…",
    );
    const response = await sendRuntimeMessage({ type: "STT_STOP_OWNED" });
    if (!active || generation !== uiGeneration) return;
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
      updateAutomationEvidence();
    });
    const toggle = document.createElement("button");
    toggle.id = TOGGLE_ID;
    toggle.type = "button";
    toggle.textContent = "Start";
    toggle.addEventListener("click", toggleConfiguredStt);
    controls.appendChild(engine);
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

    const devReload = document.createElement("div");
    devReload.id = DEV_RELOAD_CONTROL_ID;
    devReload.hidden = true;
    devReload.style.marginTop = "8px";
    const devReloadInput = document.createElement("input");
    devReloadInput.id = DEV_RELOAD_INPUT_ID;
    devReloadInput.type = "text";
    devReloadInput.disabled = true;
    devReloadInput.maxLength = 71;
    devReloadInput.autocomplete = "off";
    devReloadInput.spellcheck = false;
    devReloadInput.setAttribute("aria-label", "Target extension source marker");
    devReloadInput.placeholder = "sha256:…";
    devReloadInput.style.width = "100%";
    const devReloadButton = document.createElement("button");
    devReloadButton.id = DEV_RELOAD_BUTTON_ID;
    devReloadButton.type = "button";
    devReloadButton.disabled = true;
    devReloadButton.textContent = "Apply development update";
    devReloadButton.style.marginTop = "4px";
    devReloadButton.addEventListener("click", () => void applyVisibleDevReload());
    const devReloadStatus = document.createElement("div");
    devReloadStatus.id = DEV_RELOAD_STATUS_ID;
    devReloadStatus.setAttribute("role", "status");
    devReloadStatus.setAttribute("aria-live", "polite");
    Object.assign(devReloadStatus.style, {
      marginTop: "4px",
      color: "#bdc1c6",
      font: "400 10px/1.3 Roboto, Arial, sans-serif",
    });
    devReload.appendChild(devReloadInput);
    devReload.appendChild(devReloadButton);
    devReload.appendChild(devReloadStatus);

    panel.appendChild(controls);
    panel.appendChild(status);
    panel.appendChild(evidence);
    panel.appendChild(transcripts);
    panel.appendChild(devReload);
    document.body.appendChild(panel);
    void revealVisibleDevReload(devReload, devReloadInput, devReloadButton);
    setControlState(sttStatus);
    loadEngineSetting();
    updateAutomationEvidence();
  }

  function removeSttPanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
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
        setSttStatus("Another Meet tab owns the retained transcription.");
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

  function processCaptions() {
    const snapshot = Meet.extractCaptions(document);
    if (snapshot.length) {
      merger.push(snapshot);
    }
  }

  function scheduleProcess() {
    if (processTimer !== null) {
      return;
    }
    processTimer = setTimeout(() => {
      processTimer = null;
      processCaptions();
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
    pendingSessionId = null;
    pollInFlight = false;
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
      if (
        !active ||
        !payload ||
        !ACTION_ROUTE_VALUES.has(payload.engineSetting) ||
        typeof payload.sessionId !== "string" ||
        !payload.sessionId ||
        payload.sessionId.length > 200
      ) {
        sendResponse({ ok: false, error: "invalid_action_start" });
        return false;
      }
      void startConfiguredStt(payload).then(sendResponse);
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
      } else {
        bridgePage.cleanupRequested = true;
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
})();
