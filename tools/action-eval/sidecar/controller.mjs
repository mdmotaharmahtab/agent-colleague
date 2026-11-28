import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import { ACTION_ROUTE_SPECS, createActionClient } from "../direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_BINDING,
  GENERAL_MEETING_COMPANION_PROMPT,
  MEETING_COLLEAGUE_PROMPT,
  GENERAL_MEETING_TOOL_CATALOG,
  createGeneralMeetingCompanionExecutor,
  composeMeetingCompanionInstructions,
  normalizeGeneralMeetingExpectedCalls,
  sha256Value,
} from "../general-meeting-companion.mjs";
import {
  CREATE_MEETING_SUMMARY_TOOL,
  createMeetingSummaryState,
  evaluateMeetingSummary,
  renderMeetingSummaryChat,
  validateMeetingSummaryArguments,
} from "../meeting-summary.mjs";
import {
  EXCEL_WORKBOOK_TOOL_IDS,
  EXCEL_WORKBOOK_TOOL_NAMES,
  EXCEL_WORKBOOK_WRITE_TOOL_IDS,
} from "../../capability-runtime/excel-workbook-capability.mjs";
import { createSafeLocalSession as createSafeLocalCapabilitySession } from "../../capability-runtime/safe-local-session.mjs";
import "../../../extension/src/action-state.js";

import {
  PROTOCOL_VERSION,
  ProtocolError,
  boundedLimits,
  decodePcmBase64,
  isPlainObject,
  parseProtocolMessage,
  requireFiniteTimestamp,
  requireId,
  requireSequence,
  validateCommonEnvelope,
} from "./protocol.mjs";
import { createCascadePerception } from "./perception.mjs";
import {
  MEETING_CODE_RE,
  createMeetingRecorder,
  normalizeCaptionLines,
} from "./meeting-record.mjs";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(MODULE_DIRECTORY, "../../..");
const ACTION_API = globalThis.UsefulNoteActionState;

if (!ACTION_API) throw new Error("UsefulNote action-state module did not initialize");

const { TOOL_NAME, createActionState, validateActionArguments } = ACTION_API;

export const TASK_KINDS = Object.freeze({
  actionItem: "action_item",
  meetingSummary: "meeting_summary",
  generalMeetingCompanion: "general_meeting_companion",
  safeLocalTools: "safe_local_tools",
});

// A fixture session replays a recording and is checked against its expected
// answers and timing. A live session is a real meeting: there is nothing to
// compare against, so John may act as soon as audio starts and any call whose
// arguments fit the tool is accepted. The meeting companion only produces
// evaluation receipts for a recording, so it has no live form.
export const SESSION_MODES = Object.freeze({ fixture: "fixture", live: "live" });

const SAFE_LOCAL_PARTICIPANT_ID = "meeting-participants";
const SAFE_LOCAL_WRITE_ROWS_TOOL = EXCEL_WORKBOOK_TOOL_IDS.writeRows;
const SAFE_LOCAL_SEARCH_TOOL = "search_project_files";
const SAFE_LOCAL_SEARCH_BUDGET = 2;
const SAFE_LOCAL_SEARCH_TOOL_NOTE =
  " Returns matching file paths and line numbers only; it cannot open files or decide which file is newest. Use at most two bounded queries in a meeting, then report what you found and continue with the other work.";
const SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES = Object.freeze([
  SAFE_LOCAL_SEARCH_TOOL,
  ...EXCEL_WORKBOOK_TOOL_NAMES,
]);
// Tool-neutral note about the application layer. It says how results should be
// trusted, never when to act or which tool to pick.
const SAFE_LOCAL_TOOL_APPENDIX = `About your tools: they are real and act on real files. Every tool result you get back is the application's verified receipt; an error means the change did not happen. Your short chat replies are posted for you as you make them; the application adds its own one-line confirmation after each verified save, so you do not need to repeat it.`;

export const ACTION_TOOL = Object.freeze({
  name: TOOL_NAME,
  description:
    "Record exactly one permission-safe inert meeting action after corrections and negations are resolved. The application assigns the idempotency key.",
  strict: true,
  parameters: Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: Object.freeze({
      title: Object.freeze({ type: "string" }),
      owner: Object.freeze({ type: "string" }),
      due_date: Object.freeze({ type: "string", format: "date" }),
    }),
    required: Object.freeze(["title", "owner", "due_date"]),
  }),
});

export const ROUTE_INPUT_SAMPLE_RATES = Object.freeze({
  "openai-live-delegated": 24_000,
  "openai-realtime-direct": 24_000,
  "openai-live-transcribe-cascade": 24_000,
  "openai-whisper-cascade": 24_000,
  "assemblyai-cascade": 16_000,
  "gemini-live-direct": 16_000,
});

const APPLICATION_CONTEXT_REQUIRED_KEYS = Object.freeze(["meetingDate", "participantNames"]);
const APPLICATION_CONTEXT_OPTIONAL_KEYS = Object.freeze(["activeMeetingRole", "assistantAlias"]);
const APPLICATION_CONTEXT_KEYS = new Set([
  ...APPLICATION_CONTEXT_REQUIRED_KEYS,
  ...APPLICATION_CONTEXT_OPTIONAL_KEYS,
]);
const CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS = 5_000;
export const GENERAL_MEETING_STOP_TIMEOUT_MS = 120_000;
// Safe-local sessions add end-of-input reconciliation and reopened-file
// finalization before the completion message, so their Stop budget is longer.
export const SAFE_LOCAL_STOP_TIMEOUT_MS = 240_000;
const GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS = 8_000;

function realIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function containsControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function normalizeApplicationContext(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ProtocolError("invalid_application_context", "Application context must be an object");
  }
  const keys = Object.keys(value).sort();
  if (
    APPLICATION_CONTEXT_REQUIRED_KEYS.some((key) => !keys.includes(key)) ||
    keys.some((key) => !APPLICATION_CONTEXT_KEYS.has(key))
  ) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application context contains unsupported or missing fields",
    );
  }
  if (typeof value.meetingDate !== "string" || !realIsoDate(value.meetingDate)) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application meeting date must be a real ISO date",
    );
  }
  if (
    !Array.isArray(value.participantNames) ||
    value.participantNames.length < 1 ||
    value.participantNames.length > 16
  ) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application participant names must contain 1 through 16 names",
    );
  }
  const participantNames = value.participantNames.map((name) => {
    if (
      typeof name !== "string" ||
      !name ||
      name !== name.trim() ||
      name.length > 80 ||
      containsControlCharacters(name)
    ) {
      throw new ProtocolError(
        "invalid_application_context",
        "Application participant names must be bounded, trimmed text",
      );
    }
    return name;
  });
  if (new Set(participantNames).size !== participantNames.length) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application participant names must be unique",
    );
  }
  const assistantAlias = value.assistantAlias;
  if (
    assistantAlias !== undefined &&
    (typeof assistantAlias !== "string" ||
      !participantNames.includes(assistantAlias) ||
      assistantAlias.length > 80 ||
      assistantAlias !== assistantAlias.trim() ||
      containsControlCharacters(assistantAlias))
  ) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application assistant alias must name a known participant",
    );
  }
  const activeMeetingRole = value.activeMeetingRole;
  if (
    activeMeetingRole !== undefined &&
    (typeof activeMeetingRole !== "string" ||
      !activeMeetingRole ||
      activeMeetingRole.length > 80 ||
      activeMeetingRole !== activeMeetingRole.trim() ||
      containsControlCharacters(activeMeetingRole) ||
      assistantAlias === undefined)
  ) {
    throw new ProtocolError(
      "invalid_application_context",
      "Application meeting role requires a bounded assistant alias",
    );
  }
  return Object.freeze({
    meetingDate: value.meetingDate,
    participantNames: Object.freeze(participantNames),
    ...(assistantAlias === undefined ? {} : { assistantAlias }),
    ...(activeMeetingRole === undefined ? {} : { activeMeetingRole }),
  });
}

export function buildMeetingCompanionInstructions(value) {
  const context = normalizeApplicationContext(value);
  if (!context) return GENERAL_MEETING_COMPANION_PROMPT;
  return composeMeetingCompanionInstructions(GENERAL_MEETING_COMPANION_PROMPT, context);
}

function buildSafeLocalCompanionInstructions(value) {
  const basePrompt = `${MEETING_COLLEAGUE_PROMPT}\n\n${SAFE_LOCAL_TOOL_APPENDIX}`;
  const context = normalizeApplicationContext(value);
  if (!context) return basePrompt;
  return composeMeetingCompanionInstructions(basePrompt, context);
}

function safeCapabilityRunId(runId, sessionId) {
  return `un276-${createHash("sha256")
    .update(String(runId))
    .update("\0")
    .update(String(sessionId))
    .digest("hex")
    .slice(0, 24)}`;
}

function capabilityIdForProviderTool(name) {
  return name === SAFE_LOCAL_SEARCH_TOOL ? "project.search" : name;
}

const SAFE_LOCAL_WRITE_TOOLS = new Set(EXCEL_WORKBOOK_WRITE_TOOL_IDS);
// Gating and evaluation rejections are the application's business, not the
// room's; only a real failed save is worth a chat line.
const SILENT_FAILURE_CODES = new Set([
  "source_audio_not_started",
  "premature_call",
  "malformed_arguments",
  "provider_tool_not_allowed",
  "search_budget_exhausted",
]);
const REMARK_FLUSH_QUIET_MS = 1500;
const REMARK_DEDUPE_WINDOW_MS = 60_000;
const MAX_REMARKS_PER_SESSION = 60;

function formatSpokenNumber(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}

function spokenCellValue(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  const numeric = text.replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(numeric) ? formatSpokenNumber(Number(numeric)) : text.slice(0, 60);
}

/**
 * Describe what a write call recorded, in the words the meeting used. Works for
 * the spreadsheet row shape (`rows[0].cells`) and for a flat arguments object.
 */
export function describeWriteArguments(args) {
  const firstRow = isPlainObject(args) && Array.isArray(args.rows) ? args.rows[0] : null;
  if (isPlainObject(firstRow) && Array.isArray(firstRow.cells)) {
    return firstRow.cells
      .filter((cell) => isPlainObject(cell) && typeof cell.column === "string")
      .slice(0, 4)
      .map((cell) => `${cell.column.trim()}: ${spokenCellValue(cell.value)}`)
      .filter((part) => !part.endsWith(": "))
      .join(", ");
  }
  const source = isPlainObject(firstRow) ? firstRow : isPlainObject(args) ? args : {};
  const skip = new Set(["filename", "sheet_name", "sheet", "notes", "finalize", "key_column"]);
  const parts = [];
  for (const [key, value] of Object.entries(source)) {
    if (skip.has(key) || parts.length >= 4) continue;
    if (typeof value === "number" && Number.isFinite(value)) parts.push(formatSpokenNumber(value));
    else if (typeof value === "string" && value.trim()) parts.push(value.trim().slice(0, 60));
  }
  return parts.join(", ");
}

function spokenWorkbookName(args) {
  const filename = isPlainObject(args) ? args.filename : null;
  return typeof filename === "string" && filename.trim()
    ? filename.trim().replace(/\.xlsx$/i, "")
    : "the workbook";
}

function describeWriteRows(args) {
  const rows = isPlainObject(args) && Array.isArray(args.rows) ? args.rows : [];
  if (rows.length < 2) return null;
  const lines = rows.slice(0, 6).map((row) => {
    const cells = Array.isArray(row?.cells)
      ? row.cells.filter((cell) => isPlainObject(cell) && typeof cell.column === "string")
      : [];
    const [first, ...rest] = cells;
    const head = first ? spokenCellValue(first.value) : "line";
    const detail = rest
      .slice(0, 3)
      .map((cell) => spokenCellValue(cell.value))
      .filter(Boolean)
      .join(", ");
    return detail ? `${head} (${detail})` : head;
  });
  const more = rows.length > 6 ? ` and ${rows.length - 6} more` : "";
  return `${rows.length} lines: ${lines.join("; ")}${more}`;
}

export function safeLocalWriteConfirmation(
  args,
  { rowCount = null, updated = false, mergedFromKey = null, mergedIntoKey = null } = {},
) {
  if (isPlainObject(args) && Array.isArray(args.headers)) {
    const columns = args.headers
      .filter((header) => typeof header === "string" && header.trim())
      .map((header) => header.trim())
      .join(", ");
    return `Created ${spokenWorkbookName(args)}${columns ? ` with ${columns}` : ""}.`;
  }
  const summary = describeWriteRows(args) || describeWriteArguments(args);
  const rows =
    Number.isSafeInteger(rowCount) && rowCount > 0
      ? ` ${spokenWorkbookName(args)} now has ${rowCount} row${rowCount === 1 ? "" : "s"}.`
      : "";
  // When a shortened spoken name updated an existing row, say which row.
  const merged =
    updated && mergedIntoKey && mergedFromKey && mergedIntoKey !== mergedFromKey
      ? ` (matched "${mergedFromKey}" to the existing "${mergedIntoKey}" line)`
      : "";
  return `${updated ? "Updated" : "Saved"}: ${summary || "that line"}${merged}.${rows}`;
}

export function safeLocalWriteFailure(args, code) {
  const summary = describeWriteArguments(args);
  const reason = String(code || "save_failed")
    .replace(/_/g, " ")
    .trim();
  return `I couldn’t save ${summary || "that line"} (${reason}). Say it again and I’ll retry.`;
}

function safeLocalWorkbookCompletion(value, { rowCount = null, corrections = 0 } = {}) {
  const rows =
    Number.isSafeInteger(rowCount) && rowCount > 0
      ? ` with ${rowCount} component${rowCount === 1 ? "" : "s"}`
      : "";
  const corrected =
    corrections > 0
      ? ` I applied the ${corrections === 1 ? "correction" : "corrections"} you gave and verified the saved file.`
      : " I verified the saved file.";
  return `I created the spending-model workbook${rows} here: ${value.path}.${corrected}`;
}

function safeLocalSearchCompletion(outcome) {
  const matches = Array.isArray(outcome?.value?.matches) ? outcome.value.matches : [];
  if (!matches.length) return "I checked the project and didn’t find a matching location.";
  const first = matches[0];
  const suffix =
    matches.length === 1 ? "" : ` I found ${matches.length} verified matches in total.`;
  return `I found a matching project location at ${first.path}:${first.lineNumber}.${suffix}`;
}

function safeLocalProviderTools(session) {
  const discovered = session.discoverProviderTools();
  if (!Array.isArray(discovered)) return discovered;
  return SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.map((name) => {
    const tool = discovered.find((candidate) => candidate?.name === name);
    if (!tool) return null;
    const value = clone(tool);
    if (name === SAFE_LOCAL_SEARCH_TOOL && typeof value.description === "string") {
      value.description = `${value.description}${SAFE_LOCAL_SEARCH_TOOL_NOTE}`;
    }
    return value;
  });
}

function redactText(value, secrets = [], maximum = 4096) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maximum);
}

// Relayed envelopes are sanitized twice (once as a provider event, once as the
// envelope), and a search receipt nests envelope → event → data → execution →
// result → value → matches → match → path. Six levels turned every match into
// "[TRUNCATED]" and the extension could never verify the search (Meet run 9).
const SANITIZE_MAX_DEPTH = 10;

