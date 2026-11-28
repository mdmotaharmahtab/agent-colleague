/**
 * Background service worker: owns the single streaming-STT session and persists
 * its latest bounded transcript. Long capture/provider waits never hold the
 * state-mutation queue, so a correlated STOP can cancel START immediately.
 */

// Autonomous reload proof generation 3: prove a second self-initiated reload.

importScripts("meet.js", "stt/state.js");
const Meet = self.UsefulNoteMeet;
const SttState = self.UsefulNoteSttState;

const OFFSCREEN_URL = "src/offscreen.html";
const START_TIMEOUT_MS = 12000;
const OPENAI_START_TIMEOUT_MS = 30000;
const STOP_TIMEOUT_MS = 2500;
const ACTION_STOP_TIMEOUT_MS = 18000;
const BRIDGE_DRAIN_TIMEOUT_MS = 15000;
const BRIDGE_SEQUENCE_PERSIST_INTERVAL = 32;
// The offscreen sidecar may use the complete 120-second general-companion
// finalization budget. Keep a small bounded envelope for its response and
// pending Meet-chat delivery without changing the provider's own limit.
const GENERAL_MEETING_STOP_TIMEOUT_MS = 125000;
const SAFE_LOCAL_STOP_TIMEOUT_MS = 250000;
// Posting into Meet chat waits for the panel to open and for the message to
// appear (up to ~8 s in content.js), and a hidden tab throttles that work.
// The sidecar waits 15 s for the delivery receipt, so 12 s leaves room for it.
const ACTION_CHAT_TIMEOUT_MS = 12000;
const ACTION_RECEIPT_TIMEOUT_MS = 2500;
const AUDIO_CHECK_TIMEOUT_MS = 6000;
const VALID_ENGINES = new Set(["deepgram", "assemblyai", "openai"]);
const ACTION_ROUTES = new Set([
  "openai-live-delegated",
  "openai-realtime-direct",
  "openai-live-transcribe-cascade",
  "openai-whisper-cascade",
  "assemblyai-cascade",
  "gemini-live-direct",
]);
const ACTION_RELAY_URL = "ws://127.0.0.1:43127/v1/action";
const DEV_RELOAD_BROKER_URL = "http://127.0.0.1:43128/v1/extension-reload-target";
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
const DEMO_COMMAND_URL = "http://127.0.0.1:43128/v1/demo-command";
const DEMO_REPORT_URL = "http://127.0.0.1:43128/v1/demo-report";
// UN-285: teammates the owner brought into a meeting from the dashboard, now
// knocking from their own seat. Only those names are ever admitted.
const SEAT_REQUESTS_URL = "http://127.0.0.1:43128/v1/seat-requests";
const DEMO_COMMAND_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEMO_MEET_NEW_URL = "https://meet.google.com/new";
const DEMO_TAB_MESSAGE_TIMEOUT_MS = 15_000;
const DEV_RELOAD_BROKER_ALARM = "usefulnote-development-reload";
const DEV_RELOAD_BROKER_PERIOD_MINUTES = 0.5;
const DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS = 2000;
const DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS = 2000;
const DEV_RELOAD_BROKER_RECEIPT_KEY = "developmentReloadBrokerReceiptV1";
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
const SAFE_LOCAL_TASK_KIND = "safe_local_tools";
const SAFE_LOCAL_WORKBOOK_TOOL = "upsert_spending_model_component";
const SAFE_LOCAL_SEARCH_TOOL = "search_project_files";
// Spreadsheet work now goes through a general Excel-plugin style toolset; the
// legacy component tool stays accepted so earlier evidence and tests still parse.
const SAFE_LOCAL_WRITE_TOOL_NAMES = new Set([
  "create_workbook",
  "write_rows",
  SAFE_LOCAL_WORKBOOK_TOOL,
]);

function isSafeLocalWriteTool(name) {
  return typeof name === "string" && SAFE_LOCAL_WRITE_TOOL_NAMES.has(name);
}
const SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE = /^un276:[a-f0-9]{12}:\d{4}$/;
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
// Natural John-alias spending candidate (attempt 2 of the rendered fixture).
// Perceptual listening QA rejected these bytes (overallRealism 6.0), so the
// contract only makes the candidate selectable and runnable; it is not
// milestone acceptance evidence and the SAPI plan stays the default selection.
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
const GENERAL_MEETING_TASK_KIND = "general_meeting_companion";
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
const ACTION_TASK_KINDS = new Set([
  "action_item",
  "meeting_summary",
  GENERAL_MEETING_TASK_KIND,
  SAFE_LOCAL_TASK_KIND,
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
const ACTION_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
const ACTION_COMMUNICATION_KINDS = new Set([
  "acknowledgement",
  "clarification",
  "completion",
  "failure",
  "update",
  // John's own short replies and the application's per-write confirmations.
  "remark",
  "progress",
]);
const SAFE_LOCAL_REMARK_MAX_CHARACTERS = 600;
const SAFE_LOCAL_REMARK_MIN_INTERVAL_MS = 1500;
const SAFE_LOCAL_REMARK_LIMIT = 60;
const ACTION_EVENT_LIMIT = 256;
const ACTION_COMMUNICATION_LIMIT = 64;
const ACTION_EVENT_ID_LIMIT = 512;
const LOCAL_FIELD_FOR_ENGINE = Object.freeze({
  deepgram: "deepgramKey",
  assemblyai: "assemblyaiKey",
  openai: "openaiKey",
});
const BRIDGE_SCRIPT_ID = "usefulnote-meet-audio-bridge";
const BRIDGE_RUNS_STORAGE_KEY = "meetAudioBridgeRuns";
const BRIDGE_SCRIPT_SPEC = Object.freeze({
  id: BRIDGE_SCRIPT_ID,
  matches: ["https://meet.google.com/*"],
  js: ["src/meet-audio-bridge.js"],
  runAt: "document_start",
  world: "MAIN",
  persistAcrossSessions: false,
});
const BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BRIDGE_MAX_PCM_BASE64_CHARS = 32768;
const BRIDGE_STATES = new Set([
  "hooked",
  "ready",
  "providers_ready",
  "running",
  "complete",
  "error",
  "cleaned",
]);
const TERMINAL_BRIDGE_STATES = new Set(["complete", "error", "cleaned"]);
const ACTIVE_AUDIO_CHECK_STATUSES = new Set(["starting", "running", "stopping"]);
const SOURCE_MARKER =
  "sha256:" + "7e13673df6f578e95a8ee07fa6bd6f90bcab092b664a6acecd20d5761ed942fb";
const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEV_RELOAD_ACTIVATION_TTL_MS = 8000;
const DEV_RELOAD_DELAY_MS = 250;

let offscreenReady = null;
let offscreenOwnerSessionId = null;
let cachedSession = null;
let loadPromise = null;
let recoveryPromise = null;
let recoveryComplete = false;
let stateQueue = Promise.resolve();
let currentAttempt = null;
let currentConfiguredAttempt = null;
const cleanupTasks = new Map();
let offscreenAudioCheckRequestId = null;
let currentAudioCheckAttempt = null;
const audioCleanupTasks = new Map();
let audioCheckState = stoppedAudioCheck();
const bridgeRuns = new Map();
const bridgeQueues = new Map();
const actionEventQueues = new Map();
let bridgeRegistrationPromise = null;
let bridgeRegistrationState = { status: "unknown", error: null };
let bridgeRunsLoaded = false;
let bridgeRunsLoadPromise = null;
let bridgeSaveQueue = Promise.resolve();
let devReloadActivation = null;
let acknowledgedDevReload = null;
let devReloadScheduled = false;
let devReloadBrokerCheckPromise = null;
let retainedSessionReconciliationPromise = null;
const devReloadBridgeCleanupTasks = new Map();

function now() {
  return Date.now();
}

function sessionStopTimeoutMs(session) {
  if (session?.mode !== "action") return STOP_TIMEOUT_MS;
  if (session.action?.taskKind === SAFE_LOCAL_TASK_KIND) return SAFE_LOCAL_STOP_TIMEOUT_MS;
  // Safe local tools reconcile application-owned end-of-input work during Stop,
  // so they need the same long drain window the general companion already gets.
  return [GENERAL_MEETING_TASK_KIND, SAFE_LOCAL_TASK_KIND].includes(session.action?.taskKind)
    ? GENERAL_MEETING_STOP_TIMEOUT_MS
    : ACTION_STOP_TIMEOUT_MS;
}

function stoppedSession() {
  return {
    sessionId: null,
    tabId: null,
    meetingCode: null,
    mode: null,
    action: null,
    status: "stopped",
    running: false,
    engines: [],
    transcripts: {},
    providers: {},
    error: null,
    startedAt: null,
    stoppedAt: null,
    updatedAt: now(),
  };
}

function boundedActionValue(value, depth = 0, maxDepth = 5) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.slice(0, 4000);
  if (depth >= maxDepth || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    return value.slice(-64).map((item) => boundedActionValue(item, depth + 1, maxDepth));
  }
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    if (key !== "project_key" && /key|token|authorization|password|secret|credential/i.test(key)) {
      continue;
    }
    output[key.slice(0, 100)] = boundedActionValue(item, depth + 1, maxDepth);
  }
  return output;
}

function boundedActionPayload(value, maxCharacters = 16000, maxDepth = 5) {
  const safe = boundedActionValue(value, 0, maxDepth);
  let serialized;
  try {
    serialized = JSON.stringify(safe);
  } catch {
    return { truncated: true, reason: "not_serializable" };
  }
  if (serialized.length <= maxCharacters) return safe;
  return {
    truncated: true,
    originalCharacters: serialized.length,
    ...(typeof safe?.type === "string" ? { type: safe.type.slice(0, 100) } : {}),
  };
}

function actionPayloadDepth(taskKind) {
  return [SAFE_LOCAL_TASK_KIND, GENERAL_MEETING_TASK_KIND].includes(taskKind) ? 8 : 5;
}

function actionTaskContract(taskKind, fixtureId) {
  const contract = ACTION_FIXTURE_CONTRACTS[fixtureId];
  return contract?.taskKind === taskKind ? contract : null;
}

// A session started without a recording is a live meeting: there are no
// expected answers to match and no timing gate, so only the meeting date and
// John's own name go to the helper. The meeting companion's tools only make
// evaluation receipts for a recording, so it has no live form.
const LIVE_ACTION_TASK_KINDS = new Set(["action_item", "meeting_summary", SAFE_LOCAL_TASK_KIND]);
const LIVE_ASSISTANT_ALIAS = "John";

function localIsoDate(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function liveActionContract(taskKind, meetingDate = localIsoDate(now())) {
  if (!LIVE_ACTION_TASK_KINDS.has(taskKind)) return null;
  return {
    mode: "live",
    taskKind,
    fixtureId: null,
    applicationContext: {
      meetingDate,
      participantNames: [LIVE_ASSISTANT_ALIAS],
      assistantAlias: LIVE_ASSISTANT_ALIAS,
    },
  };
}

// A fixtureId names the recording a session is checked against; a session
// without one is live.
function actionSessionContract(taskKind, fixtureId) {
  return fixtureId ? actionTaskContract(taskKind, fixtureId) : liveActionContract(taskKind);
}

// The contract part of the start message the helper receives.
function actionContractStartFields(contract) {
  const applicationContext = cloneActionContractValue(contract.applicationContext);
  return contract.mode === "live"
    ? { mode: "live", applicationContext }
    : {
        fixtureId: contract.fixtureId,
        decisionAnchor: { ...contract.decisionAnchor },
        allowedCalls: cloneActionContractValue(contract.allowedCalls),
        applicationContext,
      };
}

// A demo replays a recording, so a demo that names none uses the task's default.
function demoFixtureId(command) {
  return command.fixtureId || DEFAULT_ACTION_FIXTURE_IDS[command.taskKind];
}

function cloneActionContractValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalActionContractValue(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalActionContractValue)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalActionContractValue(value[key])]),
  );
}

function sameActionContractValue(left, right) {
  return (
    JSON.stringify(canonicalActionContractValue(left)) ===
    JSON.stringify(canonicalActionContractValue(right))
  );
}

function canonicalOrderedActionContractValue(value) {
  if (Array.isArray(value)) return value.map(canonicalOrderedActionContractValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalOrderedActionContractValue(value[key])]),
  );
}

function sameOrderedActionContractValue(left, right) {
  return (
    JSON.stringify(canonicalOrderedActionContractValue(left)) ===
    JSON.stringify(canonicalOrderedActionContractValue(right))
  );
}

function sameAllowedCallContract(taskKind, left, right) {
  return taskKind === GENERAL_MEETING_TASK_KIND
    ? sameOrderedActionContractValue(left, right)
    : sameActionContractValue(left, right);
}

function freshActionState(routeId, runId, taskKind = "action_item", fixtureId = null) {
  const contract =
    actionSessionContract(taskKind, fixtureId) ||
    actionTaskContract("action_item", DEFAULT_ACTION_FIXTURE_IDS.action_item);
  return {
    routeId,
    runId,
    taskKind: contract.taskKind,
    fixtureId: contract.fixtureId,
    applicationContext: cloneActionContractValue(contract.applicationContext),
    status: "starting",
    inputSampleRate: null,
    model: null,
    backendModel: null,
    perception: null,
    events: [],
    communications: [],
    seenEventIds: [],
    receipts: freshActionReceipts(),
    snapshot: null,
    completion: null,
    committedAtMs: null,
    error: null,
    counters: { events: 0, communications: 0, delivered: 0, duplicates: 0, remarks: 0 },
  };
}

// Verified tool receipts must outlive the bounded event window. A real meeting
// relays far more than ACTION_EVENT_LIMIT events between the early project
// search and the completion message that has to cite it, so the receipts the
// completion gates depend on are retained separately from the event log.
const ACTION_RECEIPT_LIMIT = 32;

function freshActionReceipts() {
  return { toolCalls: [], searches: [], finalizations: [] };
}

function normalizeActionReceipts(raw) {
  const receipts = freshActionReceipts();
  if (!raw || typeof raw !== "object") return receipts;
  if (Array.isArray(raw.toolCalls)) {
    receipts.toolCalls = raw.toolCalls
      .filter((id) => typeof id === "string" && id.length > 0 && id.length <= 200)
      .slice(-ACTION_RECEIPT_LIMIT);
  }
  if (Array.isArray(raw.searches)) {
    receipts.searches = raw.searches
      .filter(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(entry.applicationInvocationId || "") &&
          validSafeLocalSearchMatches(entry.matches) &&
          entry.resultCount === entry.matches.length &&
          /^sha256:[a-f0-9]{64}$/.test(entry.digest || ""),
      )
      .slice(-ACTION_RECEIPT_LIMIT)
      .map((entry) => ({
        applicationInvocationId: entry.applicationInvocationId,
        matches: cloneActionContractValue(entry.matches),
        resultCount: entry.resultCount,
        digest: entry.digest,
      }));
  }
  if (Array.isArray(raw.finalizations)) {
    receipts.finalizations = raw.finalizations
      .map((entry) => boundedActionPayload(entry, 4000, 8))
      .filter((entry) => isSafeLocalFinalizationEvent(entry))
      .slice(-ACTION_RECEIPT_LIMIT);
  }
  return receipts;
}

function isSafeLocalFinalizationEvent(event) {
  return Boolean(
    event &&
    typeof event === "object" &&
    event.type === "tool_execution" &&
    event.source === "application_finalization" &&
    isSafeLocalWriteTool(event.name) &&
    SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(event.applicationInvocationId || "") &&
    event.mutationApplied === true &&
    Number.isFinite(event.committedAtMs) &&
    event.resultCode === "capability_verified" &&
    event.verification?.ok === true,
  );
}

function verifiedSearchReceiptFromProvider(data) {
  const execution = data?.execution;
  const result = execution?.result;
  const value = result?.value;
  const verification = result?.verification;
  if (
    data?.type === "tool.result.sent" &&
    data.name === SAFE_LOCAL_SEARCH_TOOL &&
    execution?.ok === true &&
    execution.mutationApplied === false &&
    result?.code === "capability_verified" &&
    result.capabilityId === "project.search" &&
    SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(result.applicationInvocationId || "") &&
    validSafeLocalSearchMatches(value?.matches) &&
    verification?.ok === true &&
    verification.resultCount === value.matches.length &&
    /^sha256:[a-f0-9]{64}$/.test(verification.digest || "")
  ) {
    return {
      applicationInvocationId: result.applicationInvocationId,
      matches: cloneActionContractValue(value.matches),
      resultCount: verification.resultCount,
      digest: verification.digest,
    };
  }
  return null;
}

function retainActionReceipts(action, record) {
  const event = record?.event;
  if (!event || typeof event !== "object") return;
  if (!action.receipts) action.receipts = freshActionReceipts();
  if (event.type === "provider") {
    const data = event.data;
    const callId = data?.type === "tool.call.completed" ? data.correlation?.callId : null;
    if (typeof callId === "string" && callId) {
      boundedPush(action.receipts.toolCalls, callId.slice(0, 200), ACTION_RECEIPT_LIMIT);
    }
    const search = verifiedSearchReceiptFromProvider(data);
    if (search) boundedPush(action.receipts.searches, search, ACTION_RECEIPT_LIMIT);
    return;
  }
  if (isSafeLocalFinalizationEvent(event)) {
    boundedPush(
      action.receipts.finalizations,
      boundedActionPayload(event, 4000, 8),
      ACTION_RECEIPT_LIMIT,
    );
  }
}

function normalizeActionState(raw) {
  if (!raw || !ACTION_ROUTES.has(raw.routeId) || !BRIDGE_ID_RE.test(raw.runId || "")) {
    return null;
  }
  const taskKind = raw.taskKind === undefined ? "action_item" : raw.taskKind;
  if (!ACTION_TASK_KINDS.has(taskKind)) return null;
  const contract = actionSessionContract(taskKind, raw.fixtureId);
  if (!contract) return null;
  const action = freshActionState(raw.routeId, raw.runId, taskKind, contract.fixtureId);
  action.status = [
    "starting",
    "ready",
    "running",
    "stopping",
    "stopped",
    "complete",
    "error",
  ].includes(raw.status)
    ? raw.status
    : "error";
  action.inputSampleRate =
    Number.isSafeInteger(raw.inputSampleRate) && [16000, 24000].includes(raw.inputSampleRate)
      ? raw.inputSampleRate
      : null;
  action.model = typeof raw.model === "string" ? raw.model.slice(0, 100) : null;
  action.backendModel =
    typeof raw.backendModel === "string" ? raw.backendModel.slice(0, 100) : null;
  action.perception = raw.perception ? boundedActionPayload(raw.perception, 4000) : null;
  action.events = Array.isArray(raw.events)
    ? raw.events
        .slice(-ACTION_EVENT_LIMIT)
        .map((event) => boundedActionPayload(event, 16000, actionPayloadDepth(taskKind)))
    : [];
  action.communications = Array.isArray(raw.communications)
    ? raw.communications
        .filter(
          (entry) =>
            entry &&
            ACTION_EVENT_ID_RE.test(entry.eventId || "") &&
            ACTION_COMMUNICATION_KINDS.has(entry.kind) &&
            typeof entry.text === "string",
        )
        .slice(-ACTION_COMMUNICATION_LIMIT)
        .map((entry) => ({
          eventId: entry.eventId,
          kind: entry.kind,
          text: entry.text.slice(0, 2000),
          status: ["pending", "delivering", "delivered", "failed"].includes(entry.status)
            ? entry.status
            : "failed",
          requestedAtMs: Number.isFinite(entry.requestedAtMs) ? entry.requestedAtMs : null,
          deliveredAtMs: Number.isFinite(entry.deliveredAtMs) ? entry.deliveredAtMs : null,
          method: typeof entry.method === "string" ? entry.method.slice(0, 32) : null,
          error: typeof entry.error === "string" ? entry.error.slice(0, 100) : null,
          receiptAtMs: Number.isFinite(entry.receiptAtMs) ? entry.receiptAtMs : null,
          visible: entry.visible === true,
          ...(ACTION_EVENT_ID_RE.test(entry.relatedCallId || "")
            ? { relatedCallId: entry.relatedCallId }
            : {}),
          ...(ACTION_EVENT_ID_RE.test(entry.applicationRequestId || "")
            ? { applicationRequestId: entry.applicationRequestId }
            : {}),
          ...(entry.intent ? { intent: boundedActionValue(entry.intent) } : {}),
          ...(Array.isArray(entry.requestedFields)
            ? {
                requestedFields: entry.requestedFields
                  .filter((field) => typeof field === "string")
                  .slice(0, 16)
                  .map((field) => field.slice(0, 64)),
              }
            : {}),
          ...(entry.verifiedResult
            ? { verifiedResult: boundedActionValue(entry.verifiedResult) }
            : {}),
        }))
    : [];
  action.seenEventIds = Array.isArray(raw.seenEventIds)
    ? [...new Set(raw.seenEventIds.filter((id) => ACTION_EVENT_ID_RE.test(id)))].slice(
        -ACTION_EVENT_ID_LIMIT,
      )
    : [];
  action.snapshot = raw.snapshot
    ? boundedActionPayload(raw.snapshot, 128000, actionPayloadDepth(taskKind))
    : null;
  action.completion = raw.completion
    ? boundedActionPayload(raw.completion, 16000, actionPayloadDepth(taskKind))
    : null;
  action.committedAtMs = Number.isFinite(raw.committedAtMs) ? raw.committedAtMs : null;
  action.receipts = normalizeActionReceipts(raw.receipts);
  action.error = typeof raw.error === "string" ? raw.error.slice(0, 500) : null;
  action.counters = {
    events: Number.isSafeInteger(raw.counters?.events) ? raw.counters.events : action.events.length,
    communications: Number.isSafeInteger(raw.counters?.communications)
      ? raw.counters.communications
      : action.communications.length,
    delivered: Number.isSafeInteger(raw.counters?.delivered)
      ? raw.counters.delivered
      : action.communications.filter((entry) => entry.status === "delivered").length,
    duplicates: Number.isSafeInteger(raw.counters?.duplicates) ? raw.counters.duplicates : 0,
    remarks: Number.isSafeInteger(raw.counters?.remarks) ? raw.counters.remarks : 0,
  };
  return action;
}

