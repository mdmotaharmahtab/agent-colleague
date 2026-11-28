/* global Buffer, fetch, process */

/**
 * Render the four frozen sprint-meeting activation scenarios with the same
 * natural four-voice TTS setup used by the main meeting fixture. The output is
 * test input only; it says nothing about real Google Meet behaviour until it is
 * played into an actual meeting.
 */

import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  encodePcm16MonoWav,
  mixTracks,
  normalizeApiKey,
  parseProviderWav,
  requestTurnSpeech,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const FILE_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(FILE_PATH), "../..");
const SECRETS_ROOT = resolve(REPO_ROOT, "secrets");
const EVIDENCE_ROOT = resolve(REPO_ROOT, ".local", "evidence");
const PLAN_PATH = resolve(
  dirname(FILE_PATH),
  "fixtures",
  "activation-scenarios-audio-plan-v1.json",
);
const OUTPUT_ROOT = resolve(EVIDENCE_ROOT, "UN-007-activation-scenarios-v1");
const SAMPLE_RATE = 48_000;
const PEAK_TARGET = 0.82;

const VOICE_INSTRUCTIONS = Object.freeze({
  maya: "Sound like a real product lead in an ordinary remote sprint call: warm, grounded, and collaborative, with natural contractions, small thinking pauses, and varied rhythm. Do not narrate punctuation or add music or effects.",
  jon: "Sound like a calm engineering lead on a normal meeting microphone: matter-of-fact but friendly, with short natural pauses and understated emphasis. Avoid an announcer cadence, music, or effects.",
  priya:
    "Sound like a friendly business analyst in a lively sprint meeting: brisk but natural, with genuine interjections and conversational intonation. Never sound like a voice-over; add no music or effects.",
  eli: "Sound like a relaxed product designer on a normal team call. Keep questions and hypotheticals casual, concise, and imperfect rather than polished. Add no music or effects.",
});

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

function requestIdentity(turn, participant) {
  return {
    endpoint: "https://api.openai.com/v1/audio/speech",
    model: "gpt-4o-mini-tts-2025-12-15",
    responseFormat: "wav",
    input: turn.text,
    voice: participant.voice,
    instructions: VOICE_INSTRUCTIONS[turn.speakerId],
  };
}

