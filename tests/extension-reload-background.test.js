import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

import "../extension/src/meet.js";
import "../extension/src/stt/state.js";

const backgroundSource = readFileSync(
  new URL("../extension/src/background.js", import.meta.url),
  "utf8",
);

// background.js loads the worker's other files with importScripts. meet.js and
// stt/state.js reach the worker through `self` here, so only the worker's own
// files run: in the order background.js names them, in one shared context.
const WORKER_SCRIPTS_PROVIDED_BY_TEST = new Set(["meet.js", "stt/state.js"]);
const workerScriptSources = new Map();

function workerScriptSource(path) {
  if (!workerScriptSources.has(path)) {
    workerScriptSources.set(
      path,
      readFileSync(new URL(`../extension/src/${path}`, import.meta.url), "utf8"),
    );
  }
  return workerScriptSources.get(path);
}

function runBackgroundWorker(globals) {
  const context = vm.createContext(globals);
  context.importScripts = (...paths) => {
    for (const path of paths) {
      if (WORKER_SCRIPTS_PROVIDED_BY_TEST.has(path)) continue;
      vm.runInContext(workerScriptSource(path), context, { filename: path });
    }
  };
  vm.runInContext(backgroundSource, context, { filename: "background.js" });
  return context;
}
const markerMatch = backgroundSource.match(
  /const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/,
);
const CURRENT_SOURCE_MARKER = `sha256:${markerMatch?.[1] || markerMatch?.[2]}`;
const TARGET_SOURCE_MARKER = `sha256:${"a".repeat(64)}`;
const Meet = globalThis.UsefulNoteMeet;
const SttState = globalThis.UsefulNoteSttState;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function stoppedSession() {
  return {
    sessionId: null,
    tabId: null,
    meetingCode: null,
    status: "stopped",
    running: false,
    engines: [],
    transcripts: {},
    providers: {},
  };
}

function runningSession() {
  return {
    sessionId: "busy-session",
    tabId: 42,
    meetingCode: "abc-defg-hij",
    mode: "transcription",
    status: "running",
    running: true,
    engines: ["deepgram"],
    transcripts: { deepgram: { finalText: "", partial: "", segments: [], events: [] } },
    providers: { deepgram: { status: "ready" } },
  };
}

function runningActionSession() {
  return {
    sessionId: "busy-action-session",
    tabId: 42,
    meetingCode: "abc-defg-hij",
    mode: "action",
    status: "running",
    running: true,
    engines: [],
    transcripts: {},
    providers: {},
    action: {
      routeId: "openai-live-delegated",
      runId: "retained-action-run",
      taskKind: "action_item",
      fixtureId: "natural-named-action-meeting-v2",
      status: "running",
      events: [],
      communications: [],
      seenEventIds: [],
      counters: {},
    },
  };
}

function pageSender(tabId = 77, meetingCode = "xyz-abcd-efg") {
  const url = `https://meet.google.com/${meetingCode}`;
  return {
    id: "usefulnote-test-extension",
    frameId: 0,
    url,
    tab: { id: tabId, url },
  };
}

