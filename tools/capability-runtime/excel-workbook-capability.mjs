import { createHash } from "node:crypto";
import { basename, posix } from "node:path";

import {
  MAX_WORKBOOK_COLUMNS,
  MAX_WORKBOOK_ROWS,
  buildWorkbookRevision,
  verifyWorkbookRevision,
} from "./build-workbook.mjs";
import {
  normalizeWorkbookKey,
  resolveExistingComponentKey,
} from "./spending-workbook-capability.mjs";

/**
 * A small general spreadsheet toolset, the way an Excel plugin would expose it:
 * create or open a workbook, write or update rows, read a range back, list what
 * exists. Nothing here knows about spending models.
 *
 * The application keeps the safety layer underneath: files are only written
 * below the approved output root, every save is reopened and compared with the
 * exact in-memory source, revisions are immutable, and state is committed only
 * after that verification succeeds.
 */

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,113}\.xlsx$/i;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const GROUPED_NUMBER_RE = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
const MAX_ROWS_PER_CALL = 20;
const MAX_HEADER_LENGTH = 40;
const MAX_CELL_LENGTH = 300;
const MAX_READ_CELLS = 200;

export const EXCEL_WORKBOOK_TOOL_IDS = Object.freeze({
  createWorkbook: "create_workbook",
  writeRows: "write_rows",
  readRange: "read_range",
  listWorkbooks: "list_workbooks",
});

/** Tool names that persist a file and return a verified receipt. */
export const EXCEL_WORKBOOK_WRITE_TOOL_IDS = Object.freeze([
  EXCEL_WORKBOOK_TOOL_IDS.createWorkbook,
  EXCEL_WORKBOOK_TOOL_IDS.writeRows,
]);

export const EXCEL_WORKBOOK_TOOL_NAMES = Object.freeze(Object.values(EXCEL_WORKBOOK_TOOL_IDS));

const FILENAME_SCHEMA = Object.freeze({ type: "string", minLength: 6, maxLength: 120 });
const SHEET_SCHEMA = Object.freeze({ type: "string", minLength: 1, maxLength: 31 });

const CREATE_WORKBOOK_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({
    filename: FILENAME_SCHEMA,
    sheet: SHEET_SCHEMA,
    headers: Object.freeze({
      type: "array",
      minItems: 1,
      maxItems: MAX_WORKBOOK_COLUMNS,
      items: Object.freeze({ type: "string", minLength: 1, maxLength: MAX_HEADER_LENGTH }),
    }),
  }),
  required: Object.freeze(["filename", "sheet", "headers"]),
});

const WRITE_ROWS_PROPERTIES = Object.freeze({
  filename: FILENAME_SCHEMA,
  sheet: SHEET_SCHEMA,
  rows: Object.freeze({
    type: "array",
    minItems: 0,
    maxItems: MAX_ROWS_PER_CALL,
    items: Object.freeze({
      type: "object",
      additionalProperties: false,
      properties: Object.freeze({
        cells: Object.freeze({
          type: "array",
          minItems: 1,
          maxItems: MAX_WORKBOOK_COLUMNS,
          items: Object.freeze({
            type: "object",
            additionalProperties: false,
            properties: Object.freeze({
              column: Object.freeze({ type: "string", minLength: 1, maxLength: MAX_HEADER_LENGTH }),
              value: Object.freeze({ type: "string", minLength: 0, maxLength: MAX_CELL_LENGTH }),
            }),
            required: Object.freeze(["column", "value"]),
          }),
        }),
      }),
      required: Object.freeze(["cells"]),
    }),
  }),
  key_column: Object.freeze({ type: "string", minLength: 0, maxLength: MAX_HEADER_LENGTH }),
});

const WRITE_ROWS_MODEL_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: WRITE_ROWS_PROPERTIES,
  required: Object.freeze(["filename", "sheet", "rows", "key_column"]),
});

/** The capability also accepts an application-only `finalize` flag the model never sees. */
const WRITE_ROWS_CAPABILITY_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({
    ...WRITE_ROWS_PROPERTIES,
    finalize: Object.freeze({ type: "boolean" }),
  }),
  required: Object.freeze(["filename", "sheet", "rows"]),
});

const READ_RANGE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({
    filename: FILENAME_SCHEMA,
    sheet: SHEET_SCHEMA,
    range: Object.freeze({ type: "string", minLength: 0, maxLength: 24 }),
  }),
  required: Object.freeze(["filename", "sheet", "range"]),
});

