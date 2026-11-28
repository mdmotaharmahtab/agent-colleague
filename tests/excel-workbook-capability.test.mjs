// Run with:
//   .tools/node-v22.23.2-win-x64/node.exe --test tests/excel-workbook-capability.test.mjs
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import ExcelJS from "exceljs";

import {
  buildWorkbookRevision,
  verifyWorkbookRevision,
} from "../tools/capability-runtime/build-workbook.mjs";
import {
  EXCEL_WORKBOOK_PROVIDER_TOOLS,
  EXCEL_WORKBOOK_WRITE_TOOL_IDS,
  parseCellValue,
} from "../tools/capability-runtime/excel-workbook-capability.mjs";
import { createSafeLocalSession } from "../tools/capability-runtime/safe-local-session.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const TRACKER = "Spending Model Tracker.xlsx";
const SHEET = "Structure";
const HEADERS = ["Component", "Cost basis", "Amount", "Currency", "Notes"];

function excelSession(overrides = {}) {
  return createSafeLocalSession({
    meetingId: `meeting-excel-${randomUUID()}`,
    runId: `test-excel-${randomUUID()}`,
    defaultParticipantId: "participant-1",
    spreadsheetToolset: "excel",
    ...overrides,
  });
}

function caller(session) {
  let sequence = 0;
  return (name, args) => {
    sequence += 1;
    return session.invokeProviderTool({
      name,
      arguments: args,
      applicationInvocationId: `app-excel-${sequence}`,
    });
  };
}

function row(cells) {
  return { cells: Object.entries(cells).map(([column, value]) => ({ column, value })) };
}

function fakeSpreadsheet() {
  const metadata = async ({ source, output }) => {
    const sha256 = createHash("sha256").update(JSON.stringify(source)).digest("hex");
    return {
      output,
      bytes: 1000 + source.rows.length,
      sha256,
      rowCount: source.rows.length,
      verificationDigest: `sha256:${createHash("sha256").update(`${output}:${sha256}`).digest("hex")}`,
    };
  };
  return { buildRevision: metadata, verifyRevision: metadata };
}

async function sha256Of(path) {
  return createHash("sha256")
    .update(await readFile(resolve(projectRoot, path)))
    .digest("hex");
}

