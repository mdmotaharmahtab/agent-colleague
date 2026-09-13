/* global AbortController, Buffer, clearTimeout, fetch, process, setTimeout */

/**
 * Deterministic generator for the UsefulNote realistic office sprint-meeting
 * fixture. Given a tracked conversation plan it renders one anonymous synthetic
 * speaker track per turn through the official OpenAI speech endpoint, schedules
 * and mixes those tracks at a fixed sample rate, and writes the audio plus its
 * exact reference, turn, speaker, term, disclosure, and SHA-256 manifest files.
 *
 * The rendered audio is diagnostic input preparation only. It never completes a
 * UsefulNote milestone, never selects the product provider, and never replaces
 * authenticated real-Meet evidence captured through the production extension.
 *
 * Dependency free: Node 22 built-ins and global fetch only.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const GENERATOR_PATH = fileURLToPath(import.meta.url);
export const repoRoot = resolve(dirname(GENERATOR_PATH), "../..");
export const SECRETS_ROOT = resolve(repoRoot, "secrets");
export const EVIDENCE_ROOT = resolve(repoRoot, ".local", "evidence");
export const DEFAULT_PLAN_PATH = resolve(
  dirname(GENERATOR_PATH),
  "fixtures",
  "sprint-meeting-v1.json",
);

/** The exact endpoint, method, and model this generator is allowed to call. */
export const SPEECH_ENDPOINT = "https://api.openai.com/v1/audio/speech";
export const SPEECH_METHOD = "POST";
export const SPEECH_MODEL = "gpt-4o-mini-tts-2025-12-15";
export const SPEECH_RESPONSE_FORMAT = "wav";

/** Built-in speech voices the OpenAI speech endpoint accepts by name. */
export const SUPPORTED_VOICES = Object.freeze([
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
]);

export const OUTPUT_FILES = Object.freeze({
  audio: "sprint-meeting.wav",
  reference: "reference.txt",
  terms: "domain-terms.json",
  turns: "turns.json",
  speakers: "speakers.json",
  disclosure: "disclosure.txt",
  manifest: "manifest.json",
});

const MAX_KEY_CHARACTERS = 4096;
const MAX_TURN_CHARACTERS = 400;
const REQUEST_TIMEOUT_MS = 60_000;
const STREAMING_SIZE = 0xffffffff;

