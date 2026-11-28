import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import process from "node:process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXTENSION_RELOAD_BROKER_HOST = "127.0.0.1";
export const EXTENSION_RELOAD_BROKER_PORT = 43128;
export const EXTENSION_RELOAD_BROKER_PATH = "/v1/extension-reload-target";
export const APPROVED_ACTION_FIXTURE_PATH = "/v1/approved-action-fixture.wav";
export const APPROVED_ACTION_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-natural-named-fixture-v1/sprint-meeting-natural-named.wav";
export const APPROVED_ACTION_FIXTURE_SHA256 =
  "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
export const APPROVED_SUMMARY_FIXTURE_PATH = "/v1/approved-summary-fixture.wav";
export const APPROVED_SUMMARY_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-natural-summary-fixture-v1/sprint-meeting-natural-summary.wav";
export const APPROVED_SUMMARY_FIXTURE_SHA256 =
  "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8";
export const APPROVED_UN276_SPENDING_FIXTURE_PATH = "/v1/approved-un276-spending-fixture.wav";
export const APPROVED_UN276_SPENDING_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav";
export const APPROVED_UN276_SPENDING_FIXTURE_SHA256 =
  "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0";
// The budget meeting every proven demo run used, and the one recording that
// ships with the repository. Its plan is fixtures/un276-natural-spending-v1.json.
// The extension pins the same SHA-256 in fixture-contracts.js; a regenerated
// recording needs both pins updated.
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH =
  "/v1/approved-un276-natural-spending-fixture.wav";
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH =
  "tools/meeting-eval/fixtures/audio/un276-natural-spending-v1.wav";
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256 =
  "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2";
export const APPROVED_GENERAL_MEETING_FIXTURE_PATH = "/v1/approved-general-meeting-fixture.wav";
export const APPROVED_GENERAL_MEETING_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/dialogue.wav";
export const APPROVED_GENERAL_MEETING_FIXTURE_SHA256 =
  "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20";
export const APPROVED_ACTIVATION_FIXTURES = Object.freeze({
  "/v1/approved-activation-named-resolved-fixture.wav": Object.freeze({
    fixtureId: "activation-named-resolved-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/named-resolved.wav",
    expectedSha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
  }),
  "/v1/approved-activation-ambient-committed-fixture.wav": Object.freeze({
    fixtureId: "activation-ambient-committed-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/ambient-committed.wav",
    expectedSha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
  }),
  "/v1/approved-activation-named-unresolved-fixture.wav": Object.freeze({
    fixtureId: "activation-named-unresolved-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/named-unresolved.wav",
    expectedSha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
  }),
  "/v1/approved-activation-non-action-fixture.wav": Object.freeze({
    fixtureId: "activation-non-action-bundle-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/non-action-bundle.wav",
    expectedSha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
  }),
});
// Each named approved fixture keeps its own fixed path, its own default source
// path and SHA-256 pin, and its own option overrides for tests.
const NAMED_APPROVED_FIXTURES = Object.freeze({
  [APPROVED_ACTION_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedFixtureRelativePath",
    sha256Option: "approvedFixtureSha256",
    relativePath: APPROVED_ACTION_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_ACTION_FIXTURE_SHA256,
  }),
  [APPROVED_SUMMARY_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedSummaryFixtureRelativePath",
    sha256Option: "approvedSummaryFixtureSha256",
    relativePath: APPROVED_SUMMARY_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_SUMMARY_FIXTURE_SHA256,
  }),
  [APPROVED_UN276_SPENDING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedUn276SpendingFixtureRelativePath",
    sha256Option: "approvedUn276SpendingFixtureSha256",
    relativePath: APPROVED_UN276_SPENDING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_UN276_SPENDING_FIXTURE_SHA256,
  }),
  [APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedUn276NaturalSpendingFixtureRelativePath",
    sha256Option: "approvedUn276NaturalSpendingFixtureSha256",
    relativePath: APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256,
  }),
  [APPROVED_GENERAL_MEETING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedGeneralMeetingFixtureRelativePath",
    sha256Option: "approvedGeneralMeetingFixtureSha256",
    relativePath: APPROVED_GENERAL_MEETING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_GENERAL_MEETING_FIXTURE_SHA256,
  }),
});
const MAX_FIXTURE_BYTES = 24 * 1024 * 1024;

