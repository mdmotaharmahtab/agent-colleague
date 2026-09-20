/* global document, window, location, fetch, FormData, EventSource, URLSearchParams, setInterval, clearInterval */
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

import { renderCustomizePage, renderSettingsPage, renderTeammatesPage } from "./portal.mjs";
import {
  renderArtifactsPage,
  renderLibrary,
  renderMeeting,
  renderMeetingPanel,
  renderSidebar,
  normalizeRecord,
} from "./views.mjs";

// What the portal pages show when the helper has not answered yet.
const EMPTY_PORTAL = {
  teammates: [],
  catalogue: [],
  customize: { skills: [], connectors: [], plugins: [] },
  settings: { providers: [], storage: {}, account: {} },
};

const params = new URLSearchParams(location.search);
const MOCK = params.get("mock") === "1";

const state = {
  records: [],
  teammates: [],
  portal: null, // teammates, tool catalogue, customize rows, settings (from /api/portal)
  portalError: null, // why the portal could not be refreshed, shown on portal pages only
  formErrors: [], // plain messages from the last teammate save attempt
  customizeQuery: "",
  filters: {},
  teammateOnly: false,
  collapsedDays: new Set(),
  live: null, // EventSource for the open live meeting
  liveDirectory: null, // which meeting that stream follows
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
    state.portal = mock.MOCK_PORTAL;
    state.teammates = mock.MOCK_PORTAL.teammates;
    return;
  }
  try {
    const response = await fetch("/api/meetings", { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`meetings API answered ${response.status}`);
    const payload = await response.json();
    state.records = (Array.isArray(payload.meetings) ? payload.meetings : []).map(normalizeRecord);
    state.error = null;
  } catch (error) {
    state.error = String(error?.message || error);
    return;
  }
  // A portal hiccup must not blank the meetings view (review R8): keep the last
  // portal we had and remember the problem for the portal pages only.
  try {
    await loadPortal();
    state.portalError = null;
  } catch (error) {
    state.portalError = String(error?.message || error);
  }
}

// The portal (teammates, tools, providers, storage) is small and cheap, so it
// is fetched whole and replaced whole after every change.
async function loadPortal() {
  if (MOCK) return;
  const response = await fetch("/api/portal", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`portal API answered ${response.status}`);
  state.portal = await response.json();
  state.teammates = Array.isArray(state.portal.teammates) ? state.portal.teammates : [];
}

