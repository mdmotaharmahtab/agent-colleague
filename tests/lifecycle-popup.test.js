import { readFileSync } from "node:fs";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import "../extension/src/stt/state.js";
import "../extension/src/stt/deepgram.js";

const popupHtml = readFileSync(new URL("../extension/src/popup.html", import.meta.url), "utf8");
const popupSource = readFileSync(new URL("../extension/src/popup.js", import.meta.url), "utf8");
const manifest = JSON.parse(
  readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"),
);
const SttState = globalThis.UsefulNoteSttState;
const Deepgram = globalThis.UsefulNoteDeepgram;

function stoppedState() {
  const transcripts = SttState.emptyTranscripts(["deepgram", "assemblyai"]);
  SttState.applyTranscript(transcripts, {
    eventId: "completed-session:deepgram:1",
    meetingCode: "abc-defg-hij",
    captureSessionId: "completed-session",
    provider: "deepgram",
    providerStreamId: "completed-session:deepgram",
    providerSessionId: "dg-request",
    providerEventKey: "channel:0:start:1200",
    inputSource: { kind: "meet-tab-audio", tabId: 42 },
    participant: { status: "unknown", id: null, name: null, providerSpeakerId: 0 },
    sequence: 1,
    receivedAtMs: 2000,
    finality: "final",
    text: "retained note",
    providerTime: { startMs: 1200, endMs: 1800 },
    speakerSegments: [{ speaker: 0, text: "retained note", startMs: 1200, endMs: 1800 }],
    rawEvidenceRef: null,
  });
  SttState.applyTranscript(transcripts, {
    eventId: "completed-session:assemblyai:1",
    meetingCode: "abc-defg-hij",
    captureSessionId: "completed-session",
    provider: "assemblyai",
    providerStreamId: "completed-session:assemblyai",
    providerSessionId: "aai-session",
    providerEventKey: "turn:7",
    providerTurnId: 7,
    inputSource: { kind: "meet-tab-audio", tabId: 42 },
    participant: { status: "unknown", id: null, name: null, providerSpeakerId: "A" },
    sequence: 1,
    receivedAtMs: 3000,
    finality: "final",
    text: "decision",
    providerTime: { startMs: 2000, endMs: 2600 },
    speakerSegments: [{ speaker: "A", text: "decision", startMs: 2000, endMs: 2600 }],
    rawEvidenceRef: null,
  });
  return {
    sessionId: "completed-session",
    tabId: 42,
    meetingCode: "abc-defg-hij",
    status: "stopped",
    running: false,
    engines: ["deepgram", "assemblyai"],
    transcripts,
    providers: {
      deepgram: { status: "stopped" },
      assemblyai: { status: "stopped" },
    },
    error: null,
  };
}

function idleAudioCheck() {
  return {
    requestId: null,
    tabId: null,
    status: "idle",
    result: null,
    error: null,
  };
}

function loadPopup({
  active = true,
  state = stoppedState(),
  audioState = idleAudioCheck(),
  handleRuntime,
  handleTabMessage,
  getMediaStreamId,
  settings = { engine: "deepgram" },
} = {}) {
  const dom = new JSDOM(popupHtml, { url: "chrome-extension://test/src/popup.html" });
  const runtimeMessages = [];
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage(message, callback) {
        runtimeMessages.push(message);
        let response;
        if (handleRuntime) response = handleRuntime(message);
        if (response === undefined) {
          if (message.type === "STT_GET_STATE") response = state;
          else if (message.type === "AUDIO_CHECK_GET_STATE") response = audioState;
          else response = { ok: true, session: state };
        }
        if (callback) {
          Promise.resolve(response).then(callback);
          return undefined;
        }
        return Promise.resolve(response);
      },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 42, url: "https://meet.google.com/abc-defg-hij" }]),
      sendMessage: vi.fn((_tabId, message, callback) => {
        const handled = handleTabMessage ? handleTabMessage(message) : undefined;
        callback(
          handled !== undefined
            ? handled
            : message.type === "GET_STATUS"
              ? {
                  active,
                  meetingCode: active ? "abc-defg-hij" : null,
                  transcript: [],
                }
              : { ok: true },
        );
      }),
    },
    storage: {
      local: {
        get: vi.fn((_keys, callback) => callback(settings)),
        set: vi.fn((_value, callback) => callback()),
      },
    },
    scripting: { executeScript: vi.fn(async () => {}) },
    tabCapture: {
      getMediaStreamId: vi.fn(getMediaStreamId || (async () => "stream-id")),
    },
  };

  vm.runInNewContext(popupSource, {
    self: {
      UsefulNoteSttState: SttState,
      crypto: { randomUUID: () => "new-session" },
    },
    chrome,
    console,
    document: dom.window.document,
    window: dom.window,
    Date,
    Math,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
  });

  return { chrome, dom, state, runtimeMessages };
}

