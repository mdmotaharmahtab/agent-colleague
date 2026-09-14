/* global AbortSignal, Buffer, clearTimeout, fetch, process, setTimeout */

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
import { appendLine, processRemoteLine } from "./generate-un007-john-gpt-live-line-v6.mjs";
import {
  evaluateHybridQaOnce,
  sanitizeRawProviderResponse,
} from "./generate-un007-john-hybrid-summary-v4.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-gpt-live-triggered-v7.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-gpt-live-triggered-v7",
);
export const OPENAI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "openai_api_key", "api_key.txt");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const LIVE_ENDPOINT = "wss://api.openai.com/v1/live/sessions";
export const LIVE_MODEL = "gpt-live-1";
export const AUDIO_NAME = "john-gpt-live-triggered-v7.wav";
const READY_TIMEOUT_MS = 15000;
const CLOSE_TIMEOUT_MS = 15000;
const QA_TIMEOUT_MS = 5 * 60 * 1000;

export const V7_QA_SCORE_DIMENSIONS = Object.freeze([
  "sourceBodyRealism",
  "topicalContinuity",
  "appendedRequestNaturalness",
  "audibleCompletion",
  "remoteMicrophoneTransitionPlausibility",
  "absenceOfTestShapedWording",
  "overallRealism",
]);

const V7_QA_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        V7_QA_SCORE_DIMENSIONS.map((dimension) => [
          dimension,
          {
            type: "object",
            properties: { score: { type: "number" }, description: { type: "string" } },
            required: ["score", "description"],
          },
        ]),
      ),
      required: [...V7_QA_SCORE_DIMENSIONS],
    },
    boundaryAssessment: {
      type: "object",
      properties: {
        perceivedAsDifferentRemoteParticipant: { type: "boolean" },
        microphoneChangeFeelsPlausible: { type: "boolean" },
        appendedUtteranceAudiblyComplete: { type: "boolean" },
        description: { type: "string" },
      },
      required: [
        "perceivedAsDifferentRemoteParticipant",
        "microphoneChangeFeelsPlausible",
        "appendedUtteranceAudiblyComplete",
        "description",
      ],
    },
    timestampedExamples: {
      type: "array",
      items: {
        type: "object",
        properties: {
          timestampMs: { type: "integer" },
          observation: { type: "string" },
        },
        required: ["timestampMs", "observation"],
      },
    },
    criticalFailures: { type: "array", items: { type: "string" } },
    acceptableAsRealOfficeMeeting: { type: "boolean" },
    verdictReason: { type: "string" },
  },
  required: [
    "scores",
    "boundaryAssessment",
    "timestampedExamples",
    "criticalFailures",
    "acceptableAsRealOfficeMeeting",
    "verdictReason",
  ],
});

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

