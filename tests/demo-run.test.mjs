import assert from "node:assert/strict";
import { test } from "node:test";

import {
  brokerDemoChannelReady,
  MAX_CONSECUTIVE_POLL_FAILURES,
  pollGiveUpReason,
  staleMarkerReason,
  DEFAULT_ENGINE_SETTING,
  DEFAULT_FIXTURE_ID,
  DEFAULT_TASK_KIND,
  DEFAULT_TIMEOUT_MS,
  demoRunRecordPath,
  parseDemoRunArgs,
  phaseLine,
  scrubRecord,
  shapeDemoRunRecord,
  summaryLines,
  toRepoRelativeText,
  utcStamp,
} from "../tools/meeting-eval/demo-run.mjs";

// Fake absolute paths for redaction tests, assembled at runtime so the file
// itself never contains a literal user-profile path.
const FAKE_USER_DIR = ["C:", "Users", "someone"].join("\\");
const FAKE_USER_DIR_POSIX = ["C:", "Users", "someone"].join("/");

test("demo-run defaults create a new meeting with the approved fixture", () => {
  const options = parseDemoRunArgs([]);
  assert.deepEqual(options, {
    meetingCode: null,
    fixtureId: DEFAULT_FIXTURE_ID,
    taskKind: DEFAULT_TASK_KIND,
    engineSetting: DEFAULT_ENGINE_SETTING,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  });
  assert.equal(DEFAULT_FIXTURE_ID, "un276-natural-spending-v1");
  assert.equal(DEFAULT_TASK_KIND, "safe_local_tools");
  assert.equal(DEFAULT_ENGINE_SETTING, "openai-live-delegated");
  assert.equal(DEFAULT_TIMEOUT_MS, 900000);
});

test("demo-run accepts both --flag value and --flag=value", () => {
  const spaced = parseDemoRunArgs([
    "--meeting",
    "abc-defg-hij",
    "--fixture",
    "other-fixture-v2",
    "--task-kind",
    "safe_local_tools",
    "--engine",
    "openai-live-delegated",
    "--timeout-ms",
    "120000",
  ]);
  assert.equal(spaced.meetingCode, "abc-defg-hij");
  assert.equal(spaced.fixtureId, "other-fixture-v2");
  assert.equal(spaced.timeoutMs, 120000);

  const joined = parseDemoRunArgs(["--meeting=abc-defg-hij", "--timeout-ms=600000"]);
  assert.equal(joined.meetingCode, "abc-defg-hij");
  assert.equal(joined.timeoutMs, 600000);
});

test("demo-run rejects malformed arguments with a clear message", () => {
  assert.throws(() => parseDemoRunArgs(["--meeting", "ABC-DEFG-HIJ"]), /abc-defg-hij/);
  assert.throws(() => parseDemoRunArgs(["--meeting", "abcdefghij"]), /abc-defg-hij/);
  assert.throws(() => parseDemoRunArgs(["--fixture", "not a fixture"]), /--fixture/);
  assert.throws(() => parseDemoRunArgs(["--engine", "x".repeat(65)]), /--engine/);
  assert.throws(() => parseDemoRunArgs(["--timeout-ms", "5"]), /--timeout-ms/);
  assert.throws(() => parseDemoRunArgs(["--timeout-ms", "abc"]), /--timeout-ms/);
  assert.throws(() => parseDemoRunArgs(["--unknown", "x"]), /Unknown option/);
  assert.throws(() => parseDemoRunArgs(["--meeting"]), /Missing value/);
  assert.equal(parseDemoRunArgs(["--help"]).help, true);
});

test("each phase becomes one plain owner-readable line", () => {
  const lines = [
    [{ phase: "claimed" }, null, "The plugin picked up the request."],
    [
      { phase: "meeting_created", detail: { meetingCode: "abc-defg-hij" } },
      null,
      "Meeting created: abc-defg-hij",
    ],
    [
      { phase: "meeting_created", detail: { meetingCode: "abc-defg-hij", created: false } },
      { meetingCode: "abc-defg-hij" },
      "Using existing meeting abc-defg-hij",
    ],
    [{ phase: "tabs_ready" }, null, "Both tabs are open on the meeting."],
    [{ phase: "prepared" }, null, "Both tabs prepared (one listens, one speaks)."],
    [{ phase: "joined" }, null, "Both tabs joined."],
    [{ phase: "started" }, null, "John started."],
    [{ phase: "playing", detail: { durationMs: 110_400 } }, null, "Conversation playing (110 s)"],
    [{ phase: "playing" }, null, "Conversation playing."],
    [{ phase: "playback_complete" }, null, "Conversation finished."],
    [{ phase: "stopped" }, null, "Stopped, finishing…"],
    [{ phase: "complete" }, null, "Done."],
    [
      { phase: "failed", detail: { reason: "join_button_not_found" } },
      null,
      "Failed: join_button_not_found",
    ],
    [{ phase: "failed" }, null, "Failed: no reason reported"],
  ];
  for (const [report, command, expected] of lines) {
    assert.equal(phaseLine(report, command), expected);
  }
  assert.equal(phaseLine({ phase: "not_a_phase" }), null);
  assert.equal(phaseLine(null), null);
});