describe("popup lifecycle rendering", () => {
  it("keeps the latest structured transcript visible after Stop", async () => {
    const { dom } = loadPopup();

    await vi.waitFor(() => {
      const boxes = [...dom.window.document.querySelectorAll(".stt-box")];
      expect(boxes[0]?.textContent).toContain(
        "[Deepgram · participant unknown · speaker 0 · 1.2s–1.8s] retained note",
      );
      expect(boxes[1]?.textContent).toContain(
        "[AssemblyAI · participant unknown · speaker A · turn 7 · 2s–2.6s] decision",
      );
    });
    expect(dom.window.document.getElementById("stt-toggle").textContent).toBe("Start");
    expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false);
    expect(dom.window.document.getElementById("stt-status").textContent).toBe(
      "Stopped. Latest transcript retained.",
    );
  });

  it("keeps Start disabled until the tab has an in-call marker", async () => {
    const { dom } = loadPopup({ active: false });

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById("status").textContent).toBe("Not in a meeting");
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(true);
    });
  });

  it("keeps the complete provider text when only some words have speaker labels", async () => {
    const parsed = Deepgram.parseMessage({
      type: "Results",
      is_final: true,
      start: 1,
      duration: 1,
      channel: {
        alternatives: [
          {
            transcript: "hello team",
            words: [
              { punctuated_word: "hello", speaker: 0, start: 1, end: 1.4 },
              { punctuated_word: "team", start: 1.5, end: 2 },
            ],
          },
        ],
      },
    });
    const transcripts = SttState.emptyTranscripts(["deepgram"]);
    SttState.applyTranscript(transcripts, {
      ...parsed,
      eventId: "partial-speakers:deepgram:1",
      meetingCode: "abc-defg-hij",
      captureSessionId: "partial-speakers",
      provider: "deepgram",
      providerStreamId: "partial-speakers:deepgram",
      inputSource: { kind: "meet-tab-audio", tabId: 42 },
      participant: { status: "unknown", id: null, name: null, providerSpeakerId: null },
      sequence: 1,
      receivedAtMs: 2100,
    });
    const state = {
      ...stoppedState(),
      sessionId: "partial-speakers",
      engines: ["deepgram"],
      transcripts,
      providers: { deepgram: { status: "stopped" } },
    };
    const { dom } = loadPopup({ state });

    await vi.waitFor(() => {
      const text = dom.window.document.querySelector(".stt-box")?.textContent;
      expect(text).toContain("speaker 0");
      expect(text).toContain("speaker unknown");
      expect(text).toContain("hello");
      expect(text).toContain("team");
    });
  });

  it("renders bounded final and partial content with explicit truncation markers", async () => {
    const transcripts = SttState.emptyTranscripts(["deepgram"]);
    SttState.applyTranscript(
      transcripts,
      {
        eventId: "bounded:deepgram:1",
        meetingCode: "abc-defg-hij",
        captureSessionId: "bounded",
        provider: "deepgram",
        providerStreamId: "bounded:deepgram",
        providerEventKey: "utterance:1",
        inputSource: { kind: "meet-tab-audio", tabId: 42 },
        participant: { status: "unknown", id: null, name: null, providerSpeakerId: 0 },
        sequence: 1,
        receivedAtMs: 1000,
        finality: "final",
        text: "f".repeat(1000),
        speakerSegments: [{ speaker: 0, text: "s".repeat(1000) }],
      },
      { maxChars: 10 },
    );
    SttState.applyTranscript(
      transcripts,
      {
        eventId: "bounded:deepgram:2",
        meetingCode: "abc-defg-hij",
        captureSessionId: "bounded",
        provider: "deepgram",
        providerStreamId: "bounded:deepgram",
        providerEventKey: "utterance:2",
        inputSource: { kind: "meet-tab-audio", tabId: 42 },
        participant: { status: "unknown", id: null, name: null, providerSpeakerId: null },
        sequence: 2,
        receivedAtMs: 1100,
        finality: "interim",
        text: "p".repeat(1000),
        speakerSegments: [{ speaker: null, text: "q".repeat(1000) }],
      },
      { maxChars: 10, maxPartialChars: 5 },
    );
    const state = {
      ...stoppedState(),
      sessionId: "bounded",
      engines: ["deepgram"],
      transcripts,
      providers: { deepgram: { status: "stopped" } },
    };
    const { dom } = loadPopup({ state });

    await vi.waitFor(() => {
      const text = dom.window.document.querySelector(".stt-box")?.textContent || "";
      expect(text).toContain("[Earlier transcript omitted]");
      expect(text).toContain("[Earlier interim text omitted]");
      expect(text).not.toContain("f".repeat(11));
      expect(text).not.toContain("p".repeat(6));
      expect(text).not.toContain("s".repeat(11));
      expect(text).not.toContain("q".repeat(6));
    });
  });

  it("exposes an accessible audio-check action and a Windows action shortcut", () => {
    const { dom } = loadPopup();
    const button = dom.window.document.getElementById("audio-check");
    const status = dom.window.document.getElementById("audio-check-status");

    expect(button.textContent).toContain("Check tab audio");
    expect(button.getAttribute("aria-describedby")).toContain("audio-check-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(manifest.commands._execute_action.suggested_key.windows).toBe("Ctrl+Shift+U");
  });

  it.each([
    ["detected", 0.25, "Audio detected"],
    ["silent", 0, "Capture worked; silence observed"],
  ])("runs the provider-free audio path and renders %s as success", async (state, rms, text) => {
    const { chrome, dom, runtimeMessages } = loadPopup({
      handleRuntime(message) {
        if (message.type === "AUDIO_CHECK_START") {
          return {
            ok: true,
            requestId: "new-session:audio-check",
            result: { state, durationMs: 1800, frameCount: 37, rms },
          };
        }
        return undefined;
      },
    });
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("audio-check").disabled).toBe(false),
    );

    dom.window.document.getElementById("audio-check").click();

    await vi.waitFor(() => {
      const status = dom.window.document.getElementById("audio-check-status");
      expect(status.dataset.state).toBe("complete");
      expect(status.dataset.resultState).toBe(state);
      expect(status.textContent).toContain(text);
      expect(status.className).not.toContain("result--error");
    });
    expect(chrome.tabCapture.getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 42 });
    const start = runtimeMessages.find((message) => message.type === "AUDIO_CHECK_START");
    expect(start).toEqual({
      type: "AUDIO_CHECK_START",
      payload: {
        requestId: "new-session:audio-check",
        tabId: 42,
        streamId: "stream-id",
      },
    });
    expect(JSON.stringify(start)).not.toMatch(/key|provider|transcript|rawAudio/i);
    expect(chrome.storage.local.get).not.toHaveBeenCalled();
  });

  it("loads provider settings only after Settings is expanded", async () => {
    const { chrome, dom } = loadPopup();
    const settingsPanel = dom.window.document.getElementById("deepgram-key").closest("details");

    expect(chrome.storage.local.get).not.toHaveBeenCalled();
    settingsPanel.open = true;
    settingsPanel.dispatchEvent(new dom.window.Event("toggle"));

    await vi.waitFor(() =>
      expect(chrome.storage.local.get).toHaveBeenCalledWith(
        ["engine", "deepgramKey", "assemblyaiKey", "openaiKey"],
        expect.any(Function),
      ),
    );
  });

  it("still loads and validates provider settings when Start is clicked", async () => {
    const { chrome, dom, runtimeMessages } = loadPopup();
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false),
    );

    dom.window.document.getElementById("stt-toggle").click();

    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-status").textContent).toContain(
        "Missing API key for: deepgram",
      ),
    );
    expect(chrome.storage.local.get).toHaveBeenCalledWith(
      ["engine", "deepgramKey", "assemblyaiKey", "openaiKey"],
      expect.any(Function),
    );
    expect(chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
    expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(false);
  });

  it("renders the prototype-only OpenAI option and broker warning", () => {
    const { dom } = loadPopup();
    const option = dom.window.document.querySelector('option[value="openai"]');
    const compare = dom.window.document.querySelector('option[value="compare-openai"]');
    const openaiInput = dom.window.document.getElementById("openai-key");

    expect(option?.textContent).toBe("OpenAI GPT-Live-Transcribe");
    expect(compare?.textContent).toContain("OpenAI + AssemblyAI");
    expect(openaiInput.type).toBe("password");
    expect(openaiInput.autocomplete).toBe("off");
    expect(openaiInput.parentElement.textContent).toContain("Local prototype only");
    expect(openaiInput.parentElement.textContent).toContain("ephemeral-token broker");
    expect(manifest.host_permissions).toContain("https://api.openai.com/*");
  });

  it("starts an action route through the Meet content control without tab capture or keys", async () => {
    const actionState = {
      sessionId: "new-session",
      tabId: 42,
      meetingCode: "abc-defg-hij",
      status: "running",
      running: true,
      mode: "action",
      engines: [],
      transcripts: {},
      providers: {},
      action: {
        routeId: "openai-live-delegated",
        events: [],
        communications: [],
      },
      error: null,
    };
    const { chrome, dom, runtimeMessages } = loadPopup({
      settings: { engine: "openai-live-delegated" },
      handleTabMessage(message) {
        if (message.type === "ACTION_START_CONFIGURED") {
          return { ok: true, session: actionState };
        }
        return undefined;
      },
    });
    const options = [...dom.window.document.getElementById("engine").options].map(
      (option) => option.value,
    );
    expect(options).toEqual(
      expect.arrayContaining([
        "openai-live-delegated",
        "openai-realtime-direct",
        "openai-live-transcribe-cascade",
        "openai-whisper-cascade",
        "assemblyai-cascade",
        "gemini-live-direct",
      ]),
    );
    const toggle = dom.window.document.getElementById("stt-toggle");
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    toggle.click();
    await vi.waitFor(() =>
      expect(
        chrome.tabs.sendMessage.mock.calls.some(
          ([, message]) => message.type === "ACTION_START_CONFIGURED",
        ),
      ).toBe(true),
    );
    const start = chrome.tabs.sendMessage.mock.calls.find(
      ([, message]) => message.type === "ACTION_START_CONFIGURED",
    )[1];
    expect(start).toEqual({
      type: "ACTION_START_CONFIGURED",
      payload: { sessionId: "new-session", engineSetting: "openai-live-delegated" },
    });
    expect(chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
    expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(false);
  });

  it("starts an OpenAI-only session with the stored key and selected tab stream", async () => {
    const { chrome, dom, runtimeMessages } = loadPopup({
      settings: { engine: "openai", openaiKey: "openai-unit-key" },
    });
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false),
    );

    dom.window.document.getElementById("stt-toggle").click();

    await vi.waitFor(() =>
      expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(true),
    );
    const start = runtimeMessages.find((message) => message.type === "STT_START");
    expect(start).toEqual({
      type: "STT_START",
      payload: {
        sessionId: "new-session",
        tabId: 42,
        meetingCode: "abc-defg-hij",
        streamId: "stream-id",
        engines: ["openai"],
        keys: { openai: "openai-unit-key" },
      },
    });
    expect(chrome.tabCapture.getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 42 });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(dom.window.document.getElementById("stt-status").textContent).toContain(
      "OpenAI GPT-Live-Transcribe",
    );
  });

  it("starts once from unsaved OpenAI fields without reading or writing storage again", async () => {
    const { chrome, dom, runtimeMessages } = loadPopup({
      settings: {
        engine: "deepgram",
        deepgramKey: "stored-deepgram",
        assemblyaiKey: "stored-assembly",
        openaiKey: "",
      },
    });
    const panel = dom.window.document.getElementById("openai-key").closest("details");
    panel.open = true;
    panel.dispatchEvent(new dom.window.Event("toggle"));
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("deepgram-key").value).toBe("stored-deepgram"),
    );

    dom.window.document.getElementById("engine").value = "openai";
    dom.window.document.getElementById("deepgram-key").value = "visible-unselected-deepgram";
    dom.window.document.getElementById("assemblyai-key").value = "visible-unselected-assembly";
    dom.window.document.getElementById("openai-key").value = "one-use-openai";
    const readsBeforeStart = chrome.storage.local.get.mock.calls.length;
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false),
    );

    dom.window.document.getElementById("stt-toggle").click();
    await vi.waitFor(() =>
      expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(true),
    );
    const start = runtimeMessages.find((message) => message.type === "STT_START");
    expect(start.payload.engines).toEqual(["openai"]);
    expect(start.payload.keys).toEqual({ openai: "one-use-openai" });
    expect(chrome.storage.local.get).toHaveBeenCalledTimes(readsBeforeStart);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  it("validates a missing unsaved selected key without falling back or writing storage", async () => {
    const { chrome, dom, runtimeMessages } = loadPopup({
      settings: { engine: "deepgram", deepgramKey: "stored-deepgram", openaiKey: "stored-openai" },
    });
    const panel = dom.window.document.getElementById("openai-key").closest("details");
    panel.open = true;
    panel.dispatchEvent(new dom.window.Event("toggle"));
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("openai-key").value).toBe("stored-openai"),
    );
    dom.window.document.getElementById("engine").value = "openai";
    dom.window.document.getElementById("openai-key").value = "";
    const readsBeforeStart = chrome.storage.local.get.mock.calls.length;
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false),
    );

    dom.window.document.getElementById("stt-toggle").click();
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-status").textContent).toContain(
        "Missing API key for: openai",
      ),
    );
    expect(chrome.storage.local.get).toHaveBeenCalledTimes(readsBeforeStart);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(false);
  });

  it.each([
    [
      "legacy compare",
      "compare",
      ["deepgram", "assemblyai"],
      { deepgram: "dg-selected", assemblyai: "aai-selected" },
    ],
    [
      "OpenAI comparison",
      "compare-openai",
      ["openai", "assemblyai"],
      { openai: "openai-selected", assemblyai: "aai-selected" },
    ],
  ])("sends only selected provider keys for %s", async (_label, engine, engines, keys) => {
    const { dom, runtimeMessages } = loadPopup({
      settings: {
        engine,
        deepgramKey: "dg-selected",
        assemblyaiKey: "aai-selected",
        openaiKey: "openai-selected",
      },
    });
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("stt-toggle").disabled).toBe(false),
    );

    dom.window.document.getElementById("stt-toggle").click();
    await vi.waitFor(() =>
      expect(runtimeMessages.some((message) => message.type === "STT_START")).toBe(true),
    );
    const start = runtimeMessages.find((message) => message.type === "STT_START");
    expect(start.payload.engines).toEqual(engines);
    expect(start.payload.keys).toEqual(keys);
  });

  it("persists the additive OpenAI setting without changing legacy fields", async () => {
    const { chrome, dom } = loadPopup({
      settings: {
        engine: "compare-openai",
        deepgramKey: "dg-kept",
        assemblyaiKey: "aai-kept",
        openaiKey: "openai-old",
      },
    });
    const panel = dom.window.document.getElementById("openai-key").closest("details");
    panel.open = true;
    panel.dispatchEvent(new dom.window.Event("toggle"));
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("openai-key").value).toBe("openai-old"),
    );
    dom.window.document.getElementById("openai-key").value = "openai-new";
    dom.window.document.getElementById("save-settings").click();

    expect(chrome.storage.local.set).toHaveBeenCalledWith(
      {
        engine: "compare-openai",
        deepgramKey: "dg-kept",
        assemblyaiKey: "aai-kept",
        openaiKey: "openai-new",
      },
      expect.any(Function),
    );
  });

  it("does not request tab capture while transcription owns the session", async () => {
    const running = { ...stoppedState(), status: "running", running: true };
    const { chrome, dom } = loadPopup({ state: running });

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById("audio-check").disabled).toBe(true);
    });
    dom.window.document.getElementById("audio-check").click();
    expect(chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
  });

  it("cancels correlated background ownership when the popup closes", async () => {
    let resolveCheck;
    const pendingCheck = new Promise((resolve) => {
      resolveCheck = resolve;
    });
    const { chrome, dom, runtimeMessages } = loadPopup({
      handleRuntime(message) {
        if (message.type === "AUDIO_CHECK_START") return pendingCheck;
        return undefined;
      },
    });
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("audio-check").disabled).toBe(false),
    );
    dom.window.document.getElementById("audio-check").click();
    await vi.waitFor(() =>
      expect(runtimeMessages.some((message) => message.type === "AUDIO_CHECK_START")).toBe(true),
    );

    dom.window.dispatchEvent(new dom.window.Event("unload"));

    expect(runtimeMessages).toContainEqual({
      type: "AUDIO_CHECK_STOP",
      payload: { requestId: "new-session:audio-check", reason: "popup_closed" },
    });
    expect(chrome.storage.local.get).not.toHaveBeenCalled();
    resolveCheck({
      ok: true,
      requestId: "new-session:audio-check",
      result: { state: "detected", durationMs: 1800, frameCount: 37, rms: 0.25 },
    });
  });

  it("rejects a miscorrelated result and requests cleanup for its own check", async () => {
    const { dom, runtimeMessages } = loadPopup({
      handleRuntime(message) {
        if (message.type === "AUDIO_CHECK_START") {
          return {
            ok: true,
            requestId: "older-check",
            result: { state: "detected", durationMs: 1800, frameCount: 37, rms: 0.25 },
          };
        }
        return undefined;
      },
    });
    await vi.waitFor(() =>
      expect(dom.window.document.getElementById("audio-check").disabled).toBe(false),
    );
    dom.window.document.getElementById("audio-check").click();

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById("audio-check-status").dataset.state).toBe("failed");
      expect(runtimeMessages).toContainEqual({
        type: "AUDIO_CHECK_STOP",
        payload: { requestId: "new-session:audio-check", reason: "stale_popup_result" },
      });
    });
  });
});
