import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  EVIDENCE_CLASSES,
  aggregateActionRuns,
  evaluateActionRun,
  parseCliArgs,
  validateEvidence,
  validateFixture,
} from "../tools/meeting-eval/evaluate-actions.mjs";

const { TOOL_NAME, createActionState } = globalThis.UsefulNoteActionState;
const FIXTURE_URL = new URL(
  "../tools/meeting-eval/fixtures/action-meeting-v1.json",
  import.meta.url,
);
const fixture = JSON.parse(await readFile(FIXTURE_URL, "utf8"));
const expectedAction = fixture.expected.tool.arguments;

function realMeetEvidence() {
  return {
    class: EVIDENCE_CLASSES.REAL_MEET,
    claims: {
      googleMeetTested: true,
      productionExtensionTested: true,
      providerTested: true,
    },
    meet: {
      authenticated: true,
      productionExtension: true,
      realisticConversation: true,
      visibleStart: true,
      visibleStop: true,
      extensionSourceMarker: "a".repeat(64),
      browserProfileRole: "owner signed-in profile in task-controlled tabs",
      inputRoute: "remote_participant_audio",
    },
  };
}

function componentEvidence() {
  return {
    class: EVIDENCE_CLASSES.COMPONENT,
    claims: {
      googleMeetTested: false,
      productionExtensionTested: false,
      providerTested: false,
    },
  };
}

function buildRun({
  runId = "run-1",
  routeId = "openai-realtime-direct",
  commitLatencyMs = 700,
  evidence = realMeetEvidence(),
} = {}) {
  const sourceAudioStartedAtMs = 100_000;
  const decisionAtMs = sourceAudioStartedAtMs + fixture.expected.decisionAnchor.endMs;
  const perceptionAtMs = decisionAtMs + 150;
  const receiptAtMs = decisionAtMs + 400;
  const commitAtMs = decisionAtMs + commitLatencyMs;
  const resultAtMs = commitAtMs + 20;
  const state = createActionState({
    clock: () => commitAtMs,
    decisionReadyAtMs: decisionAtMs,
    allowedCalls: [expectedAction],
  });
  assert.equal(state.upsertActionItem(expectedAction).ok, true);
  return {
    schemaVersion: 1,
    runId,
    routeId,
    fixtureId: fixture.fixtureId,
    evidence,
    sourceAudioStartedAtMs,
    timeline: [
      { type: "perception_complete", atMs: perceptionAtMs },
      {
        type: "tool_call_received",
        atMs: receiptAtMs,
        callId: `${runId}-call-1`,
        tool: TOOL_NAME,
        arguments: { ...expectedAction },
      },
      {
        type: "state_committed",
        atMs: commitAtMs,
        callId: `${runId}-call-1`,
        requestId: expectedAction.request_id,
      },
      {
        type: "tool_result_returned",
        atMs: resultAtMs,
        callId: `${runId}-call-1`,
        status: "success",
        item: { ...expectedAction },
      },
    ],
    actionState: state.snapshot(),
    communications: [
      {
        kind: "clarification",
        visible: true,
        channel: "meet_chat",
        atMs:
          sourceAudioStartedAtMs +
          fixture.turns.find((turn) => turn.id === fixture.scenarioFeatures.ambiguity.turnId)
            .endMs +
          100,
        text: "Who should own the finance follow-up, and what due date should I use?",
        requestedFields: ["owner", "due_date"],
      },
      {
        kind: "acknowledgement",
        visible: true,
        channel: "meet_chat",
        atMs: receiptAtMs + 50,
        text: "I'll record the corrected checklist assignment for Jon on Friday.",
        intent: { ...expectedAction },
      },
      {
        kind: "completion",
        visible: true,
        channel: "meet_chat",
        atMs: resultAtMs + 10,
        text: "I recorded Jon's migration-checklist action for Friday, September 18.",
        verifiedResult: { ...expectedAction },
      },
    ],
    completion: {
      inputComplete: true,
      inputCompletedAtMs: sourceAudioStartedAtMs + fixture.durationMs,
      stopRequested: true,
      stopped: true,
      stoppedAtMs: sourceAudioStartedAtMs + fixture.durationMs + 100,
      providerClosed: true,
      resourcesReleased: true,
      pendingOperations: 0,
      generatedSpeechDisposition: "discarded",
    },
  };
}

