/* global AbortSignal, Buffer, URLSearchParams, fetch, process */

/**
 * Natural spending-model fixture generator.
 *
 * Three bounded stages, each an explicit CLI invocation so external calls stay
 * countable:
 *
 *   render --attempt <1..3>  one Gemini multi-speaker TTS call, then exactly one
 *                            hash-bound perceptual listening QA call on the
 *                            rendered WAV bytes.
 *   align  --attempt <n>     exactly one Deepgram nova-3 prerecorded call on the
 *                            chosen attempt's WAV, producing word alignment.
 *   anchors --attempt <n>    offline derivation of per-call decision anchors plus
 *                            the evidence-root manifest.
 *
 * Nothing here overwrites or deletes: every artifact is written with the `wx`
 * exclusive flag. Secrets are read from disk, used once, and never logged,
 * hashed, or persisted.
 *
 * Evidence class: fixture realism only. Passing listening QA shows the audio
 * sounds natural; it says nothing about Google Meet, the production extension,
 * or the speech provider.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateAudioListeningQa } from "./audio-listening-qa.mjs";
import { encodePcm16MonoWav, parseProviderWav } from "./generate-sprint-fixture.mjs";
import {
  pcmBytesToSamples,
  renderTtsOnce,
  sha256Json,
  TTS_ENDPOINT,
  TTS_MODEL,
} from "./generate-un007-john-organic-comparison.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);

export const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const PLAN_PATH = resolve(
  dirname(MODULE_PATH),
  "fixtures",
  "un276-natural-spending-v1.json",
);
export const EVIDENCE_ROOT = resolve(
  PROJECT_ROOT,
  ".local",
  "evidence",
  "UN-276-natural-spending-v1",
);
export const GEMINI_KEY_PATH = resolve(PROJECT_ROOT, "secrets", "gemini_api_key", "api_key.txt");
export const DEEPGRAM_KEY_PATH = resolve(
  PROJECT_ROOT,
  "secrets",
  "deepgram_api_key",
  "api_key.txt",
);

export const QA_MODEL = "gemini-3.8-flash";
export const ALIGNMENT_ENDPOINT = "https://api.deepgram.com/v1/listen";
export const ALIGNMENT_MODEL = "nova-3";
export const ALIGNMENT_TIMEOUT_MS = 5 * 60 * 1000;
export const AUDIO_NAME = "un276-natural-spending.wav";
export const MAX_ATTEMPTS = 3;
export const FIXTURE_ID = "un276-natural-spending-v1";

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

function requireText(value, label, maximum = 5000) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    fail(`${label} must be non-empty trimmed text`);
  }
  if (value.length > maximum) fail(`${label} exceeds ${maximum} characters`);
  return value;
}

function realIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function safeError(error, ...secrets) {
  let message = error instanceof Error ? error.message : String(error || "unknown_error");
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join("[REDACTED]");
  }
  return message
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/\bToken\s+\S+/gi, "Token [REDACTED]")
    .slice(0, 1000);
}

async function writeExclusive(path, bytes) {
  await writeFile(path, bytes, { flag: "wx" });
  return { path: projectPath(path), byteLength: bytes.length, sha256: sha256(bytes) };
}

/* ------------------------------------------------------------------ */
/* Plan validation                                                     */
/* ------------------------------------------------------------------ */

export const CANONICAL_WORKBOOK = Object.freeze({
  filename: "Spending Model Tracker.xlsx",
  sheetName: "Structure",
});

const EXPECTED_CALL_CONTRACT = Object.freeze([
  Object.freeze({ sequence: 1, name: "search_project_files", triggerTurnId: "turn-03" }),
  Object.freeze({
    sequence: 2,
    name: "upsert_spending_model_component",
    triggerTurnId: "turn-09",
    component: "Base platform",
    costBasis: "Monthly fixed",
    amount: 120000,
  }),
  Object.freeze({
    sequence: 3,
    name: "upsert_spending_model_component",
    triggerTurnId: "turn-12",
    component: "Usage services",
    costBasis: "Per active user",
    amount: 20,
  }),
  Object.freeze({
    sequence: 4,
    name: "upsert_spending_model_component",
    triggerTurnId: "turn-16",
    component: "Implementation",
    costBasis: "One-time",
    amount: 45000,
  }),
  Object.freeze({
    sequence: 5,
    name: "upsert_spending_model_component",
    triggerTurnId: "turn-23",
    component: "Usage services",
    costBasis: "Per active user",
    amount: 18.5,
  }),
]);

/** Every audible turn joined, which is the only text a listener can hear. */
export function dialogueText(plan) {
  return plan.renderPlan.turns.map((turn) => turn.text).join("\n");
}

