import { describe, it, expect } from "vitest";

import "../extension/src/stt/state.js";

const { enginesFor, emptyTranscripts, applyTranscript } = globalThis.UsefulNoteSttState;

function transcriptEvent(overrides = {}) {
  const provider = overrides.provider || "deepgram";
  const sequence = overrides.sequence || 1;
  const streamId = overrides.providerStreamId || `capture-1:${provider}`;
  return {
    eventId: `${streamId}:${sequence}`,
    meetingCode: "abc-defg-hij",
    captureSessionId: "capture-1",
    provider,
    providerStreamId: streamId,
    providerSessionId: `${provider}-request-1`,
    providerEventKey: `turn:${sequence}`,
    providerTurnId: sequence,
    inputSource: { kind: "meet-tab-audio", tabId: 42 },
    participant: {
      status: "unknown",
      id: null,
      name: null,
      providerSpeakerId: null,
    },
    sequence,
    receivedAtMs: 1000 + sequence,
    finality: "final",
    text: `text ${sequence}`,
    providerTime: { startMs: sequence * 100, endMs: sequence * 100 + 80 },
    speakerSegments: [],
    rawEvidenceRef: null,
    ...overrides,
  };
}

describe("enginesFor", () => {
  it("maps single engines and compare", () => {
    expect(enginesFor("deepgram")).toEqual(["deepgram"]);
    expect(enginesFor("assemblyai")).toEqual(["assemblyai"]);
    expect(enginesFor("openai")).toEqual(["openai"]);
    expect(enginesFor("compare")).toEqual(["deepgram", "assemblyai"]);
    expect(enginesFor("compare-openai")).toEqual(["openai", "assemblyai"]);
    expect(enginesFor(undefined)).toEqual(["deepgram"]);
  });
});

describe("emptyTranscripts", () => {
  it("creates an empty entry per engine", () => {
    expect(emptyTranscripts(["deepgram", "assemblyai"])).toEqual({
      deepgram: {
        finalText: "",
        partial: "",
        segments: [],
        partialMetadata: null,
        partialTruncated: false,
        events: [],
        eventsTruncated: false,
        truncated: false,
      },
      assemblyai: {
        finalText: "",
        partial: "",
        segments: [],
        partialMetadata: null,
        partialTruncated: false,
        events: [],
        eventsTruncated: false,
        truncated: false,
      },
    });
  });
});

