/* global Buffer, fetch, process */

/**
 * Append one natural, explicitly addressed summary request to the frozen
 * multi-speaker sprint meeting. Only the appended turn uses the speech API;
 * the existing conversation bytes are reused exactly.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  encodePcm16MonoWav,
  normalizeApiKey,
  parseProviderWav,
  requestTurnSpeech,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const FILE_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(FILE_PATH), "../..");
const SECRETS_ROOT = resolve(REPO_ROOT, "secrets");
const EVIDENCE_ROOT = resolve(REPO_ROOT, ".local", "evidence");
const PLAN_PATH = resolve(dirname(FILE_PATH), "fixtures", "natural-summary-request-plan-v1.json");
const OUTPUT_NAME = "sprint-meeting-natural-summary.wav";

function fail(message) {
  throw new Error(message);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function projectPath(value) {
  return relative(REPO_ROOT, value).split(sep).join("/");
}

function contained(root, input, label) {
  const absolute = resolve(REPO_ROOT, input);
  const child = relative(root, absolute);
  if (
    typeof input !== "string" ||
    !input ||
    input.includes("\0") ||
    child === "" ||
    child === ".." ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child)
  ) {
    fail(`${label} must stay below ${projectPath(root)}`);
  }
  return absolute;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!value || !["--key-file", "--output-dir"].includes(option)) {
      fail("Use --key-file and --output-dir exactly once");
    }
    const name = option.slice(2);
    if (result[name]) fail(`Duplicate ${option}`);
    result[name] = value;
  }
  if (!result["key-file"] || !result["output-dir"]) {
    fail("Both --key-file and --output-dir are required");
  }
  return result;
}

function validatePlan(plan) {
  if (
    !plan ||
    plan.schemaVersion !== 1 ||
    plan.taskKind !== "meeting_summary" ||
    plan.expected?.tool !== "create_meeting_summary" ||
    plan.expected?.callCount !== 1 ||
    plan.expected?.visibleCompletionCount !== 1 ||
    !/^natural-named-summary-meeting-v\d+$/.test(plan.id || "") ||
    !/\bUsefulNote\b/i.test(plan.summaryRequest?.text || "") ||
    !/\bsummarize this meeting\b/i.test(plan.summaryRequest?.text || "") ||
    plan.summaryRequest?.voice !== "marin" ||
    !Number.isInteger(plan.summaryRequest?.gapAfterBaseMs) ||
    !Number.isInteger(plan.summaryRequest?.tailMs)
  ) {
    fail("Summary fixture plan is invalid");
  }
  return plan;
}

function appendSamples(base, addition, gapSamples, tailSamples) {
  const output = new Int16Array(base.length + gapSamples + addition.length + tailSamples);
  output.set(base, 0);
  output.set(addition, base.length + gapSamples);
  return output;
}

async function writeNew(path, bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(`${JSON.stringify(bytes, null, 2)}\n`);
  await writeFile(path, data, { flag: "wx" });
  return { path: projectPath(path), bytes: data.length, sha256: sha256(data) };
}

export async function generateNaturalSummaryFixture({ keyFile, outputDir, fetchImpl = fetch }) {
  const keyPath = contained(SECRETS_ROOT, keyFile, "Key file");
  const outputRoot = contained(EVIDENCE_ROOT, outputDir, "Output directory");
  const planBytes = await readFile(PLAN_PATH);
  const plan = validatePlan(JSON.parse(planBytes));
  const baseFixturePath = contained(REPO_ROOT, plan.baseFixture.path, "Base fixture");
  const baseAudioPath = contained(REPO_ROOT, plan.baseFixture.audioPath, "Base audio");
  const [baseFixtureBytes, baseAudioBytes] = await Promise.all([
    readFile(baseFixturePath),
    readFile(baseAudioPath),
  ]);
  if (sha256(baseAudioBytes) !== plan.baseFixture.audioSha256) fail("Base audio hash mismatch");
  const baseFixture = JSON.parse(baseFixtureBytes);
  if (baseFixture.sourceAudio?.sha256 !== plan.baseFixture.audioSha256) {
    fail("Base fixture does not bind the requested audio");
  }

  let apiKey = "";
  try {
    apiKey = normalizeApiKey(await readFile(keyPath));
    const rawTurn = await requestTurnSpeech({
      apiKey,
      text: plan.summaryRequest.text,
      voice: plan.summaryRequest.voice,
      instructions: plan.summaryRequest.instructions,
      fetchImpl,
    });
    const decodedTurn = parseProviderWav(rawTurn);
    const baseAudio = parseProviderWav(baseAudioBytes);
    const turnSamples =
      decodedTurn.sampleRate === baseAudio.sampleRate
        ? Int16Array.from(decodedTurn.samples)
        : resamplePcm16(decodedTurn.samples, decodedTurn.sampleRate, baseAudio.sampleRate);
    const gapSamples = Math.round(
      (baseAudio.sampleRate * plan.summaryRequest.gapAfterBaseMs) / 1000,
    );
    const tailSamples = Math.round((baseAudio.sampleRate * plan.summaryRequest.tailMs) / 1000);
    const samples = appendSamples(baseAudio.samples, turnSamples, gapSamples, tailSamples);
    const audioBytes = encodePcm16MonoWav(baseAudio.sampleRate, samples);
    const requestStartMs =
      Math.round((baseAudio.samples.length * 1000) / baseAudio.sampleRate) +
      plan.summaryRequest.gapAfterBaseMs;
    const requestEndMs =
      requestStartMs + Math.round((turnSamples.length * 1000) / baseAudio.sampleRate);
    const durationMs = Math.round((samples.length * 1000) / baseAudio.sampleRate);
    if (durationMs > 120000) fail("Summary fixture exceeds the 120 second bound");

    const turn = {
      id: plan.summaryRequest.id,
      speakerId: plan.summaryRequest.speakerId,
      speakerLabel: plan.summaryRequest.speakerLabel,
      voice: plan.summaryRequest.voice,
      text: plan.summaryRequest.text,
      startMs: requestStartMs,
      endMs: requestEndMs,
      durationMs: requestEndMs - requestStartMs,
      phenomena: ["explicit_usefulnote_address", "explicit_summary_request"],
    };
    const reference = `${baseFixture.turns.map((item) => item.text).join("\n")}\n${turn.text}\n`;
    await mkdir(outputRoot, { recursive: true });
    const files = [];
    files.push(await writeNew(resolve(outputRoot, OUTPUT_NAME), audioBytes));
    files.push(await writeNew(resolve(outputRoot, "turn-17.json"), turn));
    files.push(
      await writeNew(resolve(outputRoot, "reference.txt"), Buffer.from(reference, "utf8")),
    );
    const manifest = {
      schemaVersion: 1,
      fixtureId: plan.id,
      taskKind: plan.taskKind,
      acceptanceClass: plan.acceptanceClass,
      acceptanceNote: plan.acceptanceNote,
      synthetic: true,
      generator: projectPath(FILE_PATH),
      plan: { path: projectPath(PLAN_PATH), sha256: sha256(planBytes) },
      baseFixture: {
        path: projectPath(baseFixturePath),
        sha256: sha256(baseFixtureBytes),
        audioPath: projectPath(baseAudioPath),
        audioSha256: sha256(baseAudioBytes),
      },
      provider: {
        endpoint: "https://api.openai.com/v1/audio/speech",
        model: "gpt-4o-mini-tts-2025-12-15",
        calls: 1,
        credential: "read from project secrets; path and value excluded",
      },
      summaryRequest: turn,
      expected: plan.expected,
      audio: {
        path: OUTPUT_NAME,
        sha256: sha256(audioBytes),
        byteLength: audioBytes.length,
        sampleRate: baseAudio.sampleRate,
        channels: 1,
        bitsPerSample: 16,
        durationMs,
      },
      files,
    };
    files.push(await writeNew(resolve(outputRoot, "manifest.json"), manifest));
    return { manifest, manifestFile: files.at(-1) };
  } finally {
    apiKey = "";
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = parseArgs(process.argv.slice(2));
  const result = await generateNaturalSummaryFixture({
    keyFile: args["key-file"],
    outputDir: args["output-dir"],
  });
  process.stdout.write(
    `${JSON.stringify({
      stage: "natural_summary_fixture_written",
      fixtureId: result.manifest.fixtureId,
      audioSha256: result.manifest.audio.sha256,
      durationMs: result.manifest.audio.durationMs,
      requestAnchorEndMs: result.manifest.summaryRequest.endMs,
    })}\n`,
  );
}
