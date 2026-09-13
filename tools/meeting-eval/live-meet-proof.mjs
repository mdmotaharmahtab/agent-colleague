/* global Buffer, Event, HTMLInputElement, URL, chrome, document, getComputedStyle, process, setTimeout, clearTimeout */

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import puppeteer from "../browser/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js";

import { closeProofBrowser } from "../browser/prove-extension.mjs";
import {
  createExtensionInstallProvenance,
  ensureRuntimePaths,
  inspectProcessIdentity,
  isoTimestamp,
  productionExtensionPath,
  repoRoot,
  resolveChromePath,
  sanitizePublicText,
  sanitizePublicValue,
  snapshotExtensionSource,
} from "../browser/lib/runtime.mjs";
import {
  normalizeTranscript,
  parsePcm16MonoWav,
  scoreDomainTerms,
  scoreTranscriptStability,
  scoreWordErrorRate,
} from "../transcription-eval/evaluate.mjs";

const DRIVER_PATH = fileURLToPath(import.meta.url);
const EVIDENCE_ROOT = resolve(repoRoot, ".local", "evidence");
const SECRETS_ROOT = resolve(repoRoot, "secrets");
export const ENGINE_SPECS = Object.freeze({
  openai: Object.freeze({ model: "gpt-live-transcribe", keySelector: "#openai-key" }),
  assemblyai: Object.freeze({
    model: "universal-3-5-pro",
    keySelector: "#assemblyai-key",
  }),
  deepgram: Object.freeze({ model: "nova-3", keySelector: "#deepgram-key" }),
});
const LISTENER_NAME = "UsefulNote Listener";
const SPEAKER_NAME = "UsefulNote Speaker";
const HARD_DEADLINE_MS = 280_000;
const ABSOLUTE_RUNTIME_LIMIT_MS = 300_000;
const PROVIDER_WORK_MS = 117_000;
const PROVIDER_ABSOLUTE_MS = 120_000;
const PROVIDER_STARTUP_ACCEPTANCE_MS = 8_000;
const FINAL_TAIL_QUIESCENCE_MS = 2_000;
const MEDIA_START_BOUND_MS = 12_000;
const PERSISTENT_PROFILE_LEAD_SILENCE_MS = 20_000;
const SPEAKER_LEAD_SILENCE_MS = 45_000;
const SPEAKER_TAIL_SILENCE_MS = 2_000;
const EXPECTED_SPEAKER_WAV = Object.freeze({
  sha256: "e1d0cd5e28f81fb9d1314b5a369641cf197560fe48909cdd9ae9e7aca56fa284",
  sampleRate: 48_000,
  channels: 1,
  bitsPerSample: 16,
  durationMs: 38_826.667,
});
const EXPECTED_REFERENCE_SHA256 =
  "7bb16d15a9854608f9ab30516c5a9ecb60347baacd62a82d5b32494b3349cf98";
const EXPECTED_DOMAIN_TERMS_SHA256 =
  "4426d3890478c4857e7e1d952a89a7d57bd12461b36a80ff077461189c2ef653";
const CREDENTIAL_FIELD_NAMES = new Set([
  "apikey",
  "api_key",
  "authorization",
  "bearertoken",
  "deepgramkey",
  "assemblyaikey",
  "openaikey",
  "secret",
]);
const JOIN_BLOCKING_TEXT = [
  "you can't join this call",
  "you cannot join this call",
  "the meeting has ended",
  "meeting not found",
  "invalid meeting",
];

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isInside(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function relativeProjectPath(path) {
  return relative(repoRoot, path).split(sep).join("/");
}

export function parseArgs(argv) {
  const allowed = new Set([
    "meeting-url",
    "key-file",
    "speaker-wav",
    "fixture-manifest",
    "expected-extension-sha256",
    "output",
    "listener-profile",
    "speaker-profile",
    "engine",
    "evidence-mode",
  ]);
  const required = new Set([
    "meeting-url",
    "key-file",
    "expected-extension-sha256",
    "output",
    "evidence-mode",
  ]);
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
  for (const name of required) {
    if (!values[name]) fail(`--${name} is required`);
  }
  if (Boolean(values["speaker-wav"]) === Boolean(values["fixture-manifest"])) {
    fail("Specify exactly one of --speaker-wav or --fixture-manifest");
  }
  if (!/^[a-f0-9]{64}$/.test(values["expected-extension-sha256"])) {
    fail("--expected-extension-sha256 must be a lowercase SHA-256 value");
  }
  values.engine ||= "openai";
  if (!Object.hasOwn(ENGINE_SPECS, values.engine)) {
    fail("--engine must be openai, assemblyai, or deepgram");
  }
  if (!new Set(["acceptance", "diagnostic"]).has(values["evidence-mode"])) {
    fail("--evidence-mode must be acceptance or diagnostic");
  }
  for (const name of ["listener-profile", "speaker-profile"]) {
    if (
      values[name] &&
      (!/^un004-[a-z0-9][a-z0-9._-]{2,63}$/.test(values[name]) || values[name].includes(".."))
    ) {
      fail(`--${name} must be a bounded un004-* project profile name`);
    }
  }
  if (
    values["listener-profile"] &&
    values["speaker-profile"] &&
    values["listener-profile"] === values["speaker-profile"]
  ) {
    fail("Persistent listener and speaker profiles must be distinct");
  }
  if (
    values["evidence-mode"] === "acceptance" &&
    (!values["listener-profile"] || !values["speaker-profile"])
  ) {
    fail("Acceptance mode requires both persistent authenticated profiles");
  }
  if (values["evidence-mode"] === "acceptance" && !values["fixture-manifest"]) {
    fail("Acceptance mode requires a bound conversation fixture manifest");
  }
  return values;
}

export function validateMeetingUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("--meeting-url must be an exact Google Meet code URL");
  }
  const match = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/.exec(url.pathname);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "meet.google.com" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !match
  ) {
    fail("--meeting-url must be an exact Google Meet code URL without query or fragment");
  }
  return { value: url.href, meetingCode: match[1].toLowerCase() };
}

function requireContainedFile(input, boundary, label) {
  const path = resolve(repoRoot, input);
  if (!isInside(boundary, path)) fail(`${label} must stay inside ${relativeProjectPath(boundary)}`);
  return path;
}

function outputPath(input) {
  const path = requireContainedFile(input, EVIDENCE_ROOT, "Output");
  if (!path.toLowerCase().endsWith(".json")) fail("Output must end in .json");
  const ignored = spawnSync("git", ["check-ignore", "-q", "--", path], {
    cwd: repoRoot,
    windowsHide: true,
  });
  if (ignored.status !== 0) fail("Output must be ignored by Git");
  return path;
}

async function snapshotRegularFile(path, label, { retainBytes = false } = {}) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink())
    fail(`${label} must be an unlinked regular file`);
  const bytes = await readFile(path);
  const after = await lstat(path, { bigint: true });
  const stable =
    after.isFile() &&
    !after.isSymbolicLink() &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
  if (!stable) fail(`${label} changed while being snapshotted`);
  const record = {
    path: relativeProjectPath(path),
    byteLength: bytes.length,
    sha256: sha256(bytes),
    mtimeNs: after.mtimeNs.toString(),
    ctimeNs: after.ctimeNs.toString(),
  };
  return retainBytes ? { record, bytes } : { record };
}

function manifestFilePath(manifestPath, value, label) {
  if (typeof value !== "string" || !value || isAbsolute(value)) {
    fail(`${label} path must be relative to the fixture manifest`);
  }
  const base = dirname(manifestPath);
  const path = resolve(base, value);
  if (!isInside(base, path) || !isInside(EVIDENCE_ROOT, path)) {
    fail(`${label} path escapes the fixture directory`);
  }
  return path;
}

export function validateFixtureManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Fixture manifest must be an object");
  }
  if (value.schemaVersion !== 1) fail("Fixture manifest schemaVersion must be 1");
  if (value.acceptanceClassification !== "diagnostic-input-only") {
    fail("Fixture manifest must classify generated audio as diagnostic input only");
  }
  if (typeof value.fixtureClass !== "string" || !value.fixtureClass.includes("conversation")) {
    fail("Fixture manifest must identify a conversation fixture");
  }
  const validateFile = (record, label) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      fail(`${label} manifest record is required`);
    }
    if (typeof record.path !== "string" || !record.path) fail(`${label} path is required`);
    if (!/^[a-f0-9]{64}$/.test(record.sha256 || "")) fail(`${label} SHA-256 is invalid`);
    if (!Number.isSafeInteger(record.byteLength) || record.byteLength < 1) {
      fail(`${label} byteLength is invalid`);
    }
  };
  validateFile(value.audio, "Audio");
  validateFile(value.reference, "Reference");
  validateFile(value.domainTerms, "Domain terms");
  validateFile(value.turns, "Turns");
  validateFile(value.speakers, "Speakers");
  if (
    value.audio.channels !== 1 ||
    value.audio.bitsPerSample !== 16 ||
    !Number.isSafeInteger(value.audio.sampleRate) ||
    value.audio.sampleRate < 8_000 ||
    value.audio.sampleRate > 48_000 ||
    typeof value.audio.durationMs !== "number" ||
    !Number.isFinite(value.audio.durationMs) ||
    value.audio.durationMs <= 0 ||
    value.audio.durationMs + SPEAKER_LEAD_SILENCE_MS + SPEAKER_TAIL_SILENCE_MS >=
      PROVIDER_ABSOLUTE_MS
  ) {
    fail("Fixture audio format or duration is outside the real-Meet provider bound");
  }
  return value;
}

export function acceptanceTimingBudget(sourceDurationMs) {
  if (typeof sourceDurationMs !== "number" || !Number.isFinite(sourceDurationMs)) {
    fail("Acceptance source duration is invalid");
  }
  const requiredMs =
    PROVIDER_STARTUP_ACCEPTANCE_MS +
    PERSISTENT_PROFILE_LEAD_SILENCE_MS +
    sourceDurationMs +
    SPEAKER_TAIL_SILENCE_MS +
    MEDIA_START_BOUND_MS +
    FINAL_TAIL_QUIESCENCE_MS;
  if (requiredMs >= PROVIDER_WORK_MS) {
    fail("Acceptance fixture cannot finish inside the provider work deadline");
  }
  return {
    providerWorkMs: PROVIDER_WORK_MS,
    providerStartupAcceptanceMs: PROVIDER_STARTUP_ACCEPTANCE_MS,
    persistentLeadSilenceMs: PERSISTENT_PROFILE_LEAD_SILENCE_MS,
    sourceDurationMs,
    speakerTailSilenceMs: SPEAKER_TAIL_SILENCE_MS,
    mediaStartBoundMs: MEDIA_START_BOUND_MS,
    finalTailQuiescenceMs: FINAL_TAIL_QUIESCENCE_MS,
    requiredMs,
    marginMs: PROVIDER_WORK_MS - requiredMs,
  };
}

