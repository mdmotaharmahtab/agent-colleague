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
  const TICK_MS = 2000;

  const merger = Transcript.createTranscriptMerger({ maxLines: 500 });
  const PROCESS_DEBOUNCE_MS = 300;
  let captionObserver = null;
  let processTimer = null;
  let active = false;
  let currentCode = null;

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
    merger.reset();
    console.info("[UsefulNote] left meeting");
  }

  function syncPresence() {
    const code = currentMeetingCode();
    if (code) {
      if (!active) {
        activate();
      } else if (code !== currentCode) {
        // Switched to a different meeting (SPA navigation) — start fresh.
        merger.reset();
      }
      currentCode = code;
    } else {
      deactivate();
      currentCode = null;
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
        transcript: merger.lines(),
      });
      return false;
    }
    if (message.type === "POST_CHAT") {
      // postChatMessage is async (it may wait for the chat panel to open), so
      // keep the message channel open by returning true. Prefix marks the
      // message as coming from the assistant (identity model "A").
      Meet.postChatMessage(document, Meet.withAgentPrefix(message.text)).then(sendResponse);
      return true;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(handleMessage);

  syncPresence();
  // Meet is a single-page app; re-check as the user navigates in/out of meetings.
  setInterval(syncPresence, TICK_MS);
})();
