/* global process, setTimeout, setInterval, clearInterval */
// Diagnostic-only driver: replays an approved fixture WAV into the running
// action sidecar over the same loopback protocol the extension relay speaks,
// so the provider route, progressive anchors, capability session, and physical
// workbook path can be exercised without Google Meet. Evidence written by this
// tool is diagnostic and never substitutes for the production-extension proof.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const WebSocket = require("./sidecar/node_modules/ws");

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SIDECAR_URL = "ws://127.0.0.1:43127/v1/action";
const CHUNK_MS = 100;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseWav(bytes) {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    fail("not a RIFF/WAVE file");
  }
  let offset = 12;
  let sampleRate = null;
  let pcm = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt ") {
      if (bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) !== 1) {
        fail("WAV must be mono integer PCM");
      }
      sampleRate = bytes.readUInt32LE(start + 4);
      if (bytes.readUInt16LE(start + 14) !== 16) fail("WAV must be 16-bit");
    } else if (id === "data") {
      pcm = bytes.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  if (!sampleRate || !pcm) fail("WAV is missing fmt or data");
  return { sampleRate, pcm };
}

const fixturePath = arg("fixture", "tools/meeting-eval/fixtures/un276-natural-spending-v1.json");
const wavPath = arg(
  "wav",
  ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
);
const expectedWavSha = arg("wav-sha256", null);
const routeId = arg("route", "openai-live-delegated");
const postFinishWaitMs = Number(arg("post-finish-wait-ms", "45000"));
const stopTimeoutMs = Number(arg("stop-timeout-ms", "240000"));
const outputDir = arg("output-dir", ".local/evidence/UN-276-direct-preflight");
const anchorsPath = arg(
  "anchors",
  ".local/evidence/UN-276-natural-spending-v1/attempt-2/anchors.json",
);
const leadInMs = Number(arg("lead-in-ms", "94.792"));

const fixture = JSON.parse(readFileSync(resolve(REPO_ROOT, fixturePath), "utf8"));
const wavBytes = readFileSync(resolve(REPO_ROOT, wavPath));
const wavSha = createHash("sha256").update(wavBytes).digest("hex");
if (expectedWavSha && wavSha !== expectedWavSha) fail(`WAV sha256 mismatch: ${wavSha}`);
const { sampleRate, pcm } = parseWav(wavBytes);
if (sampleRate !== 24000) fail(`route expects 24 kHz input; WAV is ${sampleRate}`);

const anchors = JSON.parse(readFileSync(resolve(REPO_ROOT, anchorsPath), "utf8"));
const callList =
  anchors.calls ||
  (Array.isArray(anchors.decisionAnchors)
    ? anchors.decisionAnchors
    : anchors.decisionAnchors?.calls) ||
  anchors.orderedCalls;
if (!Array.isArray(callList) || callList.length !== 5) fail("anchors.json has no five-call list");
const progressive = callList.map((call) => ({
  id: [
    "search-request",
    "base-platform-commit",
    "usage-initial-commit",
    "implementation-commit",
    "usage-final-correction-and-share",
  ][call.sequence - 1],
  tool: call.name,
  endMs: Math.round((call.endMs - leadInMs) * 1000) / 1000,
}));
const decisionAnchor = { endMs: progressive.at(-1).endMs, progressive };

const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z");
const runId = `direct-preflight-${stamp}`;
const sessionId = `direct-session-${stamp}`;
const envelopes = [];
const communications = new Map();
let socket;
let readyEnvelope = null;
let completeEnvelope = null;
let snapshotEnvelope = null;

function send(type, fields = {}) {
  const envelope = { version: 1, runId, sessionId, type, ...fields };
  socket.send(JSON.stringify(envelope));
  return envelope;
}

function log(stage, detail = {}) {
  process.stdout.write(`${JSON.stringify({ stage, at: new Date().toISOString(), ...detail })}\n`);
}

function waitFor(predicate, timeoutMs, label) {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolvePromise(true);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`${label} timed out after ${timeoutMs} ms`));
      }
    }, 100);
  });
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