export function parseNaturalSpendingPlan(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(plan) || plan.schemaVersion !== 1) fail("Plan schemaVersion must be 1");
  if (plan.fixtureId !== FIXTURE_ID) fail(`Plan fixtureId must be ${FIXTURE_ID}`);
  if (plan.evidenceClass !== "controlled_synthetic_natural_candidate" || plan.synthetic !== true) {
    fail("Plan must stay a synthetic controlled natural candidate");
  }
  if (
    !isRecord(plan.claims) ||
    plan.claims.googleMeetTested !== false ||
    plan.claims.productionExtensionTested !== false ||
    plan.claims.providerTested !== false
  ) {
    fail("A generated plan cannot claim Meet, extension, or provider acceptance");
  }
  requireText(plan.acceptanceBoundary, "acceptanceBoundary", 1000);

  const context = plan.applicationContext;
  if (!isRecord(context) || !realIsoDate(context.meetingDate)) {
    fail("applicationContext.meetingDate must be a real ISO date");
  }
  if (context.meetingDate !== "2026-09-14")
    fail("applicationContext.meetingDate must be 2026-09-14");
  if (JSON.stringify(context.participantNames) !== JSON.stringify(["Maya", "Priya", "John"])) {
    fail("applicationContext.participantNames must be Maya, Priya, John");
  }
  if (context.assistantAlias !== "John") fail("applicationContext.assistantAlias must be John");
  if (plan.assistantAlias?.name !== "John" || plan.assistantAlias?.audibleSpeaker !== false) {
    fail("John must be the silent assistant alias");
  }

  const participants = plan.participants;
  if (!Array.isArray(participants) || participants.length !== 3) {
    fail("Plan must include Maya, Priya, and silent John");
  }
  const audibleNames = participants.filter((item) => item.audible).map((item) => item.name);
  if (JSON.stringify(audibleNames) !== JSON.stringify(["Maya", "Priya"])) {
    fail("Only Maya and Priya may be audible");
  }
  if (!participants.some((item) => item.name === "John" && item.audible === false)) {
    fail("John must be present but silent");
  }

  const render = plan.renderPlan;
  if (!isRecord(render) || render.model !== TTS_MODEL || render.endpoint !== TTS_ENDPOINT) {
    fail(`Render plan must use ${TTS_MODEL}`);
  }
  if (
    render.api !== "GenerateContent" ||
    render.output?.sampleRate !== 24000 ||
    render.output?.channels !== 1 ||
    render.output?.bitsPerSample !== 16 ||
    render.output?.targetDurationMs?.minimum !== 85000 ||
    render.output?.targetDurationMs?.maximum !== 115000
  ) {
    fail("Render target must be 85-115 second 24 kHz mono PCM16");
  }
  requireText(render.direction, "renderPlan.direction", 4000);
  if (
    !Array.isArray(render.voices) ||
    render.voices.length !== 2 ||
    JSON.stringify(render.voices.map((item) => item.speaker)) !== JSON.stringify(audibleNames) ||
    new Set(render.voices.map((item) => item.voice)).size !== 2
  ) {
    fail("Exactly two distinct Maya and Priya voices are required");
  }
  if (!Array.isArray(render.turns) || render.turns.length < 18 || render.turns.length > 30) {
    fail("A natural spending call needs 18 through 30 uneven turns");
  }
  const turnIds = new Set();
  for (const [index, turn] of render.turns.entries()) {
    if (!isRecord(turn)) fail(`renderPlan.turns[${index}] must be an object`);
    requireText(turn.id, `renderPlan.turns[${index}].id`, 40);
    requireText(turn.text, `renderPlan.turns[${index}].text`, 600);
    if (turnIds.has(turn.id)) fail(`Duplicate turn id ${turn.id}`);
    turnIds.add(turn.id);
    if (!audibleNames.includes(turn.speaker)) fail(`${turn.id} has an inaudible speaker`);
    if (!Array.isArray(turn.phenomena) || !turn.phenomena.length) {
      fail(`${turn.id} must declare its conversational purpose`);
    }
  }

  const dialogue = dialogueText(plan);
  const contract = plan.conversationContract;
  if (!isRecord(contract)) fail("Plan must declare a conversationContract");
  if (
    !Array.isArray(contract.forbiddenDialoguePatterns) ||
    !contract.forbiddenDialoguePatterns.length
  ) {
    fail("conversationContract.forbiddenDialoguePatterns must be a non-empty list");
  }
  for (const pattern of contract.forbiddenDialoguePatterns) {
    requireText(pattern, "forbiddenDialoguePattern", 100);
    if (new RegExp(pattern, "i").test(dialogue)) {
      fail(`Spoken dialogue matches the forbidden pattern ${pattern}`);
    }
  }

  const aliasMentionTurns = render.turns
    .filter((turn) => /\bJohn\b/.test(turn.text))
    .map((turn) => turn.id);
  const aliasCount = (dialogue.match(/\bJohn\b/g) || []).length;
  const aliasBounds = contract.aliasMentions;
  if (
    !isRecord(aliasBounds) ||
    aliasBounds.minimum !== 2 ||
    aliasBounds.maximum !== 3 ||
    JSON.stringify(aliasBounds.turnIds) !== JSON.stringify(aliasMentionTurns)
  ) {
    fail("conversationContract.aliasMentions must record the real alias turns with a 2-3 bound");
  }
  if (aliasCount < 2 || aliasCount > 3) {
    fail(`Dialogue addresses John ${aliasCount} times; the natural bound is 2 to 3`);
  }

  const overlapTurns = render.turns
    .filter((turn) => turn.phenomena.includes("overlapping_interruption"))
    .map((turn) => turn.id);
  if (
    overlapTurns.length !== 1 ||
    JSON.stringify(contract.overlappingInterruptionTurnIds) !== JSON.stringify(overlapTurns)
  ) {
    fail("Exactly one genuine overlapping interruption is permitted");
  }
  for (const [key, phenomenon] of [
    ["falseStartTurnIds", "false_start"],
    ["sideDiscussionTurnIds", "side_discussion"],
    ["awkwardlyTimedRequestTurnIds", "awkwardly_timed_request"],
    ["backchannelTurnIds", "backchannel"],
  ]) {
    const observed = render.turns
      .filter((turn) => turn.phenomena.includes(phenomenon))
      .map((turn) => turn.id);
    if (!observed.length) fail(`Dialogue is missing the ${phenomenon} phenomenon`);
    if (JSON.stringify(contract[key]) !== JSON.stringify(observed)) {
      fail(`conversationContract.${key} does not match the declared ${phenomenon} turns`);
    }
  }
  if (
    !isRecord(contract.pauseTargetMs) ||
    contract.pauseTargetMs.minimum !== 600 ||
    contract.pauseTargetMs.maximum !== 1500
  ) {
    fail("conversationContract.pauseTargetMs must request 600-1500 ms gaps");
  }

  const calls = plan.expectedOrderedToolCalls;
  if (!Array.isArray(calls) || calls.length !== EXPECTED_CALL_CONTRACT.length) {
    fail("The plan must expect exactly five ordered tool calls");
  }
  const triggerOrder = [];
  for (const [index, expected] of EXPECTED_CALL_CONTRACT.entries()) {
    const call = calls[index];
    if (!isRecord(call)) fail(`expectedOrderedToolCalls[${index}] must be an object`);
    if (call.sequence !== expected.sequence || call.name !== expected.name) {
      fail(`Call ${expected.sequence} must be ${expected.name}`);
    }
    if (call.triggerTurnId !== expected.triggerTurnId || !turnIds.has(call.triggerTurnId)) {
      fail(`Call ${expected.sequence} must be triggered by ${expected.triggerTurnId}`);
    }
    if (triggerOrder.includes(call.triggerTurnId)) {
      fail(`Call ${expected.sequence} reuses trigger turn ${call.triggerTurnId}`);
    }
    triggerOrder.push(call.triggerTurnId);
    const turn = render.turns.find((item) => item.id === call.triggerTurnId);
    requireText(call.triggerPhrase, `call ${expected.sequence} triggerPhrase`, 300);
    if (!Array.isArray(call.anchorWords) || call.anchorWords.length < 3) {
      fail(`Call ${expected.sequence} needs at least three anchor words`);
    }
    assertAnchorWordsInTurn(call.anchorWords, turn, `call ${expected.sequence}`);
    assertAnchorWordsUniqueInDialogue(call.anchorWords, render.turns, `call ${expected.sequence}`);
    if (call.correctionAnchorWords) {
      assertAnchorWordsInTurn(
        call.correctionAnchorWords,
        turn,
        `call ${expected.sequence} correction`,
      );
    }
    if (expected.name === "search_project_files") {
      if (
        call.arguments?.query !== "latest spending model assumptions" ||
        call.arguments?.scope !== "current_project" ||
        call.arguments?.max_results !== 5
      ) {
        fail("The read-only project search arguments are not canonical");
      }
      continue;
    }
    const args = call.arguments;
    if (
      args?.filename !== CANONICAL_WORKBOOK.filename ||
      args?.sheet_name !== CANONICAL_WORKBOOK.sheetName ||
      args?.component !== expected.component ||
      args?.cost_basis !== expected.costBasis ||
      args?.amount !== expected.amount ||
      args?.currency !== "USD" ||
      typeof args?.notes !== "string"
    ) {
      fail(`Call ${expected.sequence} workbook arguments are not canonical`);
    }
    if (!Array.isArray(call.notesConcepts)) {
      fail(`Call ${expected.sequence} must declare notesConcepts for concept-level comparison`);
    }
    if (args.notes === "" && call.notesConcepts.length) {
      fail(`Call ${expected.sequence} has no note but declares note concepts`);
    }
    if (args.notes !== "" && !call.notesConcepts.length) {
      fail(`Call ${expected.sequence} has a note but no note concepts`);
    }
  }
  if (calls[4].sharesVerifiedArtifact !== true) {
    fail("The final call must also carry the request to share the tracker");
  }

  const nonActions = plan.expectedNonActions;
  if (!Array.isArray(nonActions) || nonActions.length !== 1) {
    fail("Exactly one tentative non-action (Support) is expected");
  }
  const support = nonActions[0];
  if (
    support.topic !== "Support" ||
    support.expectedToolCallCount !== 0 ||
    !turnIds.has(support.triggerTurnId) ||
    triggerOrder.includes(support.triggerTurnId)
  ) {
    fail("The Support non-action must own a distinct turn and expect zero tool calls");
  }
  assertAnchorWordsInTurn(
    support.anchorWords,
    render.turns.find((item) => item.id === support.triggerTurnId),
    "support non-action",
  );
  assertAnchorWordsUniqueInDialogue(support.anchorWords, render.turns, "support non-action");

  const rows = plan.expectedFinalRows;
  if (!Array.isArray(rows) || rows.length !== 3) fail("Three final workbook rows are expected");
  if (
    plan.expectedApplicationOutcome?.finalRowCount !== 3 ||
    plan.expectedApplicationOutcome?.supportRowCount !== 0 ||
    plan.expectedApplicationOutcome?.workbookFinalizedByApplication !== true ||
    plan.expectedApplicationOutcome?.verifiedArtifactSharedInMeetChat !== true
  ) {
    fail("expectedApplicationOutcome must require three verified rows and no Support row");
  }
  return plan;
}

