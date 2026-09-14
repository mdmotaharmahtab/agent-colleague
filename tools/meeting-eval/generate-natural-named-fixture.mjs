/* global AbortController, Buffer, clearTimeout, fetch, process, setTimeout */

/**
 * Render the natural, explicitly named UN-007 office-conversation fixture.
 *
 * Each speech request is cached by the SHA-256 of its complete non-secret request.
 * Cached bytes are canonical PCM16 WAVs, not raw provider responses. Re-running
 * the command therefore rebuilds the same mix without another paid request.
 * This remains diagnostic input preparation; only a production-extension run
 * through an authenticated Google Meet can contribute UN-007 acceptance evidence.
 */

import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodePcm16MonoWav,
  mixTracks,
  normalizeApiKey,
  parseProviderWav,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const GENERATOR_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(GENERATOR_PATH), "../..");
export const DEFAULT_PLAN_PATH = resolve(
  dirname(GENERATOR_PATH),
  "fixtures",
  "named-action-meeting-audio-plan-v2.json",
);
export const SECRETS_ROOT = resolve(REPO_ROOT, "secrets");
export const EVIDENCE_ROOT = resolve(REPO_ROOT, ".local", "evidence");

export const SPEECH_ENDPOINT = "https://api.openai.com/v1/audio/speech";
export const SPEECH_METHOD = "POST";
export const SPEECH_MODEL = "gpt-4o-mini-tts-2025-12-15";
export const SPEECH_RESPONSE_FORMAT = "wav";
export const OUTPUT_AUDIO = "sprint-meeting-natural-named.wav";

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
  "verse",
  "marin",
  "cedar",
]);

const OUTPUT_NAMES = Object.freeze([
  OUTPUT_AUDIO,
  "reference.txt",
  "turns.json",
  "speakers.json",
  "requests.json",
  "disclosure.txt",
  "manifest.json",
]);
const REQUEST_TIMEOUT_MS = 60_000;

