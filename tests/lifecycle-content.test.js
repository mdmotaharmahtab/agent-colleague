import { readFileSync } from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import "../extension/src/meet.js";
import "../extension/src/transcript.js";

const contentSource = readFileSync(new URL("../extension/src/content.js", import.meta.url), "utf8");
// The manifest loads the content script as several files sharing one page
// scope. meet.js and transcript.js reach it through `self` here (so a test can
// override Meet), and the rest run in the manifest's order in one context.
const CONTENT_SCRIPTS_PROVIDED_BY_TEST = new Set(["src/meet.js", "src/transcript.js"]);
const contentScriptSources = JSON.parse(
  readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"),
)
  .content_scripts[0].js.filter((path) => !CONTENT_SCRIPTS_PROVIDED_BY_TEST.has(path))
  .map((path) => ({
    path,
    source: readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8"),
  }));

function runContentScripts(globals) {
  const context = vm.createContext(globals);
  for (const { path, source } of contentScriptSources) {
    vm.runInContext(source, context, { filename: path });
  }
  return context;
}

const Meet = globalThis.UsefulNoteMeet;
const Transcript = globalThis.UsefulNoteTranscript;
const currentSourceMarkerMatch = contentSource.match(
  /const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/,
);
const CURRENT_SOURCE_MARKER = `sha256:${currentSourceMarkerMatch?.[1] || currentSourceMarkerMatch?.[2]}`;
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
  const meet = { ...Meet, ...(options.meet || {}) };
  const pageWindow = {
    postMessage: vi.fn((message, targetOrigin) => postedMessages.push({ message, targetOrigin })),
  };
  const localSettings = { engine: "deepgram", ...(options.settings || {}) };
  const pageLocation = options.location || dom.window.location;
  if (options.sessionStorage) {
    for (const [key, value] of Object.entries(options.sessionStorage)) {
      dom.window.sessionStorage.setItem(key, value);
    }
  }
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
    self: { UsefulNoteMeet: meet, UsefulNoteTranscript: Transcript },
    window: pageWindow,
    chrome,
    console,
    document: dom.window.document,
    location: pageLocation,
    sessionStorage: dom.window.sessionStorage,
    crypto: options.crypto || globalThis.crypto,
    URLSearchParams,
    Uint8Array,
    btoa: dom.window.btoa.bind(dom.window),
    atob: dom.window.atob.bind(dom.window),
    MutationObserver: TrackingMutationObserver,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: vi.fn((callback) => {
      intervalCallbacks.push(callback);
      return intervalCallbacks.length;
    }),
    addEventListener: vi.fn((type, listener) => pageListeners.set(type, listener)),
  };
  runContentScripts(context);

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
    location: pageLocation,
    sessionStorage: dom.window.sessionStorage,
    dispatchWindowMessage(message, overrides = {}) {
      return pageListeners.get("message")?.({
        source: overrides.source || pageWindow,
        origin: overrides.origin || dom.window.location.origin,
        data: message,
      });
    },
  };
}