function fail(message) {
  throw new Error(message);
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isInside(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

export function relativeProjectPath(path) {
  return relative(repoRoot, path).split(sep).join("/");
}

/* ------------------------------------------------------------------ *
 * Command line
 * ------------------------------------------------------------------ */

/** Parse the two required options; both must be given explicitly. */
export function parseGenerateArgs(argv) {
  const allowed = new Set(["key-file", "output-dir"]);
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) fail("Unexpected positional argument");
    const name = token.slice(2);
    if (!allowed.has(name)) fail(`Unknown option: --${name}`);
    if (Object.hasOwn(values, name)) fail(`Duplicate option: --${name}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`Missing value for --${name}`);
    values[name] = value;
  }
  for (const name of allowed) {
    if (!values[name]) fail(`--${name} is required`);
  }
  return values;
}

function requireContained(input, boundary, label) {
  if (typeof input !== "string" || !input.trim()) fail(`${label} must be a path`);
  if (input.includes("\0")) fail(`${label} must not contain a null byte`);
  const path = resolve(repoRoot, input);
  if (!isInside(boundary, path)) fail(`${label} must stay inside ${relativeProjectPath(boundary)}`);
  if (path === boundary) fail(`${label} must not be ${relativeProjectPath(boundary)} itself`);
  return path;
}

/** The API key may only be read from an ignored project secrets file. */
export function resolveKeyFilePath(input) {
  return requireContained(input, SECRETS_ROOT, "Key file");
}

/** Generated audio and manifests may only be written under .local/evidence. */
export function resolveOutputDir(input) {
  return requireContained(input, EVIDENCE_ROOT, "Output directory");
}

/** Absolute paths of every file this run would create. */
export function outputPaths(outputDir) {
  return Object.fromEntries(
    Object.entries(OUTPUT_FILES).map(([key, name]) => [key, join(outputDir, name)]),
  );
}

/* ------------------------------------------------------------------ *
 * Secret handling
 * ------------------------------------------------------------------ */

/** Remove an exact secret and bearer-style tokens from any text before it is shown. */
export function redactSecret(value, apiKey = "") {
  let text = typeof value === "string" ? value : String(value ?? "unknown_error");
  if (apiKey) text = text.split(apiKey).join("[REDACTED]");
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]");
  text = text.replace(/\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
  return text.slice(0, 1000);
}

export function publicError(error, apiKey = "") {
  return redactSecret(error instanceof Error ? error.message : error, apiKey);
}

/** Fail closed if a serializable artifact would carry the key or a bearer token. */
export function assertNoSecretDisclosure(payload, apiKey = "") {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
  if (apiKey && serialized.includes(apiKey)) fail("Artifact would disclose the provider key");
  if (/\bsk-[A-Za-z0-9_-]{8,}/.test(serialized)) fail("Artifact would disclose a bearer token");
  return true;
}

export function normalizeApiKey(bytes) {
  const raw = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes ?? "");
  const key = raw.replace(/^\uFEFF/u, "").trim();
  if (!key) fail("Key file is empty");
  if (key.length > MAX_KEY_CHARACTERS) fail("Key file is too large to be a single API key");
  if (/\s/.test(key)) fail("Key file must contain exactly one whitespace-free key");
  return key;
}

/* ------------------------------------------------------------------ *
 * Plan parsing and validation
 * ------------------------------------------------------------------ */

function requireInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value)) fail(`${label} must be an integer`);
  if (value < min || value > max) fail(`${label} must be between ${min} and ${max}`);
  return value;
}

function requireText(value, label, { max = MAX_TURN_CHARACTERS } = {}) {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be a non-empty string`);
  if (value.length > max) fail(`${label} is longer than ${max} characters`);
  if (value !== value.trim()) fail(`${label} must not have leading or trailing whitespace`);
  return value;
}

/** Normalize text the way the transcription evaluator does, for term checks. */
export function normalizeForMatching(value) {
  if (typeof value !== "string") fail("Text to normalize must be a string");
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function phraseOccurrences(haystack, needle) {
  let count = 0;
  for (let index = 0; index <= haystack.length - needle.length; index++) {
    if (needle.every((token, offset) => haystack[index + offset] === token)) count++;
  }
  return count;
}

/**
 * Strictly validate a conversation plan. Every structural, ordering, speaker,
 * overlap, term, and provider constraint is checked here so a malformed plan can
 * never reach the network or the mixer.
 */
export function parseFixturePlan(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) fail("Plan must be a JSON object");
  if (plan.schemaVersion !== 1) fail("Plan schemaVersion must be 1");
  requireText(plan.id, "Plan id", { max: 64 });
  requireText(plan.title, "Plan title", { max: 200 });
  if (plan.synthetic !== true) fail("Plan must declare synthetic: true");
  requireText(plan.syntheticLabel, "Plan syntheticLabel", { max: 500 });
  if (plan.acceptanceClass !== "diagnostic_input_preparation_only") {
    fail("Plan acceptanceClass must be diagnostic_input_preparation_only");
  }
  requireText(plan.acceptanceNote, "Plan acceptanceNote", { max: 800 });

  const provider = plan.provider;
  if (!provider || typeof provider !== "object") fail("Plan must declare a provider block");
  if (provider.endpoint !== SPEECH_ENDPOINT) fail("Plan endpoint must be the OpenAI speech API");
  if (provider.method !== SPEECH_METHOD) fail("Plan provider method must be POST");
  if (provider.model !== SPEECH_MODEL) fail(`Plan provider model must be exactly ${SPEECH_MODEL}`);
  if (provider.responseFormat !== SPEECH_RESPONSE_FORMAT) {
    fail("Plan provider responseFormat must be wav");
  }

  const audio = plan.audio;
  if (!audio || typeof audio !== "object") fail("Plan must declare an audio block");
  requireInteger(audio.outputSampleRate, "Plan outputSampleRate", { min: 8000, max: 48_000 });
  if (audio.channels !== 1) fail("Plan audio must be mono");
  if (audio.bitsPerSample !== 16) fail("Plan audio must be 16-bit");
  requireInteger(audio.leadInMs, "Plan leadInMs", { max: 10_000 });
  requireInteger(audio.tailMs, "Plan tailMs", { max: 10_000 });
  if (typeof audio.peakTarget !== "number" || !(audio.peakTarget > 0) || audio.peakTarget > 0.99) {
    fail("Plan peakTarget must be a number in (0, 0.99]");
  }

  const target = plan.targetDurationMs;
  if (!target || typeof target !== "object") fail("Plan must declare targetDurationMs");
  requireInteger(target.min, "Plan targetDurationMs.min", { min: 1000, max: 600_000 });
  requireInteger(target.max, "Plan targetDurationMs.max", { min: 1000, max: 600_000 });
  if (target.max <= target.min) fail("Plan targetDurationMs.max must exceed its min");

  const bound = plan.providerBound;
  if (!bound || typeof bound !== "object") fail("Plan must declare providerBound");
  requireInteger(bound.driverLeadSilenceMs, "Plan driverLeadSilenceMs", { max: 600_000 });
  requireInteger(bound.driverTailSilenceMs, "Plan driverTailSilenceMs", { max: 600_000 });
  requireInteger(bound.absoluteMs, "Plan absoluteMs", { min: 1000, max: 600_000 });
  if (target.max + bound.driverLeadSilenceMs + bound.driverTailSilenceMs >= bound.absoluteMs) {
    fail("Plan target duration plus the driver lead and tail reaches the provider bound");
  }

  const overlapPolicy = plan.overlapPolicy;
  if (!overlapPolicy || typeof overlapPolicy !== "object") fail("Plan must declare overlapPolicy");
  requireInteger(overlapPolicy.maxOverlapMs, "Plan maxOverlapMs", { min: 1, max: 5000 });
  requireInteger(overlapPolicy.maxOverlapCount, "Plan maxOverlapCount", { min: 1, max: 20 });
  if (
    typeof overlapPolicy.maxOverlapRatio !== "number" ||
    !(overlapPolicy.maxOverlapRatio > 0) ||
    overlapPolicy.maxOverlapRatio > 0.25
  ) {
    fail("Plan maxOverlapRatio must keep overlap limited, in (0, 0.25]");
  }

  if (!Array.isArray(plan.requiredPhenomena) || plan.requiredPhenomena.length === 0) {
    fail("Plan must list requiredPhenomena");
  }
  const requiredPhenomena = new Set();
  for (const item of plan.requiredPhenomena) {
    requireText(item, "Required phenomenon", { max: 40 });
    if (requiredPhenomena.has(item)) fail(`Duplicate required phenomenon: ${item}`);
    requiredPhenomena.add(item);
  }

  if (!Array.isArray(plan.speakers) || plan.speakers.length !== 4) {
    fail("Plan must declare exactly 4 anonymous speakers");
  }
  const speakerIds = new Set();
  const voices = new Set();
  for (const speaker of plan.speakers) {
    if (!speaker || typeof speaker !== "object") fail("Each speaker must be an object");
    requireText(speaker.id, "Speaker id", { max: 16 });
    if (speakerIds.has(speaker.id)) fail(`Duplicate speaker id: ${speaker.id}`);
    speakerIds.add(speaker.id);
    requireText(speaker.label, "Speaker label", { max: 40 });
    requireText(speaker.role, "Speaker role", { max: 60 });
    requireText(speaker.instructions, "Speaker instructions", { max: 600 });
    if (!SUPPORTED_VOICES.includes(speaker.voice)) {
      fail(`Speaker voice must be a supported built-in voice: ${String(speaker.voice)}`);
    }
    if (voices.has(speaker.voice)) fail(`Speakers must use distinct voices: ${speaker.voice}`);
    voices.add(speaker.voice);
  }

  if (!Array.isArray(plan.turns) || plan.turns.length < 12 || plan.turns.length > 16) {
    fail("Plan must contain between 12 and 16 turns");
  }
  const turnIds = new Set();
  plan.turns.forEach((turn, index) => {
    if (!turn || typeof turn !== "object") fail("Each turn must be an object");
    requireText(turn.id, "Turn id", { max: 16 });
    if (turnIds.has(turn.id)) fail(`Duplicate turn id: ${turn.id}`);
    turnIds.add(turn.id);
    if (!speakerIds.has(turn.speaker)) fail(`Turn ${turn.id} names an unknown speaker`);
    requireText(turn.text, `Turn ${turn.id} text`);
    requireInteger(turn.gapBeforeMs, `Turn ${turn.id} gapBeforeMs`, { max: 5000 });
    requireInteger(turn.overlapWithPreviousMs, `Turn ${turn.id} overlapWithPreviousMs`, {
      max: overlapPolicy.maxOverlapMs,
    });
    if (turn.overlapWithPreviousMs > 0 && turn.gapBeforeMs > 0) {
      fail(`Turn ${turn.id} cannot declare both a gap and an overlap`);
    }
    if (index === 0 && turn.overlapWithPreviousMs > 0) fail("The first turn cannot overlap");
    if (index === 0 && turn.gapBeforeMs > 0) fail("The first turn must not declare a gap");
    if (index > 0 && turn.overlapWithPreviousMs > 0) {
      const previous = plan.turns[index - 1];
      if (previous.speaker === turn.speaker) {
        fail(`Turn ${turn.id} cannot overlap a turn by the same speaker`);
      }
      if (previous.overlapWithPreviousMs > 0) {
        fail(`Turn ${turn.id} would create a three-way overlap`);
      }
    }
    if (!Array.isArray(turn.phenomena) || turn.phenomena.length === 0) {
      fail(`Turn ${turn.id} must declare at least one phenomenon`);
    }
    for (const item of turn.phenomena) {
      requireText(item, `Turn ${turn.id} phenomenon`, { max: 40 });
      if (!requiredPhenomena.has(item))
        fail(`Turn ${turn.id} declares unknown phenomenon: ${item}`);
    }
    if (turn.phenomena.includes("overlap") !== turn.overlapWithPreviousMs > 0) {
      fail(`Turn ${turn.id} overlap phenomenon and overlap milliseconds disagree`);
    }
  });

  const overlapCount = plan.turns.filter((turn) => turn.overlapWithPreviousMs > 0).length;
  if (overlapCount === 0) fail("Plan must declare at least one limited overlap");
  if (overlapCount > overlapPolicy.maxOverlapCount) fail("Plan declares too many overlaps");

  if (!Array.isArray(plan.terms) || plan.terms.length < 3 || plan.terms.length > 100) {
    fail("Plan must list between 3 and 100 distinctive marker terms");
  }
  const normalizedTerms = new Set();
  const conversationWords = normalizeForMatching(
    plan.turns.map((turn) => turn.text).join(" "),
  ).split(" ");
  for (const term of plan.terms) {
    requireText(term, "Marker term", { max: 256 });
    const normalized = normalizeForMatching(term);
    if (!normalized) fail(`Marker term normalizes to nothing: ${term}`);
    if (normalizedTerms.has(normalized)) fail(`Duplicate normalized marker term: ${normalized}`);
    normalizedTerms.add(normalized);
    if (!phraseOccurrences(conversationWords, normalized.split(" "))) {
      fail(`Marker term does not occur in the conversation: ${term}`);
    }
  }

  return plan;
}

/**
 * Confirm the conversation actually exercises every required phenomenon plus the
 * exact date and number literals the owner asked realistic fixtures to contain.
 */
export function assertRequiredPhenomena(plan) {
  const present = new Set();
  for (const turn of plan.turns) for (const item of turn.phenomena) present.add(item);
  const missing = plan.requiredPhenomena.filter((item) => !present.has(item));
  if (missing.length) fail(`Conversation is missing required phenomena: ${missing.join(", ")}`);

  const text = plan.turns.map((turn) => turn.text).join(" ");
  const datePattern =
    /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)\b/i;
  const numberPattern =
    /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|first|second|third|[0-9]+)\b/i;
  if (!datePattern.test(text)) fail("Conversation must contain at least one exact date reference");
  if (!numberPattern.test(text)) fail("Conversation must contain at least one exact number");
  return { phenomena: [...present].sort() };
}

