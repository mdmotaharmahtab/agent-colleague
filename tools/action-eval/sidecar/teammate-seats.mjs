/* global process, setTimeout, clearTimeout */
// Teammate seats: a teammate joins a Google Meet from its own browser window,
// not from the user's seat. The seat is a project-local Chrome profile launched
// and supervised through the project's browser tools (tools/browser: start,
// operate, stop). This module only orchestrates those commands and keeps a
// small state file; it never touches the user's Chrome.
//
// The seat's window is signed in once to the teammate's own Google account,
// because Meet does not admit visitors who are not signed in to meetings
// created by personal accounts. It asks to join (typing the teammate's name if
// Meet shows a guest box), and the user's own plugin admits recognised
// teammates from the lobby, matching the alias or the account's display name.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { MEETING_CODE_RE } from "./meeting-record.mjs";

export const DEFAULT_SEATS_FILE = ".local/dashboard/seats.json";
export const SEAT_PROFILE_PREFIX = "usefulnote-seat-";
export const SEAT_STATUSES = Object.freeze([
  "starting",
  "navigating",
  "asking",
  "in_meeting",
  "leaving",
  "stopped",
  "failed",
]);
const COMMAND_TIMEOUT_MS = 150_000;
const MAX_REPORTS = 30;

/** A short lower-case name for the seat, shared with the plugin and the broker. */
export function seatSlug(alias) {
  const slug = String(alias ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "teammate";
}

/** The dedicated browser profile for one teammate: letters, digits, dashes only. */
export function seatProfileName(alias) {
  return `${SEAT_PROFILE_PREFIX}${seatSlug(alias)}`;
}

// The harness prints a stack trace on failure; keep the line that names the
// problem, not the trailing Node version banner.
function harnessErrorLine(stderr) {
  const lines = String(stderr || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const named =
    lines.find((line) => /^[A-Za-z]*Error:/.test(line)) ||
    lines.find((line) => !/^at |^Node\.js/.test(line));
  return named ? named.replace(/^[A-Za-z]*Error:\s*/, "").slice(0, 200) : null;
}

/**
 * Windows shows a GUI child of a hidden process tree hidden as well; the seat's
 * Chrome came up invisible when the helper (a console-less service) launched
 * it. Ask the desktop to show and front the browser's top-level window. Best
 * effort, Windows only, never throws.
 */
export function showSeatWindow(browserPid, { platform = process.platform } = {}) {
  if (platform !== "win32" || !Number.isSafeInteger(browserPid) || browserPid <= 0) {
    return Promise.resolve(false);
  }
  const script = [
    "Add-Type @'",
    "using System; using System.Runtime.InteropServices; using System.Text;",
    "public class UnSeatWin {",
    "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    "  public static int Show(uint target) { int shown = 0; EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pid == target) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); if (sb.Length > 0) { ShowWindow(h, 5); ShowWindow(h, 9); SetForegroundWindow(h); shown++; } } return true; }, IntPtr.Zero); return shown; }",
    "}",
    "'@",
    `[UnSeatWin]::Show([uint32]${browserPid})`,
  ].join("\n");
  return new Promise((resolvePromise) => {
    let output = "";
    let settled = false;
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      resolvePromise(false);
    }, 20_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(false);
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(Number(output.trim()) > 0);
    });
  });
}

/**
 * Run one browser-harness command as a child process and parse its JSON.
 * The harness prints one JSON document on success and an error on stderr.
 */
