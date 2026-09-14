/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodePcm16MonoWav,
  normalizeApiKey,
  parseProviderWav,
  resamplePcm16,
} from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un007-john-hybrid-summary-v4.json",
);
export const OUTPUT_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-john-hybrid-summary-v4",
);
export const OPENAI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "openai_api_key", "api_key.txt");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const TTS_ENDPOINT = "https://api.openai.com/v1/audio/speech";
export const TTS_MODEL = "gpt-4o-mini-tts-2025-12-15";
export const QA_MODEL = "gemini-3.8-flash";
export const AUDIO_NAME = "john-hybrid-summary-v4.wav";
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_QA_REQUEST_BYTES = 20 * 1024 * 1024;

export const QA_SCORE_DIMENSIONS = Object.freeze([
  "sourceBodyRealism",
  "turnTakingAndOverlap",
  "spontaneity",
  "appendedRequestNaturalness",
  "remoteMicrophoneTransitionPlausibility",
  "absenceOfTestShapedWording",
  "continuityAcrossBoundary",
  "overallRealism",
]);

const QA_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        QA_SCORE_DIMENSIONS.map((dimension) => [
          dimension,
          {
            type: "object",
            properties: { score: { type: "number" }, description: { type: "string" } },
            required: ["score", "description"],
          },
        ]),
      ),
      required: [...QA_SCORE_DIMENSIONS],
    },
    boundaryAssessment: {
      type: "object",
      properties: {
        perceivedAsDifferentRemoteParticipant: { type: "boolean" },
        microphoneChangeFeelsPlausible: { type: "boolean" },
        description: { type: "string" },
      },
      required: [
        "perceivedAsDifferentRemoteParticipant",
        "microphoneChangeFeelsPlausible",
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

function realIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseHybridV4Fixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schemaVersion must be 1");
  if (fixture.fixtureId !== "un007-john-hybrid-summary-v4") fail("Fixture id is incorrect");
  if (fixture.evidenceClass !== "hybrid_real_human_meeting_plus_synthetic_request_fixture") {
    fail("Fixture must disclose its hybrid evidence class");
  }
  if (!realIsoDate(fixture.meetingDate)) fail("meetingDate must be a real ISO date");
  if (
    fixture.claims?.googleMeetTested !== false ||
    fixture.claims?.productionExtensionTested !== false ||
    fixture.claims?.providerCompared !== false
  ) {
    fail("Prepared input cannot claim Meet, extension, or provider comparison");
  }
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent meeting alias");
  }
  const source = fixture.realHumanSource;
  if (
    source?.corpus !== "AMI Meeting Corpus" ||
    source?.meeting !== "ES2004a" ||
    source?.license !== "CC BY 4.0" ||
    source?.sourceIntervalSeconds?.start !== 845 ||
    source?.sourceIntervalSeconds?.end !== 905 ||
    source?.unchangedInDerivative !== true
  ) {
    fail("AMI source attribution or unchanged-prefix contract is invalid");
  }
  if (
    source.audio?.sha256 !== "2eb68ace7e4646744c354f71058d803f12d84d3cbc0a4033d898e0e55aa7eaed" ||
    source.audio?.byteLength !== 1920044 ||
    source.audio?.durationMs !== 60000 ||
    source.audio?.sampleRate !== 16000 ||
    source.audio?.channels !== 1 ||
    source.audio?.bitsPerSample !== 16
  ) {
    fail("AMI source audio binding is invalid");
  }
  for (const key of ["manifest", "reference", "turns", "speakers"]) {
    if (!/^[a-f0-9]{64}$/.test(source[key]?.sha256 || "")) {
      fail(`AMI ${key} binding is invalid`);
    }
  }
  const request = fixture.syntheticRequest;
  if (
    request?.speaker !== "Maya" ||
    request?.text !==
      "Hey John, sorry—before we move on, could you give us a quick summary of where we landed?" ||
    request?.gapAfterRealBodyMs !== 850 ||
    request?.tailMs !== 500 ||
    request?.endpoint !== TTS_ENDPOINT ||
    request?.model !== TTS_MODEL ||
    request?.responseFormat !== "wav" ||
    request?.speed !== 1
  ) {
    fail("Synthetic remote request contract is invalid");
  }
  if (/\bUsefulNote\b|\baction\b|\bdecision\b|\bunresolved\b|\bfield\b/i.test(request.text)) {
    fail("Synthetic request contains test-shaped wording");
  }
  if ((request.text.match(/\bJohn\b/g) || []).length !== 1) {
    fail("Synthetic request must address John once");
  }
  if (
    fixture.sourceAudio?.targetDurationMs?.minimum !== 65000 ||
    fixture.sourceAudio?.targetDurationMs?.maximum !== 72000
  ) {
    fail("V4 target duration must be 65-72 seconds");
  }
  const calls = fixture.expected?.calls;
  if (!Array.isArray(calls) || calls.length !== 1) fail("V4 expects one summary call");
  if (
    calls[0]?.name !== "create_meeting_summary" ||
    calls[0]?.applicationRequestId !== "un007-john-hybrid-v4-summary" ||
    calls[0]?.arguments?.request_id !== calls[0]?.applicationRequestId ||
    calls[0]?.arguments?.decisions?.length !== 0 ||
    calls[0]?.arguments?.action_items?.length !== 0 ||
    calls[0]?.arguments?.unresolved_items?.length !== 2
  ) {
    fail("V4 expected summary must stay grounded in the AMI discussion");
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

export function buildRequestSpeechBody(request) {
  return {
    model: request.model,
    input: request.text,
    voice: request.voice,
    instructions: request.instructions,
    response_format: request.responseFormat,
    speed: request.speed,
  };
}

export async function renderRequestOnce({ request, apiKey, fetchImpl = fetch }) {
  const body = buildRequestSpeechBody(request);
  const response = await fetchImpl(TTS_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response?.ok)
    fail(`OpenAI speech request failed with HTTP ${response?.status || "unknown"}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const wav = parseProviderWav(bytes);
  const samples =
    wav.sampleRate === 16000
      ? Int16Array.from(wav.samples)
      : resamplePcm16(wav.samples, wav.sampleRate, 16000);
  return {
    body,
    bodySha256: sha256Json(body),
    sourceWavSha256: sha256(bytes),
    sourceWavByteLength: bytes.length,
    sourceSampleRate: wav.sampleRate,
    samples,
  };
}

function trimSpeech(samples, sampleRate) {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const threshold = Math.max(160, Math.round(peak * 0.012));
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]) < threshold) first++;
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last]) < threshold) last--;
  const padding = Math.round(sampleRate * 0.06);
  const start = Math.max(0, first - padding);
  const end = Math.min(samples.length, last + padding + 1);
  if (end - start < sampleRate) fail("Synthetic request is unexpectedly short");
  return {
    samples: samples.slice(start, end),
    removedLeadingSamples: start,
    removedTrailingSamples: samples.length - end,
  };
}

function activeRms(samples) {
  let sum = 0;
  let count = 0;
  for (const sample of samples) {
    if (Math.abs(sample) < 180) continue;
    sum += sample * sample;
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

export function shapeRemoteRequest(sourceSamples, requestSamples, sampleRate = 16000) {
  const trimmed = trimSpeech(requestSamples, sampleRate);
  const sourceRms = activeRms(sourceSamples);
  const requestRms = activeRms(trimmed.samples);
  if (!sourceRms || !requestRms) fail("Cannot level-match silent audio");
  const desiredGain = (sourceRms * 0.82) / requestRms;
  const gain = Math.max(0.35, Math.min(1.8, desiredGain));
  const output = new Int16Array(trimmed.samples.length);
  const fadeSamples = Math.round(sampleRate * 0.02);
  let prior = 0;
  for (let index = 0; index < output.length; index++) {
    const lowPassed = trimmed.samples[index] * 0.78 + prior * 0.22;
    prior = lowPassed;
    const fadeIn = Math.min(1, index / fadeSamples);
    const fadeOut = Math.min(1, (output.length - 1 - index) / fadeSamples);
    output[index] = Math.round(
      Math.max(-32768, Math.min(32767, lowPassed * gain * fadeIn * fadeOut)),
    );
  }
  return {
    samples: output,
    gain,
    removedLeadingSamples: trimmed.removedLeadingSamples,
    removedTrailingSamples: trimmed.removedTrailingSamples,
  };
}

export function appendHybridAudio({ sourceSamples, requestSamples, gapMs, tailMs, sampleRate }) {
  const gapSamples = Math.round((gapMs * sampleRate) / 1000);
  const tailSamples = Math.round((tailMs * sampleRate) / 1000);
  const requestStartSample = sourceSamples.length + gapSamples;
  const output = new Int16Array(
    sourceSamples.length + gapSamples + requestSamples.length + tailSamples,
  );
  output.set(sourceSamples, 0);
  output.set(requestSamples, requestStartSample);
  return {
    samples: output,
    requestStartSample,
    requestStartMs: (requestStartSample * 1000) / sampleRate,
    durationMs: (output.length * 1000) / sampleRate,
  };
}

function qaPrompt(requestStartMs) {
  return `Listen to the complete attached WAV itself. Judge only what is audible.

The first 60 seconds are an unchanged real multi-person office discussion. At approximately ${requestStartMs} ms, a different remote participant speaks through a different microphone and casually addresses a silent meeting teammate named John. A plausible remote-microphone change is expected and should not itself be penalized. Decide whether the appended voice, gap, acoustic transition, wording, timing, and delivery feel like a believable participant entering the same live call, or instead feel pasted on, voice-over-like, test-shaped, or disconnected.

Score every requested dimension from 0 to 10 using audible evidence. Set acceptableAsRealOfficeMeeting true only when the complete recording remains highly realistic, overallRealism is at least 8, appendedRequestNaturalness is at least 7.5, and remoteMicrophoneTransitionPlausibility is at least 7. Return only JSON matching the schema. Never provide a full transcript.`;
}

function qaRequest(audioBytes, requestStartMs) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: qaPrompt(requestStartMs) },
          { inlineData: { mimeType: "audio/wav", data: audioBytes.toString("base64") } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: QA_SCHEMA,
    },
  };
}

function responseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const value = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!value) fail("Gemini QA returned no JSON text");
  return value.startsWith("```json")
    ? value.slice(7, value.endsWith("```") ? -3 : undefined).trim()
    : value;
}

export function validateQaAssessment(value, { durationMs, requestStartMs }) {
  if (!isRecord(value) || !isRecord(value.scores)) fail("QA assessment is invalid");
  const scores = {};
  for (const dimension of QA_SCORE_DIMENSIONS) {
    const item = value.scores[dimension];
    if (!Number.isFinite(item?.score) || item.score < 0 || item.score > 10) {
      fail(`QA score ${dimension} is invalid`);
    }
    if (typeof item.description !== "string" || !item.description.trim()) {
      fail(`QA description ${dimension} is missing`);
    }
    scores[dimension] = { score: item.score, description: item.description.trim() };
  }
  const boundary = value.boundaryAssessment;
  if (
    !isRecord(boundary) ||
    typeof boundary.perceivedAsDifferentRemoteParticipant !== "boolean" ||
    typeof boundary.microphoneChangeFeelsPlausible !== "boolean" ||
    typeof boundary.description !== "string" ||
    !boundary.description.trim()
  ) {
    fail("QA boundary assessment is invalid");
  }
  if (!Array.isArray(value.timestampedExamples) || value.timestampedExamples.length < 3) {
    fail("QA needs at least three timestamped examples");
  }
  for (const example of value.timestampedExamples) {
    if (
      !Number.isInteger(example?.timestampMs) ||
      example.timestampMs < 0 ||
      example.timestampMs > durationMs + 1000 ||
      typeof example.observation !== "string" ||
      !example.observation.trim()
    ) {
      fail("QA timestamped example is invalid");
    }
  }
  if (!Array.isArray(value.criticalFailures) || typeof value.verdictReason !== "string") {
    fail("QA verdict fields are invalid");
  }
  if (typeof value.acceptableAsRealOfficeMeeting !== "boolean") {
    fail("QA acceptance must be boolean");
  }
  const thresholdPassed =
    scores.overallRealism.score >= 8 &&
    scores.appendedRequestNaturalness.score >= 7.5 &&
    scores.remoteMicrophoneTransitionPlausibility.score >= 7 &&
    boundary.microphoneChangeFeelsPlausible;
  const applicationBoundary = {
    realBodyEndMs: 60000,
    appendedRequestStartMs: requestStartMs,
    metadataSource: "application_owned_hash_bound_splice",
    perceivedAsDifferentRemoteParticipant: boundary.perceivedAsDifferentRemoteParticipant,
    microphoneChangeFeelsPlausible: boundary.microphoneChangeFeelsPlausible,
    description: boundary.description.trim(),
  };
  return {
    scores,
    boundaryAssessment: applicationBoundary,
    timestampedExamples: value.timestampedExamples,
    criticalFailures: value.criticalFailures,
    acceptableAsRealOfficeMeeting: value.acceptableAsRealOfficeMeeting,
    thresholdPassed,
    accepted: value.acceptableAsRealOfficeMeeting && thresholdPassed,
    verdictReason: value.verdictReason,
  };
}

export async function evaluateHybridQaOnce({
  audioBytes,
  requestStartMs,
  apiKey,
  fetchImpl = fetch,
  persistRawResponse,
}) {
  if (typeof persistRawResponse !== "function") {
    fail("A raw-response persister is required before semantic validation");
  }
  const wav = parseProviderWav(audioBytes);
  const request = qaRequest(audioBytes, requestStartMs);
  const serialized = JSON.stringify(request);
  if (Buffer.byteLength(serialized) >= MAX_QA_REQUEST_BYTES)
    fail("QA request exceeds inline limit");
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${QA_MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: serialized,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response?.ok) fail(`Gemini hybrid QA failed with HTTP ${response?.status || "unknown"}`);
  const raw = await response.json();
  const persistedRawResponse = await persistRawResponse(sanitizeRawProviderResponse(raw, [apiKey]));
  let parsed;
  try {
    parsed = JSON.parse(responseText(raw));
  } catch {
    fail("Gemini hybrid QA returned invalid JSON");
  }
  return {
    assessment: validateQaAssessment(parsed, { durationMs: wav.durationMs, requestStartMs }),
    requestPromptSha256: sha256(Buffer.from(qaPrompt(requestStartMs), "utf8")),
    requestByteLength: Buffer.byteLength(serialized),
    finishReason: raw?.candidates?.[0]?.finishReason || null,
    usageMetadata: raw?.usageMetadata || null,
    persistedRawResponse,
  };
}

export function sanitizeRawProviderResponse(value, secrets = [], depth = 0) {
  if (depth > 12) return "[TRUNCATED]";
  if (typeof value === "string") {
    let result = value;
    for (const secret of secrets) if (secret) result = result.split(secret).join("[REDACTED]");
    return result
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
      .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]");
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.slice(0, 256).map((item) => sanitizeRawProviderResponse(item, secrets, depth + 1));
  }
  if (!isRecord(value)) return String(value).slice(0, 1000);
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 256)
      .map(([key, child]) => [
        key,
        /^(?:api[_-]?key|authorization|credential|secret|token)$/i.test(key)
          ? "[REDACTED]"
          : sanitizeRawProviderResponse(child, secrets, depth + 1),
      ]),
  );
}

