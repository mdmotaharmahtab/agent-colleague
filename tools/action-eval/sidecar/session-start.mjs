// What a session is and how its start message is checked: the kinds of work a
// session can do, fixture versus live mode, the meeting facts the extension
// sends (date, participants, John's alias), the model instructions built from
// them, and the timing anchors a fixture uses to decide when John may act.

import { ACTION_ROUTE_SPECS } from "../direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_PROMPT,
  MEETING_COLLEAGUE_PROMPT,
  composeMeetingCompanionInstructions,
} from "../general-meeting-companion.mjs";

import { ProtocolError, isPlainObject, requireFiniteTimestamp, requireId } from "./protocol.mjs";
import { MEETING_CODE_RE } from "./meeting-record.mjs";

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

// Tool-neutral note about the application layer. It says how results should be
// trusted, never when to act or which tool to pick.
const SAFE_LOCAL_TOOL_APPENDIX = `About your tools: they are real and act on real files. Every tool result you get back is the application's verified receipt; an error means the change did not happen. Your short chat replies are posted for you as you make them; the application adds its own one-line confirmation after each verified save, so you do not need to repeat it.`;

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

export function buildSafeLocalCompanionInstructions(value) {
  const basePrompt = `${MEETING_COLLEAGUE_PROMPT}\n\n${SAFE_LOCAL_TOOL_APPENDIX}`;
  const context = normalizeApplicationContext(value);
  if (!context) return basePrompt;
  return composeMeetingCompanionInstructions(basePrompt, context);
}

export function requireKnownTaskKind(taskKind) {
  if (!Object.values(TASK_KINDS).includes(taskKind)) {
    throw new ProtocolError("unknown_task_kind", "Unknown action task kind", { fatal: true });
  }
}

export function lookupRoute(routeId) {
  const route = ACTION_ROUTE_SPECS[routeId];
  if (!route) throw new ProtocolError("unknown_route", "Unknown action route", { fatal: true });
  return route;
}

export function requireKnownMode(sessionMode) {
  if (!Object.values(SESSION_MODES).includes(sessionMode)) {
    throw new ProtocolError("invalid_mode", "mode must be fixture or live");
  }
}

// A live session has no recording to compare against, so it carries none of
// the fixture's expectations.
export function requireLiveStartShape(message, { live, taskKind }) {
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
}

/**
 * Read the decision anchors: the point in the recording after which John may
 * act (`anchorEndMs`), and for safe-local fixtures one anchor per expected call
 * of each tool (`progressiveAnchors`). A live session uses a zero anchor, which
 * makes every call eligible from the moment audio starts.
 */
export function readDecisionAnchors(message, { live, taskKind }) {
  if (!live && !isPlainObject(message.decisionAnchor)) {
    throw new ProtocolError("invalid_decision_anchor", "decisionAnchor is required");
  }
  const anchorEndMs = live
    ? 0
    : requireFiniteTimestamp(message.decisionAnchor.endMs, "decisionAnchor.endMs");
  const progressiveAnchors =
    !live && taskKind === TASK_KINDS.safeLocalTools
      ? normalizeProgressiveDecisionAnchors(message.decisionAnchor.progressive, anchorEndMs)
      : [];
  return { anchorEndMs, progressiveAnchors };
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

// A fixture lists the calls it expects. Safe-local fixtures may omit the list.
export function requireAllowedCallsShape(message, { live, taskKind }) {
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
    throw new ProtocolError("invalid_allowed_calls", "allowedCalls must be an array when present");
  }
}

// The Meet code (abc-defg-hij) names the meeting record; it is optional.
export function optionalMeetingCode(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !MEETING_CODE_RE.test(value)) {
    throw new ProtocolError("invalid_meeting_code", "meetingCode must look like abc-defg-hij");
  }
  return value;
}