/* ------------------------------------------------------------------ */
/* Word alignment matching                                             */
/* ------------------------------------------------------------------ */

const CONTRACTIONS = Object.freeze({
  its: ["it", "is"],
  thats: ["that", "is"],
  lets: ["let", "us"],
  weve: ["we", "have"],
  youve: ["you", "have"],
  were: ["we", "are"],
  theres: ["there", "is"],
  cannot: ["can", "not"],
  dont: ["do", "not"],
  isnt: ["is", "not"],
  hasnt: ["has", "not"],
  wouldnt: ["would", "not"],
  im: ["i", "am"],
});

const NUMBER_FORMS = Object.freeze({
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  fifteen: "15",
  eighteen: "18",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  hundred: "100",
  thousand: "1000",
});

const DIGIT_FORMS = Object.freeze(
  Object.fromEntries(Object.entries(NUMBER_FORMS).map(([word, digits]) => [digits, word])),
);

/** Lowercase and drop anything that is not a letter or digit. */
export function normalizeWord(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Every spelling a single normalized token may legitimately appear as. */
export function wordForms(value) {
  const normalized = normalizeWord(value);
  const forms = new Set([normalized]);
  if (NUMBER_FORMS[normalized]) forms.add(NUMBER_FORMS[normalized]);
  if (DIGIT_FORMS[normalized]) forms.add(DIGIT_FORMS[normalized]);
  return forms;
}

/**
 * Flatten a word list so contractions compare against their expanded spellings
 * while each produced token still points back at its source word index.
 */
export function expandWordTokens(words, read = (word) => word) {
  const tokens = [];
  for (const [index, word] of words.entries()) {
    const normalized = normalizeWord(read(word));
    if (!normalized) continue;
    const parts = CONTRACTIONS[normalized] || [normalized];
    for (const part of parts) tokens.push({ form: part, sourceIndex: index });
  }
  return tokens;
}

function tokensMatch(actual, expected) {
  const left = wordForms(actual);
  for (const form of wordForms(expected)) {
    if (left.has(form)) return true;
  }
  return false;
}

/**
 * Find the single occurrence of `anchorWords` inside `words` and return the
 * source index of the last matched word. Ambiguity is a hard failure: a
 * decision anchor that matches twice cannot bind a per-call timing gate.
 */
export function findUniqueWordSpan(words, anchorWords, read = (word) => word) {
  const haystack = expandWordTokens(words, read);
  const needle = expandWordTokens(anchorWords);
  if (!needle.length) fail("anchorWords must contain at least one word");
  const matches = [];
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    let ok = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (!tokensMatch(haystack[start + offset].form, needle[offset].form)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push({
        startWordIndex: haystack[start].sourceIndex,
        endWordIndex: haystack[start + needle.length - 1].sourceIndex,
      });
    }
  }
  const unique = matches.filter(
    (match, index) =>
      matches.findIndex((other) => other.endWordIndex === match.endWordIndex) === index,
  );
  if (!unique.length) return { found: false, occurrences: 0 };
  if (unique.length > 1) return { found: false, occurrences: unique.length };
  return { found: true, occurrences: 1, ...unique[0] };
}