function safeUsageMetadata(value) {
  if (!isRecord(value)) return null;
  return Object.fromEntries(
    ["promptTokenCount", "candidatesTokenCount", "totalTokenCount", "thoughtsTokenCount"]
      .filter((key) => Number.isFinite(value[key]))
      .map((key) => [key, value[key]]),
  );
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

export async function generateHybridV4({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  openaiKeyPath = OPENAI_KEY_PATH,
  geminiKeyPath = GEMINI_KEY_PATH,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const [fixtureBytes, openaiKeyBytes, geminiKeyBytes] = await Promise.all([
    readFile(fixturePath),
    readFile(openaiKeyPath),
    readFile(geminiKeyPath),
  ]);
  const fixture = parseHybridV4Fixture(fixtureBytes.toString("utf8"));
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

  let requestRender;
  try {
    requestRender = await renderRequestOnce({
      request: fixture.syntheticRequest,
      apiKey: openaiKey,
      fetchImpl,
    });
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "generation-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "tts_failed_no_retry",
        at: now().toISOString(),
        ttsCallCount: 1,
        qaCallCount: 0,
        error: safeError(error, [openaiKey, geminiKey]),
      }),
    );
    throw error;
  }
  const shaped = shapeRemoteRequest(sourceWav.samples, requestRender.samples, 16000);
  const appended = appendHybridAudio({
    sourceSamples: sourceWav.samples,
    requestSamples: shaped.samples,
    gapMs: fixture.syntheticRequest.gapAfterRealBodyMs,
    tailMs: fixture.syntheticRequest.tailMs,
    sampleRate: 16000,
  });
  const derivativeBytes = encodePcm16MonoWav(16000, appended.samples);
  const derivativeWav = parseProviderWav(derivativeBytes);
  const audio = await writeExclusive(join(outputRoot, AUDIO_NAME), derivativeBytes);
  const originalRequestClip = await writeExclusive(
    join(outputRoot, "synthetic-request-original.wav"),
    encodePcm16MonoWav(16000, requestRender.samples),
  );
  const shapedRequestClip = await writeExclusive(
    join(outputRoot, "synthetic-request-remote-mic.wav"),
    encodePcm16MonoWav(16000, shaped.samples),
  );
  const requestArtifact = await writeExclusive(
    join(outputRoot, "tts-request.json"),
    jsonBytes({
      schemaVersion: 1,
      endpoint: TTS_ENDPOINT,
      model: TTS_MODEL,
      callCount: 1,
      retries: 0,
      requestSha256: requestRender.bodySha256,
      body: requestRender.body,
    }),
  );
  const boundaryReference = await writeExclusive(
    join(outputRoot, "reference-boundary.txt"),
    Buffer.concat([
      referenceBytes,
      Buffer.from(
        `\n[REAL-HUMAN SOURCE ENDS AT 60000 MS]\n[SYNTHETIC REMOTE REQUEST STARTS AT ${appended.requestStartMs} MS]\nMaya: ${fixture.syntheticRequest.text}\n`,
        "utf8",
      ),
    ]),
  );

  let qa;
  let rawQaArtifact = null;
  try {
    qa = await evaluateHybridQaOnce({
      audioBytes: derivativeBytes,
      requestStartMs: appended.requestStartMs,
      apiKey: geminiKey,
      fetchImpl,
      persistRawResponse: async (raw) => {
        rawQaArtifact = await writeExclusive(
          join(outputRoot, "listening-qa-raw.json"),
          jsonBytes(raw),
        );
        return rawQaArtifact;
      },
    });
  } catch (error) {
    await writeExclusive(
      join(outputRoot, "qa-attempt.json"),
      jsonBytes({
        schemaVersion: 1,
        status: "listening_qa_failed_no_retry",
        at: now().toISOString(),
        ttsCallCount: 1,
        qaCallCount: 1,
        audio,
        error: safeError(error, [openaiKey, geminiKey]),
      }),
    );
    throw error;
  }
  const qaRecord = {
    schemaVersion: 1,
    kind: "un007_hybrid_audio_listening_qa",
    createdAt: now().toISOString(),
    evidenceClass: "private_model_perceptual_listening_diagnostic",
    evaluator: { provider: "google-gemini", model: QA_MODEL, callCount: 1, retries: 0 },
    audio: {
      ...audio,
      durationMs: derivativeWav.durationMs,
      sampleRate: derivativeWav.sampleRate,
      channels: derivativeWav.channels,
      bitsPerSample: derivativeWav.bitsPerSample,
      realBodyEndMs: 60000,
      appendedRequestStartMs: appended.requestStartMs,
    },
    request: {
      promptSha256: qa.requestPromptSha256,
      requestByteLength: qa.requestByteLength,
      exactWavInline: true,
    },
    response: {
      finishReason: qa.finishReason,
      usageMetadata: safeUsageMetadata(qa.usageMetadata),
      raw: rawQaArtifact,
    },
    assessment: qa.assessment,
  };
  const qaBytes = jsonBytes(qaRecord);
  const qaArtifact = await writeExclusive(join(outputRoot, "listening-qa.json"), qaBytes);
  const inWindow = derivativeWav.durationMs >= 65000 && derivativeWav.durationMs <= 72000;
  const accepted = inWindow && qa.assessment.accepted;
  const manifest = {
    schemaVersion: 1,
    kind: "un007_john_hybrid_summary_v4_render",
    status: accepted ? "perceptual_listening_accepted" : "rejected_no_retry",
    generatedAt: now().toISOString(),
    evidenceClass: "hybrid_real_human_meeting_plus_synthetic_request",
    acceptanceScope:
      "Comparison-input perceptual eligibility only; not model, extension, or real-Meet acceptance.",
    source: {
      corpus: fixture.realHumanSource.corpus,
      meeting: fixture.realHumanSource.meeting,
      intervalSeconds: fixture.realHumanSource.sourceIntervalSeconds,
      license: fixture.realHumanSource.license,
      audio: fixture.realHumanSource.audio,
      manifest: { ...fixture.realHumanSource.manifest, observedSha256: sha256(manifestBytes) },
      reference: { ...fixture.realHumanSource.reference, observedSha256: sha256(referenceBytes) },
      turns: { ...fixture.realHumanSource.turns, observedSha256: sha256(turnsBytes) },
      speakers: { ...fixture.realHumanSource.speakers, observedSha256: sha256(speakersBytes) },
      derivativePcmPrefixExact: derivativeWav.samples
        .slice(0, sourceWav.samples.length)
        .every((sample, index) => sample === sourceWav.samples[index]),
    },
    syntheticRequest: {
      text: fixture.syntheticRequest.text,
      tts: {
        provider: "openai",
        model: TTS_MODEL,
        voice: fixture.syntheticRequest.voice,
        callCount: 1,
        retries: 0,
        requestSha256: requestRender.bodySha256,
        sourceWavSha256: requestRender.sourceWavSha256,
        sourceWavByteLength: requestRender.sourceWavByteLength,
        sourceSampleRate: requestRender.sourceSampleRate,
      },
      processing: {
        outputSampleRate: 16000,
        levelGain: shaped.gain,
        removedLeadingSamples: shaped.removedLeadingSamples,
        removedTrailingSamples: shaped.removedTrailingSamples,
        gapAfterRealBodyMs: fixture.syntheticRequest.gapAfterRealBodyMs,
        startMs: appended.requestStartMs,
      },
      originalClip: originalRequestClip,
      remoteMicClip: shapedRequestClip,
      request: requestArtifact,
    },
    derivative: {
      ...audio,
      durationMs: derivativeWav.durationMs,
      sampleRate: derivativeWav.sampleRate,
      channels: derivativeWav.channels,
      bitsPerSample: derivativeWav.bitsPerSample,
      durationInTargetWindow: inWindow,
      boundaryReference,
    },
    listeningQa: {
      ...qaArtifact,
      model: QA_MODEL,
      callCount: 1,
      retries: 0,
      scores: Object.fromEntries(
        Object.entries(qa.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      thresholdPassed: qa.assessment.thresholdPassed,
      acceptableAsRealOfficeMeeting: qa.assessment.acceptableAsRealOfficeMeeting,
      accepted: qa.assessment.accepted,
      criticalFailures: qa.assessment.criticalFailures,
      verdictReason: qa.assessment.verdictReason,
    },
    overallAcceptedForComparisonInput: accepted,
  };
  if (!manifest.source.derivativePcmPrefixExact) fail("AMI PCM prefix changed in derivative");
  const serializedManifest = jsonBytes(manifest);
  if (
    serializedManifest.includes(Buffer.from(openaiKey)) ||
    serializedManifest.includes(Buffer.from(geminiKey))
  ) {
    fail("Refusing to persist a credential-bearing manifest");
  }
  const manifestArtifact = await writeExclusive(
    join(outputRoot, "manifest.json"),
    serializedManifest,
  );
  return { manifest, manifestArtifact };
}

export async function runV4ReplacementQa({
  fixturePath = FIXTURE_PATH,
  geminiKeyPath = GEMINI_KEY_PATH,
  outputRoot = OUTPUT_ROOT,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const [fixtureBytes, geminiKeyBytes] = await Promise.all([
    readFile(fixturePath),
    readFile(geminiKeyPath),
  ]);
  const fixture = parseHybridV4Fixture(fixtureBytes.toString("utf8"));
  const geminiKey = geminiKeyBytes.toString("utf8").trim();
  if (!geminiKey) fail("Gemini API key is empty");
  const audioRecord = fixture.sourceAudio;
  if (
    audioRecord?.sha256 !== "4fc422f2fffcc8b1eee7a80c6c7b00ff5ef16a59eee5214bf3c928879dbfb30c" ||
    audioRecord?.byteLength !== 2137918 ||
    audioRecord?.durationMs !== 66808.5625 ||
    audioRecord?.syntheticRequestStartMs !== 60850
  ) {
    fail("Replacement QA is bound only to the immutable V4 derivative");
  }
  const audioBytes = await readFile(resolve(PROJECT_ROOT, audioRecord.path));
  if (audioBytes.length !== audioRecord.byteLength || sha256(audioBytes) !== audioRecord.sha256) {
    fail("Immutable V4 derivative binding failed");
  }
  const wav = parseProviderWav(audioBytes);
  if (
    wav.durationMs !== audioRecord.durationMs ||
    wav.sampleRate !== 16000 ||
    wav.channels !== 1 ||
    wav.bitsPerSample !== 16
  ) {
    fail("Immutable V4 derivative metadata changed");
  }
  let rawArtifact = null;
  let qa;
  try {
    qa = await evaluateHybridQaOnce({
      audioBytes,
      requestStartMs: audioRecord.syntheticRequestStartMs,
      apiKey: geminiKey,
      fetchImpl,
      persistRawResponse: async (raw) => {
        rawArtifact = await writeExclusive(
          join(outputRoot, "listening-qa-attempt-2-raw.json"),
          jsonBytes({
            schemaVersion: 1,
            kind: "un007_hybrid_audio_listening_qa_raw_response",
            attempt: 2,
            cause: "replacement_after_local_boundary_validator_and_persistence_defect",
            response: raw,
          }),
        );
        return rawArtifact;
      },
    });
  } catch (error) {
    const record = {
      schemaVersion: 1,
      kind: "un007_hybrid_audio_listening_qa",
      attempt: 2,
      status: "semantic_validation_failed_no_further_attempt",
      createdAt: now().toISOString(),
      cause: "replacement_after_local_boundary_validator_and_persistence_defect",
      cumulativeCalls: { tts: 1, listeningQa: 2 },
      audio: {
        path: audioRecord.path,
        sha256: audioRecord.sha256,
        byteLength: audioRecord.byteLength,
        durationMs: audioRecord.durationMs,
      },
      rawResponse: rawArtifact,
      error: safeError(error, [geminiKey]),
      audioVerdict: "indeterminate",
      providerComparisonRun: false,
    };
    const recordArtifact = await writeExclusive(
      join(outputRoot, "listening-qa-attempt-2.json"),
      jsonBytes(record),
    );
    return { record, recordArtifact };
  }
  const record = {
    schemaVersion: 1,
    kind: "un007_hybrid_audio_listening_qa",
    attempt: 2,
    status: qa.assessment.accepted ? "perceptual_listening_accepted" : "audio_rejected",
    createdAt: now().toISOString(),
    cause: "replacement_after_local_boundary_validator_and_persistence_defect",
    cumulativeCalls: { tts: 1, listeningQa: 2 },
    audio: {
      path: audioRecord.path,
      sha256: audioRecord.sha256,
      byteLength: audioRecord.byteLength,
      durationMs: audioRecord.durationMs,
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    },
    request: {
      exactWavInline: true,
      promptSha256: qa.requestPromptSha256,
      requestByteLength: qa.requestByteLength,
      applicationBoundary: {
        realBodyEndMs: 60000,
        appendedRequestStartMs: audioRecord.syntheticRequestStartMs,
        source: "application_owned_hash_bound_splice",
      },
    },
    rawResponse: rawArtifact,
    response: {
      finishReason: qa.finishReason,
      usageMetadata: safeUsageMetadata(qa.usageMetadata),
    },
    assessment: qa.assessment,
    audioVerdict: qa.assessment.accepted ? "accepted" : "rejected",
    providerComparisonRun: false,
  };
  const serialized = jsonBytes(record);
  if (serialized.includes(Buffer.from(geminiKey))) {
    fail("Refusing to persist a credential-bearing replacement QA record");
  }
  const recordArtifact = await writeExclusive(
    join(outputRoot, "listening-qa-attempt-2.json"),
    serialized,
  );
  return { record, recordArtifact };
}

async function main() {
  const args = process.argv.slice(2);
  const replacement = args.length === 1 && args[0] === "--replacement-qa-existing-wav";
  if (args.length && !replacement) {
    fail("Use no arguments for initial generation or --replacement-qa-existing-wav");
  }
  const result = replacement ? await runV4ReplacementQa() : await generateHybridV4();
  if (replacement) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.record.audioVerdict === "accepted",
          status: result.record.status,
          audio: result.record.audio,
          assessment: result.record.assessment || null,
          record: result.recordArtifact,
        },
        null,
        2,
      )}\n`,
    );
    if (result.record.audioVerdict !== "accepted") process.exitCode = 2;
    return;
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.manifest.overallAcceptedForComparisonInput,
        status: result.manifest.status,
        audio: result.manifest.derivative,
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
      `${JSON.stringify({ ok: false, status: "v4_generation_failed", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
