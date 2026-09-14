/**
 * OpenAI GPT-Live-Transcribe browser adapter.
 *
 * The production boundary for a distributed extension is a trusted session
 * broker. UN-241 intentionally permits a local-prototype exception: the
 * user-supplied project key authenticates only the HTTPS client-secret request.
 * The resulting short-lived token authenticates the WebSocket subprotocol. The
 * project key is never copied into a URL, session JSON, transcript state, Meet
 * page DOM, logs, or evidence. The selected key exists only in the extension
 * password field/local storage, the transient popup-to-background-to-offscreen
 * message, and the selected provider's offscreen Authorization header.
 *
 * The earlier WebRTC client remains exported for source-bound failure evidence,
 * but production `createClient` uses the PCM WebSocket path that works on the
 * test machine.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteOpenAI = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const NAME = "openai";
  const MODEL = "gpt-live-transcribe";
  const REALTIME_WHISPER_MODEL = "gpt-realtime-whisper";
  const SUPPORTED_MODELS = Object.freeze([MODEL, REALTIME_WHISPER_MODEL]);
  const CLIENT_SECRET_URL = "https://api.openai.com/v1/realtime/client_secrets";
  const WEBSOCKET_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
  const WEBRTC_SESSION_URL = "https://api.openai.com/v1/realtime/calls";
  const SESSION_URL = WEBRTC_SESSION_URL;
  const AUDIO_TRANSPORT = "websocket-pcm16-json";
  const WEBRTC_AUDIO_TRANSPORT = "webrtc-track";
  const INPUT_SAMPLE_RATE = 24000;
  const AUTHENTICATION_BOUNDARY = "ephemeral-client-secret-websocket";
  const WEBRTC_AUTHENTICATION_BOUNDARY = "prototype-direct-project-key";
  const CLIENT_SECRET_TTL_SECONDS = 60;
  const DEFAULT_PROMPT =
    "A live Google Meet conversation for UsefulNote. Preserve names, acronyms, numbers, and technical terms exactly.";
  const DEFAULT_KEYWORDS = Object.freeze(["UsefulNote", "Google Meet"]);
  const MAX_PROMPT_CHARS = 1024;
  const MAX_KEYWORDS = 16;
  const MAX_KEYWORD_CHARS = 64;
  const MAX_PARTIAL_CHARS = 50000;
  const MAX_ITEM_ORDINAL = 1000000;
  const MAX_TRACKED_ITEM_ORDINALS = 4096;
  const ICE_GATHER_TIMEOUT_MS = 2000;
  const SETUP_TIMEOUT_MS = 25000;

  function resolveModel(value) {
    const model = value === undefined ? MODEL : value;
    if (!SUPPORTED_MODELS.includes(model)) {
      throw new Error("OpenAI transcription model unsupported");
    }
    return model;
  }

  function boundedPrompt(value) {
    const prompt = typeof value === "string" && value.trim() ? value : DEFAULT_PROMPT;
    return prompt
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, MAX_PROMPT_CHARS);
  }

  function boundedKeywords(value) {
    const keywords = Array.isArray(value) ? value : DEFAULT_KEYWORDS;
    const out = [];
    for (const item of keywords) {
      if (typeof item !== "string") continue;
      const keyword = item.trim();
      if (!keyword || /[<>\r\n]/.test(keyword)) continue;
      const bounded = keyword.slice(0, MAX_KEYWORD_CHARS);
      if (!out.includes(bounded)) out.push(bounded);
      if (out.length >= MAX_KEYWORDS) break;
    }
    return out;
  }

  /** Exact browser-session configuration used by the prototype adapter. */
  function buildSessionConfig(options) {
    const opts = options || {};
    const model = resolveModel(opts.model);
    const transcription =
      model === REALTIME_WHISPER_MODEL
        ? { model, delay: "low" }
        : {
            model,
            prompt: boundedPrompt(opts.prompt),
            keywords: boundedKeywords(opts.keywords),
            delay: "low",
          };
    return {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: INPUT_SAMPLE_RATE },
          transcription,
          turn_detection: null,
        },
      },
    };
  }

  function createTranscriptState() {
    return {
      providerSessionId: null,
      partials: new Map(),
      itemOrdinals: new Map(),
      nextItemOrdinal: 1,
    };
  }

  function itemKey(data) {
    const itemId =
      typeof data?.item_id === "string" && data.item_id
        ? data.item_id
        : typeof data?.item?.id === "string" && data.item.id
          ? data.item.id
          : null;
    if (!itemId) return null;
    const contentIndex = Number.isSafeInteger(data.content_index) ? data.content_index : 0;
    return { itemId, contentIndex, key: `${itemId}:${contentIndex}` };
  }

  function itemOrdinal(state, itemId) {
    if (state.itemOrdinals.has(itemId)) return state.itemOrdinals.get(itemId);
    if (state.nextItemOrdinal > MAX_ITEM_ORDINAL) return null;
    const ordinal = state.nextItemOrdinal;
    state.nextItemOrdinal += 1;
    state.itemOrdinals.set(itemId, ordinal);
    if (state.itemOrdinals.size > MAX_TRACKED_ITEM_ORDINALS) {
      const oldest = state.itemOrdinals.keys().next().value;
      state.itemOrdinals.delete(oldest);
    }
    return ordinal;
  }

  /** Normalize one Realtime transcription event into the provider envelope. */
  function parseMessage(data, state) {
    const transcriptState = state || createTranscriptState();
    if (!data || typeof data !== "object") return null;

    const sessionId = data.session && typeof data.session.id === "string" ? data.session.id : null;
    if (sessionId) transcriptState.providerSessionId = sessionId;

    const correlation = itemKey(data);
    if (!correlation) return null;
    const providerItemOrdinal = itemOrdinal(transcriptState, correlation.itemId);
    const providerEventKey = `item:${correlation.itemId}:content:${correlation.contentIndex}`;

    if (data.type === "conversation.item.input_audio_transcription.delta") {
      if (typeof data.delta !== "string" || !data.delta) return null;
      const previous = transcriptState.partials.get(correlation.key) || "";
      const text = `${previous}${data.delta}`.slice(-MAX_PARTIAL_CHARS);
      transcriptState.partials.set(correlation.key, text);
      return {
        provider: NAME,
        text,
        isFinal: false,
        providerSessionId: transcriptState.providerSessionId,
        providerEventKey,
        providerTurnId: correlation.itemId,
        providerItemOrdinal,
        providerTime: null,
        speaker: null,
        speakerSegments: [],
      };
    }

    if (data.type === "conversation.item.input_audio_transcription.completed") {
      const accumulated = transcriptState.partials.get(correlation.key) || "";
      transcriptState.partials.delete(correlation.key);
      const text =
        typeof data.transcript === "string" && data.transcript ? data.transcript : accumulated;
      if (!text) return null;
      return {
        provider: NAME,
        text,
        isFinal: true,
        providerSessionId: transcriptState.providerSessionId,
        providerEventKey,
        providerTurnId: correlation.itemId,
        providerItemOrdinal,
        providerTime: null,
        speaker: null,
        speakerSegments: [],
      };
    }
    return null;
  }

  function waitForIceGathering(peer, signal) {
    if (peer.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (error) => {
        if (timer !== null) clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", onState);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onState = () => {
        if (peer.iceGatheringState === "complete") finish();
      };
      const onAbort = () => finish(new Error("OpenAI start cancelled"));
      peer.addEventListener("icegatheringstatechange", onState);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(), ICE_GATHER_TIMEOUT_MS);
      onState();
    });
  }

  function publicStartError(error, signal) {
    if (signal?.aborted || error?.message === "OpenAI start cancelled") {
      return new Error("OpenAI start cancelled");
    }
    if (Number.isInteger(error?.status)) {
      return new Error(`OpenAI session init failed (${error.status})`);
    }
    if (error?.code === "missing_sdp_offer") {
      return new Error("OpenAI WebRTC setup produced no SDP offer");
    }
    if (error?.code === "missing_sdp_answer") {
      return new Error("OpenAI session init returned no SDP answer");
    }
    if (error?.code === "missing_audio_track") {
      return new Error("OpenAI captured tab audio track unavailable");
    }
    if (error?.code === "startup_timeout") {
      return new Error("OpenAI startup timeout");
    }
    return new Error("OpenAI WebRTC setup failed");
  }

  /**
   * Open a browser WebRTC transcription session over one already-captured tab
   * audio track. This function never calls getUserMedia and never stops the
   * shared source track; the offscreen session remains its sole owner.
   */
  function createWebRtcClient(config) {
    return new Promise((resolveReady, rejectReady) => {
      let model;
      try {
        model = resolveModel(config?.model);
      } catch (error) {
        rejectReady(error);
        return;
      }
      const sourceStream = config && config.mediaStream;
      const audioTracks =
        sourceStream && typeof sourceStream.getAudioTracks === "function"
          ? sourceStream.getAudioTracks()
          : [];
      const audioTrack = audioTracks[0];
      if (!audioTrack) {
        const error = new Error("missing audio track");
        error.code = "missing_audio_track";
        rejectReady(publicStartError(error, config?.signal));
        return;
      }
      if (typeof config.apiKey !== "string" || !config.apiKey) {
        rejectReady(new Error("OpenAI API key missing"));
        return;
      }
      if (config.signal?.aborted) {
        rejectReady(new Error("OpenAI start cancelled"));
        return;
      }

      let peer;
      try {
        peer = new RTCPeerConnection();
      } catch {
        rejectReady(new Error("OpenAI WebRTC setup failed"));
        return;
      }
      const channel = peer.createDataChannel("oai-events");
      const transcriptState = createTranscriptState();
      const setupController = new AbortController();
      let ready = false;
      let remoteApplied = false;
      let intentionallyClosing = false;
      let terminalSignalled = false;
      let setupTimer = null;

      function clearSetupTimer() {
        if (setupTimer === null) return;
        clearTimeout(setupTimer);
        setupTimer = null;
      }

      function removeStartAbort() {
        if (config.signal) config.signal.removeEventListener("abort", onStartAbort);
      }

      function closeLocalResources() {
        clearSetupTimer();
        setupController.abort();
        try {
          if (channel.readyState !== "closed") channel.close();
        } catch {
          // Continue closing the peer if the channel already became invalid.
        }
        try {
          if (peer.connectionState !== "closed") peer.close();
        } catch {
          // The peer is already closed.
        }
      }

      function rejectStart(error) {
        if (ready || terminalSignalled) return;
        terminalSignalled = true;
        intentionallyClosing = true;
        removeStartAbort();
        closeLocalResources();
        rejectReady(publicStartError(error, config.signal));
      }

      function unexpectedError(message) {
        if (intentionallyClosing || terminalSignalled) return;
        terminalSignalled = true;
        intentionallyClosing = true;
        removeStartAbort();
        closeLocalResources();
        const error = new Error(message);
        if (!ready) rejectReady(error);
        else if (config.onError) config.onError(error);
      }

      function unexpectedClose(reason) {
        if (intentionallyClosing || terminalSignalled) return;
        terminalSignalled = true;
        intentionallyClosing = true;
        removeStartAbort();
        closeLocalResources();
        if (!ready) rejectReady(new Error("OpenAI data channel closed before ready"));
        else if (config.onClose) config.onClose({ code: 0, reason });
      }

      function onStartAbort() {
        const error = new Error("OpenAI start cancelled");
        rejectStart(error);
      }

      const client = {
        name: NAME,
        model,
        audioTransport: WEBRTC_AUDIO_TRANSPORT,
        inputKind: "captured-tab-audio-track",
        authenticationBoundary: WEBRTC_AUTHENTICATION_BOUNDARY,
        sendAudio() {
          // Audio travels on the negotiated WebRTC track, not the PCM bridge.
        },
        close() {
          intentionallyClosing = true;
          removeStartAbort();
          closeLocalResources();
          return Promise.resolve({
            timedOut: false,
            transport: WEBRTC_AUDIO_TRANSPORT,
            dataChannelClosed: true,
            peerClosed: true,
          });
        },
        abort() {
          intentionallyClosing = true;
          removeStartAbort();
          closeLocalResources();
        },
      };

      function maybeReady() {
        if (ready || terminalSignalled || !remoteApplied || channel.readyState !== "open") return;
        ready = true;
        clearSetupTimer();
        removeStartAbort();
        if (config.onOpen) config.onOpen();
        resolveReady(client);
      }

      channel.addEventListener("open", maybeReady);
      channel.addEventListener("message", (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (
          data &&
          (data.type === "error" ||
            data.type === "conversation.item.input_audio_transcription.failed")
        ) {
          unexpectedError(
            data.type === "error" ? "OpenAI session error" : "OpenAI transcription failed",
          );
          return;
        }
        const parsed = parseMessage(data, transcriptState);
        if (parsed) config.onTranscript(parsed);
      });
      channel.addEventListener("error", () => unexpectedError("OpenAI data channel error"));
      channel.addEventListener("close", () => unexpectedClose("data_channel_closed"));
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState === "failed") {
          unexpectedError("OpenAI peer connection failed");
        }
      });
      if (config.signal) config.signal.addEventListener("abort", onStartAbort, { once: true });
      setupTimer = setTimeout(() => {
        const error = new Error("startup timeout");
        error.code = "startup_timeout";
        rejectStart(error);
      }, SETUP_TIMEOUT_MS);

      void (async () => {
        try {
          peer.addTrack(audioTrack, sourceStream);
          const offer = await peer.createOffer();
          if (config.signal?.aborted) throw new Error("OpenAI start cancelled");
          await peer.setLocalDescription(offer);
          await waitForIceGathering(peer, config.signal);
          if (config.signal?.aborted) throw new Error("OpenAI start cancelled");
          const offerSdp = peer.localDescription?.sdp || offer?.sdp;
          if (typeof offerSdp !== "string" || !offerSdp) {
            const error = new Error("missing SDP offer");
            error.code = "missing_sdp_offer";
            throw error;
          }

          const form = new FormData();
          form.set("sdp", offerSdp);
          form.set("session", JSON.stringify(buildSessionConfig(config)));
          const response = await fetch(WEBRTC_SESSION_URL, {
            method: "POST",
            headers: { Authorization: `Bearer ${config.apiKey}` },
            body: form,
            signal: setupController.signal,
          });
          if (!response.ok) {
            const error = new Error("session init rejected");
            error.status = response.status;
            throw error;
          }
          const answerSdp = await response.text();
          if (!answerSdp) {
            const error = new Error("missing SDP answer");
            error.code = "missing_sdp_answer";
            throw error;
          }
          await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
          remoteApplied = true;
          maybeReady();
        } catch (error) {
          rejectStart(error);
        }
      })();
    });
  }

  function buildClientSecretRequest(options) {
    return {
      expires_after: {
        anchor: "created_at",
        seconds: CLIENT_SECRET_TTL_SECONDS,
      },
      session: buildSessionConfig(options),
    };
  }

  function pcm16Base64(pcmBuffer) {
    let bytes;
    if (pcmBuffer instanceof ArrayBuffer) {
      bytes = new Uint8Array(pcmBuffer);
    } else if (ArrayBuffer.isView(pcmBuffer)) {
      bytes = new Uint8Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength);
    } else {
      return null;
    }
    if (!bytes.byteLength) return null;
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  function publicWebSocketStartError(error, signal) {
    if (signal?.aborted || error?.code === "start_cancelled") {
      return new Error("OpenAI start cancelled");
    }
    if (error?.code === "startup_timeout") {
      return new Error("OpenAI startup timeout");
    }
    if (Number.isInteger(error?.status)) {
      return new Error(`OpenAI client secret failed (${error.status})`);
    }
    if (error?.code === "missing_client_secret") {
      return new Error("OpenAI client secret unavailable");
    }
    if (error?.code === "websocket_closed") {
      return new Error("OpenAI WebSocket closed before ready");
    }
    return new Error("OpenAI WebSocket setup failed");
  }

  /**
   * Mint a short-lived browser credential and open a PCM16 Realtime
   * transcription WebSocket. The long-lived project key is used only by the
   * HTTPS request; only the ephemeral token enters the WebSocket protocol list.
   */
  function createClient(config) {
    return new Promise((resolveReady, rejectReady) => {
      let model;
      try {
        model = resolveModel(config?.model);
      } catch (error) {
        rejectReady(error);
        return;
      }
      if (typeof config?.apiKey !== "string" || !config.apiKey) {
        rejectReady(new Error("OpenAI API key missing"));
        return;
      }
      if (config.signal?.aborted) {
        rejectReady(new Error("OpenAI start cancelled"));
        return;
      }

      const transcriptState = createTranscriptState();
      const setupController = new AbortController();
      let socket = null;
      let setupTimer = null;
      let ready = false;
      let readySettled = false;
      let intentionallyClosing = false;
      let terminalSignalled = false;
      let socketCloseRequested = false;
      let gracefulCloseRequested = false;
      let socketCloseObserved = false;
      let closeNotificationSent = false;
      let closeEventDetail = null;
      let closeResultExtras = {};
      let hasUncommittedAudio = false;
      let waitingForFinal = false;
      let closingCommitSequences = null;
      let closingHadFailure = false;
      let nextCommitSequence = 1;
      const pendingCommitSequences = [];
      const committedItemSequences = new Map();
      const unfinishedCommitSequences = new Set();
      let closePromise = null;
      let finishClose = null;
      let closeTimer = null;

      function clearSetupTimer() {
        if (setupTimer === null) return;
        clearTimeout(setupTimer);
        setupTimer = null;
      }

      function abortSetup() {
        if (!setupController.signal.aborted) setupController.abort();
      }

      function removeStartAbort() {
        if (config.signal) config.signal.removeEventListener("abort", onStartAbort);
      }

      function requestSocketClose() {
        if (socketCloseRequested || !socket) return;
        socketCloseRequested = true;
        try {
          if (socket.readyState !== WebSocket.CLOSED) socket.close();
        } catch {
          // A failed/closing socket is already outside the usable lifecycle.
        }
      }

      function notifyClose(detail) {
        if (closeNotificationSent) return;
        closeNotificationSent = true;
        if (!config.onClose) return;
        try {
          config.onClose(detail);
        } catch {
          // A consumer callback cannot invalidate transport cleanup.
        }
      }

      function resolveClose(result) {
        if (!finishClose) return;
        waitingForFinal = false;
        closingCommitSequences = null;
        closingHadFailure = false;
        if (closeTimer !== null) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
        const resolve = finishClose;
        finishClose = null;
        const closeObserved = result?.closeObserved === true || socketCloseObserved;
        resolve({
          timedOut: false,
          transport: AUDIO_TRANSPORT,
          websocketClosed: closeObserved,
          closeObserved,
          ...closeResultExtras,
          ...result,
        });
      }

      function rejectStart(error) {
        if (readySettled) return;
        readySettled = true;
        terminalSignalled = true;
        intentionallyClosing = true;
        clearSetupTimer();
        removeStartAbort();
        abortSetup();
        requestSocketClose();
        rejectReady(publicWebSocketStartError(error, config.signal));
      }

      function unexpectedError(message) {
        if (intentionallyClosing || terminalSignalled) return;
        terminalSignalled = true;
        clearSetupTimer();
        removeStartAbort();
        abortSetup();
        requestSocketClose();
        const error = new Error(message);
        if (!ready) {
          readySettled = true;
          rejectReady(error);
        } else if (config.onError) {
          config.onError(error);
        }
      }

      function unexpectedClose(event) {
        socketCloseObserved = true;
        closeEventDetail = {
          code: event?.code || 0,
          reason: gracefulCloseRequested ? "client_closed" : "websocket_closed",
        };
        if (gracefulCloseRequested) {
          const incompleteTail = waitingForFinal && Boolean(closingCommitSequences?.size);
          notifyClose(closeEventDetail);
          resolveClose({
            code: closeEventDetail.code,
            closeObserved: true,
            ...(incompleteTail ? { timedOut: true, tailIncomplete: true } : {}),
          });
          return;
        }
        if (intentionallyClosing) return;
        if (terminalSignalled) return;
        terminalSignalled = true;
        clearSetupTimer();
        removeStartAbort();
        abortSetup();
        if (!ready) {
          const error = new Error("websocket closed");
          error.code = "websocket_closed";
          rejectStart(error);
        } else {
          notifyClose(closeEventDetail);
        }
      }

      function onStartAbort() {
        const error = new Error("start cancelled");
        error.code = "start_cancelled";
        rejectStart(error);
      }

      function sendCommit() {
        if (!ready || socket?.readyState !== WebSocket.OPEN || !hasUncommittedAudio) {
          return null;
        }
        socket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        hasUncommittedAudio = false;
        const sequence = nextCommitSequence;
        nextCommitSequence += 1;
        pendingCommitSequences.push(sequence);
        unfinishedCommitSequences.add(sequence);
        return sequence;
      }

      const client = {
        name: NAME,
        model,
        audioTransport: AUDIO_TRANSPORT,
        pcmSampleRate: INPUT_SAMPLE_RATE,
        inputKind: "captured-tab-pcm16",
        authenticationBoundary: AUTHENTICATION_BOUNDARY,
        sendAudio(pcmBuffer) {
          if (!ready || intentionallyClosing || socket?.readyState !== WebSocket.OPEN) return;
          const audio = pcm16Base64(pcmBuffer);
          if (!audio) return;
          socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
          hasUncommittedAudio = true;
        },
        commitAudio() {
          if (intentionallyClosing) return false;
          return sendCommit() !== null;
        },
        close(options) {
          if (closePromise) return closePromise;
          const timeoutMs = Math.max(0, options?.timeoutMs ?? 1500);
          intentionallyClosing = true;
          gracefulCloseRequested = true;
          clearSetupTimer();
          removeStartAbort();
          abortSetup();
          closePromise = new Promise((resolve) => {
            finishClose = resolve;
            closeTimer = setTimeout(() => {
              waitingForFinal = false;
              closingCommitSequences = null;
              requestSocketClose();
              resolveClose({ timedOut: true, closeObserved: socketCloseObserved });
            }, timeoutMs);
            if (socketCloseObserved || socket?.readyState === WebSocket.CLOSED) {
              resolveClose({
                code: closeEventDetail?.code || 0,
                closeObserved: true,
              });
              return;
            }
            if (!socket || socket.readyState !== WebSocket.OPEN) {
              requestSocketClose();
              return;
            }
            try {
              if (hasUncommittedAudio) sendCommit();
            } catch {
              waitingForFinal = false;
              closingCommitSequences = null;
              requestSocketClose();
              return;
            }
            closingCommitSequences = new Set(unfinishedCommitSequences);
            if (closingCommitSequences.size === 0) {
              requestSocketClose();
              return;
            }
            waitingForFinal = true;
            closingHadFailure = false;
          });
          return closePromise;
        },
        abort() {
          intentionallyClosing = true;
          clearSetupTimer();
          removeStartAbort();
          abortSetup();
          waitingForFinal = false;
          closingCommitSequences = null;
          requestSocketClose();
          resolveClose({ aborted: true });
        },
      };

      if (config.signal) config.signal.addEventListener("abort", onStartAbort, { once: true });
      setupTimer = setTimeout(() => {
        const error = new Error("startup timeout");
        error.code = "startup_timeout";
        rejectStart(error);
      }, SETUP_TIMEOUT_MS);

      void (async () => {
        try {
          const response = await fetch(CLIENT_SECRET_URL, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(buildClientSecretRequest(config)),
            signal: setupController.signal,
          });
          if (readySettled || setupController.signal.aborted) return;
          if (!response.ok) {
            const error = new Error("client secret rejected");
            error.status = response.status;
            throw error;
          }
          const payload = await response.json();
          if (readySettled || setupController.signal.aborted) return;
          const ephemeralToken = payload && typeof payload.value === "string" ? payload.value : "";
          if (!ephemeralToken) {
            const error = new Error("missing client secret");
            error.code = "missing_client_secret";
            throw error;
          }
          if (config.signal?.aborted) {
            const error = new Error("start cancelled");
            error.code = "start_cancelled";
            throw error;
          }

          socket = new WebSocket(WEBSOCKET_URL, [
            "realtime",
            `openai-insecure-api-key.${ephemeralToken}`,
          ]);
          socket.addEventListener("message", (event) => {
            let data;
            try {
              data = JSON.parse(event.data);
            } catch {
              return;
            }
            if (data?.type === "session.created" && !ready && !terminalSignalled) {
              ready = true;
              readySettled = true;
              clearSetupTimer();
              removeStartAbort();
              abortSetup();
              if (config.onOpen) config.onOpen();
              resolveReady(client);
            }
            if (data?.type === "input_audio_buffer.committed") {
              const sequence = pendingCommitSequences.shift();
              if (sequence !== undefined && typeof data.item_id === "string" && data.item_id) {
                committedItemSequences.set(data.item_id, sequence);
              }
            }
            const terminalCommitSequence =
              typeof data?.item_id === "string"
                ? (committedItemSequences.get(data.item_id) ?? null)
                : null;
            const isSnapshottedTerminal =
              waitingForFinal &&
              terminalCommitSequence !== null &&
              closingCommitSequences?.has(terminalCommitSequence) &&
              (data.type === "conversation.item.input_audio_transcription.completed" ||
                data.type === "conversation.item.input_audio_transcription.failed");
            if (
              terminalCommitSequence !== null &&
              (data.type === "conversation.item.input_audio_transcription.completed" ||
                data.type === "conversation.item.input_audio_transcription.failed")
            ) {
              committedItemSequences.delete(data.item_id);
              unfinishedCommitSequences.delete(terminalCommitSequence);
            }
            if (
              data?.type === "error" ||
              (data?.type === "conversation.item.input_audio_transcription.failed" &&
                !isSnapshottedTerminal)
            ) {
              unexpectedError(
                data.type === "error" ? "OpenAI session error" : "OpenAI transcription failed",
              );
              return;
            }
            const parsed = parseMessage(data, transcriptState);
            if (parsed && config.onTranscript) config.onTranscript(parsed);
            if (isSnapshottedTerminal) {
              if (data.type === "conversation.item.input_audio_transcription.failed") {
                closingHadFailure = true;
              }
              closingCommitSequences.delete(terminalCommitSequence);
              if (closingCommitSequences.size === 0) {
                waitingForFinal = false;
                closeResultExtras = {
                  ...(closingHadFailure ? { tailFailed: true } : {}),
                };
                requestSocketClose();
              }
            }
          });
          socket.addEventListener("error", () => unexpectedError("OpenAI WebSocket error"));
          socket.addEventListener("close", unexpectedClose);
        } catch (error) {
          rejectStart(error);
        }
      })();
    });
  }

  return {
    NAME,
    MODEL,
    REALTIME_WHISPER_MODEL,
    SUPPORTED_MODELS,
    CLIENT_SECRET_URL,
    WEBSOCKET_URL,
    WEBRTC_SESSION_URL,
    SESSION_URL,
    AUDIO_TRANSPORT,
    WEBRTC_AUDIO_TRANSPORT,
    INPUT_SAMPLE_RATE,
    AUTHENTICATION_BOUNDARY,
    WEBRTC_AUTHENTICATION_BOUNDARY,
    CLIENT_SECRET_TTL_SECONDS,
    DEFAULT_PROMPT,
    DEFAULT_KEYWORDS,
    MAX_PROMPT_CHARS,
    MAX_KEYWORDS,
    MAX_KEYWORD_CHARS,
    MAX_ITEM_ORDINAL,
    MAX_TRACKED_ITEM_ORDINALS,
    SETUP_TIMEOUT_MS,
    resolveModel,
    buildSessionConfig,
    buildClientSecretRequest,
    createTranscriptState,
    parseMessage,
    createWebRtcClient,
    createClient,
  };
});