export async function snapshotFixtureManifest(input) {
  const manifestPath = requireContainedFile(input, EVIDENCE_ROOT, "Fixture manifest");
  const manifest = await snapshotRegularFile(manifestPath, "Fixture manifest", {
    retainBytes: true,
  });
  if (manifest.record.byteLength > 64 * 1024) fail("Fixture manifest exceeds 64 KiB");
  let value;
  try {
    value = validateFixtureManifest(JSON.parse(manifest.bytes.toString("utf8")));
  } catch (error) {
    fail(`Fixture manifest is invalid: ${error instanceof Error ? error.message : error}`);
  }
  const wavPath = manifestFilePath(manifestPath, value.audio.path, "Audio");
  const referencePath = manifestFilePath(manifestPath, value.reference.path, "Reference");
  const termsPath = manifestFilePath(manifestPath, value.domainTerms.path, "Domain terms");
  const turnsPath = manifestFilePath(manifestPath, value.turns.path, "Turns");
  const speakersPath = manifestFilePath(manifestPath, value.speakers.path, "Speakers");
  const [wav, reference, terms, turns, speakers] = await Promise.all([
    snapshotRegularFile(wavPath, "speaker WAV", { retainBytes: true }),
    snapshotRegularFile(referencePath, "speaker reference", { retainBytes: true }),
    snapshotRegularFile(termsPath, "speaker domain terms", { retainBytes: true }),
    snapshotRegularFile(turnsPath, "fixture turns", { retainBytes: true }),
    snapshotRegularFile(speakersPath, "fixture speakers", { retainBytes: true }),
  ]);
  for (const [actual, expected, label] of [
    [wav.record, value.audio, "Audio"],
    [reference.record, value.reference, "Reference"],
    [terms.record, value.domainTerms, "Domain terms"],
    [turns.record, value.turns, "Turns"],
    [speakers.record, value.speakers, "Speakers"],
  ]) {
    if (actual.sha256 !== expected.sha256 || actual.byteLength !== expected.byteLength) {
      fail(`${label} bytes do not match the fixture manifest`);
    }
  }
  const parsedWav = parsePcm16MonoWav(wav.bytes);
  if (
    parsedWav.sampleRate !== value.audio.sampleRate ||
    parsedWav.channels !== value.audio.channels ||
    parsedWav.bitsPerSample !== value.audio.bitsPerSample ||
    Math.abs(parsedWav.durationMs - value.audio.durationMs) > 1
  ) {
    fail("Fixture WAV metadata does not match the manifest");
  }
  return {
    manifestPath,
    manifest,
    value,
    wavPath,
    referencePath,
    termsPath,
    turnsPath,
    speakersPath,
    wav,
    reference,
    terms,
    turns,
    speakers,
  };
}

async function snapshotLegacyFixture(input) {
  const wavPath = requireContainedFile(input, EVIDENCE_ROOT, "Speaker WAV");
  const referencePath = join(dirname(wavPath), "reference.txt");
  const termsPath = join(dirname(wavPath), "domain-terms.json");
  const [wav, reference, terms] = await Promise.all([
    snapshotRegularFile(wavPath, "speaker WAV", { retainBytes: true }),
    snapshotRegularFile(referencePath, "speaker reference", { retainBytes: true }),
    snapshotRegularFile(termsPath, "speaker domain terms", { retainBytes: true }),
  ]);
  if (
    wav.record.sha256 !== EXPECTED_SPEAKER_WAV.sha256 ||
    reference.record.sha256 !== EXPECTED_REFERENCE_SHA256 ||
    terms.record.sha256 !== EXPECTED_DOMAIN_TERMS_SHA256
  ) {
    fail("Legacy fixture bytes do not match the preserved consented capture");
  }
  const parsedWav = parsePcm16MonoWav(wav.bytes);
  if (
    parsedWav.sampleRate !== EXPECTED_SPEAKER_WAV.sampleRate ||
    parsedWav.channels !== EXPECTED_SPEAKER_WAV.channels ||
    parsedWav.bitsPerSample !== EXPECTED_SPEAKER_WAV.bitsPerSample ||
    Math.abs(parsedWav.durationMs - EXPECTED_SPEAKER_WAV.durationMs) > 1
  ) {
    fail("Legacy fixture WAV metadata does not match the preserved capture binding");
  }
  return {
    manifestPath: null,
    manifest: null,
    value: {
      fixtureClass: "consented-single-speaker-legacy-diagnostic",
      acceptanceClassification: "diagnostic-input-only",
    },
    wavPath,
    referencePath,
    termsPath,
    turnsPath: null,
    speakersPath: null,
    wav,
    reference,
    terms,
    turns: null,
    speakers: null,
  };
}

async function snapshotFixtureInputs(args) {
  return args["fixture-manifest"]
    ? snapshotFixtureManifest(args["fixture-manifest"])
    : snapshotLegacyFixture(args["speaker-wav"]);
}

export function parseFixtureSupportArtifacts(turnBytes, speakerBytes, reference) {
  let turns;
  let speakers;
  try {
    turns = JSON.parse(Buffer.from(turnBytes).toString("utf8"));
    speakers = JSON.parse(Buffer.from(speakerBytes).toString("utf8"));
  } catch {
    fail("Fixture turn or speaker artifact is not valid JSON");
  }
  if (!Array.isArray(turns) || turns.length < 2) fail("Fixture must bind at least two turns");
  if (!Array.isArray(speakers) || speakers.length < 2) {
    fail("Fixture must bind at least two speakers");
  }
  const speakerIds = new Set();
  for (const speaker of speakers) {
    if (typeof speaker?.id !== "string" || !speaker.id || speakerIds.has(speaker.id)) {
      fail("Fixture speaker IDs must be distinct non-empty strings");
    }
    speakerIds.add(speaker.id);
  }
  const turnIds = new Set();
  for (const turn of turns) {
    if (
      typeof turn?.id !== "string" ||
      !turn.id ||
      turnIds.has(turn.id) ||
      !speakerIds.has(turn.speaker) ||
      typeof turn.text !== "string" ||
      !turn.text.trim() ||
      !Number.isFinite(turn.startMs)
    ) {
      fail("Fixture turns must bind distinct IDs, known speakers, text, and startMs");
    }
    turnIds.add(turn.id);
  }
  const derivedReference = [...turns]
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id))
    .map((turn) => turn.text.trim())
    .join(" ");
  if (normalizeTranscript(derivedReference) !== normalizeTranscript(reference)) {
    fail("Fixture turn text does not reproduce the bound reference");
  }
  return {
    expectedSpeakerCount: speakers.length,
    expectedTurnCount: turns.length,
    speakerIds: [...speakerIds].sort(),
    turnIds: [...turnIds].sort(),
  };
}

function sameSnapshot(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function redactSensitiveText(value, { apiKey = "", meetingUrl = "", meetingCode = "" } = {}) {
  let text = String(value || "unknown_error");
  for (const secret of [apiKey, meetingUrl, meetingCode]) {
    if (secret) text = text.split(secret).join("[REDACTED]");
  }
  text = text.replace(/\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/gi, "[REDACTED-MEETING-CODE]");
  return sanitizePublicText(text).slice(0, 1000);
}

function publicError(error, secrets) {
  return redactSensitiveText(error instanceof Error ? error.message : error, secrets);
}

function sanitizeSecret(value, secrets) {
  if (typeof value === "string") return redactSensitiveText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeSecret(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeSecret(item, secrets)]),
    );
  }
  return value;
}

function credentialPaths(value, prefix = "") {
  const found = [];
  if (!value || typeof value !== "object") return found;
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (
      CREDENTIAL_FIELD_NAMES.has(key.toLowerCase()) &&
      ((typeof item === "string" && item.trim()) ||
        (item && typeof item === "object" && Object.keys(item).length))
    ) {
      found.push(path);
    }
    if (item && typeof item === "object") found.push(...credentialPaths(item, path));
  }
  return found;
}

function summarizeStorage(storage, apiKey) {
  const serialized = JSON.stringify(storage || {});
  return {
    topLevelKeys: Object.keys(storage || {}).sort(),
    nonEmptyCredentialPaths: credentialPaths(storage),
    exactProofKeyPresent: Boolean(apiKey && serialized.includes(apiKey)),
    serializedSha256: sha256(serialized),
  };
}

function deadlineTimeout(deadlineAt, preferredMs, label) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) fail(`Proof deadline exceeded before ${label}`);
  return Math.max(1, Math.min(preferredMs, remaining));
}

async function withDeadline(promise, deadlineAt, label, preferredMs = 5_000) {
  const timeoutMs = deadlineTimeout(deadlineAt, preferredMs, label);
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sleep(ms, deadlineAt) {
  await new Promise((resolveSleep) =>
    setTimeout(resolveSleep, deadlineTimeout(deadlineAt, ms, "poll sleep")),
  );
}

function emitStage(stage, participant = null) {
  const cue = participant ? { stage, participant } : { stage };
  process.stdout.write(`${JSON.stringify(cue)}\n`);
}

function makePcm16MonoWav(sampleRate, pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length % 2 !== 0) fail("Prepared PCM must be aligned PCM16");
  const output = Buffer.alloc(44 + pcm.length);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(output.length - 8, 4);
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
  output.writeUInt32LE(pcm.length, 40);
  pcm.copy(output, 44);
  return output;
}

function prepareSpeakerMedia(source, leadingSilenceMs) {
  const leadBytes = Math.round((source.sampleRate * leadingSilenceMs) / 1000) * 2;
  const tailBytes = Math.round((source.sampleRate * SPEAKER_TAIL_SILENCE_MS) / 1000) * 2;
  const pcm = Buffer.alloc(leadBytes + source.pcm.length + tailBytes);
  source.pcm.copy(pcm, leadBytes);
  return makePcm16MonoWav(source.sampleRate, pcm);
}

function prepareSilentListenerMedia(sampleRate) {
  return makePcm16MonoWav(sampleRate, Buffer.alloc(sampleRate * 2));
}

