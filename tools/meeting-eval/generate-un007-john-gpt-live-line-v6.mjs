/* global Buffer, clearTimeout, fetch, process, setTimeout */

import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import {
  encodePcm16MonoWav,
  normalizeApiKey,
  parseProviderWav,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";
import {
  evaluateHybridQaOnce,
  sanitizeRawProviderResponse,
} from "./generate-un007-john-hybrid-summary-v4.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-gpt-live-line-v6.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-gpt-live-line-v6",
);
export const OPENAI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "openai_api_key", "api_key.txt");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const LIVE_ENDPOINT = "wss://api.openai.com/v1/live/sessions";
export const LIVE_MODEL = "gpt-live-1";
export const AUDIO_NAME = "john-gpt-live-line-v6.wav";
const READY_TIMEOUT_MS = 15000;
const CLOSE_TIMEOUT_MS = 15000;

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function sha256(value) {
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

export function parseV6Fixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-gpt-live-line-v6") fail("Fixture id is incorrect");
  if (
    fixture.evidenceClass !== "hybrid_real_human_meeting_plus_gpt_live_contextual_request_fixture"
  ) {
    fail("V6 hybrid evidence class is invalid");
  }
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent teammate alias");
  }
  const source = fixture.realHumanSource;
  if (
    source?.corpus !== "AMI Meeting Corpus" ||
    source?.meeting !== "ES2004a" ||
    source?.license !== "CC BY 4.0" ||
    source?.unchangedInDerivative !== true ||
    source?.audio?.sha256 !== "2eb68ace7e4646744c354f71058d803f12d84d3cbc0a4033d898e0e55aa7eaed" ||
    source?.audio?.durationMs !== 60000 ||
    source?.audio?.sampleRate !== 16000
  ) {
    fail("V6 AMI source binding is invalid");
  }
  for (const name of ["audio", "manifest", "reference", "turns", "speakers"]) {
    if (!/^[a-f0-9]{64}$/.test(source[name]?.sha256 || "")) {
      fail(`V6 source ${name} SHA-256 is invalid`);
    }
  }
  const live = fixture.gptLiveGeneration;
  if (
    live?.provider !== "openai" ||
    live?.model !== LIVE_MODEL ||
    live?.endpoint !== LIVE_ENDPOINT ||
    live?.delegation !== "client" ||
    live?.voice !== "marin" ||
    live?.inputAudio !== false ||
    live?.outputSampleRate !== 24000 ||
    live?.turnLimitMs !== 12000 ||
    live?.appendGapMs !== 650 ||
    live?.tailMs !== 400 ||
    live?.targetDurationMs?.minimum !== 65000 ||
    live?.targetDurationMs?.maximum !== 72000
  ) {
    fail("V6 GPT-Live one-turn contract is invalid");
  }
  if (
    typeof live.instructions !== "string" ||
    !live.instructions.includes("John") ||
    !live.instructions.includes("menu") ||
    !live.instructions.includes("large-print") ||
    !live.instructions.includes("exactly one casual") ||
    live.instructions.length > 1200
  ) {
    fail("V6 contextual conversation prompt is invalid");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false ||
    fixture.expected?.calls?.length !== 1 ||
    fixture.expected.calls[0]?.name !== "create_meeting_summary"
  ) {
    fail("V6 application-owned summary contract is invalid");
  }
  return fixture;
}

export function buildLiveStart(fixture) {
  return {
    type: "session.start",
    event_id: "un007_v6_session_start",
    session: {
      model: LIVE_MODEL,
      instructions: fixture.gptLiveGeneration.instructions,
      audio: {
        format: { type: "audio/pcm", rate: 24000 },
        output: { voice: fixture.gptLiveGeneration.voice },
      },
      delegation: { type: "client" },
    },
  };
}

function socketPayload(data) {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data);
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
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

async function verifyBoundFile(record) {
  const bytes = await readFile(resolve(PROJECT_ROOT, record.path));
  if (bytes.length !== record.byteLength || sha256(bytes) !== record.sha256) {
    fail(`Source binding failed for ${record.path}`);
  }
  return bytes;
}

