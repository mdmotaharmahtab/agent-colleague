import { describe, it, expect } from "vitest";

import "../extension/src/stt/state.js";

const { enginesFor, emptyTranscripts, applyTranscript } = globalThis.UsefulNoteSttState;

describe("enginesFor", () => {
  it("maps single engines and compare", () => {
    expect(enginesFor("deepgram")).toEqual(["deepgram"]);
    expect(enginesFor("assemblyai")).toEqual(["assemblyai"]);
    expect(enginesFor("compare")).toEqual(["deepgram", "assemblyai"]);
    expect(enginesFor(undefined)).toEqual(["deepgram"]);
  });
});

describe("emptyTranscripts", () => {
  it("creates an empty entry per engine", () => {
    expect(emptyTranscripts(["deepgram", "assemblyai"])).toEqual({
      deepgram: { finalText: "", partial: "" },
      assemblyai: { finalText: "", partial: "" },
    });
  });
});

describe("applyTranscript", () => {
  it("replaces partials and appends finals", () => {
    const t = emptyTranscripts(["deepgram"]);
    applyTranscript(t, { provider: "deepgram", text: "hello", isFinal: false });
    expect(t.deepgram).toEqual({ finalText: "", partial: "hello" });

    applyTranscript(t, { provider: "deepgram", text: "hello team", isFinal: true });
    expect(t.deepgram).toEqual({ finalText: "hello team", partial: "" });

    applyTranscript(t, { provider: "deepgram", text: "next line", isFinal: true });
    expect(t.deepgram).toEqual({ finalText: "hello team\nnext line", partial: "" });
  });

  it("keeps providers independent", () => {
    const t = {};
    applyTranscript(t, { provider: "deepgram", text: "a", isFinal: true });
    applyTranscript(t, { provider: "assemblyai", text: "b", isFinal: true });
    expect(t.deepgram.finalText).toBe("a");
    expect(t.assemblyai.finalText).toBe("b");
  });
});