async function persistPreparedMedia(runId, source, leadingSilenceMs) {
  const speakerPath = join(EVIDENCE_ROOT, `un004-speaker-${runId}.wav`);
  const listenerPath = join(EVIDENCE_ROOT, `un004-listener-silence-${runId}.wav`);
  const speakerBytes = prepareSpeakerMedia(source, leadingSilenceMs);
  const listenerBytes = prepareSilentListenerMedia(source.sampleRate);
  const speaker = parsePcm16MonoWav(speakerBytes);
  const listener = parsePcm16MonoWav(listenerBytes);
  if (speaker.durationMs >= PROVIDER_ABSOLUTE_MS)
    fail("Prepared speaker audio exceeds 120 seconds");
  await Promise.all([
    writeFile(speakerPath, speakerBytes, { flag: "wx" }),
    writeFile(listenerPath, listenerBytes, { flag: "wx" }),
  ]);
  return {
    speakerPath,
    listenerPath,
    record: {
      speaker: {
        path: relativeProjectPath(speakerPath),
        sha256: speaker.sha256,
        byteLength: speaker.byteLength,
        durationMs: speaker.durationMs,
        leadingSilenceMs,
        trailingSilenceMs: SPEAKER_TAIL_SILENCE_MS,
        loops: false,
      },
      listener: {
        path: relativeProjectPath(listenerPath),
        sha256: listener.sha256,
        byteLength: listener.byteLength,
        durationMs: listener.durationMs,
        content: "silence",
        loops: true,
      },
    },
  };
}

async function openPopup(browser, extension, targetPage, deadlineAt) {
  await withDeadline(targetPage.bringToFront(), deadlineAt, "listener tab activation");
  const before = new Set(browser.targets());
  await withDeadline(extension.triggerAction(targetPage), deadlineAt, "extension action trigger");
  const target = await browser.waitForTarget(
    (candidate) =>
      !before.has(candidate) &&
      candidate.type() === "page" &&
      candidate.url().startsWith(`chrome-extension://${extension.id}/`) &&
      candidate.url().endsWith("popup.html"),
    { timeout: deadlineTimeout(deadlineAt, 10_000, "popup open") },
  );
  const popup = await target.asPage();
  if (!popup) fail("Extension action did not produce a popup page");
  return popup;
}

async function sendRuntime(popup, message, deadlineAt, label = "extension runtime message") {
  return withDeadline(
    popup.evaluate((payload) => chrome.runtime.sendMessage(payload), message),
    deadlineAt,
    label,
  );
}

async function readStorage(popup, deadlineAt) {
  return withDeadline(
    popup.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      session: chrome.storage.session ? await chrome.storage.session.get(null) : {},
    })),
    deadlineAt,
    "extension storage read",
  );
}

async function waitForSttState(getPopup, predicate, deadlineAt, label) {
  let latest = null;
  while (Date.now() < deadlineAt) {
    const popup = await getPopup();
    latest = await sendRuntime(popup, { type: "STT_GET_STATE" }, deadlineAt, `${label} state read`);
    if (predicate(latest)) return latest;
    if (latest?.status === "error") {
      const providerError = Object.values(latest.providers || {}).find(
        (provider) => typeof provider?.error === "string" && provider.error,
      )?.error;
      fail(`${label} failed: ${latest.error || providerError || "provider error"}`);
    }
    await sleep(200, deadlineAt);
  }
  fail(`${label} timed out; last status was ${latest?.status || "unavailable"}`);
}

export function classifyMeetControls(labels, body, blockingText = JOIN_BLOCKING_TEXT) {
  const normalizedLabels = labels.map((label) =>
    String(label || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase(),
  );
  const normalizedBody = String(body || "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return {
    joined: normalizedLabels.some((label) => label.includes("leave call")),
    joinAvailable: normalizedLabels.some((label) =>
      ["ask to join", "join now", "join meeting"].some((candidate) => label.includes(candidate)),
    ),
    alternateJoinAvailable: normalizedLabels.some((label) =>
      ["other ways to join", "join here too", "switch here"].some((candidate) =>
        label.includes(candidate),
      ),
    ),
    blocking: blockingText.some((candidate) => normalizedBody.includes(candidate)),
  };
}

function visibleTranscript(entry) {
  return [entry?.finalText, entry?.partial]
    .filter((value) => typeof value === "string" && value.trim())
    .join("\n")
    .trim();
}

export const ACCEPTANCE_THRESHOLDS = Object.freeze({
  maxWordErrorRate: 0.45,
  minDomainTermAccuracy: 0.6,
  minRenderedTokenCoverage: 0.98,
  minHypothesisWordRatio: 0.5,
  maxHypothesisWordRatio: 1.35,
  minDistinctProviderSpeakers: 2,
});

function normalizedWords(value) {
  return normalizeTranscript(value).split(" ").filter(Boolean);
}

function tokenBagCoverage(requiredText, containingText) {
  const required = new Map();
  const containing = new Map();
  for (const word of normalizedWords(requiredText))
    required.set(word, (required.get(word) || 0) + 1);
  for (const word of normalizedWords(containingText)) {
    containing.set(word, (containing.get(word) || 0) + 1);
  }
  let requiredCount = 0;
  let foundCount = 0;
  for (const [word, count] of required) {
    requiredCount += count;
    foundCount += Math.min(count, containing.get(word) || 0);
  }
  return requiredCount ? foundCount / requiredCount : 0;
}

export function observedProviderSpeakers(entry) {
  const found = new Set();
  const sentinels = new Set(["pending", "unknown"]);
  const add = (value) => {
    if (typeof value === "number" && Number.isFinite(value)) found.add(String(value));
    if (typeof value !== "string") return;
    const normalized = value.trim();
    if (!normalized || sentinels.has(normalized.toLowerCase())) return;
    found.add(normalized);
  };
  for (const segment of entry?.segments || []) {
    add(segment.speaker);
    add(segment.providerSpeakerId);
    add(segment.participant?.providerSpeakerId);
    for (const part of segment.speakerSegments || []) add(part.speaker);
  }
  return [...found].sort();
}

export function evaluateAuthenticationAcceptance({
  listenerPersistentProfile,
  speakerPersistentProfile,
  listenerGuestNameRequested,
  speakerGuestNameRequested,
  listenerJoinMethod,
  speakerJoinMethod,
}) {
  return Boolean(
    listenerPersistentProfile &&
    speakerPersistentProfile &&
    !listenerGuestNameRequested &&
    !speakerGuestNameRequested &&
    listenerJoinMethod &&
    speakerJoinMethod === "same-account-join-here-too",
  );
}

export function speakerAdmissionTiming({ navigationStartedAt, joinedAt, leadingSilenceMs }) {
  for (const [label, value] of Object.entries({
    navigationStartedAt,
    joinedAt,
    leadingSilenceMs,
  })) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      fail(`${label} must be a finite non-negative timestamp or duration`);
    }
  }
  const earliestSpeechOnsetAt = navigationStartedAt + leadingSilenceMs;
  const joinMarginMs = earliestSpeechOnsetAt - joinedAt;
  if (joinMarginMs < 0) fail("Speaker was not joined before the first possible speech sample");
  return { earliestSpeechOnsetAt, joinMarginMs, passed: true };
}

export function evaluateTranscriptAcceptance({
  reference,
  finalText,
  renderedText,
  domainTerms,
  observedSpeakers,
  expectedSpeakerCount,
  thresholds = ACCEPTANCE_THRESHOLDS,
}) {
  const wordErrorRate = scoreWordErrorRate(reference, finalText);
  const domainTermAccuracy = scoreDomainTerms(reference, finalText, domainTerms);
  const referenceWords = normalizedWords(reference).length;
  const hypothesisWords = normalizedWords(finalText).length;
  const hypothesisWordRatio = referenceWords ? hypothesisWords / referenceWords : 0;
  const renderedTokenCoverage = tokenBagCoverage(finalText, renderedText);
  const distinctProviderSpeakers = [...new Set(observedSpeakers.map(String))].sort();
  const checks = {
    finalTextNonEmpty: hypothesisWords > 0,
    renderedTextNonEmpty: normalizedWords(renderedText).length > 0,
    renderedAgreement: renderedTokenCoverage >= thresholds.minRenderedTokenCoverage,
    wordErrorRate: wordErrorRate.value <= thresholds.maxWordErrorRate,
    domainTerms:
      domainTermAccuracy.value !== null &&
      domainTermAccuracy.value >= thresholds.minDomainTermAccuracy,
    echoLowerBound: hypothesisWordRatio >= thresholds.minHypothesisWordRatio,
    echoUpperBound: hypothesisWordRatio <= thresholds.maxHypothesisWordRatio,
    speakerCoverage:
      expectedSpeakerCount >= thresholds.minDistinctProviderSpeakers &&
      distinctProviderSpeakers.length >= thresholds.minDistinctProviderSpeakers,
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    thresholds,
    wordErrorRate,
    domainTermAccuracy,
    renderedTokenCoverage,
    hypothesisWordRatio,
    expectedSpeakerCount,
    distinctProviderSpeakers,
  };
}