export function parseV7Fixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-gpt-live-triggered-v7") fail("Fixture id is incorrect");
  if (
    fixture.evidenceClass !== "hybrid_real_human_meeting_plus_triggered_gpt_live_request_fixture"
  ) {
    fail("V7 hybrid evidence class is invalid");
  }
  const source = fixture.realHumanSource;
  if (
    fixture.assistantAlias?.name !== "John" ||
    fixture.assistantAlias?.audibleSpeaker !== false ||
    source?.corpus !== "AMI Meeting Corpus" ||
    source?.meeting !== "ES2004a" ||
    source?.license !== "CC BY 4.0" ||
    source?.unchangedInDerivative !== true ||
    source?.audio?.sha256 !== "2eb68ace7e4646744c354f71058d803f12d84d3cbc0a4033d898e0e55aa7eaed" ||
    source?.audio?.durationMs !== 60000 ||
    source?.audio?.sampleRate !== 16000
  ) {
    fail("V7 source or alias binding is invalid");
  }
  for (const name of ["audio", "manifest", "reference", "turns", "speakers"]) {
    if (!/^[a-f0-9]{64}$/.test(source[name]?.sha256 || "")) {
      fail(`V7 source ${name} SHA-256 is invalid`);
    }
  }
  const trigger = fixture.humanTrigger;
  if (
    trigger?.sourceTurnId !== "t03" ||
    trigger?.speaker !== "B" ||
    trigger?.text !== "Mm." ||
    trigger?.startMsWithinSource !== 17288 ||
    trigger?.endMsWithinSource !== 17800 ||
    trigger?.durationMs !== 512 ||
    trigger?.human !== true ||
    trigger?.license !== "CC BY 4.0"
  ) {
    fail("V7 human trigger binding is invalid");
  }
  const live = fixture.gptLiveGeneration;
  if (
    live?.model !== LIVE_MODEL ||
    live?.endpoint !== LIVE_ENDPOINT ||
    live?.delegation !== "client" ||
    live?.voice !== "marin" ||
    live?.inputSampleRate !== 24000 ||
    live?.outputSampleRate !== 24000 ||
    live?.inputFrameDurationMs !== 20 ||
    live?.postTriggerSilenceMs !== 700 ||
    live?.turnLimitMs !== 12000 ||
    live?.appendGapMs !== 650 ||
    live?.tailMs !== 400
  ) {
    fail("V7 Live session contract is invalid");
  }
  if (
    typeof live.instructions !== "string" ||
    !live.instructions.includes("brief backchannel") ||
    !live.instructions.includes("John") ||
    !live.instructions.includes("menu") ||
    !live.instructions.includes("large-print")
  ) {
    fail("V7 contextual prompt is invalid");
  }
  if (
    fixture.applicationOwnership?.requestIds !== true ||
    fixture.applicationOwnership?.toolFinalization !== true ||
    fixture.applicationOwnership?.providerReceivesRequestIds !== false ||
    fixture.expected?.calls?.length !== 1 ||
    fixture.expected.calls[0]?.name !== "create_meeting_summary"
  ) {
    fail("V7 application-owned summary contract is invalid");
  }
  return fixture;
}

export function extractHumanTrigger(sourceSamples, trigger, sampleRate = 16000) {
  const start = Math.round((trigger.startMsWithinSource * sampleRate) / 1000);
  const end = Math.round((trigger.endMsWithinSource * sampleRate) / 1000);
  if (start < 0 || end <= start || end > sourceSamples.length) fail("Trigger interval is invalid");
  const samples = sourceSamples.slice(start, end);
  if ((samples.length * 1000) / sampleRate !== trigger.durationMs) {
    fail("Extracted trigger duration does not match its annotation");
  }
  return { samples, startSample: start, endSample: end };
}

export function buildLiveStart(fixture) {
  return {
    type: "session.start",
    event_id: "un007_v7_session_start",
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

function pcmBytes(samples) {
  const bytes = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index++)
    bytes.writeInt16LE(samples[index], index * 2);
  return bytes;
}

function pcmSamples(bytes) {
  if (!bytes.length || bytes.length % 2) fail("Output PCM16 is invalid");
  const samples = new Int16Array(bytes.length / 2);
  for (let index = 0; index < samples.length; index++)
    samples[index] = bytes.readInt16LE(index * 2);
  return samples;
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
  return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, ms)));
}

