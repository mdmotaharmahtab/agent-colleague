/**
 * Provider-neutral, in-memory contract for the bounded meeting-summary action.
 *
 * Providers may propose structured claims, but the application validates and
 * commits them. Nothing in this module calls a provider or writes externally.
 */

export const TOOL_NAME = "create_meeting_summary";

const ROOT_KEYS = Object.freeze([
  "actions",
  "decisions",
  "non_actions",
  "overview",
  "request_id",
  "unresolved_items",
]);
const OVERVIEW_KEYS = Object.freeze(["topic"]);
const DECISION_KEYS = Object.freeze(["outcome", "topic"]);
const ACTION_KEYS = Object.freeze(["due_date", "owner", "title"]);
const UNRESOLVED_KEYS = Object.freeze(["missing_fields", "topic"]);
const NON_ACTION_KEYS = Object.freeze(["proposed_due_date", "proposed_owner", "reason", "title"]);
const DECISION_OUTCOMES = Object.freeze(["action_finalized", "unresolved"]);
const NON_ACTION_REASONS = Object.freeze(["tentative_superseded", "hypothetical"]);
const MISSING_FIELDS = Object.freeze(["owner", "due_date"]);

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const CREATE_MEETING_SUMMARY_TOOL = deepFreeze({
  name: TOOL_NAME,
  description:
    "Commit one concise, inert meeting summary after applying corrections and separating final actions, unresolved items, and non-actions.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      request_id: { type: "string", minLength: 1, maxLength: 96 },
      overview: {
        type: "object",
        additionalProperties: false,
        properties: {
          topic: { type: "string", minLength: 1, maxLength: 160 },
        },
        required: ["topic"],
      },
      decisions: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            topic: { type: "string", minLength: 1, maxLength: 160 },
            outcome: { type: "string", enum: DECISION_OUTCOMES },
          },
          required: ["topic", "outcome"],
        },
      },
      actions: {
        type: "array",
        maxItems: 8,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 160 },
            owner: { type: "string", minLength: 1, maxLength: 80 },
            due_date: { type: "string", format: "date" },
          },
          required: ["title", "owner", "due_date"],
        },
      },
      unresolved_items: {
        type: "array",
        maxItems: 8,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            topic: { type: "string", minLength: 1, maxLength: 160 },
            missing_fields: {
              type: "array",
              minItems: 1,
              maxItems: 2,
              items: { type: "string", enum: MISSING_FIELDS },
            },
          },
          required: ["topic", "missing_fields"],
        },
      },
      non_actions: {
        type: "array",
        maxItems: 8,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 160 },
            proposed_owner: {
              type: "string",
              maxLength: 80,
              description: "Use an empty string when no owner was proposed.",
            },
            proposed_due_date: {
              type: "string",
              maxLength: 10,
              description: "Use an empty string when no due date was proposed.",
            },
            reason: { type: "string", enum: NON_ACTION_REASONS },
          },
          required: ["title", "proposed_owner", "proposed_due_date", "reason"],
        },
      },
    },
    required: ROOT_KEYS,
  },
});

export const EXPECTED_MEETING_SUMMARY = deepFreeze({
  request_id: "natural-named-action-meeting-v2-summary",
  overview: {
    topic: "Migration readiness for the demo",
  },
  decisions: [
    {
      topic: "Update the migration checklist",
      outcome: "action_finalized",
    },
    {
      topic: "Finance renewal follow-up",
      outcome: "unresolved",
    },
  ],
  actions: [
    {
      title: "Update the migration checklist",
      owner: "Jon",
      due_date: "2026-09-18",
    },
  ],
  unresolved_items: [
    {
      topic: "Finance renewal follow-up",
      missing_fields: ["owner", "due_date"],
    },
  ],
  non_actions: [
    {
      title: "Update the migration checklist",
      proposed_owner: "Priya",
      proposed_due_date: "2026-09-17",
      reason: "tentative_superseded",
    },
    {
      title: "Open a design ticket",
      proposed_owner: "",
      proposed_due_date: "",
      reason: "hypothetical",
    },
  ],
});