const LIST_WORKBOOKS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({}),
  required: Object.freeze([]),
});

const WRITE_SCOPE = Object.freeze({ kind: "approved_project_output", root: "outputs/un-276" });

const DESCRIPTIONS = Object.freeze({
  createWorkbook:
    "Create an .xlsx workbook with one sheet and a header row, or open the workbook that already has that name and add any new columns.",
  writeRows:
    "Add rows to a sheet, or update the row whose key_column value matches, including a shortened spoken form of it, instead of adding a duplicate. Each call saves the file and verifies what was saved.",
  readRange:
    "Read back what a sheet currently holds. Leave range empty for the whole sheet, or give an A1-style range such as A1:D10.",
  listWorkbooks:
    "List the workbooks written so far with their sheet, columns, row count, and saved file path.",
});

export const EXCEL_WORKBOOK_DESCRIPTORS = Object.freeze([
  Object.freeze({
    id: EXCEL_WORKBOOK_TOOL_IDS.createWorkbook,
    description: DESCRIPTIONS.createWorkbook,
    inputSchema: CREATE_WORKBOOK_SCHEMA,
    scope: WRITE_SCOPE,
    access: "write",
    sideEffect: "local_persistent",
    authentication: Object.freeze({ state: "not_required" }),
    confirmation: "never",
    verification: Object.freeze({ kind: "reopened_xlsx_content_and_digest" }),
  }),
  Object.freeze({
    id: EXCEL_WORKBOOK_TOOL_IDS.writeRows,
    description: DESCRIPTIONS.writeRows,
    inputSchema: WRITE_ROWS_CAPABILITY_SCHEMA,
    scope: WRITE_SCOPE,
    access: "write",
    sideEffect: "local_persistent",
    authentication: Object.freeze({ state: "not_required" }),
    confirmation: "never",
    verification: Object.freeze({ kind: "reopened_xlsx_content_and_digest" }),
  }),
  Object.freeze({
    id: EXCEL_WORKBOOK_TOOL_IDS.readRange,
    description: DESCRIPTIONS.readRange,
    inputSchema: READ_RANGE_SCHEMA,
    scope: WRITE_SCOPE,
    access: "read",
    sideEffect: "none",
    authentication: Object.freeze({ state: "not_required" }),
    confirmation: "never",
    verification: Object.freeze({ kind: "application_owned_in_memory_receipt" }),
  }),
  Object.freeze({
    id: EXCEL_WORKBOOK_TOOL_IDS.listWorkbooks,
    description: DESCRIPTIONS.listWorkbooks,
    inputSchema: LIST_WORKBOOKS_SCHEMA,
    scope: WRITE_SCOPE,
    access: "read",
    sideEffect: "none",
    authentication: Object.freeze({ state: "not_required" }),
    confirmation: "never",
    verification: Object.freeze({ kind: "application_owned_in_memory_receipt" }),
  }),
]);

/** Model-facing tool definitions: strict schemas without the application-only fields. */
export const EXCEL_WORKBOOK_PROVIDER_TOOLS = Object.freeze([
  Object.freeze({
    name: EXCEL_WORKBOOK_TOOL_IDS.createWorkbook,
    description: DESCRIPTIONS.createWorkbook,
    strict: true,
    parameters: CREATE_WORKBOOK_SCHEMA,
  }),
  Object.freeze({
    name: EXCEL_WORKBOOK_TOOL_IDS.writeRows,
    description: DESCRIPTIONS.writeRows,
    strict: true,
    parameters: WRITE_ROWS_MODEL_SCHEMA,
  }),
  Object.freeze({
    name: EXCEL_WORKBOOK_TOOL_IDS.readRange,
    description: DESCRIPTIONS.readRange,
    strict: true,
    parameters: READ_RANGE_SCHEMA,
  }),
  Object.freeze({
    name: EXCEL_WORKBOOK_TOOL_IDS.listWorkbooks,
    description: DESCRIPTIONS.listWorkbooks,
    strict: true,
    parameters: LIST_WORKBOOKS_SCHEMA,
  }),
]);

export class ExcelWorkbookCapabilityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ExcelWorkbookCapabilityError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ExcelWorkbookCapabilityError(code, message);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeFilename(value) {
  const filename = typeof value === "string" ? value.trim() : "";
  if (!filename || basename(filename) !== filename || !FILENAME_RE.test(filename)) {
    fail("invalid_arguments", "filename must be a simple .xlsx filename");
  }
  return filename;
}

function normalizeSheetName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 31 || /[\\/?:*[\]]/.test(name) || name.includes("'")) {
    fail("invalid_arguments", "sheet is invalid");
  }
  return name;
}

function normalizeRunId(value) {
  if (typeof value !== "string" || !RUN_ID_RE.test(value)) {
    throw new TypeError("runId must be a portable application-owned identifier");
  }
  return value;
}

function normalizedTextKey(value) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizedHeaderKey(value) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizedSheetKey(value) {
  return normalizedHeaderKey(value);
}

function normalizeHeader(value) {
  const header = typeof value === "string" ? value.trim() : "";
  if (!header || header.length > MAX_HEADER_LENGTH || !normalizedHeaderKey(header)) {
    fail("invalid_arguments", "a column name is invalid");
  }
  return header;
}

// Excel's own escape for a character; the saved file reads `_x0041_` back as "A".
const EXCEL_ESCAPE_RE = /_x[0-9A-F]{4}_/;

// Text a saved workbook reads back unchanged: no lone surrogates, no control
// characters other than tab and line break, and none of the characters XML
// forbids (U+FFFE, U+FFFF).
function storableCellText(text) {
  if (!text.isWellFormed()) return false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127 || code >= 0xfffe) return false;
  }
  return true;
}

/**
 * Cell values arrive as text, the way a person types into a cell. Anything that
 * reads as a plain number is stored as a number so totals stay numeric; a
 * leading apostrophe forces text, exactly like Excel.
 *
 * The saved file must read back exactly, so text it cannot hold is refused
 * rather than saved changed. A carriage return is stored as the line break it
 * means.
 */
export function parseCellValue(raw) {
  const text = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim() : "";
  if (!text) return null;
  if (!storableCellText(text)) {
    fail("invalid_cell_text", "a cell contains a control character a workbook cannot store");
  }
  if (EXCEL_ESCAPE_RE.test(text)) {
    fail("invalid_cell_text", "a cell contains an Excel escape such as _x0041_");
  }
  if (text.startsWith("'")) {
    const literal = text.slice(1).trim();
    return literal || null;
  }
  const candidate = GROUPED_NUMBER_RE.test(text) ? text.replace(/,/g, "") : text;
  if (NUMBER_RE.test(candidate)) {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= 1_000_000_000_000) return parsed;
  }
  return text;
}

function outputPath(runId, filename, revision) {
  const stem = filename.slice(0, -".xlsx".length);
  return posix.join(
    "outputs",
    "un-276",
    runId,
    `${stem}.revision-${String(revision).padStart(4, "0")}.xlsx`,
  );
}

function sourceFor(state) {
  return {
    schemaVersion: 1,
    sheetName: state.sheetName,
    headers: [...state.headers],
    rows: [...state.rows.values()].map((row) =>
      state.headers.map((header) => {
        const value = row.cells[normalizedHeaderKey(header)];
        return value === undefined ? null : value;
      }),
    ),
  };
}

function receiptMatches(value, verified) {
  return (
    typeof value?.path === "string" &&
    Number.isSafeInteger(value?.bytes) &&
    value.bytes > 0 &&
    /^[a-f0-9]{64}$/.test(value?.sha256) &&
    Number.isSafeInteger(value?.rowCount) &&
    value.rowCount >= 0 &&
    /^sha256:[a-f0-9]{64}$/.test(value?.verificationDigest) &&
    verified?.output === value?.path &&
    verified?.bytes === value?.bytes &&
    verified?.sha256 === value?.sha256 &&
    verified?.rowCount === value?.rowCount &&
    verified?.verificationDigest === value?.verificationDigest
  );
}

