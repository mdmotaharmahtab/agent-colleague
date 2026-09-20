// UN-281 one-action frictionless Meet demo run.
//
// One command starts everything: it makes sure the action sidecar and the
// extension reload broker are listening, makes sure the extension on disk is
// marker-consistent, queues a single demo command on the broker, and then
// prints each phase the extension reports in plain language until the run is
// done. The extension does the actual Meet work (create/open the meeting, seat
// two tabs, join, configure, start John, play the fixture, stop, collect
// evidence, leave); this script is the trigger and the reporter.
//
// Usage:
//   node tools/meeting-eval/demo-run.mjs [--meeting abc-defg-hij]
//     [--fixture un276-natural-spending-v1] [--task-kind safe_local_tools]
//     [--engine openai-live-delegated] [--timeout-ms 900000]

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";

const { fetch } = globalThis;

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const BROKER_HOST = "127.0.0.1";
export const BROKER_PORT = 43128;
export const SIDECAR_PORT = 43127;

export const DEFAULT_FIXTURE_ID = "un276-natural-spending-v1";
export const DEFAULT_TASK_KIND = "safe_local_tools";
export const DEFAULT_ENGINE_SETTING = "openai-live-delegated";
export const DEFAULT_TIMEOUT_MS = 900_000;
export const DEFAULT_PLAYBACK_GRACE_MS = 20_000;
export const DEFAULT_STOP_TIMEOUT_MS = 300_000;

export const POLL_INTERVAL_MS = 3_000;
export const SERVICE_READY_TIMEOUT_MS = 30_000;
export const MARKER_SETTLE_TIMEOUT_MS = 60_000;

const BOUNDED_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const PROJECT_NODE_RELATIVE = ".tools/node-v22.23.2-win-x64/node.exe";

const USAGE = [
  "Usage: node tools/meeting-eval/demo-run.mjs [options]",
  "  --meeting <abc-defg-hij>  reuse an existing meeting (default: create a new one)",
  `  --fixture <id>            conversation fixture (default: ${DEFAULT_FIXTURE_ID})`,
  `  --task-kind <id>          task kind (default: ${DEFAULT_TASK_KIND})`,
  `  --engine <id>             engine setting (default: ${DEFAULT_ENGINE_SETTING})`,
  `  --timeout-ms <n>          overall run timeout (default: ${DEFAULT_TIMEOUT_MS})`,
].join("\n");

// --------------------------------------------------------------------------
// Pure helpers (unit tested without network or child processes)
// --------------------------------------------------------------------------

export function utcStamp(date = new Date()) {
  return `${date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")}`;
}

export function parseDemoRunArgs(argv = []) {
  const options = {
    meetingCode: null,
    fixtureId: DEFAULT_FIXTURE_ID,
    taskKind: DEFAULT_TASK_KIND,
    engineSetting: DEFAULT_ENGINE_SETTING,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };
  const flags = {
    "--meeting": "meetingCode",
    "--fixture": "fixtureId",
    "--task-kind": "taskKind",
    "--engine": "engineSetting",
    "--timeout-ms": "timeoutMs",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    const separator = token.indexOf("=");
    const name = separator === -1 ? token : token.slice(0, separator);
    const key = flags[name];
    if (!key) throw new Error(`Unknown option: ${token}\n${USAGE}`);
    const value = separator === -1 ? argv[++index] : token.slice(separator + 1);
    if (value === undefined) throw new Error(`Missing value for ${name}\n${USAGE}`);
    options[key] = value;
  }
  if (options.help) return options;

  if (typeof options.meetingCode === "string") {
    if (!MEETING_CODE_RE.test(options.meetingCode)) {
      throw new Error(`--meeting must look like abc-defg-hij, got: ${options.meetingCode}`);
    }
  }
  for (const [key, name] of [
    ["fixtureId", "--fixture"],
    ["taskKind", "--task-kind"],
    ["engineSetting", "--engine"],
  ]) {
    if (!BOUNDED_ID_RE.test(String(options[key]))) {
      throw new Error(`${name} must match [A-Za-z0-9_.-]{1,64}, got: ${options[key]}`);
    }
  }
  const timeoutMs = Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 3_600_000) {
    throw new Error(`--timeout-ms must be between 60000 and 3600000, got: ${options.timeoutMs}`);
  }
  options.timeoutMs = Math.round(timeoutMs);
  return options;
}