async function exists(path) {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function renderTurn({ turn, participant, apiKey, cacheRoot }) {
  const identity = requestIdentity(turn, participant);
  const sourceHash = sha256(Buffer.from(JSON.stringify(identity), "utf8"));
  const cachePath = resolve(cacheRoot, `${sourceHash}.wav`);
  let bytes;
  let cacheHit = false;
  if (await exists(cachePath)) {
    bytes = await readFile(cachePath);
    cacheHit = true;
  } else {
    bytes = await requestTurnSpeech({
      apiKey,
      text: turn.text,
      voice: participant.voice,
      instructions: identity.instructions,
      fetchImpl: fetch,
    });
    await writeFile(cachePath, bytes, { flag: "wx" });
  }
  const decoded = parseProviderWav(bytes);
  const samples =
    decoded.sampleRate === SAMPLE_RATE
      ? Int16Array.from(decoded.samples)
      : resamplePcm16(decoded.samples, decoded.sampleRate, SAMPLE_RATE);
  return {
    sourceHash,
    cacheHit,
    samples,
    durationMs: Math.round((samples.length * 1000) / SAMPLE_RATE),
  };
}

function scheduleTurns(scenario, renders) {
  const turns = [];
  for (let index = 0; index < scenario.turns.length; index++) {
    const planned = scenario.turns[index];
    const render = renders[index];
    const plannedDelta =
      index === 0 ? planned.startMs : planned.startMs - scenario.turns[index - 1].endMs;
    const startMs = index === 0 ? plannedDelta : turns[index - 1].endMs + plannedDelta;
    const endMs = startMs + render.durationMs;
    turns.push({ ...planned, startMs, endMs, sourceHash: render.sourceHash });
  }
  const plannedTailMs = scenario.durationMs - scenario.turns.at(-1).endMs;
  const durationMs = Math.max(...turns.map((turn) => turn.endMs)) + plannedTailMs;
  if (durationMs > 120_000) fail(`${scenario.id} exceeds 120 seconds`);
  return { turns, durationMs };
}

function overlapFor(turns) {
  const overlaps = [];
  for (let index = 1; index < turns.length; index++) {
    const previous = turns[index - 1];
    const current = turns[index];
    if (current.startMs < previous.endMs) {
      overlaps.push({
        turnIds: [previous.id, current.id],
        startMs: current.startMs,
        endMs: Math.min(previous.endMs, current.endMs),
        interruptedTurnId: previous.id,
        interruptingTurnId: current.id,
      });
    }
  }
  return overlaps;
}

async function writeNew(path, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" });
  return { path: projectPath(path), sha256: sha256(bytes), byteLength: bytes.length };
}

export async function generateActivationScenarioFixtures({ keyFile }) {
  const keyPath = contained(SECRETS_ROOT, keyFile, "Key file");
  const planBytes = await readFile(PLAN_PATH);
  const planText = planBytes.toString("utf8").replaceAll("\r\n", "\n");
  const plan = JSON.parse(planText);
  if (
    plan.id !== "activation-scenarios-audio-plan-v1" ||
    plan.scenarios?.length !== 4 ||
    plan.participants?.length !== 4
  ) {
    fail("Activation audio plan is invalid");
  }
  const participantById = new Map(
    plan.participants.map((participant) => [participant.id, participant]),
  );
  const cacheRoot = resolve(OUTPUT_ROOT, "cache");
  await mkdir(cacheRoot, { recursive: true });
  let apiKey = "";
  try {
    apiKey = normalizeApiKey(await readFile(keyPath));
    const results = [];
    let providerCalls = 0;
    let cacheHits = 0;
    for (const scenario of plan.scenarios) {
      const renders = [];
      for (const turn of scenario.turns) {
        const participant = participantById.get(turn.speakerId);
        if (!participant || !VOICE_INSTRUCTIONS[turn.speakerId]) {
          fail(`${scenario.id} has an unknown speaker`);
        }
        const render = await renderTurn({ turn, participant, apiKey, cacheRoot });
        renders.push(render);
        if (render.cacheHit) cacheHits += 1;
        else providerCalls += 1;
      }
      const scheduled = scheduleTurns(scenario, renders);
      const totalSamples = Math.round((scheduled.durationMs * SAMPLE_RATE) / 1000);
      const mixed = mixTracks(
        scheduled.turns.map((turn, index) => ({
          startSample: Math.round((turn.startMs * SAMPLE_RATE) / 1000),
          samples: renders[index].samples,
        })),
        { sampleRate: SAMPLE_RATE, totalSamples, peakTarget: PEAK_TARGET },
      );
      const audioBytes = encodePcm16MonoWav(SAMPLE_RATE, mixed.samples);
      const audioPath = contained(EVIDENCE_ROOT, scenario.outputPath, "Scenario output");
      const turnsPath = resolve(dirname(audioPath), `${basename(audioPath, ".wav")}.turns.json`);
      const audioRecord = await writeNew(audioPath, audioBytes);
      const turnsRecord = await writeNew(turnsPath, scheduled.turns);
      const decisionTurnId =
        scenario.activationCase === "named_unresolved"
          ? scenario.turns.find((turn) => /UsefulNote/i.test(turn.text))?.id
          : scenario.activationCase === "non_action_bundle"
            ? scenario.turns.at(-1).id
            : scenario.turns.find((turn) => /September eighteenth/i.test(turn.text))?.id;
      const decisionTurn = scheduled.turns.find((turn) => turn.id === decisionTurnId);
      results.push({
        fixtureId: scenario.id,
        activationCase: scenario.activationCase,
        audio: { ...audioRecord, sampleRate: SAMPLE_RATE, durationMs: scheduled.durationMs },
        turns: { ...turnsRecord, values: scheduled.turns },
        decisionAnchor: {
          turnId: decisionTurn.id,
          startMs: decisionTurn.startMs,
          endMs: decisionTurn.endMs,
        },
        overlaps: overlapFor(scheduled.turns),
      });
    }
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      evidenceClass: "diagnostic_input_preparation_only",
      plan: {
        path: projectPath(PLAN_PATH),
        lfNormalizedSha256: sha256(Buffer.from(planText, "utf8")),
      },
      provider: {
        model: "gpt-4o-mini-tts-2025-12-15",
        calls: providerCalls,
        cacheHits,
        credentialPersistedOrPrinted: false,
      },
      results,
    };
    const reportRecord = await writeNew(resolve(OUTPUT_ROOT, "binding-report.json"), report);
    return { ...report.provider, results, report: reportRecord };
  } finally {
    apiKey = "";
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const keyIndex = process.argv.indexOf("--key-file");
  if (keyIndex < 0 || !process.argv[keyIndex + 1]) fail("--key-file is required");
  const result = await generateActivationScenarioFixtures({ keyFile: process.argv[keyIndex + 1] });
  process.stdout.write(
    `${JSON.stringify({
      stage: "activation_scenario_fixtures_written",
      providerCalls: result.calls,
      cacheHits: result.cacheHits,
      fixtures: result.results.map((item) => ({
        fixtureId: item.fixtureId,
        sha256: item.audio.sha256,
        durationMs: item.audio.durationMs,
      })),
    })}\n`,
  );
}
