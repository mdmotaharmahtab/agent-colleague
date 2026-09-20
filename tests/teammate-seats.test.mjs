// Teammate seats (UN-285 S1/S3): the helper orchestrates the browser harness so a
// teammate can ask to join a Meet from its own window, and queues the teammate's
// session with the local broker. Harness and broker are replaced by fakes here;
// the real commands are proven live.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  SEAT_PROFILE_PREFIX,
  createSeatManager,
  seatProfileName,
  seatSlug,
} from "../tools/action-eval/sidecar/teammate-seats.mjs";

function fakeRunner(script = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, profile: options.profile });
    const key = [command, ...args.slice(0, 1)].join(" ");
    const answer = script[key] || script[command] || { ok: true, json: {} };
    return typeof answer === "function" ? answer({ command, args, options }) : answer;
  };
  return { run, calls };
}

// A stand-in for the local broker: records submitted commands and answers status.
function fakeBroker({ final = null, phase = "started" } = {}) {
  const submitted = [];
  const state = { final, phase };
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/v1/demo-command") && init.method === "POST") {
      submitted.push(JSON.parse(init.body));
      return {
        status: 201,
        json: async () => ({ ok: true, commandId: `cmd-${submitted.length}` }),
      };
    }
    if (target.includes("/v1/demo-status/")) {
      return {
        status: 200,
        json: async () => ({
          ok: true,
          reports: [{ phase: state.phase }],
          final: state.final
            ? { phase: state.final, detail: { delivered: 3, reason: "leaving" } }
            : null,
        }),
      };
    }
    return { status: 404, json: async () => ({}) };
  };
  return { fetchImpl, submitted, state };
}