function stoppedAudioCheck() {
  return {
    requestId: null,
    tabId: null,
    status: "idle",
    result: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: now(),
  };
}

function audioCheckSnapshot() {
  return JSON.parse(JSON.stringify(audioCheckState));
}

function audioCheckError(error) {
  const value = errorText(error);
  if (
    [
      "missing_audio_check_payload",
      "missing_request_id",
      "missing_tab_id",
      "missing_stream_id",
      "stt_busy",
      "audio_check_busy",
      "audio_check_cancelled",
      "audio_check_timeout",
      "capture_track_ended",
      "capture_unavailable",
      "audio_graph_unavailable",
      "audio_measurement_failed",
      "resource_cleanup_pending",
    ].includes(value)
  ) {
    return value;
  }
  return "audio_check_failed";
}

function normalizeAudioCheckResult(result) {
  if (!result || typeof result !== "object") return null;
  if (!["detected", "silent"].includes(result.state)) return null;
  if (
    !Number.isSafeInteger(result.durationMs) ||
    result.durationMs < 0 ||
    result.durationMs > 5000 ||
    !Number.isSafeInteger(result.frameCount) ||
    result.frameCount < 1 ||
    result.frameCount > 128 ||
    typeof result.rms !== "number" ||
    !Number.isFinite(result.rms) ||
    result.rms < 0 ||
    result.rms > 1
  ) {
    return null;
  }
  return {
    state: result.state,
    durationMs: result.durationMs,
    frameCount: result.frameCount,
    rms: result.rms,
  };
}

function providerStreamId(sessionId, provider) {
  return sessionId ? `${sessionId}:${provider}` : null;
}

function providerStates(engines, status, sessionId, existing) {
  return Object.fromEntries(
    (engines || []).map((engine) => {
      const prior =
        existing?.[engine] && typeof existing[engine] === "object" ? existing[engine] : {};
      return [
        engine,
        {
          ...prior,
          status: typeof prior.status === "string" ? prior.status : status,
          streamId:
            typeof prior.streamId === "string" && prior.streamId
              ? prior.streamId
              : providerStreamId(sessionId, engine),
          lastSequence:
            Number.isSafeInteger(prior.lastSequence) && prior.lastSequence > 0
              ? prior.lastSequence
              : 0,
        },
      ];
    }),
  );
}

function mergeProviderReadiness(engines, sessionId, current, readiness) {
  const merged = Object.fromEntries(
    (engines || []).map((engine) => [
      engine,
      {
        ...(readiness?.[engine] && typeof readiness[engine] === "object" ? readiness[engine] : {}),
        ...(current?.[engine] && typeof current[engine] === "object" ? current[engine] : {}),
        status: "ready",
      },
    ]),
  );
  return providerStates(engines, "ready", sessionId, merged);
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== "object") {
    return stoppedSession();
  }
  const engines = Array.isArray(raw.engines)
    ? raw.engines.filter((engine) => VALID_ENGINES.has(engine))
    : [];
  let status = SttState.isSessionStatus(raw.status)
    ? raw.status
    : raw.running
      ? "running"
      : "stopped";
  if (!raw.sessionId && SttState.isActiveStatus(status)) {
    status = "stopped";
  }
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : null;
  const action = normalizeActionState(raw.action);
  const mode = action
    ? "action"
    : raw.mode === "transcription" || engines.length
      ? "transcription"
      : null;
  const transcripts = {};
  for (const engine of engines) {
    transcripts[engine] = SttState.normalizeEntry(raw.transcripts && raw.transcripts[engine]);
  }
  return {
    ...stoppedSession(),
    ...raw,
    sessionId,
    tabId: Number.isInteger(raw.tabId) ? raw.tabId : null,
    meetingCode: typeof raw.meetingCode === "string" ? raw.meetingCode : null,
    mode,
    action,
    status,
    running: status === "running",
    engines,
    transcripts,
    providers: providerStates(
      engines,
      status === "running" ? "ready" : status,
      sessionId,
      raw.providers,
    ),
    error: raw.error ? String(raw.error) : null,
  };
}

function replaceSession(target, replacement) {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, replacement);
}

async function loadSession() {
  if (cachedSession) {
    return cachedSession;
  }
  if (!loadPromise) {
    loadPromise = chrome.storage.session
      .get(["stt"])
      .then((data) => {
        cachedSession = normalizeSession(data.stt);
        if (!offscreenOwnerSessionId && SttState.isActiveStatus(cachedSession.status)) {
          offscreenOwnerSessionId = cachedSession.sessionId;
        }
        return cachedSession;
      })
      .finally(() => {
        loadPromise = null;
      });
  }
  return loadPromise;
}

function enqueueStateMutation(mutator) {
  const operation = stateQueue.catch(() => {}).then(mutator);
  stateQueue = operation.catch(() => {});
  return operation;
}

function mutateSession(mutator) {
  return enqueueStateMutation(async () => {
    const session = await loadSession();
    const result = await mutator(session);
    session.running = session.status === "running";
    session.updatedAt = now();
    await chrome.storage.session.set({ stt: session });
    return result;
  });
}

async function sessionSnapshot() {
  await stateQueue.catch(() => {});
  const session = await loadSession();
  return JSON.parse(JSON.stringify(session));
}

function sanitizeProviderForPage(provider) {
  if (!provider || typeof provider !== "object") return {};
  const safe = {};
  for (const field of ["status", "streamId", "model", "transport", "inputKind"]) {
    if (typeof provider[field] === "string") safe[field] = provider[field];
  }
  for (const field of ["lastSequence", "lastTranscriptAt", "lastTurnId", "pcmSampleRate"]) {
    if (Number.isFinite(provider[field])) safe[field] = provider[field];
  }
  if (typeof provider.speakerLabels === "boolean") safe.speakerLabels = provider.speakerLabels;
  if (Array.isArray(provider.lastSpeakerLabels)) {
    safe.lastSpeakerLabels = provider.lastSpeakerLabels
      .filter((value) => typeof value === "string" || Number.isFinite(value))
      .slice(-64);
  }
  return safe;
}

function sanitizeSessionForPage(raw) {
  const session = normalizeSession(raw);
  const engines = session.engines.filter((engine) => VALID_ENGINES.has(engine));
  return {
    sessionId: session.sessionId,
    mode: session.mode,
    inputKind: session.sessionId
      ? ["meet-tab-audio", "meet-page-pcm16"].includes(session.inputKind)
        ? session.inputKind
        : "meet-tab-audio"
      : null,
    status: session.status,
    running: session.running,
    engines,
    transcripts: Object.fromEntries(
      engines.map((engine) => [engine, SttState.normalizeEntry(session.transcripts[engine])]),
    ),
    providers: Object.fromEntries(
      engines.map((engine) => [engine, sanitizeProviderForPage(session.providers[engine])]),
    ),
    action: session.action
      ? {
          routeId: session.action.routeId,
          runId: session.action.runId,
          taskKind: session.action.taskKind,
          fixtureId: session.action.fixtureId,
          status: session.action.status,
          inputSampleRate: session.action.inputSampleRate,
          model: session.action.model,
          backendModel: session.action.backendModel,
          perception: session.action.perception,
          events: session.action.events.slice(-ACTION_EVENT_LIMIT),
          communications: session.action.communications.slice(-ACTION_COMMUNICATION_LIMIT),
          snapshot: session.action.snapshot,
          completion: session.action.completion,
          error: session.action.error ? "action_failed" : null,
          counters: { ...session.action.counters },
        }
      : null,
    error:
      session.status === "error"
        ? session.mode === "action"
          ? "action_failed"
          : "transcription_failed"
        : null,
    startedAt: Number.isFinite(session.startedAt) ? session.startedAt : null,
    stoppedAt: Number.isFinite(session.stoppedAt) ? session.stoppedAt : null,
    updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : null,
  };
}

function sanitizeOperationForPage(result) {
  if (!result || typeof result !== "object") return { ok: false, error: "operation_failed" };
  const allowedErrors = new Set([
    "audio_check_busy",
    "configured_start_busy",
    "missing_api_key",
    "resource_cleanup_pending",
    "session_busy",
    "start_cancelled",
    "action_relay_unavailable",
    "action_relay_websocket_unavailable",
    "action_relay_connection_failed",
    "action_relay_ready_timeout",
    "action_relay_readiness_mismatch",
    "action_drain_failed",
    "bridge_drain_incomplete",
    "action_transcript_incomplete",
    "action_transcript_submit_failed",
    "invalid_action_configuration",
    "invalid_action_fixture",
    "invalid_action_task_kind",
  ]);
  return {
    ok: result.ok === true,
    ...(result.already === true ? { already: true } : {}),
    ...(result.stale === true ? { stale: true } : {}),
    ...(typeof result.error === "string"
      ? { error: allowedErrors.has(result.error) ? result.error : "operation_failed" }
      : {}),
    ...(result.session ? { session: sanitizeSessionForPage(result.session) } : {}),
  };
}

function sanitizeOwnedOperationForPage(result, identity, expectedSessionId, fallbackSession) {
  if (result?.session) {
    const session = normalizeSession(result.session);
    if (session.sessionId !== expectedSessionId || !ownsPageSession(session, identity)) {
      if (fallbackSession) {
        return sanitizeOperationForPage({ ...result, session: fallbackSession });
      }
      return { ok: false, error: "not_session_owner" };
    }
  }
  return sanitizeOperationForPage(result);
}

function pageSenderIdentity(sender) {
  if (!sender?.tab || !Number.isInteger(sender.tab.id) || sender.frameId !== 0) {
    return { ok: false, error: "invalid_page_sender" };
  }
  const documentCode = Meet.getMeetingCode(sender.url);
  const tabCode = Meet.getMeetingCode(sender.tab.url);
  if (!documentCode || !tabCode || documentCode !== tabCode) {
    return { ok: false, error: "invalid_page_sender" };
  }
  return { ok: true, tabId: sender.tab.id, meetingCode: documentCode };
}

function devReloadSenderIdentity(sender) {
  if (sender?.id !== chrome.runtime.id) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const identity = pageSenderIdentity(sender);
  return identity.ok ? identity : { ok: false, error: "dev_reload_invalid_request" };
}

async function requireDevelopmentInstall() {
  if (!chrome.management?.getSelf) {
    return { ok: false, error: "dev_reload_not_available" };
  }
  try {
    const selfInfo = await chrome.management.getSelf();
    return selfInfo?.installType === "development"
      ? { ok: true }
      : { ok: false, error: "dev_reload_not_development" };
  } catch {
    return { ok: false, error: "dev_reload_not_available" };
  }
}

function validDevReloadBase(message) {
  return Boolean(
    DEV_RELOAD_REQUEST_ID_RE.test(message?.requestId || "") &&
    message.contentSourceMarker === SOURCE_MARKER,
  );
}

// Development-only tab control. Google Meet only finishes joining a visible
// tab and the external browser tools cannot front a tab, so a task-owned Meet
// tab may ask the extension to activate itself or the other UsefulNote tab
// in the same meeting and window. Nothing outside the sender's meeting is
// ever touched.
const DEV_TAB_ACTIVATE_TARGETS = new Set(["self", "other"]);

async function activateDevTab(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (
    !identity.ok ||
    !validDevReloadBase(message) ||
    !DEV_TAB_ACTIVATE_TARGETS.has(message.target)
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  let target = sender.tab;
  if (message.target === "other") {
    let candidates = [];
    try {
      candidates = await chrome.tabs.query({ url: "https://meet.google.com/*" });
    } catch {
      return { ok: false, error: "dev_tab_not_found" };
    }
    const meetingCode = Meet.getMeetingCode(sender.tab.url);
    target =
      candidates.find(
        (tab) =>
          tab?.id !== sender.tab.id &&
          (sender.tab.windowId === undefined || tab.windowId === sender.tab.windowId) &&
          typeof tab.url === "string" &&
          Meet.getMeetingCode(tab.url) === meetingCode,
      ) || null;
    if (!target) return { ok: false, error: "dev_tab_not_found" };
  }
  try {
    await chrome.tabs.update(target.id, { active: true });
    if (chrome.windows?.update && Number.isSafeInteger(target.windowId)) {
      await chrome.windows.update(target.windowId, { focused: true });
    }
  } catch {
    return { ok: false, error: "dev_tab_not_found" };
  }
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    activatedTabId: target.id,
    activatedTarget: message.target,
  };
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function devReloadBusy(bridgeCleanupAttempts = new Set()) {
  await Promise.all([ensureRecovered(), ensureBridgeRunsLoaded()]);
  await reconcileRetainedSession("development_reload");
  const session = await sessionSnapshot();
  reconcileActionEventQueuesForReload(session);
  // Never let reload housekeeping touch a speaker/listener bridge while an
  // owned capture or action session is still active. A completed speaker is
  // still part of the same evidence lifecycle until the listener stops.
  if (
    SttState.isActiveStatus(session.status) ||
    currentAttempt ||
    currentConfiguredAttempt ||
    cleanupTasks.size > 0 ||
    offscreenOwnerSessionId ||
    ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) ||
    currentAudioCheckAttempt ||
    audioCleanupTasks.size > 0 ||
    offscreenAudioCheckRequestId
  ) {
    return true;
  }
  const releasableBridgeRunIds = await reconcileBridgeRunsForReload(bridgeCleanupAttempts);
  const activeBridgeRuns = [...bridgeRuns.values()].filter(
    (run) => !TERMINAL_BRIDGE_STATES.has(run.state) && !releasableBridgeRunIds.has(run.runId),
  );
  return Boolean(activeBridgeRuns.length > 0 || bridgeQueues.size > 0);
}

function releaseBridgeRunForDevReload(run, reason, options) {
  const existing = devReloadBridgeCleanupTasks.get(run.runId);
  if (existing) return existing;
  const pending = withTimeout(
    releaseBridgeRun(run.runId, reason, options),
    DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS,
    "dev_reload_bridge_cleanup_timeout",
  )
    .catch(() => null)
    .finally(() => {
      if (devReloadBridgeCleanupTasks.get(run.runId) === pending) {
        devReloadBridgeCleanupTasks.delete(run.runId);
      }
    });
  devReloadBridgeCleanupTasks.set(run.runId, pending);
  return pending;
}

async function reconcileBridgeRunsForReload(bridgeCleanupAttempts) {
  const releasableRunIds = new Set();
  for (const run of [...bridgeRuns.values()]) {
    const tab = await verifiedTab(run.tabId);
    const currentCode = tab?.url ? Meet.getMeetingCode(tab.url) : null;
    const terminal = TERMINAL_BRIDGE_STATES.has(run.state);
    if (tab && currentCode === run.meetingCode && run.expiresAt > now() && !terminal) continue;
    releasableRunIds.add(run.runId);
    if (!bridgeCleanupAttempts.has(run.runId)) {
      bridgeCleanupAttempts.add(run.runId);
      await releaseBridgeRunForDevReload(
        run,
        terminal
          ? `bridge_${run.state}`
          : run.expiresAt <= now()
            ? "bridge_expired"
            : "bridge_tab_absent_or_navigated",
        {
          tabClosed: !tab,
          sendControl: terminal && run.state !== "cleaned",
        },
      );
    }
  }
  for (const runId of bridgeQueues.keys()) {
    const run = bridgeRuns.get(runId);
    if (!run || TERMINAL_BRIDGE_STATES.has(run.state) || releasableRunIds.has(runId)) {
      bridgeQueues.delete(runId);
    }
  }
  return releasableRunIds;
}

function reconcileActionEventQueuesForReload(session) {
  const activeSessionId = SttState.isActiveStatus(session?.status) ? session.sessionId : null;
  for (const sessionId of actionEventQueues.keys()) {
    if (sessionId !== activeSessionId) actionEventQueues.delete(sessionId);
  }
}

function devReloadReserved() {
  return Boolean(
    devReloadScheduled ||
    acknowledgedDevReload ||
    (devReloadActivation && devReloadActivation.expiresAt > now()),
  );
}

async function fetchDevReloadBrokerTarget() {
  if (typeof fetch !== "function") return null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = controller
    ? setTimeout(() => controller.abort(), DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS)
    : null;
  try {
    const response = await fetch(DEV_RELOAD_BROKER_URL, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    return payload?.schemaVersion === 1 &&
      payload.ok === true &&
      SOURCE_MARKER_RE.test(payload.targetSourceMarker || "")
      ? payload.targetSourceMarker
      : null;
  } catch {
    return null;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

async function recordDevReloadBrokerReceipt(targetSourceMarker) {
  if (!chrome.storage?.local?.set) return false;
  try {
    await chrome.storage.local.set({
      [DEV_RELOAD_BROKER_RECEIPT_KEY]: {
        schemaVersion: 1,
        kind: "development_extension_reload",
        currentSourceMarker: SOURCE_MARKER,
        targetSourceMarker,
        broker: "127.0.0.1:43128/v1/extension-reload-target",
        observedAtMs: now(),
      },
    });
    return true;
  } catch {
    return false;
  }
}

// --- One-action demo run (UN-281) -----------------------------------------
// A command queued on the local broker makes the extension create or open the
// meeting, seat a speaker tab and a listener tab, join both through Meet's own
// buttons, prepare the audio bridges, start John, play the approved
// conversation, stop, collect the evidence, and leave. Every phase is reported
// back to the broker so the caller sees progress and the reason for a failure.
let demoRun = null;
let demoPollPromise = null;

function demoSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validDemoCommand(command) {
  return Boolean(
    command &&
    typeof command === "object" &&
    command.type === "run_demo" &&
    DEMO_COMMAND_ID_RE.test(command.commandId || "") &&
    ACTION_ROUTES.has(command.engineSetting) &&
    ACTION_TASK_KINDS.has(command.taskKind) &&
    actionTaskContract(command.taskKind, demoFixtureId(command)) &&
    (command.meetingCode === null ||
      command.meetingCode === undefined ||
      Meet.getMeetingCode(`https://meet.google.com/${command.meetingCode}`) ===
        command.meetingCode),
  );
}

const DEMO_BROKER_TIMEOUT_MS = 3_000;

// UN-285 S3: a plugin install inside a teammate's own window knows which seat
// it is (set once by the seat's first page load); it then asks the broker only
// for commands addressed to that seat. The owner's window has no seat.
const SEAT_IDENTITY_STORAGE_KEY = "seatIdentity";
const SEAT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
let seatIdentityCache = undefined;

async function seatIdentity() {
  if (seatIdentityCache !== undefined) return seatIdentityCache;
  try {
    const data = await chrome.storage.local.get([SEAT_IDENTITY_STORAGE_KEY]);
    const value = data?.[SEAT_IDENTITY_STORAGE_KEY];
    seatIdentityCache = typeof value === "string" && SEAT_SLUG_RE.test(value) ? value : null;
  } catch {
    seatIdentityCache = null;
  }
  return seatIdentityCache;
}

async function setSeatIdentity(message) {
  const seat = typeof message?.seat === "string" ? message.seat.trim().toLowerCase() : "";
  if (!SEAT_SLUG_RE.test(seat)) return { ok: false, error: "invalid_seat" };
  try {
    await chrome.storage.local.set({ [SEAT_IDENTITY_STORAGE_KEY]: seat });
    seatIdentityCache = seat;
    return { ok: true, seat };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

function seatSlug(alias) {
  return String(alias ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

async function demoCommandUrl() {
  const seat = await seatIdentity();
  return seat ? `${DEMO_COMMAND_URL}?seat=${encodeURIComponent(seat)}` : DEMO_COMMAND_URL;
}

async function fetchDemoCommand() {
  try {
    const response = await withTimeout(
      fetch(await demoCommandUrl(), {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        headers: { Accept: "application/json" },
      }),
      DEMO_BROKER_TIMEOUT_MS,
      "demo_broker_timeout",
    );
    if (response?.status !== 200) return null;
    const command = await response.json();
    return validDemoCommand(command) || validSeatCommand(command) ? command : null;
  } catch {
    return null;
  }
}

// A seat session: listen and talk in a live meeting from a teammate's own
// window. No fixture, the meeting already exists, and the window is already
// asking to join (or in) it.
function validSeatCommand(command) {
  return Boolean(
    command &&
    typeof command === "object" &&
    command.type === "run_seat_session" &&
    DEMO_COMMAND_ID_RE.test(command.commandId || "") &&
    typeof command.seat === "string" &&
    SEAT_SLUG_RE.test(command.seat) &&
    ACTION_ROUTES.has(command.engineSetting) &&
    ACTION_TASK_KINDS.has(command.taskKind) &&
    typeof command.meetingCode === "string" &&
    Meet.getMeetingCode(`https://meet.google.com/${command.meetingCode}`) === command.meetingCode,
  );
}

// UN-285 S2: the owner's Meet tab saw "<name> wants to join". Admit only names
// the dashboard brought in through their own seat and that are still asking;
// everyone else stays in the lobby for the owner to decide. No broker (or a
// broker that does not answer) means nobody is admitted automatically.
async function decideLobbyAdmissions(message) {
  const requested = Array.isArray(message?.names)
    ? message.names.filter((name) => typeof name === "string" && name.trim()).slice(0, 20)
    : [];
  if (!requested.length) return { ok: true, admit: [] };
  try {
    const response = await withTimeout(
      fetch(SEAT_REQUESTS_URL, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        headers: { Accept: "application/json" },
      }),
      DEMO_BROKER_TIMEOUT_MS,
      "seat_broker_timeout",
    );
    if (response?.status !== 200) return { ok: true, admit: [] };
    const payload = await response.json();
    // A signed-in seat knocks under its Google account name. Match the alias
    // as a whole word of the knock ("John UsefulNote"), or the exact account
    // name the dashboard recorded for the teammate ("Alex Morgan").
    const asking = (Array.isArray(payload?.asking) ? payload.asking : [])
      .map((seat) => ({
        alias: String(seat?.alias || "")
          .trim()
          .toLowerCase(),
        accountName: String(seat?.accountName || "")
          .trim()
          .toLowerCase(),
      }))
      .filter((seat) => seat.alias);
    const matches = (knock, seat) => {
      const lower = knock.trim().toLowerCase();
      const words = lower.split(/\s+/).filter(Boolean);
      return (
        lower === seat.alias ||
        words.includes(seat.alias) ||
        (seat.accountName !== "" && lower === seat.accountName)
      );
    };
    const admit = requested.filter((name) => asking.some((seat) => matches(name, seat)));
    return { ok: true, admit };
  } catch {
    return { ok: true, admit: [] };
  }
}

async function demoReport(commandId, phase, detail = null, evidence = null) {
  try {
    const response = await withTimeout(
      fetch(DEMO_REPORT_URL, {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandId,
          phase,
          at: new Date(now()).toISOString(),
          ...(detail ? { detail } : {}),
          ...(evidence ? { evidence } : {}),
        }),
      }),
      DEMO_BROKER_TIMEOUT_MS,
      "demo_broker_timeout",
    );
    return response?.ok === true;
  } catch {
    return false;
  }
}

async function demoTabMessage(tabId, message, timeoutMs = DEMO_TAB_MESSAGE_TIMEOUT_MS) {
  try {
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message),
      timeoutMs,
      "demo_tab_timeout",
    );
  } catch {
    return null;
  }
}

async function waitDemoTab(tabId, predicate, timeoutMs, label) {
  const deadline = now() + timeoutMs;
  let last = null;
  while (now() < deadline) {
    last = await demoTabMessage(tabId, { type: "DEMO_PING" }, 5_000);
    if (last && predicate(last)) return last;
    await demoSleep(1_000);
  }
  const error = new Error(`${label}_timeout`);
  error.detail = last;
  throw error;
}

// Chrome refuses tab edits while the user drags a tab ("Tabs cannot be edited
// right now"); the second one-action run died on it. Retry briefly instead.
async function retryDemoTabOperation(operation, label) {
  let lastError = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!/cannot be edited|dragging/i.test(String(error?.message || error))) throw error;
      await demoSleep(750);
    }
  }
  const error = new Error(`${label}_tabs_locked`);
  error.detail = { reason: String(lastError?.message || lastError).slice(0, 120) };
  throw error;
}

