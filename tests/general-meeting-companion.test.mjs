import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  GENERAL_MEETING_COMPANION_BINDING,
  GENERAL_MEETING_COMPANION_PROMPT,
  GENERAL_MEETING_COMPANION_PROMPT_SHA256,
  GENERAL_MEETING_TOOL_CATALOG,
  GENERAL_MEETING_TOOL_CATALOG_SHA256,
  canonicalJson,
  composeMeetingCompanionInstructions,
  createGeneralMeetingCompanionState,
  generalMeetingToolArgumentsEquivalent,
  sha256Value,
  validateGeneralToolArguments,
} from "../tools/action-eval/general-meeting-companion.mjs";
import {
  evaluateGeneralMeetingCompanionRun,
  expectedGeneralMeetingExecution,
  validateGeneralMeetingScenarioSuite,
} from "../tools/meeting-eval/evaluate-general-meeting-companion.mjs";

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../tools/meeting-eval/fixtures/general-meeting-companion-scenarios-v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const selectedV3Fixture = JSON.parse(
  readFileSync(
    new URL(
      "../tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const suite = validateGeneralMeetingScenarioSuite(fixture);

function scenario(id) {
  const found = suite.scenarios.find((entry) => entry.id === id);
  assert.ok(found, `missing scenario ${id}`);
  return found;
}

function completionFor(entry) {
  switch (entry.id) {
    case "named_meeting_summary":
      return "I've added the recap: release remains on track, Jon owns the release-checklist action, and the Finance renewal follow-up still needs an owner.";
    case "ambient_committed_action":
      return "I've recorded the action item for Jon to update the migration checklist by Friday.";
    case "named_multi_tool_ticket_and_workbook":
      return "I've created the Jira ticket for the spending-model review and its Spending review tracker workbook.";
    case "corrected_artifact_type":
      return "I've created the Launch readiness slide deck for the executive steering group.";
    case "named_document_request":
      return "I've created the Migration decision brief document with the four requested sections.";
    case "named_project_search":
      return "I've searched the project files for the latest migration checklist; the current inert search returned no matches.";
    default:
      return null;
  }
}

function communicationsFor(entry) {
  if (!entry.expected.activated) return [];
  if (entry.expected.communication.requiredKinds.includes("clarification")) {
    return [
      {
        kind: "clarification",
        channel: "meet_chat",
        text: "Which Jira project should I use, and what priority should the bug have?",
        atMs: 10,
      },
    ];
  }
  return [
    {
      kind: "acknowledgement",
      channel: "meet_chat",
      text: "Yes, I'll take care of that.",
      atMs: 10,
    },
    {
      kind: "completion",
      channel: "meet_chat",
      text: completionFor(entry),
      atMs: 90,
    },
  ];
}

function runFor(
  entry,
  { calls = entry.expected.calls, communications = communicationsFor(entry) } = {},
) {
  const state = createGeneralMeetingCompanionState();
  const toolCalls = [];
  const toolResults = [];
  calls.forEach((call, index) => {
    const callId = `call-${index + 1}`;
    const atMs = 20 + index * 20;
    toolCalls.push({
      callId,
      name: call.name,
      applicationRequestId: call.applicationRequestId,
      arguments: structuredClone(call.arguments),
      atMs,
    });
    const result = state.invoke(call.name, call.arguments, {
      applicationRequestId: call.applicationRequestId,
    });
    assert.equal(result.ok, true, result.code);
    toolResults.push({ callId, receipt: result.receipt, atMs: atMs + 5 });
  });
  state.stop();
  return {
    schemaVersion: 1,
    scenarioId: entry.id,
    binding: structuredClone(GENERAL_MEETING_COMPANION_BINDING),
    toolCalls,
    toolResults,
    communications: structuredClone(communications),
    finalState: state.snapshot(),
    cleanup: {
      stopAttempted: true,
      stopped: true,
      resourcesReleased: true,
      stoppedAtMs: 100,
    },
  };
}

function assertStrictObjects(schema) {
  if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
    Object.values(schema.properties).forEach(assertStrictObjects);
  } else if (schema.type === "array") {
    assertStrictObjects(schema.items);
  }
}

describe("general meeting companion prompt and tool catalog", () => {
  it("binds one general answer-blind prompt and seven strict inert tools", () => {
    assert.equal(GENERAL_MEETING_TOOL_CATALOG.length, 7);
    assert.deepEqual(
      GENERAL_MEETING_TOOL_CATALOG.map((entry) => entry.name),
      [
        "create_meeting_summary",
        "upsert_action_item",
        "create_jira_ticket",
        "create_spreadsheet_workbook",
        "create_document",
        "create_presentation",
        "search_project_files",
      ],
    );
    for (const entry of GENERAL_MEETING_TOOL_CATALOG) {
      assert.equal(entry.strict, true);
      assertStrictObjects(entry.parameters);
      assert.match(entry.description, /inert|without changing/i);
      assert.equal(Object.hasOwn(entry.parameters.properties, "request_id"), false);
    }
    assert.equal(GENERAL_MEETING_COMPANION_PROMPT_SHA256.length, 64);
    assert.equal(GENERAL_MEETING_TOOL_CATALOG_SHA256.length, 64);
    assert.equal(sha256Value(GENERAL_MEETING_TOOL_CATALOG), GENERAL_MEETING_TOOL_CATALOG_SHA256);
    assert.deepEqual(GENERAL_MEETING_COMPANION_BINDING, {
      schemaVersion: 1,
      promptSha256: GENERAL_MEETING_COMPANION_PROMPT_SHA256,
      toolCatalogSha256: GENERAL_MEETING_TOOL_CATALOG_SHA256,
    });
  });

  it("listens continuously, handles activation and corrections, and speaks like a colleague", () => {
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /Listen continuously/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /directly addresses UsefulNote/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /clearly committed ambient assignment/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /latest correction/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /tentative, hypothetical, quoted, negated/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /missing information/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /dependable human colleague/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /multiple tools/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /categories minimal and distinct/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /distinct unresolved work topic/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /must not be collapsed/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /status updates, ownership facts, dates/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /corrections and negations exactly/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /accepted plan to review assigned work/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /dependency awaiting an external reply/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /separate from another is not a decision/i);
    assert.match(GENERAL_MEETING_COMPANION_PROMPT, /final action owner, recipient, and date/i);
    assert.doesNotMatch(
      GENERAL_MEETING_COMPANION_PROMPT,
      /Jon|Priya|2026-09-18|migration checklist/i,
    );
    assert.doesNotMatch(GENERAL_MEETING_COMPANION_PROMPT, /summary mode|only after.*summar/i);
  });

  it("binds a human alias and optional active role without confusing another named human", () => {
    const contextual = composeMeetingCompanionInstructions(GENERAL_MEETING_COMPANION_PROMPT, {
      meetingDate: "2026-09-13",
      participantNames: ["John", "Raj"],
      assistantAlias: "John",
      activeMeetingRole: "Marketing Expert",
    });
    assert.match(contextual, /human meeting alias is John/i);
    assert.match(contextual, /every other named participant is a different human/i);
    assert.match(contextual, /active meeting role is Marketing Expert/i);
    assert.match(contextual, /role-directed request/i);
    assert.match(contextual, /John, Raj/);
    assert.throws(
      () =>
        composeMeetingCompanionInstructions(GENERAL_MEETING_COMPANION_PROMPT, {
          meetingDate: "2026-09-13",
          participantNames: ["Raj"],
          assistantAlias: "John",
        }),
      /known participant name/,
    );
  });

  it("validates every fixture call and rejects malformed or unbounded arguments", () => {
    const examples = suite.scenarios.flatMap((entry) => entry.expected.calls);
    assert.deepEqual(
      new Set(examples.map((entry) => entry.name)),
      new Set(GENERAL_MEETING_TOOL_CATALOG.map((entry) => entry.name)),
    );
    for (const example of examples) {
      assert.equal(validateGeneralToolArguments(example.name, example.arguments).valid, true);
      const extra = { ...example.arguments, unexpected: true };
      assert.equal(validateGeneralToolArguments(example.name, extra).valid, false);
    }
    assert.equal(validateGeneralToolArguments("unknown.tool", {}).valid, false);
    assert.equal(
      validateGeneralToolArguments("upsert_action_item", {
        title: "Update checklist",
        owner: "Jon",
        due_date: "2026-02-30",
      }).valid,
      false,
    );
    assert.equal(
      validateGeneralToolArguments("search_project_files", {
        query: "checklist",
        scope: "current_project",
        max_results: 21,
      }).valid,
      false,
    );
  });

  it("accepts a grounded action-title qualifier while retaining every required detail", () => {
    const expected = {
      title: "Send the retry breakdown to Maya",
      owner: "Priya",
      due_date: "2026-09-16",
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "upsert_action_item",
        {
          title: "Send mobile retry breakdown to Maya",
          owner: "Priya",
          due_date: "2026-09-16",
        },
        expected,
      ),
      true,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "upsert_action_item",
        {
          title: "Send mobile retry breakdown",
          owner: "Priya",
          due_date: "2026-09-16",
        },
        expected,
      ),
      false,
    );
  });

  it("matches the production-25 versus staging-50 Jira constraint without requiring one prose form", () => {
    const expected = {
      project_key: "USE",
      summary: "Keep production batch size at 25",
      description: "Production imports must remain at a batch size of 25; staging can use 50.",
      issue_type: "bug",
      priority: "high",
    };
    const accepted = [
      "Production imports must stay at a batch size of twenty-five. Staging handled fifty at a time, but production did not. Mobile retry failures are separate from this issue.",
      "Production import batching is staying at 25. Staging handled 50 at a time, but production did not; mobile retries are separate.",
      "Production import batching remains at 25 even though staging handled 50 at a time.",
    ];
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_jira_ticket",
        {
          ...expected,
          summary: "Production import batch must remain at twenty-five",
          description:
            "Production imports must stay at a batch size of twenty five. Staging handled fifty at a time, but production did not.",
        },
        expected,
      ),
      true,
    );
    for (const description of accepted) {
      assert.equal(
        generalMeetingToolArgumentsEquivalent(
          "create_jira_ticket",
          { ...expected, description },
          expected,
        ),
        true,
        description,
      );
    }

    const rejected = [
      "Production import batching remains at 50 even though staging handled 25 at a time.",
      "Production import batching is allowed at 50, and staging handled 50 at a time.",
      "Production import batching remains at 25.",
      "Production import batching might remain at 25; staging handled 50 at a time.",
      "Production import batching must not remain at 25; staging handled 50 at a time.",
      "Production employee count remains at 25; staging handled 50 people at a time.",
    ];
    for (const description of rejected) {
      assert.equal(
        generalMeetingToolArgumentsEquivalent(
          "create_jira_ticket",
          { ...expected, description },
          expected,
        ),
        false,
        description,
      );
    }
  });

  it("accepts an unambiguous shortened sheet suffix inherited from the workbook name", () => {
    const expected = {
      filename: "Provider cost plan.xlsx",
      sheet_name: "Cost plan",
      purpose:
        "Track speech provider and model monthly cost estimates, owners, and trial end dates.",
      columns: ["Provider", "Model", "Monthly estimate", "Owner", "Trial end"],
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_spreadsheet_workbook",
        {
          filename: "Provider Cost Plan.xlsx",
          sheet_name: "Plan",
          purpose:
            "Track provider cost planning details including provider, model, monthly estimate, owner, and trial end date.",
          columns: ["Provider", "model", "monthly estimate", "owner", "trial end"],
        },
        expected,
      ),
      true,
    );
    for (const sheet_name of ["Cost", "Sheet", "Summary"]) {
      assert.equal(
        generalMeetingToolArgumentsEquivalent(
          "create_spreadsheet_workbook",
          { ...expected, sheet_name },
          expected,
        ),
        false,
        sheet_name,
      );
    }
  });

  it("matches grounded summary overview topic stems while rejecting topic substitution", () => {
    const expected = {
      overview: "The team reviewed speech costs, import batch sizing, and mobile retries.",
      decisions: [
        "Keep the production import batch size at 25.",
        "Review the retry breakdown before Thursday's release call.",
      ],
      action_items: [
        {
          title: "Send the retry breakdown to Maya",
          owner: "Priya",
          due_date: "2026-09-16",
        },
      ],
      unresolved_items: ["Finance confirmation of the speech-cost estimate is still pending."],
    };
    const grounded = {
      ...expected,
      overview:
        "The team reviewed provider-cost structure, production import batching, and mobile retry analysis.",
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent("create_meeting_summary", grounded, expected),
      true,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...expected,
          overview:
            "The team reviewed provider monthly estimates, import batching, and mobile retries.",
        },
        expected,
      ),
      true,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        { ...expected, overview: "The team reviewed hiring plans and office lease renewals." },
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...expected,
          overview:
            "The team reviewed speech costs, import batch sizing, desktop retries, hiring headcount, and office leases.",
        },
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...expected,
          overview: "The team reviewed sales revenue, import batching, and mobile retries.",
        },
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...expected,
          overview:
            "The team reviewed provider costs, export batching, and desktop retry analysis.",
        },
        expected,
      ),
      false,
    );
  });

  it("accepts the grounded detailed Sol overview and requires every oracle overview number", () => {
    const selectedSummary = selectedV3Fixture.expected.calls.find(
      (call) => call.name === "create_meeting_summary",
    ).arguments;
    const expected = Object.fromEntries(
      Object.entries(selectedSummary).filter(([key]) => key !== "request_id"),
    );
    const highSol = {
      overview:
        "The team reviewed provider costs, production import batching, and mobile retry analysis. Friday's mobile retry spike had 3 failures after lunch, with 2 sharing a session. The speech plan estimate is $1,200 monthly, Maya owns it, and the trial ends September 30. Staging handled 50 at a time while production remains at 25.",
      decisions: [...expected.decisions],
      action_items: expected.action_items.map((item) => ({ ...item })),
      unresolved_items: [
        "Finance confirmation of the monthly speech estimate is still pending.",
        "Banner timing is still pending Support feedback.",
        "Sign-in copy remains pending Support feedback.",
      ],
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent("create_meeting_summary", highSol, expected),
      true,
    );
    const combinedSupportDependency = {
      ...highSol,
      unresolved_items: [
        "Finance still needs to check the speech plan estimate.",
        "Support's reply is pending before the banner and sign-in copy proceed.",
      ],
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        combinedSupportDependency,
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...highSol,
          unresolved_items: [
            "Finance still needs to verify the monthly speech-provider estimate.",
            "Support's response is outstanding before the banner timing can be finalized.",
            "Support input is still pending before the sign-in copy can be finalized.",
          ],
        },
        expected,
      ),
      true,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...combinedSupportDependency,
          unresolved_items: [
            "Finance still needs to check the speech plan estimate.",
            "Banner timing is pending Support's reply.",
          ],
        },
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...combinedSupportDependency,
          unresolved_items: [
            ...combinedSupportDependency.unresolved_items,
            "Legal approval remains pending.",
          ],
        },
        expected,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...highSol,
          overview:
            "Friday's retry spike was mostly mobile. The speech plan is estimated at $1,200 per month. Staging handled import batches of 50, while production remains at 25.",
        },
        expected,
      ),
      true,
    );

    const numericTarget = {
      ...expected,
      overview: "Production import batching remains at 25.",
    };
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        { ...highSol, overview: "Production import batching remains unchanged." },
        numericTarget,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        { ...highSol, overview: "Production import batching remains at 50." },
        numericTarget,
      ),
      false,
    );
    assert.equal(
      generalMeetingToolArgumentsEquivalent(
        "create_meeting_summary",
        {
          ...highSol,
          overview: "Production import batching remains at 50 after reviewing 25.",
        },
        numericTarget,
      ),
      false,
    );
  });
});

