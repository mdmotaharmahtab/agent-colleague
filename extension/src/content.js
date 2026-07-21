/**
 * Content script injected into Google Meet pages.
 *
 * Step 1 responsibilities:
 *  - detect that we are inside a meeting,
 *  - show a small "active" presence badge,
 *  - observe live captions into a buffer,
 *  - answer popup requests for status and post messages to chat.
 *
 * Uses helpers from meet.js (loaded first, exposed as self.UsefulNoteMeet).
 */
(function () {
  "use strict";

  // Guard against double-injection (manifest auto-inject + popup on-demand inject).
  if (self.__usefulNoteContentLoaded) {
    return;
  }
  self.__usefulNoteContentLoaded = true;

  const Meet = self.UsefulNoteMeet;
  const BADGE_ID = "usefulnote-badge";
  const MAX_CAPTION_LINES = 50;
  const TICK_MS = 2000;

  let captionObserver = null;
  let captionBuffer = [];
  let active = false;

  function currentMeetingCode() {
    return Meet.getMeetingCode(location.href);
  }

  function ensureBadge() {
    if (document.getElementById(BADGE_ID) || !document.body) {
      return;
    }
    const badge = document.createElement("div");
    badge.id = BADGE_ID;
    badge.textContent = "UsefulNote active";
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

  function removeBadge() {
    const badge = document.getElementById(BADGE_ID);
    if (badge) {
      badge.remove();
    }
  }

  function startCaptionObserver() {
    if (captionObserver || !document.body) {
      return;
    }
    captionObserver = new MutationObserver(() => {
      const captions = Meet.extractCaptions(document);
      if (captions.length) {
        captionBuffer = captions.slice(-MAX_CAPTION_LINES);
      }
    });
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
  }

  function activate() {
    if (active) {
      return;
    }
    active = true;
    ensureBadge();
    startCaptionObserver();
    console.info("[UsefulNote] active in meeting", currentMeetingCode());
  }

  function deactivate() {
    if (!active) {
      return;
    }
    active = false;
    stopCaptionObserver();
    removeBadge();
    captionBuffer = [];
    console.info("[UsefulNote] left meeting");
  }

  function syncPresence() {
    if (currentMeetingCode()) {
      activate();
    } else {
      deactivate();
    }
  }

  function handleMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== "string") {
      return false;
    }
    if (message.type === "GET_STATUS") {
      const code = currentMeetingCode();
      sendResponse({
        active: Boolean(code),
        meetingCode: code,
        captions: captionBuffer,
      });
      return false;
    }
    if (message.type === "POST_CHAT") {
      // postChatMessage is async (it may wait for the chat panel to open), so
      // keep the message channel open by returning true.
      Meet.postChatMessage(document, message.text).then(sendResponse);
      return true;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(handleMessage);

  syncPresence();
  // Meet is a single-page app; re-check as the user navigates in/out of meetings.
  setInterval(syncPresence, TICK_MS);
})();