/* ------------------------------------------------------------------ *
 * WAV decoding, encoding, and resampling
 * ------------------------------------------------------------------ */

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return fail("WAV input must be a Buffer, ArrayBuffer, or typed array");
}

/**
 * Parse a provider WAV response into mono PCM16 samples.
 *
 * The speech endpoint streams its WAV, so the RIFF and data chunk sizes can be
 * placeholders; those two cases are derived from the actual byte length. Every
 * format field is still checked strictly.
 */
export function parseProviderWav(value) {
  const bytes = asBuffer(value);
  if (bytes.length < 44) fail("WAV response is too short");
  if (bytes.toString("ascii", 0, 4) !== "RIFF") fail("WAV response must start with RIFF");
  if (bytes.toString("ascii", 8, 12) !== "WAVE") fail("WAV response is not WAVE");
  const declaredRiff = bytes.readUInt32LE(4);
  if (declaredRiff !== STREAMING_SIZE && declaredRiff + 8 !== bytes.length) {
    fail(`WAV RIFF length mismatch: header=${declaredRiff + 8}, actual=${bytes.length}`);
  }

  let format = null;
  let pcm = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    let chunkBytes = bytes.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const streamed = chunkBytes === STREAMING_SIZE || (chunkId === "data" && chunkBytes === 0);
    if (streamed) chunkBytes = bytes.length - chunkStart;
    const chunkEnd = chunkStart + chunkBytes;
    if (chunkEnd > bytes.length) fail(`WAV ${chunkId} chunk exceeds the response boundary`);
    if (chunkId === "fmt ") {
      if (format) fail("WAV response contains more than one fmt chunk");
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
      if (pcm) fail("WAV response contains more than one data chunk");
      pcm = bytes.subarray(chunkStart, chunkEnd);
    }
    offset = chunkEnd + (chunkBytes % 2);
  }

  if (!format) fail("WAV response is missing its fmt chunk");
  if (!pcm) fail("WAV response is missing its data chunk");
  if (format.audioFormat !== 1) fail("WAV response must be integer PCM (format 1)");
  if (format.channels !== 1) fail("WAV response must be mono");
  if (format.bitsPerSample !== 16) fail("WAV response must use 16-bit samples");
  if (format.sampleRate < 8000 || format.sampleRate > 48_000) {
    fail("WAV response sample rate must be between 8000 and 48000 Hz");
  }
  if (format.blockAlign !== 2) fail("WAV response block alignment must be 2 bytes");
  if (format.byteRate !== format.sampleRate * format.blockAlign) {
    fail("WAV response byte rate does not match its PCM format");
  }
  const usableBytes = pcm.length - (pcm.length % 2);
  if (usableBytes === 0) fail("WAV response data chunk is empty");

  const samples = new Int16Array(usableBytes / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = pcm.readInt16LE(index * 2);
  return {
    samples,
    sampleRate: format.sampleRate,
    channels: 1,
    bitsPerSample: 16,
    encoding: "pcm_s16le",
    sampleCount: samples.length,
    durationMs: (samples.length / format.sampleRate) * 1000,
    sha256: sha256Hex(bytes),
    byteLength: bytes.length,
  };
}

