// Offline tests for the per-meeting record the sidecar writes for the dashboard.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  MEETING_RECORD_SCHEMA_VERSION,
  createMeetingRecorder,
  listMeetingRecords,
  mergeTranscript,
  normalizeCaptionLines,
  readMeetingRecord,
  splitIntoSentences,
} from "../tools/action-eval/sidecar/meeting-record.mjs";

const context = Object.freeze({
  meetingDate: "2026-09-20",
  participantNames: Object.freeze(["Maya", "Priya", "John"]),
  assistantAlias: "John",
  activeMeetingRole: "coder",
});

function recorderIn(projectRoot, overrides = {}) {
  let clock = 1_800_000_000_000;
  return createMeetingRecorder({
    root: "meetings",
    projectRoot,
    runId: "action-1-abc",
    sessionId: "page-1-xyz",
    meetingCode: "abc-defg-hij",
    applicationContext: context,
    routeId: "openai-live-delegated",
    taskKind: "safe_local_tools",
    startedAtMs: clock,
    now: () => (clock += 1000),
    ...overrides,
  });
}

describe("normalizeCaptionLines", () => {
  it("bounds and cleans caption lines and drops empty text", () => {
    const lines = normalizeCaptionLines([
      { atMs: 10.6, speaker: " Maya ", text: "  hello team  " },
      { atMs: 20, speaker: null, text: "" },
      { atMs: 30, text: "x".repeat(700) },
    ]);
    assert.deepEqual(lines[0], { atMs: 11, speaker: "Maya", text: "hello team" });
    assert.equal(lines.length, 2);
    assert.equal(lines[1].text.length, 600);
    assert.equal(lines[1].speaker, null);
  });

  it("rejects malformed input with short codes", () => {
    assert.throws(() => normalizeCaptionLines("no"), /captions_lines_required/);
    assert.throws(
      () => normalizeCaptionLines([{ atMs: -1, text: "a" }]),
      /captions_line_time_invalid/,
    );
    assert.throws(
      () => normalizeCaptionLines(Array.from({ length: 201 }, () => ({ atMs: 1, text: "a" }))),
      /captions_too_many/,
    );
  });
});

describe("splitIntoSentences", () => {
  it("breaks heard speech into sentence-sized lines and caps very long runs", () => {
    assert.deepEqual(
      splitIntoSentences(
        "No, that's off the March deck. We can't walk in with two models. John, start a tracker.",
      ),
      [
        "No, that's off the March deck.",
        "We can't walk in with two models.",
        "John, start a tracker.",
      ],
    );
    const long = splitIntoSentences(`${"word ".repeat(80)}end`, 100);
    assert.ok(long.length >= 4);
    assert.ok(long.every((line) => line.length <= 101));
    assert.deepEqual(splitIntoSentences("   "), []);
  });
});

describe("mergeTranscript", () => {
  it("keeps caption lines with speakers and fills gaps from the provider transcript", () => {
    const merged = mergeTranscript({
      captions: [
        { atMs: 1_000, speaker: "Maya", text: "John, start a tracker." },
        { atMs: 5_000, speaker: "Priya", text: "Usage is twenty a user." },
      ],
      providerSegments: [
        { text: "John, start a tracker.", isFinal: true, startMs: 900 },
        // Within a few seconds of a caption: captions are the transcript there.
        { text: "Something Meet also captioned.", isFinal: true, startMs: 3_000 },
        // A stretch with no captions at all: the provider fills the gap.
        { text: "Base platform is one twenty a month.", isFinal: true, startMs: 20_000 },
        { text: "twenty a user", isFinal: true, startMs: 5_100 },
      ],
      sourceAudioStartedAtMs: 0,
    });
    assert.deepEqual(
      merged.map((line) => [line.source, line.speaker, line.text]),
      [
        ["captions", "Maya", "John, start a tracker."],
        ["captions", "Priya", "Usage is twenty a user."],
        ["provider", null, "Base platform is one twenty a month."],
      ],
    );
    assert.equal(merged[2].atMs, 20_000);
  });
});

describe("caption refinement", () => {
  it("keeps one line when Meet refines a caption in place", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un283-refine-"));
    const recorder = recorderIn(projectRoot);
    recorder.appendCaptions([{ atMs: 1_000, speaker: "Maya", text: "Now that's" }]);
    recorder.appendCaptions([
      { atMs: 1_000, speaker: "Maya", text: "Now that's off the March deck." },
    ]);
    recorder.appendCaptions([{ atMs: 4_000, speaker: "Priya", text: "Mm." }]);
    recorder.appendCaptions([{ atMs: 1_000, speaker: "Maya", text: "Now that's off" }]);
    const record = recorder.finalize({ snapshot: null });
    assert.deepEqual(
      record.transcript.captions.map((line) => [line.speaker, line.text]),
      [
        ["Maya", "Now that's off the March deck."],
        ["Priya", "Mm."],
        ["Maya", "Now that's off"],
      ],
    );
  });
});

