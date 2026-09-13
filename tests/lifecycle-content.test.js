import { readFileSync } from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import "../extension/src/meet.js";
import "../extension/src/transcript.js";

const contentSource = readFileSync(new URL("../extension/src/content.js", import.meta.url), "utf8");
const Meet = globalThis.UsefulNoteMeet;
const Transcript = globalThis.UsefulNoteTranscript;
const CURRENT_SOURCE_MARKER =
  "sha256:ed8f17ff31a681ae71794a375338fa19f1c7ee8264bfdc4b4765b216d37ecf79";
const TARGET_SOURCE_MARKER = `sha256:${"1".repeat(64)}`;

function deferred() {
  let resolve;
  const promise = new Promise((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

function createHarness(body, options = {}) {
  const dom = new JSDOM(`<html><body>${body}</body></html>`, {
    url: "https://meet.google.com/abc-defg-hij",
  });
  const runtimeListeners = [];
  const intervalCallbacks = [];
  const pageListeners = new Map();
  const sentMessages = [];
  const captionObservers = [];
  const pendingProcessTimers = new Set();
  const postedMessages = [];
  const pageWindow = {
    postMessage: vi.fn((message, targetOrigin) => postedMessages.push({ message, targetOrigin })),
  };
  const localSettings = { engine: "deepgram", ...(options.settings || {}) };
  const trackedSetTimeout = vi.fn((callback, delay) => {
    const timer = setTimeout(() => {
      pendingProcessTimers.delete(timer);
      callback();
    }, delay);
    pendingProcessTimers.add(timer);
    return timer;
  });
  const trackedClearTimeout = vi.fn((timer) => {
    pendingProcessTimers.delete(timer);
    clearTimeout(timer);
  });
  class TrackingMutationObserver {
    constructor(callback) {
      this.inner = new dom.window.MutationObserver(callback);
      this.observe = vi.fn((...args) => this.inner.observe(...args));
      this.disconnect = vi.fn(() => this.inner.disconnect());
      captionObservers.push(this);
    }
  }
  const chrome = {
    runtime: {
      sendMessage: vi.fn(async (message) => {
        sentMessages.push(message);
        if (options.handleRuntime) return options.handleRuntime(message);
        if (message.type === "STT_GET_OWNED_STATE") {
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
        return { ok: true };
      }),
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        },
      },
    },
    storage: {
      local: {
        get: vi.fn((fields, callback) => {
          if (options.getLocal) return options.getLocal(fields, callback);
          callback(Object.fromEntries(fields.map((field) => [field, localSettings[field]])));
        }),
        set: vi.fn((values) => Object.assign(localSettings, values)),
      },
    },
  };
  const context = {
    self: { UsefulNoteMeet: Meet, UsefulNoteTranscript: Transcript },
    window: pageWindow,
    chrome,
    console,
    document: dom.window.document,
    location: dom.window.location,
    MutationObserver: TrackingMutationObserver,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: vi.fn((callback) => {
      intervalCallbacks.push(callback);
      return intervalCallbacks.length;
    }),
    addEventListener: vi.fn((type, listener) => pageListeners.set(type, listener)),
  };
  vm.runInNewContext(contentSource, context);

  function status() {
    return new Promise((resolve) => {
      runtimeListeners[0]({ type: "GET_STATUS" }, {}, resolve);
    });
  }

  function dispatch(message) {
    return new Promise((resolve) => {
      const keepOpen = runtimeListeners[0](message, {}, resolve);
      if (!keepOpen) return;
    });
  }

  return {
    dom,
    chrome,
    status,
    dispatch,
    sentMessages,
    captionObservers,
    pendingProcessTimers,
    trackedClearTimeout,
    syncPresence: intervalCallbacks[0],
    pageListeners,
    localSettings,
    postedMessages,
    dispatchWindowMessage(message, overrides = {}) {
      return pageListeners.get("message")?.({
        source: overrides.source || pageWindow,
        origin: overrides.origin || dom.window.location.origin,
        data: message,
      });
    },
  };
}

describe("content-script meeting lifecycle", () => {
  it("keeps a code-shaped Meet lobby inactive", async () => {
    const harness = createHarness('<button aria-label="Ask to join">Ask to join</button>');

    await expect(harness.status()).resolves.toMatchObject({
      active: false,
      meetingCode: "abc-defg-hij",
    });
    expect(harness.dom.window.document.getElementById("usefulnote-badge")).toBeNull();
    expect(harness.dom.window.document.getElementById("usefulnote-stt-panel")).toBeNull();
    expect(harness.chrome.storage.local.get).not.toHaveBeenCalled();
    expect(harness.sentMessages).toEqual([]);
  });

  it("renders one compact control panel only while joined and saves only its engine setting", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai" },
    });
    const doc = harness.dom.window.document;

    for (const id of [
      "usefulnote-engine",
      "usefulnote-stt-toggle",
      "usefulnote-stt-status",
      "usefulnote-stt-transcripts",
    ]) {
      expect(doc.getElementById(id)).not.toBeNull();
    }
    expect(doc.getElementById("usefulnote-engine").value).toBe("openai");
    expect(harness.chrome.storage.local.get).toHaveBeenCalledWith(["engine"], expect.any(Function));

    harness.syncPresence();
    harness.syncPresence();
    expect(doc.querySelectorAll("#usefulnote-stt-panel")).toHaveLength(1);

    const engine = doc.getElementById("usefulnote-engine");
    engine.value = "assemblyai";
    engine.dispatchEvent(new harness.dom.window.Event("change"));
    expect(harness.chrome.storage.local.set).toHaveBeenCalledWith({ engine: "assemblyai" });
    expect(Object.keys(harness.localSettings)).toEqual(["engine"]);
  });

  it("ignores ordinary page messages and relays only the bounded development reload contract", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            apiKey: "must-not-escape",
            storage: { secret: true },
          };
        }
        return { ok: true };
      },
    });
    const request = {
      marker: "usefulnote-dev-reload-v1",
      direction: "controller-to-content",
      type: "DEV_RELOAD_STATUS",
      requestId: "reload-status-request-1",
    };

    harness.dispatchWindowMessage({ ...request, marker: "ordinary-page-message" });
    harness.dispatchWindowMessage({ ...request, requestId: "short" });
    harness.dispatchWindowMessage(request, { origin: "https://example.com" });
    expect(harness.sentMessages.some((message) => message.type === "DEV_RELOAD_STATUS")).toBe(
      false,
    );

    harness.dispatchWindowMessage(request);
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          ({ message }) => message.type === "DEV_RELOAD_STATUS_RESULT" && message.ok,
        ),
      ).toBe(true),
    );
    expect(harness.sentMessages.find((message) => message.type === "DEV_RELOAD_STATUS")).toEqual({
      type: "DEV_RELOAD_STATUS",
      requestId: request.requestId,
      contentSourceMarker: CURRENT_SOURCE_MARKER,
    });
    const response = harness.postedMessages.find(
      ({ message }) => message.type === "DEV_RELOAD_STATUS_RESULT",
    ).message;
    expect(response).toEqual({
      marker: "usefulnote-dev-reload-v1",
      direction: "content-to-controller",
      type: "DEV_RELOAD_STATUS_RESULT",
      requestId: request.requestId,
      ok: true,
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
    });
    expect(JSON.stringify(response)).not.toMatch(/key|storage|secret/i);
  });

  it("relays only well-formed short-lived activation and confirmation fields", async () => {
    const activation = {
      activationId: "1234567890abcdef1234567890abcdef",
      activationToken: "12".repeat(24),
      expiresAt: Date.now() + 8000,
    };
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_ACTIVATE") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            ...activation,
          };
        }
        if (message.type === "DEV_RELOAD_CONFIRM") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            activationId: activation.activationId,
            reloadAfterMs: 250,
          };
        }
        return { ok: true };
      },
    });
    const base = {
      marker: "usefulnote-dev-reload-v1",
      direction: "controller-to-content",
      requestId: "reload-activation-request-1",
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    };

    harness.dispatchWindowMessage({ ...base, type: "DEV_RELOAD_ACTIVATE" });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "DEV_RELOAD_ACTIVATE")).toBe(
        true,
      ),
    );
    harness.dispatchWindowMessage({
      ...base,
      type: "DEV_RELOAD_CONFIRM",
      activationId: activation.activationId,
      activationToken: activation.activationToken,
    });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "DEV_RELOAD_CONFIRM")).toBe(
        true,
      ),
    );
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(({ message }) => message.type === "DEV_RELOAD_CONFIRM_RESULT"),
      ).toBe(true),
    );
    expect(harness.sentMessages.filter((message) => message.type.startsWith("DEV_RELOAD"))).toEqual(
      [
        {
          type: "DEV_RELOAD_ACTIVATE",
          requestId: base.requestId,
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          currentSourceMarker: CURRENT_SOURCE_MARKER,
          targetSourceMarker: TARGET_SOURCE_MARKER,
        },
        {
          type: "DEV_RELOAD_CONFIRM",
          requestId: base.requestId,
          contentSourceMarker: CURRENT_SOURCE_MARKER,
          currentSourceMarker: CURRENT_SOURCE_MARKER,
          targetSourceMarker: TARGET_SOURCE_MARKER,
          activationId: activation.activationId,
          activationToken: activation.activationToken,
        },
      ],
    );
    expect(
      harness.postedMessages.find(({ message }) => message.type === "DEV_RELOAD_CONFIRM_RESULT")
        .message,
    ).toMatchObject({
      ok: true,
      activationId: activation.activationId,
      reloadAfterMs: 250,
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      backgroundSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    });
  });

  it("keeps Start disabled until the saved engine has finished loading", async () => {
    let finishEngineLoad;
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      getLocal(_fields, callback) {
        finishEngineLoad = callback;
      },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            sessionId: null,
            status: "stopped",
            running: false,
            engines: [],
            transcripts: {},
            providers: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              engines: [message.payload.engineSetting],
              transcripts: {},
              providers: {},
            },
          };
        }
        return { ok: true };
      },
    });
    const toggle = harness.dom.window.document.getElementById("usefulnote-stt-toggle");
    const engine = harness.dom.window.document.getElementById("usefulnote-engine");

    expect(toggle.disabled).toBe(true);
    toggle.click();
    expect(harness.sentMessages.some((message) => message.type === "STT_START_CONFIGURED")).toBe(
      false,
    );

    finishEngineLoad({ engine: "openai" });
    expect(engine.value).toBe("openai");
    expect(toggle.disabled).toBe(false);
    toggle.click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({ engineSetting: "openai" }),
    );
  });

  it("starts with only a generated session id and the nonsecret engine setting", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            sessionId: null,
            status: "stopped",
            running: false,
            engines: [],
            transcripts: {},
            providers: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              engines: ["openai"],
              transcripts: { openai: { finalText: "", partial: "" } },
              providers: { openai: { status: "ready" } },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    doc.getElementById("usefulnote-stt-toggle").click();

    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "STT_START_CONFIGURED")).toBe(
        true,
      ),
    );
    const start = harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED");
    expect(start.type).toBe("STT_START_CONFIGURED");
    expect(Object.keys(start.payload).sort()).toEqual(["engineSetting", "sessionId"]);
    expect(start.payload).toMatchObject({ engineSetting: "openai" });
    expect(start.payload.sessionId).toMatch(/^page-/);
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-status").textContent).toBe(
        "Transcribing this meeting.",
      ),
    );
    expect(doc.querySelector('input[type="password"]')).toBeNull();
    expect(contentSource).not.toMatch(/deepgramKey|assemblyaiKey|openaiKey/);
    expect(JSON.stringify(harness.sentMessages)).not.toMatch(
      /deepgramKey|assemblyaiKey|openaiKey|authorization/i,
    );
  });

  it("discovers the MAIN bridge, relays PCM serially, and exposes only bounded automation state", async () => {
    const firstPcm = deferred();
    let pcmCalls = 0;
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            sessionId: null,
            status: "stopped",
            running: false,
            engines: [],
            transcripts: {},
            providers: {},
          };
        }
        if (message.type === "BRIDGE_PAGE_READY") {
          return {
            ok: true,
            bridge: { state: "ready", mode: "listener", muteVerified: false },
          };
        }
        if (message.type === "BRIDGE_PCM") {
          pcmCalls += 1;
          return pcmCalls === 1
            ? firstPcm.promise
            : { ok: true, sequence: message.payload.sequence };
        }
        if (message.type === "BRIDGE_STATUS") return { ok: true };
        return { ok: true };
      },
    });
    expect(harness.postedMessages[0]).toMatchObject({
      targetOrigin: "https://meet.google.com",
      message: {
        marker: "usefulnote-meet-audio-bridge-v1",
        direction: "content-to-main",
        type: "BRIDGE_DISCOVER",
      },
    });
    harness.dispatchWindowMessage(
      {
        marker: "usefulnote-meet-audio-bridge-v1",
        direction: "main-to-content",
        sourceMarker: CURRENT_SOURCE_MARKER,
        type: "BRIDGE_READY",
        runId: "listener-run",
        mode: "listener",
        state: "hooked",
      },
      { source: {} },
    );
    expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PAGE_READY")).toBe(
      false,
    );
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      type: "BRIDGE_READY",
      runId: "listener-run",
      mode: "listener",
      state: "hooked",
    });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PAGE_READY")).toBe(
        true,
      ),
    );
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          (item) =>
            item.message.type === "BRIDGE_CONTROL" && item.message.state === "background_ready",
        ),
      ).toBe(true),
    );

    await expect(
      harness.dispatch({
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "stt-session",
          state: "start",
        },
      }),
    ).resolves.toEqual({ ok: true });
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      type: "BRIDGE_STATUS",
      runId: "listener-run",
      mode: "listener",
      sessionId: "stt-session",
      state: "running",
    });
    const pcm = (sequence) => ({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      type: "BRIDGE_PCM",
      runId: "listener-run",
      mode: "listener",
      sessionId: "stt-session",
      state: "chunk",
      sequence,
      sampleRate: 48000,
      pcmBase64: "AAAA",
    });
    harness.dispatchWindowMessage({ ...pcm(1), sourceMarker: TARGET_SOURCE_MARKER });
    expect(pcmCalls).toBe(0);
    harness.dispatchWindowMessage(pcm(1));
    harness.dispatchWindowMessage(pcm(2));
    await vi.waitFor(() => expect(pcmCalls).toBe(1));
    firstPcm.resolve({ ok: true, sequence: 1 });
    await vi.waitFor(() => expect(pcmCalls).toBe(2));

    const panel = harness.dom.window.document.getElementById("usefulnote-stt-panel");
    expect(panel.getAttribute("data-usefulnote-input-kind")).toBe("meet-page-pcm16");
    expect(panel.getAttribute("data-usefulnote-bridge-state")).toBe("running");
    expect(panel.getAttribute("data-usefulnote-bridge-sequence")).toBe("2");
    expect(panel.getAttribute("data-usefulnote-session-present")).toBe("true");
    expect(panel.outerHTML).not.toMatch(/listener-run|stt-session|abc-defg-hij|token|api.?key/i);

    harness.dispatchWindowMessage(pcm(4));
    await vi.waitFor(() =>
      expect(panel.getAttribute("data-usefulnote-bridge-error")).toBe("bridge_sequence_invalid"),
    );
    expect(panel.getAttribute("data-usefulnote-bridge-state")).toBe("error");
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.some(
          (message) => message.type === "BRIDGE_STATUS" && message.payload.state === "error",
        ),
      ).toBe(true),
    );
  });

  it("keeps a clean visible Stop terminal when an earlier PCM acknowledgement fails late", async () => {
    const latePcm = deferred();
    const running = {
      sessionId: "stt-session",
      status: "running",
      running: true,
      inputKind: "meet-page-pcm16",
      engines: ["openai"],
      transcripts: {
        openai: {
          finalText: "Decision: ship the prototype.",
          partial: "",
          segments: [],
          events: [{ finality: "final", text: "Decision: ship the prototype." }],
        },
      },
      providers: { openai: { status: "ready" } },
    };
    const stopped = { ...running, status: "stopped", running: false };
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") return running;
        if (message.type === "BRIDGE_PAGE_READY") {
          return { ok: true, bridge: { state: "ready", mode: "listener" } };
        }
        if (message.type === "BRIDGE_PCM") return latePcm.promise;
        if (message.type === "STT_STOP_OWNED") return { ok: true, session: stopped };
        return { ok: true };
      },
    });
    const bridgeBase = {
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      runId: "listener-run",
      mode: "listener",
    };
    harness.dispatchWindowMessage({ ...bridgeBase, type: "BRIDGE_READY", state: "hooked" });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PAGE_READY")).toBe(
        true,
      ),
    );
    await expect(
      harness.dispatch({
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "stt-session",
          state: "start",
        },
      }),
    ).resolves.toEqual({ ok: true });
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_STATUS",
      sessionId: "stt-session",
      state: "running",
    });
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_PCM",
      sessionId: "stt-session",
      state: "chunk",
      sequence: 1,
      sampleRate: 48000,
      pcmBase64: "AAAA",
    });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PCM")).toBe(true),
    );

    const doc = harness.dom.window.document;
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-toggle").textContent).toBe("Stop"),
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-status").textContent).toBe(
        "Stopped. Latest transcript retained.",
      ),
    );
    await expect(
      harness.dispatch({
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "stt-session",
          state: "cleanup",
        },
      }),
    ).resolves.toEqual({ ok: true });
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_STATUS",
      sessionId: "stt-session",
      state: "cleaned",
    });
    latePcm.resolve({ ok: false, error: "bridge_session_missing" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(doc.getElementById("usefulnote-stt-status").textContent).toBe(
      "Stopped. Latest transcript retained.",
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "Decision: ship the prototype.",
    );
    expect(
      doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-bridge-state"),
    ).toBe("cleaned");
    expect(
      doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-bridge-error"),
    ).toBe("none");
  });

  it("still reports a failed PCM acknowledgement for the current running session", async () => {
    const failedPcm = deferred();
    const running = {
      sessionId: "stt-session",
      status: "running",
      running: true,
      inputKind: "meet-page-pcm16",
      engines: ["openai"],
      transcripts: {},
      providers: { openai: { status: "ready" } },
    };
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") return running;
        if (message.type === "BRIDGE_PAGE_READY") {
          return { ok: true, bridge: { state: "ready", mode: "listener" } };
        }
        if (message.type === "BRIDGE_PCM") return failedPcm.promise;
        return { ok: true };
      },
    });
    const bridgeBase = {
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      runId: "listener-run",
      mode: "listener",
    };
    harness.dispatchWindowMessage({ ...bridgeBase, type: "BRIDGE_READY", state: "hooked" });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PAGE_READY")).toBe(
        true,
      ),
    );
    await expect(
      harness.dispatch({
        type: "BRIDGE_CONTROL",
        payload: {
          runId: "listener-run",
          mode: "listener",
          sessionId: "stt-session",
          state: "start",
        },
      }),
    ).resolves.toEqual({ ok: true });
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_STATUS",
      sessionId: "stt-session",
      state: "running",
    });
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_PCM",
      sessionId: "stt-session",
      state: "chunk",
      sequence: 1,
      sampleRate: 48000,
      pcmBase64: "AAAA",
    });
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "BRIDGE_PCM")).toBe(true),
    );
    await vi.waitFor(() =>
      expect(harness.dom.window.document.getElementById("usefulnote-stt-toggle").textContent).toBe(
        "Stop",
      ),
    );

    failedPcm.resolve({ ok: false, error: "provider_pcm_send_failed" });
    await vi.waitFor(() =>
      expect(harness.dom.window.document.getElementById("usefulnote-stt-status").textContent).toBe(
        "Meeting audio bridge failed.",
      ),
    );
    const panel = harness.dom.window.document.getElementById("usefulnote-stt-panel");
    expect(panel.getAttribute("data-usefulnote-bridge-state")).toBe("error");
    expect(panel.getAttribute("data-usefulnote-bridge-error")).toBe("provider_pcm_send_failed");
  });

  it("shows sanitized speaker mute readiness while keeping transcription Start disabled", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "BRIDGE_PAGE_READY") {
          return {
            ok: true,
            bridge: { state: "ready", mode: "speaker", muteVerified: true },
          };
        }
        if (message.type === "STT_GET_OWNED_STATE") return null;
        return { ok: true };
      },
    });
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      sourceMarker: CURRENT_SOURCE_MARKER,
      type: "BRIDGE_READY",
      runId: "speaker-run",
      mode: "speaker",
      state: "hooked",
    });
    const panel = harness.dom.window.document.getElementById("usefulnote-stt-panel");
    await vi.waitFor(() =>
      expect(panel.getAttribute("data-usefulnote-mute-state")).toBe("verified"),
    );
    expect(panel.getAttribute("data-usefulnote-bridge-state")).toBe("ready");
    expect(panel.getAttribute("data-usefulnote-input-kind")).toBe("meet-speaker-injection");
    expect(harness.dom.window.document.getElementById("usefulnote-stt-toggle").disabled).toBe(true);
    expect(panel.outerHTML).not.toMatch(/speaker-run|abc-defg-hij|token|api.?key/i);
  });

  it("polls and renders provider status/transcript, then uses the sender-scoped stop path", async () => {
    const running = {
      sessionId: "owned-session",
      tabId: 42,
      meetingCode: "abc-defg-hij",
      inputKind: "meet-tab-audio",
      status: "running",
      running: true,
      engines: ["deepgram"],
      transcripts: {
        deepgram: {
          finalText: "Decision: ship Tuesday.\nOwner is Priya.\nUnattributed note.",
          partial: "Blocker is",
          partialMetadata: { participant: { providerSpeakerId: "B" } },
          segments: [
            {
              text: "Decision: ship Tuesday.",
              participant: { providerSpeakerId: "A" },
              speakerSegments: [],
            },
            {
              text: "Owner is Priya.",
              participant: { providerSpeakerId: null },
              speakerSegments: [{ speaker: "B", text: "Owner is Priya." }],
            },
            {
              text: "Unattributed note.",
              participant: { providerSpeakerId: null },
              speakerSegments: [],
            },
          ],
          events: [
            { finality: "final", text: "Decision: ship Tuesday." },
            { finality: "final", text: "Owner is Priya." },
            { finality: "interim", text: "Blocker is" },
          ],
        },
      },
      providers: { deepgram: { status: "ready" } },
    };
    const stopped = { ...running, status: "stopped", running: false };
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") return running;
        if (message.type === "STT_STOP_OWNED") return { ok: true, session: stopped };
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;

    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
        "Decision: ship Tuesday.",
      ),
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "deepgram [ready]",
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "Provider speaker A: Decision: ship Tuesday.",
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "Provider speaker B: Owner is Priya.",
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "Provider speaker unavailable: Unattributed note.",
    );
    expect(doc.getElementById("usefulnote-stt-transcripts").textContent).toContain(
      "… Provider speaker B: Blocker is",
    );
    expect(doc.getElementById("usefulnote-stt-toggle").textContent).toBe("Stop");
    const evidencePanel = doc.getElementById("usefulnote-stt-panel");
    expect(evidencePanel.getAttribute("data-usefulnote-input-kind")).toBe("meet-tab-audio");
    expect(evidencePanel.getAttribute("data-usefulnote-stt-state")).toBe("running");
    expect(evidencePanel.getAttribute("data-usefulnote-engine")).toBe("deepgram");
    expect(evidencePanel.getAttribute("data-usefulnote-provider-status")).toBe("deepgram:ready");
    expect(evidencePanel.getAttribute("data-usefulnote-session-present")).toBe("true");
    expect(evidencePanel.getAttribute("data-usefulnote-final-events")).toBe("2");
    expect(evidencePanel.getAttribute("data-usefulnote-interim-events")).toBe("1");

    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(harness.sentMessages.some((message) => message.type === "STT_STOP_OWNED")).toBe(true),
    );
    expect(harness.sentMessages.find((message) => message.type === "STT_STOP_OWNED")).toEqual({
      type: "STT_STOP_OWNED",
    });
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-toggle").textContent).toBe("Start"),
    );
    expect(doc.getElementById("usefulnote-stt-status").textContent).toBe(
      "Stopped. Latest transcript retained.",
    );
  });

  it("notifies the worker with the departed meeting identity when in-call presence ends", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>');
    expect(harness.dom.window.document.getElementById("usefulnote-badge")).not.toBeNull();

    harness.dom.window.document.querySelector('button[aria-label="Leave call"]').remove();
    harness.syncPresence();

    expect(harness.sentMessages).toContainEqual({
      type: "STT_MEETING_LEFT",
      meetingCode: "abc-defg-hij",
      reason: "meeting_presence_lost",
    });
    expect(harness.dom.window.document.getElementById("usefulnote-badge")).toBeNull();
    expect(harness.dom.window.document.getElementById("usefulnote-stt-panel")).toBeNull();
    await expect(harness.status()).resolves.toMatchObject({ active: false });
  });

  it("deactivates once on a visible post-call page with a hidden retained Leave control", async () => {
    const harness = createHarness(`
      <div id="retained-controls"><button aria-label="Leave call">Leave</button></div>
      <div role="region" aria-label="Captions">
        <div id="caption-row"><span>Alice</span><span>hello</span></div>
      </div>
    `);
    const doc = harness.dom.window.document;
    const observer = harness.captionObservers[0];
    expect(doc.getElementById("usefulnote-badge")).not.toBeNull();
    expect(observer.observe).toHaveBeenCalledOnce();

    doc.getElementById("caption-row").append(" team");
    await new Promise((resolve) => setTimeout(resolve, 350));
    await expect(harness.status()).resolves.toMatchObject({
      active: true,
      transcript: ["Alice hello team"],
    });

    doc.getElementById("caption-row").append(" pending but canceled");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.pendingProcessTimers.size).toBe(1);

    const retainedControls = doc.getElementById("retained-controls");
    retainedControls.setAttribute("aria-hidden", "true");
    retainedControls.style.display = "none";
    const postCall = doc.createElement("main");
    postCall.innerHTML = "<h1>You've left the meeting</h1><button>Return to home screen</button>";
    doc.body.appendChild(postCall);

    harness.syncPresence();

    expect(doc.getElementById("usefulnote-badge")).toBeNull();
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(harness.trackedClearTimeout).toHaveBeenCalledOnce();
    expect(harness.pendingProcessTimers.size).toBe(0);
    expect(harness.sentMessages.filter((message) => message.type === "STT_MEETING_LEFT")).toEqual([
      {
        type: "STT_MEETING_LEFT",
        meetingCode: "abc-defg-hij",
        reason: "meeting_presence_lost",
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await expect(harness.status()).resolves.toMatchObject({
      active: false,
      meetingCode: "abc-defg-hij",
      transcript: [],
    });

    harness.syncPresence();
    expect(
      harness.sentMessages.filter((message) => message.type === "STT_MEETING_LEFT"),
    ).toHaveLength(1);
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });

  it("mirrors only bounded aggregate audio health in the accessible meeting badge", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>');
    const badge = harness.dom.window.document.getElementById("usefulnote-badge");
    expect(badge.getAttribute("role")).toBe("status");
    expect(badge.getAttribute("aria-live")).toBe("polite");

    await expect(
      harness.dispatch({
        type: "AUDIO_CHECK_STATUS",
        payload: {
          requestId: "audio-check-current",
          status: "complete",
          result: {
            state: "detected",
            durationMs: 1800,
            frameCount: 37,
            rms: 0.25,
            rawAudio: "must-not-appear",
            transcript: "must-not-appear",
          },
          error: null,
        },
      }),
    ).resolves.toEqual({ ok: true });
    expect(badge.textContent).toBe(
      "UsefulNote active - tab audio detected (1800 ms, 37 frames, RMS 0.25)",
    );
    expect(badge.textContent).not.toContain("must-not-appear");
  });

  it("labels captured silence as a successful check and rejects unbounded metrics", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>');
    const badge = harness.dom.window.document.getElementById("usefulnote-badge");

    await expect(
      harness.dispatch({
        type: "AUDIO_CHECK_STATUS",
        payload: {
          status: "complete",
          result: { state: "silent", durationMs: 1800, frameCount: 37, rms: 0 },
        },
      }),
    ).resolves.toEqual({ ok: true });
    expect(badge.textContent).toContain("tab capture worked; silence observed");

    await expect(
      harness.dispatch({
        type: "AUDIO_CHECK_STATUS",
        payload: {
          status: "complete",
          result: { state: "detected", durationMs: 999_999, frameCount: 37, rms: 0.25 },
        },
      }),
    ).resolves.toEqual({ ok: false });
    expect(badge.textContent).toContain("tab capture worked; silence observed");
  });
});
