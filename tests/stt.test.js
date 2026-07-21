import { describe, it, expect } from "vitest";

import "../extension/src/stt/deepgram.js";
import "../extension/src/stt/assemblyai.js";

const Deepgram = globalThis.UsefulNoteDeepgram;
const AssemblyAI = globalThis.UsefulNoteAssemblyAI;

describe("Deepgram.buildStreamUrl", () => {
  it("includes model, encoding, sample rate and diarization", () => {
    const url = Deepgram.buildStreamUrl({ sampleRate: 16000 });
    expect(url).toContain("wss://api.deepgram.com/v1/listen");
    expect(url).toContain("model=nova-3");
    expect(url).toContain("encoding=linear16");
    expect(url).toContain("sample_rate=16000");
    expect(url).toContain("diarize_model=latest");
  });
});

describe("Deepgram.parseMessage", () => {
  it("extracts transcript, isFinal and speaker", () => {
    const msg = {
      type: "Results",
      is_final: true,
      channel: {
        alternatives: [{ transcript: "hello team", words: [{ word: "hello", speaker: 0 }] }],
      },
    };
    expect(Deepgram.parseMessage(msg)).toEqual({
      text: "hello team",
      isFinal: true,
      speaker: 0,
    });
  });

  it("returns null for non-results or empty transcripts", () => {
    expect(Deepgram.parseMessage({ type: "Metadata" })).toBeNull();
    expect(
      Deepgram.parseMessage({ type: "Results", channel: { alternatives: [{ transcript: "" }] } }),
    ).toBeNull();
    expect(Deepgram.parseMessage(null)).toBeNull();
  });

  it("yields null speaker when words lack a speaker field", () => {
    const msg = {
      type: "Results",
      is_final: false,
      channel: { alternatives: [{ transcript: "hi", words: [{ word: "hi" }] }] },
    };
    expect(Deepgram.parseMessage(msg)).toEqual({ text: "hi", isFinal: false, speaker: null });
  });
});

describe("AssemblyAI.buildStreamUrl", () => {
  it("includes token, sample rate and format_turns", () => {
    const url = AssemblyAI.buildStreamUrl("tok123", { sampleRate: 16000 });
    expect(url).toContain("wss://streaming.assemblyai.com/v3/ws");
    expect(url).toContain("token=tok123");
    expect(url).toContain("sample_rate=16000");
    expect(url).toContain("format_turns=true");
  });
});

describe("AssemblyAI.parseMessage", () => {
  it("extracts transcript and end_of_turn as isFinal", () => {
    expect(
      AssemblyAI.parseMessage({
        type: "Turn",
        transcript: "hi there",
        end_of_turn: true,
        turn_order: 2,
      }),
    ).toEqual({ text: "hi there", isFinal: true, turnOrder: 2 });
  });

  it("returns null for non-Turn or empty transcripts", () => {
    expect(AssemblyAI.parseMessage({ type: "Begin" })).toBeNull();
    expect(AssemblyAI.parseMessage({ type: "Turn", transcript: "" })).toBeNull();
    expect(AssemblyAI.parseMessage(null)).toBeNull();
  });

  it("defaults turnOrder to null when missing", () => {
    expect(
      AssemblyAI.parseMessage({ type: "Turn", transcript: "hey", end_of_turn: false }),
    ).toEqual({ text: "hey", isFinal: false, turnOrder: null });
  });
});