// ---------------------------------------------------------------------------
// One-action demo command channel.
//
// The runner script queues exactly one demo command; the extension polls for
// it, claims it, and reports each phase back. Everything is in memory and
// bounded: the broker is long-lived but must never accumulate unbounded state.
// ---------------------------------------------------------------------------

export const DEMO_COMMAND_PATH = "/v1/demo-command";
export const DEMO_REPORT_PATH = "/v1/demo-report";
export const DEMO_STATUS_PATH_PREFIX = "/v1/demo-status/";
export const DEMO_CURRENT_PATH = "/v1/demo-current";
export const DEMO_COMMAND_TYPE = "run_demo";

export const DEMO_PHASES = Object.freeze([
  "claimed",
  "meeting_created",
  "tabs_ready",
  "joined",
  "prepared",
  "listener_reseat",
  "started",
  "playing",
  "playback_complete",
  "stopped",
  "complete",
  "failed",
]);
export const DEMO_FINAL_PHASES = Object.freeze(["complete", "failed"]);

// An unclaimed command is abandoned if the extension never polls for it.
export const DEMO_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
// A claimed command that stops reporting must not wedge the single-command slot.
export const DEMO_REPORT_SILENCE_TIMEOUT_MS = 30 * 60 * 1000;

export const MAX_DEMO_BODY_BYTES = 192 * 1024;
export const MAX_DEMO_DETAIL_BYTES = 8 * 1024;
export const MAX_DEMO_EVIDENCE_BYTES = 64 * 1024;
export const MAX_DEMO_REPORTS = 128;
export const MAX_DEMO_COMMANDS_RETAINED = 16;

const DEMO_BOUNDED_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DEMO_MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const DEMO_NUMBER_BOUNDS = Object.freeze({
  playbackGraceMs: { min: 0, max: 600_000, fallback: 20_000 },
  stopTimeoutMs: { min: 1_000, max: 1_800_000, fallback: 300_000 },
});
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

class DemoRequestError extends Error {
  constructor(statusCode, error) {
    super(error);
    this.statusCode = statusCode;
    this.error = error;
  }
}

function plainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedObjectOrNull(value, maxBytes, error) {
  if (value === undefined || value === null) return null;
  if (!plainObject(value)) throw new DemoRequestError(400, error);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new DemoRequestError(400, error);
  }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized) > maxBytes) {
    throw new DemoRequestError(400, error);
  }
  return JSON.parse(serialized);
}

function boundedNumber(value, key) {
  const bounds = DEMO_NUMBER_BOUNDS[key];
  if (value === undefined || value === null) return bounds.fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new DemoRequestError(400, `invalid_${key}`);
  }
  const rounded = Math.round(value);
  if (rounded < bounds.min || rounded > bounds.max) {
    throw new DemoRequestError(400, `invalid_${key}`);
  }
  return rounded;
}

function boundedId(value, key) {
  if (typeof value !== "string" || !DEMO_BOUNDED_ID_RE.test(value)) {
    throw new DemoRequestError(400, `invalid_${key}`);
  }
  return value;
}

function isoTimestamp(value, key) {
  if (typeof value !== "string" || value.length > 32 || Number.isNaN(Date.parse(value))) {
    throw new DemoRequestError(400, `invalid_${key}`);
  }
  return value;
}

// A command may be addressed to one teammate seat (its own plugin install)
// instead of the user's own window. Seats are named by a short slug.
export const SEAT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SEAT_SESSION_COMMAND_TYPE = "run_seat_session";
const DEMO_COMMAND_TYPES = Object.freeze(["run_demo", SEAT_SESSION_COMMAND_TYPE]);

export function publicDemoCommand(command) {
  return {
    commandId: command.commandId,
    type: command.type || DEMO_COMMAND_TYPE,
    seat: command.seat ?? null,
    requestedAt: command.requestedAt,
    taskKind: command.taskKind,
    fixtureId: command.fixtureId,
    engineSetting: command.engineSetting,
    meetingCode: command.meetingCode,
    playbackGraceMs: command.playbackGraceMs,
    stopTimeoutMs: command.stopTimeoutMs,
    claimedAt: command.claimedAt,
    finalPhase: command.finalPhase,
  };
}

