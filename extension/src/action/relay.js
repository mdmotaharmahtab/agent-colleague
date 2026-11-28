/**
 * Provider-like client for the trusted UsefulNote action sidecar.
 *
 * The extension sends only PCM, the bounded application task contract, and visible
 * communication receipts. Provider credentials remain in the local sidecar.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.UsefulNoteActionRelay = api;
})(typeof self !== "undefined" ? self : globalThis, function (root) {
  "use strict";

  const VERSION = 1;
  const DEFAULT_URL = "ws://127.0.0.1:43127/v1/action";
  const DEFAULT_CONNECT_TIMEOUT_MS = 8000;
  const DEFAULT_DRAIN_TIMEOUT_MS = 15000;
  const MAX_MESSAGE_CHARS = 512 * 1024;
  const MAX_AUDIO_BYTES = 128 * 1024;
  const MAX_SEEN_EVENT_IDS = 512;
  const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
  const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
  const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
  // Meet caption lines relayed for the meeting record (never a prompt input).
  const MAX_CAPTION_LINES = 200;
  const MAX_CAPTION_TEXT = 600;
  const MAX_CAPTION_SPEAKER = 80;
  const ROUTES = Object.freeze({
    "openai-live-delegated": Object.freeze({ pcmSampleRate: 24000 }),
    "openai-realtime-direct": Object.freeze({ pcmSampleRate: 24000 }),
    "openai-live-transcribe-cascade": Object.freeze({ pcmSampleRate: 24000 }),
    "openai-whisper-cascade": Object.freeze({ pcmSampleRate: 24000 }),
    "assemblyai-cascade": Object.freeze({ pcmSampleRate: 16000 }),
    "gemini-live-direct": Object.freeze({ pcmSampleRate: 16000 }),
  });
  const CASCADE_ROUTES = new Set([
    "openai-live-transcribe-cascade",
    "openai-whisper-cascade",
    "assemblyai-cascade",
  ]);

  function errorText(error) {
    return error && typeof error.message === "string"
      ? error.message
      : String(error || "action_relay_error");
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  }

  function withTimeout(promise, timeoutMs, code) {
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function isLoopbackRelayUrl(value) {
    if (typeof value !== "string" || !value || value.length > 200) return false;
    try {
      const parsed = new URL(value);
      const host = parsed.hostname.toLowerCase();
      return Boolean(
        parsed.protocol === "ws:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(host) &&
        parsed.port === "43127" &&
        parsed.pathname === "/v1/action" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash,
      );
    } catch {
      return false;
    }
  }

  function inputSampleRateFor(routeId) {
    return ROUTES[routeId]?.pcmSampleRate || null;
  }

  function copyJson(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function containsControlCharacters(value) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 31 || code === 127) return true;
    }
    return false;
  }

  function validApplicationContext(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(value).sort();
    const allowedKeys = new Set([
      "activeMeetingRole",
      "assistantAlias",
      "meetingDate",
      "participantNames",
    ]);
    if (
      !keys.includes("meetingDate") ||
      !keys.includes("participantNames") ||
      keys.some((key) => !allowedKeys.has(key))
    ) {
      return false;
    }
    if (typeof value.meetingDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.meetingDate)) {
      return false;
    }
    if (
      !Array.isArray(value.participantNames) ||
      value.participantNames.length < 1 ||
      value.participantNames.length > 16
    ) {
      return false;
    }
    const names = value.participantNames;
    const namesValid =
      new Set(names).size === names.length &&
      names.every(
        (name) =>
          typeof name === "string" &&
          name.length > 0 &&
          name.length <= 80 &&
          name === name.trim() &&
          !containsControlCharacters(name),
      );
    if (!namesValid) return false;
    if (
      value.assistantAlias !== undefined &&
      (typeof value.assistantAlias !== "string" ||
        !names.includes(value.assistantAlias) ||
        value.assistantAlias.length > 80 ||
        value.assistantAlias !== value.assistantAlias.trim() ||
        containsControlCharacters(value.assistantAlias))
    ) {
      return false;
    }
    if (
      value.activeMeetingRole !== undefined &&
      (typeof value.activeMeetingRole !== "string" ||
        !value.activeMeetingRole ||
        value.activeMeetingRole.length > 80 ||
        value.activeMeetingRole !== value.activeMeetingRole.trim() ||
        containsControlCharacters(value.activeMeetingRole) ||
        value.assistantAlias === undefined)
    ) {
      return false;
    }
    return true;
  }

  function bytesForPcm(value) {
    let bytes;
    if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else {
      throw new TypeError("action audio must be PCM16 bytes");
    }
    if (!bytes.byteLength || bytes.byteLength % 2 !== 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
      throw new TypeError("action audio must contain bounded PCM16 samples");
    }
    return bytes;
  }

  function encodeBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return root.btoa(binary);
  }

  function attach(socket, type, listener) {
    if (typeof socket.addEventListener === "function") {
      socket.addEventListener(type, listener);
      return;
    }
    socket[`on${type}`] = listener;
  }

  function socketOpen(socket) {
    return socket && (socket.readyState === undefined || socket.readyState === 1);
  }

  function validateFixtureContract(options) {
    if (!ID_RE.test(options.fixtureId || "")) throw new TypeError("invalid action fixture id");
    if (!Number.isFinite(options.decisionAnchor?.endMs) || options.decisionAnchor.endMs < 0) {
      throw new TypeError("invalid action decision anchor");
    }
    if (!Array.isArray(options.allowedCalls)) {
      throw new TypeError("action allowlist required");
    }
    if (options.taskKind === "safe_local_tools") {
      if (options.allowedCalls.length !== 0) {
        throw new TypeError("safe local task allowlist must be application-owned");
      }
    } else if (!options.allowedCalls.length) {
      throw new TypeError("action allowlist required");
    }
  }

  function validateStartOptions(options) {
    if (!options || typeof options !== "object")
      throw new TypeError("action relay options required");
    if (!ROUTES[options.routeId]) throw new TypeError("unknown action route");
    if (
      options.taskKind !== undefined &&
      !["action_item", "meeting_summary", "general_meeting_companion", "safe_local_tools"].includes(
        options.taskKind,
      )
    ) {
      throw new TypeError("unknown action task kind");
    }
    if (!ID_RE.test(options.runId || "") || !ID_RE.test(options.sessionId || "")) {
      throw new TypeError("invalid action correlation id");
    }
    if (options.mode !== undefined && options.mode !== "live") {
      throw new TypeError("unknown action session mode");
    }
    if (options.mode === "live") {
      // A live meeting has no recording, so it carries no expected answers or timing.
      if (options.taskKind === "general_meeting_companion") {
        throw new TypeError("the meeting companion needs a fixture");
      }
      if (
        options.fixtureId !== undefined ||
        options.decisionAnchor !== undefined ||
        options.allowedCalls !== undefined
      ) {
        throw new TypeError("a live action session carries no fixture contract");
      }
    } else {
      validateFixtureContract(options);
    }
    if (!validApplicationContext(options.applicationContext)) {
      throw new TypeError("invalid action application context");
    }
  }

  async function createClient(options) {
    validateStartOptions(options);
    const url = options.url || DEFAULT_URL;
    if (!isLoopbackRelayUrl(url)) throw new TypeError("action relay must be loopback");
    const WebSocketCtor = options.WebSocketCtor || root.WebSocket;
    if (typeof WebSocketCtor !== "function") throw new Error("action_relay_websocket_unavailable");

    const routeId = options.routeId;
    const taskKind = options.taskKind || "action_item";
    const pcmSampleRate = inputSampleRateFor(routeId);
    const runId = options.runId;
    const sessionId = options.sessionId;
    const clock = typeof options.clock === "function" ? options.clock : () => Date.now();
    const ready = deferred();
    const completed = deferred();
    // Completion may reject before close() begins waiting for it. Attach a
    // passive handler now so an unexpected disconnect never becomes unhandled.
    completed.promise.catch(() => {});
    let readySettled = false;
    let completedSettled = false;
    let started = false;
    let acceptingAudio = false;
    let finishSent = false;
    let sourceStartedSent = false;
    let stopSent = false;
    let closing = false;
    let closed = false;
    let closePromise = null;
    let audioSequence = 0;
    let transcriptSequence = 0;
    const seenEventIds = new Set();
    const seenEventOrder = [];
    const deliveredEventIds = new Set();

    const socket = new WebSocketCtor(url);

    function emitError(error, details) {
      if (typeof options.onError !== "function") return;
      try {
        options.onError(error instanceof Error ? error : new Error(errorText(error)), details);
      } catch {
        // Consumer diagnostics must not break transport cleanup.
      }
    }

    function rejectReady(error) {
      if (readySettled) return;
      readySettled = true;
      ready.reject(error);
    }

    function rejectComplete(error) {
      if (completedSettled) return;
      completedSettled = true;
      completed.reject(error);
    }

    function resolveComplete(envelope) {
      if (completedSettled) return;
      completedSettled = true;
      completed.resolve(envelope);
    }

    function send(type, fields = {}) {
      if (!socketOpen(socket)) throw new Error("action_relay_not_open");
      const envelope = { version: VERSION, runId, sessionId, type, ...fields };
      socket.send(JSON.stringify(envelope));
      return envelope;
    }

    function rememberEvent(eventId) {
      if (seenEventIds.has(eventId)) return false;
      seenEventIds.add(eventId);
      seenEventOrder.push(eventId);
      if (seenEventOrder.length > MAX_SEEN_EVENT_IDS) {
        seenEventIds.delete(seenEventOrder.shift());
      }
      return true;
    }

    function deliverCallback(name, envelope) {
      const callback = options[name];
      if (typeof callback !== "function") return;
      try {
        Promise.resolve(callback(copyJson(envelope))).catch((error) => emitError(error));
      } catch (error) {
        emitError(error);
      }
    }

    function parseEnvelope(event) {
      const raw = typeof event?.data === "string" ? event.data : event;
      if (typeof raw !== "string" || !raw.length || raw.length > MAX_MESSAGE_CHARS) {
        throw new Error("action_relay_message_invalid");
      }
      const envelope = JSON.parse(raw);
      if (
        !envelope ||
        envelope.version !== VERSION ||
        envelope.runId !== runId ||
        envelope.sessionId !== sessionId ||
        !EVENT_ID_RE.test(envelope.eventId || "") ||
        !Number.isFinite(envelope.atMs) ||
        !["ready", "event", "complete", "error"].includes(envelope.type)
      ) {
        throw new Error("action_relay_envelope_invalid");
      }
      return envelope;
    }

    attach(socket, "open", () => {
      try {
        started = true;
        send("start", {
          routeId,
          taskKind,
          ...(options.mode === "live"
            ? { mode: "live" }
            : {
                fixtureId: options.fixtureId,
                decisionAnchor: copyJson(options.decisionAnchor),
                allowedCalls: copyJson(options.allowedCalls),
              }),
          applicationContext: copyJson(options.applicationContext),
          ...(MEETING_CODE_RE.test(options.meetingCode || "")
            ? { meetingCode: options.meetingCode }
            : {}),
        });
      } catch (error) {
        rejectReady(error);
      }
    });

    attach(socket, "message", (event) => {
      let envelope;
      try {
        envelope = parseEnvelope(event);
      } catch (error) {
        emitError(error, { fatal: true });
        rejectReady(error);
        rejectComplete(error);
        return;
      }
      if (!rememberEvent(envelope.eventId)) return;
      if (envelope.type === "ready") {
        if (
          envelope.routeId !== routeId ||
          envelope.taskKind !== taskKind ||
          envelope.inputSampleRate !== pcmSampleRate
        ) {
          const error = new Error("action_relay_readiness_mismatch");
          emitError(error, { fatal: true });
          rejectReady(error);
          return;
        }
        acceptingAudio = true;
        if (!readySettled) {
          readySettled = true;
          ready.resolve(envelope);
        }
        deliverCallback("onEvent", envelope);
        return;
      }
      if (envelope.type === "event") {
        deliverCallback("onEvent", envelope);
        return;
      }
      if (envelope.type === "complete") {
        acceptingAudio = false;
        deliverCallback("onComplete", envelope);
        resolveComplete(envelope);
        return;
      }
      const error = new Error(
        typeof envelope.message === "string" && envelope.message
          ? envelope.message.slice(0, 500)
          : typeof envelope.code === "string"
            ? envelope.code.slice(0, 100)
            : "action_relay_error",
      );
      deliverCallback("onEvent", envelope);
      emitError(error, { fatal: envelope.fatal === true, envelope: copyJson(envelope) });
      if (envelope.fatal === true) {
        acceptingAudio = false;
        rejectReady(error);
        rejectComplete(error);
      }
    });

    attach(socket, "error", () => {
      const error = new Error("action_relay_connection_failed");
      emitError(error, { fatal: true });
      rejectReady(error);
      rejectComplete(error);
    });

    attach(socket, "close", (event) => {
      closed = true;
      acceptingAudio = false;
      if (!closing && !completedSettled) {
        const error = new Error("action_relay_connection_closed");
        emitError(error, { fatal: true });
        rejectReady(error);
        rejectComplete(error);
      }
      if (typeof options.onClose === "function") {
        try {
          options.onClose({ code: event?.code || 0, reason: event?.reason || "", clean: closing });
        } catch {
          // Closing must remain deterministic if a consumer callback fails.
        }
      }
    });

    if (options.signal) {
      if (options.signal.aborted) {
        closing = true;
        try {
          socket.close();
        } catch {
          // Constructor cleanup is best effort.
        }
        throw new Error("start_cancelled");
      }
      options.signal.addEventListener("abort", () => client.abort(), { once: true });
    }

    const client = {
      model: routeId,
      audioTransport: "loopback-websocket-pcm16-json",
      inputKind: "captured-tab-pcm16",
      speakerLabels: false,
      pcmSampleRate,
      sourceStarted(sourceAudioStartedAtMs = clock()) {
        if (sourceStartedSent) return false;
        if (!Number.isFinite(sourceAudioStartedAtMs) || sourceAudioStartedAtMs < 0) {
          throw new TypeError("invalid source audio timestamp");
        }
        send("source_started", { sourceAudioStartedAtMs });
        sourceStartedSent = true;
        return true;
      },
      sendAudio(pcm) {
        if (!acceptingAudio || !sourceStartedSent || finishSent || closing || closed) {
          throw new Error("action_relay_not_accepting_audio");
        }
        const bytes = bytesForPcm(pcm);
        const sequence = audioSequence;
        send("audio", {
          sequence,
          sampleRate: pcmSampleRate,
          pcmBase64: encodeBase64(bytes),
        });
        audioSequence += 1;
        return sequence;
      },
      finishInput() {
        if (finishSent) return false;
        send("finish_input");
        finishSent = true;
        acceptingAudio = false;
        return true;
      },
      sendCaptions(lines) {
        if (!started || closing || closed) throw new Error("action_relay_not_open");
        if (!Array.isArray(lines) || !lines.length || lines.length > MAX_CAPTION_LINES) {
          throw new TypeError("invalid caption lines");
        }
        const bounded = lines.map((line) => {
          const text =
            typeof line?.text === "string" ? line.text.trim().slice(0, MAX_CAPTION_TEXT) : "";
          const atMs = Number(line?.atMs);
          if (!text || !Number.isFinite(atMs) || atMs < 0)
            throw new TypeError("invalid caption line");
          const speaker =
            typeof line?.speaker === "string" && line.speaker.trim()
              ? line.speaker.trim().slice(0, MAX_CAPTION_SPEAKER)
              : null;
          return { atMs: Math.round(atMs), speaker, text };
        });
        send("captions", { lines: bounded });
        return bounded.length;
      },
      sendFinalTranscript(value) {
        if (!CASCADE_ROUTES.has(routeId)) throw new Error("final_transcript_not_supported");
        if (!finishSent) throw new Error("finish_input_required");
        if (transcriptSequence !== 0) throw new Error("final_transcript_already_submitted");
        if (
          !value ||
          typeof value.text !== "string" ||
          !value.text.trim() ||
          value.text.length > 12000 ||
          !Number.isFinite(value.startMs) ||
          !Number.isFinite(value.endMs) ||
          value.startMs < 0 ||
          value.endMs < value.startMs
        ) {
          throw new TypeError("invalid final transcript");
        }
        const sequence = transcriptSequence;
        send("final_transcript", {
          sequence,
          text: value.text.trim(),
          startMs: value.startMs,
          endMs: value.endMs,
        });
        transcriptSequence += 1;
        return sequence;
      },
      communicationDelivered(
        eventId,
        deliveredAtMs = clock(),
        { visible = true, reason = null } = {},
      ) {
        if (!EVENT_ID_RE.test(eventId || "") || deliveredEventIds.has(eventId)) return false;
        if (!Number.isFinite(deliveredAtMs) || deliveredAtMs < 0) {
          throw new TypeError("invalid communication delivery timestamp");
        }
        send("communication_delivered", {
          eventId,
          visible: visible === true,
          deliveredAtMs,
          ...(visible !== true && typeof reason === "string" && reason
            ? { reason: reason.slice(0, 100) }
            : {}),
        });
        deliveredEventIds.add(eventId);
        return true;
      },
      requestSnapshot() {
        send("snapshot");
      },
      close({ timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}) {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          if (!readySettled || !started) throw new Error("action_relay_not_ready");
          if (!finishSent) client.finishInput();
          if (!stopSent) {
            stopSent = true;
            send("stop", { timeoutMs });
          }
          try {
            const completion = await withTimeout(
              completed.promise,
              timeoutMs,
              "action_drain_timeout",
            );
            closing = true;
            if (!closed) socket.close(1000, "complete");
            return { timedOut: false, completion: copyJson(completion) };
          } catch (error) {
            closing = true;
            try {
              if (socketOpen(socket)) send("abort");
            } catch {
              // Continue closing the local socket after a failed drain.
            }
            if (!closed) socket.close(1011, "drain_failed");
            return { timedOut: true, error: errorText(error) };
          }
        })();
        return closePromise;
      },
      abort() {
        if (closing || closed) return;
        closing = true;
        acceptingAudio = false;
        try {
          if (socketOpen(socket)) send("abort");
        } catch {
          // Best-effort abort still closes the local transport.
        }
        rejectReady(new Error("action_relay_aborted"));
        rejectComplete(new Error("action_relay_aborted"));
        try {
          socket.close(1000, "aborted");
        } catch {
          // Socket may already be closed.
        }
      },
    };

    try {
      const readyEnvelope = await withTimeout(
        ready.promise,
        options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS,
        "action_relay_ready_timeout",
      );
      client.model =
        typeof readyEnvelope.model === "string" && readyEnvelope.model
          ? readyEnvelope.model.slice(0, 100)
          : routeId;
      client.backendModel =
        typeof readyEnvelope.backendModel === "string" && readyEnvelope.backendModel
          ? readyEnvelope.backendModel.slice(0, 100)
          : null;
    } catch (error) {
      closing = true;
      try {
        if (socketOpen(socket)) send("abort");
      } catch {
        // Close the local transport even if the abort frame cannot be sent.
      }
      try {
        socket.close(1000, "start_failed");
      } catch {
        // Socket may never have opened.
      }
      throw error;
    }
    return client;
  }

  return Object.freeze({
    VERSION,
    DEFAULT_URL,
    DEFAULT_CONNECT_TIMEOUT_MS,
    DEFAULT_DRAIN_TIMEOUT_MS,
    ROUTES,
    ACTION_ROUTE_IDS: Object.freeze(Object.keys(ROUTES)),
    isLoopbackRelayUrl,
    inputSampleRateFor,
    createClient,
  });
});
