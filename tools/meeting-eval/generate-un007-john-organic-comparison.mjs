/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateAudioListeningQa } from "./audio-listening-qa.mjs";
import { encodePcm16MonoWav, parseProviderWav } from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-organic-comparison-v1.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-organic-comparison-v1",
);
export const API_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const TTS_MODEL = "gemini-3.1-flash-tts-preview";
export const QA_MODEL = "gemini-3.8-flash";
export const TTS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent";
export const TTS_TIMEOUT_MS = 5 * 60 * 1000;
export const AUDIO_NAME = "john-organic-comparison.wav";
const MAX_PCM_BYTES = 12 * 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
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

function projectPath(path) {
  const value = relative(PROJECT_ROOT, path);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Artifact must stay inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

function requireText(value, label, maximum = 5000) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    fail(`${label} must be non-empty trimmed text`);
  }
  if (value.length > maximum) fail(`${label} exceeds ${maximum} characters`);
  return value;
}

function realIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseJohnOrganicFixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-organic-comparison-v1") fail("Fixture id is incorrect");
  if (fixture.evidenceClass !== "scripted_conversation_fixture" || fixture.synthetic !== true) {
    fail("Fixture must remain a synthetic scripted-conversation input");
  }
  if (!realIsoDate(fixture.meetingDate)) fail("Fixture meetingDate must be a real ISO date");
  if (
    !isRecord(fixture.claims) ||
    fixture.claims.googleMeetTested !== false ||
    fixture.claims.productionExtensionTested !== false ||
    fixture.claims.providerTested !== false
  ) {
    fail("Generated input cannot claim Meet, extension, or provider acceptance");
  }
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent meeting-colleague alias");
  }
  const participants = fixture.participants;
  if (!Array.isArray(participants) || participants.length !== 3) {
    fail("Fixture must include Maya, Priya, and silent John");
  }
  const audibleNames = participants.filter((item) => item.audible).map((item) => item.name);
  if (JSON.stringify(audibleNames) !== JSON.stringify(["Maya", "Priya"])) {
    fail("Only Maya and Priya may be audible");
  }
  if (!participants.some((item) => item.name === "John" && item.audible === false)) {
    fail("John must be present but silent");
  }

  const plan = fixture.renderPlan;
  if (!isRecord(plan) || plan.model !== TTS_MODEL || plan.endpoint !== TTS_ENDPOINT) {
    fail(`Render plan must use ${TTS_MODEL}`);
  }
  if (
    plan.api !== "GenerateContent" ||
    plan.output?.sampleRate !== 24000 ||
    plan.output?.channels !== 1 ||
    plan.output?.bitsPerSample !== 16 ||
    plan.output?.targetDurationMs?.minimum !== 75000 ||
    plan.output?.targetDurationMs?.maximum !== 85000
  ) {
    fail("Render plan must require 75-85 second 24 kHz mono PCM16 output");
  }
  requireText(plan.direction, "renderPlan.direction", 4000);
  if (!Array.isArray(plan.voices) || plan.voices.length !== 2) {
    fail("Gemini multi-speaker render must configure exactly two voices");
  }
  if (
    JSON.stringify(plan.voices.map((item) => item.speaker)) !== JSON.stringify(audibleNames) ||
    new Set(plan.voices.map((item) => item.voice)).size !== 2
  ) {
    fail("Voice mappings must be distinct and align with Maya and Priya");
  }
  if (!Array.isArray(plan.turns) || plan.turns.length < 10 || plan.turns.length > 20) {
    fail("Organic comparison needs 10 through 20 uneven turns");
  }
  const turnIds = new Set();
  for (const [index, turn] of plan.turns.entries()) {
    if (!isRecord(turn)) fail(`renderPlan.turns[${index}] must be an object`);
    requireText(turn.id, `renderPlan.turns[${index}].id`, 40);
    requireText(turn.text, `renderPlan.turns[${index}].text`, 600);
    if (turnIds.has(turn.id)) fail(`Duplicate turn id ${turn.id}`);
    turnIds.add(turn.id);
    if (!audibleNames.includes(turn.speaker)) fail(`${turn.id} has an inaudible speaker`);
    if (!Array.isArray(turn.phenomena) || !turn.phenomena.length) {
      fail(`${turn.id} must identify its conversational purpose`);
    }
  }
  const dialogue = plan.turns.map((turn) => turn.text).join("\n");
  if (/\bUsefulNote\b/i.test(dialogue)) fail("Audible dialogue must never say UsefulNote");
  if (!/\bJohn, could you\b/i.test(dialogue) || !/\bHey John\b/i.test(dialogue)) {
    fail("Dialogue must address John naturally for both action and recap");
  }
  const phenomena = new Set(plan.turns.flatMap((turn) => turn.phenomena));
  for (const required of [
    "meeting_already_in_progress",
    "uncertainty",
    "backchannel",
    "natural_interruption",
    "later_correction",
    "committed_action",
    "implicit_tentative_idea",
    "summary_request",
  ]) {
    if (!phenomena.has(required)) fail(`Missing organic phenomenon ${required}`);
  }
  if (!/I was going to—/.test(dialogue) || !/Sorry, one second/.test(dialogue)) {
    fail("The planned interruption must be a natural cut-in, not a narrated overlap");
  }
  if (/\bdo exactly\b|\bdon't do\b|\bground truth\b|\btest condition\b/i.test(dialogue)) {
    fail("Dialogue contains test-shaped command language");
  }

  const calls = fixture.expected?.calls;
  if (!Array.isArray(calls) || calls.length !== 2) {
    fail("Fixture must expect exactly the corrected action and later summary");
  }
  if (
    calls[0]?.name !== "upsert_action_item" ||
    calls[0]?.applicationRequestId !== "un007-john-organic-v1-action" ||
    calls[0]?.arguments?.request_id !== calls[0]?.applicationRequestId ||
    calls[0]?.arguments?.title !== "Update the launch checklist" ||
    calls[0]?.arguments?.owner !== "Jon" ||
    calls[0]?.arguments?.due_date !== "2026-09-17"
  ) {
    fail("First expected call must be the corrected Jon/Thursday action");
  }
  if (
    calls[1]?.name !== "create_meeting_summary" ||
    calls[1]?.applicationRequestId !== "un007-john-organic-v1-summary" ||
    calls[1]?.arguments?.request_id !== calls[1]?.applicationRequestId ||
    calls[1]?.arguments?.action_items?.length !== 1 ||
    calls[1]?.arguments?.unresolved_items?.length !== 1
  ) {
    fail("Second expected call must be the bounded recap with one action and one unresolved item");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false
  ) {
    fail("Application must own request ids and finalization");
  }
  return fixture;
}

