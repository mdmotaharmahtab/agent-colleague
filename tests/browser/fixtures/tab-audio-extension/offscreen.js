/* global AudioContext, chrome */

async function captureAndMeasure(streamId) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
  });
  const context = new AudioContext();
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  source.connect(context.destination);
  await context.resume();

  const samples = new Float32Array(analyser.fftSize);
  let sampleWindows = 0;
  let maxRms = 0;
  const startedAt = performance.now();
  while (performance.now() - startedAt < 1800) {
    analyser.getFloatTimeDomainData(samples);
    let sumSquares = 0;
    for (const sample of samples) sumSquares += sample * sample;
    maxRms = Math.max(maxRms, Math.sqrt(sumSquares / samples.length));
    sampleWindows += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const result = {
    ok: true,
    api: "chrome.tabCapture.getMediaStreamId + getUserMedia(chromeMediaSource=tab)",
    sampleWindows,
    maxRms,
    nonSilent: maxRms > 0.005,
    audioContextState: context.state,
    track: stream.getAudioTracks()[0]?.getSettings() || null,
  };
  stream.getTracks().forEach((track) => track.stop());
  source.disconnect();
  analyser.disconnect();
  await context.close();
  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "audio-probe-offscreen" || message?.type !== "CAPTURE_AND_MEASURE") {
    return false;
  }
  captureAndMeasure(message.streamId)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});
