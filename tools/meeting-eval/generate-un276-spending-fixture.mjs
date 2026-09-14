/* global Buffer, clearTimeout, process, setTimeout */

/**
 * Render the frozen UN-276 spending-model conversation with installed Windows
 * OneCore SAPI voices. The renderer is offline, never plays audio, and creates
 * one new private evidence directory with exclusive writes.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodePcm16MonoWav,
  mixTracks,
  parseProviderWav,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const PLAN_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un276-spending-model-plan-v1.json",
);
export const OUTPUT_ROOT = resolve(REPO_ROOT, ".local", "evidence", "UN-276-spending-fixture-v1");
export const OUTPUT_FILES = Object.freeze({
  audio: "spending-model-meeting-local-sapi.wav",
  reference: "reference.txt",
  turns: "turns.json",
  speakers: "speakers.json",
  expectedToolCalls: "expected-tool-calls.json",
  finalRows: "final-rows.json",
  disclosure: "disclosure.txt",
  manifest: "manifest.json",
});

const REQUIRED_VOICES = Object.freeze(["Microsoft Catherine", "Microsoft Mark"]);
const MAX_RENDER_STDOUT_BYTES = 48 * 1024 * 1024;
const MAX_RENDER_STDERR_BYTES = 16 * 1024;
const RENDER_TIMEOUT_MS = 90_000;

const POWERSHELL_RENDERER = String.raw`
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$payloadText = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($payloadText) -or $payloadText.Length -gt 131072) {
  throw 'Renderer input is empty or too large'
}
$payload = $payloadText | ConvertFrom-Json
$synthType = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
$streamType = [Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } |
  Select-Object -First 1
if ($null -eq $asTask) { throw 'Windows Runtime AsTask bridge is unavailable' }
$voices = @($synthType::AllVoices)
$rendered = @()

foreach ($turn in @($payload.turns)) {
  $speaker = @($payload.speakers | Where-Object { $_.id -eq $turn.speaker })
  if ($speaker.Count -ne 1) { throw "Unknown or duplicate speaker for $($turn.id)" }
  $speaker = $speaker[0]
  $voice = @($voices | Where-Object {
    $_.DisplayName -ceq $speaker.voiceDisplayName -and $_.Id -ceq $speaker.voiceId
  })
  if ($voice.Count -ne 1) { throw "Required installed voice is unavailable: $($speaker.voiceDisplayName)" }
  $synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  $stream = $null
  $dotnet = $null
  $memory = $null
  try {
    $synth.Voice = $voice[0]
    $synth.Options.SpeakingRate = [double]$speaker.speakingRate
    $operation = $synth.SynthesizeTextToStreamAsync([string]$turn.text)
    $task = $asTask.MakeGenericMethod($streamType).Invoke($null, @($operation))
    if (-not $task.Wait(30000)) { throw "Speech synthesis timed out for $($turn.id)" }
    $stream = $task.Result
    $dotnet = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
    $memory = New-Object System.IO.MemoryStream
    $dotnet.CopyTo($memory)
    $bytes = $memory.ToArray()
    if ($bytes.Length -lt 44 -or $bytes.Length -gt 4194304) {
      throw "Rendered WAV size is invalid for $($turn.id)"
    }
    $rendered += [pscustomobject]@{
      turnId = [string]$turn.id
      speaker = [string]$turn.speaker
      voiceDisplayName = [string]$voice[0].DisplayName
      voiceId = [string]$voice[0].Id
      wavBase64 = [Convert]::ToBase64String($bytes)
    }
  }
  finally {
    if ($null -ne $memory) { $memory.Dispose() }
    if ($null -ne $dotnet) { $dotnet.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
    $synth.Dispose()
  }
}

$result = [pscustomobject]@{
  renderer = 'windows_onecore_sapi'
  networkUsed = $false
  playbackUsed = $false
  turns = $rendered
}
[Console]::Out.Write(($result | ConvertTo-Json -Compress -Depth 8))
`;

function fail(message) {
  throw new Error(message);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function projectPath(path) {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function containsControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code <= 31 && ![9, 10, 13].includes(code)) || code === 127) return true;
  }
  return false;
}

function boundedText(value, label, maximum = 4096) {
  if (
    typeof value !== "string" ||
    !value ||
    value !== value.trim() ||
    value.length > maximum ||
    containsControlCharacters(value)
  ) {
    fail(`${label} must be bounded, non-empty, trimmed text`);
  }
  return value;
}

function integer(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(`${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

function exactKeys(value, keys, label) {
  if (
    !isRecord(value) ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())
  ) {
    fail(`${label} has an invalid shape`);
  }
}

function validateToolPlan(plan) {
  if (!Array.isArray(plan.expectedOrderedToolCalls) || plan.expectedOrderedToolCalls.length !== 5) {
    fail("Expected exactly five ordered provider tool calls");
  }
  const names = plan.expectedOrderedToolCalls.map((call, index) => {
    if (!isRecord(call) || call.sequence !== index + 1) fail("Tool sequences must be contiguous");
    boundedText(call.triggerTurnId, `Tool ${index + 1} triggerTurnId`, 40);
    boundedText(call.name, `Tool ${index + 1} name`, 80);
    if (!isRecord(call.arguments)) fail(`Tool ${index + 1} arguments must be an object`);
    if (Object.hasOwn(call.arguments, "finalize"))
      fail("Provider tool calls must not own finalization");
    return call.name;
  });
  if (
    JSON.stringify(names) !==
    JSON.stringify([
      "search_project_files",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
    ])
  ) {
    fail("Expected tool order must be search followed by four workbook upserts");
  }
  exactKeys(
    plan.expectedOrderedToolCalls[0].arguments,
    ["query", "scope", "max_results"],
    "Search arguments",
  );
  const workbookCalls = plan.expectedOrderedToolCalls.slice(1);
  for (const call of workbookCalls) {
    exactKeys(
      call.arguments,
      ["filename", "sheet_name", "component", "cost_basis", "amount", "currency", "notes"],
      "Workbook arguments",
    );
  }
  const usage = workbookCalls.filter((call) => call.arguments.component === "Usage services");
  if (
    usage.length !== 2 ||
    usage[0].arguments.amount !== 20 ||
    usage[1].arguments.amount !== 18.5
  ) {
    fail("Usage services must be inserted at 20 and corrected to 18.5");
  }
  if (workbookCalls.some((call) => call.arguments.component === "Support")) {
    fail("Tentative Support must not have a tool call");
  }
}

/** Validate the exact diagnostic scenario instead of accepting arbitrary speech. */
export function parseUn276SpendingPlan(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(plan)) fail("Plan must be a JSON object");
  if (plan.schemaVersion !== 1 || plan.id !== "un276-spending-model-plan-v1") {
    fail("Plan identity is invalid");
  }
  if (plan.synthetic !== true || plan.evidenceClass !== "local_sapi_diagnostic_only") {
    fail("Plan must remain local_sapi_diagnostic_only synthetic input");
  }
  boundedText(plan.disclosure, "Plan disclosure", 1000);
  boundedText(plan.acceptanceNote, "Plan acceptanceNote", 1200);
  if (
    !isRecord(plan.renderer) ||
    plan.renderer.kind !== "windows_onecore_sapi" ||
    plan.renderer.networkAllowed !== false ||
    plan.renderer.playbackAllowed !== false ||
    plan.renderer.outputFormat !== "wav"
  ) {
    fail("Renderer must be offline Windows OneCore SAPI WAV with playback disabled");
  }
  if (!isRecord(plan.applicationContext)) fail("Application context is required");
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(plan.applicationContext.meetingDate)) {
    fail("Application meeting date must be ISO format");
  }
  if (
    JSON.stringify(plan.applicationContext.participantNames) !==
    JSON.stringify(["Maya", "Jon", "Priya"])
  ) {
    fail("Application participant names are not frozen");
  }
  if (!isRecord(plan.audio)) fail("Audio contract is required");
  if (plan.audio.outputFile !== OUTPUT_FILES.audio) fail("Audio filename is not frozen");
  integer(plan.audio.outputSampleRate, "Output sample rate", 8000, 48000);
  if (plan.audio.channels !== 1 || plan.audio.bitsPerSample !== 16) {
    fail("Output audio must be mono PCM16");
  }
  integer(plan.audio.leadInMs, "Lead-in", 0, 5000);
  integer(plan.audio.tailMs, "Tail", 0, 5000);
  integer(plan.audio.maxDurationMs, "Maximum duration", 1000, 120000);
  if (!(plan.audio.peakTarget > 0 && plan.audio.peakTarget <= 0.95)) {
    fail("Peak target must stay in (0, 0.95]");
  }
  if (!Array.isArray(plan.speakers) || plan.speakers.length !== 3) {
    fail("Plan must have exactly three speakers");
  }
  const speakerIds = new Set();
  const voiceIds = new Set();
  for (const speaker of plan.speakers) {
    boundedText(speaker.id, "Speaker id", 32);
    boundedText(speaker.label, "Speaker label", 80);
    boundedText(speaker.role, "Speaker role", 120);
    boundedText(speaker.voiceDisplayName, "Voice display name", 120);
    boundedText(speaker.voiceId, "Voice id", 300);
    boundedText(speaker.language, "Voice language", 20);
    if (!(speaker.speakingRate >= 0.5 && speaker.speakingRate <= 2)) {
      fail("Speaker rate must be from 0.5 through 2");
    }
    if (speakerIds.has(speaker.id) || voiceIds.has(speaker.voiceId)) {
      fail("Speaker and voice identities must be unique");
    }
    speakerIds.add(speaker.id);
    voiceIds.add(speaker.voiceId);
  }
  for (const voice of REQUIRED_VOICES) {
    if (!plan.speakers.some((speaker) => speaker.voiceDisplayName === voice)) {
      fail(`Plan is missing required installed voice ${voice}`);
    }
  }
  if (!Array.isArray(plan.turns) || plan.turns.length < 12 || plan.turns.length > 20) {
    fail("Plan must contain 12 through 20 turns");
  }
  const turnIds = new Set();
  let overlapCount = 0;
  for (const [index, turn] of plan.turns.entries()) {
    boundedText(turn.id, "Turn id", 40);
    boundedText(turn.speaker, `Turn ${turn.id} speaker`, 32);
    boundedText(turn.text, `Turn ${turn.id} text`, 1000);
    if (turnIds.has(turn.id) || !speakerIds.has(turn.speaker)) fail("Turn identity is invalid");
    turnIds.add(turn.id);
    integer(turn.gapBeforeMs, `Turn ${turn.id} gap`, 0, 5000);
    integer(turn.overlapWithPreviousMs, `Turn ${turn.id} overlap`, 0, 1500);
    if (index === 0 && (turn.gapBeforeMs !== 0 || turn.overlapWithPreviousMs !== 0)) {
      fail("The first turn cannot add a gap or overlap");
    }
    if (turn.gapBeforeMs > 0 && turn.overlapWithPreviousMs > 0) {
      fail(`Turn ${turn.id} cannot have both a gap and overlap`);
    }
    if (turn.overlapWithPreviousMs > 0) {
      overlapCount += 1;
      if (plan.turns[index - 1].speaker === turn.speaker) fail("A speaker cannot overlap themself");
    }
    if (!Array.isArray(turn.phenomena) || turn.phenomena.length === 0) {
      fail(`Turn ${turn.id} must declare phenomena`);
    }
  }
  if (overlapCount !== 1) fail("Plan must contain exactly one small overlap");
  if (!plan.turns.some((turn) => /\bUsefulNote\b/iu.test(turn.text))) {
    fail("Plan must explicitly address UsefulNote");
  }
  if (!Array.isArray(plan.decisionAnchors) || plan.decisionAnchors.length !== 6) {
    fail("Plan must contain six decision anchors");
  }
  for (const anchor of plan.decisionAnchors) {
    boundedText(anchor.id, "Decision anchor id", 80);
    boundedText(anchor.turnId, "Decision anchor turnId", 40);
    boundedText(anchor.kind, "Decision anchor kind", 80);
    boundedText(anchor.definition, "Decision anchor definition", 500);
    if (!turnIds.has(anchor.turnId)) fail(`Unknown decision anchor turn ${anchor.turnId}`);
  }
  validateToolPlan(plan);
  if (!Array.isArray(plan.expectedNonActions) || plan.expectedNonActions.length !== 1) {
    fail("Plan must contain the Support negative control");
  }
  const nonAction = plan.expectedNonActions[0];
  if (nonAction.topic !== "Support" || nonAction.expectedToolCallCount !== 0) {
    fail("Support must remain a zero-call negative control");
  }
  if (!Array.isArray(plan.expectedFinalRows) || plan.expectedFinalRows.length !== 3) {
    fail("Expected final workbook must have three rows");
  }
  if (plan.expectedFinalRows.some((row) => row.component === "Support")) {
    fail("Expected final workbook must exclude Support");
  }
  if (plan.expectedFinalRows.find((row) => row.component === "Usage services")?.amount !== 18.5) {
    fail("Expected final Usage services amount must be 18.5");
  }
  return plan;
}

