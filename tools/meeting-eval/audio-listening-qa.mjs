/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parsePcm16MonoWav } from "../transcription-eval/evaluate.mjs";

export const DEFAULT_MODEL = "gemini-3.8-flash";
export const DEFAULT_CREDENTIAL_PATH = "secrets/gemini_api_key/api_key.txt";
export const MAX_INLINE_REQUEST_BYTES = 20 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

export const SCORE_DIMENSIONS = Object.freeze([
  "turnSpacing",
  "pauseNaturalness",
  "prosody",
  "pacing",
  "overlapRealism",
  "spontaneity",
  "avoidanceOfRepeatedTestShapedWording",
  "avoidanceOfScriptedness",
  "aliasAddressingNaturalness",
  "overallRealism",
]);

export const LISTENING_PROMPT = `You are performing perceptual listening QA on a generated meeting-audio fixture.

Listen to the complete attached WAV itself. Do not infer quality from a transcript, filename, generation plan, metadata, or what a fixture was intended to sound like. Judge only what is actually audible.

The acceptance target is a believable ordinary office meeting: distinct people speaking conversationally, natural hesitation and turn-taking, varied sentence rhythm and prosody, credible pauses, occasional organic overlap or interruption when present, and requests addressed to the meeting assistant through its human alias (for example, "John") rather than conspicuous test commands. A technically clear recording can still fail if it sounds staged, tightly concatenated, read from a script, robotic, repetitive, or designed to force exact tool outcomes.

Evaluate all of these dimensions on a 0-10 scale and explain each score using audible evidence: turn spacing, pause naturalness, prosody, pacing, overlap realism, spontaneity, avoidance of repeated/test-shaped wording, avoidance of scriptedness, alias/addressing naturalness, and overall realism. Include timestamped examples from across the recording. Specifically call out turns that start too quickly after one another, flat or synthetic delivery, mirrored command/correction language, implausibly explicit instructions, and unnatural use or absence of a human alias.

Set acceptableAsRealOfficeMeeting to true only if this exact audio is realistic enough to use as the decisive conversational-quality fixture for an end-to-end UsefulNote meeting evaluation. Do not soften the verdict because the content is understandable or because it exercises useful edge cases.

Return only JSON matching the requested schema. Never provide a full transcript.`;

const RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        SCORE_DIMENSIONS.map((dimension) => [
          dimension,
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
      required: [...SCORE_DIMENSIONS],
    },
    timestampedExamples: {
      type: "array",
      items: {
        type: "object",
        properties: {
          timestampMs: { type: "integer" },
          dimension: { type: "string" },
          observation: { type: "string" },
        },
        required: ["timestampMs", "dimension", "observation"],
      },
    },
    aliasAddressing: {
      type: "object",
      properties: {
        observedAlias: { type: "string" },
        directlyAddressed: { type: "boolean" },
        description: { type: "string" },
      },
      required: ["observedAlias", "directlyAddressed", "description"],
    },
    criticalFailures: { type: "array", items: { type: "string" } },
    acceptableAsRealOfficeMeeting: { type: "boolean" },
    verdictReason: { type: "string" },
    audioEvidenceBasis: { type: "string" },
  },
  required: [
    "scores",
    "timestampedExamples",
    "aliasAddressing",
    "criticalFailures",
    "acceptableAsRealOfficeMeeting",
    "verdictReason",
    "audioEvidenceBasis",
  ],
});

const MODULE_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "..", "..");
export const DEFAULT_EVIDENCE_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "audio-listening-qa",
);