describe("applyTranscript", () => {
  it("retains OpenAI item correlation across partial and final revisions", () => {
    const transcripts = emptyTranscripts(["openai"]);
    applyTranscript(
      transcripts,
      transcriptEvent({
        provider: "openai",
        providerStreamId: "capture-1:openai",
        eventId: "capture-1:openai:1",
        providerEventKey: "item:item-1:content:0",
        providerTurnId: "item-1",
        providerItemOrdinal: 1,
        finality: "interim",
        text: "Useful",
        providerTime: null,
      }),
    );
    applyTranscript(
      transcripts,
      transcriptEvent({
        provider: "openai",
        providerStreamId: "capture-1:openai",
        eventId: "capture-1:openai:2",
        sequence: 2,
        providerEventKey: "item:item-1:content:0",
        providerTurnId: "item-1",
        providerItemOrdinal: 1,
        finality: "interim",
        text: "UsefulNote",
        providerTime: null,
      }),
    );
    applyTranscript(
      transcripts,
      transcriptEvent({
        provider: "openai",
        providerStreamId: "capture-1:openai",
        eventId: "capture-1:openai:3",
        sequence: 3,
        providerEventKey: "item:item-1:content:0",
        providerTurnId: "item-1",
        providerItemOrdinal: 1,
        finality: "final",
        text: "UsefulNote works.",
        providerTime: null,
      }),
    );

    expect(transcripts.openai.partial).toBe("");
    expect(transcripts.openai.finalText).toBe("UsefulNote works.");
    expect(transcripts.openai.segments[0]).toMatchObject({
      provider: "openai",
      providerEventKey: "item:item-1:content:0",
      providerTurnId: "item-1",
      providerItemOrdinal: 1,
      finality: "final",
    });
    expect(transcripts.openai.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
  });

  it("renders OpenAI finals by first-seen ordinal when completions arrive in reverse", () => {
    const transcripts = emptyTranscripts(["openai"]);
    const event = (sequence, item, ordinal, text) =>
      transcriptEvent({
        provider: "openai",
        providerStreamId: "capture-1:openai",
        eventId: `capture-1:openai:${sequence}`,
        sequence,
        providerEventKey: `item:${item}:content:0`,
        providerTurnId: item,
        providerItemOrdinal: ordinal,
        text,
        providerTime: null,
      });

    applyTranscript(transcripts, event(1, "spoken-second", 2, "second"));
    applyTranscript(transcripts, event(2, "spoken-first", 1, "first"));
    expect(transcripts.openai.finalText).toBe("first\nsecond");

    applyTranscript(transcripts, event(3, "spoken-second", 2, "second corrected"));
    expect(transcripts.openai.finalText).toBe("first\nsecond corrected");
    expect(transcripts.openai.segments.map((segment) => segment.providerItemOrdinal)).toEqual([
      1, 2,
    ]);
    expect(transcripts.openai.events.map((eventItem) => eventItem.sequence)).toEqual([1, 2, 3]);
  });

  it("does not reorder legacy provider finals that happen to carry ordinal metadata", () => {
    const transcripts = emptyTranscripts(["deepgram"]);
    applyTranscript(
      transcripts,
      transcriptEvent({ sequence: 1, text: "arrived first", providerItemOrdinal: 2 }),
    );
    applyTranscript(
      transcripts,
      transcriptEvent({ sequence: 2, text: "arrived second", providerItemOrdinal: 1 }),
    );
    expect(transcripts.deepgram.finalText).toBe("arrived first\narrived second");
  });

  it("replaces partials and appends distinct finals", () => {
    const transcripts = emptyTranscripts(["deepgram"]);
    applyTranscript(
      transcripts,
      transcriptEvent({
        sequence: 1,
        eventId: "capture-1:deepgram:1",
        providerEventKey: "utterance:1",
        text: "hello",
        finality: "interim",
      }),
    );
    expect(transcripts.deepgram.partial).toBe("hello");
    expect(transcripts.deepgram.finalText).toBe("");

    applyTranscript(
      transcripts,
      transcriptEvent({
        sequence: 2,
        eventId: "capture-1:deepgram:2",
        providerEventKey: "utterance:1",
        text: "hello team",
      }),
    );
    expect(transcripts.deepgram.finalText).toBe("hello team");
    expect(transcripts.deepgram.partial).toBe("");

    applyTranscript(
      transcripts,
      transcriptEvent({
        sequence: 3,
        eventId: "capture-1:deepgram:3",
        providerEventKey: "utterance:2",
        text: "next line",
      }),
    );
    expect(transcripts.deepgram.finalText).toBe("hello team\nnext line");
  });

  it("keeps providers independent", () => {
    const transcripts = {};
    applyTranscript(transcripts, transcriptEvent({ text: "a" }));
    applyTranscript(
      transcripts,
      transcriptEvent({
        provider: "assemblyai",
        providerStreamId: "capture-1:assemblyai",
        eventId: "capture-1:assemblyai:1",
        text: "b",
      }),
    );
    expect(transcripts.deepgram.finalText).toBe("a");
    expect(transcripts.assemblyai.finalText).toBe("b");
  });

  it("retains source, provider timing, speaker, and turn metadata without naming participants", () => {
    const transcripts = emptyTranscripts(["deepgram", "assemblyai"]);
    applyTranscript(
      transcripts,
      transcriptEvent({
        text: "hello there",
        providerEventKey: "channel:0:start:1200",
        providerTurnId: null,
        providerTime: { startMs: 1200, endMs: 2200 },
        speakerSegments: [
          { speaker: 0, text: "hello", startMs: 1200, endMs: 1600 },
          { speaker: 1, text: "there", startMs: 1700, endMs: 2200 },
        ],
      }),
    );
    applyTranscript(
      transcripts,
      transcriptEvent({
        provider: "assemblyai",
        providerStreamId: "capture-1:assemblyai",
        eventId: "capture-1:assemblyai:1",
        providerSessionId: "assembly-request-1",
        providerEventKey: "turn:7",
        providerTurnId: 7,
        text: "next",
        finality: "interim",
      }),
    );

    expect(transcripts.deepgram.segments[0]).toMatchObject({
      meetingCode: "abc-defg-hij",
      captureSessionId: "capture-1",
      provider: "deepgram",
      providerStreamId: "capture-1:deepgram",
      providerSessionId: "deepgram-request-1",
      inputSource: { kind: "meet-tab-audio", tabId: 42 },
      participant: { status: "unknown", id: null, name: null },
      providerTime: { startMs: 1200, endMs: 2200 },
      speakerSegments: [
        { speaker: 0, text: "hello", startMs: 1200, endMs: 1600 },
        { speaker: 1, text: "there", startMs: 1700, endMs: 2200 },
      ],
    });
    expect(transcripts.assemblyai.partialMetadata).toMatchObject({
      providerTurnId: 7,
      participant: { status: "unknown", name: null },
      sequence: 1,
      finality: "interim",
    });
  });

  it("deduplicates delivery while retaining interim revisions and one corrected final segment", () => {
    const transcripts = emptyTranscripts(["assemblyai"]);
    const draft = transcriptEvent({
      provider: "assemblyai",
      providerStreamId: "capture-1:assemblyai",
      eventId: "capture-1:assemblyai:1",
      providerEventKey: "turn:4",
      providerTurnId: 4,
      text: "draft",
      finality: "interim",
    });
    const revision = transcriptEvent({
      ...draft,
      eventId: "capture-1:assemblyai:2",
      sequence: 2,
      text: "draft revised",
    });
    const final = transcriptEvent({
      ...revision,
      eventId: "capture-1:assemblyai:3",
      sequence: 3,
      text: "final phrase",
      finality: "final",
    });
    const correctedFinal = transcriptEvent({
      ...final,
      eventId: "capture-1:assemblyai:4",
      sequence: 4,
      text: "final phrase corrected",
    });

    applyTranscript(transcripts, draft);
    applyTranscript(transcripts, revision);
    applyTranscript(transcripts, revision);
    applyTranscript(transcripts, final);
    applyTranscript(transcripts, correctedFinal);

    expect(transcripts.assemblyai.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
    expect(transcripts.assemblyai.segments).toHaveLength(1);
    expect(transcripts.assemblyai.finalText).toBe("final phrase corrected");
    expect(transcripts.assemblyai.partial).toBe("");
  });

  it("does not clear a newer turn partial when an older final is revised", () => {
    const transcripts = emptyTranscripts(["assemblyai"]);
    const event = (sequence, turn, text, finality) =>
      transcriptEvent({
        provider: "assemblyai",
        providerStreamId: "capture-1:assemblyai",
        eventId: `capture-1:assemblyai:${sequence}`,
        providerEventKey: `turn:${turn}`,
        providerTurnId: turn,
        sequence,
        text,
        finality,
      });

    applyTranscript(transcripts, event(1, 1, "turn one", "final"));
    applyTranscript(transcripts, event(2, 2, "turn two draft", "interim"));
    applyTranscript(transcripts, event(3, 1, "turn one corrected", "final"));
    expect(transcripts.assemblyai.partial).toBe("turn two draft");
    expect(transcripts.assemblyai.partialMetadata.providerTurnId).toBe(2);

    applyTranscript(transcripts, event(4, 2, "turn two", "final"));
    expect(transcripts.assemblyai.partial).toBe("");
    expect(transcripts.assemblyai.partialMetadata).toBeNull();
  });

  it("bounds final, partial, speaker, and cumulative event-envelope content", () => {
    const partials = emptyTranscripts(["deepgram"]);
    applyTranscript(
      partials,
      transcriptEvent({
        text: "p".repeat(1000),
        finality: "interim",
        speakerSegments: [{ speaker: 0, text: "s".repeat(1000) }],
      }),
      { maxPartialChars: 5 },
    );
    expect(partials.deepgram.partial).toBe("p".repeat(5));
    expect(partials.deepgram.partialTruncated).toBe(true);
    expect(partials.deepgram.events[0].text).toHaveLength(5);
    expect(partials.deepgram.events[0].speakerSegments[0].text).toHaveLength(5);

    const finals = emptyTranscripts(["deepgram"]);
    for (let sequence = 1; sequence <= 10; sequence++) {
      applyTranscript(
        finals,
        transcriptEvent({
          sequence,
          text: String(sequence).repeat(1000),
          speakerSegments: [{ speaker: sequence % 2, text: "s".repeat(1000) }],
        }),
        { maxChars: 10, maxEventHistoryChars: 2000 },
      );
    }
    expect(finals.deepgram.segments.every((segment) => segment.text.length <= 10)).toBe(true);
    expect(
      finals.deepgram.events.every(
        (event) =>
          event.text.length <= 10 &&
          event.speakerSegments.reduce((total, part) => total + part.text.length, 0) <= 10,
      ),
    ).toBe(true);
    expect(
      finals.deepgram.events.reduce((total, event) => total + JSON.stringify(event).length, 0),
    ).toBeLessThanOrEqual(2000);
    expect(finals.deepgram.eventsTruncated).toBe(true);
    expect(finals.deepgram.truncated).toBe(true);
  });

  it("keeps one event with many speaker spans within the serialized history budget", () => {
    const transcripts = emptyTranscripts(["deepgram"]);
    const speakerSegments = Array.from({ length: 10000 }, (_, index) => ({
      speaker: index % 2,
      text: "word",
      startMs: index * 10,
      endMs: index * 10 + 9,
    }));

    applyTranscript(
      transcripts,
      transcriptEvent({
        text: speakerSegments.map((part) => part.text).join(" "),
        speakerSegments,
      }),
    );

    const entry = transcripts.deepgram;
    const retainedChars = entry.events.reduce(
      (total, event) => total + JSON.stringify(event).length,
      0,
    );
    expect(retainedChars).toBeLessThanOrEqual(500000);
    expect(entry.events).toHaveLength(1);
    expect(entry.events[0].contentTruncated).toBe(true);
    expect(entry.eventsTruncated).toBe(true);
    expect(entry.truncated).toBe(true);
  });

  it("bounds event evidence and displayed finals independently while keeping newest records", () => {
    const transcripts = emptyTranscripts(["deepgram"]);
    for (const sequence of [1, 2, 3]) {
      applyTranscript(transcripts, transcriptEvent({ sequence }), {
        maxSegments: 2,
        maxEvents: 2,
      });
    }

    expect(transcripts.deepgram.finalText).toBe("text 2\ntext 3");
    expect(transcripts.deepgram.segments.map((segment) => segment.sequence)).toEqual([2, 3]);
    expect(transcripts.deepgram.events.map((event) => event.sequence)).toEqual([2, 3]);
    expect(transcripts.deepgram.truncated).toBe(true);
    expect(transcripts.deepgram.eventsTruncated).toBe(true);
  });
});