function windowsPowerShellPath() {
  if (process.platform !== "win32") fail("Windows SAPI rendering requires Windows");
  const windowsRoot = process.env.WINDIR || process.env.SystemRoot;
  if (!windowsRoot || windowsRoot.includes("\0")) fail("Windows system root is unavailable");
  return join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function encodedPowerShell(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function spawnCaptured(command, args, input, { timeoutMs = RENDER_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(rejectPromise, new Error("Windows SAPI renderer timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_RENDER_STDOUT_BYTES) {
        child.kill();
        finish(rejectPromise, new Error("Windows SAPI renderer output exceeded its bound"));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < MAX_RENDER_STDERR_BYTES) {
        const kept = chunk.subarray(0, MAX_RENDER_STDERR_BYTES - stderrBytes);
        stderr.push(kept);
        stderrBytes += kept.length;
      }
    });
    child.once("error", (error) => finish(rejectPromise, error));
    child.once("close", (code) => {
      const errorText = Buffer.concat(stderr).toString("utf8").trim().slice(0, 2000);
      if (code !== 0) {
        finish(rejectPromise, new Error(`Windows SAPI renderer failed (${code}): ${errorText}`));
      } else {
        finish(resolvePromise, Buffer.concat(stdout).toString("utf8"));
      }
    });
    child.stdin.end(input, "utf8");
  });
}