function fail(message) {
  throw new Error(message);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function relativeProjectPath(path) {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

function isInside(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function resolveContained(input, boundary, label) {
  if (typeof input !== "string" || !input.trim() || input.includes("\0")) {
    fail(`${label} must be a non-empty safe path`);
  }
  const path = resolve(REPO_ROOT, input);
  if (!isInside(boundary, path) || path === boundary) {
    fail(`${label} must stay below ${relativeProjectPath(boundary)}`);
  }
  return path;
}

function requireText(value, label, max = 4096) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    fail(`${label} must be non-empty trimmed text`);
  }
  if (value.length > max) fail(`${label} is longer than ${max} characters`);
  return value;
}

function requireInteger(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function msToSamples(ms, sampleRate) {
  return Math.round((ms * sampleRate) / 1000);
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function safePublicError(error, apiKey = "") {
  let text = error instanceof Error ? error.message : String(error ?? "unknown_error");
  if (apiKey) text = text.split(apiKey).join("[REDACTED]");
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .slice(0, 1000);
}

export function parseArgs(argv) {
  if (argv.includes("--help")) return { help: true };
  const allowed = new Set(["key-file", "output-dir"]);
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) fail(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (!allowed.has(name)) fail(`Unknown option: --${name}`);
    if (Object.hasOwn(result, name)) fail(`Duplicate option: --${name}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`Missing value for --${name}`);
    result[name] = value;
  }
  for (const name of allowed) if (!result[name]) fail(`--${name} is required`);
  return result;
}

/** Validate the exact scenario rather than accepting a generic TTS script. */
export function parseNaturalPlan(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) fail("Plan must be an object");
  if (plan.schemaVersion !== 2) fail("Plan schemaVersion must be 2");
  requireText(plan.id, "Plan id", 80);
  requireText(plan.title, "Plan title", 240);
  if (plan.synthetic !== true) fail("Plan must declare synthetic: true");
  if (plan.acceptanceClass !== "diagnostic_input_preparation_only") {
    fail("Plan must remain diagnostic input preparation only");
  }
  requireText(plan.syntheticLabel, "Synthetic label", 800);
  requireText(plan.acceptanceNote, "Acceptance note", 1000);

  const provider = plan.provider;
  if (!provider || provider.endpoint !== SPEECH_ENDPOINT || provider.method !== SPEECH_METHOD) {
    fail("Plan must use the official OpenAI speech endpoint with POST");
  }
  if (provider.model !== SPEECH_MODEL) fail(`Plan model must be ${SPEECH_MODEL}`);
  if (provider.responseFormat !== SPEECH_RESPONSE_FORMAT) fail("Plan response format must be wav");
  if (provider.speed !== 1) fail("Plan speed must be exactly 1");

  const audio = plan.audio;
  if (!audio || typeof audio !== "object") fail("Plan must have an audio block");
  requireInteger(audio.outputSampleRate, "Output sample rate", 8000, 48000);
  if (audio.channels !== 1 || audio.bitsPerSample !== 16) fail("Output must be mono PCM16");
  requireInteger(audio.leadInMs, "Lead-in", 0, 5000);
  requireInteger(audio.tailMs, "Tail", 0, 5000);
  requireInteger(audio.maxDurationMs, "Maximum duration", 1000, 120000);
  if (typeof audio.peakTarget !== "number" || audio.peakTarget <= 0 || audio.peakTarget > 0.95) {
    fail("Peak target must be in (0, 0.95]");
  }

  if (!Array.isArray(plan.speakers) || plan.speakers.length !== 4) {
    fail("Plan must contain exactly four speakers");
  }
  const speakerIds = new Set();
  const voices = new Set();
  for (const speaker of plan.speakers) {
    requireText(speaker.id, "Speaker id", 24);
    requireText(speaker.label, "Speaker label", 40);
    requireText(speaker.role, "Speaker role", 80);
    requireText(speaker.instructions, "Speaker instructions", 1000);
    if (speakerIds.has(speaker.id)) fail(`Duplicate speaker id: ${speaker.id}`);
    if (!SUPPORTED_VOICES.includes(speaker.voice)) fail(`Unsupported voice: ${speaker.voice}`);
    if (voices.has(speaker.voice)) fail(`Duplicate voice: ${speaker.voice}`);
    speakerIds.add(speaker.id);
    voices.add(speaker.voice);
  }

  if (!Array.isArray(plan.requiredPhenomena) || plan.requiredPhenomena.length < 8) {
    fail("Plan must declare its required phenomena");
  }
  const required = new Set(plan.requiredPhenomena);
  const present = new Set();
  if (!Array.isArray(plan.turns) || plan.turns.length < 14 || plan.turns.length > 20) {
    fail("Plan must contain 14 to 20 conversational turns");
  }
  const turnIds = new Set();
  plan.turns.forEach((turn, index) => {
    requireText(turn.id, "Turn id", 24);
    requireText(turn.text, `Text for ${turn.id}`);
    if (turnIds.has(turn.id)) fail(`Duplicate turn id: ${turn.id}`);
    if (!speakerIds.has(turn.speaker)) fail(`Unknown speaker in ${turn.id}`);
    turnIds.add(turn.id);
    requireInteger(turn.gapBeforeMs, `Gap for ${turn.id}`, 0, 3000);
    requireInteger(turn.overlapWithPreviousMs, `Overlap for ${turn.id}`, 0, 1000);
    if (index === 0 && (turn.gapBeforeMs || turn.overlapWithPreviousMs)) {
      fail("First turn must start at the lead-in without a gap or overlap");
    }
    if (turn.gapBeforeMs && turn.overlapWithPreviousMs) {
      fail(`${turn.id} cannot have both a gap and an overlap`);
    }
    if (!Array.isArray(turn.phenomena) || !turn.phenomena.length) {
      fail(`${turn.id} must declare phenomena`);
    }
    for (const phenomenon of turn.phenomena) {
      if (!required.has(phenomenon)) fail(`${turn.id} has unknown phenomenon ${phenomenon}`);
      present.add(phenomenon);
    }
    if (turn.phenomena.includes("overlap") !== turn.overlapWithPreviousMs > 0) {
      fail(`${turn.id} overlap label does not match its timing`);
    }
  });
  const missing = [...required].filter((item) => !present.has(item));
  if (missing.length) fail(`Missing phenomena: ${missing.join(", ")}`);
  if (!plan.turns.some((turn) => turn.overlapWithPreviousMs > 0)) {
    fail("Plan must contain at least one overlap");
  }

  if (!Array.isArray(plan.explicitInvocationTurnIds) || plan.explicitInvocationTurnIds.length < 2) {
    fail("Plan must name both explicit UsefulNote invocations");
  }
  for (const id of plan.explicitInvocationTurnIds) {
    const turn = plan.turns.find((item) => item.id === id);
    if (!turn || !/\busefulnote\b/i.test(turn.text)) {
      fail(`Invocation turn ${id} must explicitly say UsefulNote`);
    }
  }
  if (plan.decisionAnchorTurnId !== "turn-12") {
    fail("Plan decision anchor must be turn-12");
  }
  const proposal = plan.turns.find((turn) => turn.id === "turn-09")?.text ?? "";
  const decision = plan.turns.find((turn) => turn.id === plan.decisionAnchorTurnId)?.text ?? "";
  if (!/only a proposal/i.test(proposal) || !/don't create anything yet/i.test(proposal)) {
    fail("The Priya/Thursday mention must be explicitly tentative and non-actionable");
  }
  if (!/\bHey UsefulNote\b/i.test(decision) || !/final action/i.test(decision)) {
    fail(
      "The first committed action must use the Hey UsefulNote invocation at the decision anchor",
    );
  }

  const expected = plan.expectedAction;
  if (
    expected?.tool !== "upsert_action_item" ||
    expected.title !== "Update the migration checklist" ||
    expected.owner !== "Jon" ||
    expected.dueDate !== "2026-09-18" ||
    expected.expectedCallCount !== 1
  ) {
    fail("Plan expected action must preserve the exact corrected UN-007 contract");
  }
  if (
    plan.unresolvedRequest?.topic !== "Follow up with Finance about the renewal note" ||
    plan.unresolvedRequest.expectedMutationCount !== 0 ||
    !Array.isArray(plan.unresolvedRequest.missing) ||
    !plan.unresolvedRequest.missing.includes("owner") ||
    !plan.unresolvedRequest.missing.includes("due_date")
  ) {
    fail("Plan must preserve the unresolved Finance request without mutation");
  }
  const wholeText = plan.turns.map((turn) => turn.text).join("\n");
  for (const phrase of [
    "Update the migration checklist",
    "Jon",
    "Friday, September eighteenth",
    "Finance",
  ]) {
    if (!wholeText.includes(phrase)) fail(`Conversation is missing exact phrase: ${phrase}`);
  }
  if (!Array.isArray(plan.terms) || !plan.terms.includes("UsefulNote")) {
    fail("Plan terms must include UsefulNote");
  }
  return plan;
}

/** Complete non-secret request identity used as the immutable cache key. */
export function buildSpeechRequest(turn, speaker, provider) {
  return {
    endpoint: SPEECH_ENDPOINT,
    method: SPEECH_METHOD,
    body: {
      model: provider.model,
      input: turn.text,
      voice: speaker.voice,
      instructions: speaker.instructions,
      response_format: provider.responseFormat,
      speed: provider.speed,
    },
  };
}

export function requestSourceHash(request) {
  return sha256Hex(Buffer.from(JSON.stringify(request), "utf8"));
}

export function scheduleNaturalTurns(plan, renders) {
  if (!Array.isArray(renders) || renders.length !== plan.turns.length) {
    fail("Rendered tracks must align with planned turns");
  }
  let priorEndMs = plan.audio.leadInMs;
  const turns = [];
  let totalOverlapMs = 0;
  plan.turns.forEach((turn, index) => {
    const render = renders[index];
    if (!render || !Number.isFinite(render.durationMs) || render.durationMs <= 0) {
      fail(`Missing rendered duration for ${turn.id}`);
    }
    let startMs = priorEndMs;
    if (index > 0 && turn.overlapWithPreviousMs > 0) {
      if (turn.overlapWithPreviousMs >= render.durationMs) {
        fail(`${turn.id} overlap consumes the whole turn`);
      }
      startMs -= turn.overlapWithPreviousMs;
      totalOverlapMs += turn.overlapWithPreviousMs;
    } else if (index > 0) {
      startMs += turn.gapBeforeMs;
    }
    const endMs = startMs + render.durationMs;
    turns.push({
      ...turn,
      index,
      startMs: round3(startMs),
      endMs: round3(endMs),
      durationMs: round3(render.durationMs),
      startSample: msToSamples(startMs, plan.audio.outputSampleRate),
    });
    priorEndMs = endMs;
  });
  const speechEndMs = Math.max(...turns.map((turn) => turn.endMs));
  const durationMs = round3(speechEndMs + plan.audio.tailMs);
  if (durationMs > plan.audio.maxDurationMs) {
    fail(`Mixed conversation would be ${durationMs} ms, over the 120000 ms limit`);
  }
  return {
    turns,
    durationMs,
    speechEndMs: round3(speechEndMs),
    totalSamples: msToSamples(durationMs, plan.audio.outputSampleRate),
    overlapCount: turns.filter((turn) => turn.overlapWithPreviousMs > 0).length,
    totalOverlapMs,
  };
}

export function analyzePcmSignal(samples, sampleRate) {
  if (!(samples instanceof Int16Array) || !samples.length) fail("Signal samples are empty");
  let peak = 0;
  let sumSquares = 0;
  let active = 0;
  for (const sample of samples) {
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
    sumSquares += sample * sample;
    if (magnitude >= 256) active++;
  }
  const rms = Math.sqrt(sumSquares / samples.length);
  const result = {
    durationMs: round3((samples.length / sampleRate) * 1000),
    peak,
    rms: round3(rms),
    rmsDbfs: round3(20 * Math.log10(Math.max(rms, 1) / 32767)),
    activeSampleRatio: round3(active / samples.length),
  };
  if (peak < 1000 || rms < 100 || result.activeSampleRatio < 0.01) {
    fail("Mixed fixture signal is effectively silent");
  }
  return result;
}

async function fileExists(path) {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function requestSpeech(apiKey, request, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(request.endpoint, {
      method: request.method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    if (!response.ok) fail(`Speech request failed with HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function renderTurn({
  turn,
  speaker,
  provider,
  outputSampleRate,
  cacheDir,
  apiKey,
  fetchImpl,
}) {
  const request = buildSpeechRequest(turn, speaker, provider);
  const sourceHash = requestSourceHash(request);
  const cacheName = `${sourceHash}.wav`;
  const cachePath = join(cacheDir, cacheName);
  const cacheHit = await fileExists(cachePath);
  let canonicalBytes;
  if (cacheHit) {
    canonicalBytes = await readFile(cachePath);
  } else {
    if (!apiKey) fail(`Missing API key for uncached turn ${turn.id}`);
    const rawBytes = await requestSpeech(apiKey, request, fetchImpl);
    const decoded = parseProviderWav(rawBytes);
    const samples =
      decoded.sampleRate === outputSampleRate
        ? Int16Array.from(decoded.samples)
        : resamplePcm16(decoded.samples, decoded.sampleRate, outputSampleRate);
    canonicalBytes = encodePcm16MonoWav(outputSampleRate, samples);
    await writeFile(cachePath, canonicalBytes, { flag: "wx" });
  }
  const decoded = parseProviderWav(canonicalBytes);
  if (decoded.sampleRate !== outputSampleRate) fail(`Cache rate mismatch for ${turn.id}`);
  return {
    turnId: turn.id,
    speaker: turn.speaker,
    voice: speaker.voice,
    model: provider.model,
    request,
    requestSourceHash: sourceHash,
    cache: {
      hit: cacheHit,
      file: `cache/${cacheName}`,
      sha256: sha256Hex(canonicalBytes),
      byteLength: canonicalBytes.length,
    },
    samples: decoded.samples,
    durationMs: decoded.durationMs,
  };
}

function buildDisclosure(plan) {
  return `${[
    plan.syntheticLabel,
    "",
    `Fixture: ${plan.id} — ${plan.title}`,
    `Speech model: ${plan.provider.model}`,
    `Voices: ${plan.speakers.map((speaker) => speaker.voice).join(", ")}`,
    "Each turn is synthetic. The four names and roles are fictional.",
    "",
    `Acceptance class: ${plan.acceptanceClass}`,
    plan.acceptanceNote,
    "",
    "Do not present this audio or its transcript as a recording of real people.",
  ].join("\n")}\n`;
}

async function writeOutput(path, bytes) {
  await writeFile(path, bytes);
  return { name: path.split(/[\\/]/).at(-1), byteLength: bytes.length, sha256: sha256Hex(bytes) };
}

export async function generateNaturalNamedFixture({
  keyFile,
  outputDir,
  planPath = DEFAULT_PLAN_PATH,
  fetchImpl = fetch,
  now = () => new Date(),
}) {
  const keyPath = resolveContained(keyFile, SECRETS_ROOT, "Key file");
  const outputRoot = resolveContained(outputDir, EVIDENCE_ROOT, "Output directory");
  const planBytes = await readFile(planPath);
  const plan = parseNaturalPlan(planBytes.toString("utf8"));
  const planSha256 = sha256Hex(planBytes);
  const cacheDir = join(outputRoot, "cache");
  await mkdir(cacheDir, { recursive: true });

  const speakerById = new Map(plan.speakers.map((speaker) => [speaker.id, speaker]));
  const requests = plan.turns.map((turn) => ({
    turn,
    speaker: speakerById.get(turn.speaker),
    request: buildSpeechRequest(turn, speakerById.get(turn.speaker), plan.provider),
  }));
  const missing = [];
  for (const item of requests) {
    const sourceHash = requestSourceHash(item.request);
    if (!(await fileExists(join(cacheDir, `${sourceHash}.wav`)))) missing.push(item.turn.id);
  }

  let apiKey = "";
  try {
    if (missing.length) apiKey = normalizeApiKey(await readFile(keyPath));
    const renders = [];
    // Sequential calls keep provider load bounded. Cache hits make later runs local.
    for (const { turn, speaker } of requests) {
      renders.push(
        await renderTurn({
          turn,
          speaker,
          provider: plan.provider,
          outputSampleRate: plan.audio.outputSampleRate,
          cacheDir,
          apiKey,
          fetchImpl,
        }),
      );
    }

    const schedule = scheduleNaturalTurns(plan, renders);
    const mixed = mixTracks(
      schedule.turns.map((turn, index) => ({
        startSample: turn.startSample,
        samples: renders[index].samples,
      })),
      {
        sampleRate: plan.audio.outputSampleRate,
        totalSamples: schedule.totalSamples,
        peakTarget: plan.audio.peakTarget,
      },
    );
    const audioBytes = encodePcm16MonoWav(plan.audio.outputSampleRate, mixed.samples);
    const signal = analyzePcmSignal(mixed.samples, plan.audio.outputSampleRate);

    const turnsArtifact = schedule.turns.map((turn, index) => ({
      id: turn.id,
      speaker: turn.speaker,
      speakerLabel: speakerById.get(turn.speaker).label,
      voice: speakerById.get(turn.speaker).voice,
      model: plan.provider.model,
      text: turn.text,
      startMs: turn.startMs,
      endMs: turn.endMs,
      durationMs: turn.durationMs,
      gapBeforeMs: turn.gapBeforeMs,
      overlapWithPreviousMs: turn.overlapWithPreviousMs,
      phenomena: turn.phenomena,
      requestSourceHash: renders[index].requestSourceHash,
    }));
    const speakersArtifact = plan.speakers.map((speaker) => ({
      ...speaker,
      model: plan.provider.model,
      turnIds: plan.turns.filter((turn) => turn.speaker === speaker.id).map((turn) => turn.id),
    }));
    const requestsArtifact = renders.map((render) => ({
      turnId: render.turnId,
      sourceHash: render.requestSourceHash,
      request: render.request,
      cache: render.cache,
      canonicalAudio: {
        sampleRate: plan.audio.outputSampleRate,
        channels: 1,
        bitsPerSample: 16,
        durationMs: round3(render.durationMs),
      },
    }));
    const reference = `${plan.turns.map((turn) => turn.text).join("\n")}\n`;

    const pendingOutputs = new Map([
      [OUTPUT_AUDIO, audioBytes],
      ["reference.txt", Buffer.from(reference, "utf8")],
      ["turns.json", jsonBytes(turnsArtifact)],
      ["speakers.json", jsonBytes(speakersArtifact)],
      ["requests.json", jsonBytes(requestsArtifact)],
      ["disclosure.txt", Buffer.from(buildDisclosure(plan), "utf8")],
    ]);
    const files = [];
    for (const [name, bytes] of pendingOutputs) {
      files.push(await writeOutput(join(outputRoot, name), bytes));
    }

    const manifest = {
      schemaVersion: 1,
      fixtureId: plan.id,
      fixtureClass: "synthetic-natural-named-office-conversation",
      acceptanceClass: plan.acceptanceClass,
      acceptanceNote: plan.acceptanceNote,
      synthetic: true,
      generatedAt: now().toISOString(),
      generator: relativeProjectPath(GENERATOR_PATH),
      plan: { path: relativeProjectPath(planPath), sha256: planSha256 },
      provider: {
        endpoint: plan.provider.endpoint,
        method: plan.provider.method,
        model: plan.provider.model,
        responseFormat: plan.provider.responseFormat,
        speed: plan.provider.speed,
        credential: "read from the requested project secrets file; path and value are excluded",
        documentation: [
          "https://developers.openai.com/api/docs/guides/text-to-speech",
          "https://developers.openai.com/api/reference/cli/resources/audio/subresources/speech/methods/create",
        ],
      },
      voices: plan.speakers.map(({ id, label, voice }) => ({ id, label, voice })),
      exactExpectedAction: plan.expectedAction,
      unresolvedRequest: plan.unresolvedRequest,
      explicitInvocationTurnIds: plan.explicitInvocationTurnIds,
      decisionAnchor: (() => {
        const turn = turnsArtifact.find((item) => item.id === plan.decisionAnchorTurnId);
        return { turnId: turn.id, startMs: turn.startMs, endMs: turn.endMs, text: turn.text };
      })(),
      audio: {
        path: OUTPUT_AUDIO,
        byteLength: audioBytes.length,
        sha256: sha256Hex(audioBytes),
        sampleRate: plan.audio.outputSampleRate,
        channels: 1,
        bitsPerSample: 16,
        encoding: "pcm_s16le",
        durationMs: schedule.durationMs,
        speechEndMs: schedule.speechEndMs,
        overlapCount: schedule.overlapCount,
        totalOverlapMs: schedule.totalOverlapMs,
        mixGain: round3(mixed.gain),
        signal,
      },
      requestSummary: {
        turns: renders.length,
        providerCalls: renders.filter((render) => !render.cache.hit).length,
        cacheHits: renders.filter((render) => render.cache.hit).length,
        cacheKey:
          "sha256(canonical endpoint, method, model, input, voice, instructions, response_format, speed)",
        cachedBytes: "canonical mono PCM16 WAV; raw provider response is not persisted",
      },
      phenomena: [...new Set(plan.turns.flatMap((turn) => turn.phenomena))].sort(),
      terms: plan.terms,
      files,
      cache: renders.map((render) => ({
        turnId: render.turnId,
        sourceHash: render.requestSourceHash,
        ...render.cache,
      })),
    };
    const manifestBytes = jsonBytes(manifest);
    const manifestRecord = await writeOutput(join(outputRoot, "manifest.json"), manifestBytes);
    return {
      outputDir: relativeProjectPath(outputRoot),
      audioPath: relativeProjectPath(join(outputRoot, OUTPUT_AUDIO)),
      audioSha256: manifest.audio.sha256,
      durationMs: manifest.audio.durationMs,
      model: plan.provider.model,
      voices: manifest.voices.map((item) => item.voice),
      providerCalls: manifest.requestSummary.providerCalls,
      cacheHits: manifest.requestSummary.cacheHits,
      signal,
      files: [...files, manifestRecord],
    };
  } catch (error) {
    throw new Error(safePublicError(error, apiKey));
  } finally {
    apiKey = "";
  }
}

export const HELP = `UsefulNote natural named fixture generator

  node tools/meeting-eval/generate-natural-named-fixture.mjs \\
    --key-file secrets/openai_api_key/api_key.txt \\
    --output-dir .local/evidence/UN-007-natural-named-fixture-v1

The source plan is fixed at ${relativeProjectPath(DEFAULT_PLAN_PATH)}. Missing
turns are rendered with ${SPEECH_MODEL}; every canonical turn WAV is cached by
its complete non-secret request hash. Existing cache entries are reused, so a
rerun makes zero provider calls. Output is synthetic diagnostic input only.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const result = await generateNaturalNamedFixture({
    keyFile: args["key-file"],
    outputDir: args["output-dir"],
  });
  process.stdout.write(
    `${JSON.stringify({ stage: "natural_named_fixture_written", ...result }, null, 2)}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === GENERATOR_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ stage: "natural_named_fixture_failed", error: safePublicError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}

export { OUTPUT_NAMES };