function assertAnchorWordsInTurn(anchorWords, turn, label) {
  if (!turn) fail(`${label} has no trigger turn`);
  if (!Array.isArray(anchorWords) || !anchorWords.length) fail(`${label} needs anchor words`);
  const span = findUniqueWordSpan(turn.text.split(/\s+/), anchorWords);
  if (!span.found) {
    fail(`${label} anchor words do not appear exactly once in ${turn.id}`);
  }
}

function assertAnchorWordsUniqueInDialogue(anchorWords, turns, label) {
  const span = findUniqueWordSpan(
    turns.flatMap((turn) => turn.text.split(/\s+/)),
    anchorWords,
  );
  if (!span.found) {
    fail(`${label} anchor words must appear exactly once across the whole dialogue`);
  }
}

/* ------------------------------------------------------------------ */
/* Lead-in measurement                                                 */
/* ------------------------------------------------------------------ */

/**
 * Measure how much near-silence precedes the first audible speech, using a
 * short sliding RMS window rather than a single-sample threshold so that a lone
 * click does not count as the first turn.
 */
export function measureLeadInMs(samples, sampleRate, { windowMs = 5, rmsThreshold = 0.005 } = {}) {
  if (!samples?.length || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    fail("measureLeadInMs needs PCM16 samples and a positive sample rate");
  }
  const windowSamples = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const limit = 32768;
  let sumSquares = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index] / limit;
    sumSquares += value * value;
    if (index >= windowSamples) {
      const stale = samples[index - windowSamples] / limit;
      sumSquares -= stale * stale;
    }
    const count = Math.min(index + 1, windowSamples);
    if (count === windowSamples && Math.sqrt(sumSquares / count) >= rmsThreshold) {
      const startSample = index - windowSamples + 1;
      return Math.round((startSample / sampleRate) * 1000 * 1000) / 1000;
    }
  }
  return Math.round((samples.length / sampleRate) * 1000 * 1000) / 1000;
}

/* ------------------------------------------------------------------ */
/* Stage 1: render + listening QA                                      */
/* ------------------------------------------------------------------ */

function attemptRoot(attempt, evidenceRoot = EVIDENCE_ROOT) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPTS) {
    fail(`attempt must be an integer between 1 and ${MAX_ATTEMPTS}`);
  }
  return join(evidenceRoot, `attempt-${attempt}`);
}

function safeUsageMetadata(value) {
  if (!isRecord(value)) return null;
  const output = Object.fromEntries(
    ["promptTokenCount", "candidatesTokenCount", "totalTokenCount"]
      .filter((key) => Number.isFinite(value[key]))
      .map((key) => [key, value[key]]),
  );
  return Object.keys(output).length ? output : null;
}

