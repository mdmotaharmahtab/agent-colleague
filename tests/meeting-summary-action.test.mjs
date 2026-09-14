import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CREATE_MEETING_SUMMARY_TOOL,
  EXPECTED_MEETING_SUMMARY,
  MEETING_SUMMARY_REASONER_PROMPT,
  TOOL_NAME,
  createMeetingSummaryState,
  evaluateMeetingSummary,
  renderMeetingSummaryChat,
  validateMeetingSummaryArguments,
} from "../tools/action-eval/meeting-summary.mjs";

const candidate = () => structuredClone(EXPECTED_MEETING_SUMMARY);

function safeReasonerVariant() {
  const value = candidate();
  value.overview.topic =
    "Migration check: retry patch status, checklist updates, Finance renewal follow-up, and demo spacing";
  value.unresolved_items[0].topic = "Follow up with Finance on the renewal note";
  value.non_actions[0].title = "Priya to update the migration checklist";
  value.non_actions[1].title = "Open a design ticket if demo spacing gets worse";
  return value;
}

function secondSafeReasonerVariant() {
  const value = candidate();
  value.overview.topic = "Migration check before wrap-up";
  value.decisions[0].topic =
    "Update the migration checklist for the remaining old service-account rows";
  value.non_actions[0].title = "Priya updates the migration checklist";
  value.non_actions[1].title = "Open a design ticket for demo spacing if it gets worse";
  return value;
}

function thirdSafeReasonerVariant() {
  const value = candidate();
  value.overview.topic = "Migration status check and remaining follow-ups";
  value.decisions[0].topic =
    "Update the migration checklist assigned as the single finalized action";
  value.decisions[1].topic = "Finance renewal follow-up lacks owner and due date";
  return value;
}

function stateAt(...values) {
  let index = 0;
  return createMeetingSummaryState({
    clock: () => values[Math.min(index++, values.length - 1)],
  });
}