/** Write a canonical 44-byte-header mono PCM16 WAV. */
export function encodePcm16MonoWav(sampleRate, samples) {
  requireInteger(sampleRate, "Encode sample rate", { min: 8000, max: 48_000 });
  if (!(samples instanceof Int16Array)) fail("Encode samples must be an Int16Array");
  if (samples.length === 0) fail("Encode samples must not be empty");
  const pcmBytes = samples.length * 2;
  const output = Buffer.alloc(44 + pcmBytes);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(36 + pcmBytes, 4);
  output.write("WAVE", 8, "ascii");
  output.write("fmt ", 12, "ascii");
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36, "ascii");
  output.writeUInt32LE(pcmBytes, 40);
  for (let index = 0; index < samples.length; index++) {
    output.writeInt16LE(samples[index], 44 + index * 2);
  }
  return output;
}

function clampInt16(value) {
  const rounded = Math.round(value);
  if (rounded > 32_767) return 32_767;
  if (rounded < -32_768) return -32_768;
  return rounded;
}

/**
 * Deterministic linear-interpolation resampler. Provider audio arrives at the
 * speech endpoint's own rate; every track is brought to one fixed project rate
 * before scheduling so mixing stays sample exact.
 */
export function resamplePcm16(samples, fromRate, toRate) {
  if (!(samples instanceof Int16Array)) fail("Resample input must be an Int16Array");
  if (samples.length === 0) fail("Resample input must contain samples");
  requireInteger(fromRate, "Resample source rate", { min: 8000, max: 48_000 });
  requireInteger(toRate, "Resample target rate", { min: 8000, max: 48_000 });
  if (fromRate === toRate) return Int16Array.from(samples);
  const outputLength = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const output = new Int16Array(outputLength);
  const last = samples.length - 1;
  for (let index = 0; index < outputLength; index++) {
    const position = (index * fromRate) / toRate;
    const base = Math.floor(position);
    const fraction = position - base;
    const left = samples[Math.min(base, last)];
    const right = samples[Math.min(base + 1, last)];
    output[index] = clampInt16(left + (right - left) * fraction);
  }
  return output;
}