test("records stay repo-relative and never carry a host user path", () => {
  const projectRoot = `${FAKE_USER_DIR}\\code\\agent-colleague`;
  assert.equal(
    toRepoRelativeText(`${projectRoot}\\.local\\evidence\\demo.xlsx`, projectRoot),
    ".local\\evidence\\demo.xlsx",
  );
  assert.equal(
    toRepoRelativeText(
      `${FAKE_USER_DIR_POSIX}/code/agent-colleague/.local/evidence/demo.xlsx`,
      projectRoot,
    ),
    ".local/evidence/demo.xlsx",
  );
  assert.equal(
    toRepoRelativeText(`${FAKE_USER_DIR}\\Downloads\\other.xlsx`, projectRoot),
    "<absolute-path-redacted>",
  );
  assert.equal(
    toRepoRelativeText("/home/someone/elsewhere/file.txt", projectRoot),
    "<absolute-path-redacted>",
  );
  assert.equal(
    toRepoRelativeText(".local/evidence/demo.xlsx", projectRoot),
    ".local/evidence/demo.xlsx",
  );

  const scrubbed = scrubRecord(
    {
      workbook: { path: `${projectRoot}\\.local\\evidence\\demo.xlsx`, sha256: "a".repeat(64) },
      notes: ["fine", `${projectRoot}/.local/runtime/logs/x.log`],
      count: 3,
      flag: true,
      nothing: null,
    },
    projectRoot,
  );
  assert.deepEqual(scrubbed, {
    workbook: { path: ".local\\evidence\\demo.xlsx", sha256: "a".repeat(64) },
    notes: ["fine", ".local/runtime/logs/x.log"],
    count: 3,
    flag: true,
    nothing: null,
  });
});

test("the completed record carries the command, reports, evidence, and a plain summary", () => {
  const projectRoot = `${FAKE_USER_DIR}\\code\\agent-colleague`;
  const reports = [
    { phase: "claimed", at: "2026-09-15T00:00:01.000Z" },
    {
      phase: "meeting_created",
      at: "2026-09-15T00:00:09.000Z",
      detail: { meetingCode: "abc-defg-hij" },
    },
    { phase: "stopped", at: "2026-09-15T00:03:00.000Z" },
  ];
  const final = {
    phase: "complete",
    at: "2026-09-15T00:03:20.000Z",
    evidence: {
      meetingCode: "abc-defg-hij",
      chatMessages: [
        { at: "2026-09-15T00:01:00.000Z", text: "one", status: "delivered" },
        { at: "2026-09-15T00:01:20.000Z", text: "two", delivered: true },
        { at: "2026-09-15T00:01:40.000Z", text: "three", status: "blocked" },
      ],
      workbook: { path: `${projectRoot}\\.local\\evidence\\demo.xlsx`, sha256: "b".repeat(64) },
      sidecarRecord: ".local/runtime/logs/sidecar.stdout.log",
    },
  };
  const record = shapeDemoRunRecord({
    options: parseDemoRunArgs([]),
    command: { commandId: "command-1", meetingCode: null },
    reports,
    final,
    outcome: "complete",
    startedAt: "2026-09-15T00:00:00.000Z",
    finishedAt: "2026-09-15T00:03:30.000Z",
    projectRoot,
  });

  assert.equal(record.taskId, "UN-281");
  assert.equal(record.outcome, "complete");
  assert.equal(record.durationMs, 210000);
  assert.equal(record.reports.length, 3);
  assert.equal(record.command.commandId, "command-1");
  assert.equal(record.evidence.workbook.path, ".local\\evidence\\demo.xlsx");
  assert.deepEqual(record.summary, [
    "Meeting: abc-defg-hij",
    "Chat lines delivered: 2 of 3",
    `Workbook: .local\\evidence\\demo.xlsx (sha256 ${"b".repeat(64)})`,
    "Sidecar record: .local/runtime/logs/sidecar.stdout.log",
  ]);
  assert.equal(JSON.stringify(record).includes("someone"), false);
});

test("a failed run still records the reason and the meeting it reached", () => {
  const record = shapeDemoRunRecord({
    options: parseDemoRunArgs(["--meeting", "abc-defg-hij"]),
    command: { commandId: "command-2", meetingCode: "abc-defg-hij" },
    reports: [{ phase: "claimed", at: "2026-09-15T00:00:01.000Z" }],
    final: null,
    outcome: "timeout",
    reason: "run_timeout",
    startedAt: "2026-09-15T00:00:00.000Z",
    finishedAt: "2026-09-15T00:15:00.000Z",
    projectRoot: `${FAKE_USER_DIR}\\code\\agent-colleague`,
  });
  assert.equal(record.outcome, "timeout");
  assert.equal(record.evidence, null);
  assert.deepEqual(record.summary, [
    "Meeting: abc-defg-hij",
    "Chat lines delivered: not reported",
    "Reason: run_timeout",
  ]);
  assert.equal(record.requested.meetingCode, "abc-defg-hij");
});

