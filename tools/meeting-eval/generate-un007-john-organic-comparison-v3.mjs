/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateAudioListeningQa } from "./audio-listening-qa.mjs";
import {
  encodePcm16MonoWav,
  mixTracks,
  normalizeApiKey,
  parseProviderWav,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-organic-comparison-v3.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-organic-comparison-v3",
);
export const API_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "openai_api_key", "api_key.txt");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const TTS_ENDPOINT = "https://api.openai.com/v1/audio/speech";
export const TTS_MODEL = "gpt-4o-mini-tts-2025-12-15";
export const QA_MODEL = "gemini-3.8-flash";
export const AUDIO_NAME = "john-organic-comparison-v3.wav";
const REQUEST_TIMEOUT_MS = 90_000;

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function sha256Json(value) {
  return sha256(Buffer.from(JSON.stringify(canonical(value)), "utf8"));
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function projectPath(path) {
  const value = relative(PROJECT_ROOT, path);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Artifact must remain inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

export function parseJohnOrganicV3(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-organic-comparison-v3") fail("Fixture id is incorrect");
  if (fixture.evidenceClass !== "scripted_conversation_fixture" || fixture.synthetic !== true) {
    fail("Fixture must remain a synthetic scripted-conversation input");
  }
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent agent alias");
  }
  const audible = fixture.participants?.filter((item) => item.audible).map((item) => item.name);
  if (JSON.stringify(audible) !== JSON.stringify(["Maya", "Priya"])) {
    fail("Only Maya and Priya may speak");
  }
  const plan = fixture.renderPlan;
  if (
    !isRecord(plan) ||
    plan.provider !== "openai" ||
    plan.endpoint !== TTS_ENDPOINT ||
    plan.model !== TTS_MODEL ||
    plan.responseFormat !== "wav" ||
    plan.speed !== 1
  ) {
    fail("V3 must use the fixed OpenAI clip renderer");
  }
  if (
    plan.audio?.sampleRate !== 24000 ||
    plan.audio?.channels !== 1 ||
    plan.audio?.bitsPerSample !== 16 ||
    plan.audio?.targetDurationMs?.minimum !== 65000 ||
    plan.audio?.targetDurationMs?.maximum !== 80000
  ) {
    fail("V3 audio target must be 65-80 second 24 kHz mono PCM16");
  }
  if (!Array.isArray(plan.voices) || plan.voices.length !== 2) fail("V3 needs two voices");
  if (
    JSON.stringify(plan.voices.map((item) => item.speaker)) !== JSON.stringify(audible) ||
    new Set(plan.voices.map((item) => item.voice)).size !== 2
  ) {
    fail("Distinct Maya and Priya voices are required");
  }
  const voiceBySpeaker = new Map(plan.voices.map((item) => [item.speaker, item]));
  if (!Array.isArray(plan.turns) || plan.turns.length < 12 || plan.turns.length > 20) {
    fail("V3 needs 12 through 20 realistic turns");
  }
  const dialogue = plan.turns.map((turn) => turn.text).join("\n");
  if (/\bUsefulNote\b|\bJ(?:o)n\b/i.test(dialogue)) {
    fail("Dialogue contains a forbidden product or conflicting human name");
  }
  if (/\bdo not\b|\bdon't\b|\bignore\b|\bsummary\b|\brecap\b|\baction item\b/i.test(dialogue)) {
    fail("Dialogue contains benchmark-shaped instructions");
  }
  if (!/John, can you put Priya down to send the rollout note by Thursday\?/i.test(dialogue)) {
    fail("V3 requires one natural John request");
  }
  if ((dialogue.match(/\bJohn\b/g) || []).length !== 1) {
    fail("John must be addressed exactly once");
  }
  let overlapCount = 0;
  const phenomena = new Set();
  for (const [index, turn] of plan.turns.entries()) {
    if (!voiceBySpeaker.has(turn.speaker)) fail(`${turn.id} uses an unknown speaker`);
    if (typeof turn.text !== "string" || !turn.text.trim()) fail(`${turn.id} has no text`);
    if (!Number.isInteger(turn.gapBeforeMs) || turn.gapBeforeMs < 0 || turn.gapBeforeMs > 1500) {
      fail(`${turn.id} has an invalid gap`);
    }
    if (
      !Number.isInteger(turn.overlapWithPreviousMs) ||
      turn.overlapWithPreviousMs < 0 ||
      turn.overlapWithPreviousMs > 600
    ) {
      fail(`${turn.id} has an invalid overlap`);
    }
    if (index === 0 && (turn.gapBeforeMs || turn.overlapWithPreviousMs)) {
      fail("First turn must begin at the lead-in");
    }
    if (turn.gapBeforeMs && turn.overlapWithPreviousMs) {
      fail(`${turn.id} cannot have both a gap and overlap`);
    }
    if (index > 0 && !turn.overlapWithPreviousMs && turn.gapBeforeMs < 600) {
      fail(`${turn.id} needs at least 600 ms of planned silence`);
    }
    if (turn.overlapWithPreviousMs) overlapCount++;
    for (const item of turn.phenomena || []) phenomena.add(item);
  }
  if (overlapCount !== 1) fail("V3 must contain exactly one real mixed overlap");
  for (const required of [
    "meeting_already_in_progress",
    "backchannel",
    "false_start",
    "soft_interruption",
    "implicit_tentative_idea",
    "later_natural_correction",
  ]) {
    if (!phenomena.has(required)) fail(`V3 is missing ${required}`);
  }
  const calls = fixture.expected?.calls;
  if (!Array.isArray(calls) || calls.length !== 1) fail("V3 must expect exactly one inert call");
  if (
    calls[0]?.name !== "upsert_action_item" ||
    calls[0]?.applicationRequestId !== "un007-john-organic-v3-action" ||
    calls[0]?.arguments?.request_id !== calls[0]?.applicationRequestId ||
    calls[0]?.arguments?.title !== "Send the rollout note" ||
    calls[0]?.arguments?.owner !== "Priya" ||
    calls[0]?.arguments?.due_date !== "2026-09-18"
  ) {
    fail("V3 expected action must contain the corrected Friday outcome");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false
  ) {
    fail("The application must own ids and finalization");
  }
  return fixture;
}

export function buildClipRequest(turn, voice, plan) {
  return {
    model: plan.model,
    input: turn.text,
    voice: voice.voice,
    instructions: voice.instructions,
    response_format: plan.responseFormat,
    speed: plan.speed,
  };
}

async function renderClipOnce({ request, apiKey, fetchImpl }) {
  const response = await fetchImpl(TTS_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response?.ok)
    fail(`OpenAI speech request failed with HTTP ${response?.status || "unknown"}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const wav = parseProviderWav(bytes);
  const samples =
    wav.sampleRate === 24000
      ? Int16Array.from(wav.samples)
      : resamplePcm16(wav.samples, wav.sampleRate, 24000);
  return {
    samples,
    sourceSampleRate: wav.sampleRate,
    sourceDurationMs: wav.durationMs,
    sourceSha256: sha256(bytes),
    sourceByteLength: bytes.length,
  };
}

export function scheduleClipTurns(plan, clips) {
  if (!Array.isArray(clips) || clips.length !== plan.turns.length) {
    fail("Clips must align one-to-one with planned turns");
  }
  let previousEndMs = plan.audio.leadInMs;
  const turns = plan.turns.map((turn, index) => {
    const durationMs = (clips[index].samples.length * 1000) / plan.audio.sampleRate;
    const startMs =
      index === 0
        ? previousEndMs
        : turn.overlapWithPreviousMs
          ? previousEndMs - turn.overlapWithPreviousMs
          : previousEndMs + turn.gapBeforeMs;
    const endMs = startMs + durationMs;
    previousEndMs = endMs;
    return {
      ...turn,
      startMs: Math.round(startMs * 1000) / 1000,
      endMs: Math.round(endMs * 1000) / 1000,
      durationMs: Math.round(durationMs * 1000) / 1000,
      startSample: Math.round((startMs * plan.audio.sampleRate) / 1000),
    };
  });
  const durationMs = Math.round((previousEndMs + plan.audio.tailMs) * 1000) / 1000;
  return {
    turns,
    durationMs,
    totalSamples: Math.round((durationMs * plan.audio.sampleRate) / 1000),
  };
}

export function createRoomTone(sampleCount, seed) {
  if (!Number.isInteger(sampleCount) || sampleCount < 1) fail("Room tone needs samples");
  let randomState = seed >>> 0;
  let smoothed = 0;
  const samples = new Int16Array(sampleCount);
  for (let index = 0; index < samples.length; index++) {
    randomState ^= randomState << 13;
    randomState ^= randomState >>> 17;
    randomState ^= randomState << 5;
    const white = ((randomState >>> 0) / 0xffffffff) * 2 - 1;
    smoothed = smoothed * 0.92 + white * 0.08;
    samples[index] = Math.round(smoothed * 90);
  }
  return samples;
}

function safeError(error, secrets = []) {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  for (const secret of secrets) if (secret) message = message.split(secret).join("[REDACTED]");
  return message
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .slice(0, 1000);
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
  return { path: projectPath(path), byteLength: bytes.length, sha256: sha256(bytes) };
}

export async function generateJohnOrganicV3({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  apiKeyPath = API_KEY_PATH,
  geminiKeyPath = GEMINI_KEY_PATH,
  fetchImpl = fetch,
  listeningQa = evaluateAudioListeningQa,
  now = () => new Date(),
} = {}) {
  const [fixtureBytes, openaiKeyBytes] = await Promise.all([
    readFile(fixturePath),
    readFile(apiKeyPath),
  ]);
  const fixture = parseJohnOrganicV3(fixtureBytes.toString("utf8"));
  const apiKey = normalizeApiKey(openaiKeyBytes);
  await mkdir(outputRoot);
  const clipsRoot = join(outputRoot, "clips");
  await mkdir(clipsRoot);
  const voiceBySpeaker = new Map(fixture.renderPlan.voices.map((item) => [item.speaker, item]));
  const requests = fixture.renderPlan.turns.map((turn) => ({
    turn,
    body: buildClipRequest(turn, voiceBySpeaker.get(turn.speaker), fixture.renderPlan),
  }));
  const clips = [];
  try {
    for (const [index, item] of requests.entries()) {
      const clip = await renderClipOnce({ request: item.body, apiKey, fetchImpl });
      const canonicalWav = encodePcm16MonoWav(24000, clip.samples);
      const artifact = await writeExclusive(
        join(clipsRoot, `${String(index + 1).padStart(2, "0")}-${item.turn.id}.wav`),
        canonicalWav,
      );
      clips.push({ ...clip, artifact, requestSha256: sha256Json(item.body) });
    }
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "generation-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "clip_generation_failed_no_retry",
        at: now().toISOString(),
        plannedCalls: requests.length,
        completedCalls: clips.length,
        retries: 0,
        error: safeError(error, [apiKey]),
      }),
    );
    throw error;
  }

  const schedule = scheduleClipTurns(fixture.renderPlan, clips);
  const roomTone = createRoomTone(schedule.totalSamples, fixture.renderPlan.audio.roomToneSeed);
  const mixed = mixTracks(
    [
      { startSample: 0, samples: roomTone },
      ...schedule.turns.map((turn, index) => ({
        startSample: turn.startSample,
        samples: clips[index].samples,
      })),
    ],
    {
      sampleRate: 24000,
      totalSamples: schedule.totalSamples,
      peakTarget: 0.88,
    },
  );
  const wavBytes = encodePcm16MonoWav(24000, mixed.samples);
  const wav = parseProviderWav(wavBytes);
  const audio = await writeExclusive(join(outputRoot, AUDIO_NAME), wavBytes);
  const turnsArtifact = await writeExclusive(
    join(outputRoot, "turns.json"),
    jsonBytes(
      schedule.turns.map((turn, index) => ({
        id: turn.id,
        speaker: turn.speaker,
        text: turn.text,
        startMs: turn.startMs,
        endMs: turn.endMs,
        durationMs: turn.durationMs,
        gapBeforeMs: turn.gapBeforeMs,
        overlapWithPreviousMs: turn.overlapWithPreviousMs,
        clip: clips[index].artifact,
        requestSha256: clips[index].requestSha256,
      })),
    ),
  );
  const requestsArtifact = await writeExclusive(
    join(outputRoot, "requests.json"),
    jsonBytes({
      schemaVersion: 1,
      endpoint: TTS_ENDPOINT,
      model: TTS_MODEL,
      callCount: requests.length,
      retries: 0,
      requests: requests.map((item, index) => ({
        turnId: item.turn.id,
        sha256: clips[index].requestSha256,
        body: item.body,
      })),
    }),
  );

  let qaResult;
  try {
    qaResult = await listeningQa({
      audioPath: projectPath(join(outputRoot, AUDIO_NAME)),
      projectRoot: PROJECT_ROOT,
      evidenceRoot: join(outputRoot, "listening-qa"),
      credentialPath: geminiKeyPath,
      model: QA_MODEL,
    });
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "qa-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "listening_qa_failed_no_retry",
        at: now().toISOString(),
        audio,
        ttsCallCount: clips.length,
        qaCallCount: 1,
        error: safeError(error),
      }),
    );
    throw error;
  }
  const qaBytes = await readFile(qaResult.outputPath);
  const qaEvidence = {
    path: projectPath(qaResult.outputPath),
    byteLength: qaBytes.length,
    sha256: sha256(qaBytes),
  };
  const inWindow = wav.durationMs >= 65000 && wav.durationMs <= 80000;
  const perceptualAccepted = qaResult.record.assessment.acceptableAsRealOfficeMeeting === true;
  const accepted = inWindow && perceptualAccepted;
  const overlapTurn = schedule.turns.find((turn) => turn.overlapWithPreviousMs > 0);
  const overlapIndex = schedule.turns.indexOf(overlapTurn);
  const previousTurn = schedule.turns[overlapIndex - 1];
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_organic_comparison_v3_render",
    status: accepted ? "perceptual_listening_accepted" : "rejected_no_retry",
    generatedAt: now().toISOString(),
    evidenceClass: "private_synthetic_audio_input_preparation",
    acceptanceScope:
      "Fixture realism only; this is not provider, extension, or real-Google-Meet acceptance.",
    renderer: {
      provider: "openai",
      model: TTS_MODEL,
      strategy: "independent_turn_clips_with_controlled_mix",
      callCount: clips.length,
      retries: 0,
      voices: fixture.renderPlan.voices,
    },
    plan: {
      path: projectPath(fixturePath),
      sha256AtGeneration: sha256(fixtureBytes),
      renderPlanSha256: sha256Json(fixture.renderPlan),
    },
    sourceAudio: {
      ...audio,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      durationInTargetWindow: inWindow,
      turns: turnsArtifact,
      requests: requestsArtifact,
      roomTone: { kind: "deterministic_low_level_filtered_noise", seed: 37007 },
      overlap: {
        turnIds: [previousTurn.id, overlapTurn.id],
        startMs: overlapTurn.startMs,
        endMs: Math.min(previousTurn.endMs, overlapTurn.endMs),
        durationMs: overlapTurn.overlapWithPreviousMs,
      },
    },
    listeningQa: {
      model: QA_MODEL,
      callCount: 1,
      retries: 0,
      evidence: qaEvidence,
      acceptableAsRealOfficeMeeting: perceptualAccepted,
      scores: Object.fromEntries(
        Object.entries(qaResult.record.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      criticalFailures: qaResult.record.assessment.criticalFailures,
      verdictReason: qaResult.record.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
  };
  const manifestBytes = jsonBytes(manifest);
  if (manifestBytes.includes(Buffer.from(apiKey))) {
    fail("Refusing to persist a credential-bearing manifest");
  }
  const manifestArtifact = await writeExclusive(join(outputRoot, "manifest.json"), manifestBytes);
  return { manifest, manifestArtifact };
}

async function main() {
  if (process.argv.length !== 2) fail("This one-shot V3 generator accepts no arguments");
  const result = await generateJohnOrganicV3();
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.manifest.overallAcceptedForComparisonInput,
        status: result.manifest.status,
        audio: result.manifest.sourceAudio,
        renderer: result.manifest.renderer,
        listeningQa: result.manifest.listeningQa,
        manifest: result.manifestArtifact,
      },
      null,
      2,
    )}\n`,
  );
  if (!result.manifest.overallAcceptedForComparisonInput) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, status: "v3_generation_failed", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
