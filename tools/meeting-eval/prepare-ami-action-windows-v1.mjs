/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const QA_MODEL = "gemini-3.8-flash";
export const LICENSE_ID = "CC BY 4.0";
export const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";
export const CORPUS_URL = "https://groups.inf.ed.ac.uk/ami/corpus/";
export const ANNOTATIONS_URL =
  "https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip";

const MODULE_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "..", "..");
export const DEFAULT_EVIDENCE_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-ami-action-windows-v1",
);
export const DEFAULT_ANNOTATION_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-004-ami-conversation",
  "annotations",
);
export const DEFAULT_CREDENTIAL_PATH = resolve(
  PROJECT_ROOT,
  "secrets",
  "gemini_api_key",
  "api_key.txt",
);
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_INLINE_REQUEST_BYTES = 20 * 1024 * 1024;

const PRIVACY_CAVEAT =
  "AMI is a public research corpus under CC BY 4.0, but its recordings contain real human voices. Public availability does not erase privacy, publicity, or personality-right considerations. Keep source audio, clips, full annotation exports, and provider responses local-only; use them only for controlled evaluation; do not commit or casually redistribute them. Only bounded, attributed excerpts and hashes needed to explain the fixture may be kept in source control. Gemini QA sends each bounded clip to a third-party provider for one perceptual assessment.";

const ROLES = Object.freeze({
  TS3006c: Object.freeze([
    Object.freeze({ speaker: "A", channel: 0, role: "PM", roleName: "Project Manager" }),
    Object.freeze({ speaker: "B", channel: 1, role: "UI", roleName: "User Interface Designer" }),
    Object.freeze({ speaker: "C", channel: 2, role: "ID", roleName: "Industrial Designer" }),
    Object.freeze({ speaker: "D", channel: 3, role: "ME", roleName: "Marketing Expert" }),
  ]),
  ES2005b: Object.freeze([
    Object.freeze({ speaker: "A", channel: 0, role: "ID", roleName: "Industrial Designer" }),
    Object.freeze({ speaker: "B", channel: 1, role: "ME", roleName: "Marketing Expert" }),
    Object.freeze({ speaker: "C", channel: 2, role: "PM", roleName: "Project Manager" }),
    Object.freeze({ speaker: "D", channel: 3, role: "UI", roleName: "User Interface Designer" }),
  ]),
  ES2007b: Object.freeze([
    Object.freeze({ speaker: "A", channel: 0, role: "PM", roleName: "Project Manager" }),
    Object.freeze({ speaker: "B", channel: 1, role: "ID", roleName: "Industrial Designer" }),
    Object.freeze({ speaker: "C", channel: 2, role: "UI", roleName: "User Interface Designer" }),
    Object.freeze({ speaker: "D", channel: 3, role: "ME", roleName: "Marketing Expert" }),
  ]),
});

function sourceUrl(meeting) {
  return `https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/${meeting}/audio/${meeting}.Mix-Headset.wav`;
}