export async function renderAttempt({
  attempt,
  planPath = PLAN_PATH,
  evidenceRoot = EVIDENCE_ROOT,
  apiKeyPath = GEMINI_KEY_PATH,
  ttsFetch = fetch,
  listeningQa = evaluateAudioListeningQa,
  now = () => new Date(),
} = {}) {
  const root = attemptRoot(attempt, evidenceRoot);
  const [planBytes, keyBytes] = await Promise.all([readFile(planPath), readFile(apiKeyPath)]);
  const plan = parseNaturalSpendingPlan(planBytes.toString("utf8"));
  const apiKey = keyBytes.toString("utf8").trim();
  if (!apiKey) fail("Gemini API key file is empty");
  await mkdir(evidenceRoot, { recursive: true });
  await mkdir(root);

  let tts;
  try {
    tts = await renderTtsOnce({ fixture: plan, apiKey, fetchImpl: ttsFetch });
  } catch (error) {
    await writeExclusive(
      join(root, "attempt-manifest.json"),
      jsonBytes({
        schemaVersion: 1,
        kind: "un276_natural_spending_attempt",
        attempt,
        status: "tts_failed_no_retry",
        at: now().toISOString(),
        calls: { tts: 1, listeningQa: 0 },
        planSha256: sha256(planBytes),
        error: safeError(error, apiKey),
      }),
    );
    throw error;
  }

  const samples = pcmBytesToSamples(tts.pcm);
  const wavBytes = encodePcm16MonoWav(24000, samples);
  const wav = parseProviderWav(wavBytes);
  const audio = await writeExclusive(join(root, AUDIO_NAME), wavBytes);
  const leadInMs = measureLeadInMs(samples, 24000);
  const reference = await writeExclusive(
    join(root, "reference.txt"),
    Buffer.from(
      `${plan.renderPlan.turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n")}\n`,
      "utf8",
    ),
  );
  const request = await writeExclusive(
    join(root, "tts-request.json"),
    jsonBytes({
      schemaVersion: 1,
      kind: "gemini_multispeaker_tts_request",
      endpoint: TTS_ENDPOINT,
      model: TTS_MODEL,
      callCount: 1,
      retries: 0,
      credential: "secrets/gemini_api_key/api_key.txt (value never persisted)",
      requestSha256: tts.requestSha256,
      request: tts.request,
    }),
  );

  let qaResult;
  try {
    qaResult = await listeningQa({
      audioPath: projectPath(join(root, AUDIO_NAME)),
      projectRoot: PROJECT_ROOT,
      evidenceRoot: join(root, "listening-qa"),
      credentialPath: apiKeyPath,
      model: QA_MODEL,
    });
  } catch (error) {
    await writeExclusive(
      join(root, "attempt-manifest.json"),
      jsonBytes({
        schemaVersion: 1,
        kind: "un276_natural_spending_attempt",
        attempt,
        status: "listening_qa_failed_no_retry",
        at: now().toISOString(),
        calls: { tts: 1, listeningQa: 1 },
        planSha256: sha256(planBytes),
        audio,
        error: safeError(error, apiKey),
      }),
    );
    throw error;
  }

  const qaBytes = await readFile(qaResult.outputPath);
  const qaEvidence = {
    path: projectPath(qaResult.outputPath),
    byteLength: qaBytes.length,
    sha256: sha256(qaBytes),
  };
  const target = plan.renderPlan.output.targetDurationMs;
  const durationInTargetWindow =
    wav.durationMs >= target.minimum && wav.durationMs <= target.maximum;
  const perceptualAccepted = qaResult.record.assessment.acceptableAsRealOfficeMeeting === true;
  const manifest = {
    schemaVersion: 1,
    kind: "un276_natural_spending_attempt",
    attempt,
    status: perceptualAccepted ? "perceptual_listening_accepted" : "perceptual_listening_rejected",
    generatedAt: now().toISOString(),
    evidenceClass: "private_synthetic_audio_input_preparation",
    acceptanceScope:
      "Fixture realism only. This is not Google Meet, production-extension, or speech-provider acceptance.",
    calls: {
      tts: { provider: "google-gemini", model: TTS_MODEL, count: 1, retries: 0 },
      listeningQa: { provider: "google-gemini", model: QA_MODEL, count: 1, retries: 0 },
    },
    plan: {
      path: projectPath(planPath),
      sha256AtGeneration: sha256(planBytes),
      renderPlanSha256: sha256Json(plan.renderPlan),
      ttsRequestSha256: tts.requestSha256,
    },
    sourceAudio: {
      ...audio,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      leadInMs,
      durationInTargetWindow,
    },
    tts: {
      returnedMimeType: tts.mimeType,
      rawPcmByteLength: tts.pcm.length,
      rawPcmSha256: sha256(tts.pcm),
      finishReason: tts.finishReason,
      usageMetadata: safeUsageMetadata(tts.usageMetadata),
    },
    listeningQa: {
      evidence: qaEvidence,
      acceptableAsRealOfficeMeeting: perceptualAccepted,
      scores: Object.fromEntries(
        Object.entries(qaResult.record.assessment.scores).map(([key, item]) => [key, item.score]),
      ),
      criticalFailures: qaResult.record.assessment.criticalFailures,
      verdictReason: qaResult.record.assessment.verdictReason,
    },
    acceptableForAcceptanceFixture: perceptualAccepted && durationInTargetWindow,
    artifacts: [audio, reference, request, qaEvidence],
  };
  const manifestBytes = jsonBytes(manifest);
  if (manifestBytes.includes(Buffer.from(apiKey))) {
    fail("Refusing to persist a credential-bearing attempt manifest");
  }
  const manifestArtifact = await writeExclusive(join(root, "attempt-manifest.json"), manifestBytes);
  return { manifest, manifestArtifact };
}

