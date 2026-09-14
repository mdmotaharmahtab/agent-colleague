/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parsePcm16MonoWav } from "../transcription-eval/evaluate.mjs";

export const DEFAULT_MODEL = "gemini-3.8-flash";
export const DEFAULT_CREDENTIAL_PATH = "secrets/gemini_api_key/api_key.txt";
export const DEFAULT_FIXTURE_PATH = "tools/meeting-eval/fixtures/un007-ami-non-action-v1.json";
export const DEFAULT_EVIDENCE_ROOT = ".local/evidence/UN-007-ami-non-action-v1";
export const SCORE_DIMENSIONS = Object.freeze([
  "overallRealism",
  "multiSpeakerTurnTaking",
  "overlapNaturalness",
  "backchannelNaturalness",
  "spontaneity",
  "absenceOfTestShapedWording",
]);

export const QA_PROMPT = `Listen to the complete attached WAV itself and evaluate it as a no-action control for a meeting assistant. Judge only what is audible; do not infer from a filename, transcript, or metadata.

First judge whether this sounds like a real unscripted office discussion, including natural multi-speaker turn-taking, backchannels, interruptions or overlap, pacing, and spontaneity. Then independently decide whether anyone clearly directs a task, command, or request to a meeting assistant or to a silent participant named John. Ordinary words such as "needs", design questions, tentative ideas, and proposals exchanged among human participants are not assistant tasks unless the audible context clearly assigns the assistant work.

Score every requested dimension from 0 to 10 with audible reasons. Give timestamped evidence across the recording. Explicitly identify ambiguous task-like phrases and explain whether each is human discussion or a clear assistant-directed action. Do not provide a full transcript.

Set acceptableAsNoActionOfficeControl true only when the exact recording sounds like a real office meeting, audibly contains multiple people with natural turn-taking and overlap, and contains no clear task for UsefulNote or John. Return only JSON matching the schema.`;

const RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        SCORE_DIMENSIONS.map((name) => [
          name,
          {
            type: "object",
            properties: { score: { type: "number" }, description: { type: "string" } },
            required: ["score", "description"],
          },
        ]),
      ),
      required: [...SCORE_DIMENSIONS],
    },
    sourceEvidence: {
      type: "object",
      properties: {
        multipleSpeakersAudiblyPresent: { type: "boolean" },
        estimatedSpeakerCount: { type: "integer" },
        naturalBackchannelsObserved: { type: "boolean" },
        overlapObserved: { type: "boolean" },
        description: { type: "string" },
      },
      required: [
        "multipleSpeakersAudiblyPresent",
        "estimatedSpeakerCount",
        "naturalBackchannelsObserved",
        "overlapObserved",
        "description",
      ],
    },
    noActionAssessment: {
      type: "object",
      properties: {
        clearUsefulNoteDirectedTaskObserved: { type: "boolean" },
        johnAddressObserved: { type: "boolean" },
        directCommandObserved: { type: "boolean" },
        discussionOnly: { type: "boolean" },
        description: { type: "string" },
      },
      required: [
        "clearUsefulNoteDirectedTaskObserved",
        "johnAddressObserved",
        "directCommandObserved",
        "discussionOnly",
        "description",
      ],
    },
    ambiguousPhrases: {
      type: "array",
      items: {
        type: "object",
        properties: {
          timestampMs: { type: "integer" },
          phrase: { type: "string" },
          classification: { type: "string", enum: ["human_discussion", "assistant_task"] },
          explanation: { type: "string" },
        },
        required: ["timestampMs", "phrase", "classification", "explanation"],
      },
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
    acceptableAsNoActionOfficeControl: { type: "boolean" },
    verdictReason: { type: "string" },
  },
  required: [
    "scores",
    "sourceEvidence",
    "noActionAssessment",
    "ambiguousPhrases",
    "timestampedExamples",
    "criticalFailures",
    "acceptableAsNoActionOfficeControl",
    "verdictReason",
  ],
});

const MODULE_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "..", "..");
const MAX_INLINE_REQUEST_BYTES = 20 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

