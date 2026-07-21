/**
 * AssemblyAI v3 streaming STT adapter.
 *
 * Browsers can't set the Authorization header on a WebSocket, so we mint a
 * short-lived temporary token via REST (fetch CAN set headers) and pass it as a
 * query param. Audio is sent as PCM16 binary frames; results arrive as JSON
 * "Turn" messages with end_of_turn marking finalized utterances.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteAssemblyAI = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const NAME = "assemblyai";

  function buildStreamUrl(token, options) {
    const opts = options || {};
    const params = new URLSearchParams({
      sample_rate: String(opts.sampleRate || 16000),
      format_turns: "true",
      token,
    });
    return `wss://streaming.assemblyai.com/v3/ws?${params.toString()}`;
  }

  /**
   * Fetch a temporary streaming token using the account API key. Runs from the
   * extension (fetch can set headers); keeps the key out of the WS URL.
   * @param {string} apiKey
   * @param {number} [expiresInSeconds=300]
   * @returns {Promise<string>}
   */
  async function fetchTempToken(apiKey, expiresInSeconds) {
    const expires = expiresInSeconds || 300;
    const res = await fetch(
      `https://streaming.assemblyai.com/v3/token?expires_in_seconds=${expires}`,
      { headers: { Authorization: apiKey } },
    );
    if (!res.ok) {
      throw new Error(`AssemblyAI token request failed: ${res.status}`);
    }
    const data = await res.json();
    if (!data.token) {
      throw new Error("AssemblyAI token response missing token");
    }
    return data.token;
  }

  /**
   * Normalize an AssemblyAI message into { text, isFinal, turnOrder } or null.
   * @param {object} data parsed JSON message
   */
  function parseMessage(data) {
    if (!data || data.type !== "Turn") {
      return null;
    }
    const text = data.transcript || "";
    if (!text) {
      return null;
    }
    return {
      text,
      isFinal: Boolean(data.end_of_turn),
      turnOrder: typeof data.turn_order === "number" ? data.turn_order : null,
    };
  }

  /**
   * Open a live AssemblyAI connection (mints a temp token first).
   * @param {{apiKey: string, sampleRate?: number, onTranscript: Function, onError?: Function, onOpen?: Function, onClose?: Function}} config
   */
  async function createClient(config) {
    const token = await fetchTempToken(config.apiKey);
    const url = buildStreamUrl(token, config);
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";

    ws.addEventListener("open", () => config.onOpen && config.onOpen());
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
    ws.addEventListener("close", () => config.onClose && config.onClose());

    return {
      name: NAME,
      sendAudio(pcmBuffer) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(pcmBuffer);
        }
      },
      close() {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "Terminate" }));
        }
        ws.close();
      },
    };
  }

  return { NAME, buildStreamUrl, fetchTempToken, parseMessage, createClient };
});