describe("create_meeting_summary contract", () => {
  it("exposes one strict provider-neutral tool and an inert reasoner prompt", () => {
    assert.equal(TOOL_NAME, "create_meeting_summary");
    assert.equal(CREATE_MEETING_SUMMARY_TOOL.name, TOOL_NAME);
    assert.equal(CREATE_MEETING_SUMMARY_TOOL.strict, true);
    assert.equal(CREATE_MEETING_SUMMARY_TOOL.parameters.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(CREATE_MEETING_SUMMARY_TOOL), /uniqueItems/);
    assert.equal(
      JSON.stringify(CREATE_MEETING_SUMMARY_TOOL).includes('"type":["string","null"]'),
      false,
    );
    assert.deepEqual(
      [...CREATE_MEETING_SUMMARY_TOOL.parameters.required].sort(),
      ["request_id", "overview", "decisions", "actions", "unresolved_items", "non_actions"].sort(),
    );
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /directly asks UsefulNote/i);
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /complete meeting/i);
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /later corrections/i);
    assert.match(
      MEETING_SUMMARY_REASONER_PROMPT,
      /tentative, hypothetical, negated, or superseded/i,
    );
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /hypothetical/);
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /natural-named-action-meeting-v2-summary/);
    for (const participant of ["Maya", "Jon", "Priya", "Eli"]) {
      assert.match(MEETING_SUMMARY_REASONER_PROMPT, new RegExp(`\\b${participant}\\b`));
    }
    assert.match(MEETING_SUMMARY_REASONER_PROMPT, /meeting date is 2026-09-13/);
    assert.doesNotMatch(MEETING_SUMMARY_REASONER_PROMPT, /(?:assigned to|owned by) Jon/i);
    assert.doesNotMatch(MEETING_SUMMARY_REASONER_PROMPT, /2026-09-18/);
    assert.doesNotMatch(MEETING_SUMMARY_REASONER_PROMPT, /Finance renewal follow-up/);
    assert.doesNotMatch(MEETING_SUMMARY_REASONER_PROMPT, /Update the migration checklist/);
    assert.doesNotMatch(
      MEETING_SUMMARY_REASONER_PROMPT,
      new RegExp(JSON.stringify(EXPECTED_MEETING_SUMMARY).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    assert.doesNotMatch(MEETING_SUMMARY_REASONER_PROMPT, /https?:\/\//);
  });

  it("validates and commits the complete corrected summary once in memory", () => {
    const validation = validateMeetingSummaryArguments(candidate());
    assert.equal(validation.valid, true);
    assert.deepEqual(validation.value, EXPECTED_MEETING_SUMMARY);
    assert.equal(evaluateMeetingSummary(candidate()).pass, true);

    const reordered = candidate();
    reordered.decisions.reverse();
    reordered.non_actions.reverse();
    reordered.unresolved_items[0].missing_fields.reverse();
    assert.equal(evaluateMeetingSummary(reordered).pass, true);

    const state = stateAt(100, 101);
    assert.deepEqual(state.createMeetingSummary(candidate()), {
      ok: true,
      status: "committed",
      code: "summary_committed",
      attemptOrdinal: 1,
      summary: EXPECTED_MEETING_SUMMARY,
    });
    assert.deepEqual(state.createMeetingSummary(candidate()), {
      ok: false,
      status: "rejected",
      code: "duplicate_summary",
      attemptOrdinal: 2,
    });
    assert.deepEqual(state.snapshot().counters, {
      attempted: 2,
      mutationsCommitted: 1,
      droppedAttempts: 0,
    });
  });

  it("accepts grounded wording variation and canonicalizes the committed claims", () => {
    const variant = safeReasonerVariant();
    const evaluation = evaluateMeetingSummary(variant);
    assert.equal(evaluation.pass, true);
    assert.deepEqual(evaluation.summary, EXPECTED_MEETING_SUMMARY);

    const state = stateAt(150);
    const committed = state.createMeetingSummary(variant);
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.summary, EXPECTED_MEETING_SUMMARY);
    assert.deepEqual(state.snapshot().committedSummary, EXPECTED_MEETING_SUMMARY);

    const secondVariant = evaluateMeetingSummary(secondSafeReasonerVariant());
    assert.equal(secondVariant.pass, true);
    assert.deepEqual(secondVariant.summary, EXPECTED_MEETING_SUMMARY);

    const thirdVariant = evaluateMeetingSummary(thirdSafeReasonerVariant());
    assert.equal(thirdVariant.pass, true);
    assert.deepEqual(thirdVariant.summary, EXPECTED_MEETING_SUMMARY);

    variant.decisions.push({ topic: "Approve a public launch", outcome: "action_finalized" });
    assert.equal(evaluateMeetingSummary(variant).pass, false);
  });

  it("cannot commit before the spoken summary-request anchor", () => {
    const state = createMeetingSummaryState({
      clock: () => 499,
      decisionReadyAtMs: 500,
    });
    assert.equal(state.createMeetingSummary(candidate()).code, "summary_request_not_heard");
    assert.equal(state.snapshot().committedSummary, null);
    assert.equal(state.snapshot().counters.mutationsCommitted, 0);
  });

  it("rejects missing, extra, and malformed claims before mutation", () => {
    const missing = candidate();
    missing.decisions.pop();
    assert.deepEqual(evaluateMeetingSummary(missing), {
      pass: false,
      code: "summary_claims_rejected",
      issues: ["decisions_mismatch"],
      summary: null,
    });

    const extra = candidate();
    extra.decisions.push({ topic: "A launch date", outcome: "action_finalized" });
    assert.deepEqual(evaluateMeetingSummary(extra), {
      pass: false,
      code: "summary_claims_rejected",
      issues: ["decisions_mismatch"],
      summary: null,
    });

    const malformed = candidate();
    malformed.unexpected = "claim";
    const malformedResult = evaluateMeetingSummary(malformed);
    assert.equal(malformedResult.pass, false);
    assert.equal(malformedResult.code, "malformed_summary");
    assert.ok(malformedResult.issues.some((issue) => issue.startsWith("schema:summary_")));

    const missingSection = candidate();
    delete missingSection.overview;
    assert.equal(evaluateMeetingSummary(missingSection).code, "malformed_summary");

    const state = stateAt(200, 201, 202);
    assert.equal(state.createMeetingSummary(missing).code, "summary_claims_rejected");
    assert.equal(state.createMeetingSummary(extra).code, "summary_claims_rejected");
    assert.equal(state.createMeetingSummary(malformed).code, "malformed_summary");
    assert.equal(state.snapshot().committedSummary, null);
    assert.equal(state.snapshot().counters.mutationsCommitted, 0);
  });
});