async function meetingUiState(page, deadlineAt) {
  const snapshot = await withDeadline(
    page.evaluate(() => {
      const visible = (element) => {
        if (!element) return false;
        const style = getComputedStyle(element);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.visibility !== "collapse" &&
          element.getClientRects().length > 0 &&
          element.getAttribute("aria-hidden") !== "true"
        );
      };
      const controls = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
        visible,
      );
      const labels = controls.map((element) =>
        `${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase(),
      );
      const body = (document.body?.innerText || "").replace(/\s+/g, " ").toLowerCase();
      return { labels, body };
    }),
    deadlineAt,
    "Meet UI state read",
  );
  return classifyMeetControls(snapshot.labels, snapshot.body);
}

export function browserLaunchPolicy({ role, mediaPath, loopMedia }) {
  if (!new Set(["listener", "speaker"]).has(role)) fail("Browser role is invalid");
  if (typeof mediaPath !== "string" || !mediaPath) fail("Browser media path is required");
  const args = [
    "--window-size=1200,850",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-audio-track-processing",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${mediaPath}${loopMedia ? "" : "%noloop"}`,
  ];
  if (role === "speaker") args.push("--mute-audio");
  return {
    args,
    ignoreDefaultArgs: role === "listener" ? ["--mute-audio"] : [],
    localOutputMuted: role === "speaker",
  };
}

async function verifyRuntimeAudioPolicy(browser, role) {
  const session = await browser.target().createCDPSession();
  try {
    const result = await session.send("Browser.getBrowserCommandLine");
    const argumentsList = Array.isArray(result?.arguments) ? result.arguments : [];
    const muteAudioPresent = argumentsList.includes("--mute-audio");
    if (muteAudioPresent !== (role === "speaker")) {
      fail(`${role} browser runtime audio policy differs from the requested launch policy`);
    }
    return {
      muteAudioPresent,
      expectation:
        role === "speaker" ? "local output muted" : "Meet output available to tab capture",
    };
  } finally {
    await session.detach().catch(() => {});
  }
}

async function waitForLobbyReady(page, deadlineAt) {
  while (Date.now() < deadlineAt) {
    const state = await meetingUiState(page, deadlineAt);
    if (state.blocking) fail("Meet displayed a join-blocking state");
    if (state.joined || state.joinAvailable || state.alternateJoinAvailable) return state;
    await sleep(250, deadlineAt);
  }
  fail("Meet lobby controls did not become ready");
}

async function fillGuestNameIfRequested(page, name, deadlineAt) {
  return withDeadline(
    page.evaluate((participantName) => {
      const visible = (element) => {
        const style = getComputedStyle(element);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          element.getClientRects().length > 0 &&
          element.getAttribute("aria-hidden") !== "true"
        );
      };
      const inputs = Array.from(
        document.querySelectorAll('input[type="text"], input:not([type])'),
      ).filter(visible);
      const input = inputs.find((element) => {
        const label =
          `${element.getAttribute("aria-label") || ""} ${element.getAttribute("placeholder") || ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
        return label.includes("name");
      });
      if (!input) return { requested: false, filled: false };
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(input, participantName);
      else input.value = participantName;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { requested: true, filled: input.value === participantName };
    }, name),
    deadlineAt,
    "guest-name inspection",
  );
}

async function clickControlByLabels(
  page,
  labels,
  { substring = false, deadlineAt = Date.now() + 5_000 } = {},
) {
  return withDeadline(
    page.evaluate(
      ({ candidates, allowSubstring }) => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            element.getClientRects().length > 0 &&
            element.getAttribute("aria-hidden") !== "true"
          );
        };
        const controls = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
          visible,
        );
        const found = controls.find((element) => {
          const label = `${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return candidates.some((candidate) =>
            allowSubstring ? label.includes(candidate) : label === candidate,
          );
        });
        if (!found) return false;
        found.click();
        return true;
      },
      { candidates: labels, allowSubstring: substring },
    ),
    deadlineAt,
    "Meet control click",
  );
}

async function setPrejoinMedia(page, role, deadlineAt) {
  const cameraTurnedOff = await clickControlByLabels(page, ["turn off camera", "turn camera off"], {
    substring: true,
    deadlineAt,
  });
  let microphoneChanged = false;
  let microphoneDesiredState;
  if (role === "listener") {
    microphoneDesiredState = "off";
    microphoneChanged = await clickControlByLabels(
      page,
      ["turn off microphone", "turn microphone off", "turn off mic"],
      { substring: true, deadlineAt },
    );
  } else {
    microphoneDesiredState = "on";
    microphoneChanged = await clickControlByLabels(
      page,
      ["turn on microphone", "turn microphone on", "turn on mic"],
      { substring: true, deadlineAt },
    );
  }
  return { cameraTurnedOff, microphoneDesiredState, microphoneChanged };
}

export async function requestMeetingJoin(
  page,
  role,
  participantName,
  meetingUrl,
  deadlineAt,
  { requireAuthenticated = false, requireSameAccountJoin = false } = {},
) {
  const navigationStartedAt = Date.now();
  await page.goto(meetingUrl, {
    waitUntil: "domcontentloaded",
    timeout: deadlineTimeout(deadlineAt, 30_000, `${role} navigation`),
  });
  const ready = await waitForLobbyReady(page, Math.min(deadlineAt, Date.now() + 20_000));
  if (ready.joined) {
    return {
      navigationStartedAt,
      joinRequestedAt: null,
      name: { requested: false, filled: false },
      media: { alreadyJoined: true },
      alreadyJoined: true,
    };
  }
  const name = await fillGuestNameIfRequested(page, participantName, deadlineAt);
  if (requireAuthenticated && name.requested) {
    fail(`${role} requested a guest name in authenticated acceptance mode`);
  }
  if (name.requested && !name.filled) fail(`${role} guest name was requested but not filled`);
  const media = await setPrejoinMedia(page, role, deadlineAt);
  let clicked = false;
  let joinMethod = null;
  if (requireSameAccountJoin) {
    const expanded = await clickControlByLabels(page, ["other ways to join"], {
      substring: true,
      deadlineAt,
    });
    if (expanded) {
      await sleep(250, deadlineAt);
    }
    clicked = await clickControlByLabels(page, ["join here too"], {
      substring: true,
      deadlineAt,
    });
    if (clicked) joinMethod = "same-account-join-here-too";
  } else {
    clicked = await clickControlByLabels(page, ["ask to join", "join now", "join meeting"], {
      substring: true,
      deadlineAt,
    });
    joinMethod = clicked ? "primary" : null;
    if (!clicked) {
      const expanded = await clickControlByLabels(page, ["other ways to join"], {
        substring: true,
        deadlineAt,
      });
      if (expanded) {
        await sleep(250, deadlineAt);
      }
      clicked = await clickControlByLabels(page, ["join here too"], {
        substring: true,
        deadlineAt,
      });
      if (clicked) joinMethod = "same-account-join-here-too";
    }
  }
  if (!clicked) fail(`${role} join action was unavailable after lobby readiness`);
  return {
    navigationStartedAt,
    joinRequestedAt: Date.now(),
    name,
    media,
    joinMethod,
    alreadyJoined: false,
  };
}

async function waitForJoined(page, deadlineAt, label) {
  while (Date.now() < deadlineAt) {
    const state = await meetingUiState(page, deadlineAt);
    if (state.blocking) fail(`${label} encountered a join-blocking state`);
    if (state.joined) return { joinedAt: Date.now() };
    await sleep(250, deadlineAt);
  }
  fail(`${label} was not admitted before its bounded wait expired`);
}

async function leaveMeeting(page, deadlineAt) {
  if (!page || page.isClosed()) return { attempted: false, reason: "page_closed" };
  const before = await meetingUiState(page, deadlineAt).catch(() => ({ joined: null }));
  if (before.joined !== true) return { attempted: false, reason: "not_joined" };
  const clicked = await clickControlByLabels(page, ["leave call"], {
    substring: true,
    deadlineAt,
  });
  if (!clicked) return { attempted: true, clicked: false };
  const stopAt = Math.min(deadlineAt, Date.now() + 5_000);
  while (Date.now() < stopAt) {
    const state = await meetingUiState(page, stopAt).catch(() => ({ joined: false }));
    if (!state.joined) return { attempted: true, clicked: true, leftObserved: true };
    await sleep(200, stopAt);
  }
  return { attempted: true, clicked: true, leftObserved: false };
}

async function launchDedicatedBrowser({
  role,
  mediaPath,
  loopMedia,
  loadExtension,
  persistentProfile,
  deadlineAt,
}) {
  const profile =
    persistentProfile || `un004-${role}-${isoTimestamp()}-${randomUUID().slice(0, 8)}`;
  const runtime = await ensureRuntimePaths(profile);
  const chromePath = await resolveChromePath();
  const launchPolicy = browserLaunchPolicy({ role, mediaPath, loopMedia });
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    browser: "chrome",
    headless: false,
    userDataDir: runtime.userDataDir,
    enableExtensions: loadExtension,
    pipe: false,
    defaultViewport: null,
    timeout: deadlineTimeout(deadlineAt, 20_000, `${role} browser launch`),
    ignoreDefaultArgs: launchPolicy.ignoreDefaultArgs,
    args: launchPolicy.args,
  });
  const pid = browser.process()?.pid ?? null;
  let recordedIdentity = null;
  try {
    const identity = await inspectProcessIdentity(pid);
    if (identity.alive !== true || !identity.startTicks) {
      fail(`${role} browser identity was not verified`);
    }
    recordedIdentity = { pid, startTicks: identity.startTicks };
    await browser
      .defaultBrowserContext()
      .overridePermissions("https://meet.google.com", ["microphone", "camera"]);
    const record = {
      role,
      browser,
      identity: recordedIdentity,
      profile,
      userDataDir: runtime.userDataDir,
      chromePath,
      persistentProfile: Boolean(persistentProfile),
      localOutputMuted: launchPolicy.localOutputMuted,
      runtimeAudioPolicy: await verifyRuntimeAudioPolicy(browser, role),
      extension: null,
      extensionInstallProvenance: null,
      page: null,
    };
    if (loadExtension) {
      const before = await snapshotExtensionSource(productionExtensionPath);
      const installStartedAt = new Date().toISOString();
      const extensionId = await browser.installExtension(productionExtensionPath);
      await browser.waitForTarget(
        (target) =>
          target.type() === "service_worker" &&
          target.url().startsWith(`chrome-extension://${extensionId}/`),
        { timeout: deadlineTimeout(deadlineAt, 10_000, "extension service worker") },
      );
      const after = await snapshotExtensionSource(productionExtensionPath);
      const extension = (await browser.extensions()).get(extensionId);
      if (!extension || resolve(extension.path || "") !== resolve(productionExtensionPath)) {
        fail("Listener did not load the production extension from the approved path");
      }
      record.extension = extension;
      record.extensionInstallProvenance = createExtensionInstallProvenance(before, after, {
        extensionId,
        intervalStartedAt: installStartedAt,
        intervalCompletedAt: new Date().toISOString(),
      });
    }
    record.page = (await browser.pages())[0] || (await browser.newPage());
    record.page.setDefaultTimeout(deadlineTimeout(deadlineAt, 10_000, `${role} page timeout`));
    return record;
  } catch (error) {
    const cleanup = await closeProofBrowser(browser, recordedIdentity).catch(() => null);
    let exitVerified = Boolean(cleanup?.processExitVerified);
    if (!exitVerified && Number.isSafeInteger(pid) && pid > 1) {
      const afterClose = await inspectProcessIdentity(pid);
      exitVerified = afterClose.alive === false;
    }
    if (!exitVerified || cleanup?.disconnect?.resolved !== true) {
      fail(`${role} browser setup failed and process cleanup was not verified`);
    }
    throw error;
  }
}