async function waitUntil(target, now) {
  while (now() < target) await delay(Math.min(20, target - now()));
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

export function validateV7NaturalRequest(transcript) {
  const text = String(transcript || "")
    .replace(/\s+/g, " ")
    .trim();
  const words = text.match(/[A-Za-z0-9'-]+/g) || [];
  const issues = [];
  if (words.length < 6 || words.length > 32) issues.push("request_not_concise");
  if ((text.match(/\bJohn\b/gi) || []).length !== 1) issues.push("john_missing_or_repeated");
  const requestVerbs = text.match(/\b(?:capture|note|jot|summari[sz]e|recap)\b/gi) || [];
  if (requestVerbs.length !== 1) issues.push("not_one_clear_request_intent");
  if (!/\b(?:menus?|large[- ]print|display|remote control)\b/i.test(text)) {
    issues.push("grounded_topic_missing");
  }
  if (/\b(?:we decided|we agreed|the answer is|in summary|here's the summary)\b/i.test(text)) {
    issues.push("added_answer_or_summary");
  }
  if ((text.match(/[.!?]+/g) || []).length > 2 || requestVerbs.length > 1) {
    issues.push("multiple_or_extra_request_content");
  }
  if (/\b(?:OpenAI|GPT|UsefulNote|benchmark|test|provider|model)\b/i.test(text)) {
    issues.push("implementation_language_spoken");
  }
  return {
    accepted: issues.length === 0,
    transcript: text,
    wordCount: words.length,
    punctuationEstablishesCompletion: false,
    audibleCompletionRequiresQa: true,
    issues,
  };
}

export async function runTriggeredLiveTurn({
  fixture,
  triggerSamples,
  apiKey,
  rawEventsPath,
  WebSocketClass = WebSocket,
  now = performance.now.bind(performance),
} = {}) {
  const trigger24 = resamplePcm16(triggerSamples, 16000, 24000);
  const triggerBytes = pcmBytes(trigger24);
  const frameBytes =
    Math.round((24000 * fixture.gptLiveGeneration.inputFrameDurationMs) / 1000) * 2;
  const silenceBytes = Buffer.alloc(
    Math.round((24000 * fixture.gptLiveGeneration.postTriggerSilenceMs) / 1000) * 2,
  );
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
  let triggerStartedAt = null;
  let triggerCompletedAt = null;
  let questionDetectedAt = null;
  let closeSentAt = null;
  let protocolClosed = false;
  let physicalCloseObserved = false;
  let closeSent = false;
  let incomingChain = Promise.resolve();
  let ordinal = 0;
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
    send({ type: "session.close", event_id: "un007_v7_session_close" });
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
      if (!closeSent && transcriptDeltas.join("").includes("?")) {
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
      const text = safeError(event.error?.message || event.error || "provider_error", [apiKey]);
      errors.push(text);
      readyReject(new Error(text));
    }
  }

  socket.on("message", (message) => {
    incomingChain = incomingChain.then(() => persistThenProcess(message));
  });
  socket.on("open", () => send(buildLiveStart(fixture)));
  socket.on("error", (error) => {
    const text = safeError(error, [apiKey]);
    errors.push(text);
    readyReject(new Error(text));
  });
  socket.on("close", () => {
    physicalCloseObserved = true;
    physicalCloseResolve();
    if (!protocolClosed) closedResolve({ usage: null });
  });

  try {
    await withTimeout(ready, READY_TIMEOUT_MS, "GPT-Live readiness timed out");
    triggerStartedAt = now();
    let sentTriggerChunks = 0;
    let maximumPacingLatenessMs = 0;
    for (let offset = 0; offset < triggerBytes.length; offset += frameBytes) {
      const target = triggerStartedAt + (offset / 2 / 24000) * 1000;
      await waitUntil(target, now);
      maximumPacingLatenessMs = Math.max(maximumPacingLatenessMs, now() - target);
      send({
        type: "session.input_audio.append",
        audio: triggerBytes
          .subarray(offset, Math.min(triggerBytes.length, offset + frameBytes))
          .toString("base64"),
      });
      sentTriggerChunks++;
    }
    triggerCompletedAt = now();
    for (let offset = 0; offset < silenceBytes.length; offset += frameBytes) {
      const target = triggerCompletedAt + (offset / 2 / 24000) * 1000;
      await waitUntil(target, now);
      send({
        type: "session.input_audio.append",
        audio: silenceBytes
          .subarray(offset, Math.min(silenceBytes.length, offset + frameBytes))
          .toString("base64"),
      });
    }
    const remaining = Math.max(0, fixture.gptLiveGeneration.turnLimitMs - (now() - startedAt));
    await Promise.race([closed, delay(remaining).then(() => closeSession())]);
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
      trigger: {
        sentPcmSha256: sha256(triggerBytes),
        sentPcmByteLength: triggerBytes.length,
        sentChunkCount: sentTriggerChunks,
        triggerStartedAt,
        triggerCompletedAt,
        pacingDurationMs: triggerCompletedAt - triggerStartedAt,
        maximumPacingLatenessMs,
      },
      timing: {
        startedAt,
        questionDetectedAt,
        questionLatencyMs: questionDetectedAt === null ? null : questionDetectedAt - startedAt,
        closeSentAt,
        closeLatencyMs: closeSentAt - startedAt,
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
        // The result records any cleanup failure.
      }
    }
    if (socket.readyState !== 3) socket.terminate?.();
    await incomingChain.catch(() => {});
    await rawHandle.close();
  }
}

function v7QaPrompt(lineStartMs) {
  return `Listen to the complete attached WAV itself and judge only what is audible.

The first 60 seconds are an unchanged real multi-person office discussion. At exactly ${lineStartMs} ms, a different remote participant speaks through another microphone. The application transcript may lack punctuation, so do not infer completion from text. Listen closely to whether the appended utterance audibly reaches a natural grammatical and prosodic ending or is cut off mid-thought. Also judge whether it connects naturally to the immediately preceding discussion, sounds spontaneous, and could plausibly come from another participant on the same remote call despite the microphone change.

Score every requested dimension from 0 to 10. Set acceptableAsRealOfficeMeeting true only when the appended utterance is audibly complete, overallRealism is at least 8, appendedRequestNaturalness is at least 7.5, topicalContinuity is at least 7.5, and remoteMicrophoneTransitionPlausibility is at least 7. Return only JSON matching the schema. Never provide a full transcript.`;
}

function v7QaRequest(audioBytes, lineStartMs) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: v7QaPrompt(lineStartMs) },
          { inlineData: { mimeType: "audio/wav", data: audioBytes.toString("base64") } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: V7_QA_SCHEMA,
    },
  };
}

function responseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const text = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!text) fail("Gemini V7 QA returned no text");
  return text.startsWith("```json")
    ? text.slice(7, text.endsWith("```") ? -3 : undefined).trim()
    : text;
}

export function validateV7QaAssessment(value, { durationMs, lineStartMs }) {
  if (!isRecord(value) || !isRecord(value.scores)) fail("V7 QA assessment is invalid");
  const scores = {};
  for (const dimension of V7_QA_SCORE_DIMENSIONS) {
    const item = value.scores[dimension];
    if (
      !Number.isFinite(item?.score) ||
      item.score < 0 ||
      item.score > 10 ||
      typeof item.description !== "string" ||
      !item.description.trim()
    ) {
      fail(`V7 QA score ${dimension} is invalid`);
    }
    scores[dimension] = { score: item.score, description: item.description.trim() };
  }
  const modelBoundary = value.boundaryAssessment;
  if (
    !isRecord(modelBoundary) ||
    typeof modelBoundary.perceivedAsDifferentRemoteParticipant !== "boolean" ||
    typeof modelBoundary.microphoneChangeFeelsPlausible !== "boolean" ||
    typeof modelBoundary.appendedUtteranceAudiblyComplete !== "boolean" ||
    typeof modelBoundary.description !== "string" ||
    !modelBoundary.description.trim()
  ) {
    fail("V7 QA boundary judgment is invalid");
  }
  if (!Array.isArray(value.timestampedExamples) || value.timestampedExamples.length < 2) {
    fail("V7 QA needs at least two concrete timestamped examples");
  }
  for (const example of value.timestampedExamples) {
    if (
      !Number.isInteger(example?.timestampMs) ||
      example.timestampMs < 0 ||
      example.timestampMs > durationMs + 1000 ||
      typeof example.observation !== "string" ||
      !example.observation.trim()
    ) {
      fail("V7 QA timestamped example is invalid");
    }
  }
  if (
    !Array.isArray(value.criticalFailures) ||
    typeof value.acceptableAsRealOfficeMeeting !== "boolean" ||
    typeof value.verdictReason !== "string" ||
    !value.verdictReason.trim()
  ) {
    fail("V7 QA verdict is invalid");
  }
  const thresholdPassed =
    modelBoundary.appendedUtteranceAudiblyComplete &&
    modelBoundary.microphoneChangeFeelsPlausible &&
    scores.overallRealism.score >= 8 &&
    scores.appendedRequestNaturalness.score >= 7.5 &&
    scores.topicalContinuity.score >= 7.5 &&
    scores.remoteMicrophoneTransitionPlausibility.score >= 7;
  return {
    scores,
    boundaryAssessment: {
      realBodyEndMs: 60000,
      appendedRequestStartMs: lineStartMs,
      metadataSource: "application_owned_hash_bound_splice",
      perceivedAsDifferentRemoteParticipant: modelBoundary.perceivedAsDifferentRemoteParticipant,
      microphoneChangeFeelsPlausible: modelBoundary.microphoneChangeFeelsPlausible,
      appendedUtteranceAudiblyComplete: modelBoundary.appendedUtteranceAudiblyComplete,
      description: modelBoundary.description.trim(),
    },
    timestampedExamples: value.timestampedExamples,
    criticalFailures: value.criticalFailures,
    acceptableAsRealOfficeMeeting: value.acceptableAsRealOfficeMeeting,
    thresholdPassed,
    accepted: value.acceptableAsRealOfficeMeeting && thresholdPassed,
    verdictReason: value.verdictReason.trim(),
  };
}

