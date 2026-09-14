/* global Buffer, Event, URL, chrome, document, getComputedStyle, HTMLInputElement, location, process, sessionStorage, setTimeout, clearTimeout, window */

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { inspectExtensionReloadMarker } from "../../scripts/extension-reload-marker.mjs";
import { ACTION_ROUTE_SPECS } from "../action-eval/direct-clients.mjs";
import {
  GENERAL_MEETING_TOOL_CATALOG,
  normalizeGeneralMeetingExpectedCalls,
} from "../action-eval/general-meeting-companion.mjs";
import {
  DEFAULT_HOST as SIDECAR_HOST,
  DEFAULT_PATH as SIDECAR_PATH,
  DEFAULT_PORT as SIDECAR_PORT,
  ROUTE_INPUT_SAMPLE_RATES,
  TASK_KINDS,
  createActionSidecarServer,
} from "../action-eval/sidecar/index.mjs";
import {
  connectToActive,
  disconnectBrowserWithTimeout,
  productionExtensionPath,
  profileName,
  repoRoot,
  snapshotExtensionSource,
  validateBrowserEndpoint,
  validateProfileName,
} from "../browser/lib/runtime.mjs";
import { evaluateActionRun, validateFixture } from "./evaluate-actions.mjs";
import { evaluateMeetingSummaryRun, validateMeetingSummaryFixture } from "./evaluate-summaries.mjs";

const requireBrowserRuntime = createRequire(new URL("../browser/package.json", import.meta.url));
const puppeteer = requireBrowserRuntime("puppeteer-core");
export const BROWSER_PUPPETEER_VERSION = requireBrowserRuntime(
  "puppeteer-core/package.json",
).version;

const DEFAULT_ACTION_FIXTURE_PATH = resolve(
  repoRoot,
  "tools",
  "meeting-eval",
  "fixtures",
  "natural-named-action-meeting-v2.json",
);
const DEFAULT_SUMMARY_FIXTURE_PATH = resolve(
  repoRoot,
  "tools",
  "meeting-eval",
  "fixtures",
  "natural-named-summary-meeting-v1.json",
);
const DEFAULT_SAFE_LOCAL_FIXTURE_PATH = resolve(
  repoRoot,
  "tools",
  "meeting-eval",
  "fixtures",
  "un276-spending-model-plan-v1.json",
);
const DEFAULT_GENERAL_MEETING_FIXTURE_PATH = resolve(
  repoRoot,
  "tools",
  "meeting-eval",
  "fixtures",
  "un007-elevenlabs-multiaction-clear-v3-selected.json",
);
export const APPROVED_MEETING_FIXTURES = Object.freeze({
  "natural-named-action-meeting-v2": Object.freeze({
    taskKind: TASK_KINDS.actionItem,
    sha256: "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
    leadInMs: 450,
  }),
  "activation-named-resolved-v1": Object.freeze({
    taskKind: TASK_KINDS.actionItem,
    sha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
    leadInMs: 500,
  }),
  "activation-ambient-committed-v1": Object.freeze({
    taskKind: TASK_KINDS.actionItem,
    sha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
    leadInMs: 500,
  }),
  "activation-named-unresolved-v1": Object.freeze({
    taskKind: TASK_KINDS.actionItem,
    sha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
    leadInMs: 500,
  }),
  "activation-non-action-bundle-v1": Object.freeze({
    taskKind: TASK_KINDS.actionItem,
    sha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
    leadInMs: 500,
  }),
  "natural-named-summary-meeting-v1": Object.freeze({
    taskKind: TASK_KINDS.meetingSummary,
    sha256: "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8",
    leadInMs: 450,
  }),
  "un276-spending-model-plan-v1": Object.freeze({
    taskKind: TASK_KINDS.safeLocalTools,
    planSha256: "3f0df2f270b5d6841184368303ca34e6817abc2457631b15c22ca7c3cd019f4a",
    planSemanticSha256: "212a794f434cf2f74a322e37d22de105f71ecc1d3cc93fea18e011ea88acc2fd",
    sha256: "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0",
    byteLength: 10_798_988,
    durationMs: 112_489,
    sampleRate: 48_000,
    leadInMs: 650,
    decisionAnchorEndMs: 106_046.5,
    progressiveAnchors: Object.freeze([
      Object.freeze({ id: "search-request", tool: "search_project_files", endMs: 21_579.875 }),
      Object.freeze({
        id: "base-platform-commit",
        tool: "upsert_spending_model_component",
        endMs: 39_147.5,
      }),
      Object.freeze({
        id: "usage-initial-commit",
        tool: "upsert_spending_model_component",
        endMs: 44_960.375,
      }),
      Object.freeze({
        id: "implementation-commit",
        tool: "upsert_spending_model_component",
        endMs: 59_803.188,
      }),
      Object.freeze({
        id: "usage-final-correction-and-share",
        tool: "upsert_spending_model_component",
        endMs: 106_046.5,
      }),
    ]),
    evidenceClass: "local_sapi_diagnostic_only",
    listeningQaAccepted: false,
    acceptanceRecord: null,
    sourcePath: ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav",
  }),
  // Natural John-alias spending candidate, pinned to attempt 2. Perceptual
  // listening QA rejected these bytes (overallRealism 6.0) and no owner
  // acceptance record exists, so listeningQaAccepted stays false and
  // acceptanceRecord stays null: the runner can evaluate it, but it can never
  // report milestoneAcceptanceEligible until a hash-bound acceptance lands.
  // Anchors are the alignment-derived WAV offsets minus the 94.792 ms lead-in,
  // because the sidecar measures from the first audible source sample.
  "un276-natural-spending-v1": Object.freeze({
    taskKind: TASK_KINDS.safeLocalTools,
    planSha256: "bdb1dcb7c8576379b3bb225388d7485bbe4970c90cd6c1b0b9c57e198fdb2246",
    planSemanticSha256: "f844f53f279a394806dc990e14e6db875773fa81a3c88b3bdc8b0a47ce893043",
    sha256: "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
    byteLength: 5_281_964,
    durationMs: 110_040,
    sampleRate: 24_000,
    leadInMs: 94.792,
    decisionAnchorEndMs: 106_160.208,
    progressiveAnchors: Object.freeze([
      Object.freeze({ id: "search-request", tool: "search_project_files", endMs: 19_700.208 }),
      Object.freeze({
        id: "base-platform-commit",
        tool: "upsert_spending_model_component",
        endMs: 45_440.208,
      }),
      Object.freeze({
        id: "usage-initial-commit",
        tool: "upsert_spending_model_component",
        endMs: 55_280.208,
      }),
      Object.freeze({
        id: "implementation-commit",
        tool: "upsert_spending_model_component",
        endMs: 72_700.208,
      }),
      Object.freeze({
        id: "usage-final-correction-and-share",
        tool: "upsert_spending_model_component",
        endMs: 106_160.208,
      }),
    ]),
    evidenceClass: "controlled_synthetic_natural_candidate",
    listeningQaAccepted: false,
    acceptanceRecord:
      "work/messages/UN-276-owner-natural-fixture-attempt2-audible-acceptance-20260914T165300Z.json",
    sourcePath: ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
  }),
  "un007-elevenlabs-multiaction-clear-v3-selected": Object.freeze({
    taskKind: TASK_KINDS.generalMeetingCompanion,
    planSha256: "72cb57fa226e152fa0161fc1149d76dbf930ed14f4efd68c79c504dd51cb8477",
    planSemanticSha256: "ec46c319e041c43012e5f878bbeaea26d89676e6275a93d52cc385f6333b76e2",
    sha256: "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20",
    byteLength: 5_399_084,
    durationMs: 112_480,
    sampleRate: 24_000,
    leadInMs: 0,
    decisionAnchorEndMs: 108_575,
    requiredTranscriptAnchors: Object.freeze([
      "provider cost plan with one cost plan tab",
      "banner could slip to next sprint",
      "staging handled 50 at a time",
      "production has to stay at 25",
      "retry breakdown Wednesday",
      "sign in copy can wait until support replies",
      "concise recap of where we landed",
    ]),
    sourcePath:
      ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/dialogue.wav",
  }),
});
const LOCAL_EVIDENCE_ROOT = resolve(repoRoot, ".local", "evidence");
const OUTPUT_ROOT = resolve(LOCAL_EVIDENCE_ROOT, "UN-007-live-meet-action");
const UN276_OUTPUT_ROOT = resolve(LOCAL_EVIDENCE_ROOT, "UN-276-live-meet-tools");
const BRIDGE_ACTIVATION_KEY = "usefulnote.meetAudioBridge.v1";
const BRIDGE_ACTIVATION_MARKER = "usefulnote-meet-audio-activation-v1";
const BRIDGE_GLOBAL = "__usefulNoteMeetAudioBridge";
const BRIDGE_RUNS_STORAGE_KEY = "meetAudioBridgeRuns";
const BRIDGE_SCRIPT_SPEC = Object.freeze({
  id: "usefulnote-meet-audio-bridge",
  matches: ["https://meet.google.com/*"],
  js: ["src/meet-audio-bridge.js"],
  runAt: "document_start",
  world: "MAIN",
  persistAcrossSessions: false,
});
const DEV_RELOAD_MARKER = "usefulnote-dev-reload-v1";
const DEV_RELOAD_REQUEST_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const HOST_OBSERVATION = "browser_plugin_signed_in_host";
const CREDENTIAL_KEY_RE = /(?:api[_-]?key|authorization|bearer|credential|password|secret|token)/i;
const JOIN_BLOCKERS = Object.freeze([
  "you can't join this call",
  "you cannot join this call",
  "the meeting has ended",
  "meeting not found",
  "invalid meeting",
]);
const MAX_SCREENSHOT_BYTES = 24 * 1024 * 1024;

export const CAPTURE_LIMIT_MS = 120_000;
export const PROVIDER_LIMIT_MS = 600_000;
export const OVERALL_LIMIT_MS = 600_000;
export const SOURCE_TAIL_MS = 2_000;
export const INPUT_PCM_COMPLETENESS_TOLERANCE_MS = 1_000;
export const LEGACY_ACTION_STOP_WAIT_MS = 45_000;
export const GENERAL_MEETING_STOP_WAIT_MS = 130_000;
export const ROUTE_MATRIX = Object.freeze(
  Object.fromEntries(
    Object.entries(ACTION_ROUTE_SPECS).map(([id, spec]) => [
      id,
      Object.freeze({
        id,
        provider: spec.provider,
        kind: spec.kind,
        model: spec.frontendModel || spec.model || spec.perceptionModel,
        ...(spec.backendModel ? { backendModel: spec.backendModel } : {}),
        inputSampleRate: spec.inputSampleRate || ROUTE_INPUT_SAMPLE_RATES[id],
        generatedSpeechDisposition:
          spec.outputMode === "audio-discarded" ? "discarded" : "not_generated",
      }),
    ]),
  ),
);

export class LiveMeetActionProofError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "LiveMeetActionProofError";
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, message, detail) {
  throw new LiveMeetActionProofError(code, message, detail);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizedTextSha256(bytes) {
  return sha256(Buffer.from(Buffer.from(bytes).toString("utf8").replace(/\r\n?/g, "\n"), "utf8"));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizedDomText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function expectedMeetChatText(value) {
  return normalizedDomText(`🤖 UsefulNote: ${value}`);
}

function validScreenshotDomPoint(value, expectedTexts) {
  if (
    !isRecord(value) ||
    !Number.isFinite(value.observedAtMs) ||
    !Array.isArray(value.messages) ||
    value.messages.length !== expectedTexts.length ||
    !isRecord(value.extension)
  ) {
    return false;
  }
  const messagesMatch = value.messages.every(
    (message, index) =>
      isRecord(message) &&
      message.requestedText === expectedTexts[index] &&
      message.observedText === expectedMeetChatText(expectedTexts[index]) &&
      Number.isSafeInteger(message.matchCount) &&
      message.matchCount > 0,
  );
  return Boolean(
    messagesMatch &&
    value.extension.panelVisible === true &&
    value.extension.toggleVisible === true &&
    value.extension.statusVisible === true &&
    normalizedDomText(value.extension.toggleText) === "Start" &&
    normalizedDomText(value.extension.statusText),
  );
}

function screenshotDomBindingSha256(screenshotSha256, domObservation) {
  return sha256(
    Buffer.from(
      JSON.stringify({
        screenshotSha256,
        domObservation,
      }),
      "utf8",
    ),
  );
}

export function validateGeneralMeetingScreenshotCapture(value, expectedChatTexts) {
  const expectedTexts = Array.isArray(expectedChatTexts)
    ? expectedChatTexts.map(normalizedDomText)
    : [];
  const screenshot = Buffer.from(value?.bytes || []);
  const domObservation = isRecord(value?.domObservation) ? clone(value.domObservation) : null;
  if (
    expectedTexts.length < 1 ||
    expectedTexts.some((text) => !text) ||
    screenshot.length < 8 ||
    screenshot.length > MAX_SCREENSHOT_BYTES ||
    !screenshot.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    fail("screenshot_invalid", "General meeting screenshot is not a bounded PNG");
  }
  if (
    !domObservation ||
    JSON.stringify(domObservation.expectedChatTexts) !== JSON.stringify(expectedTexts) ||
    !validScreenshotDomPoint(domObservation.before, expectedTexts) ||
    !validScreenshotDomPoint(domObservation.after, expectedTexts) ||
    domObservation.after.observedAtMs < domObservation.before.observedAtMs
  ) {
    fail(
      "screenshot_dom_mismatch",
      "Screenshot capture did not retain the expected Meet chat and visible extension state",
    );
  }
  const screenshotSha256 = sha256(screenshot);
  return Object.freeze({
    bytes: screenshot,
    sha256: screenshotSha256,
    byteLength: screenshot.length,
    chatMessagesVisible: true,
    extensionStateVisible: true,
    domObservation,
    domObservationSha256: screenshotDomBindingSha256(screenshotSha256, domObservation),
  });
}

function validGeneralMeetingScreenshotRecord(value, expectedChatTexts) {
  const expectedTexts = expectedChatTexts.map(normalizedDomText);
  return Boolean(
    isRecord(value) &&
    /^[a-f0-9]{64}$/.test(value.sha256 || "") &&
    value.chatMessagesVisible === true &&
    value.extensionStateVisible === true &&
    isRecord(value.domObservation) &&
    JSON.stringify(value.domObservation.expectedChatTexts) === JSON.stringify(expectedTexts) &&
    validScreenshotDomPoint(value.domObservation.before, expectedTexts) &&
    validScreenshotDomPoint(value.domObservation.after, expectedTexts) &&
    value.domObservation.after.observedAtMs >= value.domObservation.before.observedAtMs &&
    value.domObservationSha256 === screenshotDomBindingSha256(value.sha256, value.domObservation),
  );
}

function isInside(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function projectPath(value) {
  return relative(repoRoot, value).split(sep).join("/");
}

function normalizedSourceMarker(value) {
  const marker = String(value || "").toLowerCase();
  const normalized = marker.startsWith("sha256:") ? marker : `sha256:${marker}`;
  if (!SOURCE_MARKER_RE.test(normalized)) {
    fail("invalid_extension_marker", "Expected extension marker must be a SHA-256 marker");
  }
  return normalized;
}

export function validateMeetingUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail("invalid_meeting_url", "Meeting URL must be an exact Google Meet code URL");
  }
  const code = parsed.pathname.slice(1).toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "meet.google.com" ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !MEETING_CODE_RE.test(code)
  ) {
    fail("invalid_meeting_url", "Meeting URL must be an exact Google Meet code URL");
  }
  return Object.freeze({ url: parsed.href, code, path: parsed.pathname });
}