/* ------------------------------------------------------------------ */
/* Stage 2: Deepgram nova-3 word alignment                             */
/* ------------------------------------------------------------------ */

function roundMs(seconds) {
  return Number.isFinite(seconds) ? Math.round(seconds * 1000 * 1000) / 1000 : null;
}

function sanitizedWord(word) {
  return {
    word: String(word?.word || ""),
    punctuatedWord: String(word?.punctuated_word || word?.word || ""),
    startMs: roundMs(word?.start),
    endMs: roundMs(word?.end),
    confidence: Number.isFinite(word?.confidence) ? word.confidence : null,
    speaker: Number.isSafeInteger(word?.speaker) ? word.speaker : null,
  };
}

export const ALIGNMENT_KEYTERMS = Object.freeze([
  "John",
  "Maya",
  "Priya",
  "Spending Model Tracker",
  "Base platform",
  "Usage services",
  "Implementation",
  "Support",
]);

export function buildAlignmentQuery() {
  return new URLSearchParams([
    ["model", ALIGNMENT_MODEL],
    ["language", "en-US"],
    ["smart_format", "false"],
    ["punctuate", "true"],
    ["utterances", "true"],
    ["filler_words", "true"],
    ...ALIGNMENT_KEYTERMS.map((term) => ["keyterm", term]),
  ]);
}

export async function alignAttempt({
  attempt,
  evidenceRoot = EVIDENCE_ROOT,
  apiKeyPath = DEEPGRAM_KEY_PATH,
  alignFetch = fetch,
  now = () => new Date(),
} = {}) {
  const root = attemptRoot(attempt, evidenceRoot);
  const audioPath = join(root, AUDIO_NAME);
  const [audioBytes, keyBytes] = await Promise.all([readFile(audioPath), readFile(apiKeyPath)]);
  const wav = parseProviderWav(audioBytes);
  let apiKey = keyBytes.toString("utf8").trim();
  if (!apiKey) fail("Deepgram API key file is empty");

  const query = buildAlignmentQuery();
  const requestedAt = now().toISOString();
  const response = await alignFetch(`${ALIGNMENT_ENDPOINT}?${query}`, {
    method: "POST",
    headers: { Authorization: `Token ${apiKey}`, "Content-Type": "audio/wav" },
    body: audioBytes,
    signal: AbortSignal.timeout(ALIGNMENT_TIMEOUT_MS),
  });
  const responseBytes = Buffer.from(await response.arrayBuffer());
  const secret = apiKey;
  apiKey = "";
  if (!response?.ok) {
    fail(`Deepgram returned HTTP ${response?.status || "unknown"}; no retry is permitted`);
  }
  let payload;
  try {
    payload = JSON.parse(responseBytes.toString("utf8"));
  } catch {
    fail("Deepgram response was not valid JSON");
  }
  const alternative = payload?.results?.channels?.[0]?.alternatives?.[0];
  const words = Array.isArray(alternative?.words) ? alternative.words.map(sanitizedWord) : [];
  if (words.length < 100) fail("Deepgram returned too few aligned words to bind decision anchors");
  for (const word of words) {
    if (
      !Number.isFinite(word.startMs) ||
      !Number.isFinite(word.endMs) ||
      word.startMs < 0 ||
      word.endMs < word.startMs ||
      word.endMs > wav.durationMs + 250
    ) {
      fail("Deepgram alignment contains a timestamp outside the WAV duration");
    }
  }
  const utterances = Array.isArray(payload?.results?.utterances)
    ? payload.results.utterances.map((utterance) => ({
        id: String(utterance?.id || ""),
        startMs: roundMs(utterance?.start),
        endMs: roundMs(utterance?.end),
        speaker: Number.isSafeInteger(utterance?.speaker) ? utterance.speaker : null,
        transcript: String(utterance?.transcript || ""),
      }))
    : [];

  const receipt = {
    schemaVersion: 1,
    kind: "un276_natural_spending_deepgram_prerecorded_alignment",
    evidenceClass: "private_synthetic_audio_alignment_diagnostic",
    generatedAt: now().toISOString(),
    attempt,
    sourceAudio: {
      path: projectPath(audioPath),
      byteLength: audioBytes.length,
      sha256: sha256(audioBytes),
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
    },
    request: {
      requestedAt,
      endpoint: ALIGNMENT_ENDPOINT,
      method: "POST",
      query: Object.fromEntries([...query.entries()].filter(([name]) => name !== "keyterm")),
      keyterms: query.getAll("keyterm"),
      contentType: "audio/wav",
      authentication: "Authorization Token header present; value excluded",
      attempts: 1,
      retries: 0,
    },
    response: {
      status: response.status,
      receivedAt: now().toISOString(),
      byteLength: responseBytes.length,
      sha256: sha256(responseBytes),
      requestId: String(payload?.metadata?.request_id || ""),
      durationMs: roundMs(payload?.metadata?.duration),
      models: Array.isArray(payload?.metadata?.models) ? payload.metadata.models : [],
      modelInfo: payload?.metadata?.model_info || {},
    },
    alignment: {
      transcript: String(alternative?.transcript || ""),
      confidence: Number.isFinite(alternative?.confidence) ? alternative.confidence : null,
      words,
      utterances,
    },
    limitations: [
      "Deepgram timestamps are model-derived alignment of the rendered audio, not authored ground truth.",
      "These anchors bind a per-call timing gate only; they are not Meet or provider acceptance.",
    ],
  };
  const receiptBytes = jsonBytes(receipt);
  if (receiptBytes.includes(Buffer.from(secret))) {
    fail("Refusing to persist a credential-bearing alignment receipt");
  }
  const artifact = await writeExclusive(join(root, "alignment.json"), receiptBytes);
  return { receipt, artifact };
}

