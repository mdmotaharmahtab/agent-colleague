/* global process */
// Local portal data for the dashboard (UN-284): the teammates the owner has
// defined, what tools exist, which providers are configured, and how much
// meeting storage is in use. Everything lives under `.local/` on this machine.
//
// Rules this module keeps: a credential is never read, only its presence is
// checked (file exists and is not empty); nothing is ever deleted, a removed
// meeting record is moved to a trash folder the owner can empty by hand.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

import {
  DEFAULT_MEETING_RECORD_ROOT,
  isSafeDirectoryName,
} from "../action-eval/sidecar/meeting-record.mjs";

export const DEFAULT_PORTAL_ROOT = ".local/dashboard";
export const DEFAULT_TRASH_ROOT = ".local/meetings-trash";
export const TEAMMATES_FILE = "teammates.json";
export const TEAMMATES_SCHEMA_VERSION = 1;

// Any language's letters are fine in a name (R18); "new" is a page address.
const ALIAS_RE = /^\p{L}[\p{L}\p{N} .'-]{0,39}$/u;
const RESERVED_ALIASES = new Set(["new", "edit"]);
const COLORS = Object.freeze(["green", "blue", "amber", "violet", "rose", "teal"]);
const MAX_DESCRIPTION = 400;
const MAX_ROLE = 60;

/**
 * What a teammate can be allowed to do. `added` marks the tools John really
 * has today (the safe-local set proven in real meetings); the rest are inert
 * catalogue entries the tool-ecosystem milestone (UN-280) will make real.
 */
export const TOOL_CATALOGUE = Object.freeze([
  tool("create_workbook", "Create an Excel workbook in the project's outputs folder.", true),
  tool("write_rows", "Append rows to a sheet and confirm what was saved.", true),
  tool("read_range", "Read a range back from a workbook to check it.", true),
  tool("list_workbooks", "List the workbooks a meeting has produced.", true),
  tool(
    "search_project_files",
    "Find files and lines in the approved project folder, read-only.",
    true,
  ),
  tool("create_meeting_summary", "Draft a grounded recap: decisions, actions, open items.", false),
  tool("upsert_action_item", "Keep one action item with an owner and a due date.", false),
  tool("create_jira_ticket", "Draft a ticket for the tracker (not yet connected).", false),
]);

function tool(id, description, added) {
  return Object.freeze({ id, name: id.replace(/_/g, " "), description, by: "UsefulNote", added });
}

/** Providers the helper program can talk to, and where each key is expected (presence only). */
export const PROVIDER_CONNECTORS = Object.freeze([
  Object.freeze({
    id: "openai",
    name: "OpenAI",
    description: "Live speech in and out, John's reasoning, and the safe-local tools route.",
    credentialPath: "secrets/openai_api_key/api_key.txt",
    routes: ["openai-live-delegated", "openai-realtime-direct", "openai-live-transcribe-cascade"],
  }),
  Object.freeze({
    id: "assemblyai",
    name: "AssemblyAI",
    description: "Alternative transcription route (uses OpenAI for reasoning).",
    credentialPath: "secrets/assembly_ai_api_key/api_key.txt",
    routes: ["assemblyai-cascade"],
  }),
  Object.freeze({
    id: "gemini",
    name: "Google Gemini",
    description: "Alternative live route.",
    credentialPath: "secrets/gemini_api_key/api_key.txt",
    routes: ["gemini-live-direct"],
  }),
]);

export const DEFAULT_TEAMMATES = Object.freeze([
  Object.freeze({
    id: "tm-john",
    alias: "John",
    role: "coder",
    description:
      "Listens for concrete work, keeps the spreadsheet and files honest, confirms each save in chat.",
    tools: [
      "create_workbook",
      "write_rows",
      "read_range",
      "list_workbooks",
      "search_project_files",
    ],
    color: "green",
    builtIn: true,
    createdAt: "2026-09-14T00:00:00.000Z",
  }),
]);

/** True when the credential file exists and is not empty. The content is never read. */
export function credentialConfigured(projectRoot, relativePath) {
  try {
    const root = resolve(projectRoot);
    const absolute = resolve(root, relativePath);
    // Stay inside the project: refuse anything that resolves above the root (R22).
    if (absolute !== root && !absolute.startsWith(root + sep)) return false;
    return statSync(absolute).size > 0;
  } catch {
    return false;
  }
}

/** Validate owner input for a teammate. Returns { ok, value } or { ok: false, errors }. */
export function validateTeammate(input, { existingAliases = [] } = {}) {
  const errors = [];
  const source = input && typeof input === "object" ? input : {};
  const alias = String(source.alias ?? "").trim();
  // The name the teammate's Google account shows in Meet, when it differs
  // from the alias (UN-285: John joins from a UsefulNote-owned account).
  const accountName = String(source.accountName ?? "").trim();
  const role = String(source.role ?? "").trim();
  const description = String(source.description ?? "").trim();
  const color = String(source.color ?? "green").trim();
  const tools = Array.isArray(source.tools) ? source.tools.map((t) => String(t).trim()) : [];
  if (!ALIAS_RE.test(alias))
    errors.push(
      "alias: 1–40 characters (letters in any language, digits, spaces, dots, or hyphens), starting with a letter.",
    );
  else if (RESERVED_ALIASES.has(alias.toLowerCase()))
    errors.push(`alias: "${alias}" is reserved by the dashboard; pick another name.`);
  if (!role || role.length > MAX_ROLE)
    errors.push(`role: required, at most ${MAX_ROLE} characters.`);
  if (accountName.length > 80) errors.push("accountName: at most 80 characters.");
  if (description.length > MAX_DESCRIPTION)
    errors.push(`description: at most ${MAX_DESCRIPTION} characters.`);
  if (!COLORS.includes(color)) errors.push(`color: one of ${COLORS.join(", ")}.`);
  const known = new Set(TOOL_CATALOGUE.map((t) => t.id));
  const unknown = tools.filter((t) => !known.has(t));
  if (unknown.length) errors.push(`tools: unknown ${unknown.join(", ")}.`);
  if (
    source.previousAlias !== alias &&
    existingAliases.some((a) => a.toLowerCase() === alias.toLowerCase())
  ) {
    errors.push("alias: another teammate already uses this name.");
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { alias, role, description, tools: [...new Set(tools)], color, accountName },
  };
}

function teammatesPath({ projectRoot = process.cwd(), root = DEFAULT_PORTAL_ROOT } = {}) {
  return resolve(projectRoot, root, TEAMMATES_FILE);
}

/** The owner's teammates: built-in John plus whatever was saved. Never throws. */
export function readTeammates(options = {}) {
  let saved = [];
  try {
    const value = JSON.parse(readFileSync(teammatesPath(options), "utf8"));
    if (value?.schemaVersion === TEAMMATES_SCHEMA_VERSION && Array.isArray(value.teammates)) {
      saved = value.teammates.filter((t) => t && typeof t.alias === "string").map(normalizeSaved);
    }
  } catch {
    saved = [];
  }
  const byAlias = new Map(DEFAULT_TEAMMATES.map((t) => [t.alias.toLowerCase(), { ...t }]));
  for (const entry of saved) {
    const key = entry.alias.toLowerCase();
    const base = byAlias.get(key);
    // A saved John overrides the built-in text but stays built in.
    byAlias.set(key, base ? { ...base, ...entry, builtIn: true } : { ...entry, builtIn: false });
  }
  return [...byAlias.values()];
}

// A hand-edited file must not be able to break the page: every field the
// renderers touch gets a safe shape (review UN-284 R5).
function normalizeSaved(entry) {
  const known = new Set(TOOL_CATALOGUE.map((t) => t.id));
  return {
    ...entry,
    id: typeof entry.id === "string" && entry.id ? entry.id : `tm-${entry.alias.toLowerCase()}`,
    role: typeof entry.role === "string" ? entry.role : "",
    accountName: typeof entry.accountName === "string" ? entry.accountName : "",
    description: typeof entry.description === "string" ? entry.description : "",
    color: COLORS.includes(entry.color) ? entry.color : "blue",
    tools: Array.isArray(entry.tools)
      ? entry.tools.filter((t) => typeof t === "string" && known.has(t))
      : [],
  };
}

export function writeTeammates(teammates, options = {}) {
  const path = teammatesPath(options);
  mkdirSync(join(path, ".."), { recursive: true });
  const payload = {
    schemaVersion: TEAMMATES_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    teammates: teammates.map(({ builtIn, ...rest }) => ({
      ...rest,
      ...(builtIn ? { builtIn } : {}),
    })),
  };
  // A unique temporary name so two helper processes cannot interleave (R19).
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`);
  renameSync(temporary, path);
  return payload;
}

function newTeammateId() {
  return `tm-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Create or update a teammate. `previousAlias` names the one being edited. */
export function upsertTeammate(input, options = {}) {
  const current = readTeammates(options);
  const previousAlias =
    typeof input?.previousAlias === "string" && input.previousAlias.trim()
      ? input.previousAlias.trim()
      : null;
  // Editing names the teammate through previousAlias; creating names nobody.
  // A create whose name is already taken is an error, never a silent overwrite (R2).
  const existing = previousAlias
    ? current.find((t) => t.alias.toLowerCase() === previousAlias.toLowerCase()) || null
    : null;
  if (previousAlias && !existing)
    return { ok: false, errors: ["alias: no such teammate to edit."] };
  const others = current.filter((t) => t !== existing);
  const checked = validateTeammate(
    { ...input, previousAlias: existing ? existing.alias : null },
    { existingAliases: others.map((t) => t.alias) },
  );
  if (!checked.ok) return checked;
  if (existing?.builtIn && existing.alias.toLowerCase() !== checked.value.alias.toLowerCase()) {
    return { ok: false, errors: ["alias: the built-in teammate cannot be renamed."] };
  }
  const now = new Date().toISOString();
  const next = {
    ...(existing || {}),
    ...checked.value,
    // A stable id survives renames; the built-in teammate keeps its spelling (R7).
    id: existing?.id || newTeammateId(),
    alias: existing?.builtIn ? existing.alias : checked.value.alias,
    builtIn: existing?.builtIn === true,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  const list = existing ? current.map((t) => (t === existing ? next : t)) : [...current, next];
  writeTeammates(list, options);
  return { ok: true, value: next, teammates: readTeammates(options) };
}

export function removeTeammate(alias, options = {}) {
  const current = readTeammates(options);
  const target = current.find((t) => t.alias.toLowerCase() === String(alias ?? "").toLowerCase());
  if (!target) return { ok: false, errors: ["alias: no such teammate."] };
  if (target.builtIn)
    return { ok: false, errors: ["alias: the built-in teammate cannot be removed."] };
  // Nothing is deleted: the removed teammate is appended to a keep file (R4).
  const keep = `${teammatesPath(options)}.removed.jsonl`;
  appendFileSync(
    keep,
    `${JSON.stringify({ removedAt: new Date().toISOString(), teammate: target })}\n`,
  );
  writeTeammates(
    current.filter((t) => t !== target),
    options,
  );
  return { ok: true, teammates: readTeammates(options), keptIn: keep };
}

function directorySize(path) {
  let bytes = 0;
  let files = 0;
  try {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        const nested = directorySize(child);
        bytes += nested.bytes;
        files += nested.files;
      } else if (entry.isFile()) {
        bytes += statSync(child).size;
        files += 1;
      }
    }
  } catch {
    // Unreadable folders count as empty.
  }
  return { bytes, files };
}

/** How much meeting storage is in use, and how many records sit in the trash. */
export function storageSummary({
  projectRoot = process.cwd(),
  meetingsRoot = DEFAULT_MEETING_RECORD_ROOT,
  trashRoot = DEFAULT_TRASH_ROOT,
} = {}) {
  const meetings = resolve(projectRoot, meetingsRoot);
  const trash = resolve(projectRoot, trashRoot);
  const count = (path) => {
    try {
      return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
    } catch {
      return 0;
    }
  };
  return {
    root: meetingsRoot,
    trashRoot,
    meetings: count(meetings),
    trashed: count(trash),
    bytes: directorySize(meetings).bytes,
    retention: "Forever (until you remove a meeting)",
  };
}

/** Move one meeting record to the trash folder. Nothing is deleted. */
export function trashMeetingRecord({
  projectRoot = process.cwd(),
  meetingsRoot = DEFAULT_MEETING_RECORD_ROOT,
  trashRoot = DEFAULT_TRASH_ROOT,
  directoryName,
} = {}) {
  if (!isSafeDirectoryName(directoryName)) return { ok: false, errors: ["meeting: invalid name."] };
  const source = resolve(projectRoot, meetingsRoot, directoryName);
  if (!existsSync(source)) return { ok: false, errors: ["meeting: not found."] };
  const trash = resolve(projectRoot, trashRoot);
  mkdirSync(trash, { recursive: true });
  let target = join(trash, directoryName);
  for (let n = 1; existsSync(target); n++) target = join(trash, `${directoryName}-${n}`);
  try {
    renameSync(source, target);
  } catch (error) {
    return { ok: false, errors: [`meeting: could not move (${String(error?.code || error)}).`] };
  }
  return { ok: true, movedTo: join(trashRoot, target.slice(trash.length + 1)) };
}

/** Everything the portal pages show, computed fresh per request. */
export function portalSnapshot({
  projectRoot = process.cwd(),
  meetingsRoot = DEFAULT_MEETING_RECORD_ROOT,
  portalRoot = DEFAULT_PORTAL_ROOT,
  records = [],
  extensionVersion = null,
} = {}) {
  const teammates = readTeammates({ projectRoot, root: portalRoot }).map((t) => ({
    ...t,
    meetings: records.filter((r) => r.teammate?.alias === t.alias).length,
  }));
  const usedTools = new Set(
    records.flatMap((r) => (r.actions || []).map((a) => a.name).filter(Boolean)),
  );
  const connectors = PROVIDER_CONNECTORS.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    by: p.name,
    configured: credentialConfigured(projectRoot, p.credentialPath),
    routes: p.routes,
    added: credentialConfigured(projectRoot, p.credentialPath),
  }));
  return {
    teammates,
    catalogue: TOOL_CATALOGUE,
    customize: {
      skills: TOOL_CATALOGUE.map((t) => ({
        ...t,
        users: records.filter((r) => (r.actions || []).some((a) => a.name === t.id)).length,
        used: usedTools.has(t.id),
      })),
      connectors: [
        {
          id: "google-meet",
          name: "Google Meet",
          by: "Google",
          description: "The meeting itself: captions in, chat out, through the browser plugin.",
          configured: true,
          added: true,
          routes: [],
        },
        ...connectors,
      ],
      plugins: [
        {
          id: "usefulnote-chrome",
          name: "UsefulNote for Chrome",
          by: "UsefulNote",
          description: "Joins the meeting in your own browser, listens, and posts as John.",
          version: extensionVersion,
          added: true,
        },
      ],
    },
    settings: {
      providers: connectors.map((c) => ({ id: c.id, name: c.name, configured: c.configured })),
      storage: storageSummary({ projectRoot, meetingsRoot }),
      account: { mode: "local", label: "Local workspace on this machine", signedIn: false },
    },
  };
}
