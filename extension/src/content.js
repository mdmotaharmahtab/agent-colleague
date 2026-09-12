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
  let audioCheckText = null;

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
      return;
    }
    active = true;
    ensureBadge();
    startCaptionObserver();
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
    stopCaptionObserver();
    removeBadge();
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
      Meet.postChatMessage(document, Meet.withAgentPrefix(message.text)).then(sendResponse);
      return true;
    }
    if (message.type === "AUDIO_CHECK_STATUS") {
      sendResponse({ ok: updateAudioCheckStatus(message.payload) });
      return false;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(handleMessage);
  addEventListener("pagehide", () => deactivate("page_hidden"), { once: true });

  syncPresence();
  // Meet is a single-page app; re-check as the user navigates in/out of meetings.
  setInterval(syncPresence, TICK_MS);
})();
