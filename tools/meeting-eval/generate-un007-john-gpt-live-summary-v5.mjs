/* global Buffer, clearTimeout, fetch, process, setTimeout */

import { createHash } from "node:crypto";
import { open, mkdir, readFile, writeFile } from "node:fs/promises";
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
  "un007-john-gpt-live-summary-v5.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-gpt-live-summary-v5",
);
export const OPENAI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "openai_api_key", "api_key.txt");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const LIVE_ENDPOINT = "wss://api.openai.com/v1/live/sessions";
export const LIVE_MODEL = "gpt-live-1";
export const QA_MODEL = "gemini-3.8-flash";
export const AUDIO_NAME = "john-gpt-live-summary-v5.wav";
const READY_TIMEOUT_MS = 15000;
const OUTPUT_TIMEOUT_MS = 20000;
const OUTPUT_QUIET_MS = 2500;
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

export function parseV5Fixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-gpt-live-summary-v5") fail("Fixture id is incorrect");
  if (fixture.evidenceClass !== "hybrid_real_human_meeting_plus_gpt_live_request_fixture") {
    fail("V5 must disclose its hybrid GPT-Live evidence class");
  }
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent teammate alias");
  }
  const source = fixture.realHumanSource;
  if (
    source?.corpus !== "AMI Meeting Corpus" ||
    source?.meeting !== "ES2004a" ||
    source?.license !== "CC BY 4.0" ||
    source?.sourceIntervalSeconds?.start !== 845 ||
    source?.sourceIntervalSeconds?.end !== 905 ||
    source?.unchangedInDerivative !== true ||
    source?.audio?.sha256 !== "2eb68ace7e4646744c354f71058d803f12d84d3cbc0a4033d898e0e55aa7eaed" ||
    source?.audio?.durationMs !== 60000 ||
    source?.audio?.sampleRate !== 16000
  ) {
    fail("V5 AMI source binding is invalid");
  }
  for (const name of ["audio", "manifest", "reference", "turns", "speakers"]) {
    if (!/^[a-f0-9]{64}$/.test(source[name]?.sha256 || "")) {
      fail(`V5 source ${name} SHA-256 is invalid`);
    }
  }
  const live = fixture.gptLiveGeneration;
  if (
    live?.provider !== "openai" ||
    live?.model !== LIVE_MODEL ||
    live?.endpoint !== LIVE_ENDPOINT ||
    live?.delegation !== "client" ||
    live?.voice !== "marin" ||
    live?.audio?.inputSampleRate !== 24000 ||
    live?.audio?.outputSampleRate !== 24000 ||
    live?.audio?.channels !== 1 ||
    live?.audio?.bitsPerSample !== 16 ||
    live?.audio?.frameDurationMs !== 100 ||
    live?.audio?.realTimePacing !== true ||
    live?.audio?.postBodySilenceMs !== 800
  ) {
    fail("V5 GPT-Live session contract is invalid");
  }
  if (
    typeof live.instructions !== "string" ||
    !live.instructions.includes("Stay completely silent") ||
    !live.instructions.includes("John") ||
    typeof live.endInstruction !== "string" ||
    !live.endInstruction.includes("meeting body has ended")
  ) {
    fail("V5 requires bounded silence and end-signal instructions");
  }
  if (
    live.appendGapMs !== 650 ||
    live.tailMs !== 400 ||
    live.targetDurationMs?.minimum !== 65000 ||
    live.targetDurationMs?.maximum !== 72000
  ) {
    fail("V5 derivative timing contract is invalid");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false
  ) {
    fail("Application must own ids and finalization");
  }
  if (
    fixture.expected?.calls?.length !== 1 ||
    fixture.expected.calls[0]?.name !== "create_meeting_summary" ||
    fixture.expected.calls[0]?.applicationRequestId !== "un007-john-gpt-live-v5-summary"
  ) {
    fail("V5 must expect exactly one application-owned summary call");
  }
  return fixture;
}

export function buildLiveStart(fixture) {
  return {
    type: "session.start",
    event_id: "un007_v5_session_start",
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

export function buildEndInstruction(fixture) {
  return {
    type: "session.instructions.append",
    event_id: "un007_v5_meeting_body_ended",
    delegation_id: null,
    content: fixture.gptLiveGeneration.endInstruction,
  };
}

function pcmBytes(samples) {
  const bytes = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index++) {
    bytes.writeInt16LE(samples[index], index * 2);
  }
  return bytes;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, ms)));
}

