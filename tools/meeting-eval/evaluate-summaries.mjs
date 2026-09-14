import {
  EXPECTED_MEETING_SUMMARY,
  TOOL_NAME,
  evaluateMeetingSummary,
  renderMeetingSummaryChat,
  validateMeetingSummaryArguments,
} from "../action-eval/meeting-summary.mjs";

export class MeetingSummaryEvaluationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MeetingSummaryEvaluationError";
  }
}

function fail(message) {
  throw new MeetingSummaryEvaluationError(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function boundedString(value, label, maximum = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    fail(`${label} must be a non-empty bounded string`);
  }
  return value;
}

function nonnegative(value, label) {
  if (!Number.isFinite(value) || value < 0) fail(`${label} must be non-negative`);
  return value;
}

function exactSummary(value, expected) {
  return evaluateMeetingSummary(value, expected).pass;
}

export function validateMeetingSummaryFixture(input) {
  if (!isRecord(input) || input.schemaVersion !== 1) fail("fixture schemaVersion must be 1");
  boundedString(input.fixtureId, "fixtureId", 96);
  boundedString(input.title, "title", 180);
  if (input.taskKind !== "meeting_summary") fail("fixture taskKind must be meeting_summary");
  if (input.evidenceClass !== "scripted_conversation_fixture") {
    fail("fixture evidenceClass must be scripted_conversation_fixture");
  }
  if (
    !isRecord(input.claims) ||
    input.claims.googleMeetTested !== false ||
    input.claims.productionExtensionTested !== false ||
    input.claims.providerTested !== false
  ) {
    fail("a summary fixture cannot claim live Meet, extension, or provider evidence");
  }
  if (input.timelineUnit !== "source_audio_ms") fail("timelineUnit must be source_audio_ms");
  const durationMs = nonnegative(input.durationMs, "durationMs");
  if (durationMs < 10_000 || durationMs > 120_000) fail("durationMs must be 10-120 seconds");

  const source = input.sourceAudio;
  if (!isRecord(source)) fail("sourceAudio is required");
  boundedString(source.path, "sourceAudio.path", 300);
  if (!/^[a-f0-9]{64}$/.test(source.sha256 || "")) fail("sourceAudio.sha256 is invalid");
  if (
    !Number.isSafeInteger(source.byteLength) ||
    source.byteLength < 44 ||
    source.byteLength > 24 * 1024 * 1024 ||
    source.sampleRate !== 48_000 ||
    source.channels !== 1 ||
    source.bitsPerSample !== 16 ||
    source.durationMs !== durationMs ||
    !Number.isFinite(source.leadInMs) ||
    source.leadInMs < 0 ||
    source.leadInMs >= durationMs
  ) {
    fail("sourceAudio metadata is invalid");
  }

  const request = input.summaryRequest;
  if (!isRecord(request)) fail("summaryRequest is required");
  boundedString(request.turnId, "summaryRequest.turnId", 64);
  boundedString(request.speaker, "summaryRequest.speaker", 80);
  const text = boundedString(request.text, "summaryRequest.text", 300);
  const phrase = boundedString(request.phrase, "summaryRequest.phrase", 100);
  const startMs = nonnegative(request.startMs, "summaryRequest.startMs");
  const endMs = nonnegative(request.endMs, "summaryRequest.endMs");
  if (
    endMs <= startMs ||
    endMs > durationMs ||
    !/\busefulnote\b/i.test(text) ||
    !text.toLocaleLowerCase("en-US").includes(phrase.toLocaleLowerCase("en-US"))
  ) {
    fail("summaryRequest must bind the directly addressed spoken request");
  }
  boundedString(request.definition, "summaryRequest.definition", 240);

  const tool = input.expected?.tool;
  if (!isRecord(tool) || tool.name !== TOOL_NAME || tool.callCount !== 1) {
    fail(`expected.tool must require exactly one ${TOOL_NAME}`);
  }
  const expected = validateMeetingSummaryArguments(tool.arguments);
  if (!expected.valid || !exactSummary(expected.value, EXPECTED_MEETING_SUMMARY)) {
    fail("expected.tool.arguments must contain the exact application-owned summary claims");
  }
  const communication = input.expected?.communication;
  if (
    !isRecord(communication) ||
    communication.channel !== "meet_chat" ||
    communication.kind !== "completion" ||
    communication.visibleCount !== 1
  ) {
    fail("expected.communication must require one visible Meet-chat completion");
  }
  boundedString(communication.style, "expected.communication.style", 240);
  return clone(input);
}

function validateRealMeetEvidence(evidence) {
  if (!isRecord(evidence) || evidence.class !== "real_meet_e2e") return false;
  if (
    evidence.claims?.googleMeetTested !== true ||
    evidence.claims?.productionExtensionTested !== true ||
    evidence.claims?.providerTested !== true
  ) {
    return false;
  }
  const meet = evidence.meet;
  return Boolean(
    meet?.authenticated === true &&
    meet.productionExtension === true &&
    meet.realisticConversation === true &&
    meet.visibleStart === true &&
    meet.visibleStop === true &&
    /^(?:sha256:)?[a-f0-9]{64}$/.test(meet.extensionSourceMarker || "") &&
    meet.inputRoute === "remote_participant_audio",
  );
}

function oneEvent(timeline, type) {
  const events = timeline.filter((event) => event?.type === type);
  return { count: events.length, event: events.length === 1 ? events[0] : null };
}

function naturalText(value) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return Boolean(
    text &&
    text.length <= 2000 &&
    !/^(?:working|done|needs[ _-]?input|failed|state|status)\s*[:_-]/i.test(text),
  );
}

