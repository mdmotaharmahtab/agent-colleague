/* global chrome, document */

const resultElement = document.querySelector("#result");

document.querySelector("#capture").addEventListener("click", async () => {
  resultElement.dataset.state = "running";
  resultElement.textContent = "Capturing…";
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId();
    const result = await chrome.runtime.sendMessage({ type: "START_AUDIO_PROBE", streamId });
    resultElement.dataset.state = result?.ok ? "complete" : "failed";
    resultElement.textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    resultElement.dataset.state = "failed";
    resultElement.textContent = String(error);
  }
});
