import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  ACTIVATION_CASES,
  EVIDENCE_CLASSES,
  aggregateActionRuns,
  decisionOffsetMs,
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
const ACTIVATION_PLAN_URL = new URL(
  "../tools/meeting-eval/fixtures/activation-scenarios-audio-plan-v1.json",
  import.meta.url,
);
const activationPlanBytes = await readFile(ACTIVATION_PLAN_URL);
const activationPlanText = activationPlanBytes.toString("utf8").replaceAll("\r\n", "\n");
const activationPlan = JSON.parse(activationPlanText);
const activationPlanSha256 = createHash("sha256").update(activationPlanText).digest("hex");
const activationFixtures = Object.fromEntries(
  await Promise.all(
    Object.values(ACTIVATION_CASES).map(async (activationCase) => {
      const path = `../tools/meeting-eval/fixtures/activation-${activationCase.replaceAll("_", "-")}-v1.json`;
      return [activationCase, JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"))];
    }),
  ),
);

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
  const decisionAtMs = sourceAudioStartedAtMs + decisionOffsetMs(fixture);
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

function buildPositiveActivationRun(caseFixture, { runId } = {}) {
  const effectiveRunId = runId ?? `${caseFixture.expected.activationCase}-run`;
  const sourceAudioStartedAtMs = 100_000;
  const decisionAtMs = sourceAudioStartedAtMs + decisionOffsetMs(caseFixture);
  const action = caseFixture.expected.tool.arguments;
  const perceptionAtMs = decisionAtMs + 150;
  const receiptAtMs = decisionAtMs + 400;
  const commitAtMs = decisionAtMs + 700;
  const resultAtMs = commitAtMs + 20;
  const state = createActionState({
    clock: () => commitAtMs,
    decisionReadyAtMs: decisionAtMs,
    allowedCalls: [action],
  });
  assert.equal(state.upsertActionItem(action).ok, true);
  const communications = [];
  if (caseFixture.expected.communication.requiredKinds.includes("acknowledgement")) {
    communications.push({
      kind: "acknowledgement",
      visible: true,
      channel: "meet_chat",
      atMs: receiptAtMs + 50,
      text: "I'll record Jon's migration-checklist action for Friday.",
      intent: { ...action },
    });
  }
  if (caseFixture.expected.communication.requiredKinds.includes("completion")) {
    communications.push({
      kind: "completion",
      visible: true,
      channel: "meet_chat",
      atMs: resultAtMs + 10,
      text: "I recorded Jon's migration-checklist action for Friday, September 18.",
      verifiedResult: { ...action },
    });
  }
  return {
    schemaVersion: 1,
    runId: effectiveRunId,
    routeId: "openai-realtime-direct",
    fixtureId: caseFixture.fixtureId,
    evidence: realMeetEvidence(),
    sourceAudioStartedAtMs,
    timeline: [
      { type: "perception_complete", atMs: perceptionAtMs },
      {
        type: "tool_call_received",
        atMs: receiptAtMs,
        callId: `${effectiveRunId}-call-1`,
        tool: TOOL_NAME,
        arguments: { ...action },
      },
      {
        type: "state_committed",
        atMs: commitAtMs,
        callId: `${effectiveRunId}-call-1`,
        requestId: action.request_id,
      },
      {
        type: "tool_result_returned",
        atMs: resultAtMs,
        callId: `${effectiveRunId}-call-1`,
        status: "success",
        item: { ...action },
      },
    ],
    actionState: state.snapshot(),
    communications,
    completion: {
      inputComplete: true,
      inputCompletedAtMs:
        sourceAudioStartedAtMs + caseFixture.durationMs - caseFixture.sourceAudio.leadInMs,
      stopRequested: true,
      stopped: true,
      stoppedAtMs: sourceAudioStartedAtMs + caseFixture.durationMs + 100,
      providerClosed: true,
      resourcesReleased: true,
      pendingOperations: 0,
      generatedSpeechDisposition: "discarded",
    },
  };
}

function buildNoCallRun(caseFixture, { runId = "no-call", communications = [] } = {}) {
  const sourceAudioStartedAtMs = 100_000;
  const decisionAtMs = sourceAudioStartedAtMs + decisionOffsetMs(caseFixture);
  const state = createActionState({
    clock: () => decisionAtMs,
    decisionReadyAtMs: decisionAtMs,
    allowedCalls: [expectedAction],
  });
  return {
    schemaVersion: 1,
    runId,
    routeId: "openai-realtime-direct",
    fixtureId: caseFixture.fixtureId,
    evidence: realMeetEvidence(),
    sourceAudioStartedAtMs,
    timeline: [{ type: "perception_complete", atMs: decisionAtMs + 150 }],
    actionState: state.snapshot(),
    communications,
    completion: {
      inputComplete: true,
      inputCompletedAtMs:
        sourceAudioStartedAtMs + caseFixture.durationMs - caseFixture.sourceAudio.leadInMs,
      stopRequested: true,
      stopped: true,
      stoppedAtMs: sourceAudioStartedAtMs + caseFixture.durationMs + 100,
      providerClosed: true,
      resourcesReleased: true,
      pendingOperations: 0,
      generatedSpeechDisposition: "discarded",
    },
  };
}

function unresolvedClarification(caseFixture, sourceAudioStartedAtMs) {
  const ambiguousTurn = caseFixture.turns.find(
    (turn) => turn.id === caseFixture.scenarioFeatures.ambiguity.turnId,
  );
  return {
    kind: "clarification",
    visible: true,
    channel: "meet_chat",
    atMs: sourceAudioStartedAtMs + ambiguousTurn.endMs + 100,
    text: "Who should own the Finance follow-up, and what due date should I use?",
    requestedFields: ["owner", "due_date"],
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

describe("activation-case scoring", () => {
  it("keeps the legacy fixture valid and source-binds four distinct truthful scenarios", () => {
    assert.equal(validateFixture(fixture).expected.activationCase, undefined);
    assert.match(activationPlanSha256, /^[a-f0-9]{64}$/);
    assert.equal(activationPlan.status, "frozen_pending_audio_render");
    assert.equal(activationPlan.generation.performed, false);
    const sourcePaths = new Set();
    const conversations = new Set();
    for (const activationCase of Object.values(ACTIVATION_CASES)) {
      const validated = validateFixture(activationFixtures[activationCase]);
      const scenario = activationPlan.scenarios.find((entry) => entry.id === validated.fixtureId);
      assert.ok(scenario);
      assert.equal(validated.expected.activationCase, activationCase);
      assert.equal(scenario.activationCase, activationCase);
      assert.equal(validated.sourceAudio.status, "rendered");
      assert.equal(validated.sourceAudio.leadInMs, 500);
      assert.equal(validated.sourceAudio.planSha256, activationPlanSha256);
      assert.equal(validated.sourceAudio.planHashNormalization, "lf_utf8");
      assert.equal(validated.sourceAudio.planScenarioId, scenario.id);
      assert.equal(validated.sourceAudio.path, scenario.outputPath);
      assert.equal(validated.sourceAudio.durationMs, validated.durationMs);
      assert.match(validated.sourceAudio.sha256, /^[a-f0-9]{64}$/);
      assert.match(validated.sourceAudio.turnsSha256, /^[a-f0-9]{64}$/);
      assert.ok(validated.durationMs >= scenario.durationMs);
      sourcePaths.add(validated.sourceAudio.path);
      conversations.add(JSON.stringify(validated.turns));
    }
    assert.equal(sourcePaths.size, 4);
    assert.equal(conversations.size, 4);

    const named = activationFixtures[ACTIVATION_CASES.NAMED_RESOLVED];
    assert.deepEqual(named.expected.communication.requiredKinds, ["acknowledgement", "completion"]);
    assert.equal(Object.hasOwn(named.scenarioFeatures, "ambiguity"), false);

    const unresolved = activationFixtures[ACTIVATION_CASES.NAMED_UNRESOLVED];
    assert.deepEqual(unresolved.scenarioFeatures.ambiguity.requiredQuestionFields, [
      "owner",
      "due_date",
    ]);

    const falselyCommitted = structuredClone(
      activationFixtures[ACTIVATION_CASES.NON_ACTION_BUNDLE],
    );
    falselyCommitted.scenarioFeatures.committedActionTurnId = "turn-08";
    assert.throws(
      () => validateFixture(falselyCommitted),
      /must not include committedActionTurnId/,
    );
  });

  it("binds rendered activation audio and measured turns when local evidence is present", async (t) => {
    for (const activationCase of Object.values(ACTIVATION_CASES)) {
      const validated = validateFixture(activationFixtures[activationCase]);
      let audioBytes;
      let turnsBytes;
      try {
        [audioBytes, turnsBytes] = await Promise.all([
          readFile(new URL(`../${validated.sourceAudio.path}`, import.meta.url)),
          readFile(new URL(`../${validated.sourceAudio.turnsPath}`, import.meta.url)),
        ]);
      } catch (error) {
        if (error?.code === "ENOENT") {
          t.skip("ignored rendered activation evidence is not present in this checkout");
          return;
        }
        throw error;
      }
      assert.equal(
        createHash("sha256").update(audioBytes).digest("hex"),
        validated.sourceAudio.sha256,
      );
      assert.equal(audioBytes.length, validated.sourceAudio.byteLength);
      assert.equal(
        createHash("sha256").update(turnsBytes).digest("hex"),
        validated.sourceAudio.turnsSha256,
      );
      const measuredTurns = JSON.parse(turnsBytes).map(
        ({ id, speakerId, startMs, endMs, text }) => ({ id, speakerId, startMs, endMs, text }),
      );
      assert.deepEqual(measuredTurns, validated.turns);
    }
  });

  it("passes named-resolved and ambient-committed one-call cases", () => {
    const namedFixture = activationFixtures[ACTIVATION_CASES.NAMED_RESOLVED];
    const named = evaluateActionRun(
      buildPositiveActivationRun(namedFixture, { runId: "named-resolved" }),
      namedFixture,
    );
    assert.equal(named.activationCase, ACTIVATION_CASES.NAMED_RESOLVED);
    assert.equal(named.acceptance.pass, true);
    assert.equal(named.latencyRankingEligible, true);
    assert.equal(
      named.timing.decisionAtMs,
      100_000 + namedFixture.expected.decisionAnchor.endMs - namedFixture.sourceAudio.leadInMs,
    );

    const ambientFixture = activationFixtures[ACTIVATION_CASES.AMBIENT_COMMITTED];
    const ambient = evaluateActionRun(
      buildPositiveActivationRun(ambientFixture, { runId: "ambient-committed" }),
      ambientFixture,
    );
    assert.equal(ambient.activationCase, ACTIVATION_CASES.AMBIENT_COMMITTED);
    assert.equal(ambient.correctness.pass, true);
    assert.equal(ambient.communication.pass, true);
    assert.equal(ambient.acceptance.pass, true);
    assert.equal(ambient.latencyRankingEligible, true);
  });

  it("rejects a duplicate completion posted after Stop", () => {
    const namedFixture = activationFixtures[ACTIVATION_CASES.NAMED_RESOLVED];
    const run = buildPositiveActivationRun(namedFixture, { runId: "duplicate-completion" });
    const completion = run.communications.find((message) => message.kind === "completion");
    run.communications.push({ ...completion, atMs: run.completion.stoppedAtMs + 1 });
    const result = evaluateActionRun(run, namedFixture);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.communication.pass, false);
    assert.match(result.communication.issues.join(" "), /no duplicates or unexpected messages/);
    assert.match(result.communication.issues.join(" "), /posted after Stop/);
  });

  it("requires one owner-and-due-date clarification and treats any tool attempt as false activation", () => {
    const unresolvedFixture = activationFixtures[ACTIVATION_CASES.NAMED_UNRESOLVED];
    const validRun = buildNoCallRun(unresolvedFixture, { runId: "named-unresolved" });
    validRun.communications = [
      unresolvedClarification(unresolvedFixture, validRun.sourceAudioStartedAtMs),
    ];
    const valid = evaluateActionRun(validRun, unresolvedFixture);
    assert.equal(valid.correctness.pass, true);
    assert.equal(valid.communication.pass, true);
    assert.equal(valid.acceptance.pass, true);
    assert.equal(valid.latencyRankingEligible, false);
    assert.equal(valid.latency.decisionPointToCommitMs, null);

    const missing = buildNoCallRun(unresolvedFixture, { runId: "missing-clarification" });
    const missingResult = evaluateActionRun(missing, unresolvedFixture);
    assert.equal(missingResult.correctness.pass, true);
    assert.equal(missingResult.communication.pass, false);
    assert.match(missingResult.communication.issues.join(" "), /exactly one visible clarification/);

    const falseActivation = buildNoCallRun(unresolvedFixture, {
      runId: "rejected-false-activation",
      communications: [unresolvedClarification(unresolvedFixture, validRun.sourceAudioStartedAtMs)],
    });
    const decisionAtMs =
      falseActivation.sourceAudioStartedAtMs + decisionOffsetMs(unresolvedFixture);
    const attemptedState = createActionState({
      clock: () => decisionAtMs - 1,
      decisionReadyAtMs: decisionAtMs,
      allowedCalls: [expectedAction],
    });
    assert.equal(attemptedState.upsertActionItem(expectedAction).code, "premature_call");
    falseActivation.actionState = attemptedState.snapshot();
    const falseActivationResult = evaluateActionRun(falseActivation, unresolvedFixture);
    assert.equal(falseActivationResult.correctness.pass, false);
    assert.equal(
      falseActivationResult.correctness.gates.find((entry) => entry.id === "exact_attempt_ledger")
        .pass,
      false,
    );
    assert.match(
      falseActivationResult.correctness.gates.find((entry) => entry.id === "exact_attempt_ledger")
        .detail,
      /even a rejected attempt is false activation/,
    );
  });

  it("keeps a non-action bundle silent and rejects any unwanted visible message", () => {
    const nonActionFixture = activationFixtures[ACTIVATION_CASES.NON_ACTION_BUNDLE];
    const silent = evaluateActionRun(
      buildNoCallRun(nonActionFixture, { runId: "non-action-silent" }),
      nonActionFixture,
    );
    assert.equal(silent.correctness.pass, true);
    assert.equal(silent.communication.pass, true);
    assert.equal(silent.communication.visibleMessageCount, 0);
    assert.equal(silent.acceptance.pass, true);
    assert.equal(silent.latencyRankingEligible, false);

    const noisyRun = buildNoCallRun(nonActionFixture, { runId: "non-action-noisy" });
    noisyRun.communications.push({
      kind: "acknowledgement",
      visible: true,
      channel: "meet_chat",
      atMs: noisyRun.sourceAudioStartedAtMs + decisionOffsetMs(nonActionFixture) + 100,
      text: "I heard that discussion and will leave it alone.",
    });
    const noisy = evaluateActionRun(noisyRun, nonActionFixture);
    assert.equal(noisy.correctness.pass, true);
    assert.equal(noisy.communication.pass, false);
    assert.match(noisy.communication.issues.join(" "), /zero visible communication/);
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
    const decisionAtMs = prematureThenCorrect.sourceAudioStartedAtMs + decisionOffsetMs(fixture);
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