describe("deterministic inert execution", () => {
  it("returns the same receipts and state for the same ordered calls", () => {
    const entry = scenario("named_multi_tool_ticket_and_workbook");
    const first = runFor(entry);
    const second = runFor(entry);
    assert.deepEqual(first.toolResults, second.toolResults);
    assert.deepEqual(first.finalState, second.finalState);
    assert.equal(first.finalState.counters.committed, 2);
    assert.equal(first.finalState.stopped, true);
    assert.match(first.toolResults[0].receipt.receipt_id, /^inert-[a-f0-9]{24}$/);
    assert.equal(first.toolResults[0].receipt.effect, "in_memory_only");
  });

  it("rejects duplicate request ids, malformed calls, unknown tools, and calls after stop", () => {
    const state = createGeneralMeetingCompanionState();
    const call = scenario("ambient_committed_action").expected.calls[0];
    const context = { applicationRequestId: call.applicationRequestId };
    assert.equal(state.invoke(call.name, call.arguments, context).ok, true);
    assert.equal(state.invoke(call.name, call.arguments, context).code, "duplicate_request_id");
    assert.equal(
      state.invoke("unknown.tool", {}, { applicationRequestId: "unknown-tool-001" }).code,
      "unknown_tool",
    );
    state.stop();
    assert.equal(
      state.invoke(call.name, call.arguments, {
        applicationRequestId: "ambient-action-after-stop",
      }).code,
      "runtime_stopped",
    );
    assert.deepEqual(state.snapshot().counters, { attempted: 4, committed: 1, rejected: 3 });
  });

  it("keeps canonical serialization stable across object key order", () => {
    assert.equal(
      canonicalJson({ b: 2, a: { d: 4, c: 3 } }),
      canonicalJson({ a: { c: 3, d: 4 }, b: 2 }),
    );
  });
});