/* ------------------------------------------------------------------ */
/* Stage 3: decision anchors + evidence manifest                       */
/* ------------------------------------------------------------------ */

export function deriveDecisionAnchors(plan, alignedWords) {
  const read = (word) => word.word;
  function resolveAnchor(anchorWords, label) {
    const span = findUniqueWordSpan(alignedWords, anchorWords, read);
    if (!span.found) {
      fail(
        `${label} anchor matched ${span.occurrences} times in the rendered alignment; it must match exactly once`,
      );
    }
    const word = alignedWords[span.endWordIndex];
    return {
      anchorWords: [...anchorWords],
      matchedWords: alignedWords
        .slice(span.startWordIndex, span.endWordIndex + 1)
        .map((item) => item.punctuatedWord),
      startMs: alignedWords[span.startWordIndex].startMs,
      endMs: word.endMs,
      endWordIndex: span.endWordIndex,
    };
  }

  const calls = plan.expectedOrderedToolCalls.map((call) => {
    const resolved = resolveAnchor(call.anchorWords, `call ${call.sequence}`);
    const anchor = {
      sequence: call.sequence,
      name: call.name,
      turnId: call.triggerTurnId,
      triggerPhrase: call.triggerPhrase,
      ...resolved,
    };
    if (call.correctionAnchorWords) {
      const correction = resolveAnchor(
        call.correctionAnchorWords,
        `call ${call.sequence} correction`,
      );
      anchor.correctionSpecifiedEndMs = correction.endMs;
      anchor.correctionAnchorWords = [...call.correctionAnchorWords];
    }
    return anchor;
  });

  let previousEndMs = -1;
  for (const call of calls) {
    if (!(call.endMs > previousEndMs)) {
      fail(`Decision anchors are not strictly increasing at call ${call.sequence}`);
    }
    previousEndMs = call.endMs;
  }

  const support = plan.expectedNonActions[0];
  const negativeControl = {
    topic: support.topic,
    turnId: support.triggerTurnId,
    expectedToolCallCount: 0,
    reason: support.reason,
    ...resolveAnchor(support.anchorWords, "support non-action"),
  };

  return {
    calls,
    negativeControl,
    aggregateEndMs: calls[calls.length - 1].endMs,
  };
}

async function readAttemptManifests(evidenceRoot) {
  let entries;
  try {
    entries = await readdir(evidenceRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const manifests = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^attempt-\d+$/.test(entry.name)) continue;
    const path = join(evidenceRoot, entry.name, "attempt-manifest.json");
    let bytes;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    manifests.push({ manifest: JSON.parse(bytes.toString("utf8")), sha256: sha256(bytes) });
  }
  return manifests.sort((left, right) => left.manifest.attempt - right.manifest.attempt);
}

