import { readFileSync } from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import "../extension/src/meet.js";
import "../extension/src/transcript.js";

const contentSource = readFileSync(new URL("../extension/src/content.js", import.meta.url), "utf8");
const Meet = globalThis.UsefulNoteMeet;
const Transcript = globalThis.UsefulNoteTranscript;

function createHarness(body) {
  const dom = new JSDOM(`<html><body>${body}</body></html>`, {
    url: "https://meet.google.com/abc-defg-hij",
  });
  const runtimeListeners = [];
  const intervalCallbacks = [];
  const pageListeners = new Map();
  const sentMessages = [];
  const captionObservers = [];
  const pendingProcessTimers = new Set();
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
        return { ok: true };
      }),
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        },
      },
    },
  };
  const context = {
    self: { UsefulNoteMeet: Meet, UsefulNoteTranscript: Transcript },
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
    status,
    dispatch,
    sentMessages,
    captionObservers,
    pendingProcessTimers,
    trackedClearTimeout,
    syncPresence: intervalCallbacks[0],
    pageListeners,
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
    expect(harness.sentMessages).toEqual([]);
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
    expect(harness.sentMessages).toEqual([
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
    expect(harness.sentMessages).toHaveLength(1);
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