function fail(message) {
  throw new Error(message);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function round(value, places = 3) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function text(value, label, maxLength = 6000) {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be nonempty text`);
  if (value.length > maxLength) fail(`${label} exceeds ${maxLength} characters`);
  return value.trim();
}

function projectPath(absolutePath, projectRoot = PROJECT_ROOT) {
  const value = relative(projectRoot, absolutePath);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Audio input must be a file inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

function safeModelFilePart(model) {
  const value = model.replace(/[^A-Za-z0-9._-]/g, "-");
  if (!value || value.length > 100) fail("Model name is invalid");
  return value;
}

function evidenceFilename(audioSha256, model) {
  return `audio-sha256-${audioSha256}.${safeModelFilePart(model)}.json`;
}

function requireAssessment(value, durationMs) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Gemini listening response must be a JSON object");
  }
  if (!value.scores || typeof value.scores !== "object" || Array.isArray(value.scores)) {
    fail("Gemini listening response is missing scores");
  }

  const scores = {};
  for (const dimension of SCORE_DIMENSIONS) {
    const item = value.scores[dimension];
    const score = Number(item?.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      fail(`Gemini listening score ${dimension} must be between 0 and 10`);
    }
    scores[dimension] = {
      score: round(score, 2),
      description: text(item?.description, `scores.${dimension}.description`, 2000),
    };
  }

  if (!Array.isArray(value.timestampedExamples) || value.timestampedExamples.length < 3) {
    fail("Gemini listening response needs at least three timestamped examples");
  }
  if (value.timestampedExamples.length > 30) {
    fail("Gemini listening response has too many timestamped examples");
  }
  const timestampedExamples = value.timestampedExamples.map((item, index) => {
    const timestampMs = Number(item?.timestampMs);
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs + 1000) {
      fail(`timestampedExamples[${index}].timestampMs is outside the WAV duration`);
    }
    return {
      timestampMs,
      dimension: text(item?.dimension, `timestampedExamples[${index}].dimension`, 100),
      observation: text(item?.observation, `timestampedExamples[${index}].observation`, 1500),
    };
  });

  const alias = value.aliasAddressing;
  if (!alias || typeof alias !== "object" || Array.isArray(alias)) {
    fail("Gemini listening response is missing aliasAddressing");
  }
  if (typeof alias.observedAlias !== "string" || alias.observedAlias.length > 100) {
    fail("aliasAddressing.observedAlias must be bounded text or an empty string");
  }
  if (typeof alias.directlyAddressed !== "boolean") {
    fail("aliasAddressing.directlyAddressed must be boolean");
  }

  if (!Array.isArray(value.criticalFailures) || value.criticalFailures.length > 30) {
    fail("criticalFailures must be a bounded array");
  }
  const criticalFailures = value.criticalFailures.map((item, index) =>
    text(item, `criticalFailures[${index}]`, 1500),
  );
  if (typeof value.acceptableAsRealOfficeMeeting !== "boolean") {
    fail("acceptableAsRealOfficeMeeting must be boolean");
  }

  return {
    scores,
    timestampedExamples,
    aliasAddressing: {
      observedAlias: alias.observedAlias.trim(),
      directlyAddressed: alias.directlyAddressed,
      description: text(alias.description, "aliasAddressing.description", 2000),
    },
    criticalFailures,
    acceptableAsRealOfficeMeeting: value.acceptableAsRealOfficeMeeting,
    verdictReason: text(value.verdictReason, "verdictReason", 3000),
    audioEvidenceBasis: text(value.audioEvidenceBasis, "audioEvidenceBasis", 2000),
  };
}

function responseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const joined = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!joined) fail("Gemini returned no listening assessment text");
  return joined;
}

function parseJsonText(value) {
  const trimmed = value.trim();
  const unwrapped = trimmed.startsWith("```json")
    ? trimmed.slice(7, trimmed.endsWith("```") ? -3 : undefined).trim()
    : trimmed;
  try {
    return JSON.parse(unwrapped);
  } catch {
    fail("Gemini listening assessment was not valid JSON");
  }
}

function safeUsageMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const allowed = [
    "promptTokenCount",
    "candidatesTokenCount",
    "totalTokenCount",
    "thoughtsTokenCount",
  ];
  const output = {};
  for (const key of allowed) {
    if (Number.isFinite(value[key])) output[key] = value[key];
  }
  return Object.keys(output).length ? output : null;
}

function createRequest(audioBytes) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: LISTENING_PROMPT },
          {
            inlineData: {
              mimeType: "audio/wav",
              data: audioBytes.toString("base64"),
            },
          },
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

export async function evaluateAudioListeningQa({
  audioPath,
  projectRoot = PROJECT_ROOT,
  evidenceRoot = DEFAULT_EVIDENCE_ROOT,
  credentialPath = resolve(projectRoot, DEFAULT_CREDENTIAL_PATH),
  model = DEFAULT_MODEL,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof audioPath !== "string" || !audioPath.trim()) fail("audioPath is required");
  if (typeof fetchImpl !== "function") fail("fetchImpl must be a function");
  const resolvedAudioPath = resolve(projectRoot, audioPath);
  const resolvedEvidenceRoot = resolve(evidenceRoot);
  const resolvedCredentialPath = resolve(credentialPath);
  const [audioBytes, credentialBytes] = await Promise.all([
    readFile(resolvedAudioPath),
    readFile(resolvedCredentialPath),
  ]);
  const apiKey = credentialBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key file is empty");
  const wav = parsePcm16MonoWav(audioBytes);
  const request = createRequest(audioBytes);
  const serializedRequest = JSON.stringify(request);
  if (Buffer.byteLength(serializedRequest) >= MAX_INLINE_REQUEST_BYTES) {
    fail("Inline Gemini request is 20MB or larger; use the Files API instead");
  }

  const startedAt = now();
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: serializedRequest,
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  const completedAt = now();
  if (!response?.ok) {
    fail(`Gemini listening evaluation failed with HTTP ${response?.status || "unknown"}`);
  }
  const providerResponse = await response.json();
  const assessment = requireAssessment(
    parseJsonText(responseText(providerResponse)),
    wav.durationMs,
  );
  const record = {
    schemaVersion: 1,
    kind: "audio_listening_qa",
    createdAt: completedAt.toISOString(),
    evidenceClass: "private_model_perceptual_listening_diagnostic",
    acceptanceScope:
      "Generated-fixture realism only; this does not complete a real-Google-Meet milestone.",
    evaluator: {
      provider: "google-gemini",
      model,
      api: "GenerateContent",
      transport: "inline WAV bytes",
      retries: 0,
    },
    audio: {
      path: projectPath(resolvedAudioPath, projectRoot),
      sha256: wav.sha256,
      byteLength: wav.byteLength,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
    },
    request: {
      sentAt: startedAt.toISOString(),
      promptSha256: sha256(Buffer.from(LISTENING_PROMPT, "utf8")),
      requestByteLength: Buffer.byteLength(serializedRequest),
      inlineAudioByteLength: audioBytes.length,
      mimeType: "audio/wav",
    },
    response: {
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      finishReason: providerResponse?.candidates?.[0]?.finishReason || null,
      usageMetadata: safeUsageMetadata(providerResponse?.usageMetadata),
    },
    assessment,
  };

  const serializedRecord = `${JSON.stringify(record, null, 2)}\n`;
  if (serializedRecord.includes(apiKey)) fail("Refusing to persist a credential-bearing result");
  await mkdir(resolvedEvidenceRoot, { recursive: true });
  const outputPath = resolve(resolvedEvidenceRoot, evidenceFilename(wav.sha256, model));
  await writeFile(outputPath, serializedRecord, { encoding: "utf8", flag: "wx" });
  return { record, outputPath };
}

