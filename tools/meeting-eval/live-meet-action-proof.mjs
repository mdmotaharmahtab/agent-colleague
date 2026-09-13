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
  DEFAULT_HOST as SIDECAR_HOST,
  DEFAULT_PATH as SIDECAR_PATH,
  DEFAULT_PORT as SIDECAR_PORT,
  ROUTE_INPUT_SAMPLE_RATES,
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

const requireBrowserRuntime = createRequire(new URL("../browser/package.json", import.meta.url));
const puppeteer = requireBrowserRuntime("puppeteer-core");
export const BROWSER_PUPPETEER_VERSION = requireBrowserRuntime(
  "puppeteer-core/package.json",
).version;

const DEFAULT_FIXTURE_PATH = resolve(
  repoRoot,
  "tools",
  "meeting-eval",
  "fixtures",
  "action-meeting-v1.json",
);
const LOCAL_EVIDENCE_ROOT = resolve(repoRoot, ".local", "evidence");
const OUTPUT_ROOT = resolve(LOCAL_EVIDENCE_ROOT, "UN-007-live-meet-action");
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

export const CAPTURE_LIMIT_MS = 120_000;
export const PROVIDER_LIMIT_MS = 600_000;
export const OVERALL_LIMIT_MS = 600_000;
export const SOURCE_TAIL_MS = 2_000;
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

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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
  values.fixture ||= projectPath(DEFAULT_FIXTURE_PATH);
  return values;
}

export const HELP = `UsefulNote automated real-Meet listening-to-action proof

  node tools/meeting-eval/live-meet-action-proof.mjs \\
    --meeting-url https://meet.google.com/abc-defg-hij \\
    --route openai-live-delegated \\
    --expected-extension-marker sha256:<64 hex> \\
    --host-observation ${HOST_OBSERVATION} \\
    --browser-endpoint ws://127.0.0.1:<port>/devtools/browser/<id> \\
    --output .local/evidence/UN-007-live-meet-action/<run>.json

Exactly one route and one run are executed. The runner never retries or falls
back to another provider. Capture is capped at 120 seconds and provider/runtime
work at 600 seconds. It opens and closes only its own listener, speaker, and
extension-control tabs in the already authorized browser.
`;

