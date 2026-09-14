/* global AbortSignal, Buffer, clearTimeout, fetch, process, setTimeout */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseProviderWav } from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  PROJECT_ROOT,
  "tools",
  "meeting-eval",
  "fixtures",
  "un007-dia2-sprint-v1.json",
);
export const OUTPUT_ROOT = resolve(PROJECT_ROOT, ".local", "evidence", "UN-007-dia2-sprint-v1");
export const AUDIO_PATH = resolve(OUTPUT_ROOT, "un007-dia2-sprint-v1.wav");
export const PYTHON_PATH = resolve(PROJECT_ROOT, ".venv", "Scripts", "python.exe");
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const QA_MODEL = "gemini-3.8-flash";
export const SPACE_INFO_URL = "https://nari-labs-dia2-2b.hf.space/gradio_api/info";
export const SPACE_OPENAPI_URL = "https://nari-labs-dia2-2b.hf.space/gradio_api/openapi.json";
export const SPACE_METADATA_URL = "https://huggingface.co/api/spaces/nari-labs/Dia2-2B";
export const GITHUB_COMMIT_URL = "https://api.github.com/repos/nari-labs/dia2/commits/main";
export const GENERATION_TIMEOUT_MS = 20 * 60 * 1000;
export const QA_TIMEOUT_MS = 5 * 60 * 1000;

export const QA_THRESHOLDS = Object.freeze({
  overallRealism: 8,
  turnTakingPacingProsody: 7.5,
  requestCorrectionOrganicness: 7.5,
  audibleCompletion: 7.5,
});

export const QA_PROMPT = `Listen to the complete attached WAV itself and judge only what is actually audible. This is a candidate office-meeting fixture, not a transcription task. Never infer quality from the filename, metadata, or intended script, and never return a full transcript.

The target is a believable two-human sprint discussion with natural hesitations, backchannels, varied rhythm, ordinary pauses, and a credible interruption. A silent colleague named John should be addressed naturally once during the discussion. Later, without repeating John's name, a speaker should organically correct only the due date of that earlier request. The rest should sound like normal work discussion, including tentative ideas that are not assignments.

Score these four dimensions from 0 to 10: overallRealism; turnTakingPacingProsody; requestCorrectionOrganicness; audibleCompletion. Also report whether the audio contains benchmark-shaped wording, whether it sounds like purely sequential/read-aloud delivery, and whether the ending is clearly audible rather than clipped. Flag any conspicuously staged command, unnatural date wording, flat or synthetic delivery, implausible pause, clean pseudo-interruption, abrupt truncation, or alias use that sounds inserted for a test. Cite at least four timestamped audible observations distributed across the recording.

Set acceptableAsRealOfficeMeeting true only if the actual audio is convincing enough to use as a realistic comparison input. Return only JSON matching the response schema.`;

export const QA_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        Object.keys(QA_THRESHOLDS).map((name) => [
          name,
          {
            type: "object",
            properties: {
              score: { type: "number" },
              description: { type: "string" },
            },
            required: ["score", "description"],
          },
        ]),
      ),
      required: Object.keys(QA_THRESHOLDS),
    },
    aliasAndCorrection: {
      type: "object",
      properties: {
        johnAddressedNaturally: { type: "boolean" },
        laterDateCorrectionUnderstood: { type: "boolean" },
        description: { type: "string" },
      },
      required: ["johnAddressedNaturally", "laterDateCorrectionUnderstood", "description"],
    },
    benchmarkShapedWording: { type: "boolean" },
    purelySequentialReadAloudDelivery: { type: "boolean" },
    clearlyAudibleCompletion: { type: "boolean" },
    timestampedObservations: {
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
    "aliasAndCorrection",
    "benchmarkShapedWording",
    "purelySequentialReadAloudDelivery",
    "clearlyAudibleCompletion",
    "timestampedObservations",
    "criticalFailures",
    "acceptableAsRealOfficeMeeting",
    "verdictReason",
  ],
});