export function evaluateMeetingSummaryRun(rawRun, rawFixture) {
  const fixture = validateMeetingSummaryFixture(rawFixture);
  const run = clone(rawRun);
  if (!isRecord(run) || run.schemaVersion !== 1) fail("run schemaVersion must be 1");
  boundedString(run.runId, "runId", 128);
  boundedString(run.routeId, "routeId", 128);
  if (run.taskKind !== "meeting_summary" || run.fixtureId !== fixture.fixtureId) {
    fail("run must match the meeting-summary fixture and task kind");
  }
  nonnegative(run.sourceAudioStartedAtMs, "sourceAudioStartedAtMs");
  if (!Array.isArray(run.timeline) || run.timeline.length > 128) fail("timeline is invalid");
  if (!isRecord(run.summaryState) || !Array.isArray(run.summaryState.attempts)) {
    fail("summaryState is invalid");
  }
  if (!Array.isArray(run.communications) || run.communications.length > 16) {
    fail("communications is invalid");
  }
  if (!isRecord(run.completion)) fail("completion is invalid");

  const expected = fixture.expected.tool.arguments;
  const decisionAtMs =
    run.sourceAudioStartedAtMs + fixture.summaryRequest.endMs - fixture.sourceAudio.leadInMs;
  const call = oneEvent(run.timeline, "tool_call_received");
  const commit = oneEvent(run.timeline, "state_committed");
  const result = oneEvent(run.timeline, "tool_result_returned");
  const perception = oneEvent(run.timeline, "perception_complete");
  const attempt = run.summaryState.attempts[0];
  const correctnessIssues = [];
  if (
    call.count !== 1 ||
    call.event?.tool !== TOOL_NAME ||
    !exactSummary(call.event?.arguments, expected)
  ) {
    correctnessIssues.push("exactly one correct create_meeting_summary call is required");
  }
  if (
    commit.count !== 1 ||
    result.count !== 1 ||
    !call.event?.callId ||
    commit.event?.callId !== call.event.callId ||
    result.event?.callId !== call.event.callId ||
    result.event?.status !== "success" ||
    !exactSummary(commit.event?.item, expected) ||
    !exactSummary(result.event?.item, expected)
  ) {
    correctnessIssues.push(
      "tool receipt, commit, and returned result must share the exact summary",
    );
  }
  if (
    run.summaryState.tool !== TOOL_NAME ||
    run.summaryState.decisionReadyAtMs !== decisionAtMs ||
    !exactSummary(run.summaryState.committedSummary, expected) ||
    run.summaryState.attempts.length !== 1 ||
    attempt?.status !== "committed" ||
    attempt?.code !== "summary_committed" ||
    attempt?.mutated !== true ||
    attempt?.atMs !== commit.event?.atMs ||
    run.summaryState.counters?.attempted !== 1 ||
    run.summaryState.counters?.mutationsCommitted !== 1 ||
    run.summaryState.counters?.droppedAttempts !== 0
  ) {
    correctnessIssues.push("the application-owned summary state must contain one exact commit");
  }

  const ordered = Boolean(
    perception.count === 1 &&
    decisionAtMs <= perception.event?.atMs &&
    perception.event.atMs <= call.event?.atMs &&
    call.event.atMs <= commit.event?.atMs &&
    commit.event.atMs <= result.event?.atMs,
  );
  const timing = {
    pass: ordered,
    requestEndAtMs: decisionAtMs,
    requestEndToCommitMs: ordered ? commit.event.atMs - decisionAtMs : null,
  };

  const communication = run.communications[0];
  const expectedChat = renderMeetingSummaryChat(
    {
      tool: TOOL_NAME,
      committedSummary: expected,
      counters: { mutationsCommitted: 1 },
    },
    expected,
  );
  const communicationIssues = [];
  if (
    run.communications.length !== 1 ||
    communication?.kind !== "completion" ||
    communication.visible !== true ||
    communication.channel !== "meet_chat" ||
    !naturalText(communication.text) ||
    communication.text !== expectedChat ||
    !exactSummary(communication.verifiedResult, expected) ||
    !Number.isFinite(communication.atMs) ||
    communication.atMs < commit.event?.atMs ||
    communication.atMs > run.completion.stoppedAtMs
  ) {
    communicationIssues.push(
      "exactly one natural, state-grounded Meet-chat completion is required after commit and before Stop",
    );
  }

  const completionPass = Boolean(
    run.completion.inputComplete === true &&
    Number.isFinite(run.completion.inputCompletedAtMs) &&
    run.completion.inputCompletedAtMs >=
      run.sourceAudioStartedAtMs + fixture.durationMs - fixture.sourceAudio.leadInMs &&
    run.completion.stopRequested === true &&
    run.completion.stopped === true &&
    run.completion.providerClosed === true &&
    run.completion.communicationsDrained === true &&
    run.completion.resourcesReleased === true &&
    run.completion.pendingOperations === 0 &&
    ["not_generated", "muted", "discarded"].includes(run.completion.generatedSpeechDisposition),
  );
  const evidencePass = validateRealMeetEvidence(run.evidence);
  const pass =
    correctnessIssues.length === 0 &&
    timing.pass &&
    communicationIssues.length === 0 &&
    completionPass &&
    evidencePass;

  return {
    schemaVersion: 1,
    evaluationKind: "inert_meeting_summary",
    taskKind: "meeting_summary",
    fixtureId: fixture.fixtureId,
    runId: run.runId,
    routeId: run.routeId,
    correctness: { pass: correctnessIssues.length === 0, issues: correctnessIssues },
    timing,
    communication: { pass: communicationIssues.length === 0, issues: communicationIssues },
    completion: { pass: completionPass },
    evidence: { pass: evidencePass },
    latencyRankingEligible: false,
    ranking: {
      included: false,
      reason: "meeting_summary_is_evaluated_separately_from_action_latency_ranking",
    },
    acceptance: { pass },
  };
}
