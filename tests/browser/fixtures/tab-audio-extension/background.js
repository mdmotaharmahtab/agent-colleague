/* global chrome */

const OFFSCREEN_URL = "offscreen.html";

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Measure a known tone delivered by the real tabCapture API.",
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "START_AUDIO_PROBE") return false;
  (async () => {
    await ensureOffscreen();
    return chrome.runtime.sendMessage({
      target: "audio-probe-offscreen",
      type: "CAPTURE_AND_MEASURE",
      streamId: message.streamId,
    });
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});
