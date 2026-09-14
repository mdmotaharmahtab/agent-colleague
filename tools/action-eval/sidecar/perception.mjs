import process from "node:process";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { URL } from "node:url";

import { ACTION_ROUTE_SPECS } from "../direct-clients.mjs";

const STATE_ADAPTER_URL = new URL("../../../extension/src/stt/state.js", import.meta.url);
const CASCADE_ADAPTERS = Object.freeze({
  openai: Object.freeze({
    adapterUrl: new URL("../../../extension/src/stt/openai.js", import.meta.url),
    adapterGlobal: "UsefulNoteOpenAI",
  }),
  assemblyai: Object.freeze({
    adapterUrl: new URL("../../../extension/src/stt/assemblyai.js", import.meta.url),
    adapterGlobal: "UsefulNoteAssemblyAI",
  }),
});

const DEFAULT_TRANSCRIPT_CHARACTERS = 12_000;
const TURN_COMMIT_RMS_THRESHOLD = 0.005;
const TURN_COMMIT_SILENCE_MS = 700;
const ROUTE_SAMPLE_RATES = Object.freeze({
  "openai-live-transcribe-cascade": 24_000,
  "openai-whisper-cascade": 24_000,
  "assemblyai-cascade": 16_000,
});

let windowsSystemCaConfigured = false;

function fail(message) {
  throw new Error(message);
}

function bytesForPcm(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  fail("Cascade perception requires PCM16 bytes");
}

function pcm16Rms(bytes) {
  if (!bytes.byteLength || bytes.byteLength % 2 !== 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sumSquares = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += 2) {
    const sample = view.getInt16(offset, true) / 0x8000;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / (bytes.byteLength / 2));
}

function dedupeCertificates(certificates) {
  return [...new Set(certificates.filter((value) => typeof value === "string" && value))];
}

/**
 * Node does not use the Windows certificate store by default. The
 * sidecar is the only process that needs this provider boundary, so extend its
 * normal verified roots with the OS-managed roots before creating an adapter.
 * TLS verification remains enabled; no certificate contents leave the process.
 */
export function useSystemCertificateStore({
  platform = process.platform,
  getCertificates = getCACertificates,
  setCertificates = setDefaultCACertificates,
} = {}) {
  if (platform !== "win32") return { applied: false, reason: "not_windows" };
  if (windowsSystemCaConfigured) return { applied: false, reason: "already_configured" };
  const defaults = getCertificates("default");
  const system = getCertificates("system");
  const combined = dedupeCertificates([...defaults, ...system]);
  if (!system.length || !combined.length) {
    return { applied: false, reason: "system_ca_unavailable" };
  }
  setCertificates(combined);
  windowsSystemCaConfigured = true;
  return {
    applied: true,
    defaultCertificates: defaults.length,
    systemCertificates: system.length,
    configuredCertificates: combined.length,
  };
}

export async function loadProductionCascadeAdapter(routeId) {
  const route = ACTION_ROUTE_SPECS[routeId];
  if (!route || route.kind !== "transcript-cascade") {
    fail(`Unknown transcript-cascade route: ${routeId}`);
  }
  const spec = CASCADE_ADAPTERS[route.provider];
  if (!spec || route.sttClient !== "existing-adapter" || !route.sttAdapterPath) {
    fail(`Production STT adapter is unavailable for ${routeId}`);
  }
  useSystemCertificateStore();
  await import(spec.adapterUrl.href);
  await import(STATE_ADAPTER_URL.href);
  const adapter = globalThis[spec.adapterGlobal];
  const state = globalThis.UsefulNoteSttState;
  if (
    !adapter ||
    adapter.NAME !== route.provider ||
    typeof adapter.createClient !== "function" ||
    !state ||
    typeof state.applyTranscript !== "function"
  ) {
    fail(`Current UsefulNote ${route.provider} adapter contract is unavailable`);
  }
  return { adapter, state, route };
}

function boundedPositiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Run one production STT adapter inside the loopback sidecar. Finalized turns
 * are upserted by the provider's stable event key, so a later revision replaces
 * its earlier text rather than being appended as a duplicate.
 */
