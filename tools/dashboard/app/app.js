/* global document, window, location, fetch, EventSource, URLSearchParams, setInterval, clearInterval */
// UsefulNote dashboard: the small program that runs in the browser.
//
// How to read this file:
//   1. `state` holds everything the pages need: the meeting records, which page
//      is open, and the current filters. Nothing else keeps state.
//   2. `route()` reads the address after `#` (for example #/meetings/abc), and
//      `render()` draws the page for that address by calling a pure view
//      function from views.mjs and putting its HTML into the three regions.
//   3. `load()` fetches the records from the helper's API, or uses the mock
//      data when the address ends with ?mock=1, so the same pages work either way.
//   4. Live updates: for a meeting that is still recording, `followLive()`
//      opens a server-sent-events stream and re-renders when new lines arrive.
//
// Nothing here talks to Google Meet or to any AI provider; it only reads
// records the helper program wrote.

import {
  renderArtifactsPage,
  renderCustomize,
  renderLibrary,
  renderMeeting,
  renderMeetingPanel,
  renderSettings,
  renderSidebar,
  renderTeammates,
  normalizeRecord,
} from "./views.mjs";

const params = new URLSearchParams(location.search);
const MOCK = params.get("mock") === "1";

const state = {
  records: [],
  teammates: [],
  customize: { skills: [], connectors: [], plugins: [] },
  settings: { providers: [], storage: {} },
  filters: {},
  teammateOnly: false,
  collapsedDays: new Set(),
  live: null, // EventSource for the open live meeting
  error: null,
};

const el = {
  app: document.getElementById("app"),
  sidebar: document.getElementById("sidebar"),
  main: document.getElementById("main"),
  panel: document.getElementById("panel"),
};

