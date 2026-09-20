// Pure view functions: data in, HTML string out. No DOM access, no fetch, so
// they run in Node tests. Every user-provided string passes through esc().

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function initials(name) {
  const parts = String(name || "?")
    .trim()
    .split(/\s+/)
    .slice(0, 2);
  return parts.map((part) => part[0]?.toUpperCase() || "").join("") || "?";
}

export function formatTime(ms, { withSeconds = false } = {}) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m} min${s ? ` ${s} s` : ""}` : `${s} s`;
}

export function formatDay(iso, today = new Date()) {
  const date = new Date(`${iso}T00:00:00`);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const diffDays = Math.round((startOfToday - date) / 86_400_000);
  const label = date.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  if (diffDays === 0) return `Today · ${label}`;
  if (diffDays === 1) return `Yesterday · ${label}`;
  return label;
}

export function offsetLabel(atMs, startedAtMs) {
  if (!Number.isFinite(atMs) || !Number.isFinite(startedAtMs)) return "";
  const total = Math.max(0, Math.round((atMs - startedAtMs) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function avatar(participant) {
  const teammate = participant.kind === "teammate";
  return `<span class="avatar${teammate ? " teammate" : ""}" title="${esc(participant.name)}${
    participant.role ? ` · ${esc(participant.role)}` : ""
  }">${esc(initials(participant.name))}</span>`;
}

/**
 * Fill in any collection a record may lack (a header-only record written at the
 * start of a meeting, or an older schema) so every view can rely on arrays.
 */
export function normalizeRecord(record) {
  const r = record && typeof record === "object" ? record : {};
  const transcript = r.transcript && typeof r.transcript === "object" ? r.transcript : {};
  return {
    ...r,
    status: r.status || "unknown",
    meeting: {
      code: null,
      date: null,
      startedAtMs: null,
      endedAtMs: null,
      durationMs: null,
      ...(r.meeting || {}),
    },
    teammate: r.teammate || { alias: null, role: null },
    participants: Array.isArray(r.participants) ? r.participants : [],
    transcript: {
      captions: Array.isArray(transcript.captions) ? transcript.captions : [],
      provider: Array.isArray(transcript.provider) ? transcript.provider : [],
      merged: Array.isArray(transcript.merged) ? transcript.merged : [],
      teammateSpeech: Array.isArray(transcript.teammateSpeech) ? transcript.teammateSpeech : [],
    },
    actions: Array.isArray(r.actions) ? r.actions : [],
    communications: Array.isArray(r.communications) ? r.communications : [],
    refusals: Array.isArray(r.refusals) ? r.refusals : [],
    artifacts: Array.isArray(r.artifacts) ? r.artifacts : [],
  };
}

/** One-line description of what the teammate did in a meeting. */
export function summarizeTeammateWork(record) {
  const writes = record.actions.filter((a) => a.mutationApplied).length;
  const searches = record.actions.filter(
    (a) => a.kind === "tool_call" && !a.mutationApplied,
  ).length;
  const chats = record.communications.filter((c) => c.status === "delivered").length;
  const refused = record.refusals.length;
  const files = record.artifacts.length;
  const parts = [];
  if (writes) parts.push(`${writes} save${writes === 1 ? "" : "s"}`);
  if (searches) parts.push(`${searches} lookup${searches === 1 ? "" : "s"}`);
  if (chats) parts.push(`${chats} chat line${chats === 1 ? "" : "s"}`);
  if (files) parts.push(`${files} file version${files === 1 ? "" : "s"}`);
  if (refused) parts.push(`${refused} held back`);
  if (!parts.length) return record.status === "recording" ? "Listening…" : "No actions taken.";
  return parts.join(" · ");
}

export function renderSidebar({ page, teammates = [], live = 0 }) {
  const item = (id, icon, label, extra = "") =>
    `<a class="nav-item${page === id ? " active" : ""}" href="#/${id}"><span class="icon">${icon}</span><span>${esc(
      label,
    )}</span>${extra}</a>`;
  return `
    <div class="brand"><span class="dot"></span>UsefulNote</div>
    ${item("meetings", "▤", "Meetings", live ? `<span class="live-pill">${live} live</span>` : "")}
    ${item("artifacts", "▣", "Artifacts")}
    ${item("teammates", "◉", "Teammates")}
    <div class="nav-section">Teammates</div>
    ${teammates
      .map(
        (t) =>
          `<a class="nav-teammate" href="#/teammates/${esc(t.alias)}">${avatar({ name: t.alias, kind: "teammate", role: t.role })}<span>${esc(
            t.alias,
          )}</span><span class="badge role">${esc(t.role)}</span></a>`,
      )
      .join("")}
    <div class="spacer"></div>
    ${item("customize", "✦", "Customize")}
    ${item("settings", "⚙", "Settings")}
    <div class="account">${avatar({ name: "You", kind: "human" })}<span>Local workspace</span></div>`;
}