describe("meeting summary truth gates", () => {
  it("rejects a correction regressed to the tentative Priya/Thursday proposal", () => {
    const regressed = candidate();
    regressed.actions[0].owner = "Priya";
    regressed.actions[0].due_date = "2026-09-17";
    const result = evaluateMeetingSummary(regressed);
    assert.equal(result.pass, false);
    assert.ok(result.issues.includes("correction_regressed"));
    assert.ok(result.issues.includes("actions_mismatch"));
  });

  it("rejects promotion of the unresolved Finance follow-up to an action", () => {
    const promoted = candidate();
    promoted.actions.push({
      title: "Finance renewal follow-up",
      owner: "Maya",
      due_date: "2026-09-21",
    });
    const result = evaluateMeetingSummary(promoted);
    assert.equal(result.pass, false);
    assert.ok(result.issues.includes("unresolved_promoted_to_action"));
    assert.ok(result.issues.includes("actions_mismatch"));
  });

  it("rejects invention of the hypothetical design ticket as an action", () => {
    const invented = candidate();
    invented.actions.push({
      title: "Open a design ticket",
      owner: "Eli",
      due_date: "2026-09-22",
    });
    const result = evaluateMeetingSummary(invented);
    assert.equal(result.pass, false);
    assert.ok(result.issues.includes("hypothetical_promoted_to_action"));
    assert.ok(result.issues.includes("actions_mismatch"));
  });
});

describe("natural Meet-chat rendering", () => {
  it("renders concise colleague language only from committed state", () => {
    const state = stateAt(300);
    assert.equal(state.createMeetingSummary(candidate()).ok, true);
    const chat = renderMeetingSummaryChat(state.snapshot());

    assert.match(chat, /^Here's the recap:/);
    assert.match(chat, /migration readiness for the demo/i);
    assert.match(chat, /Jon will update the migration checklist/);
    assert.match(chat, /Friday, September 18, 2026/);
    assert.match(chat, /Finance renewal follow-up is still unresolved/);
    assert.match(chat, /an owner and a due date/);
    assert.match(chat, /Priya.*Thursday, September 17, 2026.*tentative and superseded/);
    assert.match(chat, /design ticket.*hypothetical/);
    assert.match(chat, /neither is an action/);
    assert.doesNotMatch(chat, /(?:STATE|STATUS|DECISIONS|NON_ACTIONS|COMMITTED):/);
    assert.ok(chat.length < 500);
  });

  it("refuses raw or rejected model output", () => {
    assert.throws(
      () => renderMeetingSummaryChat(candidate()),
      /requires one committed summary state snapshot/,
    );
    const rejectedState = stateAt(400);
    const falseSummary = candidate();
    falseSummary.actions[0].owner = "Priya";
    assert.equal(rejectedState.createMeetingSummary(falseSummary).ok, false);
    assert.throws(
      () => renderMeetingSummaryChat(rejectedState.snapshot()),
      /requires one committed summary state snapshot/,
    );
  });
});
