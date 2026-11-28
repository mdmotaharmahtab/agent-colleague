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
    "sha256:" + "7e13673df6f578e95a8ee07fa6bd6f90bcab092b664a6acecd20d5761ed942fb";
  const DEV_RELOAD_MARKER = "usefulnote-dev-reload-v1";
  const DEV_RELOAD_DIRECTION_IN = "controller-to-content";
  const DEV_RELOAD_DIRECTION_OUT = "content-to-controller";
  const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
  const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
  const DEV_RELOAD_TYPES = new Set([
    "DEV_RELOAD_STATUS",
    "DEV_RELOAD_ACTIVATE",
    "DEV_RELOAD_CONFIRM",
    "DEV_TAB_ACTIVATE",
  ]);
  const DEV_TAB_ACTIVATE_TARGETS = new Set(["self", "other"]);
  const DEV_RELOAD_ERRORS = new Set([
    "dev_reload_busy",
    "dev_reload_not_available",
    "dev_reload_not_development",
    "dev_reload_source_mismatch",
    "dev_reload_invalid_request",
    "dev_reload_activation_busy",
    "dev_reload_activation_expired",
    "dev_reload_activation_missing_or_used",
    "dev_tab_not_found",
  ]);
  const BRIDGE_MARKER = "usefulnote-meet-audio-bridge-v1";
  const BRIDGE_ACTIVATION_KEY = "usefulnote.meetAudioBridge.v1";
  const BRIDGE_ACTIVATION_MARKER = "usefulnote-meet-audio-activation-v1";
  const BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
  const ACTION_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
  const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;
  const BRIDGE_MAX_WAV_BYTES = 24 * 1024 * 1024;
  const BRIDGE_WAV_CHUNK_BYTES = 48 * 1024;
  const BRIDGE_REQUEST_TIMEOUT_MS = 10000;
  // The background owns a 15-second queue-drain bound. Leave enough room for
  // its explicit failure acknowledgement before the page declares its own
  // bounded drain timeout and requests cleanup.
  const BRIDGE_DRAIN_TIMEOUT_MS = 20000;
  const DEFAULT_BRIDGE_MAX_DURATION_MS = 120000;
  const GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS = 5 * 60 * 1000;
  const DEFAULT_ACTION_FIXTURE_SHA256 =
    "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
  const DEFAULT_SUMMARY_FIXTURE_SHA256 =
    "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8";
  const UN276_SPENDING_FIXTURE_SHA256 =
    "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0";
  const UN276_NATURAL_SPENDING_FIXTURE_SHA256 =
    "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2";
  const GENERAL_MEETING_FIXTURE_SHA256 =
    "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20";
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
  const GENERAL_MEETING_TASK_KIND = "general_meeting_companion";
  const TASK_KINDS = new Set([
    "action_item",
    "meeting_summary",
    GENERAL_MEETING_TASK_KIND,
    "safe_local_tools",
  ]);
  const FIXTURE_CONTRACTS = Object.freeze({
    "natural-named-action-meeting-v2": Object.freeze({
      taskKind: "action_item",
      label: "Natural named action",
      sha256: DEFAULT_ACTION_FIXTURE_SHA256,
    }),
    "activation-named-resolved-v1": Object.freeze({
      taskKind: "action_item",
      label: "Named resolved",
      sha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
    }),
    "activation-ambient-committed-v1": Object.freeze({
      taskKind: "action_item",
      label: "Ambient committed",
      sha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
    }),
    "activation-named-unresolved-v1": Object.freeze({
      taskKind: "action_item",
      label: "Named unresolved",
      sha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
    }),
    "activation-non-action-bundle-v1": Object.freeze({
      taskKind: "action_item",
      label: "Non-action bundle",
      sha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
    }),
    "natural-named-summary-meeting-v1": Object.freeze({
      taskKind: "meeting_summary",
      label: "Meeting summary",
      sha256: DEFAULT_SUMMARY_FIXTURE_SHA256,
    }),
    "un276-spending-model-plan-v1": Object.freeze({
      taskKind: "safe_local_tools",
      label: "Spending diagnostic",
      sha256: UN276_SPENDING_FIXTURE_SHA256,
    }),
    // Selectable candidate. Listening QA has not accepted these bytes, so the
    // diagnostic plan above stays the default safe-local selection.
    "un276-natural-spending-v1": Object.freeze({
      taskKind: "safe_local_tools",
      label: "Natural spending (candidate)",
      sha256: UN276_NATURAL_SPENDING_FIXTURE_SHA256,
    }),
    "un007-elevenlabs-multiaction-clear-v3-selected": Object.freeze({
      taskKind: GENERAL_MEETING_TASK_KIND,
      label: "Provider-cost sprint",
      sha256: GENERAL_MEETING_FIXTURE_SHA256,
    }),
  });
  const DEFAULT_FIXTURE_IDS = Object.freeze({
    action_item: "natural-named-action-meeting-v2",
    meeting_summary: "natural-named-summary-meeting-v1",
    [GENERAL_MEETING_TASK_KIND]: "un007-elevenlabs-multiaction-clear-v3-selected",
    safe_local_tools: "un276-spending-model-plan-v1",
  });
  // The fixture menu's first choice for tasks that can run in a real meeting:
  // the session then carries no recording and John acts on what the room asks.
  // The meeting companion only works against a recording, so it has no such choice.
  const LIVE_MEETING_OPTION = "live";
  const LIVE_TASK_KINDS = new Set(["action_item", "meeting_summary", "safe_local_tools"]);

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
  let fixtureRequestSequence = 0;
  const pendingFixtureRequests = new Map();

  function fixtureContract(fixtureId, taskKind) {
    const contract = FIXTURE_CONTRACTS[fixtureId];
    return contract?.taskKind === taskKind ? contract : null;
  }

  function setFixtureOptions(select, taskKind, preferredFixtureId = null) {
    if (!select || !TASK_KINDS.has(taskKind)) return null;
    const liveAvailable = LIVE_TASK_KINDS.has(taskKind);
    const selected = fixtureContract(preferredFixtureId, taskKind)
      ? preferredFixtureId
      : liveAvailable
        ? LIVE_MEETING_OPTION
        : DEFAULT_FIXTURE_IDS[taskKind];
    select.replaceChildren();
    if (liveAvailable) {
      const live = document.createElement("option");
      live.value = LIVE_MEETING_OPTION;
      live.textContent = "Live meeting";
      select.appendChild(live);
    }
    for (const [fixtureId, contract] of Object.entries(FIXTURE_CONTRACTS)) {
      if (contract.taskKind !== taskKind) continue;
      const option = document.createElement("option");
      option.value = fixtureId;
      option.textContent = contract.label;
      select.appendChild(option);
    }
    select.value = selected;
    return selected;
  }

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
    // and stay out of the meeting record (review R5).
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
    updateFixtureControls();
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
    if (Number.isSafeInteger(response?.activatedTabId)) {
      message.activatedTabId = response.activatedTabId;
    }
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
    // Tab activation is the one development request a Meet pre-join page may
    // make: Google Meet only finishes joining a visible tab, so a hidden
    // task tab must be able to front itself before it can be "in a meeting".
    const preJoinAllowed = message?.type === "DEV_TAB_ACTIVATE";
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      location.origin !== "https://meet.google.com" ||
      (!preJoinAllowed && !active) ||
      !currentMeetingCode() ||
      (!preJoinAllowed && !Meet.isInMeeting(document)) ||
      !message ||
      message.marker !== DEV_RELOAD_MARKER ||
      message.direction !== DEV_RELOAD_DIRECTION_IN ||
      !DEV_RELOAD_TYPES.has(message.type) ||
      !DEV_RELOAD_REQUEST_ID_RE.test(message.requestId || "")
    ) {
      return false;
    }
    if (message.type === "DEV_RELOAD_STATUS") return true;
    if (message.type === "DEV_TAB_ACTIVATE") return DEV_TAB_ACTIVATE_TARGETS.has(message.target);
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
    if (request.type === "DEV_TAB_ACTIVATE") {
      runtimeMessage.target = request.target;
    } else if (request.type !== "DEV_RELOAD_STATUS") {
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

  function setFixtureStatus(text, isError = false) {
    const status = document.getElementById(DEV_FIXTURE_STATUS_ID);
    if (!status) return;
    status.textContent = text;
    status.style.color = isError ? "#f28b82" : "#bdc1c6";
  }

  function storedBridgeFixtureSelection() {
    let value;
    try {
      value = JSON.parse(sessionStorage.getItem(BRIDGE_ACTIVATION_KEY) || "null");
    } catch {
      return null;
    }
    const taskKind = value?.taskKind || "action_item";
    const fixtureId = value?.fixtureId || null;
    // A listener in a live meeting has no recording; a speaker always plays one.
    const recordingValid = fixtureId
      ? Boolean(fixtureContract(fixtureId, taskKind))
      : value?.mode === "listener";
    return value?.marker === BRIDGE_ACTIVATION_MARKER &&
      value.meetingPath === location.pathname &&
      Number.isFinite(value.expiresAt) &&
      value.expiresAt > Date.now() &&
      recordingValid
      ? { ...value, taskKind, fixtureId }
      : null;
  }

  function activeSpeakerActivation() {
    const value = storedBridgeFixtureSelection();
    const contract = value && fixtureContract(value.fixtureId, value.taskKind);
    return value?.mode === "speaker" &&
      value.runId === bridgePage?.runId &&
      value.expectedSha256 === contract?.sha256
      ? value
      : null;
  }

  function updateFixtureControls() {
    const mode = document.getElementById(DEV_FIXTURE_MODE_ID);
    const sha = document.getElementById(DEV_FIXTURE_SHA_ID);
    const prepare = document.getElementById(DEV_FIXTURE_PREPARE_ID);
    const file = document.getElementById(DEV_FIXTURE_FILE_ID);
    const load = document.getElementById(DEV_FIXTURE_LOAD_ID);
    const repositoryLoad = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
    const play = document.getElementById(DEV_FIXTURE_PLAY_ID);
    if (!mode || !sha || !prepare || !file || !load || !repositoryLoad || !play) return;

    const speaker = bridgePage?.mode === "speaker";
    const bridgeActive = Boolean(bridgePage && bridgePage.state !== "cleaned");
    sha.hidden = mode.value !== "speaker" && !speaker;
    prepare.disabled = bridgeActive || ["starting", "running", "stopping"].includes(sttStatus);
    file.hidden = !speaker;
    load.hidden = !speaker;
    repositoryLoad.hidden = !speaker;
    play.hidden = !speaker;
    file.disabled = !speaker || !["ready", "complete"].includes(bridgePage?.state);
    load.disabled = file.disabled || !file.files?.length;
    repositoryLoad.disabled = file.disabled;
    play.disabled = !speaker || bridgePage.fixtureLoaded !== true || bridgePage.state !== "ready";

    if (speaker && bridgePage.state === "complete") {
      setFixtureStatus("Conversation playback complete.");
    } else if (speaker && bridgePage.state === "running") {
      setFixtureStatus("Playing the conversation into this Meet participant…");
    } else if (speaker && bridgePage.error) {
      setFixtureStatus(`Fixture failed: ${bridgePage.error}.`, true);
    } else if (speaker && bridgePage.fixtureLoaded === true) {
      setFixtureStatus("Conversation loaded and ready to play.");
    } else if (speaker && bridgePage.state === "ready") {
      setFixtureStatus("Choose the approved WAV fixture, then load it.");
    } else if (bridgePage?.mode === "listener") {
      setFixtureStatus("Listener bridge ready. Choose an action route and press Start.");
    }
  }

  function prepareVisibleFixture() {
    const control = document.getElementById(DEV_RELOAD_CONTROL_ID);
    const mode = document.getElementById(DEV_FIXTURE_MODE_ID)?.value;
    const taskKind = document.getElementById(TASK_KIND_ID)?.value || "action_item";
    const selection = document.getElementById(ACTION_FIXTURE_ID)?.value || LIVE_MEETING_OPTION;
    const fixtureId = selection === LIVE_MEETING_OPTION ? null : selection;
    const selectedFixture = fixtureContract(fixtureId, taskKind);
    const sha = document.getElementById(DEV_FIXTURE_SHA_ID)?.value.trim().toLowerCase();
    if (
      !active ||
      !control ||
      control.hidden ||
      !["listener", "speaker"].includes(mode) ||
      (fixtureId ? !selectedFixture : mode === "speaker") ||
      ["starting", "running", "stopping"].includes(sttStatus)
    ) {
      setFixtureStatus("The fixture cannot be prepared while this tab is busy.", true);
      return;
    }
    if (bridgePage && bridgePage.state !== "cleaned") {
      setFixtureStatus("This tab already has an active fixture role.", true);
      return;
    }
    if (mode === "speaker" && sha !== selectedFixture.sha256) {
      setFixtureStatus("The WAV SHA-256 does not match the selected task fixture.", true);
      return;
    }
    const runId = `visible-${mode}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const activation = {
      marker: BRIDGE_ACTIVATION_MARKER,
      runId,
      mode,
      expiresAt: Date.now() + 10 * 60 * 1000,
      meetingPath: location.pathname,
      maxDurationMs: ["general_meeting_companion", "safe_local_tools"].includes(taskKind)
        ? GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS
        : DEFAULT_BRIDGE_MAX_DURATION_MS,
      taskKind,
      ...(fixtureId ? { fixtureId } : {}),
      ...(mode === "speaker" ? { expectedSha256: sha } : {}),
    };
    try {
      sessionStorage.setItem(BRIDGE_ACTIVATION_KEY, JSON.stringify(activation));
    } catch {
      setFixtureStatus("Meet could not retain the fixture role for reload.", true);
      return;
    }
    setFixtureStatus(`Preparing this tab as the ${mode}; reloading Meet…`);
    location.reload();
  }

  function bytesToBase64(bytes) {
    let binary = "";
    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary);
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  }

  function requestSpeakerBridge(type, fields = {}) {
    if (!bridgePage || bridgePage.mode !== "speaker" || bridgePage.cleanupRequested) {
      return Promise.resolve({ ok: false, error: "bridge_not_ready" });
    }
    const requestId = `fixture-${Date.now().toString(36)}-${++fixtureRequestSequence}`;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        pendingFixtureRequests.delete(requestId);
        resolve({ ok: false, error: "bridge_request_timeout" });
      }, BRIDGE_REQUEST_TIMEOUT_MS);
      pendingFixtureRequests.set(requestId, { resolve, timeout });
      postBridgeMessage({
        type,
        requestId,
        runId: bridgePage.runId,
        mode: "speaker",
        ...fields,
      });
    });
  }

  async function loadFixtureBytes(bytes, activation) {
    const loadButton = document.getElementById(DEV_FIXTURE_LOAD_ID);
    const repositoryLoadButton = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
    const playButton = document.getElementById(DEV_FIXTURE_PLAY_ID);
    if (loadButton) loadButton.disabled = true;
    if (repositoryLoadButton) repositoryLoadButton.disabled = true;
    if (playButton) playButton.disabled = true;
    setFixtureStatus("Verifying and loading the conversation…");
    try {
      const actualSha256 = await sha256Hex(bytes);
      if (actualSha256 !== activation.expectedSha256) {
        throw new Error("audio_hash_mismatch");
      }
      let sequence = 0;
      for (let offset = 0; offset < bytes.length; offset += BRIDGE_WAV_CHUNK_BYTES) {
        sequence += 1;
        const response = await requestSpeakerBridge("BRIDGE_SPEAKER_CHUNK", {
          sequence,
          wavBase64: bytesToBase64(bytes.subarray(offset, offset + BRIDGE_WAV_CHUNK_BYTES)),
        });
        if (!response?.ok) throw new Error(response?.error || "audio_load_failed");
      }
      const finish = await requestSpeakerBridge("BRIDGE_SPEAKER_FINISH", {
        finalSequence: sequence,
      });
      if (!finish?.ok) throw new Error(finish?.error || "audio_load_failed");
      bridgePage.fixtureLoaded = true;
      bridgePage.state = "ready";
      setFixtureStatus("Conversation loaded and ready to play.");
    } catch (error) {
      const reason = /^[a-z0-9_]{1,64}$/.test(error?.message || "")
        ? error.message
        : "audio_load_failed";
      bridgePage.fixtureLoaded = false;
      setFixtureStatus(`Fixture load failed: ${reason}.`, true);
    } finally {
      updateFixtureControls();
    }
  }

  async function loadSelectedFixture() {
    const fileInput = document.getElementById(DEV_FIXTURE_FILE_ID);
    const file = fileInput?.files?.[0];
    const activation = activeSpeakerActivation();
    if (!file || !activation || !bridgePage || bridgePage.state !== "ready") {
      setFixtureStatus("Choose the approved WAV fixture after the speaker bridge is ready.", true);
      return;
    }
    if (file.size < 44 || file.size > BRIDGE_MAX_WAV_BYTES) {
      setFixtureStatus("The selected WAV size is outside the supported fixture limit.", true);
      return;
    }
    try {
      await loadFixtureBytes(new Uint8Array(await file.arrayBuffer()), activation);
    } catch {
      setFixtureStatus("The selected WAV could not be read.", true);
      updateFixtureControls();
    }
  }

  function decodeFixtureBase64(value) {
    if (
      typeof value !== "string" ||
      !value ||
      value.length > Math.ceil((BRIDGE_MAX_WAV_BYTES * 4) / 3) + 4 ||
      value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
    ) {
      return null;
    }
    try {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return bytes;
    } catch {
      return null;
    }
  }

  async function loadRepositoryFixture() {
    const activation = activeSpeakerActivation();
    if (!activation || !bridgePage || bridgePage.state !== "ready") {
      setFixtureStatus("Prepare the speaker bridge before loading the repository fixture.", true);
      return;
    }
    const repositoryLoadButton = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
    if (repositoryLoadButton) repositoryLoadButton.disabled = true;
    setFixtureStatus("Loading the hash-bound repository conversation…");
    const response = await sendRuntimeMessage({
      type: "DEV_ACTION_FIXTURE_GET",
      taskKind: activation.taskKind,
      fixtureId: activation.fixtureId,
      contentSourceMarker: SOURCE_MARKER,
      expectedSha256: activation.expectedSha256,
      runId: bridgePage.runId,
    });
    const bytes = decodeFixtureBase64(response?.wavBase64);
    if (
      response?.ok !== true ||
      response.sourceMarker !== SOURCE_MARKER ||
      response.taskKind !== activation.taskKind ||
      response.fixtureId !== activation.fixtureId ||
      response.sha256 !== activation.expectedSha256 ||
      !Number.isSafeInteger(response.bytes) ||
      response.bytes !== bytes?.length ||
      response.bytes < 44 ||
      response.bytes > BRIDGE_MAX_WAV_BYTES
    ) {
      setFixtureStatus(
        `Repository fixture unavailable: ${response?.error || "invalid_bytes"}.`,
        true,
      );
      updateFixtureControls();
      return;
    }
    await loadFixtureBytes(bytes, activation);
  }

  async function playLoadedFixture() {
    if (!bridgePage || bridgePage.mode !== "speaker" || bridgePage.fixtureLoaded !== true) {
      setFixtureStatus("Load the approved conversation before playing it.", true);
      return;
    }
    const playButton = document.getElementById(DEV_FIXTURE_PLAY_ID);
    if (playButton) playButton.disabled = true;
    setFixtureStatus("Starting conversation playback…");
    const response = await requestSpeakerBridge("BRIDGE_SPEAKER_START");
    if (!response?.ok) {
      setFixtureStatus(`Fixture could not start: ${response?.error || "bridge_failed"}.`, true);
      updateFixtureControls();
    }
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
    const selection = request.fixtureId || fixtureControl?.value || LIVE_MEETING_OPTION;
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
    // The closing sentence must reach the meeting record before Stop (review R4).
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
    actionFixture.setAttribute("aria-label", "Approved meeting fixture");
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

    const devSourceMarker = document.createElement("div");
    devSourceMarker.textContent = `Loaded extension source: ${SOURCE_MARKER}. Automatic development updates are checked while idle.`;
    devSourceMarker.setAttribute("aria-label", `Loaded extension source ${SOURCE_MARKER}`);
    Object.assign(devSourceMarker.style, {
      marginTop: "8px",
      overflowWrap: "anywhere",
      color: "#bdc1c6",
      font: "400 9px/1.25 Roboto, Arial, sans-serif",
    });
    const fixtureMode = document.createElement("select");
    fixtureMode.id = DEV_FIXTURE_MODE_ID;
    fixtureMode.setAttribute("aria-label", "Real Meet fixture role");
    fixtureMode.style.marginTop = "6px";
    for (const [value, label] of [
      ["listener", "Listener (runs UsefulNote)"],
      ["speaker", "Speaker (plays conversation)"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      fixtureMode.appendChild(option);
    }
    const fixtureSha = document.createElement("input");
    fixtureSha.id = DEV_FIXTURE_SHA_ID;
    fixtureSha.type = "text";
    fixtureSha.maxLength = 64;
    fixtureSha.autocomplete = "off";
    fixtureSha.spellcheck = false;
    fixtureSha.value = FIXTURE_CONTRACTS[actionFixture.value]?.sha256 || "";
    fixtureSha.setAttribute("aria-label", "Expected WAV SHA-256");
    fixtureSha.style.width = "100%";
    const fixturePrepare = document.createElement("button");
    fixturePrepare.id = DEV_FIXTURE_PREPARE_ID;
    fixturePrepare.type = "button";
    fixturePrepare.textContent = "Prepare this Meet tab";
    fixturePrepare.style.marginTop = "4px";
    fixturePrepare.addEventListener("click", prepareVisibleFixture);
    const fixtureFile = document.createElement("input");
    fixtureFile.id = DEV_FIXTURE_FILE_ID;
    fixtureFile.type = "file";
    fixtureFile.accept = ".wav,audio/wav";
    fixtureFile.setAttribute("aria-label", "Approved conversation WAV");
    fixtureFile.hidden = true;
    fixtureFile.style.marginTop = "6px";
    const fixtureLoad = document.createElement("button");
    fixtureLoad.id = DEV_FIXTURE_LOAD_ID;
    fixtureLoad.type = "button";
    fixtureLoad.textContent = "Load conversation";
    fixtureLoad.hidden = true;
    fixtureLoad.disabled = true;
    fixtureLoad.style.marginTop = "4px";
    fixtureLoad.addEventListener("click", () => void loadSelectedFixture());
    const fixtureRepositoryLoad = document.createElement("button");
    fixtureRepositoryLoad.id = DEV_FIXTURE_REPOSITORY_LOAD_ID;
    fixtureRepositoryLoad.type = "button";
    fixtureRepositoryLoad.textContent = "Load repository conversation";
    fixtureRepositoryLoad.hidden = true;
    fixtureRepositoryLoad.disabled = true;
    fixtureRepositoryLoad.style.margin = "4px 0 0 4px";
    fixtureRepositoryLoad.addEventListener("click", () => void loadRepositoryFixture());
    const fixturePlay = document.createElement("button");
    fixturePlay.id = DEV_FIXTURE_PLAY_ID;
    fixturePlay.type = "button";
    fixturePlay.textContent = "Play conversation in Meet";
    fixturePlay.hidden = true;
    fixturePlay.disabled = true;
    fixturePlay.style.margin = "4px 0 0 4px";
    fixturePlay.addEventListener("click", () => void playLoadedFixture());
    const fixtureStatus = document.createElement("div");
    fixtureStatus.id = DEV_FIXTURE_STATUS_ID;
    fixtureStatus.setAttribute("role", "status");
    fixtureStatus.setAttribute("aria-live", "polite");
    fixtureStatus.textContent = "Prepare a listener or speaker tab for an end-to-end Meet fixture.";
    Object.assign(fixtureStatus.style, {
      marginTop: "4px",
      color: "#bdc1c6",
      font: "400 10px/1.3 Roboto, Arial, sans-serif",
    });
    fixtureMode.addEventListener("change", updateFixtureControls);
    fixtureFile.addEventListener("change", updateFixtureControls);
    devReload.appendChild(devSourceMarker);
    devReload.appendChild(fixtureMode);
    devReload.appendChild(fixtureSha);
    devReload.appendChild(fixturePrepare);
    devReload.appendChild(fixtureFile);
    devReload.appendChild(fixtureLoad);
    devReload.appendChild(fixtureRepositoryLoad);
    devReload.appendChild(fixturePlay);
    devReload.appendChild(fixtureStatus);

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

  // Who said what, for the meeting record (UN-283). Caption rows carry the
  // speaker; the merger works on joined lines, so remember the speaker per line
  // and relay newly committed lines to the background while John's session runs.
  const CAPTION_RELAY_DEBOUNCE_MS = 1500;
  const CAPTION_RELAY_BATCH = 50;
  const speakerByCaptionLine = new Map();
  const captionFirstSeenAtMs = new Map();
  let captionRelayTimer = null;
  let captionRelayInFlight = false;

  function rememberCaptionEntry(entry, atMs) {
    if (!speakerByCaptionLine.has(entry.line)) {
      speakerByCaptionLine.set(entry.line, entry.speaker);
      captionFirstSeenAtMs.set(entry.line, atMs);
      if (speakerByCaptionLine.size > 1200) {
        const oldest = speakerByCaptionLine.keys().next().value;
        speakerByCaptionLine.delete(oldest);
        captionFirstSeenAtMs.delete(oldest);
      }
    }
  }

  function captionRelayEligible() {
    return Boolean(
      active &&
      renderedSession?.mode === "action" &&
      renderedSession?.sessionId &&
      ["starting", "running"].includes(sttStatus),
    );
  }

  function scheduleCaptionRelay() {
    if (captionRelayTimer !== null || !captionRelayEligible()) return;
    captionRelayTimer = setTimeout(() => {
      captionRelayTimer = null;
      void relayCommittedCaptions();
    }, CAPTION_RELAY_DEBOUNCE_MS);
  }

  // Lines already sent are remembered by text so a line Meet refines in place
  // (the merger replaces it rather than appending) is sent again as an update;
  // the helper keeps the longer version.
  const relayedCaptionTexts = [];

  // Mark every caption already on screen as sent, so a session that starts
  // mid-conversation records only what is said from now on (review R5).
  function seedCaptionRelay() {
    if (captionRelayTimer !== null) {
      clearTimeout(captionRelayTimer);
      captionRelayTimer = null;
    }
    // Read what Meet shows right now, then mark all of it as already sent.
    try {
      processCaptions();
    } catch {
      // Best effort: an unreadable caption region just means nothing to seed.
    }
    relayedCaptionTexts.length = 0;
    for (const line of merger.lines()) relayedCaptionTexts.push(line);
  }

  // Before Stop leaves the page, send everything still unsent, including the
  // last line that is normally held back as possibly unfinished (review R4).
  async function flushCaptionRelay() {
    if (!captionRelayEligible()) return;
    for (let attempt = 0; attempt < 10 && captionRelayInFlight; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await relayCommittedCaptions({ includeLast: true });
  }

  async function relayCommittedCaptions({ includeLast = false } = {}) {
    if (captionRelayInFlight || !captionRelayEligible()) return;
    const committed = includeLast ? merger.lines() : merger.lines().slice(0, -1);
    const now = Date.now();
    const pending = [];
    for (let index = 0; index < committed.length && pending.length < CAPTION_RELAY_BATCH; index++) {
      const line = committed[index];
      if (index < relayedCaptionTexts.length && relayedCaptionTexts[index] === line) continue;
      const speaker = speakerByCaptionLine.get(line) ?? null;
      const text = speaker && line.startsWith(speaker) ? line.slice(speaker.length).trim() : line;
      pending.push({
        index,
        line,
        entry: { atMs: captionFirstSeenAtMs.get(line) ?? now, speaker, text },
      });
    }
    if (!pending.length) return;
    captionRelayInFlight = true;
    try {
      const response = await sendRuntimeMessage({
        type: "STT_CAPTIONS",
        sessionId: renderedSession.sessionId,
        lines: pending.map((item) => item.entry),
      });
      if (response?.ok) {
        for (const item of pending) relayedCaptionTexts[item.index] = item.line;
      }
    } catch {
      // Best effort: the next caption change retries the same lines.
    } finally {
      captionRelayInFlight = false;
    }
    if (merger.lines().length - 1 > relayedCaptionTexts.length) scheduleCaptionRelay();
  }

  function resetCaptionRelay() {
    if (captionRelayTimer !== null) {
      clearTimeout(captionRelayTimer);
      captionRelayTimer = null;
    }
    relayedCaptionTexts.length = 0;
    speakerByCaptionLine.clear();
    captionFirstSeenAtMs.clear();
  }

  function processCaptions() {
    const entries =
      typeof Meet.extractCaptionEntries === "function"
        ? Meet.extractCaptionEntries(document)
        : null;
    const snapshot = entries ? entries.map((entry) => entry.line) : Meet.extractCaptions(document);
    if (!snapshot.length) return;
    const now = Date.now();
    if (entries) for (const entry of entries) rememberCaptionEntry(entry, now);
    const { changed } = merger.push(snapshot);
    if (changed) scheduleCaptionRelay();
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

  // UN-285 S2: when this tab is the host and Meet shows "<name> wants to join",
  // ask the background whether that name is a teammate the owner brought in
  // from the dashboard (knocking from its own seat). Only then click Admit.
  const LOBBY_KNOCK_RE = /wants to join|asking to join|would like to join|is knocking/i;
  const LOBBY_REQUEST_RE =
    /^(.{1,80}?)\s+(?:wants to join|is asking to join|would like to join|is knocking)\b/i;
  // Diagnostic for the live proof: what the last scan of this page saw, and
  // every knock-like text or label seen since the page loaded.
  let lastLobbyScan = null;
  const lobbyKnockHistory = [];
  const LOBBY_RECHECK_MS = 15_000;
  const lobbyHandledAt = new Map();
  const lobbyAdmitted = [];
  let lobbyCheckInFlight = false;

  // Meet tells the host only "Someone wants to join this call. Use 'People' to
  // admit or deny." The name and the Admit button live in the People panel, so
  // the plugin opens that panel when it sees the notice and admits from there.
  let lastPeopleOpenAt = 0;

  function openPeoplePanel() {
    if (Date.now() - lastPeopleOpenAt < 8_000) return false;
    const buttons = demoButtons();
    // Meet's People control carries no label: it is the button showing only
    // the participant count, beside "Chat with everyone" and "Meeting tools".
    const labelled = buttons.find((el) =>
      /^(people|show everyone|participants)\b/i.test(
        `${el.getAttribute("aria-label") || ""} ${demoButtonText(el)}`.trim(),
      ),
    );
    const anchor = buttons.find((el) =>
      /^(chat with everyone|meeting tools|meeting details)/i.test(
        el.getAttribute("aria-label") || "",
      ),
    );
    let counted = null;
    for (
      let scope = anchor?.parentElement, depth = 0;
      scope && depth < 4 && !counted;
      depth++, scope = scope.parentElement
    ) {
      counted =
        [...scope.querySelectorAll('button, [role="button"]')].find(
          (el) => demoVisible(el) && /^\d{1,3}$/.test(demoButtonText(el)),
        ) || null;
    }
    const button =
      labelled || counted || buttons.find((el) => /^\d{1,3}$/.test(demoButtonText(el))) || null;
    if (!button) return false;
    lastPeopleOpenAt = Date.now();
    button.click();
    return true;
  }

  // The waiting row in the People panel: avatar, the name, then "Deny entry"
  // and "Admit". Strip the control words and what is left is the name.
  // Words that belong to the row's controls and their tooltips, never to a name.
  const LOBBY_ROW_CONTROL_RE =
    /^(more actions|more options|admit( all)?|deny( entry| all)?|view all|waiting( to join)?|in this call|in the call|contributors|\d{1,3})$/i;
  let lastAdmitRowPieces = [];

  function admitRowName(button) {
    let container = button.parentElement;
    const seenPieces = [];
    for (let depth = 0; container && depth < 6; depth++, container = container.parentElement) {
      // Only text outside the row's own controls counts as the name. Meet keeps
      // each control's tooltip ("More actions") as plain text beside the
      // control, so tooltip text and control words are skipped too.
      const parts = [];
      const walker = document.createTreeWalker(container, 4);
      let textNode;
      while ((textNode = walker.nextNode())) {
        const owner = textNode.parentElement;
        if (
          !owner ||
          owner.closest('button, [role="button"], [role="tooltip"], [aria-hidden="true"]')
        ) {
          continue;
        }
        const piece = (textNode.textContent || "").replace(/\s+/g, " ").trim();
        if (piece && !LOBBY_ROW_CONTROL_RE.test(piece)) parts.push(piece);
      }
      if (seenPieces.length < 8) seenPieces.push(...parts.slice(0, 4).map((p) => p.slice(0, 40)));
      const text = parts.join(" ").replace(/\s+/g, " ").trim();
      // A notice like "John wants to join" is handled by the notice path above.
      if (LOBBY_KNOCK_RE.test(text)) break;
      if (text && text.length <= 80) {
        lastAdmitRowPieces = seenPieces;
        return text.replace(/\s*\((?:guest|external)\)\s*$/i, "");
      }
      if (text.length > 80) break;
    }
    lastAdmitRowPieces = seenPieces;
    return null;
  }

  function findLobbyRequests() {
    const requests = [];
    if (!document.body) return requests;
    // 4 is NodeFilter.SHOW_TEXT; the constant object is not always in scope.
    const walker = document.createTreeWalker(document.body, 4);
    let node;
    let seen = 0;
    let noticeSeen = false;
    const snippets = [];
    // Meet's page carries thousands of text nodes; the notice sits late in the
    // tree, so the walk must be generous.
    while ((node = walker.nextNode()) && seen < 8000) {
      seen += 1;
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!LOBBY_KNOCK_RE.test(text)) continue;
      noticeSeen = true;
      if (snippets.length < 4) snippets.push(text.slice(0, 120));
      // Older layout: "<name> wants to join this call" next to an Admit button.
      let container = node.parentElement;
      let admitButton = null;
      let name = null;
      for (
        let depth = 0;
        container && depth < 8 && !(name && admitButton);
        depth++, container = container.parentElement
      ) {
        const whole = (container.innerText || container.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        const match = LOBBY_REQUEST_RE.exec(whole);
        if (match && !name) {
          name = match[1].replace(/\s*\((?:guest|external)\)\s*$/i, "").trim() || null;
        }
        admitButton ||=
          [...container.querySelectorAll('button, [role="button"]')].find((el) =>
            /^admit$/i.test((el.innerText || el.textContent || "").trim()),
          ) || null;
      }
      if (name && admitButton && !requests.some((r) => r.name === name)) {
        requests.push({ name, admitButton });
      }
    }
    // Current layout: one Admit button per waiting person inside the People panel.
    const admitButtons = demoButtons().filter((el) => {
      const text = demoButtonText(el);
      const label = el.getAttribute("aria-label") || "";
      return /^admit$/i.test(text) || (/^admit\b/i.test(label) && !/admit all/i.test(label));
    });
    for (const button of admitButtons) {
      const name = admitRowName(button);
      if (name && !requests.some((r) => r.name === name)) {
        requests.push({ name, admitButton: button });
      }
    }
    const openedPeople = noticeSeen && !admitButtons.length ? openPeoplePanel() : false;
    lastLobbyScan = {
      at: Date.now(),
      textNodes: seen,
      knocks: snippets,
      admitButtons: admitButtons.length,
      openedPeople,
      requests: requests.map((r) => r.name),
      // What the last Admit row's text looked like, for diagnosing a wrong name.
      rowPieces: admitButtons.length ? lastAdmitRowPieces.slice(0, 8) : [],
    };
    if (snippets.length || admitButtons.length || openedPeople) {
      const entry = {
        at: Date.now(),
        knocks: snippets,
        admitButtons: admitButtons.length,
        openedPeople,
        requests: requests.map((r) => r.name),
      };
      // Keep one entry per change of picture, not one per scan, so the first
      // knock is still in the history when the meeting ends.
      const last = lobbyKnockHistory.at(-1);
      const same =
        last &&
        JSON.stringify([last.knocks, last.admitButtons, last.openedPeople, last.requests]) ===
          JSON.stringify([entry.knocks, entry.admitButtons, entry.openedPeople, entry.requests]);
      if (same) last.until = entry.at;
      else {
        lobbyKnockHistory.push(entry);
        if (lobbyKnockHistory.length > 24) lobbyKnockHistory.splice(12, 1);
      }
    }
    return requests;
  }

  async function processLobbyRequests() {
    if (lobbyCheckInFlight || !Meet.isInMeeting(document)) return;
    const requests = findLobbyRequests();
    const now = Date.now();
    const fresh = requests.filter(
      (r) => now - (lobbyHandledAt.get(r.name.toLowerCase()) || 0) > LOBBY_RECHECK_MS,
    );
    if (!fresh.length) return;
    lobbyCheckInFlight = true;
    try {
      const response = await sendRuntimeMessage({
        type: "LOBBY_REQUEST",
        names: fresh.map((r) => r.name),
      });
      const admit = new Set(
        (Array.isArray(response?.admit) ? response.admit : []).map((n) => String(n).toLowerCase()),
      );
      for (const request of fresh) {
        lobbyHandledAt.set(request.name.toLowerCase(), Date.now());
        if (!admit.has(request.name.toLowerCase())) continue;
        request.admitButton.click();
        lobbyAdmitted.push({ name: request.name, atMs: Date.now() });
        if (lobbyAdmitted.length > 20) lobbyAdmitted.shift();
      }
    } catch {
      // Best effort: the next page change tries again.
    } finally {
      lobbyCheckInFlight = false;
    }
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

  // --- One-action demo run (UN-281) -------------------------------------
  // The background orchestrator drives this tab through the same controls a
  // person would use: mute, join, prepare, configure, load, start, play, stop,
  // leave. Nothing here bypasses Meet; it clicks Meet's own buttons.
  const DEMO_JOIN_LABELS = [/^join here too$/i, /^join now$/i, /^ask to join$/i];

  function demoSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function demoVisible(el) {
    return Boolean(
      el &&
      el.nodeType === 1 &&
      !el.hidden &&
      !el.hasAttribute("hidden") &&
      el.getAttribute("aria-hidden") !== "true" &&
      !el.disabled,
    );
  }

  function demoButtons() {
    return [...document.querySelectorAll('button, [role="button"]')].filter(demoVisible);
  }

  function demoButtonText(el) {
    // Meet renders icon ligatures ("add_to_queue") inside the button text.
    return (el.innerText || el.textContent || "")
      .replace(/\b[a-z]+(?:_[a-z]+)+\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function findDemoAriaButton(pattern) {
    return demoButtons().find((el) => pattern.test(el.getAttribute("aria-label") || "")) || null;
  }

  function findDemoJoinButton() {
    const buttons = demoButtons();
    for (const pattern of DEMO_JOIN_LABELS) {
      const match = buttons.find((el) => pattern.test(demoButtonText(el)));
      if (match) return match;
    }
    return null;
  }

  function demoStatus(extra = {}) {
    return {
      ok: true,
      sourceMarker: SOURCE_MARKER,
      active,
      meetingCode: currentMeetingCode(),
      inMeeting: Meet.isInMeeting(document),
      sttStatus,
      bridge: bridgePage
        ? {
            mode: bridgePage.mode,
            state: bridgePage.state,
            fixtureLoaded: bridgePage.fixtureLoaded === true,
            error: bridgePage.error || null,
          }
        : null,
      fixtureStatus: (document.getElementById(DEV_FIXTURE_STATUS_ID)?.textContent || "").slice(
        0,
        200,
      ),
      lobbyAdmitted: lobbyAdmitted.slice(-5),
      lobbyScan: lastLobbyScan,
      lobbyKnockHistory: lobbyKnockHistory.slice(-12),
      ...extra,
    };
  }

  function applyDemoSelections(message) {
    const setSelect = (id, value) => {
      if (typeof value !== "string") return true;
      const el = document.getElementById(id);
      if (!el) return false;
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value === value;
    };
    const results = [
      setSelect(ENGINE_ID, message.engineSetting),
      setSelect(TASK_KIND_ID, message.taskKind),
      setSelect(ACTION_FIXTURE_ID, message.fixtureId),
      setSelect(DEV_FIXTURE_MODE_ID, message.mode),
    ];
    const sha = document.getElementById(DEV_FIXTURE_SHA_ID);
    if (sha && typeof message.expectedSha256 === "string") {
      sha.value = message.expectedSha256;
      sha.dispatchEvent(new Event("input", { bubbles: true }));
      sha.dispatchEvent(new Event("change", { bubbles: true }));
    }
    updateFixtureControls();
    return results.every(Boolean);
  }

  // Best effort: click Meet's "Turn on captions" control when it is visible and
  // captions are off. Returns true when a click was made. Never throws.
  function enableMeetCaptions() {
    try {
      const button = findDemoAriaButton(/^turn on captions/i);
      if (!button) return false;
      button.click();
      return true;
    } catch {
      return false;
    }
  }

  async function demoJoin(message) {
    const wantMute = new Set(Array.isArray(message.mute) ? message.mute : []);
    const timeoutMs = Math.min(Math.max(Number(message.timeoutMs) || 75_000, 5_000), 180_000);
    const deadline = Date.now() + timeoutMs;
    let attempts = 0;
    let lastClickAt = 0;
    while (Date.now() < deadline) {
      if (Meet.isInMeeting(document)) {
        // The meeting record needs speaker names, which only Meet's captions
        // carry; the listening tab turns them on once it is in the call.
        if (message.captions === true) enableMeetCaptions();
        return demoStatus({ joined: true, attempts });
      }
      // When the browser cannot use a microphone or camera (locked screen,
      // no devices), Meet first asks to continue without them. The demo
      // needs neither: it listens through tab capture and speaks through the
      // audio bridge, so agree and move on to the pre-join card.
      const continueWithout = demoButtons().find((el) =>
        /continue without (microphone|camera)/i.test(demoButtonText(el)),
      );
      if (continueWithout) {
        continueWithout.click();
        await demoSleep(1_000);
        continue;
      }
      for (const control of ["microphone", "camera"]) {
        if (!wantMute.has(control)) continue;
        const button = findDemoAriaButton(new RegExp(`^turn off ${control}`, "i"));
        if (button) {
          button.click();
          await demoSleep(300);
        }
      }
      const join = findDemoJoinButton();
      if (join && Date.now() - lastClickAt > 15_000) {
        join.click();
        attempts += 1;
        lastClickAt = Date.now();
      }
      await demoSleep(1_000);
    }
    return demoStatus({
      joined: Meet.isInMeeting(document),
      attempts,
      error: "join_timeout",
      visibleButtons: demoButtons()
        .map((el) => demoButtonText(el) || el.getAttribute("aria-label") || "")
        .filter(Boolean)
        .slice(0, 16),
    });
  }

  async function handleDemoMessage(message) {
    switch (message.type) {
      case "DEMO_PING":
        return demoStatus();
      case "DEMO_JOIN":
        return demoJoin(message);
      case "DEMO_CONFIGURE":
        return demoStatus({ applied: applyDemoSelections(message) });
      case "DEMO_PREPARE": {
        const applied = applyDemoSelections(message);
        if (!applied) return demoStatus({ ok: false, error: "demo_selection_failed" });
        // The development controls appear only after the background confirms
        // a development install (first demo run failed by preparing too early).
        const prepareWaitMs = Math.min(Math.max(Number(message.timeoutMs) || 20_000, 500), 60_000);
        const deadline = Date.now() + prepareWaitMs;
        let control = document.getElementById(DEV_RELOAD_CONTROL_ID);
        let revealAttempts = 0;
        while ((!active || !control || control.hidden) && Date.now() < deadline) {
          if (active && control?.hidden && revealAttempts < 4) {
            // The controls are revealed once at panel mount; ask again in case
            // that first status request raced the join.
            revealAttempts += 1;
            await revealVisibleDevReload(
              control,
              document.getElementById(DEV_RELOAD_INPUT_ID),
              document.getElementById(DEV_RELOAD_BUTTON_ID),
            );
          }
          await demoSleep(500);
          control = document.getElementById(DEV_RELOAD_CONTROL_ID);
        }
        if (!active || !control || control.hidden) {
          return demoStatus({
            ok: false,
            error: "dev_controls_unavailable",
            revealAttempts,
            controlPresent: Boolean(control),
          });
        }
        if (bridgePage && bridgePage.state !== "cleaned") {
          return demoStatus({ ok: false, error: "bridge_already_active" });
        }
        if (["starting", "running", "stopping"].includes(sttStatus)) {
          return demoStatus({ ok: false, error: "session_busy" });
        }
        // Respond first: prepare reloads the page and would drop the reply.
        setTimeout(() => prepareVisibleFixture(), 50);
        return demoStatus({ preparing: true });
      }
      case "DEMO_LOAD_FIXTURE":
        await loadRepositoryFixture();
        return demoStatus();
      case "DEMO_START": {
        const result = await startConfiguredStt({
          engineSetting: message.engineSetting,
          taskKind: message.taskKind,
          fixtureId: message.fixtureId,
        });
        return demoStatus({ started: result?.ok === true, error: result?.error || null });
      }
      case "DEMO_PLAY":
        await playLoadedFixture();
        return demoStatus();
      case "DEMO_STOP":
        await stopConfiguredStt();
        return demoStatus();
      case "DEMO_LEAVE": {
        const leave = findDemoAriaButton(/leave call/i);
        if (leave) leave.click();
        await demoSleep(500);
        return demoStatus({ left: Boolean(leave) });
      }
      default:
        return { ok: false, error: "demo_unknown_message" };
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

  // UN-285 S3: a teammate's own window is opened first on a Meet page carrying
  // ?usefulnote-seat=<name>; that tells this plugin install which seat it is,
  // so it only takes commands addressed to that seat. The owner's window never
  // carries the parameter.
  let seatParams = null;
  try {
    seatParams = new URLSearchParams(location.search);
  } catch {
    seatParams = null;
  }
  const seatName = seatParams?.get("usefulnote-seat");
  if (seatName && /^[a-z0-9][a-z0-9-]{0,39}$/.test(seatName)) {
    // S4: the same page may name the meeting the seat is about to open. The
    // listener audio bridge is then armed for that meeting here, so it is
    // live from the meeting page's first load and the seat never has to
    // reload (which would cancel its knock) as the owner's tab does.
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