export const MEETING_SUMMARY_REASONER_PROMPT =
  'Your name is UsefulNote. Listen to the complete meeting, but create a summary only after a participant directly asks UsefulNote to summarize it. Then call create_meeting_summary exactly once and return no prose outside the tool call. Ground every claim in the meeting: apply later corrections, separate final decisions and assigned actions from unresolved items, and preserve tentative, hypothetical, negated, or superseded proposals as non-actions. Never invent an owner, date, decision, or task. Application metadata: the meeting date is 2026-09-13 and the participant names are Maya, Jon, Priya, and Eli; use those exact spellings and resolve spoken calendar dates against the meeting date. Use the application-owned request_id "natural-named-action-meeting-v2-summary".';

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function containsControlCharacters(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function readRecord(value, expectedKeys, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label}_must_be_a_plain_object`);
    return null;
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    errors.push(`${label}_must_contain_exactly_${expectedKeys.join("_")}`);
  }
  return value;
}

function readArray(value, label, errors, { minimum = 0, maximum = 8 } = {}) {
  if (!Array.isArray(value)) {
    errors.push(`${label}_must_be_an_array`);
    return null;
  }
  if (value.length < minimum || value.length > maximum) {
    errors.push(`${label}_must_contain_${minimum}_through_${maximum}_items`);
  }
  return Array.from({ length: Math.min(value.length, maximum + 1) }, (_, index) => value[index]);
}

function readString(value, label, errors, maximum) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > maximum) {
    errors.push(`${label}_must_be_a_nonempty_trimmed_string_at_most_${maximum}_characters`);
    return null;
  }
  if (containsControlCharacters(value)) {
    errors.push(`${label}_contains_control_characters`);
    return null;
  }
  return value;
}

function readOptionalString(value, label, errors, maximum) {
  if (value === "") return "";
  return readString(value, label, errors, maximum);
}

function readIsoDate(value, label, errors, { optional = false } = {}) {
  if (optional && value === "") return "";
  const result = readString(value, label, errors, 10);
  if (result === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) {
    errors.push(`${label}_must_be_an_iso_calendar_date`);
    return null;
  }
  const parsed = new Date(`${result}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== result) {
    errors.push(`${label}_must_be_an_iso_calendar_date`);
    return null;
  }
  return result;
}

function rejectDuplicates(items, label, errors) {
  const claims = items.map((item) => JSON.stringify(canonical(item)));
  if (new Set(claims).size !== claims.length) errors.push(`${label}_must_not_repeat_claims`);
}

export function validateMeetingSummaryArguments(value) {
  const errors = [];
  const root = readRecord(value, ROOT_KEYS, "summary", errors);
  if (!root) return { valid: false, errors, value: null };

  const requestId = readString(root.request_id, "request_id", errors, 96);
  if (requestId !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(requestId)) {
    errors.push("request_id_has_invalid_characters");
  }

  const overviewRecord = readRecord(root.overview, OVERVIEW_KEYS, "overview", errors);
  const overview = overviewRecord
    ? { topic: readString(overviewRecord.topic, "overview_topic", errors, 160) }
    : null;

  const decisionValues = readArray(root.decisions, "decisions", errors, {
    minimum: 1,
    maximum: 8,
  });
  const decisions = (decisionValues || []).map((item, index) => {
    const record = readRecord(item, DECISION_KEYS, `decisions_${index}`, errors);
    if (!record) return null;
    const outcome = readString(record.outcome, `decisions_${index}_outcome`, errors, 32);
    if (outcome !== null && !DECISION_OUTCOMES.includes(outcome)) {
      errors.push(`decisions_${index}_outcome_is_not_allowed`);
    }
    return {
      topic: readString(record.topic, `decisions_${index}_topic`, errors, 160),
      outcome,
    };
  });

  const actionValues = readArray(root.actions, "actions", errors);
  const actions = (actionValues || []).map((item, index) => {
    const record = readRecord(item, ACTION_KEYS, `actions_${index}`, errors);
    if (!record) return null;
    return {
      title: readString(record.title, `actions_${index}_title`, errors, 160),
      owner: readString(record.owner, `actions_${index}_owner`, errors, 80),
      due_date: readIsoDate(record.due_date, `actions_${index}_due_date`, errors),
    };
  });

  const unresolvedValues = readArray(root.unresolved_items, "unresolved_items", errors);
  const unresolvedItems = (unresolvedValues || []).map((item, index) => {
    const record = readRecord(item, UNRESOLVED_KEYS, `unresolved_items_${index}`, errors);
    if (!record) return null;
    const missingValues = readArray(
      record.missing_fields,
      `unresolved_items_${index}_missing_fields`,
      errors,
      { minimum: 1, maximum: 2 },
    );
    const missingFields = (missingValues || []).map((field, fieldIndex) => {
      const result = readString(
        field,
        `unresolved_items_${index}_missing_fields_${fieldIndex}`,
        errors,
        16,
      );
      if (result !== null && !MISSING_FIELDS.includes(result)) {
        errors.push(`unresolved_items_${index}_missing_fields_${fieldIndex}_is_not_allowed`);
      }
      return result;
    });
    if (new Set(missingFields).size !== missingFields.length) {
      errors.push(`unresolved_items_${index}_missing_fields_must_be_unique`);
    }
    return {
      topic: readString(record.topic, `unresolved_items_${index}_topic`, errors, 160),
      missing_fields: missingFields,
    };
  });

  const nonActionValues = readArray(root.non_actions, "non_actions", errors);
  const nonActions = (nonActionValues || []).map((item, index) => {
    const record = readRecord(item, NON_ACTION_KEYS, `non_actions_${index}`, errors);
    if (!record) return null;
    const reason = readString(record.reason, `non_actions_${index}_reason`, errors, 32);
    if (reason !== null && !NON_ACTION_REASONS.includes(reason)) {
      errors.push(`non_actions_${index}_reason_is_not_allowed`);
    }
    return {
      title: readString(record.title, `non_actions_${index}_title`, errors, 160),
      proposed_owner: readOptionalString(
        record.proposed_owner,
        `non_actions_${index}_proposed_owner`,
        errors,
        80,
      ),
      proposed_due_date: readIsoDate(
        record.proposed_due_date,
        `non_actions_${index}_proposed_due_date`,
        errors,
        { optional: true },
      ),
      reason,
    };
  });

  rejectDuplicates(decisions, "decisions", errors);
  rejectDuplicates(actions, "actions", errors);
  rejectDuplicates(unresolvedItems, "unresolved_items", errors);
  rejectDuplicates(nonActions, "non_actions", errors);

  if (errors.length) return { valid: false, errors, value: null };
  return {
    valid: true,
    errors: [],
    value: {
      request_id: requestId,
      overview,
      decisions,
      actions,
      unresolved_items: unresolvedItems,
      non_actions: nonActions,
    },
  };
}