test("summary falls back to the created meeting code when evidence omits it", () => {
  assert.deepEqual(
    summaryLines({
      outcome: "complete",
      command: { meetingCode: null },
      reports: [{ phase: "meeting_created", detail: { meetingCode: "zyx-wvut-srq" } }],
      evidence: {},
    }),
    ["Meeting: zyx-wvut-srq", "Chat lines delivered: not reported"],
  );
  assert.deepEqual(summaryLines({ outcome: "failed", reports: [] }), [
    "Meeting: unknown",
    "Chat lines delivered: not reported",
  ]);
});

test("the record file lands in .local/runs with a compact UTC stamp", () => {
  const stamp = utcStamp(new Date("2026-09-15T01:02:03.456Z"));
  assert.equal(stamp, "20260915T010203Z");
  const target = demoRunRecordPath(stamp, "/repo");
  assert.match(target.split(/[\\/]/).join("/"), /\.local\/runs\/demo-run-20260915T010203Z\.json$/);
});

test("a stale broker without the demo channel is detected, not retried forever", () => {
  assert.equal(brokerDemoChannelReady(204), true);
  assert.equal(brokerDemoChannelReady(200), true);
  assert.equal(brokerDemoChannelReady(404), false);
  assert.equal(brokerDemoChannelReady(500), false);
});

test("a burst of unreachable polls ends the run with a reason instead of crashing", () => {
  assert.equal(MAX_CONSECUTIVE_POLL_FAILURES, 10);
  assert.equal(pollGiveUpReason(0), null);
  assert.equal(pollGiveUpReason(1), null);
  assert.equal(pollGiveUpReason(MAX_CONSECUTIVE_POLL_FAILURES - 1), null);
  assert.equal(pollGiveUpReason(MAX_CONSECUTIVE_POLL_FAILURES), "broker_unreachable");
  assert.equal(pollGiveUpReason(MAX_CONSECUTIVE_POLL_FAILURES + 5), "broker_unreachable");
  assert.equal(pollGiveUpReason(2, 2), "broker_unreachable");
});

test("a plugin running older files is caught at the claimed report", () => {
  const current = `sha256:${"a".repeat(64)}`;
  const older = `sha256:${"b".repeat(64)}`;
  assert.equal(staleMarkerReason({ sourceMarker: current }, current), null);
  assert.equal(staleMarkerReason({ sourceMarker: older }, current), "plugin_stale");
  // Nothing to compare: do not block the run on a missing field.
  assert.equal(staleMarkerReason({}, current), null);
  assert.equal(staleMarkerReason(null, current), null);
  assert.equal(staleMarkerReason({ sourceMarker: older }, null), null);
});

test("a reused meeting code reads as reused, a fresh one as created", () => {
  assert.equal(
    phaseLine({ phase: "meeting_created", detail: { meetingCode: "abc-defg-hij", created: true } }),
    "Meeting created: abc-defg-hij",
  );
  assert.equal(
    phaseLine({
      phase: "meeting_created",
      detail: { meetingCode: "abc-defg-hij", created: false },
    }),
    "Using existing meeting abc-defg-hij",
  );
  // No `created` field at all still reads as a fresh meeting.
  assert.equal(
    phaseLine({ phase: "meeting_created", detail: {} }, { meetingCode: "zyx-wvut-srq" }),
    "Meeting created: zyx-wvut-srq",
  );
});

test("absolute paths on any drive, UNC share, or POSIX root are redacted", () => {
  const projectRoot = `${FAKE_USER_DIR}\\code\\agent-colleague`;
  const otherDrive = ["D:", "work", "scratch", "out.xlsx"].join("\\");
  const unc = ["", "", "fileserver", "team", "out.xlsx"].join("\\");
  const posixHome = ["", "home", "someone", "out.xlsx"].join("/");
  const posixRoot = ["", "root", "secrets", "out.txt"].join("/");
  for (const absolute of [otherDrive, unc, posixHome, posixRoot]) {
    assert.equal(
      toRepoRelativeText(absolute, projectRoot),
      "<absolute-path-redacted>",
      `${absolute} should be redacted`,
    );
  }
  assert.deepEqual(
    scrubRecord({ logs: [otherDrive, unc], keep: ".local/runtime/logs/x.log" }, projectRoot),
    {
      logs: ["<absolute-path-redacted>", "<absolute-path-redacted>"],
      keep: ".local/runtime/logs/x.log",
    },
  );
  // Repo-relative text and ordinary prose survive untouched.
  assert.equal(
    toRepoRelativeText("extension/src/background.js", projectRoot),
    "extension/src/background.js",
  );
  assert.equal(
    toRepoRelativeText("started at 12:30 and/or later", projectRoot),
    "started at 12:30 and/or later",
  );
});
