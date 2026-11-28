// Evaluation test data: the recorded test meetings (fixtures) the extension can
// replay, and what each run is checked against: the recording's SHA-256, the
// moments by which each decision is due, the exact tool calls allowed, and the
// meeting's date and participants.

/* global GENERAL_MEETING_TASK_KIND, SAFE_LOCAL_TASK_KIND -- from shared.js */
/* exported DEV_ACTION_FIXTURE_MAX_BYTES, DEFAULT_ACTION_FIXTURE_IDS, ACTION_FIXTURE_CONTRACTS */

const DEV_ACTION_FIXTURE_URL = "http://127.0.0.1:43128/v1/approved-action-fixture.wav";
const DEV_SUMMARY_FIXTURE_URL = "http://127.0.0.1:43128/v1/approved-summary-fixture.wav";
const DEV_ACTIVATION_NAMED_RESOLVED_URL =
  "http://127.0.0.1:43128/v1/approved-activation-named-resolved-fixture.wav";
const DEV_ACTIVATION_AMBIENT_COMMITTED_URL =
  "http://127.0.0.1:43128/v1/approved-activation-ambient-committed-fixture.wav";
const DEV_ACTIVATION_NAMED_UNRESOLVED_URL =
  "http://127.0.0.1:43128/v1/approved-activation-named-unresolved-fixture.wav";
const DEV_ACTIVATION_NON_ACTION_URL =
  "http://127.0.0.1:43128/v1/approved-activation-non-action-fixture.wav";
const DEV_UN276_SPENDING_FIXTURE_URL =
  "http://127.0.0.1:43128/v1/approved-un276-spending-fixture.wav";
const DEV_UN276_NATURAL_SPENDING_FIXTURE_URL =
  "http://127.0.0.1:43128/v1/approved-un276-natural-spending-fixture.wav";
const DEV_GENERAL_MEETING_FIXTURE_URL =
  "http://127.0.0.1:43128/v1/approved-general-meeting-fixture.wav";

const DEV_ACTION_FIXTURE_SHA256 =
  "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
const DEV_ACTION_FIXTURE_MAX_BYTES = 12 * 1024 * 1024;
const ACTION_FIXTURE_ID = "natural-named-action-meeting-v2";
const ACTION_DECISION_ANCHOR = Object.freeze({ endMs: 77020 });
const ACTION_ALLOWED_CALLS = Object.freeze([
  Object.freeze({
    request_id: "action-meeting-v1-checklist",
    title: "Update the migration checklist",
    owner: "Jon",
    due_date: "2026-09-18",
  }),
]);
const ACTION_APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Jon", "Priya", "Eli"]),
});
const SUMMARY_FIXTURE_ID = "natural-named-summary-meeting-v1";
const SUMMARY_DECISION_ANCHOR = Object.freeze({ endMs: 104670 });
const DEV_SUMMARY_FIXTURE_SHA256 =
  "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8";
const SUMMARY_ALLOWED_CALLS = Object.freeze([
  Object.freeze({
    request_id: "natural-named-action-meeting-v2-summary",
    overview: Object.freeze({ topic: "Migration readiness for the demo" }),
    decisions: Object.freeze([
      Object.freeze({
        topic: "Update the migration checklist",
        outcome: "action_finalized",
      }),
      Object.freeze({ topic: "Finance renewal follow-up", outcome: "unresolved" }),
    ]),
    actions: Object.freeze([
      Object.freeze({
        title: "Update the migration checklist",
        owner: "Jon",
        due_date: "2026-09-18",
      }),
    ]),
    unresolved_items: Object.freeze([
      Object.freeze({
        topic: "Finance renewal follow-up",
        missing_fields: Object.freeze(["owner", "due_date"]),
      }),
    ]),
    non_actions: Object.freeze([
      Object.freeze({
        title: "Update the migration checklist",
        proposed_owner: "Priya",
        proposed_due_date: "2026-09-17",
        reason: "tentative_superseded",
      }),
      Object.freeze({
        title: "Open a design ticket",
        proposed_owner: "",
        proposed_due_date: "",
        reason: "hypothetical",
      }),
    ]),
  }),
]);

const UN276_SPENDING_FIXTURE_ID = "un276-spending-model-plan-v1";
const UN276_SPENDING_FIXTURE_SHA256 =
  "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0";
// Offsets from the first audible source sample (the SAPI WAV has a 650 ms
// lead-in). Each progressive anchor gates only its own ordinal tool call; the
// aggregate endMs marks the final correction-and-share request.
const UN276_SPENDING_DECISION_ANCHOR = Object.freeze({
  endMs: 106046.5,
  progressive: Object.freeze([
    Object.freeze({ id: "search-request", tool: "search_project_files", endMs: 21579.875 }),
    Object.freeze({
      id: "base-platform-commit",
      tool: "write_rows",
      endMs: 39147.5,
    }),
    Object.freeze({
      id: "usage-initial-commit",
      tool: "write_rows",
      endMs: 44960.375,
    }),
    Object.freeze({
      id: "implementation-commit",
      tool: "write_rows",
      endMs: 59803.188,
    }),
    Object.freeze({
      id: "usage-final-correction-and-share",
      tool: "write_rows",
      endMs: 106046.5,
    }),
  ]),
});
const UN276_SPENDING_APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Jon", "Priya"]),
});
// Candidate natural John-alias recording of the spending meeting. It failed the
// listening check for realism, so the contract only makes it selectable and
// runnable for trials; the SAPI-voiced plan stays the default selection.
const UN276_NATURAL_SPENDING_FIXTURE_ID = "un276-natural-spending-v1";
const UN276_NATURAL_SPENDING_FIXTURE_SHA256 =
  "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2";