export function groupByDay(records) {
  const groups = new Map();
  for (const record of [...records].sort((a, b) => b.meeting.startedAtMs - a.meeting.startedAtMs)) {
    const key = record.meeting.date;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.entries()].map(([date, items]) => ({ date, items }));
}

export function applyFilters(records, filters = {}) {
  return records.filter((record) => {
    if (filters.query) {
      const q = filters.query.toLowerCase();
      const hay = [
        record.meeting.code,
        ...record.participants.map((p) => p.name),
        ...record.transcript.merged.map((l) => l.text),
        ...record.communications.map((c) => c.text),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filters.withActions && !record.actions.some((a) => a.mutationApplied)) return false;
    if (filters.withFiles && !record.artifacts.length) return false;
    if (filters.live && record.status !== "recording") return false;
    if (filters.teammate && record.teammate?.alias !== filters.teammate) return false;
    return true;
  });
}

export function renderLibrary({ records, filters = {}, selected = null, today = new Date() }) {
  const filtered = applyFilters(records, filters);
  const chip = (key, label) =>
    `<button class="chip${filters[key] ? " active" : ""}" data-filter="${key}">${esc(label)}${
      filters[key] ? '<span class="x">×</span>' : ""
    }</button>`;
  const groups = groupByDay(filtered);
  const body = groups.length
    ? groups
        .map(
          (group) => `
      <section class="day" data-day="${esc(group.date)}">
        <div class="day-head"><span class="caret">▾</span><span>${esc(formatDay(group.date, today))}</span><span class="count">${
          group.items.length
        }</span></div>
        <div class="rows">
          ${group.items.map((record) => renderMeetingRow(record, selected)).join("")}
        </div>
      </section>`,
        )
        .join("")
    : `<div class="empty">No meetings match. Start John in a Google Meet and the meeting appears here as it happens.</div>`;
  return `
    <h1 class="page-title">Meetings</h1>
    <p class="page-sub">Every meeting a teammate attended, newest first. Open one to see what was said and what the teammate did.</p>
    <div class="toolbar">
      <input class="search" type="search" placeholder="Search meetings, people, words…" value="${esc(filters.query || "")}" data-search />
      ${chip("live", "Live now")}
      ${chip("withActions", "Has saves")}
      ${chip("withFiles", "Has files")}
      ${chip("teammate", filters.teammate ? `Teammate: ${filters.teammate}` : "Teammate")}
      <span class="grow"></span>
      <span class="chip">${filtered.length} of ${records.length}</span>
    </div>
    ${body}`;
}

export function renderMeetingRow(record, selected) {
  const m = record.meeting;
  const live = record.status === "recording";
  return `
    <a class="row${selected === record.directoryName ? " selected" : ""}" href="#/meetings/${esc(record.directoryName)}">
      <span class="time">${esc(formatTime(m.startedAtMs))}</span>
      <span class="title">
        <span class="name">${esc(m.code || "Meeting")}${live ? ' <span class="live-pill">live</span>' : ""}${
          record.status === "aborted" ? ' <span class="badge role">ended early</span>' : ""
        }</span>
        <span class="did">${esc(record.teammate?.alias || "Teammate")}: ${esc(summarizeTeammateWork(record))}</span>
      </span>
      <span class="people">${record.participants.map(avatar).join("")}</span>
      <span class="dur">${live ? "in progress" : esc(formatDuration(m.durationMs))}</span>
      <span class="counts">${record.actions.length} actions · ${record.artifacts.length} files</span>
    </a>`;
}

/** Interleave transcript lines and teammate items into one time-ordered stream. */
export function buildActivity(record) {
  const items = [];
  for (const line of record.transcript.merged) {
    items.push({
      kind: "speech",
      atMs: line.atMs,
      speaker: line.speaker,
      text: line.text,
      source: line.source,
    });
  }
  for (const said of record.transcript.teammateSpeech || []) {
    items.push({ kind: "said", atMs: said.atMs, text: said.text });
  }
  for (const action of record.actions) items.push({ kind: "tool", atMs: action.atMs, action });
  for (const chat of record.communications)
    items.push({ kind: "chat", atMs: chat.atMs ?? chat.requestedAtMs, chat });
  return items.sort((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity));
}

function toolSummary(action) {
  const args = action.arguments || {};
  if (action.name === "create_workbook")
    return `Created ${args.filename || "a workbook"}${args.sheet ? ` · sheet ${args.sheet}` : ""}`;
  if (action.name === "write_rows") {
    const rows = Array.isArray(args.rows) ? args.rows.length : 0;
    const first = args.rows?.[0]?.cells?.find(
      (c) => c.column === (args.key_column || "Component"),
    )?.value;
    return `Wrote ${rows} row${rows === 1 ? "" : "s"}${first ? ` (${first})` : ""} to ${args.filename || "the workbook"}`;
  }
  if (action.name === "search_project_files")
    return `Searched the project for "${args.query ?? ""}"`;
  if (action.name === "read_range")
    return `Read ${args.range || "a range"} from ${args.filename || "the workbook"}`;
  return action.name || "Tool call";
}

function kv(pairs) {
  return `<dl class="kv">${pairs
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join("")}</dl>`;
}

export function renderActivityItem(item, record) {
  const t = offsetLabel(item.atMs, record.meeting.startedAtMs);
  const alias = record.teammate?.alias || "Teammate";
  if (item.kind === "speech") {
    const who = item.speaker
      ? `<span class="who${item.speaker === alias ? " teammate" : ""}">${esc(item.speaker)}</span>`
      : `<span class="who unknown">someone</span>`;
    return `<div class="line speech${item.source === "provider" ? " provider" : ""}"><span class="t">${esc(t)}</span>${who}<span class="text">${esc(
      item.text,
    )}</span></div>`;
  }
  if (item.kind === "said") {
    return `<div class="line said"><span class="t">${esc(t)}</span><span class="who teammate">${esc(alias)} <span class="badge">said</span></span><span class="text">${esc(
      item.text,
    )}</span></div>`;
  }
  if (item.kind === "chat") {
    const c = item.chat;
    const ok = c.status === "delivered";
    return `<details class="card chat${ok ? "" : " refused"}">
      <summary><span class="caret">▸</span><span class="kind">chat · ${esc(c.kind)}</span><span class="summary-text">${esc(
        c.text,
      )}</span><span class="status ${ok ? "ok" : "bad"}">${ok ? "posted" : esc(c.status)}</span></summary>
      <div class="body">${ok ? `${esc(alias)} posted this in the Meet chat at ${esc(formatTime(c.atMs, { withSeconds: true }))}.` : `Held back: <code>${esc(c.reason || c.status)}</code>. The message never reached the chat.`}${kv(
        [
          ["intent", c.intent],
          ["related call", c.relatedCallId],
        ],
      )}</div>
    </details>`;
  }
  if (item.kind === "tool") {
    const a = item.action;
    return `<details class="card tool${a.ok ? "" : " refused"}">
      <summary><span class="caret">▸</span><span class="kind">${a.mutationApplied ? "saved" : "looked up"}</span><span class="summary-text">${esc(
        toolSummary(a),
      )}</span><span class="status ${a.ok ? "ok" : "bad"}">${a.ok ? (a.value?.revision ? `v${a.value.revision}` : "verified") : esc(a.resultCode || "failed")}</span></summary>
      <div class="body">
        <div>Tool <code>${esc(a.name)}</code> at ${esc(formatTime(a.atMs, { withSeconds: true }))}${
          Number.isFinite(a.completedAtMs) && Number.isFinite(a.atMs)
            ? `, finished in ${Math.max(0, a.completedAtMs - a.atMs)} ms`
            : ""
        }.</div>
        <pre>${esc(JSON.stringify(a.arguments ?? {}, null, 2))}</pre>
        ${
          a.value
            ? kv([
                ["file", a.value.path],
                ["version", a.value.revision],
                ["rows", a.value.rowCount],
                [
                  "merged",
                  a.value.mergedFromKey
                    ? `${a.value.mergedFromKey} → ${a.value.mergedIntoKey}`
                    : null,
                ],
                ["sha256", a.value.sha256],
                [
                  "matches",
                  Array.isArray(a.value.matches)
                    ? a.value.matches
                        .map((m) => `${m.path}:${m.line ?? m.lineNumber ?? ""}`)
                        .join(", ")
                    : null,
                ],
              ])
            : ""
        }
      </div>
    </details>`;
  }
  return "";
}

export function renderMeeting({ record, teammateOnly = false, tab = "activity" }) {
  const m = record.meeting;
  const live = record.status === "recording";
  const activity = buildActivity(record);
  const stream = activity.map((item) => renderActivityItem(item, record)).join("");
  const tabs = [
    ["activity", "Activity"],
    ["transcript", "Transcript"],
    ["artifacts", `Artifacts (${record.artifacts.length})`],
  ]
    .map(
      ([id, label]) =>
        `<a class="tab${tab === id ? " active" : ""}" href="#/meetings/${esc(record.directoryName)}/${id}">${esc(label)}</a>`,
    )
    .join("");
  let body = "";
  if (tab === "artifacts") body = renderArtifactList(record);
  else if (tab === "transcript")
    body = `<div class="stream">${record.transcript.merged
      .map((line) =>
        renderActivityItem(
          {
            kind: "speech",
            atMs: line.atMs,
            speaker: line.speaker,
            text: line.text,
            source: line.source,
          },
          record,
        ),
      )
      .join("")}</div>`;
  else
    body = `
      <div class="toolbar">
        <button class="chip${teammateOnly ? " active" : ""}" data-toggle="teammateOnly">Only ${esc(record.teammate?.alias || "teammate")}'s work${
          teammateOnly ? '<span class="x">×</span>' : ""
        }</button>
        <span class="grow"></span>
        <span class="chip">${record.actions.length} actions · ${record.communications.filter((c) => c.status === "delivered").length} chat lines · ${
          record.refusals.length
        } held back</span>
      </div>
      <div class="stream${teammateOnly ? " teammate-only" : ""}" id="stream">${stream || '<div class="empty">Nothing yet.</div>'}</div>`;
  return `
    <div class="meeting-head">
      <div>
        <h1 class="page-title">${esc(m.code || "Meeting")}${live ? ' <span class="live-pill">live</span>' : ""}</h1>
        <div class="meta"><span>${esc(formatDay(m.date))}</span><span>${esc(formatTime(m.startedAtMs))}${
          m.endedAtMs ? ` – ${esc(formatTime(m.endedAtMs))}` : ""
        }</span><span>${live ? "in progress" : esc(formatDuration(m.durationMs))}</span><span>${esc(record.status)}</span></div>
        <div class="people-line">${record.participants.map((p) => `${avatar(p)}<span>${esc(p.name)}</span>${p.kind === "teammate" ? `<span class="badge">${esc(p.role || "teammate")}</span>` : ""}`).join("")}</div>
      </div>
      <div><a class="btn ghost" href="#/meetings">← All meetings</a></div>
    </div>
    <div class="tabs">${tabs}</div>
    ${body}`;
}

export function renderArtifactList(record) {
  if (!record.artifacts.length) return `<div class="empty">This meeting produced no files.</div>`;
  const byStem = new Map();
  for (const artifact of record.artifacts) {
    const stem = artifact.path.replace(/\.revision-\d+\.xlsx$/, "");
    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(artifact);
  }
  return [...byStem.entries()]
    .map(([stem, versions]) => {
      const latest = versions[versions.length - 1];
      return `<div class="artifact">
        <div class="name">${esc(stem.split("/").pop())}</div>
        <div class="path">${esc(latest.path)}</div>
        <div class="versions">${versions
          .map(
            (v) =>
              `<span class="version${v === latest ? " latest" : ""}" title="${esc(v.sha256 || "")}">v${v.revision} · ${v.rowCount ?? "?"} rows</span>`,
          )
          .join("")}</div>
      </div>`;
    })
    .join("");
}

export function renderMeetingPanel(record) {
  return `
    <h3>Files</h3>
    ${renderArtifactList(record)}
    <h3 style="margin-top:18px">Counts</h3>
    <div class="stat"><span>Transcript lines</span><b>${record.transcript.merged.length}</b></div>
    <div class="stat"><span>Actions</span><b>${record.actions.length}</b></div>
    <div class="stat"><span>Chat lines posted</span><b>${record.communications.filter((c) => c.status === "delivered").length}</b></div>
    <div class="stat"><span>Held back</span><b>${record.refusals.length}</b></div>
    <div class="stat"><span>Outcome</span><b>${esc(record.outcome?.reason || record.status)}</b></div>`;
}

export function renderArtifactsPage(records) {
  const all = records.flatMap((record) =>
    record.artifacts.map((artifact) => ({ ...artifact, record })),
  );
  return `
    <h1 class="page-title">Artifacts</h1>
    <p class="page-sub">Every file a teammate produced, newest first. Each save is a new version; nothing is overwritten.</p>
    ${
      all.length
        ? all
            .sort(
              (a, b) =>
                (b.atMs ?? b.record.meeting.startedAtMs) - (a.atMs ?? a.record.meeting.startedAtMs),
            )
            .map(
              (a) => `<div class="artifact">
        <div class="name">${esc(a.path.split("/").pop())} <span class="badge role">v${a.revision}</span></div>
        <div class="path">${esc(a.path)}</div>
        <div class="meta"><a href="#/meetings/${esc(a.record.directoryName)}">${esc(a.record.meeting.code)}</a><span>${esc(formatDay(a.record.meeting.date))}</span><span>${a.rowCount ?? "?"} rows</span></div>
      </div>`,
            )
            .join("")
        : '<div class="empty">No files yet.</div>'
    }`;
}

export function renderTeammates(teammates, records) {
  return `
    <h1 class="page-title">Teammates</h1>
    <p class="page-sub">AI colleagues who can join your meetings. Creating a specialist and choosing who joins each meeting arrives in the next milestone.</p>
    <div class="placeholder-note">Mock: the list is real shape, placeholder content. Only John exists today.</div>
    ${teammates
      .map(
        (t) => `<div class="list-row">
      <span class="glyph">${esc(initials(t.alias))}</span>
      <span><div class="name">${esc(t.alias)} <span class="badge role">${esc(t.role)}</span>${t.placeholder ? ' <span class="badge role">placeholder</span>' : ""}</div><div class="desc">${esc(
        t.description,
      )} · tools: ${esc(t.tools.join(", "))}</div></span>
      <span class="use">${records.filter((r) => r.teammate?.alias === t.alias).length || t.meetings} meetings</span>
      <span><button class="btn" disabled>Edit</button></span>
    </div>`,
      )
      .join("")}
    <div style="margin-top:16px"><button class="btn primary" disabled>+ New teammate</button></div>`;
}

export function renderCustomize(data, { tab = "skills", scope = "yours" } = {}) {
  const rows = (data[tab] || []).filter((row) => (scope === "yours" ? row.added : true));
  return `
    <h1 class="page-title">Customize</h1>
    <p class="page-sub">What your teammates can do. Skills are ways of working; connectors reach other tools; plugins bundle both.</p>
    <div class="placeholder-note">Mock: rows are placeholders. The tool ecosystem milestone fills this page with real adapters.</div>
    <div class="toolbar">
      ${["skills", "connectors", "plugins"].map((id) => `<a class="chip${tab === id ? " active" : ""}" href="#/customize/${id}/${scope}">${id[0].toUpperCase()}${id.slice(1)}</a>`).join("")}
      <span style="width:1px;height:20px;background:var(--line)"></span>
      ${["yours", "discover"].map((id) => `<a class="chip${scope === id ? " active" : ""}" href="#/customize/${tab}/${id}">${id[0].toUpperCase()}${id.slice(1)}</a>`).join("")}
      <span class="grow"></span>
      <input class="search" placeholder="Search…" />
    </div>
    ${
      rows.length
        ? rows
            .map(
              (row) => `<div class="list-row">
      <span class="glyph">✦</span>
      <span><div class="name">${esc(row.name)} <span class="by">by ${esc(row.by)}</span></div><div class="desc">${esc(row.desc)}</div></span>
      <span class="use">${row.users ? `${row.users} meetings` : ""}</span>
      <span><button class="btn${row.added ? "" : " primary"}" disabled>${row.added ? "Added" : "Add"}</button></span>
    </div>`,
            )
            .join("")
        : '<div class="empty">Nothing here yet.</div>'
    }`;
}

export function renderSettings({ providers = [], storage = {} } = {}) {
  const field = (label, value, hint = "") =>
    `<div class="field"><label>${esc(label)}</label><div><div class="value">${value}</div>${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div></div>`;
  return `
    <h1 class="page-title">Settings</h1>
    <p class="page-sub">Local to this machine. Keys are never shown here; only whether one is configured.</p>
    <div class="placeholder-note">Mock: values are placeholders; nothing is editable yet.</div>
    <div class="form">
      <h3 style="margin:18px 0 6px;font-weight:600">Providers</h3>
      ${providers.map((p) => field(p.name, `<span class="badge${p.configured ? "" : " role"}">${p.configured ? "configured" : "not configured"}</span> <span class="hint">${esc(p.model || "")}</span>`)).join("")}
      <h3 style="margin:18px 0 6px;font-weight:600">Meeting records</h3>
      ${field("Stored at", `<code>${esc(storage.root || ".local/meetings/")}</code>`, "On this machine only. Never committed.")}
      ${field("Keep for", `${esc(storage.retention || "Forever")}`, "Delete individual meetings from their page.")}
      ${field("Chat prefix", `<code>🤖 UsefulNote:</code>`, "How a teammate's messages are marked in Meet chat.")}
      <div class="field"><label>Danger zone</label><div><button class="btn" disabled>Delete all meeting records…</button></div></div>
    </div>`;
}