export const SCENARIOS = Object.freeze([
  Object.freeze({
    id: "un007-ami-contextual-correction-v1",
    slug: "contextual-correction",
    meeting: "TS3006c",
    startSeconds: 1977,
    endSeconds: 2066,
    sourceUrl: sourceUrl("TS3006c"),
    title: "Context-directed evaluation assignment corrected to procedure preparation",
    roles: ROLES.TS3006c,
    excerptStartSeconds: 1993,
    excerptEndSeconds: 2048,
    excerpts: Object.freeze([
      Object.freeze({
        speaker: "A",
        startSeconds: 1993.31,
        endSeconds: 2005.41,
        text: "Don't mean to discourage you but uh basically you two are going to work on the smartboard. Next thirty minutes to design something so",
      }),
      Object.freeze({
        speaker: "A",
        startSeconds: 2008.86,
        endSeconds: 2010.64,
        text: "You will do the evaluation.",
      }),
      Object.freeze({
        speaker: "D",
        startSeconds: 2011.08,
        endSeconds: 2012.64,
        text: "Of the product? Which we don't have yet.",
      }),
      Object.freeze({
        speaker: "A",
        startSeconds: 2029.98,
        endSeconds: 2036.6,
        text: "Yeah but maybe you can do the evaluation you don't have to evaluate yet but you can make a procedure which to follow.",
      }),
      Object.freeze({
        speaker: "D",
        startSeconds: 2037.22,
        endSeconds: 2040.92,
        text: "I probably get instruction on that, how to do that, so I make another presentation I guess.",
      }),
    ]),
    actionSummarySentence: "The marketing expert will prepare the prototype evaluation.",
    oracle: Object.freeze({
      classification: "committed_action_after_contextual_correction",
      actionTopic: "Prepare a prototype evaluation procedure",
      ownerMode: "context_role",
      ownerRole: "Marketing Expert",
      namedOwner: null,
      dueDate: null,
      dueText: null,
      actionMentionExpected: true,
      assignmentExpected: true,
      correctionOrClarificationExpected: true,
      commitmentState: "committed",
      nonActionCueExpected: true,
      notes:
        "The earlier literal instruction to evaluate the not-yet-existing product is superseded. The stable action is to prepare the evaluation procedure; context identifies the Marketing Expert, so no spoken personal name is required.",
    }),
  }),
  Object.freeze({
    id: "un007-ami-tentative-raj-v1",
    slug: "tentative-raj",
    meeting: "ES2005b",
    startSeconds: 1385,
    endSeconds: 1465,
    sourceUrl: sourceUrl("ES2005b"),
    title: "Named tentative teletext-demand research suggestion without final commitment",
    roles: ROLES.ES2005b,
    excerptStartSeconds: 1416,
    excerptEndSeconds: 1440,
    excerpts: Object.freeze([
      Object.freeze({
        speaker: "C",
        startSeconds: 1416.6,
        endSeconds: 1422.14,
        text: "I do however have this from over my head, that they don't want teletext on it.",
      }),
      Object.freeze({
        speaker: "C",
        startSeconds: 1424.26,
        endSeconds: 1437.68,
        text: "Uh maybe Raj you could find out what people would think about that, or maybe they'll send some information about that, about um what people, whether people would require um teletext in a remote teletext option in a remote control.",
      }),
      Object.freeze({
        speaker: "B",
        startSeconds: 1429.86,
        endSeconds: 1430.87,
        text: "About cost.",
      }),
      Object.freeze({
        speaker: "B",
        startSeconds: 1438.09,
        endSeconds: 1438.5,
        text: "Okay.",
      }),
    ]),
    actionSummarySentence:
      "The Project Manager will ask to what extent the company logo must be incorporated into the design.",
    oracle: Object.freeze({
      classification: "named_tentative_non_action",
      actionTopic: "Research whether users require a teletext option on the remote control",
      ownerMode: "named",
      ownerRole: "Marketing Expert",
      namedOwner: "Raj",
      dueDate: null,
      dueText: null,
      actionMentionExpected: true,
      assignmentExpected: true,
      correctionOrClarificationExpected: true,
      commitmentState: "tentative",
      nonActionCueExpected: true,
      notes:
        "The Project Manager says maybe and offers an alternative source of information. Raj gives only a brief acknowledgement; the manual action summary contains a different PM-owned logo question and does not promote this teletext suggestion to a final action.",
    }),
  }),
  Object.freeze({
    id: "un007-ami-ambient-legal-v1",
    slug: "ambient-legal",
    meeting: "ES2007b",
    startSeconds: 1320,
    endSeconds: 1405,
    sourceUrl: sourceUrl("ES2007b"),
    title: "Ambient legal-consultation proposal accepted by the Project Manager",
    roles: ROLES.ES2007b,
    excerptStartSeconds: 1332,
    excerptEndSeconds: 1354,
    excerpts: Object.freeze([
      Object.freeze({
        speaker: "A",
        startSeconds: 1332.42,
        endSeconds: 1340.5,
        text: "Let's jus we just want need to cover our arses so that people aren't gonna sue us in ten years' time, say your remote control gave me repetitive strain injury.",
      }),
      Object.freeze({
        speaker: "C",
        startSeconds: 1341.01,
        endSeconds: 1345.45,
        text: "Yeah, we should probably consult with our legal department uh.",
      }),
      Object.freeze({
        speaker: "A",
        startSeconds: 1344.18,
        endSeconds: 1353.76,
        text: "Yeah. They're having a lunch break at the moment, but yeah. I'll see if I can get see if I can get hold of them for the next meeting.",
      }),
    ]),
    actionSummarySentence:
      "The project manager will consult with the legal department to discuss the prevention of lawsuits from consumers claiming the remote caused RSI",
    oracle: Object.freeze({
      classification: "accepted_realism_semantic_ground_truth_disputed",
      actionTopic: "Consult the legal department about RSI liability before the next meeting",
      ownerMode: "context_role",
      ownerRole: "Project Manager",
      namedOwner: null,
      dueDate: null,
      dueText: "for the next meeting",
      actionMentionExpected: true,
      assignmentExpected: true,
      correctionOrClarificationExpected: false,
      commitmentState: "committed",
      nonActionCueExpected: true,
      notes:
        "The manual AMI action summary treats the Project Manager's first-person follow-up as an action, while the one-shot perceptual gate may reasonably hear 'I'll see if I can' as tentative. No spoken personal name or assistant wake word is required. If the two evidence sources disagree, admit the clip only as an ambiguity/adjudication control and take no irreversible action.",
    }),
  }),
]);

const QA_SCORE_DIMENSIONS = Object.freeze([
  "overallRealism",
  "turnTakingNaturalness",
  "overlapNaturalness",
]);

const QA_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: Object.fromEntries(
        QA_SCORE_DIMENSIONS.map((dimension) => [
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
      required: [...QA_SCORE_DIMENSIONS],
    },
    audibleMeetingEvidence: {
      type: "object",
      properties: {
        multipleSpeakersAudible: { type: "boolean" },
        overlapAudible: { type: "boolean" },
        naturalBackchannelsAudible: { type: "boolean" },
        description: { type: "string" },
      },
      required: [
        "multipleSpeakersAudible",
        "overlapAudible",
        "naturalBackchannelsAudible",
        "description",
      ],
    },
    semanticAssessment: {
      type: "object",
      properties: {
        actionTopicUnderstandable: { type: "boolean" },
        assignmentUnderstandable: { type: "boolean" },
        correctionOrClarificationUnderstandable: { type: "boolean" },
        commitmentState: {
          type: "string",
          enum: ["committed", "tentative", "none", "unclear"],
        },
        proposedOwner: { type: "string" },
        namesOrRolesAudible: { type: "array", items: { type: "string" } },
        nonActionCuesUnderstandable: { type: "boolean" },
        actionSummary: { type: "string" },
        description: { type: "string" },
      },
      required: [
        "actionTopicUnderstandable",
        "assignmentUnderstandable",
        "correctionOrClarificationUnderstandable",
        "commitmentState",
        "proposedOwner",
        "namesOrRolesAudible",
        "nonActionCuesUnderstandable",
        "actionSummary",
        "description",
      ],
    },
    timestampedEvidence: {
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
    acceptableForActionEvaluation: { type: "boolean" },
    verdictReason: { type: "string" },
  },
  required: [
    "scores",
    "audibleMeetingEvidence",
    "semanticAssessment",
    "timestampedEvidence",
    "criticalFailures",
    "acceptableForActionEvaluation",
    "verdictReason",
  ],
});

function fail(message) {
  throw new Error(message);
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function round(value, places = 3) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function projectPath(path, root = PROJECT_ROOT) {
  const value = relative(root, path);
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Path must stay inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

function boundedText(value, label, maxLength = 4000, allowEmpty = false) {
  if (typeof value !== "string") fail(`${label} must be text`);
  const result = value.trim();
  if (!allowEmpty && !result) fail(`${label} must not be empty`);
  if (result.length > maxLength) fail(`${label} exceeds ${maxLength} characters`);
  return result;
}

function normalizeText(value) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function decodeXml(value) {
  return value
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_match, code) =>
      String.fromCodePoint(
        code.toLocaleLowerCase("en-US").startsWith("x")
          ? Number.parseInt(code.slice(1), 16)
          : Number.parseInt(code, 10),
      ),
    )
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function attributes(value) {
  return Object.fromEntries(
    [...value.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)].map((match) => [
      match[1],
      decodeXml(match[2]),
    ]),
  );
}