export function validateGeneratedQuestion(transcript) {
  const text = String(transcript || "")
    .replace(/\s+/g, " ")
    .trim();
  const words = text.match(/[A-Za-z0-9'-]+/g) || [];
  const issues = [];
  if (words.length < 8 || words.length > 34) issues.push("question_not_concise");
  if ((text.match(/\bJohn\b/gi) || []).length !== 1) issues.push("john_missing_or_repeated");
  if (!/\bmenus?\b/i.test(text)) issues.push("menu_topic_missing");
  if (!/\blarge[- ]print\b/i.test(text)) issues.push("large_print_topic_missing");
  if (!/\b(?:capture|note|jot|summari[sz]e|recap)\b/i.test(text))
    issues.push("request_verb_missing");
  if ((text.match(/\?/g) || []).length !== 1) issues.push("not_exactly_one_question");
  if (/\b(?:we decided|we agreed|the answer is|in summary|here's the summary)\b/i.test(text)) {
    issues.push("added_answer_or_summary");
  }
  if ((text.match(/[.!?]+/g) || []).length > 2) issues.push("extra_spoken_content");
  if (/\b(?:OpenAI|GPT|UsefulNote|benchmark|test|provider|model)\b/i.test(text)) {
    issues.push("implementation_language_spoken");
  }
  return { accepted: issues.length === 0, transcript: text, wordCount: words.length, issues };
}

export async function runSingleLiveTurn({
  fixture,
  apiKey,
  rawEventsPath,
  WebSocketClass = WebSocket,
  now = performance.now.bind(performance),
} = {}) {
  const rawHandle = await open(rawEventsPath, "wx");
  const outputChunks = [];
  const transcriptDeltas = [];
  const errors = [];
  const eventTypes = {};
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolvePromise, reject) => {
    readyResolve = resolvePromise;
    readyReject = reject;
  });
  let closedResolve;
  const closed = new Promise((resolvePromise) => {
    closedResolve = resolvePromise;
  });
  let physicalCloseResolve;
  const physicalClose = new Promise((resolvePromise) => {
    physicalCloseResolve = resolvePromise;
  });
  let sessionId = null;
  let usage = null;
  let startedAt = null;
  let questionDetectedAt = null;
  let closeSentAt = null;
  let protocolClosed = false;
  let physicalCloseObserved = false;
  let incomingChain = Promise.resolve();
  let ordinal = 0;
  let closeSent = false;
  const socket = new WebSocketClass(LIVE_ENDPOINT, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  function send(event) {
    if (socket.readyState !== 1) fail("GPT-Live socket is not open");
    socket.send(JSON.stringify(event));
  }

  function closeSession() {
    if (closeSent || socket.readyState !== 1) return;
    closeSent = true;
    closeSentAt = now();
    send({ type: "session.close", event_id: "un007_v6_session_close" });
  }

  async function persistThenProcess(message) {
    let event;
    try {
      event = JSON.parse(socketPayload(message));
    } catch {
      errors.push("invalid_json_event");
      return;
    }
    const receivedAtMs = now();
    await rawHandle.write(
      `${JSON.stringify({
        ordinal: ++ordinal,
        receivedAtMs,
        event: sanitizeRawProviderResponse(event, [apiKey]),
      })}\n`,
      null,
      "utf8",
    );
    eventTypes[event.type] = (eventTypes[event.type] || 0) + 1;
    if (event.type === "session.started") {
      sessionId = event.session?.id || null;
      startedAt = receivedAtMs;
      readyResolve({ sessionId });
    } else if (event.type === "session.output_audio.delta") {
      const bytes = Buffer.from(event.delta || "", "base64");
      if (bytes.length % 2) errors.push("odd_output_pcm_byte_count");
      if (bytes.length) outputChunks.push(bytes);
    } else if (event.type === "session.output_transcript.delta") {
      if (typeof event.delta === "string") transcriptDeltas.push(event.delta);
      const transcript = transcriptDeltas.join("");
      if (!closeSent && transcript.includes("?")) {
        questionDetectedAt = receivedAtMs;
        closeSession();
      }
    } else if (event.type === "session.usage.updated") {
      usage = event.usage || usage;
    } else if (event.type === "session.closed") {
      protocolClosed = true;
      usage = event.usage || usage;
      closedResolve({ usage });
    } else if (event.type === "error") {
      const messageText = safeError(event.error?.message || event.error || "provider_error", [
        apiKey,
      ]);
      errors.push(messageText);
      readyReject(new Error(messageText));
    }
  }

  socket.on("message", (message) => {
    incomingChain = incomingChain.then(() => persistThenProcess(message));
  });
  socket.on("open", () => send(buildLiveStart(fixture)));
  socket.on("error", (error) => {
    const message = safeError(error, [apiKey]);
    errors.push(message);
    readyReject(new Error(message));
  });
  socket.on("close", () => {
    physicalCloseObserved = true;
    physicalCloseResolve();
    if (!protocolClosed) closedResolve({ usage: null });
  });

  try {
    await withTimeout(ready, READY_TIMEOUT_MS, "GPT-Live readiness timed out");
    await Promise.race([
      closed,
      delay(fixture.gptLiveGeneration.turnLimitMs).then(() => closeSession()),
    ]);
    if (!protocolClosed) {
      closeSession();
      await withTimeout(closed, CLOSE_TIMEOUT_MS, "GPT-Live close timed out").catch((error) => {
        errors.push(error.message);
      });
    }
    await incomingChain;
    if (socket.readyState === 1) socket.close();
    await withTimeout(physicalClose, 2000, "GPT-Live physical close timed out").catch((error) => {
      errors.push(error.message);
      socket.terminate?.();
    });
    await incomingChain;
    return {
      sessionId,
      transcript: transcriptDeltas.join("").replace(/\s+/g, " ").trim(),
      outputAudio: Buffer.concat(outputChunks),
      timing: {
        startedAt,
        questionDetectedAt,
        questionLatencyMs:
          questionDetectedAt === null || startedAt === null ? null : questionDetectedAt - startedAt,
        closeSentAt,
        closeLatencyMs: closeSentAt === null || startedAt === null ? null : closeSentAt - startedAt,
      },
      usage,
      eventTypes,
      errors,
      cleanup: { protocolClosed, physicalCloseObserved },
    };
  } finally {
    if (socket.readyState === 1 && !closeSent) {
      try {
        closeSession();
      } catch {
        // The result records finalization failure.
      }
    }
    if (socket.readyState !== 3) socket.terminate?.();
    await incomingChain.catch(() => {});
    await rawHandle.close();
  }
}

function pcm24ToSamples(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length % 2) {
    fail("GPT-Live output must be non-empty PCM16");
  }
  const samples = new Int16Array(bytes.length / 2);
  for (let index = 0; index < samples.length; index++)
    samples[index] = bytes.readInt16LE(index * 2);
  return samples;
}

export function processRemoteLine(sourceSamples, outputSamples24) {
  const resampled = resamplePcm16(outputSamples24, 24000, 16000);
  function activeRms(samples) {
    let total = 0;
    let count = 0;
    for (const sample of samples) {
      if (Math.abs(sample) < 180) continue;
      total += sample * sample;
      count++;
    }
    return count ? Math.sqrt(total / count) : 0;
  }
  const sourceRms = activeRms(sourceSamples);
  const outputRms = activeRms(resampled);
  if (!sourceRms || !outputRms) fail("Cannot level-match silent audio");
  const gain = Math.max(0.5, Math.min(1.35, (sourceRms * 0.9) / outputRms));
  const shaped = new Int16Array(resampled.length);
  const fadeSamples = 160;
  let previous = 0;
  for (let index = 0; index < shaped.length; index++) {
    const gentlyBandlimited = resampled[index] * 0.94 + previous * 0.06;
    previous = gentlyBandlimited;
    const fadeIn = Math.min(1, index / fadeSamples);
    const fadeOut = Math.min(1, (shaped.length - 1 - index) / fadeSamples);
    shaped[index] = Math.round(
      Math.max(-32768, Math.min(32767, gentlyBandlimited * gain * fadeIn * fadeOut)),
    );
  }
  return {
    samples: shaped,
    gain,
    filter: "single-pole-six-percent-low-pass-plus-10ms-fades",
  };
}

export function appendLine({ sourceSamples, lineSamples, gapMs, tailMs }) {
  const gapSamples = Math.round((gapMs * 16000) / 1000);
  const tailSamples = Math.round((tailMs * 16000) / 1000);
  const lineStartSample = sourceSamples.length + gapSamples;
  const samples = new Int16Array(
    sourceSamples.length + gapSamples + lineSamples.length + tailSamples,
  );
  samples.set(sourceSamples);
  samples.set(lineSamples, lineStartSample);
  return {
    samples,
    lineStartMs: (lineStartSample * 1000) / 16000,
    durationMs: (samples.length * 1000) / 16000,
  };
}

export async function generateV6({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  openaiKeyPath = OPENAI_KEY_PATH,
  geminiKeyPath = GEMINI_KEY_PATH,
  WebSocketClass = WebSocket,
  fetchImpl = fetch,
  nowDate = () => new Date(),
} = {}) {
  const [fixtureBytes, openaiKeyBytes, geminiKeyBytes] = await Promise.all([
    readFile(fixturePath),
    readFile(openaiKeyPath),
    readFile(geminiKeyPath),
  ]);
  const fixture = parseV6Fixture(fixtureBytes.toString("utf8"));
  const openaiKey = normalizeApiKey(openaiKeyBytes);
  const geminiKey = geminiKeyBytes.toString("utf8").trim();
  if (!geminiKey) fail("Gemini API key is empty");
  const [sourceBytes, manifestBytes, referenceBytes, turnsBytes, speakersBytes] = await Promise.all(
    [
      verifyBoundFile(fixture.realHumanSource.audio),
      verifyBoundFile(fixture.realHumanSource.manifest),
      verifyBoundFile(fixture.realHumanSource.reference),
      verifyBoundFile(fixture.realHumanSource.turns),
      verifyBoundFile(fixture.realHumanSource.speakers),
    ],
  );
  const sourceWav = parseProviderWav(sourceBytes);
  await mkdir(outputRoot);
  const rawEventsPath = join(outputRoot, "gpt-live-events.jsonl");
  const live = await runSingleLiveTurn({
    fixture,
    apiKey: openaiKey,
    rawEventsPath,
    WebSocketClass,
  });
  const rawEventBytes = await readFile(rawEventsPath);
  const semantic = validateGeneratedQuestion(live.transcript);
  const outputAudioArtifact = live.outputAudio.length
    ? await writeExclusive(
        join(outputRoot, "gpt-live-output.wav"),
        encodePcm16MonoWav(24000, pcm24ToSamples(live.outputAudio)),
      )
    : null;
  const liveAccepted =
    semantic.accepted &&
    Boolean(outputAudioArtifact) &&
    live.cleanup.protocolClosed &&
    live.cleanup.physicalCloseObserved &&
    !live.errors.length &&
    live.timing.questionLatencyMs <= fixture.gptLiveGeneration.turnLimitMs;
  const liveRecord = {
    schemaVersion: 1,
    kind: "un007_v6_gpt_live_contextual_request",
    status: liveAccepted ? "accepted_for_hybrid_append" : "rejected_no_retry",
    createdAt: nowDate().toISOString(),
    sessionCount: 1,
    retries: 0,
    model: LIVE_MODEL,
    promptSha256: sha256(Buffer.from(fixture.gptLiveGeneration.instructions, "utf8")),
    inputAudioSent: false,
    transcript: live.transcript,
    semantic,
    outputPcmSha256: sha256(live.outputAudio),
    outputPcmByteLength: live.outputAudio.length,
    outputAudio: outputAudioArtifact,
    timing: live.timing,
    usage: live.usage,
    eventTypes: live.eventTypes,
    errors: live.errors,
    cleanup: live.cleanup,
    rawEvents: {
      path: projectPath(rawEventsPath),
      sha256: sha256(rawEventBytes),
      byteLength: rawEventBytes.length,
      persistedBeforeParsing: true,
    },
  };
  const liveRecordBytes = jsonBytes(liveRecord);
  if (liveRecordBytes.includes(Buffer.from(openaiKey))) fail("V6 Live record contains credential");
  const liveRecordArtifact = await writeExclusive(
    join(outputRoot, "gpt-live-result.json"),
    liveRecordBytes,
  );
  if (!liveAccepted) {
    return { status: "gpt_live_output_rejected", liveRecord, liveRecordArtifact };
  }

  const processed = processRemoteLine(sourceWav.samples, pcm24ToSamples(live.outputAudio));
  const appended = appendLine({
    sourceSamples: sourceWav.samples,
    lineSamples: processed.samples,
    gapMs: fixture.gptLiveGeneration.appendGapMs,
    tailMs: fixture.gptLiveGeneration.tailMs,
  });
  const derivativeBytes = encodePcm16MonoWav(16000, appended.samples);
  const derivativeWav = parseProviderWav(derivativeBytes);
  const audioArtifact = await writeExclusive(join(outputRoot, AUDIO_NAME), derivativeBytes);
  const prefixExact = derivativeWav.samples
    .slice(0, sourceWav.samples.length)
    .every((sample, index) => sample === sourceWav.samples[index]);
  if (!prefixExact) fail("AMI PCM prefix changed in V6 derivative");
  let rawQaArtifact = null;
  const qa = await evaluateHybridQaOnce({
    audioBytes: derivativeBytes,
    requestStartMs: appended.lineStartMs,
    apiKey: geminiKey,
    fetchImpl,
    persistRawResponse: async (raw) => {
      rawQaArtifact = await writeExclusive(
        join(outputRoot, "listening-qa-raw.json"),
        jsonBytes({ schemaVersion: 1, response: raw }),
      );
      return rawQaArtifact;
    },
  });
  const inWindow = derivativeWav.durationMs >= 65000 && derivativeWav.durationMs <= 72000;
  const accepted = inWindow && qa.assessment.accepted;
  const qaRecord = {
    schemaVersion: 1,
    kind: "un007_v6_hybrid_audio_listening_qa",
    status: accepted ? "perceptual_listening_accepted" : "audio_rejected",
    createdAt: nowDate().toISOString(),
    callCount: 1,
    retries: 0,
    inputAudioSha256: audioArtifact.sha256,
    rawResponse: rawQaArtifact,
    assessment: qa.assessment,
    usageMetadata: qa.usageMetadata,
  };
  const qaRecordArtifact = await writeExclusive(
    join(outputRoot, "listening-qa-result.json"),
    jsonBytes(qaRecord),
  );
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_gpt_live_line_v6",
    status: accepted ? "perceptual_listening_accepted" : "audio_rejected_no_retry",
    generatedAt: nowDate().toISOString(),
    evidenceClass: fixture.evidenceClass,
    source: {
      corpus: fixture.realHumanSource.corpus,
      meeting: fixture.realHumanSource.meeting,
      license: fixture.realHumanSource.license,
      audio: fixture.realHumanSource.audio,
      manifestSha256: sha256(manifestBytes),
      referenceSha256: sha256(referenceBytes),
      turnsSha256: sha256(turnsBytes),
      speakersSha256: sha256(speakersBytes),
      derivativePcmPrefixExact: prefixExact,
    },
    gptLive: {
      result: liveRecordArtifact,
      transcript: live.transcript,
      timing: live.timing,
      usage: live.usage,
      cleanup: live.cleanup,
    },
    processing: {
      outputSampleRate: 16000,
      gain: processed.gain,
      filter: processed.filter,
      appendGapMs: fixture.gptLiveGeneration.appendGapMs,
      lineStartMs: appended.lineStartMs,
    },
    derivative: {
      ...audioArtifact,
      durationMs: derivativeWav.durationMs,
      sampleRate: derivativeWav.sampleRate,
      channels: derivativeWav.channels,
      bitsPerSample: derivativeWav.bitsPerSample,
      durationInTargetWindow: inWindow,
    },
    listeningQa: {
      result: qaRecordArtifact,
      rawResponse: rawQaArtifact,
      callCount: 1,
      retries: 0,
      scores: Object.fromEntries(
        Object.entries(qa.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      accepted: qa.assessment.accepted,
      thresholdPassed: qa.assessment.thresholdPassed,
      criticalFailures: qa.assessment.criticalFailures,
      verdictReason: qa.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
    providerComparisonRun: false,
  };
  const serialized = jsonBytes(manifest);
  if (serialized.includes(Buffer.from(openaiKey)) || serialized.includes(Buffer.from(geminiKey))) {
    fail("V6 manifest contains a credential");
  }
  const manifestArtifact = await writeExclusive(join(outputRoot, "manifest.json"), serialized);
  return { status: manifest.status, manifest, manifestArtifact };
}

async function main() {
  if (process.argv.length !== 2) fail("This one-shot V6 generator accepts no arguments");
  const result = await generateV6();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.manifest?.overallAcceptedForComparisonInput !== true) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ status: "v6_failed_no_retry", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