export function createDemoCommandStore(options = {}) {
  const now = options.now || (() => Date.now());
  const newCommandId = options.newCommandId || (() => randomUUID());
  const claimTimeoutMs = options.claimTimeoutMs ?? DEMO_CLAIM_TIMEOUT_MS;
  const silenceTimeoutMs = options.reportSilenceTimeoutMs ?? DEMO_REPORT_SILENCE_TIMEOUT_MS;
  /** @type {Array<object>} newest last, bounded by MAX_DEMO_COMMANDS_RETAINED */
  const commands = [];

  function finalize(command, phase, reason, at) {
    command.finalPhase = phase;
    command.reports.push({
      phase,
      at: new Date(at).toISOString(),
      detail: { reason },
      recordedAt: new Date(at).toISOString(),
      source: "broker",
    });
    command.lastActivityAt = at;
  }

  function sweep() {
    const at = now();
    for (const command of commands) {
      if (command.finalPhase) continue;
      if (!command.claimedAt && at - command.requestedAtMs >= claimTimeoutMs) {
        finalize(command, "failed", "not_claimed", at);
      } else if (command.claimedAt && at - command.lastActivityAt >= silenceTimeoutMs) {
        finalize(command, "failed", "abandoned", at);
      }
    }
  }

  // One slot per addressee: the user's window (seat null) and each teammate
  // seat may each have one command in flight.
  function active(seat = null) {
    return (
      commands.find((command) => !command.finalPhase && (command.seat ?? null) === seat) || null
    );
  }

  function parseSeat(value) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || !SEAT_SLUG_RE.test(value)) {
      throw new DemoRequestError(400, "invalid_seat");
    }
    return value;
  }

  return {
    submit(body) {
      sweep();
      if (!plainObject(body)) throw new DemoRequestError(400, "invalid_body");
      const seat = parseSeat(body.seat);
      const type = body.type === undefined || body.type === null ? DEMO_COMMAND_TYPE : body.type;
      if (!DEMO_COMMAND_TYPES.includes(type)) throw new DemoRequestError(400, "invalid_type");
      if (type === SEAT_SESSION_COMMAND_TYPE && !seat) {
        throw new DemoRequestError(400, "invalid_seat");
      }
      const current = active(seat);
      if (current) {
        // A teammate seat that joins again has a fresh window; whatever its
        // earlier window claimed can no longer finish, so the new session
        // replaces it. The user's slot stays strict.
        if (seat && body.supersede === true) finalize(current, "failed", "superseded", now());
        else throw new DemoRequestError(409, "demo_command_active");
      }
      const meetingCode = body.meetingCode;
      if (
        meetingCode !== null &&
        meetingCode !== undefined &&
        (typeof meetingCode !== "string" || !DEMO_MEETING_CODE_RE.test(meetingCode))
      ) {
        throw new DemoRequestError(400, "invalid_meetingCode");
      }
      const at = now();
      const command = {
        commandId: newCommandId(),
        type,
        seat,
        requestedAt: new Date(at).toISOString(),
        requestedAtMs: at,
        taskKind: boundedId(body.taskKind, "taskKind"),
        // A seat session listens to a live meeting; there is no fixture to play.
        fixtureId:
          type === SEAT_SESSION_COMMAND_TYPE &&
          (body.fixtureId === undefined || body.fixtureId === null)
            ? null
            : boundedId(body.fixtureId, "fixtureId"),
        engineSetting: boundedId(body.engineSetting, "engineSetting"),
        meetingCode: typeof meetingCode === "string" ? meetingCode : null,
        playbackGraceMs: boundedNumber(body.playbackGraceMs, "playbackGraceMs"),
        stopTimeoutMs: boundedNumber(body.stopTimeoutMs, "stopTimeoutMs"),
        claimedAt: null,
        finalPhase: null,
        lastActivityAt: at,
        reports: [],
      };
      commands.push(command);
      while (commands.length > MAX_DEMO_COMMANDS_RETAINED) commands.shift();
      return { commandId: command.commandId, requestedAt: command.requestedAt };
    },

    // Pending means: submitted, not yet claimed, not finalized, and addressed
    // to the asking window (the user's, or one teammate seat).
    pending(seat = null) {
      sweep();
      const command = active(parseSeat(seat));
      if (!command || command.claimedAt) return null;
      return publicDemoCommand(command);
    },

    report(body) {
      sweep();
      if (!plainObject(body)) throw new DemoRequestError(400, "invalid_body");
      if (typeof body.commandId !== "string" || body.commandId.length > 128) {
        throw new DemoRequestError(400, "invalid_commandId");
      }
      const command = commands.find((entry) => entry.commandId === body.commandId);
      if (!command) throw new DemoRequestError(404, "unknown_command");
      if (command.finalPhase) throw new DemoRequestError(409, "command_already_final");
      if (typeof body.phase !== "string" || !DEMO_PHASES.includes(body.phase)) {
        throw new DemoRequestError(400, "invalid_phase");
      }
      const at = isoTimestamp(body.at, "at");
      const isFinal = DEMO_FINAL_PHASES.includes(body.phase);
      const detail = boundedObjectOrNull(body.detail, MAX_DEMO_DETAIL_BYTES, "invalid_detail");
      if (body.evidence !== undefined && body.evidence !== null && !isFinal) {
        throw new DemoRequestError(400, "evidence_not_allowed");
      }
      const evidence = boundedObjectOrNull(
        body.evidence,
        MAX_DEMO_EVIDENCE_BYTES,
        "invalid_evidence",
      );
      if (!isFinal && command.reports.length >= MAX_DEMO_REPORTS) {
        throw new DemoRequestError(409, "too_many_reports");
      }
      const recordedAtMs = now();
      const entry = {
        phase: body.phase,
        at,
        detail,
        evidence,
        recordedAt: new Date(recordedAtMs).toISOString(),
        source: "extension",
      };
      command.reports.push(entry);
      command.lastActivityAt = recordedAtMs;
      if (body.phase === "claimed" && !command.claimedAt) command.claimedAt = at;
      if (isFinal) command.finalPhase = body.phase;
      return { ok: true };
    },

    // Read-only view of the command that currently owns the single slot, so an
    // operator who lost the commandId can still see whether a run is in flight.
    current() {
      sweep();
      const command = active() || commands.at(-1) || null;
      return command ? publicDemoCommand(command) : null;
    },

    status(commandId) {
      sweep();
      const command = commands.find((entry) => entry.commandId === commandId);
      if (!command) return null;
      const reports = command.reports.map((entry) => ({ ...entry }));
      const final = reports.filter((entry) => DEMO_FINAL_PHASES.includes(entry.phase)).at(-1);
      return {
        command: publicDemoCommand(command),
        reports,
        final: final ? { ...final } : null,
      };
    },
  };
}