function parseRange(range, headerCount, rowCount) {
  const text = typeof range === "string" ? range.trim() : "";
  const whole = {
    firstColumn: 0,
    lastColumn: headerCount - 1,
    firstRow: 0,
    lastRow: Math.max(rowCount, 1) - 1,
    includeHeader: true,
  };
  if (!text) return whole;
  const cleaned = text.includes("!") ? text.slice(text.indexOf("!") + 1) : text;
  const match = /^([A-La-l])(\d{1,4})(?::([A-La-l])(\d{1,4}))?$/.exec(cleaned.replace(/\$/g, ""));
  if (!match) fail("invalid_arguments", "range must be an A1-style range such as A1:D10");
  const columns = [match[1], match[3] || match[1]]
    .map((letter) => letter.toUpperCase().charCodeAt(0) - 65)
    .sort((left, right) => left - right);
  const excelRows = [Number(match[2]), Number(match[4] || match[2])].sort(
    (left, right) => left - right,
  );
  if (columns[0] >= headerCount) fail("invalid_arguments", "range is outside the sheet columns");
  return {
    firstColumn: columns[0],
    lastColumn: Math.min(columns[1], headerCount - 1),
    firstRow: Math.max(excelRows[0] - 2, 0),
    lastRow: Math.max(excelRows[1] - 2, 0),
    includeHeader: excelRows[0] <= 1,
  };
}

/**
 * Register the general Excel workbook toolset on a capability registry.
 * State is meeting scoped: every write creates a fresh immutable revision and is
 * committed only after the saved file is reopened and matched.
 */