/** Render all turns before the evidence directory exists, so a renderer error writes nothing. */
export async function renderTurnsWithWindowsSapi(plan, { runProcess = spawnCaptured } = {}) {
  const payload = JSON.stringify({ speakers: plan.speakers, turns: plan.turns });
  if (Buffer.byteLength(payload, "utf8") > 128 * 1024) fail("Renderer payload is too large");
  const stdout = await runProcess(
    windowsPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(POWERSHELL_RENDERER)],
    payload,
  );
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    fail("Windows SAPI renderer returned malformed JSON");
  }
  if (
    !isRecord(result) ||
    result.renderer !== "windows_onecore_sapi" ||
    result.networkUsed !== false ||
    result.playbackUsed !== false ||
    !Array.isArray(result.turns) ||
    result.turns.length !== plan.turns.length
  ) {
    fail("Windows SAPI renderer returned an invalid envelope");
  }
  return result.turns.map((item, index) => {
    const turn = plan.turns[index];
    const speaker = plan.speakers.find((entry) => entry.id === turn.speaker);
    if (
      item.turnId !== turn.id ||
      item.speaker !== turn.speaker ||
      item.voiceDisplayName !== speaker.voiceDisplayName ||
      item.voiceId !== speaker.voiceId ||
      typeof item.wavBase64 !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(item.wavBase64)
    ) {
      fail(`Windows SAPI render binding failed for ${turn.id}`);
    }
    const wav = Buffer.from(item.wavBase64, "base64");
    if (wav.toString("base64") !== item.wavBase64) fail(`Invalid base64 WAV for ${turn.id}`);
    const decoded = parseProviderWav(wav);
    const samples =
      decoded.sampleRate === plan.audio.outputSampleRate
        ? Int16Array.from(decoded.samples)
        : resamplePcm16(decoded.samples, decoded.sampleRate, plan.audio.outputSampleRate);
    return {
      turnId: turn.id,
      speaker: turn.speaker,
      voiceDisplayName: speaker.voiceDisplayName,
      voiceId: speaker.voiceId,
      wavSha256: decoded.sha256,
      wavByteLength: decoded.byteLength,
      sourceSampleRate: decoded.sampleRate,
      sourceDurationMs: decoded.durationMs,
      resampled: decoded.sampleRate !== plan.audio.outputSampleRate,
      samples,
    };
  });
}

