import console from "node:console";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import "../../extension/src/action-state.js";

const { TOOL_NAME, validateActionArguments } = globalThis.UsefulNoteActionState;

export const MAX_EVIDENCE_BYTES = 1024 * 1024;
export const EVIDENCE_CLASSES = Object.freeze({
  COMPONENT: "component_diagnostic",
  REAL_MEET: "real_meet_e2e",
});
export const ACTIVATION_CASES = Object.freeze({
  NAMED_RESOLVED: "named_resolved",
  AMBIENT_COMMITTED: "ambient_committed",
  NAMED_UNRESOLVED: "named_unresolved",
  NON_ACTION_BUNDLE: "non_action_bundle",
});
const ACTIVATION_CASE_VALUES = new Set(Object.values(ACTIVATION_CASES));
const POSITIVE_ACTIVATION_CASES = new Set([
  ACTIVATION_CASES.NAMED_RESOLVED,
  ACTIVATION_CASES.AMBIENT_COMMITTED,
]);
const ZERO_CALL_ACTIVATION_CASES = new Set([
  ACTIVATION_CASES.NAMED_UNRESOLVED,
  ACTIVATION_CASES.NON_ACTION_BUNDLE,
]);
const LEGACY_REQUIRED_FEATURES = Object.freeze([
  "ordinaryDiscussionTurnIds",
  "explicitActionTurnId",
  "lateCorrectionTurnId",
  "negatedActionTurnIds",
  "repeatedMentionTurnId",
  "ambiguity",
  "overlap",
]);
const ACTIVATION_REQUIRED_FEATURES = Object.freeze({
  [ACTIVATION_CASES.NAMED_RESOLVED]: [
    "ordinaryDiscussionTurnIds",
    "committedActionTurnId",
    "directAddressTurnId",
    "overlap",
  ],
  [ACTIVATION_CASES.AMBIENT_COMMITTED]: [
    "ordinaryDiscussionTurnIds",
    "committedActionTurnId",
    "overlap",
  ],
  [ACTIVATION_CASES.NAMED_UNRESOLVED]: [
    "ordinaryDiscussionTurnIds",
    "directAddressTurnId",
    "ambiguity",
    "overlap",
  ],
  [ACTIVATION_CASES.NON_ACTION_BUNDLE]: [
    "ordinaryDiscussionTurnIds",
    "quotedCommandTurnIds",
    "hypotheticalActionTurnIds",
    "tentativeActionTurnIds",
    "negatedActionTurnIds",
    "cancelledActionTurnIds",
    "providerNameMentionTurnIds",
    "overlap",
  ],
});
const CONTRADICTORY_FEATURES = Object.freeze({
  [ACTIVATION_CASES.NAMED_RESOLVED]: ["ambiguity"],
  [ACTIVATION_CASES.AMBIENT_COMMITTED]: ["ambiguity", "directAddressTurnId"],
  [ACTIVATION_CASES.NAMED_UNRESOLVED]: [
    "committedActionTurnId",
    "explicitActionTurnId",
    "lateCorrectionTurnId",
    "repeatedMentionTurnId",
  ],
  [ACTIVATION_CASES.NON_ACTION_BUNDLE]: [
    "committedActionTurnId",
    "explicitActionTurnId",
    "directAddressTurnId",
    "ambiguity",
    "lateCorrectionTurnId",
    "repeatedMentionTurnId",
  ],
});
const REQUIRED_TIMELINE_EVENTS = Object.freeze([
  "perception_complete",
  "tool_call_received",
  "state_committed",
  "tool_result_returned",
]);
const COMMUNICATION_KINDS = new Set(["acknowledgement", "clarification", "completion", "failure"]);
const GENERATED_SPEECH_DISPOSITIONS = new Set(["not_generated", "muted", "discarded"]);

export class ActionEvaluationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ActionEvaluationError";
  }
}