export async function createCascadePerception(options = {}) {
  const route = ACTION_ROUTE_SPECS[options.routeId];
  if (!route || route.kind !== "transcript-cascade") {
    fail(`Unknown transcript-cascade route: ${options.routeId}`);
  }
  if (typeof options.apiKey !== "string" || !options.apiKey) {
    fail("Cascade perception API key is required");
  }
  const routeSampleRate = ROUTE_SAMPLE_RATES[route.id];
  const sampleRate = boundedPositiveInteger(options.sampleRate, routeSampleRate);
  if (sampleRate !== routeSampleRate) {
    fail(`Cascade perception sample rate must be ${routeSampleRate}`);
  }

  const loadAdapter = options.adapterLoader || loadProductionCascadeAdapter;
  const { adapter, state } = await loadAdapter(route.id);
  const transcripts = state.emptyTranscripts([route.provider]);
  const streamId = `action-sidecar:${route.id}:${String(options.sessionId || "session")}`;
  const transcriptOptions = {
    maxChars: Math.min(
      boundedPositiveInteger(options.maxTranscriptCharacters, DEFAULT_TRANSCRIPT_CHARACTERS),
      DEFAULT_TRANSCRIPT_CHARACTERS,
    ),
    maxPartialChars: 4_000,
    maxEvents: 256,
    maxEventHistoryChars: 256 * 1024,
  };
  const abortController = new globalThis.AbortController();
  const forwardAbort = () => abortController.abort();
  if (options.signal?.aborted) forwardAbort();
  else options.signal?.addEventListener?.("abort", forwardAbort, { once: true });
  let sequence = 0;
  let client = null;
  let closePromise = null;
  let closed = false;
  let aborted = false;
  let providerError = null;
  let closeDetail = null;
  let forwardedAudioBytes = 0;
  let forwardedAudioChunks = 0;
  let hasSpeech = false;
  let silentSamples = 0;

  function cumulativeTranscript() {
    return String(transcripts[route.provider]?.finalText || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(-transcriptOptions.maxChars);
  }

  function snapshot() {
    const entry = transcripts[route.provider] || state.emptyTranscript();
    return {
      routeId: route.id,
      provider: route.provider,
      model: route.perceptionModel,
      sampleRate,
      status: aborted ? "aborted" : closed ? "closed" : closePromise ? "closing" : "ready",
      finalText: cumulativeTranscript(),
      finalSegments: entry.segments?.length || 0,
      transcriptEvents: entry.events?.length || 0,
      forwardedAudioBytes,
      forwardedAudioChunks,
      providerError,
      closeDetail,
    };
  }

  function onTranscript(payload) {
    if (!payload || typeof payload.text !== "string" || !payload.text.trim()) return;
    sequence += 1;
    const normalized = {
      ...payload,
      eventId: `${streamId}:${sequence}`,
      provider: route.provider,
      providerStreamId: streamId,
      sequence,
      receivedAtMs: Date.now(),
      finality: payload.isFinal === true ? "final" : "interim",
      inputSource: { kind: "action-sidecar-pcm16", tabId: null },
    };
    state.applyTranscript(transcripts, normalized, transcriptOptions);
    options.onTranscript?.(normalized, snapshot());
  }

  try {
    client = await adapter.createClient({
      apiKey: options.apiKey,
      model: route.perceptionModel,
      sampleRate,
      signal: abortController.signal,
      onTranscript,
      onError(error) {
        providerError ||= error?.message || String(error || "perception_provider_error");
        options.onError?.(error);
      },
      onClose(detail) {
        closeDetail = detail || {};
        options.onClose?.(detail);
      },
    });
  } finally {
    options.signal?.removeEventListener?.("abort", forwardAbort);
  }
  if (options.signal?.aborted || abortController.signal.aborted) {
    client?.abort?.();
    fail("Cascade perception start cancelled");
  }

  function sendAudio(value) {
    if (aborted || closePromise) fail("Cascade perception is not accepting audio");
    const bytes = bytesForPcm(value);
    if (!bytes.byteLength || bytes.byteLength % 2 !== 0) {
      fail("Cascade perception requires non-empty PCM16 frames");
    }
    const canCommit = typeof client.commitAudio === "function";
    let shouldSend = true;
    let commitAfterFrame = false;
    if (canCommit) {
      const frameHasSpeech = pcm16Rms(bytes) > TURN_COMMIT_RMS_THRESHOLD;
      if (frameHasSpeech) {
        hasSpeech = true;
        silentSamples = 0;
      } else if (!hasSpeech) {
        shouldSend = false;
      } else {
        silentSamples += bytes.byteLength / 2;
        if (silentSamples >= (sampleRate * TURN_COMMIT_SILENCE_MS) / 1000) {
          commitAfterFrame = true;
          hasSpeech = false;
          silentSamples = 0;
        }
      }
    }
    if (!shouldSend) return false;
    client.sendAudio(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    forwardedAudioBytes += bytes.byteLength;
    forwardedAudioChunks += 1;
    if (commitAfterFrame) client.commitAudio();
    return true;
  }

  async function finalize({ timeoutMs = 5_000 } = {}) {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const result = await client.close({ timeoutMs });
      closed = true;
      return {
        ...snapshot(),
        drained: result?.timedOut !== true,
        timedOut: result?.timedOut === true,
        closeObserved:
          result?.closeObserved === true ||
          result?.websocketClosed === true ||
          Number.isInteger(result?.code),
        provider: result || null,
      };
    })();
    return closePromise;
  }

  function abort() {
    if (aborted) return;
    aborted = true;
    abortController.abort();
    client?.abort?.();
  }

  return Object.freeze({
    routeId: route.id,
    provider: route.provider,
    model: route.perceptionModel,
    sampleRate,
    sendAudio,
    finalize,
    abort,
    snapshot,
  });
}