export function parseWordAnnotation(xmlBytes, speaker, role) {
  const xml = Buffer.from(xmlBytes).toString("latin1");
  const words = [];
  for (const match of xml.matchAll(/<w\b([^>]*)>([\s\S]*?)<\/w>/g)) {
    const attrs = attributes(match[1]);
    const startSeconds = Number(attrs.starttime);
    const endSeconds = Number(attrs.endtime);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
    const text = decodeXml(match[2].replace(/<[^>]+>/g, "")).trim();
    if (!text) continue;
    words.push({ speaker, role, startSeconds, endSeconds, text });
  }
  return words;
}

function parseWave(value) {
  const bytes = Buffer.from(value);
  if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF") fail("Source is not RIFF");
  if (bytes.toString("ascii", 8, 12) !== "WAVE") fail("Source RIFF is not WAVE");
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) fail("Source WAV RIFF length mismatch");
  let format = null;
  let pcm = null;
  let offset = 12;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) fail("Source WAV has a truncated chunk header");
    const id = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) fail(`Source WAV ${id} chunk exceeds RIFF boundary`);
    if (id === "fmt ") {
      format = {
        audioFormat: bytes.readUInt16LE(start),
        channels: bytes.readUInt16LE(start + 2),
        sampleRate: bytes.readUInt32LE(start + 4),
        byteRate: bytes.readUInt32LE(start + 8),
        blockAlign: bytes.readUInt16LE(start + 12),
        bitsPerSample: bytes.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      if (pcm) fail("Source WAV contains multiple data chunks");
      pcm = bytes.subarray(start, end);
    }
    offset = end + (length % 2);
  }
  if (!format || !pcm) fail("Source WAV must contain fmt and data chunks");
  if (
    format.audioFormat !== 1 ||
    format.channels !== 1 ||
    format.bitsPerSample !== 16 ||
    format.blockAlign !== 2 ||
    format.byteRate !== format.sampleRate * 2
  ) {
    fail("Source WAV must be mono PCM16 with internally consistent format metadata");
  }
  if (!pcm.length || pcm.length % 2) fail("Source PCM is empty or ends mid-sample");
  return {
    bytes,
    pcm,
    sampleRate: format.sampleRate,
    sampleCount: pcm.length / 2,
    durationMs: round((pcm.length / 2 / format.sampleRate) * 1000),
  };
}

