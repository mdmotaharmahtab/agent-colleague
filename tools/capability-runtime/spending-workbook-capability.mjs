import { createHash } from "node:crypto";
import { basename, posix } from "node:path";

import {
  buildSpendingWorkbookRevision,
  verifySpendingWorkbookRevision,
} from "./build-spending-workbook.mjs";

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,113}\.xlsx$/i;

export const SPENDING_WORKBOOK_CAPABILITY_ID = "upsert_spending_model_component";

export const SPENDING_WORKBOOK_CAPABILITY_DESCRIPTOR = Object.freeze({
  id: SPENDING_WORKBOOK_CAPABILITY_ID,
  description:
    "Add or correct one committed spending-model component and persist a new verified XLSX revision. Do not call this for tentative, hypothetical, negated, or superseded proposals.",
  inputSchema: Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: Object.freeze({
      filename: Object.freeze({ type: "string", minLength: 6, maxLength: 120 }),
      sheet_name: Object.freeze({ type: "string", minLength: 1, maxLength: 31 }),
      component: Object.freeze({ type: "string", minLength: 1, maxLength: 100 }),
      cost_basis: Object.freeze({ type: "string", minLength: 1, maxLength: 80 }),
      amount: Object.freeze({ type: "number", minimum: 0, maximum: 1_000_000_000 }),
      currency: Object.freeze({ type: "string", minLength: 3, maxLength: 3 }),
      notes: Object.freeze({ type: "string", minLength: 0, maxLength: 300 }),
      finalize: Object.freeze({ type: "boolean" }),
    }),
    required: Object.freeze([
      "filename",
      "sheet_name",
      "component",
      "cost_basis",
      "amount",
      "currency",
      "notes",
      "finalize",
    ]),
  }),
  scope: Object.freeze({ kind: "approved_project_output", root: "outputs/un-276" }),
  access: "write",
  sideEffect: "local_persistent",
  authentication: Object.freeze({ state: "not_required" }),
  confirmation: "never",
  verification: Object.freeze({ kind: "reopened_xlsx_content_and_digest" }),
});

export class SpendingWorkbookCapabilityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SpendingWorkbookCapabilityError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new SpendingWorkbookCapabilityError(code, message);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function boundedText(value, label, maximum, { allowEmpty = false } = {}) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    (!allowEmpty && !value) ||
    value.length > maximum
  ) {
    fail("invalid_arguments", `${label} is invalid`);
  }
  return value;
}

function normalizeFilename(value) {
  const filename = boundedText(value, "filename", 120);
  if (basename(filename) !== filename || !FILENAME_RE.test(filename)) {
    fail("invalid_arguments", "filename must be a simple XLSX filename");
  }
  return filename;
}

function normalizeSheetName(value) {
  const name = boundedText(value, "sheet_name", 31);
  if (/[\\/?:*[\]]/.test(name) || name.includes("'")) {
    fail("invalid_arguments", "sheet_name is invalid");
  }
  return name;
}

function normalizeRunId(value) {
  if (typeof value !== "string" || !RUN_ID_RE.test(value)) {
    throw new TypeError("runId must be a portable application-owned identifier");
  }
  return value;
}