export function parseCliArgs(argv) {
  const allowed = new Set([
    "meeting-url",
    "route",
    "expected-extension-marker",
    "output",
    "fixture",
    "task-kind",
    "browser-endpoint",
    "browser-profile",
    "extension-id",
    "host-observation",
  ]);
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      values.help = true;
      continue;
    }
    if (!token.startsWith("--") || !allowed.has(token.slice(2))) {
      fail("invalid_cli", `Unknown option: ${token}`);
    }
    const name = token.slice(2);
    if (Object.hasOwn(values, name)) fail("invalid_cli", `Duplicate option: --${name}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail("invalid_cli", `Missing value for --${name}`);
    values[name] = value;
  }
  if (values.help) return values;
  for (const name of [
    "meeting-url",
    "route",
    "expected-extension-marker",
    "host-observation",
    "output",
  ]) {
    if (!values[name]) fail("invalid_cli", `--${name} is required`);
  }
  if (!ROUTE_MATRIX[values.route]) {
    fail("invalid_route", `--route must be one of: ${Object.keys(ROUTE_MATRIX).join(", ")}`);
  }
  values["task-kind"] ||= TASK_KINDS.actionItem;
  if (!Object.values(TASK_KINDS).includes(values["task-kind"])) {
    fail(
      "invalid_task_kind",
      "--task-kind must be action_item, meeting_summary, general_meeting_companion, or safe_local_tools",
    );
  }
  if (values["browser-endpoint"] && values["browser-profile"]) {
    fail("invalid_cli", "Use either --browser-endpoint or --browser-profile, not both");
  }
  if (!values["browser-endpoint"] && !values["browser-profile"]) {
    fail("invalid_cli", "A task-controlled --browser-endpoint or --browser-profile is required");
  }
  if (values["browser-endpoint"]) validateBrowserEndpoint(values["browser-endpoint"]);
  if (values["browser-profile"]) validateProfileName(values["browser-profile"]);
  if (values["extension-id"] && !EXTENSION_ID_RE.test(values["extension-id"])) {
    fail("invalid_extension_id", "--extension-id must be a Chrome extension ID");
  }
  if (values["host-observation"] !== HOST_OBSERVATION) {
    fail("invalid_host_observation", `--host-observation must be ${HOST_OBSERVATION}`);
  }
  validateMeetingUrl(values["meeting-url"]);
  values["expected-extension-marker"] = normalizedSourceMarker(values["expected-extension-marker"]);
  values.fixture ||=
    values["task-kind"] === TASK_KINDS.safeLocalTools
      ? projectPath(DEFAULT_SAFE_LOCAL_FIXTURE_PATH)
      : values["task-kind"] === TASK_KINDS.generalMeetingCompanion
        ? projectPath(DEFAULT_GENERAL_MEETING_FIXTURE_PATH)
        : values["task-kind"] === TASK_KINDS.meetingSummary
          ? projectPath(DEFAULT_SUMMARY_FIXTURE_PATH)
          : projectPath(DEFAULT_ACTION_FIXTURE_PATH);
  return values;
}

export const HELP = `UsefulNote automated real-Meet listening-to-action proof

  node tools/meeting-eval/live-meet-action-proof.mjs \\
    --meeting-url https://meet.google.com/abc-defg-hij \\
    --route openai-live-delegated \\
    --task-kind general_meeting_companion \\
    --expected-extension-marker sha256:<64 hex> \\
    --host-observation ${HOST_OBSERVATION} \\
    --browser-endpoint ws://127.0.0.1:<port>/devtools/browser/<id> \\
    --output .local/evidence/UN-007-live-meet-action/<run>.json

Exactly one route and one run are executed. The runner never retries or falls
back to another provider. Capture is capped at 120 seconds and provider/runtime
work at 600 seconds. It opens and closes only its own listener, speaker, and
extension-control tabs in the already authorized browser.
For --task-kind safe_local_tools, use the approved UN-276 fixture and write below
.local/evidence/UN-276-live-meet-tools instead.
`;

function validateOutputPath(input, taskKind = TASK_KINDS.actionItem) {
  const output = resolve(repoRoot, input);
  const outputRoot = taskKind === TASK_KINDS.safeLocalTools ? UN276_OUTPUT_ROOT : OUTPUT_ROOT;
  if (!isInside(outputRoot, output) || output === outputRoot || !output.endsWith(".json")) {
    fail("invalid_output_path", `Output must be a JSON file below ${projectPath(outputRoot)}`);
  }
  return output;
}

function screenshotPathForOutput(input, taskKind) {
  if (!input) return null;
  const output = validateOutputPath(input, taskKind);
  return output.slice(0, -".json".length) + ".chat.png";
}

function validateFixturePath(input) {
  const fixturePath = resolve(repoRoot, input);
  if (!isInside(repoRoot, fixturePath) || !fixturePath.endsWith(".json")) {
    fail("invalid_fixture_path", "Fixture must be a project JSON file");
  }
  return fixturePath;
}

async function snapshotRegularFile(path, label, { retainBytes = false } = {}) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    fail("unsafe_source_file", `${label} must be an unlinked regular file`);
  }
  const bytes = await readFile(path);
  const after = await lstat(path, { bigint: true });
  if (
    !after.isFile() ||
    after.isSymbolicLink() ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    fail("source_changed", `${label} changed while being read`);
  }
  const record = Object.freeze({
    path: projectPath(path),
    byteLength: bytes.byteLength,
    sha256: sha256(bytes),
    mtimeNs: after.mtimeNs.toString(),
    ctimeNs: after.ctimeNs.toString(),
  });
  return retainBytes ? { record, bytes } : { record };
}

export function parsePcm16WavMetadata(bytes) {
  const buffer = Buffer.from(bytes);
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    fail("invalid_source_wav", "Source audio must be a RIFF/WAVE file");
  }
  let offset = 12;
  let format = null;
  let dataBytes = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) fail("invalid_source_wav", "WAV chunk exceeds the source file");
    if (id === "fmt " && size >= 16) {
      format = {
        audioFormat: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        blockAlign: buffer.readUInt16LE(start + 12),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    }
    if (id === "data") dataBytes = size;
    offset = end + (size % 2);
  }
  if (
    !format ||
    format.audioFormat !== 1 ||
    format.channels !== 1 ||
    format.bitsPerSample !== 16 ||
    format.blockAlign !== 2 ||
    !Number.isSafeInteger(dataBytes)
  ) {
    fail("invalid_source_wav", "Source audio must be mono PCM16 WAV");
  }
  return Object.freeze({
    channels: format.channels,
    sampleRate: format.sampleRate,
    bitsPerSample: format.bitsPerSample,
    dataBytes,
    durationMs: (dataBytes / format.blockAlign / format.sampleRate) * 1000,
  });
}

function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizedSafeLocalFixture(value, approved, fixtureId) {
  return Object.freeze({
    ...clone(value),
    fixtureId,
    taskKind: TASK_KINDS.safeLocalTools,
    durationMs: approved.durationMs,
    decisionAnchor: Object.freeze({
      endMs: approved.decisionAnchorEndMs,
      progressive: Object.freeze(approved.progressiveAnchors.map((anchor) => ({ ...anchor }))),
    }),
    sourceAudio: Object.freeze({
      path: approved.sourcePath,
      sha256: approved.sha256,
      byteLength: approved.byteLength,
      sampleRate: approved.sampleRate,
      channels: 1,
      bitsPerSample: 16,
      durationMs: approved.durationMs,
      leadInMs: approved.leadInMs,
    }),
  });
}

function validSafeLocalToolCall(call, index) {
  return !(
    call?.sequence !== index + 1 ||
    !["search_project_files", "upsert_spending_model_component"].includes(call?.name) ||
    !isRecord(call?.arguments) ||
    Object.hasOwn(call.arguments, "finalize") ||
    Object.hasOwn(call.arguments, "request_id") ||
    Object.hasOwn(call.arguments, "invocation_id")
  );
}

function validNotesConcepts(value) {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= 16 &&
      value.every(
        (concept) =>
          typeof concept === "string" &&
          concept.trim() === concept &&
          concept.length > 0 &&
          concept.length <= 80,
      ))
  );
}

// The natural John-alias candidate keeps its own plan schema: a renderPlan with
// the spoken turns, per-call notesConcepts instead of frozen note text, and an
// explicit negative control. It is validated separately so the frozen SAPI
// diagnostic contract above stays exactly as it was.
export function validateNaturalSpendingFixture(value) {
  const fixtureId = "un276-natural-spending-v1";
  const approved = APPROVED_MEETING_FIXTURES[fixtureId];
  if (!isRecord(value) || value.schemaVersion !== 1) {
    fail("invalid_fixture", "Natural spending fixture must be a schema-version 1 object");
  }
  if (
    value.fixtureId !== fixtureId ||
    !IDENTIFIER_RE.test(value.fixtureId) ||
    value.synthetic !== true ||
    value.evidenceClass !== approved.evidenceClass ||
    sha256(Buffer.from(JSON.stringify(value), "utf8")) !== approved.planSemanticSha256
  ) {
    fail(
      "invalid_fixture",
      "Natural spending fixture identity, evidence class, or frozen content is invalid",
    );
  }
  const context = value.applicationContext;
  if (
    !isRecord(context) ||
    Object.keys(context).sort().join(",") !== "assistantAlias,meetingDate,participantNames" ||
    !validIsoDate(context.meetingDate) ||
    !Array.isArray(context.participantNames) ||
    context.participantNames.length < 1 ||
    context.participantNames.length > 16 ||
    new Set(context.participantNames).size !== context.participantNames.length ||
    context.participantNames.some(
      (name) =>
        typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 80,
    ) ||
    typeof context.assistantAlias !== "string" ||
    !context.participantNames.includes(context.assistantAlias)
  ) {
    fail("invalid_fixture", "Natural spending application context is invalid");
  }
  const renderPlan = value.renderPlan;
  if (
    !isRecord(renderPlan) ||
    renderPlan.output?.sampleRate !== approved.sampleRate ||
    renderPlan.output?.channels !== 1 ||
    renderPlan.output?.bitsPerSample !== 16 ||
    !Array.isArray(renderPlan.turns) ||
    renderPlan.turns.length !== 24 ||
    renderPlan.turns.some(
      (turn, index) =>
        turn?.id !== `turn-${String(index + 1).padStart(2, "0")}` ||
        typeof turn?.speaker !== "string" ||
        !turn.speaker ||
        typeof turn?.text !== "string" ||
        !turn.text.trim(),
    )
  ) {
    fail("invalid_fixture", "Natural spending render plan is invalid");
  }
  if (
    !Array.isArray(value.expectedOrderedToolCalls) ||
    value.expectedOrderedToolCalls.length !== 5 ||
    value.expectedOrderedToolCalls.some(
      (call, index) =>
        !validSafeLocalToolCall(call, index) ||
        !validNotesConcepts(call.notesConcepts) ||
        typeof call.triggerTurnId !== "string" ||
        !renderPlan.turns.some((turn) => turn.id === call.triggerTurnId),
    ) ||
    value.expectedOrderedToolCalls.filter((call) => Array.isArray(call.notesConcepts)).length !== 4
  ) {
    fail("invalid_fixture", "Natural spending expected tool sequence is invalid");
  }
  if (
    !Array.isArray(value.expectedNonActions) ||
    value.expectedNonActions.length < 1 ||
    value.expectedNonActions.some(
      (entry) =>
        !isRecord(entry) ||
        typeof entry.topic !== "string" ||
        !entry.topic ||
        entry.expectedToolCallCount !== 0,
    )
  ) {
    fail("invalid_fixture", "Natural spending negative control is invalid");
  }
  const expectedRows = value.expectedFinalRows;
  const usage = expectedRows?.find((row) => row?.component === "Usage services");
  if (
    !Array.isArray(expectedRows) ||
    expectedRows.length !== 3 ||
    new Set(expectedRows.map((row) => row?.component)).size !== expectedRows.length ||
    expectedRows.some(
      (row) => row?.component === "Support" || !validNotesConcepts(row?.notesConcepts),
    ) ||
    usage?.amount !== 18.5 ||
    value.expectedApplicationOutcome?.workbookFinalizedByApplication !== true ||
    value.expectedApplicationOutcome?.verifiedArtifactSharedInMeetChat !== true ||
    value.expectedApplicationOutcome?.finalRowCount !== 3 ||
    value.expectedApplicationOutcome?.supportRowCount !== 0
  ) {
    fail("invalid_fixture", "Natural spending expected workbook outcome is invalid");
  }
  return normalizedSafeLocalFixture(value, approved, fixtureId);
}

export function validateSafeLocalToolsFixture(value) {
  const fixtureId = isRecord(value) ? value.fixtureId || value.id : null;
  if (fixtureId === "un276-natural-spending-v1") return validateNaturalSpendingFixture(value);
  return validateSapiSpendingFixture(value);
}

function validateSapiSpendingFixture(value) {
  const approved = APPROVED_MEETING_FIXTURES["un276-spending-model-plan-v1"];
  if (!isRecord(value) || value.schemaVersion !== 1) {
    fail("invalid_fixture", "Safe-local fixture must be a schema-version 1 object");
  }
  if (
    value.id !== "un276-spending-model-plan-v1" ||
    value.synthetic !== true ||
    value.evidenceClass !== "local_sapi_diagnostic_only" ||
    !IDENTIFIER_RE.test(value.id) ||
    sha256(Buffer.from(JSON.stringify(value), "utf8")) !== approved.planSemanticSha256
  ) {
    fail(
      "invalid_fixture",
      "Safe-local fixture identity, evidence class, or frozen content is invalid",
    );
  }
  const context = value.applicationContext;
  if (
    !isRecord(context) ||
    Object.keys(context).sort().join(",") !== "meetingDate,participantNames" ||
    !validIsoDate(context.meetingDate) ||
    !Array.isArray(context.participantNames) ||
    context.participantNames.length < 1 ||
    context.participantNames.length > 16 ||
    new Set(context.participantNames).size !== context.participantNames.length ||
    context.participantNames.some(
      (name) =>
        typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 80,
    )
  ) {
    fail("invalid_fixture", "Safe-local fixture application context is invalid");
  }
  if (
    !isRecord(value.audio) ||
    value.audio.outputFile !== "spending-model-meeting-local-sapi.wav" ||
    value.audio.outputSampleRate !== approved.sampleRate ||
    value.audio.channels !== 1 ||
    value.audio.bitsPerSample !== 16 ||
    value.audio.leadInMs !== approved.leadInMs ||
    value.audio.maxDurationMs !== CAPTURE_LIMIT_MS
  ) {
    fail("invalid_fixture", "Safe-local fixture audio contract is invalid");
  }
  if (
    !Array.isArray(value.speakers) ||
    value.speakers.length !== 3 ||
    value.speakers.map((speaker) => speaker?.label).join(",") !== "Maya,Jon,Priya" ||
    !Array.isArray(value.turns) ||
    value.turns.length !== 16 ||
    !Array.isArray(value.expectedOrderedToolCalls) ||
    value.expectedOrderedToolCalls.length !== 5 ||
    value.expectedOrderedToolCalls.some(
      (call, index) =>
        call?.sequence !== index + 1 ||
        !["search_project_files", "upsert_spending_model_component"].includes(call?.name) ||
        !isRecord(call?.arguments) ||
        Object.hasOwn(call.arguments, "finalize") ||
        Object.hasOwn(call.arguments, "request_id") ||
        Object.hasOwn(call.arguments, "invocation_id"),
    )
  ) {
    fail("invalid_fixture", "Safe-local conversation or expected tool sequence is invalid");
  }
  const expectedRows = value.expectedFinalRows;
  const usage = expectedRows?.find((row) => row?.component === "Usage services");
  if (
    !Array.isArray(expectedRows) ||
    expectedRows.length !== 3 ||
    new Set(expectedRows.map((row) => row?.component)).size !== expectedRows.length ||
    expectedRows.some((row) => row?.component === "Support") ||
    usage?.amount !== 18.5 ||
    value.expectedApplicationOutcome?.workbookFinalizedByApplication !== true ||
    value.expectedApplicationOutcome?.verifiedArtifactSharedInMeetChat !== true ||
    value.expectedApplicationOutcome?.finalRowCount !== 3 ||
    value.expectedApplicationOutcome?.supportRowCount !== 0
  ) {
    fail("invalid_fixture", "Safe-local expected workbook outcome is invalid");
  }
  return normalizedSafeLocalFixture(value, approved, value.id);
}

export function validateGeneralMeetingCompanionFixture(value) {
  const approved = APPROVED_MEETING_FIXTURES[value?.fixtureId];
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !IDENTIFIER_RE.test(value.fixtureId || "") ||
    approved?.taskKind !== TASK_KINDS.generalMeetingCompanion ||
    typeof value.evidenceClass !== "string" ||
    typeof value.synthetic !== "boolean" ||
    sha256(Buffer.from(JSON.stringify(value), "utf8")) !== approved.planSemanticSha256
  ) {
    fail("invalid_fixture", "General meeting fixture identity or frozen content is invalid");
  }
  const context = value.applicationContext;
  if (
    !isRecord(context) ||
    ![
      "assistantAlias,meetingDate,participantNames",
      "activeMeetingRole,assistantAlias,meetingDate,participantNames",
    ].includes(Object.keys(context).sort().join(",")) ||
    !validIsoDate(context.meetingDate) ||
    !Array.isArray(context.participantNames) ||
    context.participantNames.length < 1 ||
    context.participantNames.length > 16 ||
    context.participantNames.some(
      (name) => typeof name !== "string" || !name || name !== name.trim() || name.length > 80,
    ) ||
    new Set(context.participantNames).size !== context.participantNames.length ||
    typeof context.assistantAlias !== "string" ||
    !context.participantNames.includes(context.assistantAlias) ||
    (context.activeMeetingRole !== undefined &&
      (typeof context.activeMeetingRole !== "string" ||
        !context.activeMeetingRole ||
        context.activeMeetingRole !== context.activeMeetingRole.trim() ||
        context.activeMeetingRole.length > 80))
  ) {
    fail("invalid_fixture", "General meeting application context is invalid");
  }
  const source = value.sourceAudio;
  if (
    !isRecord(source) ||
    source.path !== approved.sourcePath ||
    source.sha256 !== approved.sha256 ||
    source.byteLength !== approved.byteLength ||
    source.durationMs !== approved.durationMs ||
    source.sampleRate !== approved.sampleRate ||
    source.channels !== 1 ||
    source.bitsPerSample !== 16 ||
    (source.leadInMs || 0) !== approved.leadInMs ||
    typeof source.eligibleForDirectComparison !== "boolean" ||
    typeof source.eligibleAsRealHumanAudio !== "boolean"
  ) {
    fail("invalid_fixture", "General meeting source-audio contract is invalid");
  }
  if (
    value.expected?.ordered !== true ||
    value.expected?.decisionAnchor?.endMs !== approved.decisionAnchorEndMs ||
    !Array.isArray(value.expected?.calls) ||
    value.expected.calls.length < 1 ||
    value.expected.calls.length > 128
  ) {
    fail("invalid_fixture", "General meeting ordered call contract is invalid");
  }
  let expectedCalls;
  try {
    expectedCalls = normalizeGeneralMeetingExpectedCalls(value.expected.calls, {
      catalog: GENERAL_MEETING_TOOL_CATALOG,
      aggregateDecisionAnchorEndMs: approved.decisionAnchorEndMs,
    });
  } catch (error) {
    fail("invalid_fixture", error?.message || "General meeting call contract is invalid");
  }
  if (!isRecord(value.classification)) {
    fail("invalid_fixture", "General meeting fixture classification is invalid");
  }
  return Object.freeze({
    ...clone(value),
    taskKind: TASK_KINDS.generalMeetingCompanion,
    durationMs: approved.durationMs,
    decisionAnchor: Object.freeze({ endMs: approved.decisionAnchorEndMs }),
    allowedCalls: Object.freeze(expectedCalls.map((call) => Object.freeze(clone(call)))),
  });
}

export function validateSourceBinding({ fixture, wavBytes, wavRecord }) {
  const registeredFixture = APPROVED_MEETING_FIXTURES[fixture?.fixtureId || fixture?.id];
  const validated =
    registeredFixture?.taskKind === TASK_KINDS.generalMeetingCompanion
      ? validateGeneralMeetingCompanionFixture(fixture)
      : registeredFixture?.taskKind === TASK_KINDS.safeLocalTools ||
          fixture?.taskKind === TASK_KINDS.safeLocalTools
        ? validateSafeLocalToolsFixture(fixture)
        : fixture?.taskKind === TASK_KINDS.meetingSummary
          ? validateMeetingSummaryFixture(fixture)
          : validateFixture(fixture);
  const source = validated.sourceAudio;
  if (!isRecord(source)) fail("fixture_source_missing", "Fixture sourceAudio is required");
  if (!/^[a-f0-9]{64}$/.test(source.sha256 || "")) {
    fail("fixture_source_invalid", "Fixture sourceAudio SHA-256 is invalid");
  }
  const byteLength = Buffer.byteLength(wavBytes);
  const actualSha = sha256(wavBytes);
  if (
    byteLength > 24 * 1024 * 1024 ||
    actualSha !== source.sha256 ||
    (Number.isSafeInteger(source.byteLength) && source.byteLength !== byteLength) ||
    wavRecord?.sha256 !== actualSha ||
    wavRecord?.byteLength !== byteLength
  ) {
    fail("fixture_source_mismatch", "Source WAV bytes do not match the fixture binding");
  }
  const metadata = parsePcm16WavMetadata(wavBytes);
  if (
    metadata.sampleRate !== source.sampleRate ||
    Math.abs(metadata.durationMs - source.durationMs) > 2 ||
    Math.abs(metadata.durationMs - validated.durationMs) > 2 ||
    metadata.durationMs > CAPTURE_LIMIT_MS
  ) {
    fail("fixture_source_mismatch", "Source WAV metadata does not match the fixture timing");
  }
  return Object.freeze({ fixture: validated, metadata, sha256: actualSha });
}

async function defaultBindSources(config) {
  const fixturePath = validateFixturePath(config.fixture);
  const fixtureSnapshot = await snapshotRegularFile(fixturePath, "Action fixture", {
    retainBytes: true,
  });
  let fixture;
  try {
    fixture = JSON.parse(fixtureSnapshot.bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    fail("invalid_fixture", "Action fixture is not valid JSON");
  }
  const fixtureIdentity = fixture?.fixtureId || fixture?.id;
  const registeredFixture = APPROVED_MEETING_FIXTURES[fixtureIdentity];
  const declaredTaskKind = registeredFixture?.taskKind || fixture?.taskKind;
  if (config.taskKind !== declaredTaskKind) {
    fail("fixture_task_kind_mismatch", "Fixture does not match the requested task kind");
  }
  if (
    declaredTaskKind === TASK_KINDS.safeLocalTools &&
    normalizedTextSha256(fixtureSnapshot.bytes) !== registeredFixture?.planSha256
  ) {
    fail("fixture_plan_changed", "The approved UN-276 diagnostic plan bytes changed");
  }
  if (
    declaredTaskKind === TASK_KINDS.generalMeetingCompanion &&
    normalizedTextSha256(fixtureSnapshot.bytes) !== registeredFixture?.planSha256
  ) {
    fail("fixture_plan_changed", "The approved general-meeting fixture bytes changed");
  }
  const sourceRelativePath = [
    TASK_KINDS.safeLocalTools,
    TASK_KINDS.generalMeetingCompanion,
  ].includes(declaredTaskKind)
    ? registeredFixture?.sourcePath
    : fixture?.sourceAudio?.path;
  const sourcePath = resolve(repoRoot, sourceRelativePath || "");
  if (!isInside(LOCAL_EVIDENCE_ROOT, sourcePath)) {
    fail("invalid_source_path", "Fixture source WAV must stay below .local/evidence");
  }
  const wavSnapshot = await snapshotRegularFile(sourcePath, "Action source WAV", {
    retainBytes: true,
  });
  const sourceBinding = validateSourceBinding({
    fixture,
    wavBytes: wavSnapshot.bytes,
    wavRecord: wavSnapshot.record,
  });
  const approvedFixture = APPROVED_MEETING_FIXTURES[sourceBinding.fixture.fixtureId];
  if (
    !approvedFixture ||
    approvedFixture.taskKind !== config.taskKind ||
    approvedFixture.sha256 !== sourceBinding.sha256 ||
    (Number.isSafeInteger(approvedFixture.byteLength) &&
      approvedFixture.byteLength !== wavSnapshot.record.byteLength) ||
    (Number.isFinite(approvedFixture.durationMs) &&
      Math.abs(approvedFixture.durationMs - sourceBinding.metadata.durationMs) > 2) ||
    approvedFixture.leadInMs !== (sourceBinding.fixture.sourceAudio?.leadInMs || 0)
  ) {
    fail("fixture_not_approved", "Fixture is not in the fixed approved real-Meet registry");
  }
  const expectedMarker = normalizedSourceMarker(config.expectedExtensionMarker);
  const marker = inspectExtensionReloadMarker(repoRoot);
  if (!marker.matches || marker.marker !== expectedMarker) {
    fail(
      "extension_source_marker_mismatch",
      "On-disk extension marker does not match the expected exact source marker",
    );
  }
  const extensionSnapshot = await snapshotExtensionSource(productionExtensionPath);
  return Object.freeze({
    fixturePath,
    fixture: sourceBinding.fixture,
    fixtureRecord: fixtureSnapshot.record,
    wavPath: sourcePath,
    wavBytes: wavSnapshot.bytes,
    wavRecord: wavSnapshot.record,
    wavMetadata: sourceBinding.metadata,
    extensionMarker: marker.marker,
    extensionTreeSha256: extensionSnapshot.sha256,
    extensionIntervalFingerprintSha256: extensionSnapshot.intervalFingerprintSha256,
  });
}

function sameSourceBinding(left, right) {
  return Boolean(
    left?.fixtureRecord?.sha256 === right?.fixtureRecord?.sha256 &&
    left?.fixtureRecord?.byteLength === right?.fixtureRecord?.byteLength &&
    left?.fixtureRecord?.mtimeNs === right?.fixtureRecord?.mtimeNs &&
    left?.fixtureRecord?.ctimeNs === right?.fixtureRecord?.ctimeNs &&
    left?.wavRecord?.sha256 === right?.wavRecord?.sha256 &&
    left?.wavRecord?.byteLength === right?.wavRecord?.byteLength &&
    left?.wavRecord?.mtimeNs === right?.wavRecord?.mtimeNs &&
    left?.wavRecord?.ctimeNs === right?.wavRecord?.ctimeNs &&
    left?.extensionMarker === right?.extensionMarker &&
    left?.extensionTreeSha256 === right?.extensionTreeSha256 &&
    left?.extensionIntervalFingerprintSha256 === right?.extensionIntervalFingerprintSha256,
  );
}

function probeLoopbackPort({ host = SIDECAR_HOST, port = SIDECAR_PORT, timeoutMs = 1000 } = {}) {
  return new Promise((resolveProbe, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolveProbe(true);
    };
    const timer = setTimeout(() => finish(new Error("sidecar_probe_timeout")), timeoutMs);
    socket.once("connect", () => finish());
    socket.once("error", finish);
  });
}

export async function ensureActionSidecar(options = {}) {
  const serverFactory = options.serverFactory || createActionSidecarServer;
  const probe = options.probe || probeLoopbackPort;
  try {
    const server = await serverFactory({
      host: SIDECAR_HOST,
      port: SIDECAR_PORT,
      path: SIDECAR_PATH,
    });
    return {
      ownership: "started_by_proof",
      url: server.url,
      activeConnections: () => server.activeConnections,
      async close() {
        const connectionsBeforeClose = server.activeConnections;
        const outcome = await server.close({ timeoutMs: 5000 });
        return { ...outcome, connectionsBeforeClose };
      },
    };
  } catch (error) {
    if (error?.code !== "EADDRINUSE") throw error;
    await probe({ host: SIDECAR_HOST, port: SIDECAR_PORT, timeoutMs: 1000 });
    return {
      ownership: "attached_existing_loopback",
      url: `ws://${SIDECAR_HOST}:${SIDECAR_PORT}${SIDECAR_PATH}`,
      activeConnections: () => null,
      async close() {
        return { attachedServerLeftRunning: true, timedOut: false, connectionsBeforeClose: null };
      },
    };
  }
}

