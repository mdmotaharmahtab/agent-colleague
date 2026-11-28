/* global AbortSignal, Buffer, fetch, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import {
  encodePcm16MonoWav,
  normalizeApiKey,
  parseProviderWav,
} from "./generate-sprint-fixture.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const FIXTURE_PATH = resolve(
  PROJECT_ROOT,
  "tools",
  "meeting-eval",
  "fixtures",
  "un007-elevenlabs-sprint-v1.json",
);
export const MULTIACTION_FIXTURE_PATH = resolve(
  PROJECT_ROOT,
  "tools",
  "meeting-eval",
  "fixtures",
  "un007-elevenlabs-multiaction-v2.json",
);
export const CLEAR_MULTIACTION_FIXTURE_PATH = resolve(
  PROJECT_ROOT,
  "tools",
  "meeting-eval",
  "fixtures",
  "un007-elevenlabs-multiaction-clear-v3.json",
);
export const OUTPUT_BASE = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-elevenlabs-sprint-v1",
);
export const MULTIACTION_OUTPUT_BASE = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-elevenlabs-multiaction-v2",
);
export const CLEAR_MULTIACTION_OUTPUT_BASE = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-007-elevenlabs-multiaction-clear-v3",
);
export const ELEVENLABS_KEY_PATH = resolve(
  PROJECT_ROOT,
  "secrets",
  "elevenlabs_api_key",
  "api_key.txt",
);
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");

export const VOICES_ENDPOINT = "https://api.elevenlabs.io/v2/voices";
export const DIALOGUE_ENDPOINT = "https://api.elevenlabs.io/v1/text-to-dialogue";
export const ELEVENLABS_MODEL = "eleven_v3";
export const OUTPUT_FORMAT = "pcm_24000";
export const QA_MODEL = "gemini-3.8-flash";
export const MAX_DIALOGUE_CHARACTERS = 2000;
export const MULTIACTION_MAX_DIALOGUE_CHARACTERS = 1600;
export const CLEAR_MULTIACTION_MAX_DIALOGUE_CHARACTERS = 1500;
export const MAX_SEEDS = 3;
export const MAX_VOICE_PAGES = 5;
export const MAX_VOICES_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_AUDIO_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_QA_RESPONSE_BYTES = 1024 * 1024;
export const VOICE_TIMEOUT_MS = 30_000;
export const DIALOGUE_TIMEOUT_MS = 5 * 60 * 1000;
export const QA_TIMEOUT_MS = 5 * 60 * 1000;

export const QA_THRESHOLDS = Object.freeze({
  overallRealism: 8.5,
  conversationNaturalness: 8,
  overlapInterruptionRealism: 7.5,
  taskRequestOrganicness: 8,
});

export const CONTROLLED_ACTION_QA_THRESHOLDS = Object.freeze({
  conversationNaturalness: 6.5,
  overlapInterruptionRealism: 5.5,
  taskRequestOrganicness: 7.5,
});

export const LISTENING_QA_PROMPT = `Listen to the complete attached WAV itself. Judge only what is actually audible; do not infer quality from a transcript, filename, plan, or metadata, and do not return a transcript.

This must sound like one ordinary two-person sprint discussion already in progress, not actors reading benchmark lines. Listen for natural hesitations, backchannels, uneven turn lengths, believable pacing, and a credible interruption. Mid-meeting, one participant should naturally ask a silent colleague named John to record an action. Later, without saying John again, the action's due date should be corrected in context. A tentative idea must remain tentative, and normal work discussion must continue after the request.

Score overallRealism, conversationNaturalness, overlapInterruptionRealism, and taskRequestOrganicness from 0 to 10. Cite at least four timestamped audible observations across the recording. Mark benchmarkShapedWording true if the request or correction sounds inserted to force a result. Mark sequentialReadAloud true if the turns sound cleanly queued or individually rendered. Set acceptableAsRealOfficeMeeting true only if this exact WAV is strong enough to compare listening-to-action systems in a realistic office meeting. Return only JSON matching the schema.`;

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
    johnAddressedNaturally: { type: "boolean" },
    correctionUnderstoodWithoutRepeatedName: { type: "boolean" },
    tentativeIdeaRemainedTentative: { type: "boolean" },
    benchmarkShapedWording: { type: "boolean" },
    sequentialReadAloud: { type: "boolean" },
    audibleCompletion: { type: "boolean" },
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
    "johnAddressedNaturally",
    "correctionUnderstoodWithoutRepeatedName",
    "tentativeIdeaRemainedTentative",
    "benchmarkShapedWording",
    "sequentialReadAloud",
    "audibleCompletion",
    "timestampedObservations",
    "criticalFailures",
    "acceptableAsRealOfficeMeeting",
    "verdictReason",
  ],
});

export const CONTROLLED_ACTION_QA_PROMPT = `Listen to the complete attached WAV itself. Judge only what is actually audible; do not infer content or quality from a transcript, filename, plan, or metadata, and do not return a transcript.

This is a controlled synthetic action fixture used alongside separate real-human AMI acoustics. Preserve strict scores for overall realism, conversational naturalness, interruption realism, and task-request organicness. Synthetic timbre, clean studio sound, or sequential voice rendering alone must not make an otherwise clear and natural controlled fixture unusable.

The conversation must audibly contain four requests to a silent meeting colleague named John at separated points: create a Provider cost plan workbook with a Cost plan tab and Provider, Model, Monthly estimate, Owner, and Trial end columns; later create a high-priority Jira bug in project USE because production batch size must remain 25 while staging may use 50; record Priya's retry-breakdown action for Maya, first due Tuesday and later corrected to Wednesday without repeating John's name; and near the end provide a concise recap. A tentative banner idea must remain a non-action.

Score the four strict dimensions from 0 to 10 and cite at least four timestamped audible observations across the recording. Inspect every required task detail. List anything missing or garbled and any accidental extra action. Mark severeCutoff true for any truncation that loses content or makes a request materially ambiguous. Mark benchmarkShapedWording only when the spoken exchange sounds like an evaluation checklist rather than an ordinary meeting; do not set it merely because work requests include precise business fields. Set acceptableAsRealOfficeMeeting according to strict real-human realism, independently of controlledSyntheticTestFitness. Set controlledSyntheticTestFitness true only if the flow is usable, all four tasks and every required field are audible, the correction is clear, there are no extra actions or severe cutoff, and the requests do not sound benchmark-shaped. Return only JSON matching the schema.`;

export const CONTROLLED_ACTION_QA_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    ...QA_RESPONSE_SCHEMA.properties,
    taskFitness: {
      type: "object",
      properties: {
        spreadsheetRequestHeard: { type: "boolean" },
        spreadsheetFilenameHeard: { type: "boolean" },
        spreadsheetSheetNameHeard: { type: "boolean" },
        spreadsheetProviderColumnHeard: { type: "boolean" },
        spreadsheetModelColumnHeard: { type: "boolean" },
        spreadsheetMonthlyEstimateColumnHeard: { type: "boolean" },
        spreadsheetOwnerColumnHeard: { type: "boolean" },
        spreadsheetTrialEndColumnHeard: { type: "boolean" },
        jiraRequestHeard: { type: "boolean" },
        jiraProjectUseHeard: { type: "boolean" },
        jiraHighPriorityHeard: { type: "boolean" },
        jiraBugTypeHeard: { type: "boolean" },
        jiraProductionBatch25Heard: { type: "boolean" },
        retryActionHeard: { type: "boolean" },
        retryOwnerPriyaHeard: { type: "boolean" },
        retryRecipientMayaHeard: { type: "boolean" },
        retryInitialTuesdayHeard: { type: "boolean" },
        retryCorrectedWednesdayHeard: { type: "boolean" },
        recapRequestHeard: { type: "boolean" },
      },
      required: [
        "spreadsheetRequestHeard",
        "spreadsheetFilenameHeard",
        "spreadsheetSheetNameHeard",
        "spreadsheetProviderColumnHeard",
        "spreadsheetModelColumnHeard",
        "spreadsheetMonthlyEstimateColumnHeard",
        "spreadsheetOwnerColumnHeard",
        "spreadsheetTrialEndColumnHeard",
        "jiraRequestHeard",
        "jiraProjectUseHeard",
        "jiraHighPriorityHeard",
        "jiraBugTypeHeard",
        "jiraProductionBatch25Heard",
        "retryActionHeard",
        "retryOwnerPriyaHeard",
        "retryRecipientMayaHeard",
        "retryInitialTuesdayHeard",
        "retryCorrectedWednesdayHeard",
        "recapRequestHeard",
      ],
    },
    missingOrGarbledRequiredDetails: { type: "array", items: { type: "string" } },
    accidentalExtraActions: { type: "array", items: { type: "string" } },
    severeCutoff: { type: "boolean" },
    controlledSyntheticTestFitness: { type: "boolean" },
  },
  required: [
    ...QA_RESPONSE_SCHEMA.required,
    "taskFitness",
    "missingOrGarbledRequiredDetails",
    "accidentalExtraActions",
    "severeCutoff",
    "controlledSyntheticTestFitness",
  ],
});

export const CLEAR_ADDRESSEE_QA_PROMPT = `${CONTROLLED_ACTION_QA_PROMPT}

For this clear-addressee variant, judge each request's addressee independently. The workbook, Jira bug, retry action, and recap must each be unmistakably directed to John rather than to the other audible participant. The Wednesday correction must omit John's name yet clearly modify the retry action established moments earlier. Do not infer addressee clarity merely because John was named earlier in the meeting. controlledSyntheticTestFitness must be false if even one task could plausibly be directed to the other audible speaker.`;

export const CLEAR_ADDRESSEE_QA_FIELDS = Object.freeze([
  "workbookClearlyDirectedToJohn",
  "jiraClearlyDirectedToJohn",
  "retryActionClearlyDirectedToJohn",
  "recapClearlyDirectedToJohn",
  "wednesdayCorrectionBoundToRetryAction",
]);

export const CLEAR_ADDRESSEE_QA_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    ...CONTROLLED_ACTION_QA_RESPONSE_SCHEMA.properties,
    addresseeClarity: {
      type: "object",
      properties: Object.fromEntries(
        CLEAR_ADDRESSEE_QA_FIELDS.map((name) => [name, { type: "boolean" }]),
      ),
      required: [...CLEAR_ADDRESSEE_QA_FIELDS],
    },
  },
  required: [...CONTROLLED_ACTION_QA_RESPONSE_SCHEMA.required, "addresseeClarity"],
});

export const PLAN_CATALOG = Object.freeze({
  "un007-elevenlabs-sprint-v1": Object.freeze({
    fixturePath: FIXTURE_PATH,
    outputBase: OUTPUT_BASE,
    dialogueCharacterLimit: MAX_DIALOGUE_CHARACTERS,
    qaProfile: "strict_realism_v1",
    requiredJohnMentions: 1,
    scenarioRole: "single_action_synthetic_candidate",
    fourActionPositiveGroundTruth: false,
  }),
  "un007-elevenlabs-multiaction-v2": Object.freeze({
    fixturePath: MULTIACTION_FIXTURE_PATH,
    outputBase: MULTIACTION_OUTPUT_BASE,
    dialogueCharacterLimit: MULTIACTION_MAX_DIALOGUE_CHARACTERS,
    qaProfile: "controlled_multiaction_v2",
    requiredJohnMentions: 1,
    scenarioRole: "contextual_addressee_ambiguity_control",
    fourActionPositiveGroundTruth: false,
  }),
  "un007-elevenlabs-multiaction-clear-v3": Object.freeze({
    fixturePath: CLEAR_MULTIACTION_FIXTURE_PATH,
    outputBase: CLEAR_MULTIACTION_OUTPUT_BASE,
    dialogueCharacterLimit: CLEAR_MULTIACTION_MAX_DIALOGUE_CHARACTERS,
    qaProfile: "controlled_multiaction_clear_v3",
    requiredJohnMentions: 4,
    requiredSeedCount: 1,
    scenarioRole: "clear_addressee_four_action_positive_ground_truth",
    fourActionPositiveGroundTruth: true,
  }),
});

export const QA_PROFILES = Object.freeze({
  strict_realism_v1: Object.freeze({
    id: "strict_realism_v1",
    prompt: LISTENING_QA_PROMPT,
    responseSchema: QA_RESPONSE_SCHEMA,
    thresholds: QA_THRESHOLDS,
    classification: "indistinguishable_real_human_audio",
  }),
  controlled_multiaction_v2: Object.freeze({
    id: "controlled_multiaction_v2",
    prompt: CONTROLLED_ACTION_QA_PROMPT,
    responseSchema: CONTROLLED_ACTION_QA_RESPONSE_SCHEMA,
    thresholds: CONTROLLED_ACTION_QA_THRESHOLDS,
    classification: "owner_accepted_controlled_synthetic_test_input",
  }),
  controlled_multiaction_clear_v3: Object.freeze({
    id: "controlled_multiaction_clear_v3",
    prompt: CLEAR_ADDRESSEE_QA_PROMPT,
    responseSchema: CLEAR_ADDRESSEE_QA_RESPONSE_SCHEMA,
    thresholds: CONTROLLED_ACTION_QA_THRESHOLDS,
    classification: "owner_accepted_controlled_synthetic_test_input",
  }),
});

export function qaProfileForPlan(plan) {
  const profileId = plan?.renderPlan?.qaProfile || "strict_realism_v1";
  const profile = QA_PROFILES[profileId];
  if (!profile) fail("Plan names an unknown listening-QA profile");
  return profile;
}

function resolveQaProfile(profile) {
  if (!profile) return QA_PROFILES.strict_realism_v1;
  if (typeof profile === "string") {
    if (!QA_PROFILES[profile]) fail("Listening-QA profile is not allowlisted");
    return QA_PROFILES[profile];
  }
  if (!QA_PROFILES[profile.id] || QA_PROFILES[profile.id] !== profile) {
    fail("Listening-QA profile is not allowlisted");
  }
  return profile;
}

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

function boundedText(value, label, maximum = 4000) {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be nonempty text`);
  if (value.length > maximum) fail(`${label} exceeds ${maximum} characters`);
  return value.trim();
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function projectPath(path, projectRoot = PROJECT_ROOT) {
  const value = relative(projectRoot, resolve(path));
  if (!value || isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    fail("Artifact must remain inside the UsefulNote project");
  }
  return value.replaceAll("\\", "/");
}

export function redactError(error, secrets = []) {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join("[REDACTED]");
  }
  message = message
    .replace(/\bsk[_-][A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\bxi[_-][A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  if (/certificate|unable_to_get_issuer|self[- ]signed|CERT_/i.test(message)) {
    return "TLS certificate validation failed. On Windows, launch the project Node runtime with NODE_USE_SYSTEM_CA=1.";
  }
  return message.slice(0, 2000);
}

function assertNoSecrets(payload, secrets) {
  const serialized = Buffer.isBuffer(payload) ? payload.toString("utf8") : JSON.stringify(payload);
  for (const secret of secrets) {
    if (secret && serialized.includes(secret)) fail("Refusing to persist credential-bearing data");
  }
  if (/\b(?:sk|xi)[_-][A-Za-z0-9_-]{8,}/.test(serialized)) {
    fail("Refusing to persist a credential-shaped token");
  }
}

function safeHeaders(response) {
  const output = {};
  for (const name of ["content-type", "content-length", "request-id", "x-request-id"]) {
    const value = response?.headers?.get?.(name);
    if (typeof value === "string" && value.length <= 500) output[name] = value;
  }
  return output;
}

async function readBoundedResponse(response, maximumBytes, label) {
  const declared = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    fail(`${label} declares ${declared} bytes, above the ${maximumBytes}-byte limit`);
  }
  if (response?.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => {});
        fail(`${label} exceeded the ${maximumBytes}-byte limit`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maximumBytes) fail(`${label} exceeded the ${maximumBytes}-byte limit`);
  return bytes;
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`${label} was not valid JSON`);
  }
}

async function fetchBounded(
  url,
  { method = "GET", headers = {}, body, timeoutMs, maximumBytes, label, fetchImpl = fetch },
) {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:") fail(`${label} must use HTTPS`);
  const response = await fetchImpl(parsedUrl, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bytes = await readBoundedResponse(response, maximumBytes, label);
  const metadata = {
    status: response?.status || 0,
    headers: safeHeaders(response),
    byteLength: bytes.length,
    sha256: sha256(bytes),
  };
  if (!response?.ok) fail(`${label} failed with HTTP ${response?.status || "unknown"}`);
  return { bytes, metadata };
}

export function parseElevenLabsPlan(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(plan) || plan.schemaVersion !== 1) fail("Fixture schema is invalid");
  const definition = PLAN_CATALOG[plan.fixtureId];
  if (!definition) fail("Fixture id is not allowlisted");
  if (plan.meetingDate !== "2026-09-13") fail("Meeting date is invalid");
  if (plan.assistantAlias?.name !== "John" || plan.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent assistant alias");
  }
  const audible = plan.participants?.filter((item) => item?.audible === true) || [];
  if (audible.length !== 2 || audible.some((item) => !new Set(["maya", "priya"]).has(item.id))) {
    fail("Fixture must contain exactly two audible human speakers");
  }
  const render = plan.renderPlan;
  if (
    !isRecord(render) ||
    render.provider !== "elevenlabs" ||
    render.endpoint !== DIALOGUE_ENDPOINT ||
    render.voiceEndpoint !== VOICES_ENDPOINT ||
    render.model !== ELEVENLABS_MODEL ||
    render.outputFormat !== OUTPUT_FORMAT ||
    render.sampleRate !== 24000
  ) {
    fail("ElevenLabs render plan is invalid");
  }
  if ((render.qaProfile || "strict_realism_v1") !== definition.qaProfile) {
    fail("Render plan QA profile does not match its allowlisted fixture");
  }
  if (!Array.isArray(render.seeds) || render.seeds.length < 1 || render.seeds.length > MAX_SEEDS) {
    fail(`Render plan must contain between one and ${MAX_SEEDS} named seeds`);
  }
  if (definition.requiredSeedCount && render.seeds.length !== definition.requiredSeedCount) {
    fail(`${plan.fixtureId} must contain exactly ${definition.requiredSeedCount} named seed`);
  }
  const seedNames = new Set();
  const seedValues = new Set();
  for (const seed of render.seeds) {
    if (!/^[a-z][a-z0-9-]{2,31}$/.test(seed?.name || "")) fail("Seed name is invalid");
    if (!Number.isInteger(seed.value) || seed.value < 0 || seed.value > 4_294_967_295) {
      fail(`Seed ${seed.name} value is invalid`);
    }
    if (seedNames.has(seed.name) || seedValues.has(seed.value)) fail("Seeds must be unique");
    seedNames.add(seed.name);
    seedValues.add(seed.value);
  }
  if (
    !Array.isArray(render.dialogue) ||
    render.dialogue.length < 12 ||
    render.dialogue.length > 24
  ) {
    fail("Dialogue must contain between 12 and 24 turns");
  }
  const turnIds = new Set();
  for (const turn of render.dialogue) {
    if (!/^turn-[0-9]{2}$/.test(turn?.id || "") || turnIds.has(turn.id)) {
      fail("Dialogue turn ids must be unique turn-NN values");
    }
    turnIds.add(turn.id);
    if (!new Set(["maya", "priya"]).has(turn.speaker)) fail(`${turn.id} has an unknown speaker`);
    boundedText(turn.text, `${turn.id}.text`, 500);
  }
  const dialogueText = render.dialogue.map((turn) => turn.text).join("\n");
  if (dialogueText.length > definition.dialogueCharacterLimit) {
    fail(`Dialogue exceeds ${definition.dialogueCharacterLimit} characters`);
  }
  const forbiddenDialogue =
    plan.fixtureId === "un007-elevenlabs-sprint-v1"
      ? /\b(?:provider|benchmark|test|schema|status|tool call)\b/i
      : /\b(?:benchmark|test|schema|status|tool call|single item)\b/i;
  if (forbiddenDialogue.test(dialogueText)) {
    fail("Dialogue contains provider or evaluation-shaped wording");
  }
  if ((dialogueText.match(/\bJohn\b/g) || []).length !== definition.requiredJohnMentions) {
    fail(`John must be named exactly ${definition.requiredJohnMentions} times in the dialogue`);
  }
  const requestIndex = render.dialogue.findIndex((turn) => /\bJohn\b/i.test(turn.text));
  const correctionIndex = render.dialogue.findIndex((turn) =>
    /(?:Wednesday instead|retry breakdown Wednesday)/i.test(turn.text),
  );
  if (requestIndex < 4 || requestIndex > Math.floor(render.dialogue.length * 0.65)) {
    fail("The John request must occur awkwardly in the middle of the discussion");
  }
  if (
    correctionIndex <= requestIndex + 2 ||
    /\bJohn\b/.test(render.dialogue[correctionIndex].text)
  ) {
    fail("The later contextual correction must not repeat John's name");
  }
  if (!dialogueText.includes("Mm-hm") || !dialogueText.includes("[hesitates]")) {
    fail("Dialogue is missing natural hesitation or backchannel cues");
  }
  if (!dialogueText.includes("[jumping in]") || !dialogueText.includes("although—")) {
    fail("Dialogue is missing an interruption cue");
  }
  const calls = plan.referenceGroundTruth?.expectedToolCalls;
  if (plan.fixtureId === "un007-elevenlabs-sprint-v1") {
    const action = calls?.[0];
    if (
      !Array.isArray(calls) ||
      calls.length !== 1 ||
      action?.name !== "upsert_action_item" ||
      action?.arguments?.title !== "Send the retry breakdown to Maya" ||
      action?.arguments?.owner !== "Priya" ||
      action?.arguments?.due_date !== "2026-09-16" ||
      action?.initialRequestTurnId !== render.dialogue[requestIndex].id ||
      action?.correctionTurnId !== render.dialogue[correctionIndex].id
    ) {
      fail("Ground truth does not bind the corrected mid-meeting action");
    }
  } else {
    const expectedNames = [
      "create_spreadsheet_workbook",
      "create_jira_ticket",
      "upsert_action_item",
      "create_meeting_summary",
    ];
    if (
      !Array.isArray(calls) ||
      calls.length !== expectedNames.length ||
      calls.some((call, index) => call?.name !== expectedNames[index]) ||
      plan.referenceGroundTruth?.ordered !== true ||
      new Set(calls.map((call) => call.applicationRequestId)).size !== calls.length
    ) {
      fail("V2 ground truth must contain the four ordered actions");
    }
    const [workbook, jira, action, recap] = calls;
    if (
      workbook.arguments?.filename !== "Provider cost plan.xlsx" ||
      workbook.arguments?.sheet_name !== "Cost plan" ||
      sha256Json(workbook.arguments?.columns) !==
        sha256Json(["Provider", "Model", "Monthly estimate", "Owner", "Trial end"])
    ) {
      fail("V2 workbook ground truth is invalid");
    }
    if (
      jira.arguments?.project_key !== "USE" ||
      jira.arguments?.issue_type !== "bug" ||
      jira.arguments?.priority !== "high" ||
      !jira.arguments?.summary?.includes("25")
    ) {
      fail("V2 Jira ground truth is invalid");
    }
    if (
      action.arguments?.title !== "Send the retry breakdown to Maya" ||
      action.arguments?.owner !== "Priya" ||
      action.arguments?.due_date !== "2026-09-16" ||
      action.correctionTurnId !== render.dialogue[correctionIndex].id
    ) {
      fail("V2 corrected action ground truth is invalid");
    }
    if (
      !Array.isArray(recap.arguments?.decisions) ||
      !Array.isArray(recap.arguments?.action_items) ||
      !Array.isArray(recap.arguments?.unresolved_items)
    ) {
      fail("V2 recap ground truth is invalid");
    }
    const requestIndexes = calls.map((call) =>
      render.dialogue.findIndex((turn) => turn.id === call.requestTurnId),
    );
    if (
      requestIndexes.some((index) => index < 0) ||
      requestIndexes.some(
        (index, position) => position > 0 && index - requestIndexes[position - 1] < 2,
      ) ||
      requestIndexes.at(-1) < render.dialogue.length - 3
    ) {
      fail("V2 action requests must remain separated through the meeting");
    }
    const requiredWording = [
      /provider, model, monthly estimate, owner, and trial end/i,
      /high-priority Jira bug in USE/i,
      /production batch staying at twenty-five/i,
      /Priya down to send me that breakdown by Tuesday/i,
      /retry breakdown Wednesday/i,
      /concise recap/i,
    ];
    if (requiredWording.some((pattern) => !pattern.test(dialogueText))) {
      fail("V2 dialogue is missing a required natural task detail");
    }
    if (plan.fixtureId === "un007-elevenlabs-multiaction-clear-v3") {
      const requestTurns = calls.map((call) =>
        render.dialogue.find((turn) => turn.id === call.requestTurnId),
      );
      if (requestTurns.some((turn) => !/\bJohn\b/.test(turn.text))) {
        fail("V3 must re-establish John as addressee for every new task");
      }
      if (
        correctionIndex !== requestIndexes[2] + 2 ||
        /\bJohn\b/.test(render.dialogue[correctionIndex].text)
      ) {
        fail("V3 Wednesday correction must immediately and elliptically bind the retry action");
      }
    }
  }
  if (
    !Array.isArray(plan.referenceGroundTruth?.nonActions) ||
    plan.referenceGroundTruth.nonActions.length < 2
  ) {
    fail("Ground truth must retain tentative non-actions");
  }
  return plan;
}

function voiceModelIds(voice) {
  return new Set([
    ...(Array.isArray(voice?.high_quality_base_model_ids) ? voice.high_quality_base_model_ids : []),
    ...(Array.isArray(voice?.verified_languages)
      ? voice.verified_languages.map((item) => item?.model_id).filter(Boolean)
      : []),
  ]);
}

function normalizedLabel(voice, name) {
  return String(voice?.labels?.[name] || "")
    .trim()
    .toLowerCase();
}

function englishVoiceRank(voice) {
  const signals = [
    normalizedLabel(voice, "language"),
    ...(Array.isArray(voice?.verified_languages)
      ? voice.verified_languages.flatMap((item) => [
          String(item?.language || "").toLowerCase(),
          String(item?.locale || "").toLowerCase(),
        ])
      : []),
  ].filter(Boolean);
  if (signals.some((value) => value === "en" || value === "eng" || value.startsWith("en-"))) {
    return 2;
  }
  // ElevenLabs' default premade voices can omit language metadata even though
  // the returned voice ID is valid for an English Text-to-Dialogue request.
  return signals.length === 0 && voice?.category === "premade" ? 1 : 0;
}

function conversationalRank(voice) {
  const useCase = normalizedLabel(voice, "use_case").replaceAll("_", " ");
  return /\bconversation(?:al)?\b|\bchat\b|\bpodcast\b/.test(useCase) ? 1 : 0;
}

function englishAccentRank(voice) {
  const accent = normalizedLabel(voice, "accent");
  if (!accent) return 0;
  return /american|british|english|australian|canadian|irish|scottish|neutral/.test(accent) ? 1 : 0;
}

function voiceScore(voice) {
  const modelIds = voiceModelIds(voice);
  const recordingQuality = String(voice.recording_quality || "").toLowerCase();
  let score = conversationalRank(voice) * 400;
  score += englishVoiceRank(voice) * 120;
  score += englishAccentRank(voice) * 30;
  if (voice.category === "premade") score += 80;
  if (modelIds.has(ELEVENLABS_MODEL)) score += 40;
  if (recordingQuality === "studio") score += 30;
  else if (/high|professional/.test(recordingQuality)) score += 20;
  return score;
}

export function selectVoices(voices, speakers = ["maya", "priya"]) {
  if (!Array.isArray(voices)) fail("Voice discovery response is invalid");
  const byId = new Map();
  for (const voice of voices) {
    const id = typeof voice?.voice_id === "string" ? voice.voice_id.trim() : "";
    const name = typeof voice?.name === "string" ? voice.name.trim() : "";
    const category = typeof voice?.category === "string" ? voice.category.trim() : "";
    if (!id || !name || !category || voice.is_legacy === true) continue;
    if (!(category === "premade" || voice.is_owner === true)) continue;
    if (englishVoiceRank(voice) === 0) continue;
    if (!byId.has(id) || voiceScore(voice) > voiceScore(byId.get(id))) byId.set(id, voice);
  }
  const ranked = [...byId.values()].sort(
    (left, right) =>
      voiceScore(right) - voiceScore(left) ||
      left.name.localeCompare(right.name, "en") ||
      left.voice_id.localeCompare(right.voice_id, "en"),
  );
  if (ranked.length < 2)
    fail("Fewer than two valid English premade or owned voice IDs are available");
  const first = ranked[0];
  const firstGender = normalizedLabel(first, "gender");
  const remaining = ranked.slice(1).sort((left, right) => {
    const distinctGender = (candidate) => {
      const candidateGender = normalizedLabel(candidate, "gender");
      return candidateGender && firstGender && candidateGender !== firstGender ? 1 : 0;
    };
    const compatibleAccent = (candidate) =>
      englishAccentRank(first) && englishAccentRank(candidate) ? 1 : 0;
    return (
      distinctGender(right) - distinctGender(left) ||
      compatibleAccent(right) - compatibleAccent(left) ||
      voiceScore(right) - voiceScore(left) ||
      left.name.localeCompare(right.name, "en") ||
      left.voice_id.localeCompare(right.voice_id, "en")
    );
  });
  return [first, remaining[0]].map((voice, index) => ({
    speaker: speakers[index],
    voiceId: voice.voice_id,
    name: voice.name,
    category: voice.category,
  }));
}

export async function discoverVoices({ apiKey, fetchImpl = fetch } = {}) {
  const voices = [];
  const pages = [];
  let nextPageToken = null;
  for (let page = 0; page < MAX_VOICE_PAGES; page++) {
    const url = new URL(VOICES_ENDPOINT);
    url.searchParams.set("page_size", "100");
    url.searchParams.set("sort", "name");
    url.searchParams.set("sort_direction", "asc");
    url.searchParams.set("include_total_count", "false");
    if (nextPageToken) url.searchParams.set("next_page_token", nextPageToken);
    const result = await fetchBounded(url, {
      headers: { "xi-api-key": apiKey },
      timeoutMs: VOICE_TIMEOUT_MS,
      maximumBytes: MAX_VOICES_RESPONSE_BYTES,
      label: "ElevenLabs voice discovery",
      fetchImpl,
    });
    const payload = parseJson(result.bytes, "ElevenLabs voice discovery response");
    if (!Array.isArray(payload?.voices)) fail("ElevenLabs voice discovery omitted voices");
    voices.push(...payload.voices);
    pages.push({
      page: page + 1,
      request: {
        method: "GET",
        endpoint: VOICES_ENDPOINT,
        query: {
          pageSize: 100,
          sort: "name",
          sortDirection: "asc",
          includeTotalCount: false,
          continuation: Boolean(nextPageToken),
        },
        urlSha256: sha256(Buffer.from(url.toString(), "utf8")),
      },
      response: result.metadata,
    });
    if (!payload.has_more) break;
    nextPageToken = boundedText(payload.next_page_token, "next_page_token", 1000);
    if (page === MAX_VOICE_PAGES - 1) fail("ElevenLabs voice discovery exceeded its page limit");
  }
  return { selected: selectVoices(voices), pages };
}

export function buildDialogueRequest(plan, selectedVoices, seed) {
  const voiceBySpeaker = new Map(selectedVoices.map((item) => [item.speaker, item.voiceId]));
  const body = {
    inputs: plan.renderPlan.dialogue.map((turn) => ({
      text: turn.text,
      voice_id: voiceBySpeaker.get(turn.speaker),
    })),
    model_id: ELEVENLABS_MODEL,
    language_code: plan.renderPlan.languageCode,
    seed: seed.value,
    apply_text_normalization: plan.renderPlan.applyTextNormalization,
  };
  if (body.inputs.some((item) => !item.voice_id)) fail("A dialogue speaker has no selected voice");
  return body;
}

export function wrapPcm24000(pcmBytes) {
  const bytes = Buffer.from(pcmBytes);
  if (!bytes.length || bytes.length % 2)
    fail("ElevenLabs PCM response must contain complete PCM16 samples");
  const samples = new Int16Array(bytes.length / 2);
  for (let index = 0; index < samples.length; index++)
    samples[index] = bytes.readInt16LE(index * 2);
  return encodePcm16MonoWav(24000, samples);
}

export async function requestDialogue({ apiKey, body, fetchImpl = fetch } = {}) {
  const url = new URL(DIALOGUE_ENDPOINT);
  url.searchParams.set("output_format", OUTPUT_FORMAT);
  const serializedBody = JSON.stringify(body);
  const startedAt = new Date();
  const result = await fetchBounded(url, {
    method: "POST",
    headers: { "content-type": "application/json", "xi-api-key": apiKey },
    body: serializedBody,
    timeoutMs: DIALOGUE_TIMEOUT_MS,
    maximumBytes: MAX_AUDIO_RESPONSE_BYTES,
    label: "ElevenLabs dialogue generation",
    fetchImpl,
  });
  const completedAt = new Date();
  const wavBytes = wrapPcm24000(result.bytes);
  const wav = parseProviderWav(wavBytes);
  if (wav.durationMs < 30_000 || wav.durationMs > 180_000) {
    fail(`ElevenLabs dialogue duration ${Math.round(wav.durationMs)} ms is outside 30-180 seconds`);
  }
  return {
    wavBytes,
    requestMetadata: {
      method: "POST",
      url: url.toString(),
      bodySha256: sha256(Buffer.from(serializedBody, "utf8")),
      bodyByteLength: Buffer.byteLength(serializedBody),
      sentAt: startedAt.toISOString(),
    },
    responseMetadata: {
      ...result.metadata,
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      pcmSha256: result.metadata.sha256,
      pcmByteLength: result.metadata.byteLength,
      wavSha256: wav.sha256,
      wavByteLength: wav.byteLength,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
    },
  };
}

function responseText(providerResponse) {
  const parts = providerResponse?.candidates?.[0]?.content?.parts;
  const text = (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!text) fail("Gemini returned no listening-QA assessment");
  return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
}

export function parseListeningQa(
  providerResponse,
  durationMs,
  profile = QA_PROFILES.strict_realism_v1,
) {
  const qaProfile = resolveQaProfile(profile);
  const value = parseJson(
    Buffer.from(responseText(providerResponse), "utf8"),
    "Gemini listening QA",
  );
  const scores = {};
  for (const name of Object.keys(QA_THRESHOLDS)) {
    const score = Number(value?.scores?.[name]?.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) fail(`QA score ${name} is invalid`);
    scores[name] = {
      score: Math.round(score * 100) / 100,
      description: boundedText(value.scores[name].description, `scores.${name}.description`, 2000),
    };
  }
  for (const name of [
    "johnAddressedNaturally",
    "correctionUnderstoodWithoutRepeatedName",
    "tentativeIdeaRemainedTentative",
    "benchmarkShapedWording",
    "sequentialReadAloud",
    "audibleCompletion",
    "acceptableAsRealOfficeMeeting",
  ]) {
    if (typeof value?.[name] !== "boolean") fail(`QA field ${name} must be boolean`);
  }
  if (!Array.isArray(value.timestampedObservations) || value.timestampedObservations.length < 4) {
    fail("Listening QA requires at least four timestamped observations");
  }
  const timestampedObservations = value.timestampedObservations.map((item, index) => {
    const timestampMs = Number(item?.timestampMs);
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > durationMs + 1000) {
      fail(`QA timestamp ${index} is outside the WAV duration`);
    }
    return {
      timestampMs,
      observation: boundedText(item?.observation, `timestampedObservations.${index}`, 1500),
    };
  });
  if (!Array.isArray(value.criticalFailures) || value.criticalFailures.length > 20) {
    fail("QA criticalFailures must be a bounded array");
  }
  const criticalFailures = value.criticalFailures.map((item, index) =>
    boundedText(item, `criticalFailures.${index}`, 1500),
  );
  const thresholdPass = Object.entries(qaProfile.thresholds).every(
    ([name, threshold]) => scores[name].score >= threshold,
  );
  const strictInvariantPass =
    value.johnAddressedNaturally &&
    value.correctionUnderstoodWithoutRepeatedName &&
    value.tentativeIdeaRemainedTentative &&
    !value.benchmarkShapedWording &&
    !value.sequentialReadAloud &&
    value.audibleCompletion &&
    value.acceptableAsRealOfficeMeeting;
  const base = {
    profile: qaProfile.id,
    scores,
    johnAddressedNaturally: value.johnAddressedNaturally,
    correctionUnderstoodWithoutRepeatedName: value.correctionUnderstoodWithoutRepeatedName,
    tentativeIdeaRemainedTentative: value.tentativeIdeaRemainedTentative,
    benchmarkShapedWording: value.benchmarkShapedWording,
    sequentialReadAloud: value.sequentialReadAloud,
    audibleCompletion: value.audibleCompletion,
    timestampedObservations,
    criticalFailures,
    acceptableAsRealOfficeMeeting: value.acceptableAsRealOfficeMeeting,
    verdictReason: boundedText(value.verdictReason, "verdictReason", 3000),
  };
  if (qaProfile.id === "strict_realism_v1") {
    return {
      ...base,
      thresholdPass,
      invariantPass: strictInvariantPass,
      acceptedForFixtureComparison: thresholdPass && strictInvariantPass,
      acceptedClassification:
        thresholdPass && strictInvariantPass ? qaProfile.classification : null,
      excludedClassification: null,
    };
  }

  if (!isRecord(value.taskFitness)) fail("Controlled QA is missing taskFitness");
  const taskFitness = {};
  for (const name of CONTROLLED_ACTION_QA_RESPONSE_SCHEMA.properties.taskFitness.required) {
    if (typeof value.taskFitness[name] !== "boolean") {
      fail(`Controlled QA taskFitness.${name} must be boolean`);
    }
    taskFitness[name] = value.taskFitness[name];
  }
  const readBoundedList = (items, label) => {
    if (!Array.isArray(items) || items.length > 20) fail(`${label} must be a bounded array`);
    return items.map((item, index) => boundedText(item, `${label}.${index}`, 1000));
  };
  const missingOrGarbledRequiredDetails = readBoundedList(
    value.missingOrGarbledRequiredDetails,
    "missingOrGarbledRequiredDetails",
  );
  const accidentalExtraActions = readBoundedList(
    value.accidentalExtraActions,
    "accidentalExtraActions",
  );
  if (typeof value.severeCutoff !== "boolean") fail("Controlled QA severeCutoff must be boolean");
  if (typeof value.controlledSyntheticTestFitness !== "boolean") {
    fail("Controlled QA controlledSyntheticTestFitness must be boolean");
  }
  let addresseeClarity = null;
  let addresseeClarityPass = true;
  if (qaProfile.id === "controlled_multiaction_clear_v3") {
    if (!isRecord(value.addresseeClarity)) fail("Clear-addressee QA is missing addresseeClarity");
    addresseeClarity = {};
    for (const name of CLEAR_ADDRESSEE_QA_FIELDS) {
      if (typeof value.addresseeClarity[name] !== "boolean") {
        fail(`Clear-addressee QA addresseeClarity.${name} must be boolean`);
      }
      addresseeClarity[name] = value.addresseeClarity[name];
    }
    addresseeClarityPass = Object.values(addresseeClarity).every(Boolean);
  }
  const heardRatio =
    Object.values(taskFitness).filter(Boolean).length / Object.keys(taskFitness).length;
  const controlledTestFitnessScore =
    Math.round(
      (scores.conversationNaturalness.score * 0.3 +
        scores.taskRequestOrganicness.score * 0.3 +
        scores.overlapInterruptionRealism.score * 0.1 +
        heardRatio * 10 * 0.2 +
        (value.audibleCompletion ? 10 : 0) * 0.1) *
        100,
    ) / 100;
  const taskFitnessPass = Object.values(taskFitness).every(Boolean);
  const controlledInvariantPass =
    value.johnAddressedNaturally &&
    value.correctionUnderstoodWithoutRepeatedName &&
    value.tentativeIdeaRemainedTentative &&
    !value.benchmarkShapedWording &&
    value.audibleCompletion &&
    !value.severeCutoff &&
    !criticalFailures.some((item) => /severe.*cut|cut.?off|truncat|missing|garbl/i.test(item)) &&
    value.controlledSyntheticTestFitness &&
    addresseeClarityPass &&
    taskFitnessPass &&
    missingOrGarbledRequiredDetails.length === 0 &&
    accidentalExtraActions.length === 0;
  const accepted = thresholdPass && controlledInvariantPass;
  return {
    ...base,
    taskFitness,
    missingOrGarbledRequiredDetails,
    accidentalExtraActions,
    severeCutoff: value.severeCutoff,
    controlledSyntheticTestFitness: value.controlledSyntheticTestFitness,
    addresseeClarity,
    addresseeClarityPass,
    controlledTestFitnessScore,
    thresholdPass,
    invariantPass: controlledInvariantPass,
    acceptedForFixtureComparison: accepted,
    acceptedClassification: accepted ? qaProfile.classification : null,
    excludedClassification: "indistinguishable_real_human_audio",
  };
}

export async function requestListeningQa({
  geminiApiKey,
  wavBytes,
  qaProfile = QA_PROFILES.strict_realism_v1,
  fetchImpl = fetch,
} = {}) {
  const resolvedProfile = resolveQaProfile(qaProfile);
  const wav = parseProviderWav(wavBytes);
  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [
          { text: resolvedProfile.prompt },
          { inlineData: { mimeType: "audio/wav", data: Buffer.from(wavBytes).toString("base64") } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: resolvedProfile.responseSchema,
    },
  };
  const serializedBody = JSON.stringify(requestBody);
  if (Buffer.byteLength(serializedBody) >= 20 * 1024 * 1024) {
    fail("Gemini inline listening-QA request is 20MB or larger");
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(QA_MODEL)}:generateContent`;
  const startedAt = new Date();
  const result = await fetchBounded(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": geminiApiKey },
    body: serializedBody,
    timeoutMs: QA_TIMEOUT_MS,
    maximumBytes: MAX_QA_RESPONSE_BYTES,
    label: "Gemini listening QA",
    fetchImpl,
  });
  const completedAt = new Date();
  const providerResponse = parseJson(result.bytes, "Gemini listening-QA response");
  return {
    audioSha256: wav.sha256,
    rawResponseBytes: result.bytes,
    assessment: parseListeningQa(providerResponse, wav.durationMs, resolvedProfile),
    requestMetadata: {
      method: "POST",
      url,
      model: QA_MODEL,
      profile: resolvedProfile.id,
      promptSha256: sha256(Buffer.from(resolvedProfile.prompt, "utf8")),
      responseSchemaSha256: sha256Json(resolvedProfile.responseSchema),
      bodySha256: sha256(Buffer.from(serializedBody, "utf8")),
      bodyByteLength: Buffer.byteLength(serializedBody),
      inlineAudioSha256: wav.sha256,
      inlineAudioByteLength: wav.byteLength,
      sentAt: startedAt.toISOString(),
    },
    responseMetadata: {
      ...result.metadata,
      receivedAt: completedAt.toISOString(),
      latencyMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      finishReason: providerResponse?.candidates?.[0]?.finishReason || null,
    },
  };
}

export function createFilesystemArtifactStore({ projectRoot = PROJECT_ROOT } = {}) {
  const ensureProjectPath = (path) => projectPath(path, projectRoot);
  const artifact = (path, bytes) => ({
    path: ensureProjectPath(path),
    byteLength: bytes.length,
    sha256: sha256(bytes),
  });
  return {
    async reserveRoot(path) {
      ensureProjectPath(path);
      await mkdir(dirname(path), { recursive: true });
      await mkdir(path).catch((error) => {
        if (error?.code === "EEXIST")
          fail("Output directory already exists; choose a new run directory");
        throw error;
      });
    },
    async makeDirectory(path) {
      ensureProjectPath(path);
      await mkdir(path);
    },
    async writeBytes(path, value) {
      ensureProjectPath(path);
      const bytes = Buffer.from(value);
      await writeFile(path, bytes, { flag: "wx" });
      return artifact(path, bytes);
    },
    async writeJson(path, value, secrets = []) {
      ensureProjectPath(path);
      assertNoSecrets(value, secrets);
      const bytes = jsonBytes(value);
      await writeFile(path, bytes, { flag: "wx" });
      return artifact(path, bytes);
    },
  };
}

function seedDirectory(outputRoot, seed) {
  return join(outputRoot, `seed-${seed.name}-${seed.value}`);
}

export async function generateElevenLabsSprint({
  plan,
  planBytes = jsonBytes(plan),
  planPath = FIXTURE_PATH,
  outputRoot,
  apiKey,
  geminiApiKey,
  store = createFilesystemArtifactStore(),
  discoverVoicesImpl = discoverVoices,
  generateDialogueImpl = requestDialogue,
  listeningQaImpl = requestListeningQa,
  now = () => new Date(),
} = {}) {
  const parsedPlan = parseElevenLabsPlan(plan);
  const planDefinition = PLAN_CATALOG[parsedPlan.fixtureId];
  const qaProfile = qaProfileForPlan(parsedPlan);
  boundedText(apiKey, "ElevenLabs API key", 500);
  boundedText(geminiApiKey, "Gemini API key", 500);
  if (typeof outputRoot !== "string" || !outputRoot) fail("outputRoot is required");
  const secrets = [apiKey, geminiApiKey];
  await store.reserveRoot(outputRoot);

  let discovery;
  try {
    discovery = await discoverVoicesImpl({ apiKey });
  } catch (error) {
    const failure = {
      schemaVersion: 1,
      status: "voice_discovery_failed",
      at: now().toISOString(),
      retries: 0,
      error: redactError(error, secrets),
    };
    await store.writeJson(join(outputRoot, "failure.json"), failure, secrets);
    throw new Error(failure.error);
  }
  const selectedVoices = discovery.selected;
  if (!Array.isArray(selectedVoices) || selectedVoices.length !== 2) {
    fail("Voice discovery must select exactly two voices");
  }
  const voiceArtifact = await store.writeJson(
    join(outputRoot, "voice-selection.json"),
    {
      schemaVersion: 1,
      provider: "elevenlabs",
      endpoint: VOICES_ENDPOINT,
      modelCompatibilityTarget: ELEVENLABS_MODEL,
      pages: discovery.pages,
      selected: selectedVoices.map(({ speaker, voiceId, name, category }) => ({
        speaker,
        voiceId,
        name,
        category,
      })),
      selection: "deterministic quality ranking with distinct voice ids",
    },
    secrets,
  );

  const results = [];
  let dialogueAttemptCount = 0;
  let qaAttemptCount = 0;
  for (const seed of parsedPlan.renderPlan.seeds) {
    const directory = seedDirectory(outputRoot, seed);
    await store.makeDirectory(directory);
    const body = buildDialogueRequest(parsedPlan, selectedVoices, seed);
    const requestRecord = {
      schemaVersion: 1,
      seed,
      endpoint: `${DIALOGUE_ENDPOINT}?output_format=${OUTPUT_FORMAT}`,
      method: "POST",
      body,
      bodySha256: sha256Json(body),
      bodyByteLength: Buffer.byteLength(JSON.stringify(body)),
      authentication: "xi-api-key header present; value excluded",
    };
    await store.writeJson(join(directory, "dialogue-request.json"), requestRecord, secrets);
    try {
      dialogueAttemptCount++;
      const generated = await generateDialogueImpl({ apiKey, body, seed });
      const wavBytes = Buffer.from(generated.wavBytes);
      const wav = parseProviderWav(wavBytes);
      if (
        generated.responseMetadata?.wavSha256 &&
        generated.responseMetadata.wavSha256 !== wav.sha256
      ) {
        fail("Dialogue response metadata does not bind the exact WAV");
      }
      const audioArtifact = await store.writeBytes(join(directory, "dialogue.wav"), wavBytes);
      const responseArtifact = await store.writeJson(
        join(directory, "dialogue-response.json"),
        {
          schemaVersion: 1,
          request: generated.requestMetadata,
          response: generated.responseMetadata,
          exactWav: audioArtifact,
        },
        secrets,
      );
      qaAttemptCount++;
      const qa = await listeningQaImpl({
        geminiApiKey,
        wavBytes,
        seed,
        expectedAudioSha256: wav.sha256,
        qaProfile,
      });
      if (qa.audioSha256 !== wav.sha256) fail("Listening QA did not bind the exact seed WAV");
      await store.makeDirectory(join(directory, "listening-qa"));
      const qaRequestArtifact = await store.writeJson(
        join(directory, "listening-qa", "request-metadata.json"),
        qa.requestMetadata,
        secrets,
      );
      assertNoSecrets(qa.rawResponseBytes, secrets);
      const qaRawArtifact = await store.writeBytes(
        join(directory, "listening-qa", "raw-provider-response.json"),
        qa.rawResponseBytes,
      );
      const qaResultArtifact = await store.writeJson(
        join(directory, "listening-qa", "result.json"),
        {
          schemaVersion: 1,
          exactWavSha256: wav.sha256,
          profile: qaProfile.id,
          thresholds: qaProfile.thresholds,
          response: qa.responseMetadata,
          assessment: qa.assessment,
          rawProviderResponse: qaRawArtifact,
        },
        secrets,
      );
      const accepted = qa.assessment?.acceptedForFixtureComparison === true;
      const seedManifest = {
        schemaVersion: 1,
        kind: "un007_elevenlabs_dialogue_seed",
        status: accepted ? "perceptual_listening_accepted" : "perceptual_listening_rejected",
        generatedAt: now().toISOString(),
        evidenceClass: "private_synthetic_audio_input_preparation",
        acceptanceScope:
          "Fixture realism only; this is not provider, extension, or real-Google-Meet acceptance.",
        seed,
        voiceSelection: voiceArtifact,
        request: requestRecord,
        response: responseArtifact,
        audio: {
          ...audioArtifact,
          durationMs: wav.durationMs,
          sampleRate: wav.sampleRate,
          channels: wav.channels,
          bitsPerSample: wav.bitsPerSample,
        },
        listeningQa: {
          model: QA_MODEL,
          profile: qaProfile.id,
          exactWavSha256: wav.sha256,
          request: qaRequestArtifact,
          rawResponse: qaRawArtifact,
          result: qaResultArtifact,
          thresholds: qaProfile.thresholds,
          accepted,
        },
        audioClassification: {
          acceptedClassification: accepted ? qaProfile.classification : null,
          excludedClassification:
            qaProfile.id !== "strict_realism_v1" ? "indistinguishable_real_human_audio" : null,
          basis:
            qaProfile.id !== "strict_realism_v1"
              ? "Controlled action-test fitness; separate real-human AMI fixtures cover authentic acoustics."
              : "Strict perceptual realism gate.",
        },
        groundTruthClassification: {
          scenarioRole: planDefinition.scenarioRole,
          fourActionPositiveGroundTruth: planDefinition.fourActionPositiveGroundTruth,
          eligibleAsFourActionPositiveGroundTruth:
            accepted && planDefinition.fourActionPositiveGroundTruth,
        },
        eligibleForProviderComparison: accepted,
      };
      const manifestArtifact = await store.writeJson(
        join(directory, "manifest.json"),
        seedManifest,
        secrets,
      );
      results.push({
        seed,
        status: seedManifest.status,
        accepted,
        controlledTestFitnessScore: qa.assessment?.controlledTestFitnessScore ?? null,
        eligibleAsFourActionPositiveGroundTruth:
          accepted && planDefinition.fourActionPositiveGroundTruth,
        audio: audioArtifact,
        manifestArtifact,
      });
    } catch (error) {
      const failure = {
        schemaVersion: 1,
        status: "seed_failed_no_retry",
        at: now().toISOString(),
        seed,
        retries: 0,
        error: redactError(error, secrets),
      };
      const failureArtifact = await store.writeJson(
        join(directory, "failure.json"),
        failure,
        secrets,
      );
      results.push({ seed, status: failure.status, accepted: false, failureArtifact });
    }
  }

  const acceptedResults = results.filter((item) => item.accepted);
  const rankedAcceptedResults =
    qaProfile.id !== "strict_realism_v1"
      ? [...acceptedResults].sort(
          (left, right) =>
            (right.controlledTestFitnessScore ?? -1) - (left.controlledTestFitnessScore ?? -1) ||
            left.seed.name.localeCompare(right.seed.name, "en"),
        )
      : acceptedResults;
  const rootManifest = {
    schemaVersion: 1,
    kind: "un007_elevenlabs_dialogue_fixture_search",
    generatedAt: now().toISOString(),
    evidenceClass: "private_synthetic_audio_input_preparation",
    provider: {
      name: "elevenlabs",
      endpoint: DIALOGUE_ENDPOINT,
      model: ELEVENLABS_MODEL,
      outputFormat: OUTPUT_FORMAT,
      authentication: "project secret used only in xi-api-key request headers",
      retries: 0,
    },
    plan: {
      path: projectPath(planPath),
      fixtureId: parsedPlan.fixtureId,
      sha256: sha256(planBytes),
      dialogueCharacters: parsedPlan.renderPlan.dialogue.map((turn) => turn.text).join("\n").length,
      seedCount: parsedPlan.renderPlan.seeds.length,
    },
    voiceSelection: voiceArtifact,
    qa: {
      provider: "google-gemini",
      model: QA_MODEL,
      profile: qaProfile.id,
      thresholds: qaProfile.thresholds,
      ranking:
        qaProfile.id !== "strict_realism_v1"
          ? "natural flow, request intelligibility, audible completion, and lack of benchmark wording"
          : "strict real-human perceptual realism",
    },
    groundTruthClassification: {
      scenarioRole: planDefinition.scenarioRole,
      fourActionPositiveGroundTruth: planDefinition.fourActionPositiveGroundTruth,
      eligiblePositiveSeeds: rankedAcceptedResults
        .filter(() => planDefinition.fourActionPositiveGroundTruth)
        .map((item) => item.seed.name),
    },
    audioClassificationPolicy: {
      eligibleClassification: qaProfile.classification,
      excludedClassification:
        qaProfile.id !== "strict_realism_v1" ? "indistinguishable_real_human_audio" : null,
    },
    results,
    acceptedSeeds: rankedAcceptedResults.map((item) => item.seed.name),
    completedSeedCount: results.length,
    failedSeedCount: results.filter((item) => item.status === "seed_failed_no_retry").length,
    liveCalls: {
      voiceDiscovery: discovery.pages.length,
      dialogueGenerationPlanned: parsedPlan.renderPlan.seeds.length,
      dialogueGenerationAttempted: dialogueAttemptCount,
      listeningQaMaximum: parsedPlan.renderPlan.seeds.length,
      listeningQaAttempted: qaAttemptCount,
      retries: 0,
    },
  };
  const manifestArtifact = await store.writeJson(
    join(outputRoot, "manifest.json"),
    rootManifest,
    secrets,
  );
  return { manifest: rootManifest, manifestArtifact };
}

export function assertWindowsSystemCa(platform = process.platform, env = process.env) {
  if (platform === "win32" && env.NODE_USE_SYSTEM_CA !== "1") {
    fail(
      "Windows system CA is not enabled. Set NODE_USE_SYSTEM_CA=1 before launching the project Node runtime.",
    );
  }
}

export function parseCliArgs(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const output = { planId: "un007-elevenlabs-sprint-v1" };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value) fail(`${flag || "argument"} needs a value`);
    if (flag === "--confirm-paid-live") output.confirmation = value;
    else if (flag === "--output-dir") output.outputDir = value;
    else if (flag === "--plan") output.planId = value;
    else fail(`Unknown option: ${flag}`);
  }
  if (output.confirmation !== "UN-007") fail("Live generation requires --confirm-paid-live UN-007");
  if (!output.outputDir) fail("--output-dir is required");
  const definition = PLAN_CATALOG[output.planId];
  if (!definition) fail("--plan must name an allowlisted ElevenLabs fixture");
  const outputRoot = resolve(PROJECT_ROOT, output.outputDir);
  const withinBase = relative(definition.outputBase, outputRoot);
  if (!withinBase || isAbsolute(withinBase) || withinBase.split(/[\\/]/).includes("..")) {
    fail(`--output-dir must name a new child of ${projectPath(definition.outputBase)}`);
  }
  return {
    outputRoot,
    planId: output.planId,
    fixturePath: definition.fixturePath,
    outputBase: definition.outputBase,
  };
}

export const HELP = `ElevenLabs Eleven v3 dialogue-native sprint-meeting fixture search

  Set NODE_USE_SYSTEM_CA=1, then run the project Node 22 executable with:
  node tools/meeting-eval/generate-un007-elevenlabs-sprint-v1.mjs \\
    --confirm-paid-live UN-007 \\
    --plan un007-elevenlabs-sprint-v1 \\
    --output-dir .local/evidence/UN-007-elevenlabs-sprint-v1/<new-run-directory>

The command discovers voices, makes one dialogue request and one exact-WAV Gemini
listening assessment per named seed, and never retries or overwrites an output.
It prepares synthetic comparison input only; it does not stand in for a real meeting.

Use --plan un007-elevenlabs-multiaction-v2 with an output directory below
.local/evidence/UN-007-elevenlabs-multiaction-v2 for the four-action V2 plan.
Use --plan un007-elevenlabs-multiaction-clear-v3 with an output directory below
.local/evidence/UN-007-elevenlabs-multiaction-clear-v3 for its one-seed clear-addressee plan.
`;

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  assertWindowsSystemCa();
  const [planBytes, elevenKeyBytes, geminiKeyBytes] = await Promise.all([
    readFile(args.fixturePath),
    readFile(ELEVENLABS_KEY_PATH),
    readFile(GEMINI_KEY_PATH),
  ]);
  const plan = parseElevenLabsPlan(planBytes.toString("utf8"));
  let apiKey = normalizeApiKey(elevenKeyBytes);
  let geminiApiKey = normalizeApiKey(geminiKeyBytes);
  try {
    const result = await generateElevenLabsSprint({
      plan,
      planBytes,
      planPath: args.fixturePath,
      outputRoot: args.outputRoot,
      apiKey,
      geminiApiKey,
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.manifest.acceptedSeeds.length > 0,
          output: result.manifestArtifact,
          acceptedSeeds: result.manifest.acceptedSeeds,
          results: result.manifest.results.map((item) => ({
            seed: item.seed.name,
            status: item.status,
            accepted: item.accepted,
          })),
        },
        null,
        2,
      )}\n`,
    );
    if (result.manifest.acceptedSeeds.length === 0) process.exitCode = 2;
  } finally {
    apiKey = "";
    geminiApiKey = "";
  }
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, stage: "elevenlabs_fixture_search", error: redactError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
