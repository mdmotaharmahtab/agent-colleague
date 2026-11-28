// The scripted demo run: polls the local broker for a command, opens the
// meeting with a speaker tab and a listener tab, plays a test recording, stops,
// collects the evidence, and reports each phase back to the broker.

/* global ACTION_ROUTES, ACTION_TASK_KINDS, DEMO_COMMAND_ID_RE, DEMO_COMMAND_URL,
   DEMO_MEET_NEW_URL, DEMO_REPORT_URL, DEMO_TAB_MESSAGE_TIMEOUT_MS, Meet, now, SttState,
   withTimeout -- from shared.js */
/* global sessionSnapshot -- from session-store.js */
/* global actionTaskContract, demoFixtureId -- from action-records.js */
/* global offscreenOwnerSessionId -- from offscreen-document.js */
/* global ensureRecovered -- from session-recovery.js */
/* global cleanupTasks, currentAttempt, currentConfiguredAttempt -- from session-lifecycle.js */
/* global acknowledgedDevReload, devReloadScheduled, requireDevelopmentInstall
   -- from development.js */
/* global runSeatSession, seatIdentity, validSeatCommand -- from teammate-seats.js */
/* global SOURCE_MARKER -- from background.js */
/* exported demoRun, demoSleep, DEMO_BROKER_TIMEOUT_MS, demoReport, demoTabMessage, waitDemoTab,
   collectDemoEvidence, pollDemoCommand */

// --- One-action demo run ---------------------------------------------------
// A command queued on the local broker makes the extension create or open the
// meeting, seat a speaker tab and a listener tab, join both through Meet's own
// buttons, prepare the audio bridges, start John, play the hash-checked
// test conversation, stop, collect the evidence, and leave. Every phase is reported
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
    // Diagnostic: what the host tab saw of knocking guests.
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
      // Meet occasionally drops a freshly rejoined tab within seconds: Start is
      // cancelled and the listener is back in the lobby. Seat it once more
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
  // A seat window only ever receives seat sessions; the user's window only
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