function createHarness(options = {}) {
  const alarmListeners = [];
  const startupListeners = [];
  const runtimeListeners = [];
  const offscreenMessages = [];
  const sessionStore = {
    stt: clone(options.session || stoppedSession()),
    meetAudioBridgeRuns: clone(options.bridgeRuns || []),
  };
  const localStore = {};
  let offscreenExists =
    options.offscreenExists === undefined
      ? options.session?.status === "running"
      : Boolean(options.offscreenExists);
  let closeCount = 0;
  let alarm = options.alarm || null;
  let brokerPayload = options.brokerPayload || {
    schemaVersion: 1,
    ok: true,
    targetSourceMarker: CURRENT_SOURCE_MARKER,
  };
  // The demo channel polls a separate broker route on the same tick; keep it out
  // of the reload-target fetch count and answer it with "no command queued".
  const fetchDemo = vi.fn(async () => ({ ok: true, status: 204, json: async () => null }));
  const fetchBroker = vi.fn(async (url) => {
    if (options.fetchError) throw options.fetchError;
    if (url === "http://127.0.0.1:43128/v1/approved-action-fixture.wav") {
      if (options.fixtureFetchError) throw options.fixtureFetchError;
      const fixtureBytes = options.fixtureBytes || new Uint8Array(44);
      const headers = new Map([
        ["content-length", String(fixtureBytes.length)],
        ["content-type", options.fixtureContentType || "audio/wav"],
        [
          "x-usefulnote-sha256",
          options.fixtureHeaderSha256 ||
            "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
        ],
      ]);
      return {
        ok: options.fixtureHttpOk !== false,
        headers: { get: (name) => headers.get(name) || null },
        async arrayBuffer() {
          return fixtureBytes.buffer.slice(
            fixtureBytes.byteOffset,
            fixtureBytes.byteOffset + fixtureBytes.byteLength,
          );
        },
      };
    }
    return {
      ok: options.httpOk !== false,
      async json() {
        return clone(brokerPayload);
      },
    };
  });
  const chrome = {
    runtime: {
      id: "usefulnote-test-extension",
      reload: vi.fn(),
      getContexts: vi.fn(async () =>
        offscreenExists ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [],
      ),
      sendMessage: vi.fn(async (message) => {
        offscreenMessages.push(message);
        if (options.handleOffscreen) return options.handleOffscreen(message);
        return message.type === "STATUS"
          ? { ok: true, session: clone(options.offscreenSession ?? options.session ?? null) }
          : { ok: true };
      }),
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        },
      },
      onStartup: {
        addListener(listener) {
          startupListeners.push(listener);
        },
      },
    },
    management: {
      getSelf: vi.fn(async () => ({ installType: options.installType || "development" })),
    },
    alarms: {
      get: vi.fn(async () => clone(alarm)),
      create: vi.fn(async (name, details) => {
        alarm = { name, ...clone(details) };
      }),
      onAlarm: {
        addListener(listener) {
          alarmListeners.push(listener);
        },
      },
    },
    scripting: {
      getRegisteredContentScripts: vi.fn(async () => []),
      registerContentScripts: vi.fn(async () => {}),
      unregisterContentScripts: vi.fn(async () => {}),
    },
    storage: {
      local: {
        set: vi.fn(async (values) => Object.assign(localStore, clone(values))),
      },
      session: {
        get: vi.fn(async (fields) =>
          Object.fromEntries(fields.map((field) => [field, clone(sessionStore[field])])),
        ),
        set: vi.fn(async (values) => Object.assign(sessionStore, clone(values))),
      },
    },
    offscreen: {
      closeDocument: vi.fn(async () => {
        closeCount += 1;
        offscreenExists = false;
      }),
    },
    tabs: {
      get: vi.fn(async (tabId) => {
        if (!(options.liveTabIds || [42]).includes(tabId)) throw new Error("tab not found");
        return {
          id: tabId,
          // Visible tab: chat posting does not need to front it first.
          active: true,
          url:
            options.tabUrls?.[tabId] ||
            options.liveTabUrl ||
            "https://meet.google.com/abc-defg-hij",
          mutedInfo: {
            muted: Boolean(options.tabMuted),
            extensionId: options.tabMutedExtensionId || null,
          },
        };
      }),
      sendMessage: vi.fn(async (...args) =>
        options.handleTabMessage ? options.handleTabMessage(...args) : { ok: true },
      ),
      update: vi.fn(async (tabId, update) => {
        if (options.handleTabUpdate) return options.handleTabUpdate(tabId, update);
        if (options.tabUpdateError) throw options.tabUpdateError;
        return {
          id: tabId,
          // Visible tab: chat posting does not need to front it first.
          active: true,
          url:
            options.tabUrls?.[tabId] ||
            options.liveTabUrl ||
            "https://meet.google.com/abc-defg-hij",
          mutedInfo: { muted: Boolean(update.muted), extensionId: null },
        };
      }),
    },
  };

  runBackgroundWorker({
    AbortController,
    chrome,
    console,
    crypto: {
      getRandomValues(bytes) {
        bytes.fill(1);
        return bytes;
      },
      subtle: {
        async digest() {
          const digest =
            options.fixtureDigestSha256 ||
            "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
          return Uint8Array.from(Buffer.from(digest, "hex")).buffer;
        },
      },
    },
    Date,
    fetch: (url, init) =>
      String(url).includes("/v1/demo-command") ? fetchDemo(url, init) : fetchBroker(url, init),
    JSON,
    Promise,
    Uint8Array,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    self: { UsefulNoteMeet: Meet, UsefulNoteSttState: SttState },
    setTimeout,
    clearTimeout,
  });

  return {
    alarmListeners,
    chrome,
    get closeCount() {
      return closeCount;
    },
    fetchBroker,
    localStore,
    offscreenMessages,
    runtimeListeners,
    dispatch(message, sender = {}) {
      return new Promise((resolve) => {
        const keepOpen = runtimeListeners[0](message, sender, resolve);
        if (!keepOpen) resolve(undefined);
      });
    },
    setBrokerPayload(value) {
      brokerPayload = value;
    },
    sessionStore,
    startupListeners,
  };
}