function validateOutputPath(input) {
  const output = resolve(repoRoot, input);
  if (!isInside(OUTPUT_ROOT, output) || output === OUTPUT_ROOT || !output.endsWith(".json")) {
    fail(
      "invalid_output_path",
      "Output must be a JSON file below .local/evidence/UN-007-live-meet-action",
    );
  }
  return output;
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

export function validateSourceBinding({ fixture, wavBytes, wavRecord }) {
  const validated = validateFixture(fixture);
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
  const sourcePath = resolve(repoRoot, fixture?.sourceAudio?.path || "");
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

  async function prepare({ wavBytes, wavSha256 }) {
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
    const chunkBytes = 48 * 1024;
    let sequence = 1;
    for (let offset = 0; offset < wavBytes.length; offset += chunkBytes) {
      const pcmBase64 = wavBytes.subarray(offset, offset + chunkBytes).toString("base64");
      const result = await speaker.evaluate(
        ({ globalName, runId, chunkSequence, chunk }) =>
          window[globalName]?.appendChunk(runId, chunkSequence, chunk),
        {
          globalName: BRIDGE_GLOBAL,
          runId: speakerBridgeRunId,
          chunkSequence: sequence,
          chunk: pcmBase64,
        },
      );
      if (!result?.ok || result.sequence !== sequence) {
        fail("speaker_audio_load_failed", "Speaker bridge rejected a source WAV chunk");
      }
      sequence += 1;
    }
    const loaded = await speaker.evaluate(
      ({ globalName, runId, finalSequence }) =>
        window[globalName]?.finishLoad(runId, finalSequence),
      { globalName: BRIDGE_GLOBAL, runId: speakerBridgeRunId, finalSequence: sequence - 1 },
    );
    if (!loaded?.ok || loaded.state !== "ready") {
      fail("speaker_audio_load_failed", "Speaker bridge did not bind the source WAV");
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

  async function clickVisibleStart(routeId) {
    await listener.waitForSelector("#usefulnote-stt-toggle:not([disabled])", {
      visible: true,
      timeout: deadlineTimeout(now, deadlineAt, 15_000, "visible action Start"),
    });
    await listener.select("#usefulnote-engine", routeId);
    await listener.$eval("#usefulnote-engine", (element) => {
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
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
      state,
    };
  }

  async function startSpeaker() {
    const result = await speaker.evaluate(
      ({ globalName, runId }) => window[globalName]?.start(runId),
      { globalName: BRIDGE_GLOBAL, runId: speakerBridgeRunId },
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
        deadlineAt: Math.min(deadlineAt, clickedAtMs + 45_000),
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
    });
  }
  for (const entry of commits) {
    const event = entry.event;
    if (!event.mutationApplied || !Number.isFinite(event.committedAtMs)) continue;
    const item = snapshot.action?.items?.find(
      (candidate) => candidate.request_id === snapshot.action?.attempts?.[0]?.arguments?.request_id,
    );
    timeline.push({
      type: "state_committed",
      atMs: event.committedAtMs,
      callId: event.relatedCallId || null,
      requestId: item?.request_id || null,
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
    const text = normalizeChatText(entry.text);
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

export function buildEvaluatorRun({
  fixture,
  routeId,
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
  if (snapshot.routeId !== routeId || snapshot.fixtureId !== fixture.fixtureId) {
    fail("completion_route_mismatch", "Sidecar completion route or fixture does not match");
  }
  if (
    completionEnvelope?.type !== "complete" ||
    completionEnvelope.runId !== snapshot.runId ||
    completionEnvelope.sessionId !== snapshot.sessionId ||
    start?.runId !== snapshot.runId ||
    start?.sessionId !== snapshot.sessionId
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
    ready.inputSampleRate !== route.inputSampleRate ||
    ready.model !== route.model ||
    (route.backendModel
      ? ready.backendModel !== route.backendModel
      : ready.backendModel !== undefined)
  ) {
    fail("provider_model_binding_failed", "Sidecar readiness did not bind the exact route model");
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
    fixtureId: fixture.fixtureId,
    sourceAudioStartedAtMs: transformed.source.atMs,
    timeline: transformed.timeline,
    actionState: clone(snapshot.action),
    communications,
    completion: {
      inputComplete: snapshot.input?.audioFinished === true,
      inputCompletedAtMs,
      stopRequested: stop.clicked === true,
      stopped: sessionState.status === "stopped" && sessionState.running === false,
      stoppedAtMs: providerStoppedAtMs,
      providerClosed: providerDrain.drained === true && providerDrain.timedOut !== true,
      communicationsDrained:
        communicationsDrain.drained === true && communicationsDrain.timedOut !== true,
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
        realisticConversation: true,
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
        chatVisibility: {
          expectedCount: communications.length,
          visibleCount: communications.filter((entry) => entry.visible).length,
          independentlyObservedInMeetDom: true,
        },
        cleanup: clone(cleanup),
        timingBounds,
      },
    },
    proof: {
      schemaVersion: 1,
      taskId: "UN-007",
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
      proofKind: "un007_real_meet_action",
      ok: false,
      routeId: config?.routeId || null,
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
  const expectedExtensionMarker = normalizedSourceMarker(
    input.expectedExtensionMarker || input["expected-extension-marker"],
  );
  return {
    meeting,
    routeId,
    expectedExtensionMarker,
    fixture: input.fixture || projectPath(DEFAULT_FIXTURE_PATH),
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
      config,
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
    start = await adapter.clickVisibleStart(config.routeId);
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
    const sidecarSnapshot =
      sessionState?.action?.completion?.snapshot || sessionState?.action?.snapshot;
    const expectedTexts = (sidecarSnapshot?.communications || []).map((entry) => entry.text);
    chat = await adapter.observeChat(expectedTexts);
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
  const run = buildEvaluatorRun({
    fixture: sources.fixture,
    routeId: config.routeId,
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
    cleanup,
    sidecarCleanup,
    observedCriticalEvents,
  });
  const evaluation = evaluateActionRun(run, sources.fixture);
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

export async function runCli(argv, injected = {}) {
  const stdout = injected.stdout || ((value) => process.stdout.write(value));
  const stderr = injected.stderr || ((value) => process.stderr.write(value));
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    stdout(HELP);
    return 0;
  }
  const output = validateOutputPath(parsed.output);
  const input = {
    meetingUrl: parsed["meeting-url"],
    routeId: parsed.route,
    expectedExtensionMarker: parsed["expected-extension-marker"],
    fixture: parsed.fixture,
    browserEndpoint: parsed["browser-endpoint"],
    browserProfile: parsed["browser-profile"],
    extensionId: parsed["extension-id"],
    hostObservation: parsed["host-observation"],
  };
  try {
    const evidence = await runLiveMeetActionProof(input, injected.dependencies || {});
    await (injected.writeEvidence || writeEvidenceOnce)(output, evidence);
    stdout(
      `${JSON.stringify({ stage: "evidence_written", ok: evidence.evaluation.acceptance.pass, path: projectPath(output) })}\n`,
    );
    return evidence.evaluation.acceptance.pass ? 0 : 1;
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