/** Build one sample-exact timeline from rendered turns and the plan's gaps/overlap. */
export function scheduleUn276Turns(plan, renders) {
  if (!Array.isArray(renders) || renders.length !== plan.turns.length) {
    fail("Renders must align one-to-one with planned turns");
  }
  const sampleRate = plan.audio.outputSampleRate;
  const msSamples = (milliseconds) => Math.round((milliseconds * sampleRate) / 1000);
  const scheduled = [];
  for (const [index, turn] of plan.turns.entries()) {
    const render = renders[index];
    if (!(render.samples instanceof Int16Array) || render.samples.length === 0) {
      fail(`Turn ${turn.id} has no rendered PCM samples`);
    }
    const startSample =
      index === 0
        ? msSamples(plan.audio.leadInMs)
        : turn.overlapWithPreviousMs > 0
          ? scheduled[index - 1].endSample - msSamples(turn.overlapWithPreviousMs)
          : scheduled[index - 1].endSample + msSamples(turn.gapBeforeMs);
    if (startSample < 0 || (index > 1 && startSample < scheduled[index - 2].endSample)) {
      fail(`Turn ${turn.id} creates an invalid or three-way overlap`);
    }
    const endSample = startSample + render.samples.length;
    scheduled.push({
      id: turn.id,
      speaker: turn.speaker,
      startSample,
      endSample,
      startMs: (startSample * 1000) / sampleRate,
      endMs: (endSample * 1000) / sampleRate,
      durationMs: (render.samples.length * 1000) / sampleRate,
      gapBeforeMs: turn.gapBeforeMs,
      overlapWithPreviousMs: turn.overlapWithPreviousMs,
      phenomena: [...turn.phenomena],
      text: turn.text,
    });
  }
  const totalSamples = scheduled.at(-1).endSample + msSamples(plan.audio.tailMs);
  const durationMs = (totalSamples * 1000) / sampleRate;
  if (durationMs > plan.audio.maxDurationMs) {
    fail(`Rendered fixture exceeds ${plan.audio.maxDurationMs} ms`);
  }
  return { sampleRate, totalSamples, durationMs, turns: scheduled };
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function artifactRecord(name, bytes) {
  return { name, byteLength: bytes.length, sha256: sha256Hex(bytes) };
}

function referenceText(schedule, speakerById) {
  return `${schedule.turns
    .map(
      (turn) =>
        `[${(turn.startMs / 1000).toFixed(3)}-${(turn.endMs / 1000).toFixed(3)}] ${speakerById.get(turn.speaker).label}: ${turn.text}`,
    )
    .join("\n")}\n`;
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
}

export async function generateUn276SpendingFixture({
  renderTurns = renderTurnsWithWindowsSapi,
  now = () => new Date(),
} = {}) {
  const planBytes = await readFile(PLAN_PATH);
  const plan = parseUn276SpendingPlan(planBytes.toString("utf8"));
  const renders = await renderTurns(plan);
  const schedule = scheduleUn276Turns(plan, renders);
  const mix = mixTracks(
    schedule.turns.map((turn, index) => ({
      startSample: turn.startSample,
      samples: renders[index].samples,
    })),
    {
      sampleRate: schedule.sampleRate,
      totalSamples: schedule.totalSamples,
      peakTarget: plan.audio.peakTarget,
    },
  );
  const audioBytes = encodePcm16MonoWav(schedule.sampleRate, mix.samples);
  const audioMetadata = parseProviderWav(audioBytes);
  const speakerById = new Map(plan.speakers.map((speaker) => [speaker.id, speaker]));
  const turnsArtifact = schedule.turns.map((turn) => ({
    ...turn,
    startMs: round3(turn.startMs),
    endMs: round3(turn.endMs),
    durationMs: round3(turn.durationMs),
    speakerLabel: speakerById.get(turn.speaker).label,
  }));
  const speakersArtifact = plan.speakers.map((speaker) => ({
    ...speaker,
    synthetic: true,
    turnIds: plan.turns.filter((turn) => turn.speaker === speaker.id).map((turn) => turn.id),
  }));
  const expectedToolCallsArtifact = {
    schemaVersion: 1,
    fixtureId: plan.id,
    applicationOwnsInvocationIds: true,
    applicationOwnsFinalization: true,
    orderedCalls: plan.expectedOrderedToolCalls,
    nonActions: plan.expectedNonActions,
    applicationOutcome: plan.expectedApplicationOutcome,
  };
  const finalRowsArtifact = {
    schemaVersion: 1,
    fixtureId: plan.id,
    filename: "Spending Model Tracker.xlsx",
    sheetName: "Structure",
    rows: plan.expectedFinalRows,
  };
  const disclosure = `${plan.disclosure}\n\nEvidence class: ${plan.evidenceClass}\n${plan.acceptanceNote}\n`;
  const content = {
    audio: audioBytes,
    reference: Buffer.from(referenceText(schedule, speakerById), "utf8"),
    turns: jsonBytes(turnsArtifact),
    speakers: jsonBytes(speakersArtifact),
    expectedToolCalls: jsonBytes(expectedToolCallsArtifact),
    finalRows: jsonBytes(finalRowsArtifact),
    disclosure: Buffer.from(disclosure, "utf8"),
  };
  const files = Object.entries(content).map(([key, bytes]) =>
    artifactRecord(OUTPUT_FILES[key], bytes),
  );
  const fileByName = new Map(files.map((file) => [file.name, file]));
  const decisionAnchors = plan.decisionAnchors.map((anchor) => {
    const turn = schedule.turns.find((entry) => entry.id === anchor.turnId);
    return { ...anchor, startMs: round3(turn.startMs), endMs: round3(turn.endMs) };
  });
  const overlaps = schedule.turns
    .filter((turn) => turn.overlapWithPreviousMs > 0)
    .map((turn) => {
      const index = schedule.turns.indexOf(turn);
      const previous = schedule.turns[index - 1];
      return {
        turnIds: [previous.id, turn.id],
        startMs: round3(turn.startMs),
        endMs: round3(Math.min(previous.endMs, turn.endMs)),
        durationMs: turn.overlapWithPreviousMs,
        interruptedTurnId: previous.id,
        interruptingTurnId: turn.id,
      };
    });
  const manifest = {
    schemaVersion: 1,
    fixtureId: plan.id,
    generatedAt: now().toISOString(),
    evidenceClass: plan.evidenceClass,
    acceptanceNote: plan.acceptanceNote,
    applicationContext: plan.applicationContext,
    renderer: {
      kind: plan.renderer.kind,
      networkUsed: false,
      playbackUsed: false,
      voices: plan.speakers.map((speaker) => ({
        speaker: speaker.id,
        displayName: speaker.voiceDisplayName,
        id: speaker.voiceId,
        language: speaker.language,
        speakingRate: speaker.speakingRate,
      })),
    },
    plan: {
      path: projectPath(PLAN_PATH),
      byteLength: planBytes.length,
      sha256: sha256Hex(planBytes),
    },
    sourceWav: {
      path: `${projectPath(OUTPUT_ROOT)}/${OUTPUT_FILES.audio}`,
      byteLength: audioBytes.length,
      sha256: audioMetadata.sha256,
      durationMs: round3(audioMetadata.durationMs),
      sampleRate: audioMetadata.sampleRate,
      channels: audioMetadata.channels,
      bitsPerSample: audioMetadata.bitsPerSample,
      sampleCount: audioMetadata.sampleCount,
      mixGain: round3(mix.gain),
      sourcePeak: mix.sourcePeak,
      mixedPeak: mix.mixedPeak,
    },
    sourceRenders: renders.map((render) => ({
      turnId: render.turnId,
      speaker: render.speaker,
      voiceDisplayName: render.voiceDisplayName,
      voiceId: render.voiceId,
      wavSha256: render.wavSha256,
      wavByteLength: render.wavByteLength,
      sampleRate: render.sourceSampleRate,
      durationMs: round3(render.sourceDurationMs),
      resampled: render.resampled,
    })),
    conversation: {
      speakerCount: plan.speakers.length,
      turnCount: plan.turns.length,
      durationMs: round3(schedule.durationMs),
      leadInMs: plan.audio.leadInMs,
      tailMs: plan.audio.tailMs,
      overlaps,
      decisionAnchors,
    },
    expected: {
      orderedToolCallCount: plan.expectedOrderedToolCalls.length,
      orderedToolCallsSha256: fileByName.get(OUTPUT_FILES.expectedToolCalls).sha256,
      finalRowsSha256: fileByName.get(OUTPUT_FILES.finalRows).sha256,
      supportToolCallCount: 0,
      finalUsageServicesAmount: 18.5,
      applicationOutcome: plan.expectedApplicationOutcome,
    },
    files,
  };
  const manifestBytes = jsonBytes(manifest);

  await mkdir(dirname(OUTPUT_ROOT), { recursive: true });
  await mkdir(OUTPUT_ROOT).catch((error) => {
    if (error?.code === "EEXIST") {
      fail(`Output directory already exists; refusing to overwrite ${projectPath(OUTPUT_ROOT)}`);
    }
    throw error;
  });
  for (const [key, bytes] of Object.entries(content)) {
    await writeExclusive(join(OUTPUT_ROOT, OUTPUT_FILES[key]), bytes);
  }
  await writeExclusive(join(OUTPUT_ROOT, OUTPUT_FILES.manifest), manifestBytes);

  return {
    fixtureId: plan.id,
    evidenceClass: plan.evidenceClass,
    outputDirectory: projectPath(OUTPUT_ROOT),
    audio: manifest.sourceWav,
    leadInMs: plan.audio.leadInMs,
    decisionAnchorEndMs: decisionAnchors.at(-1).endMs,
    applicationContext: plan.applicationContext,
    orderedToolCallCount: plan.expectedOrderedToolCalls.length,
    finalRows: plan.expectedFinalRows,
    manifest: {
      path: `${projectPath(OUTPUT_ROOT)}/${OUTPUT_FILES.manifest}`,
      byteLength: manifestBytes.length,
      sha256: sha256Hex(manifestBytes),
    },
  };
}

export const HELP = `UsefulNote UN-276 offline spending fixture generator

  node tools/meeting-eval/generate-un276-spending-fixture.mjs

Renders the frozen spending-model conversation once with installed Windows
OneCore SAPI voices. It makes no network calls, never plays audio, and refuses
to reuse or overwrite .local/evidence/UN-276-spending-fixture-v1.
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(HELP);
    return;
  }
  if (args.length !== 0) fail("This bounded generator accepts no arguments; use --help only");
  const result = await generateUn276SpendingFixture();
  process.stdout.write(
    `${JSON.stringify({ stage: "un276_spending_fixture_written", ...result }, null, 2)}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ stage: "un276_spending_fixture_failed", error: error.message })}\n`,
    );
    process.exitCode = 1;
  });
}