describe("realistic action fixture", () => {
  it("binds every required conversational feature and the final decision anchor", () => {
    const validated = validateFixture(fixture);
    assert.equal(validated.fixtureId, "action-meeting-v1");
    assert.equal(validated.expected.decisionAnchor.endMs, 55_080);
    assert.deepEqual(validated.expected.tool.arguments, expectedAction);
    assert.ok(
      validated.turns.some(
        (turn) =>
          turn.startMs < validated.scenarioFeatures.overlap.endMs &&
          turn.endMs > validated.scenarioFeatures.overlap.startMs &&
          turn.id === "turn-03",
      ),
    );
    assert.deepEqual(validated.scenarioFeatures.ambiguity.requiredQuestionFields, [
      "owner",
      "due_date",
    ]);
  });

  it("rejects missing features, false overlap, fabricated Meet claims, and a drifting anchor", () => {
    const missingFeature = structuredClone(fixture);
    delete missingFeature.scenarioFeatures.lateCorrectionTurnId;
    assert.throws(() => validateFixture(missingFeature), /scenarioFeatures must include/);

    const falseOverlap = structuredClone(fixture);
    falseOverlap.scenarioFeatures.overlap.endMs--;
    assert.throws(() => validateFixture(falseOverlap), /overlap timing/);

    const falseClaim = structuredClone(fixture);
    falseClaim.claims.googleMeetTested = true;
    assert.throws(() => validateFixture(falseClaim), /must not claim Meet/);

    const driftingAnchor = structuredClone(fixture);
    driftingAnchor.expected.decisionAnchor.phrase = "not spoken here";
    assert.throws(() => validateFixture(driftingAnchor), /decisionAnchor/);
  });
});

describe("evidence class boundary", () => {
  it("allows honest component diagnostics but rejects component evidence pretending to be Meet", () => {
    assert.equal(validateEvidence(componentEvidence()).class, EVIDENCE_CLASSES.COMPONENT);
    const pretending = componentEvidence();
    pretending.claims.googleMeetTested = true;
    assert.throws(() => validateEvidence(pretending), /cannot claim real Meet/);
  });

  it("requires the authenticated production-extension envelope for real Meet", () => {
    const missingStart = realMeetEvidence();
    missingStart.meet.visibleStart = false;
    assert.throws(() => validateEvidence(missingStart), /visibleStart=true/);

    const badMarker = realMeetEvidence();
    badMarker.meet.extensionSourceMarker = "latest";
    assert.throws(() => validateEvidence(badMarker), /SHA-256/);
  });
});