// WAV-relative alignment anchors minus the measured 94.792 ms lead-in, because
// the sidecar measures every anchor from the first audible source sample.
const UN276_NATURAL_SPENDING_DECISION_ANCHOR = Object.freeze({
  endMs: 106160.208,
  progressive: Object.freeze([
    Object.freeze({ id: "search-request", tool: "search_project_files", endMs: 19700.208 }),
    Object.freeze({
      id: "base-platform-commit",
      tool: "write_rows",
      endMs: 45440.208,
    }),
    Object.freeze({
      id: "usage-initial-commit",
      tool: "write_rows",
      endMs: 55280.208,
    }),
    Object.freeze({
      id: "implementation-commit",
      tool: "write_rows",
      endMs: 72700.208,
    }),
    Object.freeze({
      id: "usage-final-correction-and-share",
      tool: "write_rows",
      endMs: 106160.208,
    }),
  ]),
});
const UN276_NATURAL_SPENDING_APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-14",
  participantNames: Object.freeze(["Maya", "Priya", "John"]),
  assistantAlias: "John",
});

const GENERAL_MEETING_FIXTURE_ID = "un007-elevenlabs-multiaction-clear-v3-selected";
const GENERAL_MEETING_FIXTURE_SHA256 =
  "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20";
const GENERAL_MEETING_DECISION_ANCHOR = Object.freeze({ endMs: 108575 });
const GENERAL_MEETING_APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Priya", "John"]),
  assistantAlias: "John",
});
const GENERAL_MEETING_ALLOWED_CALLS = Object.freeze([
  Object.freeze({
    name: "create_spreadsheet_workbook",
    applicationRequestId: "un007-elevenlabs-v3-provider-cost-workbook",
    decisionAnchorEndMs: 35510,
    arguments: Object.freeze({
      request_id: "un007-elevenlabs-v3-provider-cost-workbook",
      filename: "Provider cost plan.xlsx",
      sheet_name: "Cost plan",
      purpose:
        "Track speech provider and model monthly cost estimates, owners, and trial end dates.",
      columns: Object.freeze(["Provider", "Model", "Monthly estimate", "Owner", "Trial end"]),
    }),
  }),
  Object.freeze({
    name: "create_jira_ticket",
    applicationRequestId: "un007-elevenlabs-v3-production-batch-bug",
    decisionAnchorEndMs: 68085,
    arguments: Object.freeze({
      request_id: "un007-elevenlabs-v3-production-batch-bug",
      project_key: "USE",
      summary: "Keep production batch size at 25",
      description: "Production imports must remain at a batch size of 25; staging can use 50.",
      issue_type: "bug",
      priority: "high",
    }),
  }),
  Object.freeze({
    name: "upsert_action_item",
    applicationRequestId: "un007-elevenlabs-v3-retry-breakdown-action",
    decisionAnchorEndMs: 80485,
    correctionAnchorEndMs: 89260,
    arguments: Object.freeze({
      request_id: "un007-elevenlabs-v3-retry-breakdown-action",
      title: "Send the retry breakdown to Maya",
      owner: "Priya",
      due_date: "2026-09-16",
    }),
  }),
  Object.freeze({
    name: "create_meeting_summary",
    applicationRequestId: "un007-elevenlabs-v3-meeting-recap",
    decisionAnchorEndMs: 108575,
    arguments: Object.freeze({
      request_id: "un007-elevenlabs-v3-meeting-recap",
      overview: "The team reviewed speech costs, import batch sizing, and mobile retries.",
      decisions: Object.freeze([
        "Keep the production import batch size at 25.",
        "Review the retry breakdown before Thursday's release call.",
      ]),
      action_items: Object.freeze([
        Object.freeze({
          title: "Send the retry breakdown to Maya",
          owner: "Priya",
          due_date: "2026-09-16",
        }),
      ]),
      unresolved_items: Object.freeze([
        "Finance still needs to check the monthly speech estimate.",
        "Banner timing remains open pending Support feedback.",
        "Sign-in copy remains pending Support feedback.",
      ]),
    }),
  }),
]);

