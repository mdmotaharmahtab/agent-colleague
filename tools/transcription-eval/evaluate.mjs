/* global Buffer, URL, console, process, setTimeout */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

export const MAX_AUDIO_SECONDS = 600;
export const MAX_TRANSCRIPT_BYTES = 64 * 1024;
export const DEFAULT_FRAME_MS = 100;
export const DEFAULT_FINALIZE_MS = 5000;

export const PROVIDER_SPECS = Object.freeze({
  deepgram: Object.freeze({
    adapterUrl: new URL("../../extension/src/stt/deepgram.js", import.meta.url),
    adapterGlobal: "UsefulNoteDeepgram",
    adapterPath: "extension/src/stt/deepgram.js",
    envKey: "DEEPGRAM_API_KEY",
    model: "nova-3",
    modelBinding: "explicit createClient model option",
  }),
  assemblyai: Object.freeze({
    adapterUrl: new URL("../../extension/src/stt/assemblyai.js", import.meta.url),
    adapterGlobal: "UsefulNoteAssemblyAI",
    adapterPath: "extension/src/stt/assemblyai.js",
    envKey: "ASSEMBLYAI_API_KEY",
    model: "universal-streaming-v3-api-default",
    modelBinding: "AssemblyAI v3 streaming endpoint default; the current adapter has no selector",
  }),
});

const STATE_ADAPTER_URL = new URL("../../extension/src/stt/state.js", import.meta.url);
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EVIDENCE_ROOT = resolve(PROJECT_ROOT, ".local", "evidence");
const INPUT_KINDS = new Set(["synthetic", "human-consented"]);
const MODES = new Set(["offline", "live"]);

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function round(value, places = 6) {
  if (value === null || !Number.isFinite(value)) return null;
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  fail("WAV input must be a Buffer or Uint8Array");
}

/** Strictly parse a conventional RIFF/WAVE file containing one mono PCM16 data chunk. */
export function parsePcm16MonoWav(value) {
  const bytes = asBuffer(value);
  if (bytes.length < 44) fail("WAV is too short");
  if (bytes.toString("ascii", 0, 4) !== "RIFF") fail("WAV must start with RIFF");
  if (bytes.toString("ascii", 8, 12) !== "WAVE") fail("RIFF input is not WAVE");

  const declaredBytes = bytes.readUInt32LE(4) + 8;
  if (declaredBytes !== bytes.length) {
    fail(`WAV RIFF length mismatch: header=${declaredBytes}, actual=${bytes.length}`);
  }

  let format = null;
  let pcm = null;
  let offset = 12;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) fail("WAV has a truncated chunk header");
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const chunkBytes = bytes.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkBytes;
    const paddedEnd = chunkEnd + (chunkBytes % 2);
    if (chunkEnd > bytes.length || paddedEnd > bytes.length) {
      fail(`WAV ${chunkId} chunk exceeds the RIFF boundary`);
    }

    if (chunkId === "fmt ") {
      if (format) fail("WAV contains more than one fmt chunk");
      if (chunkBytes < 16) fail("WAV fmt chunk is too short");
      format = {
        audioFormat: bytes.readUInt16LE(chunkStart),
        channels: bytes.readUInt16LE(chunkStart + 2),
        sampleRate: bytes.readUInt32LE(chunkStart + 4),
        byteRate: bytes.readUInt32LE(chunkStart + 8),
        blockAlign: bytes.readUInt16LE(chunkStart + 12),
        bitsPerSample: bytes.readUInt16LE(chunkStart + 14),
      };
    } else if (chunkId === "data") {
      if (pcm) fail("WAV contains more than one data chunk");
      pcm = bytes.subarray(chunkStart, chunkEnd);
    }
    offset = paddedEnd;
  }

  if (!format) fail("WAV is missing its fmt chunk");
  if (!pcm) fail("WAV is missing its data chunk");
  if (format.audioFormat !== 1) fail("WAV encoding must be integer PCM (format 1)");
  if (format.channels !== 1) fail("WAV must be mono");
  if (format.bitsPerSample !== 16) fail("WAV must use 16-bit samples");
  if (format.sampleRate < 8000 || format.sampleRate > 48000) {
    fail("WAV sample rate must be between 8000 and 48000 Hz");
  }
  if (format.blockAlign !== 2) fail("WAV block alignment must be 2 bytes");
  if (format.byteRate !== format.sampleRate * format.blockAlign) {
    fail("WAV byte rate does not match its PCM format");
  }
  if (pcm.length === 0) fail("WAV data chunk is empty");
  if (pcm.length % format.blockAlign !== 0) fail("WAV data ends mid-sample");

  const sampleCount = pcm.length / format.blockAlign;
  const durationSeconds = sampleCount / format.sampleRate;
  if (durationSeconds > MAX_AUDIO_SECONDS) {
    fail(`WAV duration exceeds the ${MAX_AUDIO_SECONDS}-second provider cap`);
  }

  return {
    pcm,
    sha256: sha256(bytes),
    byteLength: bytes.length,
    pcmByteLength: pcm.length,
    sampleCount,
    durationSeconds,
    durationMs: round(durationSeconds * 1000, 3),
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitsPerSample: format.bitsPerSample,
    encoding: "pcm_s16le",
  };
}