export function buildTtsPrompt(fixture) {
  const plan = fixture.renderPlan;
  const dialogue = plan.turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n");
  return `${plan.direction}\n\nDialogue:\n${dialogue}`;
}

export function buildTtsRequest(fixture) {
  return {
    contents: [{ role: "user", parts: [{ text: buildTtsPrompt(fixture) }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: fixture.renderPlan.voices.map((item) => ({
            speaker: item.speaker,
            voiceConfig: { prebuiltVoiceConfig: { voiceName: item.voice } },
          })),
        },
      },
    },
  };
}

function responseInlineAudio(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const audio = Array.isArray(parts)
    ? parts.find((part) => typeof part?.inlineData?.data === "string")?.inlineData
    : null;
  if (!audio) fail("Gemini TTS returned no inline audio");
  const mimeType = String(audio.mimeType || "").toLowerCase();
  if (!mimeType.startsWith("audio/l16") && !mimeType.startsWith("audio/pcm")) {
    fail(`Gemini TTS returned unsupported audio type ${mimeType || "unknown"}`);
  }
  const rate = /(?:rate|samplerate)=(\d+)/i.exec(mimeType)?.[1];
  if (rate && Number(rate) !== 24000) fail(`Gemini TTS returned unexpected sample rate ${rate}`);
  const pcm = Buffer.from(audio.data, "base64");
  if (!pcm.length || pcm.length > MAX_PCM_BYTES || pcm.length % 2 !== 0) {
    fail("Gemini TTS returned invalid PCM16 bytes");
  }
  return { pcm, mimeType };
}