async function activateDemoTab(tabId) {
  try {
    const tab = await retryDemoTabOperation(
      () => chrome.tabs.update(tabId, { active: true }),
      "activate",
    );
    if (chrome.windows?.update && Number.isSafeInteger(tab?.windowId)) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await demoSleep(800);
    return true;
  } catch {
    return false;
  }
}

async function createDemoTab(url, active, windowId = undefined) {
  const tab = await retryDemoTabOperation(
    () =>
      chrome.tabs.create({
        url,
        active,
        ...(Number.isSafeInteger(windowId) ? { windowId } : {}),
      }),
    "create_tab",
  );
  if (!Number.isSafeInteger(tab?.id)) throw new Error("demo_tab_create_failed");
  await rememberDemoTab(tab.id);
  return tab;
}

// Tabs the demo opened are remembered so a later run can close leftovers. A
// run that failed before joining used to leave two Meet tabs parked on the
// pre-join page, and a fresh pair beside them then sat at "Getting ready…".
const DEMO_TABS_STORAGE_KEY = "demoTabs";

async function rememberDemoTab(tabId) {
  try {
    const data = await chrome.storage.session.get([DEMO_TABS_STORAGE_KEY]);
    const ids = Array.isArray(data?.[DEMO_TABS_STORAGE_KEY]) ? data[DEMO_TABS_STORAGE_KEY] : [];
    if (!ids.includes(tabId)) ids.push(tabId);
    await chrome.storage.session.set({ [DEMO_TABS_STORAGE_KEY]: ids.slice(-8) });
  } catch {
    // Best effort only.
  }
}

async function closeDemoTabs(tabIds) {
  const closed = [];
  for (const tabId of tabIds) {
    if (!Number.isSafeInteger(tabId) || typeof chrome.tabs?.remove !== "function") continue;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!String(tab?.url || "").startsWith("https://meet.google.com/")) continue;
      await chrome.tabs.remove(tabId);
      closed.push(tabId);
    } catch {
      // Already gone or not ours any more.
    }
  }
  try {
    await chrome.storage.session.set({ [DEMO_TABS_STORAGE_KEY]: [] });
  } catch {
    // Best effort only.
  }
  return closed;
}

async function closeStaleDemoTabs() {
  const ids = new Set();
  try {
    const data = await chrome.storage.session.get([DEMO_TABS_STORAGE_KEY]);
    for (const id of Array.isArray(data?.[DEMO_TABS_STORAGE_KEY])
      ? data[DEMO_TABS_STORAGE_KEY]
      : [])
      ids.add(id);
  } catch {
    // Nothing remembered.
  }
  // Meet tabs parked outside a call (pre-join, or "you left") are leftovers of
  // earlier runs; a tab that is inside a call is never touched.
  try {
    if (typeof chrome.tabs?.query === "function") {
      for (const tab of await chrome.tabs.query({ url: "https://meet.google.com/*" })) {
        if (!Number.isSafeInteger(tab?.id) || ids.has(tab.id)) continue;
        if (!Meet.getMeetingCode(tab.url || "")) continue;
        const status = await demoTabMessage(tab.id, { type: "DEMO_PING" }, 3_000);
        if (status && status.inMeeting === false && status.sttStatus !== "running") ids.add(tab.id);
      }
    }
  } catch {
    // Best effort only.
  }
  return ids.size ? closeDemoTabs([...ids]) : [];
}

async function resolveDemoMeeting(command) {
  if (typeof command.meetingCode === "string") {
    return {
      code: command.meetingCode,
      url: `https://meet.google.com/${command.meetingCode}`,
      tab: null,
      created: false,
    };
  }
  // Meet's /new creates an instant meeting for the signed-in account and
  // redirects to its code.
  const tab = await createDemoTab(DEMO_MEET_NEW_URL, true);
  const deadline = now() + 60_000;
  while (now() < deadline) {
    await demoSleep(750);
    let current = null;
    try {
      current = await chrome.tabs.get(tab.id);
    } catch {
      throw new Error("demo_meeting_tab_lost");
    }
    const code = Meet.getMeetingCode(current?.url || "");
    if (code) {
      // Meet moved this tab from /new to the meeting without a full page load.
      // Reload it on the real address so the content script and the audio
      // bridge start the way they do on any other joined tab.
      const url = `https://meet.google.com/${code}`;
      await retryDemoTabOperation(() => chrome.tabs.update(tab.id, { url }), "reload_meeting_tab");
      await demoSleep(1_500);
      return { code, url, tab: { ...current, url }, created: true };
    }
  }
  throw new Error("demo_meeting_create_timeout");
}

async function seatDemoTab(tabId, selections, mute) {
  await waitDemoTab(tabId, () => true, 45_000, "content_ready");
  await activateDemoTab(tabId);
  // The listening tab turns Meet's captions on so the meeting record gets speaker names.
  const captions = selections.mode === "listener";
  let join = await demoTabMessage(
    tabId,
    { type: "DEMO_JOIN", mute, captions, timeoutMs: 75_000 },
    80_000,
  );
  if (!join?.joined) {
    const error = new Error("join_failed");
    error.detail = join;
    throw error;
  }
  await waitDemoTab(tabId, (status) => status.active === true, 30_000, "panel_active");
  const prepare = await demoTabMessage(tabId, { type: "DEMO_PREPARE", ...selections }, 40_000);
  if (prepare?.ok !== true) {
    const error = new Error("prepare_failed");
    error.detail = prepare;
    throw error;
  }
  // Prepare reloads the tab; the bridge activates on the next load.
  await demoSleep(2_000);
  await waitDemoTab(tabId, () => true, 45_000, "content_after_reload");
  await activateDemoTab(tabId);
  join = await demoTabMessage(
    tabId,
    { type: "DEMO_JOIN", mute, captions, timeoutMs: 75_000 },
    80_000,
  );
  if (!join?.joined) {
    const error = new Error("rejoin_failed");
    error.detail = join;
    throw error;
  }
  const ready = await waitDemoTab(
    tabId,
    (status) => status.active === true && status.bridge?.state === "ready",
    45_000,
    "bridge_ready",
  );
  const configured = await demoTabMessage(tabId, { type: "DEMO_CONFIGURE", ...selections });
  if (configured?.applied !== true) {
    const error = new Error("configure_failed");
    error.detail = configured;
    throw error;
  }
  return ready;
}

// A service worker with no activity is put to sleep; a plain long sleep during
// the grace period could lose the run. Wait in short slices with a tab ping.
async function demoGrace(tabId, totalMs) {
  const deadline = now() + totalMs;
  while (now() < deadline) {
    await demoSleep(Math.min(15_000, Math.max(0, deadline - now())));
    if (now() < deadline) await demoTabMessage(tabId, { type: "DEMO_PING" }, 5_000);
  }
}

function boundedDemoText(value, maximum = 600) {
  return String(value ?? "").slice(0, maximum);
}

async function collectDemoEvidence(context) {
  const session = await sessionSnapshot();
  const communications = Array.isArray(session?.action?.communications)
    ? session.action.communications.slice(-40).map((entry) => ({
        kind: entry.kind,
        status: entry.status,
        text: boundedDemoText(entry.text),
        error: entry.error || null,
        at: Number.isFinite(entry.deliveredAtMs)
          ? new Date(entry.deliveredAtMs).toISOString()
          : Number.isFinite(entry.requestedAtMs)
            ? new Date(entry.requestedAtMs).toISOString()
            : null,
      }))
    : [];
  const completion = Array.isArray(session?.action?.communications)
    ? session.action.communications.find(
        (entry) => entry.kind === "completion" && entry.status === "delivered",
      )
    : null;
  const verified = completion?.verifiedResult;
  return {
    ...context,
    sourceMarker: SOURCE_MARKER,
    sessionStatus: session?.status || null,
    actionStatus: session?.action?.status || null,
    delivered: communications.filter((entry) => entry.status === "delivered").length,
    communications,
    // Shape the one-action runner narrates.
    chatMessages: communications.map((entry) => ({
      at: entry.at,
      text: entry.text,
      status: entry.status,
      kind: entry.kind,
    })),
    workbook:
      verified && typeof verified === "object"
        ? {
            path: boundedDemoText(verified.path, 300),
            sha256: boundedDemoText(verified.sha256, 64),
            bytes: verified.bytes ?? null,
            revision: verified.revision ?? null,
            rowCount: verified.rowCount ?? null,
          }
        : null,
    counters: session?.action?.counters || null,
    // UN-285 diagnostic: what the host tab saw of knocking guests.
    lobby: await lobbyEvidence(context),
  };
}

async function lobbyEvidence(context) {
  const out = {};
  for (const [role, tabId] of [
    ["listener", context?.listenerTabId],
    ["speaker", context?.speakerTabId],
  ]) {
    if (!Number.isSafeInteger(tabId)) continue;
    const status = await demoTabMessage(tabId, { type: "DEMO_PING" }, 3_000);
    if (!status) continue;
    out[role] = {
      scan: status.lobbyScan ?? null,
      history: status.lobbyKnockHistory ?? [],
      admitted: status.lobbyAdmitted ?? [],
    };
  }
  return Object.keys(out).length ? out : null;
}

async function runDemo(command) {
  const { commandId, engineSetting, taskKind } = command;
  const fixtureId = demoFixtureId(command);
  const contract = actionTaskContract(taskKind, fixtureId);
  const grace = Number(command.playbackGraceMs);
  const playbackGraceMs = Number.isFinite(grace) ? Math.min(Math.max(grace, 0), 120_000) : 20_000;
  const stopBudget = Number(command.stopTimeoutMs);
  const stopTimeoutMs = Number.isFinite(stopBudget)
    ? Math.min(Math.max(stopBudget, 30_000), 600_000)
    : 300_000;
  const context = {
    commandId,
    engineSetting,
    taskKind,
    fixtureId,
    startedAt: new Date(now()).toISOString(),
  };
  const tabs = { speaker: null, listener: null };
  const report = (phase, detail) => {
    demoRun = { ...demoRun, phase };
    return demoReport(commandId, phase, detail);
  };
  const leaveAll = async () => {
    for (const tabId of [tabs.listener, tabs.speaker]) {
      if (Number.isSafeInteger(tabId)) await demoTabMessage(tabId, { type: "DEMO_LEAVE" }, 5_000);
    }
  };
  try {
    const closedStale = await closeStaleDemoTabs();
    await report("claimed", { sourceMarker: SOURCE_MARKER, closedStaleTabs: closedStale });
    const meeting = await resolveDemoMeeting(command);
    context.meetingCode = meeting.code;
    await report("meeting_created", { meetingCode: meeting.code, created: meeting.created });

    const speakerTab = meeting.tab || (await createDemoTab(meeting.url, true));
    tabs.speaker = speakerTab.id;
    const listenerTab = await createDemoTab(meeting.url, false, speakerTab.windowId);
    tabs.listener = listenerTab.id;
    context.speakerTabId = tabs.speaker;
    context.listenerTabId = tabs.listener;
    await report("tabs_ready", { speakerTabId: tabs.speaker, listenerTabId: tabs.listener });

    const selections = { engineSetting, taskKind, fixtureId };
    await seatDemoTab(
      tabs.speaker,
      { ...selections, mode: "speaker", expectedSha256: contract.fixtureSha256 },
      ["camera"],
    );
    await seatDemoTab(tabs.listener, { ...selections, mode: "listener" }, ["microphone", "camera"]);
    await report("joined", { meetingCode: meeting.code });

    const loaded = await demoTabMessage(tabs.speaker, { type: "DEMO_LOAD_FIXTURE" }, 30_000);
    if (loaded?.bridge?.fixtureLoaded !== true) {
      await waitDemoTab(
        tabs.speaker,
        (status) => status.bridge?.fixtureLoaded === true,
        30_000,
        "fixture_load",
      );
    }
    await report("prepared", { fixtureSha256: contract.fixtureSha256 });

    await activateDemoTab(tabs.listener);
    let started = await demoTabMessage(
      tabs.listener,
      { type: "DEMO_START", ...selections },
      45_000,
    );
    if (started?.started !== true && started?.inMeeting === false) {
      // Meet occasionally drops a freshly rejoined tab within seconds (demo run 7:
      // "start_cancelled" with the listener back in the lobby). Seat it once more
      // rather than failing the whole run on a transient presence loss.
      await report("listener_reseat", { reason: started?.error || "listener_not_in_meeting" });
      await seatDemoTab(tabs.listener, { ...selections, mode: "listener" }, [
        "microphone",
        "camera",
      ]);
      await activateDemoTab(tabs.listener);
      started = await demoTabMessage(tabs.listener, { type: "DEMO_START", ...selections }, 45_000);
    }
    if (started?.started !== true) {
      const error = new Error("start_failed");
      error.detail = started;
      throw error;
    }
    await waitDemoTab(
      tabs.listener,
      (status) => status.sttStatus === "running",
      45_000,
      "listener_running",
    );
    context.playedAt = null;
    await report("started", { engineSetting, taskKind, fixtureId });

    const played = await demoTabMessage(tabs.speaker, { type: "DEMO_PLAY" }, 15_000);
    if (played?.ok !== true) {
      const error = new Error("play_failed");
      error.detail = played;
      throw error;
    }
    context.playedAt = new Date(now()).toISOString();
    await report("playing", {
      at: context.playedAt,
      durationMs: Number.isFinite(contract?.fixtureDurationMs) ? contract.fixtureDurationMs : null,
    });
    await activateDemoTab(tabs.listener);
    const playbackBudgetMs = Math.max(
      240_000,
      (Number.isFinite(contract?.fixtureDurationMs) ? contract.fixtureDurationMs : 0) + 90_000,
    );
    await waitDemoTab(
      tabs.speaker,
      (status) => status.bridge?.state === "complete",
      playbackBudgetMs,
      "playback",
    );
    await report("playback_complete", {});

    await demoGrace(tabs.listener, playbackGraceMs);
    context.stoppedAt = new Date(now()).toISOString();
    await activateDemoTab(tabs.listener);
    await demoTabMessage(tabs.listener, { type: "DEMO_STOP" }, 60_000);
    await waitDemoTab(
      tabs.listener,
      (status) => ["stopped", "error"].includes(status.sttStatus),
      stopTimeoutMs,
      "session_stop",
    );
    await report("stopped", { stoppedAt: context.stoppedAt });

    const evidence = await collectDemoEvidence(context);
    await leaveAll();
    await demoSleep(1_500);
    await closeDemoTabs([tabs.listener, tabs.speaker]);
    await demoReport(commandId, "complete", { delivered: evidence.delivered }, evidence);
    return { ok: true };
  } catch (error) {
    const detail = {
      reason: String(error?.message || error).slice(0, 120),
      phase: demoRun?.phase || null,
      last: error?.detail ? JSON.parse(JSON.stringify(error.detail)) : null,
    };
    if (Number.isSafeInteger(tabs.listener) && context.playedAt !== undefined) {
      // The listener session was started; stop it explicitly so the next run
      // does not find a live session, and record what state it reached.
      await demoTabMessage(tabs.listener, { type: "DEMO_STOP" }, 30_000);
      try {
        const stopped = await waitDemoTab(
          tabs.listener,
          (status) => ["stopped", "error"].includes(status.sttStatus),
          60_000,
          "failure_stop",
        );
        detail.listenerStatus = stopped?.sttStatus || null;
      } catch (stopError) {
        detail.listenerStatus = stopError?.detail?.sttStatus || "unknown";
      }
    }
    let evidence = null;
    try {
      evidence = await collectDemoEvidence(context);
    } catch {
      evidence = null;
    }
    await leaveAll();
    // Tabs that never joined must not linger on the pre-join page: a fresh
    // pair beside them is what left later runs stuck at "Getting ready…".
    await demoSleep(1_500);
    detail.closedTabs = await closeDemoTabs([tabs.listener, tabs.speaker]);
    await demoReport(commandId, "failed", detail, evidence);
    return { ok: false, error: detail.reason };
  }
}

// UN-285 S3: the teammate's own window runs the teammate's session. The seat
// window is already asking to join (or inside) the meeting; once the host lets
// it in, start listening and talking there, and stop when the dashboard takes
// the seat out, the meeting ends, or the session itself stops.
const SEAT_ADMISSION_TIMEOUT_MS = 10 * 60_000;
const SEAT_SESSION_MAX_MS = 3 * 60 * 60_000;
const SEAT_POLL_MS = 5_000;

async function seatLeavingRequested(seat) {
  try {
    const response = await withTimeout(
      fetch(SEAT_REQUESTS_URL, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        headers: { Accept: "application/json" },
      }),
      DEMO_BROKER_TIMEOUT_MS,
      "seat_broker_timeout",
    );
    if (response?.status !== 200) return false;
    const payload = await response.json();
    return (Array.isArray(payload?.leaving) ? payload.leaving : []).some(
      (entry) => seatSlug(entry?.alias) === seat,
    );
  } catch {
    return false;
  }
}

async function runSeatSession(command) {
  const { commandId, engineSetting, taskKind, meetingCode, seat } = command;
  const context = {
    commandId,
    engineSetting,
    taskKind,
    fixtureId: null,
    meetingCode,
    seat,
    speakerTabId: null,
    listenerTabId: null,
    startedAt: new Date(now()).toISOString(),
    playedAt: undefined,
    stoppedAt: null,
  };
  const report = (phase, detail) => {
    demoRun = { ...demoRun, phase };
    return demoReport(commandId, phase, detail);
  };
  let tabId = null;
  let started = false;
  try {
    await report("claimed", { sourceMarker: SOURCE_MARKER, seat, meetingCode });
    const findDeadline = now() + 60_000;
    while (now() < findDeadline && tabId === null) {
      const tabs = await chrome.tabs.query({ url: "https://meet.google.com/*" });
      const match = tabs.find((tab) => Meet.getMeetingCode(tab.url || "") === meetingCode);
      if (Number.isSafeInteger(match?.id)) tabId = match.id;
      else await demoSleep(2_000);
    }
    if (tabId === null) throw new Error("seat_tab_missing");
    context.listenerTabId = tabId;
    await report("tabs_ready", { listenerTabId: tabId });
    const admitted = await waitDemoTab(
      tabId,
      (status) => status.inMeeting === true,
      SEAT_ADMISSION_TIMEOUT_MS,
      "admission",
    );
    await report("joined", { meetingCode, lobbyAdmitted: admitted?.lobbyAdmitted ?? null });
    await waitDemoTab(tabId, (status) => status.active === true, 30_000, "panel_active");
    // The seat's audio bridge was armed on its identity page before the
    // meeting opened (content.js); listening cannot start until it is ready.
    await waitDemoTab(tabId, (status) => status.bridge?.state === "ready", 45_000, "bridge_ready");
    const configured = await demoTabMessage(tabId, {
      type: "DEMO_CONFIGURE",
      engineSetting,
      taskKind,
    });
    if (configured?.applied !== true) {
      const error = new Error("configure_failed");
      error.detail = configured;
      throw error;
    }
    await report("prepared", { engineSetting, taskKind });
    const startResult = await demoTabMessage(
      tabId,
      { type: "DEMO_START", engineSetting, taskKind, fixtureId: null },
      90_000,
    );
    if (startResult?.started !== true) {
      const error = new Error("start_failed");
      error.detail = startResult;
      throw error;
    }
    started = true;
    context.playedAt = new Date(now()).toISOString();
    await waitDemoTab(
      tabId,
      (status) => status.sttStatus === "running",
      45_000,
      "listener_running",
    );
    await report("started", { engineSetting, taskKind });
    const sessionDeadline = now() + SEAT_SESSION_MAX_MS;
    let reason = "time_limit";
    while (now() < sessionDeadline) {
      await demoSleep(SEAT_POLL_MS);
      const status = await demoTabMessage(tabId, { type: "DEMO_PING" }, 5_000);
      if (!status) {
        reason = "tab_lost";
        break;
      }
      if (status.inMeeting === false) {
        reason = "meeting_left";
        break;
      }
      if (!["running", "starting"].includes(status.sttStatus)) {
        reason = `session_${status.sttStatus}`;
        break;
      }
      if (await seatLeavingRequested(seat)) {
        reason = "leaving";
        break;
      }
    }
    context.stoppedAt = new Date(now()).toISOString();
    if (reason !== "tab_lost") {
      await demoTabMessage(tabId, { type: "DEMO_STOP" }, 60_000);
      try {
        await waitDemoTab(
          tabId,
          (status) => ["stopped", "error"].includes(status.sttStatus),
          120_000,
          "session_stop",
        );
      } catch {
        // Stop is best effort once the meeting is gone.
      }
    }
    await report("stopped", { stoppedAt: context.stoppedAt, reason });
    const evidence = await collectDemoEvidence(context);
    if (reason !== "tab_lost") await demoTabMessage(tabId, { type: "DEMO_LEAVE" }, 5_000);
    await demoReport(commandId, "complete", { delivered: evidence.delivered, reason }, evidence);
    return { ok: true };
  } catch (error) {
    const detail = {
      reason: String(error?.message || error).slice(0, 120),
      phase: demoRun?.phase || null,
      last: error?.detail ? JSON.parse(JSON.stringify(error.detail)) : null,
      seat,
    };
    if (started && tabId !== null) {
      await demoTabMessage(tabId, { type: "DEMO_STOP" }, 30_000);
    }
    let evidence = null;
    try {
      evidence = await collectDemoEvidence(context);
    } catch {
      evidence = null;
    }
    await demoReport(commandId, "failed", detail, evidence);
    return { ok: false, error: detail.reason };
  }
}

