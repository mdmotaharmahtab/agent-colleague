/**
 * Popup UI logic: talks to the content script in the active Meet tab to show
 * status/captions and to post a chat message.
 */
(function () {
  "use strict";

  const statusEl = document.getElementById("status");
  const postButton = document.getElementById("post");
  const messageEl = document.getElementById("message");
  const resultEl = document.getElementById("result");
  const transcriptEl = document.getElementById("transcript");
  const TRANSCRIPT_PLACEHOLDER = "Turn on captions in Meet to build the transcript.";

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

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Return the meeting status, injecting the content script first if it is not
   * present (Chrome does not auto-inject into tabs opened before the extension
   * loaded). Returns null if the tab is not a Meet page / injection fails.
   */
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
    // Only inject into Meet tabs (avoids failing executeScript on other pages).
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
    // Make sure the content script is present before messaging it.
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

  postButton.addEventListener("click", postChat);
  refreshStatus();
  // Keep the transcript/status live while the popup is open.
  const pollTimer = setInterval(refreshStatus, 1500);
  window.addEventListener("unload", () => clearInterval(pollTimer));
})();
