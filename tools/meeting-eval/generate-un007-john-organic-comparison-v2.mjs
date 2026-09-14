/* global Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateAudioListeningQa } from "./audio-listening-qa.mjs";
import { encodePcm16MonoWav, parseProviderWav } from "./generate-sprint-fixture.mjs";
import {
  pcmBytesToSamples,
  renderTtsOnce,
  sha256Json,
  TTS_ENDPOINT,
  TTS_MODEL,
} from "./generate-un007-john-organic-comparison.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-organic-comparison-v2.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-organic-comparison-v2",
);
export const API_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const QA_MODEL = "gemini-3.8-flash";
export const AUDIO_NAME = "john-organic-comparison-v2.wav";

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function projectPath(path) {
  const value = relative(PROJECT_ROOT, path);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Artifact must stay inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

export function parseJohnOrganicV2(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-organic-comparison-v2") fail("Fixture id is incorrect");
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
  if (!fixture.participants?.some((item) => item.name === "John" && item.audible === false)) {
    fail("John must be present and silent");
  }
  const plan = fixture.renderPlan;
  if (!isRecord(plan) || plan.model !== TTS_MODEL || plan.endpoint !== TTS_ENDPOINT) {
    fail(`Render plan must use ${TTS_MODEL}`);
  }
  if (
    plan.output?.sampleRate !== 24000 ||
    plan.output?.channels !== 1 ||
    plan.output?.bitsPerSample !== 16 ||
    plan.output?.targetDurationMs?.minimum !== 65000 ||
    plan.output?.targetDurationMs?.maximum !== 75000
  ) {
    fail("Render target must be 65-75 second 24 kHz mono PCM16");
  }
  if (
    !Array.isArray(plan.voices) ||
    plan.voices.length !== 2 ||
    JSON.stringify(plan.voices.map((item) => item.speaker)) !== JSON.stringify(audible) ||
    new Set(plan.voices.map((item) => item.voice)).size !== 2
  ) {
    fail("Exactly two distinct Maya/Priya voices are required");
  }
  if (!Array.isArray(plan.turns) || plan.turns.length < 10 || plan.turns.length > 20) {
    fail("V2 needs 10 through 20 turns");
  }
  const dialogue = plan.turns.map((turn) => turn.text).join("\n");
  if (/\bUsefulNote\b/i.test(dialogue)) fail("Spoken dialogue must never say UsefulNote");
  if (/\bdo not\b|\bdon't\b|\bignore\b|\bthe rest can\b|\bjust the\b/i.test(dialogue)) {
    fail("Spoken dialogue contains explicit filter or benchmark wording");
  }
  if (!/John, can you note that Priya will/i.test(dialogue)) {
    fail("The corrected action must be requested naturally from John");
  }
  if (!/John, before we jump, can you put a quick recap in the chat\?/i.test(dialogue)) {
    fail("The recap request must stay generic and natural");
  }
  if (/\bJ(?:o)n\b/.test(dialogue)) fail("A human name conflicts with the John alias");
  const phenomena = new Set(plan.turns.flatMap((turn) => turn.phenomena || []));
  for (const required of [
    "meeting_already_in_progress",
    "hesitation",
    "backchannel",
    "false_start",
    "soft_interruption",
    "corrected_action",
    "implicit_tentative_idea",
    "summary_request",
  ]) {
    if (!phenomena.has(required)) fail(`Missing conversational phenomenon ${required}`);
  }
  if (plan.turns.filter((turn) => turn.phenomena?.includes("soft_interruption")).length !== 1) {
    fail("V2 must contain exactly one soft interruption");
  }
  const calls = fixture.expected?.calls;
  if (!Array.isArray(calls) || calls.length !== 2) {
    fail("V2 must expect one corrected action followed by one recap");
  }
  if (
    calls[0]?.name !== "upsert_action_item" ||
    calls[0]?.applicationRequestId !== "un007-john-organic-v2-action" ||
    calls[0]?.arguments?.request_id !== calls[0]?.applicationRequestId ||
    calls[0]?.arguments?.title !== "Send the revised launch outline" ||
    calls[0]?.arguments?.owner !== "Priya" ||
    calls[0]?.arguments?.due_date !== "2026-09-17"
  ) {
    fail("First expected call must preserve the corrected Priya/Thursday action");
  }
  if (
    calls[1]?.name !== "create_meeting_summary" ||
    calls[1]?.applicationRequestId !== "un007-john-organic-v2-summary" ||
    calls[1]?.arguments?.request_id !== calls[1]?.applicationRequestId
  ) {
    fail("Second expected call must be the application-owned recap");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false
  ) {
    fail("Application must own ids and finalization");
  }
  return fixture;
}

function safeUsageMetadata(value) {
  if (!isRecord(value)) return null;
  return Object.fromEntries(
    ["promptTokenCount", "candidatesTokenCount", "totalTokenCount"]
      .filter((key) => Number.isFinite(value[key]))
      .map((key) => [key, value[key]]),
  );
}

function safeError(error, secret = "") {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  if (secret) message = message.split(secret).join("[REDACTED]");
  return message.replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]").slice(0, 1000);
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
  return { path: projectPath(path), byteLength: bytes.length, sha256: sha256(bytes) };
}

export async function generateJohnOrganicV2({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  apiKeyPath = API_KEY_PATH,
  ttsFetch = fetch,
  listeningQa = evaluateAudioListeningQa,
  now = () => new Date(),
} = {}) {
  const [fixtureBytes, keyBytes] = await Promise.all([readFile(fixturePath), readFile(apiKeyPath)]);
  const fixture = parseJohnOrganicV2(fixtureBytes.toString("utf8"));
  const apiKey = keyBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key file is empty");
  await mkdir(outputRoot);
  let tts;
  try {
    tts = await renderTtsOnce({ fixture, apiKey, fetchImpl: ttsFetch });
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "generation-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "tts_failed_no_retry",
        at: now().toISOString(),
        calls: { tts: 1, listeningQa: 0 },
        error: safeError(error, apiKey),
      }),
    );
    throw error;
  }
  const wavBytes = encodePcm16MonoWav(24000, pcmBytesToSamples(tts.pcm));
  const wav = parseProviderWav(wavBytes);
  const audio = await writeExclusive(join(outputRoot, AUDIO_NAME), wavBytes);
  const request = await writeExclusive(
    join(outputRoot, "tts-request.json"),
    jsonBytes({
      schemaVersion: 1,
      model: TTS_MODEL,
      endpoint: TTS_ENDPOINT,
      callCount: 1,
      retries: 0,
      requestSha256: tts.requestSha256,
      request: tts.request,
    }),
  );
  const reference = await writeExclusive(
    join(outputRoot, "reference.txt"),
    Buffer.from(
      `${fixture.renderPlan.turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n")}\n`,
      "utf8",
    ),
  );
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
    await writeExclusive(
      join(outputRoot, "generation-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "listening_qa_failed_no_retry",
        at: now().toISOString(),
        calls: { tts: 1, listeningQa: 1 },
        audio,
        error: safeError(error, apiKey),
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
  const inWindow = wav.durationMs >= 65000 && wav.durationMs <= 75000;
  const perceptualAccepted = qaResult.record.assessment.acceptableAsRealOfficeMeeting === true;
  const accepted = inWindow && perceptualAccepted;
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_organic_comparison_v2_render",
    status: accepted ? "perceptual_listening_accepted" : "rejected_no_retry",
    generatedAt: now().toISOString(),
    evidenceClass: "private_synthetic_audio_input_preparation",
    acceptanceScope:
      "Fixture realism only; this is not provider, extension, or real-Google-Meet acceptance.",
    calls: {
      tts: { model: TTS_MODEL, count: 1, retries: 0 },
      listeningQa: { model: QA_MODEL, count: 1, retries: 0 },
    },
    plan: {
      path: projectPath(fixturePath),
      sha256AtGeneration: sha256(fixtureBytes),
      renderPlanSha256: sha256Json(fixture.renderPlan),
      ttsRequestSha256: tts.requestSha256,
    },
    sourceAudio: {
      ...audio,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      durationInTargetWindow: inWindow,
    },
    tts: {
      returnedMimeType: tts.mimeType,
      rawPcmByteLength: tts.pcm.length,
      rawPcmSha256: sha256(tts.pcm),
      finishReason: tts.finishReason,
      usageMetadata: safeUsageMetadata(tts.usageMetadata),
    },
    listeningQa: {
      evidence: qaEvidence,
      acceptableAsRealOfficeMeeting: perceptualAccepted,
      scores: Object.fromEntries(
        Object.entries(qaResult.record.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      criticalFailures: qaResult.record.assessment.criticalFailures,
      verdictReason: qaResult.record.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
    artifacts: [audio, reference, request, qaEvidence],
  };
  const manifestBytes = jsonBytes(manifest);
  if (manifestBytes.includes(Buffer.from(apiKey))) {
    fail("Refusing to persist a credential-bearing manifest");
  }
  const manifestArtifact = await writeExclusive(join(outputRoot, "manifest.json"), manifestBytes);
  return { manifest, manifestArtifact };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length) fail("This one-shot v2 generator accepts no arguments");
  const result = await generateJohnOrganicV2();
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
      `${JSON.stringify({ ok: false, status: "v2_generation_failed", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
