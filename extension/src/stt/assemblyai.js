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
  const MODEL = "universal-3-5-pro";
  const SPEAKER_LABELS = true;

  function optionalNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function speakerId(value) {
    return (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value)
      ? value
      : null;
  }

  function speakerSegments(words, fallbackSpeaker, fallbackText) {
    const segments = [];
    for (const word of words || []) {
      const speaker = speakerId(word.speaker_label ?? word.speaker ?? fallbackSpeaker);
      const text = word.text || word.word || "";
      if (!text) continue;
      const startMs = optionalNumber(word.start);
      const endMs = optionalNumber(word.end);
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
    if (!segments.length && fallbackSpeaker !== null && fallbackText) {
      segments.push({ speaker: fallbackSpeaker, text: fallbackText });
    }
    return segments;
  }

  function providerTime(data, words) {
    let startMs = optionalNumber(data.start);
    let endMs = optionalNumber(data.end);
    for (const word of words || []) {
      const wordStart = optionalNumber(word.start);
      const wordEnd = optionalNumber(word.end);
      if (startMs === null && wordStart !== null) startMs = wordStart;
      if (wordEnd !== null) endMs = endMs === null ? wordEnd : Math.max(endMs, wordEnd);
    }
    return startMs === null && endMs === null ? null : { startMs, endMs };
  }

  function buildStreamUrl(token, options) {
    const opts = options || {};
    const params = new URLSearchParams({
      sample_rate: String(opts.sampleRate || 16000),
      format_turns: "true",
      speech_model: MODEL,
      speaker_labels: String(SPEAKER_LABELS),
      token,
    });
    return `wss://streaming.assemblyai.com/v3/ws?${params.toString()}`;
  }

  function sanitizeProviderText(value, sensitiveValues) {
    let result = typeof value === "string" ? value : "";
    for (const sensitive of sensitiveValues || []) {
      if (typeof sensitive === "string" && sensitive) {
        result = result.split(sensitive).join("[REDACTED]");
      }
    }
    return result
      .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
      .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
      .slice(0, 1024);
  }

  function providerError(data, sensitiveValues) {
    if (!data || data.type !== "Error") return null;
    const rawCode = data.error_code ?? data.code;
    const code =
      (typeof rawCode === "number" && Number.isFinite(rawCode)) ||
      (typeof rawCode === "string" && rawCode)
        ? String(rawCode)
        : "assemblyai_provider_error";
    const rawDetail =
      typeof data.error === "string"
        ? data.error
        : typeof data.message === "string"
          ? data.message
          : "Provider returned an error";
    const detail = sanitizeProviderText(rawDetail, sensitiveValues) || "Provider returned an error";
    const error = new Error(`AssemblyAI provider error (${code}): ${detail}`);
    error.code = code;
    return error;
  }

  /**
   * Fetch a temporary streaming token using the account API key. Runs from the
   * extension (fetch can set headers); keeps the key out of the WS URL.
   * @param {string} apiKey
   * @param {number} [expiresInSeconds=300]
   * @returns {Promise<string>}
   */
  async function fetchTempToken(apiKey, expiresInSeconds, signal) {
    const expires = expiresInSeconds || 300;
    const res = await fetch(
      `https://streaming.assemblyai.com/v3/token?expires_in_seconds=${expires}`,
      { headers: { Authorization: apiKey }, ...(signal ? { signal } : {}) },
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
   * Normalize an AssemblyAI Turn while retaining provider turn, timing, and
   * speaker labels. Connection-level session IDs are added by createClient
   * after it receives the provider's Begin message.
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
    const turnId =
      typeof data.turn_order === "number" ||
      (typeof data.turn_order === "string" && data.turn_order)
        ? data.turn_order
        : null;
    const speaker = speakerId(data.speaker_label ?? data.speaker);
    const words = Array.isArray(data.words) ? data.words : [];
    return {
      text,
      isFinal: Boolean(data.end_of_turn),
      turnOrder: turnId,
      providerTurnId: turnId,
      providerEventKey: turnId === null ? null : `turn:${String(turnId)}`,
      providerTime: providerTime(data, words),
      speaker,
      speakerSegments: speakerSegments(words, speaker, text),
    };
  }

  /**
   * Open a live AssemblyAI connection (mints a temp token first).
   * @param {{apiKey: string, sampleRate?: number, onTranscript: Function, onError?: Function, onOpen?: Function, onClose?: Function}} config
   */
  async function createClient(config) {
    const token = await fetchTempToken(config.apiKey, undefined, config.signal);
    if (config.signal?.aborted) {
      throw new Error("AssemblyAI start cancelled");
    }
    return new Promise((resolve, reject) => {
      const url = buildStreamUrl(token, config);
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      let opened = false;
      let settled = false;
      let providerSessionId = null;
      let closePromise = null;
      let finishClose = null;

      const rejectBeforeReady = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const abortBeforeReady = () => {
        if (!opened) {
          rejectBeforeReady(new Error("AssemblyAI start cancelled"));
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
        speakerLabels: SPEAKER_LABELS,
        audioTransport: "websocket-pcm16-binary",
        pcmSampleRate: config.sampleRate || 16000,
        sendAudio(pcmBuffer) {
          if (ws.readyState === WebSocket.OPEN) ws.send(pcmBuffer);
        },
        close(options) {
          const timeoutMs = options?.timeoutMs ?? 1500;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "Terminate" }));
          } else if (ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
          return waitForClose(timeoutMs);
        },
        abort() {
          if (ws.readyState !== WebSocket.CLOSED) ws.close();
        },
      };

      ws.addEventListener("open", () => {
        if (config.signal) config.signal.removeEventListener("abort", abortBeforeReady);
        if (config.signal?.aborted) {
          rejectBeforeReady(new Error("AssemblyAI start cancelled"));
          ws.close();
          return;
        }
        opened = true;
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
        if (data && data.type === "Begin") {
          providerSessionId =
            typeof data.id === "string"
              ? data.id
              : typeof data.session_id === "string"
                ? data.session_id
                : providerSessionId;
        }
        const error = providerError(data, [config.apiKey, token]);
        if (error && config.onError) config.onError(error);
        const parsed = parseMessage(data);
        if (parsed) {
          config.onTranscript({ provider: NAME, ...parsed, providerSessionId });
        }
        if (data && data.type === "Termination" && ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      });
      ws.addEventListener("error", () => {
        const error = new Error("AssemblyAI WebSocket error");
        if (config.onError) config.onError(error);
        if (!opened) rejectBeforeReady(error);
      });
      ws.addEventListener("close", (event) => {
        if (config.signal) config.signal.removeEventListener("abort", abortBeforeReady);
        if (!opened) {
          rejectBeforeReady(new Error(`AssemblyAI closed before ready (${event.code || 0})`));
        }
        if (finishClose) finishClose({ timedOut: false, code: event.code || 0 });
        if (config.onClose) {
          config.onClose({
            code: event.code || 0,
            reason: sanitizeProviderText(event.reason || "", [config.apiKey, token]),
          });
        }
      });
    });
  }

  return {
    NAME,
    MODEL,
    SPEAKER_LABELS,
    buildStreamUrl,
    fetchTempToken,
    providerError,
    parseMessage,
    createClient,
  };
});
