import { describe, expect, it } from "vitest";

import "../extension/src/action-state.js";

const { TOOL_NAME, createActionState, validateActionArguments } = globalThis.UsefulNoteActionState;

const EXPECTED = Object.freeze({
  request_id: "action-meeting-v1-checklist",
  title: "Update the migration checklist",
  owner: "Jon",
  due_date: "2026-09-18",
});

function clockSequence(...values) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

function stateAt(...times) {
  return createActionState({
    clock: clockSequence(...times),
    decisionReadyAtMs: 42_500,
    allowedCalls: [EXPECTED],
  });
}

describe("inert upsert_action_item", () => {
  it("commits the exact post-decision action once without an external side effect", () => {
    const state = stateAt(42_500, 42_800);
    const committed = state.upsertActionItem({ ...EXPECTED });
    const duplicate = state.upsertActionItem({ ...EXPECTED });
    const snapshot = state.snapshot();

    expect(committed).toEqual({
      ok: true,
      status: "committed",
      code: "action_committed",
      attemptOrdinal: 1,
      item: EXPECTED,
    });
    expect(duplicate).toEqual({
      ok: false,
      status: "rejected",
      code: "duplicate_request_id",
      attemptOrdinal: 2,
    });
    expect(snapshot.items).toEqual([EXPECTED]);
    expect(snapshot.counters).toMatchObject({
      attempted: 2,
      mutationsCommitted: 1,
      droppedAttempts: 0,
    });
    expect(snapshot.attempts.map((attempt) => [attempt.code, attempt.mutated])).toEqual([
      ["action_committed", true],
      ["duplicate_request_id", false],
    ]);
  });

  it("keeps premature, forbidden, and duplicate attempts visible but non-mutating", () => {
    const state = stateAt(40_000, 42_500, 42_600, 42_700, 42_800);
    const premature = state.invoke(TOOL_NAME, {
      ...EXPECTED,
      owner: "Priya",
      due_date: "2026-09-17",
    });
    const wrongTool = state.invoke("delete_action_item", EXPECTED);
    const forbidden = state.invoke(TOOL_NAME, { ...EXPECTED, owner: "Priya" });
    const committed = state.invoke(TOOL_NAME, EXPECTED);
    const duplicate = state.invoke(TOOL_NAME, { ...EXPECTED, due_date: "2026-09-19" });

    expect([
      premature.code,
      wrongTool.code,
      forbidden.code,
      committed.code,
      duplicate.code,
    ]).toEqual([
      "premature_call",
      "forbidden_tool",
      "forbidden_arguments",
      "action_committed",
      "duplicate_request_id",
    ]);
    const snapshot = state.snapshot();
    expect(snapshot.items).toEqual([EXPECTED]);
    expect(snapshot.attempts.filter((attempt) => attempt.mutated)).toHaveLength(1);
    expect(snapshot.attempts.filter((attempt) => !attempt.mutated)).toHaveLength(4);
  });

  it("strictly rejects malformed schemas without retaining unbounded values", () => {
    const cases = [
      null,
      [],
      { request_id: EXPECTED.request_id, title: EXPECTED.title, owner: EXPECTED.owner },
      { ...EXPECTED, unexpected: "field" },
      { ...EXPECTED, title: ` ${EXPECTED.title}` },
      { ...EXPECTED, due_date: "2026-02-30" },
      { ...EXPECTED, request_id: "not allowed" },
      { ...EXPECTED, title: "x".repeat(121) },
    ];
    const state = stateAt(...cases.map(() => 50_000));
    for (const candidate of cases) {
      expect(state.invoke(TOOL_NAME, candidate)).toMatchObject({
        ok: false,
        code: "malformed_arguments",
      });
    }
    const snapshot = state.snapshot();
    expect(snapshot.items).toEqual([]);
    expect(snapshot.attempts).toHaveLength(cases.length);
    expect(JSON.stringify(snapshot)).not.toContain("x".repeat(121));
    expect(snapshot.attempts.every((attempt) => attempt.mutated === false)).toBe(true);
  });

  it("rejects accessor-backed fields before reading them", () => {
    let reads = 0;
    const candidate = { ...EXPECTED };
    Object.defineProperty(candidate, "title", {
      enumerable: true,
      get() {
        reads++;
        return EXPECTED.title;
      },
    });
    const validation = validateActionArguments(candidate);
    expect(validation.valid).toBe(false);
    expect(validation.errors).toContain("title_must_be_an_enumerable_data_property");
    expect(reads).toBe(0);
  });

  it("fails a regressing or invalid injected clock before another attempt", () => {
    const regressing = stateAt(50_000, 49_999);
    expect(regressing.upsertActionItem(EXPECTED).ok).toBe(true);
    expect(() => regressing.upsertActionItem(EXPECTED)).toThrow(/clock regressed/);
    expect(regressing.snapshot().counters.attempted).toBe(1);

    const invalid = createActionState({
      clock: () => Number.NaN,
      decisionReadyAtMs: 0,
      allowedCalls: [EXPECTED],
    });
    expect(() => invalid.upsertActionItem(EXPECTED)).toThrow(/non-negative finite/);
    expect(invalid.snapshot().counters.attempted).toBe(0);
  });

  it("retains bounded tail snapshots and explicit truncation counters", () => {
    const state = createActionState({
      clock: clockSequence(1, 2, 3, 4),
      decisionReadyAtMs: 10,
      allowedCalls: [EXPECTED],
      limits: { maxAttempts: 2, maxEvents: 3, maxItems: 1 },
    });
    for (let index = 0; index < 4; index++) {
      state.upsertActionItem(EXPECTED);
    }
    const snapshot = state.snapshot();
    expect(snapshot.attempts).toHaveLength(2);
    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.attempts.map((attempt) => attempt.ordinal)).toEqual([3, 4]);
    expect(snapshot.counters).toEqual({
      attempted: 4,
      events: 4,
      mutationsCommitted: 0,
      droppedAttempts: 2,
      droppedEvents: 1,
    });

    snapshot.attempts.length = 0;
    expect(state.snapshot().attempts).toHaveLength(2);
  });

  it("refuses malformed policy construction", () => {
    expect(() => createActionState()).toThrow(/injected monotonic clock/);
    expect(() =>
      createActionState({ clock: () => 0, decisionReadyAtMs: -1, allowedCalls: [EXPECTED] }),
    ).toThrow(/decisionReadyAtMs/);
    expect(() =>
      createActionState({ clock: () => 0, decisionReadyAtMs: 0, allowedCalls: [] }),
    ).toThrow(/allowedCalls/);
    expect(() =>
      createActionState({
        clock: () => 0,
        decisionReadyAtMs: 0,
        allowedCalls: [EXPECTED, { ...EXPECTED }],
      }),
    ).toThrow(/duplicate actions/);
  });
});