// A read-only "is anything running" check for the demo poll. The reload check
// (`devReloadBusy`) also reconciles bridge runs and retries mute restores; the
// demo poll must not repeat those side effects on every tick.
async function demoPollBusy() {
  await ensureRecovered();
  const session = await sessionSnapshot();
  return Boolean(
    SttState.isActiveStatus(session.status) ||
    currentAttempt ||
    currentConfiguredAttempt ||
    offscreenOwnerSessionId ||
    cleanupTasks.size > 0,
  );
}

async function runDemoPoll() {
  // A worker that is about to reload itself must not claim a command it will
  // never finish (review finding: stale extension claiming, then reloading).
  if (demoRun || devReloadScheduled || acknowledgedDevReload || typeof fetch !== "function") {
    return { status: "busy" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return { status: "not_development" };
  if (await demoPollBusy()) return { status: "session_active" };
  if (demoRun || devReloadScheduled || acknowledgedDevReload) return { status: "busy" };
  const command = await fetchDemoCommand();
  if (!command) return { status: "no_command" };
  if (demoRun) return { status: "busy" };
  demoRun = { commandId: command.commandId, phase: "claimed", startedAt: now() };
  // A seat window only ever receives seat sessions; the owner's window only
  // receives demos. The broker addresses them, this is the last check.
  const runner = command.type === "run_seat_session" ? runSeatSession : runDemo;
  void runner(command).finally(() => {
    demoRun = null;
  });
  return { status: "claimed", commandId: command.commandId, type: command.type };
}

function pollDemoCommand() {
  // Two alarm ticks (or startup plus a tick) must not claim the same command.
  if (demoPollPromise) return demoPollPromise;
  const pending = runDemoPoll().finally(() => {
    if (demoPollPromise === pending) demoPollPromise = null;
  });
  demoPollPromise = pending;
  return pending;
}

async function runDevReloadBrokerCheck(developmentConfirmed = false) {
  const bridgeCleanupAttempts = new Set();
  if (demoRun) return { status: "demo_running" };
  if (devReloadReserved()) return { status: "reload_reserved" };
  if (!developmentConfirmed) {
    const development = await requireDevelopmentInstall();
    if (!development.ok) return { status: "not_development" };
  }
  if (await devReloadBusy(bridgeCleanupAttempts)) return { status: "busy" };

  const targetSourceMarker = await fetchDevReloadBrokerTarget();
  if (!targetSourceMarker) return { status: "target_unavailable" };
  if (targetSourceMarker === SOURCE_MARKER) return { status: "current" };
  if (devReloadReserved() || (await devReloadBusy(bridgeCleanupAttempts))) {
    return { status: "busy" };
  }
  if (!(await recordDevReloadBrokerReceipt(targetSourceMarker))) {
    return { status: "receipt_unavailable" };
  }
  if (devReloadReserved() || (await devReloadBusy(bridgeCleanupAttempts))) {
    return { status: "busy" };
  }

  devReloadScheduled = true;
  try {
    chrome.runtime.reload();
    return { status: "reload_requested" };
  } catch {
    devReloadScheduled = false;
    return { status: "reload_failed" };
  }
}

function checkDevReloadBroker(developmentConfirmed = false) {
  if (devReloadBrokerCheckPromise) return devReloadBrokerCheckPromise;
  const pending = runDevReloadBrokerCheck(developmentConfirmed).finally(() => {
    if (devReloadBrokerCheckPromise === pending) devReloadBrokerCheckPromise = null;
  });
  devReloadBrokerCheckPromise = pending;
  return pending;
}

async function ensureDevReloadBrokerAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  try {
    const existing = await chrome.alarms.get(DEV_RELOAD_BROKER_ALARM);
    if (!existing) {
      await chrome.alarms.create(DEV_RELOAD_BROKER_ALARM, {
        periodInMinutes: DEV_RELOAD_BROKER_PERIOD_MINUTES,
      });
    }
  } catch {
    // A missing alarm must not affect normal extension behavior.
  }
}

async function initializeDevReloadBroker() {
  if (typeof fetch !== "function" || !chrome.alarms?.onAlarm) return;
  const development = await requireDevelopmentInstall();
  if (!development.ok) return;
  await ensureDevReloadBrokerAlarm();
  await checkDevReloadBroker(true);
  await pollDemoCommand();
}

function base64FromBytes(bytes) {
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  }
  return btoa(parts.join(""));
}

async function fetchApprovedActionFixture(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  const taskKind = message.taskKind || "action_item";
  const fixtureId = message.fixtureId || DEFAULT_ACTION_FIXTURE_IDS[taskKind];
  const contract = actionTaskContract(taskKind, fixtureId);
  if (
    !identity.ok ||
    !contract ||
    message.contentSourceMarker !== SOURCE_MARKER ||
    message.expectedSha256 !== contract.fixtureSha256 ||
    !BRIDGE_ID_RE.test(message.runId || "")
  ) {
    return { ok: false, error: "approved_fixture_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  await ensureBridgeRunsLoaded();
  const run = bridgeRuns.get(message.runId);
  if (
    !run ||
    run.mode !== "speaker" ||
    run.tabId !== identity.tabId ||
    run.meetingCode !== identity.meetingCode ||
    run.state !== "ready" ||
    !run.muteVerified
  ) {
    return { ok: false, error: "approved_fixture_bridge_not_ready" };
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 5000) : null;
  try {
    const response = await fetch(contract.fixtureUrl, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: { Accept: "audio/wav" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const contentLength = Number(response?.headers?.get?.("content-length"));
    if (
      !response?.ok ||
      response.headers.get("content-type") !== "audio/wav" ||
      response.headers.get("x-usefulnote-sha256") !== contract.fixtureSha256 ||
      !Number.isSafeInteger(contentLength) ||
      contentLength < 44 ||
      contentLength > DEV_ACTION_FIXTURE_MAX_BYTES
    ) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== contentLength) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = [...new Uint8Array(digest)]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
    if (sha256 !== contract.fixtureSha256) {
      return { ok: false, error: "approved_fixture_not_ready" };
    }
    return {
      ok: true,
      sourceMarker: SOURCE_MARKER,
      taskKind,
      fixtureId: contract.fixtureId,
      sha256,
      bytes: bytes.length,
      wavBase64: base64FromBytes(bytes),
    };
  } catch {
    return { ok: false, error: "approved_fixture_not_ready" };
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

async function devReloadStatus(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (!identity.ok || !validDevReloadBase(message)) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  return { ok: true, backgroundSourceMarker: SOURCE_MARKER };
}

async function activateDevReload(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (
    !identity.ok ||
    !validDevReloadBase(message) ||
    message.currentSourceMarker !== SOURCE_MARKER ||
    !SOURCE_MARKER_RE.test(message.targetSourceMarker || "") ||
    message.targetSourceMarker === SOURCE_MARKER
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  if (devReloadScheduled || acknowledgedDevReload) {
    return { ok: false, error: "dev_reload_busy" };
  }
  if (devReloadActivation?.expiresAt > now()) {
    return { ok: false, error: "dev_reload_activation_busy" };
  }
  devReloadActivation = null;
  if (await devReloadBusy()) return { ok: false, error: "dev_reload_busy" };

  devReloadActivation = {
    requestId: message.requestId,
    activationId: randomHex(16),
    activationToken: randomHex(24),
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    currentSourceMarker: SOURCE_MARKER,
    targetSourceMarker: message.targetSourceMarker,
    expiresAt: now() + DEV_RELOAD_ACTIVATION_TTL_MS,
  };
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    targetSourceMarker: devReloadActivation.targetSourceMarker,
    activationId: devReloadActivation.activationId,
    activationToken: devReloadActivation.activationToken,
    expiresAt: devReloadActivation.expiresAt,
  };
}

async function confirmDevReload(message, sender) {
  const identity = devReloadSenderIdentity(sender);
  if (!identity.ok || !validDevReloadBase(message)) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  const development = await requireDevelopmentInstall();
  if (!development.ok) return development;
  const activation = devReloadActivation;
  if (!activation) {
    return { ok: false, error: "dev_reload_activation_missing_or_used" };
  }
  devReloadActivation = null;
  if (activation.expiresAt <= now()) {
    return { ok: false, error: "dev_reload_activation_expired" };
  }
  if (
    activation.requestId !== message.requestId ||
    activation.activationId !== message.activationId ||
    activation.activationToken !== message.activationToken ||
    activation.tabId !== identity.tabId ||
    activation.meetingCode !== identity.meetingCode ||
    activation.currentSourceMarker !== message.currentSourceMarker ||
    activation.targetSourceMarker !== message.targetSourceMarker
  ) {
    return { ok: false, error: "dev_reload_invalid_request" };
  }
  if (devReloadScheduled || acknowledgedDevReload || (await devReloadBusy())) {
    return { ok: false, error: "dev_reload_busy" };
  }
  acknowledgedDevReload = {
    activationId: activation.activationId,
    targetSourceMarker: activation.targetSourceMarker,
  };
  return {
    ok: true,
    backgroundSourceMarker: SOURCE_MARKER,
    targetSourceMarker: activation.targetSourceMarker,
    activationId: activation.activationId,
    reloadAfterMs: DEV_RELOAD_DELAY_MS,
  };
}

function scheduleAcknowledgedDevReload(activationId) {
  if (acknowledgedDevReload?.activationId !== activationId || devReloadScheduled) return;
  acknowledgedDevReload = null;
  devReloadScheduled = true;
  setTimeout(() => {
    try {
      chrome.runtime.reload();
    } catch {
      devReloadScheduled = false;
    }
  }, DEV_RELOAD_DELAY_MS);
}

function ownsPageSession(session, identity) {
  return session.tabId === identity.tabId && session.meetingCode === identity.meetingCode;
}

function configuredEngines(engineSetting) {
  if (typeof engineSetting !== "string" || !engineSetting) return null;
  const engines = SttState.enginesFor(engineSetting);
  if (
    !Array.isArray(engines) ||
    !engines.length ||
    new Set(engines).size !== engines.length ||
    engines.some((engine) => !VALID_ENGINES.has(engine))
  ) {
    return null;
  }
  return engines;
}

function configuredAttemptOwnedBy(identity) {
  return Boolean(
    currentConfiguredAttempt &&
    currentConfiguredAttempt.tabId === identity.tabId &&
    currentConfiguredAttempt.meetingCode === identity.meetingCode,
  );
}

function cancelConfiguredAttempt(tabId, meetingCode) {
  if (
    currentConfiguredAttempt &&
    currentConfiguredAttempt.tabId === tabId &&
    (!meetingCode || currentConfiguredAttempt.meetingCode === meetingCode)
  ) {
    currentConfiguredAttempt.cancelled = true;
    return true;
  }
  return false;
}

function persistedBridgeRun(run) {
  return {
    runId: run.runId,
    mode: run.mode,
    tabId: run.tabId,
    meetingCode: run.meetingCode,
    state: run.state,
    sessionId: run.sessionId || null,
    expectedSequence: run.expectedSequence,
    previousMuted: run.previousMuted,
    muteVerified: Boolean(run.muteVerified),
    muteOwned: Boolean(run.muteOwned),
    error: run.error || null,
    createdAt: run.createdAt,
    expiresAt: run.expiresAt,
  };
}

function normalizePersistedBridgeRun(raw) {
  if (
    !raw ||
    !BRIDGE_ID_RE.test(raw.runId || "") ||
    !["listener", "speaker"].includes(raw.mode) ||
    !Number.isInteger(raw.tabId) ||
    typeof raw.meetingCode !== "string" ||
    Meet.getMeetingCode(`https://meet.google.com/${raw.meetingCode}`) !== raw.meetingCode ||
    !BRIDGE_STATES.has(raw.state) ||
    !Number.isSafeInteger(raw.expectedSequence) ||
    raw.expectedSequence < 1 ||
    !Number.isFinite(raw.expiresAt)
  ) {
    return null;
  }
  return {
    runId: raw.runId,
    mode: raw.mode,
    tabId: raw.tabId,
    meetingCode: raw.meetingCode,
    state: raw.state,
    sessionId: BRIDGE_ID_RE.test(raw.sessionId || "") ? raw.sessionId : null,
    expectedSequence: raw.expectedSequence,
    previousMuted: typeof raw.previousMuted === "boolean" ? raw.previousMuted : null,
    muteVerified: Boolean(raw.muteVerified),
    muteOwned: Boolean(raw.muteOwned),
    error: typeof raw.error === "string" ? raw.error.slice(0, 64) : null,
    draining: false,
    drainVerified: false,
    drainFailed: false,
    lastPersistedExpectedSequence: raw.expectedSequence,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
    expiresAt: raw.expiresAt,
  };
}

async function saveBridgeRuns() {
  const snapshot = [...bridgeRuns.values()].map(persistedBridgeRun);
  const operation = bridgeSaveQueue
    .catch(() => {})
    .then(() =>
      chrome.storage.session.set({
        [BRIDGE_RUNS_STORAGE_KEY]: snapshot,
      }),
    );
  bridgeSaveQueue = operation.catch(() => {});
  await operation;
}

async function ensureBridgeRunsLoaded() {
  if (bridgeRunsLoaded) return;
  if (!bridgeRunsLoadPromise) {
    const pending = (async () => {
      const data = await chrome.storage.session.get([BRIDGE_RUNS_STORAGE_KEY]);
      const stored = Array.isArray(data[BRIDGE_RUNS_STORAGE_KEY])
        ? data[BRIDGE_RUNS_STORAGE_KEY]
        : [];
      for (const value of stored) {
        const run = normalizePersistedBridgeRun(value);
        if (run) bridgeRuns.set(run.runId, run);
      }
      bridgeRunsLoaded = true;
      const expired = [...bridgeRuns.values()].filter((run) => run.expiresAt <= now());
      for (const run of expired) {
        await releaseBridgeRun(run.runId, "bridge_expired");
      }
    })().finally(() => {
      if (bridgeRunsLoadPromise === pending) bridgeRunsLoadPromise = null;
    });
    bridgeRunsLoadPromise = pending;
  }
  await bridgeRunsLoadPromise;
}

function bridgeSpecMatches(script) {
  return Boolean(
    script &&
    script.id === BRIDGE_SCRIPT_SPEC.id &&
    script.runAt === BRIDGE_SCRIPT_SPEC.runAt &&
    script.world === BRIDGE_SCRIPT_SPEC.world &&
    script.persistAcrossSessions === false &&
    JSON.stringify(script.matches) === JSON.stringify(BRIDGE_SCRIPT_SPEC.matches) &&
    JSON.stringify(script.js) === JSON.stringify(BRIDGE_SCRIPT_SPEC.js),
  );
}

async function ensureBridgeRegistration() {
  if (!chrome.scripting?.registerContentScripts) {
    bridgeRegistrationState = { status: "unavailable", error: "registration_unavailable" };
    return { ok: false, ...bridgeRegistrationState };
  }
  if (!bridgeRegistrationPromise) {
    const pending = (async () => {
      try {
        const scripts = await chrome.scripting.getRegisteredContentScripts({
          ids: [BRIDGE_SCRIPT_ID],
        });
        if (scripts.length !== 1 || !bridgeSpecMatches(scripts[0])) {
          if (scripts.length) {
            await chrome.scripting.unregisterContentScripts({ ids: [BRIDGE_SCRIPT_ID] });
          }
          await chrome.scripting.registerContentScripts([{ ...BRIDGE_SCRIPT_SPEC }]);
        }
        bridgeRegistrationState = { status: "registered", error: null };
        return { ok: true, ...bridgeRegistrationState };
      } catch {
        bridgeRegistrationState = { status: "error", error: "registration_failed" };
        return { ok: false, ...bridgeRegistrationState };
      }
    })().finally(() => {
      if (bridgeRegistrationPromise === pending) bridgeRegistrationPromise = null;
    });
    bridgeRegistrationPromise = pending;
  }
  return bridgeRegistrationPromise;
}

function sanitizeBridgeRun(run) {
  return {
    runId: run.runId,
    mode: run.mode,
    state: run.state,
    sessionId: run.sessionId || null,
    expectedSequence: run.expectedSequence,
    drainVerified: run.mode === "listener" ? run.drainVerified === true : null,
    muteVerified: run.mode === "speaker" ? Boolean(run.muteVerified) : null,
    error: run.error || null,
  };
}

function bridgeStateSnapshot(runs = [...bridgeRuns.values()]) {
  return {
    registration: { ...bridgeRegistrationState },
    runs: runs.map(sanitizeBridgeRun),
  };
}

function bridgeRunForIdentity(identity, mode) {
  return [...bridgeRuns.values()].find(
    (run) =>
      run.tabId === identity.tabId &&
      run.meetingCode === identity.meetingCode &&
      (!mode || run.mode === mode),
  );
}

async function verifiedTab(tabId) {
  if (!chrome.tabs?.get) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function muteSpeakerRun(run, senderTab) {
  const before = (await verifiedTab(run.tabId)) || senderTab;
  run.previousMuted = Boolean(before?.mutedInfo?.muted);
  if (run.previousMuted) {
    run.muteVerified = true;
    run.muteOwned = false;
    return true;
  }
  let updated;
  try {
    updated = await chrome.tabs.update(run.tabId, { muted: true });
  } catch {
    return false;
  }
  const after = updated?.mutedInfo?.muted ? updated : await verifiedTab(run.tabId);
  run.muteVerified = Boolean(after?.mutedInfo?.muted);
  run.muteOwned = Boolean(run.muteVerified && after?.mutedInfo?.extensionId === chrome.runtime.id);
  if (run.muteVerified && run.muteOwned) return true;
  try {
    await chrome.tabs.update(run.tabId, { muted: false });
  } catch {
    // The failed verification remains visible and cleanup retains the run.
  }
  run.muteVerified = false;
  run.muteOwned = false;
  return false;
}

async function restoreSpeakerMute(run, tabClosed) {
  if (run.mode !== "speaker" || !run.muteOwned || run.previousMuted || tabClosed) return true;
  const tab = await verifiedTab(run.tabId);
  if (!tab) return tabClosed;
  if (!tab.mutedInfo?.muted || tab.mutedInfo.extensionId !== chrome.runtime.id) return true;
  try {
    const updated = await chrome.tabs.update(run.tabId, { muted: false });
    return updated?.mutedInfo?.muted === false;
  } catch {
    return false;
  }
}

async function releaseBridgeRun(runId, reason, options = {}) {
  const run = bridgeRuns.get(runId);
  if (!run) return { ok: true, stale: true };
  if (options.sendControl !== false && !options.tabClosed) {
    try {
      await chrome.tabs.sendMessage(run.tabId, {
        type: "BRIDGE_CONTROL",
        payload: {
          runId: run.runId,
          mode: run.mode,
          sessionId: run.sessionId || null,
          state: "cleanup",
        },
      });
    } catch {
      // Navigation may already have removed the content script.
    }
  }
  const muteRestored = await restoreSpeakerMute(run, Boolean(options.tabClosed));
  if (!muteRestored) {
    run.state = "error";
    run.error = "mute_restore_failed";
    await saveBridgeRuns();
    return { ok: false, error: run.error };
  }
  bridgeRuns.delete(runId);
  bridgeQueues.delete(runId);
  await saveBridgeRuns();
  return { ok: true, reason: typeof reason === "string" ? reason : "bridge_released" };
}

async function releaseBridgeRunsForTab(tabId, meetingCode, reason, options = {}) {
  await ensureBridgeRunsLoaded();
  const runs = [...bridgeRuns.values()].filter(
    (run) => run.tabId === tabId && (!meetingCode || run.meetingCode === meetingCode),
  );
  return Promise.all(runs.map((run) => releaseBridgeRun(run.runId, reason, options)));
}

async function registerBridgePage(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (
    !payload ||
    !BRIDGE_ID_RE.test(payload.runId || "") ||
    !["listener", "speaker"].includes(payload.mode) ||
    payload.state !== "hooked"
  ) {
    return { ok: false, error: "invalid_bridge_ready" };
  }
  await ensureBridgeRunsLoaded();
  const registration = await ensureBridgeRegistration();
  if (!registration.ok) return registration;
  const existing = bridgeRuns.get(payload.runId);
  if (
    existing &&
    (existing.tabId !== identity.tabId ||
      existing.meetingCode !== identity.meetingCode ||
      existing.mode !== payload.mode)
  ) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  const otherForTab = [...bridgeRuns.values()].find(
    (run) => run.runId !== payload.runId && run.tabId === identity.tabId,
  );
  if (otherForTab) {
    // Preparing a fixture role reloads the tab, so a second announcement from
    // the same tab means the earlier run's page is gone. Keep the busy guard
    // only while that run still owns a live capture/action session; otherwise
    // release the superseded record (restoring any speaker mute it owns) so the
    // new role replaces it cleanly instead of being refused forever.
    await ensureRecovered();
    const currentSession = await sessionSnapshot();
    const ownsLiveSession = Boolean(
      SttState.isActiveStatus(currentSession.status) &&
      currentSession.bridgeRunId === otherForTab.runId &&
      currentSession.tabId === otherForTab.tabId,
    );
    if (ownsLiveSession) return { ok: false, error: "bridge_tab_busy" };
    const superseded = await releaseBridgeRun(otherForTab.runId, "bridge_run_superseded", {
      sendControl: false,
    });
    if (!superseded.ok) return { ok: false, error: "bridge_tab_busy" };
  }
  const run = existing || {
    runId: payload.runId,
    mode: payload.mode,
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    state: "hooked",
    sessionId: null,
    expectedSequence: 1,
    previousMuted: null,
    muteVerified: false,
    muteOwned: false,
    error: null,
    draining: false,
    drainVerified: false,
    drainFailed: false,
    lastPersistedExpectedSequence: 1,
    createdAt: now(),
    expiresAt: now() + 15 * 60 * 1000,
  };
  bridgeRuns.set(run.runId, run);
  if (run.mode === "speaker" && !run.muteVerified) {
    if (!(await muteSpeakerRun(run, sender.tab))) {
      run.state = "error";
      run.error = "mute_verification_failed";
      await saveBridgeRuns();
      return { ok: false, error: run.error, bridge: sanitizeBridgeRun(run) };
    }
  }
  run.state = "ready";
  run.error = null;
  await saveBridgeRuns();
  return { ok: true, bridge: sanitizeBridgeRun(run), registration: { ...bridgeRegistrationState } };
}

async function bridgeStateForSender(sender) {
  await ensureBridgeRunsLoaded();
  if (!sender?.tab) return bridgeStateSnapshot();
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  return bridgeStateSnapshot(
    [...bridgeRuns.values()].filter(
      (run) => run.tabId === identity.tabId && run.meetingCode === identity.meetingCode,
    ),
  );
}

function errorText(error) {
  if (error && typeof error.message === "string") {
    return error.message;
  }
  return String(error || "unknown_error");
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function providerStartTimeoutMs(engines, action = null) {
  return action || (Array.isArray(engines) && engines.includes("openai"))
    ? OPENAI_START_TIMEOUT_MS
    : START_TIMEOUT_MS;
}

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) {
    return false;
  }
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function reconcileOffscreenCreation() {
  const owner = offscreenOwnerSessionId;
  if (owner) {
    const terminalStatus = await mutateSession((session) => {
      if (
        session.sessionId !== owner ||
        session.status === "starting" ||
        session.status === "running"
      ) {
        return null;
      }
      const terminal = session.error ? "error" : "stopped";
      session.status = "stopping";
      return terminal;
    });
    if (terminalStatus) {
      const pendingCleanup = cleanupTasks.get(owner);
      if (pendingCleanup) await pendingCleanup.catch(() => {});
      const cleaned = await teardownOffscreen(owner, "late_offscreen_creation");
      if (cleaned) await settleSessionAfterCleanup(owner, terminalStatus);
    }
  }

  const audioOwner = offscreenAudioCheckRequestId;
  if (
    audioOwner &&
    audioCheckState.requestId === audioOwner &&
    !["starting", "running"].includes(audioCheckState.status)
  ) {
    const pendingCleanup = audioCleanupTasks.get(audioOwner);
    if (pendingCleanup) await pendingCleanup.catch(() => {});
    await teardownAudioOffscreen(audioOwner, "late_offscreen_creation").catch(() => false);
  }
}

async function ensureSharedOffscreen() {
  if (await hasOffscreen()) {
    return;
  }
  if (!offscreenReady) {
    const creation = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["USER_MEDIA"],
      justification:
        "Capture meeting audio for transcription, permission-safe actions, or an explicit audio health check.",
    });
    const ready = Promise.resolve(creation).finally(() => {
      if (offscreenReady === ready) {
        offscreenReady = null;
      }
    });
    offscreenReady = ready;
    ready.then(reconcileOffscreenCreation, reconcileOffscreenCreation).catch(() => {});
  }
  await offscreenReady;
}

async function ensureOffscreen(sessionId) {
  if (offscreenAudioCheckRequestId) throw new Error("audio_check_busy");
  offscreenOwnerSessionId = sessionId;
  await ensureSharedOffscreen();
}

async function ensureAudioOffscreen(requestId) {
  if (offscreenOwnerSessionId) throw new Error("stt_busy");
  offscreenAudioCheckRequestId = requestId;
  await ensureSharedOffscreen();
}

async function teardownOffscreen(sessionId, reason) {
  if (cleanupTasks.has(sessionId)) {
    return cleanupTasks.get(sessionId);
  }
  const task = (async () => {
    if (offscreenAudioCheckRequestId) return false;
    let session = await sessionSnapshot();
    let stopTimeoutMs = sessionStopTimeoutMs(session);
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    if (offscreenReady) {
      try {
        await withTimeout(offscreenReady, STOP_TIMEOUT_MS, "offscreen_create_stop_timeout");
      } catch {
        return false;
      }
    }
    session = await sessionSnapshot();
    stopTimeoutMs = sessionStopTimeoutMs(session);
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    let exists;
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    if (!exists) {
      if (offscreenOwnerSessionId === sessionId) {
        offscreenOwnerSessionId = null;
      }
      return true;
    }
    const stopResponse = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "STOP",
        sessionId,
        reason: reason || "stopped",
      }),
      stopTimeoutMs,
      "offscreen_stop_timeout",
    ).catch(() => null);
    if (session.mode === "action" && stopResponse?.ok !== true) {
      await mutateSession((current) => {
        if (current.sessionId !== sessionId || !current.action) return;
        current.error = stopResponse?.error || "action_drain_failed";
        current.action.error = current.error;
        current.action.status = "error";
      });
    }
    session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    session = await sessionSnapshot();
    if (
      session.sessionId !== sessionId ||
      (offscreenOwnerSessionId && offscreenOwnerSessionId !== sessionId)
    ) {
      return true;
    }
    if (!exists) {
      if (offscreenOwnerSessionId === sessionId) {
        offscreenOwnerSessionId = null;
      }
      return true;
    }
    try {
      const closing = chrome.offscreen.closeDocument();
      Promise.resolve(closing)
        .then(() => finishLateOffscreenClose(sessionId))
        .catch(() => {});
      await withTimeout(closing, stopTimeoutMs, "offscreen_close_timeout");
    } catch {
      return false;
    }
    if (offscreenOwnerSessionId === sessionId) {
      offscreenOwnerSessionId = null;
    }
    return true;
  })().finally(() => cleanupTasks.delete(sessionId));
  cleanupTasks.set(sessionId, task);
  return task;
}

async function teardownAudioOffscreen(requestId, reason) {
  if (audioCleanupTasks.has(requestId)) return audioCleanupTasks.get(requestId);
  const task = (async () => {
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId)
    ) {
      return true;
    }
    if (offscreenOwnerSessionId) return false;
    if (offscreenReady) {
      try {
        await withTimeout(offscreenReady, STOP_TIMEOUT_MS, "audio_check_offscreen_create_timeout");
      } catch {
        return false;
      }
    }
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId)
    ) {
      return true;
    }
    let exists;
    try {
      exists = await hasOffscreen();
    } catch {
      return false;
    }
    if (!exists) {
      if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
      return true;
    }
    await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "AUDIO_CHECK_CANCEL",
        requestId,
        reason: reason || "audio_check_cancelled",
      }),
      STOP_TIMEOUT_MS,
      "audio_check_offscreen_stop_timeout",
    ).catch(() => null);
    if (
      audioCheckState.requestId !== requestId ||
      (offscreenAudioCheckRequestId && offscreenAudioCheckRequestId !== requestId) ||
      offscreenOwnerSessionId
    ) {
      return true;
    }
    try {
      const closing = chrome.offscreen.closeDocument();
      Promise.resolve(closing)
        .then(() => {
          if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
        })
        .catch(() => {});
      await withTimeout(closing, STOP_TIMEOUT_MS, "audio_check_offscreen_close_timeout");
    } catch {
      return false;
    }
    if (offscreenAudioCheckRequestId === requestId) offscreenAudioCheckRequestId = null;
    return true;
  })().finally(() => audioCleanupTasks.delete(requestId));
  audioCleanupTasks.set(requestId, task);
  return task;
}