describe("createMeetingRecorder", () => {
  it("writes a header at the first event, appends JSONL, and finalizes a complete record", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un283-"));
    const recorder = recorderIn(projectRoot);
    assert.equal(existsSync(recorder.directory), false);

    recorder.appendEvent({
      type: "event",
      atMs: 1,
      event: {
        type: "tool_call_received",
        relatedCallId: "call-1",
        arguments: { filename: "tracker.xlsx", rows: [["Base platform", 120000]] },
      },
    });
    assert.equal(existsSync(join(recorder.directory, "record.json")), true);
    const header = JSON.parse(readFileSync(join(recorder.directory, "record.json"), "utf8"));
    assert.equal(header.status, "recording");
    assert.equal(header.meeting.code, "abc-defg-hij");
    assert.deepEqual(
      header.participants.map((entry) => [entry.name, entry.kind]),
      [
        ["Maya", "human"],
        ["Priya", "human"],
        ["John", "teammate"],
      ],
    );

    recorder.noteSourceAudioStarted(0);
    assert.equal(
      recorder.appendCaptions([
        { atMs: 2_000, speaker: "Maya", text: "John, start a tracker." },
        { atMs: 2_000, speaker: "Maya", text: "John, start a tracker." },
        { atMs: 9_000, speaker: "Eli", text: "Support is not cleared yet." },
      ]),
      2,
    );
    recorder.appendProviderTranscript({ text: "John, start", isFinal: false, startMs: 1_900 });
    recorder.appendProviderTranscript({ text: " a tracker.", isFinal: false, startMs: 2_400 });
    recorder.appendTeammateSpeech({ text: "On it.", isFinal: true });
    recorder.appendInbound({ type: "communication_delivered", eventId: "e1", visible: true });

    const record = recorder.finalize({
      reason: "stopped",
      drain: { outcome: { ready: true } },
      snapshot: {
        counters: { toolCalls: 1 },
        communications: [
          {
            eventId: "e1",
            kind: "progress",
            text: "Saved: 1 line.",
            status: "delivered",
            createdAtMs: 5,
            resolvedAtMs: 6,
          },
          {
            eventId: "e2",
            kind: "completion",
            text: "Done.",
            status: "failed",
            error: "completion_before_commit:no_commit",
            createdAtMs: 7,
          },
        ],
        capability: {
          acknowledged: true,
          terminalVerified: true,
          completionRequested: true,
          writeAttempted: true,
          executions: [
            {
              providerCallId: "call-1",
              applicationInvocationId: "un276:abc:0001",
              name: "write_rows",
              capabilityId: "workbook.write_rows",
              receivedAtMs: 4,
              completedAtMs: 6,
              ok: true,
              mutationApplied: true,
              verification: { rowCount: 1 },
              value: {
                path: "outputs/un-276/run/tracker.revision-0001.xlsx",
                sha256: "ab",
                bytes: 10,
                revision: 1,
                rowCount: 1,
              },
            },
          ],
        },
      },
    });

    assert.equal(record.schemaVersion, MEETING_RECORD_SCHEMA_VERSION);
    assert.equal(record.status, "complete");
    assert.equal(record.meeting.durationMs > 0, true);
    // Eli spoke in captions but was not in the declared participant list.
    assert.deepEqual(record.participants.at(-1), {
      name: "Eli",
      kind: "human",
      source: "captions",
    });
    assert.equal(record.transcript.captions.length, 2);
    assert.equal(record.transcript.provider.length, 1);
    assert.equal(record.transcript.provider[0].text, "John, start a tracker.");
    // The provider line duplicates a caption line, so the merge keeps the caption only.
    assert.deepEqual(
      record.transcript.merged.map((line) => line.source),
      ["captions", "captions"],
    );
    assert.deepEqual(
      record.transcript.teammateSpeech.map((line) => line.text),
      ["On it."],
    );
    assert.equal(record.actions.length, 1);
    assert.deepEqual(record.actions[0].arguments, {
      filename: "tracker.xlsx",
      rows: [["Base platform", 120000]],
    });
    assert.equal(record.artifacts[0].path, "outputs/un-276/run/tracker.revision-0001.xlsx");
    assert.equal(record.refusals.length, 1);
    assert.equal(record.refusals[0].reason, "completion_before_commit:no_commit");
    assert.equal(record.recorder.failures.length, 0);

    const events = readFileSync(join(recorder.directory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((entry) => entry.kind),
      ["envelope", "captions", "inbound"],
    );

    const listed = listMeetingRecords({ root: "meetings", projectRoot });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].directoryName, recorder.directoryName);
    assert.equal(
      readMeetingRecord({ root: "meetings", projectRoot, directoryName: "../etc" }),
      null,
    );
  });

  it("survives an unwritable root without throwing and reports the failure", () => {
    const recorder = createMeetingRecorder({
      root: "meetings",
      projectRoot: join(tmpdir(), "does-not-exist", " bad"),
      runId: "r",
      sessionId: "s",
      startedAtMs: 1,
      now: () => 2,
    });
    assert.equal(recorder.appendEvent({ type: "event", atMs: 1 }), false);
    assert.equal(recorder.finalize({ snapshot: null }), null);
    assert.equal(recorder.failures.length > 0, true);
    assert.equal(recorder.summary().failures > 0, true);
  });
});
