// The words John posts in the meeting chat about his own work: "Saved: …"
// confirmations, failure notes, closing messages, and action acknowledgements.
// Also cleans the model's own replies before they are posted. Everything here
// is pure text composition from values the caller passes in.

import { isPlainObject } from "./protocol.mjs";

function formatSpokenNumber(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}

function spokenCellValue(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  const numeric = text.replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(numeric) ? formatSpokenNumber(Number(numeric)) : text.slice(0, 60);
}

/**
 * Describe what a write call recorded, in the words the meeting used. Works for
 * the spreadsheet row shape (`rows[0].cells`) and for a flat arguments object.
 */
export function describeWriteArguments(args) {
  const firstRow = isPlainObject(args) && Array.isArray(args.rows) ? args.rows[0] : null;
  if (isPlainObject(firstRow) && Array.isArray(firstRow.cells)) {
    return firstRow.cells
      .filter((cell) => isPlainObject(cell) && typeof cell.column === "string")
      .slice(0, 4)
      .map((cell) => `${cell.column.trim()}: ${spokenCellValue(cell.value)}`)
      .filter((part) => !part.endsWith(": "))
      .join(", ");
  }
  const source = isPlainObject(firstRow) ? firstRow : isPlainObject(args) ? args : {};
  const skip = new Set(["filename", "sheet_name", "sheet", "notes", "finalize", "key_column"]);
  const parts = [];
  for (const [key, value] of Object.entries(source)) {
    if (skip.has(key) || parts.length >= 4) continue;
    if (typeof value === "number" && Number.isFinite(value)) parts.push(formatSpokenNumber(value));
    else if (typeof value === "string" && value.trim()) parts.push(value.trim().slice(0, 60));
  }
  return parts.join(", ");
}

function spokenWorkbookName(args) {
  const filename = isPlainObject(args) ? args.filename : null;
  return typeof filename === "string" && filename.trim()
    ? filename.trim().replace(/\.xlsx$/i, "")
    : "the workbook";
}

function describeWriteRows(args) {
  const rows = isPlainObject(args) && Array.isArray(args.rows) ? args.rows : [];
  if (rows.length < 2) return null;
  const lines = rows.slice(0, 6).map((row) => {
    const cells = Array.isArray(row?.cells)
      ? row.cells.filter((cell) => isPlainObject(cell) && typeof cell.column === "string")
      : [];
    const [first, ...rest] = cells;
    const head = first ? spokenCellValue(first.value) : "line";
    const detail = rest
      .slice(0, 3)
      .map((cell) => spokenCellValue(cell.value))
      .filter(Boolean)
      .join(", ");
    return detail ? `${head} (${detail})` : head;
  });
  const more = rows.length > 6 ? ` and ${rows.length - 6} more` : "";
  return `${rows.length} lines: ${lines.join("; ")}${more}`;
}

export function safeLocalWriteConfirmation(
  args,
  { rowCount = null, updated = false, mergedFromKey = null, mergedIntoKey = null } = {},
) {
  if (isPlainObject(args) && Array.isArray(args.headers)) {
    const columns = args.headers
      .filter((header) => typeof header === "string" && header.trim())
      .map((header) => header.trim())
      .join(", ");
    return `Created ${spokenWorkbookName(args)}${columns ? ` with ${columns}` : ""}.`;
  }
  const summary = describeWriteRows(args) || describeWriteArguments(args);
  const rows =
    Number.isSafeInteger(rowCount) && rowCount > 0
      ? ` ${spokenWorkbookName(args)} now has ${rowCount} row${rowCount === 1 ? "" : "s"}.`
      : "";
  // When a shortened spoken name updated an existing row, say which row.
  const merged =
    updated && mergedIntoKey && mergedFromKey && mergedIntoKey !== mergedFromKey
      ? ` (matched "${mergedFromKey}" to the existing "${mergedIntoKey}" line)`
      : "";
  return `${updated ? "Updated" : "Saved"}: ${summary || "that line"}${merged}.${rows}`;
}

export function safeLocalWriteFailure(args, code) {
  const summary = describeWriteArguments(args);
  const reason = String(code || "save_failed")
    .replace(/_/g, " ")
    .trim();
  return `I couldn’t save ${summary || "that line"} (${reason}). Say it again and I’ll retry.`;
}

export function safeLocalWorkbookCompletion(value, { rowCount = null, corrections = 0 } = {}) {
  const rows =
    Number.isSafeInteger(rowCount) && rowCount > 0
      ? ` with ${rowCount} component${rowCount === 1 ? "" : "s"}`
      : "";
  const corrected =
    corrections > 0
      ? ` I applied the ${corrections === 1 ? "correction" : "corrections"} you gave and verified the saved file.`
      : " I verified the saved file.";
  return `I created the spending-model workbook${rows} here: ${value.path}.${corrected}`;
}

export function safeLocalSearchCompletion(outcome) {
  const matches = Array.isArray(outcome?.value?.matches) ? outcome.value.matches : [];
  if (!matches.length) return "I checked the project and didn’t find a matching location.";
  const first = matches[0];
  const suffix =
    matches.length === 1 ? "" : ` I found ${matches.length} verified matches in total.`;
  return `I found a matching project location at ${first.path}:${first.lineNumber}.${suffix}`;
}

function readableDate(value) {
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const [year, month, day] = value.split("-").map(Number);
  return `${months[month - 1]} ${day}, ${year}`;
}

export function acknowledgementForAction(action) {
  return `Yes, I’ll add “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function completionForAction(action) {
  return `I added “${action.title}” for ${action.owner}, due ${readableDate(action.due_date)}.`;
}

export function generalMeetingCompletion(name, args) {
  switch (name) {
    case "create_spreadsheet_workbook":
      return `I created ${args.filename} with the ${args.sheet_name} sheet and the agreed columns.`;
    case "create_jira_ticket":
      return `I created the ${args.priority}-priority ${args.project_key} ${args.issue_type}: ${args.summary}.`;
    case "upsert_action_item":
      return `I recorded ${args.owner}’s action, “${args.title},” for ${args.due_date}.`;
    case "create_meeting_summary":
      return `Here’s the recap: ${args.overview}`;
    case "create_document":
      return `I created ${args.filename}: ${args.title}.`;
    case "create_presentation":
      return `I created ${args.filename}: ${args.title}.`;
    case "search_project_files":
      return `I searched the authorized project material for “${args.query}.”`;
    default:
      return "I completed the requested meeting task.";
  }
}

export function naturalizeProviderText(value) {
  let text = String(value ?? "")
    .trim()
    .slice(0, 1200);
  text = text.replace(
    /^\s*(?:(?:\[(?:working|done|needs[ _-]?input|failed)\])|(?:working|done|needs[ _-]?input|failed)\s*[:-])\s*/i,
    "",
  );
  if (/^(?:working|done|needs[ _-]?input|failed)[.!]?$/i.test(text)) {
    return "I’m handling that and will share the specific result here.";
  }
  return text;
}

export function inferRequestedFields(text) {
  const fields = [];
  if (/\b(?:who|owner|assigned)\b/i.test(text)) fields.push("owner");
  if (/\b(?:when|due|date|deadline)\b/i.test(text)) fields.push("due_date");
  return fields;
}

export function isQuestion(text) {
  return (
    /\?\s*$/.test(text) ||
    /^(?:who|what|when|where|which|could you|can you|would you)\b/i.test(text)
  );
}