async function finishLateOffscreenClose(sessionId) {
  const session = await sessionSnapshot();
  if (session.sessionId !== sessionId || offscreenOwnerSessionId !== sessionId) {
    return;
  }
  offscreenOwnerSessionId = null;
  if (session.status === "stopping") {
    await settleSessionAfterCleanup(sessionId, session.error ? "error" : "stopped");
  }
}

async function settleSessionAfterCleanup(sessionId, terminalStatus) {
  return mutateSession((session) => {
    if (session.sessionId !== sessionId || session.status !== "stopping") {
      return false;
    }
    session.status = terminalStatus;
    session.stoppedAt = now();
    if (session.action) {
      session.action.status =
        terminalStatus === "error" ? "error" : session.action.completion ? "complete" : "stopped";
    }
    for (const provider of Object.values(session.providers)) {
      if (terminalStatus === "error") {
        if (provider.status !== "error") provider.status = "stopped";
      } else if (provider.status !== "error") {
        provider.status = "stopped";
      }
    }
    return true;
  });
}

function providersAreReady(engines, providers) {
  return engines.every((engine) => providers && providers[engine]?.status === "ready");
}

function retainedSessionRuntimeMatches(localSession, remoteSession) {
  if (
    !remoteSession ||
    remoteSession.sessionId !== localSession.sessionId ||
    remoteSession.status !== "running" ||
    !providersAreReady(localSession.engines, remoteSession.providers)
  ) {
    return false;
  }
  if (localSession.mode !== "action") return true;
  return Boolean(
    remoteSession.mode === "action" &&
    remoteSession.action?.runId === localSession.action?.runId &&
    remoteSession.action?.routeId === localSession.action?.routeId &&
    remoteSession.action?.taskKind === localSession.action?.taskKind &&
    remoteSession.providers?.[localSession.action?.routeId]?.status === "ready",
  );
}

async function assessRetainedSession(initial, trigger) {
  if (!SttState.isActiveStatus(initial.status)) return { state: "inactive" };
  if (cleanupTasks.has(initial.sessionId)) {
    return { state: "live", reason: "cleanup_active" };
  }
  if (
    trigger !== "worker_restart_reconciliation" &&
    initial.status === "stopping" &&
    offscreenOwnerSessionId === initial.sessionId
  ) {
    return { state: "live", reason: "late_cleanup_active" };
  }
  if (
    (currentAttempt && currentAttempt.sessionId === initial.sessionId) ||
    (currentConfiguredAttempt && currentConfiguredAttempt.sessionId === initial.sessionId)
  ) {
    return { state: "live", reason: "local_start_active" };
  }

  const ownerTab = Number.isInteger(initial.tabId) ? await verifiedTab(initial.tabId) : null;
  if (!ownerTab) {
    return { state: "stale", reason: "owner_tab_absent", terminalStatus: "stopped" };
  }
  if (Meet.getMeetingCode(ownerTab.url) !== initial.meetingCode) {
    return { state: "stale", reason: "owner_tab_navigated", terminalStatus: "stopped" };
  }

  let exists;
  try {
    exists = await hasOffscreen();
  } catch {
    return { state: "unverified", reason: "offscreen_context_unavailable" };
  }
  if (!exists) {
    return {
      state: "stale",
      reason: "offscreen_missing",
      terminalStatus: initial.status === "stopping" && !initial.error ? "stopped" : "error",
    };
  }

  const remote = await withTimeout(
    chrome.runtime.sendMessage({ target: "offscreen", type: "STATUS" }),
    STOP_TIMEOUT_MS,
    "offscreen_status_timeout",
  ).catch(() => null);
  if (!remote || remote.ok !== true) {
    return { state: "unverified", reason: "offscreen_status_unavailable" };
  }
  if (retainedSessionRuntimeMatches(initial, remote.session)) {
    return { state: "live", reason: "owner_and_runtime_live", remoteSession: remote.session };
  }
  if (!remote.session) {
    return { state: "stale", reason: "offscreen_session_missing", terminalStatus: "error" };
  }
  if (remote.session.sessionId !== initial.sessionId) {
    return { state: "stale", reason: "offscreen_session_mismatch", terminalStatus: "error" };
  }
  if (initial.mode === "action") {
    return { state: "stale", reason: "action_relay_not_live", terminalStatus: "error" };
  }
  return { state: "stale", reason: "capture_runtime_not_live", terminalStatus: "error" };
}

async function cleanupRetainedSession(initial, assessment, trigger) {
  const sessionId = initial.sessionId;
  await ensureBridgeRunsLoaded();
  let ownedBridgeRunId = null;
  const admitted = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !SttState.isActiveStatus(session.status)) return false;
    if (currentAttempt?.sessionId === sessionId) currentAttempt.cancelled = true;
    if (currentConfiguredAttempt?.sessionId === sessionId) {
      currentConfiguredAttempt.cancelled = true;
    }
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) ownedBridgeRunId = session.bridgeRunId;
    session.status = "stopping";
    if (assessment.terminalStatus === "error" && !session.error) {
      session.error =
        trigger === "worker_restart_reconciliation"
          ? assessment.reason === "offscreen_missing"
            ? "capture_context_missing_after_worker_restart"
            : assessment.reason === "offscreen_session_mismatch"
              ? "capture_context_mismatch_after_worker_restart"
              : "capture_state_interrupted_by_worker_restart"
          : `retained_session_${assessment.reason}`;
    }
    return true;
  });
  if (!admitted) return { state: "changed", recovered: false };

  const cleaned = await teardownOffscreen(
    sessionId,
    `${trigger || "retained_session_recovery"}:${assessment.reason}`,
  );
  if (cleaned) {
    const afterCleanup = await sessionSnapshot();
    await settleSessionAfterCleanup(
      sessionId,
      afterCleanup.error ? "error" : assessment.terminalStatus,
    );
  }
  let bridgeReleased = true;
  if (ownedBridgeRunId) {
    const released = await releaseBridgeRun(ownedBridgeRunId, assessment.reason, {
      tabClosed: assessment.reason === "owner_tab_absent",
      sendControl: false,
    });
    bridgeReleased = released?.ok === true;
  }
  return {
    state: cleaned && bridgeReleased ? "recovered" : "cleanup_pending",
    recovered: cleaned && bridgeReleased,
    reason: assessment.reason,
  };
}

async function runRetainedSessionReconciliation(trigger) {
  const initial = await sessionSnapshot();
  const assessment = await assessRetainedSession(initial, trigger);
  if (assessment.state === "live" && assessment.remoteSession && initial.status === "starting") {
    await mutateSession((session) => {
      if (session.sessionId === initial.sessionId && session.status === "starting") {
        session.status = "running";
        session.providers = mergeProviderReadiness(
          initial.engines,
          initial.sessionId,
          session.providers,
          assessment.remoteSession?.providers,
        );
      }
    });
  }
  if (assessment.state !== "stale") return assessment;
  return cleanupRetainedSession(initial, assessment, trigger);
}

function reconcileRetainedSession(trigger = "retained_session_recovery") {
  if (retainedSessionReconciliationPromise) return retainedSessionReconciliationPromise;
  const pending = runRetainedSessionReconciliation(trigger).finally(() => {
    if (retainedSessionReconciliationPromise === pending) {
      retainedSessionReconciliationPromise = null;
    }
  });
  retainedSessionReconciliationPromise = pending;
  return pending;
}

async function reconcilePersistedSession() {
  const result = await reconcileRetainedSession("worker_restart_reconciliation");
  return !["unverified", "cleanup_pending"].includes(result.state);
}

async function recoverRetainedPageSession(sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const result = await reconcileRetainedSession("page_recovery");
  if (!["unverified", "cleanup_pending"].includes(result.state)) recoveryComplete = true;
  if (result.state === "inactive" || result.state === "changed") {
    return { ok: true, recovered: false, inactive: true };
  }
  if (result.state === "recovered") {
    return { ok: true, recovered: true, reason: result.reason };
  }
  if (result.state === "live") {
    return { ok: false, error: "retained_session_live" };
  }
  return { ok: false, error: "retained_session_cleanup_pending" };
}

async function ensureRecovered() {
  if (recoveryComplete) return;
  if (!recoveryPromise) {
    const pending = reconcilePersistedSession()
      .then((complete) => {
        recoveryComplete = complete;
      })
      .finally(() => {
        if (recoveryPromise === pending) recoveryPromise = null;
      });
    recoveryPromise = pending;
  }
  await recoveryPromise;
}

function validateStart(payload) {
  if (!payload || typeof payload !== "object") return "missing_start_payload";
  if (!payload.sessionId || typeof payload.sessionId !== "string") return "missing_session_id";
  if (!Number.isInteger(payload.tabId)) return "missing_tab_id";
  if (
    typeof payload.meetingCode !== "string" ||
    Meet.getMeetingCode(`https://meet.google.com/${payload.meetingCode}`) !== payload.meetingCode
  ) {
    return "invalid_meeting_code";
  }
  if (payload.bridgeInput === true) {
    if (!BRIDGE_ID_RE.test(payload.bridgeRunId || "")) return "missing_bridge_run_id";
  } else if (!payload.streamId || typeof payload.streamId !== "string") {
    return "missing_stream_id";
  }
  if (payload.action) {
    const action = payload.action;
    const taskKind = action.taskKind || "action_item";
    const live = action.mode === "live";
    const meetingDate = action.applicationContext?.meetingDate;
    const contract = live
      ? /^\d{4}-\d{2}-\d{2}$/.test(meetingDate || "") && liveActionContract(taskKind, meetingDate)
      : actionTaskContract(taskKind, action.fixtureId);
    const expectedEngines = [];
    const suppliedKeys = payload.keys && typeof payload.keys === "object" ? payload.keys : {};
    if (
      !contract ||
      !ACTION_ROUTES.has(action.routeId) ||
      !BRIDGE_ID_RE.test(action.runId || "") ||
      action.relayUrl !== ACTION_RELAY_URL ||
      action.taskKind !== contract.taskKind ||
      (live
        ? action.fixtureId !== undefined ||
          action.decisionAnchor !== undefined ||
          action.allowedCalls !== undefined
        : action.mode !== undefined ||
          action.fixtureId !== contract.fixtureId ||
          action.decisionAnchor?.endMs !== contract.decisionAnchor.endMs ||
          !sameAllowedCallContract(action.taskKind, action.allowedCalls, contract.allowedCalls)) ||
      !sameActionContractValue(action.applicationContext, contract.applicationContext) ||
      action.perceptionEngine !== undefined ||
      action.perceptionModel !== undefined ||
      !Array.isArray(payload.engines) ||
      JSON.stringify(payload.engines) !== JSON.stringify(expectedEngines) ||
      Object.keys(suppliedKeys).sort().join(",") !== expectedEngines.slice().sort().join(",") ||
      expectedEngines.some(
        (engine) => typeof suppliedKeys[engine] !== "string" || !suppliedKeys[engine],
      )
    ) {
      return "invalid_action_configuration";
    }
    return null;
  }
  if (!Array.isArray(payload.engines) || !payload.engines.length) return "missing_engines";
  const engines = [...new Set(payload.engines)];
  if (engines.length !== payload.engines.length || engines.some((e) => !VALID_ENGINES.has(e))) {
    return "invalid_engines";
  }
  if (!payload.keys || engines.some((engine) => !payload.keys[engine])) return "missing_api_key";
  return null;
}