describe("seat names", () => {
  it("turns any alias into a safe slug and dedicated profile name", () => {
    assert.equal(seatSlug("John"), "john");
    assert.equal(seatSlug("Eric the Analyst"), "eric-the-analyst");
    assert.equal(seatSlug("Zoë 李"), "zoe");
    assert.equal(seatSlug("   "), "teammate");
    assert.equal(seatProfileName("John"), `${SEAT_PROFILE_PREFIX}john`);
    assert.match(seatProfileName("a".repeat(100)), /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
  });
});

describe("createSeatManager", () => {
  it("starts the seat, names it, opens the meeting, asks to join, queues the session, and persists", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un285-seats-"));
    const { run, calls } = fakeRunner({
      start: { ok: true, json: { reused: false } },
      "operate navigate": { ok: true, json: {} },
      "operate join-as-guest": { ok: true, json: { meet: { asking: true, inMeeting: false } } },
    });
    const broker = fakeBroker();
    let clock = Date.parse("2026-09-20T05:00:00Z");
    const seats = createSeatManager({
      projectRoot,
      file: "dashboard/seats.json",
      run,
      fetchImpl: broker.fetchImpl,
      now: () => new Date((clock += 1000)),
    });
    assert.deepEqual(await seats.join({ alias: "John", meetingCode: "bad code" }), {
      ok: false,
      errors: ["meetingCode: use the xxx-xxxx-xxx form from the Meet link."],
    });
    const joined = await seats.join({ alias: "John", meetingCode: "abc-defg-hij" });
    assert.equal(joined.ok, true);
    assert.equal(joined.seat.status, "asking");
    assert.equal(joined.seat.profile, `${SEAT_PROFILE_PREFIX}john`);
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [
        ["start"],
        [
          "operate",
          "navigate",
          "https://meet.google.com/?usefulnote-seat=john&usefulnote-meeting=abc-defg-hij&usefulnote-task=safe_local_tools",
        ],
        ["operate", "navigate", "https://meet.google.com/abc-defg-hij"],
        ["operate", "join-as-guest", "John"],
      ],
    );
    assert.ok(calls.every((c) => c.profile === `${SEAT_PROFILE_PREFIX}john`));
    // The teammate's session is queued with the broker, addressed to this seat (S3).
    assert.deepEqual(broker.submitted, [
      {
        type: "run_seat_session",
        seat: "john",
        meetingCode: "abc-defg-hij",
        engineSetting: "openai-live-delegated",
        taskKind: "safe_local_tools",
        supersede: true,
      },
    ]);
    assert.equal(joined.seat.session.commandId, "cmd-1");
    assert.deepEqual(
      seats.get("john").reports.map((r) => r.status),
      ["starting", "navigating", "asking", "asking"],
    );
    // Persisted for the dashboard, and survives a restart.
    const saved = JSON.parse(readFileSync(join(projectRoot, "dashboard", "seats.json"), "utf8"));
    assert.equal(saved.seats[0].alias, "John");
    assert.equal(saved.seats[0].session.commandId, "cmd-1");
    assert.equal(
      existsSync(join(projectRoot, "dashboard", `seats.json.${process.pid}.tmp`)),
      false,
    );
    const reloaded = createSeatManager({ projectRoot, file: "dashboard/seats.json", run });
    assert.equal(reloaded.get("John").status, "asking");
    // A second join while asking is refused with a plain message.
    const again = await seats.join({ alias: "John", meetingCode: "abc-defg-hij" });
    assert.equal(again.ok, false);
    assert.match(again.errors[0], /already asking/);
  });

  it("reports a failed step, retries a cold start once, refreshes from Meet and the broker, and leaves cleanly", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un285-seats-fail-"));
    const { run, calls } = fakeRunner({
      start: { ok: false, error: "Chrome not found" },
    });
    const broker = fakeBroker();
    const failing = createSeatManager({
      projectRoot,
      file: "dashboard/seats.json",
      run,
      fetchImpl: broker.fetchImpl,
    });
    const failed = await failing.join({ alias: "Eric", meetingCode: "abc-defg-hij" });
    assert.equal(failed.ok, false);
    assert.match(failed.errors[0], /could not start \(Chrome not found\)/);
    assert.equal(failing.get("Eric").status, "failed");
    assert.equal(failing.get("Eric").lastError, "start: Chrome not found");
    assert.equal(calls.filter((c) => c.command === "start").length, 2, "one retry");
    // The retry first closes whatever window the failed start left behind.
    assert.deepEqual(
      calls.map((c) => c.command),
      ["start", "stop", "start"],
    );
    assert.equal(broker.submitted.length, 0);

    // After a failure the same teammate may try again.
    let statusAnswer = { ok: true, json: { meet: { inMeeting: true } } };
    const { run: run2 } = fakeRunner({
      start: { ok: true, json: {} },
      "operate navigate": { ok: true, json: {} },
      "operate join-as-guest": { ok: true, json: { meet: { asking: true } } },
      "operate meet-status": () => statusAnswer,
      "operate leave": { ok: true, json: { left: true } },
      stop: { ok: true, json: { stopped: true } },
    });
    const broker2 = fakeBroker({ phase: "started" });
    const working = createSeatManager({
      projectRoot,
      file: "dashboard/seats.json",
      run: run2,
      fetchImpl: broker2.fetchImpl,
    });
    assert.equal((await working.join({ alias: "Eric", meetingCode: "abc-defg-hij" })).ok, true);
    assert.equal(working.get("Eric").status, "asking");
    // The host admitted the seat: refresh sees it in the meeting, with the session phase.
    await working.refresh("Eric");
    assert.equal(working.get("Eric").status, "in_meeting");
    assert.equal(working.get("Eric").session.phase, "started");
    statusAnswer = { ok: true, json: { meet: { left: true } } };
    await working.refresh("Eric");
    assert.equal(working.get("Eric").status, "stopped");
    // Leaving marks the seat as leaving, waits for the session to finish, then stops the window.
    await working.join({ alias: "Eric", meetingCode: "abc-defg-hij" });
    broker2.state.final = "complete";
    const left = await working.leave("Eric");
    assert.equal(left.ok, true);
    assert.equal(working.get("Eric").status, "stopped");
    assert.equal(working.get("Eric").session.final, "complete");
    assert.equal(working.get("Eric").session.delivered, 3);
    assert.deepEqual(await working.leave("Nobody"), {
      ok: false,
      errors: ["seat: none for this teammate."],
    });
    assert.equal(working.list().length, 1);
  });
});