function sourceAssertions(state, meetingCode, engine) {
  const entry = state?.transcripts?.[engine] || {};
  const events = Array.isArray(entry.events) ? entry.events : [];
  const streamId = state?.providers?.[engine]?.streamId;
  const sessionId = state?.sessionId;
  const tabId = state?.tabId;
  return {
    eventCount: events.length,
    interimEventCount: events.filter((event) => event.finality === "interim").length,
    finalEventCount: events.filter((event) => event.finality === "final").length,
    sessionIdPresent: typeof sessionId === "string" && Boolean(sessionId.trim()),
    providerStreamIdPresent: typeof streamId === "string" && Boolean(streamId.trim()),
    tabIdValid: Number.isSafeInteger(tabId) && tabId >= 0,
    eventAnchorsPresent: events.every(
      (event) =>
        typeof event.captureSessionId === "string" &&
        Boolean(event.captureSessionId) &&
        typeof event.providerStreamId === "string" &&
        Boolean(event.providerStreamId) &&
        Number.isSafeInteger(event.inputSource?.tabId),
    ),
    allMeetingCodesMatch: events.every((event) => event.meetingCode === meetingCode),
    allCaptureSessionIdsMatch: events.every((event) => event.captureSessionId === sessionId),
    allProviderStreamIdsMatch: events.every((event) => event.providerStreamId === streamId),
    allInputSourcesPreserved: events.every(
      (event) => event.inputSource?.kind === "meet-tab-audio" && event.inputSource?.tabId === tabId,
    ),
    allProvidersMatch: events.every((event) => event.provider === engine),
    sequencesStrictlyIncreasing: events.every(
      (event, index) =>
        Number.isSafeInteger(event.sequence) &&
        (index === 0 || event.sequence > events[index - 1].sequence),
    ),
    eventsTruncated: Boolean(entry.eventsTruncated),
  };
}

function publicEventAudit(state, engine) {
  const events = state?.transcripts?.[engine]?.events || [];
  return events.map((event) => ({
    sequence: event.sequence,
    finality: event.finality,
    provider: event.provider,
    receivedAtMs: event.receivedAtMs,
    inputSourceKind: event.inputSource?.kind || null,
    participantStatus: event.participant?.status || null,
    providerSpeakerId:
      event.participant?.providerSpeakerId ?? event.providerSpeakerId ?? event.speaker ?? null,
    speakerIds: [
      ...new Set(
        (event.speakerSegments || [])
          .map((segment) => segment.speaker)
          .filter(
            (speaker) =>
              (typeof speaker === "string" && speaker) ||
              (typeof speaker === "number" && Number.isFinite(speaker)),
          )
          .map(String),
      ),
    ].sort(),
  }));
}

function offscreenTargetCount(browser, extensionId) {
  if (!browser || !extensionId) return 0;
  return browser
    .targets()
    .filter((target) => target.url() === `chrome-extension://${extensionId}/src/offscreen.html`)
    .length;
}