/* ------------------------------------------------------------------ *
 * Scheduling and mixing
 * ------------------------------------------------------------------ */

function msToSamples(ms, sampleRate) {
  return Math.round((ms * sampleRate) / 1000);
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/** The Meet driver prepends a 45-second lead; the sum must stay under the bound. */
export function assertWithinProviderBound(plan, totalMs) {
  const { driverLeadSilenceMs, driverTailSilenceMs, absoluteMs } = plan.providerBound;
  const preparedMs = totalMs + driverLeadSilenceMs + driverTailSilenceMs;
  if (preparedMs >= absoluteMs) {
    fail(
      `Prepared speaker media would be ${Math.round(preparedMs)} ms, at or past the ` +
        `${absoluteMs} ms provider bound`,
    );
  }
  return {
    conversationMs: round3(totalMs),
    driverLeadSilenceMs,
    driverTailSilenceMs,
    preparedMs: round3(preparedMs),
    absoluteMs,
    marginMs: round3(absoluteMs - preparedMs),
  };
}

/**
 * Place every turn on one fixed-rate timeline using the plan's declared gaps and
 * limited overlaps, then check the result against the overlap policy, the target
 * duration window, and the driver's provider bound.
 */
export function scheduleTurns(plan, renderedDurationsMs) {
  if (!Array.isArray(renderedDurationsMs) || renderedDurationsMs.length !== plan.turns.length) {
    fail("Rendered durations must align one-to-one with the planned turns");
  }
  const sampleRate = plan.audio.outputSampleRate;
  const scheduled = [];
  let previousEndMs = plan.audio.leadInMs;
  let totalOverlapMs = 0;

  plan.turns.forEach((turn, index) => {
    const durationMs = renderedDurationsMs[index];
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      fail(`Turn ${turn.id} has no rendered audio`);
    }
    let startMs;
    if (index === 0) {
      startMs = plan.audio.leadInMs;
    } else if (turn.overlapWithPreviousMs > 0) {
      const overlapMs = turn.overlapWithPreviousMs;
      if (overlapMs >= renderedDurationsMs[index - 1] || overlapMs >= durationMs) {
        fail(`Turn ${turn.id} overlap is not shorter than both overlapping turns`);
      }
      startMs = previousEndMs - overlapMs;
      totalOverlapMs += overlapMs;
    } else {
      startMs = previousEndMs + turn.gapBeforeMs;
    }
    if (startMs < 0) fail(`Turn ${turn.id} would start before the timeline`);
    scheduled.push({
      id: turn.id,
      speaker: turn.speaker,
      index,
      startMs: round3(startMs),
      endMs: round3(startMs + durationMs),
      durationMs: round3(durationMs),
      startSample: msToSamples(startMs, sampleRate),
      gapBeforeMs: turn.gapBeforeMs,
      overlapWithPreviousMs: turn.overlapWithPreviousMs,
      phenomena: [...turn.phenomena],
    });
    previousEndMs = startMs + durationMs;
  });

  const speechEndMs = Math.max(...scheduled.map((turn) => turn.endMs));
  const totalMs = speechEndMs + plan.audio.tailMs;
  const totalSamples = msToSamples(totalMs, sampleRate);

  if (totalOverlapMs > plan.overlapPolicy.maxOverlapRatio * totalMs) {
    fail("Scheduled overlap exceeds the limited-overlap ratio");
  }
  if (totalMs < plan.targetDurationMs.min || totalMs > plan.targetDurationMs.max) {
    fail(
      `Scheduled conversation is ${Math.round(totalMs)} ms, outside the ` +
        `${plan.targetDurationMs.min}-${plan.targetDurationMs.max} ms target`,
    );
  }
  const providerBound = assertWithinProviderBound(plan, totalMs);

  return {
    sampleRate,
    turns: scheduled,
    speechEndMs: round3(speechEndMs),
    totalMs: round3(totalMs),
    totalSamples,
    totalOverlapMs,
    overlapCount: scheduled.filter((turn) => turn.overlapWithPreviousMs > 0).length,
    providerBound,
  };
}