async function startConfiguredStt(request, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (!request || typeof request !== "object") {
    return { ok: false, error: "missing_start_payload" };
  }
  if (
    typeof request.sessionId !== "string" ||
    !request.sessionId ||
    request.sessionId.length > 200
  ) {
    return { ok: false, error: "missing_session_id" };
  }
  const actionRoute = ACTION_ROUTES.has(request.engineSetting) ? request.engineSetting : null;
  const taskKind = actionRoute ? request.taskKind || "action_item" : null;
  // No fixtureId means a live meeting, never a silent fallback to a recording.
  const actionContract = taskKind ? actionSessionContract(taskKind, request.fixtureId) : null;
  if (actionRoute && !ACTION_TASK_KINDS.has(taskKind)) {
    return { ok: false, error: "invalid_action_task_kind" };
  }
  if (actionRoute && !actionContract) {
    return {
      ok: false,
      error: request.fixtureId ? "invalid_action_fixture" : "action_fixture_required",
    };
  }
  const engines = actionRoute ? [] : configuredEngines(request.engineSetting);
  if (!actionRoute && !engines) return { ok: false, error: "invalid_engines" };
  if (currentConfiguredAttempt) return { ok: false, error: "configured_start_busy" };

  const attempt = {
    sessionId: request.sessionId,
    tabId: identity.tabId,
    meetingCode: identity.meetingCode,
    cancelled: false,
  };
  currentConfiguredAttempt = attempt;
  try {
    await ensureRecovered();
    await reconcileRetainedSession("configured_start");
    await ensureBridgeRunsLoaded();
    if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
      return { ok: false, error: "start_cancelled" };
    }
    const existing = await sessionSnapshot();
    if (SttState.isActiveStatus(existing.status)) {
      return { ok: false, error: "session_busy" };
    }

    let keys = {};
    if (engines.length) {
      const fields = engines.map((engine) => LOCAL_FIELD_FOR_ENGINE[engine]);
      let settings;
      try {
        settings = await chrome.storage.local.get(fields);
      } catch {
        return { ok: false, error: "settings_unavailable" };
      }
      if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
        return { ok: false, error: "start_cancelled" };
      }
      keys = Object.fromEntries(
        engines.map((engine) => {
          const value = settings?.[LOCAL_FIELD_FOR_ENGINE[engine]];
          return [engine, typeof value === "string" ? value.trim() : ""];
        }),
      );
      if (engines.some((engine) => !keys[engine])) {
        return { ok: false, error: "missing_api_key" };
      }
    }

    const bridge = bridgeRunForIdentity(identity, "listener");
    let streamId = null;
    if (bridge) {
      if (bridge.state !== "ready" || bridge.sessionId) {
        return { ok: false, error: "bridge_not_ready" };
      }
    } else {
      try {
        streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: identity.tabId });
      } catch {
        return { ok: false, error: "tab_capture_unavailable" };
      }
      if (attempt.cancelled || currentConfiguredAttempt !== attempt) {
        return { ok: false, error: "start_cancelled" };
      }
      if (typeof streamId !== "string" || !streamId) {
        return { ok: false, error: "tab_capture_unavailable" };
      }
    }

    const result = await startStt({
      sessionId: attempt.sessionId,
      tabId: identity.tabId,
      meetingCode: identity.meetingCode,
      streamId,
      engines,
      keys,
      ...(actionRoute
        ? {
            action: {
              routeId: actionRoute,
              taskKind: actionContract.taskKind,
              runId: `action-${now()}-${randomHex(6)}`,
              relayUrl: ACTION_RELAY_URL,
              ...actionContractStartFields(actionContract),
            },
          }
        : {}),
      ...(bridge ? { bridgeInput: true, bridgeRunId: bridge.runId } : {}),
    });
    if (bridge && result.ok) {
      bridge.sessionId = attempt.sessionId;
      bridge.state = "providers_ready";
      await saveBridgeRuns();
      let controlled = false;
      try {
        const response = await chrome.tabs.sendMessage(identity.tabId, {
          type: "BRIDGE_CONTROL",
          payload: {
            runId: bridge.runId,
            mode: "listener",
            sessionId: attempt.sessionId,
            state: "start",
          },
        });
        controlled = response?.ok === true;
      } catch {
        controlled = false;
      }
      if (!controlled) {
        await stopStt({ sessionId: attempt.sessionId, reason: "bridge_control_unavailable" });
        await releaseBridgeRun(bridge.runId, "bridge_control_unavailable");
        return { ok: false, error: "bridge_control_unavailable" };
      }
    }
    return sanitizeOwnedOperationForPage(result, identity, attempt.sessionId);
  } finally {
    if (currentConfiguredAttempt === attempt) currentConfiguredAttempt = null;
  }
}

async function startStt(payload) {
  const invalid = validateStart(payload);
  if (invalid) {
    return { ok: false, error: invalid };
  }
  await reconcileRetainedSession("session_start");
  payload = {
    ...payload,
    engines: payload.engines.slice(),
    keys: Object.fromEntries(payload.engines.map((engine) => [engine, payload.keys[engine]])),
    ...(payload.action ? { action: cloneActionContractValue(payload.action) } : {}),
  };

  let attempt;
  const admission = await mutateSession((session) => {
    if (
      ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) ||
      currentAudioCheckAttempt ||
      audioCleanupTasks.size > 0 ||
      offscreenAudioCheckRequestId
    ) {
      return "audio_check_busy";
    }
    if (cleanupTasks.size > 0) {
      return "resource_cleanup_pending";
    }
    if (SttState.isActiveStatus(session.status)) {
      if (session.sessionId === payload.sessionId && session.status === "running") {
        return "already_running";
      }
      return "session_busy";
    }
    attempt = { sessionId: payload.sessionId, cancelled: false };
    currentAttempt = attempt;
    const startedAt = now();
    replaceSession(session, {
      sessionId: payload.sessionId,
      tabId: payload.tabId,
      meetingCode: payload.meetingCode,
      mode: payload.action ? "action" : "transcription",
      inputKind: payload.bridgeInput ? "meet-page-pcm16" : "meet-tab-audio",
      bridgeRunId: payload.bridgeInput ? payload.bridgeRunId : null,
      status: "starting",
      running: false,
      engines: payload.engines.slice(),
      transcripts: SttState.emptyTranscripts(payload.engines),
      providers: providerStates(payload.engines, "starting", payload.sessionId),
      action: payload.action
        ? freshActionState(
            payload.action.routeId,
            payload.action.runId,
            payload.action.taskKind,
            payload.action.fixtureId,
          )
        : null,
      error: null,
      startedAt,
      stoppedAt: null,
      updatedAt: startedAt,
    });
    return "start";
  });

  if (admission === "already_running") {
    return { ok: true, already: true, session: await sessionSnapshot() };
  }
  if (admission !== "start") {
    return { ok: false, error: admission };
  }

  try {
    await withTimeout(
      ensureOffscreen(payload.sessionId),
      START_TIMEOUT_MS,
      "offscreen_create_timeout",
    );
    if (attempt.cancelled) {
      throw new Error("start_cancelled");
    }
    const ready = await withTimeout(
      chrome.runtime.sendMessage({ target: "offscreen", type: "START", ...payload }),
      providerStartTimeoutMs(payload.engines, payload.action),
      "offscreen_start_timeout",
    );
    if (!ready || !ready.ok || ready.sessionId !== payload.sessionId) {
      throw new Error((ready && ready.error) || "offscreen_not_ready");
    }
    const allReady = payload.action
      ? ready.action?.status === "ready" &&
        ready.action.routeId === payload.action.routeId &&
        ready.action.taskKind === payload.action.taskKind &&
        ready.action.runId === payload.action.runId &&
        [16000, 24000].includes(ready.action.inputSampleRate) &&
        providersAreReady(payload.engines, ready.providers)
      : providersAreReady(payload.engines, ready.providers);
    if (!allReady) {
      throw new Error("provider_readiness_incomplete");
    }
    if (attempt.cancelled) {
      throw new Error("start_cancelled");
    }

    const promoted = await mutateSession((session) => {
      if (
        currentAttempt !== attempt ||
        attempt.cancelled ||
        session.sessionId !== payload.sessionId ||
        session.status !== "starting"
      ) {
        return false;
      }
      session.status = "running";
      if (payload.action) {
        session.action.status = "running";
        session.action.inputSampleRate = ready.action.inputSampleRate;
        session.action.model =
          typeof ready.action.model === "string" ? ready.action.model.slice(0, 100) : null;
        session.action.backendModel =
          typeof ready.action.backendModel === "string"
            ? ready.action.backendModel.slice(0, 100)
            : null;
      } else {
        session.providers = mergeProviderReadiness(
          payload.engines,
          payload.sessionId,
          session.providers,
          ready.providers,
        );
      }
      return true;
    });
    if (!promoted) {
      throw new Error("start_cancelled");
    }
    return { ok: true, session: await sessionSnapshot() };
  } catch (error) {
    const message = attempt.cancelled ? "start_cancelled" : errorText(error);
    if (!attempt.cancelled) {
      await mutateSession((session) => {
        if (session.sessionId === payload.sessionId && session.status === "starting") {
          session.status = "stopping";
          session.error = message;
          for (const provider of Object.values(session.providers)) {
            provider.status = "error";
          }
          if (session.action) {
            session.action.status = "error";
            session.action.error = message;
          }
        }
      });
    }
    const cleaned = await teardownOffscreen(payload.sessionId, message);
    if (!attempt.cancelled) {
      if (cleaned) await settleSessionAfterCleanup(payload.sessionId, "error");
    }
    return { ok: false, error: message, sessionId: payload.sessionId };
  } finally {
    if (currentAttempt === attempt) {
      currentAttempt = null;
    }
  }
}

async function stopStt(request) {
  const sessionId = request && request.sessionId;
  if (!sessionId) {
    return { ok: false, error: "missing_session_id" };
  }
  await ensureBridgeRunsLoaded();

  let ownedBridgeRunId = null;
  const admission = await mutateSession((session) => {
    if (session.sessionId !== sessionId) {
      return "stale";
    }
    if (!SttState.isActiveStatus(session.status)) {
      return "already_stopped";
    }
    if (currentAttempt && currentAttempt.sessionId === sessionId) {
      currentAttempt.cancelled = true;
    }
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) {
      ownedBridgeRunId = session.bridgeRunId;
    }
    session.status = "stopping";
    return "stop";
  });

  if (admission !== "stop") {
    return { ok: true, stale: admission === "stale", session: await sessionSnapshot() };
  }

  const cleaned = await teardownOffscreen(sessionId, request.reason);
  const beforeTerminal = await sessionSnapshot();
  const actionDrainFailed = Boolean(
    beforeTerminal.sessionId === sessionId && beforeTerminal.action?.error,
  );
  if (cleaned) {
    await settleSessionAfterCleanup(sessionId, actionDrainFailed ? "error" : "stopped");
  }
  if (ownedBridgeRunId) {
    await releaseBridgeRun(ownedBridgeRunId, request.reason || "stt_stopped", {
      sendControl: request.skipBridgeControl !== true,
    });
  }
  return {
    ok: cleaned && !actionDrainFailed,
    ...(cleaned && !actionDrainFailed
      ? {}
      : { error: actionDrainFailed ? "action_drain_failed" : "resource_cleanup_pending" }),
    session: await sessionSnapshot(),
  };
}

async function failSession(message) {
  const sessionId = message && message.sessionId;
  const failure = errorText(message && message.error);
  await ensureBridgeRunsLoaded();
  let ownedBridgeRunId = null;
  const shouldTeardown = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !["starting", "running"].includes(session.status)) {
      return false;
    }
    if (currentAttempt && currentAttempt.sessionId === sessionId) {
      currentAttempt.cancelled = true;
    }
    if (BRIDGE_ID_RE.test(session.bridgeRunId || "")) {
      ownedBridgeRunId = session.bridgeRunId;
    }
    // Keep the session busy until its owned offscreen resources are gone; a new
    // START must not race the old cleanup and have its document closed.
    session.status = "stopping";
    session.error = failure;
    if (session.action) {
      session.action.status = "error";
      session.action.error = failure;
    }
    if (message.provider && session.providers[message.provider]) {
      session.providers[message.provider] = {
        ...session.providers[message.provider],
        status: "error",
        error: failure,
      };
    }
    return true;
  });
  if (shouldTeardown) {
    const cleaned = await teardownOffscreen(sessionId, failure);
    if (cleaned) await settleSessionAfterCleanup(sessionId, "error");
    if (ownedBridgeRunId) {
      await releaseBridgeRun(ownedBridgeRunId, "provider_session_failed");
    }
    return { ok: cleaned, stale: false, ...(cleaned ? {} : { error: "resource_cleanup_pending" }) };
  }
  return { ok: false, stale: true };
}

async function applyTranscript(message) {
  const sessionId = message && message.sessionId;
  const payload = message && message.payload;
  const applied = await mutateSession((session) => {
    if (
      session.sessionId !== sessionId ||
      !["starting", "running", "stopping"].includes(session.status) ||
      !payload ||
      !session.engines.includes(payload.provider)
    ) {
      return false;
    }
    const provider = session.providers[payload.provider] || { status: "ready" };
    const streamId = provider.streamId || providerStreamId(session.sessionId, payload.provider);
    if (
      (payload.captureSessionId && payload.captureSessionId !== session.sessionId) ||
      (payload.meetingCode && payload.meetingCode !== session.meetingCode) ||
      (payload.providerStreamId && payload.providerStreamId !== streamId)
    ) {
      return false;
    }
    const sequence =
      Number.isSafeInteger(payload.sequence) && payload.sequence > 0
        ? payload.sequence
        : (provider.lastSequence || 0) + 1;
    if (sequence <= (provider.lastSequence || 0)) {
      return false;
    }
    const receivedAtMs =
      typeof payload.receivedAtMs === "number" && Number.isFinite(payload.receivedAtMs)
        ? payload.receivedAtMs
        : now();
    const speaker =
      (typeof payload.participant?.providerSpeakerId === "number" &&
        Number.isFinite(payload.participant.providerSpeakerId)) ||
      (typeof payload.participant?.providerSpeakerId === "string" &&
        payload.participant.providerSpeakerId)
        ? payload.participant.providerSpeakerId
        : (typeof payload.speaker === "number" && Number.isFinite(payload.speaker)) ||
            (typeof payload.speaker === "string" && payload.speaker)
          ? payload.speaker
          : null;
    const correlated = {
      ...payload,
      eventId: `${streamId}:${sequence}`,
      meetingCode: session.meetingCode,
      captureSessionId: session.sessionId,
      providerStreamId: streamId,
      inputSource: { kind: session.inputKind || "meet-tab-audio", tabId: session.tabId },
      participant: {
        status: "unknown",
        id: null,
        name: null,
        providerSpeakerId: speaker,
      },
      sequence,
      receivedAtMs,
      finality: payload.finality === "final" || payload.isFinal ? "final" : "interim",
      rawEvidenceRef: typeof payload.rawEvidenceRef === "string" ? payload.rawEvidenceRef : null,
    };
    SttState.applyTranscript(session.transcripts, correlated);
    provider.streamId = streamId;
    provider.lastSequence = sequence;
    provider.lastTranscriptAt = receivedAtMs;
    const turnId = payload.providerTurnId ?? payload.turnOrder;
    if (typeof turnId === "number" || (typeof turnId === "string" && turnId)) {
      provider.lastTurnId = turnId;
    }
    const speakers = Array.isArray(payload.speakerSegments)
      ? [
          ...new Set(
            payload.speakerSegments
              .map((part) => part.speaker)
              .filter(
                (value) =>
                  (typeof value === "number" && Number.isFinite(value)) ||
                  (typeof value === "string" && Boolean(value)),
              ),
          ),
        ]
      : speaker !== null
        ? [speaker]
        : [];
    if (speakers.length) provider.lastSpeakerLabels = speakers;
    session.providers[payload.provider] = provider;
    return true;
  });
  return { ok: applied, stale: !applied };
}

function validActionRelayEnvelope(session, envelope) {
  return Boolean(
    session?.mode === "action" &&
    session.action &&
    envelope &&
    envelope.version === 1 &&
    envelope.runId === session.action.runId &&
    envelope.sessionId === session.sessionId &&
    ACTION_EVENT_ID_RE.test(envelope.eventId || "") &&
    Number.isFinite(envelope.atMs) &&
    ["ready", "event", "complete", "error"].includes(envelope.type) &&
    (envelope.type !== "ready" || envelope.taskKind === session.action.taskKind),
  );
}

function boundedPush(list, value, limit) {
  list.push(value);
  if (list.length > limit) list.splice(0, list.length - limit);
}

function normalizeActionCommunication(envelope) {
  const event = envelope?.event;
  if (
    envelope?.type !== "event" ||
    event?.type !== "communication" ||
    event.requiresDeliveryReceipt !== true ||
    !ACTION_COMMUNICATION_KINDS.has(event.kind) ||
    typeof event.text !== "string"
  ) {
    return null;
  }
  const text = event.text.replace(/\s+/g, " ").trim();
  const stateLabel = text.toLowerCase().replace(/[.!:]/g, "").trim();
  const relatedCallId = ACTION_EVENT_ID_RE.test(event.relatedCallId || "")
    ? event.relatedCallId
    : null;
  const applicationRequestId = [
    event.verifiedResult?.request_id,
    event.intent?.request_id,
    event.applicationRequestId,
  ].find((value) => ACTION_EVENT_ID_RE.test(value || ""));
  if (
    !text ||
    text.length > 2000 ||
    ["working", "done", "needs input", "needs_input", "failed"].includes(stateLabel)
  ) {
    return null;
  }
  return {
    eventId: envelope.eventId,
    kind: event.kind,
    text,
    status: "pending",
    requestedAtMs: envelope.atMs,
    deliveredAtMs: null,
    method: null,
    error: null,
    receiptAtMs: null,
    visible: false,
    ...(relatedCallId ? { relatedCallId } : {}),
    ...(applicationRequestId ? { applicationRequestId } : {}),
    ...(event.intent ? { intent: boundedActionValue(event.intent) } : {}),
    ...(Array.isArray(event.requestedFields)
      ? {
          requestedFields: event.requestedFields
            .filter((field) => typeof field === "string")
            .slice(0, 16)
            .map((field) => field.slice(0, 64)),
        }
      : {}),
    ...(event.verifiedResult ? { verifiedResult: boundedActionValue(event.verifiedResult) } : {}),
  };
}

function isAllowedVerifiedResult(action, value, intent = null) {
  const contract = actionSessionContract(action?.taskKind, action?.fixtureId);
  if (contract?.taskKind === SAFE_LOCAL_TASK_KIND) {
    if (intent === SAFE_LOCAL_SEARCH_TOOL) {
      return isVerifiedSafeLocalSearchResult(action, value);
    }
    // The finalization receipt is the proof; a search is not required for a
    // spreadsheet-only meeting (independent review, 2026-09-14).
    return isSafeLocalWriteTool(intent) && isVerifiedSafeLocalWorkbookResult(action, value);
  }
  if (contract?.taskKind === GENERAL_MEETING_TASK_KIND) {
    const expected = contract.allowedCalls.find(
      (call) => call.name === intent && sameOrderedActionContractValue(value, call.arguments),
    );
    return Boolean(
      expected &&
      action.events.some(
        (record) =>
          record?.event?.type === "tool_execution" &&
          record.event.name === expected.name &&
          record.event.applicationRequestId === expected.applicationRequestId &&
          record.event.mutationApplied === true &&
          Number.isFinite(record.event.committedAtMs),
      ),
    );
  }
  if (contract?.mode === "live") {
    // No expected answers in a live meeting: the result must be exactly what
    // the helper received from John's tool call in this session.
    return action.events.some(
      (record) =>
        record?.event?.type === "tool_call_received" &&
        sameActionContractValue(record.event.arguments, value),
    );
  }
  return Boolean(
    contract && contract.allowedCalls.some((allowed) => sameActionContractValue(value, allowed)),
  );
}

function validSafeLocalSearchMatches(value, { requireMatch = false } = {}) {
  if (!Array.isArray(value) || value.length > 20 || (requireMatch && value.length === 0)) {
    return false;
  }
  return value.every(
    (match) =>
      match &&
      typeof match === "object" &&
      !Array.isArray(match) &&
      Object.keys(match).sort().join(",") === "lineNumber,path" &&
      typeof match.path === "string" &&
      match.path.length > 0 &&
      match.path.length <= 500 &&
      !match.path.startsWith("/") &&
      !match.path.startsWith("\\") &&
      !match.path.split(/[\\/]/).includes("..") &&
      Number.isSafeInteger(match.lineNumber) &&
      match.lineNumber > 0,
  );
}

function verifiedSafeLocalSearchExecution(action, { requireMatch = false } = {}) {
  const accepted = (receipt) => receipt && (!requireMatch || receipt.matches.length > 0);
  for (const receipt of [...(action.receipts?.searches || [])].reverse()) {
    if (accepted(receipt)) {
      return { ...receipt, matches: cloneActionContractValue(receipt.matches) };
    }
  }
  // Fallback for action state recorded before the receipts ledger existed.
  for (const record of [...action.events].reverse()) {
    const receipt =
      record?.event?.type === "provider"
        ? verifiedSearchReceiptFromProvider(record.event.data)
        : null;
    if (accepted(receipt)) return receipt;
  }
  return null;
}

function isVerifiedSafeLocalSearchResult(action, value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "digest,matches,resultCount" ||
    !validSafeLocalSearchMatches(value.matches) ||
    value.resultCount !== value.matches.length ||
    !/^sha256:[a-f0-9]{64}$/.test(value.digest || "")
  ) {
    return false;
  }
  const verified = verifiedSafeLocalSearchExecution(action);
  return Boolean(
    verified &&
    verified.resultCount === value.resultCount &&
    verified.digest === value.digest &&
    sameActionContractValue(verified.matches, value.matches),
  );
}

function safeLocalCompletionRequiresMutation(action, intent) {
  return action?.taskKind !== SAFE_LOCAL_TASK_KIND || intent !== SAFE_LOCAL_SEARCH_TOOL;
}

function safeLocalCompletionRefusal(action, event) {
  const intent = event?.intent;
  if (
    safeLocalCompletionRequiresMutation(action, intent) &&
    !Number.isFinite(action?.committedAtMs)
  ) {
    return "no_commit";
  }
  const contract = actionSessionContract(action?.taskKind, action?.fixtureId);
  if (contract?.taskKind === SAFE_LOCAL_TASK_KIND && intent !== SAFE_LOCAL_SEARCH_TOOL) {
    if (!isSafeLocalWriteTool(intent)) return "intent";
    if (!isVerifiedSafeLocalWorkbookResult(action, event?.verifiedResult)) {
      const value = event?.verifiedResult;
      const shapeOnly =
        value &&
        typeof value === "object" &&
        JSON.stringify(Object.keys(value).sort()) ===
          JSON.stringify(["bytes", "path", "revision", "rowCount", "sha256", "verificationDigest"]);
      return shapeOnly ? "finalization_receipt" : "verified_result_shape";
    }
  }
  return isAllowedVerifiedResult(action, event?.verifiedResult, intent) ? null : "verified_result";
}

function completionRefusalError(action, event) {
  const reason = safeLocalCompletionRefusal(action, event);
  return reason ? `completion_before_commit:${reason}` : "completion_before_commit";
}