export function pcmBytesToSamples(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length % 2 !== 0) {
    fail("PCM16 input must be a non-empty even-length Buffer");
  }
  const samples = new Int16Array(bytes.length / 2);
  for (let index = 0; index < samples.length; index++)
    samples[index] = bytes.readInt16LE(index * 2);
  return samples;
}

export async function renderTtsOnce({ fixture, apiKey, fetchImpl = fetch }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) fail("Gemini API key is missing");
  if (typeof fetchImpl !== "function") fail("fetchImpl must be a function");
  const request = buildTtsRequest(fixture);
  const response = await fetchImpl(TTS_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey.trim() },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!response?.ok) fail(`Gemini TTS failed with HTTP ${response?.status || "unknown"}`);
  const providerResponse = await response.json();
  const audio = responseInlineAudio(providerResponse);
  return {
    request,
    requestSha256: sha256Json(request),
    pcm: audio.pcm,
    mimeType: audio.mimeType,
    finishReason: providerResponse?.candidates?.[0]?.finishReason || null,
    usageMetadata: providerResponse?.usageMetadata || null,
  };
}

function safeUsageMetadata(value) {
  if (!isRecord(value)) return null;
  const result = {};
  for (const key of ["promptTokenCount", "candidatesTokenCount", "totalTokenCount"]) {
    if (Number.isFinite(value[key])) result[key] = value[key];
  }
  return Object.keys(result).length ? result : null;
}

function safeError(error, secret = "") {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  if (secret) message = message.split(secret).join("[REDACTED]");
  return message
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/\bBearer\s+[^\s]+/gi, "Bearer [REDACTED]")
    .slice(0, 1000);
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
  return { path: projectPath(path), byteLength: bytes.length, sha256: sha256(bytes) };
}