// A JSON POST to the helper; answers { ok, errors } the same way for every call.
async function postJson(path, body) {
  if (MOCK) return { ok: false, errors: ["Mock mode: changes are not saved."] };
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body || {}),
    });
    const payload = await response.json().catch(() => ({}));
    return { ok: response.ok && payload.ok !== false, errors: payload.errors || [], payload };
  } catch (error) {
    return { ok: false, errors: [String(error?.message || error)] };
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

function portalNotice() {
  if (!state.portalError) return "";
  const text = String(state.portalError).replace(/[<>&"]/g, "");
  return `<div class="placeholder-note">Showing the last known teammates and settings: the helper did not answer just now (${text}). Reload to try again.</div>`;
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
  else if (page === "teammates") {
    // #/teammates, #/teammates/new/edit, #/teammates/<alias>/edit
    const portal = state.portal || EMPTY_PORTAL;
    el.main.innerHTML =
      portalNotice() +
      renderTeammatesPage({
        teammates: portal.teammates,
        catalogue: portal.catalogue,
        editing: sub === "edit" && id ? id : null,
        errors: state.formErrors,
        seats: Array.isArray(portal.seats) ? portal.seats : [],
        seatsAvailable: portal.seatsAvailable !== false,
      });
  } else if (page === "customize") {
    const portal = state.portal || EMPTY_PORTAL;
    el.main.innerHTML =
      portalNotice() +
      renderCustomizePage(portal.customize, {
        tab: id || "skills",
        scope: sub || "yours",
        query: state.customizeQuery,
      });
  } else if (page === "settings") {
    const portal = state.portal || EMPTY_PORTAL;
    el.main.innerHTML = portalNotice() + renderSettingsPage(portal.settings, state.records);
  } else {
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
  // Already following this meeting: keep the open stream. Reopening on every
  // redraw (each notice, each keystroke) tore it down and rebuilt it (review R11).
  if (
    record.status === "recording" &&
    state.liveDirectory === record.directoryName &&
    (state.live || mockLiveTimer)
  ) {
    return;
  }
  stopFollowing();
  if (record.status !== "recording") return;
  state.liveDirectory = record.directoryName;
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
  state.liveDirectory = null;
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

// Portal actions: save a teammate, remove a teammate, remove a meeting record.
el.main.addEventListener("submit", async (event) => {
  // UN-285: "Bring into meeting" asks the helper to open the teammate's own seat.
  const seatForm = event.target.closest("form[data-form='seat']");
  if (seatForm) {
    event.preventDefault();
    const alias = seatForm.dataset.alias;
    const meetingCode = new FormData(seatForm).get("meetingCode");
    const result = await postJson(`/api/teammates/${encodeURIComponent(alias)}/seat`, {
      action: "join",
      meetingCode: String(meetingCode || "").trim(),
    });
    state.formErrors = result.ok ? [] : result.errors;
    await loadPortal().catch(() => {});
    render();
    return;
  }
  const form = event.target.closest("form[data-form='teammate']");
  if (!form) return;
  event.preventDefault();
  const data = new FormData(form);
  const result = await postJson("/api/teammates", {
    previousAlias: form.dataset.previousAlias || undefined,
    alias: data.get("alias"),
    accountName: data.get("accountName"),
    role: data.get("role"),
    description: data.get("description"),
    color: data.get("color"),
    tools: data.getAll("tools"),
  });
  if (!result.ok) {
    state.formErrors = result.errors.length ? result.errors : ["Could not save."];
    render();
    return;
  }
  state.formErrors = [];
  await loadPortal().catch(() => {});
  location.hash = "#/teammates";
  render();
});
el.main.addEventListener("click", async (event) => {
  const action = event.target.closest("[data-action]");
  if (!action) return;
  if (action.dataset.action === "remove-teammate") {
    const alias = action.dataset.alias;
    if (!window.confirm(`Remove teammate ${alias}? Meeting records that mention them stay.`))
      return;
    const result = await postJson(`/api/teammates/${encodeURIComponent(alias)}/remove`, {});
    state.formErrors = result.ok ? [] : result.errors;
    await loadPortal().catch(() => {});
    render();
  } else if (action.dataset.action === "seat-leave" || action.dataset.action === "seat-refresh") {
    const alias = action.dataset.alias;
    const result = await postJson(`/api/teammates/${encodeURIComponent(alias)}/seat`, {
      action: action.dataset.action === "seat-leave" ? "leave" : "refresh",
    });
    state.formErrors = result.ok ? [] : result.errors;
    await loadPortal().catch(() => {});
    render();
  } else if (action.dataset.action === "remove-meeting") {
    const directory = action.dataset.directory;
    if (
      !window.confirm(
        "Remove this meeting from the library? Its files move to the trash folder; nothing is deleted.",
      )
    )
      return;
    const result = await postJson(`/api/meetings/${encodeURIComponent(directory)}/remove`, {});
    if (!result.ok) window.alert(result.errors.join("\n") || "Could not remove the meeting.");
    await load();
    render();
  }
});
el.main.addEventListener("input", (event) => {
  const search = event.target.closest("[data-role='customize-search']");
  if (!search) return;
  state.customizeQuery = search.value;
  const caret = search.selectionStart;
  render();
  const again = el.main.querySelector("[data-role='customize-search']");
  if (again) {
    again.focus();
    again.setSelectionRange(caret, caret);
  }
});

window.addEventListener("hashchange", () => {
  state.formErrors = [];
  render();
});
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