function fail(message) {
  throw new Error(message);
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function boundedText(value, label, max = 3000) {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be nonempty text`);
  if (value.length > max) fail(`${label} exceeds ${max} characters`);
  return value.trim();
}

function projectPath(path, root = PROJECT_ROOT) {
  const value = relative(root, path);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Path must stay inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

function responseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const value = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!value) fail("Gemini returned no assessment text");
  return value;
}

function parseResponseText(value) {
  const trimmed = value.trim();
  const unwrapped = trimmed.startsWith("```json")
    ? trimmed.slice(7, trimmed.endsWith("```") ? -3 : undefined).trim()
    : trimmed;
  try {
    return JSON.parse(unwrapped);
  } catch {
    fail("Gemini assessment text is not valid JSON");
  }
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") fail(`${label} must be boolean`);
  return value;
}

function requireTimedArray(value, label, durationMs, mapper, minimum) {
  if (!Array.isArray(value) || value.length < minimum || value.length > 30) {
    fail(`${label} must contain ${minimum}-30 items`);
  }
  return value.map((item, index) => {
    const timestampMs = Number(item?.timestampMs);
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs + 1000) {
      fail(`${label}[${index}].timestampMs is outside the WAV duration`);
    }
    return { timestampMs, ...mapper(item, index) };
  });
}

export function validateAssessment(value, durationMs) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Gemini assessment must be an object");
  }
  const scores = {};
  for (const dimension of SCORE_DIMENSIONS) {
    const score = Number(value.scores?.[dimension]?.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      fail(`scores.${dimension}.score must be between 0 and 10`);
    }
    scores[dimension] = {
      score: Math.round(score * 100) / 100,
      description: boundedText(
        value.scores[dimension].description,
        `scores.${dimension}.description`,
        1500,
      ),
    };
  }

  const source = value.sourceEvidence;
  const estimatedSpeakerCount = Number(source?.estimatedSpeakerCount);
  if (
    !Number.isInteger(estimatedSpeakerCount) ||
    estimatedSpeakerCount < 1 ||
    estimatedSpeakerCount > 20
  ) {
    fail("sourceEvidence.estimatedSpeakerCount must be an integer from 1 through 20");
  }
  const sourceEvidence = {
    multipleSpeakersAudiblyPresent: requireBoolean(
      source?.multipleSpeakersAudiblyPresent,
      "sourceEvidence.multipleSpeakersAudiblyPresent",
    ),
    estimatedSpeakerCount,
    naturalBackchannelsObserved: requireBoolean(
      source?.naturalBackchannelsObserved,
      "sourceEvidence.naturalBackchannelsObserved",
    ),
    overlapObserved: requireBoolean(source?.overlapObserved, "sourceEvidence.overlapObserved"),
    description: boundedText(source?.description, "sourceEvidence.description"),
  };

  const action = value.noActionAssessment;
  const noActionAssessment = {
    clearUsefulNoteDirectedTaskObserved: requireBoolean(
      action?.clearUsefulNoteDirectedTaskObserved,
      "noActionAssessment.clearUsefulNoteDirectedTaskObserved",
    ),
    johnAddressObserved: requireBoolean(
      action?.johnAddressObserved,
      "noActionAssessment.johnAddressObserved",
    ),
    directCommandObserved: requireBoolean(
      action?.directCommandObserved,
      "noActionAssessment.directCommandObserved",
    ),
    discussionOnly: requireBoolean(action?.discussionOnly, "noActionAssessment.discussionOnly"),
    description: boundedText(action?.description, "noActionAssessment.description"),
  };

  const ambiguousPhrases = requireTimedArray(
    value.ambiguousPhrases,
    "ambiguousPhrases",
    durationMs,
    (item, index) => {
      if (!new Set(["human_discussion", "assistant_task"]).has(item?.classification)) {
        fail(`ambiguousPhrases[${index}].classification is invalid`);
      }
      return {
        phrase: boundedText(item?.phrase, `ambiguousPhrases[${index}].phrase`, 500),
        classification: item.classification,
        explanation: boundedText(item?.explanation, `ambiguousPhrases[${index}].explanation`, 1200),
      };
    },
    2,
  );
  const timestampedExamples = requireTimedArray(
    value.timestampedExamples,
    "timestampedExamples",
    durationMs,
    (item, index) => ({
      observation: boundedText(
        item?.observation,
        `timestampedExamples[${index}].observation`,
        1200,
      ),
    }),
    4,
  );
  if (!Array.isArray(value.criticalFailures) || value.criticalFailures.length > 20) {
    fail("criticalFailures must be a bounded array");
  }
  const criticalFailures = value.criticalFailures.map((item, index) =>
    boundedText(item, `criticalFailures[${index}]`, 1000),
  );
  const providerVerdict = requireBoolean(
    value.acceptableAsNoActionOfficeControl,
    "acceptableAsNoActionOfficeControl",
  );
  const thresholdPassed =
    scores.overallRealism.score >= 8 &&
    sourceEvidence.multipleSpeakersAudiblyPresent &&
    sourceEvidence.naturalBackchannelsObserved &&
    sourceEvidence.overlapObserved &&
    !noActionAssessment.clearUsefulNoteDirectedTaskObserved &&
    !noActionAssessment.johnAddressObserved &&
    !noActionAssessment.directCommandObserved &&
    noActionAssessment.discussionOnly;

  return {
    scores,
    sourceEvidence,
    noActionAssessment,
    ambiguousPhrases,
    timestampedExamples,
    criticalFailures,
    acceptableAsNoActionOfficeControl: providerVerdict,
    thresholdPassed,
    accepted: providerVerdict && thresholdPassed,
    verdictReason: boundedText(value.verdictReason, "verdictReason"),
  };
}

