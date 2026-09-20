// Offline tests for the dashboard's pure view functions (data in, HTML out).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MOCK_MEETINGS, MOCK_TEAMMATES } from "../tools/dashboard/app/mock-data.mjs";
import {
  applyFilters,
  buildActivity,
  esc,
  formatDay,
  formatDuration,
  groupByDay,
  normalizeRecord,
  offsetLabel,
  renderLibrary,
  renderMeeting,
  renderSidebar,
  summarizeTeammateWork,
} from "../tools/dashboard/app/views.mjs";

describe("dashboard view helpers", () => {
  it("escapes user text so a caption cannot inject markup", () => {
    assert.equal(
      esc(`<img onerror="x"> & 'q'`),
      "&lt;img onerror=&quot;x&quot;&gt; &amp; &#39;q&#39;",
    );
  });

  it("labels a missing day and marks a stale live record as interrupted", () => {
    assert.equal(formatDay(null), "Unknown day");
    assert.equal(formatDay("not-a-date"), "Unknown day");
    const stale = normalizeRecord({
      status: "recording",
      updatedAtMs: Date.now() - 5 * 60_000,
      meeting: { code: "abc-defg-hij" },
    });
    assert.equal(stale.status, "interrupted");
    const live = normalizeRecord({ status: "recording", updatedAtMs: Date.now() - 2_000 });
    assert.equal(live.status, "recording");
    // Older records without a write time keep their status.
    assert.equal(normalizeRecord({ status: "recording" }).status, "recording");
    assert.equal(normalizeRecord({}).meeting.code, null);
    assert.deepEqual(normalizeRecord({}).transcript.merged, []);
  });

  it("formats durations and offsets in plain units", () => {
    assert.equal(formatDuration(184_000), "3 min 4 s");
    assert.equal(formatDuration(45_000), "45 s");
    assert.equal(formatDuration(null), "—");
    assert.equal(offsetLabel(1_000_065_000, 1_000_000_000), "1:05");
  });

  it("groups meetings by day, newest first, and filters by text and flags", () => {
    const groups = groupByDay(MOCK_MEETINGS);
    assert.equal(groups.length, 2);
    assert.ok(groups[0].items[0].meeting.startedAtMs > groups[1].items[0].meeting.startedAtMs);
    assert.equal(applyFilters(MOCK_MEETINGS, { live: true }).length, 1);
    assert.equal(applyFilters(MOCK_MEETINGS, { withFiles: true }).length, 1);
    assert.equal(applyFilters(MOCK_MEETINGS, { query: "eighteen fifty" }).length, 1);
    assert.equal(applyFilters(MOCK_MEETINGS, { teammate: "Eric" }).length, 0);
  });

  it("summarises what the teammate did in one line", () => {
    const complete = MOCK_MEETINGS.find((r) => r.meeting.code === "aaa-bbbb-ccc");
    assert.equal(
      summarizeTeammateWork(complete),
      "3 saves · 4 chat lines · 3 file versions · 1 held back",
    );
    const live = MOCK_MEETINGS.find((r) => r.status === "recording");
    assert.match(summarizeTeammateWork(live), /lookup/);
  });

  it("interleaves transcript lines and teammate work in time order", () => {
    const record = MOCK_MEETINGS.find((r) => r.meeting.code === "aaa-bbbb-ccc");
    const items = buildActivity(record);
    for (let i = 1; i < items.length; i++) {
      assert.ok((items[i].atMs ?? Infinity) >= (items[i - 1].atMs ?? -Infinity));
    }
    assert.deepEqual([...new Set(items.map((item) => item.kind))].sort(), [
      "chat",
      "said",
      "speech",
      "tool",
    ]);
  });
});

describe("dashboard pages", () => {
  it("renders the library with day headers, live pill, and a search box", () => {
    const html = renderLibrary({
      records: MOCK_MEETINGS,
      filters: {},
      today: new Date("2026-09-19T20:00:00Z"),
    });
    assert.match(html, /class="day-head"/);
    assert.match(html, /live-pill/);
    assert.match(html, /data-search/);
    assert.match(html, /4 of 4/);
    assert.doesNotMatch(html, /<script/);
  });

  it("renders a meeting with the transcript as the spine and collapsible teammate cards", () => {
    const record = MOCK_MEETINGS.find((r) => r.meeting.code === "aaa-bbbb-ccc");
    const html = renderMeeting({ record, teammateOnly: false });
    assert.match(html, /class="line speech"/);
    assert.match(html, /<details class="card tool"/);
    assert.match(html, /<details class="card chat refused"/);
    assert.match(html, /completion_before_commit:finalization_receipt/);
    assert.match(html, /Only John&#39;s work|Only John's work/);
    const only = renderMeeting({ record, teammateOnly: true });
    assert.match(only, /stream teammate-only/);
    const artifacts = renderMeeting({ record, tab: "artifacts" });
    assert.match(artifacts, /v3 · 3 rows/);
  });

  it("renders the sidebar with every teammate and the live count", () => {
    const html = renderSidebar({ page: "meetings", teammates: MOCK_TEAMMATES, live: 1 });
    assert.match(html, /John/);
    assert.match(html, /Eric/);
    assert.match(html, /1 live/);
    assert.match(html, /nav-item active/);
  });
});