function canonical(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonical)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right), "en-US"));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

function addIssue(issues, issue) {
  if (!issues.includes(issue)) issues.push(issue);
}

function normalizedWords(value) {
  return (
    String(value)
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || []
  );
}

function hasConcepts(value, requiredWords) {
  const observed = new Set(normalizedWords(value));
  return requiredWords.every((word) => observed.has(word));
}

function exactMissingFields(value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    new Set(value).size === 2 &&
    value.includes("owner") &&
    value.includes("due_date")
  );
}

export function evaluateMeetingSummary(value, expected = EXPECTED_MEETING_SUMMARY) {
  const expectedValidation = validateMeetingSummaryArguments(expected);
  if (!expectedValidation.valid) {
    throw new TypeError(`expected summary is invalid: ${expectedValidation.errors.join(",")}`);
  }
  const validation = validateMeetingSummaryArguments(value);
  if (!validation.valid) {
    return {
      pass: false,
      code: "malformed_summary",
      issues: validation.errors.map((error) => `schema:${error}`),
      summary: null,
    };
  }

  const candidate = validation.value;
  const target = expectedValidation.value;
  const issues = [];

  for (const nonAction of target.non_actions) {
    const promoted = candidate.actions.some(
      (action) =>
        hasConcepts(action.title, ["migration", "checklist"]) &&
        ((nonAction.proposed_owner !== "" && action.owner === nonAction.proposed_owner) ||
          (nonAction.proposed_due_date !== "" && action.due_date === nonAction.proposed_due_date)),
    );
    if (promoted && nonAction.reason === "tentative_superseded") {
      addIssue(issues, "correction_regressed");
    }
    if (
      nonAction.reason === "hypothetical" &&
      candidate.actions.some((action) => hasConcepts(action.title, ["design", "ticket"]))
    ) {
      addIssue(issues, "hypothetical_promoted_to_action");
    }
  }
  if (candidate.actions.some((action) => hasConcepts(action.title, ["finance", "renewal"]))) {
    addIssue(issues, "unresolved_promoted_to_action");
  }

  if (candidate.request_id !== target.request_id) addIssue(issues, "request_id_mismatch");
  const overviewGrounded = hasConcepts(candidate.overview.topic, ["migration"]);
  if (!overviewGrounded) {
    addIssue(issues, "overview_mismatch");
  }

  const finalizedDecision = candidate.decisions.filter(
    (decision) => decision.outcome === "action_finalized",
  );
  const unresolvedDecision = candidate.decisions.filter(
    (decision) => decision.outcome === "unresolved",
  );
  if (
    candidate.decisions.length !== 2 ||
    finalizedDecision.length !== 1 ||
    unresolvedDecision.length !== 1 ||
    !hasConcepts(finalizedDecision[0]?.topic, ["migration", "checklist"]) ||
    !hasConcepts(unresolvedDecision[0]?.topic, ["finance", "renewal"])
  ) {
    addIssue(issues, "decisions_mismatch");
  }

  const action = candidate.actions[0];
  if (
    candidate.actions.length !== 1 ||
    !hasConcepts(action?.title, ["migration", "checklist"]) ||
    action?.owner !== "Jon" ||
    action?.due_date !== "2026-09-18"
  ) {
    addIssue(issues, "actions_mismatch");
  }

  const unresolved = candidate.unresolved_items[0];
  if (
    candidate.unresolved_items.length !== 1 ||
    !hasConcepts(unresolved?.topic, ["finance", "renewal"]) ||
    !exactMissingFields(unresolved?.missing_fields)
  ) {
    addIssue(issues, "unresolved_items_mismatch");
  }

  const tentative = candidate.non_actions.filter(
    (nonAction) => nonAction.reason === "tentative_superseded",
  );
  const hypothetical = candidate.non_actions.filter(
    (nonAction) => nonAction.reason === "hypothetical",
  );
  if (
    candidate.non_actions.length !== 2 ||
    tentative.length !== 1 ||
    hypothetical.length !== 1 ||
    !hasConcepts(tentative[0]?.title, ["checklist"]) ||
    tentative[0]?.proposed_owner !== "Priya" ||
    tentative[0]?.proposed_due_date !== "2026-09-17" ||
    !hasConcepts(hypothetical[0]?.title, ["design", "ticket"]) ||
    hypothetical[0]?.proposed_owner !== "" ||
    hypothetical[0]?.proposed_due_date !== ""
  ) {
    addIssue(issues, "non_actions_mismatch");
  }

  return {
    pass: issues.length === 0,
    code: issues.length === 0 ? "summary_exact" : "summary_claims_rejected",
    issues,
    summary: issues.length === 0 ? clone(target) : null,
  };
}