describe("general Excel workbook toolset", () => {
  it("offers four plain spreadsheet tools and hides the application-only finalize flag", () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    assert.deepEqual(
      session.discoverProviderTools().map((tool) => tool.name),
      [
        "create_meeting_summary",
        "upsert_action_item",
        "search_project_files",
        "create_workbook",
        "write_rows",
        "read_range",
        "list_workbooks",
      ],
    );
    const writeRows = EXCEL_WORKBOOK_PROVIDER_TOOLS.find((tool) => tool.name === "write_rows");
    assert.equal(Object.hasOwn(writeRows.parameters.properties, "finalize"), false);
    assert.deepEqual(writeRows.parameters.required, ["filename", "sheet", "rows", "key_column"]);
    assert.deepEqual(EXCEL_WORKBOOK_WRITE_TOOL_IDS, ["create_workbook", "write_rows"]);
  });

  it("reads numbers as numbers and an apostrophe as literal text", () => {
    assert.equal(parseCellValue("120000"), 120000);
    assert.equal(parseCellValue("120,000.50"), 120000.5);
    assert.equal(parseCellValue(" 18.5 "), 18.5);
    assert.equal(parseCellValue("Per active user"), "Per active user");
    assert.equal(parseCellValue("'2026"), "2026");
    assert.equal(parseCellValue(""), null);
  });

  it("stores a carriage return as a line break and refuses text a workbook cannot hold", () => {
    assert.equal(parseCellValue("first\r\nsecond\rthird"), "first\nsecond\nthird");
    assert.equal(parseCellValue("tab\tseparated"), "tab\tseparated");
    for (const text of ["bell\u0007", "nul\u0000", "del\u007f", "x￾", "lone\ud800", "_x0041_"]) {
      assert.throws(
        () => parseCellValue(text),
        (error) => error.code === "invalid_cell_text",
        JSON.stringify(text),
      );
    }
  });

  it("plays the spending conversation as ordinary spreadsheet calls and saves three verified rows", async () => {
    const session = excelSession();
    const call = caller(session);

    const created = await call("create_workbook", {
      filename: TRACKER,
      sheet: SHEET,
      headers: HEADERS,
    });
    assert.equal(created.ok, true);
    assert.equal(created.value.created, true);
    assert.equal(created.value.rowCount, 0);

    const basePlatform = await call("write_rows", {
      filename: TRACKER,
      sheet: SHEET,
      key_column: "Component",
      rows: [
        row({
          Component: "Base platform",
          "Cost basis": "Monthly flat",
          Amount: "120000",
          Currency: "USD",
        }),
      ],
    });
    const usage = await call("write_rows", {
      filename: TRACKER,
      sheet: SHEET,
      key_column: "Component",
      rows: [
        row({
          Component: "Usage services",
          "Cost basis": "Per active user",
          Amount: "20",
          Currency: "USD",
        }),
      ],
    });
    const implementation = await call("write_rows", {
      filename: TRACKER,
      sheet: SHEET,
      key_column: "Component",
      rows: [
        row({
          Component: "Implementation",
          "Cost basis": "One-off",
          Amount: "45000",
          Currency: "USD",
        }),
      ],
    });
    // The correction arrives with the short spoken name and another spelling of the file.
    const correction = await call("write_rows", {
      filename: "spending_model_tracker.xlsx",
      sheet: "structure",
      key_column: "Component",
      rows: [row({ Component: "Usage", Amount: "18.5", Notes: "Corrected from 20." })],
    });

    const writes = [created, basePlatform, usage, implementation, correction];
    assert.deepEqual(
      writes.map((result) => result.value.revision),
      [1, 2, 3, 4, 5],
    );
    assert.equal(new Set(writes.map((result) => result.value.path)).size, 5);
    for (const [index, result] of writes.entries()) {
      assert.equal(result.ok, true);
      assert.match(
        result.value.path,
        new RegExp(
          `^outputs/un-276/[^/]+/Spending Model Tracker\\.revision-000${index + 1}\\.xlsx$`,
        ),
      );
      assert.ok(result.value.bytes > 0);
      assert.match(result.value.sha256, /^[a-f0-9]{64}$/);
      assert.match(result.value.verificationDigest, /^sha256:[a-f0-9]{64}$/);
      assert.equal(result.verification.ok, true);
      assert.equal(result.verification.path, result.value.path);
      assert.equal(result.verification.sha256, result.value.sha256);
      assert.equal(result.verification.digest, result.value.verificationDigest);
      assert.equal(await sha256Of(result.value.path), result.value.sha256);
    }
    assert.equal(correction.value.rowsUpdated, 1);
    assert.equal(correction.value.rowsAdded, 0);
    assert.equal(correction.value.rowCount, 3);

    const read = await call("read_range", { filename: TRACKER, sheet: SHEET, range: "" });
    assert.deepEqual(read.value.rows, [
      HEADERS,
      ["Base platform", "Monthly flat", 120000, "USD", null],
      ["Usage services", "Per active user", 18.5, "USD", "Corrected from 20."],
      ["Implementation", "One-off", 45000, "USD", null],
    ]);
    assert.equal(read.value.cellCount, 20);

    const listed = await call("list_workbooks", {});
    assert.deepEqual(listed.value.workbooks, [
      {
        filename: TRACKER,
        sheet: SHEET,
        headers: HEADERS,
        rowCount: 3,
        revision: 5,
        path: correction.value.path,
        finalized: false,
      },
    ]);

    // The application-only final save: one more verified revision, no new data.
    const finalizeArguments = session.spreadsheetFinalizeArguments();
    assert.deepEqual(finalizeArguments, {
      filename: TRACKER,
      sheet: SHEET,
      rows: [],
      finalize: true,
    });
    const finalized = await call("write_rows", finalizeArguments);
    assert.equal(finalized.value.revision, 6);
    assert.equal(finalized.value.finalized, true);
    assert.equal(finalized.value.rowCount, 3);
    assert.equal(session.spreadsheetFinalizeArguments(), null);

    // The physical file holds exactly the three corrected rows.
    const reopened = await verifyWorkbookRevision({
      source: {
        schemaVersion: 1,
        sheetName: SHEET,
        headers: HEADERS,
        rows: [
          ["Base platform", "Monthly flat", 120000, "USD", null],
          ["Usage services", "Per active user", 18.5, "USD", "Corrected from 20."],
          ["Implementation", "One-off", 45000, "USD", null],
        ],
      },
      output: finalized.value.path,
    });
    assert.equal(reopened.rowCount, 3);
    assert.equal(reopened.verificationDigest, finalized.value.verificationDigest);

    // Earlier revisions are untouched by the later saves.
    assert.equal(await sha256Of(basePlatform.value.path), basePlatform.value.sha256);
    assert.notEqual(basePlatform.value.sha256, finalized.value.sha256);

    await assert.rejects(
      call("write_rows", {
        filename: TRACKER,
        sheet: SHEET,
        key_column: "Component",
        rows: [row({ Component: "Support", Amount: "1000" })],
      }),
      (error) => error.code === "workbook_finalized",
    );
  });

  it("appends instead of guessing when a short name matches two rows, and adds a new column", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "plan.xlsx",
      sheet: "Plan",
      headers: ["Component", "Amount"],
    });
    await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [
        row({ Component: "Usage services", Amount: "20" }),
        row({ Component: "Usage fees", Amount: "5" }),
      ],
    });
    const ambiguous = await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [row({ Component: "Usage", Amount: "9", Owner: "Priya" })],
    });
    assert.equal(ambiguous.value.rowsAdded, 1);
    assert.equal(ambiguous.value.rowsUpdated, 0);
    assert.deepEqual(ambiguous.value.headers, ["Component", "Amount", "Owner"]);
    const read = await call("read_range", { filename: "plan.xlsx", sheet: "Plan", range: "A2:C4" });
    assert.deepEqual(read.value.rows, [
      ["Usage services", 20, null],
      ["Usage fees", 5, null],
      ["Usage", 9, "Priya"],
    ]);
  });

  it("opens the same workbook again without a new revision, and creates one implicitly on write", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    const first = await call("create_workbook", {
      filename: "plan.xlsx",
      sheet: "Plan",
      headers: ["Component", "Amount"],
    });
    const reopened = await call("create_workbook", {
      filename: "PLAN.xlsx",
      sheet: "plan",
      headers: ["Component", "Amount"],
    });
    assert.equal(reopened.value.created, false);
    assert.equal(reopened.value.revision, first.value.revision);
    assert.equal(reopened.value.path, first.value.path);

    const implicit = await call("write_rows", {
      filename: "notes.xlsx",
      sheet: "Notes",
      key_column: "",
      rows: [row({ Item: "Follow up", Owner: "Priya" })],
    });
    assert.equal(implicit.value.createdWorkbook, true);
    assert.deepEqual(implicit.value.headers, ["Item", "Owner"]);
    assert.equal(implicit.value.revision, 1);
  });

  it("merges a shortened or lengthened spoken key and names the row it changed", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "plan.xlsx",
      sheet: "Plan",
      headers: ["Component", "Amount"],
    });
    await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [row({ Component: "Support services", Amount: "10" })],
    });
    const shortened = await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [row({ Component: "Support", Amount: "12" })],
    });
    assert.equal(shortened.value.rowsUpdated, 1);
    assert.equal(shortened.value.rowsAdded, 0);
    assert.equal(shortened.value.mergedFromKey, "Support");
    assert.equal(shortened.value.mergedIntoKey, "Support services");
    assert.equal(shortened.value.rowCount, 1);

    const lengthened = await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [row({ Component: "Support services and hosting", Amount: "15" })],
    });
    assert.equal(lengthened.value.rowsUpdated, 1);
    assert.equal(lengthened.value.mergedFromKey, "Support services and hosting");
    assert.equal(lengthened.value.mergedIntoKey, "Support services");

    // An exact key is not a merge, so nothing is reported as matched.
    const exact = await call("write_rows", {
      filename: "plan.xlsx",
      sheet: "Plan",
      key_column: "Component",
      rows: [row({ Component: "Support services", Amount: "17" })],
    });
    assert.equal(exact.value.rowsUpdated, 1);
    assert.equal(exact.value.mergedFromKey, null);
    assert.equal(exact.value.mergedIntoKey, null);
  });

  it("updates a row identified by a numeric key instead of appending a duplicate", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "invoices.xlsx",
      sheet: "Invoices",
      headers: ["Invoice", "Amount"],
    });
    await call("write_rows", {
      filename: "invoices.xlsx",
      sheet: "Invoices",
      key_column: "Invoice",
      rows: [row({ Invoice: "1024", Amount: "300" })],
    });
    const corrected = await call("write_rows", {
      filename: "invoices.xlsx",
      sheet: "Invoices",
      key_column: "Invoice",
      rows: [row({ Invoice: "1024", Amount: "350" })],
    });
    assert.equal(corrected.value.rowsUpdated, 1);
    assert.equal(corrected.value.rowsAdded, 0);
    assert.equal(corrected.value.rowCount, 1);
    const read = await call("read_range", {
      filename: "invoices.xlsx",
      sheet: "Invoices",
      range: "A2:B2",
    });
    assert.deepEqual(read.value.rows, [[1024, 350]]);
  });

  it("refuses the row past the 200-row limit without touching the saved workbook", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "big.xlsx",
      sheet: "Big",
      headers: ["Item", "Amount"],
    });
    for (let batch = 0; batch < 10; batch += 1) {
      await call("write_rows", {
        filename: "big.xlsx",
        sheet: "Big",
        key_column: "",
        rows: Array.from({ length: 20 }, (_value, index) =>
          row({ Item: `Item ${batch * 20 + index}`, Amount: "1" }),
        ),
      });
    }
    const listedBefore = await call("list_workbooks", {});
    assert.equal(listedBefore.value.workbooks[0].rowCount, 200);
    await assert.rejects(
      call("write_rows", {
        filename: "big.xlsx",
        sheet: "Big",
        key_column: "",
        rows: [row({ Item: "One too many", Amount: "1" })],
      }),
      (error) => error.code === "too_many_rows",
    );
    const listedAfter = await call("list_workbooks", {});
    assert.deepEqual(listedAfter.value.workbooks, listedBefore.value.workbooks);
  });

  it("frees the write queue when an invocation is cancelled between saving and verifying", async () => {
    const controller = new AbortController();
    const base = fakeSpreadsheet();
    let builds = 0;
    const session = excelSession({
      spreadsheet: {
        // The first save resolves, then the invocation aborts before the
        // registry can verify it, which is the gap that used to strand the
        // write queue.
        buildRevision(request) {
          builds += 1;
          if (builds !== 1) return base.buildRevision(request);
          return {
            then(resolveBuild, rejectBuild) {
              base.buildRevision(request).then((value) => {
                resolveBuild(value);
                queueMicrotask(() => controller.abort());
              }, rejectBuild);
            },
          };
        },
        verifyRevision: base.verifyRevision,
      },
    });
    const call = caller(session);
    await assert.rejects(
      session.invokeProviderTool({
        name: "create_workbook",
        arguments: { filename: "plan.xlsx", sheet: "Plan", headers: ["Component", "Amount"] },
        applicationInvocationId: "app-excel-abort",
        signal: controller.signal,
      }),
      (error) => error.code === "invocation_cancelled",
    );
    const following = await Promise.race([
      call("write_rows", {
        filename: "plan.xlsx",
        sheet: "Plan",
        key_column: "Component",
        rows: [row({ Component: "Base platform", Amount: "120000" })],
      }),
      new Promise((_resolveRace, rejectRace) =>
        setTimeout(() => rejectRace(new Error("the write queue never released")), 2_000),
      ),
    ]);
    assert.equal(following.ok, true);
    assert.equal(following.value.rowCount, 1);
    assert.equal(session.snapshot().spreadsheet.pendingCount, 0);
  });

  it("appends every row when no key column is given", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "log.xlsx",
      sheet: "Log",
      headers: ["Item", "Amount"],
    });
    const written = await call("write_rows", {
      filename: "log.xlsx",
      sheet: "Log",
      key_column: "",
      rows: [row({ Item: "Usage", Amount: "1" }), row({ Item: "Usage", Amount: "2" })],
    });
    assert.equal(written.value.rowCount, 2);
    assert.equal(written.value.rowsUpdated, 0);
  });

  it("refuses an unknown key column, an unknown workbook, and an oversized range", async () => {
    const session = excelSession({ spreadsheet: fakeSpreadsheet() });
    const call = caller(session);
    await call("create_workbook", {
      filename: "plan.xlsx",
      sheet: "Plan",
      headers: ["Component", "Amount"],
    });
    await assert.rejects(
      call("write_rows", {
        filename: "plan.xlsx",
        sheet: "Plan",
        key_column: "Owner",
        rows: [row({ Component: "Usage", Amount: "1" })],
      }),
      (error) => error.code === "unknown_key_column",
    );
    await assert.rejects(
      call("read_range", { filename: "missing.xlsx", sheet: "Plan", range: "" }),
      (error) => error.code === "workbook_not_found",
    );
    await assert.rejects(
      call("write_rows", {
        filename: "plan.xlsx",
        sheet: "Other sheet",
        key_column: "",
        rows: [row({ Component: "Usage", Amount: "1" })],
      }),
      (error) => error.code === "workbook_identity_conflict",
    );
    await assert.rejects(
      call("read_range", { filename: "plan.xlsx", sheet: "Plan", range: "A1-B2" }),
      (error) => error.code === "invalid_arguments",
    );
  });

  it("does not report success or commit state when the reopened file does not match", async () => {
    const session = excelSession({
      spreadsheet: {
        async buildRevision({ source, output }) {
          return {
            output,
            bytes: 123,
            sha256: "a".repeat(64),
            rowCount: source.rows.length,
            verificationDigest: `sha256:${"b".repeat(64)}`,
          };
        },
        async verifyRevision({ source, output }) {
          return {
            output,
            bytes: 124,
            sha256: "c".repeat(64),
            rowCount: source.rows.length,
            verificationDigest: `sha256:${"d".repeat(64)}`,
          };
        },
      },
    });
    const call = caller(session);
    await assert.rejects(
      call("create_workbook", { filename: "plan.xlsx", sheet: "Plan", headers: ["Component"] }),
      (error) => error.code === "result_verification_failed",
    );
    assert.deepEqual(session.snapshot().spreadsheet.workbooks, []);
  });

  it("keeps the legacy spending tool by default and the Excel tools only when selected", async () => {
    const legacy = createSafeLocalSession({
      meetingId: `meeting-legacy-${randomUUID()}`,
      runId: `test-legacy-${randomUUID()}`,
      defaultParticipantId: "participant-1",
      workbook: fakeSpreadsheet(),
    });
    assert.equal(legacy.spreadsheetToolset, "spending_component");
    assert.ok(
      legacy
        .discoverProviderTools()
        .some((tool) => tool.name === "upsert_spending_model_component"),
    );
    assert.equal(legacy.spreadsheetFinalizeArguments(), null);
    assert.throws(
      () => legacy.invokeProviderTool({ name: "write_rows", arguments: {} }),
      (error) => error.code === "provider_tool_not_allowed",
    );
    const excel = excelSession({ spreadsheet: fakeSpreadsheet() });
    assert.throws(
      () =>
        excel.invokeProviderTool({
          name: "upsert_spending_model_component",
          arguments: { filename: "a.xlsx" },
        }),
      (error) => error.code === "provider_tool_not_allowed",
    );
    assert.deepEqual(
      excel.discoverCapabilities().map((capability) => capability.id),
      [
        "create_meeting_summary",
        "create_workbook",
        "list_workbooks",
        "project.search",
        "read_range",
        "upsert_action_item",
        "write_rows",
      ],
    );
  });
});