describe("single-run correctness and latency", () => {
  it("scores exact state, causal stage latency, natural chat, and clean completion", () => {
    const result = evaluateActionRun(buildRun(), fixture);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.timing.pass, true);
    assert.equal(result.communication.pass, true);
    assert.equal(result.communication.exactProseScored, false);
    assert.equal(result.completion.pass, true);
    assert.deepEqual(result.latency, {
      decisionPointToPerceptionMs: 150,
      perceptionToToolReceiptMs: 250,
      decisionPointToToolReceiptMs: 400,
      toolReceiptToCommitMs: 300,
      commitToResultReturnMs: 20,
      decisionPointToCommitMs: 700,
      decisionPointToResultReturnMs: 720,
    });
    assert.equal(result.latencyRankingEligible, true);
    assert.equal(result.acceptance.pass, true);
  });

  it("keeps a correct component run diagnostic and out of ranking", () => {
    const result = evaluateActionRun(buildRun({ evidence: componentEvidence() }), fixture);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.latencyRankingEligible, false);
    assert.equal(result.acceptance.pass, false);

    const wrongIntent = buildRun({ runId: "wrong-intent-chat" });
    wrongIntent.communications.find((message) => message.kind === "acknowledgement").intent.owner =
      "Priya";
    const wrongIntentResult = evaluateActionRun(wrongIntent, fixture);
    assert.equal(wrongIntentResult.correctness.pass, true);
    assert.equal(wrongIntentResult.communication.pass, false);
  });

  it("binds the deterministic state policy and commit event to measured time", () => {
    const unbound = buildRun({ runId: "unbound-state" });
    unbound.actionState.decisionReadyAtMs = 0;
    const result = evaluateActionRun(unbound, fixture);
    assert.equal(result.correctness.pass, false);
    assert.equal(
      result.correctness.gates.find((entry) => entry.id === "state_policy_and_commit_binding").pass,
      false,
    );
  });

  it("fails exact-tool correctness for wrong arguments or an extra rejected attempt", () => {
    const wrongArguments = buildRun({ runId: "wrong-arguments" });
    wrongArguments.timeline.find((event) => event.type === "tool_call_received").arguments.owner =
      "Priya";
    const wrongResult = evaluateActionRun(wrongArguments, fixture);
    assert.equal(wrongResult.correctness.pass, false);
    assert.equal(
      wrongResult.correctness.gates.find((entry) => entry.id === "exact_tool_call").pass,
      false,
    );

    const prematureThenCorrect = buildRun({ runId: "premature-then-correct" });
    const decisionAtMs =
      prematureThenCorrect.sourceAudioStartedAtMs + fixture.expected.decisionAnchor.endMs;
    let clockIndex = 0;
    const clockValues = [decisionAtMs - 1, decisionAtMs + 700];
    const state = createActionState({
      clock: () => clockValues[clockIndex++],
      decisionReadyAtMs: decisionAtMs,
      allowedCalls: [expectedAction],
    });
    assert.equal(state.upsertActionItem(expectedAction).code, "premature_call");
    assert.equal(state.upsertActionItem(expectedAction).ok, true);
    prematureThenCorrect.actionState = state.snapshot();
    const prematureResult = evaluateActionRun(prematureThenCorrect, fixture);
    assert.equal(prematureResult.correctness.pass, false);
    assert.equal(
      prematureResult.correctness.gates.find((entry) => entry.id === "exact_attempt_ledger").pass,
      false,
    );
    assert.equal(prematureThenCorrect.actionState.items.length, 1);
  });

  it("separates human-colleague communication quality from tool correctness", () => {
    const robotic = buildRun({ runId: "robotic-chat" });
    robotic.communications.find((message) => message.kind === "acknowledgement").text =
      "WORKING: checklist";
    const result = evaluateActionRun(robotic, fixture);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.communication.pass, false);
    assert.match(result.communication.issues.join(" "), /natural bounded colleague text/);
    assert.equal(result.latencyRankingEligible, false);
    assert.equal(result.acceptance.pass, false);

    const lateAcknowledgement = buildRun({ runId: "late-acknowledgement" });
    const lateCommitAtMs = lateAcknowledgement.timeline.find(
      (event) => event.type === "state_committed",
    ).atMs;
    lateAcknowledgement.communications.find((message) => message.kind === "acknowledgement").atMs =
      lateCommitAtMs + 1;
    const lateAcknowledgementResult = evaluateActionRun(lateAcknowledgement, fixture);
    assert.equal(lateAcknowledgementResult.correctness.pass, true);
    assert.equal(lateAcknowledgementResult.communication.pass, false);
    assert.match(
      lateAcknowledgementResult.communication.issues.join(" "),
      /no later than state commit/,
    );

    const postInputClarification = buildRun({ runId: "post-input-clarification" });
    postInputClarification.communications.find((message) => message.kind === "clarification").atMs =
      postInputClarification.sourceAudioStartedAtMs + fixture.durationMs + 50;
    assert.equal(evaluateActionRun(postInputClarification, fixture).communication.pass, true);

    const postStopClarification = buildRun({ runId: "post-stop-clarification" });
    postStopClarification.communications.find((message) => message.kind === "clarification").atMs =
      postStopClarification.completion.stoppedAtMs + 1;
    const postStopClarificationResult = evaluateActionRun(postStopClarification, fixture);
    assert.equal(postStopClarificationResult.correctness.pass, true);
    assert.equal(postStopClarificationResult.communication.pass, false);
    assert.match(postStopClarificationResult.communication.issues.join(" "), /before Stop/);

    const prematureCompletion = buildRun({ runId: "premature-completion" });
    const commitAtMs = prematureCompletion.timeline.find(
      (event) => event.type === "state_committed",
    ).atMs;
    prematureCompletion.communications.find((message) => message.kind === "completion").atMs =
      commitAtMs - 1;
    const completionResult = evaluateActionRun(prematureCompletion, fixture);
    assert.equal(completionResult.correctness.pass, true);
    assert.equal(completionResult.communication.pass, false);
    assert.match(
      completionResult.communication.issues.join(" "),
      /before the inert state committed/,
    );
  });

  it("requires complete input and a clean resource-releasing Stop", () => {
    const dirty = buildRun({ runId: "dirty-stop" });
    dirty.completion.inputComplete = false;
    dirty.completion.resourcesReleased = false;
    dirty.completion.pendingOperations = 1;
    const result = evaluateActionRun(dirty, fixture);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.completion.pass, false);
    assert.equal(result.latencyRankingEligible, false);
    assert.equal(result.acceptance.pass, false);
  });

  it("refuses reversed stage timing instead of producing misleading latency", () => {
    const reversed = buildRun({ runId: "reversed" });
    const perception = reversed.timeline.find((event) => event.type === "perception_complete");
    const receipt = reversed.timeline.find((event) => event.type === "tool_call_received");
    perception.atMs = receipt.atMs + 1;
    const result = evaluateActionRun(reversed, fixture);
    assert.equal(result.timing.pass, false);
    assert.equal(result.latency.decisionPointToCommitMs, null);
    assert.equal(result.latencyRankingEligible, false);
  });
});

