/**
 * MAIN-world, document-start Meet audio bridge. It is inert unless a bounded
 * same-origin sessionStorage activation record was installed before navigation.
 */
(function () {
  "use strict";

  const ACTIVATION_KEY = "usefulnote.meetAudioBridge.v1";
  const ACTIVATION_MARKER = "usefulnote-meet-audio-activation-v1";
  const MESSAGE_MARKER = "usefulnote-meet-audio-bridge-v1";
  const SOURCE_MARKER =
    "sha256:" + "e014da671bc97b41bc75d4e58bdd819aff2eed863d244419fde629e82004a727";
  const GLOBAL_NAME = "__usefulNoteMeetAudioBridge";
  const MAX_ACTIVATION_AHEAD_MS = 15 * 60 * 1000;
  const MAX_DURATION_MS = 5 * 60 * 1000;
  const MAX_PCM_BASE64_CHARS = 32768;
  const MAX_WAV_CHUNK_BASE64_CHARS = 65536;
  const MAX_WAV_BYTES = 24 * 1024 * 1024;
  const MAX_SPEAKER_AUDIO_SENDERS = 4;
  const MAX_LISTENER_OUTPUT_TAP_SOURCES = 8;
  const MAX_LISTENER_OUTPUT_TAP_TARGETS = 4;
  // Controlled-prototype listener compensation; PCM conversion still clamps to [-1, 1].
  const LISTENER_INPUT_GAIN = 4;
  // Diagnostic only: 0.005 is above numerical/graph noise but below ordinary speech energy.
  const LISTENER_NON_SILENT_RMS_THRESHOLD = 0.005;
  const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
  const MEET_PATH_RE = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
  const SHA256_RE = /^[a-f0-9]{64}$/i;

  function readActivation() {
    let value;
    try {
      value = JSON.parse(sessionStorage.getItem(ACTIVATION_KEY) || "null");
    } catch {
      try {
        sessionStorage.removeItem(ACTIVATION_KEY);
      } catch {
        // Inert if storage is unavailable.
      }
      return null;
    }
    const now = Date.now();
    if (
      !value ||
      value.marker !== ACTIVATION_MARKER ||
      !ID_RE.test(value.runId || "") ||
      !["listener", "speaker"].includes(value.mode) ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= now ||
      value.expiresAt > now + MAX_ACTIVATION_AHEAD_MS ||
      value.meetingPath !== location.pathname ||
      !MEET_PATH_RE.test(value.meetingPath) ||
      !Number.isSafeInteger(value.maxDurationMs) ||
      value.maxDurationMs < 1000 ||
      value.maxDurationMs > MAX_DURATION_MS ||
      (value.mode === "speaker" && !SHA256_RE.test(value.expectedSha256 || ""))
    ) {
      if (value) {
        try {
          sessionStorage.removeItem(ACTIVATION_KEY);
        } catch {
          // Inert if storage is unavailable.
        }
      }
      return null;
    }
    return {
      runId: value.runId,
      mode: value.mode,
      expiresAt: value.expiresAt,
      meetingPath: value.meetingPath,
      maxDurationMs: value.maxDurationMs,
      expectedSha256: value.mode === "speaker" ? String(value.expectedSha256).toLowerCase() : null,
    };
  }

  const activation = readActivation();
  if (!activation || window[GLOBAL_NAME]) return;

  const state = {
    runId: activation.runId,
    mode: activation.mode,
    state: "hooking",
    error: null,
    sessionId: null,
    backgroundReady: false,
    sequence: 0,
    frameCount: 0,
    nonSilentFrameCount: 0,
    lastRms: 0,
    peakRms: 0,
    awaitingOutputTap: false,
    startedAt: null,
    cleaned: false,
  };
  const peerConnections = new Set();
  const observedTrackIds = new Set();
  const observedTracks = new Set();
  const trackEndHandlers = new Map();
  const peerTrackHandlers = new Map();
  const sourceNodes = new Set();
  const ownedTracks = new Set();
  const speakerTrackIds = new Set();
  const outputTapCandidates = new Map();
  const outputTapTargets = new Set();
  const outputTapSources = new Set();
  const outputTapEdges = new Map();
  const outputTapSourceTargets = new Map();
  const outputTapDestinations = new Map();
  const wavChunks = [];
  let wavBytes = 0;
  let expectedWavSequence = 1;
  let decodedAudio = null;
  let audioContext = null;
  let mixNode = null;
  let processorNode = null;
  let outputSilencer = null;
  let speakerDestination = null;
  let speakerSource = null;
  let nativePeerConnection = null;
  let wrappedPeerConnection = null;
  let peerConnectionWindowState = null;
  let peerConnectionPrototype = null;
  let nativeSetRemoteDescriptionDescriptor = null;
  let wrappedSetRemoteDescription = null;
  let audioNodePrototype = null;
  let nativeAudioConnectDescriptor = null;
  let nativeAudioDisconnectDescriptor = null;
  let nativeAudioDisconnect = null;
  let wrappedAudioConnect = null;
  let wrappedAudioDisconnect = null;
  let nativeGetUserMedia = null;
  let wrappedGetUserMedia = null;
  let expiryTimer = null;

  function activationExpired() {
    return Date.now() >= activation.expiresAt;
  }

  function sanitizedError(value) {
    return [
      "audio_context_unavailable",
      "audio_decode_failed",
      "audio_duration_invalid",
      "audio_hash_mismatch",
      "audio_not_loaded",
      "audio_sequence_invalid",
      "audio_size_exceeded",
      "audio_wav_invalid",
      "background_not_ready",
      "bridge_expired",
      "bridge_not_joined",
      "bridge_start_repeated",
      "document_start_hook_failed",
      "listener_audio_unavailable",
      "listener_duration_exceeded",
      "listener_output_tap_unavailable",
      "pcm_encode_failed",
      "speaker_sender_invalid",
    ].includes(value)
      ? value
      : "bridge_failed";
  }

  function post(type, fields = {}) {
    const message = {
      marker: MESSAGE_MARKER,
      direction: "main-to-content",
      type,
      runId: activation.runId,
      mode: activation.mode,
      ...fields,
      sourceMarker: SOURCE_MARKER,
    };
    window.postMessage(message, location.origin);
  }

  function reportState(nextState, error) {
    state.state = nextState;
    state.error = error ? sanitizedError(error) : null;
    post("BRIDGE_STATUS", {
      sessionId: state.sessionId,
      state: state.state,
      ...(state.error ? { error: state.error } : {}),
    });
  }

  function fail(error) {
    reportState("error", error);
    return { ok: false, error: state.error };
  }

  function validId(value) {
    return typeof value === "string" && ID_RE.test(value);
  }

  function decodeBase64(value, maxChars) {
    if (
      typeof value !== "string" ||
      !value ||
      value.length > maxChars ||
      value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
    ) {
      return null;
    }
    try {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      return bytes;
    } catch {
      return null;
    }
  }

  function encodePcm16(input) {
    if (!input || input.length * 2 > (MAX_PCM_BASE64_CHARS * 3) / 4) return null;
    try {
      const bytes = new Uint8Array(input.length * 2);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < input.length; index++) {
        const sample = Math.max(-1, Math.min(1, input[index]));
        view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      }
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const encoded = btoa(binary);
      return encoded.length <= MAX_PCM_BASE64_CHARS ? encoded : null;
    } catch {
      return null;
    }
  }

  function ensureAudioContext() {
    if (audioContext) return audioContext;
    const Constructor = window.AudioContext || window.webkitAudioContext;
    if (typeof Constructor !== "function") throw new Error("audio_context_unavailable");
    audioContext = new Constructor();
    return audioContext;
  }

  function resetListenerEnergy() {
    state.frameCount = 0;
    state.nonSilentFrameCount = 0;
    state.lastRms = 0;
    state.peakRms = 0;
  }

  function recordListenerEnergy(input) {
    let sumSquares = 0;
    for (const value of input || []) {
      const sample = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
      sumSquares += sample * sample;
    }
    const rawRms = input?.length ? Math.sqrt(sumSquares / input.length) : 0;
    const rms = Math.max(0, Math.min(1, Math.round(rawRms * 1000000) / 1000000));
    state.frameCount = Math.min(Number.MAX_SAFE_INTEGER, state.frameCount + 1);
    if (rms >= LISTENER_NON_SILENT_RMS_THRESHOLD) {
      state.nonSilentFrameCount = Math.min(Number.MAX_SAFE_INTEGER, state.nonSilentFrameCount + 1);
    }
    state.lastRms = rms;
    state.peakRms = Math.max(state.peakRms, rms);
  }

  function ensureListenerGraph() {
    const context = ensureAudioContext();
    if (mixNode) return context;
    mixNode = context.createGain();
    mixNode.gain.value = LISTENER_INPUT_GAIN;
    processorNode = context.createScriptProcessor(4096, 1, 1);
    outputSilencer = context.createGain();
    outputSilencer.gain.value = 0;
    mixNode.connect(processorNode);
    processorNode.connect(outputSilencer);
    outputSilencer.connect(context.destination);
    processorNode.onaudioprocess = (event) => {
      if (state.state !== "running" || !state.sessionId) return;
      if (Date.now() - state.startedAt > activation.maxDurationMs) {
        fail("listener_duration_exceeded");
        void cleanup();
        return;
      }
      const input = event.inputBuffer.getChannelData(0);
      const pcmBase64 = encodePcm16(input);
      if (!pcmBase64) {
        fail("pcm_encode_failed");
        void cleanup();
        return;
      }
      recordListenerEnergy(input);
      state.sequence += 1;
      post("BRIDGE_PCM", {
        sessionId: state.sessionId,
        state: "chunk",
        sequence: state.sequence,
        sampleRate: context.sampleRate,
        pcmBase64,
      });
    };
    return context;
  }

  function observeAudioTrack(track, { connectToMix = false } = {}) {
    if (
      activation.mode !== "listener" ||
      !track ||
      track.kind !== "audio" ||
      track.readyState === "ended" ||
      observedTracks.has(track) ||
      (track.id && observedTrackIds.has(track.id))
    ) {
      return false;
    }
    if (connectToMix && !ownedTracks.has(track)) return false;
    let source = null;
    if (connectToMix) {
      const context = ensureListenerGraph();
      const stream = new MediaStream([track]);
      source = context.createMediaStreamSource(stream);
      source.connect(mixNode);
      sourceNodes.add(source);
    }
    observedTracks.add(track);
    if (track.id) observedTrackIds.add(track.id);
    const onEnded = () => {
      if (source) {
        try {
          source.disconnect();
        } catch {
          // already disconnected
        }
        sourceNodes.delete(source);
      }
      observedTracks.delete(track);
      if (track.id) observedTrackIds.delete(track.id);
      if (track.removeEventListener) track.removeEventListener("ended", onEnded);
      trackEndHandlers.delete(track);
    };
    if (track.addEventListener) {
      track.addEventListener("ended", onEnded);
      trackEndHandlers.set(track, onEnded);
    }
    return true;
  }

  function isWindowInstance(value, constructorName) {
    const Constructor = window[constructorName];
    if (typeof Constructor !== "function" || !value) return false;
    try {
      return value instanceof Constructor;
    } catch {
      return false;
    }
  }

  function discardOutputTapDestination(context, entry) {
    if (!entry) return;
    outputTapDestinations.delete(context);
    ownedTracks.delete(entry.track);
    try {
      entry.track.stop();
    } catch {
      // The bridge-owned destination track may already have ended.
    }
    try {
      entry.node.disconnect();
    } catch {
      // The bridge-owned destination has no required outbound edge.
    }
  }

  function ensureOutputTapDestination(context) {
    const existing = outputTapDestinations.get(context);
    if (existing) return existing;
    if (!context || typeof context.createMediaStreamDestination !== "function") return null;

    const node = context.createMediaStreamDestination();
    const track = node?.stream?.getAudioTracks?.()[0];
    if (!node || !track || track.kind !== "audio" || track.readyState === "ended") {
      try {
        track?.stop();
      } catch {
        // Invalid bridge-owned destination tracks are best-effort released.
      }
      return null;
    }

    const entry = { node, track };
    outputTapDestinations.set(context, entry);
    ownedTracks.add(track);
    try {
      if (!observeAudioTrack(track, { connectToMix: true }) && !observedTracks.has(track)) {
        discardOutputTapDestination(context, entry);
        return null;
      }
    } catch {
      discardOutputTapDestination(context, entry);
      return null;
    }
    return entry;
  }

  function reportOutputTapAvailable() {
    if (!state.awaitingOutputTap) return;
    state.awaitingOutputTap = false;
    reportState(state.startedAt !== null && state.sessionId ? "running" : "ready");
  }

  function reportOutputTapUnavailable() {
    if (state.cleaned || outputTapSources.size || !["ready", "running"].includes(state.state)) {
      return;
    }
    state.awaitingOutputTap = true;
    reportState("ready", "listener_output_tap_unavailable");
  }

  function teeOutputTapSource(source, target) {
    if (outputTapSources.has(source)) {
      let targets = outputTapSourceTargets.get(source);
      if (!targets) {
        targets = new Set();
        outputTapSourceTargets.set(source, targets);
      }
      targets.add(target);
      return true;
    }
    if (
      outputTapSources.size >= MAX_LISTENER_OUTPUT_TAP_SOURCES ||
      !nativeAudioConnectDescriptor?.value
    ) {
      return false;
    }
    const entry = ensureOutputTapDestination(source?.context);
    if (!entry) return false;
    try {
      Reflect.apply(nativeAudioConnectDescriptor.value, source, [entry.node]);
    } catch {
      return false;
    }
    outputTapSources.add(source);
    outputTapEdges.set(source, entry.node);
    outputTapSourceTargets.set(source, new Set([target]));
    reportOutputTapAvailable();
    return true;
  }

  function detachOutputTapSource(source, target = null) {
    const targets = outputTapSourceTargets.get(source);
    if (target && targets) targets.delete(target);
    if (target && targets?.size) return false;
    outputTapSourceTargets.delete(source);

    const destination = outputTapEdges.get(source);
    if (destination) {
      try {
        if (nativeAudioDisconnect) {
          Reflect.apply(nativeAudioDisconnect, source, [destination]);
        } else {
          source.disconnect(destination);
        }
      } catch {
        // The native disconnect may already have removed this tee edge.
      }
    }
    outputTapEdges.delete(source);
    const removed = outputTapSources.delete(source);
    if (removed) reportOutputTapUnavailable();
    return removed;
  }

  function unclassifyOutputTapTarget(target, disconnectedSource) {
    const candidates = outputTapCandidates.get(target);
    if (!candidates) return;
    if (outputTapTargets.delete(target)) {
      for (const source of candidates.keys()) detachOutputTapSource(source, target);
    }
    candidates.delete(disconnectedSource);
    if (!candidates.size) outputTapCandidates.delete(target);
  }

  function observeSuccessfulAudioConnect(source, args) {
    if (
      activation.mode !== "listener" ||
      state.cleaned ||
      activationExpired() ||
      !isWindowInstance(source, "MediaStreamAudioSourceNode")
    ) {
      return;
    }

    const target = args[0];
    if (
      !isWindowInstance(target, "AudioWorkletNode") ||
      source.context !== target.context ||
      target.numberOfInputs !== 5 ||
      target.numberOfOutputs !== 0
    ) {
      return;
    }

    const inputIndex = args.length >= 3 ? args[2] : 0;
    if (!Number.isSafeInteger(inputIndex) || inputIndex < 0 || inputIndex >= 5) return;

    let candidates = outputTapCandidates.get(target);
    if (!candidates) {
      if (outputTapCandidates.size >= MAX_LISTENER_OUTPUT_TAP_TARGETS) return;
      candidates = new Map();
      outputTapCandidates.set(target, candidates);
    }
    if (!candidates.has(source) && candidates.size < MAX_LISTENER_OUTPUT_TAP_SOURCES) {
      candidates.set(source, inputIndex);
    }

    if (!outputTapTargets.has(target)) {
      const distinctInputs = new Set(candidates.values());
      if (candidates.size < 2 || distinctInputs.size < 2) return;
      outputTapTargets.add(target);
    }
    for (const candidate of candidates.keys()) teeOutputTapSource(candidate, target);
  }

  function observeSuccessfulAudioDisconnect(source, args) {
    if (
      activation.mode !== "listener" ||
      state.cleaned ||
      !isWindowInstance(source, "MediaStreamAudioSourceNode")
    ) {
      return;
    }

    const first = args[0];
    if (first && first === outputTapEdges.get(source)) {
      detachOutputTapSource(source);
      return;
    }

    let affectedTargets = [];
    if (!args.length || typeof first === "number") {
      affectedTargets = Array.from(outputTapCandidates, ([target, candidates]) =>
        candidates.has(source) ? target : null,
      ).filter(Boolean);
    } else if (outputTapCandidates.get(first)?.has(source)) {
      affectedTargets = [first];
    }
    for (const target of affectedTargets) unclassifyOutputTapTarget(target, source);
  }

  function installAudioConnectHook() {
    if (activation.mode !== "listener") return;
    const prototype = window.AudioNode?.prototype;
    const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, "connect");
    if (!descriptor || typeof descriptor.value !== "function") return;

    const disconnectDescriptor = Object.getOwnPropertyDescriptor(prototype, "disconnect");
    if (!disconnectDescriptor || typeof disconnectDescriptor.value !== "function") return;
    const nativeConnect = descriptor.value;
    const nativeDisconnect = disconnectDescriptor.value;
    const connectWrapper = function (...args) {
      const result = Reflect.apply(nativeConnect, this, args);
      if (!state.cleaned && !activationExpired()) {
        try {
          observeSuccessfulAudioConnect(this, args);
        } catch {
          // A diagnostic tap must never replace a successful native connection.
        }
      }
      return result;
    };
    const disconnectWrapper = function (...args) {
      const result = Reflect.apply(nativeDisconnect, this, args);
      if (!state.cleaned) {
        try {
          observeSuccessfulAudioDisconnect(this, args);
        } catch {
          // Tap bookkeeping must never replace a successful native disconnect.
        }
      }
      return result;
    };

    try {
      Object.defineProperty(prototype, "connect", { ...descriptor, value: connectWrapper });
      if (Object.getOwnPropertyDescriptor(prototype, "connect")?.value !== connectWrapper) {
        throw new Error("connect_hook_failed");
      }
      Object.defineProperty(prototype, "disconnect", {
        ...disconnectDescriptor,
        value: disconnectWrapper,
      });
      if (Object.getOwnPropertyDescriptor(prototype, "disconnect")?.value !== disconnectWrapper) {
        throw new Error("disconnect_hook_failed");
      }
    } catch {
      try {
        if (Object.getOwnPropertyDescriptor(prototype, "connect")?.value === connectWrapper) {
          Object.defineProperty(prototype, "connect", descriptor);
        }
      } catch {
        // Any stranded connect wrapper remains inert because installation state is unset.
      }
      return;
    }

    audioNodePrototype = prototype;
    nativeAudioConnectDescriptor = descriptor;
    nativeAudioDisconnectDescriptor = disconnectDescriptor;
    nativeAudioDisconnect = nativeDisconnect;
    wrappedAudioConnect = connectWrapper;
    wrappedAudioDisconnect = disconnectWrapper;
  }

  function restoreAudioConnectHook() {
    if (!audioNodePrototype || !nativeAudioConnectDescriptor || !wrappedAudioConnect) return;
    try {
      if (
        Object.getOwnPropertyDescriptor(audioNodePrototype, "connect")?.value ===
        wrappedAudioConnect
      ) {
        Object.defineProperty(audioNodePrototype, "connect", nativeAudioConnectDescriptor);
      }
    } catch {
      // If the page made the wrapper immutable, state.cleaned keeps it native-only.
    }
    if (!nativeAudioDisconnectDescriptor || !wrappedAudioDisconnect) return;
    try {
      if (
        Object.getOwnPropertyDescriptor(audioNodePrototype, "disconnect")?.value ===
        wrappedAudioDisconnect
      ) {
        Object.defineProperty(audioNodePrototype, "disconnect", nativeAudioDisconnectDescriptor);
      }
    } catch {
      // If the page made the wrapper immutable, state.cleaned keeps it native-only.
    }
  }

  function scanPeerReceivers(peer) {
    if (
      activation.mode !== "listener" ||
      state.cleaned ||
      activationExpired() ||
      !peer ||
      typeof peer.getReceivers !== "function"
    ) {
      return 0;
    }
    let receivers;
    try {
      receivers = peer.getReceivers();
    } catch {
      return 0;
    }
    let added = 0;
    for (const receiver of receivers || []) {
      if (observeAudioTrack(receiver?.track)) added += 1;
    }
    return added;
  }

  function safelyScanPeerReceivers(peer) {
    try {
      return scanPeerReceivers(peer);
    } catch {
      fail("audio_context_unavailable");
      return 0;
    }
  }

  function observePeerConnection(peer) {
    peerConnections.add(peer);
    if (peer?.addEventListener) {
      const onTrack = (event) => {
        try {
          // A WebRTC track event is receiver-side media. Prefer the explicit
          // receiver track, while retaining event.track for compatible runtimes.
          observeAudioTrack(event?.receiver?.track || event?.track);
        } catch {
          fail("audio_context_unavailable");
        }
      };
      peer.addEventListener("track", onTrack);
      peerTrackHandlers.set(peer, onTrack);
    }
    safelyScanPeerReceivers(peer);
    return peer;
  }

  function installReceiverDescriptionHook() {
    if (activation.mode !== "listener" || !nativePeerConnection?.prototype) return;
    peerConnectionPrototype = nativePeerConnection.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(
      peerConnectionPrototype,
      "setRemoteDescription",
    );
    if (!descriptor || typeof descriptor.value !== "function") {
      throw new Error("document_start_hook_failed");
    }
    nativeSetRemoteDescriptionDescriptor = descriptor;
    const nativeSetRemoteDescription = descriptor.value;
    wrappedSetRemoteDescription = function (...args) {
      const peer = this;
      const result = Reflect.apply(nativeSetRemoteDescription, peer, args);
      return Promise.resolve(result).then((value) => {
        // Preserve native fulfillment while making late completion inert after
        // expiry or cleanup. Observation failures never replace native results.
        if (!state.cleaned && !activationExpired() && peerConnections.has(peer)) {
          safelyScanPeerReceivers(peer);
        }
        return value;
      });
    };
    Object.defineProperty(peerConnectionPrototype, "setRemoteDescription", {
      ...descriptor,
      value: wrappedSetRemoteDescription,
    });
    if (peerConnectionPrototype.setRemoteDescription !== wrappedSetRemoteDescription) {
      throw new Error("document_start_hook_failed");
    }
  }

  function captureWindowPropertyState(name) {
    const ownDescriptor = Object.getOwnPropertyDescriptor(window, name);
    let prototypeOwner = Object.getPrototypeOf(window);
    let prototypeDescriptor = null;
    while (prototypeOwner) {
      prototypeDescriptor = Object.getOwnPropertyDescriptor(prototypeOwner, name);
      if (prototypeDescriptor) break;
      prototypeOwner = Object.getPrototypeOf(prototypeOwner);
    }
    return {
      ownDescriptor,
      prototypeOwner,
      prototypeDescriptor,
      originalValue: window[name],
      installation: null,
    };
  }

  function installWindowPeerConnectionHook() {
    peerConnectionWindowState = captureWindowPropertyState("RTCPeerConnection");
    const { ownDescriptor, prototypeDescriptor } = peerConnectionWindowState;
    try {
      if (ownDescriptor && !("value" in ownDescriptor) && !ownDescriptor.configurable) {
        if (!Reflect.set(window, "RTCPeerConnection", wrappedPeerConnection)) {
          throw new Error("document_start_hook_failed");
        }
        peerConnectionWindowState.installation = "setter";
      } else {
        const installedDescriptor = ownDescriptor
          ? "value" in ownDescriptor
            ? { ...ownDescriptor, value: wrappedPeerConnection }
            : {
                configurable: ownDescriptor.configurable,
                enumerable: ownDescriptor.enumerable,
                writable: true,
                value: wrappedPeerConnection,
              }
          : {
              configurable: true,
              enumerable: prototypeDescriptor?.enumerable ?? true,
              writable: true,
              value: wrappedPeerConnection,
            };
        Object.defineProperty(window, "RTCPeerConnection", installedDescriptor);
        peerConnectionWindowState.installation = "own-descriptor";
      }
    } catch {
      throw new Error("document_start_hook_failed");
    }
    if (window.RTCPeerConnection !== wrappedPeerConnection) {
      throw new Error("document_start_hook_failed");
    }
  }

  function restoreWindowPeerConnectionHook() {
    if (!peerConnectionWindowState || !wrappedPeerConnection) return;
    let current;
    try {
      current = window.RTCPeerConnection;
    } catch {
      return;
    }
    if (current !== wrappedPeerConnection) return;
    try {
      if (peerConnectionWindowState.installation === "setter") {
        Reflect.set(window, "RTCPeerConnection", peerConnectionWindowState.originalValue);
      } else if (peerConnectionWindowState.ownDescriptor) {
        Object.defineProperty(window, "RTCPeerConnection", peerConnectionWindowState.ownDescriptor);
      } else {
        const currentOwn = Object.getOwnPropertyDescriptor(window, "RTCPeerConnection");
        if (currentOwn?.value === wrappedPeerConnection) {
          Reflect.deleteProperty(window, "RTCPeerConnection");
        }
      }
    } catch {
      // A host/page may make the installed property read-only after startup.
      // Cleanup must still release audio, listeners, storage, and owned tracks.
    }
  }

  function ensureSpeakerGraph() {
    const context = ensureAudioContext();
    if (speakerDestination) return context;
    speakerDestination = context.createMediaStreamDestination();
    const track = speakerDestination.stream.getAudioTracks()[0];
    if (!track) throw new Error("audio_context_unavailable");
    ownedTracks.add(track);
    if (track.id) speakerTrackIds.add(track.id);
    if (typeof context.createConstantSource === "function") {
      const silence = context.createConstantSource();
      const gain = context.createGain();
      gain.gain.value = 0;
      silence.connect(gain);
      gain.connect(speakerDestination);
      silence.start();
      speakerSource = silence;
      sourceNodes.add(silence);
      sourceNodes.add(gain);
    }
    return context;
  }

  async function speakerMedia(constraints) {
    if (activationExpired()) {
      void cleanup();
      return nativeGetUserMedia.call(navigator.mediaDevices, constraints);
    }
    ensureSpeakerGraph();
    const wantsVideo = Boolean(constraints && constraints.video);
    let stream;
    if (wantsVideo) {
      const videoOnly =
        constraints && typeof constraints === "object"
          ? { ...constraints, audio: false }
          : constraints;
      stream = await nativeGetUserMedia.call(navigator.mediaDevices, videoOnly);
      if (activationExpired() || state.cleaned) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // Continue restoring the original request.
          }
        }
        void cleanup();
        return nativeGetUserMedia.call(navigator.mediaDevices, constraints);
      }
    } else {
      stream = new MediaStream();
    }
    for (const track of stream.getAudioTracks()) {
      stream.removeTrack(track);
      try {
        track.stop();
      } catch {
        // Continue with the bridge-owned track.
      }
    }
    const baseTrack = speakerDestination.stream.getAudioTracks()[0];
    const track = typeof baseTrack.clone === "function" ? baseTrack.clone() : baseTrack;
    ownedTracks.add(track);
    if (track.id) speakerTrackIds.add(track.id);
    stream.addTrack(track);
    return stream;
  }

  function installHooks() {
    installAudioConnectHook();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      throw new Error("document_start_hook_failed");
    }
    nativeGetUserMedia = mediaDevices.getUserMedia;
    wrappedGetUserMedia = function (constraints) {
      if (state.cleaned || activationExpired()) {
        if (!state.cleaned) void cleanup();
        return nativeGetUserMedia.call(mediaDevices, constraints);
      }
      const wantsAudio = Boolean(constraints && constraints.audio !== false && constraints.audio);
      if (!wantsAudio) return nativeGetUserMedia.call(mediaDevices, constraints);
      if (activation.mode === "speaker") return speakerMedia(constraints);
      // Listener capture is receiver-only. Local getUserMedia tracks and
      // outbound sender tracks must never satisfy listener availability.
      return nativeGetUserMedia.call(mediaDevices, constraints);
    };
    mediaDevices.getUserMedia = wrappedGetUserMedia;
    if (mediaDevices.getUserMedia !== wrappedGetUserMedia) {
      throw new Error("document_start_hook_failed");
    }

    if (typeof window.RTCPeerConnection === "function") {
      nativePeerConnection = window.RTCPeerConnection;
      installReceiverDescriptionHook();
      wrappedPeerConnection = function (...args) {
        if (state.cleaned || activationExpired()) {
          if (!state.cleaned) void cleanup();
          return new nativePeerConnection(...args);
        }
        return observePeerConnection(new nativePeerConnection(...args));
      };
      wrappedPeerConnection.prototype = nativePeerConnection.prototype;
      Object.setPrototypeOf(wrappedPeerConnection, nativePeerConnection);
      installWindowPeerConnectionHook();
    }
    if (activation.mode === "speaker") ensureSpeakerGraph();
  }

  function liveAudioSenders() {
    const senders = [];
    const seen = new Set();
    for (const peer of peerConnections) {
      if (
        ["closed", "failed"].includes(peer?.connectionState) ||
        ["closed", "failed"].includes(peer?.iceConnectionState) ||
        peer?.signalingState === "closed"
      ) {
        continue;
      }
      if (typeof peer.getSenders !== "function") continue;
      for (const sender of peer.getSenders()) {
        if (
          !seen.has(sender) &&
          sender?.track?.kind === "audio" &&
          sender.track.readyState !== "ended"
        ) {
          seen.add(sender);
          senders.push(sender);
        }
      }
    }
    return senders;
  }

  function speakerSenderState(senders = liveAudioSenders()) {
    const substituted = senders.filter((sender) => speakerTrackIds.has(sender.track.id));
    return { senderCount: senders.length, substitutedSenderCount: substituted.length };
  }

  function releaseUnusedReplacement(track) {
    if (!track) return;
    try {
      track.stop();
    } catch {
      // The failed replacement may already have ended.
    }
    ownedTracks.delete(track);
    if (track.id) speakerTrackIds.delete(track.id);
  }

  async function failClosedSpeakerSenders(senders, replacements) {
    const reachable = [...new Set([...(senders || []), ...liveAudioSenders()])];
    const ownedReachableTracks = reachable
      .map((sender) => sender?.track)
      .filter((track) => track && ownedTracks.has(track));
    await Promise.allSettled(
      reachable.map((sender) =>
        typeof sender?.replaceTrack === "function"
          ? Promise.resolve(sender.replaceTrack(null)).catch(() => {})
          : Promise.resolve(),
      ),
    );
    for (const replacement of new Set([...(replacements || []), ...ownedReachableTracks])) {
      releaseUnusedReplacement(replacement);
    }
  }

  async function ensureSubstitutedSpeakerSenders() {
    let senders = liveAudioSenders();
    if (!senders.length || senders.length > MAX_SPEAKER_AUDIO_SENDERS) {
      await failClosedSpeakerSenders(senders, []);
      return null;
    }
    const nativeSenders = senders.filter((sender) => !speakerTrackIds.has(sender.track.id));
    if (!nativeSenders.length) return speakerSenderState(senders);
    const baseTrack = speakerDestination?.stream?.getAudioTracks?.()[0];
    if (!baseTrack || baseTrack.readyState === "ended" || typeof baseTrack.clone !== "function") {
      await failClosedSpeakerSenders(senders, []);
      return null;
    }
    if (nativeSenders.some((sender) => typeof sender.replaceTrack !== "function")) {
      await failClosedSpeakerSenders(senders, []);
      return null;
    }
    const replacements = nativeSenders.map(() => baseTrack.clone());
    if (
      replacements.some((track) => !track || track.kind !== "audio" || track.readyState === "ended")
    ) {
      await failClosedSpeakerSenders(senders, replacements.filter(Boolean));
      return null;
    }
    for (const replacement of replacements) {
      ownedTracks.add(replacement);
      if (replacement.id) speakerTrackIds.add(replacement.id);
    }
    const replacementResults = await Promise.allSettled(
      nativeSenders.map((sender, index) => sender.replaceTrack(replacements[index])),
    );
    if (replacementResults.some((result) => result.status === "rejected")) {
      await failClosedSpeakerSenders(senders, replacements);
      return null;
    }
    if (activationExpired() || state.cleaned) {
      await failClosedSpeakerSenders(senders, replacements);
      if (!state.cleaned) void cleanup();
      return null;
    }
    senders = liveAudioSenders();
    const senderState = speakerSenderState(senders);
    if (
      !senders.length ||
      senders.length > MAX_SPEAKER_AUDIO_SENDERS ||
      senderState.substitutedSenderCount !== senders.length
    ) {
      await failClosedSpeakerSenders(senders, replacements);
      return null;
    }
    return senderState;
  }

  function renderedWithVisibleAncestors(element) {
    if (!element?.isConnected || element.getClientRects().length === 0) return false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (
        current.hidden ||
        current.inert ||
        current.hasAttribute("inert") ||
        current.getAttribute("aria-hidden") === "true" ||
        style.display === "none" ||
        style.visibility === "hidden"
      ) {
        return false;
      }
    }
    return true;
  }

  function visibleLeaveControl() {
    const postCallLabels = new Set([
      "you've left the meeting",
      "you left the meeting",
      "the meeting has ended",
    ]);
    const postCall = Array.from(
      document.querySelectorAll('h1, h2, [role="heading"], [role="status"]'),
    ).some(
      (element) =>
        renderedWithVisibleAncestors(element) &&
        postCallLabels.has((element.textContent || "").trim().toLowerCase()),
    );
    if (postCall) return false;
    const selectors = [
      'button[aria-label*="Leave call" i]',
      '[role="button"][aria-label*="Leave call" i]',
      'button[data-tooltip*="Leave call" i]',
      '[role="button"][data-tooltip*="Leave call" i]',
    ];
    return selectors.some((selector) =>
      Array.from(document.querySelectorAll(selector)).some(renderedWithVisibleAncestors),
    );
  }

  function status(runId) {
    if (runId !== activation.runId) return { ok: false, error: "bridge_failed" };
    return {
      ok: state.state !== "error",
      runId: state.runId,
      mode: state.mode,
      state: state.state,
      sequence: state.sequence,
      backgroundReady: state.backgroundReady,
      loaded: Boolean(decodedAudio),
      ...speakerSenderState(),
      ...(activation.mode === "listener"
        ? {
            frameCount: state.frameCount,
            nonSilentFrameCount: state.nonSilentFrameCount,
            lastRms: state.lastRms,
            peakRms: state.peakRms,
            outputTapSourceCount: Math.min(MAX_LISTENER_OUTPUT_TAP_SOURCES, outputTapSources.size),
            outputTapReady: outputTapSources.size > 0,
          }
        : {}),
      ...(state.error ? { error: state.error } : {}),
    };
  }

  function appendChunk(runId, sequence, pcmBase64) {
    if (state.state === "error") return { ok: false, error: state.error };
    if (
      activation.mode !== "speaker" ||
      runId !== activation.runId ||
      state.cleaned ||
      decodedAudio ||
      sequence !== expectedWavSequence
    ) {
      return fail("audio_sequence_invalid");
    }
    const bytes = decodeBase64(pcmBase64, MAX_WAV_CHUNK_BASE64_CHARS);
    if (!bytes) return fail("audio_wav_invalid");
    if (wavBytes + bytes.length > MAX_WAV_BYTES) return fail("audio_size_exceeded");
    wavChunks.push(bytes);
    wavBytes += bytes.length;
    expectedWavSequence += 1;
    state.state = "loading";
    return { ok: true, sequence, bytes: wavBytes };
  }

  async function finishLoad(runId, finalSequence) {
    if (state.state === "error") return { ok: false, error: state.error };
    if (
      activation.mode !== "speaker" ||
      runId !== activation.runId ||
      decodedAudio ||
      finalSequence !== expectedWavSequence - 1 ||
      !wavChunks.length
    ) {
      return fail("audio_sequence_invalid");
    }
    const bytes = new Uint8Array(wavBytes);
    let offset = 0;
    for (const chunk of wavChunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (
      bytes.length < 44 ||
      String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF" ||
      String.fromCharCode(...bytes.slice(8, 12)) !== "WAVE"
    ) {
      return fail("audio_wav_invalid");
    }
    let digest;
    try {
      digest = await crypto.subtle.digest("SHA-256", bytes);
    } catch {
      return fail("audio_hash_mismatch");
    }
    const actualHash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    if (actualHash !== activation.expectedSha256) return fail("audio_hash_mismatch");
    try {
      const context = ensureSpeakerGraph();
      decodedAudio = await context.decodeAudioData(bytes.buffer.slice(0));
    } catch {
      return fail("audio_decode_failed");
    }
    if (
      decodedAudio.numberOfChannels !== 1 ||
      !Number.isFinite(decodedAudio.duration) ||
      decodedAudio.duration <= 0 ||
      decodedAudio.duration * 1000 > activation.maxDurationMs
    ) {
      decodedAudio = null;
      return fail("audio_duration_invalid");
    }
    wavChunks.length = 0;
    state.state = "ready";
    reportState("ready");
    return { ok: true, state: "ready", durationMs: Math.round(decodedAudio.duration * 1000) };
  }

  async function startSpeaker(runId) {
    if (state.state === "error") return { ok: false, error: state.error };
    if (activation.mode !== "speaker" || runId !== activation.runId) {
      return fail("bridge_failed");
    }
    if (state.startedAt !== null) return fail("bridge_start_repeated");
    if (!decodedAudio) return fail("audio_not_loaded");
    if (!state.backgroundReady) return fail("background_not_ready");
    if (Date.now() >= activation.expiresAt) return fail("bridge_expired");
    if (!visibleLeaveControl()) return fail("bridge_not_joined");
    const senderState = await ensureSubstitutedSpeakerSenders();
    if (!senderState) {
      return fail("speaker_sender_invalid");
    }
    const context = ensureSpeakerGraph();
    if (context.state === "suspended") await context.resume();
    if (context.state === "suspended") return fail("audio_context_unavailable");
    const source = context.createBufferSource();
    source.buffer = decodedAudio;
    source.connect(speakerDestination);
    speakerSource = source;
    state.startedAt = Date.now();
    state.state = "running";
    source.onended = () => reportState("complete");
    source.start();
    reportState("running");
    return { ok: true, state: "running", ...senderState };
  }

  async function startListener(sessionId) {
    if (state.state === "error") return { ok: false, error: state.error };
    if (activation.mode !== "listener" || !validId(sessionId)) return fail("bridge_failed");
    if (state.startedAt !== null) return fail("bridge_start_repeated");
    if (!state.backgroundReady) return fail("background_not_ready");
    if (Date.now() >= activation.expiresAt) return fail("bridge_expired");
    for (const peer of peerConnections) safelyScanPeerReceivers(peer);
    if (state.state === "error") return { ok: false, error: state.error };
    if (!outputTapSources.size) {
      state.awaitingOutputTap = true;
      reportState("ready", "listener_output_tap_unavailable");
      return { ok: false, error: "listener_output_tap_unavailable", retryable: true };
    }
    const context = ensureListenerGraph();
    if (context.state === "suspended") await context.resume();
    if (context.state === "suspended") return fail("audio_context_unavailable");
    resetListenerEnergy();
    state.sessionId = sessionId;
    state.startedAt = Date.now();
    state.state = "running";
    reportState("running");
    return { ok: true, state: "running" };
  }

  async function cleanup(runId = activation.runId) {
    if (runId !== activation.runId) return { ok: false, error: "bridge_failed" };
    if (state.cleaned) {
      return { ok: true, state: "cleaned", finalSequence: state.sequence, already: true };
    }
    state.cleaned = true;
    state.state = "cleaned";
    const finalSequence = state.sequence;
    if (processorNode) processorNode.onaudioprocess = null;
    resetListenerEnergy();
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    try {
      if (navigator.mediaDevices?.getUserMedia === wrappedGetUserMedia && nativeGetUserMedia) {
        navigator.mediaDevices.getUserMedia = nativeGetUserMedia;
      }
    } catch {
      // Continue releasing every other resource if the host property became read-only.
    }
    restoreAudioConnectHook();
    restoreWindowPeerConnectionHook();
    if (
      peerConnectionPrototype &&
      nativeSetRemoteDescriptionDescriptor &&
      Object.getOwnPropertyDescriptor(peerConnectionPrototype, "setRemoteDescription")?.value ===
        wrappedSetRemoteDescription
    ) {
      try {
        Object.defineProperty(
          peerConnectionPrototype,
          "setRemoteDescription",
          nativeSetRemoteDescriptionDescriptor,
        );
      } catch {
        // A host/page mutation must not abort the remainder of cleanup.
      }
    }
    window.removeEventListener("message", onControlMessage);
    try {
      sessionStorage.removeItem(ACTIVATION_KEY);
    } catch {
      // The origin may already be unloading.
    }
    post("BRIDGE_STATUS", {
      sessionId: state.sessionId,
      state: "cleaned",
      finalSequence,
    });
    try {
      delete window[GLOBAL_NAME];
    } catch {
      window[GLOBAL_NAME] = undefined;
    }
    for (const [source, destination] of outputTapEdges) {
      try {
        if (nativeAudioDisconnect) {
          Reflect.apply(nativeAudioDisconnect, source, [destination]);
        } else {
          source.disconnect(destination);
        }
      } catch {
        // The page may already have removed this bridge-owned tee edge.
      }
    }
    outputTapEdges.clear();
    outputTapSources.clear();
    outputTapSourceTargets.clear();
    outputTapTargets.clear();
    outputTapCandidates.clear();
    for (const { node } of outputTapDestinations.values()) {
      try {
        node.disconnect();
      } catch {
        // The bridge-owned destination may already be disconnected.
      }
    }
    outputTapDestinations.clear();
    for (const node of [speakerSource, processorNode, outputSilencer, mixNode, ...sourceNodes]) {
      if (!node) continue;
      try {
        if (typeof node.stop === "function") node.stop();
      } catch {
        // already stopped
      }
      try {
        node.disconnect();
      } catch {
        // already disconnected
      }
    }
    sourceNodes.clear();
    for (const [track, handler] of trackEndHandlers) {
      if (track.removeEventListener) track.removeEventListener("ended", handler);
    }
    trackEndHandlers.clear();
    for (const [peer, handler] of peerTrackHandlers) {
      if (peer.removeEventListener) peer.removeEventListener("track", handler);
    }
    peerTrackHandlers.clear();
    peerConnections.clear();
    observedTracks.clear();
    observedTrackIds.clear();
    for (const track of ownedTracks) {
      try {
        track.stop();
      } catch {
        // already stopped
      }
    }
    ownedTracks.clear();
    wavChunks.length = 0;
    wavBytes = 0;
    decodedAudio = null;
    if (audioContext) {
      const context = audioContext;
      audioContext = null;
      await Promise.resolve(context.close()).catch(() => {});
    }
    return { ok: true, state: "cleaned", finalSequence };
  }

  function postSpeakerResult(requestId, operation, result) {
    post("BRIDGE_SPEAKER_RESULT", {
      requestId,
      operation,
      ok: result?.ok === true,
      ...(typeof result?.error === "string" ? { error: sanitizedError(result.error) } : {}),
      ...(Number.isSafeInteger(result?.sequence) ? { sequence: result.sequence } : {}),
      ...(Number.isSafeInteger(result?.bytes) ? { bytes: result.bytes } : {}),
      ...(Number.isSafeInteger(result?.durationMs) ? { durationMs: result.durationMs } : {}),
    });
  }

  function handleSpeakerMessage(message) {
    if (activation.mode !== "speaker" || !validId(message.requestId)) return false;
    if (message.type === "BRIDGE_SPEAKER_CHUNK") {
      if (
        !Number.isSafeInteger(message.sequence) ||
        typeof message.wavBase64 !== "string" ||
        message.wavBase64.length > MAX_WAV_CHUNK_BASE64_CHARS
      ) {
        postSpeakerResult(message.requestId, "append", {
          ok: false,
          error: "audio_sequence_invalid",
        });
        return true;
      }
      postSpeakerResult(
        message.requestId,
        "append",
        appendChunk(message.runId, message.sequence, message.wavBase64),
      );
      return true;
    }
    if (message.type === "BRIDGE_SPEAKER_FINISH") {
      if (!Number.isSafeInteger(message.finalSequence)) {
        postSpeakerResult(message.requestId, "finish", {
          ok: false,
          error: "audio_sequence_invalid",
        });
        return true;
      }
      void finishLoad(message.runId, message.finalSequence).then((result) =>
        postSpeakerResult(message.requestId, "finish", result),
      );
      return true;
    }
    if (message.type === "BRIDGE_SPEAKER_START") {
      void startSpeaker(message.runId).then((result) =>
        postSpeakerResult(message.requestId, "start", result),
      );
      return true;
    }
    return false;
  }

  function onControlMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.marker !== MESSAGE_MARKER || message.direction !== "content-to-main") {
      return;
    }
    if (message.type === "BRIDGE_DISCOVER") {
      post("BRIDGE_READY", { state: state.state, sourceMarker: SOURCE_MARKER });
      return;
    }
    if (message.runId !== activation.runId || message.mode !== activation.mode) {
      return;
    }
    if (handleSpeakerMessage(message)) return;
    if (message.type !== "BRIDGE_CONTROL") return;
    if (message.state === "background_ready") {
      state.backgroundReady = true;
      reportState(state.state === "hooked" ? "ready" : state.state);
      return;
    }
    if (message.state === "start") {
      if (activation.mode === "listener") void startListener(message.sessionId);
      return;
    }
    if (message.state === "cleanup") void cleanup(message.runId);
  }

  const api = Object.freeze({
    appendChunk,
    finishLoad,
    start: startSpeaker,
    status,
    cleanup,
  });

  try {
    installHooks();
    window.addEventListener("message", onControlMessage);
    window[GLOBAL_NAME] = api;
    state.state = "hooked";
    post("BRIDGE_READY", { state: "hooked", sourceMarker: SOURCE_MARKER });
    expiryTimer = setTimeout(
      () => {
        expiryTimer = null;
        void cleanup();
      },
      Math.max(0, activation.expiresAt - Date.now()),
    );
  } catch {
    fail("document_start_hook_failed");
    void cleanup();
  }
})();