const PYTHON_CLIENT = String.raw`
import json
import sys
import time
from pathlib import Path

import truststore

truststore.inject_into_ssl()

import gradio_client
from gradio_client import Client, handle_file

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
statuses = []
submit_count = 0
auth_present = None

def scalar(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if hasattr(value, "value"):
        return scalar(value.value)
    return str(value)

def snapshot(status):
    return {
        "code": scalar(getattr(status, "code", None)),
        "rank": scalar(getattr(status, "rank", None)),
        "queue_size": scalar(getattr(status, "queue_size", None)),
        "eta": scalar(getattr(status, "eta", None)),
        "success": scalar(getattr(status, "success", None)),
        "time": scalar(getattr(status, "time", None)),
    }

try:
    client = Client(
        payload["spaceUrl"],
        hf_token=False,
        max_workers=1,
        verbose=False,
        download_files=payload["downloadDir"],
        analytics_enabled=False,
        httpx_kwargs={"timeout": 900.0},
    )
    auth_present = any(
        key.lower() in ("authorization", "x-hf-authorization")
        for key in client.headers
    )
    if auth_present:
        raise RuntimeError("Anonymous invariant failed: client prepared an authorization header")

    args = [*payload["turns"]]
    args.extend([
        handle_file(payload["prefixPaths"][0]),
        handle_file(payload["prefixPaths"][1]),
        payload["sampling"]["cfgScale"],
        payload["sampling"]["textTemperature"],
        payload["sampling"]["audioTemperature"],
        payload["sampling"]["textTopK"],
        payload["sampling"]["audioTopK"],
        payload["sampling"]["includePrefixInOutput"],
    ])

    submit_count = 1
    job = client.submit(*args, api_name=payload["apiName"])
    previous = None
    while not job.done():
        current = snapshot(job.status())
        if current != previous:
            statuses.append(current)
            previous = current
        time.sleep(2)
    current = snapshot(job.status())
    if current != previous:
        statuses.append(current)
    result = job.result()
    print(json.dumps({
        "ok": True,
        "anonymous": True,
        "authorizationHeaderPresent": auth_present,
        "gradioClientVersion": gradio_client.__version__,
        "generationSubmitCount": submit_count,
        "retries": 0,
        "sessionHash": client.session_hash,
        "spaceUrl": client.src,
        "protocol": client.protocol,
        "queueStatuses": statuses,
        "result": result,
    }, default=str, ensure_ascii=False))
except Exception as error:
    print(json.dumps({
        "ok": False,
        "anonymous": True,
        "authorizationHeaderPresent": auth_present,
        "gradioClientVersion": gradio_client.__version__,
        "generationSubmitCount": submit_count,
        "retries": 0,
        "queueStatuses": statuses,
        "errorType": type(error).__name__,
        "error": str(error)[:2000],
    }, ensure_ascii=False))
    raise
`;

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
  const value = relative(PROJECT_ROOT, resolve(path));
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Artifact must remain inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