export function interpretPersistedV7QaRaw(rawRecord, { durationMs, lineStartMs }) {
  const providerResponse = rawRecord?.response || rawRecord;
  let parsed;
  try {
    parsed = JSON.parse(responseText(providerResponse));
  } catch {
    fail("Persisted Gemini V7 QA response contains invalid JSON");
  }
  return validateV7QaAssessment(parsed, { durationMs, lineStartMs });
}

export async function evaluateV7QaOnce({
  audioBytes,
  lineStartMs,
  apiKey,
  fetchImpl = fetch,
  persistRawResponse,
}) {
  if (typeof persistRawResponse !== "function") {
    fail("V7 QA requires raw-response persistence before validation");
  }
  const wav = parseProviderWav(audioBytes);
  const request = v7QaRequest(audioBytes, lineStartMs);
  const serialized = JSON.stringify(request);
  const response = await fetchImpl(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: serialized,
      signal: AbortSignal.timeout(QA_TIMEOUT_MS),
    },
  );
  if (!response?.ok) fail(`Gemini V7 QA failed with HTTP ${response?.status || "unknown"}`);
  const raw = await response.json();
  const rawArtifact = await persistRawResponse(sanitizeRawProviderResponse(raw, [apiKey]));
  let parsed;
  try {
    parsed = JSON.parse(responseText(raw));
  } catch {
    fail("Gemini V7 QA returned invalid JSON");
  }
  return {
    assessment: validateV7QaAssessment(parsed, { durationMs: wav.durationMs, lineStartMs }),
    promptSha256: sha256(Buffer.from(v7QaPrompt(lineStartMs), "utf8")),
    requestByteLength: Buffer.byteLength(serialized),
    finishReason: raw?.candidates?.[0]?.finishReason || null,
    usageMetadata: raw?.usageMetadata || null,
    rawArtifact,
  };
}