async function connectTaskBrowser(config) {
  if (config.browserEndpoint) {
    const endpoint = validateBrowserEndpoint(config.browserEndpoint).href;
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
    return {
      browser,
      profileRole: "owner signed-in profile in task-controlled tabs",
      connectionKind: "loopback_cdp_attachment",
      async release() {
        return disconnectBrowserWithTimeout(browser, 2000);
      },
    };
  }
  const selectedProfile = validateProfileName(config.browserProfile || profileName());
  const connected = await connectToActive(puppeteer, selectedProfile);
  return {
    browser: connected.browser,
    profileRole: "project-controlled admitted participants in task-controlled tabs",
    connectionKind: "project_browser_attachment",
    ownership: connected.ownership,
    async release() {
      return disconnectBrowserWithTimeout(connected.browser, 2000);
    },
  };
}

function deadlineTimeout(now, deadlineAt, preferredMs, label) {
  const remaining = deadlineAt - now();
  if (remaining <= 0) fail("deadline_exceeded", `Deadline exceeded before ${label}`);
  return Math.max(1, Math.min(preferredMs, remaining));
}

async function withDeadline(promise, { now, deadlineAt, label, timeoutMs = 10_000 }) {
  const bounded = deadlineTimeout(now, deadlineAt, timeoutMs, label);
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new LiveMeetActionProofError("operation_timeout", `${label} timed out`)),
          bounded,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function pollUntil(read, predicate, { now, sleep, deadlineAt, label, intervalMs = 200 }) {
  let latest = null;
  while (now() < deadlineAt) {
    latest = await read();
    if (predicate(latest)) return latest;
    await sleep(Math.min(intervalMs, Math.max(1, deadlineAt - now())));
  }
  fail("poll_timeout", `${label} timed out`);
}

async function pageMeetState(page) {
  return page.evaluate((blockers) => {
    const visible = (element) => {
      if (!element) return false;
      const style = getComputedStyle(element);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.visibility !== "collapse" &&
        element.getClientRects().length > 0 &&
        element.getAttribute("aria-hidden") !== "true"
      );
    };
    const labels = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(visible)
      .map((element) =>
        `${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase(),
      );
    const body = (document.body?.innerText || "").replace(/\s+/g, " ").toLowerCase();
    return {
      joined: labels.some((label) => label.includes("leave call")),
      joinAvailable: labels.some((label) =>
        ["ask to join", "join now", "join meeting"].some((candidate) => label.includes(candidate)),
      ),
      alternateJoinAvailable: labels.some((label) =>
        ["other ways to join", "join here too", "switch here"].some((candidate) =>
          label.includes(candidate),
        ),
      ),
      blocking: blockers.some((candidate) => body.includes(candidate)),
    };
  }, JOIN_BLOCKERS);
}

async function clickMeetControl(page, labels, substring = true) {
  return page.evaluate(
    ({ candidates, allowSubstring }) => {
      const visible = (element) => {
        const style = getComputedStyle(element);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.visibility !== "collapse" &&
          element.getClientRects().length > 0 &&
          element.getAttribute("aria-hidden") !== "true"
        );
      };
      const found = Array.from(document.querySelectorAll('button, [role="button"]'))
        .filter(visible)
        .find((element) => {
          const label = `${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          return candidates.some((candidate) =>
            allowSubstring ? label.includes(candidate) : label === candidate,
          );
        });
      if (!found) return false;
      found.click();
      return true;
    },
    { candidates: labels, allowSubstring: substring },
  );
}

async function fillGuestName(page, participantName) {
  return page.evaluate((name) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        element.getClientRects().length > 0 &&
        element.getAttribute("aria-hidden") !== "true"
      );
    };
    const input = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'))
      .filter(visible)
      .find((element) =>
        `${element.getAttribute("aria-label") || ""} ${element.getAttribute("placeholder") || ""}`
          .toLowerCase()
          .includes("name"),
      );
    if (!input) return { requested: false, filled: false };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, name);
    else input.value = name;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { requested: true, filled: input.value === name };
  }, participantName);
}