export async function generateJohnOrganicComparison({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  apiKeyPath = API_KEY_PATH,
  ttsFetch = fetch,
  listeningQa = evaluateAudioListeningQa,
  now = () => new Date(),
} = {}) {
  const [fixtureBytes, keyBytes] = await Promise.all([readFile(fixturePath), readFile(apiKeyPath)]);
  const fixture = parseJohnOrganicFixture(fixtureBytes.toString("utf8"));
  const apiKey = keyBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key file is empty");
  await mkdir(outputRoot);
  const startedAt = now();
  let tts;
  try {
    tts = await renderTtsOnce({ fixture, apiKey, fetchImpl: ttsFetch });
  } catch (error) {
    const failure = {
      schemaVersion: 1,
      kind: "un007_john_organic_generation_attempt",
      status: "tts_failed_no_retry",
      at: now().toISOString(),
      model: TTS_MODEL,
      ttsCallCount: 1,
      qaCallCount: 0,
      error: safeError(error, apiKey),
    };
    await writeExclusive(join(outputRoot, "generation-attempt.json"), jsonBytes(failure));
    throw error;
  }

  const samples = pcmBytesToSamples(tts.pcm);
  const wavBytes = encodePcm16MonoWav(24000, samples);
  const wav = parseProviderWav(wavBytes);
  const audioRecord = await writeExclusive(join(outputRoot, AUDIO_NAME), wavBytes);
  const reference = `${fixture.renderPlan.turns
    .map((turn) => `${turn.speaker}: ${turn.text}`)
    .join("\n")}\n`;
  const requestArtifact = {
    schemaVersion: 1,
    kind: "gemini_multispeaker_tts_request",
    endpoint: TTS_ENDPOINT,
    model: TTS_MODEL,
    callCount: 1,
    retries: 0,
    credential: "secrets/gemini_api_key/api_key.txt (not persisted)",
    requestSha256: tts.requestSha256,
    request: tts.request,
  };
  const responseArtifact = {
    schemaVersion: 1,
    kind: "gemini_multispeaker_tts_response_metadata",
    model: TTS_MODEL,
    callCount: 1,
    retries: 0,
    returnedMimeType: tts.mimeType,
    rawPcmByteLength: tts.pcm.length,
    rawPcmSha256: sha256(tts.pcm),
    finishReason: tts.finishReason,
    usageMetadata: safeUsageMetadata(tts.usageMetadata),
  };
  const artifacts = [
    audioRecord,
    await writeExclusive(join(outputRoot, "reference.txt"), Buffer.from(reference, "utf8")),
    await writeExclusive(join(outputRoot, "tts-request.json"), jsonBytes(requestArtifact)),
    await writeExclusive(join(outputRoot, "tts-response.json"), jsonBytes(responseArtifact)),
  ];

  let qaResult;
  try {
    qaResult = await listeningQa({
      audioPath: projectPath(join(outputRoot, AUDIO_NAME)),
      projectRoot: PROJECT_ROOT,
      evidenceRoot: join(outputRoot, "listening-qa"),
      credentialPath: apiKeyPath,
      model: QA_MODEL,
    });
  } catch (error) {
    const failure = {
      schemaVersion: 1,
      kind: "un007_john_organic_generation_attempt",
      status: "listening_qa_failed_no_retry",
      at: now().toISOString(),
      model: QA_MODEL,
      ttsCallCount: 1,
      qaCallCount: 1,
      audio: audioRecord,
      error: safeError(error, apiKey),
    };
    await writeExclusive(join(outputRoot, "generation-attempt.json"), jsonBytes(failure));
    throw error;
  }

  const durationInTargetWindow = wav.durationMs >= 75000 && wav.durationMs <= 85000;
  const perceptualAccepted = qaResult.record.assessment.acceptableAsRealOfficeMeeting === true;
  const accepted = perceptualAccepted && durationInTargetWindow;
  const qaArtifact = {
    path: projectPath(qaResult.outputPath),
    byteLength: (await readFile(qaResult.outputPath)).length,
    sha256: sha256(await readFile(qaResult.outputPath)),
  };
  artifacts.push(qaArtifact);
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_organic_comparison_fixture_render",
    status: accepted ? "perceptual_listening_accepted" : "rejected_no_retry",
    generatedAt: now().toISOString(),
    startedAt: startedAt.toISOString(),
    evidenceClass: "private_synthetic_audio_input_preparation",
    acceptanceScope:
      "Perceptual fixture realism only; never real Meet, extension, or provider-quality acceptance.",
    calls: {
      tts: { model: TTS_MODEL, count: 1, retries: 0 },
      listeningQa: { model: QA_MODEL, count: 1, retries: 0 },
    },
    plan: {
      path: projectPath(fixturePath),
      sha256AtGeneration: sha256(fixtureBytes),
      renderPlanSha256: sha256Json(fixture.renderPlan),
    },
    sourceAudio: {
      ...audioRecord,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      durationInTargetWindow,
    },
    tts: responseArtifact,
    listeningQa: {
      evidence: qaArtifact,
      acceptableAsRealOfficeMeeting: perceptualAccepted,
      scores: Object.fromEntries(
        Object.entries(qaResult.record.assessment.scores).map(([key, value]) => [key, value.score]),
      ),
      criticalFailures: qaResult.record.assessment.criticalFailures,
      verdictReason: qaResult.record.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
    artifacts,
  };
  const serialized = jsonBytes(manifest);
  if (serialized.includes(apiKey)) fail("Refusing to persist a credential-bearing manifest");
  const manifestArtifact = await writeExclusive(join(outputRoot, "manifest.json"), serialized);
  return { manifest, manifestArtifact, qaRecord: qaResult.record };
}

export const HELP = `UsefulNote one-shot John-alias organic sprint-meeting fixture generator

  node tools/meeting-eval/generate-un007-john-organic-comparison.mjs

Makes exactly one Gemini 3.1 Flash multi-speaker TTS request, writes its raw
24 kHz mono PCM as a WAV, then makes exactly one Gemini 3.8 Flash listening-QA
request against those WAV bytes. It refuses to overwrite the private output
directory and never retries either call.
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(HELP);
    return;
  }
  if (args.length) fail("This one-shot generator accepts no arguments; use --help only");
  const result = await generateJohnOrganicComparison();
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.manifest.overallAcceptedForComparisonInput,
        status: result.manifest.status,
        audio: result.manifest.sourceAudio,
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
      `${JSON.stringify({ ok: false, status: "one_shot_generation_failed", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