export function demoRunUsage() {
  return USAGE;
}

function seconds(value) {
  return Math.max(0, Math.round(Number(value) / 1000));
}

// One owner-readable line per phase. Returns null for a phase we do not narrate.
export function phaseLine(report, command = null) {
  if (!report || typeof report.phase !== "string") return null;
  const detail = report.detail && typeof report.detail === "object" ? report.detail : {};
  switch (report.phase) {
    case "claimed":
      return "The plugin picked up the request.";
    case "meeting_created": {
      // The extension reports detail.created: true for a fresh meeting,
      // false when it reused the code the run was given.
      const code = detail.meetingCode || (command && command.meetingCode) || "unknown";
      return detail.created === false
        ? `Using existing meeting ${code}`
        : `Meeting created: ${code}`;
    }
    case "tabs_ready":
      return "Both tabs are open on the meeting.";
    case "prepared":
      return "Both tabs prepared (one listens, one speaks).";
    case "joined":
      return "Both tabs joined.";
    case "listener_reseat":
      return "The listening tab fell out of the call; joining it again.";
    case "started":
      return "John started.";
    case "playing":
      return typeof detail.durationMs === "number"
        ? `Conversation playing (${seconds(detail.durationMs)} s)`
        : "Conversation playing.";
    case "playback_complete":
      return "Conversation finished.";
    case "stopped":
      return "Stopped, finishing…";
    case "complete":
      return "Done.";
    case "failed":
      return `Failed: ${detail.reason || detail.message || "no reason reported"}`;
    default:
      return null;
  }
}

