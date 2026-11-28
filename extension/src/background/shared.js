// Settings every background file uses: timeouts, the local helper's addresses,
// engines, action routes and task kinds, size limits, and the audio-bridge and
// development-reload constants. Also the clock, error text and timeout helpers.

/* exported Meet, SttState, OFFSCREEN_URL, START_TIMEOUT_MS, OPENAI_START_TIMEOUT_MS,
   STOP_TIMEOUT_MS, ACTION_STOP_TIMEOUT_MS, BRIDGE_DRAIN_TIMEOUT_MS,
   BRIDGE_SEQUENCE_PERSIST_INTERVAL, GENERAL_MEETING_STOP_TIMEOUT_MS, SAFE_LOCAL_STOP_TIMEOUT_MS,
   ACTION_CHAT_TIMEOUT_MS, ACTION_RECEIPT_TIMEOUT_MS, AUDIO_CHECK_TIMEOUT_MS, VALID_ENGINES,
   ACTION_ROUTES, ACTION_RELAY_URL, DEV_RELOAD_BROKER_URL, DEMO_COMMAND_URL, DEMO_REPORT_URL,
   SEAT_REQUESTS_URL, DEMO_COMMAND_ID_RE, DEMO_MEET_NEW_URL, DEMO_TAB_MESSAGE_TIMEOUT_MS,
   DEV_RELOAD_BROKER_ALARM, DEV_RELOAD_BROKER_PERIOD_MINUTES, DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS,
   DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS, DEV_RELOAD_BROKER_RECEIPT_KEY, SAFE_LOCAL_TASK_KIND,
   SAFE_LOCAL_SEARCH_TOOL, isSafeLocalWriteTool, SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE,
   GENERAL_MEETING_TASK_KIND, ACTION_TASK_KINDS, ACTION_EVENT_ID_RE, ACTION_COMMUNICATION_KINDS,
   SAFE_LOCAL_REMARK_MAX_CHARACTERS, SAFE_LOCAL_REMARK_MIN_INTERVAL_MS, SAFE_LOCAL_REMARK_LIMIT,
   ACTION_EVENT_LIMIT, ACTION_COMMUNICATION_LIMIT, ACTION_EVENT_ID_LIMIT, LOCAL_FIELD_FOR_ENGINE,
   BRIDGE_SCRIPT_ID, BRIDGE_RUNS_STORAGE_KEY, BRIDGE_SCRIPT_SPEC, BRIDGE_ID_RE,
   BRIDGE_MAX_PCM_BASE64_CHARS, BRIDGE_STATES, TERMINAL_BRIDGE_STATES,
   ACTIVE_AUDIO_CHECK_STATUSES, SOURCE_MARKER_RE, DEV_RELOAD_REQUEST_ID_RE,
   DEV_RELOAD_ACTIVATION_TTL_MS, DEV_RELOAD_DELAY_MS, now, errorText, withTimeout */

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

const DEMO_COMMAND_URL = "http://127.0.0.1:43128/v1/demo-command";
const DEMO_REPORT_URL = "http://127.0.0.1:43128/v1/demo-report";
// Teammates the user brought into a meeting from the dashboard, now knocking
// from their own seat. Only those names are ever admitted.
const SEAT_REQUESTS_URL = "http://127.0.0.1:43128/v1/seat-requests";
const DEMO_COMMAND_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEMO_MEET_NEW_URL = "https://meet.google.com/new";
const DEMO_TAB_MESSAGE_TIMEOUT_MS = 15_000;
const DEV_RELOAD_BROKER_ALARM = "usefulnote-development-reload";
const DEV_RELOAD_BROKER_PERIOD_MINUTES = 0.5;
const DEV_RELOAD_BROKER_FETCH_TIMEOUT_MS = 2000;
const DEV_RELOAD_BRIDGE_CLEANUP_TIMEOUT_MS = 2000;
const DEV_RELOAD_BROKER_RECEIPT_KEY = "developmentReloadBrokerReceiptV1";

const SAFE_LOCAL_TASK_KIND = "safe_local_tools";
const SAFE_LOCAL_WORKBOOK_TOOL = "upsert_spending_model_component";
const SAFE_LOCAL_SEARCH_TOOL = "search_project_files";
// Spreadsheet work now goes through a general Excel-plugin style toolset; the
// legacy component tool stays accepted so older records and tests still parse.
const SAFE_LOCAL_WRITE_TOOL_NAMES = new Set([
  "create_workbook",
  "write_rows",
  SAFE_LOCAL_WORKBOOK_TOOL,
]);

function isSafeLocalWriteTool(name) {
  return typeof name === "string" && SAFE_LOCAL_WRITE_TOOL_NAMES.has(name);
}
const SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE = /^un276:[a-f0-9]{12}:\d{4}$/;

const GENERAL_MEETING_TASK_KIND = "general_meeting_companion";

const ACTION_TASK_KINDS = new Set([
  "action_item",
  "meeting_summary",
  GENERAL_MEETING_TASK_KIND,
  SAFE_LOCAL_TASK_KIND,
]);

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

const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEV_RELOAD_ACTIVATION_TTL_MS = 8000;
const DEV_RELOAD_DELAY_MS = 250;

function now() {
  return Date.now();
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