function isLoopbackRequest(request) {
  const address = request.socket?.remoteAddress;
  return address === undefined || LOOPBACK_ADDRESSES.has(address);
}

async function readBoundedJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_DEMO_BODY_BYTES) throw new DemoRequestError(413, "payload_too_large");
    chunks.push(chunk);
  }
  if (size === 0) throw new DemoRequestError(400, "invalid_body");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new DemoRequestError(400, "invalid_json");
  }
}

function sendDemoError(response, error) {
  const statusCode = error instanceof DemoRequestError ? error.statusCode : 500;
  const code = error instanceof DemoRequestError ? error.error : "internal_error";
  sendJson(response, statusCode, { schemaVersion: 1, ok: false, error: code });
}

// Which teammates are asking to join a meeting from their own seat.
// The helper program writes `.local/dashboard/seats.json`; the user's plugin
// asks here before admitting a knocking guest, so only names the user brought
// in through the dashboard are ever let in. Loopback only, read only.
export const SEAT_REQUESTS_PATH = "/v1/seat-requests";
const SEATS_FILE_RELATIVE = ".local/dashboard/seats.json";

export async function readSeatRequests(root = projectRoot, read = readFile) {
  try {
    const value = JSON.parse(await read(resolve(root, SEATS_FILE_RELATIVE), "utf8"));
    const seats = Array.isArray(value?.seats) ? value.seats : [];
    const named = (status) =>
      seats
        .filter((seat) => seat?.status === status && typeof seat.alias === "string")
        .map((seat) => ({
          alias: seat.alias,
          meetingCode: seat.meetingCode ?? null,
          // The Google account name the seat knocks under, when it differs from the alias.
          accountName: typeof seat.accountName === "string" ? seat.accountName : null,
        }));
    return {
      updatedAt: typeof value?.updatedAt === "string" ? value.updatedAt : null,
      asking: named("asking"),
      // A seat session running inside a teammate window stops when its seat is leaving.
      leaving: named("leaving"),
    };
  } catch {
    return { updatedAt: null, asking: [], leaving: [] };
  }
}

