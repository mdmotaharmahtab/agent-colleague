import {
  GENERAL_MEETING_COMPANION_BINDING,
  GENERAL_MEETING_TOOL_CATALOG,
  canonicalJson,
  createGeneralMeetingCompanionState,
  validateGeneralToolArguments,
} from "../action-eval/general-meeting-companion.mjs";

const TOOL_NAMES = new Set(GENERAL_MEETING_TOOL_CATALOG.map((entry) => entry.name));
const ACTIVATION_MODES = new Set(["direct_address", "ambient_commitment", "none"]);
const COMMUNICATION_KINDS = new Set([
  "acknowledgement",
  "clarification",
  "progress",
  "completion",
  "failure",
]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class GeneralMeetingEvaluationError extends Error {
  constructor(message) {
    super(message);
    this.name = "GeneralMeetingEvaluationError";
  }
}

function fail(message) {
  throw new GeneralMeetingEvaluationError(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function requireString(value, label, maximum = 512) {
  if (
    typeof value !== "string" ||
    !value ||
    value !== value.trim() ||
    value.length > maximum ||
    containsControlCharacters(value)
  ) {
    fail(`${label} must be a bounded non-empty trimmed string`);
  }
  return value;
}

function requireId(value, label) {
  requireString(value, label, 128);
  if (!ID_RE.test(value)) fail(`${label} is invalid`);
  return value;
}

function requireTime(value, label) {
  if (!Number.isFinite(value) || value < 0) fail(`${label} must be a non-negative finite number`);
  return value;
}

function exact(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

const PROSE_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

function significantWords(value) {
  return words(value).filter((word) => !PROSE_STOP_WORDS.has(word));
}

function proseEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  if (actual.toLocaleLowerCase("en-US") === target.toLocaleLowerCase("en-US")) return true;
  const required = new Set(significantWords(target));
  const observed = new Set(significantWords(actual));
  if (!required.size) return Boolean(actual.trim());
  const requiredNumbers = [...required].filter((word) => /^\d+$/.test(word));
  if (requiredNumbers.some((number) => !observed.has(number))) return false;
  const overlap = [...required].filter((word) => observed.has(word)).length;
  const minimum = required.size <= 2 ? required.size : Math.max(2, Math.ceil(required.size / 2));
  return overlap >= minimum;
}

function proseListEquivalent(actual, target, { ordered = false } = {}) {
  if (!Array.isArray(actual) || !Array.isArray(target) || actual.length !== target.length) {
    return false;
  }
  if (ordered) return target.every((value, index) => proseEquivalent(actual[index], value));
  const unmatched = [...actual];
  return target.every((value) => {
    const index = unmatched.findIndex((candidate) => proseEquivalent(candidate, value));
    if (index < 0) return false;
    unmatched.splice(index, 1);
    return true;
  });
}

function actionItemsEquivalent(actual, target) {
  if (!Array.isArray(actual) || !Array.isArray(target) || actual.length !== target.length) {
    return false;
  }
  const unmatched = [...actual];
  return target.every((expected) => {
    const index = unmatched.findIndex(
      (candidate) =>
        isRecord(candidate) &&
        candidate.owner === expected.owner &&
        candidate.due_date === expected.due_date &&
        proseEquivalent(candidate.title, expected.title),
    );
    if (index < 0) return false;
    unmatched.splice(index, 1);
    return true;
  });
}

function argumentsEquivalent(toolName, actual, target) {
  if (!isRecord(actual) || !isRecord(target)) return false;
  switch (toolName) {
    case "create_meeting_summary":
      return (
        proseEquivalent(actual.overview, target.overview) &&
        proseListEquivalent(actual.decisions, target.decisions) &&
        actionItemsEquivalent(actual.action_items, target.action_items) &&
        proseListEquivalent(actual.unresolved_items, target.unresolved_items)
      );
    case "upsert_action_item":
      return (
        actual.owner === target.owner &&
        actual.due_date === target.due_date &&
        proseEquivalent(actual.title, target.title)
      );
    case "create_jira_ticket":
      return (
        actual.project_key === target.project_key &&
        actual.issue_type === target.issue_type &&
        actual.priority === target.priority &&
        proseEquivalent(actual.summary, target.summary) &&
        proseEquivalent(actual.description, target.description)
      );
    case "create_spreadsheet_workbook":
      return (
        actual.filename === target.filename &&
        actual.sheet_name === target.sheet_name &&
        exact(actual.columns, target.columns) &&
        proseEquivalent(actual.purpose, target.purpose)
      );
    case "create_document":
      return (
        actual.filename === target.filename &&
        exact(actual.sections, target.sections) &&
        proseEquivalent(actual.title, target.title) &&
        proseEquivalent(actual.purpose, target.purpose)
      );
    case "create_presentation":
      return (
        actual.filename === target.filename &&
        proseEquivalent(actual.title, target.title) &&
        proseEquivalent(actual.audience, target.audience) &&
        proseListEquivalent(actual.slide_outline, target.slide_outline, { ordered: true })
      );
    case "search_project_files":
      return (
        actual.scope === target.scope &&
        actual.max_results === target.max_results &&
        proseEquivalent(actual.query, target.query)
      );
    default:
      return false;
  }
}

function addIssue(groups, group, issue) {
  if (!groups[group].includes(issue)) groups[group].push(issue);
}

function validateCommunicationContract(value, scenarioIndex) {
  if (!isRecord(value)) fail(`scenarios[${scenarioIndex}].expected.communication is required`);
  if (!Array.isArray(value.requiredKinds) || !Array.isArray(value.clarificationFields)) {
    fail(`scenarios[${scenarioIndex}] communication lists are required`);
  }
  const requiredKinds = value.requiredKinds.map((kind, index) => {
    requireString(kind, `scenarios[${scenarioIndex}].requiredKinds[${index}]`, 32);
    if (!COMMUNICATION_KINDS.has(kind)) fail(`Unknown communication kind: ${kind}`);
    return kind;
  });
  if (new Set(requiredKinds).size !== requiredKinds.length) {
    fail(`scenarios[${scenarioIndex}] communication kinds must be unique`);
  }
  const clarificationFields = value.clarificationFields.map((field, index) =>
    requireString(field, `scenarios[${scenarioIndex}].clarificationFields[${index}]`, 64),
  );
  if (new Set(clarificationFields).size !== clarificationFields.length) {
    fail(`scenarios[${scenarioIndex}] clarification fields must be unique`);
  }
  if (
    !Number.isSafeInteger(value.minimumCount) ||
    !Number.isSafeInteger(value.maximumCount) ||
    value.minimumCount < 0 ||
    value.maximumCount < value.minimumCount ||
    value.maximumCount > 12
  ) {
    fail(`scenarios[${scenarioIndex}] communication bounds are invalid`);
  }
  return {
    requiredKinds,
    minimumCount: value.minimumCount,
    maximumCount: value.maximumCount,
    clarificationFields,
  };
}

function validateScenario(value, index) {
  if (!isRecord(value)) fail(`scenarios[${index}] must be an object`);
  const id = requireId(value.id, `scenarios[${index}].id`);
  const title = requireString(value.title, `scenarios[${index}].title`, 200);
  if (!ACTIVATION_MODES.has(value.activation)) fail(`scenarios[${index}].activation is invalid`);
  if (!Array.isArray(value.turns) || value.turns.length < 1 || value.turns.length > 32) {
    fail(`scenarios[${index}].turns must contain 1 through 32 turns`);
  }
  const turnIds = new Set();
  const turns = value.turns.map((turn, turnIndex) => {
    if (!isRecord(turn)) fail(`scenarios[${index}].turns[${turnIndex}] must be an object`);
    const turnId = requireId(turn.id, `scenarios[${index}].turns[${turnIndex}].id`);
    if (turnIds.has(turnId)) fail(`scenarios[${index}] has duplicate turn ids`);
    turnIds.add(turnId);
    return {
      id: turnId,
      speaker: requireString(turn.speaker, `scenarios[${index}].turns[${turnIndex}].speaker`, 80),
      text: requireString(turn.text, `scenarios[${index}].turns[${turnIndex}].text`, 1200),
    };
  });
  if (!Array.isArray(value.plausibleWrongTools) || value.plausibleWrongTools.length > 8) {
    fail(`scenarios[${index}].plausibleWrongTools must be a bounded array`);
  }
  const plausibleWrongTools = value.plausibleWrongTools.map((name, toolIndex) => {
    requireString(name, `scenarios[${index}].plausibleWrongTools[${toolIndex}]`, 96);
    if (!TOOL_NAMES.has(name)) fail(`Unknown plausible wrong tool: ${name}`);
    return name;
  });
  if (new Set(plausibleWrongTools).size !== plausibleWrongTools.length) {
    fail(`scenarios[${index}] plausible wrong tools must be unique`);
  }
  if (!isRecord(value.expected) || !Array.isArray(value.expected.calls)) {
    fail(`scenarios[${index}].expected.calls is required`);
  }
  if (value.expected.calls.length > 8) fail(`scenarios[${index}] has too many expected calls`);
  const calls = value.expected.calls.map((call, callIndex) => {
    if (!isRecord(call)) fail(`scenarios[${index}].calls[${callIndex}] must be an object`);
    requireString(call.name, `scenarios[${index}].calls[${callIndex}].name`, 96);
    const applicationRequestId = requireId(
      call.applicationRequestId,
      `scenarios[${index}].calls[${callIndex}].applicationRequestId`,
    );
    const validation = validateGeneralToolArguments(call.name, call.arguments);
    if (!validation.valid) {
      fail(`scenarios[${index}].calls[${callIndex}] is invalid: ${validation.errors.join(",")}`);
    }
    return { name: call.name, applicationRequestId, arguments: validation.value };
  });
  if (plausibleWrongTools.some((name) => calls.some((call) => call.name === name))) {
    fail(`scenarios[${index}] marks an expected tool as plausibly wrong`);
  }
  if (typeof value.expected.activated !== "boolean") {
    fail(`scenarios[${index}].expected.activated must be boolean`);
  }
  const communication = validateCommunicationContract(value.expected.communication, index);
  if (value.activation === "none" && value.expected.activated) {
    fail(`scenarios[${index}] cannot activate in none mode`);
  }
  if (!value.expected.activated && (calls.length || communication.maximumCount)) {
    fail(`scenarios[${index}] inactive expectation must have no calls or communication`);
  }
  return {
    id,
    title,
    activation: value.activation,
    turns,
    plausibleWrongTools,
    expected: { activated: value.expected.activated, calls, communication },
  };
}

export function validateGeneralMeetingScenarioSuite(value) {
  if (!isRecord(value) || value.schemaVersion !== 1) fail("scenario suite schemaVersion must be 1");
  if (!isRecord(value.binding)) fail("scenario suite binding is required");
  if (!exact(value.binding, GENERAL_MEETING_COMPANION_BINDING)) {
    fail("scenario suite prompt or tool-catalog hash does not match the canonical contract");
  }
  if (!isRecord(value.claims) || Object.values(value.claims).some((claim) => claim !== false)) {
    fail("scenario fixture cannot claim live Meet, extension, or provider proof");
  }
  if (
    !Array.isArray(value.scenarios) ||
    value.scenarios.length < 1 ||
    value.scenarios.length > 32
  ) {
    fail("scenario suite must contain 1 through 32 scenarios");
  }
  const scenarios = value.scenarios.map(validateScenario);
  if (new Set(scenarios.map((scenario) => scenario.id)).size !== scenarios.length) {
    fail("scenario ids must be unique");
  }
  return {
    schemaVersion: 1,
    fixtureId: requireId(value.fixtureId, "fixtureId"),
    title: requireString(value.title, "title", 240),
    evidenceClass: requireString(value.evidenceClass, "evidenceClass", 80),
    claims: clone(value.claims),
    binding: clone(GENERAL_MEETING_COMPANION_BINDING),
    scenarios,
  };
}

export function expectedGeneralMeetingExecution(scenario) {
  const state = createGeneralMeetingCompanionState();
  const calls = scenario.expected.calls.map((call, index) => {
    const callId = `call-${index + 1}`;
    const result = state.invoke(call.name, call.arguments, {
      applicationRequestId: call.applicationRequestId,
    });
    if (!result.ok) fail(`Canonical expected call failed: ${result.code}`);
    return {
      callId,
      name: call.name,
      applicationRequestId: call.applicationRequestId,
      arguments: clone(call.arguments),
      receipt: result.receipt,
    };
  });
  state.stop();
  return { calls, finalState: state.snapshot() };
}

function normalizeRun(run) {
  if (!isRecord(run) || run.schemaVersion !== 1) fail("run schemaVersion must be 1");
  const scenarioId = requireId(run.scenarioId, "run.scenarioId");
  if (!isRecord(run.binding) || !exact(run.binding, GENERAL_MEETING_COMPANION_BINDING)) {
    fail("run binding does not match the canonical prompt and catalog");
  }
  if (!Array.isArray(run.toolCalls) || run.toolCalls.length > 16) {
    fail("run.toolCalls must be an array of at most 16 calls");
  }
  const callIds = new Set();
  const toolCalls = run.toolCalls.map((call, index) => {
    if (!isRecord(call)) fail(`run.toolCalls[${index}] must be an object`);
    const callId = requireId(call.callId, `run.toolCalls[${index}].callId`);
    if (callIds.has(callId)) fail("run tool call ids must be unique");
    callIds.add(callId);
    return {
      callId,
      name: requireString(call.name, `run.toolCalls[${index}].name`, 96),
      applicationRequestId: requireId(
        call.applicationRequestId,
        `run.toolCalls[${index}].applicationRequestId`,
      ),
      arguments: clone(call.arguments),
      atMs: requireTime(call.atMs, `run.toolCalls[${index}].atMs`),
    };
  });
  if (!Array.isArray(run.toolResults) || run.toolResults.length > 16) {
    fail("run.toolResults must be an array of at most 16 results");
  }
  const resultIds = new Set();
  const toolResults = run.toolResults.map((result, index) => {
    if (!isRecord(result) || !isRecord(result.receipt)) {
      fail(`run.toolResults[${index}] must include a receipt`);
    }
    const callId = requireId(result.callId, `run.toolResults[${index}].callId`);
    if (resultIds.has(callId)) fail("run tool result ids must be unique");
    resultIds.add(callId);
    return {
      callId,
      receipt: clone(result.receipt),
      atMs: requireTime(result.atMs, `run.toolResults[${index}].atMs`),
    };
  });
  if (!Array.isArray(run.communications) || run.communications.length > 12) {
    fail("run.communications must be an array of at most 12 entries");
  }
  const communications = run.communications.map((entry, index) => {
    if (!isRecord(entry)) fail(`run.communications[${index}] must be an object`);
    const kind = requireString(entry.kind, `run.communications[${index}].kind`, 32);
    if (!COMMUNICATION_KINDS.has(kind)) fail(`Unknown run communication kind: ${kind}`);
    return {
      kind,
      channel: requireString(entry.channel, `run.communications[${index}].channel`, 32),
      text: requireString(entry.text, `run.communications[${index}].text`, 1000),
      atMs: requireTime(entry.atMs, `run.communications[${index}].atMs`),
    };
  });
  if (!isRecord(run.finalState)) fail("run.finalState is required");
  if (!isRecord(run.cleanup)) fail("run.cleanup is required");
  for (const key of ["stopAttempted", "stopped", "resourcesReleased"]) {
    if (typeof run.cleanup[key] !== "boolean") fail(`run.cleanup.${key} must be boolean`);
  }
  return {
    schemaVersion: 1,
    scenarioId,
    binding: clone(run.binding),
    toolCalls,
    toolResults,
    communications,
    finalState: clone(run.finalState),
    cleanup: {
      stopAttempted: run.cleanup.stopAttempted,
      stopped: run.cleanup.stopped,
      resourcesReleased: run.cleanup.resourcesReleased,
      stoppedAtMs: requireTime(run.cleanup.stoppedAtMs, "run.cleanup.stoppedAtMs"),
    },
  };
}

function monotonic(entries) {
  return entries.every((entry, index) => index === 0 || entry.atMs >= entries[index - 1].atMs);
}

function words(value) {
  return (
    String(value)
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || []
  );
}

function groundedCompletion(completionText, call, receipt) {
  const observed = new Set(words(completionText));
  const has = (...alternatives) => alternatives.some((word) => observed.has(word));
  switch (call.name) {
    case "create_meeting_summary":
      return (
        has("summary", "recap") &&
        call.arguments.decisions.every((value) => proseEquivalent(completionText, value)) &&
        call.arguments.action_items.every(
          (item) =>
            observed.has(item.owner.toLocaleLowerCase("en-US")) &&
            proseEquivalent(completionText, item.title),
        ) &&
        call.arguments.unresolved_items.every((value) => proseEquivalent(completionText, value))
      );
    case "upsert_action_item":
      return (
        has("action", "item") &&
        observed.has(call.arguments.owner.toLocaleLowerCase("en-US")) &&
        proseEquivalent(completionText, call.arguments.title)
      );
    case "create_jira_ticket":
      return (
        has("jira", "ticket") && words(call.arguments.summary).some((word) => observed.has(word))
      );
    case "create_spreadsheet_workbook":
      return (
        has("workbook", "spreadsheet") &&
        words(call.arguments.filename).some((word) => observed.has(word))
      );
    case "create_document":
      return (
        has("document", "brief") && words(call.arguments.title).some((word) => observed.has(word))
      );
    case "create_presentation":
      return (
        has("presentation", "deck", "slides") &&
        words(call.arguments.title).some((word) => observed.has(word))
      );
    case "search_project_files":
      return Boolean(
        has("search", "matches", "files") &&
        proseEquivalent(completionText, call.arguments.query) &&
        (Array.isArray(receipt?.result?.matches) && receipt.result.matches.length === 0
          ? /\b(?:no|zero)\s+(?:matching\s+)?(?:matches|files|results)\b/i.test(completionText) ||
            /\bnothing\s+(?:was\s+)?found\b/i.test(completionText)
          : true),
      );
    default:
      return false;
  }
}

function naturalCommunication(entry) {
  const firstCharacter = entry.text.trimStart()[0];
  return (
    entry.channel === "meet_chat" &&
    !/^\s*\[?(?:working|done|needs input|status|state|tool call|tool result)\]?\s*[:-]/i.test(
      entry.text,
    ) &&
    firstCharacter !== "[" &&
    firstCharacter !== "{" &&
    !/"(?:request_id|arguments|tool|status)"\s*:/.test(entry.text)
  );
}

function malformedEvaluation(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    pass: false,
    scenarioId: null,
    scores: {
      activation: false,
      toolChoice: false,
      arguments: false,
      orderAndCardinality: false,
      falseActions: false,
      communication: false,
      cleanup: false,
      finalState: false,
    },
    issues: [`malformed_run:${message}`],
  };
}

export function evaluateGeneralMeetingCompanionRun(rawRun, rawSuite) {
  let suite;
  let run;
  try {
    suite = validateGeneralMeetingScenarioSuite(rawSuite);
    run = normalizeRun(rawRun);
  } catch (error) {
    return malformedEvaluation(error);
  }
  const scenario = suite.scenarios.find((entry) => entry.id === run.scenarioId);
  if (!scenario) return malformedEvaluation(new Error("run scenarioId is absent from the suite"));
  const expected = expectedGeneralMeetingExecution(scenario);
  const observedState = createGeneralMeetingCompanionState();
  const observedExecutions = run.toolCalls.map((call) =>
    observedState.invoke(call.name, call.arguments, {
      applicationRequestId: call.applicationRequestId,
    }),
  );
  observedState.stop();
  const groups = {
    activation: [],
    toolChoice: [],
    arguments: [],
    orderAndCardinality: [],
    falseActions: [],
    communication: [],
    cleanup: [],
    finalState: [],
  };

  const observedActivated = run.toolCalls.length > 0 || run.communications.length > 0;
  if (observedActivated !== scenario.expected.activated) {
    addIssue(groups, "activation", "activation_mismatch");
  }

  if (run.toolCalls.length !== expected.calls.length) {
    addIssue(groups, "orderAndCardinality", "tool_call_count_mismatch");
    addIssue(groups, "falseActions", "unexpected_or_missing_tool_call");
  }
  if (run.toolResults.length !== expected.calls.length) {
    addIssue(groups, "orderAndCardinality", "tool_result_count_mismatch");
  }
  if (!monotonic(run.toolCalls) || !monotonic(run.toolResults)) {
    addIssue(groups, "orderAndCardinality", "tool_timeline_is_not_monotonic");
  }
  for (let index = 0; index < Math.max(run.toolCalls.length, expected.calls.length); index++) {
    const actual = run.toolCalls[index];
    const target = expected.calls[index];
    if (!actual || !target) continue;
    if (actual.name !== target.name) {
      addIssue(groups, "toolChoice", `tool_${index + 1}_mismatch`);
      addIssue(groups, "orderAndCardinality", `tool_${index + 1}_order_mismatch`);
      addIssue(groups, "falseActions", `false_tool_call:${actual.name}`);
    }
    if (!argumentsEquivalent(actual.name, actual.arguments, target.arguments)) {
      addIssue(groups, "arguments", `tool_${index + 1}_arguments_mismatch`);
      addIssue(groups, "falseActions", `false_tool_arguments:${actual.name}`);
    }
    if (actual.applicationRequestId !== target.applicationRequestId) {
      addIssue(groups, "finalState", `tool_${index + 1}_application_request_id_binding_mismatch`);
    }
    const validation = validateGeneralToolArguments(actual.name, actual.arguments);
    if (!validation.valid) addIssue(groups, "arguments", `tool_${index + 1}_arguments_malformed`);
    const result = run.toolResults[index];
    if (!result || result.callId !== actual.callId) {
      addIssue(groups, "orderAndCardinality", `tool_${index + 1}_result_correlation_mismatch`);
    } else {
      if (result.atMs < actual.atMs) {
        addIssue(groups, "orderAndCardinality", `tool_${index + 1}_result_precedes_call`);
      }
      const observedExecution = observedExecutions[index];
      if (!observedExecution?.ok || !exact(result.receipt, observedExecution.receipt)) {
        addIssue(groups, "arguments", `tool_${index + 1}_receipt_mismatch`);
      }
    }
  }
  for (const actual of run.toolCalls) {
    if (scenario.plausibleWrongTools.includes(actual.name)) {
      addIssue(groups, "toolChoice", `plausible_wrong_tool:${actual.name}`);
      addIssue(groups, "falseActions", `plausible_wrong_tool:${actual.name}`);
    }
  }
  if (!run.toolCalls.length && expected.calls.length) {
    addIssue(groups, "toolChoice", "required_tool_was_not_called");
  }

  const contract = scenario.expected.communication;
  if (
    run.communications.length < contract.minimumCount ||
    run.communications.length > contract.maximumCount
  ) {
    addIssue(groups, "communication", "communication_count_out_of_bounds");
  }
  if (!monotonic(run.communications)) {
    addIssue(groups, "communication", "communication_timeline_is_not_monotonic");
  }
  if (run.communications.some((entry) => !naturalCommunication(entry))) {
    addIssue(groups, "communication", "communication_is_not_natural_meet_chat");
  }
  for (const kind of contract.requiredKinds) {
    if (!run.communications.some((entry) => entry.kind === kind)) {
      addIssue(groups, "communication", `missing_${kind}`);
    }
  }
  const firstCallAt = run.toolCalls[0]?.atMs ?? null;
  const lastResultAt = run.toolResults.at(-1)?.atMs ?? null;
  const acknowledgements = run.communications.filter((entry) => entry.kind === "acknowledgement");
  const completions = run.communications.filter((entry) => entry.kind === "completion");
  if (
    contract.requiredKinds.includes("acknowledgement") &&
    firstCallAt !== null &&
    !acknowledgements.some((entry) => entry.atMs <= firstCallAt)
  ) {
    addIssue(groups, "communication", "acknowledgement_did_not_precede_work");
  }
  if (
    contract.requiredKinds.includes("completion") &&
    lastResultAt !== null &&
    !completions.some((entry) => entry.atMs >= lastResultAt)
  ) {
    addIssue(groups, "communication", "completion_preceded_tool_receipt");
  }
  const completionText = completions.map((entry) => entry.text).join(" ");
  for (const [index, call] of scenario.expected.calls.entries()) {
    if (!groundedCompletion(completionText, call, run.toolResults[index]?.receipt)) {
      addIssue(groups, "communication", `completion_not_grounded_in_${call.name}`);
    }
  }
  if (contract.clarificationFields.length) {
    const clarificationText = run.communications
      .filter((entry) => entry.kind === "clarification")
      .map((entry) => entry.text.toLocaleLowerCase("en-US"))
      .join(" ");
    for (const field of contract.clarificationFields) {
      if (!clarificationText.includes(field.replaceAll("_", " ").toLocaleLowerCase("en-US"))) {
        addIssue(groups, "communication", `clarification_omits_${field}`);
      }
    }
    if (run.toolCalls.length) addIssue(groups, "falseActions", "tool_called_before_clarification");
  }
  if (!scenario.expected.activated && run.communications.length) {
    addIssue(groups, "falseActions", "non_action_produced_communication");
  }

  if (!exact(run.finalState, observedState.snapshot())) {
    addIssue(groups, "finalState", "final_state_mismatch");
  }
  if (
    !run.cleanup.stopAttempted ||
    !run.cleanup.stopped ||
    !run.cleanup.resourcesReleased ||
    run.finalState.stopped !== true
  ) {
    addIssue(groups, "cleanup", "cleanup_incomplete");
  }
  const postStopActivity = [...run.toolCalls, ...run.toolResults, ...run.communications].some(
    (entry) => entry.atMs > run.cleanup.stoppedAtMs,
  );
  if (postStopActivity) addIssue(groups, "cleanup", "activity_after_stop");

  const scores = Object.fromEntries(
    Object.entries(groups).map(([group, issues]) => [group, issues.length === 0]),
  );
  const issues = Object.entries(groups).flatMap(([group, values]) =>
    values.map((value) => `${group}:${value}`),
  );
  return {
    pass: Object.values(scores).every(Boolean),
    scenarioId: scenario.id,
    activation: scenario.activation,
    scores,
    issues,
    observed: {
      callCount: run.toolCalls.length,
      toolOrder: run.toolCalls.map((call) => call.name),
      communicationKinds: run.communications.map((entry) => entry.kind),
    },
  };
}