function boundedText(value, label, maximum = 4000) {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be nonempty text`);
  if (value.length > maximum) fail(`${label} exceeds ${maximum} characters`);
  return value.trim();
}

function safeError(error, secrets = []) {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  for (const secret of secrets) if (secret) message = message.split(secret).join("[REDACTED]");
  return message
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/\bhf_[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .slice(0, 4000);
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
  return {
    path: projectPath(path),
    byteLength: bytes.length,
    sha256: sha256(bytes),
  };
}

async function fetchBody(url, { fetchImpl = fetch, headers = {}, timeoutMs = 60_000 } = {}) {
  const response = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) fail(`GET ${url} failed with HTTP ${response.status}`);
  return {
    bytes,
    status: response.status,
    contentType: response.headers.get("content-type"),
    etag: response.headers.get("etag"),
  };
}

function parseJsonBytes(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`${label} was not valid JSON`);
  }
}

export function parseDia2Fixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(fixture) || fixture.schemaVersion !== 1) fail("Fixture schema is invalid");
  if (fixture.fixtureId !== "un007-dia2-sprint-v1") fail("Fixture id is invalid");
  if (fixture.meetingDate !== "2026-09-13") fail("Fixture meeting date is invalid");
  if (fixture.assistantAlias?.name !== "John" || fixture.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent meeting-colleague alias");
  }
  const audible = fixture.participants?.filter((item) => item.audible === true) || [];
  if (
    audible.length !== 2 ||
    audible.some((item) => !new Set(["S1", "S2"]).has(item.dia2Speaker))
  ) {
    fail("Dia2 fixture needs exactly two mapped human speakers");
  }
  const plan = fixture.renderPlan;
  if (!isRecord(plan) || plan.provider !== "nari-labs-dia2") fail("Render plan is invalid");
  if (plan.apiName !== "/generate_audio" || plan.turnLimit !== 10) {
    fail("Render plan must use the ten-turn generate_audio endpoint");
  }
  if (!Array.isArray(plan.turns) || plan.turns.length !== 10) {
    fail("Dia2 fixture must provide exactly ten turns");
  }
  for (const [index, turn] of plan.turns.entries()) {
    const expected = index % 2 === 0 ? "S1" : "S2";
    if (turn.dia2Speaker !== expected) fail(`${turn.id || index} violates Dia2 alternation`);
    boundedText(turn.text, `${turn.id}.text`, 500);
  }
  const dialogue = plan.turns.map((turn) => turn.text).join("\n");
  const wordCount = dialogue.trim().split(/\s+/).length;
  if (wordCount < 175 || wordCount > 215) fail(`Dialogue word count ${wordCount} is out of bounds`);
  if ((dialogue.match(/\bJohn\b/g) || []).length !== 1) fail("John must be named exactly once");
  if (!/Hey John, can you add a check comparing daily API spend/i.test(dialogue)) {
    fail("Fixture is missing the organic direct request to John");
  }
  if (!/move my cost check to Thursday, September seventeenth/i.test(dialogue)) {
    fail("Fixture is missing the later contextual due-date correction");
  }
  if (/\bUsefulNote\b|provider|test marker|schema|single item|wake word/i.test(dialogue)) {
    fail("Dialogue contains product or benchmark-shaped language");
  }
  if (!dialogue.includes("and—") || !/Wait, sorry/i.test(dialogue)) {
    fail("Fixture needs a cut-off turn followed by a soft interruption");
  }
  const directIndex = plan.turns.findIndex((turn) => turn.text.includes("Hey John"));
  const correctionIndex = plan.turns.findIndex((turn) => turn.text.includes("move my cost check"));
  if (directIndex < 2 || directIndex > 4 || correctionIndex <= directIndex + 1) {
    fail("Request and later correction are not positioned naturally");
  }
  if (plan.turns[correctionIndex].text.includes("John")) {
    fail("The contextual correction must not repeat John's name");
  }
  if (!Array.isArray(plan.voicePrefixes) || plan.voicePrefixes.length !== 2) {
    fail("Both official Dia2 example voice prefixes are required");
  }
  for (const prefix of plan.voicePrefixes) {
    if (
      prefix.sourceRevision !== "8687268f4ed3ed20704638fd353b51491de3b476" ||
      prefix.license !== "Apache-2.0" ||
      !prefix.url.startsWith("https://raw.githubusercontent.com/nari-labs/dia2/")
    ) {
      fail("Voice prefix provenance is not pinned to the official repository");
    }
  }
  const calls = fixture.referenceGroundTruth?.expectedToolCalls;
  if (!Array.isArray(calls) || calls.length !== 1) fail("Exactly one target action is required");
  const action = calls[0];
  if (
    action.name !== "upsert_action_item" ||
    action.arguments?.title !== "Compare daily API spend before and after the new import flow" ||
    action.arguments?.owner !== "Maya" ||
    action.arguments?.due_date !== "2026-09-17" ||
    action.initialRequestTurnId !== "turn-04" ||
    action.correctionTurnId !== "turn-07"
  ) {
    fail("Reference ground truth does not encode the corrected action");
  }
  if ((fixture.referenceGroundTruth?.nonActions || []).length < 4) {
    fail("Reference ground truth must retain tentative non-actions");
  }
  return fixture;
}

export function validateDia2LiveSchema(info) {
  const endpoint = info?.named_endpoints?.["/generate_audio"];
  if (!isRecord(endpoint)) fail("Live Space does not expose /generate_audio");
  if (!Array.isArray(endpoint.parameters) || endpoint.parameters.length !== 18) {
    fail("Live /generate_audio parameter count changed");
  }
  const expected = [
    ...Array.from({ length: 10 }, (_, index) => `param_${index + 1}`),
    "param_11",
    "param_12",
    "param_13",
    "param_14",
    "param_15",
    "param_16",
    "param_17",
    "param_18",
  ];
  if (
    endpoint.parameters.some((parameter, index) => parameter.parameter_name !== expected[index])
  ) {
    fail("Live /generate_audio parameter order changed");
  }
  const labels = endpoint.parameters.map((parameter) => parameter.label);
  if (
    !labels[0].startsWith("[S1]") ||
    !labels[1].startsWith("[S2]") ||
    labels[10] !== "[S1] voice (wav/mp3)" ||
    labels[11] !== "[S2] voice (wav/mp3)"
  ) {
    fail("Live turn or voice-prefix schema changed");
  }
  if (!Array.isArray(endpoint.returns) || endpoint.returns.length !== 3) {
    fail("Live /generate_audio output schema changed");
  }
  return endpoint;
}

export function validateDia2OpenApi(openapi) {
  const operation = openapi?.paths?.["/run/generate_audio"]?.post;
  const properties = operation?.requestBody?.content?.["application/json"]?.schema?.properties;
  if (!isRecord(properties) || Object.keys(properties).length !== 18) {
    fail("Space OpenAPI no longer describes the 18-parameter generation request");
  }
  return operation;
}

export function buildGenerationRequest(fixture, prefixArtifacts) {
  const plan = fixture.renderPlan;
  if (!Array.isArray(prefixArtifacts) || prefixArtifacts.length !== 2) {
    fail("Two downloaded prefix artifacts are required");
  }
  return {
    schemaVersion: 1,
    anonymous: true,
    retries: 0,
    generationSubmitLimit: 1,
    seedLoop: false,
    spaceUrl: plan.spaceUrl,
    apiName: plan.apiName,
    turns: plan.turns.map((turn) => turn.text),
    prefixPaths: prefixArtifacts.map((item) => resolve(PROJECT_ROOT, item.path)),
    prefixArtifacts,
    sampling: plan.sampling,
    gradioPositionalArguments: [
      ...plan.turns.map((turn) => turn.text),
      ...prefixArtifacts.map((item) => ({
        path: item.path,
        sha256: item.sha256,
        gradioAdapter: "handle_file",
      })),
      plan.sampling.cfgScale,
      plan.sampling.textTemperature,
      plan.sampling.audioTemperature,
      plan.sampling.textTopK,
      plan.sampling.audioTopK,
      plan.sampling.includePrefixInOutput,
    ],
  };
}

function stripCodeFence(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
}

function responseText(value) {
  const parts = value?.candidates?.[0]?.content?.parts;
  const joined = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!joined) fail("Gemini returned no listening-assessment text");
  return joined;
}

export function parseListeningAssessment(providerResponse, durationMs) {
  let value;
  try {
    value = JSON.parse(stripCodeFence(responseText(providerResponse)));
  } catch (error) {
    fail(`Gemini listening assessment was not valid JSON: ${safeError(error)}`);
  }
  if (!isRecord(value?.scores)) fail("Gemini assessment is missing scores");
  const scores = {};
  for (const name of Object.keys(QA_THRESHOLDS)) {
    const score = Number(value.scores?.[name]?.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      fail(`Gemini score ${name} must be between 0 and 10`);
    }
    scores[name] = {
      score: Math.round(score * 100) / 100,
      description: boundedText(value.scores[name].description, `scores.${name}.description`, 2000),
    };
  }
  if (!isRecord(value.aliasAndCorrection)) fail("Gemini assessment is missing alias evidence");
  if (
    typeof value.aliasAndCorrection.johnAddressedNaturally !== "boolean" ||
    typeof value.aliasAndCorrection.laterDateCorrectionUnderstood !== "boolean"
  ) {
    fail("Gemini alias/correction verdicts must be boolean");
  }
  if (!Array.isArray(value.timestampedObservations) || value.timestampedObservations.length < 4) {
    fail("Gemini assessment needs at least four timestamped observations");
  }
  const timestampedObservations = value.timestampedObservations.map((item, index) => {
    const timestampMs = Number(item?.timestampMs);
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs + 1000) {
      fail(`Timestamped observation ${index} is outside the WAV duration`);
    }
    return {
      timestampMs,
      observation: boundedText(item?.observation, `timestampedObservations.${index}`, 1800),
    };
  });
  for (const name of [
    "benchmarkShapedWording",
    "purelySequentialReadAloudDelivery",
    "clearlyAudibleCompletion",
    "acceptableAsRealOfficeMeeting",
  ]) {
    if (typeof value[name] !== "boolean") fail(`${name} must be boolean`);
  }
  if (!Array.isArray(value.criticalFailures) || value.criticalFailures.length > 20) {
    fail("criticalFailures must be a bounded array");
  }
  return {
    scores,
    aliasAndCorrection: {
      johnAddressedNaturally: value.aliasAndCorrection.johnAddressedNaturally,
      laterDateCorrectionUnderstood: value.aliasAndCorrection.laterDateCorrectionUnderstood,
      description: boundedText(
        value.aliasAndCorrection.description,
        "aliasAndCorrection.description",
      ),
    },
    benchmarkShapedWording: value.benchmarkShapedWording,
    purelySequentialReadAloudDelivery: value.purelySequentialReadAloudDelivery,
    clearlyAudibleCompletion: value.clearlyAudibleCompletion,
    timestampedObservations,
    criticalFailures: value.criticalFailures.map((item, index) =>
      boundedText(item, `criticalFailures.${index}`, 1600),
    ),
    acceptableAsRealOfficeMeeting: value.acceptableAsRealOfficeMeeting,
    verdictReason: boundedText(value.verdictReason, "verdictReason"),
  };
}

export function deriveQaEligibility(assessment) {
  const thresholdPass = Object.entries(QA_THRESHOLDS).every(
    ([name, threshold]) => assessment.scores[name].score >= threshold,
  );
  return (
    thresholdPass &&
    assessment.aliasAndCorrection.johnAddressedNaturally === true &&
    assessment.aliasAndCorrection.laterDateCorrectionUnderstood === true &&
    assessment.benchmarkShapedWording === false &&
    assessment.purelySequentialReadAloudDelivery === false &&
    assessment.clearlyAudibleCompletion === true &&
    assessment.acceptableAsRealOfficeMeeting === true
  );
}

function createQaRequest(audioBytes) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: QA_PROMPT },
          { inlineData: { mimeType: "audio/wav", data: audioBytes.toString("base64") } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: QA_RESPONSE_SCHEMA,
    },
  };
}

async function evaluateAudioOnce({
  audioBytes,
  wav,
  outputRoot,
  credentialPath = GEMINI_KEY_PATH,
  fetchImpl = fetch,
  now = () => new Date(),
}) {
  const qaRoot = join(outputRoot, "listening-qa");
  await mkdir(qaRoot);
  const apiKey = (await readFile(credentialPath, "utf8")).trim();
  if (!apiKey) fail("Gemini API key file is empty");
  const request = createQaRequest(audioBytes);
  const requestBytes = Buffer.from(JSON.stringify(request), "utf8");
  if (requestBytes.length >= 20 * 1024 * 1024) fail("Gemini inline-audio request exceeds 20MB");
  await writeExclusive(
    join(qaRoot, "request-metadata.json"),
    jsonBytes({
      schemaVersion: 1,
      provider: "google-gemini",
      model: QA_MODEL,
      endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${QA_MODEL}:generateContent`,
      callCount: 1,
      retries: 0,
      prompt: QA_PROMPT,
      promptSha256: sha256(Buffer.from(QA_PROMPT, "utf8")),
      responseSchema: QA_RESPONSE_SCHEMA,
      responseSchemaSha256: sha256Json(QA_RESPONSE_SCHEMA),
      audio: { sha256: wav.sha256, byteLength: wav.byteLength, durationMs: wav.durationMs },
      requestByteLength: requestBytes.length,
      inlineAudioByteLength: audioBytes.length,
    }),
  );
  const startedAt = now();
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(QA_MODEL)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: requestBytes,
      signal: AbortSignal.timeout(QA_TIMEOUT_MS),
    },
  );
  const completedAt = now();
  const rawBytes = Buffer.from(await response.arrayBuffer());
  const rawArtifact = await writeExclusive(join(qaRoot, "gemini-raw-response.body"), rawBytes);
  const responseMetadata = await writeExclusive(
    join(qaRoot, "gemini-response-metadata.json"),
    jsonBytes({
      schemaVersion: 1,
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      httpStatus: response.status,
      contentType: response.headers.get("content-type"),
      rawResponse: rawArtifact,
      semanticValidationStartedAfterRawPersistence: true,
    }),
  );
  if (!response.ok) fail(`Gemini listening QA failed with HTTP ${response.status}`);
  const providerResponse = parseJsonBytes(rawBytes, "Gemini raw response");
  const assessment = parseListeningAssessment(providerResponse, wav.durationMs);
  const eligible = deriveQaEligibility(assessment);
  const assessmentArtifact = await writeExclusive(
    join(qaRoot, "assessment.json"),
    jsonBytes({
      schemaVersion: 1,
      evidenceClass: "private_model_perceptual_listening_diagnostic",
      acceptanceScope: "Fixture realism only; not provider, extension, or real-Meet proof.",
      evaluator: { provider: "google-gemini", model: QA_MODEL, callCount: 1, retries: 0 },
      audio: { sha256: wav.sha256, byteLength: wav.byteLength, durationMs: wav.durationMs },
      thresholds: QA_THRESHOLDS,
      assessment,
      thresholdAndSemanticPass: eligible,
      rawResponse: rawArtifact,
      responseMetadata,
    }),
  );
  if (jsonBytes({ assessment, responseMetadata }).includes(apiKey)) {
    fail("Refusing to persist credential-bearing QA evidence");
  }
  return { assessment, eligible, rawArtifact, responseMetadata, assessmentArtifact };
}