// Any absolute location that could name the host: a UNC share, any drive
// letter, or a POSIX user/home path. Repo-relative text never matches these.
const ABSOLUTE_PATH_PATTERNS = Object.freeze([
  /\\\\[^\s"'<>|]+/g,
  /[A-Za-z]:[\\/][^\s"'<>|]*/g,
  /(?<![\w.])[\\/](?:[Uu]sers|home|root)[\\/][^\s"'<>|]*/g,
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Records must stay repo-relative: strip the project root, then redact any
// remaining absolute user path rather than leaking a host username.
export function toRepoRelativeText(value, projectRoot = PROJECT_ROOT) {
  if (typeof value !== "string") return value;
  let out = value;
  const variants = new Set([projectRoot, projectRoot.split("\\").join("/")]);
  for (const variant of variants) {
    if (!variant) continue;
    out = out.replace(new RegExp(`${escapeRegExp(variant)}[\\\\/]?`, "gi"), "");
  }
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    out = out.replace(pattern, "<absolute-path-redacted>");
  }
  return out;
}

export const MAX_CONSECUTIVE_POLL_FAILURES = 10;

// A single unreachable poll is normal (the broker restarts, the laptop sleeps).
// Only a run of them ends the run, and it ends with a reason, never a crash.
export function pollGiveUpReason(consecutiveFailures, max = MAX_CONSECUTIVE_POLL_FAILURES) {
  return consecutiveFailures >= max ? "broker_unreachable" : null;
}

// The claimed report carries the source marker the plugin actually loaded.
// If it differs from the marker on disk, the run would prove stale bytes.
export function staleMarkerReason(claimedDetail, expectedMarker) {
  const reported = claimedDetail && claimedDetail.sourceMarker;
  if (typeof expectedMarker !== "string" || typeof reported !== "string") return null;
  return reported === expectedMarker ? null : "plugin_stale";
}

export function scrubRecord(value, projectRoot = PROJECT_ROOT) {
  if (typeof value === "string") return toRepoRelativeText(value, projectRoot);
  if (Array.isArray(value)) return value.map((entry) => scrubRecord(entry, projectRoot));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = scrubRecord(entry, projectRoot);
    return out;
  }
  return value;
}

export function shapeDemoRunRecord({
  options,
  command = null,
  reports = [],
  final = null,
  outcome,
  reason = null,
  startedAt,
  finishedAt,
  projectRoot = PROJECT_ROOT,
}) {
  const evidence = final && final.evidence ? final.evidence : null;
  const record = {
    schemaVersion: 1,
    taskId: "UN-281",
    kind: "demo_run",
    outcome,
    reason,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) || 0,
    requested: {
      meetingCode: options?.meetingCode ?? null,
      fixtureId: options?.fixtureId ?? null,
      taskKind: options?.taskKind ?? null,
      engineSetting: options?.engineSetting ?? null,
      timeoutMs: options?.timeoutMs ?? null,
    },
    command,
    reports,
    final,
    evidence,
  };
  record.summary = summaryLines(record);
  return scrubRecord(record, projectRoot);
}

function meetingCodeOf(record) {
  const fromEvidence = record?.evidence?.meetingCode;
  if (typeof fromEvidence === "string" && fromEvidence) return fromEvidence;
  const created = (record?.reports || []).find((entry) => entry.phase === "meeting_created");
  if (typeof created?.detail?.meetingCode === "string") return created.detail.meetingCode;
  const fromCommand = record?.command?.meetingCode;
  return typeof fromCommand === "string" && fromCommand ? fromCommand : null;
}

export function summaryLines(record) {
  const lines = [];
  const meetingCode = meetingCodeOf(record);
  lines.push(`Meeting: ${meetingCode || "unknown"}`);
  const evidence = record?.evidence || null;
  const messages = Array.isArray(evidence?.chatMessages) ? evidence.chatMessages : null;
  if (messages) {
    const delivered = messages.filter(
      (message) => message?.delivered === true || message?.status === "delivered",
    ).length;
    lines.push(`Chat lines delivered: ${delivered} of ${messages.length}`);
  } else {
    lines.push("Chat lines delivered: not reported");
  }
  const workbook = evidence?.workbook;
  if (workbook && typeof workbook.path === "string") {
    lines.push(
      workbook.sha256
        ? `Workbook: ${workbook.path} (sha256 ${workbook.sha256})`
        : `Workbook: ${workbook.path}`,
    );
  }
  if (typeof evidence?.sidecarRecord === "string") {
    lines.push(`Sidecar record: ${evidence.sidecarRecord}`);
  }
  if (record?.outcome !== "complete" && record?.reason) lines.push(`Reason: ${record.reason}`);
  return lines;
}

export function demoRunRecordPath(stamp, projectRoot = PROJECT_ROOT) {
  return path.join(projectRoot, ".local", "runs", `demo-run-${stamp}.json`);
}

// --------------------------------------------------------------------------
// Runtime
// --------------------------------------------------------------------------

function log(line) {
  process.stdout.write(`${line}\n`);
}

function projectNode() {
  const candidate = path.join(PROJECT_ROOT, PROJECT_NODE_RELATIVE);
  return existsSync(candidate) ? candidate : process.execPath;
}

export function isPortOpen(port, host = BROKER_HOST, timeoutMs = 1_000) {
  return new Promise((resolveOpen) => {
    const socket = net.connect({ port, host });
    const finish = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveOpen(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForPort(port, label, timeoutMs = SERVICE_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortOpen(port)) return true;
    await delay(500);
  }
  throw new Error(`${label} did not start listening on 127.0.0.1:${port} within ${timeoutMs} ms`);
}

function spawnDetached(name, args, env) {
  const logsDirectory = path.join(PROJECT_ROOT, ".local", "runtime", "logs");
  mkdirSync(logsDirectory, { recursive: true });
  const stamp = utcStamp();
  const stdoutPath = path.join(logsDirectory, `${name}-${stamp}.stdout.log`);
  const stderrPath = path.join(logsDirectory, `${name}-${stamp}.stderr.log`);
  const child = spawn(projectNode(), args, {
    cwd: PROJECT_ROOT,
    detached: true,
    env: { ...process.env, ...env },
    stdio: ["ignore", openSync(stdoutPath, "a"), openSync(stderrPath, "a")],
    windowsHide: true,
  });
  child.unref();
  return { pid: child.pid, stdoutPath: path.relative(PROJECT_ROOT, stdoutPath) };
}

// When a service is already up we did not start it, so say how fresh its log
// is: a very old log usually means a process left over from an earlier run.
function newestLogNote(prefix) {
  const logsDirectory = path.join(PROJECT_ROOT, ".local", "runtime", "logs");
  try {
    const newest = readdirSync(logsDirectory)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".stdout.log"))
      .map((name) => ({ name, mtimeMs: statSync(path.join(logsDirectory, name)).mtimeMs }))
      .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
    if (!newest) return "";
    const minutes = Math.round((Date.now() - newest.mtimeMs) / 60_000);
    return ` Its log ${newest.name} was last written ${minutes} min ago.`;
  } catch {
    return "";
  }
}

async function ensureService({ name, port, label, args, env, logPrefix }) {
  if (await isPortOpen(port)) {
    log(`${label} already running on port ${port}.${newestLogNote(logPrefix || name)}`);
    return { started: false };
  }
  const started = spawnDetached(name, args, env);
  log(`Started ${label} (pid ${started.pid}); log: ${started.stdoutPath}`);
  await waitForPort(port, label);
  return { started: true, ...started };
}

async function runNode(args) {
  return new Promise((resolveRun) => {
    const child = spawn(projectNode(), args, { cwd: PROJECT_ROOT, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

// A broker started before the demo channel existed answers 404 here. Say so
// plainly instead of failing later with an unexplained error.
export function brokerDemoChannelReady(status) {
  return status === 200 || status === 204;
}

async function brokerJson(pathname, init) {
  const response = await fetch(`http://${BROKER_HOST}:${BROKER_PORT}${pathname}`, init);
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: response.status, payload };
}

async function inspectMarker(mode) {
  const result = await runNode(["scripts/extension-reload-marker.mjs", mode]);
  try {
    return { ...JSON.parse(result.stdout), exitCode: result.code, stderr: result.stderr };
  } catch {
    return { matches: false, marker: null, exitCode: result.code, stderr: result.stderr };
  }
}

// Returns the source marker the plugin is expected to be running, so the
// claimed report can be checked against it instead of trusting a fixed sleep.
async function ensureExtensionMarker() {
  const inspection = await inspectMarker("--check");
  if (inspection.matches === true) {
    log("Plugin files are up to date.");
    return typeof inspection.marker === "string" ? inspection.marker : null;
  }
  log("Plugin files changed; refreshing their version stamp.");
  const written = await inspectMarker("--write");
  if (written.exitCode !== 0 || written.matches !== true) {
    throw new Error(`Could not refresh the plugin version stamp: ${String(written.stderr).trim()}`);
  }
  log("The plugin will reload itself when it is idle; the run waits for it.");
  const deadline = Date.now() + MARKER_SETTLE_TIMEOUT_MS;
  let targetMarker = null;
  while (Date.now() < deadline) {
    const target = await brokerJson("/v1/extension-reload-target");
    if (target.status === 200 && typeof target.payload?.targetSourceMarker === "string") {
      targetMarker = target.payload.targetSourceMarker;
      break;
    }
    await delay(2_000);
  }
  return targetMarker ?? (typeof written.marker === "string" ? written.marker : null);
}

function writeRecord(record) {
  const stamp = utcStamp();
  const target = demoRunRecordPath(stamp);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return path.relative(PROJECT_ROOT, target).split(path.sep).join("/");
}

function finish({ options, command, reports, final, outcome, reason, startedAt }) {
  const record = shapeDemoRunRecord({
    options,
    command,
    reports,
    final,
    outcome,
    reason,
    startedAt,
    finishedAt: new Date().toISOString(),
  });
  const recordPath = writeRecord(record);
  log("");
  for (const line of record.summary) log(line);
  log(`Record: ${recordPath}`);
  return outcome === "complete" ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseDemoRunArgs(argv);
  if (options.help) {
    log(USAGE);
    return 0;
  }
  const startedAt = new Date().toISOString();

  await ensureService({
    name: "sidecar-un281",
    port: SIDECAR_PORT,
    label: "action sidecar",
    args: ["tools/action-eval/sidecar/cli.mjs"],
    logPrefix: "sidecar",
    env: { USEFULNOTE_SYNTHETIC_DIAGNOSTICS: "1" },
  });
  await ensureService({
    name: "reload-broker-un281",
    port: BROKER_PORT,
    label: "reload broker",
    args: ["tools/browser/extension-reload-broker.mjs"],
    env: {},
  });
  const probe = await brokerJson("/v1/demo-command");
  if (!brokerDemoChannelReady(probe.status)) {
    throw new Error(
      "The reload broker on port 43128 is an older build without the demo channel. " +
        "Stop that process and run this script again so it starts the current one.",
    );
  }
  const expectedMarker = await ensureExtensionMarker();

  const submitted = await brokerJson("/v1/demo-command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskKind: options.taskKind,
      fixtureId: options.fixtureId,
      engineSetting: options.engineSetting,
      meetingCode: options.meetingCode,
      playbackGraceMs: DEFAULT_PLAYBACK_GRACE_MS,
      stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
    }),
  });
  if (submitted.status !== 201 || typeof submitted.payload?.commandId !== "string") {
    const reason = submitted.payload?.error || `broker responded ${submitted.status}`;
    log(`Could not queue the demo: ${reason}`);
    return finish({
      options,
      command: null,
      reports: [],
      final: null,
      outcome: "failed",
      reason,
      startedAt,
    });
  }
  const commandId = submitted.payload.commandId;
  log(
    options.meetingCode
      ? `Asked the plugin to run the demo in meeting ${options.meetingCode}.`
      : "Asked the plugin to create a meeting and run the demo.",
  );

  const deadline = Date.now() + options.timeoutMs;
  let seen = 0;
  let command = null;
  let reports = [];
  let consecutiveFailures = 0;
  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    let status;
    try {
      status = await brokerJson(`/v1/demo-status/${encodeURIComponent(commandId)}`);
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      const giveUp = pollGiveUpReason(consecutiveFailures);
      if (!giveUp) continue;
      log(
        `Lost contact with the broker (${consecutiveFailures} tries): ${error?.message || error}`,
      );
      return finish({
        options,
        command,
        reports,
        final: null,
        outcome: "failed",
        reason: giveUp,
        startedAt,
      });
    }
    if (status.status !== 200 || !status.payload?.command) continue;
    command = status.payload.command;
    reports = Array.isArray(status.payload.reports) ? status.payload.reports : [];
    for (const report of reports.slice(seen)) {
      const line = phaseLine(report, command);
      if (line) log(line);
      if (report.phase === "claimed") {
        const stale = staleMarkerReason(report.detail, expectedMarker);
        if (stale) {
          log(
            "The plugin is still running older files; stopping before it proves the wrong build.",
          );
          return finish({
            options,
            command,
            reports,
            final: null,
            outcome: "failed",
            reason: stale,
            startedAt,
          });
        }
      }
    }
    seen = reports.length;
    const final = status.payload.final;
    if (final) {
      const outcome = final.phase === "complete" ? "complete" : "failed";
      const reason =
        outcome === "complete"
          ? null
          : final.detail?.reason || final.detail?.message || "no reason reported";
      return finish({ options, command, reports, final, outcome, reason, startedAt });
    }
  }
  log(`The demo did not finish within ${seconds(options.timeoutMs)} s.`);
  return finish({
    options,
    command,
    reports,
    final: null,
    outcome: "timeout",
    reason: "run_timeout",
    startedAt,
  });
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