function sanitize(value, secrets, depth = 0) {
  if (depth > SANITIZE_MAX_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { binaryOmitted: true, byteLength: value.byteLength };
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value))
    return value.slice(0, 64).map((item) => sanitize(item, secrets, depth + 1));
  if (!value || typeof value !== "object") return String(value ?? "").slice(0, 256);
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 64)) {
    if (/^(?:api[_-]?key|authorization|credential|secret|token|access[_-]?token)$/i.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = sanitize(child, secrets, depth + 1);
    }
  }
  return result;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorDetail(error, secrets = [], fallback = "sidecar_error") {
  return {
    code: typeof error?.code === "string" && error.code ? error.code.slice(0, 80) : fallback,
    message: redactText(
      error?.message || "The action sidecar could not complete the request",
      secrets,
      512,
    ),
    fatal: error?.fatal === true,
  };
}

function reconciliationErrorProgress(error) {
  return {
    responseSteps:
      Number.isSafeInteger(error?.responseSteps) && error.responseSteps >= 0
        ? error.responseSteps
        : 0,
    toolResults: Array.isArray(error?.toolResults) ? error.toolResults.length : 0,
  };
}

function assertWithinProject(projectRoot, relativePath) {
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ProtocolError("credential_path_invalid", "Route credential path is invalid", {
      fatal: true,
    });
  }
  return absolute;
}

export function createFileCredentialLoader({ projectRoot = DEFAULT_PROJECT_ROOT } = {}) {
  const root = path.resolve(projectRoot);
  return async function loadRouteCredentials(route) {
    const primaryPath = assertWithinProject(root, route.credentialPath);
    let primary;
    try {
      primary = (await readFile(primaryPath, "utf8")).trim();
    } catch {
      throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
        fatal: true,
      });
    }
    if (!primary) {
      throw new ProtocolError("credential_unavailable", "Route credential is empty", {
        fatal: true,
      });
    }

    let reasoner = null;
    if (route.reasonerCredentialPath) {
      const reasonerPath = assertWithinProject(root, route.reasonerCredentialPath);
      try {
        reasoner = (await readFile(reasonerPath, "utf8")).trim();
      } catch {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is unavailable", {
          fatal: true,
        });
      }
      if (!reasoner) {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is empty", {
          fatal: true,
        });
      }
    }
    return Object.freeze({ primary, reasoner });
  };
}

function canonicalAction(value) {
  return JSON.stringify({
    request_id: value.request_id,
    title: value.title,
    owner: value.owner,
    due_date: value.due_date,
  });
}

function readableDate(value) {
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const [year, month, day] = value.split("-").map(Number);
  return `${months[month - 1]} ${day}, ${year}`;
}

export function acknowledgementForAction(action) {
  return `Yes, I’ll add “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function completionForAction(action) {
  return `I added “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function naturalizeProviderText(value) {
  let text = String(value ?? "")
    .trim()
    .slice(0, 1200);
  text = text.replace(
    /^\s*(?:(?:\[(?:working|done|needs[ _-]?input|failed)\])|(?:working|done|needs[ _-]?input|failed)\s*[:-])\s*/i,
    "",
  );
  if (/^(?:working|done|needs[ _-]?input|failed)[.!]?$/i.test(text)) {
    return "I’m handling that and will share the specific result here.";
  }
  return text;
}

function inferRequestedFields(text) {
  const fields = [];
  if (/\b(?:who|owner|assigned)\b/i.test(text)) fields.push("owner");
  if (/\b(?:when|due|date|deadline)\b/i.test(text)) fields.push("due_date");
  return fields;
}

function isQuestion(text) {
  return (
    /\?\s*$/.test(text) ||
    /^(?:who|what|when|where|which|could you|can you|would you)\b/i.test(text)
  );
}

function waitForAll(promises, timeoutMs) {
  if (!promises.length) return Promise.resolve({ drained: true, timedOut: false });
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ drained: false, timedOut: true });
    }, timeoutMs);
    Promise.allSettled(promises).then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ drained: true, timedOut: false });
    });
  });
}

function settleWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error });
      },
    );
  });
}

function createTimedFetch(fetchFactory, timeoutMs, sessionSignal = null) {
  if (typeof fetchFactory !== "function") return fetchFactory;
  return async function timedFetch(url, init = {}) {
    const abortController =
      typeof globalThis.AbortController === "function" ? new globalThis.AbortController() : null;
    const forwardAbort = () => abortController?.abort();
    if (sessionSignal?.aborted) forwardAbort();
    else sessionSignal?.addEventListener?.("abort", forwardAbort, { once: true });
    try {
      const request = abortController
        ? { ...init, signal: init.signal || abortController.signal }
        : init;
      const outcome = await settleWithTimeout(fetchFactory(url, request), timeoutMs);
      if (outcome.timedOut) {
        abortController?.abort();
        throw new ProtocolError("provider_request_timeout", "Provider request timed out");
      }
      if (outcome.error) throw outcome.error;
      return outcome.value;
    } finally {
      sessionSignal?.removeEventListener?.("abort", forwardAbort);
    }
  };
}

/**
 * Pure session/controller seam. `send`, `clientFactory`, `credentialLoader`, and
 * the clock are injected, so tests never need a provider or network socket.
 */