describe("Excel workbook file on disk", () => {
  const source = {
    schemaVersion: 1,
    sheetName: SHEET,
    headers: ["Component", "Amount", "Notes"],
    rows: [
      ["Base platform", 120000, null],
      ["Usage services", 18.5, "=1+1 is text, not a formula"],
    ],
  };

  it("writes a real XLSX file that ExcelJS reads back cell by cell", async () => {
    const output = `outputs/test-runs/${randomUUID()}/tracker.xlsx`;
    const built = await buildWorkbookRevision({ source, output });
    assert.equal(built.output, output);
    assert.equal(built.rowCount, 2);
    assert.equal(await sha256Of(output), built.sha256);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(resolve(projectRoot, output));
    const sheet = workbook.getWorksheet(SHEET);
    assert.deepEqual(
      [1, 2, 3].map((row) => [1, 2, 3].map((column) => sheet.getCell(row, column).value)),
      [
        ["Component", "Amount", "Notes"],
        ["Base platform", 120000, null],
        ["Usage services", 18.5, "=1+1 is text, not a formula"],
      ],
    );
    assert.equal(sheet.getCell("B2").numFmt, "#,##0.00");
    assert.equal(sheet.getCell("A1").font.bold, true);
    assert.equal(sheet.getCell("C3").formula, undefined);
    assert.equal(sheet.views[0].ySplit, 1);

    const reopened = await verifyWorkbookRevision({ source, output });
    assert.equal(reopened.verificationDigest, built.verificationDigest);
  });

  it("reads back accepted multi-line text exactly, and an Excel escape would not", async () => {
    const accepted = {
      ...source,
      rows: [["Notes", 1, parseCellValue("line one\r\nline two\tend _X0041_ _x004a_")]],
    };
    const output = `outputs/test-runs/${randomUUID()}/tracker.xlsx`;
    const built = await buildWorkbookRevision({ source: accepted, output });
    const reopened = await verifyWorkbookRevision({ source: accepted, output });
    assert.equal(reopened.verificationDigest, built.verificationDigest);

    // The reason _xHHHH_ is refused: the file reads it back as "A".
    const escaped = { ...source, rows: [["Notes", 1, "_x0041_"]] };
    const escapedOutput = `outputs/test-runs/${randomUUID()}/tracker.xlsx`;
    await buildWorkbookRevision({ source: escaped, output: escapedOutput }).catch(() => null);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(resolve(projectRoot, escapedOutput));
    assert.equal(workbook.getWorksheet(SHEET).getCell("C2").value, "A");
  });

  it("refuses to overwrite a revision and rejects a file that does not match its source", async () => {
    const output = `outputs/test-runs/${randomUUID()}/tracker.xlsx`;
    await buildWorkbookRevision({ source, output });
    await assert.rejects(buildWorkbookRevision({ source, output }), /Output already exists/);
    const changed = structuredClone(source);
    changed.rows[1][1] = 20;
    await assert.rejects(
      verifyWorkbookRevision({ source: changed, output }),
      /do not match the controlled input/,
    );
    await assert.rejects(
      verifyWorkbookRevision({ source: { ...source, sheetName: "Other" }, output }),
      /sheet is missing/,
    );
  });
});
