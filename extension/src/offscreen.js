/**
 * Offscreen document: captures the meeting tab's audio, downsamples it to
 * 16 kHz PCM16, and streams it to one or more STT providers. Transcripts are
 * forwarded to the background service worker.
 */
(function () {
  "use strict";

  const Audio = self.UsefulNoteAudio;
  const providers = {
    deepgram: self.UsefulNoteDeepgram,
    assemblyai: self.UsefulNoteAssemblyAI,
  };

  let audioContext = null;
  let sourceNode = null;
  let processor = null;
  let mediaStream = null;
  let clients = [];

  function forward(payload) {
    chrome.runtime.sendMessage({ type: "STT_TRANSCRIPT", payload });
  }

  function reportError(error) {
    chrome.runtime.sendMessage({ type: "STT_ERROR", error: String(error) });
  }

  async function start({ streamId, engines, keys }) {
    // Clean up any previous capture (e.g. a double-start) before starting.
    stop();

    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
    });

    // Force a 16 kHz context so the source is resampled for us (matches what
    // the STT providers expect) and resume in case it starts suspended.
    audioContext = new AudioContext({ sampleRate: 16000 });
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    // Keep the meeting audible to the user (tab capture otherwise mutes it).
    sourceNode.connect(audioContext.destination);

    // Build the STT clients for the selected engines.
    clients = [];
    for (const engine of engines) {
      const provider = providers[engine];
      const apiKey = keys[engine];
      if (!provider || !apiKey) {
        continue;
      }
      const config = {
        apiKey,
        sampleRate: Audio.TARGET_SAMPLE_RATE,
        onTranscript: forward,
        onError: reportError,
      };
      try {
        const client = await provider.createClient(config);
        clients.push(client);
      } catch (e) {
        reportError(`${engine}: ${e}`);
      }
    }

    // ScriptProcessor is deprecated but simplest for pulling raw PCM frames.
    processor = audioContext.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      const pcm = Audio.toPcm16(input, audioContext.sampleRate, Audio.TARGET_SAMPLE_RATE);
      for (const client of clients) {
        client.sendAudio(pcm);
      }
    };
    sourceNode.connect(processor);
    processor.connect(audioContext.destination);
  }

  function stop() {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    clients = [];
    if (processor) {
      processor.disconnect();
      processor.onaudioprocess = null;
      processor = null;
    }
    if (sourceNode) {
      sourceNode.disconnect();
      sourceNode = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (audioContext) {
      audioContext.close();
      audioContext = null;
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.target !== "offscreen") {
      return;
    }
    if (message.type === "START") {
      start(message).catch(reportError);
    } else if (message.type === "STOP") {
      stop();
    }
  });
})();
