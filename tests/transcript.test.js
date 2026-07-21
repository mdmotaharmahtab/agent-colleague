import { describe, it, expect } from "vitest";

// transcript.js assigns its API to globalThis.UsefulNoteTranscript as a side effect.
import "../extension/src/transcript.js";

const { createTranscriptMerger, _isContinuation } = globalThis.UsefulNoteTranscript;

describe("_isContinuation", () => {
  it("treats a growing line (even mid-word) as a continuation", () => {
    expect(_isContinuation("Alice: hel", "Alice: hello")).toBe(true);
    expect(_isContinuation("Alice: hello", "Alice: hel")).toBe(true);
    expect(_isContinuation("Alice: hi", "Bob: hi")).toBe(false);
  });
});

describe("createTranscriptMerger", () => {
  it("reconstructs a growing transcript from scrolling snapshots", () => {
    const m = createTranscriptMerger();
    m.push(["Alice: hel"]);
    m.push(["Alice: hello team"]);
    m.push(["Alice: hello team", "Bob: hi"]);
    m.push(["Alice: hello team", "Bob: hi there"]);
    m.push(["Bob: hi there", "Carol: yes"]); // Alice scrolled out of view

    expect(m.lines()).toEqual(["Alice: hello team", "Bob: hi there", "Carol: yes"]);
  });

  it("is idempotent for repeated identical snapshots", () => {
    const m = createTranscriptMerger();
    m.push(["Alice: hello team", "Bob: hi there"]);
    const first = m.push(["Alice: hello team", "Bob: hi there"]);
    expect(first.changed).toBe(false);
    expect(m.lines()).toEqual(["Alice: hello team", "Bob: hi there"]);
  });

  it("reports changed when new content arrives", () => {
    const m = createTranscriptMerger();
    expect(m.push(["Alice: hi"]).changed).toBe(true);
    expect(m.push(["Alice: hi"]).changed).toBe(false);
    expect(m.push(["Alice: hi", "Bob: yo"]).changed).toBe(true);
  });

  it("ignores empty snapshots", () => {
    const m = createTranscriptMerger();
    expect(m.push([]).changed).toBe(false);
    expect(m.push(null).changed).toBe(false);
    expect(m.lines()).toEqual([]);
  });

  it("keeps ordering when several lines appear at once (multi-line jump)", () => {
    const m = createTranscriptMerger();
    m.push(["A: one"]);
    m.push(["B: two", "C: three"]);
    expect(m.lines()).toEqual(["A: one", "B: two", "C: three"]);
  });

  it("preserves a legitimately repeated utterance", () => {
    const m = createTranscriptMerger();
    m.push(["Alice: hello?"]);
    m.push(["Alice: hello?", "Alice: hello?"]);
    m.push(["Alice: hello?", "Bob: hi"]);
    expect(m.lines()).toEqual(["Alice: hello?", "Alice: hello?", "Bob: hi"]);
  });

  it("finalizes an in-progress line then appends the next utterance", () => {
    const m = createTranscriptMerger();
    m.push(["I think so"]);
    m.push(["I think so", "yesterday we met"]);
    expect(m.lines()).toEqual(["I think so", "yesterday we met"]);
  });

  it("caps committed history at maxLines and keeps the most recent window in order", () => {
    const m = createTranscriptMerger({ maxLines: 3 });
    for (let i = 0; i < 10; i++) {
      // Each snapshot finalizes the previous line and starts a new one.
      m.push([`line ${i}`, `line ${i + 1}`]);
    }
    // committed capped to 3, plus the in-progress pending line, in order.
    expect(m.lines()).toEqual(["line 7", "line 8", "line 9", "line 10"]);
  });

  it("resets state", () => {
    const m = createTranscriptMerger();
    m.push(["Alice: hi"]);
    m.reset();
    expect(m.lines()).toEqual([]);
  });
});
