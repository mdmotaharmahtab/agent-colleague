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
  const captionsEl = document.getElementById("captions");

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

  const CAPTIONS_PLACEHOLDER = "Turn on captions in Meet to see them here.";

  function renderCaptions(captions) {
    captionsEl.textContent =
      captions && captions.length ? captions.join("\n") : CAPTIONS_PLACEHOLDER;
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
  async function ensureStatus(tabId) {
    let status = await sendToContent(tabId, { type: "GET_STATUS" });
    if (status) {
      return status;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["src/meet.js", "src/content.js"],
      });
    } catch {
      return null;
    }
    await sleep(150);
    return sendToContent(tabId, { type: "GET_STATUS" });
  }

  async function refreshStatus() {
    const tab = await activeTab();
    if (!tab) {
      setStatus(false);
      return;
    }
    const status = await ensureStatus(tab.id);
    if (!status) {
      setStatus(false);
      return;
    }
    setStatus(status.active, status.meetingCode);
    renderCaptions(status.captions);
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
    await ensureStatus(tab.id);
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
})();