function createPuppeteerMeetAdapter({ browser, config, now, sleep, deadlineAt }) {
  const ownedPages = [];
  let extension = null;
  let listener = null;
  let speaker = null;
  let control = null;
  let listenerBridgeRunId = null;
  let speakerBridgeRunId = null;
  let startedSessionId = null;
  let stopped = false;
  const criticalEvents = new Map();

  function retainCriticalEvents(state) {
    for (const entry of state?.action?.events || []) {
      const providerType = entry?.event?.type === "provider" ? entry.event.data?.type : null;
      const critical =
        entry?.type === "ready" ||
        (entry?.type === "event" &&
          [
            "source_audio_started",
            "input_finished",
            "tool_call_received",
            "tool_execution",
          ].includes(entry.event?.type)) ||
        ["input.transcript", "delegation.received", "tool.result.sent"].includes(providerType);
      if (critical && typeof entry.eventId === "string") {
        criticalEvents.set(entry.eventId, clone(entry));
      }
    }
    return state;
  }

  async function discoverExtension() {
    if (config.extensionId) {
      extension = { id: config.extensionId, name: "UsefulNote", path: null };
      return extension;
    }
    const extensions = await browser.extensions();
    extension = [...extensions.values()].find((candidate) => {
      const candidatePath = candidate.path ? resolve(candidate.path) : null;
      return candidatePath === resolve(productionExtensionPath) && candidate.name === "UsefulNote";
    });
    if (!extension || !EXTENSION_ID_RE.test(extension.id || "")) {
      fail("extension_unavailable", "The production UsefulNote extension is not loaded");
    }
    if (extension.path && resolve(extension.path) !== resolve(productionExtensionPath)) {
      fail("extension_source_path_mismatch", "Loaded UsefulNote path is not the production source");
    }
    return extension;
  }

  async function runtimeMessage(message) {
    if (!control || control.isClosed())
      fail("control_tab_unavailable", "Extension control tab closed");
    return withDeadline(
      control.evaluate((payload) => chrome.runtime.sendMessage(payload), message),
      {
        now,
        deadlineAt,
        label: `extension ${message.type}`,
        timeoutMs: 15_000,
      },
    );
  }

  async function openTaskTabs() {
    await discoverExtension();
    listener = await browser.newPage();
    speaker = await browser.newPage();
    control = await browser.newPage();
    ownedPages.push(listener, speaker, control);
    for (const page of ownedPages) page.setDefaultTimeout(15_000);
    await control.goto(`chrome-extension://${extension.id}/src/popup.html`, {
      waitUntil: "domcontentloaded",
      timeout: 15_000,
    });
    const registration = await control.evaluate(async (spec) => {
      if (
        !chrome.scripting?.getRegisteredContentScripts ||
        !chrome.scripting.registerContentScripts
      ) {
        return { ok: false, error: "registration_unavailable" };
      }
      try {
        const matches = (script) =>
          script?.id === spec.id &&
          script.runAt === spec.runAt &&
          script.world === spec.world &&
          script.persistAcrossSessions === false &&
          JSON.stringify(script.matches) === JSON.stringify(spec.matches) &&
          JSON.stringify(script.js) === JSON.stringify(spec.js);
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [spec.id] });
        if (existing.length !== 1 || !matches(existing[0])) {
          if (existing.length) {
            await chrome.scripting.unregisterContentScripts({ ids: [spec.id] });
          }
          await chrome.scripting.registerContentScripts([spec]);
        }
        const verified = await chrome.scripting.getRegisteredContentScripts({ ids: [spec.id] });
        return { ok: verified.length === 1 && matches(verified[0]) };
      } catch {
        return { ok: false, error: "registration_failed" };
      }
    }, BRIDGE_SCRIPT_SPEC);
    if (!registration?.ok) fail("bridge_registration_failed", "Meet bridge is not registered");
    return { listener, speaker, control, extensionId: extension.id };
  }

  async function setBridgeActivation(page, mode, runId, wavSha256) {
    await page.goto("https://meet.google.com/", {
      waitUntil: "domcontentloaded",
      timeout: deadlineTimeout(now, deadlineAt, 30_000, `${mode} Meet staging`),
    });
    const record = {
      marker: BRIDGE_ACTIVATION_MARKER,
      runId,
      mode,
      expiresAt: now() + PROVIDER_LIMIT_MS,
      meetingPath: config.meeting.path,
      maxDurationMs: CAPTURE_LIMIT_MS,
      taskKind: config.taskKind,
      fixtureId: config.fixtureId,
      ...(mode === "speaker" ? { expectedSha256: wavSha256 } : {}),
    };
    await page.evaluate(({ key, value }) => sessionStorage.setItem(key, JSON.stringify(value)), {
      key: BRIDGE_ACTIVATION_KEY,
      value: record,
    });
  }

  async function waitLobby(page, label) {
    return pollUntil(
      () => pageMeetState(page),
      (state) => {
        if (state?.blocking) fail("meet_join_blocked", `${label} encountered a Meet join blocker`);
        return state?.joined || state?.joinAvailable || state?.alternateJoinAvailable;
      },
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 30_000),
        label: `${label} lobby`,
      },
    );
  }

  async function setPrejoinMedia(page, role) {
    await clickMeetControl(page, ["turn off camera", "turn camera off"]);
    if (role === "listener") {
      await clickMeetControl(page, ["turn off microphone", "turn microphone off", "turn off mic"]);
    } else {
      await clickMeetControl(page, ["turn on microphone", "turn microphone on", "turn on mic"]);
    }
  }

  async function join(page, role, requireJoinHereToo) {
    await page.goto(config.meeting.url, {
      waitUntil: "domcontentloaded",
      timeout: deadlineTimeout(now, deadlineAt, 30_000, `${role} Meet navigation`),
    });
    const initial = await waitLobby(page, role);
    if (initial.joined) {
      return {
        role,
        guestNameRequested: false,
        joinMethod: "already-joined",
        joinedAtMs: now(),
      };
    }
    const name = await fillGuestName(page, `UsefulNote ${role}`);
    if (name.requested && !name.filled) {
      fail("meet_guest_name_failed", `${role} guest name could not be filled`);
    }
    await setPrejoinMedia(page, role);
    let clicked = false;
    let joinMethod = null;
    if (!requireJoinHereToo || name.requested) {
      clicked = await clickMeetControl(page, ["ask to join", "join now", "join meeting"]);
      if (clicked) joinMethod = "primary";
    }
    if (!clicked) {
      const expanded = await clickMeetControl(page, ["other ways to join"]);
      if (expanded) await sleep(250);
      clicked = await clickMeetControl(page, ["join here too"]);
      if (clicked) joinMethod = "same-account-join-here-too";
    }
    if (!clicked) fail("meet_join_unavailable", `${role} Meet join control was unavailable`);
    await pollUntil(
      () => pageMeetState(page),
      (state) => {
        if (state?.blocking) fail("meet_join_blocked", `${role} encountered a Meet join blocker`);
        return state?.joined === true;
      },
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 60_000),
        label: `${role} admission`,
      },
    );
    return { role, guestNameRequested: name.requested, joinMethod, joinedAtMs: now() };
  }

  async function bridgeStatus(page, runId) {
    return page.evaluate(
      ({ globalName, id }) => {
        const bridge = window[globalName];
        return bridge?.status ? bridge.status(id) : null;
      },
      { globalName: BRIDGE_GLOBAL, id: runId },
    );
  }

  async function waitBridgeReady(page, runId, role) {
    return pollUntil(
      () => bridgeStatus(page, runId),
      (status) => status?.ok === true && ["ready", "running"].includes(status.state),
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 20_000),
        label: `${role} bridge readiness`,
      },
    );
  }

  async function sourceMarkers(page) {
    const requestId = `un007_${randomUUID().replaceAll("-", "")}`;
    if (!DEV_RELOAD_REQUEST_RE.test(requestId)) {
      fail("marker_request_invalid", "Could not create a bounded marker request");
    }
    return page.evaluate(
      ({ marker, request }) =>
        new Promise((resolveResult) => {
          const timer = setTimeout(() => {
            window.removeEventListener("message", onMessage);
            resolveResult(null);
          }, 5000);
          function onMessage(event) {
            const value = event.data;
            if (
              event.source !== window ||
              event.origin !== location.origin ||
              value?.marker !== marker ||
              value.direction !== "content-to-controller" ||
              value.type !== "DEV_RELOAD_STATUS_RESULT" ||
              value.requestId !== request
            ) {
              return;
            }
            clearTimeout(timer);
            window.removeEventListener("message", onMessage);
            resolveResult(value);
          }
          window.addEventListener("message", onMessage);
          window.postMessage(
            {
              marker,
              direction: "controller-to-content",
              type: "DEV_RELOAD_STATUS",
              requestId: request,
            },
            location.origin,
          );
        }),
      { marker: DEV_RELOAD_MARKER, request: requestId },
    );
  }

  async function prepare({ wavSha256 }) {
    listenerBridgeRunId = `un007-listener-${randomUUID().slice(0, 8)}`;
    speakerBridgeRunId = `un007-speaker-${randomUUID().slice(0, 8)}`;
    await setBridgeActivation(listener, "listener", listenerBridgeRunId, null);
    await setBridgeActivation(speaker, "speaker", speakerBridgeRunId, wavSha256);
    const listenerJoin = await join(listener, "listener", false);
    const speakerJoin = await join(speaker, "speaker", true);
    await waitBridgeReady(listener, listenerBridgeRunId, "listener");
    const speakerReady = await waitBridgeReady(speaker, speakerBridgeRunId, "speaker");
    const muteState = await speaker.$eval("#usefulnote-stt-panel", (panel) =>
      panel.getAttribute("data-usefulnote-mute-state"),
    );
    if (muteState !== "verified") {
      fail("speaker_mute_unverified", "Speaker tab mute was not extension-verified");
    }
    const markers = await sourceMarkers(listener);
    if (
      !markers?.ok ||
      markers.contentSourceMarker !== config.expectedExtensionMarker ||
      markers.backgroundSourceMarker !== config.expectedExtensionMarker ||
      markers.mainBridgeSourceMarker !== config.expectedExtensionMarker
    ) {
      fail("runtime_source_marker_mismatch", "Loaded extension worlds do not match exact source");
    }
    const visibleSelection = await speaker.$eval("#usefulnote-stt-panel", (panel) => ({
      taskKind: panel.querySelector("#usefulnote-task-kind")?.value,
      fixtureId: panel.querySelector("#usefulnote-action-fixture")?.value,
      sha256: panel.querySelector("#usefulnote-dev-fixture-sha")?.value,
    }));
    if (
      visibleSelection.taskKind !== config.taskKind ||
      visibleSelection.fixtureId !== config.fixtureId ||
      visibleSelection.sha256 !== wavSha256
    ) {
      fail("speaker_fixture_selection_failed", "Speaker fixture controls do not match the proof");
    }
    await speaker.waitForSelector("#usefulnote-dev-fixture-repository-load:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "repository fixture load"),
    });
    await speaker.click("#usefulnote-dev-fixture-repository-load");
    await speaker.waitForSelector("#usefulnote-dev-fixture-play:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 30_000, "verified repository fixture"),
    });
    const loaded = await bridgeStatus(speaker, speakerBridgeRunId);
    if (!loaded?.ok || loaded.state !== "ready") {
      fail("speaker_audio_load_failed", "Speaker bridge did not bind the repository WAV");
    }
    return {
      listenerJoin,
      speakerJoin,
      authenticated:
        config.hostObservation === HOST_OBSERVATION &&
        Boolean(listenerJoin.joinMethod) &&
        Boolean(speakerJoin.joinMethod),
      hostObservation: config.hostObservation,
      controlledParticipantMode:
        listenerJoin.guestNameRequested || speakerJoin.guestNameRequested
          ? "host_admitted_guests"
          : "signed_in_same_profile",
      runtimeMarkers: {
        content: markers.contentSourceMarker,
        background: markers.backgroundSourceMarker,
        mainBridge: markers.mainBridgeSourceMarker,
      },
      speakerBridge: speakerReady,
    };
  }

  async function readState() {
    return retainCriticalEvents(await runtimeMessage({ type: "STT_GET_STATE" }));
  }

  async function clickVisibleStart(
    routeId,
    taskKind = config.taskKind,
    fixtureId = config.fixtureId,
  ) {
    await listener.waitForSelector("#usefulnote-stt-toggle:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "visible action Start"),
    });
    await listener.select("#usefulnote-engine", routeId);
    await listener.$eval("#usefulnote-engine", (element) => {
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await listener.waitForSelector("#usefulnote-task-kind:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "visible task selector"),
    });
    await listener.select("#usefulnote-task-kind", taskKind);
    await listener.$eval("#usefulnote-task-kind", (element) => {
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const selectedTaskKind = await listener.$eval(
      "#usefulnote-task-kind",
      (element) => element.value,
    );
    if (selectedTaskKind !== taskKind) {
      fail("visible_task_selection_failed", "Production in-Meet task selector did not update");
    }
    await listener.waitForSelector("#usefulnote-action-fixture:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "visible fixture selector"),
    });
    await listener.select("#usefulnote-action-fixture", fixtureId);
    await listener.$eval("#usefulnote-action-fixture", (element) => {
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const selectedFixtureId = await listener.$eval(
      "#usefulnote-action-fixture",
      (element) => element.value,
    );
    if (selectedFixtureId !== fixtureId) {
      fail("visible_fixture_selection_failed", "Production fixture selector did not update");
    }
    const before = await listener.$eval("#usefulnote-stt-toggle", (button) => ({
      text: button.textContent?.trim(),
      disabled: button.disabled,
    }));
    if (before.text !== "Start" || before.disabled) {
      fail("visible_start_unavailable", "Production in-Meet Start was not available");
    }
    const clickedAtMs = now();
    await listener.click("#usefulnote-stt-toggle");
    const state = await pollUntil(
      readState,
      (value) => {
        if (value?.status === "error") fail("action_start_failed", "Action route entered error");
        return (
          value?.status === "running" &&
          value.running === true &&
          value.mode === "action" &&
          value.action?.routeId === routeId &&
          value.action?.taskKind === taskKind &&
          value.action?.fixtureId === fixtureId &&
          IDENTIFIER_RE.test(value.sessionId || "") &&
          IDENTIFIER_RE.test(value.action?.runId || "")
        );
      },
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, clickedAtMs + 30_000),
        label: "action route readiness",
      },
    );
    startedSessionId = state.sessionId;
    return {
      clicked: true,
      visible: true,
      clickedAtMs,
      sessionId: state.sessionId,
      runId: state.action.runId,
      taskKind,
      fixtureId,
      state,
    };
  }

  async function startSpeaker() {
    await speaker.waitForSelector("#usefulnote-dev-fixture-play:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "visible fixture Play"),
    });
    await speaker.click("#usefulnote-dev-fixture-play");
    const result = await pollUntil(
      () => bridgeStatus(speaker, speakerBridgeRunId),
      (status) => status?.ok === true && status.state === "running",
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 15_000),
        label: "visible fixture playback",
      },
    );
    if (
      !result?.ok ||
      result.state !== "running" ||
      !Number.isSafeInteger(result.senderCount) ||
      result.senderCount < 1 ||
      result.substitutedSenderCount !== result.senderCount
    ) {
      fail("speaker_start_failed", "Speaker bridge did not start the bound WAV");
    }
    return { ...result, observedAtMs: now() };
  }

  async function waitForFirstAudible(runId, sessionId) {
    const state = await pollUntil(
      readState,
      (value) => {
        if (value?.status === "error")
          fail("action_session_failed", "Action session entered error");
        return value?.action?.events?.some(
          (entry) =>
            entry?.type === "event" &&
            entry.event?.type === "source_audio_started" &&
            entry.runId === runId &&
            entry.sessionId === sessionId,
        );
      },
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 20_000),
        label: "sidecar first-audible PCM event",
      },
    );
    const event = state.action.events.find(
      (entry) => entry?.type === "event" && entry.event?.type === "source_audio_started",
    );
    return { event: clone(event), observedAtMs: now() };
  }

  async function waitForInputComplete() {
    const observed = await pollUntil(
      async () => {
        const [bridge, state] = await Promise.all([
          bridgeStatus(speaker, speakerBridgeRunId),
          readState(),
        ]);
        if (state?.status === "error") {
          fail("action_session_failed", "Action session entered error before input completion");
        }
        return { bridge, state };
      },
      (value) => value?.bridge?.state === "complete",
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + CAPTURE_LIMIT_MS),
        label: "speaker fixture completion",
        intervalMs: 500,
      },
    );
    return { observedAtMs: now(), bridgeStatus: observed.bridge };
  }

  async function clickVisibleStop() {
    const before = await listener.$eval("#usefulnote-stt-toggle", (button) => ({
      text: button.textContent?.trim(),
      disabled: button.disabled,
    }));
    if (before.text !== "Stop" || before.disabled) {
      fail("visible_stop_unavailable", "Production in-Meet Stop was not available");
    }
    const clickedAtMs = now();
    await listener.click("#usefulnote-stt-toggle");
    const state = await pollUntil(
      readState,
      (value) => {
        if (value?.status === "error") return true;
        return value?.status === "stopped" && value.running === false;
      },
      {
        now,
        sleep,
        deadlineAt: Math.min(
          deadlineAt,
          clickedAtMs +
            (config.taskKind === TASK_KINDS.generalMeetingCompanion
              ? GENERAL_MEETING_STOP_WAIT_MS
              : LEGACY_ACTION_STOP_WAIT_MS),
        ),
        label: "production action Stop",
      },
    );
    stopped = state?.status === "stopped";
    if (!stopped) fail("action_stop_failed", "Action route did not stop cleanly");
    return { clicked: true, visible: true, clickedAtMs, observedAtMs: now(), state };
  }

  async function observeChat(expectedTexts) {
    const alreadyVisible = await listener.evaluate(() => {
      const input = document.querySelector(
        'textarea[aria-label*="Send a message" i], textarea[placeholder*="Send a message" i], div[contenteditable="true"][aria-label*="message" i]',
      );
      if (!input) return false;
      const style = getComputedStyle(input);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        input.getClientRects().length > 0 &&
        input.getAttribute("aria-hidden") !== "true"
      );
    });
    if (!alreadyVisible) await clickMeetControl(listener, ["chat with everyone", "chat"]);
    const deadline = Math.min(deadlineAt, now() + 10_000);
    return pollUntil(
      () =>
        listener.evaluate((texts) => {
          const normalized = (value) =>
            String(value || "")
              .replace(/\s+/g, " ")
              .trim();
          const visible = (element) => {
            if (!element || element.closest("#usefulnote-stt-panel")) return false;
            const style = getComputedStyle(element);
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              element.getClientRects().length > 0 &&
              element.getAttribute("aria-hidden") !== "true"
            );
          };
          const elements = Array.from(document.querySelectorAll("div, span, p")).filter(visible);
          return texts.map((text) => {
            const expected = normalized(`🤖 UsefulNote: ${text}`);
            const matches = elements.filter(
              (element) => normalized(element.textContent) === expected,
            );
            return { text, visible: matches.length > 0 };
          });
        }, expectedTexts),
      (values) => values.every((value) => value.visible === true),
      { now, sleep, deadlineAt: deadline, label: "visible Meet-chat communication" },
    ).then((values) => ({
      observedAtMs: now(),
      messages: values.map((value) => ({ ...value, observedAtMs: now() })),
    }));
  }

  async function observeEvidenceScreenshotDom(expectedTexts) {
    const observation = await listener.evaluate((texts) => {
      const normalized = (value) =>
        String(value || "")
          .replace(/\s+/g, " ")
          .trim();
      const visible = (element) => {
        if (!element) return false;
        const style = getComputedStyle(element);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          element.getClientRects().length > 0 &&
          element.getAttribute("aria-hidden") !== "true"
        );
      };
      const chatElements = Array.from(document.querySelectorAll("div, span, p")).filter(
        (element) => visible(element) && !element.closest("#usefulnote-stt-panel"),
      );
      const messages = texts.map((text) => {
        const expected = normalized(`🤖 UsefulNote: ${text}`);
        const matches = chatElements.filter(
          (element) => normalized(element.textContent) === expected,
        );
        return {
          requestedText: normalized(text),
          observedText: matches.length ? normalized(matches[0].textContent) : null,
          matchCount: matches.length,
        };
      });
      const panel = document.querySelector("#usefulnote-stt-panel");
      const toggle = document.querySelector("#usefulnote-stt-toggle");
      const status = document.querySelector("#usefulnote-stt-status");
      return {
        messages,
        extension: {
          panelVisible: visible(panel),
          toggleVisible: visible(toggle),
          statusVisible: visible(status),
          toggleText: normalized(toggle?.textContent),
          statusText: normalized(status?.textContent),
        },
      };
    }, expectedTexts);
    return { ...observation, observedAtMs: now() };
  }

  async function captureEvidenceScreenshot(expectedTexts) {
    if (!listener || listener.isClosed()) {
      fail("screenshot_unavailable", "Listener tab closed before evidence screenshot");
    }
    const before = await observeEvidenceScreenshotDom(expectedTexts);
    const bytes = await listener.screenshot({
      type: "png",
      captureBeyondViewport: false,
    });
    const screenshot = Buffer.from(bytes);
    if (
      screenshot.length < 8 ||
      screenshot.length > MAX_SCREENSHOT_BYTES ||
      !screenshot.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      fail("screenshot_invalid", "Evidence screenshot is not a bounded PNG");
    }
    const after = await observeEvidenceScreenshotDom(expectedTexts);
    return {
      bytes: screenshot,
      domObservation: {
        expectedChatTexts: expectedTexts.map(normalizedDomText),
        before,
        after,
      },
    };
  }

  async function cleanupBridge(page, runId) {
    if (!page || page.isClosed() || !runId) return { requested: false, cleaned: true };
    const result = await page
      .evaluate(
        ({ globalName, id }) => {
          const bridge = window[globalName];
          return bridge?.cleanup
            ? bridge.cleanup(id)
            : { ok: true, state: "cleaned", absent: true };
        },
        { globalName: BRIDGE_GLOBAL, id: runId },
      )
      .catch(() => null);
    return {
      requested: true,
      cleaned: result?.ok === true && result.state === "cleaned",
      state: result?.state || null,
    };
  }

  async function leave(page) {
    if (!page || page.isClosed()) return { attempted: false, leftObserved: true };
    const before = await pageMeetState(page).catch(() => ({ joined: false }));
    if (!before.joined) return { attempted: false, leftObserved: true };
    const clicked = await clickMeetControl(page, ["leave call"]);
    if (!clicked) return { attempted: true, clicked: false, leftObserved: false };
    const result = await pollUntil(
      () => pageMeetState(page).catch(() => ({ joined: false })),
      (state) => state?.joined === false,
      {
        now,
        sleep,
        deadlineAt: Math.min(deadlineAt, now() + 7000),
        label: "Meet leave",
      },
    ).catch(() => null);
    return { attempted: true, clicked: true, leftObserved: Boolean(result) };
  }

  async function cleanup() {
    let emergencyStop = null;
    if (!stopped && startedSessionId) {
      emergencyStop = await runtimeMessage({
        type: "STT_STOP",
        payload: { sessionId: startedSessionId, reason: "un007_proof_cleanup" },
      }).catch(() => null);
      stopped = emergencyStop?.ok === true;
    }
    const bridges = {
      listener: await cleanupBridge(listener, listenerBridgeRunId),
      speaker: await cleanupBridge(speaker, speakerBridgeRunId),
    };
    const backgroundBridgeDeadline = Math.min(deadlineAt, now() + 8000);
    const backgroundBridges = await pollUntil(
      () =>
        control.evaluate(async (key) => {
          const stored = await chrome.storage.session.get([key]);
          return Array.isArray(stored?.[key]) ? stored[key] : [];
        }, BRIDGE_RUNS_STORAGE_KEY),
      (runs) => {
        const ids = new Set((runs || []).map((run) => run.runId));
        return !ids.has(listenerBridgeRunId) && !ids.has(speakerBridgeRunId);
      },
      {
        now,
        sleep,
        deadlineAt: backgroundBridgeDeadline,
        label: "background bridge release",
      },
    ).catch(() => null);
    const backgroundBridgesReleased = Boolean(backgroundBridges);
    const offscreenDeadline = Math.min(deadlineAt, now() + 8000);
    while (
      extension &&
      browser
        .targets()
        .some(
          (target) => target.url() === `chrome-extension://${extension.id}/src/offscreen.html`,
        ) &&
      now() < offscreenDeadline
    ) {
      await sleep(100);
    }
    const offscreenTargetCount = extension
      ? browser
          .targets()
          .filter(
            (target) => target.url() === `chrome-extension://${extension.id}/src/offscreen.html`,
          ).length
      : null;
    const leaves = {
      speaker: await leave(speaker).catch(() => ({ attempted: true, leftObserved: false })),
      listener: await leave(listener).catch(() => ({ attempted: true, leftObserved: false })),
    };
    const pages = [];
    for (const page of [...ownedPages].reverse()) {
      let closed = page.isClosed();
      if (!closed) {
        await page.close({ runBeforeUnload: false }).catch(() => {});
        closed = page.isClosed();
      }
      pages.push({
        role: page === listener ? "listener" : page === speaker ? "speaker" : "control",
        closed,
      });
    }
    return {
      emergencyStopUsed: Boolean(emergencyStop),
      emergencyStopOk: emergencyStop ? emergencyStop.ok === true : null,
      bridges,
      backgroundBridgesReleased,
      offscreenTargetCount,
      leaves,
      pages,
      resourcesReleased:
        bridges.listener.cleaned &&
        bridges.speaker.cleaned &&
        backgroundBridgesReleased &&
        offscreenTargetCount === 0 &&
        leaves.listener.leftObserved &&
        leaves.speaker.leftObserved &&
        pages.every((page) => page.closed),
    };
  }

  return Object.freeze({
    openTaskTabs,
    prepare,
    clickVisibleStart,
    startSpeaker,
    waitForFirstAudible,
    waitForInputComplete,
    clickVisibleStop,
    observeChat,
    captureEvidenceScreenshot,
    readState,
    observedCriticalEvents() {
      return [...criticalEvents.values()].map(clone);
    },
    cleanup,
  });
}