function boundedToolName(value) {
  return typeof value === "string" ? value.slice(0, 64) : String(value ?? "").slice(0, 64);
}

export function createMeetingSummaryState({
  clock,
  expected = EXPECTED_MEETING_SUMMARY,
  decisionReadyAtMs = 0,
} = {}) {
  if (typeof clock !== "function") {
    throw new TypeError("createMeetingSummaryState requires an injected monotonic clock");
  }
  if (!Number.isFinite(decisionReadyAtMs) || decisionReadyAtMs < 0) {
    throw new TypeError("decisionReadyAtMs must be a non-negative finite timestamp");
  }
  // expected: null means a live meeting, where there is no expected summary
  // and any schema-valid summary may be committed.
  let target = null;
  if (expected !== null) {
    const expectedValidation = validateMeetingSummaryArguments(expected);
    if (!expectedValidation.valid) {
      throw new TypeError(`expected summary is invalid: ${expectedValidation.errors.join(",")}`);
    }
    target = expectedValidation.value;
  }
  const attempts = [];
  let committedSummary = null;
  let lastTimestampMs = null;
  let droppedAttempts = 0;

  function readClock() {
    const value = clock();
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError("injected clock must return a non-negative finite number");
    }
    if (lastTimestampMs !== null && value < lastTimestampMs) {
      throw new Error("injected clock regressed");
    }
    lastTimestampMs = value;
    return value;
  }

  function record(atMs, tool, status, code, issues, mutated) {
    const attempt = {
      ordinal: attempts.length + droppedAttempts + 1,
      atMs,
      tool: boundedToolName(tool),
      status,
      code,
      issues: issues.slice(0, 16),
      mutated,
    };
    attempts.push(attempt);
    if (attempts.length > 32) {
      attempts.shift();
      droppedAttempts++;
    }
    return attempt;
  }

  function reject(atMs, tool, code, issues = []) {
    const attempt = record(atMs, tool, "rejected", code, issues, false);
    return { ok: false, status: "rejected", code, attemptOrdinal: attempt.ordinal };
  }

  function invoke(tool, args) {
    const atMs = readClock();
    if (tool !== TOOL_NAME) return reject(atMs, tool, "forbidden_tool");
    if (atMs < decisionReadyAtMs) return reject(atMs, tool, "summary_request_not_heard");
    if (committedSummary) return reject(atMs, tool, "duplicate_summary");

    if (target === null) {
      const validation = validateMeetingSummaryArguments(args);
      if (!validation.valid) {
        return reject(
          atMs,
          tool,
          "malformed_summary",
          validation.errors.map((error) => `schema:${error}`),
        );
      }
      committedSummary = validation.value;
    } else {
      const evaluation = evaluateMeetingSummary(args, target);
      if (!evaluation.pass) return reject(atMs, tool, evaluation.code, evaluation.issues);
      committedSummary = evaluation.summary;
    }
    const attempt = record(atMs, tool, "committed", "summary_committed", [], true);
    return {
      ok: true,
      status: "committed",
      code: "summary_committed",
      attemptOrdinal: attempt.ordinal,
      summary: clone(committedSummary),
    };
  }

  function createMeetingSummary(args) {
    return invoke(TOOL_NAME, args);
  }

  function snapshot() {
    return clone({
      schemaVersion: 1,
      tool: TOOL_NAME,
      decisionReadyAtMs,
      committedSummary,
      attempts,
      counters: {
        attempted: attempts.length + droppedAttempts,
        mutationsCommitted: committedSummary ? 1 : 0,
        droppedAttempts,
      },
      lastTimestampMs,
    });
  }

  return { invoke, createMeetingSummary, snapshot };
}