export function normalizeTranscript(value) {
  if (typeof value !== "string") fail("Transcript must be text");
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function words(value) {
  const normalized = normalizeTranscript(value);
  return normalized ? normalized.split(" ") : [];
}

/** Levenshtein distance using bounded linear memory. */
function editDistance(left, right) {
  let a = left;
  let b = right;
  if (a.length > b.length) [a, b] = [b, a];
  let previous = Array.from({ length: a.length + 1 }, (_, index) => index);
  for (let row = 1; row <= b.length; row++) {
    const current = [row];
    for (let column = 1; column <= a.length; column++) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (a[column - 1] === b[row - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[a.length];
}

export function scoreWordErrorRate(reference, hypothesis) {
  const referenceWords = words(reference);
  const hypothesisWords = words(hypothesis);
  if (!referenceWords.length) fail("Reference transcript must contain at least one word");
  const edits = editDistance(referenceWords, hypothesisWords);
  return {
    value: round(edits / referenceWords.length),
    edits,
    referenceWordCount: referenceWords.length,
    hypothesisWordCount: hypothesisWords.length,
    normalization: "Unicode NFKC, lowercase en-US, punctuation to spaces, collapsed whitespace",
  };
}

function phraseOccurrences(haystack, needle) {
  let count = 0;
  for (let index = 0; index <= haystack.length - needle.length; index++) {
    if (needle.every((token, offset) => haystack[index + offset] === token)) count++;
  }
  return count;
}

export function scoreDomainTerms(reference, hypothesis, domainTerms = []) {
  if (!Array.isArray(domainTerms)) fail("Domain terms must be a JSON array of strings");
  if (domainTerms.length > 100) fail("Domain term list may contain at most 100 entries");
  const referenceWords = words(reference);
  const hypothesisWords = words(hypothesis);
  const seen = new Set();
  const details = [];
  for (const value of domainTerms) {
    if (typeof value !== "string" || !value.trim() || value.length > 256) {
      fail("Every domain term must be a non-empty string of at most 256 characters");
    }
    const normalized = normalizeTranscript(value);
    if (seen.has(normalized)) fail(`Duplicate normalized domain term: ${normalized}`);
    seen.add(normalized);
    const termWords = normalized.split(" ");
    const expected = phraseOccurrences(referenceWords, termWords);
    if (!expected) fail(`Domain term does not occur in the reference transcript: ${value}`);
    const observed = phraseOccurrences(hypothesisWords, termWords);
    details.push({
      term: value,
      normalized,
      expectedOccurrences: expected,
      observedOccurrences: observed,
      correctOccurrences: Math.min(expected, observed),
    });
  }
  const expectedOccurrences = details.reduce((total, item) => total + item.expectedOccurrences, 0);
  const correctOccurrences = details.reduce((total, item) => total + item.correctOccurrences, 0);
  return {
    value: expectedOccurrences ? round(correctOccurrences / expectedOccurrences) : null,
    expectedOccurrences,
    correctOccurrences,
    termsEvaluated: details.length,
    missedTerms: details
      .filter((item) => item.correctOccurrences < item.expectedOccurrences)
      .map((item) => item.term),
    details,
  };
}

export function scoreTranscriptStability(history) {
  if (!Array.isArray(history)) fail("Transcript history must be an array");
  if (history.length > 100_000) fail("Transcript history is too large");
  const visibleStates = [];
  for (const value of history) {
    if (typeof value !== "string") fail("Transcript history entries must be strings");
    const visible = value.trim();
    if (!visible || visibleStates.at(-1) === visible) continue;
    visibleStates.push(visible);
  }
  let nonAppendRewriteCount = 0;
  for (let index = 1; index < visibleStates.length; index++) {
    if (!visibleStates[index].startsWith(visibleStates[index - 1])) nonAppendRewriteCount++;
  }
  return {
    visibleStateCount: visibleStates.length,
    changedVisibleStateCount: Math.max(0, visibleStates.length - 1),
    nonAppendRewriteCount,
    definition: {
      visibleStateCount: "distinct consecutive non-empty transcripts shown to the user",
      changedVisibleStateCount: "visible state transitions after the first shown transcript",
      nonAppendRewriteCount:
        "visible transitions that replace previously shown text instead of only appending to it",
    },
  };
}

function numericOption(value, name, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    fail(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return number;
}

export function parseCliArgs(argv) {
  const options = {};
  const valueOptions = new Set([
    "mode",
    "wav",
    "reference",
    "hypothesis",
    "domain-terms",
    "provider",
    "model",
    "input-kind",
    "output",
    "frame-ms",
    "finalize-ms",
  ]);
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    if (!token.startsWith("--")) fail(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (!valueOptions.has(name)) fail(`Unknown option: ${token}`);
    if (Object.hasOwn(options, name)) fail(`Option may be supplied only once: ${token}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`Missing value for ${token}`);
    options[name] = value;
  }
  return options;
}

export function validateOptions(raw) {
  const mode = raw.mode || "offline";
  if (!MODES.has(mode)) fail("--mode must be offline or live");
  if (!raw.provider || !Object.hasOwn(PROVIDER_SPECS, raw.provider)) {
    fail("--provider must be deepgram or assemblyai");
  }
  const spec = PROVIDER_SPECS[raw.provider];
  if (!raw.model) fail("--model is required; implicit model labels are not evidence");
  if (raw.model !== spec.model) {
    fail(`--model for ${raw.provider} must be the current adapter label: ${spec.model}`);
  }
  if (!raw.wav) fail("--wav is required");
  if (!raw.reference) fail("--reference is required");
  if (!raw["input-kind"] || !INPUT_KINDS.has(raw["input-kind"])) {
    fail("--input-kind must be synthetic or human-consented");
  }
  if (mode === "offline" && !raw.hypothesis) fail("--hypothesis is required in offline mode");
  if (mode === "live" && raw.hypothesis) fail("--hypothesis is only valid in offline mode");
  if (mode === "live" && !raw.output) {
    fail("--output under .local/evidence is required in live mode");
  }
  return {
    mode,
    provider: raw.provider,
    model: raw.model,
    wavPath: raw.wav,
    referencePath: raw.reference,
    hypothesisPath: raw.hypothesis || null,
    domainTermsPath: raw["domain-terms"] || null,
    inputKind: raw["input-kind"],
    outputPath: raw.output || null,
    frameMs: raw["frame-ms"]
      ? numericOption(raw["frame-ms"], "--frame-ms", 20, 1000)
      : DEFAULT_FRAME_MS,
    finalizeMs: raw["finalize-ms"]
      ? numericOption(raw["finalize-ms"], "--finalize-ms", 100, 15000)
      : DEFAULT_FINALIZE_MS,
  };
}

export function assertLiveCredential(options, environment) {
  const spec = PROVIDER_SPECS[options.provider];
  const value = environment?.[spec.envKey];
  if (typeof value !== "string" || !value.trim()) {
    fail(`Live mode requires ${spec.envKey} in the process environment`);
  }
  return value.trim();
}

export function resolveEvidencePath(value) {
  const target = resolve(PROJECT_ROOT, value);
  const fromRoot = relative(EVIDENCE_ROOT, target);
  if (!fromRoot || fromRoot.startsWith("..") || isAbsolute(fromRoot)) {
    fail("--output must name a new JSON file below .local/evidence");
  }
  if (!target.toLocaleLowerCase("en-US").endsWith(".json")) {
    fail("--output must end in .json");
  }
  return target;
}

async function readBoundedText(path, label) {
  const bytes = await readFile(path);
  if (bytes.length > MAX_TRANSCRIPT_BYTES) fail(`${label} exceeds ${MAX_TRANSCRIPT_BYTES} bytes`);
  const value = bytes
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim();
  if (!value) fail(`${label} is empty`);
  if (value.includes("\0")) fail(`${label} contains a NUL byte`);
  return { value, sha256: sha256(bytes), byteLength: bytes.length };
}

async function readDomainTerms(path) {
  if (!path) return [];
  const source = await readBoundedText(path, "Domain term file");
  let value;
  try {
    value = JSON.parse(source.value);
  } catch {
    fail("Domain term file must contain valid JSON");
  }
  if (!Array.isArray(value)) fail("Domain term file must contain a JSON array");
  return value;
}

export async function loadProviderAdapter(provider) {
  const spec = PROVIDER_SPECS[provider];
  if (!spec) fail(`Unsupported provider: ${provider}`);
  await import(spec.adapterUrl.href);
  await import(STATE_ADAPTER_URL.href);
  const adapter = globalThis[spec.adapterGlobal];
  const state = globalThis.UsefulNoteSttState;
  if (
    !adapter ||
    adapter.NAME !== provider ||
    typeof adapter.createClient !== "function" ||
    !state ||
    typeof state.applyTranscript !== "function"
  ) {
    fail(`Current UsefulNote ${provider} adapter contract is unavailable`);
  }
  return { adapter, state, spec };
}

function evidenceClass(inputKind) {
  return inputKind === "synthetic" ? "synthetic_setup" : "consented_human_speech";
}

function evidenceLimitations(mode, inputKind) {
  if (mode === "offline" && inputKind === "synthetic") {
    return [
      "Offline synthetic setup validates WAV metadata and transcript scoring only.",
      "No provider connection occurred; no speech model, human-talking, Google Meet, or microphone behavior was tested.",
    ];
  }
  if (mode === "offline") {
    return [
      "Offline scoring used consented human-audio metadata and supplied transcript text only.",
      "No provider connection occurred; this does not prove a model handled human talking, Google Meet, or microphone input.",
    ];
  }
  if (inputKind === "synthetic") {
    return [
      "Live synthetic replay proves provider transport and scoring plumbing only for this exact input.",
      "It is not evidence of human talking, Google Meet, microphone capture, or real conversation quality.",
    ];
  }
  return [
    "Live direct replay tests provider transcription of this exact consented human recording.",
    "It is not evidence of live Google Meet behavior or microphone capture.",
  ];
}

export function buildResult({
  wav,
  reference,
  provider,
  model,
  inputKind,
  domainTerms,
  finalText,
  mode,
  frameMs,
  frameCount,
  transcriptEventCount = mode === "offline" ? 1 : 0,
  transcriptHistory = null,
  firstTextLatencyMs = null,
  firstPartialLatencyMs = null,
  finalLatencyMs = null,
  finalEventReceived = mode === "offline" ? null : false,
  finalEventsAfterAudioEnd = 0,
  cleanup = { state: "not_started_offline", graceful: null, timedOut: null, error: null },
  connectedDurationMs = null,
}) {
  const spec = PROVIDER_SPECS[provider];
  const wordErrorRate = scoreWordErrorRate(reference.value, finalText);
  const domainTermAccuracy = scoreDomainTerms(reference.value, finalText, domainTerms);
  const stability = scoreTranscriptStability(transcriptHistory ?? [finalText]);
  return {
    schemaVersion: 1,
    evaluationKind: "controlled_speech_transcription",
    evidenceClass: evidenceClass(inputKind),
    claims: {
      syntheticSetupOnly: inputKind === "synthetic",
      humanTalkingTested: inputKind === "human-consented" && mode === "live",
      googleMeetTested: false,
      microphoneTested: false,
      providerTested: mode === "live",
    },
    input: {
      wavSha256: wav.sha256,
      wavByteLength: wav.byteLength,
      pcmByteLength: wav.pcmByteLength,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      encoding: wav.encoding,
      sourceKind: inputKind,
      referenceSha256: reference.sha256,
      referenceByteLength: reference.byteLength,
    },
    provider: {
      name: provider,
      model,
      modelBinding: spec.modelBinding,
      adapterPath: spec.adapterPath,
    },
    transcript: {
      finalText,
      normalizedReference: normalizeTranscript(reference.value),
      normalizedFinalText: normalizeTranscript(finalText),
      wordErrorRate,
      domainTermAccuracy,
    },
    latency: {
      firstTextMs: round(firstTextLatencyMs, 3),
      firstNonFinalPartialMs: round(firstPartialLatencyMs, 3),
      finalAfterAudioEndMs: round(finalLatencyMs, 3),
      definition: {
        firstTextMs: "replay start to the first non-empty transcript visible to the user",
        firstNonFinalPartialMs: "replay start to the first non-final provider transcript",
        finalAfterAudioEndMs: "end of real-time replay to last final provider transcript",
      },
    },
    stability: {
      transcriptEventCount,
      ...stability,
      revisionCount: stability.nonAppendRewriteCount,
      revisionCountDefinition: "alias of nonAppendRewriteCount",
    },
    finalTail: {
      state:
        mode === "offline"
          ? "not_measured_offline"
          : finalEventReceived
            ? "final_received"
            : "final_missing",
      finalEventReceived,
      finalEventsAfterAudioEnd,
    },
    cleanup,
    replay: {
      mode,
      realTime: mode === "live",
      frameDurationMs: frameMs,
      frameCount,
      audioDurationMs: wav.durationMs,
      connectedDurationMs: round(connectedDurationMs, 3),
    },
    limitations: evidenceLimitations(mode, inputKind),
  };
}

function frameCountFor(wav, frameMs) {
  const samplesPerFrame = Math.max(1, Math.round((wav.sampleRate * frameMs) / 1000));
  return Math.ceil(wav.sampleCount / samplesPerFrame);
}

function sanitizeError(error, secret) {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  if (secret) message = message.split(secret).join("[REDACTED]");
  return message.slice(0, 512);
}

async function waitUntil(deadline) {
  const remaining = deadline - performance.now();
  if (remaining > 0) await new Promise((resolveWait) => setTimeout(resolveWait, remaining));
}

export async function replayLive({ wav, reference, domainTerms, options, apiKey }) {
  const { adapter, state, spec } = await loadProviderAdapter(options.provider);
  const transcripts = state.emptyTranscripts([options.provider]);
  const streamId = `controlled-replay:${options.provider}`;
  let sequence = 0;
  let lastFinalAt = null;
  let audioStartedAt = null;
  let audioEndedAt = null;
  let transcriptEventCount = 0;
  let firstTextAt = null;
  let firstNonFinalPartialAt = null;
  const transcriptHistory = [];
  let finalEventsAfterAudioEnd = 0;
  let providerError = null;
  let providerClose = null;
  let allFramesSent = false;
  let finalizationRequested = false;
  let client = null;
  let cleanup = { state: "not_started", graceful: false, timedOut: null, error: null };
  const connectedAt = performance.now();

  const onTranscript = (payload) => {
    const receivedAt = performance.now();
    sequence++;
    transcriptEventCount++;
    if (!payload.isFinal && firstNonFinalPartialAt === null && audioStartedAt !== null)
      firstNonFinalPartialAt = receivedAt;
    if (payload.isFinal) {
      lastFinalAt = receivedAt;
      if (audioEndedAt !== null && receivedAt >= audioEndedAt) finalEventsAfterAudioEnd++;
    }
    state.applyTranscript(transcripts, {
      ...payload,
      eventId: `${streamId}:${sequence}`,
      providerStreamId: streamId,
      sequence,
      receivedAtMs: Date.now(),
      finality: payload.isFinal ? "final" : "interim",
      inputSource: { kind: "controlled-direct-replay", tabId: null },
    });
    const current = transcripts[options.provider];
    const visibleText = [current?.finalText, current?.partial]
      .filter((value) => typeof value === "string" && value.trim())
      .join("\n")
      .trim();
    if (visibleText) {
      transcriptHistory.push(visibleText);
      if (firstTextAt === null && audioStartedAt !== null) firstTextAt = receivedAt;
    }
  };

  try {
    client = await adapter.createClient({
      apiKey,
      model: options.model === spec.model ? options.model : undefined,
      sampleRate: wav.sampleRate,
      onTranscript,
      onError(error) {
        providerError ||= sanitizeError(error, apiKey);
      },
      onClose(detail) {
        providerClose = {
          code: Number.isInteger(detail?.code) ? detail.code : null,
          observedAt: performance.now(),
        };
        if (!allFramesSent || !finalizationRequested) {
          providerError ||= "provider_connection_closed_before_replay_complete";
        }
      },
    });
    audioStartedAt = performance.now();
    const samplesPerFrame = Math.max(1, Math.round((wav.sampleRate * options.frameMs) / 1000));
    const bytesPerFrame = samplesPerFrame * 2;
    let frameIndex = 0;
    for (let offset = 0; offset < wav.pcm.length; offset += bytesPerFrame) {
      await waitUntil(audioStartedAt + frameIndex * options.frameMs);
      if (providerError) fail(providerError);
      const frame = wav.pcm.subarray(offset, Math.min(offset + bytesPerFrame, wav.pcm.length));
      client.sendAudio(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
      if (providerError) fail(providerError);
      frameIndex++;
    }
    allFramesSent = true;
    await waitUntil(audioStartedAt + wav.durationMs);
    if (providerError || providerClose) {
      fail(providerError || "provider_connection_closed_before_finalization");
    }
    audioEndedAt = performance.now();
    finalizationRequested = true;
    const closeResult = await client.close({ timeoutMs: options.finalizeMs });
    if (!closeResult?.timedOut && !providerClose) {
      fail("provider_close_not_observed");
    }
    cleanup = {
      state: closeResult?.timedOut ? "close_timeout" : "closed",
      graceful: !closeResult?.timedOut,
      timedOut: Boolean(closeResult?.timedOut),
      error: providerError,
      providerCloseObserved: providerClose !== null,
      providerCloseCode: providerClose?.code ?? null,
    };
  } catch (error) {
    const message = sanitizeError(error, apiKey);
    if (client) {
      try {
        client.abort();
      } catch {
        // Preserve the first failure; abort is best-effort cleanup.
      }
    }
    cleanup = { state: "aborted", graceful: false, timedOut: false, error: message };
    fail(message);
  }

  const finalText = transcripts[options.provider]?.finalText || "";
  return buildResult({
    wav,
    reference,
    provider: options.provider,
    model: options.model,
    inputKind: options.inputKind,
    domainTerms,
    finalText,
    mode: "live",
    frameMs: options.frameMs,
    frameCount: frameCountFor(wav, options.frameMs),
    transcriptEventCount,
    transcriptHistory,
    firstTextLatencyMs:
      firstTextAt === null || audioStartedAt === null ? null : firstTextAt - audioStartedAt,
    firstPartialLatencyMs:
      firstNonFinalPartialAt === null || audioStartedAt === null
        ? null
        : firstNonFinalPartialAt - audioStartedAt,
    finalLatencyMs:
      lastFinalAt === null || audioEndedAt === null
        ? null
        : Math.max(0, lastFinalAt - audioEndedAt),
    finalEventReceived: lastFinalAt !== null,
    finalEventsAfterAudioEnd,
    cleanup,
    connectedDurationMs: performance.now() - connectedAt,
  });
}

export async function evaluate(options, environment = process.env) {
  const wavBytes = await readFile(options.wavPath);
  const wav = parsePcm16MonoWav(wavBytes);
  const reference = await readBoundedText(options.referencePath, "Reference transcript");
  scoreWordErrorRate(reference.value, reference.value);
  const domainTerms = await readDomainTerms(options.domainTermsPath);
  scoreDomainTerms(reference.value, reference.value, domainTerms);

  if (options.mode === "offline") {
    const hypothesis = await readBoundedText(options.hypothesisPath, "Hypothesis transcript");
    return buildResult({
      wav,
      reference,
      provider: options.provider,
      model: options.model,
      inputKind: options.inputKind,
      domainTerms,
      finalText: hypothesis.value,
      mode: "offline",
      frameMs: options.frameMs,
      frameCount: frameCountFor(wav, options.frameMs),
    });
  }

  const outputPath = resolveEvidencePath(options.outputPath);
  const apiKey = assertLiveCredential(options, environment);
  const result = await replayLive({ wav, reference, domainTerms, options, apiKey });
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  return { ...result, outputPath: relative(PROJECT_ROOT, outputPath).replaceAll("\\", "/") };
}

export const HELP = `UsefulNote controlled speech evaluator

Offline validation/scoring (no provider or network):
  node tools/transcription-eval/evaluate.mjs --mode offline --wav <mono-pcm16.wav> \\
    --reference <exact.txt> --hypothesis <provider-output.txt> \\
    --provider deepgram --model nova-3 --input-kind synthetic \\
    [--domain-terms <terms.json>]

Explicit live replay (writes only below .local/evidence):
  node tools/transcription-eval/evaluate.mjs --mode live --wav <mono-pcm16.wav> \\
    --reference <exact.txt> --provider deepgram --model nova-3 \\
    --input-kind human-consented --output .local/evidence/<new-result>.json

Current model labels:
  deepgram: nova-3 (credential: DEEPGRAM_API_KEY)
  assemblyai: universal-streaming-v3-api-default (credential: ASSEMBLYAI_API_KEY)

Synthetic input is setup evidence only. It is never human-talking, Meet, microphone,
or provider-quality evidence unless an explicit live run used that exact evidence class.
`;

async function main() {
  const raw = parseCliArgs(process.argv.slice(2));
  if (raw.help) {
    console.log(HELP);
    return;
  }
  const options = validateOptions(raw);
  const result = await evaluate(options);
  console.log(JSON.stringify(result, null, 2));
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(`transcription-eval: ${sanitizeError(error, null)}`);
    process.exitCode = 1;
  });
}