async function readMatchingRecords(evidenceRoot) {
  let entries;
  try {
    entries = await readdir(evidenceRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      records.push(JSON.parse(await readFile(resolve(evidenceRoot, entry.name), "utf8")));
    } catch {
      // An unrelated or interrupted private record cannot satisfy acceptance.
    }
  }
  return records;
}

export async function checkAudioListeningQa({
  audioPath,
  projectRoot = PROJECT_ROOT,
  evidenceRoot = DEFAULT_EVIDENCE_ROOT,
  model = null,
} = {}) {
  if (typeof audioPath !== "string" || !audioPath.trim()) fail("audioPath is required");
  const resolvedAudioPath = resolve(projectRoot, audioPath);
  const audioBytes = await readFile(resolvedAudioPath);
  const wav = parsePcm16MonoWav(audioBytes);
  const records = await readMatchingRecords(resolve(evidenceRoot));
  const matching = records.find(
    (record) =>
      record?.schemaVersion === 1 &&
      record?.kind === "audio_listening_qa" &&
      record?.audio?.sha256 === wav.sha256 &&
      record?.audio?.byteLength === wav.byteLength &&
      record?.audio?.durationMs === wav.durationMs &&
      (!model || record?.evaluator?.model === model),
  );
  if (!matching) fail(`No hash-matching listening QA exists for ${wav.sha256}`);
  if (matching?.assessment?.acceptableAsRealOfficeMeeting !== true) {
    fail(`Listening QA rejected audio ${wav.sha256}`);
  }
  return {
    ok: true,
    audioSha256: wav.sha256,
    model: matching.evaluator.model,
    acceptableAsRealOfficeMeeting: true,
  };
}

export const HELP = `UsefulNote generated-audio perceptual listening QA

  node tools/meeting-eval/audio-listening-qa.mjs evaluate --audio <project WAV path>
  node tools/meeting-eval/audio-listening-qa.mjs check --audio <project WAV path>

evaluate makes exactly one Gemini GenerateContent request with the actual inline
WAV bytes and writes a private SHA-bound result. check exits nonzero unless that
exact WAV has a true acceptableAsRealOfficeMeeting listening verdict.
`;

export function parseCliArgs(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const mode = argv[0];
  if (!new Set(["evaluate", "check"]).has(mode)) fail("Mode must be evaluate or check");
  const options = { mode };
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value) fail(`${flag} needs a value`);
    if (flag === "--audio") options.audioPath = value;
    else if (flag === "--model") options.model = value;
    else if (flag === "--evidence-root") options.evidenceRoot = resolve(PROJECT_ROOT, value);
    else if (flag === "--credential") options.credentialPath = resolve(PROJECT_ROOT, value);
    else fail(`Unknown option: ${flag}`);
  }
  if (!options.audioPath) fail("--audio is required");
  if (mode === "check" && options.credentialPath) fail("check mode does not read credentials");
  return options;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.mode === "check") {
    const result = await checkAudioListeningQa(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const { record, outputPath } = await evaluateAudioListeningQa(options);
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        outputPath: projectPath(outputPath),
        audioSha256: record.audio.sha256,
        model: record.evaluator.model,
        scores: Object.fromEntries(
          Object.entries(record.assessment.scores).map(([key, value]) => [key, value.score]),
        ),
        acceptableAsRealOfficeMeeting: record.assessment.acceptableAsRealOfficeMeeting,
      },
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, stage: "audio_listening_qa", error: error.message })}\n`,
    );
    process.exitCode = 1;
  });
}