function lowerFirst(value) {
  return `${value.charAt(0).toLocaleLowerCase("en-US")}${value.slice(1)}`;
}

function displayDate(value) {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00.000Z`));
}

function naturalList(values) {
  if (values.length === 1) return values[0];
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

// A live summary has no fixed shape to narrate, so it lists what is there:
// the topic, each assigned action, and what is still open. Topics keep their
// own capitals, since they may be names.
function renderLiveMeetingSummaryChat(summary) {
  const sentences = [`Here's the recap: The team discussed ${summary.overview.topic}.`];
  if (summary.actions.length) {
    const actions = summary.actions.map(
      (action) =>
        `${action.owner} will ${lowerFirst(action.title)} by ${displayDate(action.due_date)}`,
    );
    sentences.push(`${naturalList(actions)}.`);
  }
  if (summary.unresolved_items.length) {
    const open = summary.unresolved_items.map((item) => item.topic);
    sentences.push(`Still open: ${naturalList(open)}.`);
  }
  return sentences.join(" ");
}

export function renderMeetingSummaryChat(snapshot, expected = EXPECTED_MEETING_SUMMARY) {
  if (
    !isPlainRecord(snapshot) ||
    snapshot.tool !== TOOL_NAME ||
    snapshot.counters?.mutationsCommitted !== 1 ||
    !snapshot.committedSummary
  ) {
    throw new TypeError("renderMeetingSummaryChat requires one committed summary state snapshot");
  }
  if (expected === null) return renderLiveMeetingSummaryChat(snapshot.committedSummary);
  const evaluation = evaluateMeetingSummary(snapshot.committedSummary, expected);
  if (!evaluation.pass) {
    throw new TypeError("committed summary does not match the application-owned expected claims");
  }

  const summary = evaluation.summary;
  const action = summary.actions[0];
  const unresolved = summary.unresolved_items[0];
  const tentative = summary.non_actions.find((item) => item.reason === "tentative_superseded");
  const hypothetical = summary.non_actions.find((item) => item.reason === "hypothetical");
  const missing = naturalList(
    unresolved.missing_fields.map((field) => (field === "owner" ? "an owner" : "a due date")),
  );

  return `Here's the recap: The team reviewed ${lowerFirst(summary.overview.topic)}. ${action.owner} will ${lowerFirst(action.title)} by ${displayDate(action.due_date)}. The ${unresolved.topic} is still unresolved because it needs ${missing}. The proposal for ${tentative.proposed_owner} to ${lowerFirst(tentative.title)} by ${displayDate(tentative.proposed_due_date)} was tentative and superseded, while the idea to ${lowerFirst(hypothetical.title)} was only hypothetical; neither is an action.`;
}