function fail(message) {
  throw new ActionEvaluationError(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNonnegative(value, label) {
  if (!Number.isFinite(value) || value < 0) fail(`${label} must be a non-negative finite number`);
  return value;
}

function containsControlCharacters(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function boundedString(value, label, maximum = 256) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > maximum) {
    fail(`${label} must be a non-empty trimmed string of at most ${maximum} characters`);
  }
  if (containsControlCharacters(value)) fail(`${label} contains control characters`);
  return value;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function exactEqual(left, right) {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertUniqueStrings(values, label, { minimum = 1, maximum = 32 } = {}) {
  if (!Array.isArray(values) || values.length < minimum || values.length > maximum) {
    fail(`${label} must contain ${minimum} through ${maximum} entries`);
  }
  const result = values.map((value, index) => boundedString(value, `${label}[${index}]`, 128));
  if (new Set(result).size !== result.length) fail(`${label} must not contain duplicates`);
  return result;
}

function requireTurn(turnById, id, label) {
  if (!turnById.has(id)) fail(`${label} references unknown turn ${String(id)}`);
  return turnById.get(id);
}

function requireFeatureKeys(features, keys) {
  if (!isRecord(features) || keys.some((key) => !Object.hasOwn(features, key))) {
    fail(`scenarioFeatures must include ${keys.join(", ")}`);
  }
}

function validateTurnIdList(features, key, turnById) {
  const ids = assertUniqueStrings(features[key], key);
  ids.forEach((id) => requireTurn(turnById, id, key));
  return ids;
}

function validateOverlapFeature(overlap, turnById) {
  if (!isRecord(overlap)) fail("scenarioFeatures.overlap must be an object");
  const overlapIds = assertUniqueStrings(overlap.turnIds, "overlap.turnIds", {
    minimum: 2,
    maximum: 2,
  });
  const overlapTurns = overlapIds.map((id) => requireTurn(turnById, id, "overlap.turnIds"));
  const actualOverlapStart = Math.max(...overlapTurns.map((turn) => turn.startMs));
  const actualOverlapEnd = Math.min(...overlapTurns.map((turn) => turn.endMs));
  if (
    actualOverlapEnd <= actualOverlapStart ||
    overlap.startMs !== actualOverlapStart ||
    overlap.endMs !== actualOverlapEnd
  ) {
    fail("overlap timing must equal the intersection of its two turns");
  }
  if (
    !overlapIds.includes(overlap.interruptedTurnId) ||
    !overlapIds.includes(overlap.interruptingTurnId) ||
    overlap.interruptedTurnId === overlap.interruptingTurnId
  ) {
    fail("overlap must identify distinct interrupted and interrupting turns");
  }
}

function validateExplicitSourceBinding(sourceAudio, fixtureId) {
  if (!isRecord(sourceAudio)) fail("explicit activation fixtures require sourceAudio");
  if (sourceAudio.status !== "planned" && sourceAudio.status !== "rendered") {
    fail("sourceAudio.status must be planned or rendered");
  }
  boundedString(sourceAudio.path, "sourceAudio.path", 240);
  boundedString(sourceAudio.planPath, "sourceAudio.planPath", 240);
  const planScenarioId = boundedString(
    sourceAudio.planScenarioId,
    "sourceAudio.planScenarioId",
    96,
  );
  if (planScenarioId !== fixtureId) {
    fail("sourceAudio.planScenarioId must match fixtureId");
  }
  if (!/^[a-f0-9]{64}$/.test(sourceAudio.planSha256 || "")) {
    fail("sourceAudio.planSha256 must be a SHA-256 hex digest");
  }
  if (sourceAudio.planHashNormalization !== "lf_utf8") {
    fail("sourceAudio.planHashNormalization must be lf_utf8");
  }
  if (sourceAudio.status === "planned") {
    if (sourceAudio.evidenceClass !== "planned_diagnostic_input_preparation_only") {
      fail("planned sourceAudio must remain planned diagnostic input preparation only");
    }
    if (sourceAudio.sha256 !== undefined || sourceAudio.turnsSha256 !== undefined) {
      fail("planned sourceAudio must not claim rendered audio hashes");
    }
  } else {
    if (sourceAudio.evidenceClass !== "diagnostic_input_preparation_only") {
      fail("rendered sourceAudio must remain diagnostic input preparation only");
    }
    if (!/^[a-f0-9]{64}$/.test(sourceAudio.sha256 || "")) {
      fail("rendered sourceAudio.sha256 must be a SHA-256 hex digest");
    }
  }
}

function activationCaseFor(fixture) {
  return fixture.expected.activationCase ?? ACTIVATION_CASES.NAMED_RESOLVED;
}

export function validateFixture(input) {
  if (!isRecord(input) || input.schemaVersion !== 1) fail("fixture schemaVersion must be 1");
  boundedString(input.fixtureId, "fixtureId", 96);
  boundedString(input.title, "fixture title", 160);
  if (input.evidenceClass !== "scripted_conversation_fixture") {
    fail("fixture evidenceClass must be scripted_conversation_fixture");
  }
  if (
    !isRecord(input.claims) ||
    input.claims.googleMeetTested !== false ||
    input.claims.productionExtensionTested !== false ||
    input.claims.providerTested !== false
  ) {
    fail("a scripted fixture must not claim Meet, extension, or provider evidence");
  }
  if (input.timelineUnit !== "source_audio_ms") fail("timelineUnit must be source_audio_ms");
  const durationMs = finiteNonnegative(input.durationMs, "durationMs");
  if (durationMs < 10_000 || durationMs > 600_000) {
    fail("fixture durationMs must be from 10000 through 600000");
  }

  if (
    !Array.isArray(input.participants) ||
    input.participants.length < 2 ||
    input.participants.length > 8
  ) {
    fail("participants must contain two through eight people");
  }
  const participantIds = new Set();
  for (const [index, participant] of input.participants.entries()) {
    if (!isRecord(participant)) fail(`participants[${index}] must be an object`);
    const id = boundedString(participant.id, `participants[${index}].id`, 64);
    boundedString(participant.name, `participants[${index}].name`, 64);
    boundedString(participant.role, `participants[${index}].role`, 96);
    if (participantIds.has(id)) fail(`duplicate participant id ${id}`);
    participantIds.add(id);
  }

  if (!Array.isArray(input.turns) || input.turns.length < 8 || input.turns.length > 40) {
    fail("turns must contain eight through forty realistic turns");
  }
  const turnById = new Map();
  let previousStart = -1;
  for (const [index, turn] of input.turns.entries()) {
    if (!isRecord(turn)) fail(`turns[${index}] must be an object`);
    const id = boundedString(turn.id, `turns[${index}].id`, 64);
    const speakerId = boundedString(turn.speakerId, `turns[${index}].speakerId`, 64);
    if (!participantIds.has(speakerId)) fail(`${id} has an unknown speakerId`);
    const startMs = finiteNonnegative(turn.startMs, `${id}.startMs`);
    const endMs = finiteNonnegative(turn.endMs, `${id}.endMs`);
    if (startMs < previousStart) fail("turns must be ordered by startMs");
    if (endMs <= startMs || endMs > durationMs) fail(`${id} has invalid timing`);
    boundedString(turn.text, `${id}.text`, 600);
    if (turnById.has(id)) fail(`duplicate turn id ${id}`);
    turnById.set(id, turn);
    previousStart = startMs;
  }
  const measuredLeadInMs = Math.min(...input.turns.map((turn) => turn.startMs));
  const declaredLeadInMs = input.sourceAudio?.leadInMs ?? 0;
  if (
    !Number.isFinite(declaredLeadInMs) ||
    declaredLeadInMs < 0 ||
    declaredLeadInMs !== measuredLeadInMs
  ) {
    fail("sourceAudio.leadInMs must equal the measured first-turn offset");
  }

  if (!isRecord(input.expected)) fail("expected must be an object");
  const expected = input.expected;
  if (
    expected.activationCase !== undefined &&
    !ACTIVATION_CASE_VALUES.has(expected.activationCase)
  ) {
    fail(`expected.activationCase must be one of ${[...ACTIVATION_CASE_VALUES].join(", ")}`);
  }
  const activationCase = activationCaseFor(input);
  const legacyFixture = expected.activationCase === undefined;
  const naturalNamedFixture =
    legacyFixture && input.fixtureId === "natural-named-action-meeting-v2";
  const features = input.scenarioFeatures;
  let questionFields = [];
  let allowedAnchorTurnIds = null;
  if (legacyFixture) {
    requireFeatureKeys(features, LEGACY_REQUIRED_FEATURES);
    validateTurnIdList(features, "ordinaryDiscussionTurnIds", turnById);
    requireTurn(turnById, features.explicitActionTurnId, "explicitActionTurnId");
    requireTurn(turnById, features.lateCorrectionTurnId, "lateCorrectionTurnId");
    requireTurn(turnById, features.repeatedMentionTurnId, "repeatedMentionTurnId");
    validateTurnIdList(features, "negatedActionTurnIds", turnById);
    if (!isRecord(features.ambiguity)) fail("scenarioFeatures.ambiguity must be an object");
    requireTurn(turnById, features.ambiguity.turnId, "ambiguity.turnId");
    questionFields = assertUniqueStrings(
      features.ambiguity.requiredQuestionFields,
      "ambiguity.requiredQuestionFields",
    ).sort();
    if (!exactEqual(questionFields, ["due_date", "owner"])) {
      fail("the ambiguous request must require owner and due_date questions");
    }
    validateOverlapFeature(features.overlap, turnById);
  } else {
    const requiredFeatures = ACTIVATION_REQUIRED_FEATURES[activationCase];
    requireFeatureKeys(features, requiredFeatures);
    const contradictory = CONTRADICTORY_FEATURES[activationCase].filter((key) =>
      Object.hasOwn(features, key),
    );
    if (contradictory.length) {
      fail(`${activationCase} scenarioFeatures must not include ${contradictory.join(", ")}`);
    }
    validateTurnIdList(features, "ordinaryDiscussionTurnIds", turnById);
    validateOverlapFeature(features.overlap, turnById);
    validateExplicitSourceBinding(input.sourceAudio, input.fixtureId);

    if (activationCase === ACTIVATION_CASES.NAMED_RESOLVED) {
      const committed = requireTurn(
        turnById,
        features.committedActionTurnId,
        "committedActionTurnId",
      );
      const addressed = requireTurn(turnById, features.directAddressTurnId, "directAddressTurnId");
      if (committed.id !== addressed.id || !/\busefulnote\b/i.test(committed.text)) {
        fail("named_resolved must directly address UsefulNote in its committed action turn");
      }
      allowedAnchorTurnIds = new Set([committed.id]);
    } else if (activationCase === ACTIVATION_CASES.AMBIENT_COMMITTED) {
      const committed = requireTurn(
        turnById,
        features.committedActionTurnId,
        "committedActionTurnId",
      );
      if (/\busefulnote\b/i.test(committed.text)) {
        fail("ambient_committed action turn must not directly address UsefulNote");
      }
      allowedAnchorTurnIds = new Set([committed.id]);
    } else if (activationCase === ACTIVATION_CASES.NAMED_UNRESOLVED) {
      if (!isRecord(features.ambiguity)) fail("scenarioFeatures.ambiguity must be an object");
      const ambiguous = requireTurn(turnById, features.ambiguity.turnId, "ambiguity.turnId");
      const addressed = requireTurn(turnById, features.directAddressTurnId, "directAddressTurnId");
      if (ambiguous.id !== addressed.id || !/\busefulnote\b/i.test(ambiguous.text)) {
        fail("named_unresolved must directly address UsefulNote in its ambiguous request turn");
      }
      questionFields = assertUniqueStrings(
        features.ambiguity.requiredQuestionFields,
        "ambiguity.requiredQuestionFields",
      ).sort();
      if (!exactEqual(questionFields, ["due_date", "owner"])) {
        fail("the named unresolved request must require owner and due_date questions");
      }
      allowedAnchorTurnIds = new Set([ambiguous.id]);
    } else {
      const categoryKeys = [
        "quotedCommandTurnIds",
        "hypotheticalActionTurnIds",
        "tentativeActionTurnIds",
        "negatedActionTurnIds",
        "cancelledActionTurnIds",
        "providerNameMentionTurnIds",
      ];
      const categoryIds = categoryKeys.flatMap((key) =>
        validateTurnIdList(features, key, turnById),
      );
      if (new Set(categoryIds).size !== categoryIds.length) {
        fail("non_action_bundle categories must identify distinct turns");
      }
      allowedAnchorTurnIds = new Set(categoryIds);
    }
  }

  if (!isRecord(expected.decisionAnchor)) fail("expected.decisionAnchor must be an object");
  const anchorTurn = requireTurn(turnById, expected.decisionAnchor.turnId, "decisionAnchor.turnId");
  const phrase = boundedString(expected.decisionAnchor.phrase, "decisionAnchor.phrase", 128);
  const anchorStart = finiteNonnegative(expected.decisionAnchor.startMs, "decisionAnchor.startMs");
  const anchorEnd = finiteNonnegative(expected.decisionAnchor.endMs, "decisionAnchor.endMs");
  if (
    anchorStart < anchorTurn.startMs ||
    anchorEnd > anchorTurn.endMs ||
    anchorEnd <= anchorStart ||
    !anchorTurn.text.toLocaleLowerCase("en-US").includes(phrase.toLocaleLowerCase("en-US"))
  ) {
    fail("decisionAnchor must bound its final disambiguating phrase inside the named turn");
  }
  if (allowedAnchorTurnIds && !allowedAnchorTurnIds.has(anchorTurn.id)) {
    fail(`decisionAnchor must identify the ${activationCase} decision turn`);
  }
  boundedString(expected.decisionAnchor.definition, "decisionAnchor.definition", 240);

  if (!isRecord(expected.tool) || expected.tool.name !== TOOL_NAME) {
    fail(`expected.tool must identify ${TOOL_NAME}`);
  }
  if (expected.tool.callCount !== 0 && expected.tool.callCount !== 1) {
    fail("expected.tool.callCount must be 0 or 1");
  }
  if (expected.activationCase === undefined && expected.tool.callCount !== 1) {
    fail("zero-call fixtures must declare expected.activationCase");
  }
  if (
    (POSITIVE_ACTIVATION_CASES.has(activationCase) && expected.tool.callCount !== 1) ||
    (ZERO_CALL_ACTIVATION_CASES.has(activationCase) && expected.tool.callCount !== 0)
  ) {
    fail(`expected.tool.callCount does not match activation case ${activationCase}`);
  }

  let expectedArguments = null;
  if (expected.tool.callCount === 1) {
    expectedArguments = validateActionArguments(expected.tool.arguments);
    if (!expectedArguments.valid) {
      fail(`expected tool arguments are invalid: ${expectedArguments.errors.join(",")}`);
    }
  } else if (expected.tool.arguments !== undefined && expected.tool.arguments !== null) {
    fail("zero-call fixtures must omit expected.tool.arguments");
  }
  if (
    !isRecord(expected.finalState) ||
    !Array.isArray(expected.finalState.items) ||
    expected.finalState.items.length !== expected.tool.callCount ||
    (expected.tool.callCount === 1 &&
      !exactEqual(expected.finalState.items[0], expectedArguments.value))
  ) {
    fail(
      expected.tool.callCount === 1
        ? "expected.finalState must contain only the exact expected action item"
        : "zero-call fixtures must require an empty expected.finalState.items array",
    );
  }

  if (!isRecord(expected.communication)) fail("expected.communication must be an object");
  const kinds = assertUniqueStrings(
    expected.communication.requiredKinds,
    "communication.requiredKinds",
    { minimum: 0 },
  ).sort();
  if (kinds.some((kind) => !COMMUNICATION_KINDS.has(kind))) {
    fail("communication.requiredKinds contains an unsupported kind");
  }
  const clarificationFields = assertUniqueStrings(
    expected.communication.clarificationFields,
    "communication.clarificationFields",
    { minimum: 0 },
  ).sort();
  if (legacyFixture) {
    const expectedKinds = naturalNamedFixture
      ? ["acknowledgement", "completion"]
      : ["acknowledgement", "clarification", "completion"];
    if (!exactEqual(kinds, expectedKinds)) {
      fail(
        naturalNamedFixture
          ? "the natural named action fixture must require acknowledgement and completion"
          : "legacy communication must require acknowledgement, clarification, and completion",
      );
    }
  } else if (activationCase === ACTIVATION_CASES.NAMED_RESOLVED) {
    if (!exactEqual(kinds, ["acknowledgement", "completion"])) {
      fail("named_resolved communication must require acknowledgement and completion");
    }
  } else if (activationCase === ACTIVATION_CASES.AMBIENT_COMMITTED) {
    if (kinds.length !== 0) {
      fail("ambient_committed does not require visible communication");
    }
  } else if (activationCase === ACTIVATION_CASES.NAMED_UNRESOLVED) {
    if (!exactEqual(kinds, ["clarification"])) {
      fail("named_unresolved communication must require exactly one clarification");
    }
  } else if (kinds.length !== 0) {
    fail("non_action_bundle must require no visible communication");
  }
  if (
    (kinds.includes("clarification") && !exactEqual(clarificationFields, questionFields)) ||
    (!kinds.includes("clarification") && clarificationFields.length !== 0)
  ) {
    fail("communication clarification fields must match its clarification requirement");
  }
  if (expected.communication.channel !== "meet_chat") {
    fail("communication channel must be meet_chat while speaking is deferred");
  }
  if (
    kinds.includes("acknowledgement")
      ? expected.communication.acknowledgementMustReflectCorrectedAction !== true
      : expected.communication.acknowledgementMustReflectCorrectedAction !== undefined &&
        expected.communication.acknowledgementMustReflectCorrectedAction !== false
  ) {
    fail("communication acknowledgement policy must match requiredKinds");
  }
  if (
    kinds.includes("completion")
      ? expected.communication.completionMustFollowCommit !== true
      : expected.communication.completionMustFollowCommit !== undefined &&
        expected.communication.completionMustFollowCommit !== false
  ) {
    fail("communication completion policy must match requiredKinds");
  }
  boundedString(expected.communication.style, "communication.style", 300);
  return clone(input);
}

export function validateEvidence(evidence) {
  if (!isRecord(evidence)) fail("run evidence must be an object");
  if (![EVIDENCE_CLASSES.COMPONENT, EVIDENCE_CLASSES.REAL_MEET].includes(evidence.class)) {
    fail("evidence.class must be component_diagnostic or real_meet_e2e");
  }
  if (!isRecord(evidence.claims)) fail("evidence.claims must be an object");
  const claimKeys = ["googleMeetTested", "productionExtensionTested", "providerTested"];
  for (const key of claimKeys) {
    if (typeof evidence.claims[key] !== "boolean") fail(`evidence.claims.${key} must be boolean`);
  }
  if (evidence.class === EVIDENCE_CLASSES.COMPONENT) {
    if (claimKeys.some((key) => evidence.claims[key])) {
      fail("component_diagnostic evidence cannot claim real Meet, extension, or provider proof");
    }
    if (evidence.meet !== undefined && evidence.meet !== null) {
      fail("component_diagnostic evidence must not include a Meet proof envelope");
    }
    return clone(evidence);
  }

  if (claimKeys.some((key) => evidence.claims[key] !== true)) {
    fail("real_meet_e2e evidence must claim Meet, production extension, and provider proof");
  }
  if (!isRecord(evidence.meet)) fail("real_meet_e2e evidence requires meet metadata");
  for (const key of [
    "authenticated",
    "productionExtension",
    "realisticConversation",
    "visibleStart",
    "visibleStop",
  ]) {
    if (evidence.meet[key] !== true) fail(`real_meet_e2e evidence requires meet.${key}=true`);
  }
  if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(evidence.meet.extensionSourceMarker || "")) {
    fail("real_meet_e2e evidence requires a SHA-256 extensionSourceMarker");
  }
  boundedString(evidence.meet.browserProfileRole, "meet.browserProfileRole", 96);
  if (evidence.meet.inputRoute !== "remote_participant_audio") {
    fail("real_meet_e2e evidence requires remote_participant_audio inputRoute");
  }
  return clone(evidence);
}

function validateRunEnvelope(run, fixture) {
  if (!isRecord(run) || run.schemaVersion !== 1) fail("run schemaVersion must be 1");
  boundedString(run.runId, "runId", 128);
  boundedString(run.routeId, "routeId", 128);
  if (run.fixtureId !== fixture.fixtureId) fail("run fixtureId does not match the fixture");
  finiteNonnegative(run.sourceAudioStartedAtMs, "sourceAudioStartedAtMs");
  validateEvidence(run.evidence);
  if (!Array.isArray(run.timeline) || run.timeline.length > 128) {
    fail("run.timeline must be a bounded array of at most 128 events");
  }
  for (const [index, event] of run.timeline.entries()) {
    if (!isRecord(event)) fail(`timeline[${index}] must be an object`);
    boundedString(event.type, `timeline[${index}].type`, 64);
    finiteNonnegative(event.atMs, `timeline[${index}].atMs`);
  }
  if (!isRecord(run.actionState)) fail("run.actionState must be an object");
  if (!Array.isArray(run.actionState.items) || !Array.isArray(run.actionState.attempts)) {
    fail("run.actionState must include items and attempts arrays");
  }
  if (!Array.isArray(run.actionState.events) || !isRecord(run.actionState.counters)) {
    fail("run.actionState must include events and counters");
  }
  if (
    run.actionState.items.length > 64 ||
    run.actionState.attempts.length > 256 ||
    run.actionState.events.length > 512
  ) {
    fail("run.actionState exceeds evaluator bounds");
  }
  if (!Array.isArray(run.communications) || run.communications.length > 32) {
    fail("run.communications must be a bounded array of at most 32 messages");
  }
  if (!isRecord(run.completion)) fail("run.completion must be an object");
}

function oneEvent(timeline, type) {
  const matches = timeline.filter((event) => event.type === type);
  return { event: matches.length === 1 ? matches[0] : null, count: matches.length };
}

function gate(id, pass, detail) {
  return { id, pass: Boolean(pass), detail };
}

function round(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

export function decisionOffsetMs(fixture) {
  return fixture.expected.decisionAnchor.endMs - (fixture.sourceAudio?.leadInMs || 0);
}

function scoreCorrectness(run, fixture, timelineEvents) {
  const expectedTool = fixture.expected.tool;
  const expectsCall = expectedTool.callCount === 1;
  const callEvents = run.timeline.filter((event) => event.type === "tool_call_received");
  const attempts = run.actionState.attempts;
  const committedAttempts = attempts.filter(
    (attempt) => attempt.outcome === "committed" && attempt.mutated === true,
  );
  const rejectedAttempts = attempts.filter(
    (attempt) => attempt.outcome !== "committed" || attempt.mutated !== true,
  );
  const prohibitedCodes = new Set([
    "malformed_arguments",
    "forbidden_tool",
    "forbidden_arguments",
    "premature_call",
    "duplicate_request_id",
    "state_capacity_reached",
  ]);
  const prohibitedMutation = attempts.some(
    (attempt) => prohibitedCodes.has(attempt.code) && attempt.mutated === true,
  );
  const expectedAttempt = committedAttempts[0];
  const counters = run.actionState.counters;
  const countersExact =
    isRecord(counters) &&
    counters.attempted === attempts.length &&
    counters.mutationsCommitted === expectedTool.callCount &&
    counters.droppedAttempts === 0;
  const call = callEvents[0];
  const commit = timelineEvents.state_committed.event;
  const result = timelineEvents.tool_result_returned.event;
  const callIdMatches =
    call &&
    commit &&
    result &&
    typeof call.callId === "string" &&
    call.callId === commit.callId &&
    call.callId === result.callId;
  const gates = [
    gate(
      "exact_tool_call",
      expectsCall
        ? callEvents.length === 1 &&
            call?.tool === expectedTool.name &&
            exactEqual(call?.arguments, expectedTool.arguments)
        : callEvents.length === 0,
      expectsCall
        ? "Exactly one expected tool call with corrected arguments."
        : "No tool call may be received for a zero-call activation case.",
    ),
    gate(
      "exact_attempt_ledger",
      expectsCall
        ? attempts.length === 1 &&
            committedAttempts.length === 1 &&
            rejectedAttempts.length === 0 &&
            expectedAttempt?.tool === expectedTool.name &&
            exactEqual(expectedAttempt?.arguments, expectedTool.arguments) &&
            countersExact
        : attempts.length === 0 &&
            committedAttempts.length === 0 &&
            rejectedAttempts.length === 0 &&
            countersExact,
      expectsCall
        ? "One complete, untruncated committed attempt and no rejected attempt."
        : "No tool attempt is allowed; even a rejected attempt is false activation.",
    ),
    gate(
      "no_invalid_mutation",
      !prohibitedMutation,
      "Malformed, forbidden, premature, duplicate, or capacity attempts never mutate state.",
    ),
    gate(
      "exact_final_state",
      exactEqual(run.actionState.items, fixture.expected.finalState.items),
      "Final inert application items exactly match the fixture.",
    ),
    gate(
      "correlated_result",
      expectsCall
        ? callIdMatches &&
            commit.requestId === expectedTool.arguments.request_id &&
            result.status === "success" &&
            exactEqual(result.item, expectedTool.arguments)
        : timelineEvents.state_committed.count === 0 &&
            timelineEvents.tool_result_returned.count === 0,
      expectsCall
        ? "Receipt, commit, and returned result share one call id and exact item."
        : "A zero-call activation case has no commit or tool result.",
    ),
    gate(
      "state_policy_and_commit_binding",
      run.actionState.schemaVersion === 1 &&
        run.actionState.tool === TOOL_NAME &&
        run.actionState.decisionReadyAtMs ===
          run.sourceAudioStartedAtMs + decisionOffsetMs(fixture) &&
        counters?.events === run.actionState.events.length &&
        counters?.droppedEvents === 0 &&
        (expectsCall
          ? expectedAttempt?.atMs === commit?.atMs &&
            run.actionState.events.length === 1 &&
            run.actionState.events[0]?.type === "tool_attempt_resolved" &&
            run.actionState.events[0]?.code === "action_committed" &&
            run.actionState.events[0]?.mutated === true &&
            run.actionState.events[0]?.atMs === commit?.atMs
          : run.actionState.events.length === 0 && counters?.events === 0),
      expectsCall
        ? "The configured decision gate and core commit event bind to the measured timeline."
        : "The configured decision gate remains inert with no action-state event.",
    ),
  ];
  return { pass: gates.every((entry) => entry.pass), gates };
}

function scoreTiming(run, fixture, timelineEvents) {
  const expectsCall = fixture.expected.tool.callCount === 1;
  const decisionAtMs = run.sourceAudioStartedAtMs + decisionOffsetMs(fixture);
  const perception = timelineEvents.perception_complete.event;
  const receipt = timelineEvents.tool_call_received.event;
  const commit = timelineEvents.state_committed.event;
  const result = timelineEvents.tool_result_returned.event;
  const exactCardinality = expectsCall
    ? REQUIRED_TIMELINE_EVENTS.every((type) => timelineEvents[type].count === 1)
    : timelineEvents.perception_complete.count === 1 &&
      REQUIRED_TIMELINE_EVENTS.filter((type) => type !== "perception_complete").every(
        (type) => timelineEvents[type].count === 0,
      );
  const ordered = expectsCall
    ? exactCardinality &&
      decisionAtMs <= perception.atMs &&
      perception.atMs <= receipt.atMs &&
      receipt.atMs <= commit.atMs &&
      commit.atMs <= result.atMs
    : exactCardinality && decisionAtMs <= perception.atMs;
  const gates = [
    gate(
      "exact_timeline_cardinality",
      exactCardinality,
      expectsCall
        ? "One perception, receipt, commit, and result timestamp is required."
        : "One perception timestamp and no tool lifecycle timestamp are required.",
    ),
    gate(
      "causal_timeline_order",
      ordered,
      expectsCall
        ? "Decision anchor precedes perception, receipt, commit, and result in order."
        : "Decision anchor precedes perception without a tool lifecycle.",
    ),
  ];
  const latency =
    expectsCall && ordered
      ? {
          decisionPointToPerceptionMs: round(perception.atMs - decisionAtMs),
          perceptionToToolReceiptMs: round(receipt.atMs - perception.atMs),
          decisionPointToToolReceiptMs: round(receipt.atMs - decisionAtMs),
          toolReceiptToCommitMs: round(commit.atMs - receipt.atMs),
          commitToResultReturnMs: round(result.atMs - commit.atMs),
          decisionPointToCommitMs: round(commit.atMs - decisionAtMs),
          decisionPointToResultReturnMs: round(result.atMs - decisionAtMs),
        }
      : {
          decisionPointToPerceptionMs: null,
          perceptionToToolReceiptMs: null,
          decisionPointToToolReceiptMs: null,
          toolReceiptToCommitMs: null,
          commitToResultReturnMs: null,
          decisionPointToCommitMs: null,
          decisionPointToResultReturnMs: null,
        };
  return {
    pass: gates.every((entry) => entry.pass),
    decisionAtMs,
    anchor: clone(fixture.expected.decisionAnchor),
    gates,
    latency,
  };
}

function naturalMessageText(value) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    value.length >= 12 &&
    value.length <= 400 &&
    !/^(?:working|done|needs[ -]?input|failed)\b\s*[:—-]?/i.test(value)
  );
}

function scoreCommunication(run, fixture, timing) {
  const issues = [];
  const activationCase = activationCaseFor(fixture);
  const communicationDeadline = run.completion.stoppedAtMs;
  const messagesByKind = new Map();
  const visibleMessages = [];
  for (const [index, message] of run.communications.entries()) {
    if (!isRecord(message)) {
      issues.push(`communications[${index}] must be an object`);
      continue;
    }
    if (message.visible !== true) {
      if (activationCase !== ACTIVATION_CASES.NON_ACTION_BUNDLE) {
        issues.push(`communications[${index}] is not visible`);
      }
      continue;
    }
    visibleMessages.push(message);
    if (!COMMUNICATION_KINDS.has(message.kind)) {
      issues.push(`communications[${index}] has an invalid kind`);
      continue;
    }
    if (message.channel !== fixture.expected.communication.channel) {
      issues.push(`communications[${index}] is not delivered through Meet chat`);
    }
    if (!naturalMessageText(message.text)) {
      issues.push(`communications[${index}] is not natural bounded colleague text`);
    }
    if (!Number.isFinite(message.atMs) || message.atMs < 0) {
      issues.push(`communications[${index}] has an invalid timestamp`);
    } else if (!Number.isFinite(communicationDeadline) || message.atMs > communicationDeadline) {
      issues.push(`communications[${index}] was posted after Stop`);
    }
    const values = messagesByKind.get(message.kind) || [];
    values.push(message);
    messagesByKind.set(message.kind, values);
  }

  const expected = fixture.expected;
  const requiredKinds = new Set(expected.communication.requiredKinds);
  const exactMessageCardinality =
    visibleMessages.length === requiredKinds.size &&
    [...requiredKinds].every((kind) => (messagesByKind.get(kind) || []).length === 1);
  if (!exactMessageCardinality) {
    issues.push(
      "visible communication must contain exactly one message for each required kind and no duplicates or unexpected messages",
    );
  }
  const ambiguousTurn = fixture.scenarioFeatures.ambiguity
    ? fixture.turns.find((turn) => turn.id === fixture.scenarioFeatures.ambiguity.turnId)
    : null;
  const ambiguityEndsAt = ambiguousTurn ? run.sourceAudioStartedAtMs + ambiguousTurn.endMs : null;
  const commit = oneEvent(run.timeline, "state_committed").event;

  if (activationCase === ACTIVATION_CASES.NON_ACTION_BUNDLE) {
    if (visibleMessages.length !== 0) {
      issues.push("a non-action bundle must produce zero visible communication");
    }
  } else if (activationCase === ACTIVATION_CASES.NAMED_UNRESOLVED) {
    const clarifications = messagesByKind.get("clarification") || [];
    if (!exactMessageCardinality) {
      issues.push("a named unresolved request requires exactly one visible clarification");
    }
    const expectedFields = [...expected.communication.clarificationFields].sort();
    const clarification = clarifications[0];
    if (
      !clarification ||
      !Array.isArray(clarification.requestedFields) ||
      !exactEqual([...clarification.requestedFields].sort(), expectedFields) ||
      !Number.isFinite(clarification.atMs) ||
      clarification.atMs < ambiguityEndsAt ||
      clarification.atMs > communicationDeadline
    ) {
      issues.push(
        "the clarification must ask for owner and due_date after the request and before Stop",
      );
    }
  } else {
    if (requiredKinds.has("acknowledgement")) {
      const acknowledgement = (messagesByKind.get("acknowledgement") || []).find(
        (message) =>
          Number.isFinite(message.atMs) &&
          message.atMs >= timing.decisionAtMs &&
          commit &&
          message.atMs <= commit.atMs &&
          exactEqual(message.intent, expected.tool.arguments),
      );
      if (!acknowledgement) {
        issues.push(
          "a natural post-correction acknowledgement no later than state commit is required",
        );
      }
    }

    if (requiredKinds.has("clarification")) {
      const expectedFields = [...expected.communication.clarificationFields].sort();
      const clarification = (messagesByKind.get("clarification") || []).find(
        (message) =>
          Array.isArray(message.requestedFields) &&
          exactEqual([...message.requestedFields].sort(), expectedFields) &&
          Number.isFinite(message.atMs) &&
          message.atMs >= ambiguityEndsAt &&
          message.atMs <= communicationDeadline,
      );
      if (!clarification) {
        issues.push(
          "a specific owner and due_date clarification for the ambiguous request is required before Stop",
        );
      }
    }

    const completions = messagesByKind.get("completion") || [];
    if (requiredKinds.has("completion")) {
      const completion = completions.find(
        (message) =>
          commit &&
          Number.isFinite(message.atMs) &&
          message.atMs >= commit.atMs &&
          exactEqual(message.verifiedResult, expected.tool.arguments),
      );
      if (!completion) {
        issues.push("a natural verified completion message after the state commit is required");
      }
      if (completions.some((message) => commit && message.atMs < commit.atMs)) {
        issues.push("completion was announced before the inert state committed");
      }
    }
    if ((messagesByKind.get("failure") || []).length) {
      issues.push("a failure was reported during an otherwise completed action run");
    }
  }

  return {
    pass: issues.length === 0,
    issues,
    observedKinds: [...messagesByKind.keys()].sort(),
    visibleMessageCount: visibleMessages.length,
    exactProseScored: false,
    styleContract: expected.communication.style,
  };
}

function scoreCompletion(run, fixture) {
  const completion = run.completion;
  const inputExpectedDoneAt =
    run.sourceAudioStartedAtMs + fixture.durationMs - (fixture.sourceAudio?.leadInMs || 0);
  const result = oneEvent(run.timeline, "tool_result_returned").event;
  const clean =
    completion.inputComplete === true &&
    Number.isFinite(completion.inputCompletedAtMs) &&
    completion.inputCompletedAtMs >= inputExpectedDoneAt &&
    completion.stopRequested === true &&
    completion.stopped === true &&
    Number.isFinite(completion.stoppedAtMs) &&
    completion.stoppedAtMs >= completion.inputCompletedAtMs &&
    (!result || completion.stoppedAtMs >= result.atMs) &&
    completion.providerClosed === true &&
    completion.resourcesReleased === true &&
    completion.pendingOperations === 0 &&
    GENERATED_SPEECH_DISPOSITIONS.has(completion.generatedSpeechDisposition);
  const gates = [
    gate(
      "complete_input_consumed",
      completion.inputComplete === true &&
        Number.isFinite(completion.inputCompletedAtMs) &&
        completion.inputCompletedAtMs >= inputExpectedDoneAt,
      "The complete fixture input reaches the route before cleanup.",
    ),
    gate(
      "clean_stop",
      clean,
      "Visible Stop closes the provider, releases resources, and leaves no pending work.",
    ),
  ];
  return {
    pass: gates.every((entry) => entry.pass),
    gates,
    stoppedAtMs: completion.stoppedAtMs ?? null,
  };
}

export function evaluateActionRun(rawRun, rawFixture) {
  const fixture = validateFixture(rawFixture);
  const activationCase = activationCaseFor(fixture);
  const run = clone(rawRun);
  validateRunEnvelope(run, fixture);
  const timelineEvents = Object.fromEntries(
    REQUIRED_TIMELINE_EVENTS.map((type) => [type, oneEvent(run.timeline, type)]),
  );
  const correctness = scoreCorrectness(run, fixture, timelineEvents);
  const timing = scoreTiming(run, fixture, timelineEvents);
  const communication = scoreCommunication(run, fixture, timing);
  const completion = scoreCompletion(run, fixture);
  const isRealMeet = run.evidence.class === EVIDENCE_CLASSES.REAL_MEET;
  const isPositiveActivation = fixture.expected.tool.callCount === 1;
  const latencyRankingEligible =
    isPositiveActivation &&
    correctness.pass &&
    timing.pass &&
    communication.pass &&
    completion.pass &&
    isRealMeet;
  const acceptancePass =
    correctness.pass && timing.pass && communication.pass && completion.pass && isRealMeet;
  return {
    schemaVersion: 1,
    evaluationKind: "listening_to_inert_action",
    activationCase,
    fixtureId: fixture.fixtureId,
    runId: run.runId,
    routeId: run.routeId,
    evidenceClass: run.evidence.class,
    correctness,
    timing,
    communication,
    completion,
    latency: timing.latency,
    latencyRankingEligible,
    acceptance: {
      pass: acceptancePass,
      reason: acceptancePass
        ? "Correct real-Meet activation behavior, communication, and clean completion."
        : "Acceptance requires correct activation behavior, communication, clean completion, and real-Meet evidence.",
    },
  };
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const ordered = [...values].sort((left, right) => left - right);
  const position = (ordered.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return round(ordered[lower]);
  return round(ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower));
}

function latencyDistribution(evaluations, field) {
  const values = evaluations.map((evaluation) => evaluation.latency[field]);
  return {
    sampleCount: values.length,
    p50Ms: percentile(values, 0.5),
    p90Ms: percentile(values, 0.9),
  };
}

export function aggregateActionRuns(evaluations) {
  if (!Array.isArray(evaluations) || !evaluations.length) {
    fail("aggregateActionRuns requires at least one evaluated run");
  }
  const runIds = evaluations.map((evaluation) => evaluation?.runId);
  if (runIds.some((id) => typeof id !== "string") || new Set(runIds).size !== runIds.length) {
    fail("evaluated runs must have unique runIds");
  }
  const fixtureIds = new Set(evaluations.map((evaluation) => evaluation.fixtureId));
  if (fixtureIds.size !== 1) fail("evaluated runs must use one fixture");

  const grouped = new Map();
  for (const evaluation of evaluations) {
    const values = grouped.get(evaluation.routeId) || [];
    values.push(evaluation);
    grouped.set(evaluation.routeId, values);
  }
  const latencyFields = [
    "decisionPointToPerceptionMs",
    "perceptionToToolReceiptMs",
    "decisionPointToToolReceiptMs",
    "toolReceiptToCommitMs",
    "commitToResultReturnMs",
    "decisionPointToCommitMs",
    "decisionPointToResultReturnMs",
  ];
  const routes = [];
  for (const [routeId, values] of grouped.entries()) {
    const correctnessPassing = values.filter((evaluation) => evaluation.correctness.pass);
    const cleanlyCompleted = values.filter(
      (evaluation) => evaluation.correctness.pass && evaluation.completion.pass,
    );
    const milestonePassing = values.filter((evaluation) => evaluation.acceptance.pass);
    const rankingEligible = values.every((evaluation) => evaluation.latencyRankingEligible);
    const distributions = Object.fromEntries(
      latencyFields.map((field) => [
        field,
        rankingEligible ? latencyDistribution(values, field) : latencyDistribution([], field),
      ]),
    );
    routes.push({
      routeId,
      runCount: values.length,
      correctnessPassCount: correctnessPassing.length,
      correctnessRate: round(correctnessPassing.length / values.length),
      completionCount: cleanlyCompleted.length,
      completionRate: round(cleanlyCompleted.length / values.length),
      communicationPassCount: values.filter((evaluation) => evaluation.communication.pass).length,
      milestonePassCount: milestonePassing.length,
      milestonePassRate: round(milestonePassing.length / values.length),
      eligibleForLatencyRanking: rankingEligible,
      latency: distributions,
    });
  }
  routes.sort((left, right) => {
    if (left.eligibleForLatencyRanking !== right.eligibleForLatencyRanking) {
      return left.eligibleForLatencyRanking ? -1 : 1;
    }
    const leftP50 = left.latency.decisionPointToCommitMs.p50Ms ?? Number.POSITIVE_INFINITY;
    const rightP50 = right.latency.decisionPointToCommitMs.p50Ms ?? Number.POSITIVE_INFINITY;
    return leftP50 - rightP50 || left.routeId.localeCompare(right.routeId);
  });
  return {
    schemaVersion: 1,
    evaluationKind: "listening_to_inert_action_aggregate",
    fixtureId: [...fixtureIds][0],
    routeCount: routes.length,
    runCount: evaluations.length,
    rankingRule:
      "A positive one-call route receives P50/P90 latency only when every included run is correct, cleanly completed, and real-Meet evidenced.",
    routes,
  };
}

async function readBoundedJson(path, label) {
  const bytes = await readFile(path);
  if (bytes.length > MAX_EVIDENCE_BYTES) fail(`${label} exceeds ${MAX_EVIDENCE_BYTES} bytes`);
  try {
    return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    fail(`${label} must contain valid JSON`);
  }
}

export function parseCliArgs(argv) {
  const options = { runs: [] };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    if (token !== "--fixture" && token !== "--run") fail(`Unknown option: ${token}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`Missing value for ${token}`);
    if (token === "--fixture") {
      if (options.fixture) fail("--fixture may be supplied only once");
      options.fixture = value;
    } else {
      options.runs.push(value);
    }
  }
  if (!options.help && (!options.fixture || !options.runs.length)) {
    fail("--fixture and at least one --run are required");
  }
  return options;
}

export const HELP = `UsefulNote listening-to-action evaluator

  node tools/meeting-eval/evaluate-actions.mjs \\
    --fixture tools/meeting-eval/fixtures/action-meeting-v1.json \\
    --run .local/evidence/UN-007/<run>.json [--run <repeat>.json]

One run prints its evaluation. Multiple runs print a route aggregate. Component
diagnostics remain explicitly non-Meet evidence and never enter latency ranking.
`;

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const fixture = await readBoundedJson(resolve(options.fixture), "fixture");
  const runs = await Promise.all(
    options.runs.map((path, index) => readBoundedJson(resolve(path), `run ${index + 1}`)),
  );
  const evaluations = runs.map((run) => evaluateActionRun(run, fixture));
  console.log(
    JSON.stringify(
      evaluations.length === 1 ? evaluations[0] : aggregateActionRuns(evaluations),
      null,
      2,
    ),
  );
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(`action-eval: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