/**
 * Sum every scheduled track into one timeline and scale the result so the mixed
 * peak lands on the plan's headroom target. Overlapping turns therefore never
 * clip, and the gain depends only on the inputs, so the mix is deterministic.
 */
export function mixTracks(tracks, { sampleRate, totalSamples, peakTarget }) {
  if (!Array.isArray(tracks) || tracks.length === 0) fail("Mix requires at least one track");
  requireInteger(totalSamples, "Mix total samples", { min: 1 });
  requireInteger(sampleRate, "Mix sample rate", { min: 8000, max: 48_000 });
  if (typeof peakTarget !== "number" || !(peakTarget > 0) || peakTarget > 0.99) {
    fail("Mix peak target must be a number in (0, 0.99]");
  }
  const accumulator = new Float64Array(totalSamples);
  for (const track of tracks) {
    const { startSample, samples } = track;
    requireInteger(startSample, "Track start sample", { min: 0 });
    if (!(samples instanceof Int16Array)) fail("Track samples must be an Int16Array");
    if (startSample + samples.length > totalSamples) fail("Track extends past the mixed timeline");
    for (let index = 0; index < samples.length; index++) {
      accumulator[startSample + index] += samples[index];
    }
  }
  let sourcePeak = 0;
  for (let index = 0; index < accumulator.length; index++) {
    const magnitude = Math.abs(accumulator[index]);
    if (magnitude > sourcePeak) sourcePeak = magnitude;
  }
  const ceiling = peakTarget * 32_767;
  const gain = sourcePeak > ceiling ? ceiling / sourcePeak : 1;
  const mixed = new Int16Array(totalSamples);
  let mixedPeak = 0;
  for (let index = 0; index < totalSamples; index++) {
    const sample = clampInt16(accumulator[index] * gain);
    mixed[index] = sample;
    const magnitude = Math.abs(sample);
    if (magnitude > mixedPeak) mixedPeak = magnitude;
  }
  if (mixedPeak >= 32_767) fail("Mixed audio reached full scale and would clip");
  return { samples: mixed, gain, sourcePeak, mixedPeak };
}

/* ------------------------------------------------------------------ *
 * Artifacts
 * ------------------------------------------------------------------ */

/** The exact reference transcript: turns in scheduled start order, one line each. */
export function buildReferenceText(plan, schedule) {
  const byId = new Map(plan.turns.map((turn) => [turn.id, turn]));
  const ordered = [...schedule.turns].sort(
    (left, right) => left.startMs - right.startMs || left.index - right.index,
  );
  return `${ordered.map((turn) => byId.get(turn.id).text).join("\n")}\n`;
}

export function buildTurnsArtifact(plan, schedule) {
  const byId = new Map(plan.turns.map((turn) => [turn.id, turn]));
  return [...schedule.turns]
    .sort((left, right) => left.startMs - right.startMs || left.index - right.index)
    .map((turn) => ({
      id: turn.id,
      speaker: turn.speaker,
      start: round3(turn.startMs / 1000),
      end: round3(turn.endMs / 1000),
      startMs: turn.startMs,
      endMs: turn.endMs,
      durationMs: turn.durationMs,
      gapBeforeMs: turn.gapBeforeMs,
      overlapWithPreviousMs: turn.overlapWithPreviousMs,
      phenomena: turn.phenomena,
      synthetic: true,
      text: byId.get(turn.id).text,
    }));
}

export function buildSpeakersArtifact(plan, renders = []) {
  const renderByTurn = new Map(renders.map((render) => [render.turnId, render]));
  return plan.speakers.map((speaker) => {
    const turnIds = plan.turns.filter((turn) => turn.speaker === speaker.id).map((turn) => turn.id);
    const rendered = turnIds.map((id) => renderByTurn.get(id)).filter(Boolean);
    return {
      id: speaker.id,
      label: speaker.label,
      role: speaker.role,
      anonymous: true,
      synthetic: true,
      voice: speaker.voice,
      instructions: speaker.instructions,
      model: SPEECH_MODEL,
      turnIds,
      sourceSampleRates: [...new Set(rendered.map((item) => item.sourceSampleRate))].sort(
        (left, right) => left - right,
      ),
    };
  });
}

export function buildDisclosureText(plan) {
  return [
    plan.syntheticLabel,
    "",
    `Fixture: ${plan.id} - ${plan.title}`,
    `Speech model: ${SPEECH_MODEL} via ${SPEECH_METHOD} ${SPEECH_ENDPOINT}`,
    `Speakers: ${plan.speakers.length} anonymous roles, one distinct built-in voice each.`,
    `Turns: ${plan.turns.length}.`,
    "",
    `Acceptance class: ${plan.acceptanceClass}`,
    plan.acceptanceNote,
    "",
    "Do not present this audio or its transcript as a recording of real people.",
    "",
  ].join("\n");
}