function providerEvents(snapshot, type) {
  return (snapshot?.events || [])
    .filter(
      (entry) =>
        entry?.type === "event" &&
        entry.event?.type === "provider" &&
        entry.event.data?.type === type,
    )
    .map((entry) => entry.event.data);
}

export function extractFirstAudibleSourceEvent(snapshot, observedEvents = []) {
  const events = mergeCorrelatedEvents(snapshot?.events || [], observedEvents);
  const matches = events.filter(
    (entry) => entry?.type === "event" && entry.event?.type === "source_audio_started",
  );
  if (matches.length !== 1) {
    fail("source_event_cardinality", "Exactly one sidecar first-audible PCM event is required");
  }
  const event = matches[0];
  const atMs = event.event.atMs;
  if (
    !Number.isFinite(atMs) ||
    snapshot.sourceAudioStartedAtMs !== atMs ||
    snapshot.decisionReadyAtMs !== atMs + snapshot.decisionAnchorEndMs
  ) {
    fail("source_event_binding", "Sidecar source-audio timing is not internally bound");
  }
  return Object.freeze({ eventId: event.eventId, atMs });
}

function mergeCorrelatedEvents(snapshotEvents, observedEvents) {
  const merged = new Map();
  for (const entry of [...observedEvents, ...snapshotEvents]) {
    if (typeof entry?.eventId === "string" && entry.eventId) merged.set(entry.eventId, entry);
  }
  return [...merged.values()].sort(
    (left, right) =>
      (Number.isFinite(left.atMs) ? left.atMs : Number.POSITIVE_INFINITY) -
        (Number.isFinite(right.atMs) ? right.atMs : Number.POSITIVE_INFINITY) ||
      String(left.eventId).localeCompare(String(right.eventId)),
  );
}

export function transformSidecarTimeline(snapshot, observedEvents = []) {
  const events = mergeCorrelatedEvents(snapshot?.events || [], observedEvents);
  const source = extractFirstAudibleSourceEvent(snapshot, observedEvents);
  const toolCalls = events.filter(
    (entry) => entry?.type === "event" && entry.event?.type === "tool_call_received",
  );
  const commits = events.filter(
    (entry) => entry?.type === "event" && entry.event?.type === "tool_execution",
  );
  const eventSnapshot = { ...snapshot, events };
  const results = providerEvents(eventSnapshot, "tool.result.sent");
  const firstCallAt = toolCalls
    .map((entry) => entry.event?.receivedAtMs)
    .filter(Number.isFinite)
    .sort((left, right) => left - right)[0];
  const gptLiveDelegation = snapshot.routeId === "openai-live-delegated";
  const perceptionCandidates = providerEvents(
    eventSnapshot,
    gptLiveDelegation ? "delegation.received" : "input.transcript",
  )
    .filter((event) => {
      const afterDecision = Number.isFinite(event.at) && event.at >= snapshot.decisionReadyAtMs;
      const beforeAcceptedCall = !Number.isFinite(firstCallAt) || event.at <= firstCallAt;
      if (!afterDecision || !beforeAcceptedCall) return false;
      if (gptLiveDelegation) {
        return Number.isFinite(event.offsetMs) && event.offsetMs >= snapshot.decisionAnchorEndMs;
      }
      return event.isFinal === true;
    })
    .sort((left, right) => right.at - left.at);
  const timeline = [];
  if (perceptionCandidates[0]) {
    timeline.push({
      type: "perception_complete",
      atMs: perceptionCandidates[0].at,
      transcriptFinal: !gptLiveDelegation,
      sourceBoundary: gptLiveDelegation ? "gpt_live_delegation" : "final_transcript",
      correlation: clone(perceptionCandidates[0].correlation || {}),
    });
  }
  for (const entry of toolCalls) {
    const event = entry.event;
    timeline.push({
      type: "tool_call_received",
      atMs: event.receivedAtMs,
      callId: event.relatedCallId || null,
      tool: event.name,
      arguments: clone(event.arguments),
      ...(event.rawProviderArguments !== undefined
        ? { rawProviderArguments: clone(event.rawProviderArguments) }
        : {}),
      ...(event.applicationInjections !== undefined
        ? { applicationInjections: clone(event.applicationInjections) }
        : {}),
    });
  }
  for (const entry of commits) {
    const event = entry.event;
    if (!event.mutationApplied || !Number.isFinite(event.committedAtMs)) continue;
    const item =
      snapshot.taskKind === TASK_KINDS.safeLocalTools
        ? snapshot.capability?.executions?.find(
            (candidate) =>
              candidate.applicationInvocationId === event.applicationInvocationId &&
              candidate.ok === true,
          ) || null
        : snapshot.taskKind === TASK_KINDS.generalMeetingCompanion
          ? snapshot.action?.committedCalls?.find(
              (candidate) => candidate.arguments?.request_id === event.applicationRequestId,
            )?.arguments || null
          : snapshot.taskKind === TASK_KINDS.meetingSummary
            ? snapshot.action?.committedSummary
            : snapshot.action?.items?.find(
                (candidate) =>
                  candidate.request_id === snapshot.action?.attempts?.[0]?.arguments?.request_id,
              );
    timeline.push({
      type:
        snapshot.taskKind === TASK_KINDS.safeLocalTools ? "capability_verified" : "state_committed",
      atMs: event.committedAtMs,
      callId: event.relatedCallId || null,
      requestId:
        snapshot.taskKind === TASK_KINDS.safeLocalTools
          ? event.applicationInvocationId || null
          : snapshot.taskKind === TASK_KINDS.generalMeetingCompanion
            ? event.applicationRequestId || null
            : item?.request_id || null,
      item: clone(item || null),
    });
  }
  for (const event of results) {
    timeline.push({
      type: "tool_result_returned",
      atMs: event.at,
      callId: event.correlation?.callId || null,
      status: event.execution?.ok === true ? "success" : "failure",
      item: clone(event.execution?.result?.item || null),
      result: clone(event.execution?.result || null),
      mutationApplied: event.execution?.mutationApplied === true,
    });
  }
  return { source, timeline: timeline.sort((left, right) => left.atMs - right.atMs) };
}