export function registerExcelWorkbookCapabilities(
  registry,
  {
    runId: rawRunId,
    meetingId,
    buildRevision = buildWorkbookRevision,
    verifyRevision = verifyWorkbookRevision,
  } = {},
) {
  if (!registry || typeof registry.register !== "function") {
    throw new TypeError("A capability registry is required");
  }
  const runId = normalizeRunId(rawRunId);
  if (typeof meetingId !== "string" || !meetingId) throw new TypeError("meetingId is required");
  if (typeof buildRevision !== "function" || typeof verifyRevision !== "function") {
    throw new TypeError("Workbook build and verify functions are required");
  }

  const workbooks = new Map();
  const attemptedRevisions = new Map();
  const pending = new Map();
  let lastWrittenKey = null;
  let executionTail = Promise.resolve();

  function existingState(filename, sheet) {
    const key = normalizeWorkbookKey(filename);
    const current = workbooks.get(key);
    if (!current) return { key, state: null };
    if (sheet && normalizedSheetKey(current.sheetName) !== normalizedSheetKey(sheet)) {
      fail("workbook_identity_conflict", "That workbook already uses a different sheet name");
    }
    return { key, state: current };
  }

  function requireState(filename, sheet) {
    const { state } = existingState(filename, sheet);
    if (!state) fail("workbook_not_found", "No workbook with that name has been created yet");
    return state;
  }

  function nextState(current, { headers = null, rows = null, finalized = null } = {}) {
    return {
      filename: current.filename,
      sheetName: current.sheetName,
      headers: headers || [...current.headers],
      rows: rows || new Map(current.rows),
      revision: current.revision,
      finalized: finalized === null ? current.finalized : finalized,
      receipt: current.receipt,
    };
  }

  function mergeHeaders(current, requested) {
    const headers = [...current];
    for (const header of requested) {
      const key = normalizedHeaderKey(header);
      if (headers.some((existing) => normalizedHeaderKey(existing) === key)) continue;
      if (headers.length >= MAX_WORKBOOK_COLUMNS) {
        fail("too_many_columns", "A sheet in this session may hold at most 12 columns");
      }
      headers.push(header);
    }
    return headers;
  }

  function applyRows(state, requestedRows, keyColumn) {
    const rows = new Map(state.rows);
    let headers = [...state.headers];
    let added = 0;
    let updated = 0;
    let appendSequence = rows.size;
    let mergedFromKey = null;
    let mergedIntoKey = null;
    const keyHeaderKey = keyColumn ? normalizedHeaderKey(keyColumn) : null;

    for (const requested of requestedRows) {
      const cells = {};
      const order = [];
      for (const cell of requested.cells) {
        const header = normalizeHeader(cell.column);
        headers = mergeHeaders(headers, [header]);
        const headerKey = normalizedHeaderKey(header);
        if (Object.hasOwn(cells, headerKey)) {
          fail("invalid_arguments", "a row repeats the same column");
        }
        cells[headerKey] = parseCellValue(cell.value);
        order.push(headerKey);
      }
      if (order.every((headerKey) => cells[headerKey] === null)) {
        fail("invalid_arguments", "a row has no values");
      }
      if (keyHeaderKey && !headers.some((header) => normalizedHeaderKey(header) === keyHeaderKey)) {
        fail("unknown_key_column", "key_column does not name a column in this sheet");
      }

      const keyValue = keyHeaderKey ? cells[keyHeaderKey] : null;
      // A number in the key column identifies a row just as well as text.
      const candidateKey =
        keyValue === null || keyValue === undefined ? null : normalizedTextKey(String(keyValue));
      const matched = candidateKey
        ? resolveExistingComponentKey(
            [...rows.keys()].filter((key) => rows.get(key).keyColumn === keyHeaderKey),
            candidateKey,
          )
        : null;
      if (matched) {
        const existing = rows.get(matched);
        const merged = { ...existing.cells };
        for (const headerKey of order) {
          if (headerKey === keyHeaderKey) continue;
          merged[headerKey] = cells[headerKey];
        }
        rows.set(matched, { keyColumn: keyHeaderKey, cells: merged });
        updated += 1;
        // A shortened spoken key ("Usage" for "Usage services") is reported so
        // the confirmation can name the row it actually changed.
        if (matched !== candidateKey && mergedFromKey === null) {
          mergedFromKey = String(keyValue);
          const existingKeyValue = existing.cells[keyHeaderKey];
          mergedIntoKey =
            existingKeyValue === null || existingKeyValue === undefined
              ? matched
              : String(existingKeyValue);
        }
        continue;
      }
      if (rows.size >= MAX_WORKBOOK_ROWS) {
        fail("too_many_rows", `A sheet in this session may hold at most ${MAX_WORKBOOK_ROWS} rows`);
      }
      let rowKey = candidateKey;
      while (!rowKey || rows.has(rowKey)) {
        appendSequence += 1;
        rowKey = `#row-${appendSequence}`;
      }
      rows.set(rowKey, { keyColumn: keyHeaderKey, cells });
      added += 1;
    }
    return { rows, headers, added, updated, mergedFromKey, mergedIntoKey };
  }

  function stage({ invocationId, key, next, extra, signal, onAbort, release }) {
    const revision = (attemptedRevisions.get(key) || 0) + 1;
    attemptedRevisions.set(key, revision);
    const source = sourceFor(next);
    const output = outputPath(runId, next.filename, revision);
    return { revision, source, output, invocationId, key, next, extra, signal, onAbort, release };
  }

  function receiptValue(staged, built) {
    return Object.freeze({
      path: built.output,
      bytes: built.bytes,
      sha256: built.sha256,
      rowCount: built.rowCount,
      verificationDigest: built.verificationDigest,
      revision: staged.revision,
      filename: staged.next.filename,
      sheet: staged.next.sheetName,
      headers: Object.freeze([...staged.next.headers]),
      finalized: staged.next.finalized,
      ...staged.extra,
    });
  }

  /** Writes are serialized so revisions stay ordered and immutable. */
  async function runWrite(invocationId, signal, plan) {
    if (signal?.aborted) fail("invocation_cancelled", "Workbook update was cancelled");
    let release;
    let released = false;
    let cancelled = false;
    const predecessor = executionTail;
    executionTail = new Promise((resolve) => {
      release = resolve;
    });
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release();
    };
    /**
     * A staged revision waits for the registry to verify it. When the
     * invocation is cancelled in that gap the registry never calls verify, so
     * the abort listener has to drop the staged entry and free the write queue
     * itself; otherwise every later write, including finalization, waits here
     * forever.
     */
    const onAbort = () => {
      cancelled = true;
      if (!pending.has(invocationId)) return;
      pending.delete(invocationId);
      releaseOnce();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    await predecessor;

    try {
      if (cancelled || signal?.aborted) {
        fail("invocation_cancelled", "Workbook update was cancelled");
      }
      const planned = plan();
      const staged = stage({
        invocationId,
        key: planned.key,
        next: planned.next,
        extra: planned.extra,
        signal,
        onAbort,
        release: releaseOnce,
      });
      if (planned.reuseReceipt) {
        const previous = planned.reuseReceipt;
        attemptedRevisions.set(planned.key, staged.revision - 1);
        staged.revision = previous.revision;
        staged.output = previous.path;
        staged.next.revision = previous.revision;
        const value = receiptValue(staged, {
          output: previous.path,
          bytes: previous.bytes,
          sha256: previous.sha256,
          rowCount: previous.rowCount,
          verificationDigest: previous.verificationDigest,
        });
        pending.set(invocationId, { ...staged, value });
        if (signal?.aborted) {
          pending.delete(invocationId);
          fail("invocation_cancelled", "Workbook update was cancelled");
        }
        return value;
      }
      const built = await buildRevision({ source: staged.source, output: staged.output });
      if (cancelled) fail("invocation_cancelled", "Workbook update was cancelled");
      if (built?.output !== staged.output || built?.rowCount !== staged.source.rows.length) {
        fail("workbook_build_failed", "Workbook builder returned an unbound result");
      }
      staged.next.revision = staged.revision;
      const value = receiptValue(staged, built);
      staged.next.receipt = {
        path: value.path,
        bytes: value.bytes,
        sha256: value.sha256,
        rowCount: value.rowCount,
        verificationDigest: value.verificationDigest,
        revision: value.revision,
      };
      pending.set(invocationId, { ...staged, value });
      if (signal?.aborted) {
        pending.delete(invocationId);
        fail("invocation_cancelled", "Workbook update was cancelled");
      }
      return value;
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      releaseOnce();
      throw error;
    }
  }

  async function verifyWrite({ value, invocationId }) {
    const staged = pending.get(invocationId);
    if (!staged) return { ok: false, reason: "missing_staged_revision" };
    try {
      const verified = await verifyRevision({ source: staged.source, output: staged.output });
      if (staged.signal?.aborted) return { ok: false, reason: "invocation_cancelled" };
      if (!receiptMatches(value, verified)) {
        return { ok: false, reason: "persisted_revision_mismatch" };
      }
      staged.next.receipt = {
        path: verified.output,
        bytes: verified.bytes,
        sha256: verified.sha256,
        rowCount: verified.rowCount,
        verificationDigest: verified.verificationDigest,
        revision: staged.revision,
      };
      workbooks.set(staged.key, staged.next);
      lastWrittenKey = staged.key;
      return {
        ok: true,
        digest: verified.verificationDigest,
        path: verified.output,
        bytes: verified.bytes,
        sha256: verified.sha256,
        rowCount: verified.rowCount,
      };
    } finally {
      pending.delete(invocationId);
      staged.signal?.removeEventListener("abort", staged.onAbort);
      staged.release();
    }
  }

  const descriptors = {};

  descriptors.create_workbook = registry.register(
    EXCEL_WORKBOOK_DESCRIPTORS[0],
    ({ arguments: args, invocationId, signal }) =>
      runWrite(invocationId, signal, () => {
        const filename = normalizeFilename(args.filename);
        const sheetName = normalizeSheetName(args.sheet);
        const headers = args.headers.map((header) => normalizeHeader(header));
        if (new Set(headers.map(normalizedHeaderKey)).size !== headers.length) {
          fail("invalid_arguments", "column names must be distinct");
        }
        const { key, state } = existingState(filename, sheetName);
        if (!state) {
          return {
            key,
            next: {
              filename,
              sheetName,
              headers,
              rows: new Map(),
              revision: 0,
              finalized: false,
              receipt: null,
            },
            extra: { created: true },
          };
        }
        if (state.finalized) fail("workbook_finalized", "That workbook is already finalized");
        const merged = mergeHeaders(state.headers, headers);
        const unchanged = merged.length === state.headers.length;
        return {
          key,
          next: nextState(state, { headers: merged }),
          extra: { created: false },
          reuseReceipt: unchanged ? state.receipt : null,
        };
      }),
    verifyWrite,
  );

  descriptors.write_rows = registry.register(
    EXCEL_WORKBOOK_DESCRIPTORS[1],
    ({ arguments: args, invocationId, signal }) =>
      runWrite(invocationId, signal, () => {
        const filename = normalizeFilename(args.filename);
        const sheetName = normalizeSheetName(args.sheet);
        const finalize = args.finalize === true;
        const requestedRows = Array.isArray(args.rows) ? args.rows : [];
        if (!requestedRows.length && !finalize) {
          fail("invalid_arguments", "rows must contain at least one row");
        }
        const keyColumn =
          typeof args.key_column === "string" && args.key_column.trim()
            ? normalizeHeader(args.key_column)
            : null;
        const { key, state } = existingState(filename, sheetName);
        if (state?.finalized) fail("workbook_finalized", "That workbook is already finalized");
        const base = state || {
          filename,
          sheetName,
          headers: [],
          rows: new Map(),
          revision: 0,
          finalized: false,
          receipt: null,
        };
        if (!state && !requestedRows.length) {
          fail("workbook_not_found", "No workbook with that name has been created yet");
        }
        const applied = applyRows(base, requestedRows, keyColumn);
        if (!applied.headers.length) fail("invalid_arguments", "the sheet has no columns");
        return {
          key,
          next: {
            ...nextState(base, { headers: applied.headers, rows: applied.rows }),
            finalized: finalize,
          },
          extra: {
            rowsAdded: applied.added,
            rowsUpdated: applied.updated,
            mergedFromKey: applied.mergedFromKey,
            mergedIntoKey: applied.mergedIntoKey,
            createdWorkbook: !state,
          },
        };
      }),
    verifyWrite,
  );

  descriptors.read_range = registry.register(
    EXCEL_WORKBOOK_DESCRIPTORS[2],
    async ({ arguments: args }) => {
      const filename = normalizeFilename(args.filename);
      const sheetName = normalizeSheetName(args.sheet);
      const state = requireState(filename, sheetName);
      const source = sourceFor(state);
      const window = parseRange(args.range, source.headers.length, source.rows.length);
      const headers = source.headers.slice(window.firstColumn, window.lastColumn + 1);
      const selected = source.rows
        .slice(window.firstRow, window.lastRow + 1)
        .map((row) => row.slice(window.firstColumn, window.lastColumn + 1));
      const requested = window.includeHeader ? [headers, ...selected] : selected;
      // Bounded on purpose: a long sheet returns its first rows rather than failing.
      const maxRows = Math.max(1, Math.floor(MAX_READ_CELLS / Math.max(headers.length, 1)));
      const values = requested.slice(0, maxRows);
      const cellCount = values.length * headers.length;
      return Object.freeze({
        truncated: values.length < requested.length,
        filename: state.filename,
        sheet: state.sheetName,
        headers: Object.freeze([...headers]),
        rows: clone(values),
        cellCount,
        rowCount: source.rows.length,
        revision: state.revision,
        path: state.receipt?.path ?? null,
        finalized: state.finalized,
      });
    },
    async ({ value }) => ({
      ok: Array.isArray(value?.rows) && value.cellCount <= MAX_READ_CELLS,
      digest: `sha256:${createHash("sha256")
        .update(JSON.stringify(value?.rows ?? null))
        .digest("hex")}`,
    }),
  );

  descriptors.list_workbooks = registry.register(
    EXCEL_WORKBOOK_DESCRIPTORS[3],
    async () =>
      Object.freeze({
        workbooks: [...workbooks.values()].map((state) => ({
          filename: state.filename,
          sheet: state.sheetName,
          headers: [...state.headers],
          rowCount: state.rows.size,
          revision: state.revision,
          path: state.receipt?.path ?? null,
          finalized: state.finalized,
        })),
      }),
    async ({ value }) => ({
      ok: Array.isArray(value?.workbooks),
      digest: `sha256:${createHash("sha256")
        .update(JSON.stringify(value?.workbooks ?? null))
        .digest("hex")}`,
    }),
  );

  /**
   * Arguments for the application-only final save: one more verified revision of
   * the most recently written workbook, with no new data. Returns null when
   * nothing was written, so the caller can skip finalization entirely.
   */
  function finalizeArguments(filename = null) {
    const key = filename ? normalizeWorkbookKey(normalizeFilename(filename)) : lastWrittenKey;
    const state = key ? workbooks.get(key) : null;
    if (!state || state.finalized) return null;
    return { filename: state.filename, sheet: state.sheetName, rows: [], finalize: true };
  }

  function snapshot() {
    return {
      schemaVersion: 1,
      runId,
      meetingId,
      workbooks: [...workbooks.values()].map((state) => ({
        filename: state.filename,
        sheetName: state.sheetName,
        headers: [...state.headers],
        revision: state.revision,
        finalized: state.finalized,
        path: state.receipt?.path ?? null,
        rows: sourceFor(state).rows,
      })),
      pendingCount: pending.size,
    };
  }

  return Object.freeze({ descriptors: Object.freeze(descriptors), finalizeArguments, snapshot });
}
