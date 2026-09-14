import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  EXPECTED_MEETING_SUMMARY,
  TOOL_NAME,
  createMeetingSummaryState,
  renderMeetingSummaryChat,
} from "../tools/action-eval/meeting-summary.mjs";
import {
  evaluateMeetingSummaryRun,
  validateMeetingSummaryFixture,
} from "../tools/meeting-eval/evaluate-summaries.mjs";

const fixture = JSON.parse(
  await readFile(
    new URL(
      "../tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

function buildRun() {
  const sourceAudioStartedAtMs = 100_000;
  const decisionAtMs =
    sourceAudioStartedAtMs + fixture.summaryRequest.endMs - fixture.sourceAudio.leadInMs;
  const perceptionAtMs = decisionAtMs + 100;
  const receiptAtMs = perceptionAtMs + 50;
  const commitAtMs = receiptAtMs + 25;
  const resultAtMs = commitAtMs + 10;
  const state = createMeetingSummaryState({
    clock: () => commitAtMs,
    decisionReadyAtMs: decisionAtMs,
  });
  assert.equal(state.createMeetingSummary(EXPECTED_MEETING_SUMMARY).ok, true);
  const snapshot = state.snapshot();
  return {
    schemaVersion: 1,
    taskKind: "meeting_summary",
    runId: "summary-run-1",
    routeId: "openai-live-transcribe-cascade",
    fixtureId: fixture.fixtureId,
    sourceAudioStartedAtMs,
    timeline: [
      { type: "perception_complete", atMs: perceptionAtMs },
      {
        type: "tool_call_received",
        atMs: receiptAtMs,
        callId: "summary-call-1",
        tool: TOOL_NAME,
        arguments: structuredClone(EXPECTED_MEETING_SUMMARY),
      },
      {
        type: "state_committed",
        atMs: commitAtMs,
        callId: "summary-call-1",
        requestId: EXPECTED_MEETING_SUMMARY.request_id,
        item: structuredClone(EXPECTED_MEETING_SUMMARY),
      },
      {
        type: "tool_result_returned",
        atMs: resultAtMs,
        callId: "summary-call-1",
        status: "success",
        item: structuredClone(EXPECTED_MEETING_SUMMARY),
      },
    ],
    summaryState: snapshot,
    communications: [
      {
        kind: "completion",
        visible: true,
        channel: "meet_chat",
        atMs: resultAtMs + 5,
        text: renderMeetingSummaryChat(snapshot),
        verifiedResult: structuredClone(EXPECTED_MEETING_SUMMARY),
      },
    ],
    completion: {
      inputComplete: true,
      inputCompletedAtMs:
        sourceAudioStartedAtMs + fixture.durationMs - fixture.sourceAudio.leadInMs,
      stopRequested: true,
      stopped: true,
      stoppedAtMs: sourceAudioStartedAtMs + fixture.durationMs + 100,
      providerClosed: true,
      communicationsDrained: true,
      resourcesReleased: true,
      pendingOperations: 0,
      generatedSpeechDisposition: "not_generated",
    },
    evidence: {
      class: "real_meet_e2e",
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
        inputRoute: "remote_participant_audio",
      },
    },
  };
}

describe("canonical meeting-summary fixture", () => {
  it("binds the generated WAV and directly addressed request anchor", () => {
    const validated = validateMeetingSummaryFixture(fixture);
    assert.equal(validated.fixtureId, "natural-named-summary-meeting-v1");
    assert.equal(
      validated.sourceAudio.sha256,
      "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8",
    );
    assert.equal(validated.sourceAudio.byteLength, 10_173_164);
    assert.equal(validated.durationMs, 105_970);
    assert.equal(validated.sourceAudio.leadInMs, 450);
    assert.equal(validated.summaryRequest.endMs, 105_120);
    assert.match(validated.summaryRequest.text, /UsefulNote.*summarize this meeting/i);
    assert.deepEqual(validated.expected.tool.arguments, EXPECTED_MEETING_SUMMARY);
  });
});

describe("real-Meet summary evaluation", () => {
  it("accepts one exact committed summary and explicitly excludes action ranking", () => {
    const result = evaluateMeetingSummaryRun(buildRun(), fixture);
    assert.equal(result.acceptance.pass, true);
    assert.equal(result.correctness.pass, true);
    assert.equal(result.communication.pass, true);
    assert.equal(result.timing.requestEndToCommitMs, 175);
    assert.equal(result.latencyRankingEligible, false);
    assert.equal(result.ranking.included, false);
  });

  it("rejects extra chat, a false verified result, or pre-request activity", () => {
    const extraChat = buildRun();
    extraChat.communications.push({ ...extraChat.communications[0], atMs: 205_400 });
    assert.equal(evaluateMeetingSummaryRun(extraChat, fixture).communication.pass, false);

    const falseResult = buildRun();
    falseResult.communications[0].verifiedResult.actions[0].owner = "Priya";
    assert.equal(evaluateMeetingSummaryRun(falseResult, fixture).communication.pass, false);

    const premature = buildRun();
    premature.timeline[0].atMs =
      premature.sourceAudioStartedAtMs + fixture.summaryRequest.endMs - 1;
    assert.equal(evaluateMeetingSummaryRun(premature, fixture).timing.pass, false);
  });
});
