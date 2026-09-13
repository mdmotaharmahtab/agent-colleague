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
  const MODEL = "nova-3";

  function secondsToMs(value) {
    return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 1000) : null;
  }

  function buildStreamUrl(options) {
    const opts = options || {};
    const params = new URLSearchParams({
      model: opts.model || MODEL,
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

  function speakerSegments(words) {
    const segments = [];
    for (const word of words || []) {
      const text = word.punctuated_word || word.word || "";
      if (!text) continue;
      const speaker =
        typeof word.speaker === "number" && Number.isFinite(word.speaker) ? word.speaker : null;
      const startMs = secondsToMs(word.start);
      const endMs = secondsToMs(word.end);
      const last = segments[segments.length - 1];
      if (last && last.speaker === speaker) {
        last.text += ` ${text}`;
        if (last.startMs === undefined && startMs !== null) last.startMs = startMs;
        if (endMs !== null) last.endMs = endMs;
      } else {
        segments.push({
          speaker,
          text,
          ...(startMs !== null ? { startMs } : {}),
          ...(endMs !== null ? { endMs } : {}),
        });
      }
    }
    return segments;
  }

  function providerTime(data, words) {
    let startMs = secondsToMs(data.start);
    const durationMs = secondsToMs(data.duration);
    let endMs = startMs !== null && durationMs !== null ? startMs + durationMs : null;
    for (const word of words || []) {
      const wordStart = secondsToMs(word.start);
      const wordEnd = secondsToMs(word.end);
      if (startMs === null && wordStart !== null) startMs = wordStart;
      if (wordEnd !== null) endMs = endMs === null ? wordEnd : Math.max(endMs, wordEnd);
    }
    return startMs === null && endMs === null ? null : { startMs, endMs };
  }

  /** Normalize a Deepgram Results message while retaining speaker changes. */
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
    const words = Array.isArray(alt.words) ? alt.words : [];
    const segments = speakerSegments(words);
    const speaker = segments.length === 1 ? segments[0].speaker : null;
    const timing = providerTime(data, words);
    const requestId =
      data.metadata && typeof data.metadata.request_id === "string"
        ? data.metadata.request_id
        : null;
    const channel = Array.isArray(data.channel_index)
      ? data.channel_index.join(":")
      : Number.isInteger(data.channel_index)
        ? String(data.channel_index)
        : "0";
    const eventKey =
      timing && timing.startMs !== null ? `channel:${channel}:start:${timing.startMs}` : null;
    return {
      text,
      isFinal: Boolean(data.is_final),
      speaker,
      speakerSegments: segments,
      providerSessionId: requestId,
      providerEventKey: eventKey,
      providerTime: timing,
    };
  }

  /**
   * Open a live Deepgram connection.
   * @param {{apiKey: string, sampleRate?: number, onTranscript: Function, onError?: Function, onOpen?: Function, onClose?: Function}} config
   */
  function createClient(config) {
    return new Promise((resolve, reject) => {
      const url = buildStreamUrl(config);
      const ws = new WebSocket(url, ["token", config.apiKey]);
      ws.binaryType = "arraybuffer";
      let opened = false;
      let settled = false;
      let keepAlive = null;
      let closePromise = null;
      let finishClose = null;

      const rejectBeforeReady = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const abortBeforeReady = () => {
        if (!opened) {
          rejectBeforeReady(new Error("Deepgram start cancelled"));
          ws.close();
        }
      };
      if (config.signal) {
        if (config.signal.aborted) {
          abortBeforeReady();
          return;
        }
        config.signal.addEventListener("abort", abortBeforeReady, { once: true });
      }

      function waitForClose(timeoutMs) {
        if (ws.readyState === WebSocket.CLOSED) {
          return Promise.resolve({ timedOut: false });
        }
        if (closePromise) return closePromise;
        closePromise = new Promise((resolveClose) => {
          let timer = null;
          finishClose = (result) => {
            if (timer !== null) clearTimeout(timer);
            resolveClose(result);
            finishClose = null;
          };
          timer = setTimeout(
            () => {
              if (ws.readyState !== WebSocket.CLOSED) ws.close();
              if (finishClose) finishClose({ timedOut: true });
            },
            Math.max(0, timeoutMs),
          );
        });
        return closePromise;
      }

      const client = {
        name: NAME,
        model: MODEL,
        speakerLabels: true,
        audioTransport: "websocket-pcm16-binary",
        pcmSampleRate: config.sampleRate || 16000,
        sendAudio(pcmBuffer) {
          if (ws.readyState === WebSocket.OPEN) ws.send(pcmBuffer);
        },
        close(options) {
          const timeoutMs = options?.timeoutMs ?? 1500;
          if (keepAlive) {
            clearInterval(keepAlive);
            keepAlive = null;
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          } else if (ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
          return waitForClose(timeoutMs);
        },
        abort() {
          if (keepAlive) {
            clearInterval(keepAlive);
            keepAlive = null;
          }
          if (ws.readyState !== WebSocket.CLOSED) ws.close();
        },
      };

      ws.addEventListener("open", () => {
        if (config.signal) config.signal.removeEventListener("abort", abortBeforeReady);
        if (config.signal?.aborted) {
          rejectBeforeReady(new Error("Deepgram start cancelled"));
          ws.close();
          return;
        }
        opened = true;
        keepAlive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "KeepAlive" }));
          }
        }, 8000);
        if (config.onOpen) config.onOpen();
        if (!settled) {
          settled = true;
          resolve(client);
        }
      });
      ws.addEventListener("message", (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        const parsed = parseMessage(data);
        if (parsed) config.onTranscript({ provider: NAME, ...parsed });
      });
      ws.addEventListener("error", () => {
        const error = new Error("Deepgram WebSocket error");
        if (config.onError) config.onError(error);
        if (!opened) rejectBeforeReady(error);
      });
      ws.addEventListener("close", (event) => {
        if (keepAlive) clearInterval(keepAlive);
        if (config.signal) config.signal.removeEventListener("abort", abortBeforeReady);
        if (!opened) {
          rejectBeforeReady(new Error(`Deepgram closed before ready (${event.code || 0})`));
        }
        if (finishClose) finishClose({ timedOut: false, code: event.code || 0 });
        if (config.onClose) {
          config.onClose({ code: event.code || 0, reason: event.reason || "" });
        }
      });
    });
  }

  return { NAME, MODEL, buildStreamUrl, parseMessage, createClient };
});