export function runHarnessCommand(
  command,
  args = [],
  {
    projectRoot = process.cwd(),
    profile,
    node = process.execPath,
    timeoutMs = COMMAND_TIMEOUT_MS,
  } = {},
) {
  const script = resolve(projectRoot, "tools", "browser", `${command}.mjs`);
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(node, [script, ...args], {
      cwd: dirname(script),
      env: { ...process.env, USEFULNOTE_BROWSER_PROFILE: profile },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      resolvePromise({ ok: false, code: null, error: "harness_timeout", stdout, stderr });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: null,
        error: String(error?.code || error),
        stdout,
        stderr,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        json = null;
      }
      resolvePromise({
        ok: code === 0,
        code,
        json,
        error: code === 0 ? null : harnessErrorLine(stderr) || `exit_${code}`,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * Keeps one seat per teammate alias, runs harness commands one at a time per
 * seat, and persists the state so the dashboard can show it after a restart.
 */
export function createSeatManager({
  projectRoot = process.cwd(),
  file = DEFAULT_SEATS_FILE,
  run = runHarnessCommand,
  now = () => new Date(),
  // The local broker carries commands to the plugin install inside the seat window.
  brokerUrl = "http://127.0.0.1:43128",
  fetchImpl = globalThis.fetch,
  engineSetting = "openai-live-delegated",
  taskKind = "safe_local_tools",
} = {}) {
  const path = resolve(projectRoot, file);
  const seats = new Map();
  const queues = new Map();

  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved?.schemaVersion === 1 && Array.isArray(saved.seats)) {
      for (const seat of saved.seats) {
        if (seat && typeof seat.alias === "string") seats.set(seat.alias.toLowerCase(), seat);
      }
    }
  } catch {
    // No seats yet, or an unreadable file: start empty.
  }

  function persist() {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify({ schemaVersion: 1, updatedAt: now().toISOString(), seats: [...seats.values()] }, null, 2)}\n`,
      );
      renameSync(temporary, path);
    } catch {
      // Best effort: the in-memory state still serves the dashboard.
    }
  }

  function report(seat, status, detail = null) {
    seat.status = status;
    seat.updatedAt = now().toISOString();
    seat.reports.push({ at: seat.updatedAt, status, ...(detail ? { detail } : {}) });
    if (seat.reports.length > MAX_REPORTS)
      seat.reports.splice(0, seat.reports.length - MAX_REPORTS);
    persist();
    return seat;
  }

  function get(alias) {
    return seats.get(String(alias ?? "").toLowerCase()) || null;
  }

  function enqueue(alias, task) {
    const key = String(alias).toLowerCase();
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.then(task, task);
    queues.set(key, next);
    return next;
  }

  // Once the seat is knocking, queue its session with the broker so the
  // plugin inside the seat window starts listening the moment the host lets it in.
  async function submitSeatSession(seat) {
    if (typeof fetchImpl !== "function") return { ok: false, error: "no_fetch" };
    try {
      const response = await fetchImpl(`${brokerUrl}/v1/demo-command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "run_seat_session",
          seat: seatSlug(seat.alias),
          meetingCode: seat.meetingCode,
          engineSetting,
          taskKind,
          // This window is new; any session an earlier window of this seat
          // left unfinished can be replaced.
          supersede: true,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status !== 201 || !payload?.commandId) {
        return { ok: false, error: payload?.error || `broker_${response.status}` };
      }
      return { ok: true, commandId: payload.commandId };
    } catch (error) {
      return { ok: false, error: String(error?.code || error?.message || error).slice(0, 120) };
    }
  }

  async function sessionStatus(seat) {
    const commandId = seat.session?.commandId;
    if (!commandId || typeof fetchImpl !== "function") return null;
    try {
      const response = await fetchImpl(
        `${brokerUrl}/v1/demo-status/${encodeURIComponent(commandId)}`,
      );
      if (response.status !== 200) return null;
      const payload = await response.json();
      const reports = Array.isArray(payload?.reports) ? payload.reports : [];
      return {
        phase: reports.at(-1)?.phase ?? null,
        final: payload?.final?.phase ?? null,
        delivered: payload?.final?.detail?.delivered ?? null,
        reason: payload?.final?.detail?.reason ?? null,
      };
    } catch {
      return null;
    }
  }

  /** Launch the seat, open the meeting, type the name, ask to join. */
  function join({ alias, meetingCode, accountName = null }) {
    if (typeof alias !== "string" || !alias.trim()) {
      return Promise.resolve({ ok: false, errors: ["alias: required."] });
    }
    if (!MEETING_CODE_RE.test(String(meetingCode || ""))) {
      return Promise.resolve({
        ok: false,
        errors: ["meetingCode: use the xxx-xxxx-xxx form from the Meet link."],
      });
    }
    const current = get(alias);
    if (
      current &&
      ["starting", "navigating", "asking", "in_meeting", "leaving"].includes(current.status)
    ) {
      return Promise.resolve({
        ok: false,
        errors: [
          `seat: ${alias} is already ${current.status.replace("_", " ")} (meeting ${current.meetingCode}).`,
        ],
      });
    }
    return enqueue(alias, async () => {
      const seat = {
        alias: alias.trim(),
        // What Meet will show for this seat when it knocks (its Google account name).
        accountName:
          typeof accountName === "string" && accountName.trim() ? accountName.trim() : null,
        profile: seatProfileName(alias),
        meetingCode,
        startedAt: now().toISOString(),
        updatedAt: null,
        status: "starting",
        lastError: null,
        reports: [],
      };
      seats.set(alias.toLowerCase(), seat);
      report(seat, "starting");
      const options = { projectRoot, profile: seat.profile };
      // A cold Chrome sometimes takes longer than the harness waits for its
      // first window; one retry covers that without hiding a real failure.
      let started = await run("start", [], options);
      if (!started.ok) {
        report(seat, "starting", { retry: true, error: started.error || null });
        // A window left from an earlier life, or one whose plugin files changed
        // since it opened, cannot be reused; close it before launching afresh.
        await run("stop", [], options);
        started = await run("start", [], options);
      }
      if (!started.ok) return fail(seat, "start", started);
      // Launched from a hidden process tree (the helper runs without a console),
      // Chrome inherits the hidden flag and the user never sees the window.
      await showSeatWindow(started.json?.ownership?.browserPid);
      report(seat, "navigating", { reused: started.json?.reused === true });
      // First a Meet page that names the seat, so the plugin install inside this
      // window learns which seat it is; then the meeting itself.
      const identity = await run(
        "operate",
        [
          "navigate",
          // The meeting and task are named too, so the plugin arms the seat's
          // listening bridge for that meeting before the meeting page loads.
          `https://meet.google.com/?usefulnote-seat=${seatSlug(seat.alias)}&usefulnote-meeting=${meetingCode}&usefulnote-task=${encodeURIComponent(taskKind)}`,
        ],
        options,
      );
      if (!identity.ok) return fail(seat, "navigate", identity);
      const navigated = await run(
        "operate",
        ["navigate", `https://meet.google.com/${meetingCode}`],
        options,
      );
      if (!navigated.ok) return fail(seat, "navigate", navigated);
      report(seat, "asking");
      const asked = await run("operate", ["join-as-guest", seat.alias], options);
      if (!asked.ok) return fail(seat, "join-as-guest", asked);
      const outcome = {
        ...(asked.json?.meet || {}),
        typed: asked.json?.typed,
        askedToJoin: asked.json?.asked,
      };
      if (outcome.inMeeting) {
        report(seat, "in_meeting", outcome);
      } else if (outcome.refused || outcome.left) {
        // Meet said no: the meeting has ended, or guests may not ask to join.
        seat.lastError = "join-as-guest: Meet refused (meeting ended or guests not allowed)";
        report(seat, "failed", outcome);
        return {
          ok: false,
          errors: ["seat: Meet refused the request (meeting ended or guests not allowed)."],
          seat,
        };
      } else {
        report(seat, "asking", outcome);
      }
      // Queue the teammate's session for the plugin inside this window.
      const submitted = await submitSeatSession(seat);
      seat.session = submitted.ok
        ? {
            commandId: submitted.commandId,
            submittedAt: now().toISOString(),
            phase: null,
            final: null,
          }
        : { commandId: null, error: submitted.error };
      persist();
      return { ok: true, seat };
    });
  }

  function fail(seat, step, result) {
    seat.lastError = `${step}: ${result.error || "failed"}`;
    report(seat, "failed", { step, error: result.error || null });
    return { ok: false, errors: [`seat: could not ${step} (${result.error || "failed"}).`], seat };
  }

  /** Ask Meet whether the seat is in the call, still asking, or gone. */
  function refresh(alias) {
    const seat = get(alias);
    if (!seat) return Promise.resolve({ ok: false, errors: ["seat: none for this teammate."] });
    if (!["asking", "in_meeting"].includes(seat.status)) return Promise.resolve({ ok: true, seat });
    return enqueue(alias, async () => {
      // What the plugin inside the seat reports about the teammate's session.
      const session = await sessionStatus(seat);
      if (session && seat.session) {
        seat.session = { ...seat.session, ...session };
        persist();
      }
      const status = await run("operate", ["meet-status"], { projectRoot, profile: seat.profile });
      if (!status.ok) return { ok: true, seat };
      const meet = status.json?.meet || {};
      if (meet.inMeeting)
        report(seat, "in_meeting", { ...meet, session: seat.session?.phase ?? null });
      else if (meet.asking) report(seat, "asking", meet);
      else if (meet.left) report(seat, "stopped", meet);
      return { ok: true, seat };
    });
  }

  /** Leave the call and close the seat's browser window. */
  function leave(alias) {
    const seat = get(alias);
    if (!seat) return Promise.resolve({ ok: false, errors: ["seat: none for this teammate."] });
    return enqueue(alias, async () => {
      report(seat, "leaving");
      // The plugin inside the seat sees "leaving" through the broker and stops
      // the teammate's session; give it a moment to finish cleanly.
      if (seat.session?.commandId) {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const session = await sessionStatus(seat);
          if (session) {
            seat.session = { ...seat.session, ...session };
            persist();
            if (session.final) break;
          }
          await new Promise((done) => setTimeout(done, 3_000));
        }
      }
      const options = { projectRoot, profile: seat.profile };
      await run("operate", ["leave"], options); // best effort; the stop below is what matters
      const stopped = await run("stop", [], options);
      if (!stopped.ok) return fail(seat, "stop", stopped);
      report(seat, "stopped");
      return { ok: true, seat };
    });
  }

  return {
    join,
    leave,
    refresh,
    get,
    list: () => [...seats.values()],
    file: path,
  };
}