function normalizedComponentKey(component) {
  return component
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Spoken workbook and sheet names arrive in whatever spelling the model
 * chose ("Spending Model Tracker.xlsx", "spending_model_tracker.xlsx"). One
 * meeting keeps one tracker per spoken name, so the key ignores case,
 * punctuation, and whitespace while the first spelling names the file.
 */
export function normalizeWorkbookKey(filename) {
  return filename
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/\.xlsx$/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizedSheetKey(sheetName) {
  return sheetName
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function componentTokens(key) {
  return new Set(key.split(" ").filter(Boolean));
}

/**
 * A later mention of a component often drops or adds a word ("Usage" for
 * "Usage services"). When exactly one existing row's word set contains or is
 * contained by the new one, treat it as the same row so a correction replaces
 * the earlier value instead of duplicating it. Ambiguity keeps a new row.
 */
export function resolveExistingComponentKey(existingKeys, candidateKey) {
  if (existingKeys.includes(candidateKey)) return candidateKey;
  const candidate = componentTokens(candidateKey);
  if (!candidate.size) return null;
  const related = existingKeys.filter((key) => {
    const tokens = componentTokens(key);
    if (!tokens.size) return false;
    const [small, large] =
      tokens.size <= candidate.size ? [tokens, candidate] : [candidate, tokens];
    return [...small].every((token) => large.has(token));
  });
  return related.length === 1 ? related[0] : null;
}

/** Return the stable application-owned identity used for corrections and deduplication. */
export function normalizeSpendingComponentIdentity(value) {
  const component = boundedText(value, "component", 100);
  const key = normalizedComponentKey(component);
  if (!key) fail("invalid_arguments", "component has no usable identity");
  const digest = createHash("sha256").update(key, "utf8").digest("hex");
  return Object.freeze({ key, structureId: `SM-${digest.slice(0, 12).toUpperCase()}` });
}

function normalizedArguments(args) {
  const identity = normalizeSpendingComponentIdentity(args.component);
  const currency = boundedText(args.currency, "currency", 3);
  if (!/^[A-Z]{3}$/.test(currency)) fail("invalid_arguments", "currency must be an ISO-style code");
  return Object.freeze({
    filename: normalizeFilename(args.filename),
    sheetName: normalizeSheetName(args.sheet_name),
    component: boundedText(args.component, "component", 100),
    componentKey: identity.key,
    structureId: identity.structureId,
    costBasis: boundedText(args.cost_basis, "cost_basis", 80),
    amount: args.amount,
    currency,
    notes: boundedText(args.notes, "notes", 300, { allowEmpty: true }),
    finalize: args.finalize,
  });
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

function sourceFor({ meetingId, sheetName, rows, revision }) {
  return {
    schemaVersion: 1,
    title: "Spending model structure",
    context: `UsefulNote meeting ${meetingId}; immutable revision ${revision}.`,
    sheetName,
    rows: [...rows.values()].map((row) => clone(row)),
  };
}

function metadataMatches(value, verified) {
  return (
    typeof value?.path === "string" &&
    Number.isSafeInteger(value?.bytes) &&
    value.bytes > 0 &&
    /^[a-f0-9]{64}$/.test(value?.sha256) &&
    Number.isSafeInteger(value?.rowCount) &&
    value.rowCount > 0 &&
    /^sha256:[a-f0-9]{64}$/.test(value?.verificationDigest) &&
    verified?.output === value?.path &&
    verified?.bytes === value?.bytes &&
    verified?.sha256 === value?.sha256 &&
    verified?.rowCount === value?.rowCount &&
    verified?.verificationDigest === value?.verificationDigest
  );
}

/**
 * Register the real local workbook capability. Its private state is meeting scoped;
 * every successful call creates a fresh revision and commits state only after reopen verification.
 */
export function registerSpendingWorkbookCapability(
  registry,
  {
    runId: rawRunId,
    meetingId,
    buildRevision = buildSpendingWorkbookRevision,
    verifyRevision = verifySpendingWorkbookRevision,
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
  let executionTail = Promise.resolve();

  const descriptor = registry.register(
    SPENDING_WORKBOOK_CAPABILITY_DESCRIPTOR,
    async ({ arguments: args, invocationId, signal }) => {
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
      const onAbort = () => {
        cancelled = true;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      await predecessor;

      try {
        if (cancelled || signal?.aborted) {
          fail("invocation_cancelled", "Workbook update was cancelled");
        }
        const normalized = normalizedArguments(args);
        const workbookKey = normalizeWorkbookKey(normalized.filename);
        const current = workbooks.get(workbookKey) || {
          filename: normalized.filename,
          sheetName: normalized.sheetName,
          rows: new Map(),
          revision: 0,
          finalized: false,
        };
        if (current.finalized) fail("workbook_finalized", "The spending workbook is finalized");
        if (normalizedSheetKey(current.sheetName) !== normalizedSheetKey(normalized.sheetName)) {
          fail("workbook_identity_conflict", "The workbook sheet cannot change between revisions");
        }

        const revision = (attemptedRevisions.get(workbookKey) || 0) + 1;
        attemptedRevisions.set(workbookKey, revision);
        const rows = new Map(current.rows);
        const existingKey = resolveExistingComponentKey([...rows.keys()], normalized.componentKey);
        const existingRow = existingKey ? rows.get(existingKey) : null;
        rows.set(existingKey || normalized.componentKey, {
          structureId: existingRow?.structureId || normalized.structureId,
          component: existingRow?.component || normalized.component,
          costBasis: normalized.costBasis,
          amount: normalized.amount,
          currency: normalized.currency,
          notes: normalized.notes,
        });
        const source = sourceFor({
          meetingId,
          sheetName: current.sheetName,
          rows,
          revision,
        });
        const output = outputPath(runId, current.filename, revision);
        const built = await buildRevision({ source, output });
        if (cancelled) fail("invocation_cancelled", "Workbook update was cancelled");
        if (built?.output !== output || built?.rowCount !== source.rows.length) {
          fail("workbook_build_failed", "Workbook builder returned an unbound result");
        }
        const value = Object.freeze({
          path: built.output,
          bytes: built.bytes,
          sha256: built.sha256,
          rowCount: built.rowCount,
          verificationDigest: built.verificationDigest,
          revision,
          componentId: normalized.structureId,
          finalized: normalized.finalize,
        });
        pending.set(invocationId, {
          release: releaseOnce,
          workbookKey,
          next: {
            filename: current.filename,
            sheetName: current.sheetName,
            rows,
            revision,
            finalized: normalized.finalize,
          },
          source,
          output,
          value,
          signal,
          onAbort,
        });
        return value;
      } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        releaseOnce();
        throw error;
      }
    },
    async ({ value, invocationId }) => {
      const staged = pending.get(invocationId);
      if (!staged) return { ok: false, reason: "missing_staged_revision" };
      try {
        const verified = await verifyRevision({ source: staged.source, output: staged.output });
        if (staged.signal?.aborted) return { ok: false, reason: "invocation_cancelled" };
        if (!metadataMatches(value, verified)) {
          return { ok: false, reason: "persisted_revision_mismatch" };
        }
        workbooks.set(staged.workbookKey, staged.next);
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
    },
  );

  function snapshot() {
    return {
      schemaVersion: 1,
      runId,
      meetingId,
      workbooks: [...workbooks.values()].map((workbook) => ({
        filename: workbook.filename,
        sheetName: workbook.sheetName,
        revision: workbook.revision,
        finalized: workbook.finalized,
        rows: [...workbook.rows.values()].map((row) => clone(row)),
      })),
      pendingCount: pending.size,
    };
  }

  return Object.freeze({ descriptor, snapshot });
}