async function load() {
  if (MOCK) {
    const mock = await import("./mock-data.mjs");
    state.records = mock.MOCK_MEETINGS;
    state.teammates = mock.MOCK_TEAMMATES;
    state.customize = mock.MOCK_CUSTOMIZE;
    state.settings = {
      providers: [
        {
          name: "OpenAI (live route)",
          configured: true,
          model: "gpt-live-1 + gpt-5.5 + gpt-5.6-sol",
        },
        { name: "Gemini", configured: false, model: "gemini-3.1-flash-live-preview" },
        { name: "AssemblyAI", configured: false },
      ],
      storage: { root: ".local/meetings/", retention: "Forever" },
    };
    return;
  }
  try {
    const response = await fetch("/api/meetings", { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`meetings API answered ${response.status}`);
    const payload = await response.json();
    state.records = (Array.isArray(payload.meetings) ? payload.meetings : []).map(normalizeRecord);
    state.teammates = Array.isArray(payload.teammates) ? payload.teammates : [];
    state.settings = payload.settings || state.settings;
    state.customize = payload.customize || state.customize;
    state.error = null;
  } catch (error) {
    state.error = String(error?.message || error);
  }
}

function route() {
  const hash = location.hash.replace(/^#\/?/, "");
  const [page = "meetings", id = null, sub = null, extra = null] = hash.split("/");
  return { page, id: id ? decodeURIComponent(id) : null, sub, extra };
}

function findRecord(directoryName) {
  return state.records.find((record) => record.directoryName === directoryName) || null;
}

function render() {
  const { page, id, sub, extra } = route();
  const liveCount = state.records.filter((record) => record.status === "recording").length;
  el.sidebar.innerHTML = renderSidebar({ page, teammates: state.teammates, live: liveCount });
  el.app.classList.toggle("no-panel", !(page === "meetings" && id));
  el.panel.innerHTML = "";

  if (state.error && !MOCK) {
    el.main.innerHTML = `<div class="empty">Could not reach the helper program: ${state.error}.<br/>Start it with <code>node tools/action-eval/sidecar/cli.mjs</code> and reload.</div>`;
    return;
  }

  if (page === "meetings" && id) {
    const record = findRecord(id);
    if (!record) {
      el.main.innerHTML = `<div class="empty">That meeting is not in the library. <a href="#/meetings">Back to all meetings</a></div>`;
      return;
    }
    el.main.innerHTML = renderMeeting({
      record,
      teammateOnly: state.teammateOnly,
      tab: sub || "activity",
    });
    el.panel.innerHTML = renderMeetingPanel(record);
    followLive(record);
    return;
  }
  stopFollowing();
  if (page === "artifacts") el.main.innerHTML = renderArtifactsPage(state.records);
  else if (page === "teammates")
    el.main.innerHTML = renderTeammates(state.teammates, state.records);
  else if (page === "customize")
    el.main.innerHTML = renderCustomize(state.customize, {
      tab: id || "skills",
      scope: sub || "yours",
    });
  else if (page === "settings") el.main.innerHTML = renderSettings(state.settings);
  else {
    el.main.innerHTML = renderLibrary({ records: state.records, filters: state.filters });
    for (const day of el.main.querySelectorAll(".day")) {
      if (state.collapsedDays.has(day.dataset.day)) day.classList.add("collapsed");
    }
  }
  void extra;
}

// Live follow: the helper streams new events for a recording meeting. On each
// message we ask for the refreshed record and redraw. In mock mode we simulate
// a new caption line every few seconds so the live look can be checked.
let mockLiveTimer = null;
function followLive(record) {
  stopFollowing();
  if (record.status !== "recording") return;
  if (MOCK) {
    let n = 0;
    const speakers = ["Maya", "Priya", "Eli"];
    mockLiveTimer = setInterval(() => {
      n += 1;
      record.transcript.merged.push({
        atMs: Date.now(),
        speaker: speakers[n % speakers.length],
        text: `(mock) live caption line ${n} arriving while the meeting runs.`,
        source: "captions",
      });
      if (route().id === record.directoryName) render();
    }, 4000);
    return;
  }
  if (typeof EventSource !== "function") return;
  const source = new EventSource(
    `/api/meetings/${encodeURIComponent(record.directoryName)}/events`,
  );
  source.onmessage = async () => {
    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(record.directoryName)}`);
      if (!response.ok) return;
      const fresh = await response.json();
      const index = state.records.findIndex(
        (entry) => entry.directoryName === record.directoryName,
      );
      if (index >= 0) state.records[index] = normalizeRecord(fresh);
      if (route().id === record.directoryName) render();
    } catch {
      // Keep the current view; the next event tries again.
    }
  };
  source.onerror = () => {
    // The browser retries EventSource automatically.
  };
  state.live = source;
}

function stopFollowing() {
  if (state.live) {
    state.live.close();
    state.live = null;
  }
  if (mockLiveTimer) {
    clearInterval(mockLiveTimer);
    mockLiveTimer = null;
  }
}

// One click handler for the whole page: filters, toggles, and day headers.
el.main.addEventListener("click", (event) => {
  const chip = event.target.closest("[data-filter]");
  if (chip) {
    const key = chip.dataset.filter;
    if (key === "teammate")
      state.filters.teammate = state.filters.teammate ? null : state.teammates[0]?.alias || "John";
    else state.filters[key] = !state.filters[key];
    render();
    return;
  }
  const toggle = event.target.closest("[data-toggle]");
  if (toggle) {
    state.teammateOnly = !state.teammateOnly;
    render();
    return;
  }
  const head = event.target.closest(".day-head");
  if (head) {
    const day = head.parentElement.dataset.day;
    if (state.collapsedDays.has(day)) state.collapsedDays.delete(day);
    else state.collapsedDays.add(day);
    head.parentElement.classList.toggle("collapsed");
  }
});
el.main.addEventListener("input", (event) => {
  const search = event.target.closest("[data-search]");
  if (!search) return;
  state.filters.query = search.value.trim();
  const caret = search.selectionStart;
  render();
  const again = el.main.querySelector("[data-search]");
  if (again) {
    again.focus();
    again.setSelectionRange(caret, caret);
  }
});

window.addEventListener("hashchange", render);
await load();
render();
if (!MOCK) {
  // The library itself refreshes every 15 s so new meetings appear without a reload.
  setInterval(async () => {
    const { page, id } = route();
    if (page === "meetings" && !id) {
      await load();
      render();
    }
  }, 15_000);
}