function isVerifiedSafeLocalWorkbookResult(action, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (
    JSON.stringify(keys) !==
    JSON.stringify(["bytes", "path", "revision", "rowCount", "sha256", "verificationDigest"])
  ) {
    return false;
  }
  if (
    typeof value.path !== "string" ||
    !/^outputs\/un-276\/un276-[a-f0-9]{24}\/[A-Za-z0-9._ -]+\.revision-\d{4}\.xlsx$/.test(
      value.path,
    ) ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > 100 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(value.sha256 || "") ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !value.path.endsWith(`.revision-${String(value.revision).padStart(4, "0")}.xlsx`) ||
    !Number.isSafeInteger(value.rowCount) ||
    value.rowCount < 1 ||
    !/^sha256:[a-f0-9]{64}$/.test(value.verificationDigest || "")
  ) {
    return false;
  }
  const matchesFinalization = (event) => {
    const verification = event?.verification;
    return Boolean(
      isSafeLocalFinalizationEvent(event) &&
      verification.path === value.path &&
      verification.bytes === value.bytes &&
      verification.sha256 === value.sha256 &&
      verification.rowCount === value.rowCount &&
      verification.digest === value.verificationDigest,
    );
  };
  return (
    (action.receipts?.finalizations || []).some(matchesFinalization) ||
    action.events.some((record) => matchesFinalization(record?.event))
  );
}

function hasToolReceipt(action, callId) {
  return (
    (action.receipts?.toolCalls || []).includes(callId) ||
    action.events.some(
      (record) =>
        record?.event?.type === "provider" &&
        record.event.data?.type === "tool.call.completed" &&
        record.event.data?.correlation?.callId === callId,
    )
  );
}

async function sendActionDeliveryReceipt(
  sessionId,
  eventId,
  deliveredAtMs,
  { visible = true, reason = null } = {},
) {
  let response;
  try {
    response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "ACTION_COMMUNICATION_DELIVERED",
        sessionId,
        eventId,
        deliveredAtMs,
        visible,
        ...(typeof reason === "string" && reason ? { reason: reason.slice(0, 100) } : {}),
      }),
      ACTION_RECEIPT_TIMEOUT_MS,
      "action_receipt_timeout",
    );
  } catch {
    response = null;
  }
  if (response?.ok) {
    await mutateSession((session) => {
      if (session.sessionId !== sessionId || !session.action) return;
      const record = session.action.communications.find((entry) => entry.eventId === eventId);
      if (record?.status === "delivered") record.receiptAtMs = now();
    });
    return true;
  }
  return false;
}

async function ensureActionTabVisible(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.active === true) return false;
    await chrome.tabs.update(tabId, { active: true });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return true;
  } catch {
    return false;
  }
}

async function deliverActionCommunication(sessionId, eventId) {
  const delivery = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !session.action) return null;
    const record = session.action.communications.find((entry) => entry.eventId === eventId);
    if (!record) return null;
    if (record.status === "delivered") {
      return {
        alreadyDelivered: true,
        tabId: session.tabId,
        deliveredAtMs: record.deliveredAtMs,
      };
    }
    if (record.status !== "pending") return null;
    const communicationEvent = session.action.events.find(
      (entry) => entry.eventId === eventId,
    )?.event;
    const completionIntent = communicationEvent?.intent;
    if (
      record.kind === "completion" &&
      ((safeLocalCompletionRequiresMutation(session.action, completionIntent) &&
        !Number.isFinite(session.action.committedAtMs)) ||
        !isAllowedVerifiedResult(
          session.action,
          communicationEvent?.verifiedResult,
          completionIntent,
        ))
    ) {
      record.status = "failed";
      record.error = completionRefusalError(session.action, communicationEvent);
      return { rejected: true, error: record.error };
    }
    record.status = "delivering";
    return { alreadyDelivered: false, tabId: session.tabId, text: record.text };
  });
  if (!delivery) return { ok: false, error: "communication_not_deliverable" };
  if (delivery.rejected) {
    await sendActionDeliveryReceipt(sessionId, eventId, now(), {
      visible: false,
      reason: delivery.error || "completion_before_commit",
    });
    return { ok: false, error: "communication_not_deliverable" };
  }
  // Google Meet throttles a hidden tab and may move the call into a
  // picture-in-picture window, which hides the chat input from the content
  // script. Front the tab before posting so the message can be typed and seen.
  await ensureActionTabVisible(delivery.tabId);
  if (delivery.alreadyDelivered) {
    const receipt = await sendActionDeliveryReceipt(sessionId, eventId, delivery.deliveredAtMs);
    return { ok: receipt, duplicate: true };
  }

  let response;
  try {
    response = await withTimeout(
      chrome.tabs.sendMessage(delivery.tabId, {
        type: "POST_CHAT",
        text: delivery.text,
        eventId,
      }),
      ACTION_CHAT_TIMEOUT_MS,
      "action_chat_timeout",
    );
  } catch {
    response = null;
  }
  const postedAtMs = Number.isFinite(response?.postedAtMs) ? response.postedAtMs : null;
  const posted = Boolean(
    response?.ok === true &&
    response.eventId === eventId &&
    postedAtMs !== null &&
    typeof response.method === "string",
  );
  await mutateSession((session) => {
    if (session.sessionId !== sessionId || !session.action) return;
    const record = session.action.communications.find((entry) => entry.eventId === eventId);
    if (!record || record.status !== "delivering") return;
    record.status = posted ? "delivered" : "failed";
    record.deliveredAtMs = postedAtMs;
    record.visible = posted;
    record.method = posted ? response.method.slice(0, 32) : null;
    record.error = posted
      ? null
      : String(response?.reason || "meet_chat_delivery_failed").slice(0, 100);
    if (posted) session.action.counters.delivered += 1;
  });
  if (!posted) {
    await sendActionDeliveryReceipt(sessionId, eventId, now(), {
      visible: false,
      reason: String(response?.reason || "meet_chat_delivery_failed").slice(0, 100),
    });
    return { ok: false, error: "meet_chat_delivery_failed" };
  }
  const receipt = await sendActionDeliveryReceipt(sessionId, eventId, postedAtMs);
  return { ok: receipt, deliveredAtMs: postedAtMs };
}

async function processActionRelayEvent(message) {
  const sessionId = message?.sessionId;
  const envelope = message?.payload;
  let communication = null;
  let duplicateDelivery = null;
  const admitted = await mutateSession((session) => {
    if (
      session.sessionId !== sessionId ||
      !["starting", "running", "stopping"].includes(session.status) ||
      !validActionRelayEnvelope(session, envelope)
    ) {
      return false;
    }
    const action = session.action;
    if (action.seenEventIds.includes(envelope.eventId)) {
      action.counters.duplicates += 1;
      const prior = action.communications.find((entry) => entry.eventId === envelope.eventId);
      if (prior?.status === "delivered") duplicateDelivery = prior;
      return true;
    }
    boundedPush(action.seenEventIds, envelope.eventId, ACTION_EVENT_ID_LIMIT);
    const record = {
      eventId: envelope.eventId,
      type: envelope.type,
      atMs: envelope.atMs,
      ...(envelope.event
        ? {
            event: boundedActionPayload(envelope.event, 16000, actionPayloadDepth(action.taskKind)),
          }
        : {}),
      ...(typeof envelope.code === "string" ? { code: envelope.code.slice(0, 100) } : {}),
      ...(envelope.type === "ready"
        ? {
            routeId: typeof envelope.routeId === "string" ? envelope.routeId.slice(0, 100) : null,
            taskKind: typeof envelope.taskKind === "string" ? envelope.taskKind.slice(0, 32) : null,
            inputSampleRate: Number.isSafeInteger(envelope.inputSampleRate)
              ? envelope.inputSampleRate
              : null,
            model: typeof envelope.model === "string" ? envelope.model.slice(0, 100) : null,
            backendModel:
              typeof envelope.backendModel === "string"
                ? envelope.backendModel.slice(0, 100)
                : null,
          }
        : {}),
    };
    boundedPush(action.events, record, ACTION_EVENT_LIMIT);
    action.counters.events += 1;
    retainActionReceipts(action, record);

    if (envelope.type === "ready") {
      action.status = "ready";
      action.inputSampleRate = Number.isSafeInteger(envelope.inputSampleRate)
        ? envelope.inputSampleRate
        : action.inputSampleRate;
      action.model = typeof envelope.model === "string" ? envelope.model.slice(0, 100) : null;
      action.backendModel =
        typeof envelope.backendModel === "string" ? envelope.backendModel.slice(0, 100) : null;
    }
    if (
      envelope.type === "event" &&
      envelope.event?.type === "tool_execution" &&
      envelope.event.mutationApplied === true &&
      Number.isFinite(envelope.event.committedAtMs)
    ) {
      action.committedAtMs = envelope.event.committedAtMs;
    }
    if (envelope.type === "event" && envelope.event?.type === "evidence_snapshot") {
      action.snapshot = boundedActionPayload(
        envelope.event.snapshot,
        128000,
        actionPayloadDepth(action.taskKind),
      );
    }
    if (envelope.type === "complete") {
      const { snapshot, ...completion } = envelope;
      action.completion = boundedActionPayload(
        completion,
        16000,
        actionPayloadDepth(action.taskKind),
      );
      if (snapshot) {
        action.snapshot = boundedActionPayload(
          snapshot,
          128000,
          actionPayloadDepth(action.taskKind),
        );
      }
      action.status = "complete";
    }
    if (envelope.type === "error") {
      action.error = String(envelope.message || envelope.code || "action_relay_error").slice(
        0,
        500,
      );
      if (envelope.fatal === true) action.status = "error";
    }

    communication = normalizeActionCommunication(envelope);
    if (communication) {
      const priorDeliveredIdentity = action.communications.find(
        (prior) =>
          prior.status === "delivered" &&
          prior.kind === communication.kind &&
          ((communication.relatedCallId && prior.relatedCallId === communication.relatedCallId) ||
            (communication.applicationRequestId &&
              prior.applicationRequestId === communication.applicationRequestId)),
      );
      if (priorDeliveredIdentity) {
        action.counters.duplicates += 1;
        duplicateDelivery = {
          eventId: communication.eventId,
          deliveredAtMs: now(),
        };
        communication = null;
      }
    }
    if (communication) {
      if (communication.kind === "acknowledgement") {
        const relatedCallId = envelope.event?.relatedCallId;
        const validActionAcknowledgement =
          action.taskKind === "action_item" &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isAllowedVerifiedResult(action, envelope.event?.intent);
        const validSafeLocalAcknowledgement =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isSafeLocalWriteTool(envelope.event?.intent);
        if (!validActionAcknowledgement && !validSafeLocalAcknowledgement) communication = null;
      }
      if (communication && communication.kind === "progress") {
        // A per-write confirmation must follow the tool call it confirms.
        const relatedCallId = envelope.event?.relatedCallId;
        const valid =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isSafeLocalWriteTool(envelope.event?.intent);
        if (!valid) communication = null;
      }
      if (communication && communication.kind === "remark") {
        // John's own words: bounded length, paced, and only in a safe-local session.
        const lastRemark = [...action.communications]
          .reverse()
          .find((entry) => entry.kind === "remark");
        const remarkCount = Number.isSafeInteger(action.counters.remarks)
          ? action.counters.remarks
          : 0;
        const valid =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          communication.text.length <= SAFE_LOCAL_REMARK_MAX_CHARACTERS &&
          remarkCount < SAFE_LOCAL_REMARK_LIMIT &&
          (!lastRemark ||
            !Number.isFinite(lastRemark.requestedAtMs) ||
            !Number.isFinite(communication.requestedAtMs) ||
            communication.requestedAtMs - lastRemark.requestedAtMs >=
              SAFE_LOCAL_REMARK_MIN_INTERVAL_MS);
        if (!valid) communication = null;
        else action.counters.remarks = remarkCount + 1;
      }
      if (
        communication &&
        action.taskKind === SAFE_LOCAL_TASK_KIND &&
        ![
          "acknowledgement",
          "clarification",
          "completion",
          "failure",
          "progress",
          "remark",
        ].includes(communication.kind)
      ) {
        communication = null;
      } else if (
        communication &&
        action.taskKind === SAFE_LOCAL_TASK_KIND &&
        communication.kind === "clarification" &&
        (envelope.event?.intent !== "clarify_action" || !/\?\s*$/.test(communication.text))
      ) {
        communication = null;
      } else if (
        communication &&
        communication.kind === "completion" &&
        ((safeLocalCompletionRequiresMutation(action, envelope.event?.intent) &&
          !Number.isFinite(action.committedAtMs)) ||
          !isAllowedVerifiedResult(action, envelope.event?.verifiedResult, envelope.event?.intent))
      ) {
        communication.status = "failed";
        communication.error = completionRefusalError(action, envelope.event);
      }
      if (communication) {
        boundedPush(action.communications, communication, ACTION_COMMUNICATION_LIMIT);
        action.counters.communications += 1;
      }
    }
    return true;
  });
  if (!admitted) return { ok: false, stale: true };
  if (duplicateDelivery) {
    const receipt = await sendActionDeliveryReceipt(
      sessionId,
      duplicateDelivery.eventId,
      duplicateDelivery.deliveredAtMs,
    );
    return { ok: receipt, duplicate: true };
  }
  if (communication?.status === "pending") {
    return deliverActionCommunication(sessionId, communication.eventId);
  }
  if (communication?.status === "failed") {
    await sendActionDeliveryReceipt(sessionId, communication.eventId, now(), {
      visible: false,
      reason: communication.error || "communication_rejected",
    });
    return { ok: false, error: "communication_not_deliverable" };
  }
  return { ok: true };
}

function applyActionRelayEvent(message) {
  const sessionId = message?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    return Promise.resolve({ ok: false, stale: true });
  }
  const prior = actionEventQueues.get(sessionId) || Promise.resolve();
  const operation = prior.catch(() => {}).then(() => processActionRelayEvent(message));
  const tracked = operation.finally(() => {
    if (actionEventQueues.get(sessionId) === tracked) actionEventQueues.delete(sessionId);
  });
  actionEventQueues.set(sessionId, tracked);
  return operation;
}

function validateAudioCheck(payload) {
  if (!payload || typeof payload !== "object") return "missing_audio_check_payload";
  if (
    typeof payload.requestId !== "string" ||
    !payload.requestId ||
    payload.requestId.length > 128
  ) {
    return "missing_request_id";
  }
  if (!Number.isInteger(payload.tabId)) return "missing_tab_id";
  if (typeof payload.streamId !== "string" || !payload.streamId) return "missing_stream_id";
  return null;
}

function replaceAudioCheck(replacement) {
  audioCheckState = replacement;
}

function updateAudioCheck(mutator) {
  return enqueueStateMutation(() => {
    const result = mutator(audioCheckState);
    audioCheckState.updatedAt = now();
    return result;
  });
}

function mirrorAudioCheck() {
  if (!Number.isInteger(audioCheckState.tabId)) return Promise.resolve();
  const payload = {
    requestId: audioCheckState.requestId,
    status: audioCheckState.status,
    result: audioCheckState.result ? { ...audioCheckState.result } : null,
    error: audioCheckState.error,
  };
  try {
    return Promise.resolve(
      chrome.tabs.sendMessage(audioCheckState.tabId, { type: "AUDIO_CHECK_STATUS", payload }),
    ).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

async function startAudioCheck(payload) {
  const invalid = validateAudioCheck(payload);
  if (invalid) return { ok: false, error: invalid };

  let attempt;
  const admission = await updateAudioCheck((check) => {
    const session = cachedSession || stoppedSession();
    if (
      SttState.isActiveStatus(session.status) ||
      currentAttempt ||
      cleanupTasks.size > 0 ||
      offscreenOwnerSessionId
    ) {
      return "stt_busy";
    }
    if (
      ACTIVE_AUDIO_CHECK_STATUSES.has(check.status) ||
      currentAudioCheckAttempt ||
      audioCleanupTasks.size > 0
    ) {
      return "audio_check_busy";
    }
    attempt = { requestId: payload.requestId, cancelled: false };
    currentAudioCheckAttempt = attempt;
    const startedAt = now();
    replaceAudioCheck({
      requestId: payload.requestId,
      tabId: payload.tabId,
      status: "starting",
      result: null,
      error: null,
      startedAt,
      finishedAt: null,
      updatedAt: startedAt,
    });
    return "start";
  });
  if (admission !== "start") return { ok: false, requestId: payload.requestId, error: admission };
  await mirrorAudioCheck();

  try {
    await withTimeout(
      ensureAudioOffscreen(payload.requestId),
      START_TIMEOUT_MS,
      "audio_check_timeout",
    );
    if (attempt.cancelled) throw new Error("audio_check_cancelled");
    await updateAudioCheck((check) => {
      if (check.requestId === payload.requestId && check.status === "starting") {
        check.status = "running";
      }
    });
    await mirrorAudioCheck();

    const response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "AUDIO_CHECK_CAPTURE",
        requestId: payload.requestId,
        tabId: payload.tabId,
        streamId: payload.streamId,
      }),
      AUDIO_CHECK_TIMEOUT_MS,
      "audio_check_timeout",
    );
    if (attempt.cancelled) throw new Error("audio_check_cancelled");
    if (!response || response.requestId !== payload.requestId) {
      throw new Error("audio_check_failed");
    }
    if (!response.ok) throw new Error(audioCheckError(response.error));
    const result = normalizeAudioCheckResult(response.result);
    if (!result) throw new Error("audio_check_failed");

    await updateAudioCheck((check) => {
      if (check.requestId === payload.requestId && check.status === "running") {
        check.status = "stopping";
      }
    });
    const cleaned = await teardownAudioOffscreen(payload.requestId, "audio_check_complete");
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = cleaned ? "complete" : "error";
      check.result = cleaned ? result : null;
      check.error = cleaned ? null : "resource_cleanup_pending";
      check.finishedAt = now();
    });
    await mirrorAudioCheck();
    return cleaned
      ? { ok: true, requestId: payload.requestId, result }
      : { ok: false, requestId: payload.requestId, error: "resource_cleanup_pending" };
  } catch (error) {
    const failure = attempt.cancelled ? "audio_check_cancelled" : audioCheckError(error);
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = "stopping";
      check.result = null;
      check.error = failure;
    });
    const cleaned = await teardownAudioOffscreen(payload.requestId, failure);
    await updateAudioCheck((check) => {
      if (check.requestId !== payload.requestId) return;
      check.status = failure === "audio_check_cancelled" ? "cancelled" : "error";
      check.error = cleaned ? failure : "resource_cleanup_pending";
      check.finishedAt = now();
    });
    await mirrorAudioCheck();
    return {
      ok: false,
      requestId: payload.requestId,
      error: cleaned ? failure : "resource_cleanup_pending",
    };
  } finally {
    if (currentAudioCheckAttempt === attempt) currentAudioCheckAttempt = null;
  }
}

async function stopAudioCheck(request) {
  const requestId = request && request.requestId;
  if (!requestId) return { ok: false, error: "missing_request_id" };
  const admission = await updateAudioCheck((check) => {
    if (check.requestId !== requestId) return "stale";
    if (!ACTIVE_AUDIO_CHECK_STATUSES.has(check.status)) return "already_stopped";
    if (currentAudioCheckAttempt?.requestId === requestId) {
      currentAudioCheckAttempt.cancelled = true;
    }
    check.status = "stopping";
    check.error = "audio_check_cancelled";
    return "stop";
  });
  if (admission !== "stop") {
    return { ok: true, stale: admission === "stale", check: audioCheckSnapshot() };
  }
  const cleaned = await teardownAudioOffscreen(requestId, request.reason);
  await updateAudioCheck((check) => {
    if (check.requestId !== requestId) return;
    check.status = cleaned ? "cancelled" : "error";
    check.error = cleaned ? "audio_check_cancelled" : "resource_cleanup_pending";
    check.finishedAt = now();
  });
  await mirrorAudioCheck();
  return {
    ok: cleaned,
    ...(cleaned ? {} : { error: "resource_cleanup_pending" }),
    check: audioCheckSnapshot(),
  };
}

async function stopOwnedAudioCheck(tabId, reason) {
  if (!ACTIVE_AUDIO_CHECK_STATUSES.has(audioCheckState.status) || audioCheckState.tabId !== tabId) {
    return { ok: true, stale: true };
  }
  return stopAudioCheck({ requestId: audioCheckState.requestId, reason });
}

async function stopOwnedSession(tabId, meetingCode, reason) {
  const session = await sessionSnapshot();
  if (
    !SttState.isActiveStatus(session.status) ||
    session.tabId !== tabId ||
    (meetingCode && session.meetingCode !== meetingCode)
  ) {
    return { ok: true, stale: true };
  }
  return stopStt({ sessionId: session.sessionId, reason });
}

// A content-script presence notice must finish an owned listener bridge exactly
// the way the visible Stop control does: flush the PCM already queued for the
// offscreen provider, mark the run cleaned, then stop. Tearing the session down
// directly abandons audio the bridge already delivered and reports the run as
// aborted instead of drained.
async function stopOwnedSessionWithBridgeDrain(tabId, meetingCode, reason) {
  await ensureBridgeRunsLoaded();
  const session = await sessionSnapshot();
  if (
    !SttState.isActiveStatus(session.status) ||
    session.tabId !== tabId ||
    (meetingCode && session.meetingCode !== meetingCode)
  ) {
    return { ok: true, stale: true };
  }
  const ownedRun = BRIDGE_ID_RE.test(session.bridgeRunId || "")
    ? bridgeRuns.get(session.bridgeRunId)
    : null;
  if (
    !ownedRun ||
    ownedRun.mode !== "listener" ||
    ownedRun.sessionId !== session.sessionId ||
    ownedRun.tabId !== tabId ||
    ownedRun.meetingCode !== session.meetingCode ||
    ownedRun.drainVerified === true ||
    ownedRun.drainFailed === true
  ) {
    return stopStt({ sessionId: session.sessionId, reason });
  }
  const drain = await awaitBridgeRunDrain(ownedRun, null, { acceptDelivered: true });
  return finishBridgeDrain(ownedRun, drain, reason || "meeting_left");
}

function pendingPageSession(attempt, status = "starting") {
  return sanitizeSessionForPage({
    sessionId: attempt?.sessionId || null,
    tabId: attempt?.tabId || null,
    meetingCode: attempt?.meetingCode || null,
    status,
    running: false,
    engines: [],
    transcripts: {},
    providers: {},
    error: null,
    startedAt: null,
    stoppedAt: status === "stopped" ? now() : null,
    updatedAt: now(),
  });
}