async function handleSeatRequests(request, response) {
  let url;
  try {
    url = new URL(request.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return false;
  }
  if (url !== SEAT_REQUESTS_PATH) return false;
  if (!isLoopbackRequest(request)) {
    sendJson(response, 403, { schemaVersion: 1, ok: false, error: "loopback_only" });
    return true;
  }
  if (request.method !== "GET") {
    sendJson(response, 405, { schemaVersion: 1, ok: false, error: "method_not_allowed" });
    return true;
  }
  sendJson(response, 200, { schemaVersion: 1, ok: true, ...(await readSeatRequests()) });
  return true;
}

// Returns true when the request was a demo-channel request and has been handled.
async function handleDemoRequest(request, response, demo) {
  // Match on the parsed pathname so "/v1/demo-command?x=1" is still a demo
  // request instead of falling through to the fixture/marker handler.
  let url;
  try {
    url = new URL(request.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return false;
  }
  const isDemoPath =
    url === DEMO_COMMAND_PATH ||
    url === DEMO_REPORT_PATH ||
    url === DEMO_CURRENT_PATH ||
    url.startsWith(DEMO_STATUS_PATH_PREFIX);
  if (!isDemoPath) return false;
  if (!isLoopbackRequest(request)) {
    sendJson(response, 403, { schemaVersion: 1, ok: false, error: "loopback_only" });
    return true;
  }
  try {
    if (url === DEMO_COMMAND_PATH && request.method === "POST") {
      sendJson(response, 201, {
        schemaVersion: 1,
        ok: true,
        ...demo.submit(await readBoundedJsonBody(request)),
      });
      return true;
    }
    if (url === DEMO_COMMAND_PATH && request.method === "GET") {
      // A seat window asks with ?seat=<slug>; the user's window asks bare.
      const seat = new URL(request.url || "/", "http://127.0.0.1").searchParams.get("seat");
      const command = demo.pending(seat || null);
      if (!command) {
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return true;
      }
      sendJson(response, 200, { schemaVersion: 1, ok: true, ...command });
      return true;
    }
    if (url === DEMO_REPORT_PATH && request.method === "POST") {
      demo.report(await readBoundedJsonBody(request));
      sendJson(response, 200, { schemaVersion: 1, ok: true });
      return true;
    }
    if (url === DEMO_CURRENT_PATH && request.method === "GET") {
      const command = demo.current();
      sendJson(response, 200, { schemaVersion: 1, ok: true, command });
      return true;
    }
    if (url.startsWith(DEMO_STATUS_PATH_PREFIX) && request.method === "GET") {
      const commandId = decodeURIComponent(url.slice(DEMO_STATUS_PATH_PREFIX.length));
      const status = commandId ? demo.status(commandId) : null;
      if (!status) {
        sendJson(response, 404, { schemaVersion: 1, ok: false, error: "unknown_command" });
        return true;
      }
      sendJson(response, 200, { schemaVersion: 1, ok: true, ...status });
      return true;
    }
    sendJson(response, 405, { schemaVersion: 1, ok: false, error: "method_not_allowed" });
    return true;
  } catch (error) {
    sendDemoError(response, error);
    return true;
  }
}

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const markerImplementationUrl = new URL(
  "../../scripts/extension-reload-marker.mjs",
  import.meta.url,
);
const markerImplementationPath = fileURLToPath(markerImplementationUrl);

async function importMarkerImplementation(url) {
  return import(url);
}

async function currentMarkerInspector(options) {
  if (options.inspectMarker) return options.inspectMarker;
  const bytes = await (options.readMarkerImplementation || readFile)(markerImplementationPath);
  const revision = createHash("sha256").update(bytes).digest("hex");
  const load = options.importMarkerImplementation || importMarkerImplementation;
  const implementation = await load(`${markerImplementationUrl.href}?revision=${revision}`);
  if (typeof implementation?.inspectExtensionReloadMarker !== "function") {
    throw new Error("marker_inspector_unavailable");
  }
  return implementation.inspectExtensionReloadMarker;
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function sendBytes(response, bytes, sha256) {
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-length": bytes.length,
    "content-type": "audio/wav",
    "x-content-type-options": "nosniff",
    "x-usefulnote-sha256": sha256,
  });
  response.end(bytes);
}

async function approvedFixture(root, { relativePath, expectedSha256, readFixture }) {
  const fixturePath = resolve(root, relativePath);
  const bytes = await (readFixture || readFile)(fixturePath);
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 44 ||
    bytes.length > MAX_FIXTURE_BYTES ||
    bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
    bytes.subarray(8, 12).toString("ascii") !== "WAVE" ||
    createHash("sha256").update(bytes).digest("hex") !== expectedSha256
  ) {
    return null;
  }
  return { bytes, sha256: expectedSha256 };
}

