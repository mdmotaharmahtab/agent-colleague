// Portal pages (UN-284): Teammates, Customize, Settings. Pure functions: data
// in, HTML out, so they can be tested without a browser. Every string that
// comes from a record or from the owner's input goes through `esc`.

import { esc } from "./views.mjs";

const COLORS = ["green", "blue", "amber", "violet", "rose", "teal"];

function initials(name) {
  return String(name || "?")
    .split(/\s+/)
    .map((part) => part[0] || "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function toolLabel(id) {
  return String(id).replace(/_/g, " ");
}

const SEAT_LABELS = {
  starting: "opening its window…",
  navigating: "opening the meeting…",
  asking: "asking to join",
  in_meeting: "in the meeting",
  leaving: "leaving…",
  stopped: "left",
  failed: "could not join",
};

/** The "bring into meeting" control for one teammate (UN-285 S1). */
export function renderSeatControl(teammate, seat, { available = true } = {}) {
  if (!available) return "";
  const alias = esc(teammate.alias);
  const busy =
    seat && ["starting", "navigating", "asking", "in_meeting", "leaving"].includes(seat.status);
  if (busy) {
    return `<div class="seat" data-seat="${alias}">
      <span class="badge${seat.status === "in_meeting" ? "" : " role"}">${esc(SEAT_LABELS[seat.status] || seat.status)}</span>
      <span class="hint">meeting <code>${esc(seat.meetingCode || "")}</code>${
        seat.session?.phase
          ? ` · session ${esc(String(seat.session.phase).replace(/_/g, " "))}`
          : ""
      }</span>
      <button class="btn ghost" data-action="seat-refresh" data-alias="${alias}">Check</button>
      <button class="btn ghost" data-action="seat-leave" data-alias="${alias}">Take out of meeting</button>
    </div>`;
  }
  const last =
    seat?.status === "failed"
      ? `<span class="hint">${esc(SEAT_LABELS.failed)}: ${esc(seat.lastError || "")}</span>`
      : seat?.status === "stopped"
        ? `<span class="hint">left meeting <code>${esc(seat.meetingCode || "")}</code></span>`
        : "";
  return `<form class="seat" data-form="seat" data-alias="${alias}">
      <input name="meetingCode" placeholder="abc-defg-hij" pattern="[a-z]{3}-[a-z]{4}-[a-z]{3}" title="The code from the Meet link" required />
      <button class="btn" type="submit">Bring into meeting</button>
      ${last}
    </form>`;
}

/** Teammates: the list, and an inline form when `editing` names one (or "new"). */
export function renderTeammatesPage({
  teammates = [],
  catalogue = [],
  editing = null,
  errors = [],
  seats = [],
  seatsAvailable = true,
} = {}) {
  const seatFor = (t) =>
    seats.find((s) => String(s.alias).toLowerCase() === String(t.alias).toLowerCase()) || null;
  const rows = teammates
    .map(
      (t) => `<div class="list-row teammate-row" data-alias="${esc(t.alias)}">
      <span class="glyph swatch-${esc(t.color || "green")}">${esc(initials(t.alias))}</span>
      <span>
        <div class="name">${esc(t.alias)} <span class="badge role">${esc(t.role)}</span>${
          t.builtIn ? ' <span class="badge">built in</span>' : ""
        }</div>
        <div class="desc">${esc(t.description || "No description yet.")}</div>
        <div class="desc">Allowed tools: ${
          t.tools?.length
            ? t.tools.map((id) => `<code>${esc(toolLabel(id))}</code>`).join(", ")
            : "none"
        }</div>
        ${renderSeatControl(t, seatFor(t), { available: seatsAvailable })}
      </span>
      <span class="use">${Number(t.meetings) || 0} meeting${t.meetings === 1 ? "" : "s"}</span>
      <span class="actions">
        <a class="btn" href="#/teammates/${encodeURIComponent(t.alias)}/edit">Edit</a>
        ${t.builtIn ? "" : `<button class="btn ghost" data-action="remove-teammate" data-alias="${esc(t.alias)}">Remove</button>`}
      </span>
    </div>`,
    )
    .join("");
  // Editing a name that no longer exists shows a notice, not a create form
  // that would quietly make a duplicate (review R12).
  const editingTeammate =
    editing && editing !== "new" ? teammates.find((t) => t.alias === editing) || null : null;
  const missing = editing && editing !== "new" && !editingTeammate;
  const form =
    editing === null || missing
      ? ""
      : renderTeammateForm({ teammate: editingTeammate, catalogue, errors });
  const notices = [
    ...(missing ? [`No teammate is called ${editing} any more.`] : []),
    ...(form ? [] : errors),
  ];
  return `
    <h1 class="page-title">Teammates</h1>
    <p class="page-sub">AI colleagues who can join your meetings. Each one has a name, a role, and the tools it may use. Choosing who joins a given meeting arrives with the next milestone.</p>
    ${notices.length ? `<div class="form-errors">${notices.map((e) => `<div>${esc(e)}</div>`).join("")}</div>` : ""}
    ${rows || '<div class="empty">No teammates yet.</div>'}
    <div class="toolbar" style="margin-top:16px">
      <a class="btn primary" href="#/teammates/new/edit">+ New teammate</a>
    </div>
    ${form}`;
}

export function renderTeammateForm({ teammate = null, catalogue = [], errors = [] } = {}) {
  const t = teammate || { alias: "", role: "", description: "", tools: [], color: "blue" };
  const isNew = !teammate;
  const picks = catalogue
    .map(
      (tool) => `<label class="tool-pick${tool.added ? "" : " inert"}">
        <input type="checkbox" name="tools" value="${esc(tool.id)}"${t.tools?.includes(tool.id) ? " checked" : ""} />
        <span><b>${esc(toolLabel(tool.id))}</b>${tool.added ? "" : ' <span class="badge role">not yet real</span>'}<br/><small>${esc(tool.description)}</small></span>
      </label>`,
    )
    .join("");
  const swatches = COLORS.map(
    (c) =>
      `<label class="swatch-pick"><input type="radio" name="color" value="${c}"${(t.color || "blue") === c ? " checked" : ""} /><span class="swatch swatch-${c}"></span></label>`,
  ).join("");
  return `
    <form class="form teammate-form" data-form="teammate" data-previous-alias="${esc(teammate?.alias || "")}">
      <h3>${isNew ? "New teammate" : `Edit ${esc(t.alias)}`}</h3>
      ${errors.length ? `<div class="form-errors">${errors.map((e) => `<div>${esc(e)}</div>`).join("")}</div>` : ""}
      <div class="field"><label for="tm-alias">Name</label><div><input id="tm-alias" name="alias" value="${esc(t.alias)}" maxlength="40" placeholder="Eric"${t.builtIn ? " readonly" : ""} required /><div class="hint">How this teammate appears in Meet chat and in the record.</div></div></div>
      <div class="field"><label for="tm-account">Name in Meet</label><div><input id="tm-account" name="accountName" value="${esc(t.accountName || "")}" maxlength="80" placeholder="same as the name above" /><div class="hint">Only if the Google account this teammate joins with shows a different name. The door-opener admits that name.</div></div></div>
      <div class="field"><label for="tm-role">Role</label><div><input id="tm-role" name="role" value="${esc(t.role)}" maxlength="60" placeholder="financial analyst" required /><div class="hint">One short phrase: what this teammate is for.</div></div></div>
      <div class="field"><label for="tm-description">Working style</label><div><textarea id="tm-description" name="description" rows="3" maxlength="400" placeholder="Keeps the numbers straight, questions assumptions, confirms every figure it writes.">${esc(t.description)}</textarea><div class="hint">Plain words. This shapes how the teammate behaves; it is not a script.</div></div></div>
      <div class="field"><label>Allowed tools</label><div class="tool-picks">${picks}</div></div>
      <div class="field"><label>Colour</label><div class="swatches">${swatches}</div></div>
      <div class="field"><label></label><div class="toolbar"><button class="btn primary" type="submit">${isNew ? "Create teammate" : "Save changes"}</button><a class="btn ghost" href="#/teammates">Cancel</a></div></div>
    </form>`;
}

/** Customize: Skills / Connectors / Plugins, Yours / Discover, with search. */
export function renderCustomizePage(
  customize = {},
  { tab = "skills", scope = "yours", query = "" } = {},
) {
  const all = Array.isArray(customize[tab]) ? customize[tab] : [];
  const needle = query.trim().toLowerCase();
  const rows = all
    .filter((row) => (scope === "yours" ? row.added : true))
    .filter(
      (row) =>
        !needle ||
        `${row.name} ${row.description || ""} ${row.by || ""}`.toLowerCase().includes(needle),
    );
  const tabLink = (id) =>
    `<a class="chip${tab === id ? " active" : ""}" href="#/customize/${id}/${scope}">${id[0].toUpperCase()}${id.slice(1)}</a>`;
  const scopeLink = (id) =>
    `<a class="chip${scope === id ? " active" : ""}" href="#/customize/${tab}/${id}">${id[0].toUpperCase()}${id.slice(1)}</a>`;
  const state = (row) => {
    if (tab === "connectors" && row.routes?.length && !row.configured) return "Key missing";
    if (row.added) return "Added";
    return "Not yet available";
  };
  const useLabel = (row) => {
    if (tab === "skills")
      return row.users ? `${row.users} meeting${row.users === 1 ? "" : "s"}` : "";
    if (tab === "plugins") return row.version ? `v${esc(row.version)}` : "";
    if (tab === "connectors")
      return row.routes?.length
        ? `${row.routes.length} route${row.routes.length === 1 ? "" : "s"}`
        : "";
    return "";
  };
  return `
    <h1 class="page-title">Customize</h1>
    <p class="page-sub">What your teammates can do. Skills are things a teammate knows how to do; connectors reach other services; plugins are how UsefulNote gets into your meetings.</p>
    <div class="toolbar">
      ${["skills", "connectors", "plugins"].map(tabLink).join("")}
      <span class="divider"></span>
      ${["yours", "discover"].map(scopeLink).join("")}
      <span class="grow"></span>
      <input class="search" data-role="customize-search" placeholder="Search…" value="${esc(query)}" />
    </div>
    ${
      rows.length
        ? rows
            .map(
              (row) => `<div class="list-row">
      <span class="glyph">${tab === "skills" ? "✦" : tab === "connectors" ? "⇄" : "▣"}</span>
      <span><div class="name">${esc(toolLabel(row.name))} <span class="by">by ${esc(row.by || "UsefulNote")}</span></div><div class="desc">${esc(row.description || "")}</div></span>
      <span class="use">${useLabel(row)}</span>
      <span><span class="badge${row.added ? "" : " role"}">${state(row)}</span></span>
    </div>`,
            )
            .join("")
        : '<div class="empty">Nothing matches.</div>'
    }
    <p class="page-sub" style="margin-top:14px">Adding a new skill or connector is the tool-ecosystem milestone; this page is where it will land.</p>`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Settings: providers (configured or not), storage, account, and per-meeting removal. */
export function renderSettingsPage(settings = {}, records = []) {
  const providers = Array.isArray(settings.providers) ? settings.providers : [];
  const storage = settings.storage || {};
  const account = settings.account || { label: "Local workspace on this machine" };
  const field = (label, value, hint = "") =>
    `<div class="field"><label>${esc(label)}</label><div><div class="value">${value}</div>${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div></div>`;
  const meetingRows = records
    .slice()
    .sort((a, b) => (b.meeting?.startedAtMs || 0) - (a.meeting?.startedAtMs || 0))
    .map(
      (r) => `<tr>
        <td><a href="#/meetings/${esc(r.directoryName)}">${esc(r.meeting?.code || "Meeting")}</a></td>
        <td>${esc(r.meeting?.date || "")}</td>
        <td>${esc(r.status || "")}</td>
        <td><button class="btn ghost" data-action="remove-meeting" data-directory="${esc(r.directoryName)}"${r.status === "recording" ? " disabled" : ""}>Remove</button></td>
      </tr>`,
    )
    .join("");
  return `
    <h1 class="page-title">Settings</h1>
    <p class="page-sub">Everything here is local to this machine. Keys are never shown; only whether one is in place.</p>
    <div class="form">
      <h3>Account</h3>
      ${field("Workspace", esc(account.label || "Local workspace"), "No account is needed for the local version. Sign-in arrives with the hosted product.")}
      <h3>Providers</h3>
      ${providers
        .map((p) =>
          field(
            p.name,
            `<span class="badge${p.configured ? "" : " role"}">${p.configured ? "configured" : "not configured"}</span>`,
            p.configured
              ? "A key file is present in the project's secrets folder."
              : "Put the key in the project's secrets folder to enable this provider.",
          ),
        )
        .join("")}
      <h3>Meeting records</h3>
      ${field("Stored at", `<code>${esc(storage.root || ".local/meetings/")}</code>`, "On this machine only. Never committed to Git.")}
      ${field("In use", `${storage.meetings ?? records.length} meeting${(storage.meetings ?? records.length) === 1 ? "" : "s"}, ${formatBytes(storage.bytes)}`, storage.trashed ? `${storage.trashed} removed meeting${storage.trashed === 1 ? "" : "s"} wait in ${storage.trashRoot || ".local/meetings-trash/"} until you empty that folder yourself.` : "Removed meetings move to a trash folder; nothing is deleted outright.")}
      ${field("Keep for", esc(storage.retention || "Forever"), "Remove a meeting below when you no longer need its record.")}
      ${field("Chat prefix", `<code>🤖 UsefulNote:</code>`, "How a teammate's messages are marked in Meet chat.")}
      <h3>Remove a meeting record</h3>
      ${
        meetingRows
          ? `<table class="table"><thead><tr><th>Meeting</th><th>Day</th><th>Status</th><th></th></tr></thead><tbody>${meetingRows}</tbody></table>`
          : '<div class="empty">No meeting records yet.</div>'
      }
    </div>`;
}
