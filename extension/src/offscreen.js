/**
 * Offscreen document: owns one correlated media graph and the selected provider
 * clients. START responds only after the graph and every provider are ready.
 */
(function () {
  "use strict";

  const Audio = self.UsefulNoteAudio;
  const ActionRelay = self.UsefulNoteActionRelay;
  const providers = {
    deepgram: self.UsefulNoteDeepgram,
    assemblyai: self.UsefulNoteAssemblyAI,
    openai: self.UsefulNoteOpenAI,
  };
  const FINALIZE_TIMEOUT_MS = 1500;
  const ACTION_FINALIZE_TIMEOUT_MS = 15000;
  const ACTION_POST_DRAIN_TIMEOUT_MS = 2500;
  const ACTION_CASCADE_ROUTES = new Set([
    "openai-live-transcribe-cascade",
    "openai-whisper-cascade",
    "assemblyai-cascade",
  ]);
  const ACTION_TRANSCRIPT_MAX_CHARS = 12000;
  const AUDIO_CHECK_DURATION_MS = 1800;
  const AUDIO_CHECK_SAMPLE_INTERVAL_MS = 50;
  const TURN_COMMIT_RMS_THRESHOLD = Audio.AUDIO_HEALTH_RMS_THRESHOLD;
  const TURN_COMMIT_SILENCE_MS = 700;
  const BRIDGE_MAX_DURATION_MS = 120000;
  const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;

  let activeSession = null;
  let activeAudioCheck = null;

  function errorText(error) {
    if (error && typeof error.message === "string") {
      return error.message;
    }
    return String(error || "unknown_error");
  }

  function post(message) {
    try {
      const pending = chrome.runtime.sendMessage(message);
      if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
      }
    } catch {
      // The background worker may be restarting; later provider events retry naturally.
    }
  }

  function postAsync(message) {
    try {
      return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => ({
        ok: false,
        error: "background_unavailable",
      }));
    } catch {
      return Promise.resolve({ ok: false, error: "background_unavailable" });
    }
  }

  function owns(session) {
    return activeSession === session && activeSession.sessionId === session.sessionId;
  }

  function assertStarting(session) {
    if (!owns(session) || session.status !== "starting" || session.controller.signal.aborted) {
      throw new Error("start_cancelled");
    }
  }

  function ownsAudioCheck(check) {
    return activeAudioCheck === check && activeAudioCheck.requestId === check.requestId;
  }

  function assertAudioCheckActive(check) {
    if (
      !ownsAudioCheck(check) ||
      !["starting", "running"].includes(check.status) ||
      check.controller.signal.aborted
    ) {
      throw new Error("audio_check_cancelled");
    }
  }

  function audioCheckError(error) {
    const value = errorText(error);
    if (
      [
        "audio_check_cancelled",
        "capture_track_ended",
        "capture_unavailable",
        "audio_graph_unavailable",
        "audio_measurement_failed",
      ].includes(value)
    ) {
      return value;
    }
    return "audio_check_failed";
  }

  function providerStreamId(sessionId, provider) {
    return `${sessionId}:${provider}`;
  }

  function providerSpeakerId(payload) {
    const value = payload && payload.speaker;
    return typeof value === "number" || (typeof value === "string" && value) ? value : null;
  }

  function forward(session, payload) {
    if (!owns(session) || !["starting", "running", "stopping"].includes(session.status)) {
      return;
    }
    const provider = payload && payload.provider;
    if (typeof provider !== "string" || !Object.hasOwn(session.sequences, provider)) {
      return;
    }
    const sequence = session.sequences[provider] + 1;
    session.sequences[provider] = sequence;
    const streamId = providerStreamId(session.sessionId, provider);
    const correlated = {
      ...payload,
      eventId: `${streamId}:${sequence}`,
      meetingCode: session.meetingCode,
      captureSessionId: session.sessionId,
      providerStreamId: streamId,
      inputSource: { kind: session.inputKind, tabId: session.tabId },
      participant: {
        status: "unknown",
        id: null,
        name: null,
        providerSpeakerId: providerSpeakerId(payload),
      },
      sequence,
      receivedAtMs: Date.now(),
      finality: payload.isFinal ? "final" : "interim",
      rawEvidenceRef: null,
    };
    post({ type: "STT_TRANSCRIPT", sessionId: session.sessionId, payload: correlated });
  }

  function forwardAction(session, envelope) {
    if (
      !owns(session) ||
      session.mode !== "action" ||
      !["starting", "running", "stopping"].includes(session.status)
    ) {
      return;
    }
    if (envelope?.type === "event") {
      const event = envelope.event;
      const providerType = event?.type === "provider" ? event.data?.type : null;
      let counter = null;
      let sampleEvery = 0;
      if (event?.type === "audio_receipt") {
        counter = "audioReceipts";
        sampleEvery = 50;
      } else if (providerType === "input.transcript" && event.data?.isFinal !== true) {
        counter = "interimInputTranscripts";
        sampleEvery = 25;
      } else if (providerType === "model.text.delta") {
        counter = "modelTextDeltas";
        sampleEvery = 0;
      } else if (providerType === "model.output_transcript" && event.data?.isFinal !== true) {
        counter = "interimOutputTranscripts";
        sampleEvery = 25;
      } else if (providerType === "output.audio.dropped") {
        counter = "droppedOutputAudio";
        sampleEvery = 50;
      }
      if (counter) {
        session.actionHighFrequency[counter] += 1;
        const observedCount = session.actionHighFrequency[counter];
        if (sampleEvery === 0 || (observedCount !== 1 && observedCount % sampleEvery !== 0)) {
          return;
        }
        envelope = {
          ...envelope,
          event: {
            ...event,
            extensionAggregate: { kind: counter, observedCount },
          },
        };
      }
    }
    const pending = postAsync({
      type: "ACTION_RELAY_EVENT",
      sessionId: session.sessionId,
      payload: envelope,
    });
    session.pendingActionPosts.add(pending);
    pending.finally(() => session.pendingActionPosts.delete(pending));
  }

  function forwardProviderTranscript(session, payload) {
    forward(session, payload);
    if (
      session.mode !== "action" ||
      !ACTION_CASCADE_ROUTES.has(session.action?.routeId) ||
      payload?.isFinal !== true ||
      typeof payload.text !== "string" ||
      !payload.text.trim()
    ) {
      return;
    }
    const identity =
      typeof payload.providerEventKey === "string" && payload.providerEventKey
        ? payload.providerEventKey
        : `${payload.provider || "provider"}:${payload.providerTurnId || session.sequences[payload.provider] || session.actionTranscriptOrder + 1}`;
    const prior = session.actionTranscriptParts.get(identity);
    session.actionTranscriptParts.set(identity, {
      order: prior?.order || ++session.actionTranscriptOrder,
      text: payload.text.replace(/\s+/g, " ").trim().slice(0, ACTION_TRANSCRIPT_MAX_CHARS),
    });
  }

  function stopMediaStream(stream) {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Continue releasing the remaining tracks if one is already invalid.
      }
    }
  }

  function feedPcmFrame(session, input, sourceSampleRate) {
    if (!owns(session) || session.status !== "running") return;
    const inputRms = Audio.rms(input);
    if (session.mode === "action") {
      if (session.actionSourceStartedAtMs === null) {
        if (inputRms <= TURN_COMMIT_RMS_THRESHOLD) return;
        try {
          const sourceStartedAtMs = Date.now();
          session.actionClient.sourceStarted(sourceStartedAtMs);
          session.actionSourceStartedAtMs = sourceStartedAtMs;
        } catch (error) {
          failSession(session, error, session.action?.routeId);
          return;
        }
      }
      session.actionSourceSamples += input.length;
      session.actionSourceSampleRate = sourceSampleRate;
    }
    const pcmBySampleRate = new Map();
    const frameHasSpeech = session.commitStates.size > 0 && inputRms > TURN_COMMIT_RMS_THRESHOLD;
    for (const client of session.pcmClients) {
      const commitState = session.commitStates.get(client);
      let sendFrame = true;
      let commitAfterFrame = false;
      if (commitState) {
        if (frameHasSpeech) {
          commitState.hasSpeech = true;
          commitState.silentSamples = 0;
        } else if (!commitState.hasSpeech) {
          sendFrame = false;
        } else {
          commitState.silentSamples += input.length;
          const silenceSamples = (sourceSampleRate * TURN_COMMIT_SILENCE_MS) / 1000;
          if (commitState.silentSamples >= silenceSamples) {
            commitAfterFrame = true;
            commitState.hasSpeech = false;
            commitState.silentSamples = 0;
          }
        }
      }
      if (!sendFrame) continue;
      const targetSampleRate =
        Number.isSafeInteger(client.pcmSampleRate) && client.pcmSampleRate > 0
          ? client.pcmSampleRate
          : Audio.TARGET_SAMPLE_RATE;
      let pcm = pcmBySampleRate.get(targetSampleRate);
      if (!pcm) {
        pcm = Audio.toPcm16(input, sourceSampleRate, targetSampleRate);
        pcmBySampleRate.set(targetSampleRate, pcm);
      }
      try {
        client.sendAudio(pcm);
        if (commitAfterFrame) client.commitAudio();
      } catch (error) {
        failSession(
          session,
          error,
          client === session.actionClient ? session.action?.routeId : client.name,
        );
        return;
      }
    }
  }

  function decodeBridgePcm(value) {
    if (
      typeof value !== "string" ||
      !value ||
      value.length > BRIDGE_MAX_PCM_BASE64_CHARS ||
      value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
    ) {
      return null;
    }
    try {
      const binary = atob(value);
      if (!binary.length || binary.length % 2 !== 0) return null;
      const input = new Float32Array(binary.length / 2);
      for (let index = 0; index < input.length; index++) {
        const low = binary.charCodeAt(index * 2);
        const high = binary.charCodeAt(index * 2 + 1);
        const unsigned = low | (high << 8);
        const signed = unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
        input[index] = signed < 0 ? signed / 0x8000 : signed / 0x7fff;
      }
      return input;
    } catch {
      return null;
    }
  }

  async function disconnectGraph(session) {
    if (session.processor) {
      try {
        session.processor.disconnect();
      } catch {
        // already disconnected
      }
      session.processor.onaudioprocess = null;
      session.processor = null;
    }
    if (session.sourceNode) {
      try {
        session.sourceNode.disconnect();
      } catch {
        // already disconnected
      }
      session.sourceNode = null;
    }
    if (session.mediaStream) {
      for (const track of session.mediaStream.getTracks()) {
        const handler = session.trackHandlers.get(track);
        if (handler && track.removeEventListener) {
          track.removeEventListener("ended", handler);
        }
      }
      stopMediaStream(session.mediaStream);
      session.trackHandlers.clear();
      session.mediaStream = null;
    }
    if (session.audioContext) {
      const context = session.audioContext;
      session.audioContext = null;
      await Promise.resolve(context.close()).catch(() => {});
    }
  }

  async function disconnectAudioCheck(check) {
    if (check.sampleTimer !== null) {
      clearInterval(check.sampleTimer);
      check.sampleTimer = null;
    }
    if (check.finishTimer !== null) {
      clearTimeout(check.finishTimer);
      check.finishTimer = null;
    }
    if (check.rejectMeasurement) {
      const reject = check.rejectMeasurement;
      check.rejectMeasurement = null;
      reject(new Error(check.failure || "audio_check_cancelled"));
    }
    if (check.analyserNode) {
      try {
        check.analyserNode.disconnect();
      } catch {
        // already disconnected
      }
      check.analyserNode = null;
    }
    if (check.sourceNode) {
      try {
        check.sourceNode.disconnect();
      } catch {
        // already disconnected
      }
      check.sourceNode = null;
    }
    if (check.mediaStream) {
      for (const track of check.mediaStream.getTracks()) {
        const handler = check.trackHandlers.get(track);
        if (handler && track.removeEventListener) {
          track.removeEventListener("ended", handler);
        }
      }
      stopMediaStream(check.mediaStream);
      check.trackHandlers.clear();
      check.mediaStream = null;
    }
    if (check.audioContext) {
      const context = check.audioContext;
      check.audioContext = null;
      await Promise.resolve(context.close()).catch(() => {});
    }
  }

  function teardownAudioCheck(check, reason) {
    if (check.teardownPromise) return check.teardownPromise;
    check.status = "stopping";
    check.failure ||= reason === "audio_check_complete" ? null : reason;
    check.controller.abort();
    check.teardownPromise = disconnectAudioCheck(check).then(() => {
      if (ownsAudioCheck(check)) activeAudioCheck = null;
    });
    return check.teardownPromise;
  }

  function failAudioCheck(check, reason) {
    if (!ownsAudioCheck(check) || !["starting", "running"].includes(check.status)) return;
    check.failure = audioCheckError(reason);
    teardownAudioCheck(check, check.failure).catch(() => {});
  }

  function measureAudioCheck(check) {
    const samples = new Float32Array(check.analyserNode.fftSize);
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      check.rejectMeasurement = reject;
      const sample = () => {
        try {
          assertAudioCheckActive(check);
          check.analyserNode.getFloatTimeDomainData(samples);
          check.maxRms = Math.max(check.maxRms, Audio.rms(samples));
          check.frameCount += 1;
        } catch (error) {
          check.failure ||= audioCheckError(error);
          reject(new Error(check.failure));
        }
      };
      sample();
      if (check.failure) return;
      check.sampleTimer = setInterval(sample, AUDIO_CHECK_SAMPLE_INTERVAL_MS);
      check.finishTimer = setTimeout(() => {
        sample();
        if (check.failure) return;
        clearInterval(check.sampleTimer);
        check.sampleTimer = null;
        check.finishTimer = null;
        check.rejectMeasurement = null;
        resolve(Audio.summarizeAudioHealth(Date.now() - startedAt, check.frameCount, check.maxRms));
      }, AUDIO_CHECK_DURATION_MS);
    });
  }

  function teardown(session, finalize) {
    if (session.teardownPromise) {
      return session.teardownPromise;
    }
    session.teardownPromise = (async () => {
      session.status = "stopping";
      const gracefulAction = finalize && session.mode === "action";
      if (!gracefulAction) session.controller.abort();
      const clients = session.clients.splice(0);
      let finalized = true;
      if (gracefulAction) {
        const actionClient = session.actionClient;
        const perceptionClients = clients.filter((client) => client !== actionClient);
        const perceptionResults = await Promise.allSettled(
          perceptionClients.map((client) =>
            Promise.resolve(client.close({ timeoutMs: FINALIZE_TIMEOUT_MS })),
          ),
        );
        finalized = perceptionResults.every(
          (result) => result.status === "fulfilled" && result.value?.timedOut !== true,
        );
        if (
          finalized &&
          ACTION_CASCADE_ROUTES.has(session.action?.routeId) &&
          !session.actionTranscriptSubmitted
        ) {
          const transcript = [...session.actionTranscriptParts.values()]
            .sort((left, right) => left.order - right.order)
            .map((entry) => entry.text)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(-ACTION_TRANSCRIPT_MAX_CHARS);
          const endMs =
            session.actionSourceSampleRate > 0
              ? Math.round((session.actionSourceSamples * 1000) / session.actionSourceSampleRate)
              : 0;
          if (!transcript || endMs < session.action.decisionAnchor.endMs) {
            finalized = false;
            session.failure ||= "action_transcript_incomplete";
          } else {
            try {
              actionClient.finishInput();
              actionClient.sendFinalTranscript({ text: transcript, startMs: 0, endMs });
              session.actionTranscriptSubmitted = true;
            } catch {
              finalized = false;
              session.failure ||= "action_transcript_submit_failed";
            }
          }
        }
        if (finalized && actionClient) {
          const actionResult = await Promise.resolve(
            actionClient.close({ timeoutMs: ACTION_FINALIZE_TIMEOUT_MS }),
          ).catch(() => ({ timedOut: true }));
          finalized = actionResult?.timedOut !== true;
        } else if (actionClient) {
          actionClient.abort();
        }
        if (!actionClient) finalized = false;
        if (!finalized) session.failure ||= "action_drain_failed";
      } else if (finalize) {
        await Promise.allSettled(
          clients.map((client) =>
            Promise.resolve(
              client.close({
                timeoutMs: FINALIZE_TIMEOUT_MS,
              }),
            ),
          ),
        );
      } else {
        for (const client of clients) {
          try {
            if (client.abort) client.abort();
            else client.close({ timeoutMs: 0 });
          } catch {
            // best-effort failure cleanup
          }
        }
      }
      if (gracefulAction) session.controller.abort();
      if (session.pendingActionPosts.size) {
        let timer;
        await Promise.race([
          Promise.allSettled([...session.pendingActionPosts]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, ACTION_POST_DRAIN_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
      }
      session.actionClient = null;
      await disconnectGraph(session);
      if (owns(session)) {
        activeSession = null;
      }
      return finalized;
    })();
    return session.teardownPromise;
  }

  function failSession(session, error, provider) {
    if (!owns(session) || !["starting", "running"].includes(session.status)) {
      return;
    }
    const wasRunning = session.status === "running";
    const message = provider ? `${provider}: ${errorText(error)}` : errorText(error);
    session.failure = message;
    session.status = "error";
    session.controller.abort();
    if (wasRunning) {
      post({
        type: "STT_SESSION_FAILED",
        sessionId: session.sessionId,
        provider: provider || null,
        error: message,
      });
    }
    teardown(session, false).catch(() => {});
  }

  async function start(message) {
    if (activeAudioCheck) {
      return { ok: false, sessionId: message.sessionId, error: "audio_check_busy" };
    }
    if (activeSession) {
      if (activeSession.sessionId === message.sessionId && activeSession.startPromise) {
        return activeSession.startPromise;
      }
      await teardown(activeSession, false);
    }

    const session = {
      sessionId: message.sessionId,
      meetingCode: message.meetingCode,
      tabId: message.tabId,
      inputKind: message.bridgeInput ? "meet-page-pcm16" : "meet-tab-audio",
      bridgeInput: message.bridgeInput === true,
      bridgeRunId: message.bridgeInput ? message.bridgeRunId : null,
      expectedBridgeSequence: 1,
      bridgeSampleRate: null,
      bridgeSamples: 0,
      mode: message.action ? "action" : "transcription",
      action: message.action || null,
      status: "starting",
      controller: new AbortController(),
      clients: [],
      providers: {},
      mediaStream: null,
      audioContext: null,
      sourceNode: null,
      processor: null,
      trackHandlers: new Map(),
      teardownPromise: null,
      startPromise: null,
      failure: null,
      sequences: Object.fromEntries((message.engines || []).map((engine) => [engine, 0])),
      pcmClients: [],
      commitStates: new Map(),
      pendingActionPosts: new Set(),
      actionClient: null,
      actionTranscriptParts: new Map(),
      actionTranscriptOrder: 0,
      actionTranscriptSubmitted: false,
      actionSourceSamples: 0,
      actionSourceSampleRate: null,
      actionSourceStartedAtMs: null,
      actionHighFrequency: {
        audioReceipts: 0,
        interimInputTranscripts: 0,
        modelTextDeltas: 0,
        interimOutputTranscripts: 0,
        droppedOutputAudio: 0,
      },
    };
    activeSession = session;

    session.startPromise = (async () => {
      try {
        if (!session.bridgeInput) {
          const mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: message.streamId,
              },
            },
          });
          try {
            assertStarting(session);
          } catch (error) {
            // STOP can finish while the browser is still resolving permission or
            // capture setup. Tracks returned afterward are not owned by the
            // already-completed teardown, so release them here.
            stopMediaStream(mediaStream);
            throw error;
          }
          session.mediaStream = mediaStream;

          for (const track of session.mediaStream.getTracks()) {
            const onEnded = () => failSession(session, "capture_track_ended", null);
            session.trackHandlers.set(track, onEnded);
            if (track.addEventListener) track.addEventListener("ended", onEnded);
          }

          const graphSampleRate =
            session.mode === "action"
              ? Math.max(
                  Audio.TARGET_SAMPLE_RATE,
                  ActionRelay?.inputSampleRateFor(message.action?.routeId) ||
                    Audio.TARGET_SAMPLE_RATE,
                )
              : Math.max(
                  Audio.TARGET_SAMPLE_RATE,
                  ...message.engines.map((engine) => {
                    const sampleRate = providers[engine]?.INPUT_SAMPLE_RATE;
                    return Number.isSafeInteger(sampleRate) && sampleRate > 0
                      ? sampleRate
                      : Audio.TARGET_SAMPLE_RATE;
                  }),
                );
          session.audioContext = new AudioContext({ sampleRate: graphSampleRate });
          if (
            !Number.isFinite(session.audioContext.sampleRate) ||
            session.audioContext.sampleRate < graphSampleRate
          ) {
            throw new Error("audio_graph_sample_rate_unavailable");
          }
          if (session.audioContext.state === "suspended") {
            await session.audioContext.resume();
          }
          assertStarting(session);
          session.sourceNode = session.audioContext.createMediaStreamSource(session.mediaStream);
          // Tab capture mutes normal playback; restore it through this graph.
          session.sourceNode.connect(session.audioContext.destination);
        }

        if (session.mode === "action") {
          if (!ActionRelay) throw new Error("action_relay_unavailable");
          const client = await ActionRelay.createClient({
            url: message.action.relayUrl,
            routeId: message.action.routeId,
            runId: message.action.runId,
            sessionId: session.sessionId,
            fixtureId: message.action.fixtureId,
            decisionAnchor: message.action.decisionAnchor,
            allowedCalls: message.action.allowedCalls,
            signal: session.controller.signal,
            onEvent: (envelope) => forwardAction(session, envelope),
            onComplete: (envelope) => forwardAction(session, envelope),
            onError: (error, details) => {
              if (details?.fatal === true) failSession(session, error, message.action.routeId);
            },
            onClose: (details) => {
              if (["starting", "running"].includes(session.status)) {
                const suffix = details && details.code ? ` (${details.code})` : "";
                failSession(session, `action_relay_closed${suffix}`, message.action.routeId);
              }
            },
          });
          assertStarting(session);
          session.clients.push(client);
          session.actionClient = client;
          session.providers[message.action.routeId] = {
            status: "ready",
            model: client.model,
            ...(client.backendModel ? { backendModel: client.backendModel } : {}),
            transport: client.audioTransport,
            inputKind: client.inputKind,
            pcmSampleRate: client.pcmSampleRate,
          };
        }

        const clientPromises = message.engines.map(async (engine) => {
          const provider = providers[engine];
          const apiKey = message.keys && message.keys[engine];
          if (!provider || !apiKey) {
            throw new Error(`${engine}: provider_not_configured`);
          }
          const providerSampleRate =
            Number.isSafeInteger(provider.INPUT_SAMPLE_RATE) && provider.INPUT_SAMPLE_RATE > 0
              ? provider.INPUT_SAMPLE_RATE
              : Audio.TARGET_SAMPLE_RATE;
          const client = await provider.createClient({
            apiKey,
            sampleRate: providerSampleRate,
            ...(session.mode === "action" && message.action?.perceptionEngine === engine
              ? { model: message.action.perceptionModel }
              : {}),
            mediaStream: session.mediaStream,
            signal: session.controller.signal,
            onTranscript: (payload) => forwardProviderTranscript(session, payload),
            onError: (error) => failSession(session, error, engine),
            onClose: (details) => {
              if (["starting", "running"].includes(session.status)) {
                const suffix = details && details.code ? ` (${details.code})` : "";
                failSession(session, `provider_connection_closed${suffix}`, engine);
              }
            },
          });
          try {
            assertStarting(session);
          } catch (error) {
            // A second provider can fail while this connection is becoming
            // ready. It has not entered session.clients yet, so release it
            // explicitly rather than leaving a partial compare session open.
            if (client.abort) client.abort();
            else client.close({ timeoutMs: 0 });
            throw error;
          }
          session.clients.push(client);
          session.providers[engine] = {
            status: "ready",
            ...(typeof client.model === "string" ? { model: client.model } : {}),
            ...(typeof client.audioTransport === "string"
              ? { transport: client.audioTransport }
              : {}),
            ...(typeof client.inputKind === "string" ? { inputKind: client.inputKind } : {}),
            ...(typeof client.speakerLabels === "boolean"
              ? { speakerLabels: client.speakerLabels }
              : {}),
            ...(Number.isSafeInteger(client.pcmSampleRate) && client.pcmSampleRate > 0
              ? { pcmSampleRate: client.pcmSampleRate }
              : {}),
          };
          return client;
        });
        await Promise.all(clientPromises);
        assertStarting(session);

        session.pcmClients = session.clients.filter(
          (client) => client.audioTransport !== "webrtc-track",
        );
        if (session.bridgeInput && session.pcmClients.length !== session.clients.length) {
          throw new Error("bridge_transport_unsupported");
        }
        session.commitStates = new Map(
          session.pcmClients
            .filter((client) => typeof client.commitAudio === "function")
            .map((client) => [client, { hasSpeech: false, silentSamples: 0 }]),
        );
        if (!session.bridgeInput && session.pcmClients.length) {
          // ScriptProcessor remains a compatibility bridge until AudioWorklet
          // work is scoped. WebRTC-track providers consume the captured track
          // directly and must never receive a duplicate PCM feed.
          session.processor = session.audioContext.createScriptProcessor(4096, 1, 1);
          session.processor.onaudioprocess = (event) => {
            const input = event.inputBuffer.getChannelData(0);
            feedPcmFrame(session, input, session.audioContext.sampleRate);
          };
          session.sourceNode.connect(session.processor);
          session.processor.connect(session.audioContext.destination);
        }
        session.status = "running";
        return {
          ok: true,
          sessionId: session.sessionId,
          providers: { ...session.providers },
          ...(session.mode === "action"
            ? {
                action: {
                  status: "ready",
                  routeId: message.action.routeId,
                  runId: message.action.runId,
                  inputSampleRate: session.clients[0]?.pcmSampleRate,
                  model: session.actionClient?.model,
                  ...(session.actionClient?.backendModel
                    ? { backendModel: session.actionClient.backendModel }
                    : {}),
                },
              }
            : {}),
        };
      } catch (error) {
        const messageText = session.failure || errorText(error);
        await teardown(session, false);
        return { ok: false, sessionId: session.sessionId, error: messageText };
      }
    })();
    return session.startPromise;
  }

  async function startAudioCheck(message) {
    if (activeSession) {
      return { ok: false, requestId: message.requestId, error: "stt_busy" };
    }
    if (activeAudioCheck) {
      if (activeAudioCheck.requestId === message.requestId && activeAudioCheck.startPromise) {
        return activeAudioCheck.startPromise;
      }
      return { ok: false, requestId: message.requestId, error: "audio_check_busy" };
    }

    const check = {
      requestId: message.requestId,
      tabId: message.tabId,
      status: "starting",
      controller: new AbortController(),
      mediaStream: null,
      audioContext: null,
      sourceNode: null,
      analyserNode: null,
      trackHandlers: new Map(),
      sampleTimer: null,
      finishTimer: null,
      rejectMeasurement: null,
      frameCount: 0,
      maxRms: 0,
      failure: null,
      teardownPromise: null,
      startPromise: null,
    };
    activeAudioCheck = check;

    check.startPromise = (async () => {
      try {
        let mediaStream;
        try {
          mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: message.streamId,
              },
            },
          });
        } catch {
          throw new Error("capture_unavailable");
        }
        try {
          assertAudioCheckActive(check);
        } catch (error) {
          stopMediaStream(mediaStream);
          throw error;
        }
        check.mediaStream = mediaStream;
        for (const track of mediaStream.getTracks()) {
          const onEnded = () => failAudioCheck(check, "capture_track_ended");
          check.trackHandlers.set(track, onEnded);
          if (track.addEventListener) track.addEventListener("ended", onEnded);
        }

        try {
          check.audioContext = new AudioContext();
          if (check.audioContext.state === "suspended") await check.audioContext.resume();
          assertAudioCheckActive(check);
          check.sourceNode = check.audioContext.createMediaStreamSource(mediaStream);
          check.analyserNode = check.audioContext.createAnalyser();
          check.analyserNode.fftSize = 2048;
          check.sourceNode.connect(check.analyserNode);
          // chrome.tabCapture mutes normal tab playback. This connection restores it
          // for the complete bounded check and is removed during every teardown.
          check.sourceNode.connect(check.audioContext.destination);
        } catch (error) {
          if (audioCheckError(error) === "audio_check_cancelled") throw error;
          throw new Error("audio_graph_unavailable");
        }

        check.status = "running";
        const result = await measureAudioCheck(check);
        assertAudioCheckActive(check);
        return { ok: true, requestId: check.requestId, result };
      } catch (error) {
        check.failure ||= audioCheckError(error);
        return {
          ok: false,
          requestId: check.requestId,
          error: check.failure,
        };
      } finally {
        await teardownAudioCheck(check, check.failure || "audio_check_complete");
      }
    })();
    return check.startPromise;
  }

  async function stop(message) {
    const session = activeSession;
    if (!session || session.sessionId !== message.sessionId) {
      return { ok: true, sessionId: message.sessionId, stale: true };
    }
    session.status = "stopping";
    const finalized = await teardown(session, true);
    return {
      ok: finalized,
      sessionId: message.sessionId,
      ...(finalized ? {} : { error: session.failure || "action_drain_failed" }),
    };
  }

  function actionCommunicationDelivered(message) {
    const session = activeSession;
    const client = session?.actionClient;
    if (
      !session ||
      session.mode !== "action" ||
      session.sessionId !== message.sessionId ||
      !["running", "stopping"].includes(session.status) ||
      typeof client?.communicationDelivered !== "function"
    ) {
      return { ok: false, sessionId: message.sessionId, error: "action_session_mismatch" };
    }
    const accepted = client.communicationDelivered(message.eventId, message.deliveredAtMs);
    return { ok: accepted, sessionId: message.sessionId, eventId: message.eventId };
  }

  function actionSnapshot(message) {
    const session = activeSession;
    const client = session?.actionClient;
    if (
      !session ||
      session.mode !== "action" ||
      session.sessionId !== message.sessionId ||
      typeof client?.requestSnapshot !== "function"
    ) {
      return { ok: false, sessionId: message.sessionId, error: "action_session_mismatch" };
    }
    client.requestSnapshot();
    return { ok: true, sessionId: message.sessionId };
  }

  function actionFinalTranscript(message) {
    const session = activeSession;
    const client = session?.actionClient;
    if (
      !session ||
      session.mode !== "action" ||
      session.sessionId !== message.sessionId ||
      session.status !== "running" ||
      typeof client?.finishInput !== "function" ||
      typeof client?.sendFinalTranscript !== "function"
    ) {
      return { ok: false, sessionId: message.sessionId, error: "action_session_mismatch" };
    }
    client.finishInput();
    const sequence = client.sendFinalTranscript({
      text: message.text,
      startMs: message.startMs,
      endMs: message.endMs,
    });
    session.actionTranscriptSubmitted = true;
    return { ok: true, sessionId: message.sessionId, sequence };
  }

  function bridgePcm(message) {
    const session = activeSession;
    if (
      !session ||
      !session.bridgeInput ||
      session.sessionId !== message.sessionId ||
      session.bridgeRunId !== message.runId ||
      session.status !== "running"
    ) {
      return { ok: false, sessionId: message.sessionId, error: "bridge_session_mismatch" };
    }
    if (
      !Number.isSafeInteger(message.sequence) ||
      message.sequence !== session.expectedBridgeSequence
    ) {
      failSession(session, "bridge_sequence_invalid", null);
      return { ok: false, sessionId: message.sessionId, error: "bridge_sequence_invalid" };
    }
    if (
      !Number.isSafeInteger(message.sampleRate) ||
      message.sampleRate < 8000 ||
      message.sampleRate > 96000 ||
      (session.bridgeSampleRate !== null && session.bridgeSampleRate !== message.sampleRate)
    ) {
      failSession(session, "bridge_sample_rate_invalid", null);
      return { ok: false, sessionId: message.sessionId, error: "bridge_sample_rate_invalid" };
    }
    const input = decodeBridgePcm(message.pcmBase64);
    if (!input) {
      failSession(session, "bridge_pcm_invalid", null);
      return { ok: false, sessionId: message.sessionId, error: "bridge_pcm_invalid" };
    }
    const nextSamples = session.bridgeSamples + input.length;
    if (nextSamples > (message.sampleRate * BRIDGE_MAX_DURATION_MS) / 1000) {
      failSession(session, "bridge_duration_exceeded", null);
      return { ok: false, sessionId: message.sessionId, error: "bridge_duration_exceeded" };
    }
    session.bridgeSampleRate = message.sampleRate;
    session.bridgeSamples = nextSamples;
    session.expectedBridgeSequence += 1;
    feedPcmFrame(session, input, message.sampleRate);
    return { ok: true, sessionId: session.sessionId, sequence: message.sequence };
  }

  async function stopAudioCheck(message) {
    const check = activeAudioCheck;
    if (!check || check.requestId !== message.requestId) {
      return { ok: true, requestId: message.requestId, stale: true };
    }
    await teardownAudioCheck(check, "audio_check_cancelled");
    return { ok: true, requestId: message.requestId };
  }

  function status() {
    if (!activeSession) {
      return { ok: true, session: null };
    }
    return {
      ok: true,
      session: {
        sessionId: activeSession.sessionId,
        status: activeSession.status,
        providers: { ...activeSession.providers },
        ...(activeSession.mode === "action"
          ? {
              mode: "action",
              action: {
                routeId: activeSession.action.routeId,
                runId: activeSession.action.runId,
              },
            }
          : {}),
      },
    };
  }

  function audioCheckStatus() {
    if (!activeAudioCheck) return { ok: true, check: null };
    return {
      ok: true,
      check: {
        requestId: activeAudioCheck.requestId,
        tabId: activeAudioCheck.tabId,
        status: activeAudioCheck.status,
      },
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.target !== "offscreen") {
      return false;
    }
    let operation = null;
    if (message.type === "START") operation = start(message);
    if (message.type === "STOP") operation = stop(message);
    if (message.type === "BRIDGE_PCM") operation = Promise.resolve(bridgePcm(message));
    if (message.type === "ACTION_COMMUNICATION_DELIVERED") {
      operation = Promise.resolve(actionCommunicationDelivered(message));
    }
    if (message.type === "ACTION_SNAPSHOT") operation = Promise.resolve(actionSnapshot(message));
    if (message.type === "ACTION_FINAL_TRANSCRIPT") {
      operation = Promise.resolve(actionFinalTranscript(message));
    }
    if (message.type === "STATUS") operation = Promise.resolve(status());
    if (message.type === "AUDIO_CHECK_CAPTURE") operation = startAudioCheck(message);
    if (message.type === "AUDIO_CHECK_CANCEL") operation = stopAudioCheck(message);
    if (message.type === "AUDIO_CHECK_STATUS") operation = Promise.resolve(audioCheckStatus());
    if (!operation) {
      return false;
    }
    operation
      .then((result) => sendResponse(result))
      .catch((error) =>
        sendResponse({ ok: false, sessionId: message.sessionId, error: errorText(error) }),
      );
    return true;
  });
})();