async function captureFailureScreens(resultPath, stage, pages, report, secrets) {
  const safeBase = basename(resultPath, ".json").replace(/[^a-zA-Z0-9_.-]/g, "-");
  const directory = join(dirname(resultPath), `${safeBase}-screens-${randomUUID().slice(0, 8)}`);
  await mkdir(directory, { recursive: false });
  const captured = [];
  const captureDeadlineAt = Date.now() + 5_000;
  for (const [role, page] of Object.entries(pages)) {
    if (!page || page.isClosed()) continue;
    const path = join(directory, `${role}-${stage.replace(/[^a-zA-Z0-9_.-]/g, "-")}.png`);
    try {
      await withDeadline(
        page.evaluate(
          ({ safeRole, safeStage }) => {
            const prior = document.querySelector("#usefulnote-safe-failure-overlay");
            if (prior) prior.remove();
            const overlay = document.createElement("div");
            overlay.id = "usefulnote-safe-failure-overlay";
            Object.assign(overlay.style, {
              position: "fixed",
              inset: "0",
              zIndex: "2147483647",
              display: "grid",
              placeItems: "center",
              background: "#111827",
              color: "#f9fafb",
              font: "24px system-ui, sans-serif",
            });
            const text = document.createElement("div");
            text.textContent = `UsefulNote ${safeRole}: ${safeStage}`;
            overlay.appendChild(text);
            document.documentElement.appendChild(overlay);
          },
          { safeRole: role, safeStage: stage },
        ),
        captureDeadlineAt,
        "failure overlay render",
      );
      await withDeadline(
        page.screenshot({ path, fullPage: false }),
        captureDeadlineAt,
        "failure screenshot",
      );
      captured.push({
        role,
        path: relativeProjectPath(path),
        content: "opaque local stage overlay; live page, meeting identity, and fields hidden",
      });
    } catch (error) {
      captured.push({ role, error: publicError(error, secrets) });
    }
  }
  report.failureScreenshots = captured;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const engine = args.engine;
  const engineSpec = ENGINE_SPECS[engine];
  const acceptanceMode = args["evidence-mode"] === "acceptance";
  const meeting = validateMeetingUrl(args["meeting-url"]);
  const resultPath = outputPath(args.output);
  if (resultPath.toLowerCase().includes(meeting.meetingCode)) {
    fail("Output filename must not contain the meeting code");
  }
  const runId = `${isoTimestamp()}-${randomUUID().slice(0, 8)}`;
  const startedAtMs = Date.now();
  const deadlineAt = startedAtMs + HARD_DEADLINE_MS;
  const keyPath = requireContainedFile(args["key-file"], SECRETS_ROOT, "Key file");
  const [driverBefore, fixtureBefore, extensionBefore] = await Promise.all([
    snapshotRegularFile(DRIVER_PATH, "proof driver"),
    snapshotFixtureInputs(args),
    snapshotExtensionSource(productionExtensionPath),
  ]);
  const { wav: wavBefore, reference: referenceBefore, terms: termsBefore } = fixtureBefore;
  if (extensionBefore.sha256 !== args["expected-extension-sha256"]) {
    fail("Extension source hash does not match the reviewed source gate");
  }
  const sourceWav = parsePcm16MonoWav(wavBefore.bytes);
  const reference = referenceBefore.bytes
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim();
  const domainTerms = JSON.parse(termsBefore.bytes.toString("utf8").replace(/^\uFEFF/, ""));
  scoreWordErrorRate(reference, reference);
  scoreDomainTerms(reference, reference, domainTerms);
  const supportArtifacts = fixtureBefore.turns
    ? parseFixtureSupportArtifacts(
        fixtureBefore.turns.bytes,
        fixtureBefore.speakers.bytes,
        reference,
      )
    : {
        expectedSpeakerCount: 1,
        expectedTurnCount: 1,
        speakerIds: [],
        turnIds: [],
      };

  const leadingSilenceMs = args["speaker-profile"]
    ? PERSISTENT_PROFILE_LEAD_SILENCE_MS
    : SPEAKER_LEAD_SILENCE_MS;
  const prepared = await persistPreparedMedia(runId, sourceWav, leadingSilenceMs);
  const timingBudget = acceptanceMode ? acceptanceTimingBudget(sourceWav.durationMs) : null;
  let apiKey = "";
  const secrets = {
    get apiKey() {
      return apiKey;
    },
    meetingUrl: meeting.value,
    meetingCode: meeting.meetingCode,
  };
  const report = {
    schemaVersion: 1,
    taskId: "UN-004",
    startedAt: new Date(startedAtMs).toISOString(),
    attemptCount: 1,
    lastStage: "preflight_complete",
    limits: {
      hardDeadlineMs: HARD_DEADLINE_MS,
      absoluteRuntimeLimitMs: ABSOLUTE_RUNTIME_LIMIT_MS,
      providerWorkMs: PROVIDER_WORK_MS,
      providerAbsoluteMs: PROVIDER_ABSOLUTE_MS,
      timingBudget,
      automaticRetry: false,
    },
    classification: {
      productionExtension: true,
      liveProvider: true,
      provider: engine,
      model: engineSpec.model,
      evidenceMode: args["evidence-mode"],
      acceptanceEligible: acceptanceMode,
      googleMeet: true,
      participantCount: 2,
      remoteSpeaker: true,
      input:
        "hash-bound conversational WAV through a one-shot Chrome fake microphone with bounded leading silence",
      microphone: "dedicated fake devices only",
      browserRoles:
        "listener captures the real Meet tab through the production extension; speaker sends fake-microphone media with local output muted",
      meetingUrl: "redacted and excluded from evidence",
      meetingCode: "redacted and excluded from evidence",
    },
    bindings: {
      driver: driverBefore.record,
      fixtureManifest: fixtureBefore.manifest?.record || null,
      fixtureClass: fixtureBefore.value.fixtureClass,
      acceptanceClassification: fixtureBefore.value.acceptanceClassification,
      sourceWav: wavBefore.record,
      reference: referenceBefore.record,
      domainTerms: termsBefore.record,
      turns: fixtureBefore.turns?.record || null,
      speakers: fixtureBefore.speakers?.record || null,
      expectedSpeakerCount: supportArtifacts.expectedSpeakerCount,
      expectedTurnCount: supportArtifacts.expectedTurnCount,
      preparedMedia: prepared.record,
      extensionSource: extensionBefore,
      expectedExtensionSourceSha256: args["expected-extension-sha256"],
      key: "required ignored secrets file; path, hash, and content excluded",
    },
    runtime: { node: process.version, puppeteer: "25.10.0" },
    assertions: {},
  };

  let listener = null;
  let speaker = null;
  let popup = null;
  let getPopupRef = null;
  let finalState = null;
  let providerStartRequestedAt = null;
  let providerReadyAt = null;
  let providerStoppedAt = null;
  let storageBefore = null;
  const visibleHistory = [];
  const renderedHistory = [];

  const setStage = (stage, participant = null) => {
    report.lastStage = stage;
    emitStage(stage, participant);
  };

  try {
    setStage("launching_listener");
    listener = await launchDedicatedBrowser({
      role: "listener",
      mediaPath: prepared.listenerPath,
      loopMedia: true,
      loadExtension: true,
      persistentProfile: args["listener-profile"] || null,
      deadlineAt,
    });
    if (listener.extensionInstallProvenance.sourceSha256 !== args["expected-extension-sha256"]) {
      fail("Installed listener extension bytes did not match the reviewed source gate");
    }
    report.runtime.listener = {
      profile: listener.profile,
      userDataDir: listener.userDataDir,
      browserPid: listener.identity.pid,
      chromePath: listener.chromePath,
      persistentProfile: listener.persistentProfile,
      localOutputMuted: listener.localOutputMuted,
      runtimeAudioPolicy: listener.runtimeAudioPolicy,
      extension: {
        id: listener.extension.id,
        name: listener.extension.name,
        version: listener.extension.version,
        installProvenance: listener.extensionInstallProvenance,
      },
    };
    const listenerLobby = await requestMeetingJoin(
      listener.page,
      "listener",
      LISTENER_NAME,
      meeting.value,
      deadlineAt,
      { requireAuthenticated: acceptanceMode },
    );
    report.listenerLobby = {
      nameRequested: listenerLobby.name.requested,
      nameFilled: listenerLobby.name.filled,
      media: listenerLobby.media,
      joinMethod: listenerLobby.joinMethod || null,
      alreadyJoined: listenerLobby.alreadyJoined,
    };
    if (!listenerLobby.alreadyJoined) setStage("listener_admission_requested", LISTENER_NAME);
    const listenerJoined = await waitForJoined(
      listener.page,
      Math.min(deadlineAt, Date.now() + 60_000),
      "Listener",
    );
    report.listener = { joined: true, joinedAt: new Date(listenerJoined.joinedAt).toISOString() };
    setStage("listener_joined", LISTENER_NAME);

    const getPopup = async () => {
      if (!popup || popup.isClosed()) {
        popup = await openPopup(listener.browser, listener.extension, listener.page, deadlineAt);
      }
      return popup;
    };
    getPopupRef = getPopup;
    popup = await getPopup();
    await popup.waitForFunction(
      () => document.querySelector("#status")?.textContent.includes("In meeting"),
      { timeout: deadlineTimeout(deadlineAt, 10_000, "listener popup meeting status") },
    );
    storageBefore = await readStorage(popup, deadlineAt);
    const storageBeforeSummary = {
      local: summarizeStorage(storageBefore.local, apiKey),
      session: summarizeStorage(storageBefore.session, apiKey),
    };
    if (
      storageBeforeSummary.local.nonEmptyCredentialPaths.length ||
      storageBeforeSummary.session.nonEmptyCredentialPaths.length
    ) {
      fail("Dedicated listener profile was not credential-empty before the proof");
    }
    report.storageBefore = storageBeforeSummary;

    const keySnapshot = await snapshotRegularFile(keyPath, `${engine} key`, { retainBytes: true });
    apiKey = keySnapshot.bytes
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trim();
    if (!apiKey || apiKey.length > 4096 || /[\r\n]/.test(apiKey)) {
      fail("Key file must contain one bounded key");
    }
    await popup.click("details.panel summary");
    await popup.waitForFunction(() => document.querySelector("#engine")?.closest("details")?.open, {
      timeout: deadlineTimeout(deadlineAt, 5_000, "settings open"),
    });
    await popup.select("#engine", engine);
    await popup.click(engineSpec.keySelector);
    await popup.type(engineSpec.keySelector, apiKey, { delay: 0 });
    const settingsBeforeStart = await withDeadline(
      popup.evaluate(
        (keySelector) => ({
          engine: document.querySelector("#engine")?.value,
          keyLength: document.querySelector(keySelector)?.value.length,
          saveResult: document.querySelector("#settings-result")?.textContent || "",
          startEnabled: !document.querySelector("#stt-toggle")?.disabled,
        }),
        engineSpec.keySelector,
      ),
      deadlineAt,
      "one-use settings verification",
    );
    if (
      settingsBeforeStart.engine !== engine ||
      settingsBeforeStart.keyLength !== apiKey.length ||
      settingsBeforeStart.saveResult.includes("Saved") ||
      !settingsBeforeStart.startEnabled
    ) {
      fail(`One-use unsaved ${engine} settings were not ready`);
    }
    setStage("launching_speaker");
    speaker = await launchDedicatedBrowser({
      role: "speaker",
      mediaPath: prepared.speakerPath,
      loopMedia: false,
      loadExtension: false,
      persistentProfile: args["speaker-profile"] || null,
      deadlineAt,
    });
    report.runtime.speaker = {
      profile: speaker.profile,
      userDataDir: speaker.userDataDir,
      browserPid: speaker.identity.pid,
      chromePath: speaker.chromePath,
      persistentProfile: speaker.persistentProfile,
      localOutputMuted: speaker.localOutputMuted,
      runtimeAudioPolicy: speaker.runtimeAudioPolicy,
      fakeAudioLoops: false,
    };
    setStage("speaker_browser_ready", SPEAKER_NAME);
    providerStartRequestedAt = Date.now();
    await popup.click("#stt-toggle");
    const runningState = await waitForSttState(
      getPopup,
      (state) =>
        state?.status === "running" &&
        state.running === true &&
        JSON.stringify(state.engines) === JSON.stringify([engine]) &&
        state.providers?.[engine]?.status === "ready",
      Math.min(
        deadlineAt,
        providerStartRequestedAt + (acceptanceMode ? PROVIDER_STARTUP_ACCEPTANCE_MS : 30_000),
      ),
      `Production ${engine} readiness`,
    );
    providerReadyAt = Date.now();
    const readyBindings = {
      meetingCodeMatched: runningState.meetingCode === meeting.meetingCode,
      sessionIdPresent:
        typeof runningState.sessionId === "string" && Boolean(runningState.sessionId.trim()),
      providerStreamIdPresent:
        typeof runningState.providers?.[engine]?.streamId === "string" &&
        Boolean(runningState.providers[engine].streamId.trim()),
      providerModelMatched: runningState.providers?.[engine]?.model === engineSpec.model,
      speakerLabelsConfigured:
        engine === "openai" ? null : runningState.providers?.[engine]?.speakerLabels === true,
      tabIdValid: Number.isSafeInteger(runningState.tabId) && runningState.tabId >= 0,
    };
    if (
      Object.entries(readyBindings).some(
        ([name, value]) => name !== "speakerLabelsConfigured" && value !== true,
      ) ||
      (engine !== "openai" && readyBindings.speakerLabelsConfigured !== true)
    ) {
      fail(`Production ${engine} readiness did not bind to the exact Meet capture session`);
    }
    report.running = {
      status: runningState.status,
      engines: runningState.engines,
      providerStatus: runningState.providers[engine].status,
      providerTransport: runningState.providers[engine].transport,
      ...readyBindings,
      tabId: runningState.tabId,
      startRequestedAt: new Date(providerStartRequestedAt).toISOString(),
      readyAt: new Date(providerReadyAt).toISOString(),
    };
    popup = await getPopup();
    await withDeadline(
      popup.$eval(engineSpec.keySelector, (element) => {
        element.value = "";
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }),
      deadlineAt,
      "password-field blanking",
    );
    if (
      !(await withDeadline(
        popup.$eval(engineSpec.keySelector, (element) => element.value.length === 0),
        deadlineAt,
        "password-field verification",
      ))
    ) {
      fail(`${engine} password field did not blank after provider readiness`);
    }
    report.assertions.passwordFieldBlankedBeforeSpeakerLaunch = true;
    setStage("listener_provider_ready", LISTENER_NAME);

    setStage("joining_speaker", SPEAKER_NAME);
    const speakerLobby = await requestMeetingJoin(
      speaker.page,
      "speaker",
      SPEAKER_NAME,
      meeting.value,
      deadlineAt,
      { requireAuthenticated: acceptanceMode, requireSameAccountJoin: acceptanceMode },
    );
    report.speakerLobby = {
      nameRequested: speakerLobby.name.requested,
      nameFilled: speakerLobby.name.filled,
      media: speakerLobby.media,
      joinMethod: speakerLobby.joinMethod || null,
      alreadyJoined: speakerLobby.alreadyJoined,
      navigationStartedAt: new Date(speakerLobby.navigationStartedAt).toISOString(),
    };
    const listenerJoinMethod =
      listenerLobby.joinMethod || (listenerLobby.alreadyJoined ? "already-joined" : null);
    const speakerJoinMethod =
      speakerLobby.joinMethod || (speakerLobby.alreadyJoined ? "already-joined" : null);
    report.authentication = {
      required: acceptanceMode,
      listenerPersistentProfile: listener.persistentProfile,
      speakerPersistentProfile: speaker.persistentProfile,
      listenerGuestNameRequested: listenerLobby.name.requested,
      speakerGuestNameRequested: speakerLobby.name.requested,
      listenerJoinMethod,
      speakerJoinMethod,
      sameAccountJoinHereTooObserved: speakerJoinMethod === "same-account-join-here-too",
      accepted: evaluateAuthenticationAcceptance({
        listenerPersistentProfile: listener.persistentProfile,
        speakerPersistentProfile: speaker.persistentProfile,
        listenerGuestNameRequested: listenerLobby.name.requested,
        speakerGuestNameRequested: speakerLobby.name.requested,
        listenerJoinMethod,
        speakerJoinMethod,
      }),
    };
    if (acceptanceMode && !report.authentication.accepted) {
      fail("Acceptance mode did not prove two authenticated persistent profile joins");
    }
    if (!speakerLobby.alreadyJoined) setStage("speaker_admission_requested", SPEAKER_NAME);
    const speakerJoined = await waitForJoined(
      speaker.page,
      Math.min(
        deadlineAt,
        providerReadyAt + 45_000,
        speakerLobby.navigationStartedAt + prepared.record.speaker.leadingSilenceMs,
      ),
      "Speaker",
    );
    const admissionTiming = speakerAdmissionTiming({
      navigationStartedAt: speakerLobby.navigationStartedAt,
      joinedAt: speakerJoined.joinedAt,
      leadingSilenceMs: prepared.record.speaker.leadingSilenceMs,
    });
    report.speaker = {
      joined: true,
      joinedAt: new Date(speakerJoined.joinedAt).toISOString(),
      earliestSpeechOnsetAt: new Date(admissionTiming.earliestSpeechOnsetAt).toISOString(),
      joinBeforeSpeechMarginMs: admissionTiming.joinMarginMs,
      joinedBeforeFirstPossibleSpeech: admissionTiming.passed,
      sourceTimingBasis:
        "speaker navigation starts after provider readiness; navigationStartedAt plus the explicit media-start bound is the conservative source anchor",
    };
    setStage("speaker_joined_audio_running", SPEAKER_NAME);

    const sourceWindowEndsAt =
      speakerLobby.navigationStartedAt + prepared.record.speaker.durationMs + MEDIA_START_BOUND_MS;
    const transcriptDeadlineAt = Math.min(
      deadlineAt,
      providerStartRequestedAt + PROVIDER_WORK_MS,
      sourceWindowEndsAt + 15_000,
    );
    let finalTailSignature = null;
    let finalTailStableSince = null;
    while (Date.now() < transcriptDeadlineAt) {
      const currentPopup = await getPopup();
      const [state, rendered] = await Promise.all([
        sendRuntime(
          currentPopup,
          { type: "STT_GET_STATE" },
          transcriptDeadlineAt,
          "transcript state poll",
        ),
        withDeadline(
          currentPopup.$eval("#stt-transcripts", (element) => element.innerText),
          transcriptDeadlineAt,
          "rendered transcript read",
        ),
      ]);
      if (state?.status === "error") fail("Production transcription entered an error state");
      const visible = visibleTranscript(state?.transcripts?.[engine]);
      if (visible && visibleHistory.at(-1) !== visible) visibleHistory.push(visible);
      if (rendered.trim() && renderedHistory.at(-1) !== rendered.trim()) {
        renderedHistory.push(rendered.trim());
      }
      const entry = state?.transcripts?.[engine] || {};
      const events = entry.events || [];
      const finalEventCount = events.filter((event) => event.finality === "final").length;
      const signature = JSON.stringify({
        eventCount: events.length,
        finalText: entry.finalText || "",
        partial: entry.partial || "",
      });
      if (signature !== finalTailSignature) {
        finalTailSignature = signature;
        finalTailStableSince = Date.now();
      }
      const referenceWords = normalizeTranscript(reference).split(" ").filter(Boolean).length;
      const hypothesisWords = normalizeTranscript(entry.finalText || "")
        .split(" ")
        .filter(Boolean).length;
      const sourceWindowElapsed = Date.now() >= sourceWindowEndsAt;
      const sufficientlyComplete = hypothesisWords >= Math.floor(referenceWords * 0.5);
      const stableDurationMs = Math.max(0, Date.now() - finalTailStableSince);
      if (
        sourceWindowElapsed &&
        sufficientlyComplete &&
        finalEventCount > 0 &&
        entry.finalText?.trim() &&
        !entry.partial?.trim() &&
        stableDurationMs >= FINAL_TAIL_QUIESCENCE_MS
      ) {
        finalState = state;
        report.finalTail = {
          finalEventCount,
          totalEventCount: events.length,
          quiescenceIntervalMs: FINAL_TAIL_QUIESCENCE_MS,
          observedStableDurationMs: stableDurationMs,
          sourceWindowElapsed,
          referenceWordCoverageFloor: 0.5,
          finalTextNonEmpty: true,
          partialEmpty: true,
        };
        break;
      }
      await sleep(250, transcriptDeadlineAt);
    }
    if (!finalState)
      fail("Live Meet transcript did not reach bounded stable final-tail completion");

    const provenance = sourceAssertions(finalState, meeting.meetingCode, engine);
    if (
      provenance.interimEventCount < 1 ||
      provenance.finalEventCount < 1 ||
      !provenance.sessionIdPresent ||
      !provenance.providerStreamIdPresent ||
      !provenance.tabIdValid ||
      !provenance.eventAnchorsPresent ||
      !provenance.allMeetingCodesMatch ||
      !provenance.allCaptureSessionIdsMatch ||
      !provenance.allProviderStreamIdsMatch ||
      !provenance.allInputSourcesPreserved ||
      !provenance.allProvidersMatch ||
      !provenance.sequencesStrictlyIncreasing ||
      provenance.eventsTruncated
    ) {
      fail("Production transcript provenance or partial/final assertions failed");
    }
    const transcript = finalState.transcripts[engine];
    const firstEventAt = transcript.events[0]?.receivedAtMs ?? null;
    const lastFinalAt = transcript.events
      .filter((event) => event.finality === "final")
      .at(-1)?.receivedAtMs;
    report.transcription = {
      finalText: transcript.finalText,
      partialAtStop: transcript.partial,
      wordErrorRate: scoreWordErrorRate(reference, transcript.finalText),
      domainTermAccuracy: scoreDomainTerms(reference, transcript.finalText, domainTerms),
      stability: scoreTranscriptStability(visibleHistory),
      renderedStability: scoreTranscriptStability(renderedHistory),
      sourceAssertions: provenance,
      eventAudit: publicEventAudit(finalState, engine),
      visibleHistory,
      renderedHistory,
      latency: {
        firstTextAfterStartRequestMs:
          firstEventAt && providerStartRequestedAt
            ? Math.max(0, firstEventAt - providerStartRequestedAt)
            : null,
        firstTextAfterProviderReadyMs:
          firstEventAt && providerReadyAt ? Math.max(0, firstEventAt - providerReadyAt) : null,
        firstTextAfterSpeakerJoinedMs:
          firstEventAt && speakerJoined.joinedAt
            ? Math.max(0, firstEventAt - speakerJoined.joinedAt)
            : null,
        lastFinalAfterConservativeSourceEndMs:
          lastFinalAt && sourceWindowEndsAt ? lastFinalAt - sourceWindowEndsAt : null,
        exactRemoteSpeechOnsetObserved: false,
      },
    };
    const transcriptAcceptance = evaluateTranscriptAcceptance({
      reference,
      finalText: transcript.finalText,
      renderedText: renderedHistory.at(-1) || "",
      domainTerms,
      observedSpeakers: observedProviderSpeakers(transcript),
      expectedSpeakerCount: supportArtifacts.expectedSpeakerCount,
    });
    report.acceptance = {
      eligible: acceptanceMode,
      authenticatedProfiles: Boolean(report.authentication?.accepted),
      ...transcriptAcceptance,
      passed:
        acceptanceMode && Boolean(report.authentication?.accepted) && transcriptAcceptance.passed,
    };

    popup = await getPopup();
    await popup.waitForFunction(
      () => document.querySelector("#stt-toggle")?.textContent === "Stop",
      {
        timeout: deadlineTimeout(deadlineAt, 5_000, "production stop button"),
      },
    );
    await popup.click("#stt-toggle");
    finalState = await waitForSttState(
      getPopup,
      (state) => state?.status === "stopped" && state.running === false,
      Math.min(deadlineAt, providerStartRequestedAt + PROVIDER_ABSOLUTE_MS),
      "Production stop cleanup",
    );
    providerStoppedAt = Date.now();
    if (finalState.providers?.[engine]?.status !== "stopped") {
      fail(`${engine} provider did not reach stopped state`);
    }
    const offscreenStopAt = Math.min(deadlineAt, Date.now() + 8_000);
    while (
      Date.now() < offscreenStopAt &&
      offscreenTargetCount(listener.browser, listener.extension.id) > 0
    ) {
      await sleep(100, offscreenStopAt);
    }
    const offscreenAfterStop = offscreenTargetCount(listener.browser, listener.extension.id);
    if (offscreenAfterStop) fail("Offscreen document remained after production Stop");
    popup = await getPopup();
    const storageAfter = await readStorage(popup, deadlineAt);
    const storageAfterSummary = {
      local: summarizeStorage(storageAfter.local, apiKey),
      session: summarizeStorage(storageAfter.session, apiKey),
    };
    if (
      storageAfterSummary.local.exactProofKeyPresent ||
      storageAfterSummary.session.exactProofKeyPresent ||
      storageAfterSummary.local.nonEmptyCredentialPaths.length ||
      storageAfterSummary.session.nonEmptyCredentialPaths.length
    ) {
      fail("Credential material entered listener extension storage");
    }
    report.storageAfter = storageAfterSummary;
    report.stop = {
      method: "production-popup-stop",
      status: finalState.status,
      providerStatus: finalState.providers[engine].status,
      offscreenTargetCount: offscreenAfterStop,
      localStorageUnchanged:
        JSON.stringify(storageBefore.local) === JSON.stringify(storageAfter.local),
      settingsSaved: false,
      stoppedAt: new Date(providerStoppedAt).toISOString(),
    };
    if (!report.stop.localStorageUnchanged) fail("Unsaved settings changed chrome.storage.local");
    setStage("transcription_complete_cleanup_started");
    report.technicalOk = true;
    report.ok = report.acceptance.passed;
    if (!report.ok) report.error = "Real-Meet acceptance gates did not pass";
  } catch (error) {
    report.technicalOk = false;
    report.ok = false;
    report.error = publicError(error, secrets);
    if (popup && !popup.isClosed()) {
      const catchCleanupDeadlineAt = Math.min(
        startedAtMs + ABSOLUTE_RUNTIME_LIMIT_MS,
        Date.now() + 2_000,
      );
      await withDeadline(
        popup.$eval(engineSpec.keySelector, (element) => {
          element.value = "";
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }),
        catchCleanupDeadlineAt,
        "failure password-field blanking",
      ).catch(() => {});
    }
    if (providerStartRequestedAt && !providerStoppedAt && listener?.browser && listener.extension) {
      try {
        const emergencyPopup = getPopupRef ? await getPopupRef() : popup;
        const state =
          emergencyPopup && !emergencyPopup.isClosed()
            ? await sendRuntime(
                emergencyPopup,
                { type: "STT_GET_STATE" },
                deadlineAt,
                "emergency state read",
              )
            : null;
        if (["starting", "running", "stopping"].includes(state?.status) && state.sessionId) {
          const stopped = await sendRuntime(
            emergencyPopup,
            {
              type: "STT_STOP",
              payload: { sessionId: state.sessionId, reason: "un004_failure_guard" },
            },
            deadlineAt,
            "emergency provider stop",
          );
          providerStoppedAt = Date.now();
          report.emergencyStop = {
            used: true,
            ok: Boolean(stopped?.ok),
            status: stopped?.session?.status || null,
          };
        }
      } catch (stopError) {
        providerStoppedAt = Date.now();
        report.emergencyStop = {
          used: true,
          ok: false,
          error: publicError(stopError, secrets),
        };
      }
    }
    await captureFailureScreens(
      resultPath,
      report.lastStage,
      { listener: listener?.page, speaker: speaker?.page, popup },
      report,
      secrets,
    ).catch((screenshotError) => {
      report.failureScreenshotError = publicError(screenshotError, secrets);
    });
  } finally {
    const cleanupDeadlineAt = Math.min(
      startedAtMs + ABSOLUTE_RUNTIME_LIMIT_MS,
      Date.now() + 15_000,
    );
    if (popup && !popup.isClosed()) {
      await withDeadline(
        popup.$eval(engineSpec.keySelector, (element) => {
          element.value = "";
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }),
        cleanupDeadlineAt,
        "final password-field blanking",
      ).catch(() => {});
    }
    if (listener?.browser && listener.extension) {
      try {
        const cleanupPopup = getPopupRef ? await getPopupRef() : popup;
        const state =
          cleanupPopup && !cleanupPopup.isClosed()
            ? await sendRuntime(
                cleanupPopup,
                { type: "STT_GET_STATE" },
                cleanupDeadlineAt,
                "final cleanup state read",
              )
            : null;
        if (["starting", "running", "stopping"].includes(state?.status) && state.sessionId) {
          const cleanup = await sendRuntime(
            cleanupPopup,
            {
              type: "STT_STOP",
              payload: { sessionId: state.sessionId, reason: "un004_proof_finally" },
            },
            cleanupDeadlineAt,
            "final provider stop",
          );
          providerStoppedAt ||= Date.now();
          report.fallbackStop = {
            used: true,
            ok: Boolean(cleanup?.ok),
            status: cleanup?.session?.status || null,
          };
        }
      } catch (error) {
        providerStoppedAt ||= Date.now();
        report.fallbackStop = { used: true, ok: false, error: publicError(error, secrets) };
      }
      report.offscreenBeforeBrowserClose = offscreenTargetCount(
        listener.browser,
        listener.extension.id,
      );
    }

    const leaveDeadlineAt = Math.min(
      startedAtMs + ABSOLUTE_RUNTIME_LIMIT_MS - 10_000,
      Date.now() + 8_000,
    );
    report.meetingCleanup = {
      speaker: await leaveMeeting(speaker?.page, leaveDeadlineAt).catch((error) => ({
        attempted: true,
        error: publicError(error, secrets),
      })),
      listener: await leaveMeeting(listener?.page, leaveDeadlineAt).catch((error) => ({
        attempted: true,
        error: publicError(error, secrets),
      })),
    };
    const leaveObserved = [
      report.meetingCleanup.speaker?.leftObserved,
      report.meetingCleanup.listener?.leftObserved,
    ].every((value) => value === true);
    report.postLeaveRecovery = {
      leaveObserved,
      extensionStopped: false,
      offscreenTargetCount: null,
      badgeRemoved: false,
      passed: false,
    };
    if (listener?.browser && listener.extension && listener.page && !listener.page.isClosed()) {
      try {
        const recoveryPopup = getPopupRef ? await getPopupRef() : popup;
        const state =
          recoveryPopup && !recoveryPopup.isClosed()
            ? await sendRuntime(
                recoveryPopup,
                { type: "STT_GET_STATE" },
                cleanupDeadlineAt,
                "post-leave extension state read",
              )
            : null;
        await listener.page
          .waitForFunction(() => !document.querySelector("#usefulnote-badge"), {
            timeout: deadlineTimeout(cleanupDeadlineAt, 5_000, "post-leave badge cleanup"),
          })
          .catch(() => {});
        report.postLeaveRecovery.extensionStopped =
          state?.running === false && ["stopped", "idle"].includes(state?.status);
        report.postLeaveRecovery.offscreenTargetCount = offscreenTargetCount(
          listener.browser,
          listener.extension.id,
        );
        report.postLeaveRecovery.badgeRemoved = await withDeadline(
          listener.page.$("#usefulnote-badge").then((badge) => badge === null),
          cleanupDeadlineAt,
          "post-leave badge verification",
        );
        report.postLeaveRecovery.passed =
          leaveObserved &&
          report.postLeaveRecovery.extensionStopped &&
          report.postLeaveRecovery.offscreenTargetCount === 0 &&
          report.postLeaveRecovery.badgeRemoved;
      } catch (error) {
        report.postLeaveRecovery.error = publicError(error, secrets);
      }
    }
    if (acceptanceMode && !report.postLeaveRecovery.passed) {
      report.ok = false;
      report.error ||= "Post-leave extension recovery did not pass";
    }

    const [speakerBrowserCleanup, listenerBrowserCleanup] = await Promise.all([
      speaker?.browser
        ? closeProofBrowser(speaker.browser, speaker.identity).catch((error) => ({
            processExitVerified: false,
            error: publicError(error, secrets),
          }))
        : null,
      listener?.browser
        ? closeProofBrowser(listener.browser, listener.identity).catch((error) => ({
            processExitVerified: false,
            error: publicError(error, secrets),
          }))
        : null,
    ]);
    report.browserCleanup = {
      speaker: speakerBrowserCleanup,
      listener: listenerBrowserCleanup,
    };
    for (const cleanup of [speakerBrowserCleanup, listenerBrowserCleanup].filter(Boolean)) {
      if (!cleanup.processExitVerified || !cleanup.disconnect?.resolved) {
        report.ok = false;
        report.error ||= "Dedicated browser process cleanup was not verified";
      }
    }

    try {
      const [driverAfter, fixtureAfter, extensionAfter] = await Promise.all([
        snapshotRegularFile(DRIVER_PATH, "proof driver"),
        snapshotFixtureInputs(args),
        snapshotExtensionSource(productionExtensionPath),
      ]);
      const wavAfter = fixtureAfter.wav;
      const referenceAfter = fixtureAfter.reference;
      const termsAfter = fixtureAfter.terms;
      report.inputStability = {
        driver: sameSnapshot(driverBefore.record, driverAfter.record),
        fixtureManifest:
          fixtureBefore.manifest === null
            ? fixtureAfter.manifest === null
            : fixtureAfter.manifest !== null &&
              sameSnapshot(fixtureBefore.manifest.record, fixtureAfter.manifest.record),
        sourceWav: sameSnapshot(wavBefore.record, wavAfter.record),
        reference: sameSnapshot(referenceBefore.record, referenceAfter.record),
        domainTerms: sameSnapshot(termsBefore.record, termsAfter.record),
        turns:
          fixtureBefore.turns === null
            ? fixtureAfter.turns === null
            : fixtureAfter.turns !== null &&
              sameSnapshot(fixtureBefore.turns.record, fixtureAfter.turns.record),
        speakers:
          fixtureBefore.speakers === null
            ? fixtureAfter.speakers === null
            : fixtureAfter.speakers !== null &&
              sameSnapshot(fixtureBefore.speakers.record, fixtureAfter.speakers.record),
        extensionSource:
          extensionBefore.sha256 === extensionAfter.sha256 &&
          extensionBefore.intervalFingerprintSha256 === extensionAfter.intervalFingerprintSha256,
        after: {
          driver: driverAfter.record,
          fixtureManifest: fixtureAfter.manifest?.record || null,
          sourceWav: wavAfter.record,
          reference: referenceAfter.record,
          domainTerms: termsAfter.record,
          turns: fixtureAfter.turns?.record || null,
          speakers: fixtureAfter.speakers?.record || null,
          extensionSource: extensionAfter,
        },
      };
      if (
        [
          report.inputStability.driver,
          report.inputStability.fixtureManifest,
          report.inputStability.sourceWav,
          report.inputStability.reference,
          report.inputStability.domainTerms,
          report.inputStability.turns,
          report.inputStability.speakers,
          report.inputStability.extensionSource,
        ].some((value) => value !== true)
      ) {
        report.ok = false;
        report.error ||= "One or more proof inputs changed during execution";
      }
    } catch (error) {
      report.ok = false;
      report.error ||= publicError(error, secrets);
      report.inputStability = { verified: false };
    }

    const finishedAtMs = Date.now();
    report.finishedAt = new Date(finishedAtMs).toISOString();
    report.elapsedMs = finishedAtMs - startedAtMs;
    report.providerConnectedMs =
      providerStartRequestedAt && providerStoppedAt
        ? providerStoppedAt - providerStartRequestedAt
        : null;
    report.assertions.hardDeadlineConfiguredBelow300s =
      HARD_DEADLINE_MS < ABSOLUTE_RUNTIME_LIMIT_MS;
    report.assertions.completedWithin300s = report.elapsedMs <= ABSOLUTE_RUNTIME_LIMIT_MS;
    report.assertions.preparedAudioBelow120s =
      prepared.record.speaker.durationMs < PROVIDER_ABSOLUTE_MS;
    report.assertions.providerStopObservedAfterStart =
      !providerStartRequestedAt || Boolean(providerStoppedAt);
    report.assertions.providerConnectedBelow120s =
      !providerStartRequestedAt ||
      (report.providerConnectedMs !== null && report.providerConnectedMs <= PROVIDER_ABSOLUTE_MS);
    report.assertions.exactKeyAbsentFromCollectedEvidence = !(
      apiKey && JSON.stringify(report).includes(apiKey)
    );
    report.assertions.meetingUrlAbsentFromCollectedEvidence = !JSON.stringify(report).includes(
      meeting.value,
    );
    report.assertions.meetingCodeAbsentFromCollectedEvidence = !JSON.stringify(report).includes(
      meeting.meetingCode,
    );
    if (
      !report.assertions.completedWithin300s ||
      !report.assertions.preparedAudioBelow120s ||
      !report.assertions.providerStopObservedAfterStart ||
      !report.assertions.providerConnectedBelow120s ||
      !report.assertions.exactKeyAbsentFromCollectedEvidence ||
      !report.assertions.meetingUrlAbsentFromCollectedEvidence ||
      !report.assertions.meetingCodeAbsentFromCollectedEvidence
    ) {
      report.ok = false;
      report.error ||= "A duration or sensitive-output assertion failed";
    }
    const publicReport = sanitizeSecret(sanitizePublicValue(report), secrets);
    const serialized = `${JSON.stringify(publicReport, null, 2)}\n`;
    if (
      (apiKey && serialized.includes(apiKey)) ||
      serialized.includes(meeting.value) ||
      serialized.includes(meeting.meetingCode)
    ) {
      apiKey = "";
      fail("Sensitive value remained in textual evidence after sanitization");
    }
    publicReport.assertions.exactKeyAbsentFromTextualOutput = true;
    publicReport.assertions.meetingIdentityAbsentFromTextualOutput = true;
    apiKey = "";
    await writeFile(resultPath, `${JSON.stringify(publicReport, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    emitStage(publicReport.ok ? "proof_complete" : "proof_failed_safely");
    process.stdout.write(
      `${JSON.stringify({ stage: "evidence_written", resultPath: relativeProjectPath(resultPath), ok: publicReport.ok })}\n`,
    );
    if (!publicReport.ok) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === DRIVER_PATH) {
  try {
    await main();
  } catch {
    process.stderr.write(`${JSON.stringify({ stage: "preflight_failed_safely", ok: false })}\n`);
    process.exitCode = 1;
  }
}