export function createExtensionReloadBroker(options = {}) {
  const root = resolve(options.projectRoot || projectRoot);
  const demo = options.demoCommandStore || createDemoCommandStore(options);
  const server = createServer((request, response) => {
    void (async () => {
      if (await handleDemoRequest(request, response, demo)) return;
      if (await handleSeatRequests(request, response)) return;
      if (request.method !== "GET") {
        sendJson(response, 405, { schemaVersion: 1, ok: false, error: "method_not_allowed" });
        return;
      }
      const named = NAMED_APPROVED_FIXTURES[request.url];
      const defaultFixtureSpec = named
        ? {
            relativePath: options[named.relativePathOption] || named.relativePath,
            expectedSha256: options[named.sha256Option] || named.expectedSha256,
            readFixture: options.readFixture,
          }
        : APPROVED_ACTIVATION_FIXTURES[request.url] || null;
      const override = options.fixtureOverrides?.[request.url];
      const fixtureSpec = defaultFixtureSpec
        ? {
            ...defaultFixtureSpec,
            ...(override || {}),
            readFixture: options.readFixture,
          }
        : null;
      if (fixtureSpec) {
        try {
          const fixture = await approvedFixture(root, fixtureSpec);
          if (!fixture) throw new Error("fixture_not_ready");
          sendBytes(response, fixture.bytes, fixture.sha256);
        } catch {
          sendJson(response, 409, {
            schemaVersion: 1,
            ok: false,
            error: "approved_fixture_not_ready",
          });
        }
        return;
      }
      if (request.url !== EXTENSION_RELOAD_BROKER_PATH) {
        sendJson(response, 404, { schemaVersion: 1, ok: false, error: "not_found" });
        return;
      }
      try {
        const inspectMarker = await currentMarkerInspector(options);
        const marker = await inspectMarker(root);
        if (!marker?.matches || !/^sha256:[a-f0-9]{64}$/.test(marker.marker || "")) {
          sendJson(response, 409, {
            schemaVersion: 1,
            ok: false,
            error: "source_marker_not_ready",
          });
          return;
        }
        sendJson(response, 200, {
          schemaVersion: 1,
          ok: true,
          targetSourceMarker: marker.marker,
        });
      } catch {
        sendJson(response, 409, {
          schemaVersion: 1,
          ok: false,
          error: "source_marker_not_ready",
        });
      }
    })();
  });
  server.usefulnoteDemoCommandStore = demo;
  return server;
}

export async function startExtensionReloadBroker(options = {}) {
  const server = createExtensionReloadBroker(options);
  const port = options.port ?? EXTENSION_RELOAD_BROKER_PORT;
  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, EXTENSION_RELOAD_BROKER_HOST, () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  return server;
}

async function stopServer(server) {
  await new Promise((resolveStopped, rejectStopped) => {
    server.close((error) => (error ? rejectStopped(error) : resolveStopped()));
  });
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const server = await startExtensionReloadBroker();
  process.stdout.write(
    `UsefulNote extension reload broker listening on http://${EXTENSION_RELOAD_BROKER_HOST}:${EXTENSION_RELOAD_BROKER_PORT}${EXTENSION_RELOAD_BROKER_PATH}\n` +
      `Demo channel: ${DEMO_COMMAND_PATH} (POST/GET), ${DEMO_REPORT_PATH} (POST), ${DEMO_STATUS_PATH_PREFIX}<commandId> (GET)\n`,
  );
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    await stopServer(server);
    process.stdout.write(`UsefulNote extension reload broker stopped after ${signal}\n`);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
}
