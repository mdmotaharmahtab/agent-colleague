import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const generalMeetingFixture = JSON.parse(
  readFileSync(
    new URL(
      "../tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const Meet = globalThis.UsefulNoteMeet;
const SttState = globalThis.UsefulNoteSttState;
const currentSourceMarkerMatch = backgroundSource.match(
  /const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/,
);
const CURRENT_SOURCE_MARKER = `sha256:${currentSourceMarkerMatch?.[1] || currentSourceMarkerMatch?.[2]}`;
const TARGET_SOURCE_MARKER = `sha256:${"1".repeat(64)}`;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function createHarness(options = {}) {
  const store = options.store || {};
  const localStore = options.localStore || {};
  const runtimeListeners = [];
  const removedListeners = [];
  const updatedListeners = [];
  const offscreenMessages = [];
  const tabMessages = [];
  let nextTabId = 900;
  const createdTabs = [];
  const alarmListeners = [];
  const tabStates = new Map(
    (
      options.tabs || [
        {
          id: 42,
          url: "https://meet.google.com/abc-defg-hij",
          mutedInfo: { muted: false, extensionId: null },
        },
        {
          id: 77,
          url: "https://meet.google.com/xyz-abcd-efg",
          mutedInfo: { muted: false, extensionId: null },
        },
      ]
    ).map((tab) => [tab.id, clone(tab)]),
  );
  let registeredScripts = clone(options.registeredScripts || []);
  let offscreenExists = Boolean(options.offscreenExists);
  let closeCount = 0;
  let randomByte = 0;

  const chrome = {
    runtime: {
      id: "usefulnote-test-extension",
      reload: vi.fn(),
      getContexts: vi.fn(async () => {
        if (options.getContexts) return options.getContexts(offscreenExists);
        return offscreenExists ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [];
      }),
      sendMessage: vi.fn(async (message) => {
        offscreenMessages.push(message);
        if (options.handleOffscreen) return options.handleOffscreen(message);
        if (message.type === "STATUS") {
          return { ok: true, session: options.offscreenSession || null };
        }
        return { ok: true, sessionId: message.sessionId };
      }),
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        },
      },
    },
    management: {
      getSelf: vi.fn(async () => {
        if (options.getSelf) return options.getSelf();
        return { installType: options.installType || "development" };
      }),
    },
    storage: {
      local: {
        get: vi.fn(async (fields) => {
          if (options.getLocal) return options.getLocal(fields);
          return Object.fromEntries(fields.map((field) => [field, localStore[field]]));
        }),
        set: vi.fn(async (value) => {
          Object.assign(localStore, clone(value));
        }),
      },
      session: {
        get: vi.fn(async (fields) =>
          Object.fromEntries(
            (fields || Object.keys(store)).map((field) => [field, clone(store[field])]),
          ),
        ),
        set: vi.fn(async (value) => {
          if (options.setSession) await options.setSession(value);
          for (const [field, storedValue] of Object.entries(value)) {
            store[field] = clone(storedValue);
          }
        }),
      },
    },
    offscreen: {
      createDocument: vi.fn(async () => {
        if (options.createOffscreen) await options.createOffscreen();
        offscreenExists = true;
      }),
      closeDocument: vi.fn(async () => {
        closeCount++;
        if (options.closeOffscreen) await options.closeOffscreen();
        offscreenExists = false;
      }),
    },
    tabs: {
      sendMessage: vi.fn(async (tabId, message) => {
        tabMessages.push({ tabId, message });
        if (options.handleTabMessage) return options.handleTabMessage(tabId, message);
        return { ok: true };
      }),
      create: vi.fn(async (createProperties) => {
        if (options.tabCreateFailures > 0) {
          options.tabCreateFailures -= 1;
          throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
        }
        const id = nextTabId++;
        // Meet's /new redirects to a fresh meeting code; the fake does the same.
        const url = /\/new$/.test(createProperties.url || "")
          ? "https://meet.google.com/abc-defg-hij"
          : createProperties.url;
        const tab = {
          id,
          url,
          windowId: Number.isSafeInteger(createProperties.windowId) ? createProperties.windowId : 1,
          active: createProperties.active !== false,
          mutedInfo: { muted: false, extensionId: null },
        };
        tabStates.set(id, clone(tab));
        createdTabs.push(clone(createProperties));
        return clone(tab);
      }),
      query: vi.fn(async (info = {}) => {
        const pattern = typeof info.url === "string" ? info.url.replace(/\*$/, "") : null;
        return [...tabStates.values()]
          .filter((tab) => !pattern || String(tab.url || "").startsWith(pattern))
          .map((tab) => clone(tab));
      }),
      get: vi.fn(async (tabId) => {
        if (!tabStates.has(tabId)) throw new Error("tab not found");
        return clone(tabStates.get(tabId));
      }),
      update: vi.fn(async (tabId, update) => {
        if (!tabStates.has(tabId)) throw new Error("tab not found");
        const tab = tabStates.get(tabId);
        if (typeof update.active === "boolean") tab.active = update.active;
        if (typeof update.muted === "boolean") {
          tab.mutedInfo = {
            muted: update.muted,
            extensionId: update.muted ? "usefulnote-test-extension" : null,
          };
        }
        return clone(tab);
      }),
      onRemoved: {
        addListener(listener) {
          removedListeners.push(listener);
        },
      },
      onUpdated: {
        addListener(listener) {
          updatedListeners.push(listener);
        },
      },
    },
    windows: {
      update: vi.fn(async () => ({})),
    },
    ...(options.alarms
      ? {
          alarms: {
            get: vi.fn(async () => null),
            create: vi.fn(async () => {}),
            onAlarm: {
              addListener(listener) {
                alarmListeners.push(listener);
              },
            },
          },
        }
      : {}),
    scripting: {
      getRegisteredContentScripts: vi.fn(async ({ ids }) =>
        clone(registeredScripts.filter((script) => ids.includes(script.id))),
      ),
      unregisterContentScripts: vi.fn(async ({ ids }) => {
        registeredScripts = registeredScripts.filter((script) => !ids.includes(script.id));
      }),
      registerContentScripts: vi.fn(async (scripts) => {
        registeredScripts.push(...clone(scripts));
      }),
    },
    tabCapture: {
      getMediaStreamId: vi.fn(async (request) => {
        if (options.getMediaStreamId) return options.getMediaStreamId(request);
        return "configured-stream-id";
      }),
    },
  };

  runBackgroundWorker({
    chrome,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    console,
    Date,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    crypto: options.crypto || {
      getRandomValues(bytes) {
        for (let index = 0; index < bytes.length; index++) {
          randomByte = (randomByte + 17) % 256;
          bytes[index] = randomByte;
        }
        return bytes;
      },
    },
    self: { UsefulNoteMeet: Meet, UsefulNoteSttState: SttState },
  });

  function dispatch(message, sender = {}) {
    return new Promise((resolve) => {
      const keepOpen = runtimeListeners[0](message, sender, resolve);
      if (!keepOpen) resolve(undefined);
    });
  }

  return {
    chrome,
    store,
    dispatch,
    createdTabs,
    alarmListeners,
    offscreenMessages,
    tabMessages,
    removedListeners,
    updatedListeners,
    tabStates,
    get registeredScripts() {
      return clone(registeredScripts);
    },
    get closeCount() {
      return closeCount;
    },
  };
}

function startPayload(overrides = {}) {
  return {
    sessionId: "session-current",
    tabId: 42,
    meetingCode: "abc-defg-hij",
    streamId: "stream-id",
    engines: ["deepgram"],
    keys: { deepgram: "secret" },
    ...overrides,
  };
}

function ready(message) {
  if (message.type === "STATUS") {
    return { ok: true, session: null };
  }
  if (message.type === "STOP") {
    return { ok: true, sessionId: message.sessionId };
  }
  if (message.type === "AUDIO_CHECK_CAPTURE") {
    return {
      ok: true,
      requestId: message.requestId,
      result: { state: "detected", durationMs: 1800, frameCount: 37, rms: 0.25 },
    };
  }
  if (message.type === "AUDIO_CHECK_CANCEL") {
    return { ok: true, requestId: message.requestId };
  }
  if (message.type === "BRIDGE_PCM") {
    return { ok: true, sessionId: message.sessionId, sequence: message.sequence };
  }
  return {
    ok: true,
    sessionId: message.sessionId,
    providers: Object.fromEntries(message.engines.map((engine) => [engine, { status: "ready" }])),
  };
}

function audioCheckPayload(overrides = {}) {
  return {
    requestId: "audio-check-current",
    tabId: 42,
    streamId: "audio-check-stream",
    ...overrides,
  };
}

function pageSender(overrides = {}) {
  const url = overrides.url || "https://meet.google.com/abc-defg-hij";
  return {
    id: overrides.id || "usefulnote-test-extension",
    frameId: overrides.frameId ?? 0,
    url,
    tab: {
      id: overrides.tabId ?? 42,
      url: overrides.tabUrl || url,
    },
  };
}

function acknowledgeListenerBridgeDrain(harness, sender, { runId, sessionId, finalSequence = 0 }) {
  return harness.dispatch(
    {
      type: "BRIDGE_STATUS",
      payload: {
        runId,
        mode: "listener",
        sessionId,
        state: "cleaned",
        finalSequence,
      },
    },
    sender,
  );
}

describe("background STT lifecycle", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.useRealTimers());

  it("reports the active exact-source marker only for a development install and a Meet sender", async () => {
    const development = createHarness();
    await expect(
      development.dispatch(
        {
          type: "DEV_RELOAD_STATUS",
          requestId: "reload-status-request-1",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER });

    const production = createHarness({ installType: "normal" });
    await expect(
      production.dispatch(
        {
          type: "DEV_RELOAD_STATUS",
          requestId: "reload-status-request-2",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_not_development" });
    expect(production.chrome.runtime.reload).not.toHaveBeenCalled();

    await expect(
      development.dispatch(
        {
          type: "DEV_RELOAD_STATUS",
          requestId: "reload-status-request-3",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
        },
        pageSender({ url: "https://example.com/abc-defg-hij" }),
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_invalid_request" });
  });

  it("fronts its own or the other UsefulNote Meet tab only for a development install and a Meet sender", async () => {
    const harness = createHarness();
    harness.chrome.tabs.query = vi.fn(async () => [
      { id: 42, windowId: 7, url: "https://meet.google.com/abc-defg-hij" },
      { id: 43, windowId: 7, url: "https://meet.google.com/abc-defg-hij" },
      { id: 44, windowId: 7, url: "https://meet.google.com/zzz-zzzz-zzz" },
      { id: 45, windowId: 8, url: "https://meet.google.com/abc-defg-hij" },
    ]);
    harness.chrome.windows = { update: vi.fn(async () => ({})) };
    const sender = pageSender();
    sender.tab.windowId = 7;

    await expect(
      harness.dispatch(
        {
          type: "DEV_TAB_ACTIVATE",
          requestId: "tab-activate-request-1",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          target: "self",
        },
        sender,
      ),
    ).resolves.toEqual({
      ok: true,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
      activatedTabId: 42,
      activatedTarget: "self",
    });
    expect(harness.chrome.tabs.update).toHaveBeenLastCalledWith(42, { active: true });

    harness.chrome.tabs.update.mockImplementationOnce(async (tabId, update) => ({
      id: tabId,
      ...update,
    }));
    await expect(
      harness.dispatch(
        {
          type: "DEV_TAB_ACTIVATE",
          requestId: "tab-activate-request-2",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          target: "other",
        },
        sender,
      ),
    ).resolves.toEqual({
      ok: true,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
      activatedTabId: 43,
      activatedTarget: "other",
    });
    expect(harness.chrome.tabs.update).toHaveBeenLastCalledWith(43, { active: true });
    expect(harness.chrome.windows.update).toHaveBeenLastCalledWith(7, { focused: true });

    await expect(
      harness.dispatch(
        {
          type: "DEV_TAB_ACTIVATE",
          requestId: "tab-activate-request-3",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          target: "everything",
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_invalid_request" });

    const production = createHarness({ installType: "normal" });
    await expect(
      production.dispatch(
        {
          type: "DEV_TAB_ACTIVATE",
          requestId: "tab-activate-request-4",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          target: "self",
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_not_development" });
    expect(production.chrome.tabs.update).not.toHaveBeenCalled();
  });

  it("acknowledges a one-time activation before scheduling one runtime reload", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const activationRequest = {
      type: "DEV_RELOAD_ACTIVATE",
      requestId: "reload-activation-request-1",
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    };
    const activation = await harness.dispatch(activationRequest, pageSender());
    expect(activation).toMatchObject({
      ok: true,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    });
    expect(activation.activationId).toMatch(/^[a-f0-9]{32}$/);
    expect(activation.activationToken).toMatch(/^[a-f0-9]{48}$/);

    const confirmation = {
      type: "DEV_RELOAD_CONFIRM",
      requestId: activationRequest.requestId,
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
      activationId: activation.activationId,
      activationToken: activation.activationToken,
    };
    await expect(harness.dispatch(confirmation, pageSender())).resolves.toEqual({
      ok: true,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
      activationId: activation.activationId,
      reloadAfterMs: 250,
    });
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
    await expect(harness.dispatch(confirmation, pageSender())).resolves.toEqual({
      ok: false,
      error: "dev_reload_activation_missing_or_used",
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(harness.chrome.runtime.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.chrome.runtime.reload).toHaveBeenCalledTimes(1);
  });

  it("fails closed for malformed, expired, cross-tab, and busy reload activation", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const base = {
      type: "DEV_RELOAD_ACTIVATE",
      requestId: "reload-activation-request-2",
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    };
    await expect(
      harness.dispatch({ ...base, targetSourceMarker: "bad" }, pageSender()),
    ).resolves.toEqual({ ok: false, error: "dev_reload_invalid_request" });

    const activation = await harness.dispatch(base, pageSender());
    await vi.advanceTimersByTimeAsync(8001);
    await expect(
      harness.dispatch(
        {
          type: "DEV_RELOAD_CONFIRM",
          requestId: base.requestId,
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          currentSourceMarker: CURRENT_SOURCE_MARKER,
          targetSourceMarker: TARGET_SOURCE_MARKER,
          activationId: activation.activationId,
          activationToken: activation.activationToken,
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_activation_expired" });

    const crossTab = await harness.dispatch(
      { ...base, requestId: "reload-activation-request-3" },
      pageSender(),
    );
    await expect(
      harness.dispatch(
        {
          type: "DEV_RELOAD_CONFIRM",
          requestId: "reload-activation-request-3",
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          currentSourceMarker: CURRENT_SOURCE_MARKER,
          targetSourceMarker: TARGET_SOURCE_MARKER,
          activationId: crossTab.activationId,
          activationToken: crossTab.activationToken,
        },
        pageSender({ tabId: 77, url: "https://meet.google.com/xyz-abcd-efg" }),
      ),
    ).resolves.toEqual({ ok: false, error: "dev_reload_invalid_request" });

    const busy = createHarness();
    await busy.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "reload-busy-run", mode: "listener", state: "hooked" },
      },
      pageSender(),
    );
    await expect(busy.dispatch(base, pageSender())).resolves.toEqual({
      ok: false,
      error: "dev_reload_busy",
    });
    expect(busy.chrome.runtime.reload).not.toHaveBeenCalled();
  });

  it("registers the exact inert MAIN-world document-start bridge idempotently", async () => {
    const harness = createHarness({
      registeredScripts: [
        {
          id: "usefulnote-meet-audio-bridge",
          matches: ["https://meet.google.com/*"],
          js: ["wrong.js"],
          runAt: "document_idle",
          world: "ISOLATED",
          persistAcrossSessions: true,
        },
      ],
    });

    await expect(harness.dispatch({ type: "BRIDGE_ENSURE_REGISTERED" })).resolves.toMatchObject({
      ok: true,
      status: "registered",
    });
    expect(harness.registeredScripts).toEqual([
      {
        id: "usefulnote-meet-audio-bridge",
        matches: ["https://meet.google.com/*"],
        js: ["src/meet-audio-bridge.js"],
        runAt: "document_start",
        world: "MAIN",
        persistAcrossSessions: false,
      },
    ]);
    const registerCalls = harness.chrome.scripting.registerContentScripts.mock.calls.length;
    await harness.dispatch({ type: "BRIDGE_ENSURE_REGISTERED" });
    expect(harness.chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(registerCalls);
  });

  it("starts configured providers from an owned listener bridge without tabCapture", async () => {
    const harness = createHarness({
      localStore: { openaiKey: "openai-unit-secret" },
      handleOffscreen: async (message) => ready(message),
    });
    const sender = pageSender();
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "listener-run", mode: "listener", state: "hooked" },
        },
        sender,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { state: "ready", mode: "listener" } });

    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "bridge-session", engineSetting: "openai" },
      },
      sender,
    );
    expect(started).toMatchObject({
      ok: true,
      session: {
        sessionId: "bridge-session",
        inputKind: "meet-page-pcm16",
        status: "running",
      },
    });
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
    const offscreenStart = harness.offscreenMessages.find((message) => message.type === "START");
    expect(offscreenStart).toMatchObject({
      bridgeInput: true,
      bridgeRunId: "listener-run",
      streamId: null,
      sessionId: "bridge-session",
      keys: { openai: "openai-unit-secret" },
    });
    expect(harness.tabMessages).toContainEqual({
      tabId: 42,
      message: {
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "bridge-session",
          state: "start",
        },
      },
    });

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: {
            runId: "listener-run",
            mode: "listener",
            sessionId: "bridge-session",
            state: "running",
          },
        },
        sender,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { state: "running" } });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PCM",
          payload: {
            runId: "listener-run",
            sessionId: "bridge-session",
            sequence: 1,
            sampleRate: 48000,
            pcmBase64: "AAAA",
          },
        },
        sender,
      ),
    ).resolves.toEqual({ ok: true, sequence: 1 });
    expect(harness.store.meetAudioBridgeRuns[0]).toMatchObject({
      runId: "listener-run",
      sessionId: "bridge-session",
      expectedSequence: 2,
      state: "running",
    });
    await harness.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "bridge-session",
      payload: { provider: "openai", text: "bridge transcript", isFinal: true },
    });
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      transcripts: {
        openai: {
          segments: [{ inputSource: { kind: "meet-page-pcm16", tabId: 42 } }],
        },
      },
    });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PCM",
          payload: {
            runId: "listener-run",
            sessionId: "bridge-session",
            sequence: 3,
            sampleRate: 48000,
            pcmBase64: "AAAA",
          },
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "bridge_sequence_invalid" });
    expect(
      harness.offscreenMessages.filter((message) => message.type === "BRIDGE_PCM"),
    ).toHaveLength(1);
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "stopped",
      running: false,
    });
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, sender)).resolves.toMatchObject({
      runs: [],
    });
  });

  it("acknowledges the terminal listener sequence only after queued PCM and stops afterward", async () => {
    const pcmAck = deferred();
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => {
        if (message.type === "BRIDGE_PCM") return pcmAck.promise;
        return ready(message);
      },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "drain-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "drain-session", engineSetting: "deepgram" },
      },
      owner,
    );
    const pcm = harness.dispatch(
      {
        type: "BRIDGE_PCM",
        payload: {
          runId: "drain-listener",
          sessionId: "drain-session",
          sequence: 1,
          sampleRate: 48000,
          pcmBase64: "AAAA",
        },
      },
      owner,
    );
    await vi.waitFor(() =>
      expect(harness.offscreenMessages.some((message) => message.type === "BRIDGE_PCM")).toBe(true),
    );

    let drainSettled = false;
    const drain = acknowledgeListenerBridgeDrain(harness, owner, {
      runId: "drain-listener",
      sessionId: "drain-session",
      finalSequence: 1,
    }).then((result) => {
      drainSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drainSettled).toBe(false);
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(false);

    pcmAck.resolve({ ok: true, sessionId: "drain-session", sequence: 1 });
    await expect(pcm).resolves.toEqual({ ok: true, sequence: 1 });
    await expect(drain).resolves.toMatchObject({
      ok: true,
      drain: { finalSequence: 1, deliveredSequence: 1 },
      bridge: { state: "cleaned", drainVerified: true },
    });
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(false);

    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, owner)).resolves.toMatchObject({
      ok: true,
      session: { status: "stopped", running: false },
    });
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(true);
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, owner)).resolves.toMatchObject({
      runs: [],
    });
  });

  it("fails a mismatched terminal sequence visibly and still releases the owned session", async () => {
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "mismatch-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "mismatch-session", engineSetting: "deepgram" },
      },
      owner,
    );

    const drain = await acknowledgeListenerBridgeDrain(harness, owner, {
      runId: "mismatch-listener",
      sessionId: "mismatch-session",
      finalSequence: 1,
    });
    expect(drain).toMatchObject({
      ok: false,
      error: "bridge_drain_incomplete",
      drainError: "bridge_sequence_invalid",
      bridge: { state: "error", drainVerified: false },
    });
    await expect(
      harness.dispatch(
        {
          type: "STT_STOP_OWNED",
          bridgeDrainFailure: {
            runId: "mismatch-listener",
            sessionId: "mismatch-session",
            error: "bridge_sequence_invalid",
          },
        },
        owner,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: "bridge_drain_incomplete",
      session: { status: "error", running: false },
    });
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(true);
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, owner)).resolves.toMatchObject({
      runs: [],
    });
  });

  it("bounds a stuck background PCM drain and cleans the owned session with an explicit error", async () => {
    vi.useFakeTimers();
    const pcmAck = deferred();
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => {
        if (message.type === "BRIDGE_PCM") return pcmAck.promise;
        return ready(message);
      },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "timeout-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "timeout-session", engineSetting: "deepgram" },
      },
      owner,
    );
    const pcm = harness.dispatch(
      {
        type: "BRIDGE_PCM",
        payload: {
          runId: "timeout-listener",
          sessionId: "timeout-session",
          sequence: 1,
          sampleRate: 48000,
          pcmBase64: "AAAA",
        },
      },
      owner,
    );
    await vi.waitFor(() =>
      expect(harness.offscreenMessages.some((message) => message.type === "BRIDGE_PCM")).toBe(true),
    );

    const drain = acknowledgeListenerBridgeDrain(harness, owner, {
      runId: "timeout-listener",
      sessionId: "timeout-session",
      finalSequence: 1,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(15001);
    await expect(drain).resolves.toMatchObject({
      ok: false,
      error: "bridge_drain_incomplete",
      drainError: "bridge_drain_timeout",
      bridge: { state: "error", drainVerified: false },
    });
    await expect(
      harness.dispatch(
        {
          type: "STT_STOP_OWNED",
          bridgeDrainFailure: {
            runId: "timeout-listener",
            sessionId: "timeout-session",
            error: "bridge_drain_timeout",
          },
        },
        owner,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: "bridge_drain_incomplete",
      session: { status: "error", running: false },
    });
    pcmAck.resolve({ ok: true, sessionId: "timeout-session", sequence: 1 });
    await expect(pcm).resolves.toEqual({ ok: false, error: "bridge_drain_incomplete" });
  });

  it("runs a direct action route, serializes natural Meet chat, deduplicates it, and retains completion", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) => {
        if (message.type === "START") {
          return {
            ok: true,
            sessionId: message.sessionId,
            providers: {},
            action: {
              status: "ready",
              routeId: message.action.routeId,
              taskKind: message.action.taskKind,
              runId: message.action.runId,
              inputSampleRate: 24000,
            },
          };
        }
        return ready(message);
      },
      handleTabMessage: async (_tabId, message) => {
        if (message.type === "POST_CHAT") {
          return {
            ok: true,
            method: "button",
            eventId: message.eventId,
            postedAtMs: Date.now(),
          };
        }
        return { ok: true };
      },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-run", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "action-session",
          engineSetting: "openai-live-delegated",
          fixtureId: "natural-named-action-meeting-v2",
        },
      },
      owner,
    );
    expect(started).toMatchObject({
      ok: true,
      session: {
        mode: "action",
        action: { routeId: "openai-live-delegated", status: "running" },
      },
    });
    const actionStart = harness.offscreenMessages.find((message) => message.type === "START");
    expect(actionStart).toMatchObject({
      engines: [],
      keys: {},
      action: {
        routeId: "openai-live-delegated",
        taskKind: "action_item",
        relayUrl: "ws://127.0.0.1:43127/v1/action",
        fixtureId: "natural-named-action-meeting-v2",
        decisionAnchor: { endMs: 77020 },
      },
    });
    expect(JSON.stringify(actionStart.action)).not.toMatch(/api.?key|authorization|secret/i);
    expect(actionStart.action).not.toHaveProperty("sourceAudioStartedAtMs");
    const runId = actionStart.action.runId;
    await harness.dispatch(
      {
        type: "ACTION_RELAY_EVENT",
        sessionId: "action-session",
        payload: {
          version: 1,
          runId,
          sessionId: "action-session",
          eventId: "action-ready-1",
          atMs: Date.now(),
          type: "ready",
          routeId: "openai-live-delegated",
          taskKind: "action_item",
          inputSampleRate: 24000,
          model: "gpt-live-1",
          backendModel: "gpt-5.5",
        },
      },
      {},
    );
    const toolEvent = {
      version: 1,
      runId,
      sessionId: "action-session",
      eventId: "tool-execution-1",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "tool_execution",
        name: "upsert_action_item",
        relatedCallId: "call-1",
        committedAtMs: Date.now(),
        mutationApplied: true,
        resultCode: "action_committed",
      },
    };
    await harness.dispatch(
      {
        type: "ACTION_RELAY_EVENT",
        sessionId: "action-session",
        payload: {
          ...toolEvent,
          eventId: "tool-received-1",
          event: {
            type: "provider",
            data: { type: "tool.call.completed", correlation: { callId: "call-1" } },
          },
        },
      },
      {},
    );
    const acknowledgement = {
      version: 1,
      runId,
      sessionId: "action-session",
      eventId: "communication-ack-1",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "communication",
        kind: "acknowledgement",
        text: "Yes, I will update the migration checklist for Friday.",
        intent: {
          request_id: "action-meeting-v1-checklist",
          title: "Update the migration checklist",
          owner: "Jon",
          due_date: "2026-09-18",
        },
        relatedCallId: "call-1",
        requiresDeliveryReceipt: true,
      },
    };
    await harness.dispatch(
      { type: "ACTION_RELAY_EVENT", sessionId: "action-session", payload: acknowledgement },
      {},
    );
    await harness.dispatch(
      { type: "ACTION_RELAY_EVENT", sessionId: "action-session", payload: acknowledgement },
      {},
    );
    await harness.dispatch(
      {
        type: "ACTION_RELAY_EVENT",
        sessionId: "action-session",
        payload: { ...acknowledgement, eventId: "communication-ack-same-text-2" },
      },
      {},
    );
    expect(
      harness.offscreenMessages.some(
        (message) =>
          message.type === "ACTION_COMMUNICATION_DELIVERED" &&
          message.eventId === "communication-ack-same-text-2",
      ),
    ).toBe(true);
    const duplicateReceipt = harness.offscreenMessages.find(
      (message) =>
        message.type === "ACTION_COMMUNICATION_DELIVERED" &&
        message.eventId === "communication-ack-same-text-2",
    );
    expect(duplicateReceipt.deliveredAtMs).toEqual(expect.any(Number));
    expect(harness.tabMessages.filter((entry) => entry.message.type === "POST_CHAT")).toHaveLength(
      1,
    );
    expect(
      harness.tabMessages.find((entry) => entry.message.eventId === "communication-ack-1"),
    ).toMatchObject({
      tabId: 42,
      message: {
        eventId: "communication-ack-1",
        text: "Yes, I will update the migration checklist for Friday.",
      },
    });
    expect(
      harness.offscreenMessages.filter(
        (message) =>
          message.type === "ACTION_COMMUNICATION_DELIVERED" &&
          message.eventId === "communication-ack-1",
      ).length,
    ).toBeGreaterThanOrEqual(1);

    await harness.dispatch(
      { type: "ACTION_RELAY_EVENT", sessionId: "action-session", payload: toolEvent },
      {},
    );

    const completionCommunication = {
      version: 1,
      runId,
      sessionId: "action-session",
      eventId: "communication-complete-1",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "I added the migration checklist action for Jon, due Friday, September eighteenth.",
        relatedCallId: "call-1",
        verifiedResult: {
          request_id: "action-meeting-v1-checklist",
          title: "Update the migration checklist",
          owner: "Jon",
          due_date: "2026-09-18",
        },
        requiresDeliveryReceipt: true,
      },
    };
    await harness.dispatch(
      {
        type: "ACTION_RELAY_EVENT",
        sessionId: "action-session",
        payload: completionCommunication,
      },
      {},
    );
    await harness.dispatch(
      {
        type: "ACTION_RELAY_EVENT",
        sessionId: "action-session",
        payload: {
          version: 1,
          runId,
          sessionId: "action-session",
          eventId: "action-complete-1",
          atMs: Date.now(),
          type: "complete",
          snapshot: { counters: { mutationsCommitted: 1 } },
        },
      },
      {},
    );
    await expect(
      acknowledgeListenerBridgeDrain(harness, owner, {
        runId: "listener-run",
        sessionId: "action-session",
      }),
    ).resolves.toMatchObject({ ok: true, bridge: { drainVerified: true } });
    await harness.dispatch({ type: "STT_STOP_OWNED" }, owner);
    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action).toMatchObject({
      routeId: "openai-live-delegated",
      model: "gpt-live-1",
      backendModel: "gpt-5.5",
      status: "complete",
      counters: { delivered: 2 },
      snapshot: { counters: { mutationsCommitted: 1 } },
    });
    expect(retained.action.communications.map((entry) => entry.status)).toEqual([
      "delivered",
      "delivered",
    ]);
    expect(retained.action.communications[0]).toMatchObject({
      visible: true,
      intent: {
        request_id: "action-meeting-v1-checklist",
        title: "Update the migration checklist",
        owner: "Jon",
        due_date: "2026-09-18",
      },
      deliveredAtMs: expect.any(Number),
    });
    expect(retained.action.communications[1].verifiedResult).toEqual({
      request_id: "action-meeting-v1-checklist",
      title: "Update the migration checklist",
      owner: "Jon",
      due_date: "2026-09-18",
    });
  });

  it("uses the fixed summary contract and verifies summary results separately from actions", async () => {
    const summary = {
      request_id: "natural-named-action-meeting-v2-summary",
      overview: { topic: "Migration readiness for the demo" },
      decisions: [
        { topic: "Update the migration checklist", outcome: "action_finalized" },
        { topic: "Finance renewal follow-up", outcome: "unresolved" },
      ],
      actions: [
        {
          title: "Update the migration checklist",
          owner: "Jon",
          due_date: "2026-09-18",
        },
      ],
      unresolved_items: [
        { topic: "Finance renewal follow-up", missing_fields: ["owner", "due_date"] },
      ],
      non_actions: [
        {
          title: "Update the migration checklist",
          proposed_owner: "Priya",
          proposed_due_date: "2026-09-17",
          reason: "tentative_superseded",
        },
        {
          title: "Open a design ticket",
          proposed_owner: "",
          proposed_due_date: "",
          reason: "hypothetical",
        },
      ],
    };
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? {
              ok: true,
              method: "button",
              eventId: message.eventId,
              postedAtMs: Date.now(),
            }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "summary-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "summary-session",
          engineSetting: "openai-live-delegated",
          taskKind: "meeting_summary",
          fixtureId: "natural-named-summary-meeting-v1",
        },
      },
      owner,
    );
    expect(started).toMatchObject({
      ok: true,
      session: { action: { taskKind: "meeting_summary", status: "running" } },
    });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({
      taskKind: "meeting_summary",
      fixtureId: "natural-named-summary-meeting-v1",
      decisionAnchor: { endMs: 104670 },
      allowedCalls: [summary],
    });
    const runId = start.action.runId;
    const relay = async (payload) =>
      harness.dispatch({ type: "ACTION_RELAY_EVENT", sessionId: "summary-session", payload });
    await relay({
      version: 1,
      runId,
      sessionId: "summary-session",
      eventId: "summary-ready",
      atMs: Date.now(),
      type: "ready",
      routeId: "openai-live-delegated",
      taskKind: "meeting_summary",
      inputSampleRate: 24_000,
      model: "gpt-live-1",
      backendModel: "gpt-5.5",
    });
    await relay({
      version: 1,
      runId,
      sessionId: "summary-session",
      eventId: "summary-commit",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "tool_execution",
        name: "create_meeting_summary",
        relatedCallId: "summary-call",
        committedAtMs: Date.now(),
        mutationApplied: true,
        resultCode: "summary_committed",
      },
    });
    await relay({
      version: 1,
      runId,
      sessionId: "summary-session",
      eventId: "summary-completion",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "Here's the recap: Jon owns the checklist update, while Finance remains open.",
        relatedCallId: "summary-call",
        verifiedResult: summary,
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      version: 1,
      runId,
      sessionId: "summary-session",
      eventId: "wrong-action-completion",
      atMs: Date.now(),
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "I recorded the action.",
        verifiedResult: summary.actions[0],
        requiresDeliveryReceipt: true,
      },
    });

    expect(harness.tabMessages.filter((entry) => entry.message.type === "POST_CHAT")).toHaveLength(
      1,
    );
    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.taskKind).toBe("meeting_summary");
    expect(retained.action.communications.map((entry) => entry.status)).toEqual([
      "delivered",
      "failed",
    ]);
  });

  it("runs the fixed spending-demo contract and reports only the app-verified artifact", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? {
              ok: true,
              method: "button",
              eventId: message.eventId,
              postedAtMs: Date.now(),
            }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
          fixtureId: "un276-spending-model-plan-v1",
        },
      },
      owner,
    );
    expect(started).toMatchObject({
      ok: true,
      session: { action: { taskKind: "safe_local_tools", status: "running" } },
    });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start).toMatchObject({ engines: [], keys: {} });
    expect(start.action).toMatchObject({
      taskKind: "safe_local_tools",
      fixtureId: "un276-spending-model-plan-v1",
      decisionAnchor: {
        endMs: 106046.5,
        progressive: [
          { id: "search-request", tool: "search_project_files", endMs: 21579.875 },
          { id: "base-platform-commit", tool: "write_rows", endMs: 39147.5 },
          { id: "usage-initial-commit", tool: "write_rows", endMs: 44960.375 },
          {
            id: "implementation-commit",
            tool: "write_rows",
            endMs: 59803.188,
          },
          {
            id: "usage-final-correction-and-share",
            tool: "write_rows",
            endMs: 106046.5,
          },
        ],
      },
      allowedCalls: [],
      applicationContext: {
        meetingDate: "2026-09-13",
        participantNames: ["Maya", "Jon", "Priya"],
      },
    });
    expect(JSON.stringify(start)).not.toMatch(/api.?key|authorization|secret/i);

    const runId = start.action.runId;
    const relay = (payload) =>
      harness.dispatch({ type: "ACTION_RELAY_EVENT", sessionId: "un276-session", payload });
    const base = {
      version: 1,
      runId,
      sessionId: "un276-session",
      atMs: Date.now(),
    };
    await relay({
      ...base,
      eventId: "un276-ready",
      type: "ready",
      routeId: "openai-realtime-direct",
      taskKind: "safe_local_tools",
      inputSampleRate: 24_000,
      model: "gpt-realtime-2.1",
    });
    await relay({
      ...base,
      eventId: "un276-provider-call",
      type: "event",
      event: {
        type: "provider",
        data: { type: "tool.call.completed", correlation: { callId: "workbook-call-1" } },
      },
    });
    const searchMatches = [
      { path: "tools/meeting-eval/fixtures/un276-spending-model-plan-v1.json", lineNumber: 1 },
    ];
    const searchDigest = `sha256:${"d".repeat(64)}`;
    await relay({
      ...base,
      eventId: "un276-search-result",
      type: "event",
      event: {
        type: "provider",
        data: {
          type: "tool.result.sent",
          name: "search_project_files",
          execution: {
            ok: true,
            mutationApplied: false,
            result: {
              code: "capability_verified",
              capabilityId: "project.search",
              applicationInvocationId: "un276:0123456789ab:0001",
              value: {
                query: "latest spending model assumptions",
                matches: searchMatches,
              },
              verification: { ok: true, resultCount: 1, digest: searchDigest },
            },
          },
        },
      },
    });
    await relay({
      ...base,
      eventId: "un276-clarification",
      type: "event",
      event: {
        type: "communication",
        kind: "clarification",
        text: "Should I keep the workbook in the approved project output folder?",
        intent: "clarify_action",
        requestedFields: ["output_location"],
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "un276-ack",
      type: "event",
      event: {
        type: "communication",
        kind: "acknowledgement",
        text: "Yes, I’ll create the spending-model workbook and keep it updated as the details settle.",
        intent: "upsert_spending_model_component",
        relatedCallId: "workbook-call-1",
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "un276-robotic-update",
      type: "event",
      event: {
        type: "communication",
        kind: "update",
        text: "Still working on row two.",
        requiresDeliveryReceipt: true,
      },
    });

    const path =
      "outputs/un-276/un276-0123456789abcdef01234567/Spending Model Tracker.revision-0006.xlsx";
    const sha256 = "a".repeat(64);
    const verificationDigest = `sha256:${"b".repeat(64)}`;
    const verifiedResult = {
      path,
      bytes: 5_123,
      sha256,
      revision: 6,
      rowCount: 3,
      verificationDigest,
    };
    await relay({
      ...base,
      eventId: "un276-finalization-without-app-id",
      type: "event",
      event: {
        type: "tool_execution",
        source: "application_finalization",
        name: "upsert_spending_model_component",
        committedAtMs: Date.now(),
        mutationApplied: true,
        resultCode: "capability_verified",
        verification: {
          ok: true,
          path,
          bytes: 5_123,
          sha256,
          rowCount: 3,
          digest: verificationDigest,
        },
      },
    });
    await relay({
      ...base,
      eventId: "un276-completion-without-app-id",
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "I created the spending-model workbook.",
        intent: "upsert_spending_model_component",
        verifiedResult,
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "un276-finalization",
      type: "event",
      event: {
        type: "tool_execution",
        source: "application_finalization",
        name: "upsert_spending_model_component",
        applicationInvocationId: "un276:0123456789ab:0006",
        committedAtMs: Date.now(),
        mutationApplied: true,
        resultCode: "capability_verified",
        verification: {
          ok: true,
          path,
          bytes: 5_123,
          sha256,
          rowCount: 3,
          digest: verificationDigest,
        },
      },
    });
    await relay({
      ...base,
      eventId: "un276-completion",
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: `I created the spending-model workbook here: ${path}. I applied the final corrections and verified the saved file.`,
        intent: "upsert_spending_model_component",
        verifiedResult,
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "un276-forged-completion",
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "I created another workbook.",
        intent: "upsert_spending_model_component",
        verifiedResult: { ...verifiedResult, sha256: "c".repeat(64) },
        requiresDeliveryReceipt: true,
      },
    });

    expect(
      harness.tabMessages
        .filter((entry) => entry.message.type === "POST_CHAT")
        .map((entry) => entry.message.text),
    ).toEqual([
      "Should I keep the workbook in the approved project output folder?",
      "Yes, I’ll create the spending-model workbook and keep it updated as the details settle.",
      `I created the spending-model workbook here: ${path}. I applied the final corrections and verified the saved file.`,
    ]);
    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.taskKind).toBe("safe_local_tools");
    expect(retained.action.communications.map((entry) => entry.status)).toEqual([
      "delivered",
      "delivered",
      "failed",
      "delivered",
      "failed",
    ]);
    expect(retained.action.communications[2].error).toMatch(/^completion_before_commit/);
    expect(retained.action.communications[3].verifiedResult).toEqual(verifiedResult);
    expect(retained.action.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            applicationInvocationId: "un276:0123456789ab:0006",
          }),
        }),
      ]),
    );
    expect(
      harness.offscreenMessages.some(
        (message) =>
          message.type === "ACTION_COMMUNICATION_DELIVERED" &&
          message.eventId === "un276-clarification",
      ),
    ).toBe(true);
    await expect(
      acknowledgeListenerBridgeDrain(harness, owner, {
        runId: "un276-listener",
        sessionId: "un276-session",
      }),
    ).resolves.toMatchObject({ ok: true, bridge: { drainVerified: true } });
    const stopped = await harness.dispatch({ type: "STT_STOP_OWNED" }, owner);
    expect(stopped).toMatchObject({ ok: true, session: { status: "stopped", running: false } });
    expect(
      harness.offscreenMessages.some(
        (message) => message.type === "STOP" && message.sessionId === "un276-session",
      ),
    ).toBe(true);
  });

  it("starts the selectable natural spending-demo candidate with lead-in corrected anchors and the John alias", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-natural-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-natural-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
          fixtureId: "un276-natural-spending-v1",
        },
      },
      owner,
    );
    expect(started).toMatchObject({
      ok: true,
      session: { action: { taskKind: "safe_local_tools", status: "running" } },
    });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({
      taskKind: "safe_local_tools",
      fixtureId: "un276-natural-spending-v1",
      // WAV-relative alignment anchors minus the measured 94.792 ms lead-in.
      decisionAnchor: {
        endMs: 106_160.208,
        progressive: [
          { id: "search-request", tool: "search_project_files", endMs: 19_700.208 },
          {
            id: "base-platform-commit",
            tool: "write_rows",
            endMs: 45_440.208,
          },
          {
            id: "usage-initial-commit",
            tool: "write_rows",
            endMs: 55_280.208,
          },
          {
            id: "implementation-commit",
            tool: "write_rows",
            endMs: 72_700.208,
          },
          {
            id: "usage-final-correction-and-share",
            tool: "write_rows",
            endMs: 106_160.208,
          },
        ],
      },
      allowedCalls: [],
      applicationContext: {
        meetingDate: "2026-09-14",
        participantNames: ["Maya", "Priya", "John"],
        assistantAlias: "John",
      },
    });
    expect(start.action.decisionAnchor.progressive).toHaveLength(5);
    expect(JSON.stringify(start)).not.toMatch(/api.?key|authorization|secret/i);
  });

  it("starts a live session when no fixture is named and rejects an unknown fixture", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-default-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    expect(
      await harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: {
            sessionId: "un276-unknown-session",
            engineSetting: "openai-realtime-direct",
            taskKind: "safe_local_tools",
            fixtureId: "un276-natural-spending-v2",
          },
        },
        owner,
      ),
    ).toMatchObject({ ok: false, error: "invalid_action_fixture" });
    expect(
      await harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: {
            sessionId: "companion-live-session",
            engineSetting: "openai-realtime-direct",
            taskKind: "general_meeting_companion",
          },
        },
        owner,
      ),
    ).toMatchObject({ ok: false, error: "action_fixture_required" });
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-live-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
        },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({
      mode: "live",
      taskKind: "safe_local_tools",
      applicationContext: { participantNames: ["John"], assistantAlias: "John" },
    });
    expect(start.action.applicationContext.meetingDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(start.action).not.toHaveProperty("fixtureId");
    expect(start.action).not.toHaveProperty("decisionAnchor");
    expect(start.action).not.toHaveProperty("allowedCalls");
  });

  it("gives a teammate seat's live session the seat's own name, not John's", async () => {
    const harness = createHarness({
      localStore: { seatIdentity: "alex-morgan" },
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "seat-live-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "seat-live-session",
          engineSetting: "openai-live-delegated",
          taskKind: "action_item",
        },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({
      mode: "live",
      applicationContext: { participantNames: ["Alex Morgan"], assistantAlias: "Alex Morgan" },
    });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state.action.applicationContext).toEqual(start.action.applicationContext);
  });

  it("confirms in chat any action John actually recorded in a live meeting, and nothing else", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? { ok: true, method: "button", eventId: message.eventId, postedAtMs: Date.now() }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "live-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "live-session", engineSetting: "openai-live-delegated" },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({ mode: "live", taskKind: "action_item" });
    const runId = start.action.runId;
    const recorded = {
      request_id: "live-1a2b3c4d5e6f7a8b",
      title: "Book the venue for the offsite",
      owner: "Sam",
      due_date: "2026-12-03",
    };
    let sequence = 0;
    const relay = (event) =>
      harness.dispatch(
        {
          type: "ACTION_RELAY_EVENT",
          sessionId: "live-session",
          payload: {
            version: 1,
            runId,
            sessionId: "live-session",
            eventId: `live-event-${(sequence += 1)}`,
            atMs: Date.now(),
            type: "event",
            event,
          },
        },
        {},
      );
    await relay({
      type: "provider",
      data: { type: "tool.call.completed", correlation: { callId: "call-live" } },
    });
    await relay({
      type: "tool_call_received",
      name: "upsert_action_item",
      relatedCallId: "call-live",
      arguments: recorded,
    });
    await relay({
      type: "tool_execution",
      name: "upsert_action_item",
      relatedCallId: "call-live",
      committedAtMs: Date.now(),
      mutationApplied: true,
      resultCode: "action_committed",
    });
    const completion = (text, verifiedResult, relatedCallId) =>
      relay({
        type: "communication",
        kind: "completion",
        text,
        relatedCallId,
        verifiedResult,
        requiresDeliveryReceipt: true,
      });
    await completion("I added “Book the venue for the offsite” for Sam.", recorded, "call-live");
    await completion(
      "I added “Order lunch” for Sam.",
      { ...recorded, request_id: "live-0f0f0f0f0f0f0f0f", title: "Order lunch" },
      "call-unrecorded",
    );

    const posted = harness.tabMessages
      .filter((entry) => entry.message.type === "POST_CHAT")
      .map((entry) => entry.message.text);
    expect(posted).toEqual(["I added “Book the venue for the offsite” for Sam."]);
    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state.action.fixtureId).toBeNull();
    expect(state.action.communications.map((entry) => entry.status)).toEqual([
      "delivered",
      "failed",
    ]);

    // Late in a long meeting the recorded call has scrolled out of the event
    // window; its receipt still lets the confirmation through.
    const early = { ...recorded, request_id: "live-1111222233334444", title: "Send the agenda" };
    await relay({
      type: "provider",
      data: { type: "tool.call.completed", correlation: { callId: "call-early" } },
    });
    await relay({
      type: "tool_call_received",
      name: "upsert_action_item",
      relatedCallId: "call-early",
      arguments: early,
    });
    for (let index = 0; index < 300; index += 1) {
      await relay({
        type: "provider",
        data: { type: "input.transcript", text: `line ${index}`, isFinal: true },
      });
    }
    const late = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(late.action.events.some((record) => record.event?.type === "tool_call_received")).toBe(
      false,
    );
    await completion("I added “Send the agenda” for Sam.", early, "call-early");
    expect(
      harness.tabMessages
        .filter((entry) => entry.message.type === "POST_CHAT")
        .map((entry) => entry.message.text)
        .at(-1),
    ).toBe("I added “Send the agenda” for Sam.");
  });

  it("keeps the safe-local completion deliverable after the event window evicts the early search receipt and reports a rejected completion to the sidecar", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? {
              ok: true,
              method: "button",
              eventId: message.eventId,
              postedAtMs: Date.now(),
            }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-long-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-long-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
        },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    const base = {
      version: 1,
      runId: start.action.runId,
      sessionId: "un276-long-session",
      atMs: Date.now(),
    };
    const relay = (payload) =>
      harness.dispatch({ type: "ACTION_RELAY_EVENT", sessionId: "un276-long-session", payload });
    const searchMatches = [{ path: "notes/item-276.json", lineNumber: 3 }];
    const searchDigest = `sha256:${"e".repeat(64)}`;
    await relay({
      ...base,
      eventId: "long-provider-call",
      type: "event",
      event: {
        type: "provider",
        data: { type: "tool.call.completed", correlation: { callId: "long-workbook-call" } },
      },
    });
    await relay({
      ...base,
      eventId: "long-search-result",
      type: "event",
      event: {
        type: "provider",
        data: {
          type: "tool.result.sent",
          name: "search_project_files",
          execution: {
            ok: true,
            mutationApplied: false,
            result: {
              code: "capability_verified",
              capabilityId: "project.search",
              applicationInvocationId: "un276:0123456789ab:0001",
              value: { query: "spending model assumptions", matches: searchMatches },
              verification: { ok: true, resultCount: 1, digest: searchDigest },
            },
          },
        },
      },
    });
    // A real seven-minute meeting relays far more events than the retained
    // window; the early search receipt must survive that eviction.
    for (let index = 0; index < 300; index += 1) {
      await relay({
        ...base,
        eventId: `long-transcript-${index}`,
        type: "event",
        event: {
          type: "provider",
          data: { type: "input.transcript", text: `line ${index}`, isFinal: true },
        },
      });
    }
    let retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.events.length).toBeLessThanOrEqual(256);
    expect(retained.action.events.some((record) => record.eventId === "long-search-result")).toBe(
      false,
    );
    expect(retained.action.receipts).toMatchObject({
      toolCalls: ["long-workbook-call"],
      searches: [{ applicationInvocationId: "un276:0123456789ab:0001", resultCount: 1 }],
    });

    await relay({
      ...base,
      eventId: "long-ack",
      type: "event",
      event: {
        type: "communication",
        kind: "acknowledgement",
        text: "Yes, I’ll create the spending-model workbook.",
        relatedCallId: "long-workbook-call",
        intent: "upsert_spending_model_component",
        requiresDeliveryReceipt: true,
      },
    });
    const path =
      "outputs/un-276/un276-0123456789abcdef01234567/spending model tracker.revision-0005.xlsx";
    const sha256 = "c".repeat(64);
    const verificationDigest = `sha256:${"d".repeat(64)}`;
    const verifiedResult = {
      path,
      bytes: 6_001,
      sha256,
      revision: 5,
      rowCount: 3,
      verificationDigest,
    };
    await relay({
      ...base,
      eventId: "long-finalization",
      type: "event",
      event: {
        type: "tool_execution",
        source: "application_finalization",
        name: "upsert_spending_model_component",
        applicationInvocationId: "un276:0123456789ab:0007",
        committedAtMs: Date.now(),
        mutationApplied: true,
        resultCode: "capability_verified",
        verification: {
          ok: true,
          path,
          bytes: 6_001,
          sha256,
          rowCount: 3,
          digest: verificationDigest,
        },
      },
    });
    await relay({
      ...base,
      eventId: "long-completion",
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: `I created the spending-model workbook with 3 components here: ${path}. I verified the saved file.`,
        intent: "upsert_spending_model_component",
        verifiedResult,
        requiresDeliveryReceipt: true,
      },
    });
    // A completion whose proof does not match is refused and the sidecar is
    // told immediately instead of waiting for its delivery timeout.
    await relay({
      ...base,
      eventId: "long-forged-completion",
      type: "event",
      event: {
        type: "communication",
        kind: "completion",
        text: "I created another workbook.",
        intent: "upsert_spending_model_component",
        verifiedResult: { ...verifiedResult, sha256: "f".repeat(64) },
        requiresDeliveryReceipt: true,
      },
    });

    expect(
      harness.tabMessages
        .filter((entry) => entry.message.type === "POST_CHAT")
        .map((entry) => entry.message.text),
    ).toEqual([
      "Yes, I’ll create the spending-model workbook.",
      `I created the spending-model workbook with 3 components here: ${path}. I verified the saved file.`,
    ]);
    retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.communications.map((entry) => [entry.status, entry.error])).toEqual([
      ["delivered", null],
      ["delivered", null],
      ["failed", expect.stringMatching(/^completion_before_commit/)],
    ]);
    const receipts = harness.offscreenMessages.filter(
      (message) => message.type === "ACTION_COMMUNICATION_DELIVERED",
    );
    expect(receipts.map((message) => [message.eventId, message.visible])).toEqual([
      ["long-ack", true],
      ["long-completion", true],
      ["long-forged-completion", false],
    ]);
    expect(receipts[2].deliveredAtMs).toEqual(expect.any(Number));
  });

  it("posts John's remarks and per-write confirmations, fronts a hidden tab, and reports refusal reasons", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? /refuse me/.test(message.text)
            ? { ok: false, eventId: message.eventId, reason: "no_chat_input" }
            : { ok: true, method: "button", eventId: message.eventId, postedAtMs: Date.now() }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-remark-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-remark-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
        },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    const tabId = owner.tab.id;
    harness.tabStates.get(tabId).active = false;
    const base = {
      version: 1,
      runId: start.action.runId,
      sessionId: "un276-remark-session",
    };
    const relay = (payload) =>
      harness.dispatch({ type: "ACTION_RELAY_EVENT", sessionId: "un276-remark-session", payload });
    let atMs = Date.now();
    const next = () => (atMs += 2_000);

    await relay({
      ...base,
      eventId: "remark-1",
      atMs: next(),
      type: "event",
      event: {
        type: "communication",
        kind: "remark",
        text: "On it. Adding base platform at 120,000 a month, flat.",
        intent: "model_remark",
        requiresDeliveryReceipt: true,
      },
    });
    // Too soon after the previous remark: dropped without a chat post.
    await relay({
      ...base,
      eventId: "remark-too-soon",
      atMs: atMs + 200,
      type: "event",
      event: {
        type: "communication",
        kind: "remark",
        text: "Still on it.",
        intent: "model_remark",
        requiresDeliveryReceipt: true,
      },
    });
    // A confirmation without a tool receipt is not admitted.
    await relay({
      ...base,
      eventId: "progress-no-receipt",
      atMs: next(),
      type: "event",
      event: {
        type: "communication",
        kind: "progress",
        text: "Saved: Base platform, 120,000, USD.",
        intent: "upsert_spending_model_component",
        relatedCallId: "remark-workbook-call",
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "remark-provider-call",
      atMs: next(),
      type: "event",
      event: {
        type: "provider",
        data: { type: "tool.call.completed", correlation: { callId: "remark-workbook-call" } },
      },
    });
    await relay({
      ...base,
      eventId: "progress-1",
      atMs: next(),
      type: "event",
      event: {
        type: "communication",
        kind: "progress",
        text: "Saved: Base platform, 120,000, USD. spending model tracker now has 1 row.",
        intent: "upsert_spending_model_component",
        relatedCallId: "remark-workbook-call",
        requiresDeliveryReceipt: true,
      },
    });
    await relay({
      ...base,
      eventId: "remark-refused",
      atMs: next(),
      type: "event",
      event: {
        type: "communication",
        kind: "remark",
        text: "Please refuse me.",
        intent: "model_remark",
        requiresDeliveryReceipt: true,
      },
    });

    expect(
      harness.tabMessages
        .filter((entry) => entry.message.type === "POST_CHAT")
        .map((entry) => entry.message.text),
    ).toEqual([
      "On it. Adding base platform at 120,000 a month, flat.",
      "Saved: Base platform, 120,000, USD. spending model tracker now has 1 row.",
      "Please refuse me.",
    ]);
    // The hidden tab was fronted before the first post.
    expect(
      harness.chrome.tabs.update.mock.calls.some(
        ([id, update]) => id === tabId && update?.active === true,
      ),
    ).toBe(true);
    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.communications.map((entry) => [entry.kind, entry.status])).toEqual([
      ["remark", "delivered"],
      ["progress", "delivered"],
      ["remark", "failed"],
    ]);
    const receipts = harness.offscreenMessages.filter(
      (message) => message.type === "ACTION_COMMUNICATION_DELIVERED",
    );
    expect(receipts.map((message) => [message.eventId, message.visible, message.reason])).toEqual([
      ["remark-1", true, undefined],
      ["progress-1", true, undefined],
      ["remark-refused", false, "no_chat_input"],
    ]);
  });

  it("runs the one-action demo from a broker command: creates the meeting, seats both tabs, and reports evidence", async () => {
    const reports = [];
    let commandServed = false;
    const command = {
      commandId: "demo-cmd-00000001",
      type: "run_demo",
      requestedAt: "2026-09-14T23:00:00Z",
      taskKind: "safe_local_tools",
      fixtureId: "un276-natural-spending-v1",
      engineSetting: "openai-live-delegated",
      meetingCode: null,
      playbackGraceMs: 0,
      stopTimeoutMs: 30_000,
    };
    const fetchMock = vi.fn(async (url, init = {}) => {
      const target = String(url);
      if (target.includes("extension-reload-target")) {
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }
      if (target.includes("demo-command")) {
        if (commandServed) return { ok: true, status: 204, json: async () => null };
        commandServed = true;
        return { ok: true, status: 200, json: async () => command };
      }
      if (target.includes("demo-report")) {
        reports.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    // A tiny model of what the content script reports back for each tab.
    const tabs = new Map();
    const tabModel = (tabId) => {
      if (!tabs.has(tabId)) {
        tabs.set(tabId, {
          joined: false,
          active: false,
          mode: null,
          bridge: null,
          fixtureLoaded: false,
          stt: "stopped",
        });
      }
      return tabs.get(tabId);
    };
    const harness = createHarness({
      fetch: fetchMock,
      alarms: true,
      // Chrome refuses tab edits while a tab is being dragged; the run must
      // ride it out (the second live attempt died on exactly this).
      tabCreateFailures: 2,
      handleTabMessage: async (tabId, message) => {
        const model = tabModel(tabId);
        const status = () => ({
          ok: true,
          sourceMarker: "sha256:test",
          active: model.active,
          meetingCode: "abc-defg-hij",
          inMeeting: model.joined,
          sttStatus: model.stt,
          bridge: model.bridge
            ? {
                mode: model.mode,
                state: model.bridge,
                fixtureLoaded: model.fixtureLoaded,
                error: null,
              }
            : null,
          fixtureStatus: "",
        });
        switch (message.type) {
          case "DEMO_PING":
            return status();
          case "DEMO_JOIN":
            model.joined = true;
            model.active = true;
            if (model.mode) model.bridge = "ready";
            return { ...status(), joined: true, attempts: 1 };
          case "DEMO_PREPARE":
            // Prepare reloads the page: the tab drops back to the lobby with a
            // bridge armed for the next join.
            model.mode = message.mode;
            model.bridge = null;
            model.joined = false;
            model.active = false;
            return { ...status(), preparing: true };
          case "DEMO_CONFIGURE":
            return { ...status(), applied: true };
          case "DEMO_LOAD_FIXTURE":
            model.fixtureLoaded = true;
            return status();
          case "DEMO_START":
            model.stt = "running";
            return { ...status(), started: true };
          case "DEMO_PLAY":
            model.bridge = "complete";
            return status();
          case "DEMO_STOP":
            model.stt = "stopped";
            return status();
          case "DEMO_LEAVE":
            return { ...status(), left: true };
          default:
            return { ok: true };
        }
      },
    });
    expect(harness.alarmListeners).toHaveLength(1);
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });

    const deadline = Date.now() + 80_000;
    while (
      Date.now() < deadline &&
      !reports.some((report) => ["complete", "failed"].includes(report.phase))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(reports.map((report) => report.phase)).toEqual([
      "claimed",
      "meeting_created",
      "tabs_ready",
      "joined",
      "prepared",
      "started",
      "playing",
      "playback_complete",
      "stopped",
      "complete",
    ]);
    expect(reports.every((report) => report.commandId === command.commandId)).toBe(true);
    expect(reports[1].detail).toMatchObject({ meetingCode: "abc-defg-hij", created: true });
    // One tab for the new meeting (speaker) and one background tab for the listener,
    // after two refused attempts that were retried.
    expect(harness.createdTabs).toHaveLength(2);
    expect(harness.chrome.tabs.create).toHaveBeenCalledTimes(4);
    expect(harness.createdTabs[0].url).toBe("https://meet.google.com/new");
    expect(harness.createdTabs[1]).toMatchObject({
      url: "https://meet.google.com/abc-defg-hij",
      active: false,
    });
    const final = reports.at(-1);
    expect(final.evidence).toMatchObject({
      meetingCode: "abc-defg-hij",
      speakerTabId: 900,
      listenerTabId: 901,
      taskKind: "safe_local_tools",
      fixtureId: "un276-natural-spending-v1",
    });
    expect(Array.isArray(final.evidence.communications)).toBe(true);
    // Both tabs were told to leave the call at the end.
    const leaves = harness.tabMessages.filter((entry) => entry.message.type === "DEMO_LEAVE");
    expect(leaves.map((entry) => entry.tabId).sort()).toEqual([900, 901]);
    // The listener tab is fronted before John posts and before Stop.
    expect(harness.chrome.windows.update).toHaveBeenCalled();
    // Only the listening tab is asked to turn Meet captions on (speaker names for the record).
    const joins = harness.tabMessages.filter((entry) => entry.message.type === "DEMO_JOIN");
    expect(joins.map((entry) => [entry.tabId, entry.message.captions])).toEqual([
      [900, false],
      [900, false],
      [901, true],
      [901, true],
    ]);
    // The speaker was prepared with the fixture hash; the listener without one.
    const prepares = harness.tabMessages.filter((entry) => entry.message.type === "DEMO_PREPARE");
    expect(
      prepares.map((entry) => [
        entry.tabId,
        entry.message.mode,
        typeof entry.message.expectedSha256,
      ]),
    ).toEqual([
      [900, "speaker", "string"],
      [901, "listener", "undefined"],
    ]);
  }, 90_000);

  it("seats the listener again when Meet drops it just before John starts (demo run 7)", async () => {
    const reports = [];
    let commandServed = false;
    const command = {
      commandId: "demo-cmd-00000007",
      type: "run_demo",
      requestedAt: "2026-09-15T00:40:00Z",
      taskKind: "safe_local_tools",
      fixtureId: "un276-natural-spending-v1",
      engineSetting: "openai-live-delegated",
      meetingCode: "abc-defg-hij",
      playbackGraceMs: 0,
      stopTimeoutMs: 30_000,
    };
    const fetchMock = vi.fn(async (url, init = {}) => {
      const target = String(url);
      if (target.includes("extension-reload-target")) {
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }
      if (target.includes("demo-command")) {
        if (commandServed) return { ok: true, status: 204, json: async () => null };
        commandServed = true;
        return { ok: true, status: 200, json: async () => command };
      }
      if (target.includes("demo-report")) {
        reports.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    const tabs = new Map();
    const tabModel = (tabId) => {
      if (!tabs.has(tabId)) {
        tabs.set(tabId, {
          joined: false,
          active: false,
          mode: null,
          bridge: null,
          fixtureLoaded: false,
          stt: "stopped",
        });
      }
      return tabs.get(tabId);
    };
    let startAttempts = 0;
    const harness = createHarness({
      fetch: fetchMock,
      alarms: true,
      handleTabMessage: async (tabId, message) => {
        const model = tabModel(tabId);
        const status = () => ({
          ok: true,
          sourceMarker: "sha256:test",
          active: model.active,
          meetingCode: "abc-defg-hij",
          inMeeting: model.joined,
          sttStatus: model.stt,
          bridge: model.bridge
            ? {
                mode: model.mode,
                state: model.bridge,
                fixtureLoaded: model.fixtureLoaded,
                error: null,
              }
            : null,
          fixtureStatus: "",
        });
        switch (message.type) {
          case "DEMO_PING":
            return status();
          case "DEMO_JOIN":
            model.joined = true;
            model.active = true;
            if (model.mode) model.bridge = "ready";
            return { ...status(), joined: true, attempts: 1 };
          case "DEMO_PREPARE":
            model.mode = message.mode;
            model.bridge = null;
            model.joined = false;
            model.active = false;
            return { ...status(), preparing: true };
          case "DEMO_CONFIGURE":
            return { ...status(), applied: true };
          case "DEMO_LOAD_FIXTURE":
            model.fixtureLoaded = true;
            return status();
          case "DEMO_START":
            startAttempts += 1;
            if (startAttempts === 1) {
              // Meet dropped the freshly rejoined listener back to the lobby; the
              // content script's start is cancelled by its own presence check.
              model.joined = false;
              model.active = false;
              model.bridge = "cleaned";
              return { ...status(), started: false, error: "start_cancelled" };
            }
            model.stt = "running";
            return { ...status(), started: true };
          case "DEMO_PLAY":
            model.bridge = "complete";
            return status();
          case "DEMO_STOP":
            model.stt = "stopped";
            return status();
          case "DEMO_LEAVE":
            return { ...status(), left: true };
          default:
            return { ok: true };
        }
      },
    });
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    const deadline = Date.now() + 80_000;
    while (
      Date.now() < deadline &&
      !reports.some((report) => ["complete", "failed"].includes(report.phase))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(reports.map((report) => report.phase)).toEqual([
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
    ]);
    expect(reports[5].detail).toMatchObject({ reason: "start_cancelled" });
    expect(startAttempts).toBe(2);
    // The listener (second tab) was prepared twice: once at seating, once on the reseat.
    const prepares = harness.tabMessages.filter((entry) => entry.message.type === "DEMO_PREPARE");
    expect(prepares.map((entry) => entry.message.mode)).toEqual([
      "speaker",
      "listener",
      "listener",
    ]);
  }, 90_000);

  it("reports a demo failure with the phase and reason when a tab never joins", async () => {
    const reports = [];
    let commandServed = false;
    const fetchMock = vi.fn(async (url, init = {}) => {
      const target = String(url);
      if (target.includes("extension-reload-target")) {
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }
      if (target.includes("demo-command")) {
        if (commandServed) return { ok: true, status: 204, json: async () => null };
        commandServed = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            commandId: "demo-cmd-00000002",
            type: "run_demo",
            taskKind: "safe_local_tools",
            fixtureId: "un276-natural-spending-v1",
            engineSetting: "openai-live-delegated",
            meetingCode: "abc-defg-hij",
            playbackGraceMs: 0,
            stopTimeoutMs: 30_000,
          }),
        };
      }
      if (target.includes("demo-report")) {
        reports.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    const harness = createHarness({
      fetch: fetchMock,
      alarms: true,
      handleTabMessage: async (_tabId, message) =>
        message.type === "DEMO_JOIN"
          ? { ok: true, joined: false, attempts: 3, error: "join_timeout" }
          : { ok: true, active: false, inMeeting: false, sttStatus: "stopped", bridge: null },
    });
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !reports.some((report) => report.phase === "failed")) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const failed = reports.find((report) => report.phase === "failed");
    expect(failed).toBeTruthy();
    expect(failed.detail).toMatchObject({ reason: "join_failed", phase: "tabs_ready" });
    expect(failed.detail.last).toMatchObject({ joined: false, error: "join_timeout" });
    // No new meeting was created because a code was supplied.
    expect(harness.createdTabs.map((tab) => tab.url)).toEqual([
      "https://meet.google.com/abc-defg-hij",
      "https://meet.google.com/abc-defg-hij",
    ]);
  }, 70_000);

  it("delivers a verified safe-local search result without requiring a mutation timestamp", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? {
              ok: true,
              method: "button",
              eventId: message.eventId,
              postedAtMs: Date.now(),
            }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "un276-search-listener", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "un276-search-session",
          engineSetting: "openai-realtime-direct",
          taskKind: "safe_local_tools",
        },
      },
      owner,
    );
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    const base = {
      version: 1,
      runId: start.action.runId,
      sessionId: "un276-search-session",
      atMs: Date.now(),
    };
    const matches = [{ path: "notes/item-276.json", lineNumber: 2 }];
    const digest = `sha256:${"e".repeat(64)}`;
    await harness.dispatch({
      type: "ACTION_RELAY_EVENT",
      sessionId: "un276-search-session",
      payload: {
        ...base,
        eventId: "search-result-provider",
        type: "event",
        event: {
          type: "provider",
          data: {
            type: "tool.result.sent",
            name: "search_project_files",
            execution: {
              ok: true,
              mutationApplied: false,
              result: {
                code: "capability_verified",
                capabilityId: "project.search",
                applicationInvocationId: "un276:fedcba987654:0001",
                value: { query: "UN-276", matches },
                verification: { ok: true, resultCount: 1, digest },
              },
            },
          },
        },
      },
    });
    await harness.dispatch({
      type: "ACTION_RELAY_EVENT",
      sessionId: "un276-search-session",
      payload: {
        ...base,
        eventId: "search-only-completion",
        type: "event",
        event: {
          type: "communication",
          kind: "completion",
          text: "I found the current project reference at notes/item-276.json:2.",
          intent: "search_project_files",
          verifiedResult: { matches, resultCount: 1, digest },
          requiresDeliveryReceipt: true,
        },
      },
    });

    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.committedAtMs).toBeNull();
    expect(retained.action.communications).toMatchObject([
      {
        kind: "completion",
        status: "delivered",
        intent: "search_project_files",
        verifiedResult: { matches, resultCount: 1, digest },
      },
    ]);
    expect(harness.tabMessages.filter((entry) => entry.message.type === "POST_CHAT")).toHaveLength(
      1,
    );
  });

  it.each([
    ["activation-named-resolved-v1", 34750],
    ["activation-ambient-committed-v1", 31550],
    ["activation-named-unresolved-v1", 23450],
    ["activation-non-action-bundle-v1", 36300],
  ])("selects the approved %s fixture and normalized anchor", async (fixtureId, anchorEndMs) => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: `listener-${fixtureId}`, mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: `session-${fixtureId}`,
          engineSetting: "openai-live-delegated",
          taskKind: "action_item",
          fixtureId,
        },
      },
      owner,
    );
    expect(started.ok).toBe(true);
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.action).toMatchObject({
      taskKind: "action_item",
      fixtureId,
      decisionAnchor: { endMs: anchorEndMs },
    });
  });

  it("starts the exact V3 general-companion contract with ordered calls and per-call anchors", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-general-v3", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "session-general-v3",
          engineSetting: "openai-realtime-direct",
          taskKind: "general_meeting_companion",
          fixtureId: generalMeetingFixture.fixtureId,
        },
      },
      owner,
    );
    expect(started.ok).toBe(true);
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.engines).toEqual([]);
    expect(start.keys).toEqual({});
    expect(start.action).toMatchObject({
      taskKind: "general_meeting_companion",
      fixtureId: generalMeetingFixture.fixtureId,
      decisionAnchor: { endMs: 108575 },
      applicationContext: generalMeetingFixture.applicationContext,
    });
    expect(start.action.allowedCalls).toEqual(
      generalMeetingFixture.expected.calls.map((call) => ({
        name: call.name,
        applicationRequestId: call.applicationRequestId,
        decisionAnchorEndMs: call.decisionAnchorEndMs,
        ...(Number.isFinite(call.correctionAnchorEndMs)
          ? { correctionAnchorEndMs: call.correctionAnchorEndMs }
          : {}),
        arguments: call.arguments,
      })),
    );
    expect(start.action.allowedCalls.map((call) => call.decisionAnchorEndMs)).toEqual([
      35510, 68085, 80485, 108575,
    ]);
    expect(start.action.allowedCalls[2].correctionAnchorEndMs).toBe(89260);
  });

  it("preserves identical completion text for distinct general-companion request identities", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) =>
        message.type === "START"
          ? {
              ok: true,
              sessionId: message.sessionId,
              providers: {},
              action: {
                status: "ready",
                routeId: message.action.routeId,
                taskKind: message.action.taskKind,
                runId: message.action.runId,
                inputSampleRate: 24_000,
              },
            }
          : ready(message),
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? {
              ok: true,
              method: "button",
              eventId: message.eventId,
              postedAtMs: Date.now(),
            }
          : { ok: true },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-general-identities", mode: "listener", state: "hooked" },
      },
      owner,
    );
    const started = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "session-general-identities",
          engineSetting: "openai-realtime-direct",
          taskKind: "general_meeting_companion",
          fixtureId: generalMeetingFixture.fixtureId,
        },
      },
      owner,
    );
    expect(started.ok).toBe(true);
    const runId = harness.offscreenMessages.find((message) => message.type === "START").action
      .runId;
    const identicalText = "I completed that requested meeting task.";
    const distinctCalls = [
      generalMeetingFixture.expected.calls[0],
      generalMeetingFixture.expected.calls[1],
    ];
    for (const [index, call] of distinctCalls.entries()) {
      const callId = `distinct-call-${index + 1}`;
      await harness.dispatch({
        type: "ACTION_RELAY_EVENT",
        sessionId: "session-general-identities",
        payload: {
          version: 1,
          runId,
          sessionId: "session-general-identities",
          eventId: `tool-execution-distinct-${index + 1}`,
          atMs: Date.now(),
          type: "event",
          event: {
            type: "tool_execution",
            name: call.name,
            relatedCallId: callId,
            applicationRequestId: call.applicationRequestId,
            receivedAtMs: Date.now(),
            committedAtMs: Date.now(),
            mutationApplied: true,
            resultCode: "tool_committed",
          },
        },
      });
      await harness.dispatch({
        type: "ACTION_RELAY_EVENT",
        sessionId: "session-general-identities",
        payload: {
          version: 1,
          runId,
          sessionId: "session-general-identities",
          eventId: `communication-distinct-${index + 1}`,
          atMs: Date.now(),
          type: "event",
          event: {
            type: "communication",
            kind: "completion",
            text: identicalText,
            intent: call.name,
            relatedCallId: callId,
            verifiedResult: call.arguments,
            requiresDeliveryReceipt: true,
          },
        },
      });
    }
    await harness.dispatch({
      type: "ACTION_RELAY_EVENT",
      sessionId: "session-general-identities",
      payload: {
        version: 1,
        runId,
        sessionId: "session-general-identities",
        eventId: "provider-sanitizer-probe",
        atMs: Date.now(),
        type: "event",
        event: {
          type: "provider",
          data: {
            type: "sanitizer.probe",
            project_key: "USE",
            api_key: "api-secret",
            authorization: "Bearer secret",
            access_token: "token-secret",
            routing_key: "unknown-key-secret",
          },
        },
      },
    });

    expect(
      harness.tabMessages
        .filter((entry) => entry.message.type === "POST_CHAT")
        .map((entry) => [entry.message.eventId, entry.message.text]),
    ).toEqual([
      ["communication-distinct-1", identicalText],
      ["communication-distinct-2", identicalText],
    ]);
    const retained = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(retained.action.communications).toMatchObject([
      {
        eventId: "communication-distinct-1",
        relatedCallId: "distinct-call-1",
        applicationRequestId: generalMeetingFixture.expected.calls[0].applicationRequestId,
        status: "delivered",
      },
      {
        eventId: "communication-distinct-2",
        relatedCallId: "distinct-call-2",
        applicationRequestId: generalMeetingFixture.expected.calls[1].applicationRequestId,
        status: "delivered",
        verifiedResult: { project_key: "USE" },
      },
    ]);
    expect(retained.action.counters.duplicates).toBe(0);
    const sanitizerProbe = retained.action.events.find(
      (entry) => entry.eventId === "provider-sanitizer-probe",
    );
    expect(sanitizerProbe.event.data).toEqual({
      type: "sanitizer.probe",
      project_key: "USE",
    });
    expect(JSON.stringify(sanitizerProbe)).not.toMatch(
      /api-secret|Bearer secret|token-secret|unknown-key-secret|api_key|authorization|access_token|routing_key/,
    );
  });

  it("rejects an unsupported fixture before capture or provider startup", async () => {
    const harness = createHarness();
    const response = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "unsupported-fixture-session",
          engineSetting: "openai-live-delegated",
          taskKind: "action_item",
          fixtureId: "not-approved",
        },
      },
      pageSender(),
    );
    expect(response).toEqual({ ok: false, error: "invalid_action_fixture" });
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(false);
  });

  it("keeps cascade credentials and perception entirely in the loopback sidecar", async () => {
    const harness = createHarness({
      localStore: { openaiKey: "openai-cascade-key" },
      handleOffscreen: async (message) => {
        if (message.type === "START") {
          return {
            ok: true,
            sessionId: message.sessionId,
            providers: {},
            action: {
              status: "ready",
              routeId: message.action.routeId,
              taskKind: message.action.taskKind,
              runId: message.action.runId,
              inputSampleRate: 24000,
            },
          };
        }
        return ready(message);
      },
    });
    const owner = pageSender();
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-run", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "cascade-session", engineSetting: "openai-whisper-cascade" },
        },
        owner,
      ),
    ).resolves.toMatchObject({
      ok: true,
      session: {
        mode: "action",
        action: {
          inputSampleRate: 24000,
        },
      },
    });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start.engines).toEqual([]);
    expect(start.keys).toEqual({});
    expect(start.action).toMatchObject({ routeId: "openai-whisper-cascade" });
    expect(start.action).not.toHaveProperty("perceptionEngine");
    expect(start.action).not.toHaveProperty("perceptionModel");
    expect(start.action).not.toHaveProperty("openaiKey");
    expect(
      harness.chrome.storage.local.get.mock.calls.some(([fields]) =>
        (Array.isArray(fields) ? fields : [fields]).includes("openaiKey"),
      ),
    ).toBe(false);
  });

  it("rejects cross-tab and late listener PCM and cleans the bridge on owned stop", async () => {
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => ready(message),
    });
    const owner = pageSender();
    const other = pageSender({
      tabId: 77,
      url: "https://meet.google.com/xyz-abcd-efg",
    });
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-run", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "bridge-session", engineSetting: "deepgram" },
      },
      owner,
    );
    await harness.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "bridge-session",
          state: "running",
        },
      },
      owner,
    );
    const pcm = {
      type: "BRIDGE_PCM",
      payload: {
        runId: "listener-run",
        sessionId: "bridge-session",
        sequence: 1,
        sampleRate: 16000,
        pcmBase64: "AAAA",
      },
    };
    await expect(harness.dispatch(pcm, other)).resolves.toEqual({
      ok: false,
      error: "bridge_owner_mismatch",
    });
    await expect(
      acknowledgeListenerBridgeDrain(harness, owner, {
        runId: "listener-run",
        sessionId: "bridge-session",
      }),
    ).resolves.toMatchObject({ ok: true, bridge: { drainVerified: true } });
    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, owner)).resolves.toMatchObject({
      ok: true,
      session: { status: "stopped" },
    });
    await expect(harness.dispatch(pcm, owner)).resolves.toEqual({
      ok: false,
      error: "bridge_owner_mismatch",
    });
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, owner)).resolves.toMatchObject({
      registration: { status: "registered" },
      runs: [],
    });
  });

  it("releases a failed provider bridge, rejects late PCM, and permits a clean retry", async () => {
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => ready(message),
    });
    const sender = pageSender();
    const announce = () =>
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "listener-run", mode: "listener", state: "hooked" },
        },
        sender,
      );
    await announce();
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "failed-session", engineSetting: "deepgram" },
      },
      sender,
    );

    await expect(
      harness.dispatch({
        type: "STT_SESSION_FAILED",
        sessionId: "failed-session",
        provider: "deepgram",
        error: "provider_connection_closed",
      }),
    ).resolves.toMatchObject({ ok: true, stale: false });
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, sender)).resolves.toMatchObject({
      runs: [],
      registration: { status: "registered" },
    });
    expect(harness.tabMessages).toContainEqual({
      tabId: 42,
      message: {
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "failed-session",
          state: "cleanup",
        },
      },
    });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PCM",
          payload: {
            runId: "listener-run",
            sessionId: "failed-session",
            sequence: 1,
            sampleRate: 16000,
            pcmBase64: "AAAA",
          },
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "bridge_owner_mismatch" });

    await announce();
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "retry-session", engineSetting: "deepgram" },
        },
        sender,
      ),
    ).resolves.toMatchObject({
      ok: true,
      session: { sessionId: "retry-session", status: "running" },
    });
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
  });

  it("releases a persisted terminal bridge when its tab navigates", async () => {
    const now = Date.now();
    const harness = createHarness({
      store: {
        stt: {
          sessionId: "failed-session",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          inputKind: "meet-page-pcm16",
          bridgeRunId: "listener-run",
          status: "error",
          running: false,
          engines: ["deepgram"],
          transcripts: { deepgram: { finalText: "", partial: "" } },
          providers: { deepgram: { status: "error" } },
          error: "provider_connection_closed",
          startedAt: now - 1000,
          stoppedAt: now,
          updatedAt: now,
        },
        meetAudioBridgeRuns: [
          {
            runId: "listener-run",
            mode: "listener",
            tabId: 42,
            meetingCode: "abc-defg-hij",
            state: "error",
            sessionId: "failed-session",
            expectedSequence: 1,
            previousMuted: null,
            muteVerified: false,
            muteOwned: false,
            error: "bridge_page_failed",
            createdAt: now - 1000,
            expiresAt: now + 60000,
          },
        ],
      },
    });
    harness.updatedListeners[0](42, { url: "https://example.com/after-meeting" });

    await vi.waitFor(() => expect(harness.store.meetAudioBridgeRuns).toEqual([]));
    expect(harness.tabMessages).toContainEqual({
      tabId: 42,
      message: {
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "failed-session",
          state: "cleanup",
        },
      },
    });
  });

  it("mutes a speaker tab, restores only its owned mute, and keeps the inert bridge registered", async () => {
    const harness = createHarness();
    const sender = pageSender();
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "speaker-run", mode: "speaker", state: "hooked" },
        },
        sender,
      ),
    ).resolves.toMatchObject({
      ok: true,
      bridge: { mode: "speaker", muteVerified: true, state: "ready" },
    });
    expect(harness.chrome.tabs.update).toHaveBeenCalledWith(42, { muted: true });
    expect(harness.tabStates.get(42).mutedInfo).toMatchObject({
      muted: true,
      extensionId: "usefulnote-test-extension",
    });

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: {
            runId: "speaker-run",
            mode: "speaker",
            sessionId: null,
            state: "cleaned",
          },
        },
        sender,
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(harness.chrome.tabs.update).toHaveBeenLastCalledWith(42, { muted: false });
    expect(harness.tabStates.get(42).mutedInfo.muted).toBe(false);
    expect(harness.registeredScripts).toEqual([
      expect.objectContaining({
        id: "usefulnote-meet-audio-bridge",
        runAt: "document_start",
        world: "MAIN",
      }),
    ]);
  });

  it("does not override a later mute owner and clears speaker state when its tab closes", async () => {
    const changedOwner = createHarness();
    const sender = pageSender();
    await changedOwner.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "speaker-run", mode: "speaker", state: "hooked" },
      },
      sender,
    );
    changedOwner.tabStates.get(42).mutedInfo = { muted: true, extensionId: "another-extension" };
    await changedOwner.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: {
          runId: "speaker-run",
          mode: "speaker",
          sessionId: null,
          state: "cleaned",
        },
      },
      sender,
    );
    expect(changedOwner.chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(changedOwner.tabStates.get(42).mutedInfo.extensionId).toBe("another-extension");

    const closed = createHarness();
    await closed.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "speaker-run", mode: "speaker", state: "hooked" },
      },
      sender,
    );
    closed.removedListeners[0](42);
    await vi.waitFor(async () =>
      expect(await closed.dispatch({ type: "BRIDGE_GET_STATE" })).toMatchObject({ runs: [] }),
    );
    await expect(closed.dispatch({ type: "BRIDGE_GET_STATE" })).resolves.toMatchObject({
      runs: [],
    });
    expect(closed.chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(closed.registeredScripts).toHaveLength(1);
  });

  it("recovers persisted speaker mute ownership after a worker restart", async () => {
    const store = {};
    const first = createHarness({ store });
    const sender = pageSender();
    await first.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "speaker-run", mode: "speaker", state: "hooked" },
      },
      sender,
    );
    expect(store.meetAudioBridgeRuns).toHaveLength(1);

    const restarted = createHarness({
      store,
      tabs: [first.tabStates.get(42), first.tabStates.get(77)],
    });
    await expect(restarted.dispatch({ type: "BRIDGE_GET_STATE" }, sender)).resolves.toMatchObject({
      runs: [{ runId: "speaker-run", mode: "speaker", muteVerified: true }],
    });
    await restarted.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: {
          runId: "speaker-run",
          mode: "speaker",
          sessionId: null,
          state: "cleaned",
        },
      },
      sender,
    );
    expect(restarted.chrome.tabs.update).toHaveBeenCalledWith(42, { muted: false });
    expect(store.meetAudioBridgeRuns).toEqual([]);
  });

  it("starts from a main-frame Meet sender using only the selected saved fields", async () => {
    const harness = createHarness({
      localStore: {
        deepgramKey: "unused-deepgram",
        assemblyaiKey: "assembly-unit-secret",
        openaiKey: "openai-unit-secret",
      },
      handleOffscreen: async (message) => ready(message),
    });
    const response = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: {
          sessionId: "page-session",
          engineSetting: "compare-openai",
          tabId: 999,
          meetingCode: "for-gedd-code",
          streamId: "forged-stream",
        },
      },
      pageSender(),
    );

    expect(response).toMatchObject({
      ok: true,
      session: {
        sessionId: "page-session",
        status: "running",
        engines: ["openai", "assemblyai"],
      },
    });
    expect(harness.chrome.storage.local.get).toHaveBeenCalledWith(["openaiKey", "assemblyaiKey"]);
    expect(harness.chrome.tabCapture.getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 42 });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start).toMatchObject({
      sessionId: "page-session",
      tabId: 42,
      meetingCode: "abc-defg-hij",
      streamId: "configured-stream-id",
      engines: ["openai", "assemblyai"],
      keys: { openai: "openai-unit-secret", assemblyai: "assembly-unit-secret" },
    });
    expect(start.keys).not.toHaveProperty("deepgram");
    expect(JSON.stringify(response)).not.toMatch(/unit-secret|deepgramKey|assemblyaiKey|openaiKey/);
    expect(JSON.stringify(harness.store.stt)).not.toMatch(/unit-secret/);
  });

  it.each([
    ["missing tab", {}],
    ["subframe", pageSender({ frameId: 7 })],
    ["non-Meet document", pageSender({ url: "https://example.com/abc-defg-hij" })],
    ["mismatched tab URL", pageSender({ tabUrl: "https://meet.google.com/xyz-abcd-efg" })],
  ])("rejects a configured start from an invalid %s sender", async (_label, sender) => {
    const harness = createHarness({ localStore: { deepgramKey: "secret" } });
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "page-session", engineSetting: "deepgram" },
        },
        sender,
      ),
    ).resolves.toEqual({ ok: false, error: "invalid_page_sender" });
    expect(harness.chrome.storage.local.get).not.toHaveBeenCalled();
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
  });

  it("fails before capture when the selected saved credential is missing", async () => {
    const harness = createHarness({ localStore: { deepgramKey: "unselected" } });
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "page-session", engineSetting: "openai" },
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: false, error: "missing_api_key" });
    expect(harness.chrome.storage.local.get).toHaveBeenCalledWith(["openaiKey"]);
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(false);
  });

  it("rejects an unknown configured engine before reading local settings", async () => {
    const harness = createHarness({ localStore: { deepgramKey: "secret" } });
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "page-session", engineSetting: "unknown-provider" },
        },
        pageSender(),
      ),
    ).resolves.toEqual({ ok: false, error: "invalid_engines" });
    expect(harness.chrome.storage.local.get).not.toHaveBeenCalled();
    expect(harness.chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
  });

  it("sanitizes a tab-capture grant failure without starting providers", async () => {
    const harness = createHarness({
      localStore: { openaiKey: "openai-unit-secret" },
      getMediaStreamId: async () => {
        throw new Error("capture denied near openai-unit-secret");
      },
    });
    const response = await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "page-session", engineSetting: "openai" },
      },
      pageSender(),
    );
    expect(response).toEqual({ ok: false, error: "tab_capture_unavailable" });
    expect(JSON.stringify(response)).not.toContain("openai-unit-secret");
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(false);
  });

  it.each([
    ["page stop", { type: "STT_STOP_OWNED" }],
    [
      "meeting leave",
      { type: "STT_MEETING_LEFT", meetingCode: "abc-defg-hij", reason: "presence_lost" },
    ],
  ])("does not resurrect a configured start cancelled by %s", async (_label, cancelMessage) => {
    const capture = deferred();
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      getMediaStreamId: () => capture.promise,
      handleOffscreen: async (message) => ready(message),
    });
    const sender = pageSender();
    const starting = harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "page-session", engineSetting: "deepgram" },
      },
      sender,
    );
    await vi.waitFor(() => expect(harness.chrome.tabCapture.getMediaStreamId).toHaveBeenCalled());

    await expect(harness.dispatch(cancelMessage, sender)).resolves.toMatchObject({ ok: true });
    capture.resolve("late-stream-id");
    await expect(starting).resolves.toEqual({ ok: false, error: "start_cancelled" });
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(false);
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "stopped",
      running: false,
    });
  });

  it("forwards Meet caption lines from the owning page to the offscreen relay for the meeting record", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) => {
        if (message.type === "START" && message.action) {
          return {
            ok: true,
            sessionId: message.sessionId,
            action: {
              status: "ready",
              routeId: message.action.routeId,
              taskKind: message.action.taskKind,
              runId: message.action.runId,
              inputSampleRate: 24000,
            },
          };
        }
        if (message.type === "ACTION_CAPTIONS") {
          return { ok: true, sessionId: message.sessionId, accepted: message.lines.length };
        }
        return ready(message);
      },
    });
    const owner = pageSender();
    const other = pageSender({ tabId: 77, url: "https://meet.google.com/xyz-abcd-efg" });
    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "listener-run", mode: "listener", state: "hooked" },
      },
      owner,
    );
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: { sessionId: "caption-session", engineSetting: "openai-live-delegated" },
        },
        owner,
      ),
    ).resolves.toMatchObject({ ok: true, session: { mode: "action" } });

    const lines = [
      { atMs: 1000, speaker: "Maya", text: "John, start a tracker." },
      { atMs: 2000, speaker: null, text: "Usage is twenty a user." },
      { atMs: -5, speaker: "Bad", text: "dropped: negative time" },
      { atMs: 3000, speaker: "Empty", text: "   " },
    ];
    await expect(
      harness.dispatch({ type: "STT_CAPTIONS", sessionId: "caption-session", lines }, owner),
    ).resolves.toEqual({ ok: true, sessionId: "caption-session", accepted: 2 });
    const forwarded = harness.offscreenMessages.find(
      (message) => message.type === "ACTION_CAPTIONS",
    );
    expect(forwarded).toMatchObject({ target: "offscreen", sessionId: "caption-session" });
    expect(forwarded.lines).toEqual([
      { atMs: 1000, speaker: "Maya", text: "John, start a tracker." },
      { atMs: 2000, speaker: null, text: "Usage is twenty a user." },
    ]);

    await expect(
      harness.dispatch({ type: "STT_CAPTIONS", sessionId: "caption-session", lines }, other),
    ).resolves.toEqual({ ok: false, error: "not_session_owner" });
    await expect(
      harness.dispatch({ type: "STT_CAPTIONS", sessionId: "wrong-session", lines }, owner),
    ).resolves.toEqual({ ok: false, error: "not_session_owner" });
    expect(
      harness.offscreenMessages.filter((message) => message.type === "ACTION_CAPTIONS"),
    ).toHaveLength(1);
  });

  it("keeps retained state and stop sender-scoped across Meet tabs", async () => {
    const harness = createHarness({
      localStore: { deepgramKey: "deepgram-unit-secret" },
      handleOffscreen: async (message) => ready(message),
    });
    const owner = pageSender();
    const other = pageSender({
      tabId: 77,
      url: "https://meet.google.com/xyz-abcd-efg",
    });
    await harness.dispatch(
      {
        type: "STT_START_CONFIGURED",
        payload: { sessionId: "page-session", engineSetting: "deepgram" },
      },
      owner,
    );
    await harness.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "page-session",
      payload: { provider: "deepgram", text: "owner transcript", isFinal: true },
    });

    await expect(harness.dispatch({ type: "STT_GET_OWNED_STATE" }, other)).resolves.toEqual({
      ok: false,
      error: "not_session_owner",
    });
    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, other)).resolves.toEqual({
      ok: false,
      error: "not_session_owner",
    });
    await expect(harness.dispatch({ type: "STT_GET_OWNED_STATE" }, owner)).resolves.toMatchObject({
      sessionId: "page-session",
      status: "running",
      transcripts: { deepgram: { finalText: "owner transcript" } },
    });
    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, owner)).resolves.toMatchObject({
      ok: true,
      session: { sessionId: "page-session", status: "stopped" },
    });
  });

  it("does not return a replacement tab snapshot after an owned stop", async () => {
    const stoppedWriteReached = deferred();
    const releaseStoppedWrite = deferred();
    let held = false;
    const harness = createHarness({
      handleOffscreen: async (message) => ready(message),
      async setSession(value) {
        if (!held && value.stt?.sessionId === "session-a" && value.stt?.status === "stopped") {
          held = true;
          stoppedWriteReached.resolve();
          await releaseStoppedWrite.promise;
        }
      },
    });
    await harness.dispatch({
      type: "STT_START",
      payload: startPayload({ sessionId: "session-a" }),
    });
    await harness.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "session-a",
      payload: { provider: "deepgram", text: "tab A retained", isFinal: true },
    });

    const stoppingA = harness.dispatch({ type: "STT_STOP_OWNED" }, pageSender());
    await stoppedWriteReached.promise;
    const startingB = harness.dispatch({
      type: "STT_START",
      payload: startPayload({
        sessionId: "session-b",
        tabId: 77,
        meetingCode: "xyz-abcd-efg",
        streamId: "stream-b",
      }),
    });
    releaseStoppedWrite.resolve();

    await expect(stoppingA).resolves.toMatchObject({
      ok: true,
      session: {
        sessionId: "session-a",
        status: "stopped",
        transcripts: { deepgram: { finalText: "tab A retained" } },
      },
    });
    const stoppedResponse = await stoppingA;
    expect(JSON.stringify(stoppedResponse)).not.toMatch(/session-b|xyz-abcd-efg/);
    await expect(startingB).resolves.toMatchObject({
      ok: true,
      session: { sessionId: "session-b", tabId: 77, meetingCode: "xyz-abcd-efg" },
    });
  });

  it("accepts OpenAI as an additive engine without persisting its API key", async () => {
    const harness = createHarness({
      handleOffscreen(message) {
        if (message.type === "START") {
          return {
            ok: true,
            sessionId: message.sessionId,
            providers: {
              openai: {
                status: "ready",
                model: "gpt-live-transcribe",
                transport: "webrtc-track",
                inputKind: "captured-tab-audio-track",
              },
            },
          };
        }
        return ready(message);
      },
    });
    const response = await harness.dispatch({
      type: "STT_START",
      payload: startPayload({
        engines: ["openai"],
        keys: {
          openai: "openai-unit-secret",
          deepgram: "unselected-deepgram-secret",
          assemblyai: "unselected-assembly-secret",
        },
      }),
    });

    expect(response).toMatchObject({
      ok: true,
      session: {
        status: "running",
        engines: ["openai"],
        providers: {
          openai: {
            status: "ready",
            model: "gpt-live-transcribe",
            transport: "webrtc-track",
            inputKind: "captured-tab-audio-track",
          },
        },
      },
    });
    const start = harness.offscreenMessages.find((message) => message.type === "START");
    expect(start).toMatchObject({
      engines: ["openai"],
      keys: { openai: "openai-unit-secret" },
    });
    expect(start.keys).toEqual({ openai: "openai-unit-secret" });
    expect(JSON.stringify(harness.store.stt)).not.toContain("openai-unit-secret");
    expect(JSON.stringify(harness.offscreenMessages)).not.toMatch(
      /unselected-deepgram-secret|unselected-assembly-secret/,
    );
    expect(harness.store.stt.transcripts).toHaveProperty("openai");

    const stopped = await harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-current", reason: "test_complete" },
    });
    expect(stopped.session.providers.openai).toMatchObject({
      status: "stopped",
      model: "gpt-live-transcribe",
      transport: "webrtc-track",
      inputKind: "captured-tab-audio-track",
    });
  });

  it("allows OpenAI readiness after the legacy 12-second provider budget", async () => {
    vi.useFakeTimers();
    const providerReady = deferred();
    const harness = createHarness({
      handleOffscreen(message) {
        if (message.type === "START") return providerReady.promise;
        return ready(message);
      },
    });
    let settled = false;
    const starting = harness
      .dispatch({
        type: "STT_START",
        payload: startPayload({ engines: ["openai"], keys: { openai: "secret" } }),
      })
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(true);

    await vi.advanceTimersByTimeAsync(12001);
    expect(settled).toBe(false);
    const startMessage = harness.offscreenMessages.find((message) => message.type === "START");
    providerReady.resolve(ready(startMessage));

    await expect(starting).resolves.toMatchObject({
      ok: true,
      session: { status: "running", engines: ["openai"] },
    });
  });

  it("bounds OpenAI provider readiness at 30 seconds", async () => {
    vi.useFakeTimers();
    const providerReady = deferred();
    const harness = createHarness({
      handleOffscreen(message) {
        if (message.type === "START") return providerReady.promise;
        return ready(message);
      },
    });
    const starting = harness.dispatch({
      type: "STT_START",
      payload: startPayload({ engines: ["openai"], keys: { openai: "secret" } }),
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(true);

    await vi.advanceTimersByTimeAsync(30000);
    await expect(starting).resolves.toMatchObject({ ok: false, error: "offscreen_start_timeout" });
  });

  it("keeps the legacy provider readiness timeout at 12 seconds", async () => {
    vi.useFakeTimers();
    const providerReady = deferred();
    const harness = createHarness({
      handleOffscreen(message) {
        if (message.type === "START") return providerReady.promise;
        return ready(message);
      },
    });
    const starting = harness.dispatch({ type: "STT_START", payload: startPayload() });
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(true);

    await vi.advanceTimersByTimeAsync(12000);
    await expect(starting).resolves.toMatchObject({ ok: false, error: "offscreen_start_timeout" });
  });

  it("returns an error and releases resources when offscreen START is rejected", async () => {
    const harness = createHarness({
      handleOffscreen: async (message) => {
        if (message.type === "START") throw new Error("offscreen delivery failed");
        return { ok: true, sessionId: message.sessionId };
      },
    });

    const result = await harness.dispatch({ type: "STT_START", payload: startPayload() });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });

    expect(result).toMatchObject({ ok: false, error: "offscreen delivery failed" });
    expect(state).toMatchObject({ sessionId: "session-current", status: "error", running: false });
    expect(harness.closeCount).toBe(1);
    expect(JSON.stringify(harness.store.stt)).not.toContain("secret");
  });

  it("lets STOP cancel a pending START and ignores its late readiness", async () => {
    const pendingStart = deferred();
    const harness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "START") return pendingStart.promise;
        return { ok: true, sessionId: message.sessionId };
      },
    });

    const starting = harness.dispatch({ type: "STT_START", payload: startPayload() });
    await vi.waitFor(() => {
      expect(harness.offscreenMessages.some((message) => message.type === "START")).toBe(true);
    });
    const stopped = await harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-current", reason: "test_cancel" },
    });
    expect(stopped.session.status).toBe("stopped");

    pendingStart.resolve(ready(startPayload()));
    await expect(starting).resolves.toMatchObject({ ok: false, error: "start_cancelled" });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state.status).toBe("stopped");
    expect(state.running).toBe(false);
  });

  it("does not let late cleanup from session A close running session B", async () => {
    const firstReady = deferred();
    let firstStartMessage;
    const harness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "START" && message.sessionId === "session-a") {
          firstStartMessage = message;
          return firstReady.promise;
        }
        return ready(message);
      },
    });
    const startingA = harness.dispatch({
      type: "STT_START",
      payload: startPayload({ sessionId: "session-a" }),
    });
    await vi.waitFor(() => expect(firstStartMessage).toBeDefined());
    await harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-a", reason: "replace" },
    });
    expect(harness.closeCount).toBe(1);

    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "session-b", streamId: "stream-b" }),
      }),
    ).resolves.toMatchObject({ ok: true });
    firstReady.resolve(ready(firstStartMessage));
    await expect(startingA).resolves.toMatchObject({ ok: false, error: "start_cancelled" });

    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state).toMatchObject({ sessionId: "session-b", status: "running", running: true });
    expect(harness.closeCount).toBe(1);
  });

  it("bounds STOP while offscreen document creation is hung", async () => {
    vi.useFakeTimers();
    const creation = deferred();
    const harness = createHarness({
      createOffscreen: () => creation.promise,
      handleOffscreen: async (message) => ready(message),
    });
    const starting = harness.dispatch({ type: "STT_START", payload: startPayload() });
    await vi.waitFor(() => {
      expect(harness.chrome.offscreen.createDocument).toHaveBeenCalledOnce();
    });

    const stopping = harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-current", reason: "cancel_create" },
    });
    await vi.advanceTimersByTimeAsync(2500);
    await expect(stopping).resolves.toMatchObject({
      ok: false,
      error: "resource_cleanup_pending",
    });
    expect(harness.store.stt.status).toBe("stopping");

    creation.resolve();
    await expect(starting).resolves.toMatchObject({ ok: false, error: "start_cancelled" });
    await vi.runAllTimersAsync();
    expect(harness.closeCount).toBe(1);
    expect(harness.store.stt.status).toBe("stopped");
    vi.useRealTimers();
  });

  it("blocks replacement while late orphan cleanup awaits its final existence check", async () => {
    vi.useFakeTimers();
    const creation = deferred();
    const finalExistence = deferred();
    let contextChecks = 0;
    const harness = createHarness({
      createOffscreen: () => creation.promise,
      getContexts: (exists) => {
        contextChecks++;
        if (contextChecks === 3) return finalExistence.promise;
        return exists ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [];
      },
      handleOffscreen: async (message) => ready(message),
    });
    const startingA = harness.dispatch({
      type: "STT_START",
      payload: startPayload({ sessionId: "session-a" }),
    });
    await vi.waitFor(() => expect(harness.chrome.offscreen.createDocument).toHaveBeenCalledOnce());
    const stoppingA = harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-a", reason: "replace" },
    });
    await vi.advanceTimersByTimeAsync(2500);
    await expect(stoppingA).resolves.toMatchObject({
      ok: false,
      error: "resource_cleanup_pending",
    });

    creation.resolve();
    await vi.waitFor(() => expect(contextChecks).toBe(3));

    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "session-b", streamId: "stream-b" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: "resource_cleanup_pending" });
    expect(harness.store.stt).toMatchObject({ sessionId: "session-a", status: "stopping" });
    expect(harness.chrome.offscreen.closeDocument).not.toHaveBeenCalled();

    finalExistence.resolve([{ contextType: "OFFSCREEN_DOCUMENT" }]);
    await expect(startingA).resolves.toMatchObject({ ok: false, error: "start_cancelled" });
    await vi.runAllTimersAsync();
    await vi.waitFor(() => expect(harness.store.stt.status).toBe("stopped"));

    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "session-b", streamId: "stream-b" }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(harness.store.stt).toMatchObject({ sessionId: "session-b", status: "running" });
    expect(harness.closeCount).toBe(1);
    vi.useRealTimers();
  });

  it("keeps replacement blocked until a timed-out close eventually completes", async () => {
    vi.useFakeTimers();
    const closing = deferred();
    const harness = createHarness({
      closeOffscreen: () => closing.promise,
      handleOffscreen: async (message) => ready(message),
    });
    await harness.dispatch({ type: "STT_START", payload: startPayload() });

    const stopping = harness.dispatch({
      type: "STT_STOP",
      payload: { sessionId: "session-current", reason: "close_timeout" },
    });
    await vi.waitFor(() => expect(harness.chrome.offscreen.closeDocument).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(2500);
    await expect(stopping).resolves.toMatchObject({
      ok: false,
      error: "resource_cleanup_pending",
      session: { status: "stopping" },
    });

    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "session-b" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: "session_busy" });

    closing.resolve();
    await vi.runAllTimersAsync();
    await vi.waitFor(() => expect(harness.store.stt.status).toBe("stopped"));
    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "session-b" }),
      }),
    ).resolves.toMatchObject({ ok: true });
    vi.useRealTimers();
  });

  it.each(["starting", "running", "stopping"])(
    "reconciles persisted %s state when its offscreen document is absent",
    async (status) => {
      const transcripts = SttState.emptyTranscripts(["deepgram"]);
      SttState.applyTranscript(transcripts, {
        provider: "deepgram",
        text: "retained before restart",
        isFinal: true,
      });
      const store = {
        stt: {
          sessionId: "persisted-session",
          tabId: 42,
          meetingCode: "abc-defg-hij",
          status,
          running: status === "running",
          engines: ["deepgram"],
          transcripts,
          providers: { deepgram: { status: status === "running" ? "ready" : status } },
          error: null,
        },
      };
      const harness = createHarness({
        store,
        handleOffscreen: async (message) => ready(message),
      });

      const reconciled = await harness.dispatch({ type: "STT_GET_STATE" });
      expect(reconciled.status).toBe(status === "stopping" ? "stopped" : "error");
      expect(reconciled.running).toBe(false);
      expect(reconciled.transcripts.deepgram.finalText).toBe("retained before restart");

      await expect(
        harness.dispatch({
          type: "STT_START",
          payload: startPayload({ sessionId: "replacement-session" }),
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(harness.store.stt).toMatchObject({
        sessionId: "replacement-session",
        status: "running",
      });
    },
  );

  it("promotes a persisted starting session when its matching offscreen session is ready", async () => {
    const transcripts = SttState.emptyTranscripts(["deepgram"]);
    SttState.applyTranscript(transcripts, {
      eventId: "persisted-session:deepgram:2",
      meetingCode: "abc-defg-hij",
      captureSessionId: "persisted-session",
      provider: "deepgram",
      providerStreamId: "persisted-session:deepgram",
      providerEventKey: "utterance:2",
      inputSource: { kind: "meet-tab-audio", tabId: 42 },
      participant: { status: "unknown", id: null, name: null, providerSpeakerId: null },
      sequence: 2,
      receivedAtMs: 2002,
      finality: "interim",
      text: "early persisted event",
    });
    const store = {
      stt: {
        sessionId: "persisted-session",
        tabId: 42,
        meetingCode: "abc-defg-hij",
        status: "starting",
        running: false,
        engines: ["deepgram"],
        transcripts,
        providers: {
          deepgram: {
            status: "starting",
            streamId: "persisted-session:deepgram",
            lastSequence: 2,
            lastTranscriptAt: 2002,
          },
        },
        error: null,
      },
    };
    const harness = createHarness({
      store,
      offscreenExists: true,
      offscreenSession: {
        sessionId: "persisted-session",
        status: "running",
        providers: { deepgram: { status: "ready" } },
      },
    });

    const reconciled = await harness.dispatch({ type: "STT_GET_STATE" });

    expect(reconciled).toMatchObject({
      sessionId: "persisted-session",
      status: "running",
      running: true,
      providers: {
        deepgram: {
          status: "ready",
          streamId: "persisted-session:deepgram",
          lastSequence: 2,
          lastTranscriptAt: 2002,
        },
      },
    });
    expect(reconciled.transcripts.deepgram.events[0].sequence).toBe(2);
    expect(harness.closeCount).toBe(0);
  });

  it("preserves an early transcript sequence when START readiness arrives later", async () => {
    const providerReady = deferred();
    let startMessage;
    const harness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "START") {
          startMessage = message;
          return providerReady.promise;
        }
        return ready(message);
      },
    });
    const starting = harness.dispatch({ type: "STT_START", payload: startPayload() });
    await vi.waitFor(() => expect(startMessage).toBeDefined());

    await expect(
      harness.dispatch({
        type: "STT_TRANSCRIPT",
        sessionId: "session-current",
        payload: {
          eventId: "session-current:deepgram:1",
          meetingCode: "abc-defg-hij",
          captureSessionId: "session-current",
          provider: "deepgram",
          providerStreamId: "session-current:deepgram",
          providerEventKey: "utterance:1",
          inputSource: { kind: "meet-tab-audio", tabId: 42 },
          sequence: 1,
          receivedAtMs: 3001,
          text: "arrived during startup",
          isFinal: false,
        },
      }),
    ).resolves.toEqual({ ok: true, stale: false });

    providerReady.resolve(ready(startMessage));
    await expect(starting).resolves.toMatchObject({ ok: true });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state.providers.deepgram).toMatchObject({
      status: "ready",
      streamId: "session-current:deepgram",
      lastSequence: 1,
      lastTranscriptAt: 3001,
    });
    expect(state.transcripts.deepgram.events.map((event) => event.sequence)).toEqual([1]);
  });

  it("closes a mismatched offscreen session before admitting a replacement", async () => {
    const store = {
      stt: {
        sessionId: "persisted-session",
        tabId: 42,
        meetingCode: "abc-defg-hij",
        status: "running",
        running: true,
        engines: ["deepgram"],
        transcripts: SttState.emptyTranscripts(["deepgram"]),
        providers: { deepgram: { status: "ready" } },
        error: null,
      },
    };
    const harness = createHarness({
      store,
      offscreenExists: true,
      handleOffscreen: async (message) => {
        if (message.type === "STATUS") {
          return {
            ok: true,
            session: {
              sessionId: "different-session",
              status: "running",
              providers: { deepgram: { status: "ready" } },
            },
          };
        }
        return ready(message);
      },
    });

    const reconciled = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(reconciled).toMatchObject({
      sessionId: "persisted-session",
      status: "error",
      error: "capture_context_mismatch_after_worker_restart",
    });
    expect(harness.closeCount).toBe(1);

    await expect(
      harness.dispatch({
        type: "STT_START",
        payload: startPayload({ sessionId: "replacement-session" }),
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("ignores stale transcript events and restores current transcript after worker restart", async () => {
    const store = {};
    const first = createHarness({ store, handleOffscreen: async (message) => ready(message) });
    await expect(
      first.dispatch({ type: "STT_START", payload: startPayload() }),
    ).resolves.toMatchObject({ ok: true });

    await first.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "older-session",
      payload: { provider: "deepgram", text: "stale", isFinal: true },
    });
    await first.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "session-current",
      payload: {
        provider: "deepgram",
        text: "kept",
        isFinal: true,
        speakerSegments: [{ speaker: 0, text: "kept" }],
      },
    });

    const restarted = createHarness({
      store,
      offscreenExists: true,
      offscreenSession: {
        sessionId: "session-current",
        status: "running",
        providers: { deepgram: { status: "ready" } },
      },
    });
    const restored = await restarted.dispatch({ type: "STT_GET_STATE" });
    expect(restored.status).toBe("running");
    expect(restarted.closeCount).toBe(0);
    expect(restored.transcripts.deepgram.finalText).toBe("kept");
    expect(restored.transcripts.deepgram.segments[0].speakerSegments).toEqual([
      { speaker: 0, text: "kept" },
    ]);
    expect(restored.transcripts.deepgram.events[0]).toMatchObject({
      eventId: "session-current:deepgram:1",
      meetingCode: "abc-defg-hij",
      captureSessionId: "session-current",
      provider: "deepgram",
      providerStreamId: "session-current:deepgram",
      inputSource: { kind: "meet-tab-audio", tabId: 42 },
      participant: { status: "unknown", id: null, name: null, providerSpeakerId: null },
      sequence: 1,
      finality: "final",
      rawEvidenceRef: null,
    });
    expect(JSON.stringify(restored.transcripts)).not.toContain("stale");
  });

  it("retains revised provider turns and rejects duplicate, stale, or miscorrelated events", async () => {
    const harness = createHarness({ handleOffscreen: async (message) => ready(message) });
    await harness.dispatch({
      type: "STT_START",
      payload: startPayload({
        engines: ["assemblyai"],
        keys: { assemblyai: "secret" },
      }),
    });
    const base = {
      meetingCode: "abc-defg-hij",
      captureSessionId: "session-current",
      provider: "assemblyai",
      providerStreamId: "session-current:assemblyai",
      providerSessionId: "aai-session-7",
      providerEventKey: "turn:7",
      providerTurnId: 7,
      inputSource: { kind: "spoofed", tabId: 99 },
      participant: { status: "identified", id: "person-1", name: "Alice", providerSpeakerId: "A" },
      providerTime: { startMs: 1200, endMs: 1900 },
      speaker: "A",
      speakerSegments: [{ speaker: "A", text: "draft", startMs: 1200, endMs: 1900 }],
      rawEvidenceRef: null,
    };

    await expect(
      harness.dispatch({
        type: "STT_TRANSCRIPT",
        sessionId: "session-current",
        payload: {
          ...base,
          eventId: "session-current:assemblyai:1",
          sequence: 1,
          receivedAtMs: 5001,
          text: "draft",
          isFinal: false,
        },
      }),
    ).resolves.toEqual({ ok: true, stale: false });
    const finalMessage = {
      type: "STT_TRANSCRIPT",
      sessionId: "session-current",
      payload: {
        ...base,
        eventId: "session-current:assemblyai:2",
        sequence: 2,
        receivedAtMs: 5002,
        text: "final",
        isFinal: true,
      },
    };
    await expect(harness.dispatch(finalMessage)).resolves.toEqual({ ok: true, stale: false });
    await expect(harness.dispatch(finalMessage)).resolves.toEqual({ ok: false, stale: true });
    await expect(
      harness.dispatch({
        ...finalMessage,
        payload: {
          ...finalMessage.payload,
          eventId: "wrong-stream:3",
          providerStreamId: "wrong-stream",
          sequence: 3,
          text: "wrong stream",
        },
      }),
    ).resolves.toEqual({ ok: false, stale: true });
    await expect(
      harness.dispatch({
        ...finalMessage,
        payload: {
          ...finalMessage.payload,
          eventId: "session-current:assemblyai:3",
          sequence: 3,
          receivedAtMs: 5003,
          text: "final corrected",
        },
      }),
    ).resolves.toEqual({ ok: true, stale: false });

    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state.transcripts.assemblyai.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(state.transcripts.assemblyai.finalText).toBe("final corrected");
    expect(state.transcripts.assemblyai.segments).toHaveLength(1);
    expect(state.transcripts.assemblyai.segments[0]).toMatchObject({
      eventId: "session-current:assemblyai:3",
      meetingCode: "abc-defg-hij",
      captureSessionId: "session-current",
      providerSessionId: "aai-session-7",
      providerTurnId: 7,
      inputSource: { kind: "meet-tab-audio", tabId: 42 },
      participant: { status: "unknown", id: null, name: null, providerSpeakerId: "A" },
      providerTime: { startMs: 1200, endMs: 1900 },
    });
    expect(state.providers.assemblyai).toMatchObject({
      streamId: "session-current:assemblyai",
      lastSequence: 3,
      lastTranscriptAt: 5003,
      lastTurnId: 7,
      lastSpeakerLabels: ["A"],
    });
  });

  it.each([
    ["content leave", "content"],
    ["tab navigation", "navigation"],
    ["tab closure", "closure"],
  ])("stops only the owned session on %s", async (_label, event) => {
    const harness = createHarness({ handleOffscreen: async (message) => ready(message) });
    await harness.dispatch({ type: "STT_START", payload: startPayload() });

    if (event === "content") {
      await harness.dispatch(
        { type: "STT_MEETING_LEFT", meetingCode: "abc-defg-hij", reason: "presence_lost" },
        { tab: { id: 42 } },
      );
    } else if (event === "navigation") {
      harness.updatedListeners[0](42, { url: "https://example.com/after-meeting" });
    } else {
      harness.removedListeners[0](42);
    }

    await vi.waitFor(() => expect(harness.store.stt.status).toBe("stopped"));
    expect(
      harness.offscreenMessages.some(
        (message) => message.type === "STOP" && message.sessionId === "session-current",
      ),
    ).toBe(true);
  });

  it("does not let stale ownership or provider failure stop a newer session", async () => {
    const harness = createHarness({ handleOffscreen: async (message) => ready(message) });
    await harness.dispatch({ type: "STT_START", payload: startPayload() });

    const staleLeave = await harness.dispatch(
      { type: "STT_MEETING_LEFT", meetingCode: "old-code-aaa" },
      { tab: { id: 41 } },
    );
    const staleFailure = await harness.dispatch({
      type: "STT_SESSION_FAILED",
      sessionId: "older-session",
      provider: "deepgram",
      error: "old socket closed",
    });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });

    expect(staleLeave.stale).toBe(true);
    expect(staleFailure.stale).toBe(true);
    expect(state.status).toBe("running");
    expect(state.sessionId).toBe("session-current");
  });

  it("records an owned provider failure and retains its completed transcript", async () => {
    const harness = createHarness({ handleOffscreen: async (message) => ready(message) });
    await harness.dispatch({ type: "STT_START", payload: startPayload() });
    await harness.dispatch({
      type: "STT_TRANSCRIPT",
      sessionId: "session-current",
      payload: { provider: "deepgram", text: "last complete phrase", isFinal: true },
    });

    const failure = await harness.dispatch({
      type: "STT_SESSION_FAILED",
      sessionId: "session-current",
      provider: "deepgram",
      error: "socket closed",
    });
    const state = await harness.dispatch({ type: "STT_GET_STATE" });

    expect(failure).toMatchObject({ ok: true, stale: false });
    expect(state).toMatchObject({
      sessionId: "session-current",
      status: "error",
      running: false,
      error: "socket closed",
      providers: { deepgram: { status: "error", error: "socket closed" } },
    });
    expect(state.transcripts.deepgram.finalText).toBe("last complete phrase");
    expect(harness.closeCount).toBe(1);
  });

  it.each([
    ["detected", 0.25],
    ["silent", 0],
  ])("completes a correlated provider-free audio check as %s", async (state, rms) => {
    const harness = createHarness({
      handleOffscreen: async (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") {
          return {
            ok: true,
            requestId: message.requestId,
            result: {
              state,
              durationMs: 1800,
              frameCount: 37,
              rms,
              rawAudio: "must-not-escape",
              transcript: "must-not-escape",
            },
          };
        }
        return ready(message);
      },
    });

    const result = await harness.dispatch({
      type: "AUDIO_CHECK_START",
      payload: audioCheckPayload(),
    });
    const check = await harness.dispatch({ type: "AUDIO_CHECK_GET_STATE" });

    expect(result).toEqual({
      ok: true,
      requestId: "audio-check-current",
      result: { state, durationMs: 1800, frameCount: 37, rms },
    });
    expect(check).toMatchObject({
      requestId: "audio-check-current",
      tabId: 42,
      status: "complete",
      result: { state, durationMs: 1800, frameCount: 37, rms },
      error: null,
    });
    expect(JSON.stringify(result)).not.toContain("must-not-escape");
    const capture = harness.offscreenMessages.find(
      (message) => message.type === "AUDIO_CHECK_CAPTURE",
    );
    expect(capture).toEqual({
      target: "offscreen",
      type: "AUDIO_CHECK_CAPTURE",
      requestId: "audio-check-current",
      tabId: 42,
      streamId: "audio-check-stream",
    });
    expect(JSON.stringify(capture)).not.toMatch(/key|provider|transcript|rawAudio/i);
    expect(harness.closeCount).toBe(1);
    expect(harness.tabMessages.at(-1)).toEqual({
      tabId: 42,
      message: {
        type: "AUDIO_CHECK_STATUS",
        payload: {
          requestId: "audio-check-current",
          status: "complete",
          result: { state, durationMs: 1800, frameCount: 37, rms },
          error: null,
        },
      },
    });
  });

  it("leaves retained STT bytes and metadata untouched across audio-check outcomes", async () => {
    const retainedStt = {
      sessionId: "retained-session",
      tabId: 42,
      meetingCode: "abc-defg-hij",
      status: "stopped",
      running: false,
      engines: ["deepgram"],
      transcripts: {
        deepgram: {
          finalText: "retained transcript",
          partial: "",
          segments: [
            {
              eventId: "retained-session:deepgram:7",
              sequence: 7,
              text: "retained transcript",
              providerTime: { startMs: 1200, endMs: 1800 },
            },
          ],
          events: [{ eventId: "retained-session:deepgram:7", sequence: 7 }],
        },
      },
      providers: {
        deepgram: {
          status: "stopped",
          streamId: "retained-session:deepgram",
          lastSequence: 7,
          lastTranscriptAt: 1710000000700,
        },
      },
      error: null,
      startedAt: 1710000000000,
      stoppedAt: 1710000001000,
      updatedAt: 1710000001001,
      prototypeMetadata: { preserved: true, revision: 3 },
    };
    const assertRetainedSttUnchanged = (harness, originalBytes) => {
      expect(harness.chrome.storage.session.set).not.toHaveBeenCalled();
      expect(JSON.stringify(harness.store.stt)).toBe(originalBytes);
    };

    const completedStore = { stt: clone(retainedStt) };
    const completedBytes = JSON.stringify(completedStore.stt);
    const completed = createHarness({
      store: completedStore,
      handleOffscreen: async (message) => ready(message),
    });
    await expect(
      completed.dispatch({ type: "AUDIO_CHECK_START", payload: audioCheckPayload() }),
    ).resolves.toMatchObject({ ok: true });
    assertRetainedSttUnchanged(completed, completedBytes);

    const failedStore = { stt: clone(retainedStt) };
    const failedBytes = JSON.stringify(failedStore.stt);
    const failed = createHarness({
      store: failedStore,
      handleOffscreen: async (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") {
          return { ok: false, requestId: message.requestId, error: "capture_unavailable" };
        }
        return ready(message);
      },
    });
    await expect(
      failed.dispatch({ type: "AUDIO_CHECK_START", payload: audioCheckPayload() }),
    ).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "capture_unavailable",
    });
    assertRetainedSttUnchanged(failed, failedBytes);

    const captureReady = deferred();
    const cancelledStore = { stt: clone(retainedStt) };
    const cancelledBytes = JSON.stringify(cancelledStore.stt);
    const cancelled = createHarness({
      store: cancelledStore,
      handleOffscreen: (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") return captureReady.promise;
        return ready(message);
      },
    });
    const checking = cancelled.dispatch({
      type: "AUDIO_CHECK_START",
      payload: audioCheckPayload(),
    });
    await vi.waitFor(() =>
      expect(
        cancelled.offscreenMessages.some((message) => message.type === "AUDIO_CHECK_CAPTURE"),
      ).toBe(true),
    );
    await expect(
      cancelled.dispatch({
        type: "AUDIO_CHECK_START",
        payload: audioCheckPayload({ requestId: "audio-check-rejected" }),
      }),
    ).resolves.toEqual({
      ok: false,
      requestId: "audio-check-rejected",
      error: "audio_check_busy",
    });
    await expect(
      cancelled.dispatch({
        type: "AUDIO_CHECK_STOP",
        payload: { requestId: "audio-check-current", reason: "test_cancel" },
      }),
    ).resolves.toMatchObject({ ok: true, check: { status: "cancelled" } });
    captureReady.resolve({
      ok: false,
      requestId: "audio-check-current",
      error: "audio_check_cancelled",
    });
    await expect(checking).resolves.toMatchObject({
      ok: false,
      error: "audio_check_cancelled",
    });
    assertRetainedSttUnchanged(cancelled, cancelledBytes);
  });

  it("refuses audio checks during STT and STT while an audio check owns capture", async () => {
    const sttHarness = createHarness({ handleOffscreen: async (message) => ready(message) });
    await sttHarness.dispatch({ type: "STT_START", payload: startPayload() });
    await expect(
      sttHarness.dispatch({ type: "AUDIO_CHECK_START", payload: audioCheckPayload() }),
    ).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "stt_busy",
    });
    expect(
      sttHarness.offscreenMessages.some((message) => message.type === "AUDIO_CHECK_CAPTURE"),
    ).toBe(false);

    const captureReady = deferred();
    const checkHarness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") return captureReady.promise;
        return ready(message);
      },
    });
    const checking = checkHarness.dispatch({
      type: "AUDIO_CHECK_START",
      payload: audioCheckPayload(),
    });
    await vi.waitFor(() =>
      expect(
        checkHarness.offscreenMessages.some((message) => message.type === "AUDIO_CHECK_CAPTURE"),
      ).toBe(true),
    );
    await expect(
      checkHarness.dispatch({ type: "STT_START", payload: startPayload() }),
    ).resolves.toEqual({ ok: false, error: "audio_check_busy" });
    const stopping = checkHarness.dispatch({
      type: "AUDIO_CHECK_STOP",
      payload: { requestId: "audio-check-current", reason: "test_complete" },
    });
    captureReady.resolve(ready({ type: "AUDIO_CHECK_CAPTURE", requestId: "audio-check-current" }));
    await stopping;
    await expect(checking).resolves.toMatchObject({
      ok: false,
      error: "audio_check_cancelled",
    });
  });

  it("cancels a pending audio check, closes its document, and ignores the late result", async () => {
    const captureReady = deferred();
    const harness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") return captureReady.promise;
        return ready(message);
      },
    });
    const checking = harness.dispatch({
      type: "AUDIO_CHECK_START",
      payload: audioCheckPayload(),
    });
    await vi.waitFor(() =>
      expect(
        harness.offscreenMessages.some((message) => message.type === "AUDIO_CHECK_CAPTURE"),
      ).toBe(true),
    );

    const stopped = await harness.dispatch({
      type: "AUDIO_CHECK_STOP",
      payload: { requestId: "audio-check-current", reason: "popup_closed" },
    });
    expect(stopped).toMatchObject({ ok: true, check: { status: "cancelled" } });
    expect(harness.closeCount).toBe(1);
    captureReady.resolve({
      ok: true,
      requestId: "audio-check-current",
      result: { state: "detected", durationMs: 1800, frameCount: 37, rms: 0.25 },
    });
    await expect(checking).resolves.toMatchObject({
      ok: false,
      error: "audio_check_cancelled",
    });
    const state = await harness.dispatch({ type: "AUDIO_CHECK_GET_STATE" });
    expect(state).toMatchObject({ status: "cancelled", result: null });
  });

  it("bounds an unresponsive audio check and still runs cleanup", async () => {
    vi.useFakeTimers();
    const captureReady = deferred();
    const harness = createHarness({
      handleOffscreen: (message) => {
        if (message.type === "AUDIO_CHECK_CAPTURE") return captureReady.promise;
        return ready(message);
      },
    });
    const checking = harness.dispatch({
      type: "AUDIO_CHECK_START",
      payload: audioCheckPayload(),
    });
    await vi.advanceTimersByTimeAsync(6000);

    await expect(checking).resolves.toEqual({
      ok: false,
      requestId: "audio-check-current",
      error: "audio_check_timeout",
    });
    expect(harness.closeCount).toBe(1);
    await expect(harness.dispatch({ type: "AUDIO_CHECK_GET_STATE" })).resolves.toMatchObject({
      status: "error",
      error: "audio_check_timeout",
    });
  });

  it("stops only the owned audio check when its tab closes or navigates", async () => {
    for (const event of ["closed", "navigated"]) {
      const captureReady = deferred();
      const harness = createHarness({
        handleOffscreen: (message) => {
          if (message.type === "AUDIO_CHECK_CAPTURE") return captureReady.promise;
          return ready(message);
        },
      });
      const checking = harness.dispatch({
        type: "AUDIO_CHECK_START",
        payload: audioCheckPayload(),
      });
      await vi.waitFor(() =>
        expect(
          harness.offscreenMessages.some((message) => message.type === "AUDIO_CHECK_CAPTURE"),
        ).toBe(true),
      );
      if (event === "closed") harness.removedListeners[0](42);
      else harness.updatedListeners[0](42, { url: "https://example.com/after-check" });
      await vi.waitFor(() => expect(harness.closeCount).toBe(1));
      captureReady.resolve({
        ok: false,
        requestId: "audio-check-current",
        error: "audio_check_cancelled",
      });
      await checking;
      await expect(harness.dispatch({ type: "AUDIO_CHECK_GET_STATE" })).resolves.toMatchObject({
        status: "cancelled",
      });
    }
  });

  // Regression cover for the 2026-09-14 two-tab real-Meet incident: the listener
  // MAIN bridge stopped itself at its own capture duration cap, reported `error`
  // and then `cleaned`, and the background aborted the action session on the
  // first notice and rejected the second one as `bridge_owner_mismatch`. The
  // speaker tab hit the same rejection when its own terminal notice arrived
  // after housekeeping had released its run.
  function twoTabIncidentHarness(options = {}) {
    return createHarness({
      tabs: [
        {
          id: 42,
          url: "https://meet.google.com/abc-defg-hij",
          mutedInfo: { muted: false, extensionId: null },
        },
        {
          id: 77,
          url: "https://meet.google.com/abc-defg-hij",
          mutedInfo: { muted: false, extensionId: null },
        },
      ],
      handleTabMessage: async (_tabId, message) =>
        message.type === "POST_CHAT"
          ? { ok: true, method: "button", eventId: message.eventId, postedAtMs: Date.now() }
          : { ok: true },
      ...options,
    });
  }

  function safeLocalStart(message) {
    return {
      ok: true,
      sessionId: message.sessionId,
      providers: {},
      action: {
        status: "ready",
        routeId: message.action.routeId,
        taskKind: message.action.taskKind,
        runId: message.action.runId,
        inputSampleRate: 24_000,
      },
    };
  }

  async function startSafeLocalListener(harness, listener, runId = "visible-listener-1") {
    await expect(
      harness.dispatch(
        { type: "BRIDGE_PAGE_READY", payload: { runId, mode: "listener", state: "hooked" } },
        listener,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { mode: "listener", state: "ready" } });
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: {
            sessionId: "un276-session",
            engineSetting: "openai-realtime-direct",
            taskKind: "safe_local_tools",
          },
        },
        listener,
      ),
    ).resolves.toMatchObject({
      ok: true,
      session: { action: { taskKind: "safe_local_tools", status: "running" } },
    });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: { runId, mode: "listener", sessionId: "un276-session", state: "running" },
        },
        listener,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { state: "running" } });
  }

  function listenerPcm(runId, sequence) {
    return {
      type: "BRIDGE_PCM",
      payload: {
        runId,
        sessionId: "un276-session",
        sequence,
        sampleRate: 16000,
        pcmBase64: "AAAA",
      },
    };
  }

  it("drains a duration-capped listener bridge before stopping and keeps its cleaned notice harmless", async () => {
    const lastChunk = deferred();
    const settled = [];
    const harness = twoTabIncidentHarness({
      handleOffscreen: async (message) => {
        if (message.type === "BRIDGE_PCM" && message.sequence === 3) await lastChunk.promise;
        settled.push(
          message.type === "BRIDGE_PCM" ? `pcm-${message.sequence}` : String(message.type),
        );
        return message.type === "START" ? safeLocalStart(message) : ready(message);
      },
    });
    const listener = pageSender();
    const speaker = pageSender({ tabId: 77 });

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "visible-speaker-1", mode: "speaker", state: "hooked" },
        },
        speaker,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { mode: "speaker", muteVerified: true } });
    await startSafeLocalListener(harness, listener);

    await harness.dispatch(listenerPcm("visible-listener-1", 1), listener);
    await harness.dispatch(listenerPcm("visible-listener-1", 2), listener);
    const inFlight = harness.dispatch(listenerPcm("visible-listener-1", 3), listener);

    // The speaker reports playback completion while the listener is still
    // relaying; that must not disturb the listener's session.
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: { runId: "visible-speaker-1", mode: "speaker", state: "complete" },
        },
        speaker,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { state: "complete" } });
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "running",
      sessionId: "un276-session",
    });

    const capped = harness.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: {
          runId: "visible-listener-1",
          mode: "listener",
          sessionId: "un276-session",
          state: "error",
          error: "listener_duration_exceeded",
        },
      },
      listener,
    );
    lastChunk.resolve(true);
    await expect(inFlight).resolves.toEqual({ ok: true, sequence: 3 });
    await expect(capped).resolves.toMatchObject({ ok: true });

    // Every chunk the bridge already delivered reaches the provider before Stop.
    expect(settled.filter((entry) => entry.startsWith("pcm-"))).toEqual([
      "pcm-1",
      "pcm-2",
      "pcm-3",
    ]);
    expect(settled.indexOf("STOP")).toBeGreaterThan(settled.indexOf("pcm-3"));
    const state = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(state).toMatchObject({ status: "stopped", sessionId: "un276-session" });
    expect(state.action?.error ?? null).toBeNull();

    // The page still owes its terminal `cleaned` notice for the run the stop
    // already released; acknowledging it keeps the panel out of a bogus
    // ownership failure, and a live run is still protected.
    await expect(
      acknowledgeListenerBridgeDrain(harness, listener, {
        runId: "visible-listener-1",
        sessionId: "un276-session",
        finalSequence: 3,
      }),
    ).resolves.toMatchObject({ ok: true, stale: true });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: {
            runId: "visible-listener-1",
            mode: "listener",
            sessionId: "un276-session",
            state: "running",
          },
        },
        listener,
      ),
    ).resolves.toEqual({ ok: false, error: "bridge_owner_mismatch" });
  });

  // Regression cover for the 2026-09-14 third real-Meet run: the speaker tab
  // finished playback cleanly while the listener tab's action session died with
  // an abort. Speaker completion must leave the listener's bridge run, its PCM
  // relay, and its session completely untouched; only the visible Stop control
  // ends the session, and it ends it through drain -> stop, never abort.
  it("leaves the listener relaying after speaker playback completes and ends only on Stop", async () => {
    const harness = twoTabIncidentHarness({
      handleOffscreen: async (message) =>
        message.type === "START" ? safeLocalStart(message) : ready(message),
    });
    const listener = pageSender();
    const speaker = pageSender({ tabId: 77 });

    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "visible-speaker-1", mode: "speaker", state: "hooked" },
      },
      speaker,
    );
    await startSafeLocalListener(harness, listener);
    await harness.dispatch(listenerPcm("visible-listener-1", 1), listener);
    await harness.dispatch(listenerPcm("visible-listener-1", 2), listener);

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: { runId: "visible-speaker-1", mode: "speaker", state: "complete" },
        },
        speaker,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { state: "complete" } });

    // The listener keeps delivering audio after the fixture finishes playing.
    await expect(harness.dispatch(listenerPcm("visible-listener-1", 3), listener)).resolves.toEqual(
      {
        ok: true,
        sequence: 3,
      },
    );
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "running",
      sessionId: "un276-session",
    });
    const listenerState = await harness.dispatch({ type: "BRIDGE_GET_STATE" }, listener);
    expect(listenerState.runs).toMatchObject([
      { runId: "visible-listener-1", state: "running", error: null },
    ]);
    // Nothing tore the listener bridge down and nothing stopped the provider.
    expect(
      harness.tabMessages.filter(
        (entry) => entry.tabId === 42 && entry.message.payload?.state === "cleanup",
      ),
    ).toEqual([]);
    expect(harness.offscreenMessages.some((message) => message.type === "STOP")).toBe(false);

    // Only Stop ends it, and it ends through the drain path.
    await expect(
      acknowledgeListenerBridgeDrain(harness, listener, {
        runId: "visible-listener-1",
        sessionId: "un276-session",
        finalSequence: 3,
      }),
    ).resolves.toMatchObject({ ok: true, bridge: { drainVerified: true } });
    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, listener)).resolves.toMatchObject({
      ok: true,
      session: { status: "stopped" },
    });
    expect(harness.offscreenMessages.filter((message) => message.type === "STOP")).toMatchObject([
      { sessionId: "un276-session" },
    ]);
    const finalState = await harness.dispatch({ type: "STT_GET_STATE" });
    expect(finalState).toMatchObject({ status: "stopped", sessionId: "un276-session" });
    expect(finalState.action?.error ?? null).toBeNull();
  });

  it("acknowledges a superseded speaker completion instead of failing its fixture", async () => {
    const harness = twoTabIncidentHarness({
      handleOffscreen: async (message) =>
        message.type === "START" ? safeLocalStart(message) : ready(message),
    });
    const listener = pageSender();
    const speaker = pageSender({ tabId: 77 });

    await harness.dispatch(
      {
        type: "BRIDGE_PAGE_READY",
        payload: { runId: "visible-speaker-1", mode: "speaker", state: "hooked" },
      },
      speaker,
    );
    await startSafeLocalListener(harness, listener);
    await harness.dispatch(listenerPcm("visible-listener-1", 1), listener);

    // Housekeeping releases the terminal speaker run while the listener keeps
    // running; the speaker page then reports the notice it still owes.
    await harness.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: { runId: "visible-speaker-1", mode: "speaker", state: "complete" },
      },
      speaker,
    );
    await harness.dispatch(
      {
        type: "BRIDGE_STATUS",
        payload: { runId: "visible-speaker-1", mode: "speaker", state: "cleaned" },
      },
      speaker,
    );
    await expect(harness.dispatch({ type: "BRIDGE_GET_STATE" }, speaker)).resolves.toMatchObject({
      runs: [],
    });
    for (const state of ["complete", "cleaned", "error"]) {
      await expect(
        harness.dispatch(
          {
            type: "BRIDGE_STATUS",
            payload: { runId: "visible-speaker-1", mode: "speaker", state },
          },
          speaker,
        ),
      ).resolves.toMatchObject({ ok: true, stale: true });
    }
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_STATUS",
          payload: { runId: "visible-speaker-1", mode: "speaker", state: "ready" },
        },
        speaker,
      ),
    ).resolves.toEqual({ ok: false, error: "bridge_owner_mismatch" });

    // The listener session is untouched and still finishes through Stop.
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "running",
      sessionId: "un276-session",
    });
    await expect(
      acknowledgeListenerBridgeDrain(harness, listener, {
        runId: "visible-listener-1",
        sessionId: "un276-session",
        finalSequence: 1,
      }),
    ).resolves.toMatchObject({ ok: true, bridge: { drainVerified: true } });
    await expect(harness.dispatch({ type: "STT_STOP_OWNED" }, listener)).resolves.toMatchObject({
      ok: true,
      session: { status: "stopped" },
    });
  });

  it("replaces a superseded run when a tab is prepared again but protects a live session", async () => {
    const harness = twoTabIncidentHarness({
      handleOffscreen: async (message) =>
        message.type === "START" ? safeLocalStart(message) : ready(message),
    });
    const listener = pageSender();
    const speaker = pageSender({ tabId: 77 });

    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "visible-speaker-1", mode: "speaker", state: "hooked" },
        },
        speaker,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { runId: "visible-speaker-1" } });
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "visible-speaker-2", mode: "speaker", state: "hooked" },
        },
        speaker,
      ),
    ).resolves.toMatchObject({ ok: true, bridge: { runId: "visible-speaker-2", state: "ready" } });
    const speakerState = await harness.dispatch({ type: "BRIDGE_GET_STATE" }, speaker);
    expect(speakerState.runs.map((run) => run.runId)).toEqual(["visible-speaker-2"]);
    expect(harness.tabStates.get(77).mutedInfo).toMatchObject({ muted: true });

    await startSafeLocalListener(harness, listener);
    await expect(
      harness.dispatch(
        {
          type: "BRIDGE_PAGE_READY",
          payload: { runId: "visible-listener-2", mode: "listener", state: "hooked" },
        },
        listener,
      ),
    ).resolves.toEqual({ ok: false, error: "bridge_tab_busy" });
    const listenerState = await harness.dispatch({ type: "BRIDGE_GET_STATE" }, listener);
    expect(listenerState.runs.map((run) => run.runId)).toEqual(["visible-listener-1"]);
  });

  it("gives safe local tools the long general-companion Stop drain window", async () => {
    vi.useFakeTimers();
    const stopping = deferred();
    const harness = twoTabIncidentHarness({
      handleOffscreen: async (message) => {
        if (message.type === "STOP") return stopping.promise;
        return message.type === "START" ? safeLocalStart(message) : ready(message);
      },
    });
    const listener = pageSender();
    await expect(
      harness.dispatch(
        {
          type: "STT_START_CONFIGURED",
          payload: {
            sessionId: "un276-session",
            engineSetting: "openai-realtime-direct",
            taskKind: "safe_local_tools",
          },
        },
        listener,
      ),
    ).resolves.toMatchObject({
      ok: true,
      session: { action: { taskKind: "safe_local_tools", status: "running" } },
    });

    const stopped = harness.dispatch({ type: "STT_STOP_OWNED" }, listener);
    await vi.advanceTimersByTimeAsync(30000);
    await expect(harness.dispatch({ type: "STT_GET_STATE" })).resolves.toMatchObject({
      status: "stopping",
    });

    stopping.resolve({ ok: true, sessionId: "un276-session" });
    await expect(stopped).resolves.toMatchObject({ ok: true, session: { status: "stopped" } });
  });
});