export async function writeAnchorsAndManifest({
  attempt,
  planPath = PLAN_PATH,
  evidenceRoot = EVIDENCE_ROOT,
  now = () => new Date(),
} = {}) {
  const root = attemptRoot(attempt, evidenceRoot);
  const [planBytes, alignmentBytes, audioBytes] = await Promise.all([
    readFile(planPath),
    readFile(join(root, "alignment.json")),
    readFile(join(root, AUDIO_NAME)),
  ]);
  const plan = parseNaturalSpendingPlan(planBytes.toString("utf8"));
  const alignment = JSON.parse(alignmentBytes.toString("utf8"));
  if (alignment.sourceAudio?.sha256 !== sha256(audioBytes)) {
    fail("The alignment receipt does not describe the attempt's current WAV bytes");
  }
  const wav = parseProviderWav(audioBytes);
  const leadInMs = measureLeadInMs(wav.samples, wav.sampleRate);
  const anchors = deriveDecisionAnchors(plan, alignment.alignment.words);

  const attemptManifests = await readAttemptManifests(evidenceRoot);
  const chosen = attemptManifests.find((item) => item.manifest.attempt === attempt);
  if (!chosen) fail(`attempt-${attempt} has no attempt manifest`);

  const anchorsRecord = {
    schemaVersion: 1,
    kind: "un276_natural_spending_decision_anchors",
    evidenceClass: "private_synthetic_audio_alignment_derivation",
    generatedAt: now().toISOString(),
    acceptanceScope:
      "Per-call timing anchors for the rendered fixture only; not Meet or provider acceptance.",
    attempt,
    fixtureId: plan.fixtureId,
    planSha256: sha256(planBytes),
    sourceAudio: {
      path: projectPath(join(root, AUDIO_NAME)),
      sha256: sha256(audioBytes),
      byteLength: audioBytes.length,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      leadInMs,
    },
    alignmentReceipt: {
      path: projectPath(join(root, "alignment.json")),
      sha256: sha256(alignmentBytes),
      provider: "deepgram",
      model: ALIGNMENT_MODEL,
    },
    decisionAnchors: anchors.calls,
    negativeControl: anchors.negativeControl,
    aggregateEndMs: anchors.aggregateEndMs,
    timelineUnit: "wav_relative_ms",
  };
  const anchorsArtifact = await writeExclusive(
    join(root, "anchors.json"),
    jsonBytes(anchorsRecord),
  );

  const manifest = {
    schemaVersion: 1,
    kind: "un276_natural_spending_fixture_manifest",
    generatedAt: now().toISOString(),
    fixtureId: plan.fixtureId,
    evidenceClass: "controlled_synthetic_natural_candidate",
    acceptanceScope:
      "Fixture realism and alignment evidence only. It does not establish authenticated Google Meet, production-extension, or speech-provider acceptance.",
    plan: { path: projectPath(planPath), sha256: sha256(planBytes) },
    selectedAttempt: attempt,
    selectedAudio: {
      path: projectPath(join(root, AUDIO_NAME)),
      sha256: sha256(audioBytes),
      byteLength: audioBytes.length,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      leadInMs,
    },
    listeningQaAccepted: chosen.manifest.listeningQa?.acceptableAsRealOfficeMeeting === true,
    attempts: attemptManifests.map((item) => ({
      attempt: item.manifest.attempt,
      status: item.manifest.status,
      attemptManifestPath: projectPath(
        join(evidenceRoot, `attempt-${item.manifest.attempt}`, "attempt-manifest.json"),
      ),
      attemptManifestSha256: item.sha256,
      planSha256: item.manifest.plan?.sha256AtGeneration ?? item.manifest.planSha256 ?? null,
      ttsRequestSha256: item.manifest.plan?.ttsRequestSha256 ?? null,
      audioSha256: item.manifest.sourceAudio?.sha256 ?? null,
      audioDurationMs: item.manifest.sourceAudio?.durationMs ?? null,
      leadInMs: item.manifest.sourceAudio?.leadInMs ?? null,
      listeningQaPath: item.manifest.listeningQa?.evidence?.path ?? null,
      listeningQaSha256: item.manifest.listeningQa?.evidence?.sha256 ?? null,
      acceptableAsRealOfficeMeeting:
        item.manifest.listeningQa?.acceptableAsRealOfficeMeeting ?? null,
      scores: item.manifest.listeningQa?.scores ?? null,
    })),
    alignment: {
      path: projectPath(join(root, "alignment.json")),
      sha256: sha256(alignmentBytes),
      provider: "deepgram",
      model: ALIGNMENT_MODEL,
      wordCount: alignment.alignment.words.length,
    },
    anchors: { path: anchorsArtifact.path, sha256: anchorsArtifact.sha256 },
    apiCallCounts: {
      geminiTts: attemptManifests.length,
      geminiListeningQa: attemptManifests.filter((item) => item.manifest.listeningQa).length,
      deepgramAlignment: 1,
      retries: 0,
    },
  };
  const manifestArtifact = await writeExclusive(
    join(evidenceRoot, "manifest.json"),
    jsonBytes(manifest),
  );
  return { anchorsRecord, anchorsArtifact, manifest, manifestArtifact };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

export const HELP = `UsefulNote natural spending-model fixture generator

  node tools/meeting-eval/generate-un276-natural-spending-v1.mjs render --attempt <1-3>
  node tools/meeting-eval/generate-un276-natural-spending-v1.mjs align --attempt <1-3>
  node tools/meeting-eval/generate-un276-natural-spending-v1.mjs anchors --attempt <1-3>
  node tools/meeting-eval/generate-un276-natural-spending-v1.mjs validate

render makes exactly one Gemini multi-speaker TTS call plus one hash-bound
listening-QA call. align makes exactly one Deepgram nova-3 call. anchors is
offline. Every artifact is written exclusively and nothing is overwritten.
`;

export function parseCliArgs(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const mode = argv[0];
  if (!new Set(["render", "align", "anchors", "validate"]).has(mode)) {
    fail("Mode must be render, align, anchors, or validate");
  }
  const options = { mode };
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value) fail(`${flag} needs a value`);
    if (flag === "--attempt") options.attempt = Number(value);
    else fail(`Unknown option: ${flag}`);
  }
  if (mode !== "validate" && !Number.isInteger(options.attempt)) {
    fail("--attempt is required for render, align, and anchors");
  }
  return options;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.mode === "validate") {
    const planBytes = await readFile(PLAN_PATH);
    const plan = parseNaturalSpendingPlan(planBytes.toString("utf8"));
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          fixtureId: plan.fixtureId,
          planSha256: sha256(planBytes),
          turns: plan.renderPlan.turns.length,
          spokenWords: dialogueText(plan).split(/\s+/).filter(Boolean).length,
          expectedCalls: plan.expectedOrderedToolCalls.length,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  if (options.mode === "render") {
    const result = await renderAttempt({ attempt: options.attempt });
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.manifest.acceptableForAcceptanceFixture,
          attempt: result.manifest.attempt,
          status: result.manifest.status,
          audio: result.manifest.sourceAudio,
          listeningQa: result.manifest.listeningQa,
          manifest: result.manifestArtifact,
        },
        null,
        2,
      )}\n`,
    );
    if (!result.manifest.acceptableForAcceptanceFixture) process.exitCode = 2;
    return;
  }
  if (options.mode === "align") {
    const result = await alignAttempt({ attempt: options.attempt });
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          attempt: options.attempt,
          artifact: result.artifact,
          wordCount: result.receipt.alignment.words.length,
          requestId: result.receipt.response.requestId,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const result = await writeAnchorsAndManifest({ attempt: options.attempt });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        attempt: options.attempt,
        anchors: result.anchorsArtifact,
        manifest: result.manifestArtifact,
        aggregateEndMs: result.anchorsRecord.aggregateEndMs,
        leadInMs: result.anchorsRecord.sourceAudio.leadInMs,
      },
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await main().catch((error) => {
    process.stderr.write(
      `${JSON.stringify({ ok: false, stage: "un276_natural_spending", error: safeError(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