export function buildManifest({
  plan,
  schedule,
  mix,
  files,
  renders,
  generatedAt,
  planSha256,
  planPath = DEFAULT_PLAN_PATH,
}) {
  requireText(generatedAt, "Manifest generatedAt", { max: 40 });
  if (!/^[a-f0-9]{64}$/.test(String(planSha256))) fail("Manifest planSha256 must be a SHA-256 hex");
  const fileByName = new Map(files.map((file) => [file.name, file]));
  const boundFile = (name) => {
    const file = fileByName.get(name);
    if (!file) fail(`Manifest is missing generated file ${name}`);
    return { path: name, byteLength: file.byteLength, sha256: file.sha256 };
  };
  return {
    schemaVersion: 1,
    fixtureId: plan.id,
    fixtureClass: "synthetic-tts-sprint-conversation",
    acceptanceClassification: "diagnostic-input-only",
    title: plan.title,
    generatedAt,
    generator: relativeProjectPath(GENERATOR_PATH),
    plan: { path: relativeProjectPath(planPath), sha256: planSha256 },
    synthetic: true,
    syntheticLabel: plan.syntheticLabel,
    acceptanceClass: plan.acceptanceClass,
    acceptanceNote: plan.acceptanceNote,
    provider: {
      endpoint: SPEECH_ENDPOINT,
      method: SPEECH_METHOD,
      model: SPEECH_MODEL,
      responseFormat: SPEECH_RESPONSE_FORMAT,
      credential: "required project secrets file; its path, bytes, and value are excluded here",
    },
    audio: {
      file: OUTPUT_FILES.audio,
      ...boundFile(OUTPUT_FILES.audio),
      sampleRate: schedule.sampleRate,
      channels: 1,
      bitsPerSample: 16,
      encoding: "pcm_s16le",
      durationMs: schedule.totalMs,
      sampleCount: schedule.totalSamples,
      mixGain: round3(mix.gain),
      mixedPeak: mix.mixedPeak,
      clipped: false,
    },
    reference: boundFile(OUTPUT_FILES.reference),
    domainTerms: boundFile(OUTPUT_FILES.terms),
    turns: boundFile(OUTPUT_FILES.turns),
    speakers: boundFile(OUTPUT_FILES.speakers),
    conversation: {
      speakers: plan.speakers.length,
      turns: plan.turns.length,
      overlapCount: schedule.overlapCount,
      totalOverlapMs: schedule.totalOverlapMs,
      phenomena: [...new Set(plan.turns.flatMap((turn) => turn.phenomena))].sort(),
      terms: [...plan.terms],
    },
    providerBound: schedule.providerBound,
    renders: renders.map((render) => ({
      turnId: render.turnId,
      speaker: render.speaker,
      voice: render.voice,
      sourceSampleRate: render.sourceSampleRate,
      sourceSha256: render.sourceSha256,
      sourceByteLength: render.sourceByteLength,
      sourceDurationMs: round3(render.sourceDurationMs),
      resampled: render.resampled,
      renderedDurationMs: round3(render.renderedDurationMs),
    })),
    files: files.map((file) => ({
      name: file.name,
      byteLength: file.byteLength,
      sha256: file.sha256,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * Provider call
 * ------------------------------------------------------------------ */

/** One official speech request for one turn. Never logs or returns the key. */
export async function requestTurnSpeech({ apiKey, text, voice, instructions, fetchImpl = fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(SPEECH_ENDPOINT, {
      method: SPEECH_METHOD,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: SPEECH_MODEL,
        input: text,
        voice,
        instructions,
        response_format: SPEECH_RESPONSE_FORMAT,
      }),
      signal: controller.signal,
    });
    if (!response.ok) fail(`Speech request failed with HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Generation
 * ------------------------------------------------------------------ */

async function writeNewFile(path, contents, apiKey) {
  const bytes = Buffer.isBuffer(contents) ? contents : Buffer.from(contents, "utf8");
  if (!Buffer.isBuffer(contents)) assertNoSecretDisclosure(contents, apiKey);
  await writeFile(path, bytes, { flag: "wx" });
  return { byteLength: bytes.length, sha256: sha256Hex(bytes) };
}

export async function generateSprintFixture({
  keyFile,
  outputDir,
  planPath = DEFAULT_PLAN_PATH,
  fetchImpl = fetch,
  now = () => new Date(),
}) {
  const keyPath = resolveKeyFilePath(keyFile);
  const outputRoot = resolveOutputDir(outputDir);
  const paths = outputPaths(outputRoot);

  const planBytes = await readFile(planPath);
  const planSha256 = sha256Hex(planBytes);
  const plan = parseFixturePlan(planBytes.toString("utf8"));
  assertRequiredPhenomena(plan);

  let apiKey = "";
  try {
    // Read and validate the key first so an unusable key never strands an empty
    // output directory that would then refuse the retry.
    apiKey = normalizeApiKey(await readFile(keyPath));

    await mkdir(dirname(outputRoot), { recursive: true });
    // Non-recursive on purpose: an existing output directory is never reused.
    await mkdir(outputRoot).catch((error) => {
      if (error?.code === "EEXIST") fail("Output directory already exists; choose a new directory");
      throw error;
    });

    const speakerById = new Map(plan.speakers.map((speaker) => [speaker.id, speaker]));
    const renders = [];

    for (const turn of plan.turns) {
      const speaker = speakerById.get(turn.speaker);
      const bytes = await requestTurnSpeech({
        apiKey,
        text: turn.text,
        voice: speaker.voice,
        instructions: speaker.instructions,
        fetchImpl,
      });
      const decoded = parseProviderWav(bytes);
      const resampled = decoded.sampleRate !== plan.audio.outputSampleRate;
      const samples = resampled
        ? resamplePcm16(decoded.samples, decoded.sampleRate, plan.audio.outputSampleRate)
        : Int16Array.from(decoded.samples);
      renders.push({
        turnId: turn.id,
        speaker: turn.speaker,
        voice: speaker.voice,
        sourceSampleRate: decoded.sampleRate,
        sourceSha256: decoded.sha256,
        sourceByteLength: decoded.byteLength,
        sourceDurationMs: decoded.durationMs,
        resampled,
        renderedDurationMs: (samples.length / plan.audio.outputSampleRate) * 1000,
        samples,
      });
    }

    const schedule = scheduleTurns(
      plan,
      renders.map((render) => render.renderedDurationMs),
    );
    const renderByTurn = new Map(renders.map((render) => [render.turnId, render]));
    const mix = mixTracks(
      schedule.turns.map((turn) => ({
        startSample: turn.startSample,
        samples: renderByTurn.get(turn.id).samples,
      })),
      {
        sampleRate: schedule.sampleRate,
        totalSamples: schedule.totalSamples,
        peakTarget: plan.audio.peakTarget,
      },
    );

    const contentsByKey = {
      audio: encodePcm16MonoWav(schedule.sampleRate, mix.samples),
      reference: buildReferenceText(plan, schedule),
      terms: `${JSON.stringify(plan.terms, null, 2)}\n`,
      turns: `${JSON.stringify(buildTurnsArtifact(plan, schedule), null, 2)}\n`,
      speakers: `${JSON.stringify(buildSpeakersArtifact(plan, renders), null, 2)}\n`,
      disclosure: buildDisclosureText(plan),
    };

    const files = [];
    for (const key of ["audio", "reference", "terms", "turns", "speakers", "disclosure"]) {
      const record = await writeNewFile(paths[key], contentsByKey[key], apiKey);
      files.push({ name: OUTPUT_FILES[key], ...record });
    }

    const manifest = buildManifest({
      plan,
      schedule,
      mix,
      files,
      renders,
      planSha256,
      planPath,
      generatedAt: now().toISOString(),
    });
    assertNoSecretDisclosure(manifest, apiKey);
    const manifestRecord = await writeNewFile(
      paths.manifest,
      `${JSON.stringify(manifest, null, 2)}\n`,
      apiKey,
    );

    return {
      outputDir: relativeProjectPath(outputRoot),
      audioPath: relativeProjectPath(paths.audio),
      sampleRate: schedule.sampleRate,
      durationMs: schedule.totalMs,
      speakers: plan.speakers.length,
      turns: plan.turns.length,
      overlapCount: schedule.overlapCount,
      providerBound: schedule.providerBound,
      acceptanceClass: plan.acceptanceClass,
      files: [...files, { name: OUTPUT_FILES.manifest, ...manifestRecord }],
    };
  } catch (error) {
    throw new Error(publicError(error, apiKey));
  } finally {
    apiKey = "";
  }
}

export const HELP = `UsefulNote sprint-meeting fixture generator

  node tools/meeting-eval/generate-sprint-fixture.mjs \\
    --key-file secrets/<provider>/api_key.txt \\
    --output-dir .local/evidence/<new-directory>

Renders the tracked anonymous sprint-meeting plan through ${SPEECH_MODEL} and
writes the mixed WAV plus its reference, turns, speakers, terms, disclosure, and
SHA-256 manifest. The key file must live inside the ignored project secrets
directory and is never printed or persisted. The output directory must not exist.
This audio is diagnostic input preparation only and never completes a milestone.
`;

async function main() {
  const args = parseGenerateArgs(process.argv.slice(2));
  const result = await generateSprintFixture({
    keyFile: args["key-file"],
    outputDir: args["output-dir"],
  });
  process.stdout.write(`${JSON.stringify({ stage: "fixture_written", ...result }, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === GENERATOR_PATH) {
  if (process.argv.includes("--help")) {
    process.stdout.write(HELP);
  } else {
    await main().catch((error) => {
      process.stderr.write(
        `${JSON.stringify({ stage: "fixture_failed", error: publicError(error) })}\n`,
      );
      process.exitCode = 1;
    });
  }
}