function normalizeChatText(value) {
  return String(value || "")
    .replace(/^\s*🤖\s*UsefulNote:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function correlateVisibleCommunications(
  sidecarCommunications,
  extensionCommunications,
  chatObservation,
) {
  const extensionById = new Map(
    (extensionCommunications || []).map((entry) => [entry.eventId, entry]),
  );
  const visibleChat = new Set(
    (chatObservation?.messages || [])
      .filter((entry) => entry.visible === true)
      .map((entry) => normalizeChatText(entry.text)),
  );
  return (sidecarCommunications || []).map((entry) => {
    const extension = extensionById.get(entry.eventId);
    const providerText = normalizeChatText(entry.text);
    const text = normalizeChatText(extension?.text || entry.text);
    const visible = Boolean(
      entry.status === "delivered" &&
      Number.isFinite(entry.deliveredAtMs) &&
      extension?.status === "delivered" &&
      extension.visible === true &&
      Number.isFinite(extension.deliveredAtMs) &&
      extension.deliveredAtMs === entry.deliveredAtMs &&
      visibleChat.has(text),
    );
    return {
      kind: entry.kind,
      text,
      visible,
      channel: "meet_chat",
      atMs: Number.isFinite(entry.deliveredAtMs)
        ? entry.deliveredAtMs
        : Number.isFinite(entry.createdAtMs)
          ? entry.createdAtMs
          : 0,
      ...(entry.intent ? { intent: clone(entry.intent) } : {}),
      ...(entry.verifiedResult ? { verifiedResult: clone(entry.verifiedResult) } : {}),
      ...(Array.isArray(entry.requestedFields)
        ? { requestedFields: [...entry.requestedFields] }
        : {}),
      ...(providerText !== text ? { providerText } : {}),
    };
  });
}

export function validateTimeBounds({
  sourceAudioStartedAtMs,
  inputCompletedAtMs,
  providerStartedAtMs,
  providerStoppedAtMs,
  captureLimitMs = CAPTURE_LIMIT_MS,
  providerLimitMs = PROVIDER_LIMIT_MS,
}) {
  for (const [label, value] of Object.entries({
    sourceAudioStartedAtMs,
    inputCompletedAtMs,
    providerStartedAtMs,
    providerStoppedAtMs,
  })) {
    if (!Number.isFinite(value) || value < 0) fail("invalid_timing", `${label} is invalid`);
  }
  const captureMs = inputCompletedAtMs - sourceAudioStartedAtMs;
  const providerMs = providerStoppedAtMs - providerStartedAtMs;
  if (captureMs < 0 || captureMs > captureLimitMs) {
    fail("capture_limit_exceeded", "Real-Meet source capture exceeded 120 seconds");
  }
  if (providerMs < 0 || providerMs > providerLimitMs) {
    fail("provider_limit_exceeded", "Provider session exceeded 600 seconds");
  }
  return Object.freeze({ captureMs, providerMs, captureLimitMs, providerLimitMs });
}

export function validateInputPcmCompleteness({
  audioBytes,
  inputSampleRate,
  readyInputSampleRate,
  sourceWavDurationMs,
  leadInMs = 0,
  tailMs = SOURCE_TAIL_MS,
  toleranceMs = INPUT_PCM_COMPLETENESS_TOLERANCE_MS,
  semanticCoverage = null,
}) {
  if (!Number.isSafeInteger(audioBytes) || audioBytes < 0 || audioBytes % 2 !== 0) {
    fail(
      "input_pcm_invalid",
      "Sidecar input PCM must have a finite, non-negative, even PCM16 byte count",
      { audioBytes },
    );
  }
  if (
    !Number.isSafeInteger(inputSampleRate) ||
    inputSampleRate <= 0 ||
    !Number.isSafeInteger(readyInputSampleRate) ||
    readyInputSampleRate <= 0 ||
    inputSampleRate !== readyInputSampleRate
  ) {
    fail(
      "input_pcm_sample_rate_mismatch",
      "Sidecar input PCM sample rate does not match the bound ready sample rate",
      { inputSampleRate, readyInputSampleRate },
    );
  }
  if (
    !Number.isFinite(sourceWavDurationMs) ||
    sourceWavDurationMs < 0 ||
    !Number.isFinite(leadInMs) ||
    leadInMs < 0 ||
    leadInMs > sourceWavDurationMs ||
    !Number.isFinite(tailMs) ||
    tailMs < 0 ||
    tailMs > SOURCE_TAIL_MS ||
    !Number.isFinite(toleranceMs) ||
    toleranceMs < 0 ||
    toleranceMs > INPUT_PCM_COMPLETENESS_TOLERANCE_MS
  ) {
    fail(
      "input_pcm_contract_invalid",
      "Source duration, lead-in, tail, or PCM tolerance is invalid",
      {
        sourceWavDurationMs,
        leadInMs,
        tailMs,
        toleranceMs,
      },
    );
  }

  const observedPcmFrames = audioBytes / 2;
  const observedDurationMs = (observedPcmFrames / readyInputSampleRate) * 1000;
  const expectedAudibleDurationMs = sourceWavDurationMs - leadInMs;
  const expectedCapturedDurationMs = expectedAudibleDurationMs + tailMs;
  const minimumDurationMs = Math.max(0, expectedCapturedDurationMs - toleranceMs);
  const minimumPcmFrames = Math.ceil((minimumDurationMs * readyInputSampleRate) / 1000);
  const evidence = Object.freeze({
    format: "pcm16_mono",
    audioBytes,
    sampleRate: readyInputSampleRate,
    observedPcmFrames,
    observedDurationMs,
    expectedAudibleDurationMs,
    expectedTailMs: tailMs,
    expectedCapturedDurationMs,
    minimumPcmFrames,
    minimumDurationMs,
    toleranceMs,
  });
  if (observedPcmFrames < minimumPcmFrames) {
    const normalizedCoverageText = (value) =>
      typeof value === "string"
        ? value
            .normalize("NFKC")
            .toLocaleLowerCase("en-US")
            .replace(/\btwenty[\s-]+five\b/g, "25")
            .replace(/\bfifty\b/g, "50")
            .match(/[a-z0-9]+/g)
            ?.join(" ") || ""
        : "";
    const ledger = semanticCoverage?.transcriptLedger;
    const requiredAnchors = Array.isArray(semanticCoverage?.requiredTranscriptAnchors)
      ? semanticCoverage.requiredTranscriptAnchors
      : [];
    const transcript = normalizedCoverageText(ledger?.concatenatedText);
    const missingAnchors = requiredAnchors.filter(
      (anchor) => !transcript.includes(normalizedCoverageText(anchor)),
    );
    const sourcePlaybackDurationMs = semanticCoverage?.sourcePlaybackDurationMs;
    const semanticEndpointComplete = Boolean(
      semanticCoverage?.inputFinishedAfterPlayback === true &&
      Number.isFinite(sourcePlaybackDurationMs) &&
      sourcePlaybackDurationMs + toleranceMs >= expectedAudibleDurationMs &&
      ledger?.retentionComplete === true &&
      ledger?.omittedEvents === 0 &&
      ledger?.error === null &&
      requiredAnchors.length > 0 &&
      missingAnchors.length === 0,
    );
    if (semanticEndpointComplete) {
      return Object.freeze({
        ...evidence,
        sampleDurationComplete: false,
        semanticEndpointComplete: true,
        sourcePlaybackDurationMs,
        transcriptSha256: createHash("sha256")
          .update(String(ledger.concatenatedText), "utf8")
          .digest("hex"),
        requiredTranscriptAnchorCount: requiredAnchors.length,
      });
    }
    fail(
      "input_pcm_incomplete",
      "Sidecar input PCM is shorter than the bound audible source duration",
      {
        ...evidence,
        semanticEndpointComplete: false,
        missingTranscriptAnchorCount: missingAnchors.length,
      },
    );
  }
  return evidence;
}

export function buildEvaluatorRun({
  fixture,
  routeId,
  taskKind = TASK_KINDS.actionItem,
  expectedExtensionMarker,
  profileRole,
  hostObservation = HOST_OBSERVATION,
  sourceBinding,
  start,
  sessionState,
  firstAudibleObservation,
  sourcePlaybackCompletedAtMs,
  stop,
  chatObservation,
  screenshotObservation = null,
  cleanup,
  sidecarCleanup,
  observedCriticalEvents = [],
}) {
  const action = sessionState?.action;
  const completionEnvelope = action?.completion;
  const snapshot = completionEnvelope?.snapshot || action?.snapshot;
  if (
    !snapshot ||
    snapshot.runId !== action?.runId ||
    snapshot.sessionId !== sessionState.sessionId
  ) {
    fail("completion_correlation_failed", "Extension and sidecar completion are not correlated");
  }
  if (
    snapshot.routeId !== routeId ||
    snapshot.taskKind !== taskKind ||
    snapshot.fixtureId !== fixture.fixtureId ||
    action.taskKind !== taskKind
  ) {
    fail("completion_route_mismatch", "Sidecar completion route or fixture does not match");
  }
  if (
    completionEnvelope?.type !== "complete" ||
    completionEnvelope.runId !== snapshot.runId ||
    completionEnvelope.sessionId !== snapshot.sessionId ||
    start?.runId !== snapshot.runId ||
    start?.sessionId !== snapshot.sessionId ||
    start?.taskKind !== taskKind ||
    start?.fixtureId !== fixture.fixtureId
  ) {
    fail("completion_correlation_failed", "Start, extension, and sidecar completion IDs differ");
  }
  const correlatedEvents = mergeCorrelatedEvents(snapshot.events || [], observedCriticalEvents);
  const readyEvents = correlatedEvents.filter((entry) => entry?.type === "ready");
  const ready = readyEvents.length === 1 ? readyEvents[0] : null;
  const route = ROUTE_MATRIX[routeId];
  if (
    !ready ||
    ready.routeId !== routeId ||
    ready.taskKind !== taskKind ||
    ready.inputSampleRate !== route.inputSampleRate ||
    ready.model !== route.model ||
    (route.backendModel
      ? ready.backendModel !== route.backendModel
      : ready.backendModel !== undefined)
  ) {
    fail("provider_model_binding_failed", "Sidecar readiness did not bind the exact route model");
  }
  if (
    [TASK_KINDS.safeLocalTools, TASK_KINDS.generalMeetingCompanion].includes(taskKind) &&
    JSON.stringify(snapshot.applicationContext) !== JSON.stringify(fixture.applicationContext)
  ) {
    fail(
      "application_context_mismatch",
      "Sidecar readiness did not bind the fixture application context",
    );
  }
  if (
    taskKind === TASK_KINDS.safeLocalTools &&
    (ready.capability?.grantProfileId !== "un276-safe-local-v1" ||
      snapshot.capability?.grantProfileId !== "un276-safe-local-v1")
  ) {
    fail(
      "safe_local_contract_mismatch",
      "Safe-local readiness did not bind the application meeting and grant contract",
    );
  }
  if (
    sessionState.action.inputSampleRate !== ready.inputSampleRate ||
    sessionState.action.model !== ready.model ||
    (route.backendModel
      ? sessionState.action.backendModel !== ready.backendModel
      : sessionState.action.backendModel !== null)
  ) {
    fail("extension_model_binding_failed", "Extension state did not retain exact model readiness");
  }
  const transformed = transformSidecarTimeline(snapshot, observedCriticalEvents);
  if (
    firstAudibleObservation?.event?.eventId !== transformed.source.eventId ||
    firstAudibleObservation?.event?.event?.atMs !== transformed.source.atMs
  ) {
    fail("source_observation_mismatch", "Observed and completed first-audible events differ");
  }
  const communications = correlateVisibleCommunications(
    snapshot.communications,
    action.communications,
    chatObservation,
  );
  const inputFinishedEvents = correlatedEvents.filter(
    (entry) => entry?.type === "event" && entry.event?.type === "input_finished",
  );
  if (inputFinishedEvents.length !== 1 || !Number.isFinite(inputFinishedEvents[0].atMs)) {
    fail(
      "input_finish_cardinality",
      "Exactly one correlated sidecar input-finished event is required",
    );
  }
  const inputCompletedAtMs = inputFinishedEvents[0].atMs;
  if (
    !Number.isFinite(sourcePlaybackCompletedAtMs) ||
    sourcePlaybackCompletedAtMs > inputCompletedAtMs
  ) {
    fail("input_finish_binding", "Sidecar input finished before the complete source playback");
  }
  const inputPcm = validateInputPcmCompleteness({
    audioBytes: snapshot.input?.audioBytes,
    inputSampleRate: snapshot.inputSampleRate,
    readyInputSampleRate: ready.inputSampleRate,
    sourceWavDurationMs: sourceBinding?.wavMetadata?.durationMs,
    leadInMs: fixture?.sourceAudio?.leadInMs ?? 0,
    semanticCoverage: {
      inputFinishedAfterPlayback: sourcePlaybackCompletedAtMs <= inputCompletedAtMs,
      sourcePlaybackDurationMs: sourcePlaybackCompletedAtMs - transformed.source.atMs,
      transcriptLedger: snapshot.inputTranscriptLedger,
      requiredTranscriptAnchors:
        APPROVED_MEETING_FIXTURES[fixture.fixtureId]?.requiredTranscriptAnchors || [],
    },
  });
  const providerStartedAtMs = snapshot.startedAtMs;
  const providerStoppedAtMs = completionEnvelope?.atMs;
  if (
    !Number.isFinite(providerStoppedAtMs) ||
    providerStoppedAtMs < stop.clickedAtMs ||
    providerStoppedAtMs > stop.observedAtMs
  ) {
    fail("stop_timing_binding", "Sidecar completion is outside the visible Stop interval");
  }
  const timingBounds = validateTimeBounds({
    sourceAudioStartedAtMs: transformed.source.atMs,
    inputCompletedAtMs,
    providerStartedAtMs,
    providerStoppedAtMs,
  });
  const providerDrain = completionEnvelope?.drain?.provider || {};
  const communicationsDrain = completionEnvelope?.drain?.communications || {};
  const capabilityDrain = completionEnvelope?.drain?.capabilities || null;
  const resourcesReleased = Boolean(
    cleanup?.resourcesReleased &&
    sidecarCleanup?.timedOut !== true &&
    (sidecarCleanup?.connectionsBeforeClose === null ||
      sidecarCleanup?.connectionsBeforeClose === 0),
  );
  return {
    schemaVersion: 1,
    runId: snapshot.runId,
    routeId,
    taskKind,
    fixtureId: fixture.fixtureId,
    sourceAudioStartedAtMs: transformed.source.atMs,
    timeline: transformed.timeline,
    ...(taskKind === TASK_KINDS.safeLocalTools
      ? { capabilityState: clone(snapshot.capability) }
      : taskKind === TASK_KINDS.generalMeetingCompanion
        ? { generalCompanionState: clone(snapshot.action) }
        : taskKind === TASK_KINDS.meetingSummary
          ? { summaryState: clone(snapshot.action) }
          : { actionState: clone(snapshot.action) }),
    communications,
    completion: {
      inputComplete: snapshot.input?.audioFinished === true,
      inputPcmComplete: true,
      inputCompletedAtMs,
      stopRequested: stop.clicked === true,
      stopped: sessionState.status === "stopped" && sessionState.running === false,
      stoppedAtMs: providerStoppedAtMs,
      providerClosed: providerDrain.drained === true && providerDrain.timedOut !== true,
      communicationsDrained:
        communicationsDrain.drained === true && communicationsDrain.timedOut !== true,
      ...(taskKind === TASK_KINDS.safeLocalTools
        ? {
            capabilitiesDrained:
              capabilityDrain?.calls?.drained === true &&
              capabilityDrain.calls.timedOut !== true &&
              capabilityDrain?.finalization?.ready === true &&
              capabilityDrain.finalization.timedOut !== true,
          }
        : {}),
      resourcesReleased,
      pendingOperations:
        snapshot.counters?.pendingCommunications === 0 && resourcesReleased ? 0 : 1,
      generatedSpeechDisposition: ROUTE_MATRIX[routeId].generatedSpeechDisposition,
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
        authenticationProof: hostObservation,
        productionExtension: true,
        realisticConversation: taskKind !== TASK_KINDS.safeLocalTools,
        fixtureEvidenceClass:
          taskKind === TASK_KINDS.safeLocalTools
            ? fixture.evidenceClass
            : fixture.evidenceClass || "realistic_office_conversation",
        visibleStart: true,
        visibleStop: true,
        extensionSourceMarker: expectedExtensionMarker,
        extensionTreeSha256: sourceBinding.extensionTreeSha256,
        browserProfileRole: profileRole,
        inputRoute: "remote_participant_audio",
        meetingIdentity: "redacted",
        route: {
          id: routeId,
          provider: route.provider,
          model: ready.model,
          inputSampleRate: ready.inputSampleRate,
          ...(ready.backendModel ? { backendModel: ready.backendModel } : {}),
        },
        sourceAudio: {
          sha256: sourceBinding.wavRecord.sha256,
          byteLength: sourceBinding.wavRecord.byteLength,
          durationMs: sourceBinding.wavMetadata.durationMs,
          firstAudibleEventId: transformed.source.eventId,
        },
        inputPcm,
        chatVisibility: {
          expectedCount: communications.length,
          visibleCount: communications.filter((entry) => entry.visible).length,
          independentlyObservedInMeetDom: true,
        },
        ...(screenshotObservation ? { screenshot: clone(screenshotObservation) } : {}),
        cleanup: clone(cleanup),
        timingBounds,
      },
    },
    proof: {
      schemaVersion: 1,
      taskId: taskKind === TASK_KINDS.safeLocalTools ? "UN-276" : "UN-007",
      attempt: { ordinal: 1, maximum: 1 },
      sourceBinding: {
        fixture: sourceBinding.fixtureRecord,
        wav: sourceBinding.wavRecord,
        extensionMarker: sourceBinding.extensionMarker,
        extensionTreeSha256: sourceBinding.extensionTreeSha256,
      },
      firstAudibleSourceEvent: transformed.source,
      sourcePlaybackCompletedAtMs,
    },
  };
}

function safeLocalCompletionReceipt(run) {
  const completions = (run.communications || []).filter((entry) => entry.kind === "completion");
  return completions.length === 1 && isRecord(completions[0].verifiedResult)
    ? completions[0].verifiedResult
    : null;
}

export async function inspectSafeLocalArtifact(run) {
  const receipt = safeLocalCompletionReceipt(run);
  if (!receipt || typeof receipt.path !== "string") {
    return Object.freeze({ ok: false, reason: "verified_artifact_receipt_missing" });
  }
  const root = resolve(repoRoot, "outputs", "un-276");
  const artifactPath = resolve(repoRoot, receipt.path);
  if (!isInside(root, artifactPath) || artifactPath === root || !artifactPath.endsWith(".xlsx")) {
    return Object.freeze({ ok: false, reason: "verified_artifact_path_invalid" });
  }
  try {
    const before = await lstat(artifactPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      return Object.freeze({ ok: false, reason: "verified_artifact_not_regular" });
    }
    const bytes = await readFile(artifactPath);
    const after = await lstat(artifactPath, { bigint: true });
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      return Object.freeze({ ok: false, reason: "verified_artifact_changed" });
    }
    const digest = sha256(bytes);
    const ok = bytes.byteLength === receipt.bytes && digest === receipt.sha256;
    return Object.freeze({
      ok,
      reason: ok ? null : "verified_artifact_digest_mismatch",
      path: receipt.path,
      bytes: bytes.byteLength,
      sha256: digest,
      revision: receipt.revision,
      rowCount: receipt.rowCount,
      verificationDigest: receipt.verificationDigest,
    });
  } catch {
    return Object.freeze({ ok: false, reason: "verified_artifact_unavailable" });
  }
}

function safeLocalGate(id, pass, detail) {
  return Object.freeze({ id, pass: Boolean(pass), detail });
}

// A natural conversation never dictates note text, so a fixture that declares
// notesConcepts is scored at concept level: every concept token must appear in
// the observed notes, and an empty concept list requires empty or absent notes.
// Every other argument and row field stays an exact comparison.
function notesMatchConcepts(actualNotes, concepts) {
  if (actualNotes !== undefined && actualNotes !== null && typeof actualNotes !== "string") {
    return false;
  }
  const notes = typeof actualNotes === "string" ? actualNotes : "";
  if (!concepts.length) return notes.trim() === "";
  const haystack = notes.toLowerCase();
  return concepts.every((concept) => haystack.includes(String(concept).toLowerCase()));
}

function withoutNotes(value) {
  const copy = { ...value };
  delete copy.notes;
  return copy;
}