export function createSessionController(options = {}) {
  if (typeof options.send !== "function") {
    throw new TypeError("createSessionController requires a send function");
  }
  const now = options.now || Date.now;
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const clientFactory = options.clientFactory || createActionClient;
  const perceptionFactory = options.perceptionFactory || createCascadePerception;
  const capabilitySessionFactory =
    options.capabilitySessionFactory || createSafeLocalCapabilitySession;
  if (typeof capabilitySessionFactory !== "function") {
    throw new TypeError("capabilitySessionFactory must be a function");
  }
  const credentialLoader =
    options.credentialLoader || createFileCredentialLoader({ projectRoot: options.projectRoot });
  const limits = boundedLimits(options.limits);
  const onPcmChunk = typeof options.onPcmChunk === "function" ? options.onPcmChunk : null;

  let status = "new";
  let runId = null;
  let sessionId = null;
  let route = null;
  let client = null;
  let perceptionClient = null;
  let capabilitySession = null;
  let capabilityRunId = null;
  let providerTools = GENERAL_MEETING_TOOL_CATALOG;
  let providerToolCatalogSha256 = null;
  let safeProviderToolNames = new Set();
  let safeCapabilityDescriptors = new Map();
  let safeLocalAcknowledged = false;
  let safeLocalCompletionRequested = false;
  const safeLocalRowCounts = new Map();
  let remarkBuffer = "";
  let remarkTimer = null;
  let remarksForwarded = 0;
  const recentRemarks = [];
  let safeLocalTerminalVerified = false;
  let safeLocalWriteAttempted = false;
  let safeLocalWorkbookFailure = false;
  let lastSafeLocalWorkbookFilename = null;
  let safeLocalSearchCalls = 0;
  let safeLocalWorkbookCorrections = 0;
  let lastSafeLocalSearchOutcome = null;
  let perceptionFailure = null;
  let perceptionFinalizePromise = null;
  let cascadeTranscriptSource = null;
  let actionState = null;
  let generalMeetingExecutor = null;
  let taskKind = TASK_KINDS.actionItem;
  let sessionMode = SESSION_MODES.fixture;
  let fixtureId = null;
  let applicationContext = null;
  let providerInstructions = GENERAL_MEETING_COMPANION_PROMPT;
  let decisionAnchorEndMs = null;
  let safeLocalProgressiveAnchors = [];
  const safeLocalAdmittedCallCounts = new Map();
  let sourceAudioStartedAtMs = null;
  let decisionReadyAtMs = null;
  let startedAtMs = null;
  let inputSampleRate = null;
  let nextAudioSequence = 0;
  let nextTranscriptSequence = 0;
  let audioBytes = 0;
  let audioSampleCount = 0;
  let audioNonZeroSampleCount = 0;
  let audioNonSilentSampleCount = 0;
  let audioSumSquares = 0;
  let audioPeak = 0;
  const audioSha256 = createHash("sha256");
  let finalizedAudioSha256 = null;
  let audioFinished = false;
  let outboundSequence = 0;
  let droppedEvents = 0;
  let droppedCommunications = 0;
  const providerEventCounts = {};
  let generatedAudioBytesDropped = 0;
  let forcedStateTimestamp = null;
  let stopPromise = null;
  let abortPromise = null;
  let terminalCompleteEmitted = false;
  let allowedCalls = [];
  let allowedActionSet = new Set();
  const secrets = [];
  const events = [];
  const communications = [];
  const communicationWaiters = new Map();
  const toolCalls = new Map();
  const capabilityExecutions = [];
  const outcomeWaiters = new Set();
  const providerAbortController = new globalThis.AbortController();
  const capabilityAbortController = new globalThis.AbortController();
  // One durable local record per meeting for the dashboard (UN-283). Created at
  // start unless the host disables it; every write is guarded inside the recorder.
  let recorder = null;
  let meetingCode = null;

  function audioEnergySnapshot() {
    return {
      sampleCount: audioSampleCount,
      nonZeroSampleCount: audioNonZeroSampleCount,
      nonSilentSampleCount: audioNonSilentSampleCount,
      rms:
        audioSampleCount > 0
          ? Math.round(Math.sqrt(audioSumSquares / audioSampleCount) * 1000000) / 1000000
          : 0,
      peak: Math.round(audioPeak * 1000000) / 1000000,
    };
  }

  function readNow() {
    const value = Number(now());
    if (!Number.isFinite(value) || value < 0) {
      throw new ProtocolError("clock_invalid", "Clock returned an invalid timestamp", {
        fatal: true,
      });
    }
    return value;
  }

  function appendBounded(collection, value, maximum, onDrop) {
    collection.push(value);
    if (collection.length > maximum) {
      collection.shift();
      onDrop();
    }
  }

  function eventId() {
    outboundSequence += 1;
    return `${sessionId || "pending"}:${outboundSequence}`;
  }

  function emitEnvelope(type, payload = {}, { record = true, fixedEventId = null } = {}) {
    const envelope = {
      version: PROTOCOL_VERSION,
      type,
      runId,
      sessionId,
      eventId: fixedEventId || eventId(),
      atMs: readNow(),
      ...sanitize(payload, secrets),
    };
    let transportAccepted = false;
    recorder?.appendEvent(envelope);
    try {
      transportAccepted = options.send(clone(envelope)) !== false;
    } catch {
      transportAccepted = false;
    }
    if (record) {
      appendBounded(
        events,
        { ...clone(envelope), transportAccepted },
        limits.maxEvents,
        () => droppedEvents++,
      );
    }
    return { envelope, transportAccepted };
  }

  function emitError(error, { fatal = error?.fatal === true } = {}) {
    const detail = errorDetail(error, secrets);
    detail.fatal = fatal;
    return emitEnvelope("error", detail).envelope;
  }

  function boundedProviderEvent(value) {
    if (value?.type === "output.audio.dropped") {
      return sanitize(
        {
          type: value.type,
          routeId: value.routeId,
          at: value.at,
          byteLength: value.byteLength,
          correlation: value.correlation,
          generatedAudioDiscarded: true,
        },
        secrets,
      );
    }
    const safe = sanitize(value, secrets);
    const serialized = JSON.stringify(safe);
    // Tool receipts carry the verified matches the extension checks; give them
    // room. The extension bounds relayed events at 16,000 characters.
    const limit = /^tool\./.test(String(value?.type || "")) ? 12_288 : 4096;
    if (serialized.length <= limit) return safe;
    return {
      type: typeof value?.type === "string" ? value.type.slice(0, 120) : "provider_event",
      truncated: true,
      originalCharacterCount: serialized.length,
    };
  }

  function requireActiveIdentity(message, { allowClosed = false } = {}) {
    const common = validateCommonEnvelope(message);
    if (!runId || common.runId !== runId || common.sessionId !== sessionId) {
      throw new ProtocolError("session_mismatch", "Message does not match the active session");
    }
    if (!allowClosed && !["ready", "stopping"].includes(status)) {
      throw new ProtocolError("session_not_active", "Session is not active");
    }
    return common;
  }

  function invokeStateAt(timestamp, name, args) {
    forcedStateTimestamp = timestamp;
    try {
      return actionState.invoke(name, args);
    } finally {
      forcedStateTimestamp = null;
    }
  }

  function requestCommunication({
    kind,
    text,
    requestedFields,
    intent,
    verifiedResult,
    relatedCallId,
    optional = false,
  }) {
    const naturalText = naturalizeProviderText(text);
    if (!naturalText) return null;
    if (communicationWaiters.size >= limits.maxCommunications) {
      throw new ProtocolError(
        "communication_capacity_reached",
        "Too many undelivered communication requests",
      );
    }

    const id = eventId();
    const createdAtMs = readNow();
    let resolveDelivery;
    const delivery = new Promise((resolve) => {
      resolveDelivery = resolve;
    });
    const record = {
      eventId: id,
      kind,
      text: naturalText,
      createdAtMs,
      status: "requested",
      ...(requestedFields?.length ? { requestedFields: [...requestedFields] } : {}),
      ...(intent ? { intent } : {}),
      ...(verifiedResult ? { verifiedResult: clone(verifiedResult) } : {}),
      ...(relatedCallId ? { relatedCallId } : {}),
      ...(optional ? { optional: true } : {}),
    };
    appendBounded(communications, record, limits.maxCommunications, () => {
      droppedCommunications++;
    });

    const timer = setTimeout(() => {
      const waiter = communicationWaiters.get(id);
      if (!waiter) return;
      communicationWaiters.delete(id);
      record.status = "timed_out";
      const observedAtMs = readNow();
      record.resolvedAtMs = observedAtMs;
      resolveDelivery({ visible: false, reason: "communication_delivery_timeout", observedAtMs });
    }, limits.communicationTimeoutMs);
    communicationWaiters.set(id, { resolve: resolveDelivery, timer, record, delivery });

    const { transportAccepted } = emitEnvelope(
      "event",
      {
        event: {
          type: "communication",
          kind,
          text: naturalText,
          ...(requestedFields?.length ? { requestedFields } : {}),
          ...(intent ? { intent } : {}),
          ...(verifiedResult ? { verifiedResult } : {}),
          ...(relatedCallId ? { relatedCallId } : {}),
          requiresDeliveryReceipt: true,
        },
      },
      { fixedEventId: id },
    );
    if (!transportAccepted) {
      clearTimeout(timer);
      communicationWaiters.delete(id);
      record.status = "transport_rejected";
      record.resolvedAtMs = readNow();
      resolveDelivery({
        visible: false,
        reason: "communication_transport_rejected",
        observedAtMs: record.resolvedAtMs,
      });
    }
    return { eventId: id, delivery, record };
  }

  function settleCommunication(message) {
    requireActiveIdentity(message);
    const targetEventId = requireId(message.eventId, "eventId");
    requireFiniteTimestamp(message.deliveredAtMs, "deliveredAtMs");
    const waiter = communicationWaiters.get(targetEventId);
    if (!waiter) {
      emitEnvelope("event", {
        event: { type: "communication_receipt_ignored", targetEventId },
      });
      return { accepted: false, reason: "unknown_or_settled_communication" };
    }
    const observedAtMs = readNow();
    if (
      message.deliveredAtMs < waiter.record.createdAtMs ||
      message.deliveredAtMs > observedAtMs + 1_000
    ) {
      throw new ProtocolError(
        "invalid_delivery_timestamp",
        "Communication delivery timestamp is outside the observed request interval",
      );
    }
    clearTimeout(waiter.timer);
    communicationWaiters.delete(targetEventId);
    const visible = message.visible === true;
    const reportedReason =
      !visible && typeof message.reason === "string" && message.reason.trim()
        ? message.reason.trim().slice(0, 100)
        : null;
    if (reportedReason) waiter.record.reason = reportedReason;
    waiter.record.status = visible ? "delivered" : "delivery_failed";
    waiter.record.deliveredAtMs = message.deliveredAtMs;
    waiter.record.resolvedAtMs = observedAtMs;
    waiter.resolve({
      visible,
      deliveredAtMs: message.deliveredAtMs,
      observedAtMs,
      reason: visible ? null : reportedReason || "communication_not_visible",
    });
    emitEnvelope("event", {
      event: {
        type: "communication_receipt",
        targetEventId,
        visible,
        ...(reportedReason ? { reason: reportedReason } : {}),
        deliveredAtMs: message.deliveredAtMs,
        observedAtMs,
      },
    });
    notifyOutcomeWaiters();
    return { accepted: true, visible };
  }

  function expectedOutcomeReady() {
    if (taskKind === TASK_KINDS.safeLocalTools) {
      if (!safeLocalTerminalVerified || !safeLocalCompletionRequested) return false;
      // John's own remarks and the per-write confirmations are best effort;
      // only the verified closing message is required for a ready outcome.
      const completions = communications.filter((entry) => entry.kind === "completion");
      return completions.length === 1 && completions.every((entry) => entry.status === "delivered");
    }
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      const state = generalMeetingExecutor?.snapshot();
      if (state?.committedCalls?.length !== allowedCalls.length) {
        return false;
      }
      const delivered = communications.filter(
        (communication) =>
          communication.kind === "completion" && communication.status === "delivered",
      );
      return delivered.length === allowedCalls.length;
    }
    const state = actionState?.snapshot();
    if (sessionMode === SESSION_MODES.live) {
      // Nothing was scripted, so the meeting is settled when every action John
      // committed has its confirmation in chat and no reply is still on its way.
      const committed =
        taskKind === TASK_KINDS.meetingSummary
          ? Number(Boolean(state?.committedSummary))
          : state?.items?.length || 0;
      const confirmed = communications.filter(
        (entry) => entry.kind === "completion" && entry.status === "delivered",
      ).length;
      const awaiting = [...communicationWaiters.values()].some(
        (waiter) => waiter.record.optional !== true,
      );
      return confirmed === committed && !awaiting;
    }
    const contract = expectedOutcomeContract();
    const mutationReady =
      contract.mutation === "summary"
        ? Boolean(state?.committedSummary)
        : contract.mutation === "action"
          ? state?.items?.length === 1
          : state?.items?.length === 0;
    if (!mutationReady) {
      return false;
    }
    const deliveredKinds = communications
      .filter((communication) => communication.status === "delivered")
      .map((communication) => communication.kind);
    return (
      deliveredKinds.length === contract.communicationKinds.length &&
      contract.communicationKinds.every(
        (kind) => deliveredKinds.filter((delivered) => delivered === kind).length === 1,
      )
    );
  }

  function expectedOutcomeContract() {
    if (taskKind === TASK_KINDS.safeLocalTools) {
      return { mutation: "verified_local_capability", communicationKinds: [] };
    }
    if (taskKind === TASK_KINDS.meetingSummary) {
      return { mutation: "summary", communicationKinds: ["completion"] };
    }
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      return { mutation: "general_meeting_calls", communicationKinds: ["completion"] };
    }
    if (sessionMode === SESSION_MODES.live) {
      return {
        mutation: "live",
        communicationKinds: ["acknowledgement", "completion", "clarification"],
      };
    }
    if (fixtureId === "activation-named-unresolved-v1") {
      return { mutation: "none", communicationKinds: ["clarification"] };
    }
    if (fixtureId === "activation-non-action-bundle-v1") {
      return { mutation: "none", communicationKinds: [] };
    }
    if (fixtureId === "activation-ambient-committed-v1") {
      return { mutation: "action", communicationKinds: [] };
    }
    return { mutation: "action", communicationKinds: ["acknowledgement", "completion"] };
  }

  function notifyOutcomeWaiters() {
    if (!expectedOutcomeReady()) return;
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: true, timedOut: false });
      outcomeWaiters.delete(waiter);
    }
  }

  function waitForExpectedOutcome(timeoutMs) {
    if (expectedOutcomeReady()) return Promise.resolve({ ready: true, timedOut: false });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(
        () => {
          outcomeWaiters.delete(waiter);
          resolve({ ready: false, timedOut: true });
        },
        Math.max(1, timeoutMs),
      );
      outcomeWaiters.add(waiter);
    });
  }

  function cancelOutcomeWaiters() {
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: false, timedOut: false, cancelled: true });
      outcomeWaiters.delete(waiter);
    }
  }

  function cancelPendingCommunications(reason) {
    clearTimeout(remarkTimer);
    remarkTimer = null;
    remarkBuffer = "";
    const observedAtMs = readNow();
    for (const [id, waiter] of communicationWaiters) {
      clearTimeout(waiter.timer);
      waiter.record.status = "cancelled";
      waiter.record.resolvedAtMs = observedAtMs;
      waiter.resolve({ visible: false, reason, observedAtMs });
      communicationWaiters.delete(id);
    }
  }

  function executionResult(stateResult, committedAtMs = null) {
    const committedValue = stateResult.item ?? stateResult.summary;
    return {
      ok: stateResult.ok === true,
      result: stateResult.ok
        ? { code: stateResult.code, item: committedValue }
        : { code: stateResult.code },
      committedAt: stateResult.ok ? committedAtMs : null,
      mutationApplied: stateResult.ok === true,
      ...(stateResult.ok ? {} : { error: stateResult.code }),
    };
  }

  function initializeSourceAudio(atMs) {
    const sourceAtMs = requireFiniteTimestamp(atMs, "sourceAudioStartedAtMs");
    if (sourceAudioStartedAtMs !== null) {
      if (sourceAudioStartedAtMs === sourceAtMs) return false;
      throw new ProtocolError(
        "source_audio_start_conflict",
        "Source audio start was already recorded",
      );
    }
    sourceAudioStartedAtMs = sourceAtMs;
    decisionReadyAtMs = sourceAtMs + decisionAnchorEndMs;
    if (!Number.isFinite(decisionReadyAtMs)) {
      throw new ProtocolError("invalid_decision_anchor", "Decision anchor is out of range");
    }
    const clock = () => (forcedStateTimestamp === null ? readNow() : forcedStateTimestamp);
    if (taskKind === TASK_KINDS.safeLocalTools) {
      actionState = null;
    } else if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      actionState = null;
      generalMeetingExecutor = createGeneralMeetingCompanionExecutor({
        expectedCalls: allowedCalls,
        sourceAudioStartedAtMs,
        clock,
      });
    } else {
      actionState =
        taskKind === TASK_KINDS.meetingSummary
          ? createMeetingSummaryState({ clock, expected: expectedSummary(), decisionReadyAtMs })
          : createActionState({
              clock,
              decisionReadyAtMs,
              allowedCalls: sessionMode === SESSION_MODES.live ? null : allowedCalls,
            });
    }
    return true;
  }

  // The expected summary of a fixture; null in a live meeting, where any
  // schema-valid summary is accepted.
  function expectedSummary() {
    return sessionMode === SESSION_MODES.live ? null : allowedCalls[0];
  }

  // The model's tool schema has no request id, so a live call gets one derived
  // from its content: the same request heard twice maps to the same id and is
  // recorded once.
  function withLiveRequestId(value) {
    if (!isPlainObject(value) || value.request_id !== undefined) return value;
    return { ...value, request_id: `live-${sha256Value(value).slice(0, 16)}` };
  }

  function resolveLiveAction(value) {
    const candidate = withLiveRequestId(value);
    const validation =
      taskKind === TASK_KINDS.meetingSummary
        ? validateMeetingSummaryArguments(candidate)
        : validateActionArguments(candidate);
    return validation.valid ? validation.value : null;
  }

  function resolveRequestedAction(value) {
    if (sessionMode === SESSION_MODES.live) return resolveLiveAction(value);
    if (taskKind === TASK_KINDS.meetingSummary) {
      const validation = validateMeetingSummaryArguments(value);
      if (!validation.valid || allowedCalls.length !== 1) return null;
      return evaluateMeetingSummary(validation.value, allowedCalls[0]).pass
        ? validation.value
        : null;
    }
    if (!isPlainObject(value)) return null;
    const keys = Object.keys(value).sort();
    const acceptedKeys = ["due_date", "owner", "title"];
    const acceptedWithId = ["due_date", "owner", "request_id", "title"];
    if (
      JSON.stringify(keys) !== JSON.stringify(acceptedKeys) &&
      JSON.stringify(keys) !== JSON.stringify(acceptedWithId)
    ) {
      return null;
    }
    const matches = allowedCalls.filter(
      (candidate) =>
        candidate.title === value.title &&
        candidate.owner === value.owner &&
        candidate.due_date === value.due_date &&
        (value.request_id === undefined || candidate.request_id === value.request_id),
    );
    return matches.length === 1 ? matches[0] : null;
  }

  function rejectedInvocation(name, args, receivedAt) {
    if (!actionState) {
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: "source_audio_not_started",
        },
      });
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "source_audio_not_started",
      };
    }
    const stateResult = invokeStateAt(receivedAt, name, args);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name,
        receivedAtMs: receivedAt,
        mutationApplied: false,
        resultCode: stateResult.code,
      },
    });
    return executionResult(stateResult);
  }

  function normalizeProgressiveDecisionAnchors(value, aggregateEndMs) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || !value.length || value.length > 64) {
      throw new ProtocolError(
        "invalid_decision_anchor",
        "decisionAnchor.progressive must be a bounded non-empty array when present",
      );
    }
    const ids = new Set();
    const latestByTool = new Map();
    return value.map((entry) => {
      if (!isPlainObject(entry)) {
        throw new ProtocolError("invalid_decision_anchor", "Progressive anchor must be an object");
      }
      const id = requireId(entry.id, "decisionAnchor.progressive[].id");
      if (ids.has(id)) {
        throw new ProtocolError("invalid_decision_anchor", `Duplicate progressive anchor ${id}`);
      }
      ids.add(id);
      if (typeof entry.tool !== "string" || !entry.tool) {
        throw new ProtocolError("invalid_decision_anchor", `Progressive anchor ${id} needs a tool`);
      }
      const endMs = requireFiniteTimestamp(entry.endMs, `decisionAnchor.progressive ${id} endMs`);
      if (endMs > aggregateEndMs) {
        throw new ProtocolError(
          "invalid_decision_anchor",
          `Progressive anchor ${id} ends after the aggregate decision anchor`,
        );
      }
      const previous = latestByTool.get(entry.tool);
      if (previous !== undefined && endMs < previous) {
        throw new ProtocolError(
          "invalid_decision_anchor",
          `Progressive anchors for ${entry.tool} must not move earlier`,
        );
      }
      latestByTool.set(entry.tool, endMs);
      return Object.freeze({ id, tool: entry.tool, endMs });
    });
  }

  // Each safe-local tool call is gated by the anchor for its own ordinal: the
  // k-th admitted call of a tool waits for that tool's k-th anchor instead of
  // the single aggregate anchor that marks the end of the whole scenario.
  // Without progressive anchors the legacy aggregate gate still applies.
  function safeLocalCallTiming(toolName) {
    const anchors = safeLocalProgressiveAnchors.filter((anchor) => anchor.tool === toolName);
    if (!anchors.length || sourceAudioStartedAtMs === null) {
      return {
        basis: "aggregate",
        anchorId: null,
        ordinal: null,
        anchorEndMs: decisionAnchorEndMs,
        readyAtMs: decisionReadyAtMs,
      };
    }
    const admitted = safeLocalAdmittedCallCounts.get(toolName) || 0;
    const anchor = anchors[Math.min(admitted, anchors.length - 1)];
    return {
      basis: "progressive",
      anchorId: anchor.id,
      ordinal: admitted + 1,
      anchorEndMs: anchor.endMs,
      readyAtMs: sourceAudioStartedAtMs + anchor.endMs,
    };
  }

  function safeLocalFailure({
    call,
    receivedAt,
    applicationInvocationId = null,
    code,
    timing = null,
  }) {
    if (SAFE_LOCAL_WRITE_TOOLS.has(call.name)) safeLocalWorkbookFailure = true;
    if (
      SAFE_LOCAL_WRITE_TOOLS.has(call.name) &&
      !SILENT_FAILURE_CODES.has(code) &&
      !terminalCompleteEmitted
    ) {
      try {
        requestCommunication({
          kind: "failure",
          text: safeLocalWriteFailure(call.arguments, code),
          intent: call.name,
          relatedCallId: call.callId,
          optional: true,
        });
      } catch (error) {
        emitError(error);
      }
    }
    const record = {
      providerCallId: call.callId,
      applicationInvocationId,
      name: call.name,
      receivedAtMs: receivedAt,
      completedAtMs: readNow(),
      ok: false,
      code,
      mutationApplied: false,
      ...(timing ? { anchor: { ...timing } } : {}),
    };
    if (!terminalCompleteEmitted) {
      capabilityExecutions.push(record);
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          applicationInvocationId,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: code,
          ...(timing ? { anchor: { ...timing } } : {}),
        },
      });
    }
    return {
      ok: false,
      result: { code },
      committedAt: null,
      mutationApplied: false,
      error: code,
    };
  }

  async function runSafeLocalToolCall(call) {
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!capabilitySession || decisionReadyAtMs === null) {
      return safeLocalFailure({ call, receivedAt, code: "source_audio_not_started" });
    }
    const timing = safeLocalCallTiming(call.name);
    if (receivedAt < timing.readyAtMs) {
      return safeLocalFailure({ call, receivedAt, code: "premature_call", timing });
    }

    let args;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return safeLocalFailure({ call, receivedAt, code: "malformed_arguments" });
    }

    if (!safeProviderToolNames.has(call.name)) {
      return safeLocalFailure({ call, receivedAt, code: "provider_tool_not_allowed" });
    }
    if (call.name === SAFE_LOCAL_SEARCH_TOOL) {
      if (safeLocalSearchCalls >= SAFE_LOCAL_SEARCH_BUDGET) {
        return safeLocalFailure({ call, receivedAt, code: "search_budget_exhausted", timing });
      }
      safeLocalSearchCalls += 1;
    }

    const applicationInvocationId = capabilitySession.allocateApplicationInvocationId();
    const capabilityId = capabilityIdForProviderTool(call.name);
    const descriptor = safeCapabilityDescriptors.get(capabilityId) || null;
    const isWrite = descriptor?.access === "write";
    if (isWrite) safeLocalWriteAttempted = true;

    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        applicationInvocationId,
        receivedAtMs: receivedAt,
        anchor: { ...timing },
        receivedAfterAnchorMs: receivedAt - timing.readyAtMs,
        arguments: args,
      },
    });

    try {
      const invocationArguments =
        call.name === SAFE_LOCAL_WRITE_ROWS_TOOL && isPlainObject(args)
          ? { ...args, finalize: false }
          : args;
      const outcome = await capabilitySession.invokeProviderTool({
        name: call.name,
        arguments: invocationArguments,
        applicationInvocationId,
        signal: capabilityAbortController.signal,
      });
      const completedAtMs = Number.isFinite(outcome?.completedAtMs)
        ? outcome.completedAtMs
        : readNow();
      const mutationApplied = isWrite && outcome?.ok === true;
      if (outcome?.ok === true) {
        safeLocalAdmittedCallCounts.set(
          call.name,
          (safeLocalAdmittedCallCounts.get(call.name) || 0) + 1,
        );
      }
      const result = {
        code: "capability_verified",
        capabilityId: outcome.capabilityId,
        applicationInvocationId: outcome.invocationId,
        value: outcome.value,
        verification: outcome.verification,
      };
      capabilityExecutions.push({
        providerCallId: call.callId,
        applicationInvocationId,
        name: call.name,
        capabilityId: outcome.capabilityId,
        receivedAtMs: receivedAt,
        completedAtMs,
        ok: true,
        mutationApplied,
        anchor: { ...timing },
        completedAfterAnchorMs: completedAtMs - timing.readyAtMs,
        verification: clone(outcome.verification),
        value: clone(outcome.value),
      });
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          applicationInvocationId,
          receivedAtMs: receivedAt,
          committedAtMs: mutationApplied ? completedAtMs : null,
          mutationApplied,
          resultCode: "capability_verified",
          verification: outcome.verification,
        },
      });

      if (mutationApplied && SAFE_LOCAL_WRITE_TOOLS.has(call.name)) {
        const workbookKey = String(invocationArguments?.filename || "")
          .trim()
          .toLowerCase();
        const rowCount = Number.isSafeInteger(outcome?.verification?.rowCount)
          ? outcome.verification.rowCount
          : null;
        const previousRowCount = safeLocalRowCounts.get(workbookKey);
        if (rowCount !== null) safeLocalRowCounts.set(workbookKey, rowCount);
        safeLocalAcknowledged = true;
        const rowsUpdated = Number.isSafeInteger(outcome?.value?.rowsUpdated)
          ? outcome.value.rowsUpdated
          : null;
        try {
          requestCommunication({
            kind: "progress",
            text: safeLocalWriteConfirmation(invocationArguments, {
              rowCount,
              updated:
                rowsUpdated !== null
                  ? rowsUpdated > 0
                  : rowCount !== null && previousRowCount === rowCount,
              mergedFromKey:
                typeof outcome?.value?.mergedFromKey === "string"
                  ? outcome.value.mergedFromKey
                  : null,
              mergedIntoKey:
                typeof outcome?.value?.mergedIntoKey === "string"
                  ? outcome.value.mergedIntoKey
                  : null,
            }),
            intent: call.name,
            relatedCallId: call.callId,
            optional: true,
          });
        } catch (error) {
          emitError(error);
        }
      }
      if (mutationApplied && SAFE_LOCAL_WRITE_TOOLS.has(call.name)) {
        lastSafeLocalWorkbookFilename =
          typeof outcome?.value?.filename === "string" && outcome.value.filename
            ? outcome.value.filename
            : (invocationArguments?.filename ?? lastSafeLocalWorkbookFilename);
        safeLocalWorkbookFailure = false;
        // A row the model updated instead of adding is a correction the room made.
        if (Number.isSafeInteger(outcome?.value?.rowsUpdated) && outcome.value.rowsUpdated > 0) {
          safeLocalWorkbookCorrections += outcome.value.rowsUpdated;
        }
      } else if (call.name === SAFE_LOCAL_SEARCH_TOOL) {
        lastSafeLocalSearchOutcome = clone(outcome);
      }
      return {
        ok: outcome?.ok === true,
        result,
        committedAt: mutationApplied ? completedAtMs : null,
        mutationApplied,
      };
    } catch (error) {
      const code =
        typeof error?.code === "string" && error.code ? error.code : "capability_execution_failed";
      if (isWrite && ["ready", "stopping"].includes(status)) {
        try {
          requestCommunication({
            kind: "failure",
            text: "I couldn’t verify the saved result, so I’m not reporting the workbook as complete.",
            intent: call.name,
            relatedCallId: call.callId,
          });
        } catch (communicationError) {
          emitError(communicationError);
        }
      }
      return safeLocalFailure({ call, receivedAt, applicationInvocationId, code });
    }
  }

  async function runToolCall(call) {
    if (taskKind === TASK_KINDS.safeLocalTools) return runSafeLocalToolCall(call);
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      return runGeneralMeetingToolCall(call);
    }
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!actionState || decisionReadyAtMs === null) {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    let args = null;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    const resolvedAction = resolveRequestedAction(args);
    const expectedToolName =
      taskKind === TASK_KINDS.meetingSummary ? CREATE_MEETING_SUMMARY_TOOL.name : TOOL_NAME;
    if (call.name !== expectedToolName || !resolvedAction || receivedAt < decisionReadyAtMs) {
      return rejectedInvocation(call.name, args, receivedAt);
    }

    if (taskKind === TASK_KINDS.meetingSummary) {
      if (actionState.snapshot().committedSummary) {
        return rejectedInvocation(call.name, resolvedAction, receivedAt);
      }
      emitEnvelope("event", {
        event: {
          type: "tool_call_received",
          name: call.name,
          relatedCallId: call.callId,
          receivedAtMs: receivedAt,
          arguments: resolvedAction,
        },
      });
      const commitAt = readNow();
      if (commitAt < receivedAt) {
        throw new ProtocolError("clock_regressed", "Clock regressed before summary commit", {
          fatal: true,
        });
      }
      const stateResult = invokeStateAt(commitAt, call.name, resolvedAction);
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          receivedAtMs: receivedAt,
          committedAtMs: stateResult.ok ? commitAt : null,
          mutationApplied: stateResult.ok === true,
          resultCode: stateResult.code,
        },
      });
      if (stateResult.ok) {
        requestCommunication({
          kind: "completion",
          text: renderMeetingSummaryChat(actionState.snapshot(), expectedSummary()),
          intent: CREATE_MEETING_SUMMARY_TOOL.name,
          relatedCallId: call.callId,
          verifiedResult: stateResult.summary,
        });
      } else {
        requestCommunication({
          kind: "failure",
          text: "I couldn’t create a reliable recap because the proposed summary did not match what was agreed in the meeting.",
          intent: CREATE_MEETING_SUMMARY_TOOL.name,
          relatedCallId: call.callId,
        });
      }
      return executionResult(stateResult, commitAt);
    }

    const alreadyCommitted = actionState
      .snapshot()
      .items.some((item) => item.request_id === resolvedAction.request_id);
    const allowed =
      sessionMode === SESSION_MODES.live || allowedActionSet.has(canonicalAction(resolvedAction));
    if (!allowed || alreadyCommitted) {
      return rejectedInvocation(call.name, resolvedAction, receivedAt);
    }

    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        arguments: resolvedAction,
      },
    });

    const outcomeContract = expectedOutcomeContract();
    if (outcomeContract.communicationKinds.includes("acknowledgement")) {
      const acknowledgement = requestCommunication({
        kind: "acknowledgement",
        text: acknowledgementForAction(resolvedAction),
        intent: resolvedAction,
        relatedCallId: call.callId,
      });
      if (!acknowledgement) {
        return {
          ok: false,
          result: null,
          committedAt: null,
          mutationApplied: false,
          error: "acknowledgement_unavailable",
        };
      }
      const delivery = await acknowledgement.delivery;
      if (!delivery.visible || status === "aborted" || status === "closed") {
        emitEnvelope("event", {
          event: {
            type: "tool_execution",
            name: call.name,
            relatedCallId: call.callId,
            receivedAtMs: receivedAt,
            mutationApplied: false,
            resultCode: delivery.reason || "acknowledgement_not_visible",
          },
        });
        return {
          ok: false,
          result: null,
          committedAt: null,
          mutationApplied: false,
          error: delivery.reason || "acknowledgement_not_visible",
        };
      }
    }

    const commitAt = readNow();
    if (commitAt < receivedAt) {
      throw new ProtocolError("clock_regressed", "Clock regressed before action commit", {
        fatal: true,
      });
    }
    const stateResult = invokeStateAt(commitAt, call.name, resolvedAction);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        committedAtMs: stateResult.ok ? commitAt : null,
        mutationApplied: stateResult.ok === true,
        resultCode: stateResult.code,
      },
    });
    if (stateResult.ok) {
      if (outcomeContract.communicationKinds.includes("completion")) {
        requestCommunication({
          kind: "completion",
          text: completionForAction(stateResult.item),
          intent: stateResult.item,
          relatedCallId: call.callId,
          verifiedResult: stateResult.item,
        });
      }
    } else {
      requestCommunication({
        kind: "failure",
        text: "I couldn’t add that action because its final details did not match the agreed request.",
        intent: TOOL_NAME,
        relatedCallId: call.callId,
      });
    }
    return executionResult(stateResult, commitAt);
  }

  function generalMeetingCompletion(name, args) {
    switch (name) {
      case "create_spreadsheet_workbook":
        return `I created ${args.filename} with the ${args.sheet_name} sheet and the agreed columns.`;
      case "create_jira_ticket":
        return `I created the ${args.priority}-priority ${args.project_key} ${args.issue_type}: ${args.summary}.`;
      case "upsert_action_item":
        return `I recorded ${args.owner}’s action, “${args.title},” for ${args.due_date}.`;
      case "create_meeting_summary":
        return `Here’s the recap: ${args.overview}`;
      case "create_document":
        return `I created ${args.filename}: ${args.title}.`;
      case "create_presentation":
        return `I created ${args.filename}: ${args.title}.`;
      case "search_project_files":
        return `I searched the authorized project material for “${args.query}.”`;
      default:
        return "I completed the requested meeting task.";
    }
  }

  async function runGeneralMeetingToolCall(call) {
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!generalMeetingExecutor || sourceAudioStartedAtMs === null) {
      return {
        ok: false,
        result: { code: "source_audio_not_started" },
        committedAt: null,
        mutationApplied: false,
        error: "source_audio_not_started",
      };
    }
    const execution = await generalMeetingExecutor.execute(call, { receivedAtMs: receivedAt });
    const attempt = execution.attempt || null;
    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        rawProviderArguments: attempt?.providerArguments ?? null,
        applicationInjections: attempt?.applicationInjections || {},
        arguments: attempt?.canonicalArguments || attempt?.providerArguments || null,
      },
    });
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name: call.name,
        relatedCallId: call.callId,
        applicationRequestId: attempt?.applicationRequestId || null,
        receivedAtMs: receivedAt,
        committedAtMs: execution.ok ? execution.committedAt : null,
        mutationApplied: execution.ok === true,
        resultCode: execution.ok ? "tool_committed" : execution.error,
      },
    });
    if (execution.ok) {
      requestCommunication({
        kind: "completion",
        text: generalMeetingCompletion(call.name, attempt.canonicalArguments),
        intent: call.name,
        relatedCallId: call.callId,
        verifiedResult: attempt.canonicalArguments,
      });
    }
    notifyOutcomeWaiters();
    return execution;
  }

  function executeToolCall(call) {
    if (
      [TASK_KINDS.safeLocalTools, TASK_KINDS.generalMeetingCompanion].includes(taskKind) &&
      ["aborted", "closed"].includes(status)
    ) {
      return Promise.resolve({
        ok: false,
        result: { code: "session_not_active" },
        committedAt: null,
        mutationApplied: false,
        error: "session_not_active",
      });
    }
    const callId = requireId(call?.callId, "callId");
    const name = String(call?.name || "");
    const argumentText = typeof call?.arguments === "string" ? call.arguments : "";
    const signature = createHash("sha256")
      .update(name)
      .update("\0")
      .update(argumentText)
      .digest("hex");
    const existing = toolCalls.get(callId);
    if (existing) {
      if (existing.signature === signature) return existing.promise;
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "call_id_conflict",
      });
    }
    if (toolCalls.size >= limits.maxToolCalls) {
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_call_capacity_reached",
      });
    }
    if (typeof call?.arguments !== "string" || call.arguments.length > 16_384) {
      const promise = Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_arguments_invalid_or_too_large",
      });
      toolCalls.set(callId, { signature, promise });
      return promise;
    }
    const previous = [...toolCalls.values()].at(-1)?.promise || Promise.resolve();
    const promise = previous.catch(() => undefined).then(() => runToolCall(call));
    toolCalls.set(callId, { signature, promise });
    return promise;
  }

  function onProviderEvent(rawEvent) {
    if (
      taskKind === TASK_KINDS.safeLocalTools &&
      (terminalCompleteEmitted || ["aborted", "closed"].includes(status))
    ) {
      return;
    }
    const providerEvent = boundedProviderEvent(rawEvent);
    const providerType =
      typeof providerEvent?.type === "string" ? providerEvent.type : "provider_event";
    providerEventCounts[providerType] = (providerEventCounts[providerType] || 0) + 1;
    if (recorder) {
      if (rawEvent?.type === "input.transcript" && typeof rawEvent.text === "string") {
        recorder.appendProviderTranscript(rawEvent);
      } else if (
        (rawEvent?.type === "model.output_transcript" ||
          rawEvent?.type === "model.text.completed") &&
        typeof rawEvent.text === "string"
      ) {
        recorder.appendTeammateSpeech({
          text: rawEvent.text,
          isFinal: rawEvent.type === "model.text.completed" || rawEvent.isFinal === true,
        });
      }
    }
    if (providerType === "output.audio.dropped" && Number.isFinite(providerEvent.byteLength)) {
      generatedAudioBytesDropped += providerEvent.byteLength;
    }
    // High-frequency generated-audio notifications remain visible to the live
    // extension but do not displace the later transcript, tool, state, and
    // cleanup evidence from the bounded retained event window.
    emitEnvelope(
      "event",
      { event: { type: "provider", data: providerEvent } },
      { record: providerType !== "output.audio.dropped" },
    );
    if (
      taskKind === TASK_KINDS.safeLocalTools &&
      rawEvent?.type === "model.output_transcript" &&
      rawEvent?.isFinal !== true &&
      typeof rawEvent.text === "string"
    ) {
      // The live front end streams John's spoken reply as transcript deltas
      // without a turn-end marker; a quiet gap closes the remark.
      remarkBuffer = `${remarkBuffer}${rawEvent.text}`.slice(0, 1200);
      clearTimeout(remarkTimer);
      remarkTimer = setTimeout(flushRemark, REMARK_FLUSH_QUIET_MS);
      return;
    }
    const isCompletedText =
      rawEvent?.type === "model.text.completed" ||
      (rawEvent?.type === "model.output_transcript" && rawEvent?.isFinal === true);
    if (!isCompletedText || !["ready", "stopping"].includes(status)) return;
    if (taskKind === TASK_KINDS.safeLocalTools) {
      if (remarkBuffer.trim()) flushRemark();
      forwardModelRemark(rawEvent.text);
      return;
    }
    const text = naturalizeProviderText(rawEvent.text);
    if (!text) return;
    const question = isQuestion(text);
    // UN-007 uses deterministic, state-grounded acknowledgement/completion
    // messages. Forward only genuine provider questions; posting a second
    // provider completion would duplicate the visible colleague response and
    // make exact communication evidence ambiguous.
    if (
      !question ||
      (taskKind !== TASK_KINDS.safeLocalTools &&
        !expectedOutcomeContract().communicationKinds.includes("clarification"))
    ) {
      return;
    }
    try {
      requestCommunication({
        kind: "clarification",
        text,
        requestedFields: inferRequestedFields(text),
        intent: "clarify_action",
      });
    } catch (error) {
      emitError(error);
    }
  }

  function flushRemark() {
    clearTimeout(remarkTimer);
    remarkTimer = null;
    const text = remarkBuffer;
    remarkBuffer = "";
    forwardModelRemark(text);
  }

  // Forward one of John's own replies to the meeting chat. Questions keep the
  // clarification contract; everything else is a best-effort remark. Repeats
  // within a minute and runaway chatter are dropped.
  function forwardModelRemark(rawText) {
    if (!["ready", "stopping"].includes(status)) return;
    const text = naturalizeProviderText(
      String(rawText ?? "")
        .replace(/\[[^\]]{0,40}\]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!text) return;
    const normalized = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (!normalized) return;
    // Spoken backchannel ("Yep.", "Mm-hmm.", "On it.") belongs in the room, not
    // in the chat log; only a question or a real sentence is worth posting.
    if (!isQuestion(text) && normalized.split(" ").length < 3) return;
    const nowMs = readNow();
    while (recentRemarks.length && nowMs - recentRemarks[0].atMs > REMARK_DEDUPE_WINDOW_MS) {
      recentRemarks.shift();
    }
    if (recentRemarks.some((entry) => entry.normalized === normalized)) return;
    if (remarksForwarded >= MAX_REMARKS_PER_SESSION) return;
    recentRemarks.push({ normalized, atMs: nowMs });
    remarksForwarded += 1;
    try {
      if (isQuestion(text)) {
        requestCommunication({
          kind: "clarification",
          text,
          requestedFields: inferRequestedFields(text),
          intent: "clarify_action",
          optional: true,
        });
      } else {
        requestCommunication({ kind: "remark", text, intent: "model_remark", optional: true });
      }
    } catch (error) {
      emitError(error);
    }
  }

  function onPerceptionTranscript(payload) {
    onProviderEvent({
      type: "input.transcript",
      routeId: route?.id || null,
      provider: route?.provider || null,
      model: route?.perceptionModel || null,
      text: payload?.text || "",
      isFinal: payload?.isFinal === true,
      providerEventKey: payload?.providerEventKey || null,
      providerTurnId: payload?.providerTurnId ?? null,
      providerTime: payload?.providerTime || null,
      speaker: payload?.speaker ?? null,
      speakerSegments: payload?.speakerSegments || [],
    });
  }

  function onPerceptionError(error) {
    const detail = errorDetail(error, secrets);
    perceptionFailure ||= detail;
    emitError(new ProtocolError("perception_provider_error", detail.message));
  }

  async function start(message) {
    const common = validateCommonEnvelope(message);
    if (common.type !== "start") {
      throw new ProtocolError("start_required", "The first protocol message must be start");
    }
    if (status !== "new") {
      throw new ProtocolError("already_started", "This connection already has a session");
    }
    runId = common.runId;
    sessionId = common.sessionId;
    taskKind = message.taskKind ?? TASK_KINDS.actionItem;
    if (!Object.values(TASK_KINDS).includes(taskKind)) {
      throw new ProtocolError("unknown_task_kind", "Unknown action task kind", { fatal: true });
    }
    route = ACTION_ROUTE_SPECS[message.routeId];
    if (!route) throw new ProtocolError("unknown_route", "Unknown action route", { fatal: true });
    sessionMode = message.mode === undefined ? SESSION_MODES.fixture : message.mode;
    if (!Object.values(SESSION_MODES).includes(sessionMode)) {
      throw new ProtocolError("invalid_mode", "mode must be fixture or live");
    }
    const live = sessionMode === SESSION_MODES.live;
    if (live && taskKind === TASK_KINDS.generalMeetingCompanion) {
      throw new ProtocolError("live_mode_unsupported", "The meeting companion needs a fixture");
    }
    if (
      live &&
      ["fixtureId", "decisionAnchor", "allowedCalls"].some((key) => message[key] !== undefined)
    ) {
      throw new ProtocolError(
        "invalid_live_start",
        "A live session carries no fixtureId, decisionAnchor, or allowedCalls",
      );
    }
    fixtureId = live ? null : requireId(message.fixtureId, "fixtureId");
    applicationContext = normalizeApplicationContext(message.applicationContext);
    providerInstructions =
      taskKind === TASK_KINDS.safeLocalTools
        ? buildSafeLocalCompanionInstructions(applicationContext)
        : buildMeetingCompanionInstructions(applicationContext);
    const initialSourceAudioStartedAtMs =
      message.sourceAudioStartedAtMs === undefined
        ? null
        : requireFiniteTimestamp(message.sourceAudioStartedAtMs, "sourceAudioStartedAtMs");
    if (!live && !isPlainObject(message.decisionAnchor)) {
      throw new ProtocolError("invalid_decision_anchor", "decisionAnchor is required");
    }
    // A zero anchor makes every call eligible from the moment audio starts.
    const anchorEndMs = live
      ? 0
      : requireFiniteTimestamp(message.decisionAnchor.endMs, "decisionAnchor.endMs");
    const progressiveAnchors =
      !live && taskKind === TASK_KINDS.safeLocalTools
        ? normalizeProgressiveDecisionAnchors(message.decisionAnchor.progressive, anchorEndMs)
        : [];
    if (
      !live &&
      taskKind !== TASK_KINDS.safeLocalTools &&
      (!Array.isArray(message.allowedCalls) || !message.allowedCalls.length)
    ) {
      throw new ProtocolError("invalid_allowed_calls", "allowedCalls must contain an action");
    }
    if (
      !live &&
      taskKind === TASK_KINDS.safeLocalTools &&
      message.allowedCalls !== undefined &&
      !Array.isArray(message.allowedCalls)
    ) {
      throw new ProtocolError(
        "invalid_allowed_calls",
        "allowedCalls must be an array when present",
      );
    }
    inputSampleRate = ROUTE_INPUT_SAMPLE_RATES[route.id];
    decisionAnchorEndMs = anchorEndMs;
    safeLocalProgressiveAnchors = progressiveAnchors;
    startedAtMs = readNow();
    status = "starting";
    if (message.meetingCode !== undefined && message.meetingCode !== null) {
      if (typeof message.meetingCode !== "string" || !MEETING_CODE_RE.test(message.meetingCode)) {
        throw new ProtocolError("invalid_meeting_code", "meetingCode must look like abc-defg-hij");
      }
      meetingCode = message.meetingCode;
    }
    if (options.meetingRecords === true) {
      try {
        recorder = createMeetingRecorder({
          root: options.meetingRecordRoot,
          projectRoot: options.projectRoot || DEFAULT_PROJECT_ROOT,
          runId,
          sessionId,
          meetingCode,
          applicationContext,
          routeId: route.id,
          taskKind,
          startedAtMs,
          now: readNow,
          snapshot: () => snapshot(),
        });
      } catch {
        recorder = null;
      }
    }

    const requireStartActive = () => {
      if (status !== "starting" || providerAbortController.signal.aborted) {
        throw new ProtocolError("start_cancelled", "Provider start was cancelled", { fatal: true });
      }
    };

    allowedCalls = [];
    if (taskKind === TASK_KINDS.safeLocalTools) {
      allowedActionSet = new Set();
      capabilityRunId = safeCapabilityRunId(runId, sessionId);
      capabilitySession = await capabilitySessionFactory({
        meetingId: sessionId,
        runId: capabilityRunId,
        defaultParticipantId: SAFE_LOCAL_PARTICIPANT_ID,
        projectRoot: options.projectRoot || DEFAULT_PROJECT_ROOT,
        spreadsheetToolset: "excel",
        clock: readNow,
        signal: capabilityAbortController.signal,
      });
      requireStartActive();
      if (
        !capabilitySession ||
        typeof capabilitySession.allocateApplicationInvocationId !== "function" ||
        typeof capabilitySession.discoverProviderTools !== "function" ||
        typeof capabilitySession.discoverCapabilities !== "function" ||
        typeof capabilitySession.invokeProviderTool !== "function" ||
        typeof capabilitySession.snapshot !== "function"
      ) {
        throw new ProtocolError(
          "capability_session_invalid",
          "Safe-local capability session does not expose the required contract",
          { fatal: true },
        );
      }
      providerTools = safeLocalProviderTools(capabilitySession);
      if (!Array.isArray(providerTools) || !providerTools.length) {
        throw new ProtocolError(
          "capability_discovery_empty",
          "Safe-local capability discovery returned no provider tools",
          { fatal: true },
        );
      }
      safeProviderToolNames = new Set(providerTools.map((tool) => tool?.name));
      if (
        safeProviderToolNames.size !== providerTools.length ||
        [...safeProviderToolNames].some((name) => typeof name !== "string" || !name) ||
        SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.some((name) => !safeProviderToolNames.has(name)) ||
        [...safeProviderToolNames].some(
          (name) => !SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.includes(name),
        )
      ) {
        throw new ProtocolError(
          "capability_discovery_invalid",
          "Safe-local capability discovery returned invalid provider tools",
          { fatal: true },
        );
      }
      safeCapabilityDescriptors = new Map(
        capabilitySession.discoverCapabilities().map((descriptor) => [descriptor.id, descriptor]),
      );
      if (
        [...safeProviderToolNames].some(
          (name) => !safeCapabilityDescriptors.has(capabilityIdForProviderTool(name)),
        )
      ) {
        throw new ProtocolError(
          "capability_discovery_invalid",
          "Safe-local provider tools are not bound to executable capability descriptors",
          { fatal: true },
        );
      }
      providerToolCatalogSha256 = createHash("sha256")
        .update(JSON.stringify(providerTools), "utf8")
        .digest("hex");
    } else if (live) {
      allowedActionSet = new Set();
    } else if (taskKind === TASK_KINDS.meetingSummary) {
      if (message.allowedCalls.length !== 1) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          "meeting_summary requires exactly one expected summary",
        );
      }
      const validation = validateMeetingSummaryArguments(message.allowedCalls[0]);
      if (!validation.valid) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          "allowedCalls contains an invalid meeting summary",
        );
      }
      allowedCalls.push(validation.value);
      allowedActionSet = new Set();
    } else if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      try {
        allowedCalls = normalizeGeneralMeetingExpectedCalls(message.allowedCalls, {
          aggregateDecisionAnchorEndMs: decisionAnchorEndMs,
        });
      } catch (error) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          error?.message || "General meeting calls are invalid",
        );
      }
      allowedActionSet = new Set();
    } else {
      allowedActionSet = new Set(
        message.allowedCalls.map((value) => {
          const validation = validateActionArguments(value);
          if (!validation.valid) {
            throw new ProtocolError(
              "invalid_allowed_calls",
              "allowedCalls contains invalid arguments",
            );
          }
          allowedCalls.push(validation.value);
          return canonicalAction(validation.value);
        }),
      );
    }
    if (initialSourceAudioStartedAtMs !== null) {
      initializeSourceAudio(initialSourceAudioStartedAtMs);
    }

    const credentials = await credentialLoader(route);
    requireStartActive();
    if (!credentials || typeof credentials.primary !== "string" || !credentials.primary) {
      throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
        fatal: true,
      });
    }
    secrets.push(credentials.primary);
    if (credentials.reasoner) secrets.push(credentials.reasoner);
    const apiKey =
      route.kind === "transcript-cascade" && credentials.reasoner
        ? credentials.reasoner
        : credentials.primary;

    let configuredClient = null;
    let configuredPerception = null;
    try {
      if (route.kind === "transcript-cascade") {
        configuredPerception = await perceptionFactory({
          routeId: route.id,
          apiKey: credentials.primary,
          sampleRate: inputSampleRate,
          sessionId,
          maxTranscriptCharacters: limits.maxTranscriptCharacters,
          signal: providerAbortController.signal,
          onTranscript: onPerceptionTranscript,
          onError: onPerceptionError,
        });
        perceptionClient = configuredPerception;
        requireStartActive();
      }
      configuredClient = await clientFactory({
        routeId: route.id,
        apiKey,
        tools: providerTools,
        websocketFactory: options.websocketFactory,
        fetchFactory: createTimedFetch(
          options.fetchFactory || globalThis.fetch,
          limits.providerRequestTimeoutMs,
          providerAbortController.signal,
        ),
        executeToolCall,
        now: readNow,
        onEvent: onProviderEvent,
        maxTranscriptCharacters: limits.maxTranscriptCharacters,
        transcriptQuietIntervalMs: options.gptLiveTranscriptQuietIntervalMs,
        instructions: providerInstructions,
        // GPT-Live delegates reasoning to Responses. Pass the exact same detailed
        // companion contract explicitly so the backend can never fall back to a
        // legacy one-action prompt while the frontend appears correctly bound.
        backendInstructions: providerInstructions,
      });
      client = configuredClient;
      requireStartActive();
      if (configuredClient?.ready) {
        const readiness = await settleWithTimeout(configuredClient.ready, limits.startTimeoutMs);
        if (readiness.timedOut) {
          throw new ProtocolError(
            "provider_start_timeout",
            "Provider did not become ready in time",
            { fatal: true },
          );
        }
        if (readiness.error) throw readiness.error;
        requireStartActive();
      }
    } catch (error) {
      configuredPerception?.abort?.();
      configuredClient?.abort?.();
      if (!configuredClient?.abort && configuredClient?.stop) {
        void configuredClient.stop({ timeoutMs: 0 });
      }
      throw error;
    }
    perceptionClient = configuredPerception;
    client = configuredClient;
    requireStartActive();
    status = "ready";
    emitEnvelope("ready", {
      routeId: route.id,
      taskKind,
      inputSampleRate,
      model: route.frontendModel || route.model || route.perceptionModel,
      ...(route.backendModel ? { backendModel: route.backendModel } : {}),
      ...(perceptionClient
        ? {
            perception: {
              provider: perceptionClient.provider,
              model: perceptionClient.model,
              inputSampleRate: perceptionClient.sampleRate,
              location: "loopback-sidecar",
            },
          }
        : {}),
      companionBinding:
        taskKind === TASK_KINDS.safeLocalTools
          ? {
              schemaVersion: 1,
              grantProfileId: capabilitySession.grantProfileId,
              providerInstructionsSha256: createHash("sha256")
                .update(providerInstructions, "utf8")
                .digest("hex"),
              providerToolCatalogSha256,
            }
          : {
              ...GENERAL_MEETING_COMPANION_BINDING,
              providerInstructionsSha256: createHash("sha256")
                .update(providerInstructions, "utf8")
                .digest("hex"),
            },
      ...(taskKind === TASK_KINDS.safeLocalTools
        ? {
            capability: {
              grantProfileId: capabilitySession.grantProfileId,
              providerTools: [...safeProviderToolNames],
            },
          }
        : {}),
    });
    return { ok: true, status };
  }

  function sourceStarted(message) {
    requireActiveIdentity(message);
    const atMs = requireFiniteTimestamp(
      message.sourceAudioStartedAtMs ?? message.atMs,
      "sourceAudioStartedAtMs",
    );
    const initialized = initializeSourceAudio(atMs);
    recorder?.noteSourceAudioStarted(atMs);
    if (initialized) {
      emitEnvelope("event", { event: { type: "source_audio_started", atMs } });
    }
    return { ok: true, initialized, sourceAudioStartedAtMs };
  }

  function appendAudio(message) {
    requireActiveIdentity(message);
    if (audioFinished) throw new ProtocolError("input_finished", "Audio input is already finished");
    const sequence = requireSequence(message.sequence);
    if (sequence !== nextAudioSequence) {
      throw new ProtocolError(
        "audio_sequence_mismatch",
        `Expected audio sequence ${nextAudioSequence}`,
      );
    }
    if (message.sampleRate !== inputSampleRate) {
      throw new ProtocolError(
        "audio_sample_rate_mismatch",
        `Audio sample rate must be ${inputSampleRate}`,
      );
    }
    const pcm = decodePcmBase64(message.pcmBase64, limits.maxAudioChunkBytes);
    if (audioBytes + pcm.byteLength > limits.maxAudioBytes) {
      throw new ProtocolError("audio_limit_reached", "Session PCM exceeds the audio limit", {
        fatal: true,
      });
    }
    const audioTarget = route.kind === "transcript-cascade" ? perceptionClient : client;
    const forwarded = Boolean(audioTarget);
    if (audioTarget) audioTarget.sendAudio(pcm);
    if (onPcmChunk) {
      try {
        onPcmChunk(Buffer.from(pcm), {
          runId,
          sessionId,
          sequence,
          sampleRate: inputSampleRate,
        });
      } catch {
        // Optional local diagnostics must never change provider transport behavior.
      }
    }
    for (let offset = 0; offset < pcm.byteLength; offset += 2) {
      const sample = pcm.readInt16LE(offset) / 32768;
      const absolute = Math.abs(sample);
      audioSampleCount += 1;
      if (absolute > 0) audioNonZeroSampleCount += 1;
      if (absolute >= 0.005) audioNonSilentSampleCount += 1;
      audioSumSquares += sample * sample;
      audioPeak = Math.max(audioPeak, absolute);
    }
    audioSha256.update(pcm);
    audioBytes += pcm.byteLength;
    nextAudioSequence += 1;
    // The rolling byte count and SHA bind input exactly; retaining one receipt
    // per audio frame would evict the semantically important end-of-run events.
    emitEnvelope(
      "event",
      { event: { type: "audio_receipt", sequence, byteLength: pcm.byteLength, forwarded } },
      { record: false },
    );
    return { ok: true, sequence };
  }

  function finishInput(message) {
    requireActiveIdentity(message);
    if (audioFinished) return { ok: true, alreadyFinished: true };
    if (route.kind === "direct-live-audio" && typeof client.finishInput === "function") {
      client.finishInput();
    }
    finalizedAudioSha256 = audioSha256.digest("hex");
    audioFinished = true;
    emitEnvelope("event", {
      event: {
        type: "input_finished",
        audioChunks: nextAudioSequence,
        audioBytes,
        audioEnergy: audioEnergySnapshot(),
      },
    });
    return { ok: true, alreadyFinished: false };
  }

  function finalizeCascadePerception(timeoutMs = CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS) {
    if (perceptionFinalizePromise) return perceptionFinalizePromise;
    perceptionFinalizePromise = (async () => {
      if (route?.kind !== "transcript-cascade" || !perceptionClient) {
        return { required: route?.kind === "transcript-cascade", drained: false };
      }
      const boundedTimeoutMs = Math.min(
        CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS,
        Math.max(1, timeoutMs),
      );
      const finalized = await settleWithTimeout(
        perceptionClient.finalize({ timeoutMs: boundedTimeoutMs }),
        boundedTimeoutMs,
      );
      if (finalized.timedOut) {
        perceptionClient.abort();
        return { required: true, drained: false, timedOut: true };
      }
      if (finalized.error) {
        perceptionClient.abort();
        return {
          required: true,
          drained: false,
          timedOut: false,
          error: errorDetail(finalized.error, secrets).code,
        };
      }
      return { required: true, ...sanitize(finalized.value, secrets) };
    })();
    return perceptionFinalizePromise;
  }

  async function submitFinalTranscript(message) {
    requireActiveIdentity(message);
    if (route.kind !== "transcript-cascade") {
      throw new ProtocolError("transcript_not_supported", "This route accepts live audio directly");
    }
    if (!audioFinished) {
      throw new ProtocolError(
        "input_not_finished",
        "Finish audio before submitting final transcript",
      );
    }
    if ((!actionState && !generalMeetingExecutor) || sourceAudioStartedAtMs === null) {
      throw new ProtocolError(
        "source_audio_not_started",
        "Record source audio start before submitting the final transcript",
      );
    }
    const sequence = requireSequence(message.sequence);
    if (nextTranscriptSequence > 0) {
      throw new ProtocolError(
        "final_transcript_already_submitted",
        "This route accepts one cumulative final transcript",
      );
    }
    if (sequence !== nextTranscriptSequence) {
      throw new ProtocolError(
        "transcript_sequence_mismatch",
        `Expected transcript sequence ${nextTranscriptSequence}`,
      );
    }
    if (typeof message.text !== "string" || !message.text.trim()) {
      throw new ProtocolError("invalid_transcript", "Final transcript must contain text");
    }
    if (message.text.length > limits.maxTranscriptCharacters) {
      throw new ProtocolError("transcript_too_large", "Final transcript exceeds the size limit");
    }
    const startMs = requireFiniteTimestamp(message.startMs, "startMs");
    const endMs = requireFiniteTimestamp(message.endMs, "endMs");
    if (endMs < startMs) {
      throw new ProtocolError("invalid_transcript_timing", "Transcript end precedes its start");
    }
    if (startMs > decisionAnchorEndMs || endMs < decisionAnchorEndMs) {
      throw new ProtocolError(
        "transcript_misses_decision_anchor",
        "Cumulative transcript timing must cover the decision anchor",
      );
    }
    const perception = await finalizeCascadePerception();
    if (!perception.drained || perceptionFailure) {
      throw new ProtocolError(
        "perception_finalize_failed",
        "Cascade perception did not finalize before transcript submission",
      );
    }
    requireActiveIdentity(message);
    nextTranscriptSequence += 1;
    cascadeTranscriptSource = "external";
    const result = await client.submitFinalTranscript(message.text, {
      startMs,
      endMs,
      correlation: { runId, sessionId, transcriptSequence: sequence },
      correlationId: `${sessionId}:transcript:${sequence}`,
    });
    emitEnvelope("event", {
      event: {
        type: "transcript_submitted",
        sequence,
        startMs,
        endMs,
        source: cascadeTranscriptSource,
      },
    });
    return { ok: true, result: sanitize(result, secrets) };
  }

  async function drainToolCallChain(timeoutMs) {
    const started = performance.now();
    while (true) {
      const pending = [...toolCalls.values()].map((entry) => entry.promise);
      if (!pending.length) return { drained: true, timedOut: false, count: 0 };
      const remaining = Math.max(1, timeoutMs - Math.round(performance.now() - started));
      const settled = await settleWithTimeout(Promise.allSettled(pending), remaining);
      if (settled.timedOut) {
        return { drained: false, timedOut: true, count: pending.length };
      }
      if (toolCalls.size === pending.length) {
        return { drained: true, timedOut: false, count: pending.length };
      }
    }
  }

  function requestSafeLocalCompletion({ text, intent, relatedCallId = null, verifiedResult }) {
    if (safeLocalCompletionRequested) return true;
    try {
      const completion = requestCommunication({
        kind: "completion",
        text,
        intent,
        relatedCallId,
        verifiedResult,
      });
      safeLocalCompletionRequested = Boolean(completion);
      return safeLocalCompletionRequested;
    } catch (error) {
      emitError(error);
      return false;
    }
  }

  async function finalizeSafeLocalTask(timeoutMs) {
    if (taskKind !== TASK_KINDS.safeLocalTools) {
      return { required: false, ready: true, timedOut: false };
    }
    if (safeLocalWorkbookFailure) {
      return {
        required: true,
        ready: false,
        timedOut: false,
        reason: "latest_workbook_update_failed",
      };
    }
    // The application-only final save: one more revision of the workbook the
    // meeting wrote, reopened and verified, with no new data of its own.
    const finalizeArguments =
      typeof capabilitySession?.spreadsheetFinalizeArguments === "function"
        ? capabilitySession.spreadsheetFinalizeArguments(lastSafeLocalWorkbookFilename)
        : null;
    if (finalizeArguments) {
      const applicationInvocationId = capabilitySession.allocateApplicationInvocationId();
      const finalized = await settleWithTimeout(
        capabilitySession.invokeProviderTool({
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          arguments: finalizeArguments,
          applicationInvocationId,
          signal: capabilityAbortController.signal,
        }),
        Math.max(1, timeoutMs),
      );
      if (finalized.timedOut) {
        capabilityAbortController.abort();
        return { required: true, ready: false, timedOut: true, reason: "finalization_timeout" };
      }
      if (finalized.error) {
        const code =
          typeof finalized.error?.code === "string" && finalized.error.code
            ? finalized.error.code
            : "capability_finalization_failed";
        safeLocalWorkbookFailure = true;
        capabilityExecutions.push({
          phase: "application_finalization",
          providerCallId: null,
          applicationInvocationId,
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          completedAtMs: readNow(),
          ok: false,
          code,
          mutationApplied: false,
        });
        emitEnvelope("event", {
          event: {
            type: "tool_execution",
            source: "application_finalization",
            name: SAFE_LOCAL_WRITE_ROWS_TOOL,
            applicationInvocationId,
            mutationApplied: false,
            resultCode: code,
          },
        });
        try {
          requestCommunication({
            kind: "failure",
            text: "I couldn’t verify the saved workbook, so I’m not reporting it as complete.",
            intent: SAFE_LOCAL_WRITE_ROWS_TOOL,
          });
        } catch (communicationError) {
          emitError(communicationError);
        }
        return { required: true, ready: false, timedOut: false, reason: code };
      }

      const outcome = finalized.value;
      const verified =
        outcome?.ok === true &&
        outcome.capabilityId === SAFE_LOCAL_WRITE_ROWS_TOOL &&
        outcome.verification?.ok === true &&
        typeof outcome.value?.path === "string" &&
        outcome.value.finalized === true &&
        outcome.verification.path === outcome.value.path &&
        outcome.verification.sha256 === outcome.value.sha256 &&
        outcome.verification.digest === outcome.value.verificationDigest;
      if (!verified) {
        safeLocalWorkbookFailure = true;
        return {
          required: true,
          ready: false,
          timedOut: false,
          reason: "capability_receipt_invalid",
        };
      }
      capabilityExecutions.push({
        phase: "application_finalization",
        providerCallId: null,
        applicationInvocationId,
        name: SAFE_LOCAL_WRITE_ROWS_TOOL,
        capabilityId: outcome.capabilityId,
        completedAtMs: outcome.completedAtMs,
        ok: true,
        mutationApplied: true,
        verification: clone(outcome.verification),
        value: clone(outcome.value),
      });
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          source: "application_finalization",
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          applicationInvocationId,
          committedAtMs: outcome.completedAtMs,
          mutationApplied: true,
          resultCode: "capability_verified",
          verification: outcome.verification,
        },
      });
      safeLocalTerminalVerified = true;
      requestSafeLocalCompletion({
        text: safeLocalWorkbookCompletion(outcome.value, {
          rowCount: outcome.verification.rowCount,
          corrections: safeLocalWorkbookCorrections,
        }),
        intent: SAFE_LOCAL_WRITE_ROWS_TOOL,
        verifiedResult: {
          path: outcome.value.path,
          bytes: outcome.value.bytes,
          sha256: outcome.value.sha256,
          revision: outcome.value.revision,
          rowCount: outcome.verification.rowCount,
          verificationDigest: outcome.verification.digest,
        },
      });
      return { required: true, ready: safeLocalCompletionRequested, timedOut: false };
    }

    if (lastSafeLocalSearchOutcome?.verification?.ok === true) {
      safeLocalTerminalVerified = true;
      requestSafeLocalCompletion({
        text: safeLocalSearchCompletion(lastSafeLocalSearchOutcome),
        intent: SAFE_LOCAL_SEARCH_TOOL,
        verifiedResult: {
          matches: clone(lastSafeLocalSearchOutcome.value.matches),
          resultCount: lastSafeLocalSearchOutcome.verification.resultCount,
          digest: lastSafeLocalSearchOutcome.verification.digest,
        },
      });
      return { required: true, ready: safeLocalCompletionRequested, timedOut: false };
    }
    return {
      required: true,
      ready: false,
      timedOut: false,
      reason: "no_verified_capability_result",
    };
  }

  function generalMeetingCallsComplete() {
    return (
      taskKind === TASK_KINDS.generalMeetingCompanion &&
      generalMeetingExecutor?.snapshot()?.committedCalls?.length === allowedCalls.length
    );
  }

  function generalMeetingToolNamesComplete(expectedNames) {
    const remainingNames = [...expectedNames];
    const committedNames = (generalMeetingExecutor?.snapshot()?.committedCalls || []).map(
      (entry) => entry.name,
    );
    for (const name of committedNames) {
      const index = remainingNames.indexOf(name);
      if (index >= 0) remainingNames.splice(index, 1);
    }
    return remainingNames.length === 0;
  }

  function verifiedCommittedReceipts() {
    const committed = generalMeetingExecutor?.snapshot()?.committedCalls;
    if (!Array.isArray(committed)) return [];
    return committed.map((entry) => ({
      name: entry.name,
      receipt: clone(entry.receipt),
    }));
  }

  function safeLocalCommittedReceipts() {
    const receipts = capabilityExecutions
      .filter((entry) => entry?.ok === true && entry.providerCallId)
      .map((entry) => ({
        name: entry.name,
        receipt: {
          applicationInvocationId: entry.applicationInvocationId,
          ...(SAFE_LOCAL_WRITE_TOOLS.has(entry.name)
            ? {
                revision: entry.value?.revision ?? null,
                rowCount: entry.verification?.rowCount ?? null,
              }
            : { resultCount: entry.verification?.resultCount ?? null }),
        },
      }));
    const sheet = capabilitySession?.snapshot?.()?.spreadsheet?.workbooks?.[0];
    if (sheet && Array.isArray(sheet.rows)) {
      receipts.push({
        name: "current_workbook_rows",
        receipt: {
          filename: sheet.filename,
          sheet: sheet.sheetName,
          headers: clone(sheet.headers),
          rows: clone(sheet.rows),
        },
      });
    }
    return receipts;
  }

  // Safe-local GPT-Live sessions: the live front end may never delegate a line
  // that was spoken late or subtly, so after input ends the application runs
  // one fresh reasoning pass over the complete transcript with the same two
  // safe tools and the committed receipts. Missing lines are written through
  // the normal tool path; nothing already committed is repeated. Failure here
  // is recorded and never turns a verified partial workbook into a false
  // success, because finalization still requires reopened-file verification.
  async function reconcileSafeLocalEndOfInput(timeoutMs) {
    const startedAt = performance.now();
    const remaining = (reserveMs = 0) =>
      Math.max(1, timeoutMs - Math.round(performance.now() - startedAt) - reserveMs);
    const base = {
      required: true,
      attempted: false,
      ready: false,
      timedOut: false,
      model: route.reconciliationModel ?? null,
      reasoningEffort: route.reconciliationReasoningEffort ?? null,
      responseSteps: 0,
      toolResults: 0,
      nonFatal: true,
    };
    const failure = (code, extra = {}) => {
      emitError(new ProtocolError(code, "Safe-local end-of-input reconciliation did not complete"));
      return { ...base, ...extra, error: code };
    };
    if (
      typeof client?.waitForInputTranscriptQuiescence !== "function" ||
      typeof client?.waitForNativeDelegatedResponses !== "function" ||
      typeof client?.reconcileConcreteEndOfInput !== "function"
    ) {
      return failure("safe_local_reconciliation_unavailable");
    }
    const quiescenceTimeoutMs = Math.min(GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS, remaining());
    const quiescence = await settleWithTimeout(
      client.waitForInputTranscriptQuiescence({ timeoutMs: quiescenceTimeoutMs }),
      quiescenceTimeoutMs,
    );
    if (
      quiescence.timedOut ||
      quiescence.error ||
      quiescence.value?.drained === false ||
      quiescence.value?.quiet !== true
    ) {
      return failure("transcript_quiescence_incomplete", {
        timedOut: quiescence.timedOut === true,
        quiescence: quiescence.value ?? null,
      });
    }
    const nativeWait = await settleWithTimeout(
      client.waitForNativeDelegatedResponses({ timeoutMs: remaining() }),
      remaining(),
    );
    if (nativeWait.timedOut || nativeWait.error || nativeWait.value?.drained !== true) {
      return failure("native_delegated_response_incomplete", {
        timedOut: nativeWait.timedOut === true,
        quiescence: quiescence.value,
        nativeResponses: nativeWait.value ?? null,
      });
    }
    const concrete = await settleWithTimeout(
      client.reconcileConcreteEndOfInput({
        committedReceipts: safeLocalCommittedReceipts(),
        nativeResponseTimeoutMs: remaining(),
      }),
      remaining(Math.min(500, Math.floor(timeoutMs / 4))),
    );
    if (concrete.timedOut || concrete.error) {
      if (concrete.timedOut) providerAbortController.abort();
      const progress = concrete.timedOut
        ? { responseSteps: 0, toolResults: 0 }
        : reconciliationErrorProgress(concrete.error);
      const detail = concrete.timedOut
        ? { code: "safe_local_reconciliation_timeout" }
        : errorDetail(concrete.error, secrets, "safe_local_reconciliation_failed");
      return failure(detail.code, {
        attempted: true,
        timedOut: concrete.timedOut === true,
        quiescence: quiescence.value,
        nativeResponses: nativeWait.value,
        responseSteps: progress.responseSteps,
        toolResults: progress.toolResults,
      });
    }
    const toolDrain = await drainToolCallChain(remaining());
    return {
      ...base,
      attempted: true,
      ready: toolDrain.drained === true,
      timedOut: toolDrain.timedOut === true,
      quiescence: quiescence.value,
      nativeResponses: nativeWait.value,
      toolDrain,
      model: concrete.value?.model ?? route.reconciliationModel ?? null,
      reasoningEffort:
        concrete.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
      responseSteps: concrete.value?.responseSteps ?? null,
      toolResults: Array.isArray(concrete.value?.toolResults)
        ? concrete.value.toolResults.length
        : 0,
      committedReceipts: safeLocalCommittedReceipts().length,
    };
  }

  async function reconcileGptLiveEndOfInput(timeoutMs) {
    const startedAt = performance.now();
    const remaining = (reserveMs = 0) =>
      Math.max(1, timeoutMs - Math.round(performance.now() - startedAt) - reserveMs);
    if (taskKind !== TASK_KINDS.generalMeetingCompanion || route?.id !== "openai-live-delegated") {
      return { required: false, attempted: false };
    }
    if (typeof client?.waitForInputTranscriptQuiescence !== "function") {
      const error = new ProtocolError(
        "transcript_quiescence_unavailable",
        "GPT-Live cannot reconcile before its input transcript becomes quiet",
      );
      emitError(error);
      return { required: true, attempted: false, ready: false, error: error.code };
    }
    const quiescenceTimeoutMs = Math.min(GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS, remaining());
    const quiescence = await settleWithTimeout(
      client.waitForInputTranscriptQuiescence({ timeoutMs: quiescenceTimeoutMs }),
      quiescenceTimeoutMs,
    );
    if (
      quiescence.timedOut ||
      quiescence.error ||
      quiescence.value?.drained === false ||
      quiescence.value?.quiet !== true
    ) {
      const code =
        quiescence.timedOut || quiescence.value?.timedOut
          ? "transcript_quiescence_timeout"
          : quiescence.error
            ? errorDetail(quiescence.error, secrets).code
            : "transcript_quiescence_incomplete";
      emitError(
        new ProtocolError(
          code,
          "GPT-Live input transcript did not become quiet before reconciliation",
        ),
      );
      return {
        required: true,
        attempted: false,
        ready: false,
        timedOut: quiescence.timedOut || quiescence.value?.timedOut === true,
        error: code,
      };
    }
    if (typeof client?.waitForNativeDelegatedResponses !== "function") {
      const error = new ProtocolError(
        "native_delegated_response_drain_unavailable",
        "GPT-Live cannot reconcile before its delegated Responses work is terminal",
      );
      emitError(error);
      return {
        required: true,
        attempted: false,
        ready: false,
        timedOut: false,
        error: error.code,
        quiescence: quiescence.value,
      };
    }
    const nativeResponseTimeoutMs = remaining();
    const nativeResponseWait = await settleWithTimeout(
      client.waitForNativeDelegatedResponses({ timeoutMs: nativeResponseTimeoutMs }),
      nativeResponseTimeoutMs,
    );
    const nativeResponses = nativeResponseWait.value || {
      drained: false,
      timedOut: nativeResponseWait.timedOut === true,
    };
    if (
      nativeResponseWait.timedOut ||
      nativeResponseWait.error ||
      nativeResponses.drained !== true
    ) {
      const code =
        nativeResponseWait.timedOut || nativeResponses.timedOut
          ? "native_delegated_response_timeout"
          : nativeResponseWait.error
            ? errorDetail(nativeResponseWait.error, secrets, "native_delegated_response_failed")
                .code
            : "native_delegated_response_incomplete";
      emitError(
        new ProtocolError(
          code,
          "GPT-Live delegated Responses work did not reach a terminal event before reconciliation",
        ),
      );
      return {
        required: true,
        attempted: false,
        ready: false,
        timedOut: nativeResponseWait.timedOut || nativeResponses.timedOut === true,
        error: code,
        quiescence: quiescence.value,
        nativeResponses,
      };
    }
    const expectedNames = allowedCalls.map((call) => call.name);
    const concreteExpectedNames = expectedNames.filter((name) => name !== "create_meeting_summary");
    const summaryExpected = expectedNames.includes("create_meeting_summary");
    const skippedPhase = (reason) => ({
      attempted: false,
      skipped: true,
      reason,
      freshRequest: true,
      model: route.reconciliationModel ?? null,
      reasoningEffort: route.reconciliationReasoningEffort ?? null,
      responseSteps: 0,
      toolResults: 0,
    });
    const phases = {
      concrete: skippedPhase("not_needed"),
      summary: skippedPhase(summaryExpected ? "not_needed" : "summary_not_expected"),
    };
    const reconciliationWasRequired = !generalMeetingCallsComplete();
    const result = (overrides = {}) => ({
      required: reconciliationWasRequired,
      attempted: phases.concrete.attempted || phases.summary.attempted,
      ready: generalMeetingCallsComplete(),
      timedOut: phases.concrete.timedOut === true || phases.summary.timedOut === true,
      quiescence: quiescence.value,
      nativeResponses,
      phases,
      freshRequest: true,
      model: route.reconciliationModel ?? null,
      reasoningEffort: route.reconciliationReasoningEffort ?? null,
      responseSteps: (phases.concrete.responseSteps || 0) + (phases.summary.responseSteps || 0),
      toolResults: (phases.concrete.toolResults || 0) + (phases.summary.toolResults || 0),
      ...overrides,
    });
    if (generalMeetingCallsComplete()) {
      phases.concrete = skippedPhase("already_complete");
      phases.summary = skippedPhase("already_complete");
      return result({ required: false, attempted: false, ready: true, alreadyComplete: true });
    }

    if (!generalMeetingToolNamesComplete(concreteExpectedNames)) {
      if (typeof client?.reconcileConcreteEndOfInput !== "function") {
        const error = new ProtocolError(
          "concrete_reconciliation_unavailable",
          "GPT-Live concrete end-of-input reconciliation is unavailable",
        );
        emitError(error);
        phases.concrete = {
          ...skippedPhase(error.code),
          skipped: false,
          error: error.code,
        };
        phases.summary = skippedPhase("concrete_incomplete");
        return result({ ready: false, error: error.code });
      }
      const concrete = await settleWithTimeout(
        client.reconcileConcreteEndOfInput({
          committedReceipts: verifiedCommittedReceipts(),
          nativeResponseTimeoutMs: remaining(),
        }),
        remaining(Math.min(500, Math.floor(timeoutMs / 4))),
      );
      if (concrete.timedOut || concrete.error) {
        if (concrete.timedOut) providerAbortController.abort();
        const progress = concrete.timedOut
          ? { responseSteps: 0, toolResults: 0 }
          : reconciliationErrorProgress(concrete.error);
        const detail = concrete.timedOut
          ? {
              code: "concrete_reconciliation_timeout",
              message: "GPT-Live concrete reconciliation timed out",
            }
          : errorDetail(concrete.error, secrets, "concrete_reconciliation_failed");
        emitError(new ProtocolError(detail.code, detail.message));
        phases.concrete = {
          attempted: true,
          skipped: false,
          freshRequest: true,
          ready: false,
          timedOut: concrete.timedOut === true,
          error: detail.code,
          model: route.reconciliationModel ?? null,
          reasoningEffort: route.reconciliationReasoningEffort ?? null,
          responseSteps: progress.responseSteps,
          toolResults: progress.toolResults,
        };
        phases.summary = skippedPhase("concrete_failed");
        return result({ ready: false, error: detail.code });
      }
      const toolDrain = await drainToolCallChain(remaining());
      phases.concrete = {
        attempted: true,
        skipped: false,
        freshRequest: true,
        ready: generalMeetingToolNamesComplete(concreteExpectedNames) && toolDrain.drained,
        timedOut: toolDrain.timedOut,
        toolDrain,
        model: concrete.value?.model ?? route.reconciliationModel ?? null,
        reasoningEffort:
          concrete.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
        responseSteps: concrete.value?.responseSteps ?? null,
        toolResults: Array.isArray(concrete.value?.toolResults)
          ? concrete.value.toolResults.length
          : 0,
      };
      if (!phases.concrete.ready) {
        phases.summary = skippedPhase("concrete_incomplete");
        return result({ ready: false, error: "concrete_reconciliation_incomplete" });
      }
    } else {
      phases.concrete = skippedPhase(
        concreteExpectedNames.length ? "concrete_already_complete" : "no_concrete_expected",
      );
    }

    if (summaryExpected && !generalMeetingToolNamesComplete(["create_meeting_summary"])) {
      if (typeof client?.reconcileSummaryEndOfInput !== "function") {
        const error = new ProtocolError(
          "summary_reconciliation_unavailable",
          "GPT-Live summary reconciliation is unavailable",
        );
        emitError(error);
        phases.summary = { ...skippedPhase(error.code), skipped: false, error: error.code };
        return result({ ready: false, error: error.code });
      }
      const summary = await settleWithTimeout(
        client.reconcileSummaryEndOfInput({
          committedReceipts: verifiedCommittedReceipts(),
          nativeResponseTimeoutMs: remaining(),
        }),
        remaining(Math.min(500, Math.floor(timeoutMs / 4))),
      );
      if (summary.timedOut || summary.error) {
        if (summary.timedOut) providerAbortController.abort();
        const progress = summary.timedOut
          ? { responseSteps: 0, toolResults: 0 }
          : reconciliationErrorProgress(summary.error);
        const detail = summary.timedOut
          ? {
              code: "summary_reconciliation_timeout",
              message: "GPT-Live summary reconciliation timed out",
            }
          : errorDetail(summary.error, secrets, "summary_reconciliation_failed");
        emitError(new ProtocolError(detail.code, detail.message));
        phases.summary = {
          attempted: true,
          skipped: false,
          freshRequest: true,
          ready: false,
          timedOut: summary.timedOut === true,
          error: detail.code,
          model: route.reconciliationModel ?? null,
          reasoningEffort: route.reconciliationReasoningEffort ?? null,
          responseSteps: progress.responseSteps,
          toolResults: progress.toolResults,
        };
        return result({ ready: false, error: detail.code });
      }
      const toolDrain = await drainToolCallChain(remaining());
      phases.summary = {
        attempted: true,
        skipped: false,
        freshRequest: true,
        ready: generalMeetingToolNamesComplete(["create_meeting_summary"]) && toolDrain.drained,
        timedOut: toolDrain.timedOut,
        toolDrain,
        model: summary.value?.model ?? route.reconciliationModel ?? null,
        reasoningEffort:
          summary.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
        responseSteps: summary.value?.responseSteps ?? null,
        toolResults: Array.isArray(summary.value?.toolResults)
          ? summary.value.toolResults.length
          : 0,
      };
      if (!phases.summary.ready) {
        return result({ ready: false, error: "summary_reconciliation_incomplete" });
      }
    } else {
      phases.summary = skippedPhase(
        summaryExpected ? "summary_already_complete" : "summary_not_expected",
      );
    }
    return result({ required: true, ready: generalMeetingCallsComplete() });
  }

  function snapshot() {
    return clone({
      schemaVersion: 1,
      protocolVersion: PROTOCOL_VERSION,
      runId,
      sessionId,
      mode: sessionMode,
      fixtureId,
      taskKind,
      applicationContext,
      companionBinding:
        taskKind === TASK_KINDS.safeLocalTools && capabilitySession
          ? {
              schemaVersion: 1,
              grantProfileId: capabilitySession.grantProfileId,
              providerInstructionsSha256: createHash("sha256")
                .update(providerInstructions, "utf8")
                .digest("hex"),
              providerToolCatalogSha256,
            }
          : {
              ...GENERAL_MEETING_COMPANION_BINDING,
              providerInstructionsSha256: createHash("sha256")
                .update(providerInstructions, "utf8")
                .digest("hex"),
            },
      routeId: route?.id || null,
      meetingCode,
      meetingRecord: recorder ? recorder.summary() : null,
      status,
      startedAtMs,
      sourceAudioStartedAtMs,
      decisionReadyAtMs,
      decisionAnchorEndMs,
      inputSampleRate,
      input: {
        audioChunks: nextAudioSequence,
        audioBytes,
        pcmSha256: finalizedAudioSha256,
        audioFinished,
        audioEnergy: audioEnergySnapshot(),
        finalTranscripts: nextTranscriptSequence,
        finalTranscriptSource: cascadeTranscriptSource,
      },
      perception: perceptionClient?.snapshot?.() || null,
      action:
        taskKind === TASK_KINDS.generalMeetingCompanion
          ? generalMeetingExecutor?.snapshot() || null
          : actionState?.snapshot() || null,
      ...(taskKind === TASK_KINDS.safeLocalTools
        ? {
            capability: {
              runId: capabilityRunId,
              acknowledged: safeLocalAcknowledged,
              terminalVerified: safeLocalTerminalVerified,
              completionRequested: safeLocalCompletionRequested,
              writeAttempted: safeLocalWriteAttempted,
              latestWorkbookUpdateFailed: safeLocalWorkbookFailure,
              abortRequested: capabilityAbortController.signal.aborted,
              providerTools: [...safeProviderToolNames],
              decisionAnchors: {
                aggregateEndMs: decisionAnchorEndMs,
                progressive: safeLocalProgressiveAnchors.map((anchor) => ({ ...anchor })),
                admittedCallCounts: Object.fromEntries(safeLocalAdmittedCallCounts),
              },
              executions: capabilityExecutions.map((execution) => clone(execution)),
              session: capabilitySession?.snapshot?.() || null,
            },
          }
        : {}),
      events,
      communications,
      counters: {
        outboundEvents: outboundSequence,
        toolCalls: toolCalls.size,
        pendingCommunications: communicationWaiters.size,
        droppedEvents,
        droppedCommunications,
        providerEvents: { ...providerEventCounts },
        generatedAudioBytesDropped,
      },
    });
  }

  async function stop(message = null) {
    if (message) requireActiveIdentity(message, { allowClosed: true });
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      status = "stopping";
      const stopStartedAt = performance.now();
      const stopTimeoutLimitMs =
        taskKind === TASK_KINDS.safeLocalTools
          ? SAFE_LOCAL_STOP_TIMEOUT_MS
          : taskKind === TASK_KINDS.generalMeetingCompanion
            ? GENERAL_MEETING_STOP_TIMEOUT_MS
            : limits.stopTimeoutMs;
      const timeoutMs = Math.min(
        Number.isSafeInteger(message?.timeoutMs) && message.timeoutMs > 0
          ? message.timeoutMs
          : stopTimeoutLimitMs,
        stopTimeoutLimitMs,
      );
      if (!audioFinished) {
        try {
          if (route?.kind === "direct-live-audio" && typeof client?.finishInput === "function") {
            client.finishInput();
          }
          finalizedAudioSha256 = audioSha256.digest("hex");
          audioFinished = true;
        } catch (error) {
          emitError(new ProtocolError("finish_input_failed", errorDetail(error, secrets).message));
        }
      }
      let perception = { required: route?.kind === "transcript-cascade", drained: true };
      if (route?.kind === "transcript-cascade" && perceptionClient) {
        const perceptionTimeoutMs = Math.min(
          CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS,
          Math.max(1, timeoutMs - Math.round(performance.now() - stopStartedAt)),
        );
        perception = await finalizeCascadePerception(perceptionTimeoutMs);
      }
      if (
        route?.kind === "transcript-cascade" &&
        nextTranscriptSequence === 0 &&
        perception.drained === true &&
        !perceptionFailure
      ) {
        const transcript = String(perception.finalText || "").trim();
        const endMs = inputSampleRate ? Math.round((audioBytes * 1000) / (2 * inputSampleRate)) : 0;
        if (
          transcript &&
          sourceAudioStartedAtMs !== null &&
          endMs >= decisionAnchorEndMs &&
          typeof client?.submitFinalTranscript === "function"
        ) {
          nextTranscriptSequence += 1;
          cascadeTranscriptSource = "sidecar-perception";
          const reasoningTimeoutMs = Math.max(
            1,
            timeoutMs - Math.round(performance.now() - stopStartedAt),
          );
          const submitted = await settleWithTimeout(
            client.submitFinalTranscript(transcript, {
              startMs: 0,
              endMs,
              correlation: { runId, sessionId, transcriptSequence: 0 },
              correlationId: `${sessionId}:transcript:0`,
            }),
            reasoningTimeoutMs,
          );
          if (submitted.timedOut) {
            providerAbortController.abort();
            perception = { ...perception, reasoningTimedOut: true };
          } else if (submitted.error) {
            perception = {
              ...perception,
              reasoningError: errorDetail(submitted.error, secrets).code,
            };
          } else {
            emitEnvelope("event", {
              event: {
                type: "transcript_submitted",
                sequence: 0,
                startMs: 0,
                endMs,
                source: cascadeTranscriptSource,
              },
            });
          }
        }
      }
      let reconciliation = { required: false, attempted: false };
      if (
        taskKind === TASK_KINDS.generalMeetingCompanion &&
        route?.id === "openai-live-delegated" &&
        audioFinished &&
        sourceAudioStartedAtMs !== null
      ) {
        reconciliation = await reconcileGptLiveEndOfInput(
          Math.max(1, timeoutMs - Math.round(performance.now() - stopStartedAt)),
        );
      } else if (
        taskKind === TASK_KINDS.safeLocalTools &&
        route?.id === "openai-live-delegated" &&
        audioFinished &&
        sourceAudioStartedAtMs !== null
      ) {
        reconciliation = await reconcileSafeLocalEndOfInput(
          Math.max(1, timeoutMs - Math.round(performance.now() - stopStartedAt)),
        );
      }
      let outcome = { ready: true, timedOut: false, required: false };
      if (
        reconciliation.required === true &&
        reconciliation.ready !== true &&
        reconciliation.nonFatal !== true
      ) {
        outcome = {
          ready: false,
          timedOut: reconciliation.timedOut === true,
          required: true,
          reason: reconciliation.error || "end_of_input_reconciliation_incomplete",
        };
      } else if (
        taskKind !== TASK_KINDS.safeLocalTools &&
        audioFinished &&
        sourceAudioStartedAtMs !== null &&
        (route?.kind === "direct-live-audio" || nextTranscriptSequence > 0)
      ) {
        outcome = {
          ...(await waitForExpectedOutcome(
            Math.max(1, timeoutMs - Math.round(performance.now() - stopStartedAt) - 500),
          )),
          required: true,
        };
      } else if (route?.kind === "transcript-cascade") {
        outcome = {
          ready: false,
          timedOut: false,
          required: true,
          reason: perceptionFailure ? "perception_failed" : "final_transcript_unavailable",
        };
      }
      const providerRemainingMs = Math.max(
        1,
        timeoutMs - Math.round(performance.now() - stopStartedAt),
      );
      const providerTimeoutMs =
        taskKind === TASK_KINDS.safeLocalTools
          ? Math.max(1, providerRemainingMs - Math.min(5_000, Math.floor(timeoutMs / 2)))
          : Math.max(250, providerRemainingMs);
      let provider = { drained: true, timedOut: false };
      try {
        if (typeof client?.stop === "function") {
          provider = await client.stop({ timeoutMs: providerTimeoutMs });
        }
      } catch (error) {
        provider = { drained: false, timedOut: false, error: errorDetail(error, secrets).code };
      }
      let capabilityDrain = { required: false, drained: true, timedOut: false, count: 0 };
      let capabilityFinalization = { required: false, ready: true, timedOut: false };
      if (taskKind === TASK_KINDS.safeLocalTools) {
        const callDrainTimeoutMs = Math.max(
          1,
          timeoutMs - Math.round(performance.now() - stopStartedAt),
        );
        capabilityDrain = {
          required: true,
          ...(await drainToolCallChain(callDrainTimeoutMs)),
        };
        const finalizationTimeoutMs = Math.max(
          1,
          timeoutMs - Math.round(performance.now() - stopStartedAt),
        );
        capabilityFinalization =
          provider.drained !== false && !provider.timedOut && capabilityDrain.drained
            ? await finalizeSafeLocalTask(finalizationTimeoutMs)
            : {
                required: true,
                ready: false,
                timedOut: provider.timedOut || capabilityDrain.timedOut,
                reason: provider.timedOut ? "provider_not_drained" : "capability_calls_not_drained",
              };
        if (capabilityFinalization.ready) {
          outcome = {
            ...(await waitForExpectedOutcome(
              Math.max(1, timeoutMs - Math.round(performance.now() - stopStartedAt)),
            )),
            required: true,
          };
        } else {
          outcome = {
            ready: false,
            timedOut: capabilityFinalization.timedOut === true,
            required: true,
            reason: capabilityFinalization.reason || "capability_finalization_incomplete",
          };
        }
      }
      if (remarkBuffer.trim()) flushRemark();
      clearTimeout(remarkTimer);
      remarkTimer = null;
      const pendingDeliveries = [...communicationWaiters.values()]
        .filter((waiter) => waiter.record.optional !== true)
        .map((waiter) => waiter.delivery);
      const communicationTimeoutMs = Math.max(
        1,
        timeoutMs - Math.round(performance.now() - stopStartedAt),
      );
      const communicationsDrained = await waitForAll(pendingDeliveries, communicationTimeoutMs);
      if (!communicationsDrained.drained) cancelPendingCommunications("session_stop_timeout");
      cancelPendingCommunications("session_stopped_before_delivery");
      if (provider.timedOut && typeof client?.abort === "function") client.abort();
      if (provider.timedOut) providerAbortController.abort();
      if (taskKind === TASK_KINDS.safeLocalTools && !capabilityAbortController.signal.aborted) {
        capabilityAbortController.abort();
      }
      if (taskKind === TASK_KINDS.generalMeetingCompanion) {
        generalMeetingExecutor?.stop();
      }
      status = "closed";
      const finalSnapshot = snapshot();
      recorder?.finalize({
        snapshot: finalSnapshot,
        reason: "stopped",
        drain: {
          outcome,
          perception,
          reconciliation,
          provider: sanitize(provider, secrets),
          communications: communicationsDrained,
        },
      });
      emitEnvelope(
        "complete",
        {
          reason: "stopped",
          drain: {
            outcome,
            perception,
            reconciliation,
            provider: sanitize(provider, secrets),
            communications: communicationsDrained,
            ...(taskKind === TASK_KINDS.safeLocalTools
              ? {
                  capabilities: {
                    calls: capabilityDrain,
                    finalization: capabilityFinalization,
                  },
                }
              : {}),
          },
          snapshot: finalSnapshot,
        },
        { record: false },
      );
      terminalCompleteEmitted = true;
      return { provider, communications: communicationsDrained, snapshot: finalSnapshot };
    })();
    return stopPromise;
  }

  function abort({ sendComplete = true, reason = "aborted" } = {}) {
    if (abortPromise) return abortPromise;
    if (["aborted", "closed"].includes(status)) return snapshot();
    status = "aborted";
    cancelPendingCommunications(reason);
    cancelOutcomeWaiters();
    providerAbortController.abort();
    capabilityAbortController.abort();
    perceptionClient?.abort?.();
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      generalMeetingExecutor?.stop();
    }
    if (typeof client?.abort === "function") client.abort();
    else if (typeof client?.stop === "function") void client.stop({ timeoutMs: 0 });

    if (taskKind === TASK_KINDS.safeLocalTools) {
      abortPromise = (async () => {
        const capabilityDrain = await drainToolCallChain(limits.stopTimeoutMs);
        cancelPendingCommunications(reason);
        const finalSnapshot = snapshot();
        recorder?.finalize({ snapshot: finalSnapshot, reason: "aborted", drain: { reason } });
        if (sendComplete && runId && sessionId) {
          emitEnvelope(
            "complete",
            {
              reason: "aborted",
              drain: {
                perception: { drained: false },
                provider: { drained: false },
                communications: { drained: communicationWaiters.size === 0 },
                capabilities: {
                  calls: { required: true, ...capabilityDrain },
                  finalization: {
                    required: true,
                    ready: false,
                    timedOut: false,
                    reason: "aborted",
                  },
                },
              },
              snapshot: finalSnapshot,
            },
            { record: false },
          );
          terminalCompleteEmitted = true;
        }
        return finalSnapshot;
      })();
      return abortPromise;
    }

    const finalSnapshot = snapshot();
    recorder?.finalize({ snapshot: finalSnapshot, reason: "aborted", drain: { reason } });
    if (sendComplete && runId && sessionId) {
      emitEnvelope(
        "complete",
        {
          reason: "aborted",
          drain: {
            perception: { drained: false },
            provider: { drained: false },
            communications: { drained: false },
          },
          snapshot: finalSnapshot,
        },
        { record: false },
      );
    }
    return finalSnapshot;
  }

  async function handleMessage(message) {
    try {
      const common = validateCommonEnvelope(message);
      if (common.type !== "audio" && common.type !== "captions") recorder?.appendInbound(message);
      let result;
      if (common.type === "start") result = await start(message);
      else if (common.type === "audio") result = appendAudio(message);
      else if (common.type === "source_started") result = sourceStarted(message);
      else if (common.type === "finish_input") result = finishInput(message);
      else if (common.type === "final_transcript") result = await submitFinalTranscript(message);
      else if (common.type === "communication_delivered") result = settleCommunication(message);
      else if (common.type === "captions") {
        // Meet caption lines (who said what) relayed by the extension for the
        // meeting record; the model never sees them, so they are never a prompt.
        // Accepted for the whole recorded session, including while the session
        // is still starting: the first batch after Start used to be refused as
        // "not active" and lost (review R3).
        requireActiveIdentity(message, { allowClosed: true });
        let lines;
        try {
          lines = normalizeCaptionLines(message.lines);
        } catch (error) {
          throw new ProtocolError(String(error?.message || "captions_invalid"), "Invalid captions");
        }
        result = { ok: true, accepted: recorder ? recorder.appendCaptions(lines) : 0 };
      } else if (common.type === "snapshot") {
        requireActiveIdentity(message, { allowClosed: true });
        const value = snapshot();
        emitEnvelope(
          "event",
          { event: { type: "evidence_snapshot", snapshot: value } },
          { record: false },
        );
        result = value;
      } else if (common.type === "stop") result = await stop(message);
      else if (common.type === "abort") {
        requireActiveIdentity(message, { allowClosed: true });
        result = await abort();
      } else {
        throw new ProtocolError("unknown_message_type", "Unknown protocol message type");
      }
      return { ok: true, result };
    } catch (error) {
      const startFailure = message?.type === "start";
      const detail = errorDetail(error, secrets);
      detail.fatal ||= startFailure;
      emitError(error, { fatal: detail.fatal });
      if (detail.fatal && status !== "new") {
        void abort({ sendComplete: false, reason: detail.code });
      }
      return { ok: false, error: detail };
    }
  }

  async function handleRawMessage(raw) {
    try {
      return await handleMessage(parseProtocolMessage(raw, limits.maxMessageBytes));
    } catch (error) {
      emitError(error);
      return { ok: false, error: errorDetail(error, secrets) };
    }
  }

  return Object.freeze({
    handleMessage,
    handleRawMessage,
    snapshot,
    stop,
    abort,
    get status() {
      return status;
    },
  });
}