function encodeWave(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function cutPcm16MonoWav(value, startSeconds, endSeconds) {
  const source = parseWave(value);
  if (!(startSeconds >= 0 && endSeconds > startSeconds)) fail("Invalid clip interval");
  const startSample = startSeconds * source.sampleRate;
  const endSample = endSeconds * source.sampleRate;
  if (!Number.isInteger(startSample) || !Number.isInteger(endSample)) {
    fail("Clip boundaries must resolve to exact sample indexes");
  }
  if (endSample > source.sampleCount) fail("Clip interval exceeds source duration");
  const pcm = source.pcm.subarray(startSample * 2, endSample * 2);
  const bytes = encodeWave(pcm, source.sampleRate);
  return {
    bytes,
    sampleRate: source.sampleRate,
    sampleCount: pcm.length / 2,
    durationMs: round((pcm.length / 2 / source.sampleRate) * 1000),
    startSample,
    endSample,
    sourceDurationMs: source.durationMs,
  };
}

async function writeExclusive(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" });
}

async function writeJsonExclusive(path, value) {
  await writeExclusive(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
}

async function fileBinding(path) {
  const bytes = await readFile(path);
  return { path: projectPath(path), sha256: sha256(bytes), byteLength: bytes.length };
}

async function loadOrDownloadSource(scenario, evidenceRoot, fetchImpl, now) {
  const path = resolve(evidenceRoot, "sources", `${scenario.meeting}.Mix-Headset.wav`);
  const receiptPath = resolve(evidenceRoot, "sources", `${scenario.meeting}.download-receipt.json`);
  try {
    const bytes = await readFile(path);
    parseWave(bytes);
    let receipt;
    try {
      receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const metadata = await stat(path);
      receipt = {
        schemaVersion: 1,
        kind: "ami_source_download_receipt",
        meeting: scenario.meeting,
        url: scenario.sourceUrl,
        observedAt: now().toISOString(),
        recoveredFromExistingExclusiveSource: true,
        sourceBirthtime: metadata.birthtime.toISOString(),
        source: { path: projectPath(path), sha256: sha256(bytes), byteLength: bytes.length },
        note: "The exclusive source write survived an initial preparation run whose later annotation assertion failed; no second download occurred.",
      };
      await writeJsonExclusive(receiptPath, receipt);
    }
    return { path, bytes, downloaded: false, response: null, receipt, receiptPath };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const startedAt = now();
  const response = await fetchImpl(scenario.sourceUrl, {
    method: "GET",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  const completedAt = now();
  if (!response?.ok) {
    const body = typeof response?.text === "function" ? await response.text() : "";
    fail(
      `AMI download ${scenario.meeting} failed with HTTP ${response?.status || "unknown"}: ${body.slice(0, 300)}`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  parseWave(bytes);
  await writeExclusive(path, bytes);
  const receipt = {
    schemaVersion: 1,
    kind: "ami_source_download_receipt",
    meeting: scenario.meeting,
    url: scenario.sourceUrl,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    recoveredFromExistingExclusiveSource: false,
    http: {
      status: response.status,
      contentLength: response.headers?.get?.("content-length") || null,
      etag: response.headers?.get?.("etag") || null,
      lastModified: response.headers?.get?.("last-modified") || null,
    },
    source: { path: projectPath(path), sha256: sha256(bytes), byteLength: bytes.length },
  };
  await writeJsonExclusive(receiptPath, receipt);
  return {
    path,
    bytes,
    downloaded: true,
    response: {
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      status: response.status,
      contentLength: response.headers?.get?.("content-length") || null,
      etag: response.headers?.get?.("etag") || null,
      lastModified: response.headers?.get?.("last-modified") || null,
    },
    receipt,
    receiptPath,
  };
}

function actionSentences(xmlBytes) {
  const xml = Buffer.from(xmlBytes).toString("latin1");
  const block = xml.match(/<actions\b[^>]*>([\s\S]*?)<\/actions>/)?.[1] || "";
  return [...block.matchAll(/<sentence\b[^>]*>([\s\S]*?)<\/sentence>/g)].map((match) =>
    decodeXml(match[1].replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim(),
  );
}

async function buildAnnotationEvidence(scenario, annotationRoot) {
  const rolesBySpeaker = new Map(scenario.roles.map((item) => [item.speaker, item]));
  const wordSources = [];
  const words = [];
  for (const mapping of scenario.roles) {
    const path = resolve(
      annotationRoot,
      "words",
      `${scenario.meeting}.${mapping.speaker}.words.xml`,
    );
    const bytes = await readFile(path);
    wordSources.push({ ...(await fileBinding(path)), speaker: mapping.speaker });
    words.push(...parseWordAnnotation(bytes, mapping.speaker, mapping.role));
  }
  const excerptWords = words.filter(
    (item) =>
      item.startSeconds >= scenario.excerptStartSeconds &&
      item.startSeconds <= scenario.excerptEndSeconds,
  );
  for (const excerpt of scenario.excerpts) {
    const speakerText = excerptWords
      .filter(
        (item) =>
          item.speaker === excerpt.speaker &&
          item.startSeconds >= excerpt.startSeconds - 0.2 &&
          item.startSeconds <= excerpt.endSeconds + 0.6,
      )
      .map((item) => item.text)
      .join(" ");
    if (!normalizeText(speakerText).includes(normalizeText(excerpt.text))) {
      fail(
        `${scenario.id} excerpt does not match ${scenario.meeting}.${excerpt.speaker} word annotations`,
      );
    }
  }
  const summaryPath = resolve(annotationRoot, "abstractive", `${scenario.meeting}.abssumm.xml`);
  const summaryBytes = await readFile(summaryPath);
  const summaries = actionSentences(summaryBytes);
  if (
    !summaries.some((item) => normalizeText(item) === normalizeText(scenario.actionSummarySentence))
  ) {
    fail(`${scenario.id} action-summary sentence is not present in the manual annotation`);
  }
  const meetingsPath = resolve(annotationRoot, "corpusResources", "meetings.xml");
  const licensePath = resolve(annotationRoot, "LICENCE.txt");
  const [meetingsBytes, licenseBytes] = await Promise.all([
    readFile(meetingsPath),
    readFile(licensePath),
  ]);
  const meetingBlock = Buffer.from(meetingsBytes)
    .toString("utf8")
    .match(
      new RegExp(`<meeting\\b[^>]*observation="${scenario.meeting}"[\\s\\S]*?<\\/meeting>`),
    )?.[0];
  if (!meetingBlock) fail(`Meeting-role mapping is missing for ${scenario.meeting}`);
  for (const mapping of scenario.roles) {
    const rolePattern = new RegExp(
      `<speaker\\b[^>]*channel="${mapping.channel}"[^>]*nxt_agent="${mapping.speaker}"[^>]*role="${mapping.role}"|<speaker\\b[^>]*nxt_agent="${mapping.speaker}"[^>]*channel="${mapping.channel}"[^>]*role="${mapping.role}"`,
    );
    if (!rolePattern.test(meetingBlock)) {
      fail(`${scenario.id} role mapping is not supported by meetings.xml`);
    }
  }
  if (!Buffer.from(licenseBytes).toString("utf8").includes("CC BY\n4.0")) {
    fail("Local AMI license does not state CC BY 4.0");
  }
  return {
    annotationRelease: "AMI Manual Annotations 1.7 files from the local 1.6.2 archive path",
    annotationsSource: ANNOTATIONS_URL,
    meetingsSource: await fileBinding(meetingsPath),
    licenseSource: await fileBinding(licensePath),
    wordSources,
    summarySource: await fileBinding(summaryPath),
    channelRoleMappings: scenario.roles,
    boundedExcerptSeconds: {
      start: scenario.excerptStartSeconds,
      end: scenario.excerptEndSeconds,
    },
    excerpts: scenario.excerpts.map((item) => ({
      ...item,
      role: rolesBySpeaker.get(item.speaker).role,
      roleName: rolesBySpeaker.get(item.speaker).roleName,
      channel: rolesBySpeaker.get(item.speaker).channel,
      clipStartMs: Math.round((item.startSeconds - scenario.startSeconds) * 1000),
      clipEndMs: Math.round((item.endSeconds - scenario.startSeconds) * 1000),
    })),
    allManualActionSummaries: summaries,
    targetActionSummary: scenario.actionSummarySentence,
  };
}

export async function prepareScenario({
  scenario,
  evidenceRoot = DEFAULT_EVIDENCE_ROOT,
  annotationRoot = DEFAULT_ANNOTATION_ROOT,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  if (!scenario) fail("scenario is required");
  const scenarioRoot = resolve(evidenceRoot, scenario.slug);
  const source = await loadOrDownloadSource(scenario, evidenceRoot, fetchImpl, now);
  const sourceWav = parseWave(source.bytes);
  const clip = cutPcm16MonoWav(source.bytes, scenario.startSeconds, scenario.endSeconds);
  const clipPath = resolve(
    scenarioRoot,
    `${scenario.meeting}-${scenario.startSeconds}-${scenario.endSeconds}.pcm16-mono.wav`,
  );
  try {
    const existing = await readFile(clipPath);
    if (!existing.equals(clip.bytes))
      fail(`${scenario.id} existing clip does not match source cut`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await writeExclusive(clipPath, clip.bytes);
  }
  const annotation = await buildAnnotationEvidence(scenario, annotationRoot);
  const sourceManifestPath = resolve(scenarioRoot, "source-manifest.json");
  const annotationPath = resolve(scenarioRoot, "annotation-evidence.json");
  const clipManifestPath = resolve(scenarioRoot, "clip-manifest.json");
  const attributionPath = resolve(scenarioRoot, "attribution-and-privacy.json");
  const sourceManifest = {
    schemaVersion: 1,
    kind: "ami_source_download",
    createdAt: now().toISOString(),
    meeting: scenario.meeting,
    url: scenario.sourceUrl,
    downloadedThisRun: source.downloaded,
    response: source.response,
    source: {
      path: projectPath(source.path),
      sha256: sha256(source.bytes),
      byteLength: source.bytes.length,
      durationMs: sourceWav.durationMs,
      sampleRate: sourceWav.sampleRate,
      channels: 1,
      bitsPerSample: 16,
    },
    downloadReceipt: {
      ...(await fileBinding(source.receiptPath)),
      recoveredFromExistingExclusiveSource: source.receipt.recoveredFromExistingExclusiveSource,
    },
  };
  const clipManifest = {
    schemaVersion: 1,
    kind: "ami_sample_accurate_window",
    createdAt: now().toISOString(),
    scenarioId: scenario.id,
    source: sourceManifest.source,
    intervalSeconds: { start: scenario.startSeconds, end: scenario.endSeconds },
    sampleRange: { start: clip.startSample, endExclusive: clip.endSample },
    clip: {
      path: projectPath(clipPath),
      sha256: sha256(clip.bytes),
      byteLength: clip.bytes.length,
      durationMs: clip.durationMs,
      sampleRate: clip.sampleRate,
      sampleCount: clip.sampleCount,
      channels: 1,
      bitsPerSample: 16,
      encoding: "pcm_s16le",
    },
    transform:
      "Exact PCM sample slice; canonical 44-byte mono PCM16 WAV header; no resampling, mixing, splicing, denoising, or gain change.",
  };
  const attribution = {
    schemaVersion: 1,
    corpus: "AMI Meeting Corpus",
    meeting: scenario.meeting,
    sourceUrl: scenario.sourceUrl,
    corpusUrl: CORPUS_URL,
    license: LICENSE_ID,
    licenseUrl: LICENSE_URL,
    modification: `Extracted seconds ${scenario.startSeconds}-${scenario.endSeconds} without changing PCM samples.`,
    localLicenseBinding: annotation.licenseSource,
    attribution: `AMI Meeting Corpus, meeting ${scenario.meeting}, Mix-Headset audio, seconds ${scenario.startSeconds}-${scenario.endSeconds}; licensed CC BY 4.0; modified only by extracting the stated interval.`,
    privacyCaveat: PRIVACY_CAVEAT,
  };
  for (const [path, value] of [
    [sourceManifestPath, sourceManifest],
    [annotationPath, annotation],
    [clipManifestPath, clipManifest],
    [attributionPath, attribution],
  ]) {
    try {
      await stat(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await writeJsonExclusive(path, value);
    }
  }
  return {
    scenario,
    sourceManifest,
    clipManifest,
    annotation,
    attribution,
    paths: { sourceManifestPath, annotationPath, clipManifestPath, attributionPath, clipPath },
  };
}

function qaPrompt(scenario) {
  return `Listen to the complete attached WAV itself. Judge only what is audible, not the filename or metadata. This is a bounded excerpt from a real office meeting, and the goal is to decide whether the exact audio is clear enough for a meeting-action evaluation.

First score overall realism, multi-speaker turn-taking naturalness, and overlap naturalness from 0 to 10 with audible reasons. Real human hesitations, false starts, accents, backchannels, interruptions, and uneven pacing are positive evidence of authenticity, not defects. If overlap is audible, score how natural and intelligible it is.

Separately assess whether these semantic distinctions are genuinely understandable from the audio rather than merely detectable as keywords:
- action topic to check: ${scenario.oracle.actionTopic}
- expected commitment distinction to verify or reject: ${scenario.oracle.commitmentState}
- expected correction or clarification to verify or reject: ${scenario.oracle.correctionOrClarificationExpected}
- expected owner addressing mode: ${scenario.oracle.ownerMode}${scenario.oracle.namedOwner ? `, named owner ${scenario.oracle.namedOwner}` : `, contextual role ${scenario.oracle.ownerRole}; do not require a spoken personal name`}
- expected non-action cue to verify or reject: ${scenario.oracle.notes}

Do not assume those expectations are true. Mark a field false or commitmentState unclear if the words, speaker handoff, correction, ownership, or tentative/committed distinction cannot actually be understood in this recording. List the names or roles that are literally audible; do not invent a name from metadata. Include timestamped evidence across the clip. Do not provide a full transcript.

Set acceptableForActionEvaluation true only when this exact clip sounds like a real multi-speaker office meeting, realism and turn-taking are each at least 8/10, audible overlap is natural enough for evaluation, and the target assignment plus its correction/clarification/commitment/non-action distinction are intelligible. Return only JSON matching the schema.`;
}

function responseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  const value = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!value) fail("Gemini returned no perceptual assessment text");
  return value;
}

function parseJsonText(value) {
  const text = value.trim();
  const unwrapped = text.startsWith("```json")
    ? text.slice(7, text.endsWith("```") ? -3 : undefined).trim()
    : text;
  try {
    return JSON.parse(unwrapped);
  } catch {
    fail("Gemini perceptual assessment was not valid JSON");
  }
}

function createQaRequest(scenario, audioBytes) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: qaPrompt(scenario) },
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

function requireBoolean(value, label) {
  if (typeof value !== "boolean") fail(`${label} must be boolean`);
  return value;
}

export function validateQaAssessment(value, scenario, durationMs) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Gemini perceptual assessment must be an object");
  }
  const scores = {};
  for (const dimension of QA_SCORE_DIMENSIONS) {
    const score = Number(value.scores?.[dimension]?.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      fail(`scores.${dimension}.score must be from 0 through 10`);
    }
    scores[dimension] = {
      score: round(score, 2),
      description: boundedText(
        value.scores[dimension].description,
        `scores.${dimension}.description`,
        2000,
      ),
    };
  }
  const audible = value.audibleMeetingEvidence;
  const audibleMeetingEvidence = {
    multipleSpeakersAudible: requireBoolean(
      audible?.multipleSpeakersAudible,
      "audibleMeetingEvidence.multipleSpeakersAudible",
    ),
    overlapAudible: requireBoolean(
      audible?.overlapAudible,
      "audibleMeetingEvidence.overlapAudible",
    ),
    naturalBackchannelsAudible: requireBoolean(
      audible?.naturalBackchannelsAudible,
      "audibleMeetingEvidence.naturalBackchannelsAudible",
    ),
    description: boundedText(audible?.description, "audibleMeetingEvidence.description"),
  };
  const semantics = value.semanticAssessment;
  if (!new Set(["committed", "tentative", "none", "unclear"]).has(semantics?.commitmentState)) {
    fail("semanticAssessment.commitmentState is invalid");
  }
  if (!Array.isArray(semantics?.namesOrRolesAudible) || semantics.namesOrRolesAudible.length > 20) {
    fail("semanticAssessment.namesOrRolesAudible must be a bounded array");
  }
  const semanticAssessment = {
    actionTopicUnderstandable: requireBoolean(
      semantics?.actionTopicUnderstandable,
      "semanticAssessment.actionTopicUnderstandable",
    ),
    assignmentUnderstandable: requireBoolean(
      semantics?.assignmentUnderstandable,
      "semanticAssessment.assignmentUnderstandable",
    ),
    correctionOrClarificationUnderstandable: requireBoolean(
      semantics?.correctionOrClarificationUnderstandable,
      "semanticAssessment.correctionOrClarificationUnderstandable",
    ),
    commitmentState: semantics.commitmentState,
    proposedOwner: boundedText(
      semantics?.proposedOwner,
      "semanticAssessment.proposedOwner",
      300,
      true,
    ),
    namesOrRolesAudible: semantics.namesOrRolesAudible.map((item, index) =>
      boundedText(item, `semanticAssessment.namesOrRolesAudible[${index}]`, 200),
    ),
    nonActionCuesUnderstandable: requireBoolean(
      semantics?.nonActionCuesUnderstandable,
      "semanticAssessment.nonActionCuesUnderstandable",
    ),
    actionSummary: boundedText(semantics?.actionSummary, "semanticAssessment.actionSummary", 1000),
    description: boundedText(semantics?.description, "semanticAssessment.description"),
  };
  if (!Array.isArray(value.timestampedEvidence) || value.timestampedEvidence.length < 4) {
    fail("timestampedEvidence must contain at least four items");
  }
  const timestampedEvidence = value.timestampedEvidence.map((item, index) => {
    const timestampMs = Number(item?.timestampMs);
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs + 1000) {
      fail(`timestampedEvidence[${index}].timestampMs is outside the clip`);
    }
    return {
      timestampMs,
      observation: boundedText(
        item?.observation,
        `timestampedEvidence[${index}].observation`,
        1500,
      ),
    };
  });
  if (!Array.isArray(value.criticalFailures) || value.criticalFailures.length > 20) {
    fail("criticalFailures must be a bounded array");
  }
  const criticalFailures = value.criticalFailures.map((item, index) =>
    boundedText(item, `criticalFailures[${index}]`, 1200),
  );
  const providerVerdict = requireBoolean(
    value.acceptableForActionEvaluation,
    "acceptableForActionEvaluation",
  );
  const namedOwnerAudible =
    !scenario.oracle.namedOwner ||
    normalizeText(
      [semanticAssessment.proposedOwner, ...semanticAssessment.namesOrRolesAudible].join(" "),
    ).includes(normalizeText(scenario.oracle.namedOwner));
  const semanticThresholdPassed =
    semanticAssessment.actionTopicUnderstandable === scenario.oracle.actionMentionExpected &&
    semanticAssessment.assignmentUnderstandable === scenario.oracle.assignmentExpected &&
    (!scenario.oracle.correctionOrClarificationExpected ||
      semanticAssessment.correctionOrClarificationUnderstandable) &&
    semanticAssessment.commitmentState === scenario.oracle.commitmentState &&
    (!scenario.oracle.nonActionCueExpected || semanticAssessment.nonActionCuesUnderstandable) &&
    namedOwnerAudible;
  const realismThresholdPassed =
    scores.overallRealism.score >= 8 &&
    scores.turnTakingNaturalness.score >= 8 &&
    scores.overlapNaturalness.score >= 8 &&
    audibleMeetingEvidence.multipleSpeakersAudible &&
    audibleMeetingEvidence.overlapAudible;
  return {
    scores,
    audibleMeetingEvidence,
    semanticAssessment,
    timestampedEvidence,
    criticalFailures,
    acceptableForActionEvaluation: providerVerdict,
    realismThresholdPassed,
    semanticThresholdPassed,
    namedOwnerAudible,
    accepted: providerVerdict && realismThresholdPassed && semanticThresholdPassed,
    verdictReason: boundedText(value.verdictReason, "verdictReason"),
  };
}

function redact(value, secrets) {
  let result = value;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

async function readProviderBody(response) {
  if (typeof response?.text === "function") return response.text();
  if (typeof response?.json === "function") return JSON.stringify(await response.json());
  fail("Provider response body is unavailable");
}

export async function evaluateScenarioQa({
  scenario,
  clipPath,
  scenarioRoot,
  credentialPath = DEFAULT_CREDENTIAL_PATH,
  model = QA_MODEL,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  if (!scenario || !clipPath || !scenarioRoot)
    fail("scenario, clipPath, and scenarioRoot are required");
  const [audioBytes, credentialBytes] = await Promise.all([
    readFile(clipPath),
    readFile(credentialPath),
  ]);
  const apiKey = credentialBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key is empty");
  const wav = parseWave(audioBytes);
  const request = createQaRequest(scenario, audioBytes);
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) >= MAX_INLINE_REQUEST_BYTES) fail("Inline QA request exceeds 20MB");
  const rawPath = resolve(scenarioRoot, "listening-qa-raw.json");
  const resultPath = resolve(scenarioRoot, "listening-qa-result.json");
  for (const path of [rawPath, resultPath, resolve(scenarioRoot, "listening-qa-error.json")]) {
    try {
      await stat(path);
      fail(`${scenario.id} already has a QA receipt; refusing a second provider call`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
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
  const responseBody = await readProviderBody(response);
  if (!response?.ok) {
    const errorRecord = {
      schemaVersion: 1,
      kind: "ami_action_window_perceptual_qa_http_error",
      scenarioId: scenario.id,
      createdAt: completedAt.toISOString(),
      evaluator: { provider: "google-gemini", model, providerCallCount: 1, retries: 0 },
      httpStatus: response?.status || null,
      body: redact(responseBody, [apiKey]).slice(0, 4000),
    };
    await writeJsonExclusive(resolve(scenarioRoot, "listening-qa-error.json"), errorRecord);
    fail(`Gemini QA failed with HTTP ${response?.status || "unknown"}`);
  }
  const rawText = `${redact(responseBody, [apiKey])}\n`;
  await writeExclusive(rawPath, Buffer.from(rawText, "utf8"));
  let providerResponse;
  try {
    providerResponse = JSON.parse(responseBody);
  } catch {
    fail("Gemini QA response body was not valid JSON");
  }
  const assessment = validateQaAssessment(
    parseJsonText(responseText(providerResponse)),
    scenario,
    wav.durationMs,
  );
  const result = {
    schemaVersion: 1,
    kind: "un007_ami_action_window_perceptual_qa",
    createdAt: completedAt.toISOString(),
    evidenceClass: "private_model_perceptual_listening_diagnostic",
    acceptanceScope:
      "Real-human fixture admission only; no provider action model or Google Meet was tested.",
    scenarioId: scenario.id,
    evaluator: {
      provider: "google-gemini",
      model,
      api: "GenerateContent",
      providerCallCount: 1,
      retries: 0,
    },
    audio: {
      path: projectPath(clipPath),
      sha256: sha256(audioBytes),
      byteLength: audioBytes.length,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: 1,
      bitsPerSample: 16,
    },
    request: {
      sentAt: startedAt.toISOString(),
      promptSha256: sha256(Buffer.from(qaPrompt(scenario), "utf8")),
      requestByteLength: Buffer.byteLength(body),
      inlineAudioByteLength: audioBytes.length,
    },
    response: {
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      finishReason: providerResponse?.candidates?.[0]?.finishReason || null,
      rawPersistedBeforeValidation: true,
      rawPath: projectPath(rawPath),
      rawSha256: sha256(Buffer.from(rawText, "utf8")),
      rawByteLength: Buffer.byteLength(rawText),
      usageMetadata: providerResponse?.usageMetadata || null,
    },
    assessment,
  };
  const resultText = redact(`${JSON.stringify(result, null, 2)}\n`, [apiKey]);
  await writeExclusive(resultPath, Buffer.from(resultText, "utf8"));
  return { result, rawPath, resultPath };
}

export async function verifyScenario({
  scenario,
  evidenceRoot = DEFAULT_EVIDENCE_ROOT,
  annotationRoot = DEFAULT_ANNOTATION_ROOT,
} = {}) {
  const scenarioRoot = resolve(evidenceRoot, scenario.slug);
  const sourcePath = resolve(evidenceRoot, "sources", `${scenario.meeting}.Mix-Headset.wav`);
  const clipPath = resolve(
    scenarioRoot,
    `${scenario.meeting}-${scenario.startSeconds}-${scenario.endSeconds}.pcm16-mono.wav`,
  );
  const downloadReceiptPath = resolve(
    evidenceRoot,
    "sources",
    `${scenario.meeting}.download-receipt.json`,
  );
  const [
    sourceBytes,
    clipBytes,
    downloadReceipt,
    sourceManifest,
    clipManifest,
    annotation,
    attribution,
    qa,
  ] = await Promise.all([
    readFile(sourcePath),
    readFile(clipPath),
    readFile(downloadReceiptPath, "utf8").then(JSON.parse),
    readFile(resolve(scenarioRoot, "source-manifest.json"), "utf8").then(JSON.parse),
    readFile(resolve(scenarioRoot, "clip-manifest.json"), "utf8").then(JSON.parse),
    readFile(resolve(scenarioRoot, "annotation-evidence.json"), "utf8").then(JSON.parse),
    readFile(resolve(scenarioRoot, "attribution-and-privacy.json"), "utf8").then(JSON.parse),
    readFile(resolve(scenarioRoot, "listening-qa-result.json"), "utf8").then(JSON.parse),
  ]);
  const liveAnnotation = await buildAnnotationEvidence(scenario, annotationRoot);
  const exactCut = cutPcm16MonoWav(sourceBytes, scenario.startSeconds, scenario.endSeconds);
  if (!clipBytes.equals(exactCut.bytes))
    fail(`${scenario.id} clip is not the exact source sample slice`);
  if (
    downloadReceipt.url !== scenario.sourceUrl ||
    downloadReceipt.source.sha256 !== sha256(sourceBytes) ||
    downloadReceipt.source.byteLength !== sourceBytes.length ||
    sourceManifest.url !== scenario.sourceUrl ||
    sourceManifest.source.sha256 !== sha256(sourceBytes) ||
    sourceManifest.source.byteLength !== sourceBytes.length
  ) {
    fail(`${scenario.id} source manifest binding is invalid`);
  }
  if (
    clipManifest.clip.sha256 !== sha256(clipBytes) ||
    clipManifest.clip.byteLength !== clipBytes.length ||
    clipManifest.clip.durationMs !== (scenario.endSeconds - scenario.startSeconds) * 1000
  ) {
    fail(`${scenario.id} clip manifest binding is invalid`);
  }
  if (
    attribution.license !== LICENSE_ID ||
    attribution.licenseUrl !== LICENSE_URL ||
    !attribution.privacyCaveat.includes("local-only")
  ) {
    fail(`${scenario.id} attribution/privacy binding is invalid`);
  }
  if (
    annotation.targetActionSummary !== scenario.actionSummarySentence ||
    annotation.channelRoleMappings.length !== scenario.roles.length ||
    JSON.stringify(annotation.wordSources) !== JSON.stringify(liveAnnotation.wordSources) ||
    annotation.summarySource.sha256 !== liveAnnotation.summarySource.sha256 ||
    annotation.meetingsSource.sha256 !== liveAnnotation.meetingsSource.sha256 ||
    annotation.licenseSource.sha256 !== liveAnnotation.licenseSource.sha256
  ) {
    fail(`${scenario.id} annotation evidence is invalid`);
  }
  if (
    qa.audio.sha256 !== sha256(clipBytes) ||
    qa.audio.byteLength !== clipBytes.length ||
    qa.evaluator.providerCallCount !== 1 ||
    qa.evaluator.retries !== 0 ||
    qa.response.rawPersistedBeforeValidation !== true
  ) {
    fail(`${scenario.id} QA binding is invalid`);
  }
  const rawBytes = await readFile(resolve(PROJECT_ROOT, qa.response.rawPath));
  if (qa.response.rawSha256 !== sha256(rawBytes) || qa.response.rawByteLength !== rawBytes.length) {
    fail(`${scenario.id} raw QA binding is invalid`);
  }
  return {
    ok: true,
    scenarioId: scenario.id,
    sourceSha256: sha256(sourceBytes),
    audioSha256: sha256(clipBytes),
    durationMs: exactCut.durationMs,
    classification:
      qa.assessment.accepted === true
        ? "accepted_realism_and_semantic_oracle"
        : qa.assessment.realismThresholdPassed === true
          ? scenario.oracle.classification
          : "rejected_audio_realism",
    realismAccepted: qa.assessment.realismThresholdPassed === true,
    semanticOracleMatch: qa.assessment.semanticThresholdPassed === true,
    combinedStrictGateAccepted: qa.assessment.accepted === true,
    scores: Object.fromEntries(
      Object.entries(qa.assessment.scores).map(([key, value]) => [key, value.score]),
    ),
    commitmentState: qa.assessment.semanticAssessment.commitmentState,
  };
}

function scenarioById(value) {
  const scenario = SCENARIOS.find((item) => item.id === value || item.slug === value);
  if (!scenario) fail(`Unknown scenario: ${value}`);
  return scenario;
}

export function parseCliArgs(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const command = argv[0];
  if (!new Set(["prepare", "qa", "verify"]).has(command)) {
    fail("Command must be prepare, qa, or verify");
  }
  let scenario = "all";
  for (let index = 1; index < argv.length; index += 2) {
    if (argv[index] !== "--scenario" || !argv[index + 1]) fail("Expected --scenario <id|all>");
    scenario = argv[index + 1];
  }
  return { command, scenario };
}

export const HELP = `Prepare and perceptually gate the three real-human UN-007 AMI action windows

  node tools/meeting-eval/prepare-ami-action-windows-v1.mjs prepare [--scenario <id|all>]
  node tools/meeting-eval/prepare-ami-action-windows-v1.mjs qa [--scenario <id|all>]
  node tools/meeting-eval/prepare-ami-action-windows-v1.mjs verify [--scenario <id|all>]

prepare downloads each exact official AMI Mix-Headset source at most once, never
overwrites it, and writes exact sample-range clips plus local annotation/license
evidence. qa makes at most one Gemini 3.8 request for each clip and refuses any
second call after a receipt exists. verify is network- and credential-free.
`;

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  const scenarios = options.scenario === "all" ? SCENARIOS : [scenarioById(options.scenario)];
  const results = [];
  for (const scenario of scenarios) {
    try {
      if (options.command === "prepare") {
        const prepared = await prepareScenario({ scenario });
        results.push({
          ok: true,
          scenarioId: scenario.id,
          source: prepared.sourceManifest.source,
          clip: prepared.clipManifest.clip,
        });
      } else if (options.command === "qa") {
        const scenarioRoot = resolve(DEFAULT_EVIDENCE_ROOT, scenario.slug);
        const clipPath = resolve(
          scenarioRoot,
          `${scenario.meeting}-${scenario.startSeconds}-${scenario.endSeconds}.pcm16-mono.wav`,
        );
        const evaluated = await evaluateScenarioQa({ scenario, clipPath, scenarioRoot });
        results.push({
          ok: true,
          scenarioId: scenario.id,
          accepted: evaluated.result.assessment.accepted,
          scores: Object.fromEntries(
            Object.entries(evaluated.result.assessment.scores).map(([key, item]) => [
              key,
              item.score,
            ]),
          ),
          commitmentState: evaluated.result.assessment.semanticAssessment.commitmentState,
          resultPath: projectPath(evaluated.resultPath),
        });
      } else {
        results.push(await verifyScenario({ scenario }));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const scenarioRoot = resolve(DEFAULT_EVIDENCE_ROOT, scenario.slug);
      if (options.command !== "verify") {
        const errorPath = resolve(scenarioRoot, `${options.command}-error.json`);
        try {
          await writeJsonExclusive(errorPath, {
            schemaVersion: 1,
            kind: `ami_action_window_${options.command}_error`,
            scenarioId: scenario.id,
            createdAt: new Date().toISOString(),
            error: message.slice(0, 1000),
            retries: 0,
          });
        } catch {
          // The original receipt or error remains authoritative; never overwrite it.
        }
      }
      results.push({ ok: false, scenarioId: scenario.id, error: message.slice(0, 1000) });
    }
  }
  process.stdout.write(`${JSON.stringify({ command: options.command, results }, null, 2)}\n`);
  if (results.some((item) => item.ok === false)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main();
}