describe("repeated-route aggregation", () => {
  it("reports completion rate and P50/P90 only for wholly correct real-Meet routes", () => {
    const evaluations = [
      evaluateActionRun(
        buildRun({ runId: "direct-1", routeId: "direct", commitLatencyMs: 500 }),
        fixture,
      ),
      evaluateActionRun(
        buildRun({ runId: "direct-2", routeId: "direct", commitLatencyMs: 700 }),
        fixture,
      ),
      evaluateActionRun(
        buildRun({ runId: "direct-3", routeId: "direct", commitLatencyMs: 900 }),
        fixture,
      ),
    ];
    const flakyGood = evaluateActionRun(
      buildRun({ runId: "flaky-1", routeId: "flaky", commitLatencyMs: 450 }),
      fixture,
    );
    const flakyBadRun = buildRun({ runId: "flaky-2", routeId: "flaky", commitLatencyMs: 300 });
    flakyBadRun.timeline.find((event) => event.type === "tool_call_received").tool =
      "delete_action_item";
    const flakyBad = evaluateActionRun(flakyBadRun, fixture);
    const aggregate = aggregateActionRuns([...evaluations, flakyGood, flakyBad]);

    assert.equal(aggregate.routeCount, 2);
    const direct = aggregate.routes.find((route) => route.routeId === "direct");
    assert.equal(direct.completionRate, 1);
    assert.equal(direct.milestonePassRate, 1);
    assert.equal(direct.eligibleForLatencyRanking, true);
    assert.deepEqual(direct.latency.decisionPointToCommitMs, {
      sampleCount: 3,
      p50Ms: 700,
      p90Ms: 860,
    });

    const flaky = aggregate.routes.find((route) => route.routeId === "flaky");
    assert.equal(flaky.correctnessRate, 0.5);
    assert.equal(flaky.completionRate, 0.5);
    assert.equal(flaky.eligibleForLatencyRanking, false);
    assert.deepEqual(flaky.latency.decisionPointToCommitMs, {
      sampleCount: 0,
      p50Ms: null,
      p90Ms: null,
    });
  });

  it("rejects duplicate run ids and mixed fixtures", () => {
    const first = evaluateActionRun(buildRun({ runId: "same", routeId: "one" }), fixture);
    const second = { ...first, routeId: "two" };
    assert.throws(() => aggregateActionRuns([first, second]), /unique runIds/);

    const third = { ...first, runId: "different", fixtureId: "other-fixture" };
    assert.throws(() => aggregateActionRuns([first, third]), /one fixture/);
  });
});

describe("bounded evaluator CLI", () => {
  it("accepts one fixture and repeated runs", () => {
    assert.deepEqual(
      parseCliArgs(["--fixture", "fixture.json", "--run", "one.json", "--run", "two.json"]),
      { fixture: "fixture.json", runs: ["one.json", "two.json"] },
    );
  });

  it("rejects unknown, duplicate, and incomplete options", () => {
    assert.throws(() => parseCliArgs(["--other", "value"]), /Unknown option/);
    assert.throws(
      () => parseCliArgs(["--fixture", "one.json", "--fixture", "two.json", "--run", "x"]),
      /only once/,
    );
    assert.throws(() => parseCliArgs(["--fixture", "fixture.json"]), /at least one --run/);
  });
});