// Natural speech names things loosely ("Usage" for "Usage services", "one-off"
// for "One-time", "monthly flat" for "Monthly fixed"). For a fixture scored at
// concept level, component names match when one word set contains the other,
// cost bases match by class, workbook and sheet names match ignoring case and
// punctuation, and amounts/currency stay exact.
function conceptTokens(value) {
  return new Set(
    String(value || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .split(" ")
      .filter(Boolean),
  );
}

function sameComponentConcept(actual, expected) {
  const left = conceptTokens(actual);
  const right = conceptTokens(expected);
  if (!left.size || !right.size) return false;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  return [...small].every((token) => large.has(token));
}

const COST_BASIS_CLASSES = Object.freeze([
  ["per_active_user", /active\s+user/],
  ["per_seat", /per\s+seat/],
  ["one_time", /one[\s-]?(time|off)|once|up[\s-]?front/],
  ["monthly", /month/],
]);

function costBasisClass(value) {
  const text = String(value || "").toLowerCase();
  for (const [name, pattern] of COST_BASIS_CLASSES) if (pattern.test(text)) return name;
  return text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function sameCostBasisConcept(actual, expected) {
  return Boolean(costBasisClass(actual)) && costBasisClass(actual) === costBasisClass(expected);
}

function sameNameConcept(actual, expected) {
  return (
    String(actual || "")
      .toLowerCase()
      .replace(/\.xlsx$/, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim() ===
    String(expected || "")
      .toLowerCase()
      .replace(/\.xlsx$/, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
  );
}

function sameToolCallArguments(actual, expected) {
  if (!Array.isArray(expected?.notesConcepts)) return sameComparable(actual, expected?.arguments);
  if (!isRecord(actual)) return false;
  const want = expected.arguments || {};
  if (expected.name === "upsert_spending_model_component") {
    return (
      sameNameConcept(actual.filename, want.filename) &&
      sameNameConcept(actual.sheet_name, want.sheet_name) &&
      sameComponentConcept(actual.component, want.component) &&
      sameCostBasisConcept(actual.cost_basis, want.cost_basis) &&
      actual.amount === want.amount &&
      actual.currency === want.currency &&
      notesMatchConcepts(actual.notes, expected.notesConcepts)
    );
  }
  return (
    sameComparable(withoutNotes(actual), withoutNotes(want)) &&
    notesMatchConcepts(actual.notes, expected.notesConcepts)
  );
}

function findWorkbookRow(rows, expectedComponent, conceptLevel) {
  if (!Array.isArray(rows)) return null;
  const exact = rows.find((row) => row?.component === expectedComponent);
  if (exact || !conceptLevel) return exact || null;
  const related = rows.filter((row) => sameComponentConcept(row?.component, expectedComponent));
  return related.length === 1 ? related[0] : null;
}

function sameWorkbookRow(actual, expected) {
  if (!isRecord(actual)) return false;
  const conceptLevel = Array.isArray(expected.notesConcepts);
  const notesMatch = conceptLevel
    ? notesMatchConcepts(actual.notes, expected.notesConcepts)
    : actual.notes === expected.notes;
  const basisMatch = conceptLevel
    ? sameCostBasisConcept(actual.costBasis, expected.costBasis)
    : actual.costBasis === expected.costBasis;
  return Boolean(
    basisMatch &&
    actual.amount === expected.amount &&
    actual.currency === expected.currency &&
    notesMatch,
  );
}

function safeLocalAcceptanceReason(fixtureId, diagnosticPass, eligible) {
  if (!diagnosticPass) {
    return "The diagnostic path failed one or more application-owned tool, corrected-artifact, chat, or clean-Stop gates.";
  }
  if (eligible) {
    return "Every application-owned tool, corrected-artifact, chat, and clean-Stop gate passed on an acceptance-eligible fixture.";
  }
  return fixtureId === "un276-spending-model-plan-v1"
    ? "The application-owned tool plumbing passed, but this offline SAPI fixture is diagnostic-only and cannot satisfy realistic UN-276 acceptance."
    : "The application-owned tool plumbing passed, but this fixture is still a listening-QA candidate with no hash-bound acceptance record, so it cannot satisfy UN-276 acceptance.";
}

function canonicalComparable(value) {
  if (Array.isArray(value)) return value.map(canonicalComparable);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalComparable(value[key])]),
  );
}

function sameComparable(left, right) {
  return JSON.stringify(canonicalComparable(left)) === JSON.stringify(canonicalComparable(right));
}

function generalMeetingGate(id, pass, detail) {
  return Object.freeze({ id, pass: Boolean(pass), detail });
}

export function evaluateGeneralMeetingCompanionRun(rawRun, rawFixture) {
  const fixture = validateGeneralMeetingCompanionFixture(rawFixture);
  const run = clone(rawRun);
  const companion = run.generalCompanionState;
  const expectedCalls = fixture.allowedCalls;
  const committedCalls = Array.isArray(companion?.committedCalls) ? companion.committedCalls : [];
  const attempts = Array.isArray(companion?.attempts) ? companion.attempts : [];
  const receipts = committedCalls.map((entry) => entry?.receipt || null);
  const rawToolCalls = attempts.map((attempt) => ({
    name: attempt?.name || null,
    arguments: clone(attempt?.providerArguments ?? null),
  }));
  const applicationInjections = attempts.map((attempt) => ({
    applicationRequestId: attempt?.applicationRequestId || null,
    fields: clone(attempt?.applicationInjections || {}),
  }));
  const perCallLatency = expectedCalls.map((expected, index) => {
    const committed = committedCalls[index];
    const attempt = attempts[index];
    const effectiveAnchorAtMs = run.sourceAudioStartedAtMs + expected.effectiveAnchorEndMs;
    const receiptAtMs = attempt?.receivedAtMs ?? null;
    const committedAtMs = committed?.committedAt ?? null;
    return {
      ordinal: index + 1,
      name: expected.name,
      applicationRequestId: expected.applicationRequestId,
      selectedAnchorKind: expected.correctionAnchorEndMs === null ? "decision" : "correction",
      effectiveAnchorEndMs: expected.effectiveAnchorEndMs,
      effectiveAnchorAtMs,
      receiptAtMs,
      committedAtMs,
      sourceAnchorToReceiptMs: Number.isFinite(receiptAtMs)
        ? receiptAtMs - effectiveAnchorAtMs
        : null,
      sourceAnchorToCommitMs: Number.isFinite(committedAtMs)
        ? committedAtMs - effectiveAnchorAtMs
        : null,
      pass:
        Number.isFinite(receiptAtMs) &&
        Number.isFinite(committedAtMs) &&
        receiptAtMs >= effectiveAnchorAtMs &&
        committedAtMs >= receiptAtMs,
    };
  });
  const completions = (run.communications || []).filter((entry) => entry?.kind === "completion");
  const screenshot = run.evidence?.meet?.screenshot;
  const exactCalls =
    committedCalls.length === expectedCalls.length &&
    attempts.length === expectedCalls.length &&
    expectedCalls.every(
      (expected, index) =>
        attempts[index]?.committed === true &&
        attempts[index]?.code === "committed" &&
        attempts[index]?.name === expected.name &&
        committedCalls[index]?.name === expected.name &&
        sameComparable(committedCalls[index]?.arguments, expected.arguments),
    );
  const exactInjections =
    applicationInjections.length === expectedCalls.length &&
    applicationInjections.every(
      (entry, index) =>
        entry.applicationRequestId === expectedCalls[index].applicationRequestId &&
        sameComparable(entry.fields, {
          request_id: expectedCalls[index].applicationRequestId,
        }) &&
        isRecord(rawToolCalls[index]?.arguments) &&
        !Object.hasOwn(rawToolCalls[index].arguments, "request_id"),
    );
  const inertReceipts =
    receipts.length === expectedCalls.length &&
    receipts.every(
      (receipt, index) =>
        receipt?.tool === expectedCalls[index].name &&
        receipt?.request_id === expectedCalls[index].applicationRequestId &&
        receipt?.effect === "in_memory_only" &&
        Number.isSafeInteger(receipt?.sequence) &&
        receipt.sequence === index + 1 &&
        /^inert-[a-f0-9]{24}$/.test(receipt?.receipt_id || ""),
    ) &&
    companion?.state?.counters?.committed === expectedCalls.length &&
    companion?.state?.counters?.rejected === 0 &&
    companion?.state?.stopped === true;
  const visibleChat =
    completions.length === expectedCalls.length &&
    completions.every(
      (entry, index) =>
        entry.visible === true &&
        entry.intent === expectedCalls[index].name &&
        sameComparable(entry.verifiedResult, expectedCalls[index].arguments),
    );
  const screenshotBound = Boolean(
    screenshot &&
    typeof screenshot.path === "string" &&
    screenshot.path.startsWith(".local/evidence/") &&
    screenshot.path.endsWith(".png") &&
    /^[a-f0-9]{64}$/.test(screenshot.sha256 || "") &&
    Number.isSafeInteger(screenshot.byteLength) &&
    screenshot.byteLength > 0 &&
    validGeneralMeetingScreenshotRecord(
      screenshot,
      completions.map((entry) => entry.text),
    ),
  );
  const cleanup =
    run.completion?.inputComplete === true &&
    run.completion?.stopRequested === true &&
    run.completion?.stopped === true &&
    run.completion?.providerClosed === true &&
    run.completion?.communicationsDrained === true &&
    run.completion?.resourcesReleased === true &&
    run.completion?.pendingOperations === 0;
  const gates = [
    generalMeetingGate(
      "real_meet_extension_path",
      run.taskKind === TASK_KINDS.generalMeetingCompanion &&
        run.fixtureId === fixture.fixtureId &&
        run.evidence?.class === "real_meet_e2e" &&
        run.evidence?.claims?.googleMeetTested === true &&
        run.evidence?.claims?.productionExtensionTested === true,
      "The production extension ran the registered general meeting fixture in authenticated Meet.",
    ),
    generalMeetingGate(
      "ordered_semantic_calls",
      exactCalls,
      "Exactly the four expected calls committed in order with canonical application state.",
    ),
    generalMeetingGate(
      "application_owned_request_ids",
      exactInjections,
      "Raw provider arguments omit request_id and each application injection matches its call.",
    ),
    generalMeetingGate(
      "deterministic_inert_receipts",
      inertReceipts,
      "Every call produced one deterministic in-memory-only receipt and terminal state.",
    ),
    generalMeetingGate(
      "per_call_source_latency",
      perCallLatency.every((entry) => entry.pass),
      "Each call was received and committed only after its final applicable source-audio anchor.",
    ),
    generalMeetingGate(
      "visible_human_chat",
      visibleChat,
      "Each verified completion appeared in Meet chat using natural colleague wording.",
    ),
    generalMeetingGate(
      "screenshot_binding",
      screenshotBound,
      "A private hash-bound screenshot references the visible chat and extension state.",
    ),
    generalMeetingGate(
      "clean_stop",
      cleanup,
      "Visible Stop drained provider and chat work and released the controlled Meet resources.",
    ),
  ];
  const pass = gates.every((gate) => gate.pass);
  return Object.freeze({
    schemaVersion: 1,
    evaluationKind: "general_meeting_companion_real_meet",
    fixtureId: fixture.fixtureId,
    routeId: run.routeId,
    expectedCallCount: expectedCalls.length,
    observed: {
      rawToolCalls,
      applicationInjections,
      canonicalResults: committedCalls.map((entry) => clone(entry.arguments)),
      receipts,
      perCallLatency,
      visibleChat: completions.map((entry) => entry.text),
      screenshot: clone(screenshot || null),
    },
    gates,
    acceptance: {
      pass,
      reason: pass
        ? "The exact registered conversation produced all ordered inert actions, visible chat, bound latency, and complete cleanup through authenticated Google Meet."
        : `General meeting proof failed: ${gates
            .filter((gate) => !gate.pass)
            .map((gate) => gate.id)
            .join(", ")}.`,
    },
  });
}

export function evaluateSafeLocalToolsRun(rawRun, rawFixture) {
  const fixture = validateSafeLocalToolsFixture(rawFixture);
  const run = clone(rawRun);
  const capability = run.capabilityState;
  const executions = Array.isArray(capability?.executions) ? capability.executions : [];
  const providerExecutions = executions.filter((entry) => entry?.providerCallId);
  const finalizations = executions.filter(
    (entry) => entry?.phase === "application_finalization" && entry?.providerCallId === null,
  );
  const finalization = finalizations.length === 1 ? finalizations[0] : null;
  const workbook = capability?.session?.workbook?.workbooks?.[0] || null;
  const rows = Array.isArray(workbook?.rows) ? workbook.rows : [];
  const acknowledgements = (run.communications || []).filter(
    (entry) => entry.kind === "acknowledgement",
  );
  const completions = (run.communications || []).filter((entry) => entry.kind === "completion");
  const otherCommunications = (run.communications || []).filter(
    (entry) => !["acknowledgement", "completion"].includes(entry.kind),
  );
  const receipt = safeLocalCompletionReceipt(run);
  const modelToolCalls = (run.timeline || []).filter(
    (entry) => entry.type === "tool_call_received",
  );
  const expectedToolCalls = fixture.expectedOrderedToolCalls;
  const expectedRows = fixture.expectedFinalRows;
  const applicationIds = executions.map((entry) => entry?.applicationInvocationId);
  const uniqueApplicationIds = new Set(applicationIds);
  const providerExecutionsVerified = providerExecutions.every((entry, index) => {
    const expected = expectedToolCalls[index];
    if (
      !expected ||
      entry?.name !== expected.name ||
      entry?.ok !== true ||
      entry?.verification?.ok !== true
    ) {
      return false;
    }
    if (expected.name === "search_project_files") {
      return Boolean(
        entry.capabilityId === "project.search" &&
        entry.mutationApplied === false &&
        Array.isArray(entry.value?.matches) &&
        entry.value.matches.length > 0 &&
        entry.verification.resultCount === entry.value.matches.length &&
        /^sha256:[a-f0-9]{64}$/.test(entry.verification.digest || ""),
      );
    }
    return Boolean(
      entry.capabilityId === "upsert_spending_model_component" &&
      entry.mutationApplied === true &&
      entry.value?.finalized === false &&
      typeof entry.value?.path === "string" &&
      /^[a-f0-9]{64}$/.test(entry.value?.sha256 || "") &&
      entry.verification.path === entry.value.path &&
      entry.verification.sha256 === entry.value.sha256,
    );
  });
  const searchExecution = providerExecutions.find(
    (entry) => entry?.name === "search_project_files" && entry?.capabilityId === "project.search",
  );
  const finalizationMatchesReceipt = Boolean(
    finalization?.ok === true &&
    finalization?.mutationApplied === true &&
    finalization?.value?.finalized === true &&
    finalization?.verification?.ok === true &&
    receipt &&
    finalization.value.path === receipt.path &&
    finalization.value.bytes === receipt.bytes &&
    finalization.value.sha256 === receipt.sha256 &&
    finalization.value.revision === receipt.revision &&
    finalization.verification.rowCount === receipt.rowCount &&
    finalization.verification.digest === receipt.verificationDigest,
  );
  const conceptLevelRows = expectedRows.some((row) => Array.isArray(row?.notesConcepts));
  const gates = [
    safeLocalGate(
      "real_meet_extension_path",
      run.taskKind === TASK_KINDS.safeLocalTools &&
        run.fixtureId === fixture.fixtureId &&
        run.evidence?.class === "real_meet_e2e" &&
        run.evidence?.claims?.googleMeetTested === true &&
        run.evidence?.claims?.productionExtensionTested === true,
      "The production extension runs the approved safe-local task in authenticated Meet.",
    ),
    safeLocalGate(
      "application_owned_execution",
      providerExecutions.length === expectedToolCalls.length &&
        executions.length === expectedToolCalls.length + 1 &&
        applicationIds.length === uniqueApplicationIds.size &&
        applicationIds.every((id) => /^un276:[a-f0-9]{12}:\d{4}$/.test(id || "")) &&
        modelToolCalls.length === expectedToolCalls.length &&
        modelToolCalls.every((entry, index) => {
          const expected = expectedToolCalls[index];
          return (
            entry.tool === expected.name &&
            sameToolCallArguments(entry.arguments, expected) &&
            isRecord(entry.arguments) &&
            !Object.hasOwn(entry.arguments, "finalize") &&
            !Object.hasOwn(entry.arguments, "request_id") &&
            !Object.hasOwn(entry.arguments, "invocation_id")
          );
        }) &&
        finalizations.length === 1 &&
        providerExecutionsVerified,
      "Only application-owned invocation IDs and finalization control local writes.",
    ),
    safeLocalGate(
      "verified_project_search",
      searchExecution?.ok === true &&
        searchExecution?.verification?.ok === true &&
        searchExecution.verification.resultCount === searchExecution.value?.matches?.length &&
        searchExecution.verification.resultCount > 0 &&
        typeof searchExecution.value.matches[0]?.path === "string" &&
        Number.isSafeInteger(searchExecution.value.matches[0]?.lineNumber),
      "The requested current-project search succeeds with a verified grounded path and line.",
    ),
    safeLocalGate(
      "corrected_workbook_state",
      workbook?.finalized === true &&
        rows.length === expectedRows.length &&
        new Set(rows.map((row) => row?.structureId)).size === rows.length &&
        expectedRows.every((expected) =>
          sameWorkbookRow(
            findWorkbookRow(rows, expected.component, Array.isArray(expected.notesConcepts)),
            expected,
          ),
        ) &&
        findWorkbookRow(rows, "Base platform", conceptLevelRows)?.amount === 120_000 &&
        findWorkbookRow(rows, "Usage services", conceptLevelRows)?.amount === 18.5 &&
        findWorkbookRow(rows, "Implementation", conceptLevelRows)?.amount === 45_000 &&
        !rows.some((row) => sameComponentConcept(row?.component, "Support")),
      "The verified workbook has three unique final rows, the late Usage correction, and no tentative Support row.",
    ),
    safeLocalGate(
      "verified_terminal_artifact",
      finalizationMatchesReceipt &&
        run.artifact?.ok === true &&
        run.artifact.path === receipt?.path &&
        run.artifact.sha256 === receipt?.sha256 &&
        run.artifact.bytes === receipt?.bytes,
      "The completion names the exact reopened artifact and a second local read matches its bytes and SHA-256.",
    ),
    safeLocalGate(
      "natural_quiet_meet_chat",
      acknowledgements.length === 1 &&
        completions.length === 1 &&
        otherCommunications.length === 0 &&
        acknowledgements[0].visible === true &&
        completions[0].visible === true &&
        /spending-model workbook/i.test(acknowledgements[0].text || "") &&
        /verified the saved file/i.test(completions[0].text || "") &&
        completions[0].text.includes(receipt?.path || "\0") &&
        completions[0].text.includes(searchExecution?.value?.matches?.[0]?.path || "\0") &&
        completions[0].text.includes(
          `:${searchExecution?.value?.matches?.[0]?.lineNumber ?? "missing"}`,
        ) &&
        !/^(?:working|done|needs[ _-]?input|failed)[.!:]?$/i.test(acknowledgements[0].text || ""),
      "Meet chat contains one natural acknowledgement, no intermediate status chatter, and one verified completion.",
    ),
    safeLocalGate(
      "clean_stop",
      run.completion?.inputComplete === true &&
        run.completion?.stopRequested === true &&
        run.completion?.stopped === true &&
        run.completion?.providerClosed === true &&
        run.completion?.communicationsDrained === true &&
        run.completion?.capabilitiesDrained === true &&
        run.completion?.resourcesReleased === true &&
        run.completion?.pendingOperations === 0,
      "Visible Stop drains provider, communication, capability, browser, and capture resources.",
    ),
    safeLocalGate(
      "progressive_per_call_timing",
      executions.every((entry) => entry?.code !== "premature_call") &&
        Number.isFinite(run.sourceAudioStartedAtMs) &&
        providerExecutions.length === expectedToolCalls.length &&
        providerExecutions
          .slice(0, -1)
          .every(
            (entry) =>
              Number.isFinite(entry?.completedAtMs) &&
              entry.completedAtMs < run.sourceAudioStartedAtMs + fixture.decisionAnchor.endMs,
          ),
      "Every progressive search/workbook call executes as its own turn completes; none is rejected as premature or held until the final aggregate anchor.",
    ),
  ];
  const progressiveTiming = providerExecutions.map((entry) => ({
    name: entry?.name || null,
    anchorId: entry?.anchor?.anchorId || null,
    anchorBasis: entry?.anchor?.basis || null,
    completedAfterAnchorMs: Number.isFinite(entry?.completedAfterAnchorMs)
      ? entry.completedAfterAnchorMs
      : null,
  }));
  const diagnosticPass = gates.every((gate) => gate.pass);
  // Acceptance eligibility is a declared property of the registered fixture, not
  // of a passing run: a fixture becomes eligible only once listening QA accepts
  // its exact bytes or a hash-bound acceptance record is registered.
  const registered = APPROVED_MEETING_FIXTURES[fixture.fixtureId];
  const milestoneAcceptanceEligible = Boolean(
    registered?.listeningQaAccepted === true || registered?.acceptanceRecord,
  );
  return Object.freeze({
    schemaVersion: 1,
    evaluationKind: "safe_local_spending_workbook",
    fixtureId: fixture.fixtureId,
    runId: run.runId,
    routeId: run.routeId,
    evidenceClass: run.evidence?.class || null,
    fixtureEvidenceClass: fixture.evidenceClass,
    gates,
    progressiveTiming,
    diagnosticPass,
    milestoneAcceptanceEligible,
    acceptance: {
      pass: diagnosticPass && milestoneAcceptanceEligible,
      reason: safeLocalAcceptanceReason(
        fixture.fixtureId,
        diagnosticPass,
        milestoneAcceptanceEligible,
      ),
    },
  });
}

function redactString(value, secrets) {
  let text = String(value || "");
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/gi, "[REDACTED-MEETING-CODE]")
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(\/devtools\/browser\/)[^\s/]+/gi, "$1[REDACTED]")
    .slice(0, 20_000);
}