export async function admitExistingV7AndQa({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  geminiKeyPath = GEMINI_KEY_PATH,
  fetchImpl = fetch,
  nowDate = () => new Date(),
} = {}) {
  const [fixtureBytes, geminiKeyBytes] = await Promise.all([
    readFile(fixturePath),
    readFile(geminiKeyPath),
  ]);
  const fixture = parseV7Fixture(fixtureBytes.toString("utf8"));
  const geminiKey = geminiKeyBytes.toString("utf8").trim();
  if (!geminiKey) fail("Gemini API key is empty");
  const attempt = fixture.sourceAudio?.gptLiveAttempt;
  if (
    attempt?.sessionCount !== 1 ||
    attempt?.resultSha256 !== "01b3b80d30264005b681f3cb51c6afab463abf164790fdf8118f9ae85012b179" ||
    attempt?.outputAudio?.sha256 !==
      "370c0439dd0a4d54c2c472794503702a311af15b1439542cff752cc8db55ca96"
  ) {
    fail("V7 correction is bound only to the existing captured output");
  }
  const [sourceBytes, outputBytes, liveResultBytes] = await Promise.all([
    verifyBoundFile(fixture.realHumanSource.audio),
    verifyBoundFile(attempt.outputAudio),
    readFile(resolve(PROJECT_ROOT, attempt.resultPath)),
  ]);
  if (sha256(liveResultBytes) !== attempt.resultSha256) fail("V7 Live result binding changed");
  const liveResult = JSON.parse(liveResultBytes.toString("utf8"));
  const semantic = validateV7NaturalRequest(liveResult.transcript);
  if (!semantic.accepted) fail(`Corrected V7 semantic gate failed: ${semantic.issues.join(",")}`);
  const semanticRecord = {
    schemaVersion: 1,
    kind: "un007_v7_semantic_gate_correction",
    createdAt: nowDate().toISOString(),
    cause: "local_gate_required_two_topics_and_transcript_punctuation_beyond_text_authority",
    providerRetry: false,
    sourceSessionCount: 1,
    input: {
      liveResultPath: attempt.resultPath,
      liveResultSha256: attempt.resultSha256,
      outputAudioSha256: attempt.outputAudio.sha256,
      transcript: liveResult.transcript,
    },
    correctedCriteria: {
      johnExactlyOnce: true,
      oneClearRequestIntent: true,
      atLeastOneGroundedTopic: true,
      noAnswerOrSummary: true,
      noMultipleRequest: true,
      transcriptPunctuationEstablishesAudibleCompletion: false,
    },
    result: semantic,
  };
  const semanticArtifact = await writeExclusive(
    join(outputRoot, "semantic-gate-correction.json"),
    jsonBytes(semanticRecord),
  );
  const sourceWav = parseProviderWav(sourceBytes);
  const outputWav = parseProviderWav(outputBytes);
  const processed = processRemoteLine(sourceWav.samples, outputWav.samples);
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
  if (!prefixExact) fail("AMI PCM prefix changed in corrected V7 derivative");
  let rawQaArtifact = null;
  const qa = await evaluateV7QaOnce({
    audioBytes: derivativeBytes,
    lineStartMs: appended.lineStartMs,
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
    kind: "un007_v7_hybrid_audio_listening_qa",
    status: accepted ? "perceptual_listening_accepted" : "audio_rejected",
    createdAt: nowDate().toISOString(),
    callCount: 1,
    retries: 0,
    inputAudioSha256: audioArtifact.sha256,
    semanticGateCorrection: semanticArtifact,
    rawResponse: rawQaArtifact,
    request: {
      promptSha256: qa.promptSha256,
      requestByteLength: qa.requestByteLength,
      exactWavInline: true,
    },
    assessment: qa.assessment,
    finishReason: qa.finishReason,
    usageMetadata: qa.usageMetadata,
  };
  const qaArtifact = await writeExclusive(
    join(outputRoot, "listening-qa-result.json"),
    jsonBytes(qaRecord),
  );
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_gpt_live_triggered_v7_semantic_correction",
    status: accepted ? "perceptual_listening_accepted" : "audio_rejected_no_retry",
    generatedAt: nowDate().toISOString(),
    evidenceClass: fixture.evidenceClass,
    providerRetry: false,
    sourceSessionCount: 1,
    source: {
      corpus: fixture.realHumanSource.corpus,
      meeting: fixture.realHumanSource.meeting,
      license: fixture.realHumanSource.license,
      audio: fixture.realHumanSource.audio,
      derivativePcmPrefixExact: prefixExact,
    },
    capturedOutput: {
      liveResult: { path: attempt.resultPath, sha256: attempt.resultSha256 },
      audio: attempt.outputAudio,
      transcript: liveResult.transcript,
    },
    semanticGateCorrection: semanticArtifact,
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
      result: qaArtifact,
      rawResponse: rawQaArtifact,
      callCount: 1,
      retries: 0,
      scores: Object.fromEntries(
        Object.entries(qa.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      accepted: qa.assessment.accepted,
      thresholdPassed: qa.assessment.thresholdPassed,
      boundaryAssessment: qa.assessment.boundaryAssessment,
      criticalFailures: qa.assessment.criticalFailures,
      verdictReason: qa.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
    providerComparisonRun: false,
  };
  const manifestArtifact = await writeExclusive(
    join(outputRoot, "manifest-semantic-correction.json"),
    jsonBytes(manifest),
  );
  return { status: manifest.status, manifest, manifestArtifact };
}

export async function generateV7({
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
  const fixture = parseV7Fixture(fixtureBytes.toString("utf8"));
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
  const turns = JSON.parse(turnsBytes.toString("utf8"));
  const annotated = turns.find((turn) => turn.id === fixture.humanTrigger.sourceTurnId);
  if (
    annotated?.speaker !== fixture.humanTrigger.speaker ||
    annotated?.text !== fixture.humanTrigger.text ||
    annotated?.startMs !== fixture.humanTrigger.startMsWithinSource ||
    annotated?.endMs !== fixture.humanTrigger.endMsWithinSource
  ) {
    fail("Human trigger does not match the bound AMI annotation");
  }
  const trigger = extractHumanTrigger(sourceWav.samples, fixture.humanTrigger);
  await mkdir(outputRoot);
  const triggerArtifact = await writeExclusive(
    join(outputRoot, "human-trigger-mm.wav"),
    encodePcm16MonoWav(16000, trigger.samples),
  );
  const rawEventsPath = join(outputRoot, "gpt-live-events.jsonl");
  const live = await runTriggeredLiveTurn({
    fixture,
    triggerSamples: trigger.samples,
    apiKey: openaiKey,
    rawEventsPath,
    WebSocketClass,
  });
  const rawEventBytes = await readFile(rawEventsPath);
  const semantic = validateV7NaturalRequest(live.transcript);
  const outputAudioArtifact = live.outputAudio.length
    ? await writeExclusive(
        join(outputRoot, "gpt-live-output.wav"),
        encodePcm16MonoWav(24000, pcmSamples(live.outputAudio)),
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
    kind: "un007_v7_triggered_gpt_live_request",
    status: liveAccepted ? "accepted_for_hybrid_append" : "rejected_no_retry",
    createdAt: nowDate().toISOString(),
    model: LIVE_MODEL,
    sessionCount: 1,
    retries: 0,
    promptSha256: sha256(Buffer.from(fixture.gptLiveGeneration.instructions, "utf8")),
    humanTrigger: {
      sourceAudioSha256: fixture.realHumanSource.audio.sha256,
      sourceTurnId: fixture.humanTrigger.sourceTurnId,
      sourceIntervalMs: [
        fixture.humanTrigger.startMsWithinSource,
        fixture.humanTrigger.endMsWithinSource,
      ],
      text: fixture.humanTrigger.text,
      license: fixture.humanTrigger.license,
      artifact: triggerArtifact,
      streamed: live.trigger,
    },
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
  const liveRecordArtifact = await writeExclusive(
    join(outputRoot, "gpt-live-result.json"),
    jsonBytes(liveRecord),
  );
  if (!liveAccepted) {
    return { status: "gpt_live_output_rejected", liveRecord, liveRecordArtifact };
  }

  const processed = processRemoteLine(sourceWav.samples, pcmSamples(live.outputAudio));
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
  if (!prefixExact) fail("AMI PCM prefix changed in V7 derivative");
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
    kind: "un007_v7_hybrid_audio_listening_qa",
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
    kind: "un007_john_gpt_live_triggered_v7",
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
    humanTrigger: liveRecord.humanTrigger,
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
    fail("V7 manifest contains a credential");
  }
  const manifestArtifact = await writeExclusive(join(outputRoot, "manifest.json"), serialized);
  return { status: manifest.status, manifest, manifestArtifact };
}

async function main() {
  const args = process.argv.slice(2);
  const correction = args.length === 1 && args[0] === "--admit-existing-output-and-run-qa";
  if (args.length && !correction) {
    fail("Use no arguments for initial generation or --admit-existing-output-and-run-qa");
  }
  const result = correction ? await admitExistingV7AndQa() : await generateV7();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.manifest?.overallAcceptedForComparisonInput !== true) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ status: "v7_failed_no_retry", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