async function waitUntil(targetMs, now = performance.now.bind(performance)) {
  while (true) {
    const remaining = targetMs - now();
    if (remaining <= 0) return;
    await delay(Math.min(remaining, 50));
  }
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

function socketPayload(data) {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data);
}

function joinTranscriptDeltas(deltas) {
  return deltas.join("").replace(/\s+/g, " ").trim();
}

export function validateLiveRequestOutput({ transcript, firstOutputAtMs, bodyCompletedAtMs }) {
  const text = String(transcript || "")
    .replace(/\s+/g, " ")
    .trim();
  const issues = [];
  if (!Number.isFinite(firstOutputAtMs) || firstOutputAtMs < bodyCompletedAtMs) {
    issues.push("spoke_before_meeting_body_ended");
  }
  const words = text.match(/[A-Za-z0-9'-]+/g) || [];
  if (words.length < 8 || words.length > 32) issues.push("request_not_concise");
  if ((text.match(/\bJohn\b/gi) || []).length !== 1) issues.push("john_missing_or_repeated");
  if (!/\b(?:menu|menus)\b/i.test(text)) issues.push("simple_menu_topic_missing");
  if (!/\blarge[- ]print\b/i.test(text)) issues.push("large_print_topic_missing");
  if (!/\b(?:capture|note|summari[sz]e|recap)\b/i.test(text)) issues.push("request_verb_missing");
  if ((text.match(/\?/g) || []).length !== 1) issues.push("not_exactly_one_question");
  if (/\b(?:we decided|we agreed|the answer is|in summary|the group landed on)\b/i.test(text)) {
    issues.push("added_summary_or_answer");
  }
  if ((text.match(/[.!?]+/g) || []).length > 2) issues.push("more_than_one_concise_request");
  return { accepted: issues.length === 0, transcript: text, wordCount: words.length, issues };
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

export async function runSingleGptLiveSession({
  fixture,
  sourceSamples,
  apiKey,
  rawEventsPath,
  WebSocketClass = WebSocket,
  now = performance.now.bind(performance),
} = {}) {
  const inputSamples = resamplePcm16(sourceSamples, 16000, 24000);
  const inputBytes = pcmBytes(inputSamples);
  const frameBytes =
    Math.round((24000 * fixture.gptLiveGeneration.audio.frameDurationMs) / 1000) * 2;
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
  let sessionId = null;
  let usage = null;
  let protocolClosed = false;
  let physicalCloseObserved = false;
  let inputStartedAt = null;
  let bodyCompletedAt = null;
  let firstOutputAt = null;
  let lastOutputAt = null;
  let incomingChain = Promise.resolve();
  let rawOrdinal = 0;
  const socket = new WebSocketClass(LIVE_ENDPOINT, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  function send(event) {
    if (socket.readyState !== 1) fail("GPT-Live socket is not open");
    socket.send(JSON.stringify(event));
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
    const safe = sanitizeRawProviderResponse(event, [apiKey]);
    await rawHandle.write(
      `${JSON.stringify({ ordinal: ++rawOrdinal, receivedAtMs, event: safe })}\n`,
      null,
      "utf8",
    );
    eventTypes[event.type] = (eventTypes[event.type] || 0) + 1;
    if (event.type === "session.started") {
      sessionId = event.session?.id || null;
      readyResolve({ sessionId });
    } else if (event.type === "session.output_audio.delta") {
      const bytes = Buffer.from(event.delta || "", "base64");
      if (bytes.length % 2) errors.push("odd_output_pcm_byte_count");
      if (bytes.length) outputChunks.push(bytes);
      firstOutputAt ??= receivedAtMs;
      lastOutputAt = receivedAtMs;
    } else if (event.type === "session.output_transcript.delta") {
      if (typeof event.delta === "string") transcriptDeltas.push(event.delta);
      firstOutputAt ??= receivedAtMs;
      lastOutputAt = receivedAtMs;
    } else if (event.type === "session.usage.updated") {
      usage = event.usage || usage;
    } else if (event.type === "session.closed") {
      protocolClosed = true;
      usage = event.usage || usage;
      closedResolve({ usage });
    } else if (event.type === "error") {
      errors.push(safeError(event.error?.message || event.error || "provider_error", [apiKey]));
      readyReject(new Error(errors.at(-1)));
    }
  }

  socket.on("message", (message) => {
    incomingChain = incomingChain.then(() => persistThenProcess(message));
  });
  socket.on("error", (error) => {
    const message = safeError(error, [apiKey]);
    errors.push(message);
    readyReject(new Error(message));
  });
  socket.on("close", () => {
    physicalCloseObserved = true;
    if (!protocolClosed) closedResolve({ usage: null });
  });
  socket.on("open", () => send(buildLiveStart(fixture)));

  try {
    await withTimeout(ready, READY_TIMEOUT_MS, "GPT-Live session readiness timed out");
    inputStartedAt = now();
    let maximumPacingLatenessMs = 0;
    let sentChunkCount = 0;
    for (let offset = 0; offset < inputBytes.length; offset += frameBytes) {
      const target = inputStartedAt + (offset / 2 / 24000) * 1000;
      await waitUntil(target, now);
      maximumPacingLatenessMs = Math.max(maximumPacingLatenessMs, now() - target);
      const chunk = inputBytes.subarray(offset, Math.min(inputBytes.length, offset + frameBytes));
      send({ type: "session.input_audio.append", audio: chunk.toString("base64") });
      sentChunkCount++;
    }
    bodyCompletedAt = now();
    send(buildEndInstruction(fixture));
    const silenceBytes = Buffer.alloc(
      Math.round((24000 * fixture.gptLiveGeneration.audio.postBodySilenceMs) / 1000) * 2,
    );
    for (let offset = 0; offset < silenceBytes.length; offset += frameBytes) {
      const target = bodyCompletedAt + (offset / 2 / 24000) * 1000;
      await waitUntil(target, now);
      send({
        type: "session.input_audio.append",
        audio: silenceBytes
          .subarray(offset, Math.min(silenceBytes.length, offset + frameBytes))
          .toString("base64"),
      });
    }
    const outputDeadline = now() + OUTPUT_TIMEOUT_MS;
    while (now() < outputDeadline) {
      await delay(100);
      if (lastOutputAt !== null && now() - lastOutputAt >= OUTPUT_QUIET_MS) break;
    }
    await incomingChain;
    send({ type: "session.close", event_id: "un007_v5_session_close" });
    await withTimeout(closed, CLOSE_TIMEOUT_MS, "GPT-Live session close timed out").catch(
      (error) => {
        errors.push(error.message);
      },
    );
    await incomingChain;
    if (socket.readyState === 1) socket.close();
    await delay(100);
    if (socket.readyState !== 3) socket.terminate?.();
    return {
      sessionId,
      input: {
        sourceSampleRate: 16000,
        sentSampleRate: 24000,
        sentPcmSha256: sha256(inputBytes),
        sentPcmByteLength: inputBytes.length,
        sentChunkCount,
        inputStartedAt,
        bodyCompletedAt,
        bodyDurationMs: bodyCompletedAt - inputStartedAt,
        maximumPacingLatenessMs,
      },
      output: {
        transcript: joinTranscriptDeltas(transcriptDeltas),
        audioBytes: Buffer.concat(outputChunks),
        firstOutputAt,
        lastOutputAt,
        firstOutputAfterInputStartMs:
          firstOutputAt === null ? null : firstOutputAt - inputStartedAt,
        bodyCompletedAfterInputStartMs: bodyCompletedAt - inputStartedAt,
      },
      usage,
      eventTypes,
      errors,
      cleanup: { protocolClosed, physicalCloseObserved },
    };
  } finally {
    if (socket.readyState === 1 && !protocolClosed) {
      try {
        send({ type: "session.close", event_id: "un007_v5_finally_close" });
      } catch {
        // The deterministic result records finalization failure.
      }
      await delay(100);
    }
    if (socket.readyState !== 3) socket.terminate?.();
    await incomingChain.catch(() => {});
    await rawHandle.close();
  }
}

function levelMatchRequest(sourceSamples, requestSamples) {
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
  const requestRms = activeRms(requestSamples);
  if (!sourceRms || !requestRms) fail("Cannot level-match silent audio");
  const gain = Math.max(0.4, Math.min(1.5, (sourceRms * 0.88) / requestRms));
  const output = new Int16Array(requestSamples.length);
  const fadeSamples = 320;
  for (let index = 0; index < output.length; index++) {
    const fadeIn = Math.min(1, index / fadeSamples);
    const fadeOut = Math.min(1, (output.length - 1 - index) / fadeSamples);
    output[index] = Math.round(
      Math.max(-32768, Math.min(32767, requestSamples[index] * gain * fadeIn * fadeOut)),
    );
  }
  return { samples: output, gain };
}

export function appendAcceptedRequest({ sourceSamples, requestSamples, gapMs, tailMs }) {
  const sampleRate = 16000;
  const gapSamples = Math.round((gapMs * sampleRate) / 1000);
  const tailSamples = Math.round((tailMs * sampleRate) / 1000);
  const requestStartSample = sourceSamples.length + gapSamples;
  const output = new Int16Array(
    sourceSamples.length + gapSamples + requestSamples.length + tailSamples,
  );
  output.set(sourceSamples);
  output.set(requestSamples, requestStartSample);
  return {
    samples: output,
    requestStartMs: (requestStartSample * 1000) / sampleRate,
    durationMs: (output.length * 1000) / sampleRate,
  };
}

export async function generateV5({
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
  const fixture = parseV5Fixture(fixtureBytes.toString("utf8"));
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
  let live;
  try {
    live = await runSingleGptLiveSession({
      fixture,
      sourceSamples: sourceWav.samples,
      apiKey: openaiKey,
      rawEventsPath,
      WebSocketClass,
    });
  } catch (error) {
    const rawBytes = await readFile(rawEventsPath).catch(() => Buffer.alloc(0));
    await writeExclusive(
      join(outputRoot, "gpt-live-result.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "gpt_live_session_failed_no_retry",
        at: nowDate().toISOString(),
        sessionCount: 1,
        qaCallCount: 0,
        rawEvents: rawBytes.length
          ? {
              path: projectPath(rawEventsPath),
              byteLength: rawBytes.length,
              sha256: sha256(rawBytes),
            }
          : null,
        error: safeError(error, [openaiKey, geminiKey]),
      }),
    );
    throw error;
  }
  const rawEventBytes = await readFile(rawEventsPath);
  const semantic = validateLiveRequestOutput({
    transcript: live.output.transcript,
    firstOutputAtMs: live.output.firstOutputAt,
    bodyCompletedAtMs: live.input.bodyCompletedAt,
  });
  const liveOutputAudio = live.output.audioBytes;
  const outputArtifact = liveOutputAudio.length
    ? await writeExclusive(
        join(outputRoot, "gpt-live-output.wav"),
        encodePcm16MonoWav(
          24000,
          new Int16Array(
            liveOutputAudio.buffer.slice(
              liveOutputAudio.byteOffset,
              liveOutputAudio.byteOffset + liveOutputAudio.byteLength,
            ),
          ),
        ),
      )
    : null;
  const liveRecord = {
    schemaVersion: 1,
    kind: "un007_v5_gpt_live_request_generation",
    createdAt: nowDate().toISOString(),
    status:
      semantic.accepted &&
      liveOutputAudio.length &&
      live.cleanup.protocolClosed &&
      live.cleanup.physicalCloseObserved &&
      !live.errors.length
        ? "accepted_for_hybrid_append"
        : "rejected_no_retry",
    sessionCount: 1,
    retries: 0,
    model: LIVE_MODEL,
    endpoint: LIVE_ENDPOINT,
    promptSha256: sha256(Buffer.from(fixture.gptLiveGeneration.instructions, "utf8")),
    endInstructionSha256: sha256(Buffer.from(fixture.gptLiveGeneration.endInstruction, "utf8")),
    sourceAudioSha256: fixture.realHumanSource.audio.sha256,
    input: live.input,
    output: {
      transcript: live.output.transcript,
      semantic,
      audioPcmByteLength: liveOutputAudio.length,
      audioPcmSha256: sha256(liveOutputAudio),
      firstOutputAfterInputStartMs: live.output.firstOutputAfterInputStartMs,
      bodyCompletedAfterInputStartMs: live.output.bodyCompletedAfterInputStartMs,
      artifact: outputArtifact,
    },
    usage: live.usage,
    eventTypes: live.eventTypes,
    errors: live.errors,
    cleanup: live.cleanup,
    rawEvents: {
      path: projectPath(rawEventsPath),
      byteLength: rawEventBytes.length,
      sha256: sha256(rawEventBytes),
      persistedBeforeParsing: true,
    },
  };
  const liveRecordBytes = jsonBytes(liveRecord);
  if (liveRecordBytes.includes(Buffer.from(openaiKey))) fail("GPT-Live record contains credential");
  const liveRecordArtifact = await writeExclusive(
    join(outputRoot, "gpt-live-result.json"),
    liveRecordBytes,
  );
  if (liveRecord.status !== "accepted_for_hybrid_append") {
    return { status: "gpt_live_output_rejected", liveRecord, liveRecordArtifact };
  }

  const outputSamples24 = new Int16Array(
    liveOutputAudio.buffer.slice(
      liveOutputAudio.byteOffset,
      liveOutputAudio.byteOffset + liveOutputAudio.byteLength,
    ),
  );
  const outputSamples16 = resamplePcm16(outputSamples24, 24000, 16000);
  const levelled = levelMatchRequest(sourceWav.samples, outputSamples16);
  const appended = appendAcceptedRequest({
    sourceSamples: sourceWav.samples,
    requestSamples: levelled.samples,
    gapMs: fixture.gptLiveGeneration.appendGapMs,
    tailMs: fixture.gptLiveGeneration.tailMs,
  });
  const derivativeBytes = encodePcm16MonoWav(16000, appended.samples);
  const derivativeWav = parseProviderWav(derivativeBytes);
  const audioArtifact = await writeExclusive(join(outputRoot, AUDIO_NAME), derivativeBytes);
  const prefixExact = derivativeWav.samples
    .slice(0, sourceWav.samples.length)
    .every((sample, index) => sample === sourceWav.samples[index]);
  if (!prefixExact) fail("AMI PCM prefix changed in V5 derivative");
  let rawQaArtifact = null;
  let qa;
  try {
    qa = await evaluateHybridQaOnce({
      audioBytes: derivativeBytes,
      requestStartMs: appended.requestStartMs,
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
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "listening-qa-result.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "qa_semantic_validation_failed_no_retry",
        audio: audioArtifact,
        callCount: 1,
        rawResponse: rawQaArtifact,
        error: safeError(error, [geminiKey]),
      }),
    );
    throw error;
  }
  const inWindow = derivativeWav.durationMs >= 65000 && derivativeWav.durationMs <= 72000;
  const accepted = inWindow && qa.assessment.accepted;
  const qaRecord = {
    schemaVersion: 1,
    kind: "un007_v5_hybrid_audio_listening_qa",
    status: accepted ? "perceptual_listening_accepted" : "audio_rejected",
    createdAt: nowDate().toISOString(),
    callCount: 1,
    retries: 0,
    inputAudioSha256: audioArtifact.sha256,
    rawResponse: rawQaArtifact,
    assessment: qa.assessment,
    finishReason: qa.finishReason,
    usageMetadata: qa.usageMetadata,
  };
  const qaRecordArtifact = await writeExclusive(
    join(outputRoot, "listening-qa-result.json"),
    jsonBytes(qaRecord),
  );
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_gpt_live_summary_v5",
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
      transcript: live.output.transcript,
      usage: live.usage,
      outputAudio: outputArtifact,
      sessionCount: 1,
      retries: 0,
      cleanup: live.cleanup,
    },
    derivative: {
      ...audioArtifact,
      durationMs: derivativeWav.durationMs,
      sampleRate: derivativeWav.sampleRate,
      channels: derivativeWav.channels,
      bitsPerSample: derivativeWav.bitsPerSample,
      requestStartMs: appended.requestStartMs,
      durationInTargetWindow: inWindow,
      levelGain: levelled.gain,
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
  const serializedManifest = jsonBytes(manifest);
  if (
    serializedManifest.includes(Buffer.from(openaiKey)) ||
    serializedManifest.includes(Buffer.from(geminiKey))
  ) {
    fail("V5 manifest contains a credential");
  }
  const manifestArtifact = await writeExclusive(
    join(outputRoot, "manifest.json"),
    serializedManifest,
  );
  return { status: manifest.status, manifest, manifestArtifact };
}

async function main() {
  if (process.argv.length !== 2) fail("This one-shot V5 generator accepts no arguments");
  const result = await generateV5();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.manifest?.overallAcceptedForComparisonInput !== true) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ status: "v5_failed_no_retry", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