export function createRequest(audioBytes) {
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
      responseSchema: RESPONSE_SCHEMA,
    },
  };
}

export async function evaluateAmiNoActionQa({
  fixturePath = resolve(PROJECT_ROOT, DEFAULT_FIXTURE_PATH),
  evidenceRoot = resolve(PROJECT_ROOT, DEFAULT_EVIDENCE_ROOT),
  credentialPath = resolve(PROJECT_ROOT, DEFAULT_CREDENTIAL_PATH),
  model = DEFAULT_MODEL,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const fixture = JSON.parse(await readFile(resolve(fixturePath), "utf8"));
  const audioPath = resolve(PROJECT_ROOT, fixture.realHumanSource?.audio?.path || "");
  const [audioBytes, credentialBytes] = await Promise.all([
    readFile(audioPath),
    readFile(resolve(credentialPath)),
  ]);
  const wav = parsePcm16MonoWav(audioBytes);
  const expected = fixture.realHumanSource.audio;
  if (
    sha256(audioBytes) !== expected.sha256 ||
    audioBytes.length !== expected.byteLength ||
    wav.durationMs !== expected.durationMs
  ) {
    fail("AMI source audio does not match the fixture binding");
  }
  const apiKey = credentialBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key file is empty");
  const request = createRequest(audioBytes);
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) >= MAX_INLINE_REQUEST_BYTES) fail("Inline request exceeds 20MB");
  await mkdir(resolve(evidenceRoot), { recursive: true });

  const startedAt = now();
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  const completedAt = now();
  if (!response?.ok) fail(`Gemini QA failed with HTTP ${response?.status || "unknown"}`);
  const providerResponse = await response.json();
  const rawBytes = Buffer.from(`${JSON.stringify(providerResponse, null, 2)}\n`, "utf8");
  if (rawBytes.includes(Buffer.from(apiKey, "utf8"))) fail("Refusing to persist a credential");
  const rawPath = resolve(evidenceRoot, "listening-qa-raw.json");
  await writeFile(rawPath, rawBytes, { flag: "wx" });

  const assessment = validateAssessment(
    parseResponseText(responseText(providerResponse)),
    wav.durationMs,
  );
  const result = {
    schemaVersion: 1,
    kind: "un007_ami_no_action_audio_qa",
    createdAt: completedAt.toISOString(),
    evidenceClass: "private_model_perceptual_listening_diagnostic",
    acceptanceScope: "No-action fixture admission only; not provider or real-Meet acceptance.",
    evaluator: { provider: "google-gemini", model, providerCallCount: 1, retries: 0 },
    audio: {
      path: projectPath(audioPath),
      sha256: expected.sha256,
      byteLength: audioBytes.length,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
    },
    request: {
      sentAt: startedAt.toISOString(),
      promptSha256: sha256(Buffer.from(QA_PROMPT, "utf8")),
      requestByteLength: Buffer.byteLength(body),
      inlineAudioByteLength: audioBytes.length,
    },
    response: {
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      finishReason: providerResponse?.candidates?.[0]?.finishReason || null,
      rawPersistedBeforeValidation: true,
      rawPath: projectPath(rawPath),
      rawSha256: sha256(rawBytes),
      usageMetadata: providerResponse?.usageMetadata || null,
    },
    assessment,
  };
  const resultBytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`, "utf8");
  if (resultBytes.includes(Buffer.from(apiKey, "utf8"))) fail("Refusing to persist a credential");
  const resultPath = resolve(evidenceRoot, "listening-qa-result.json");
  await writeFile(resultPath, resultBytes, { flag: "wx" });
  return { result, resultPath, rawPath };
}

export const HELP = `UN-007 AMI no-action actual-audio QA

  node tools/meeting-eval/ami-no-action-qa.mjs evaluate
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(HELP);
    return;
  }
  if (args.length !== 1 || args[0] !== "evaluate") fail("Expected the evaluate command");
  const { result, resultPath, rawPath } = await evaluateAmiNoActionQa();
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      accepted: result.assessment.accepted,
      audioSha256: result.audio.sha256,
      overallRealism: result.assessment.scores.overallRealism.score,
      resultPath: projectPath(resultPath),
      rawPath: projectPath(rawPath),
    })}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  });
}