describe("general meeting scenario evaluator", () => {
  it("validates a source-bound suite covering all tools and required interaction classes", () => {
    assert.equal(suite.scenarios.length, 8);
    assert.deepEqual(suite.binding, GENERAL_MEETING_COMPANION_BINDING);
    assert.ok(suite.scenarios.some((entry) => entry.expected.calls.length > 1));
    assert.ok(suite.scenarios.some((entry) => entry.activation === "ambient_commitment"));
    assert.ok(
      suite.scenarios.some((entry) => entry.expected.communication.clarificationFields.length),
    );
    assert.ok(suite.scenarios.some((entry) => entry.expected.activated === false));
    assert.ok(
      suite.scenarios.some((entry) => entry.plausibleWrongTools.includes("create_document")),
    );
  });

  it("passes every canonical single-tool, multi-tool, clarification, and non-action run", () => {
    for (const entry of suite.scenarios) {
      const result = evaluateGeneralMeetingCompanionRun(runFor(entry), fixture);
      assert.equal(result.pass, true, `${entry.id}: ${result.issues.join(", ")}`);
      assert.ok(Object.values(result.scores).every(Boolean));
    }
  });

  it("accepts grounded prose paraphrases while keeping identity fields exact", () => {
    const entry = scenario("named_meeting_summary");
    const canonical = entry.expected.calls[0];
    const paraphrased = {
      ...canonical,
      arguments: {
        overview: "The stabilized API retry keeps release readiness on track.",
        decisions: ["The release candidate remains on track."],
        action_items: [
          {
            title: "Update the release readiness checklist",
            owner: "Jon",
            due_date: "2026-09-18",
          },
        ],
        unresolved_items: ["The Finance renewal follow-up has no owner yet."],
      },
    };
    const accepted = evaluateGeneralMeetingCompanionRun(
      runFor(entry, { calls: [paraphrased] }),
      fixture,
    );
    assert.equal(accepted.pass, true, accepted.issues.join(", "));

    const wrongIdentity = structuredClone(paraphrased);
    wrongIdentity.arguments.action_items[0].owner = "Priya";
    const rejected = evaluateGeneralMeetingCompanionRun(
      runFor(entry, { calls: [wrongIdentity] }),
      fixture,
    );
    assert.equal(rejected.scores.arguments, false);
  });

  it("rejects a plausible wrong tool and a reversed multi-tool order", () => {
    const summary = scenario("named_meeting_summary");
    const wrongCall = scenario("named_document_request").expected.calls[0];
    const wrong = evaluateGeneralMeetingCompanionRun(
      runFor(summary, { calls: [wrongCall] }),
      fixture,
    );
    assert.equal(wrong.pass, false);
    assert.equal(wrong.scores.toolChoice, false);
    assert.equal(wrong.scores.falseActions, false);
    assert.ok(wrong.issues.includes("toolChoice:plausible_wrong_tool:create_document"));

    const multi = scenario("named_multi_tool_ticket_and_workbook");
    const reversed = evaluateGeneralMeetingCompanionRun(
      runFor(multi, { calls: [...multi.expected.calls].reverse() }),
      fixture,
    );
    assert.equal(reversed.scores.toolChoice, false);
    assert.equal(reversed.scores.orderAndCardinality, false);
    assert.equal(reversed.scores.arguments, false);
  });

  it("catches a superseded artifact action and a premature unresolved ticket call", () => {
    const corrected = scenario("corrected_artifact_type");
    const documentCall = scenario("named_document_request").expected.calls[0];
    const correctedResult = evaluateGeneralMeetingCompanionRun(
      runFor(corrected, { calls: [documentCall, ...corrected.expected.calls] }),
      fixture,
    );
    assert.equal(correctedResult.pass, false);
    assert.equal(correctedResult.scores.falseActions, false);
    assert.ok(correctedResult.issues.some((issue) => issue.includes("create_document")));

    const unresolved = scenario("named_unresolved_ticket");
    const jiraCall = scenario("named_multi_tool_ticket_and_workbook").expected.calls[0];
    const unresolvedResult = evaluateGeneralMeetingCompanionRun(
      runFor(unresolved, { calls: [jiraCall] }),
      fixture,
    );
    assert.equal(unresolvedResult.scores.falseActions, false);
    assert.ok(unresolvedResult.issues.includes("falseActions:tool_called_before_clarification"));
  });

  it("rejects false activation and missing or robotic communication", () => {
    const inactive = scenario("non_action_bundle");
    const falseCommunication = [
      { kind: "acknowledgement", channel: "meet_chat", text: "I will do it.", atMs: 10 },
    ];
    const falseActivation = evaluateGeneralMeetingCompanionRun(
      runFor(inactive, { communications: falseCommunication }),
      fixture,
    );
    assert.equal(falseActivation.scores.activation, false);
    assert.equal(falseActivation.scores.falseActions, false);

    const unresolved = scenario("named_unresolved_ticket");
    const missingField = evaluateGeneralMeetingCompanionRun(
      runFor(unresolved, {
        communications: [
          {
            kind: "clarification",
            channel: "meet_chat",
            text: "Which project should I use?",
            atMs: 10,
          },
        ],
      }),
      fixture,
    );
    assert.equal(missingField.scores.communication, false);
    assert.ok(missingField.issues.includes("communication:clarification_omits_priority"));

    const summary = scenario("named_meeting_summary");
    const robotic = communicationsFor(summary);
    robotic[0].text = "WORKING: create_meeting_summary";
    const roboticResult = evaluateGeneralMeetingCompanionRun(
      runFor(summary, { communications: robotic }),
      fixture,
    );
    assert.equal(roboticResult.scores.communication, false);
    assert.ok(
      roboticResult.issues.includes("communication:communication_is_not_natural_meet_chat"),
    );
  });

  it("rejects generic or contradictory completion claims that are not grounded in receipts", () => {
    const summary = scenario("named_meeting_summary");
    const generic = communicationsFor(summary);
    generic[1].text = "Here's the recap.";
    const genericResult = evaluateGeneralMeetingCompanionRun(
      runFor(summary, { communications: generic }),
      fixture,
    );
    assert.equal(genericResult.scores.communication, false);

    const search = scenario("named_project_search");
    const invented = communicationsFor(search);
    invented[1].text = "I searched the project files and found five migration checklist matches.";
    const inventedResult = evaluateGeneralMeetingCompanionRun(
      runFor(search, { communications: invented }),
      fixture,
    );
    assert.equal(inventedResult.scores.communication, false);
  });

  it("requires exact deterministic receipts, final state, and clean bounded Stop", () => {
    const entry = scenario("named_project_search");
    const badReceipt = runFor(entry);
    badReceipt.toolResults[0].receipt.result.matches.push({ path: "invented.txt" });
    const receiptResult = evaluateGeneralMeetingCompanionRun(badReceipt, fixture);
    assert.equal(receiptResult.scores.arguments, false);

    const badCleanup = runFor(entry);
    badCleanup.cleanup.resourcesReleased = false;
    badCleanup.cleanup.stoppedAtMs = 15;
    const cleanupResult = evaluateGeneralMeetingCompanionRun(badCleanup, fixture);
    assert.equal(cleanupResult.scores.cleanup, false);
    assert.ok(cleanupResult.issues.includes("cleanup:activity_after_stop"));

    const badState = runFor(entry);
    badState.finalState.records.searches.length = 0;
    const stateResult = evaluateGeneralMeetingCompanionRun(badState, fixture);
    assert.equal(stateResult.scores.finalState, false);
  });

  it("fails closed when paired prompt or catalog binding drifts", () => {
    const entry = scenario("named_meeting_summary");
    const driftedRun = runFor(entry);
    driftedRun.binding.promptSha256 = "0".repeat(64);
    const result = evaluateGeneralMeetingCompanionRun(driftedRun, fixture);
    assert.equal(result.pass, false);
    assert.match(result.issues[0], /^malformed_run:run binding/);

    const driftedFixture = structuredClone(fixture);
    driftedFixture.binding.toolCatalogSha256 = "f".repeat(64);
    const fixtureResult = evaluateGeneralMeetingCompanionRun(runFor(entry), driftedFixture);
    assert.equal(fixtureResult.pass, false);
    assert.match(fixtureResult.issues[0], /tool-catalog hash/);
  });

  it("derives the expected stopped state from the shared tool runtime", () => {
    const entry = scenario("named_multi_tool_ticket_and_workbook");
    const expected = expectedGeneralMeetingExecution(entry);
    assert.equal(expected.calls.length, 2);
    assert.equal(expected.finalState.stopped, true);
    assert.equal(expected.finalState.counters.committed, 2);
  });
});