async function ownedPageState(sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  await ensureRecovered();
  const session = await sessionSnapshot();
  if (configuredAttemptOwnedBy(identity)) {
    if (
      session.sessionId === currentConfiguredAttempt.sessionId &&
      ownsPageSession(session, identity)
    ) {
      return sanitizeSessionForPage(session);
    }
    return pendingPageSession(currentConfiguredAttempt);
  }
  if (currentConfiguredAttempt || (session.sessionId && !ownsPageSession(session, identity))) {
    return { ok: false, error: "not_session_owner" };
  }
  return sanitizeSessionForPage(session);
}

async function stopOwnedPageSession(sender, request = {}) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const cancelled = cancelConfiguredAttempt(identity.tabId, identity.meetingCode);
  await ensureRecovered();
  await ensureBridgeRunsLoaded();
  const session = await sessionSnapshot();
  if (session.sessionId && !ownsPageSession(session, identity)) {
    if (cancelled) {
      return { ok: true, session: pendingPageSession(null, "stopped") };
    }
    return { ok: false, error: "not_session_owner" };
  }
  if (SttState.isActiveStatus(session.status)) {
    const expectedSessionId = session.sessionId;
    const requestedDrainFailure = request?.bridgeDrainFailure;
    const ownedRun = BRIDGE_ID_RE.test(session.bridgeRunId || "")
      ? bridgeRuns.get(session.bridgeRunId)
      : null;
    const exactDrainFailure = Boolean(
      requestedDrainFailure &&
      ownedRun &&
      requestedDrainFailure.runId === ownedRun.runId &&
      requestedDrainFailure.sessionId === ownedRun.sessionId &&
      ownsPageSession(ownedRun, identity),
    );
    const listenerDrainRequired = Boolean(
      ownedRun &&
      ownedRun.mode === "listener" &&
      ownedRun.sessionId === expectedSessionId &&
      ownsPageSession(ownedRun, identity),
    );
    let result;
    if (exactDrainFailure) {
      result = await finishBridgeDrain(
        ownedRun,
        { ok: false, error: bridgeDrainFailureCode(requestedDrainFailure.error) },
        "bridge_content_drain_failed",
      );
    } else if (listenerDrainRequired && ownedRun.drainVerified !== true) {
      result = await finishBridgeDrain(
        ownedRun,
        { ok: false, error: "bridge_drain_incomplete" },
        "bridge_drain_missing",
      );
    } else {
      result = await stopStt({
        sessionId: expectedSessionId,
        reason: "page_user_stopped",
        skipBridgeControl: listenerDrainRequired,
      });
    }
    const fallbackStatus = result.ok ? "stopped" : "stopping";
    const fallbackSession = {
      ...session,
      status: fallbackStatus,
      running: false,
      providers: Object.fromEntries(
        session.engines.map((engine) => [
          engine,
          { ...session.providers[engine], status: fallbackStatus },
        ]),
      ),
      stoppedAt: fallbackStatus === "stopped" ? now() : session.stoppedAt,
      updatedAt: now(),
    };
    return sanitizeOwnedOperationForPage(result, identity, expectedSessionId, fallbackSession);
  }
  if (cancelled && !session.sessionId) {
    return { ok: true, session: pendingPageSession(null, "stopped") };
  }
  return { ok: true, session: sanitizeSessionForPage(session) };
}

function bridgeDrainFailureCode(value) {
  return ["bridge_drain_timeout", "bridge_sequence_invalid", "bridge_drain_incomplete"].includes(
    value,
  )
    ? value
    : "bridge_drain_incomplete";
}

async function awaitBridgeRunDrain(run, finalSequence, options = {}) {
  run.draining = true;
  run.drainVerified = false;
  run.drainFailed = false;
  const tail = bridgeQueues.get(run.runId) || Promise.resolve();
  try {
    await withTimeout(tail, BRIDGE_DRAIN_TIMEOUT_MS, "bridge_drain_timeout");
  } catch {
    run.drainFailed = true;
    return { ok: false, error: "bridge_drain_timeout" };
  }
  if (bridgeRuns.get(run.runId) !== run || run.drainFailed) {
    return { ok: false, error: "bridge_drain_incomplete" };
  }
  const deliveredSequence = run.expectedSequence - 1;
  // A page that has already left the meeting cannot report its own final
  // sequence. Accepting what the background actually delivered keeps that exit
  // on the normal drain/finalize path instead of failing a healthy session on a
  // count the departing page can never send.
  const claimedSequence = options.acceptDelivered === true ? deliveredSequence : finalSequence;
  if (!Number.isSafeInteger(claimedSequence) || claimedSequence < 0) {
    run.drainFailed = true;
    return { ok: false, error: "bridge_sequence_invalid", deliveredSequence };
  }
  if (claimedSequence !== deliveredSequence) {
    run.drainFailed = true;
    return {
      ok: false,
      error: "bridge_sequence_invalid",
      finalSequence: claimedSequence,
      deliveredSequence,
    };
  }
  run.drainVerified = true;
  run.state = "cleaned";
  run.error = null;
  run.lastPersistedExpectedSequence = run.expectedSequence;
  try {
    await saveBridgeRuns();
  } catch {
    run.drainVerified = false;
    run.drainFailed = true;
    return {
      ok: false,
      error: "bridge_drain_incomplete",
      finalSequence: claimedSequence,
      deliveredSequence,
    };
  }
  return { ok: true, finalSequence: claimedSequence, deliveredSequence };
}

async function recordBridgeDrainFailure(run, error) {
  run.draining = true;
  run.drainVerified = false;
  run.drainFailed = true;
  run.state = "error";
  run.error = bridgeDrainFailureCode(error);
  await saveBridgeRuns().catch(() => {});
  await mutateSession((session) => {
    if (
      session.sessionId !== run.sessionId ||
      session.tabId !== run.tabId ||
      session.meetingCode !== run.meetingCode
    ) {
      return false;
    }
    session.error = "bridge_drain_incomplete";
    if (session.action) {
      session.action.status = "error";
      session.action.error = "bridge_drain_incomplete";
    }
    return true;
  });
}

async function finishBridgeDrain(run, drain, reason) {
  if (!drain.ok) await recordBridgeDrainFailure(run, drain.error);
  else {
    run.state = "cleaned";
    run.error = null;
    await saveBridgeRuns().catch(() => {});
  }

  const session = await sessionSnapshot();
  let stopped = { ok: true, stale: true, session };
  if (
    SttState.isActiveStatus(session.status) &&
    session.sessionId === run.sessionId &&
    session.tabId === run.tabId &&
    session.meetingCode === run.meetingCode
  ) {
    stopped = await stopStt({
      sessionId: run.sessionId,
      reason: drain.ok ? reason || "bridge_page_cleaned" : "bridge_drain_incomplete",
      skipBridgeControl: true,
    });
  }
  await releaseBridgeRun(run.runId, reason || "bridge_page_cleaned", { sendControl: false });

  if (!drain.ok) {
    return {
      ok: false,
      error: "bridge_drain_incomplete",
      drainError: bridgeDrainFailureCode(drain.error),
      bridge: sanitizeBridgeRun(run),
      session: stopped.session || (await sessionSnapshot()),
    };
  }
  if (stopped.ok === false) {
    return {
      ok: false,
      error: stopped.error || "resource_cleanup_pending",
      bridge: sanitizeBridgeRun(run),
      session: stopped.session || (await sessionSnapshot()),
    };
  }
  return {
    ok: true,
    bridge: sanitizeBridgeRun(run),
    session: stopped.session || (await sessionSnapshot()),
  };
}

async function updateBridgeStatus(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (
    !payload ||
    !BRIDGE_ID_RE.test(payload.runId || "") ||
    !["listener", "speaker"].includes(payload.mode) ||
    !BRIDGE_STATES.has(payload.state)
  ) {
    return { ok: false, error: "invalid_bridge_status" };
  }
  await ensureBridgeRunsLoaded();
  const run = bridgeRuns.get(payload.runId);
  if (!run) {
    // A released or superseded run has no owner left to violate. Its page still
    // reports the terminal notice it owes (a speaker `complete` when playback
    // ends, or `cleaned`/`error` after cleanup), so acknowledge that harmlessly
    // instead of painting an ownership failure over an otherwise healthy meeting.
    if (TERMINAL_BRIDGE_STATES.has(payload.state)) {
      return { ok: true, stale: true, runId: payload.runId, state: payload.state };
    }
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (!ownsPageSession(run, identity) || run.mode !== payload.mode) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (run.sessionId && payload.sessionId !== run.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  if (!run.sessionId && payload.sessionId) {
    return { ok: false, error: "bridge_session_mismatch" };
  }
  if (payload.state === "cleaned" && run.mode === "listener" && run.sessionId) {
    const drain = await awaitBridgeRunDrain(run, payload.finalSequence);
    if (!drain.ok) {
      await recordBridgeDrainFailure(run, drain.error);
      return {
        ok: false,
        error: "bridge_drain_incomplete",
        drainError: bridgeDrainFailureCode(drain.error),
        bridge: sanitizeBridgeRun(run),
      };
    }
    return { ok: true, drain, bridge: sanitizeBridgeRun(run) };
  }
  run.state = payload.state;
  run.error = payload.state === "error" ? "bridge_page_failed" : null;
  await saveBridgeRuns();
  if (payload.state === "error") {
    if (run.sessionId) {
      const session = await sessionSnapshot();
      if (session.sessionId === run.sessionId && ownsPageSession(session, identity)) {
        // The MAIN listener bridge ends itself at its own capture duration cap
        // and reports `error` immediately before its final `cleaned` notice. PCM
        // it already delivered is real meeting audio, so flush the relay queue
        // before stopping. Tearing the provider down mid-stream abandons the
        // finalized action result for audio the meeting actually produced.
        if (run.mode === "listener") {
          await awaitBridgeRunDrain(run, null, { acceptDelivered: true });
          run.state = "error";
          run.error = "bridge_page_failed";
        }
        await stopStt({ sessionId: run.sessionId, reason: "bridge_page_failed" });
      }
    }
    await releaseBridgeRun(run.runId, "bridge_page_failed", { sendControl: false });
  } else if (payload.state === "cleaned") {
    if (run.sessionId) {
      const session = await sessionSnapshot();
      if (session.sessionId === run.sessionId && ownsPageSession(session, identity)) {
        await stopStt({ sessionId: run.sessionId, reason: "bridge_page_cleaned" });
      }
    }
    await releaseBridgeRun(run.runId, "bridge_page_cleaned", { sendControl: false });
  }
  return { ok: true, bridge: sanitizeBridgeRun(run) };
}

function validBridgePcm(payload) {
  return Boolean(
    payload &&
    BRIDGE_ID_RE.test(payload.runId || "") &&
    BRIDGE_ID_RE.test(payload.sessionId || "") &&
    Number.isSafeInteger(payload.sequence) &&
    payload.sequence > 0 &&
    Number.isSafeInteger(payload.sampleRate) &&
    payload.sampleRate >= 8000 &&
    payload.sampleRate <= 96000 &&
    typeof payload.pcmBase64 === "string" &&
    payload.pcmBase64.length > 0 &&
    payload.pcmBase64.length <= BRIDGE_MAX_PCM_BASE64_CHARS &&
    payload.pcmBase64.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(payload.pcmBase64),
  );
}

async function relayBridgePcm(payload, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  if (!validBridgePcm(payload)) {
    await ensureBridgeRunsLoaded();
    const run = bridgeRuns.get(payload?.runId);
    if (
      run?.mode === "listener" &&
      ownsPageSession(run, identity) &&
      run.sessionId === payload?.sessionId
    ) {
      run.state = "error";
      run.error = "invalid_bridge_pcm";
      await saveBridgeRuns();
      await stopStt({ sessionId: run.sessionId, reason: run.error });
    }
    return { ok: false, error: "invalid_bridge_pcm" };
  }
  await ensureBridgeRunsLoaded();
  const admittedRun = bridgeRuns.get(payload.runId);
  if (
    !admittedRun ||
    admittedRun.mode !== "listener" ||
    !ownsPageSession(admittedRun, identity) ||
    admittedRun.sessionId !== payload.sessionId ||
    !["providers_ready", "running"].includes(admittedRun.state)
  ) {
    return { ok: false, error: "bridge_owner_mismatch" };
  }
  if (admittedRun.draining === true || admittedRun.drainFailed === true) {
    return { ok: false, error: "bridge_drain_started" };
  }
  const prior = bridgeQueues.get(payload.runId) || Promise.resolve();
  const operation = prior
    .catch(() => {})
    .then(async () => {
      const run = bridgeRuns.get(payload.runId);
      if (
        run !== admittedRun ||
        !ownsPageSession(run, identity) ||
        run.sessionId !== payload.sessionId ||
        !["providers_ready", "running"].includes(run.state) ||
        run.drainFailed === true
      ) {
        return { ok: false, error: "bridge_owner_mismatch" };
      }
      if (payload.sequence !== run.expectedSequence) {
        run.state = "error";
        run.error = "bridge_sequence_invalid";
        await saveBridgeRuns();
        await stopStt({ sessionId: run.sessionId, reason: run.error });
        return { ok: false, error: "bridge_sequence_invalid" };
      }
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "BRIDGE_PCM",
          runId: run.runId,
          sessionId: run.sessionId,
          sequence: payload.sequence,
          sampleRate: payload.sampleRate,
          pcmBase64: payload.pcmBase64,
        });
      } catch {
        response = { ok: false, error: "bridge_input_failed" };
      }
      if (!response?.ok) {
        run.state = "error";
        run.error = "bridge_input_failed";
        await stopStt({ sessionId: run.sessionId, reason: run.error });
        return { ok: false, error: run.error };
      }
      if (run.drainFailed === true || bridgeRuns.get(run.runId) !== run) {
        return { ok: false, error: "bridge_drain_incomplete" };
      }
      run.expectedSequence += 1;
      run.state = "running";
      const lastPersisted = Number.isSafeInteger(run.lastPersistedExpectedSequence)
        ? run.lastPersistedExpectedSequence
        : 1;
      if (
        run.expectedSequence === 2 ||
        run.expectedSequence - lastPersisted >= BRIDGE_SEQUENCE_PERSIST_INTERVAL
      ) {
        run.lastPersistedExpectedSequence = run.expectedSequence;
        await saveBridgeRuns();
      }
      return { ok: true, sequence: payload.sequence };
    });
  bridgeQueues.set(
    payload.runId,
    operation.catch(() => {}),
  );
  return operation;
}

// Meet caption lines from the page that owns the running action session are
// forwarded to the offscreen relay for the meeting record (UN-283). They never
// enter the model's input; the sidecar stores them beside the provider transcript.
const PAGE_CAPTION_LINE_LIMIT = 200;
async function relayPageCaptions(message, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const session = await sessionSnapshot();
  if (
    !session.sessionId ||
    session.sessionId !== message?.sessionId ||
    !ownsPageSession(session, identity) ||
    !session.action ||
    !["starting", "running"].includes(session.status)
  ) {
    return { ok: false, error: "not_session_owner" };
  }
  const lines = Array.isArray(message.lines)
    ? message.lines
        .slice(0, PAGE_CAPTION_LINE_LIMIT)
        .map((line) => ({
          atMs: Number(line?.atMs),
          speaker: typeof line?.speaker === "string" ? line.speaker.slice(0, 80) : null,
          text: typeof line?.text === "string" ? line.text.slice(0, 600) : "",
        }))
        .filter((line) => line.text.trim() && Number.isFinite(line.atMs) && line.atMs >= 0)
    : [];
  if (!lines.length) return { ok: false, error: "no_caption_lines" };
  try {
    const response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "ACTION_CAPTIONS",
        sessionId: session.sessionId,
        lines,
      }),
      5_000,
      "caption_relay_timeout",
    );
    return response && typeof response === "object"
      ? response
      : { ok: false, error: "offscreen_no_response" };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  let operation = null;
  if (message.type === "DEV_RELOAD_STATUS") operation = devReloadStatus(message, sender);
  if (message.type === "DEV_RELOAD_ACTIVATE") operation = activateDevReload(message, sender);
  if (message.type === "DEV_RELOAD_CONFIRM") operation = confirmDevReload(message, sender);
  if (message.type === "DEV_TAB_ACTIVATE") operation = activateDevTab(message, sender);
  if (message.type === "DEV_ACTION_FIXTURE_GET") {
    operation = fetchApprovedActionFixture(message, sender);
  }
  if (message.type === "BRIDGE_ENSURE_REGISTERED") operation = ensureBridgeRegistration();
  if (message.type === "BRIDGE_GET_STATE")
    operation = Promise.resolve(bridgeStateForSender(sender));
  if (message.type === "BRIDGE_PAGE_READY") operation = registerBridgePage(message.payload, sender);
  if (message.type === "BRIDGE_STATUS") operation = updateBridgeStatus(message.payload, sender);
  if (message.type === "BRIDGE_PCM") operation = relayBridgePcm(message.payload, sender);
  if (message.type === "STT_START_CONFIGURED") {
    operation = startConfiguredStt(message.payload, sender);
  }
  if (message.type === "STT_STOP_OWNED") {
    const identity = pageSenderIdentity(sender);
    if (identity.ok) cancelConfiguredAttempt(identity.tabId, identity.meetingCode);
    operation = stopOwnedPageSession(sender, message);
  }
  if (message.type === "STT_GET_OWNED_STATE") operation = ownedPageState(sender);
  if (message.type === "STT_RECOVER_RETAINED_SESSION") {
    operation = recoverRetainedPageSession(sender);
  }
  if (message.type === "STT_START")
    operation = ensureRecovered().then(() => startStt(message.payload));
  if (message.type === "STT_STOP")
    operation = ensureRecovered().then(() => stopStt(message.payload));
  if (message.type === "STT_GET_STATE") operation = ensureRecovered().then(sessionSnapshot);
  if (message.type === "STT_TRANSCRIPT")
    operation = ensureRecovered().then(() => applyTranscript(message));
  if (message.type === "STT_CAPTIONS")
    operation = ensureRecovered().then(() => relayPageCaptions(message, sender));
  if (message.type === "LOBBY_REQUEST") operation = decideLobbyAdmissions(message);
  if (message.type === "SEAT_IDENTITY_SET") operation = setSeatIdentity(message);
  if (message.type === "ACTION_RELAY_EVENT")
    operation = ensureRecovered().then(() => applyActionRelayEvent(message));
  if (message.type === "STT_SESSION_FAILED")
    operation = ensureRecovered().then(() => failSession(message));
  if (message.type === "AUDIO_CHECK_START")
    operation = ensureRecovered().then(() => startAudioCheck(message.payload));
  if (message.type === "AUDIO_CHECK_STOP")
    operation = ensureRecovered().then(() => stopAudioCheck(message.payload));
  if (message.type === "AUDIO_CHECK_GET_STATE")
    operation = ensureRecovered().then(audioCheckSnapshot);
  if (message.type === "STT_MEETING_LEFT" && sender.tab) {
    cancelConfiguredAttempt(sender.tab.id, message.meetingCode);
    operation = ensureRecovered().then(async () => {
      const result = await stopOwnedSessionWithBridgeDrain(
        sender.tab.id,
        message.meetingCode,
        message.reason,
      );
      await releaseBridgeRunsForTab(
        sender.tab.id,
        message.meetingCode,
        message.reason || "meeting_left",
      );
      return result;
    });
  }
  if (!operation) {
    return false;
  }
  operation
    .then((result) => {
      sendResponse(result);
      if (message.type === "DEV_RELOAD_CONFIRM" && result?.ok === true) {
        scheduleAcknowledgedDevReload(result.activationId);
      }
    })
    .catch((error) => sendResponse({ ok: false, error: errorText(error) }));
  return true;
});

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === DEV_RELOAD_BROKER_ALARM) {
      void checkDevReloadBroker().then(() => pollDemoCommand());
    }
  });
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => void initializeDevReloadBroker());
}

void initializeDevReloadBroker();

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    cancelConfiguredAttempt(tabId, null);
    ensureRecovered()
      .then(async () => {
        await Promise.all([
          stopOwnedSession(tabId, null, "tab_closed"),
          stopOwnedAudioCheck(tabId, "tab_closed"),
        ]);
        await releaseBridgeRunsForTab(tabId, null, "tab_closed", { tabClosed: true });
      })
      .catch(() => {});
  });
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (typeof changeInfo.url !== "string") {
      return;
    }
    const nextCode = Meet.getMeetingCode(changeInfo.url);
    if (
      currentConfiguredAttempt?.tabId === tabId &&
      nextCode !== currentConfiguredAttempt.meetingCode
    ) {
      cancelConfiguredAttempt(tabId, currentConfiguredAttempt.meetingCode);
    }
    ensureRecovered()
      .then(ensureBridgeRunsLoaded)
      .then(sessionSnapshot)
      .then((session) => {
        const audioStop = stopOwnedAudioCheck(tabId, "tab_navigated");
        const activeSessionWillReleaseBridge =
          SttState.isActiveStatus(session.status) &&
          session.tabId === tabId &&
          nextCode !== session.meetingCode;
        const bridgeStop = Promise.all(
          [...bridgeRuns.values()]
            .filter(
              (run) =>
                run.tabId === tabId &&
                run.meetingCode !== nextCode &&
                !(activeSessionWillReleaseBridge && run.runId === session.bridgeRunId),
            )
            .map((run) => releaseBridgeRun(run.runId, "tab_navigated")),
        );
        if (activeSessionWillReleaseBridge) {
          return Promise.all([
            stopStt({ sessionId: session.sessionId, reason: "tab_navigated" }),
            audioStop,
            bridgeStop,
          ]);
        }
        return Promise.all([audioStop, bridgeStop]);
      })
      .catch(() => {});
  });
}

if (chrome.scripting?.registerContentScripts) {
  ensureBridgeRegistration().catch(() => {});
}