socket = new WebSocket(SIDECAR_URL);
socket.on("message", (raw) => {
  let envelope;
  try {
    envelope = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  envelopes.push({ receivedAt: Date.now(), envelope });
  if (envelope.type === "ready") readyEnvelope = envelope;
  if (envelope.type === "complete") completeEnvelope = envelope;
  if (envelope.type === "snapshot") snapshotEnvelope = envelope;
  if (envelope.type === "error")
    log("sidecar_error", { code: envelope.code, fatal: envelope.fatal });
  if (envelope.type === "event" && envelope.event?.type === "communication") {
    const deliveredAtMs = Date.now();
    communications.set(envelope.eventId, { ...envelope.event, deliveredAtMs });
    log("communication", { kind: envelope.event.kind, text: envelope.event.text });
    send("communication_delivered", { eventId: envelope.eventId, visible: true, deliveredAtMs });
  }
  if (
    envelope.type === "event" &&
    ["tool_call_received", "tool_execution"].includes(envelope.event?.type)
  ) {
    const event = envelope.event;
    log(event.type, {
      name: event.name,
      resultCode: event.resultCode,
      anchor: event.anchor?.anchorId || event.anchor?.basis,
      receivedAfterAnchorMs: event.receivedAfterAnchorMs,
      committedAfterAnchorMs: event.committedAfterAnchorMs,
      path: event.verification?.path,
    });
  }
});

await new Promise((resolvePromise, reject) => {
  socket.once("open", resolvePromise);
  socket.once("error", reject);
});
log("connected", { url: SIDECAR_URL, runId, wavSha256: wavSha, samples: pcm.length / 2 });

send("start", {
  routeId,
  taskKind: "safe_local_tools",
  fixtureId: fixture.fixtureId,
  decisionAnchor,
  allowedCalls: [],
  applicationContext: fixture.applicationContext,
});
await waitFor(() => readyEnvelope || completeEnvelope, 30_000, "provider readiness");
if (!readyEnvelope) fail(`sidecar completed before ready: ${JSON.stringify(completeEnvelope)}`);
log("ready", {
  model: readyEnvelope.model,
  backendModel: readyEnvelope.backendModel,
  inputSampleRate: readyEnvelope.inputSampleRate,
  providerTools: readyEnvelope.capability?.providerTools,
});

const chunkBytes = (sampleRate * CHUNK_MS * 2) / 1000;
const playbackStartedAt = Date.now();
const leadInBytes = Math.round((leadInMs / 1000) * sampleRate) * 2;
let sequence = 0;
let sourceStarted = false;
for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
  const chunk = pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.length));
  const dueAt = playbackStartedAt + (offset / 2 / sampleRate) * 1000;
  const wait = dueAt - Date.now();
  if (wait > 0) await sleep(wait);
  if (!sourceStarted && offset + chunk.length > leadInBytes) {
    const sourceAudioStartedAtMs =
      Date.now() + Math.max(0, ((leadInBytes - offset) / 2 / sampleRate) * 1000);
    send("source_started", { sourceAudioStartedAtMs: Math.round(sourceAudioStartedAtMs) });
    sourceStarted = true;
    log("source_started", { sourceAudioStartedAtMs: Math.round(sourceAudioStartedAtMs) });
  }
  send("audio", { sequence, sampleRate, pcmBase64: chunk.toString("base64") });
  sequence += 1;
}
send("finish_input");
log("finish_input", { chunks: sequence, playbackMs: Date.now() - playbackStartedAt });

await sleep(postFinishWaitMs);
send("stop", { timeoutMs: stopTimeoutMs });
log("stop_sent", { stopTimeoutMs });
try {
  await waitFor(() => completeEnvelope, stopTimeoutMs + 120_000, "completion");
} catch (error) {
  log("completion_wait_failed", { message: error.message });
}
send("snapshot");
await sleep(1500);
socket.close();

mkdirSync(resolve(REPO_ROOT, outputDir), { recursive: true });
const evidencePath = resolve(REPO_ROOT, outputDir, `${runId}.json`);
const snapshot = completeEnvelope?.snapshot || snapshotEnvelope?.snapshot || null;
const executions = snapshot?.capability?.executions || [];
const summary = {
  schemaVersion: 1,
  kind: "un276_direct_sidecar_replay_preflight",
  evidenceClass: "diagnostic_direct_replay_not_meet",
  runId,
  sessionId,
  routeId,
  fixtureId: fixture.fixtureId,
  wav: {
    path: wavPath,
    sha256: wavSha,
    sampleRate,
    durationMs: (pcm.length / 2 / sampleRate) * 1000,
  },
  decisionAnchor,
  leadInMs,
  postFinishWaitMs,
  ready: readyEnvelope
    ? { model: readyEnvelope.model, backendModel: readyEnvelope.backendModel }
    : null,
  completeReason: completeEnvelope?.reason || null,
  drain: completeEnvelope?.drain || null,
  executions: executions.map((entry) => ({
    phase: entry.phase || "provider",
    name: entry.name,
    ok: entry.ok,
    code: entry.code,
    anchorId: entry.anchor?.anchorId,
    ordinal: entry.anchor?.ordinal,
    receivedAfterAnchorMs:
      Number.isFinite(entry.receivedAtMs) && Number.isFinite(entry.anchor?.readyAtMs)
        ? entry.receivedAtMs - entry.anchor.readyAtMs
        : null,
    completedAfterAnchorMs: entry.completedAfterAnchorMs ?? null,
    path: entry.value?.path,
    revision: entry.value?.revision,
    rowCount: entry.verification?.rowCount,
  })),
  workbook: snapshot?.capability?.session?.workbook?.workbooks?.[0] || null,
  decisionAnchors: snapshot?.capability?.decisionAnchors || null,
  communications: [...communications.values()].map((entry) => ({
    kind: entry.kind,
    text: entry.text,
    verifiedResult: entry.verifiedResult || null,
  })),
  envelopeCount: envelopes.length,
};
writeFileSync(evidencePath, `${JSON.stringify({ summary, snapshot, envelopes }, null, 2)}\n`, {
  flag: "wx",
});
log("evidence_written", { path: evidencePath.replace(REPO_ROOT, "").replace(/\\/g, "/") });
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