export function redactEvidence(value, secrets = [], depth = 0) {
  if (depth > 10) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value, secrets);
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value))
    return value.slice(0, 512).map((item) => redactEvidence(item, secrets, depth + 1));
  if (!isRecord(value)) return String(value ?? "").slice(0, 256);
  const output = {};
  for (const [key, child] of Object.entries(value).slice(0, 256)) {
    output[key] = CREDENTIAL_KEY_RE.test(key)
      ? "[REDACTED]"
      : redactEvidence(child, secrets, depth + 1);
  }
  return output;
}

function publicFailure(error, config, cleanup) {
  const meeting = config?.meeting;
  const secrets = [meeting?.url, meeting?.code, config?.browserEndpoint];
  return redactEvidence(
    {
      schemaVersion: 1,
      proofKind:
        config?.taskKind === TASK_KINDS.safeLocalTools
          ? "un276_real_meet_safe_local_tools"
          : config?.taskKind === TASK_KINDS.generalMeetingCompanion
            ? "un007_real_meet_general_companion"
            : config?.taskKind === TASK_KINDS.meetingSummary
              ? "un007_real_meet_summary"
              : "un007_real_meet_action",
      ok: false,
      routeId: config?.routeId || null,
      taskKind: config?.taskKind || null,
      attempt: { ordinal: 1, maximum: 1 },
      error: {
        code: error?.code || "proof_failed",
        message: error?.message || "Real-Meet action proof failed safely",
      },
      cleanup,
    },
    secrets,
  );
}

function normalizedConfig(input) {
  if (!isRecord(input)) fail("invalid_config", "Proof config is required");
  const meeting = input.meeting || validateMeetingUrl(input.meetingUrl);
  const routeId = input.routeId || input.route;
  if (!ROUTE_MATRIX[routeId]) fail("invalid_route", "Unknown action route");
  const taskKind = input.taskKind || input["task-kind"] || TASK_KINDS.actionItem;
  if (!Object.values(TASK_KINDS).includes(taskKind)) {
    fail("invalid_task_kind", "Unknown action task kind");
  }
  const expectedExtensionMarker = normalizedSourceMarker(
    input.expectedExtensionMarker || input["expected-extension-marker"],
  );
  return {
    meeting,
    routeId,
    taskKind,
    expectedExtensionMarker,
    fixture:
      input.fixture ||
      projectPath(
        taskKind === TASK_KINDS.safeLocalTools
          ? DEFAULT_SAFE_LOCAL_FIXTURE_PATH
          : taskKind === TASK_KINDS.generalMeetingCompanion
            ? DEFAULT_GENERAL_MEETING_FIXTURE_PATH
            : taskKind === TASK_KINDS.meetingSummary
              ? DEFAULT_SUMMARY_FIXTURE_PATH
              : DEFAULT_ACTION_FIXTURE_PATH,
      ),
    output: input.output || null,
    browserEndpoint: input.browserEndpoint || input["browser-endpoint"] || null,
    browserProfile: input.browserProfile || input["browser-profile"] || null,
    extensionId: input.extensionId || input["extension-id"] || null,
    hostObservation: input.hostObservation || input["host-observation"] || null,
  };
}

export async function runLiveMeetActionProof(input, injected = {}) {
  const config = normalizedConfig(input);
  const now = injected.now || Date.now;
  const sleep =
    injected.sleep || ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const bindSources = injected.bindSources || defaultBindSources;
  const ensureSidecar = injected.ensureSidecar || ensureActionSidecar;
  const connectBrowser = injected.connectBrowser || connectTaskBrowser;
  const makeAdapter = injected.createMeetAdapter || createPuppeteerMeetAdapter;
  const startedAtMs = now();
  const deadlineAt = startedAtMs + OVERALL_LIMIT_MS;
  let sources = null;
  let sidecar = null;
  let browserConnection = null;
  let adapter = null;
  let start = null;
  let firstAudible = null;
  let inputComplete = null;
  let stop = null;
  let sessionState = null;
  let chat = null;
  let screenshot = null;
  let observedCriticalEvents = [];
  let cleanup = null;
  let browserRelease = null;
  let sidecarCleanup = null;
  let failure = null;
  try {
    sources = await bindSources(config);
    sidecar = await ensureSidecar({ deadlineAt });
    if (sidecar?.url !== `ws://${SIDECAR_HOST}:${SIDECAR_PORT}${SIDECAR_PATH}`) {
      fail(
        "sidecar_endpoint_mismatch",
        "Action sidecar endpoint is not the fixed loopback v1 path",
      );
    }
    browserConnection = await connectBrowser(config);
    adapter = makeAdapter({
      browser: browserConnection.browser,
      config: { ...config, fixtureId: sources.fixture.fixtureId },
      now,
      sleep,
      deadlineAt,
    });
    await adapter.openTaskTabs();
    const preparation = await adapter.prepare({
      wavBytes: sources.wavBytes,
      wavSha256: sources.wavRecord.sha256,
    });
    if (preparation?.authenticated !== true) {
      fail(
        "meet_not_authenticated",
        "The signed-in host observation and controlled Meet admissions were not verified",
      );
    }
    start = await adapter.clickVisibleStart(
      config.routeId,
      config.taskKind,
      sources.fixture.fixtureId,
    );
    if (!start?.clicked || !start?.visible) {
      fail("visible_start_unproved", "Production in-Meet Start was not visibly operated");
    }
    await adapter.startSpeaker();
    firstAudible = await adapter.waitForFirstAudible(start.runId, start.sessionId);
    inputComplete = await adapter.waitForInputComplete();
    await sleep(SOURCE_TAIL_MS);
    stop = await adapter.clickVisibleStop();
    if (!stop?.clicked || !stop?.visible) {
      fail("visible_stop_unproved", "Production in-Meet Stop was not visibly operated");
    }
    sessionState = stop.state || (await adapter.readState());
    const expectedTexts = (sessionState?.action?.communications || [])
      .filter((entry) => entry?.status === "delivered")
      .map((entry) => entry.text);
    chat = await adapter.observeChat(expectedTexts);
    if (config.taskKind === TASK_KINDS.generalMeetingCompanion) {
      const screenshotPath = screenshotPathForOutput(config.output, config.taskKind);
      if (!screenshotPath || typeof adapter.captureEvidenceScreenshot !== "function") {
        fail(
          "screenshot_unavailable",
          "General meeting proof requires a private screenshot output path",
        );
      }
      const capture = validateGeneralMeetingScreenshotCapture(
        await adapter.captureEvidenceScreenshot(expectedTexts),
        expectedTexts,
      );
      await (injected.writeScreenshot || writeScreenshotOnce)(screenshotPath, capture.bytes);
      screenshot = {
        path: projectPath(screenshotPath),
        sha256: capture.sha256,
        byteLength: capture.byteLength,
        chatMessagesVisible: capture.chatMessagesVisible,
        extensionStateVisible: capture.extensionStateVisible,
        domObservation: capture.domObservation,
        domObservationSha256: capture.domObservationSha256,
        meetingIdentityRedacted: false,
        privacy: "private_local_evidence",
      };
    }
    observedCriticalEvents = adapter.observedCriticalEvents?.() || [];
  } catch (error) {
    failure = error;
  } finally {
    if (adapter) cleanup = await adapter.cleanup().catch(() => ({ resourcesReleased: false }));
    if (browserConnection) {
      browserRelease = await browserConnection.release().catch(() => ({ resolved: false }));
    }
    if (sidecar) sidecarCleanup = await sidecar.close().catch(() => ({ timedOut: true }));
  }
  if (failure) {
    throw new LiveMeetActionProofError(
      failure.code || "proof_failed",
      failure.message || "Real-Meet action proof failed safely",
      { publicReport: publicFailure(failure, config, { cleanup, browserRelease, sidecarCleanup }) },
    );
  }
  if (browserRelease?.resolved !== true) {
    fail("browser_release_failed", "Task browser control connection did not release");
  }
  const sourcesAfter = await bindSources(config);
  if (!sameSourceBinding(sources, sourcesAfter)) {
    fail("source_changed", "A proof input changed during the real-Meet run");
  }
  let run = buildEvaluatorRun({
    fixture: sources.fixture,
    routeId: config.routeId,
    taskKind: config.taskKind,
    expectedExtensionMarker: config.expectedExtensionMarker,
    profileRole: browserConnection.profileRole,
    hostObservation: config.hostObservation,
    sourceBinding: sources,
    start,
    sessionState,
    firstAudibleObservation: firstAudible,
    sourcePlaybackCompletedAtMs: inputComplete.observedAtMs,
    stop,
    chatObservation: chat,
    screenshotObservation: screenshot,
    cleanup,
    sidecarCleanup,
    observedCriticalEvents,
  });
  if (config.taskKind === TASK_KINDS.safeLocalTools) {
    run = { ...run, artifact: await inspectSafeLocalArtifact(run) };
  }
  const evaluation =
    config.taskKind === TASK_KINDS.safeLocalTools
      ? evaluateSafeLocalToolsRun(run, sources.fixture)
      : config.taskKind === TASK_KINDS.generalMeetingCompanion
        ? evaluateGeneralMeetingCompanionRun(run, sources.fixture)
        : config.taskKind === TASK_KINDS.meetingSummary
          ? evaluateMeetingSummaryRun(run, sources.fixture)
          : evaluateActionRun(run, sources.fixture);
  const result = redactEvidence(
    {
      ...run,
      evaluation,
      proof: {
        ...run.proof,
        ok: evaluation.acceptance.pass,
        startedAtMs,
        finishedAtMs: now(),
        browserConnection: browserConnection.connectionKind,
        browserRelease,
        sidecar: {
          ownership: sidecar.ownership,
          cleanup: sidecarCleanup,
        },
        inputStability: true,
      },
    },
    [config.meeting.url, config.meeting.code, config.browserEndpoint],
  );
  const serialized = JSON.stringify(result);
  if (
    serialized.includes(config.meeting.url) ||
    serialized.includes(config.meeting.code) ||
    (config.browserEndpoint && serialized.includes(config.browserEndpoint))
  ) {
    fail("redaction_failed", "Meeting or browser identity remained in evidence");
  }
  return result;
}

async function writeEvidenceOnce(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

async function writeScreenshotOnce(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" });
}

export async function runCli(argv, injected = {}) {
  const stdout = injected.stdout || ((value) => process.stdout.write(value));
  const stderr = injected.stderr || ((value) => process.stderr.write(value));
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    stdout(HELP);
    return 0;
  }
  const output = validateOutputPath(parsed.output, parsed["task-kind"]);
  const input = {
    meetingUrl: parsed["meeting-url"],
    routeId: parsed.route,
    taskKind: parsed["task-kind"],
    expectedExtensionMarker: parsed["expected-extension-marker"],
    fixture: parsed.fixture,
    output: parsed.output,
    browserEndpoint: parsed["browser-endpoint"],
    browserProfile: parsed["browser-profile"],
    extensionId: parsed["extension-id"],
    hostObservation: parsed["host-observation"],
  };
  try {
    const evidence = await runLiveMeetActionProof(input, injected.dependencies || {});
    await (injected.writeEvidence || writeEvidenceOnce)(output, evidence);
    const passed =
      evidence.taskKind === TASK_KINDS.safeLocalTools
        ? evidence.evaluation.diagnosticPass === true
        : evidence.evaluation.acceptance.pass === true;
    stdout(
      `${JSON.stringify({
        stage: "evidence_written",
        ok: passed,
        milestoneAcceptance: evidence.evaluation.acceptance.pass,
        path: projectPath(output),
      })}\n`,
    );
    return passed ? 0 : 1;
  } catch (error) {
    const failure =
      error?.detail?.publicReport || publicFailure(error, normalizedConfig(input), null);
    await (injected.writeEvidence || writeEvidenceOnce)(output, failure).catch(() => {});
    stderr(`${JSON.stringify({ stage: "proof_failed_safely", ok: false })}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch {
    process.stderr.write(`${JSON.stringify({ stage: "preflight_failed_safely", ok: false })}\n`);
    process.exitCode = 1;
  }
}