describe("one-action demo handlers", () => {
  it("reports the tab's status without being in a meeting", async () => {
    const harness = createHarness("<div>lobby</div>");
    const status = await harness.dispatch({ type: "DEMO_PING" });
    expect(status).toMatchObject({
      ok: true,
      meetingCode: "abc-defg-hij",
      inMeeting: false,
      active: false,
      sttStatus: "stopped",
      bridge: null,
    });
    expect(typeof status.sourceMarker).toBe("string");
  });

  it("mutes, clicks Meet's own join button, and confirms once the call controls appear", async () => {
    const harness = createHarness(
      '<button aria-label="Turn off microphone">mic</button>' +
        '<button aria-label="Turn off camera">cam</button>' +
        '<button id="switch">Switch here</button>' +
        '<button id="join">Join now</button>',
    );
    const document = harness.dom.window.document;
    const clicks = [];
    document
      .querySelector('[aria-label="Turn off microphone"]')
      .addEventListener("click", (event) => {
        clicks.push("mic");
        event.currentTarget.setAttribute("aria-label", "Turn on microphone");
      });
    document.querySelector('[aria-label="Turn off camera"]').addEventListener("click", (event) => {
      clicks.push("cam");
      event.currentTarget.setAttribute("aria-label", "Turn on camera");
    });
    document.getElementById("switch").addEventListener("click", () => clicks.push("switch"));
    document.getElementById("join").addEventListener("click", () => {
      clicks.push("join");
      const leave = document.createElement("button");
      leave.setAttribute("aria-label", "Leave call");
      leave.textContent = "Leave";
      document.body.appendChild(leave);
    });
    const result = await harness.dispatch({
      type: "DEMO_JOIN",
      mute: ["microphone", "camera"],
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ ok: true, joined: true, attempts: 1, inMeeting: true });
    expect(clicks).toEqual(["mic", "cam", "join"]);
  });

  it("matches Meet's join button even when its text carries an icon ligature, and never picks Switch here", async () => {
    const harness = createHarness(
      '<button id="switch">swap_horiz Switch here</button>' +
        '<button id="join">add_to_queue Join here too</button>',
    );
    const document = harness.dom.window.document;
    const clicks = [];
    document.getElementById("switch").addEventListener("click", () => clicks.push("switch"));
    document.getElementById("join").addEventListener("click", () => {
      clicks.push("join");
      const leave = document.createElement("button");
      leave.setAttribute("aria-label", "Leave call");
      leave.textContent = "Leave";
      document.body.appendChild(leave);
    });
    const result = await harness.dispatch({ type: "DEMO_JOIN", mute: [], timeoutMs: 10_000 });
    expect(result).toMatchObject({ ok: true, joined: true, attempts: 1 });
    expect(clicks).toEqual(["join"]);
  });

  it("refuses to prepare with a precise reason while the development controls stay hidden", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>');
    await harness.dispatch({ type: "DEMO_PING" });
    // No selection fields: this test is about the hidden controls, not the
    // option lists (which the fake page does not populate).
    const result = await harness.dispatch({ type: "DEMO_PREPARE", timeoutMs: 1_500 });
    expect(result).toMatchObject({ ok: false, error: "dev_controls_unavailable" });
    expect(result.revealAttempts).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it("gives up joining with a clear reason when no join button ever appears", async () => {
    const harness = createHarness("<div>Waiting for the host</div>");
    const result = await harness.dispatch({ type: "DEMO_JOIN", mute: [], timeoutMs: 5_000 });
    expect(result).toMatchObject({ ok: true, joined: false, attempts: 0, error: "join_timeout" });
  }, 15_000);

  it("turns Meet captions on when the listening tab joins, so the record gets speaker names", async () => {
    const harness = createHarness(
      '<button aria-label="Leave call">Leave</button><button aria-label="Turn on captions (c)">CC</button>',
    );
    const doc = harness.dom.window.document;
    let clicks = 0;
    doc.querySelector('[aria-label="Turn on captions (c)"]').addEventListener("click", () => {
      clicks += 1;
    });
    await expect(
      harness.dispatch({ type: "DEMO_JOIN", mute: [], captions: true, timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ joined: true });
    expect(clicks).toBe(1);
    await harness.dispatch({ type: "DEMO_JOIN", mute: [], timeoutMs: 5_000 });
    expect(clicks).toBe(1);
  });

  it("leaves the call through Meet's own button", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>');
    const document = harness.dom.window.document;
    let left = false;
    document.querySelector('[aria-label="Leave call"]').addEventListener("click", () => {
      left = true;
    });
    const result = await harness.dispatch({ type: "DEMO_LEAVE" });
    expect(result).toMatchObject({ ok: true, left: true });
    expect(left).toBe(true);
  });
});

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

  it("relays a bounded tab-activation request and posts only the activated tab id", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_TAB_ACTIVATE") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            activatedTabId: 43,
            activatedTarget: message.target,
            secret: "must-not-escape",
          };
        }
        return { ok: true };
      },
    });
    const request = {
      marker: "usefulnote-dev-reload-v1",
      direction: "controller-to-content",
      type: "DEV_TAB_ACTIVATE",
      requestId: "tab-activate-request-1",
      target: "other",
    };
    harness.dispatchWindowMessage({ ...request, target: "everything" });
    expect(harness.sentMessages.filter((m) => m.type === "DEV_TAB_ACTIVATE")).toHaveLength(0);

    harness.dispatchWindowMessage(request);
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          ({ message }) => message.type === "DEV_TAB_ACTIVATE_RESULT" && message.ok,
        ),
      ).toBe(true),
    );
    const sent = harness.sentMessages.find((m) => m.type === "DEV_TAB_ACTIVATE");
    expect(sent).toMatchObject({
      target: "other",
      requestId: "tab-activate-request-1",
      contentSourceMarker: CURRENT_SOURCE_MARKER,
    });
    const posted = harness.postedMessages.find(
      ({ message }) => message.type === "DEV_TAB_ACTIVATE_RESULT",
    ).message;
    expect(posted.activatedTabId).toBe(43);
    expect(JSON.stringify(posted)).not.toMatch(/must-not-escape/);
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

    await vi.waitFor(() =>
      expect(
        harness.sentMessages.filter((message) => message.type === "DEV_RELOAD_STATUS"),
      ).toHaveLength(1),
    );
    const initialStatusCount = harness.sentMessages.length;

    harness.dispatchWindowMessage({ ...request, marker: "ordinary-page-message" });
    harness.dispatchWindowMessage({ ...request, requestId: "short" });
    harness.dispatchWindowMessage(request, { origin: "https://example.com" });
    expect(harness.sentMessages).toHaveLength(initialStatusCount);

    harness.dispatchWindowMessage(request);
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          ({ message }) => message.type === "DEV_RELOAD_STATUS_RESULT" && message.ok,
        ),
      ).toBe(true),
    );
    expect(harness.sentMessages.find((message) => message.requestId === request.requestId)).toEqual(
      {
        type: "DEV_RELOAD_STATUS",
        requestId: request.requestId,
        contentSourceMarker: CURRENT_SOURCE_MARKER,
      },
    );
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
    expect(
      harness.sentMessages.filter((message) =>
        ["DEV_RELOAD_ACTIVATE", "DEV_RELOAD_CONFIRM"].includes(message.type),
      ),
    ).toEqual([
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
    ]);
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

  it("keeps the visible reload control hidden and disabled without development status", async () => {
    const developmentStatus = deferred();
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") return developmentStatus.promise;
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const control = doc.getElementById("usefulnote-dev-reload");
    const input = doc.getElementById("usefulnote-dev-reload-target");
    const button = doc.getElementById("usefulnote-dev-reload-apply");

    expect(control.hidden).toBe(true);
    expect(input.disabled).toBe(true);
    expect(button.disabled).toBe(true);

    developmentStatus.resolve({ ok: false, error: "dev_reload_not_development" });
    await developmentStatus.promise;
    await Promise.resolve();
    expect(control.hidden).toBe(true);
    expect(input.disabled).toBe(true);
    expect(button.disabled).toBe(true);
  });

  it("rejects malformed and already-active markers before activation", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const control = doc.getElementById("usefulnote-dev-reload");
    const input = doc.getElementById("usefulnote-dev-reload-target");
    const button = doc.getElementById("usefulnote-dev-reload-apply");
    const status = doc.getElementById("usefulnote-dev-reload-visible-status");
    await vi.waitFor(() => expect(control.hidden).toBe(false));

    input.value = "sha256:not-an-exact-marker";
    button.click();
    expect(status.textContent).toBe("Enter an exact sha256 source marker.");
    input.value = CURRENT_SOURCE_MARKER;
    button.click();
    expect(status.textContent).toBe("That source is already active.");
    expect(harness.sentMessages.some((message) => message.type === "DEV_RELOAD_ACTIVATE")).toBe(
      false,
    );
  });

  it("activates and confirms a visible development update with one matching request", async () => {
    const activationId = "12".repeat(16);
    const activationToken = "34".repeat(24);
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        if (message.type === "DEV_RELOAD_ACTIVATE") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            activationId,
            activationToken,
            expiresAt: Date.now() + 8000,
          };
        }
        if (message.type === "DEV_RELOAD_CONFIRM") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            activationId,
            reloadAfterMs: 250,
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const control = doc.getElementById("usefulnote-dev-reload");
    const input = doc.getElementById("usefulnote-dev-reload-target");
    const button = doc.getElementById("usefulnote-dev-reload-apply");
    const status = doc.getElementById("usefulnote-dev-reload-visible-status");
    await vi.waitFor(() => expect(control.hidden).toBe(false));

    input.value = TARGET_SOURCE_MARKER;
    button.click();
    await vi.waitFor(() => expect(status.textContent).toBe("Update accepted. Reloading…"));
    const operation = harness.sentMessages.filter((message) =>
      ["DEV_RELOAD_ACTIVATE", "DEV_RELOAD_CONFIRM"].includes(message.type),
    );
    expect(operation).toHaveLength(2);
    expect(operation[0]).toMatchObject({
      type: "DEV_RELOAD_ACTIVATE",
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
    });
    expect(operation[0].requestId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(operation[1]).toEqual({
      type: "DEV_RELOAD_CONFIRM",
      requestId: operation[0].requestId,
      contentSourceMarker: CURRENT_SOURCE_MARKER,
      currentSourceMarker: CURRENT_SOURCE_MARKER,
      targetSourceMarker: TARGET_SOURCE_MARKER,
      activationId,
      activationToken,
    });
    expect(button.disabled).toBe(true);
  });

  it("reports a visible activation failure and allows a corrected retry", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        if (message.type === "DEV_RELOAD_ACTIVATE") {
          return { ok: false, error: "dev_reload_busy" };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const input = doc.getElementById("usefulnote-dev-reload-target");
    const button = doc.getElementById("usefulnote-dev-reload-apply");
    const status = doc.getElementById("usefulnote-dev-reload-visible-status");
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    input.value = TARGET_SOURCE_MARKER;
    button.click();
    await vi.waitFor(() => expect(status.textContent).toBe("Development update could not start."));
    expect(input.disabled).toBe(false);
    expect(button.disabled).toBe(false);
    expect(harness.sentMessages.some((message) => message.type === "DEV_RELOAD_CONFIRM")).toBe(
      false,
    );
  });

  it("keeps the one-use activation token out of visible and page-message state", async () => {
    const activationId = "56".repeat(16);
    const activationToken = "78".repeat(24);
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        if (message.type === "DEV_RELOAD_ACTIVATE") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            activationId,
            activationToken,
            expiresAt: Date.now() + 8000,
          };
        }
        if (message.type === "DEV_RELOAD_CONFIRM") {
          return {
            ok: true,
            backgroundSourceMarker: CURRENT_SOURCE_MARKER,
            targetSourceMarker: TARGET_SOURCE_MARKER,
            activationId,
            reloadAfterMs: 250,
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const input = doc.getElementById("usefulnote-dev-reload-target");
    const button = doc.getElementById("usefulnote-dev-reload-apply");
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    input.value = TARGET_SOURCE_MARKER;
    button.click();
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-dev-reload-visible-status").textContent).toBe(
        "Update accepted. Reloading…",
      ),
    );
    expect(doc.documentElement.outerHTML).not.toContain(activationToken);
    expect(JSON.stringify(harness.postedMessages)).not.toContain(activationToken);
    expect(JSON.stringify(harness.localSettings)).not.toContain(activationToken);
  });

  it("prepares listener and speaker roles through visible controls in the signed-in Meet tab", async () => {
    for (const mode of ["listener", "speaker"]) {
      const reload = vi.fn();
      const location = {
        href: "https://meet.google.com/abc-defg-hij",
        origin: "https://meet.google.com",
        pathname: "/abc-defg-hij",
        reload,
      };
      const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
        location,
        handleRuntime(message) {
          if (message.type === "DEV_RELOAD_STATUS") {
            return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
          }
          return { ok: true };
        },
      });
      const doc = harness.dom.window.document;
      await vi.waitFor(() =>
        expect(doc.getElementById("usefulnote-dev-reload").hidden).toBe(false),
      );
      expect(doc.body.textContent).toContain(`Loaded extension source: ${CURRENT_SOURCE_MARKER}`);

      const fixture = doc.getElementById("usefulnote-action-fixture");
      fixture.value = "natural-named-action-meeting-v2";
      fixture.dispatchEvent(new harness.dom.window.Event("change"));
      const role = doc.getElementById("usefulnote-dev-fixture-mode");
      role.value = mode;
      role.dispatchEvent(new harness.dom.window.Event("change"));
      doc.getElementById("usefulnote-dev-fixture-prepare").click();

      const activation = JSON.parse(
        harness.sessionStorage.getItem("usefulnote.meetAudioBridge.v1"),
      );
      expect(activation).toMatchObject({
        marker: "usefulnote-meet-audio-activation-v1",
        mode,
        taskKind: "action_item",
        fixtureId: "natural-named-action-meeting-v2",
        meetingPath: "/abc-defg-hij",
        maxDurationMs: 120000,
      });
      expect(activation.runId).toMatch(new RegExp(`^visible-${mode}-`));
      expect(activation.expiresAt).toBeGreaterThan(Date.now());
      if (mode === "speaker") {
        expect(activation.expectedSha256).toBe(
          "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30",
        );
      } else {
        expect(activation).not.toHaveProperty("expectedSha256");
      }
      expect(reload).toHaveBeenCalledOnce();
    }
  });

  it("binds the visible meeting-summary selection to its fixed speaker fixture", async () => {
    const reload = vi.fn();
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      location: {
        href: "https://meet.google.com/abc-defg-hij",
        origin: "https://meet.google.com",
        pathname: "/abc-defg-hij",
        reload,
      },
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    await vi.waitFor(() => expect(doc.getElementById("usefulnote-dev-reload").hidden).toBe(false));
    const task = doc.getElementById("usefulnote-task-kind");
    task.value = "meeting_summary";
    task.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const fixture = doc.getElementById("usefulnote-action-fixture");
    fixture.value = "natural-named-summary-meeting-v1";
    fixture.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const role = doc.getElementById("usefulnote-dev-fixture-mode");
    role.value = "speaker";
    role.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    doc.getElementById("usefulnote-dev-fixture-prepare").click();

    expect(
      JSON.parse(harness.sessionStorage.getItem("usefulnote.meetAudioBridge.v1")),
    ).toMatchObject({
      mode: "speaker",
      taskKind: "meeting_summary",
      fixtureId: "natural-named-summary-meeting-v1",
      expectedSha256: "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8",
    });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("loads the hash-bound repository WAV through correlated MAIN-bridge messages", async () => {
    const bytes = Buffer.alloc(44);
    bytes.write("RIFF", 0, "ascii");
    bytes.write("WAVE", 8, "ascii");
    const expectedSha256 = "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
    const activation = {
      marker: "usefulnote-meet-audio-activation-v1",
      runId: "visible-speaker-test",
      mode: "speaker",
      taskKind: "action_item",
      fixtureId: "natural-named-action-meeting-v2",
      expiresAt: Date.now() + 600000,
      meetingPath: "/abc-defg-hij",
      maxDurationMs: 120000,
      expectedSha256,
    };
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      crypto: {
        subtle: {
          async digest() {
            return Uint8Array.from(
              expectedSha256.match(/../g).map((part) => Number.parseInt(part, 16)),
            ).buffer;
          },
        },
      },
      sessionStorage: {
        "usefulnote.meetAudioBridge.v1": JSON.stringify(activation),
      },
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        if (message.type === "BRIDGE_PAGE_READY") {
          return { ok: true, bridge: { muteVerified: true } };
        }
        if (message.type === "DEV_ACTION_FIXTURE_GET") {
          return {
            ok: true,
            sourceMarker: CURRENT_SOURCE_MARKER,
            taskKind: "action_item",
            fixtureId: "natural-named-action-meeting-v2",
            sha256: expectedSha256,
            bytes: bytes.length,
            wavBase64: bytes.toString("base64"),
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      type: "BRIDGE_READY",
      runId: activation.runId,
      mode: "speaker",
      state: "hooked",
      sourceMarker: CURRENT_SOURCE_MARKER,
    });
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          ({ message }) =>
            message.type === "BRIDGE_CONTROL" && message.state === "background_ready",
        ),
      ).toBe(true),
    );

    doc.getElementById("usefulnote-dev-fixture-repository-load").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.some(
          (message) =>
            message.type === "DEV_ACTION_FIXTURE_GET" &&
            message.taskKind === "action_item" &&
            message.fixtureId === "natural-named-action-meeting-v2" &&
            message.expectedSha256 === expectedSha256 &&
            message.runId === activation.runId,
        ),
      ).toBe(true),
    );

    let chunk;
    await vi.waitFor(() => {
      chunk = harness.postedMessages.find(
        ({ message }) => message.type === "BRIDGE_SPEAKER_CHUNK",
      )?.message;
      expect(chunk).toBeTruthy();
    });
    expect(Buffer.from(chunk.wavBase64, "base64")).toEqual(bytes);
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      type: "BRIDGE_SPEAKER_RESULT",
      requestId: chunk.requestId,
      runId: activation.runId,
      mode: "speaker",
      sourceMarker: CURRENT_SOURCE_MARKER,
      ok: true,
      sequence: 1,
      bytes: bytes.length,
    });

    let finish;
    await vi.waitFor(() => {
      finish = harness.postedMessages.find(
        ({ message }) => message.type === "BRIDGE_SPEAKER_FINISH",
      )?.message;
      expect(finish).toBeTruthy();
    });
    harness.dispatchWindowMessage({
      marker: "usefulnote-meet-audio-bridge-v1",
      direction: "main-to-content",
      type: "BRIDGE_SPEAKER_RESULT",
      requestId: finish.requestId,
      runId: activation.runId,
      mode: "speaker",
      sourceMarker: CURRENT_SOURCE_MARKER,
      ok: true,
      durationMs: 78600,
    });

    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-dev-fixture-play").disabled).toBe(false),
    );
    expect(doc.getElementById("usefulnote-dev-fixture-status").textContent).toBe(
      "Conversation loaded and ready to play.",
    );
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

  it("starts an action route as a live meeting through the same in-Meet control without provider credentials", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-live-delegated" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            sessionId: null,
            status: "stopped",
            running: false,
            engines: [],
            transcripts: {},
            providers: {},
            mode: null,
            action: null,
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: "openai-live-delegated",
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    expect(doc.getElementById("usefulnote-engine").value).toBe("openai-live-delegated");
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({ engineSetting: "openai-live-delegated" }),
    );
    const start = harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED");
    expect(Object.keys(start.payload).sort()).toEqual(["engineSetting", "sessionId", "taskKind"]);
    expect(start.payload.taskKind).toBe("action_item");
    expect(doc.getElementById("usefulnote-action-fixture").value).toBe("live");
    expect(JSON.stringify(start)).not.toMatch(/key|token|authorization|secret/i);
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-status").textContent).toBe(
        "UsefulNote is listening for requests.",
      ),
    );
    expect(doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-mode")).toBe(
      "action",
    );
  });

  it("relays committed caption lines with their speakers while John's session runs", async () => {
    const harness = createHarness(
      '<button aria-label="Leave call">Leave</button><div id="captions" role="region" aria-label="Captions"></div>',
      {
        settings: { engine: "openai-live-delegated" },
        handleRuntime(message) {
          if (message.type === "STT_GET_OWNED_STATE") {
            return {
              sessionId: null,
              status: "stopped",
              running: false,
              engines: [],
              transcripts: {},
              providers: {},
              mode: null,
              action: null,
            };
          }
          if (message.type === "STT_START_CONFIGURED") {
            return {
              ok: true,
              session: {
                sessionId: message.payload.sessionId,
                status: "running",
                running: true,
                mode: "action",
                engines: [],
                transcripts: {},
                providers: {},
                action: {
                  routeId: "openai-live-delegated",
                  taskKind: message.payload.taskKind,
                  fixtureId: message.payload.fixtureId,
                  events: [],
                  communications: [],
                },
              },
            };
          }
          return { ok: true };
        },
      },
    );
    const doc = harness.dom.window.document;
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-mode")).toBe(
        "action",
      ),
    );
    const start = harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED");

    const region = doc.getElementById("captions");
    region.innerHTML =
      "<div><span>Maya</span><span>John, start a tracker.</span></div>" +
      "<div><span>Priya</span><span>Usage is twenty a user.</span></div>" +
      "<div><span>Maya</span><span>Per active user, not per</span></div>";
    await vi.waitFor(
      () =>
        expect(harness.sentMessages.some((message) => message.type === "STT_CAPTIONS")).toBe(true),
      { timeout: 5000 },
    );
    const relayed = harness.sentMessages.find((message) => message.type === "STT_CAPTIONS");
    expect(relayed.sessionId).toBe(start.payload.sessionId);
    // The last visible line is still in progress; only the committed lines travel.
    expect(relayed.lines.map((line) => [line.speaker, line.text])).toEqual([
      ["Maya", "John, start a tracker."],
      ["Priya", "Usage is twenty a user."],
    ]);
    expect(relayed.lines.every((line) => Number.isFinite(line.atMs) && line.atMs > 0)).toBe(true);

    // Stop: the held-back last line travels before the stop request.
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(
      () =>
        expect(
          harness.sentMessages.some(
            (message) =>
              message.type === "STT_CAPTIONS" &&
              message.lines.some((line) => line.text === "Per active user, not per"),
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    const types = harness.sentMessages.map((message) => message.type);
    const lastCaptions = types.lastIndexOf("STT_CAPTIONS");
    const stopIndex = types.indexOf("STT_STOP_OWNED");
    expect(stopIndex === -1 || lastCaptions < stopIndex).toBe(true);
  });

  it("leaves captions that were on screen before Start out of the meeting record", async () => {
    const harness = createHarness(
      '<button aria-label="Leave call">Leave</button><div id="captions" role="region" aria-label="Captions">' +
        "<div><span>Maya</span><span>Did everyone find parking?</span></div>" +
        "<div><span>Priya</span><span>Eventually.</span></div>" +
        "</div>",
      {
        settings: { engine: "openai-live-delegated" },
        handleRuntime(message) {
          if (message.type === "STT_GET_OWNED_STATE") {
            return {
              sessionId: null,
              status: "stopped",
              running: false,
              engines: [],
              transcripts: {},
              providers: {},
              mode: null,
              action: null,
            };
          }
          if (message.type === "STT_START_CONFIGURED") {
            return {
              ok: true,
              session: {
                sessionId: message.payload.sessionId,
                status: "running",
                running: true,
                mode: "action",
                engines: [],
                transcripts: {},
                providers: {},
                action: {
                  routeId: "openai-live-delegated",
                  taskKind: message.payload.taskKind,
                  fixtureId: message.payload.fixtureId,
                  events: [],
                  communications: [],
                },
              },
            };
          }
          return { ok: true };
        },
      },
    );
    const doc = harness.dom.window.document;
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-mode")).toBe(
        "action",
      ),
    );
    const region = doc.getElementById("captions");
    region.insertAdjacentHTML(
      "beforeend",
      "<div><span>Maya</span><span>John, start a tracker.</span></div>" +
        "<div><span>Priya</span><span>Usage is twenty a</span></div>",
    );
    await vi.waitFor(
      () =>
        expect(harness.sentMessages.some((message) => message.type === "STT_CAPTIONS")).toBe(true),
      { timeout: 5000 },
    );
    const relayed = harness.sentMessages.find((message) => message.type === "STT_CAPTIONS");
    expect(relayed.lines.map((line) => line.text)).toEqual(["John, start a tracker."]);
  });

  it("admits a knocking teammate only when the background confirms it", async () => {
    const decisions = [];
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-live-delegated" },
      handleRuntime(message) {
        if (message.type === "LOBBY_REQUEST") {
          decisions.push(message.names);
          return { ok: true, admit: ["John"] };
        }
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const clicks = [];
    const knock = (name) => {
      const box = doc.createElement("div");
      box.setAttribute("role", "dialog");
      // Meet puts the name in its own element beside the "wants to join" text.
      box.innerHTML = `<div><span><b>${name}</b><span> wants to join this call</span></span></div><div><button>Deny entry</button><button>Admit</button></div>`;
      for (const button of box.querySelectorAll("button")) {
        button.addEventListener("click", () => clicks.push(`${name}:${button.textContent}`));
      }
      doc.body.append(box);
    };
    knock("John");
    knock("Mallory");
    await vi.waitFor(() => expect(clicks).toEqual(["John:Admit"]), { timeout: 5000 });
    expect(decisions[0].sort()).toEqual(["John", "Mallory"]);
    // The knock is answered once; a second look within the recheck window stays quiet.
    doc.body.append(doc.createElement("p"));
    await new Promise((done) => setTimeout(done, 400));
    expect(clicks).toEqual(["John:Admit"]);
    const status = await harness.dispatch({ type: "DEMO_PING" });
    expect(status.lobbyAdmitted.map((entry) => entry.name)).toEqual(["John"]);
  });

  it("arms the listening bridge for the named meeting when a seat's identity page also names the meeting (UN-285 S4)", () => {
    const harness = createHarness("", {
      location: new URL(
        "https://meet.google.com/?usefulnote-seat=john&usefulnote-meeting=abc-defg-hij&usefulnote-task=safe_local_tools",
      ),
      handleRuntime: () => ({ ok: true }),
    });
    // (The identity message itself is covered by the background tests.)
    const armed = JSON.parse(
      harness.dom.window.sessionStorage.getItem("usefulnote.meetAudioBridge.v1"),
    );
    expect(armed).toMatchObject({
      marker: "usefulnote-meet-audio-activation-v1",
      mode: "listener",
      meetingPath: "/abc-defg-hij",
      taskKind: "safe_local_tools",
    });
    expect(armed).not.toHaveProperty("fixtureId");
    expect(armed.expiresAt).toBeGreaterThan(Date.now());
    // The owner's window carries no seat parameter and arms nothing here.
    const plain = createHarness("", { handleRuntime: () => ({ ok: true }) });
    expect(plain.dom.window.sessionStorage.getItem("usefulnote.meetAudioBridge.v1")).toBeNull();
  });

  it("opens the People panel when Meet only says someone wants to join, and admits from the waiting row", async () => {
    const decisions = [];
    const harness = createHarness(
      // Meet labels the People control only with the participant count, next to the chat button.
      '<button aria-label="Leave call">Leave</button><div><button aria-label="Meeting details">info</button><button id="people">2</button><button aria-label="Chat with everyone">chat</button></div><div id="panel"></div>',
      {
        settings: { engine: "openai-live-delegated" },
        handleRuntime(message) {
          if (message.type === "LOBBY_REQUEST") {
            decisions.push(message.names);
            return { ok: true, admit: ["Alex Morgan"] };
          }
          if (message.type === "STT_GET_OWNED_STATE") {
            return {
              status: "stopped",
              running: false,
              action: null,
              providers: {},
              transcripts: {},
            };
          }
          return { ok: true };
        },
      },
    );
    const doc = harness.dom.window.document;
    const clicks = [];
    // Opening People reveals the waiting rows, as Meet does.
    doc.getElementById("people").addEventListener("click", () => {
      clicks.push("people");
      const panel = doc.getElementById("panel");
      panel.innerHTML =
        // Meet keeps each control's tooltip text beside the control; it is not the name.
        '<div role="listitem"><span>Alex Morgan</span><div><div>More actions</div><button aria-label="More actions">more_vert</button><button>Deny entry</button><button>Admit</button></div></div>' +
        '<div role="listitem"><span>Mallory</span><button>Deny entry</button><button>Admit</button></div>';
      for (const row of panel.querySelectorAll('[role="listitem"]')) {
        const who = row.querySelector("span").textContent;
        for (const button of row.querySelectorAll("button")) {
          button.addEventListener("click", () => clicks.push(`${who}:${button.textContent}`));
        }
      }
    });
    const toast = doc.createElement("div");
    toast.textContent = "Someone wants to join this call. Use 'People' to admit or deny.";
    doc.body.append(toast);
    await vi.waitFor(() => expect(clicks).toEqual(["people", "Alex Morgan:Admit"]), {
      timeout: 5000,
    });
    expect(decisions.flat()).toEqual(expect.arrayContaining(["Mallory", "Alex Morgan"]));
  });

  it("starts meeting_summary only after the visible task selector is changed", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-live-transcribe-cascade" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: ["openai"],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const taskKind = doc.getElementById("usefulnote-task-kind");
    taskKind.value = "meeting_summary";
    taskKind.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const fixture = doc.getElementById("usefulnote-action-fixture");
    fixture.value = "natural-named-summary-meeting-v1";
    fixture.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    expect(doc.getElementById("usefulnote-dev-fixture-sha").value).toBe(
      "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8",
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({
        engineSetting: "openai-live-transcribe-cascade",
        taskKind: "meeting_summary",
        fixtureId: "natural-named-summary-meeting-v1",
      }),
    );
    expect(
      doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-action-task-kind"),
    ).toBe("meeting_summary");
  });

  it("offers the spending workbook task and starts its fixed safe-local fixture", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-realtime-direct" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const taskKind = doc.getElementById("usefulnote-task-kind");
    expect(
      Array.from(taskKind.options, (option) => [option.value, option.textContent]),
    ).toContainEqual(["safe_local_tools", "Spending tools"]);
    taskKind.value = "safe_local_tools";
    taskKind.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const fixture = doc.getElementById("usefulnote-action-fixture");
    expect(fixture.value).toBe("live");
    fixture.value = "un276-spending-model-plan-v1";
    fixture.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    expect(doc.getElementById("usefulnote-dev-fixture-sha").value).toBe(
      "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0",
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({
        engineSetting: "openai-realtime-direct",
        taskKind: "safe_local_tools",
        fixtureId: "un276-spending-model-plan-v1",
      }),
    );
  });

  it("makes the natural spending-demo candidate selectable without making it the default", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-realtime-direct" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const taskKind = doc.getElementById("usefulnote-task-kind");
    taskKind.value = "safe_local_tools";
    taskKind.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const fixtureControl = doc.getElementById("usefulnote-action-fixture");
    // Both safe-local fixtures are offered after the live choice, which stays
    // selected: listening QA has not accepted the natural candidate's bytes.
    expect(
      Array.from(fixtureControl.options, (option) => [option.value, option.textContent]),
    ).toEqual([
      ["live", "Live meeting"],
      ["un276-spending-model-plan-v1", "Spending diagnostic"],
      ["un276-natural-spending-v1", "Natural spending (candidate)"],
    ]);
    expect(fixtureControl.value).toBe("live");

    fixtureControl.value = "un276-natural-spending-v1";
    fixtureControl.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    expect(doc.getElementById("usefulnote-dev-fixture-sha").value).toBe(
      "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({
        engineSetting: "openai-realtime-direct",
        taskKind: "safe_local_tools",
        fixtureId: "un276-natural-spending-v1",
      }),
    );
  });

  it("starts a live meeting when a seat asks for one, whatever recording the menu shows", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-realtime-direct" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId ?? null,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const taskKind = doc.getElementById("usefulnote-task-kind");
    taskKind.value = "safe_local_tools";
    taskKind.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    const fixtureControl = doc.getElementById("usefulnote-action-fixture");
    fixtureControl.value = "un276-natural-spending-v1";
    fixtureControl.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));

    await harness.dispatch({
      type: "DEMO_START",
      engineSetting: "openai-realtime-direct",
      taskKind: "safe_local_tools",
      fixtureId: null,
    });
    const start = harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED");
    expect(start.payload).toMatchObject({
      engineSetting: "openai-realtime-direct",
      taskKind: "safe_local_tools",
    });
    expect(start.payload).not.toHaveProperty("fixtureId");
    expect(fixtureControl.value).toBe("live");
  });

  it("offers the approved V3 meeting-companion fixture through the visible Start path", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-realtime-direct" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const taskKind = doc.getElementById("usefulnote-task-kind");
    taskKind.value = "general_meeting_companion";
    taskKind.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    expect(doc.getElementById("usefulnote-action-fixture").value).toBe(
      "un007-elevenlabs-multiaction-clear-v3-selected",
    );
    expect(doc.getElementById("usefulnote-dev-fixture-sha").value).toBe(
      "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20",
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({
        engineSetting: "openai-realtime-direct",
        taskKind: "general_meeting_companion",
        fixtureId: "un007-elevenlabs-multiaction-clear-v3-selected",
      }),
    );
  });

  it("gives the general meeting companion enough bridge life for preparation and playback", async () => {
    const reload = vi.fn();
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      location: {
        href: "https://meet.google.com/abc-defg-hij",
        origin: "https://meet.google.com",
        pathname: "/abc-defg-hij",
        reload,
      },
      handleRuntime(message) {
        if (message.type === "DEV_RELOAD_STATUS") {
          return { ok: true, backgroundSourceMarker: CURRENT_SOURCE_MARKER };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    await vi.waitFor(() => expect(doc.getElementById("usefulnote-dev-reload").hidden).toBe(false));
    const task = doc.getElementById("usefulnote-task-kind");
    task.value = "general_meeting_companion";
    task.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    doc.getElementById("usefulnote-dev-fixture-prepare").click();

    expect(
      JSON.parse(harness.sessionStorage.getItem("usefulnote.meetAudioBridge.v1")),
    ).toMatchObject({
      mode: "listener",
      taskKind: "general_meeting_companion",
      fixtureId: "un007-elevenlabs-multiaction-clear-v3-selected",
      maxDurationMs: 300000,
    });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers all approved activation fixtures and propagates the visible selection", async () => {
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      settings: { engine: "openai-live-delegated" },
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          return {
            status: "stopped",
            running: false,
            action: null,
            providers: {},
            transcripts: {},
          };
        }
        if (message.type === "STT_START_CONFIGURED") {
          return {
            ok: true,
            session: {
              sessionId: message.payload.sessionId,
              status: "running",
              running: true,
              mode: "action",
              engines: [],
              transcripts: {},
              providers: {},
              action: {
                routeId: message.payload.engineSetting,
                taskKind: message.payload.taskKind,
                fixtureId: message.payload.fixtureId,
                events: [],
                communications: [],
              },
            },
          };
        }
        return { ok: true };
      },
    });
    const doc = harness.dom.window.document;
    const fixture = doc.getElementById("usefulnote-action-fixture");
    expect(Array.from(fixture.options, (option) => option.value)).toEqual([
      "live",
      "natural-named-action-meeting-v2",
      "activation-named-resolved-v1",
      "activation-ambient-committed-v1",
      "activation-named-unresolved-v1",
      "activation-non-action-bundle-v1",
    ]);
    fixture.value = "activation-named-unresolved-v1";
    fixture.dispatchEvent(new harness.dom.window.Event("change", { bubbles: true }));
    expect(doc.getElementById("usefulnote-dev-fixture-sha").value).toBe(
      "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.find((message) => message.type === "STT_START_CONFIGURED")?.payload,
      ).toMatchObject({
        taskKind: "action_item",
        fixtureId: "activation-named-unresolved-v1",
      }),
    );
  });

  it("serializes concurrent Meet chat posts and returns correlated visible timestamps", async () => {
    const first = deferred();
    const second = deferred();
    const postChatMessage = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      meet: { postChatMessage },
    });
    const firstResult = harness.dispatch({
      type: "POST_CHAT",
      eventId: "communication-1",
      text: "Yes, I will create the checklist.",
    });
    const secondResult = harness.dispatch({
      type: "POST_CHAT",
      eventId: "communication-2",
      text: "I created the checklist action for Jon.",
    });
    await vi.waitFor(() => expect(postChatMessage).toHaveBeenCalledTimes(1));
    first.resolve({ ok: true, method: "button" });
    await vi.waitFor(() => expect(postChatMessage).toHaveBeenCalledTimes(2));
    second.resolve({ ok: true, method: "enter" });

    await expect(firstResult).resolves.toMatchObject({
      ok: true,
      method: "button",
      eventId: "communication-1",
      postedAtMs: expect.any(Number),
    });
    await expect(secondResult).resolves.toMatchObject({
      ok: true,
      method: "enter",
      eventId: "communication-2",
      postedAtMs: expect.any(Number),
    });
    expect(postChatMessage.mock.calls.map((call) => call[1])).toEqual([
      "🤖 UsefulNote: Yes, I will create the checklist.",
      "🤖 UsefulNote: I created the checklist action for Jon.",
    ]);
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

  it("drains in-flight PCM through the terminal sequence before Stop and ignores stale PCM", async () => {
    const firstPcm = deferred();
    const secondPcm = deferred();
    const thirdPcm = deferred();
    const runtimeOrder = [];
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
        if (message.type === "BRIDGE_PCM") {
          runtimeOrder.push(`pcm:${message.payload.sequence}`);
          if (message.payload.sequence === 1) return firstPcm.promise;
          if (message.payload.sequence === 2) return secondPcm.promise;
          return thirdPcm.promise;
        }
        if (message.type === "BRIDGE_STATUS") {
          runtimeOrder.push(`status:${message.payload.state}:${message.payload.finalSequence}`);
          return { ok: true };
        }
        if (message.type === "STT_STOP_OWNED") {
          runtimeOrder.push("stop");
          return { ok: true, session: stopped };
        }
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
    await vi.waitFor(() =>
      expect(
        harness.sentMessages.some(
          (message) => message.type === "BRIDGE_STATUS" && message.payload.state === "running",
        ),
      ).toBe(true),
    );
    runtimeOrder.length = 0;
    const pcm = (sequence) => ({
      ...bridgeBase,
      type: "BRIDGE_PCM",
      sessionId: "stt-session",
      state: "chunk",
      sequence,
      sampleRate: 48000,
      pcmBase64: "AAAA",
    });
    harness.dispatchWindowMessage(pcm(1));
    harness.dispatchWindowMessage(pcm(2));
    await vi.waitFor(() => expect(runtimeOrder).toEqual(["pcm:1"]));

    const doc = harness.dom.window.document;
    await vi.waitFor(() =>
      expect(doc.getElementById("usefulnote-stt-toggle").textContent).toBe("Stop"),
    );
    doc.getElementById("usefulnote-stt-toggle").click();
    await vi.waitFor(() =>
      expect(
        harness.postedMessages.some(
          ({ message }) => message.type === "BRIDGE_CONTROL" && message.state === "cleanup",
        ),
      ).toBe(true),
    );
    expect(runtimeOrder).toEqual(["pcm:1"]);
    expect(harness.sentMessages.some((message) => message.type === "STT_STOP_OWNED")).toBe(false);

    harness.dispatchWindowMessage(pcm(3));
    expect(harness.sentMessages.filter((message) => message.type === "BRIDGE_PCM")).toHaveLength(1);
    expect(
      doc.getElementById("usefulnote-stt-panel").getAttribute("data-usefulnote-bridge-error"),
    ).toBe("none");
    harness.dispatchWindowMessage({
      ...bridgeBase,
      type: "BRIDGE_STATUS",
      sessionId: "stt-session",
      state: "cleaned",
      finalSequence: 3,
    });

    firstPcm.resolve({ ok: true, sequence: 1 });
    await vi.waitFor(() => expect(runtimeOrder).toEqual(["pcm:1", "pcm:2"]));
    expect(harness.sentMessages.some((message) => message.type === "STT_STOP_OWNED")).toBe(false);
    secondPcm.resolve({ ok: true, sequence: 2 });
    await vi.waitFor(() => expect(runtimeOrder).toEqual(["pcm:1", "pcm:2", "pcm:3"]));
    thirdPcm.resolve({ ok: true, sequence: 3 });
    await vi.waitFor(() =>
      expect(runtimeOrder).toEqual(["pcm:1", "pcm:2", "pcm:3", "status:cleaned:3", "stop"]),
    );

    harness.dispatchWindowMessage(pcm(4));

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
    expect(harness.sentMessages.filter((message) => message.type === "BRIDGE_PCM")).toHaveLength(3);
    expect(harness.sentMessages.find((message) => message.type === "STT_STOP_OWNED")).toEqual({
      type: "STT_STOP_OWNED",
    });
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

  it("visibly recovers an abandoned retained session without sending its identity", async () => {
    let ownedStateReads = 0;
    const harness = createHarness('<button aria-label="Leave call">Leave</button>', {
      handleRuntime(message) {
        if (message.type === "STT_GET_OWNED_STATE") {
          ownedStateReads += 1;
          return ownedStateReads === 1
            ? { ok: false, error: "not_session_owner" }
            : {
                sessionId: null,
                status: "stopped",
                running: false,
                engines: [],
                transcripts: {},
                providers: {},
              };
        }
        if (message.type === "STT_RECOVER_RETAINED_SESSION") {
          return { ok: true, recovered: true, reason: "owner_tab_absent" };
        }
        return { ok: true };
      },
    });

    await vi.waitFor(() =>
      expect(
        harness.sentMessages.some((message) => message.type === "STT_RECOVER_RETAINED_SESSION"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(harness.dom.window.document.getElementById("usefulnote-stt-status").textContent).toBe(
        "Recovered an abandoned session. Ready.",
      ),
    );
    const request = harness.sentMessages.find(
      (message) => message.type === "STT_RECOVER_RETAINED_SESSION",
    );
    expect(request).toEqual({ type: "STT_RECOVER_RETAINED_SESSION" });
    expect(harness.dom.window.document.getElementById("usefulnote-stt-toggle").disabled).toBe(
      false,
    );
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