function lastJsonLine(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Earlier diagnostic lines are retained in raw stdout but cannot satisfy the envelope.
    }
  }
  fail("Gradio client returned no JSON envelope");
}

async function runPythonClientOnce(requestPath, timeoutMs = GENERATION_TIMEOUT_MS) {
  return new Promise((resolvePromise, rejectPromise) => {
    const childEnv = {
      ...process.env,
      GRADIO_ANALYTICS_ENABLED: "False",
      HF_HUB_DISABLE_TELEMETRY: "1",
    };
    for (const key of ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_API_TOKEN"]) {
      delete childEnv[key];
    }
    const child = spawn(PYTHON_PATH, ["-c", PYTHON_CLIENT, requestPath], {
      cwd: PROJECT_ROOT,
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maximum = 2 * 1024 * 1024;
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maximum) stdout.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maximum) stderr.push(Buffer.from(chunk));
    });
    child.on("error", rejectPromise);
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`Dia2 Gradio client exceeded ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdoutTruncated: stdoutBytes > maximum,
        stderrTruncated: stderrBytes > maximum,
      });
    });
  });
}

function outputAudioPath(result) {
  const first = Array.isArray(result) ? result[0] : null;
  const path = typeof first === "string" ? first : first?.path;
  if (typeof path !== "string" || !path.trim()) fail("Dia2 response contains no audio path");
  return resolve(path);
}

async function updateFixtureAudio(fixture, sourceAudio) {
  const updated = { ...fixture, claims: { ...fixture.claims }, sourceAudio };
  updated.claims.perceptualListeningAccepted = sourceAudio.listeningQa?.eligible === true;
  await writeFile(FIXTURE_PATH, jsonBytes(updated));
  return updated;
}

export async function generateDia2Sprint({
  fixturePath = FIXTURE_PATH,
  outputRoot = OUTPUT_ROOT,
  fetchImpl = fetch,
  now = () => new Date(),
  pythonRunner = runPythonClientOnce,
  qaFetchImpl = fetch,
} = {}) {
  const fixtureBytes = await readFile(fixturePath);
  const fixture = parseDia2Fixture(fixtureBytes.toString("utf8"));
  await mkdir(outputRoot);
  const preflightRoot = join(outputRoot, "preflight");
  const prefixRoot = join(outputRoot, "voice-prefixes");
  const downloadRoot = join(outputRoot, "gradio-downloads");
  await Promise.all([mkdir(preflightRoot), mkdir(prefixRoot), mkdir(downloadRoot)]);

  const preflightSpecs = [
    ["gradio-api-info.json", SPACE_INFO_URL, {}],
    ["gradio-openapi.json", SPACE_OPENAPI_URL, {}],
    ["space-metadata.json", SPACE_METADATA_URL, {}],
    ["github-main-commit.json", GITHUB_COMMIT_URL, { "user-agent": "UsefulNote-UN007-Dia2" }],
  ];
  const preflight = {};
  for (const [name, url, headers] of preflightSpecs) {
    const response = await fetchBody(url, { fetchImpl, headers });
    const artifact = await writeExclusive(join(preflightRoot, name), response.bytes);
    preflight[name] = { url, ...response, artifact, json: parseJsonBytes(response.bytes, name) };
  }
  const liveEndpoint = validateDia2LiveSchema(preflight["gradio-api-info.json"].json);
  validateDia2OpenApi(preflight["gradio-openapi.json"].json);
  const spaceMetadata = preflight["space-metadata.json"].json;
  if (
    spaceMetadata?.runtime?.stage !== "RUNNING" ||
    spaceMetadata?.runtime?.hardware?.current !== "zero-a10g"
  ) {
    fail("Dia2 public Space is not running on ZeroGPU");
  }

  const prefixArtifacts = [];
  for (const prefix of fixture.renderPlan.voicePrefixes) {
    const response = await fetchBody(prefix.url, { fetchImpl });
    if (
      response.bytes.length < 44 ||
      response.bytes.toString("ascii", 0, 4) !== "RIFF" ||
      response.bytes.toString("ascii", 8, 12) !== "WAVE"
    ) {
      fail(`${prefix.name} is not a WAV file`);
    }
    prefixArtifacts.push({
      ...(await writeExclusive(join(prefixRoot, prefix.name), response.bytes)),
      sourceUrl: prefix.url,
      sourceRevision: prefix.sourceRevision,
      license: prefix.license,
    });
  }

  const request = buildGenerationRequest(fixture, prefixArtifacts);
  const childRequest = {
    spaceUrl: request.spaceUrl,
    apiName: request.apiName,
    turns: request.turns,
    prefixPaths: request.prefixPaths,
    sampling: request.sampling,
    downloadDir: downloadRoot,
  };
  const exactRequest = await writeExclusive(
    join(outputRoot, "generation-request.json"),
    jsonBytes({
      ...request,
      spaceRevision: spaceMetadata.sha,
      runtimeRevision: spaceMetadata.runtime?.sha || null,
      liveEndpointSchemaSha256: sha256Json(liveEndpoint),
      liveOpenApiSha256: preflight["gradio-openapi.json"].artifact.sha256,
      officialRepositoryRevision: preflight["github-main-commit.json"].json.sha,
    }),
  );
  const childRequestPath = join(outputRoot, "gradio-client-request.json");
  await writeExclusive(childRequestPath, jsonBytes(childRequest));
  await writeExclusive(
    join(outputRoot, "generation-attempt.json"),
    jsonBytes({
      schemaVersion: 1,
      status: "single_anonymous_generation_started",
      startedAt: now().toISOString(),
      plannedGenerationCalls: 1,
      retriesPermitted: false,
      seedLoop: false,
      request: exactRequest,
      spaceRevision: spaceMetadata.sha,
    }),
  );

  let childResult;
  let envelope;
  try {
    childResult = await pythonRunner(childRequestPath, GENERATION_TIMEOUT_MS);
    const stdoutArtifact = await writeExclusive(
      join(outputRoot, "gradio-client-stdout.log"),
      Buffer.from(childResult.stdout || "", "utf8"),
    );
    const stderrArtifact = await writeExclusive(
      join(outputRoot, "gradio-client-stderr.log"),
      Buffer.from(childResult.stderr || "", "utf8"),
    );
    envelope = lastJsonLine(childResult.stdout || "");
    const envelopeArtifact = await writeExclusive(
      join(outputRoot, "generation-response.json"),
      jsonBytes({
        ...envelope,
        process: {
          exitCode: childResult.code,
          signal: childResult.signal,
          stdoutTruncated: childResult.stdoutTruncated,
          stderrTruncated: childResult.stderrTruncated,
          stdout: stdoutArtifact,
          stderr: stderrArtifact,
        },
      }),
    );
    if (
      childResult.code !== 0 ||
      envelope?.ok !== true ||
      envelope?.anonymous !== true ||
      envelope?.authorizationHeaderPresent !== false ||
      envelope?.generationSubmitCount !== 1 ||
      envelope?.retries !== 0
    ) {
      fail(`Dia2 anonymous generation failed: ${safeError(envelope?.error || childResult.stderr)}`);
    }
    envelope.responseArtifact = envelopeArtifact;
  } catch (error) {
    const failure = {
      status: "generation_failed_no_retry",
      evidenceClass: "private_synthetic_audio_input_preparation",
      path: projectPath(AUDIO_PATH),
      generationCallCount: envelope?.generationSubmitCount ?? 1,
      generationRetries: 0,
      listeningQaCallCount: 0,
      listeningQaRetries: 0,
      eligibleForProviderComparison: false,
      error: safeError(error),
    };
    await writeExclusive(join(outputRoot, "failure.json"), jsonBytes(failure));
    await updateFixtureAudio(fixture, failure);
    throw error;
  }

  const downloadedPath = outputAudioPath(envelope.result);
  const downloadedRelative = relative(downloadRoot, downloadedPath);
  if (
    !downloadedRelative ||
    isAbsolute(downloadedRelative) ||
    downloadedRelative.split(/[\\/]/).includes("..")
  ) {
    fail("Gradio client downloaded audio outside the private evidence directory");
  }
  const audioBytes = await readFile(downloadedPath);
  const wav = parseProviderWav(audioBytes);
  const audioArtifact = await writeExclusive(
    resolve(outputRoot, "un007-dia2-sprint-v1.wav"),
    audioBytes,
  );
  const durationInTargetWindow =
    wav.durationMs >= fixture.renderPlan.targetDurationMs.minimum &&
    wav.durationMs <= fixture.renderPlan.targetDurationMs.maximum;

  let qa;
  try {
    qa = await evaluateAudioOnce({
      audioBytes,
      wav,
      outputRoot,
      fetchImpl: qaFetchImpl,
      now,
    });
  } catch (error) {
    const failure = {
      status: "listening_qa_failed_no_retry",
      evidenceClass: "private_synthetic_audio_input_preparation",
      ...audioArtifact,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      durationInTargetWindow,
      generationCallCount: 1,
      generationRetries: 0,
      listeningQaCallCount: 1,
      listeningQaRetries: 0,
      eligibleForProviderComparison: false,
      error: safeError(error),
    };
    await writeExclusive(join(outputRoot, "qa-failure.json"), jsonBytes(failure));
    await updateFixtureAudio(fixture, failure);
    throw error;
  }

  const eligible = durationInTargetWindow && qa.eligible;
  const sourceAudio = {
    status: eligible ? "perceptual_listening_accepted" : "rejected_no_retry",
    evidenceClass: "private_synthetic_audio_input_preparation",
    ...audioArtifact,
    durationMs: Math.round(wav.durationMs * 1000) / 1000,
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bitsPerSample: wav.bitsPerSample,
    encoding: wav.encoding,
    durationInTargetWindow,
    generator: projectPath(MODULE_PATH),
    fixtureSha256AtGeneration: sha256(fixtureBytes),
    generation: {
      provider: "nari-labs-dia2",
      model: "nari-labs/Dia2-2B",
      spaceRevision: spaceMetadata.sha,
      runtimeRevision: spaceMetadata.runtime?.sha || null,
      hardware: spaceMetadata.runtime?.hardware?.current || null,
      anonymous: true,
      gradioClientVersion: envelope.gradioClientVersion,
      callCount: 1,
      retries: 0,
      seedLoop: false,
      request: exactRequest,
      response: envelope.responseArtifact,
      queueStatuses: envelope.queueStatuses,
    },
    provenance: {
      license: "Apache-2.0",
      repository: "https://github.com/nari-labs/dia2",
      officialRepositoryRevision: preflight["github-main-commit.json"].json.sha,
      voicePrefixes: prefixArtifacts,
      gradioSchema: preflight["gradio-api-info.json"].artifact,
      openApi: preflight["gradio-openapi.json"].artifact,
      spaceMetadata: preflight["space-metadata.json"].artifact,
    },
    listeningQa: {
      provider: "google-gemini",
      model: QA_MODEL,
      callCount: 1,
      retries: 0,
      thresholds: QA_THRESHOLDS,
      scores: Object.fromEntries(
        Object.entries(qa.assessment.scores).map(([name, item]) => [name, item.score]),
      ),
      semanticVerdict: qa.assessment.acceptableAsRealOfficeMeeting,
      eligible: qa.eligible,
      benchmarkShapedWording: qa.assessment.benchmarkShapedWording,
      purelySequentialReadAloudDelivery: qa.assessment.purelySequentialReadAloudDelivery,
      clearlyAudibleCompletion: qa.assessment.clearlyAudibleCompletion,
      criticalFailures: qa.assessment.criticalFailures,
      verdictReason: qa.assessment.verdictReason,
      assessment: qa.assessmentArtifact,
      rawResponse: qa.rawArtifact,
    },
    eligibleForProviderComparison: eligible,
    generationRetries: 0,
    listeningQaRetries: 0,
  };
  await updateFixtureAudio(fixture, sourceAudio);
  const manifestArtifact = await writeExclusive(
    join(outputRoot, "manifest.json"),
    jsonBytes({
      schemaVersion: 1,
      kind: "un007_dia2_realistic_fixture_v1",
      generatedAt: now().toISOString(),
      status: sourceAudio.status,
      acceptanceScope: "Realistic comparison-input admission only; no provider or real-Meet claim.",
      sourceAudio,
      referenceGroundTruth: fixture.referenceGroundTruth,
    }),
  );
  return { sourceAudio, manifestArtifact };
}

async function main() {
  if (process.argv.length !== 2) fail("This one-shot Dia2 generator accepts no arguments");
  const result = await generateDia2Sprint();
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.sourceAudio.eligibleForProviderComparison,
        status: result.sourceAudio.status,
        audio: {
          path: result.sourceAudio.path,
          sha256: result.sourceAudio.sha256,
          byteLength: result.sourceAudio.byteLength,
          durationMs: result.sourceAudio.durationMs,
          sampleRate: result.sourceAudio.sampleRate,
        },
        listeningQa: result.sourceAudio.listeningQa,
        manifest: result.manifestArtifact,
      },
      null,
      2,
    )}\n`,
  );
  if (!result.sourceAudio.eligibleForProviderComparison) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, status: "dia2_fixture_failed", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