describe("background development reload broker", () => {
  it("checks at startup, creates the supported periodic alarm, and reloads once on a new target", async () => {
    const secret = "raw prompt that must not persist";
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.fetchBroker).toHaveBeenCalledTimes(1));
    expect(harness.chrome.alarms.create).toHaveBeenCalledWith("usefulnote-development-reload", {
      periodInMinutes: 0.5,
    });
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();

    harness.setBrokerPayload({
      schemaVersion: 1,
      ok: true,
      targetSourceMarker: TARGET_SOURCE_MARKER,
      secret,
      rawPrompt: secret,
    });
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledTimes(1));
    expect(harness.fetchBroker).toHaveBeenCalledTimes(2);
    expect(harness.fetchBroker).toHaveBeenCalledWith(
      "http://127.0.0.1:43128/v1/extension-reload-target",
      expect.objectContaining({
        cache: "no-store",
        credentials: "omit",
        method: "GET",
        redirect: "error",
      }),
    );
    expect(harness.localStore.developmentReloadBrokerReceiptV1).toEqual({
      schemaVersion: 1,
      kind: "development_extension_reload",
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
      broker: "127.0.0.1:43128/v1/extension-reload-target",
      observedAtMs: expect.any(Number),
    });
    expect(JSON.stringify(harness.localStore)).not.toContain(secret);

    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    harness.startupListeners[0]();
    await Promise.resolve();
    expect(harness.chrome.runtime.reload).toHaveBeenCalledTimes(1);
  });

  it("does not poll or reload a normally installed extension", async () => {
    const harness = createHarness({
      installType: "normal",
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });
    await vi.waitFor(() => expect(harness.chrome.management.getSelf).toHaveBeenCalled());
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await Promise.resolve();
    expect(harness.chrome.alarms.create).not.toHaveBeenCalled();
    expect(harness.fetchBroker).not.toHaveBeenCalled();
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
  });

  it("does not fetch or reload while STT work is active", async () => {
    const session = runningSession();
    const harness = createHarness({
      session,
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });
    await vi.waitFor(() => expect(harness.chrome.runtime.getContexts).toHaveBeenCalled());
    expect(harness.fetchBroker).not.toHaveBeenCalled();
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
    expect(harness.localStore).toEqual({});
  });

  it("protects a retained session while both its owner tab and capture runtime are live", async () => {
    const session = runningSession();
    const harness = createHarness({
      session,
      offscreenExists: true,
      offscreenSession: session,
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });
    await vi.waitFor(() => expect(harness.chrome.runtime.getContexts).toHaveBeenCalled());

    const recovery = await harness.dispatch({ type: "STT_RECOVER_RETAINED_SESSION" }, pageSender());

    expect(recovery).toEqual({ ok: false, error: "retained_session_live" });
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(false);
    expect(harness.closeCount).toBe(0);
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
  });

  it("preserves a completed speaker bridge while its listener action session is active", async () => {
    const session = runningActionSession();
    const speaker = {
      runId: "active-meeting-complete-speaker",
      mode: "speaker",
      tabId: 77,
      meetingCode: "abc-defg-hij",
      state: "complete",
      sessionId: null,
      expectedSequence: 1,
      previousMuted: false,
      muteVerified: true,
      muteOwned: false,
      error: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    };
    const harness = createHarness({
      session,
      offscreenExists: true,
      offscreenSession: {
        ...session,
        providers: { [session.action.routeId]: { status: "ready" } },
      },
      liveTabIds: [42, 77],
      bridgeRuns: [speaker],
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });

    await vi.waitFor(() => expect(harness.chrome.runtime.getContexts).toHaveBeenCalled());
    expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([
      expect.objectContaining({ runId: speaker.runId, state: "complete" }),
    ]);
    expect(harness.chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(harness.fetchBroker).not.toHaveBeenCalled();
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();

    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await Promise.resolve();
    expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([
      expect.objectContaining({ runId: speaker.runId, state: "complete" }),
    ]);
    expect(harness.chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["absent", [], {}],
    ["navigated", [42], { 42: "https://example.com/finished" }],
  ])(
    "cleans a retained session whose owner tab is %s, then permits broker reload",
    async (_ownerState, liveTabIds, tabUrls) => {
      const session = runningSession();
      const harness = createHarness({
        session,
        offscreenExists: true,
        offscreenSession: session,
        liveTabIds,
        tabUrls,
        brokerPayload: {
          schemaVersion: 1,
          ok: true,
          targetSourceMarker: TARGET_SOURCE_MARKER,
        },
      });

      await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
      expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(true);
      expect(harness.closeCount).toBe(1);
      expect(harness.sessionStore.stt.status).toBe("stopped");
    },
  );

  it("cleans a retained session after its offscreen capture context disappeared", async () => {
    const session = runningSession();
    const harness = createHarness({
      session,
      offscreenExists: false,
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });

    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
    expect(harness.closeCount).toBe(0);
    expect(harness.sessionStore.stt).toMatchObject({
      status: "error",
      error: "capture_context_missing_after_worker_restart",
    });
  });

  it("cleans an action session whose owned relay is no longer live", async () => {
    const session = runningActionSession();
    const harness = createHarness({
      session,
      offscreenExists: true,
      offscreenSession: {
        sessionId: session.sessionId,
        mode: "action",
        status: "running",
        providers: {},
        action: {
          routeId: session.action.routeId,
          taskKind: session.action.taskKind,
          runId: session.action.runId,
        },
      },
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });

    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(true);
    expect(harness.closeCount).toBe(1);
    expect(harness.sessionStore.stt).toMatchObject({
      status: "error",
      error: "capture_state_interrupted_by_worker_restart",
    });
  });

  it("lets a current Meet tab recover only a demonstrably abandoned retained session", async () => {
    const session = runningSession();
    const harness = createHarness({
      installType: "normal",
      session,
      offscreenExists: true,
      offscreenSession: session,
      liveTabIds: [77],
      tabUrls: { 77: "https://meet.google.com/xyz-abcd-efg" },
    });

    const recovery = await harness.dispatch(
      { type: "STT_RECOVER_RETAINED_SESSION", sessionId: "must-be-ignored" },
      pageSender(),
    );

    expect(recovery).toEqual({ ok: true, recovered: true, reason: "owner_tab_absent" });
    expect(recovery).not.toHaveProperty("sessionId");
    expect(recovery).not.toHaveProperty("tabId");
    expect(recovery).not.toHaveProperty("meetingCode");
    expect(harness.sessionStore.stt.status).toBe("stopped");
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(true);
  });

  it("rejects retained-session recovery outside a current top-level Meet page", async () => {
    const session = runningSession();
    const harness = createHarness({
      installType: "normal",
      session,
      offscreenExists: true,
      offscreenSession: session,
      liveTabIds: [],
    });

    await expect(harness.dispatch({ type: "STT_RECOVER_RETAINED_SESSION" }, {})).resolves.toEqual({
      ok: false,
      error: "invalid_page_sender",
    });
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(false);
    expect(harness.sessionStore.stt.status).toBe("running");
  });

  it("releases a persisted bridge whose tab disappeared before allowing reload", async () => {
    const harness = createHarness({
      liveTabIds: [42],
      bridgeRuns: [
        {
          runId: "stale-closed-speaker",
          mode: "speaker",
          tabId: 99,
          meetingCode: "abc-defg-hij",
          state: "complete",
          sessionId: null,
          expectedSequence: 1,
          previousMuted: false,
          muteVerified: true,
          muteOwned: true,
          error: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
        },
      ],
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });
    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
    expect(harness.chrome.tabs.get).toHaveBeenCalledWith(99);
  });

  it.each(["complete", "error", "cleaned"])(
    "releases a %s persisted bridge on a still-open Meet tab before allowing reload",
    async (state) => {
      const harness = createHarness({
        liveTabIds: [42],
        bridgeRuns: [
          {
            runId: `terminal-${state}-bridge`,
            mode: state === "complete" ? "speaker" : "listener",
            tabId: 42,
            meetingCode: "abc-defg-hij",
            state,
            sessionId: null,
            expectedSequence: 1,
            previousMuted: false,
            muteVerified: state === "complete",
            muteOwned: false,
            error: state === "error" ? "bridge_page_failed" : null,
            createdAt: Date.now(),
            expiresAt: Date.now() + 600000,
          },
        ],
        brokerPayload: {
          schemaVersion: 1,
          ok: true,
          targetSourceMarker: TARGET_SOURCE_MARKER,
        },
      });

      await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
      expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([]);
    },
  );

  it("does not let a failed terminal bridge cleanup veto reload forever", async () => {
    const harness = createHarness({
      liveTabIds: [42],
      tabMuted: true,
      tabMutedExtensionId: "usefulnote-test-extension",
      tabUpdateError: new Error("tab update unavailable"),
      bridgeRuns: [
        {
          runId: "terminal-complete-muted-speaker",
          mode: "speaker",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          state: "complete",
          sessionId: null,
          expectedSequence: 1,
          previousMuted: false,
          muteVerified: true,
          muteOwned: true,
          error: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
        },
      ],
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });

    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());
    expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([
      expect.objectContaining({
        runId: "terminal-complete-muted-speaker",
        state: "error",
        error: "mute_restore_failed",
      }),
    ]);
  });

  it("retries a settled terminal cleanup failure on the next current-target poll", async () => {
    let muteRestoreAttempts = 0;
    const harness = createHarness({
      liveTabIds: [42],
      tabMuted: true,
      tabMutedExtensionId: "usefulnote-test-extension",
      handleTabUpdate(tabId, update) {
        muteRestoreAttempts += 1;
        if (muteRestoreAttempts === 1) throw new Error("transient tab update failure");
        return {
          id: tabId,
          url: "https://meet.google.com/abc-defg-hij",
          mutedInfo: { muted: Boolean(update.muted), extensionId: null },
        };
      },
      bridgeRuns: [
        {
          runId: "terminal-retry-muted-speaker",
          mode: "speaker",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          state: "complete",
          sessionId: null,
          expectedSequence: 1,
          previousMuted: false,
          muteVerified: true,
          muteOwned: true,
          error: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
        },
      ],
    });

    await vi.waitFor(() => expect(muteRestoreAttempts).toBe(1));
    expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([
      expect.objectContaining({ state: "error", error: "mute_restore_failed" }),
    ]);
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();

    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await vi.waitFor(() => expect(harness.sessionStore.meetAudioBridgeRuns).toEqual([]));
    expect(muteRestoreAttempts).toBe(2);
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "fresh-listener-after-retry", mode: "listener", state: "hooked" },
        },
        pageSender(42, "abc-defg-hij"),
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { runId: "fresh-listener-after-retry" } });
  });

  it("bounds a stuck terminal bridge cleanup before allowing reload", async () => {
    const never = new Promise(() => {});
    const harness = createHarness({
      liveTabIds: [42],
      handleTabMessage: () => never,
      bridgeRuns: [
        {
          runId: "terminal-complete-stuck-speaker",
          mode: "speaker",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          state: "complete",
          sessionId: null,
          expectedSequence: 1,
          previousMuted: false,
          muteVerified: true,
          muteOwned: false,
          error: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
        },
      ],
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });

    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce(), {
      timeout: 4000,
    });
  }, 5000);

  it("does not let a terminal session's stuck action delivery queue veto reload", async () => {
    let finishDelivery;
    const delivery = new Promise((resolve) => {
      finishDelivery = resolve;
    });
    const session = runningActionSession();
    const harness = createHarness({
      session,
      offscreenExists: true,
      offscreenSession: {
        ...session,
        providers: { [session.action.routeId]: { status: "ready" } },
      },
      handleTabMessage: () => delivery,
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: TARGET_SOURCE_MARKER,
      },
    });
    await vi.waitFor(() => expect(harness.chrome.runtime.getContexts).toHaveBeenCalled());

    const relay = harness.dispatch({
      type: "ACTION_RELAY_EVENT",
      sessionId: session.sessionId,
      payload: {
        version: 1,
        runId: session.action.runId,
        sessionId: session.sessionId,
        eventId: "terminal-queue-clarification",
        atMs: Date.now(),
        type: "event",
        event: {
          type: "communication",
          kind: "clarification",
          text: "Which project should I use?",
          requiresDeliveryReceipt: true,
        },
      },
    });
    await vi.waitFor(() => expect(harness.chrome.tabs.sendMessage).toHaveBeenCalledOnce());

    await harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: session.sessionId, reason: "test_complete" },
    });
    expect(harness.sessionStore.stt.status).not.toMatch(/starting|running|stopping/);

    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await vi.waitFor(() => expect(harness.chrome.runtime.reload).toHaveBeenCalledOnce());

    finishDelivery({ ok: false });
    await relay;
  });

  it("ignores invalid broker targets without recording or reloading", async () => {
    const harness = createHarness({
      brokerPayload: {
        schemaVersion: 1,
        ok: true,
        targetSourceMarker: "sha256:not-valid",
      },
    });
    await vi.waitFor(() => expect(harness.fetchBroker).toHaveBeenCalled());
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
    expect(harness.localStore).toEqual({});
  });

  it("treats broker fetch failure as a quiet no-op", async () => {
    const harness = createHarness({ fetchError: new Error("broker offline") });
    await vi.waitFor(() => expect(harness.fetchBroker).toHaveBeenCalled());
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
    expect(harness.localStore).toEqual({});
  });

  it("fetches the one approved fixture only for its ready muted speaker bridge", async () => {
    const fixtureBytes = Uint8Array.from({ length: 44 }, (_, index) => index);
    const harness = createHarness({
      fixtureBytes,
      bridgeRuns: [
        {
          runId: "visible-speaker-test",
          mode: "speaker",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          state: "ready",
          sessionId: null,
          expectedSequence: 1,
          previousMuted: false,
          muteVerified: true,
          muteOwned: true,
          error: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
        },
      ],
    });
    const result = await harness.dispatch(
      {
        type: "DEV_ACTION_FIXTURE_GET",
        contentSourceMarker: CURRENT_SOURCE_MARKER,
        expectedSha256: "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
        runId: "visible-speaker-test",
      },
      {
        id: "usefulnote-test-extension",
        frameId: 0,
        url: "https://meet.google.com/abc-defg-hij",
        tab: { id: 42, url: "https://meet.google.com/abc-defg-hij" },
      },
    );
    expect(result).toMatchObject({
      ok: true,
      sourceMarker: CURRENT_SOURCE_MARKER,
      sha256: "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
      bytes: 44,
    });
    expect(Buffer.from(result.wavBase64, "base64")).toEqual(Buffer.from(fixtureBytes));
    expect(harness.fetchBroker).toHaveBeenCalledWith(
      "http://127.0.0.1:43128/v1/approved-action-fixture.wav",
      expect.objectContaining({
        cache: "no-store",
        credentials: "omit",
        method: "GET",
        redirect: "error",
      }),
    );
  });

  it("rejects unapproved fixture requests and byte drift", async () => {
    const bridgeRun = {
      runId: "visible-speaker-test",
      mode: "speaker",
      tabId: 42,
      meetingCode: "abc-defg-hij",
      state: "ready",
      sessionId: null,
      expectedSequence: 1,
      previousMuted: false,
      muteVerified: true,
      muteOwned: true,
      error: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    };
    const sender = {
      id: "usefulnote-test-extension",
      frameId: 0,
      url: "https://meet.google.com/abc-defg-hij",
      tab: { id: 42, url: "https://meet.google.com/abc-defg-hij" },
    };
    const harness = createHarness({
      bridgeRuns: [bridgeRun],
      fixtureDigestSha256: "0".repeat(64),
    });
    await expect(
      harness.dispatch(
        {
          type: "DEV_ACTION_FIXTURE_GET",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          expectedSha256: "1".repeat(64),
          runId: bridgeRun.runId,
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "approved_fixture_invalid_request" });

    await expect(
      harness.dispatch(
        {
          type: "DEV_ACTION_FIXTURE_GET",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          expectedSha256: "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
          runId: bridgeRun.runId,
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "approved_fixture_not_ready" });
  });
});
