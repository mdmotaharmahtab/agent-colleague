/**
 * Popup UI logic:
 *  - post an (agent-prefixed) message to the Meet chat (via the content script),
 *  - manage settings (STT engine + API keys, stored in chrome.storage.local),
 *  - start/stop streaming transcription and render provider transcripts
 *    (side by side in "compare" mode) polled from the background worker,
 *  - show the Meet-captions fallback transcript.
 */
(function () {
  "use strict";

  const ENGINE_LABELS = {
    deepgram: "Deepgram",
    assemblyai: "AssemblyAI",
    openai: "OpenAI GPT-Live-Transcribe",
    "openai-live-delegated": "GPT-Live + GPT-5.5",
    "openai-realtime-direct": "GPT-Realtime 2.1",
    "openai-live-transcribe-cascade": "GPT-Live-Transcribe + GPT-5.5",
    "openai-whisper-cascade": "GPT-Realtime-Whisper + GPT-5.5",
    "assemblyai-cascade": "AssemblyAI + GPT-5.5",
    "gemini-live-direct": "Gemini Live",
  };
  const ACTION_ROUTE_VALUES = new Set([
    "openai-live-delegated",
    "openai-realtime-direct",
    "openai-live-transcribe-cascade",
    "openai-whisper-cascade",
    "assemblyai-cascade",
    "gemini-live-direct",
  ]);
  const TRANSCRIPT_PLACEHOLDER = "Turn on captions in Meet to build the transcript.";

  const statusEl = document.getElementById("status");
  const postButton = document.getElementById("post");
  const messageEl = document.getElementById("message");
  const resultEl = document.getElementById("result");
  const transcriptEl = document.getElementById("transcript");

  const engineEl = document.getElementById("engine");
  const deepgramKeyEl = document.getElementById("deepgram-key");
  const assemblyKeyEl = document.getElementById("assemblyai-key");
  const openaiKeyEl = document.getElementById("openai-key");
  const saveSettingsBtn = document.getElementById("save-settings");
  const settingsResultEl = document.getElementById("settings-result");
  const settingsPanelEl = deepgramKeyEl.closest("details");

  const sttToggle = document.getElementById("stt-toggle");
  const sttStatusEl = document.getElementById("stt-status");
  const sttGrid = document.getElementById("stt-transcripts");
  const audioCheckButton = document.getElementById("audio-check");
  const audioCheckStatusEl = document.getElementById("audio-check-status");

  let sttState = "stopped";
  let meetingActive = false;
  let activeTabAvailable = false;
  let activeSessionId = null;
  let localStartToken = 0;
  let pendingStartSessionId = null;
  let audioCheckState = "idle";
  let audioCheckRequestId = null;
  let audioCheckToken = 0;
  let pendingAudioCheckRequestId = null;
  let popupClosing = false;
  let settingsLoaded = false;
  let settingsLoadPromise = null;

  // --- Chat status / posting (content-script side) ---

  function setStatus(active, meetingCode) {
    meetingActive = Boolean(active);
    if (active) {
      statusEl.textContent = meetingCode ? `In meeting ${meetingCode}` : "In meeting";
      statusEl.className = "status status--active";
      postButton.disabled = false;
    } else {
      statusEl.textContent = "Not in a meeting";
      statusEl.className = "status status--idle";
      postButton.disabled = true;
    }
    updateSttControlAvailability();
    updateAudioCheckAvailability();
  }

  function setResult(text, ok) {
    resultEl.textContent = text;
    resultEl.className = ok ? "result result--ok" : "result result--error";
  }

  function renderTranscript(transcript) {
    if (transcript && transcript.length) {
      transcriptEl.textContent = transcript.join("\n");
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    } else {
      transcriptEl.textContent = TRANSCRIPT_PLACEHOLDER;
    }
  }

  async function activeTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  }

  function sendToContent(tabId, message) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response);
      });
    });
  }

  function sendToBackground(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response);
      });
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isMeetTab(tab) {
    return (
      Boolean(tab) && typeof tab.url === "string" && tab.url.startsWith("https://meet.google.com/")
    );
  }

  async function ensureStatus(tab) {
    let status = await sendToContent(tab.id, { type: "GET_STATUS" });
    if (status) {
      return status;
    }
    if (!isMeetTab(tab)) {
      return null;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [
          "src/meet.js",
          "src/transcript.js",
          "src/content/fixtures.js",
          "src/content/meet-buttons.js",
          "src/content/test-panel.js",
          "src/content/caption-relay.js",
          "src/content/lobby-admission.js",
          "src/content/demo-driver.js",
          "src/content.js",
        ],
      });
    } catch {
      return null;
    }
    await sleep(150);
    return sendToContent(tab.id, { type: "GET_STATUS" });
  }

  async function refreshStatus() {
    const tab = await activeTab();
    activeTabAvailable = Boolean(tab && Number.isInteger(tab.id));
    if (!tab) {
      setStatus(false);
      return;
    }
    const status = await ensureStatus(tab);
    if (!status) {
      setStatus(false);
      return;
    }
    setStatus(status.active, status.meetingCode);
    renderTranscript(status.transcript);
  }

  // --- Provider-free tab audio health check ---

  function audioCheckMessage(error) {
    const messages = {
      stt_busy: "Stop transcription before checking tab audio.",
      audio_check_busy: "A tab audio check is already running.",
      audio_check_cancelled: "Tab audio check cancelled.",
      capture_track_ended: "Tab audio capture ended before the check finished.",
      capture_unavailable: "Tab audio could not be captured.",
      audio_graph_unavailable: "Tab audio could not be measured.",
      audio_measurement_failed: "Tab audio measurement failed.",
      audio_check_timeout: "Tab audio check timed out.",
      resource_cleanup_pending: "Tab audio cleanup did not finish yet.",
    };
    return messages[error] || "Tab audio check failed.";
  }

  function clearAudioCheckMetrics() {
    delete audioCheckStatusEl.dataset.resultState;
    delete audioCheckStatusEl.dataset.durationMs;
    delete audioCheckStatusEl.dataset.frameCount;
    delete audioCheckStatusEl.dataset.rms;
  }

  function setAudioCheckStatus(state, text, ok, result) {
    audioCheckState = state;
    audioCheckStatusEl.dataset.state = state;
    audioCheckStatusEl.textContent = text;
    audioCheckStatusEl.className = ok === false ? "result result--error" : "result";
    clearAudioCheckMetrics();
    if (result) {
      audioCheckStatusEl.dataset.resultState = result.state;
      audioCheckStatusEl.dataset.durationMs = String(result.durationMs);
      audioCheckStatusEl.dataset.frameCount = String(result.frameCount);
      audioCheckStatusEl.dataset.rms = String(result.rms);
    }
    updateAudioCheckAvailability();
  }

  function renderAudioCheckResult(result) {
    const metrics = `${result.durationMs} ms, ${result.frameCount} frames, RMS ${result.rms}`;
    if (result.state === "detected") {
      setAudioCheckStatus("complete", `Audio detected: ${metrics}.`, true, result);
    } else {
      setAudioCheckStatus(
        "complete",
        `Capture worked; silence observed: ${metrics}.`,
        true,
        result,
      );
    }
  }

  function updateAudioCheckAvailability() {
    const checking = ["starting", "running", "stopping"].includes(audioCheckState);
    const sttBusy = ["starting", "running", "stopping"].includes(sttState);
    audioCheckButton.textContent = checking ? "Cancel check" : "Check tab audio";
    audioCheckButton.disabled = checking
      ? audioCheckState === "stopping"
      : !activeTabAvailable || sttBusy;
  }

  function newAudioCheckRequestId() {
    return `${newSessionId()}:audio-check`;
  }

  async function startAudioCheck() {
    if (["starting", "running", "stopping"].includes(sttState)) {
      setAudioCheckStatus("failed", audioCheckMessage("stt_busy"), false);
      return;
    }
    const token = ++audioCheckToken;
    const requestId = newAudioCheckRequestId();
    audioCheckRequestId = requestId;
    pendingAudioCheckRequestId = requestId;
    setAudioCheckStatus("starting", "Preparing tab audio check...");
    const tab = await activeTab();
    if (token !== audioCheckToken || popupClosing) return;
    if (!tab || !Number.isInteger(tab.id)) {
      pendingAudioCheckRequestId = null;
      setAudioCheckStatus("failed", "No active tab.", false);
      return;
    }

    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch {
      if (token !== audioCheckToken || popupClosing) return;
      pendingAudioCheckRequestId = null;
      setAudioCheckStatus("failed", audioCheckMessage("capture_unavailable"), false);
      return;
    }
    if (token !== audioCheckToken || popupClosing) return;
    setAudioCheckStatus("running", "Checking tab audio...");
    const response = await sendToBackground({
      type: "AUDIO_CHECK_START",
      payload: { requestId, tabId: tab.id, streamId },
    });
    if (token !== audioCheckToken || popupClosing) {
      sendToBackground({
        type: "AUDIO_CHECK_STOP",
        payload: { requestId, reason: "stale_popup_result" },
      });
      return;
    }
    pendingAudioCheckRequestId = null;
    if (response?.ok && response.requestId === requestId && response.result) {
      renderAudioCheckResult(response.result);
      return;
    }
    if (response?.requestId && response.requestId !== requestId) {
      sendToBackground({
        type: "AUDIO_CHECK_STOP",
        payload: { requestId, reason: "stale_popup_result" },
      });
    }
    setAudioCheckStatus("failed", audioCheckMessage(response?.error), false);
  }

  async function stopAudioCheck(reason) {
    const requestId = audioCheckRequestId;
    audioCheckToken += 1;
    pendingAudioCheckRequestId = null;
    if (!requestId) {
      setAudioCheckStatus("cancelled", audioCheckMessage("audio_check_cancelled"));
      return;
    }
    setAudioCheckStatus("stopping", "Stopping tab audio check...");
    const response = await sendToBackground({
      type: "AUDIO_CHECK_STOP",
      payload: { requestId, reason: reason || "user_cancelled" },
    });
    if (popupClosing) return;
    if (response?.ok) {
      setAudioCheckStatus("cancelled", audioCheckMessage("audio_check_cancelled"));
    } else {
      setAudioCheckStatus("failed", audioCheckMessage(response?.error), false);
    }
  }

  async function refreshAudioCheck() {
    const state = await sendToBackground({ type: "AUDIO_CHECK_GET_STATE" });
    if (!state || popupClosing) return;
    if (pendingAudioCheckRequestId && state.requestId !== pendingAudioCheckRequestId) return;
    audioCheckRequestId = state.requestId || audioCheckRequestId;
    if (["starting", "running", "stopping"].includes(state.status)) {
      setAudioCheckStatus(
        state.status,
        state.status === "stopping" ? "Stopping tab audio check..." : "Checking tab audio...",
      );
    } else if (state.status === "complete" && state.result) {
      renderAudioCheckResult(state.result);
    } else if (state.status === "error") {
      setAudioCheckStatus("failed", audioCheckMessage(state.error), false);
    } else if (state.status === "cancelled") {
      setAudioCheckStatus("cancelled", audioCheckMessage("audio_check_cancelled"));
    }
  }

  function cancelAudioCheckOnClose() {
    if (popupClosing) return;
    popupClosing = true;
    audioCheckToken += 1;
    if (!["starting", "running", "stopping"].includes(audioCheckState) || !audioCheckRequestId) {
      return;
    }
    try {
      const pending = chrome.runtime.sendMessage({
        type: "AUDIO_CHECK_STOP",
        payload: { requestId: audioCheckRequestId, reason: "popup_closed" },
      });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      // Tab/track lifecycle and the fixed background timeout remain as cleanup fallbacks.
    }
  }

  async function postChat() {
    const tab = await activeTab();
    if (!tab) {
      setResult("No active tab.", false);
      return;
    }
    const text = messageEl.value.trim();
    if (!text) {
      setResult("Enter a message first.", false);
      return;
    }
    postButton.disabled = true;
    await ensureStatus(tab);
    const result = await sendToContent(tab.id, { type: "POST_CHAT", text });
    postButton.disabled = false;
    if (result && result.ok) {
      setResult(`Posted to chat (via ${result.method}).`, true);
    } else {
      const reason = result ? result.reason : "no_response";
      setResult(`Could not post: ${reason}.`, false);
    }
  }

  // --- Settings ---

  function loadSettings() {
    if (settingsLoadPromise) return settingsLoadPromise;
    settingsLoadPromise = new Promise((resolve) => {
      chrome.storage.local.get(["engine", "deepgramKey", "assemblyaiKey", "openaiKey"], (data) => {
        engineEl.value = data.engine || "deepgram";
        deepgramKeyEl.value = data.deepgramKey || "";
        assemblyKeyEl.value = data.assemblyaiKey || "";
        openaiKeyEl.value = data.openaiKey || "";
        settingsLoaded = true;
        resolve();
      });
    });
    return settingsLoadPromise;
  }

  function saveSettings() {
    chrome.storage.local.set(
      {
        engine: engineEl.value,
        deepgramKey: deepgramKeyEl.value.trim(),
        assemblyaiKey: assemblyKeyEl.value.trim(),
        openaiKey: openaiKeyEl.value.trim(),
      },
      () => {
        settingsResultEl.textContent = "Saved.";
        settingsResultEl.className = "result result--ok";
      },
    );
  }

  function getSettings() {
    const currentFields = () => ({
      engine: engineEl.value,
      deepgramKey: deepgramKeyEl.value.trim(),
      assemblyaiKey: assemblyKeyEl.value.trim(),
      openaiKey: openaiKeyEl.value.trim(),
    });
    if (settingsLoaded) return Promise.resolve(currentFields());
    if (settingsLoadPromise) return settingsLoadPromise.then(currentFields);
    return new Promise((resolve) => {
      chrome.storage.local.get(["engine", "deepgramKey", "assemblyaiKey", "openaiKey"], resolve);
    });
  }

  // --- Streaming STT ---

  function enginesFor(setting) {
    return self.UsefulNoteSttState.enginesFor(setting);
  }

  function setSttStatus(text, ok) {
    sttStatusEl.textContent = text;
    sttStatusEl.className = ok === false ? "result result--error" : "result";
  }

  let gridEngines = "";
  const sttBoxes = {};

  function buildSttGrid(engines) {
    sttGrid.className = engines.length > 1 ? "stt-grid stt-grid--compare" : "stt-grid";
    sttGrid.innerHTML = "";
    for (const key of Object.keys(sttBoxes)) {
      delete sttBoxes[key];
    }
    for (const engine of engines) {
      const col = document.createElement("div");
      const title = document.createElement("div");
      title.className = "stt-col-title";
      title.textContent = ENGINE_LABELS[engine] || engine;
      const box = document.createElement("div");
      box.className = "stt-box";
      col.appendChild(title);
      col.appendChild(box);
      sttGrid.appendChild(col);
      sttBoxes[engine] = box;
    }
    gridEngines = engines.join(",");
  }

  function renderSegment(engine, segment) {
    const label = ENGINE_LABELS[engine] || engine;
    const hasSpeaker = (value) =>
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && Boolean(value));
    const formatSeconds = (milliseconds) => {
      const seconds = milliseconds / 1000;
      return Number.isInteger(seconds)
        ? `${seconds}s`
        : `${seconds.toFixed(2).replace(/0+$/, "")}s`;
    };
    const contextLabel = (part) => {
      const participant = segment.participant || {};
      const context = [label];
      context.push(
        participant.status === "identified" && participant.name
          ? `participant ${participant.name}`
          : "participant unknown",
      );
      const partHasSpeaker = part && Object.hasOwn(part, "speaker");
      const speaker = partHasSpeaker
        ? hasSpeaker(part.speaker)
          ? part.speaker
          : null
        : hasSpeaker(participant.providerSpeakerId)
          ? participant.providerSpeakerId
          : hasSpeaker(segment.speaker)
            ? segment.speaker
            : null;
      if (speaker !== null) context.push(`speaker ${speaker}`);
      else if (partHasSpeaker) context.push("speaker unknown");
      if (Array.isArray(part?.speakerSummary) && part.speakerSummary.length) {
        context.push(`speakers ${part.speakerSummary.join(", ")} (partial attribution)`);
      }
      const turnId = segment.providerTurnId ?? segment.turnOrder;
      if (typeof turnId === "number" || (typeof turnId === "string" && turnId)) {
        context.push(`turn ${turnId}`);
      }
      const providerTime =
        part && (Number.isFinite(part.startMs) || Number.isFinite(part.endMs))
          ? { startMs: part.startMs, endMs: part.endMs }
          : segment.providerTime;
      if (providerTime && Number.isFinite(providerTime.startMs)) {
        const timing = Number.isFinite(providerTime.endMs)
          ? `${formatSeconds(providerTime.startMs)}–${formatSeconds(providerTime.endMs)}`
          : formatSeconds(providerTime.startMs);
        context.push(timing);
      } else if (providerTime && Number.isFinite(providerTime.endMs)) {
        context.push(`through ${formatSeconds(providerTime.endMs)}`);
      }
      return `[${context.join(" · ")}]`;
    };
    if (Array.isArray(segment.speakerSegments) && segment.speakerSegments.length) {
      const completeText = String(segment.text || "")
        .replace(/\s+/g, " ")
        .trim();
      const attributedText = segment.speakerSegments
        .map((part) => part.text || "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (completeText !== attributedText) {
        const speakerSummary = [
          ...new Set(
            segment.speakerSegments
              .map((part) => part.speaker)
              .filter((speaker) => hasSpeaker(speaker)),
          ),
        ];
        return `${contextLabel({ speakerSummary })} ${segment.text || ""}`;
      }
      return segment.speakerSegments.map((part) => `${contextLabel(part)} ${part.text}`).join("\n");
    }
    return segment.text ? `${contextLabel(null)} ${segment.text}` : "";
  }

  function renderedFinalText(engine, entry) {
    if (Array.isArray(entry.segments) && entry.segments.length) {
      const text = entry.segments.map((segment) => renderSegment(engine, segment)).join("\n");
      return entry.truncated ? `[Earlier transcript omitted]\n${text}` : text;
    }
    return entry.finalText || "";
  }

  function renderSttTranscripts(engines, transcripts) {
    // Rebuild the grid structure only when the engine set changes (avoids flicker).
    if (gridEngines !== engines.join(",")) {
      buildSttGrid(engines);
    }
    for (const engine of engines) {
      const box = sttBoxes[engine];
      if (!box) {
        continue;
      }
      const entry = (transcripts && transcripts[engine]) || { finalText: "", partial: "" };
      const finalText = renderedFinalText(engine, entry);
      box.textContent = finalText;
      if (entry.partial) {
        const span = document.createElement("span");
        span.className = "stt-partial";
        const partial = renderSegment(engine, {
          text: entry.partial,
          ...(entry.partialMetadata || {}),
        });
        const truncation = entry.partialTruncated ? "[Earlier interim text omitted]\n" : "";
        span.textContent = (finalText ? "\n" : "") + truncation + partial;
        box.appendChild(span);
      }
      box.scrollTop = box.scrollHeight;
    }
  }

  function clearSttGrid() {
    sttGrid.innerHTML = "";
    gridEngines = "";
  }

  function renderActionState(action) {
    clearSttGrid();
    const box = document.createElement("div");
    box.className = "stt-box";
    const communications = Array.isArray(action?.communications)
      ? action.communications.slice(-12)
      : [];
    const messages = communications
      .filter((entry) => entry?.status === "delivered" && typeof entry.text === "string")
      .map((entry) => entry.text);
    box.textContent = messages.length ? messages.join("\n") : "Listening for a meeting request.";
    sttGrid.appendChild(box);
  }

  function newSessionId() {
    if (self.crypto && typeof self.crypto.randomUUID === "function") {
      return self.crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function setSttControl(status) {
    sttState = status;
    if (status === "starting" || status === "running") {
      sttToggle.textContent = "Stop";
    } else if (status === "stopping") {
      sttToggle.textContent = "Stopping…";
    } else {
      sttToggle.textContent = "Start";
    }
    updateSttControlAvailability();
    updateAudioCheckAvailability();
  }

  function updateSttControlAvailability() {
    const canStop = sttState === "starting" || sttState === "running";
    sttToggle.disabled = sttState === "stopping" || (!canStop && !meetingActive);
  }

  async function startStt() {
    const startToken = ++localStartToken;
    const sessionId = newSessionId();
    activeSessionId = sessionId;
    pendingStartSessionId = sessionId;
    setSttControl("starting");
    setSttStatus("Starting…");
    const settings = await getSettings();
    if (startToken !== localStartToken) return;
    const actionRoute = ACTION_ROUTE_VALUES.has(settings.engine) ? settings.engine : null;
    const engines = actionRoute ? [] : enginesFor(settings.engine);
    const configuredKeys = {
      deepgram: settings.deepgramKey,
      assemblyai: settings.assemblyaiKey,
      openai: settings.openaiKey,
    };
    const keys = Object.fromEntries(engines.map((engine) => [engine, configuredKeys[engine]]));
    const missing = actionRoute ? [] : engines.filter((e) => !keys[e]);
    if (missing.length) {
      pendingStartSessionId = null;
      setSttControl("error");
      setSttStatus(`Missing API key for: ${missing.join(", ")}. Add it in Settings.`, false);
      return;
    }
    const tab = await activeTab();
    if (startToken !== localStartToken) return;
    if (!isMeetTab(tab)) {
      pendingStartSessionId = null;
      setSttControl("error");
      setSttStatus("Open a Google Meet tab first.", false);
      return;
    }
    const meeting = await ensureStatus(tab);
    if (startToken !== localStartToken) return;
    if (!meeting || !meeting.active || !meeting.meetingCode) {
      pendingStartSessionId = null;
      setSttControl("error");
      setSttStatus("Join the Google Meet before starting transcription.", false);
      return;
    }
    if (actionRoute) {
      const res = await sendToContent(tab.id, {
        type: "ACTION_START_CONFIGURED",
        payload: { sessionId, engineSetting: actionRoute },
      });
      if (startToken !== localStartToken) return;
      pendingStartSessionId = null;
      if (res?.ok) {
        setSttControl("running");
        setSttStatus(`UsefulNote is listening with ${ENGINE_LABELS[actionRoute]}.`);
      } else {
        setSttControl("error");
        setSttStatus(`Could not start: ${res ? res.error : "no response"}`, false);
      }
      return;
    }
    // Obtain the tab-audio stream id here, in the popup's user-gesture context
    // (getMediaStreamId must be called after the extension is invoked).
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (e) {
      if (startToken !== localStartToken) return;
      pendingStartSessionId = null;
      setSttControl("error");
      setSttStatus(`Could not capture tab audio: ${e}`, false);
      return;
    }
    if (startToken !== localStartToken) return;
    const res = await sendToBackground({
      type: "STT_START",
      payload: {
        sessionId,
        tabId: tab.id,
        meetingCode: meeting.meetingCode,
        streamId,
        engines,
        keys,
      },
    });
    if (startToken !== localStartToken) return;
    pendingStartSessionId = null;
    if (res && res.ok) {
      setSttControl("running");
      setSttStatus(`Transcribing with ${engines.map((e) => ENGINE_LABELS[e]).join(" + ")}…`);
    } else {
      setSttControl("error");
      setSttStatus(`Could not start: ${res ? res.error : "no response"}`, false);
    }
  }

  async function stopStt() {
    localStartToken++;
    pendingStartSessionId = null;
    const sessionId = activeSessionId;
    setSttControl("stopping");
    if (!sessionId) {
      setSttControl("stopped");
      setSttStatus("Stopped.");
      return;
    }
    const response = await sendToBackground({
      type: "STT_STOP",
      payload: { sessionId, reason: "user_stopped" },
    });
    if (response && response.ok) {
      setSttControl(response.session?.status || "stopped");
      setSttStatus("Stopped.");
      if (response.session?.mode === "action") {
        renderActionState(response.session.action);
      } else if (response.session?.engines?.length) {
        renderSttTranscripts(response.session.engines, response.session.transcripts);
      }
    } else if (response?.session?.status === "stopping") {
      setSttControl("stopping");
      setSttStatus("Stopping capture and releasing resources…");
    } else if (response?.session?.status === "error") {
      setSttControl("error");
      if (response.session.mode === "action") renderActionState(response.session.action);
      setSttStatus(
        response.session.mode === "action"
          ? "UsefulNote could not finish this request. Its messages so far are kept below."
          : "Transcription stopped with an error.",
        false,
      );
    } else {
      setSttControl("error");
      setSttStatus(`Could not stop: ${response ? response.error : "no response"}`, false);
    }
  }

  async function refreshStt() {
    const state = await sendToBackground({ type: "STT_GET_STATE" });
    if (!state) {
      return;
    }
    // A poll can still see the previous completed session while the popup is
    // obtaining a new one-shot tab stream id. Do not let that stale snapshot
    // cancel the local start gesture.
    if (pendingStartSessionId && state.sessionId !== pendingStartSessionId) {
      return;
    }
    activeSessionId = state.sessionId || activeSessionId;
    setSttControl(state.status || (state.running ? "running" : "stopped"));
    if (state.mode === "action") {
      renderActionState(state.action);
    } else if (state.engines && state.engines.length) {
      renderSttTranscripts(state.engines, state.transcripts);
    } else {
      clearSttGrid();
    }
    if (state.status === "running") {
      setSttStatus(
        state.mode === "action"
          ? `UsefulNote is listening with ${ENGINE_LABELS[state.action?.routeId] || state.action?.routeId || "the local action runner"}.`
          : `Transcribing with ${state.engines.map((e) => ENGINE_LABELS[e] || e).join(" + ")}…`,
      );
    } else if (state.status === "starting") {
      setSttStatus(state.mode === "action" ? "Connecting to the action runner…" : "Starting…");
    } else if (state.status === "stopping") {
      setSttStatus(state.mode === "action" ? "Finishing the current request…" : "Stopping…");
    } else if (state.status === "error") {
      setSttStatus(
        state.mode === "action"
          ? `UsefulNote stopped: ${state.error || "unknown error"}`
          : `Transcription stopped: ${state.error || "unknown error"}`,
        false,
      );
    } else if (state.sessionId) {
      setSttStatus(
        state.mode === "action"
          ? "Stopped. Latest action result retained."
          : "Stopped. Latest transcript retained.",
      );
    }
  }

  // --- Wire up ---

  postButton.addEventListener("click", postChat);
  saveSettingsBtn.addEventListener("click", saveSettings);
  settingsPanelEl.addEventListener("toggle", () => {
    if (settingsPanelEl.open) loadSettings();
  });
  sttToggle.addEventListener("click", () => {
    if (sttState === "starting" || sttState === "running") stopStt();
    else if (sttState !== "stopping") startStt();
  });
  audioCheckButton.addEventListener("click", () => {
    if (["starting", "running"].includes(audioCheckState)) stopAudioCheck("user_cancelled");
    else if (audioCheckState !== "stopping") startAudioCheck();
  });

  refreshStatus();
  refreshStt();
  refreshAudioCheck();

  const pollTimer = setInterval(() => {
    refreshStatus();
    refreshStt();
    refreshAudioCheck();
  }, 1500);
  window.addEventListener("unload", () => {
    clearInterval(pollTimer);
    cancelAudioCheckOnClose();
  });
})();