describe("lobby admissions", () => {
  it("admits only teammates that the dashboard brought in and that are still asking", async () => {
    let brokerUp = true;
    const fetchMock = vi.fn(async (url) => {
      if (!brokerUp) throw new Error("offline");
      return String(url).includes("/v1/seat-requests")
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              asking: [{ alias: "john", meetingCode: "abc-defg-hij", accountName: "Alex Morgan" }],
            }),
          }
        : { ok: true, status: 204, json: async () => null };
    });
    const harness = createHarness({ fetch: fetchMock });
    const decision = await harness.dispatch({
      type: "LOBBY_REQUEST",
      // A signed-in seat knocks under its account name: the alias matches as a whole
      // word, or the recorded account name matches exactly.
      names: ["John", "John UsefulNote", "Alex Morgan", "Johnny", "Mallory", ""],
    });
    expect(decision).toEqual({
      ok: true,
      admit: ["John", "John UsefulNote", "Alex Morgan"],
    });
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/v1/seat-requests"))).toBe(
      true,
    );
    brokerUp = false;
    expect(await harness.dispatch({ type: "LOBBY_REQUEST", names: ["John"] })).toEqual({
      ok: true,
      admit: [],
    });
    expect(await harness.dispatch({ type: "LOBBY_REQUEST", names: [] })).toEqual({
      ok: true,
      admit: [],
    });
  });

  it("remembers which seat this plugin install is, and refuses names that are not seat slugs", async () => {
    const harness = createHarness();
    expect(await harness.dispatch({ type: "SEAT_IDENTITY_SET", seat: "Bad Seat!" })).toEqual({
      ok: false,
      error: "invalid_seat",
    });
    expect(await harness.dispatch({ type: "SEAT_IDENTITY_SET", seat: "John" })).toEqual({
      ok: true,
      seat: "john",
    });
    expect(harness.chrome.storage.local.set).toHaveBeenCalledWith({ seatIdentity: "john" });
  });

  it("runs the teammate's session from its own seat: waits to be let in, starts, stops when the seat is leaving", async () => {
    const reports = [];
    let served = false;
    let leaving = false;
    const fetchMock = vi.fn(async (url, init = {}) => {
      const target = String(url);
      if (target.includes("extension-reload-target")) {
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }
      if (target.includes("demo-command")) {
        // The seat asks for its own commands only.
        expect(target).toContain("seat=john");
        if (served) return { ok: true, status: 204, json: async () => null };
        served = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            type: "run_seat_session",
            seat: "john",
            commandId: "seat-cmd-1",
            engineSetting: "openai-live-delegated",
            taskKind: "safe_local_tools",
            fixtureId: null,
            meetingCode: "abc-defg-hij",
          }),
        };
      }
      if (target.includes("seat-requests")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            asking: [],
            leaving: leaving ? [{ alias: "John", meetingCode: "abc-defg-hij" }] : [],
          }),
        };
      }
      if (target.includes("demo-report")) {
        reports.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    const model = { pings: 0, stt: "stopped", active: false };
    const harness = createHarness({
      fetch: fetchMock,
      alarms: true,
      localStore: { seatIdentity: "john" },
      handleTabMessage: async (tabId, message) => {
        expect(tabId).toBe(42);
        const status = () => ({
          ok: true,
          sourceMarker: "sha256:test",
          active: model.active,
          meetingCode: "abc-defg-hij",
          // The host lets the seat in on the second look.
          inMeeting: model.pings >= 2,
          sttStatus: model.stt,
          // The seat's listening bridge was armed on its identity page and is
          // live once the meeting page has loaded.
          bridge: model.pings >= 2 ? { state: "ready", mode: "listener" } : null,
          fixtureStatus: "",
          lobbyAdmitted: [],
        });
        switch (message.type) {
          case "DEMO_PING":
            model.pings += 1;
            if (model.pings >= 2) model.active = true;
            return status();
          case "DEMO_CONFIGURE":
            expect(message.fixtureId).toBeUndefined();
            return { ...status(), applied: true };
          case "DEMO_START":
            expect(message.fixtureId).toBeNull();
            model.stt = "running";
            // The dashboard takes the seat out shortly after the session starts.
            setTimeout(() => {
              leaving = true;
            }, 500);
            return { ...status(), started: true };
          case "DEMO_STOP":
            model.stt = "stopped";
            return status();
          case "DEMO_LEAVE":
            return { ...status(), left: true };
          default:
            return { ok: true };
        }
      },
    });
    harness.alarmListeners[0]({ name: "usefulnote-development-reload" });
    await vi.waitFor(() => expect(reports.map((report) => report.phase)).toContain("complete"), {
      timeout: 40_000,
      interval: 200,
    });
    expect(reports.map((report) => report.phase)).toEqual([
      "claimed",
      "tabs_ready",
      "joined",
      "prepared",
      "started",
      "stopped",
      "complete",
    ]);
    expect(reports[0].detail).toMatchObject({ seat: "john", meetingCode: "abc-defg-hij" });
    expect(reports.at(-1).detail.reason).toBe("leaving");
    expect(model.stt).toBe("stopped");
  }, 45_000);
});