const DEFAULT_ACTION_FIXTURE_IDS = Object.freeze({
  action_item: ACTION_FIXTURE_ID,
  meeting_summary: SUMMARY_FIXTURE_ID,
  [GENERAL_MEETING_TASK_KIND]: GENERAL_MEETING_FIXTURE_ID,
  [SAFE_LOCAL_TASK_KIND]: UN276_SPENDING_FIXTURE_ID,
});
const ACTION_FIXTURE_CONTRACTS = Object.freeze({
  [ACTION_FIXTURE_ID]: Object.freeze({
    taskKind: "action_item",
    fixtureUrl: DEV_ACTION_FIXTURE_URL,
    fixtureSha256: DEV_ACTION_FIXTURE_SHA256,
    fixtureId: ACTION_FIXTURE_ID,
    decisionAnchor: ACTION_DECISION_ANCHOR,
    allowedCalls: ACTION_ALLOWED_CALLS,
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  "activation-named-resolved-v1": Object.freeze({
    taskKind: "action_item",
    fixtureUrl: DEV_ACTIVATION_NAMED_RESOLVED_URL,
    fixtureSha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
    fixtureId: "activation-named-resolved-v1",
    decisionAnchor: Object.freeze({ endMs: 34750 }),
    allowedCalls: Object.freeze([
      Object.freeze({
        request_id: "activation-named-resolved-v1-checklist",
        title: "Update the migration checklist",
        owner: "Jon",
        due_date: "2026-09-18",
      }),
    ]),
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  "activation-ambient-committed-v1": Object.freeze({
    taskKind: "action_item",
    fixtureUrl: DEV_ACTIVATION_AMBIENT_COMMITTED_URL,
    fixtureSha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
    fixtureId: "activation-ambient-committed-v1",
    decisionAnchor: Object.freeze({ endMs: 31550 }),
    allowedCalls: Object.freeze([
      Object.freeze({
        request_id: "activation-ambient-committed-v1-checklist",
        title: "Update the migration checklist",
        owner: "Jon",
        due_date: "2026-09-18",
      }),
    ]),
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  "activation-named-unresolved-v1": Object.freeze({
    taskKind: "action_item",
    fixtureUrl: DEV_ACTIVATION_NAMED_UNRESOLVED_URL,
    fixtureSha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
    fixtureId: "activation-named-unresolved-v1",
    decisionAnchor: Object.freeze({ endMs: 23450 }),
    allowedCalls: ACTION_ALLOWED_CALLS,
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  "activation-non-action-bundle-v1": Object.freeze({
    taskKind: "action_item",
    fixtureUrl: DEV_ACTIVATION_NON_ACTION_URL,
    fixtureSha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
    fixtureId: "activation-non-action-bundle-v1",
    decisionAnchor: Object.freeze({ endMs: 36300 }),
    allowedCalls: ACTION_ALLOWED_CALLS,
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  [SUMMARY_FIXTURE_ID]: Object.freeze({
    taskKind: "meeting_summary",
    fixtureUrl: DEV_SUMMARY_FIXTURE_URL,
    fixtureSha256: DEV_SUMMARY_FIXTURE_SHA256,
    fixtureId: SUMMARY_FIXTURE_ID,
    decisionAnchor: SUMMARY_DECISION_ANCHOR,
    allowedCalls: SUMMARY_ALLOWED_CALLS,
    applicationContext: ACTION_APPLICATION_CONTEXT,
  }),
  [UN276_SPENDING_FIXTURE_ID]: Object.freeze({
    taskKind: SAFE_LOCAL_TASK_KIND,
    fixtureUrl: DEV_UN276_SPENDING_FIXTURE_URL,
    fixtureSha256: UN276_SPENDING_FIXTURE_SHA256,
    fixtureId: UN276_SPENDING_FIXTURE_ID,
    decisionAnchor: UN276_SPENDING_DECISION_ANCHOR,
    allowedCalls: Object.freeze([]),
    applicationContext: UN276_SPENDING_APPLICATION_CONTEXT,
  }),
  [UN276_NATURAL_SPENDING_FIXTURE_ID]: Object.freeze({
    taskKind: SAFE_LOCAL_TASK_KIND,
    fixtureUrl: DEV_UN276_NATURAL_SPENDING_FIXTURE_URL,
    fixtureSha256: UN276_NATURAL_SPENDING_FIXTURE_SHA256,
    fixtureDurationMs: 110_040,
    fixtureId: UN276_NATURAL_SPENDING_FIXTURE_ID,
    decisionAnchor: UN276_NATURAL_SPENDING_DECISION_ANCHOR,
    allowedCalls: Object.freeze([]),
    applicationContext: UN276_NATURAL_SPENDING_APPLICATION_CONTEXT,
  }),
  [GENERAL_MEETING_FIXTURE_ID]: Object.freeze({
    taskKind: GENERAL_MEETING_TASK_KIND,
    fixtureUrl: DEV_GENERAL_MEETING_FIXTURE_URL,
    fixtureSha256: GENERAL_MEETING_FIXTURE_SHA256,
    fixtureId: GENERAL_MEETING_FIXTURE_ID,
    decisionAnchor: GENERAL_MEETING_DECISION_ANCHOR,
    allowedCalls: GENERAL_MEETING_ALLOWED_CALLS,
    applicationContext: GENERAL_MEETING_APPLICATION_CONTEXT,
  }),
});
