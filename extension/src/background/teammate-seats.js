// Teammate seats: a teammate's own browser window that joins a meeting as its
// own participant. Remembers which seat this install is, admits only invited
// teammates from the lobby, and runs the seat's listening session.

/* global ACTION_ROUTES, ACTION_TASK_KINDS, DEMO_COMMAND_ID_RE, errorText, Meet, now,
   SEAT_REQUESTS_URL, withTimeout -- from shared.js */
/* global collectDemoEvidence, DEMO_BROKER_TIMEOUT_MS, demoReport, demoRun:writable, demoSleep,
   demoTabMessage, waitDemoTab -- from demo-runner.js */
/* global SOURCE_MARKER -- from background.js */
/* exported seatIdentity, setSeatIdentity, validSeatCommand, decideLobbyAdmissions, runSeatSession
 */

// A plugin install inside a teammate's own window knows which seat it is (set
// once by the seat's first page load); it then asks the broker only for
// commands addressed to that seat. The user's own window has no seat.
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

// The host's Meet tab saw "<name> wants to join". Admit only names the
// dashboard brought in through their own seat and that are still asking;
// everyone else stays in the lobby for the host to decide. No broker (or a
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

// The teammate's own window runs the teammate's session. The seat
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
