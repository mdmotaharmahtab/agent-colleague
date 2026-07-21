/**
 * Background service worker: orchestrates streaming STT.
 *
 * The popup obtains the tab-audio stream id (it has the user gesture) and asks
 * us to start. We hand the stream id to an offscreen document (service workers
 * can't use getUserMedia/AudioContext); it runs the STT clients and forwards
 * transcripts here. Live-running state is mirrored to chrome.storage.session so
 * the popup still reflects it if the service worker is evicted mid-meeting.
 */

importScripts("stt/state.js");
const SttState = self.UsefulNoteSttState;

const OFFSCREEN_URL = "src/offscreen.html";

// In-memory transcripts (repopulated as events arrive after any SW restart).
let transcripts = {};
let lastError = null;
let offscreenReady = null;

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) {
    return;
  }
  // Serialize creation to avoid the "single offscreen document" race.
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA"],
        justification: "Capture meeting tab audio for live transcription.",
      })
      .finally(() => {
        offscreenReady = null;
      });
  }
  await offscreenReady;
}

async function closeOffscreen() {
  if (await hasOffscreen()) {
    await chrome.offscreen.closeDocument();
  }
}

async function readSession() {
  const data = await chrome.storage.session.get(["stt"]);
  return data.stt || { running: false, engines: [] };
}

async function writeSession(running, engines) {
  await chrome.storage.session.set({ stt: { running, engines: engines || [] } });
}

async function startStt({ streamId, engines, keys }) {
  const session = await readSession();
  if (session.running) {
    return { ok: true, already: true };
  }
  lastError = null;
  transcripts = SttState.emptyTranscripts(engines);
  await ensureOffscreen();
  await writeSession(true, engines);
  chrome.runtime
    .sendMessage({ target: "offscreen", type: "START", streamId, engines, keys })
    .catch(() => {});
  return { ok: true };
}

async function stopStt() {
  chrome.runtime.sendMessage({ target: "offscreen", type: "STOP" }).catch(() => {});
  await writeSession(false, []);
  await closeOffscreen();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  if (message.type === "STT_START") {
    startStt(message.payload)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (message.type === "STT_STOP") {
    stopStt()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (message.type === "STT_GET_STATE") {
    readSession()
      .then((session) =>
        sendResponse({
          running: session.running,
          engines: session.engines,
          transcripts,
          lastError,
        }),
      )
      .catch(() => sendResponse({ running: false, engines: [], transcripts, lastError }));
    return true;
  }
  // Forwarded from the offscreen document.
  if (message.type === "STT_TRANSCRIPT") {
    SttState.applyTranscript(transcripts, message.payload);
    return false;
  }
  if (message.type === "STT_ERROR") {
    lastError = message.error;
    return false;
  }
  return false;
});
