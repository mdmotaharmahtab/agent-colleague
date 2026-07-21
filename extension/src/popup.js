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

  const ENGINE_LABELS = { deepgram: "Deepgram", assemblyai: "AssemblyAI" };
  const TRANSCRIPT_PLACEHOLDER = "Turn on captions in Meet to build the transcript.";

  const statusEl = document.getElementById("status");
  const postButton = document.getElementById("post");
  const messageEl = document.getElementById("message");
  const resultEl = document.getElementById("result");
  const transcriptEl = document.getElementById("transcript");

  const engineEl = document.getElementById("engine");
  const deepgramKeyEl = document.getElementById("deepgram-key");
  const assemblyKeyEl = document.getElementById("assemblyai-key");
  const saveSettingsBtn = document.getElementById("save-settings");
  const settingsResultEl = document.getElementById("settings-result");

  const sttToggle = document.getElementById("stt-toggle");
  const sttStatusEl = document.getElementById("stt-status");
  const sttGrid = document.getElementById("stt-transcripts");

  let sttRunning = false;

  // --- Chat status / posting (content-script side) ---

  function setStatus(active, meetingCode) {
    if (active) {
      statusEl.textContent = meetingCode ? `In meeting ${meetingCode}` : "In meeting";
      statusEl.className = "status status--active";
      postButton.disabled = false;
    } else {
      statusEl.textContent = "Not in a meeting";
      statusEl.className = "status status--idle";
      postButton.disabled = true;
    }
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
        files: ["src/meet.js", "src/transcript.js", "src/content.js"],
      });
    } catch {
      return null;
    }
    await sleep(150);
    return sendToContent(tab.id, { type: "GET_STATUS" });
  }

  async function refreshStatus() {
    const tab = await activeTab();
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
    chrome.storage.local.get(["engine", "deepgramKey", "assemblyaiKey"], (data) => {
      engineEl.value = data.engine || "deepgram";
      deepgramKeyEl.value = data.deepgramKey || "";
      assemblyKeyEl.value = data.assemblyaiKey || "";
    });
  }

  function saveSettings() {
    chrome.storage.local.set(
      {
        engine: engineEl.value,
        deepgramKey: deepgramKeyEl.value.trim(),
        assemblyaiKey: assemblyKeyEl.value.trim(),
      },
      () => {
        settingsResultEl.textContent = "Saved.";
        settingsResultEl.className = "result result--ok";
      },
    );
  }

  function getSettings() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["engine", "deepgramKey", "assemblyaiKey"], resolve);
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
      box.textContent = entry.finalText || "";
      if (entry.partial) {
        const span = document.createElement("span");
        span.className = "stt-partial";
        span.textContent = (entry.finalText ? "\n" : "") + entry.partial;
        box.appendChild(span);
      }
      box.scrollTop = box.scrollHeight;
    }
  }

  function clearSttGrid() {
    sttGrid.innerHTML = "";
    gridEngines = "";
  }

  async function startStt() {
    const settings = await getSettings();
    const engines = enginesFor(settings.engine);
    const keys = { deepgram: settings.deepgramKey, assemblyai: settings.assemblyaiKey };
    const missing = engines.filter((e) => !keys[e]);
    if (missing.length) {
      setSttStatus(`Missing API key for: ${missing.join(", ")}. Add it in Settings.`, false);
      return;
    }
    const tab = await activeTab();
    if (!isMeetTab(tab)) {
      setSttStatus("Open a Google Meet tab first.", false);
      return;
    }
    setSttStatus("Starting…");
    // Obtain the tab-audio stream id here, in the popup's user-gesture context
    // (getMediaStreamId must be called after the extension is invoked).
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (e) {
      setSttStatus(`Could not capture tab audio: ${e}`, false);
      return;
    }
    const res = await sendToBackground({
      type: "STT_START",
      payload: { streamId, engines, keys },
    });
    if (res && res.ok) {
      sttRunning = true;
      sttToggle.textContent = "Stop";
      setSttStatus(`Transcribing with ${engines.map((e) => ENGINE_LABELS[e]).join(" + ")}…`);
    } else {
      setSttStatus(`Could not start: ${res ? res.error : "no response"}`, false);
    }
  }

  async function stopStt() {
    await sendToBackground({ type: "STT_STOP" });
    sttRunning = false;
    sttToggle.textContent = "Start";
    setSttStatus("Stopped.");
  }

  async function refreshStt() {
    const state = await sendToBackground({ type: "STT_GET_STATE" });
    if (!state) {
      return;
    }
    sttRunning = state.running;
    sttToggle.textContent = state.running ? "Stop" : "Start";
    if (state.running && state.engines && state.engines.length) {
      renderSttTranscripts(state.engines, state.transcripts);
      if (state.lastError) {
        setSttStatus(`Warning: ${state.lastError}`, false);
      }
    } else {
      clearSttGrid();
    }
  }

  // --- Wire up ---

  postButton.addEventListener("click", postChat);
  saveSettingsBtn.addEventListener("click", saveSettings);
  sttToggle.addEventListener("click", () => (sttRunning ? stopStt() : startStt()));

  loadSettings();
  refreshStatus();
  refreshStt();

  const pollTimer = setInterval(() => {
    refreshStatus();
    refreshStt();
  }, 1500);
  window.addEventListener("unload", () => clearInterval(pollTimer));
})();
