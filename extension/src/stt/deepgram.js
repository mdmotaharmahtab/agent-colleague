/**
 * Deepgram streaming STT adapter (Nova-3).
 *
 * Browser auth uses the WebSocket subprotocol `["token", API_KEY]` because
 * browsers can't set the Authorization header on a WebSocket. Audio is sent as
 * linear16 (PCM16) binary frames; results arrive as JSON "Results" messages.
 *
 * The pure parts (URL building, message parsing) are unit-tested; createClient
 * wraps a live WebSocket.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteDeepgram = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const NAME = "deepgram";

  function buildStreamUrl(options) {
    const opts = options || {};
    const params = new URLSearchParams({
      model: opts.model || "nova-3",
      language: opts.language || "en",
      encoding: "linear16",
      sample_rate: String(opts.sampleRate || 16000),
      channels: "1",
      interim_results: "true",
      smart_format: "true",
      diarize_model: "latest",
    });
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  /**
   * Normalize a Deepgram message into { text, isFinal, speaker } or null.
   * @param {object} data parsed JSON message
   */
  function parseMessage(data) {
    if (!data || data.type !== "Results") {
      return null;
    }
    const alt =
      data.channel && Array.isArray(data.channel.alternatives)
        ? data.channel.alternatives[0]
        : null;
    const text = alt && alt.transcript ? alt.transcript : "";
    if (!text) {
      return null;
    }
    let speaker = null;
    if (alt.words && alt.words.length && typeof alt.words[0].speaker === "number") {
      speaker = alt.words[0].speaker;
    }
    return { text, isFinal: Boolean(data.is_final), speaker };
  }

  /**
   * Open a live Deepgram connection.
   * @param {{apiKey: string, sampleRate?: number, onTranscript: Function, onError?: Function, onOpen?: Function, onClose?: Function}} config
   */
  function createClient(config) {
    const url = buildStreamUrl(config);
    const ws = new WebSocket(url, ["token", config.apiKey]);
    ws.binaryType = "arraybuffer";
    let keepAlive = null;

    ws.addEventListener("open", () => {
      keepAlive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "KeepAlive" }));
        }
      }, 8000);
      if (config.onOpen) config.onOpen();
    });
    ws.addEventListener("message", (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = parseMessage(data);
      if (parsed) {
        config.onTranscript({ provider: NAME, ...parsed });
      }
    });
    ws.addEventListener("error", (e) => config.onError && config.onError(e));
    ws.addEventListener("close", () => {
      if (keepAlive) clearInterval(keepAlive);
      if (config.onClose) config.onClose();
    });

    return {
      name: NAME,
      sendAudio(pcmBuffer) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(pcmBuffer);
        }
      },
      close() {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "CloseStream" }));
        }
        ws.close();
      },
    };
  }

  return { NAME, buildStreamUrl, parseMessage, createClient };
});
