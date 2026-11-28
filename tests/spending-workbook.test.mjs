import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import ExcelJS from "exceljs";

import {
  buildSpendingWorkbookRevision,
  validatePersistedWorkbookContent,
  verifySpendingWorkbookRevision,
  validateSpendingWorkbookInput,
} from "../tools/capability-runtime/build-spending-workbook.mjs";
import { writeWorkbookExclusively } from "../tools/capability-runtime/workbook-files.mjs";

const fixture = {
  schemaVersion: 1,
  title: "Spending model structure",
  context: "Controlled fixture.",
  rows: [
    {
      structureId: "SM-001",
      component: "Usage services",
      costBasis: "Per active user",
      amount: 18.5,
      currency: "USD",
      notes: "Corrected value.",
    },
  ],
};

describe("spending workbook input", () => {
  it("preserves typed amounts and the corrected final row", () => {
    const validated = validateSpendingWorkbookInput(fixture);
    assert.equal(validated.rows[0].amount, 18.5);
    assert.equal(typeof validated.rows[0].amount, "number");
    assert.equal(validated.rows[0].structureId, "SM-001");
  });

  it("rejects duplicate ids, negative amounts, and untrimmed text", () => {
    assert.throws(
      () =>
        validateSpendingWorkbookInput({
          ...fixture,
          rows: [fixture.rows[0], { ...fixture.rows[0] }],
        }),
      /duplicate or malformed/,
    );
    assert.throws(
      () =>
        validateSpendingWorkbookInput({
          ...fixture,
          rows: [{ ...fixture.rows[0], amount: -1 }],
        }),
      /amount is invalid/,
    );
    assert.throws(
      () => validateSpendingWorkbookInput({ ...fixture, title: " padded " }),
      /title is invalid/,
    );
  });

  it("verifies the exact saved extent, title, headers, table, and rows", () => {
    const content = {
      usedValues: [
        [fixture.title, null, null, null, null, null],
        [fixture.context, null, null, null, null, null],
        [null, null, null, null, null, null],
        ["Structure ID", "Component", "Cost basis", "Amount", "Currency", "Notes"],
        ["SM-001", "Usage services", "Per active user", 18.5, "USD", "Corrected value."],
      ],
      tables: [
        {
          name: "SpendingStructure",
          headers: [["Structure ID", "Component", "Cost basis", "Amount", "Currency", "Notes"]],
        },
      ],
    };
    assert.deepEqual(validatePersistedWorkbookContent(content, fixture).structureIds, ["SM-001"]);
    const extraRow = structuredClone(content);
    extraRow.usedValues.push([...extraRow.usedValues[4]]);
    assert.throws(() => validatePersistedWorkbookContent(extraRow, fixture), /exact used extent/);
    const wrongTitle = structuredClone(content);
    wrongTitle.usedValues[0][0] = "Other title";
    assert.throws(() => validatePersistedWorkbookContent(wrongTitle, fixture), /exact used extent/);
    const wrongHeader = structuredClone(content);
    wrongHeader.tables[0].headers[0][0] = "ID";
    assert.throws(
      () => validatePersistedWorkbookContent(wrongHeader, fixture),
      /table identity or headers/,
    );
  });

  it("claims workbook output with one exclusive writer under concurrency", async () => {
    let claimed = false;
    const writer = async (_path, _bytes, options) => {
      await Promise.resolve();
      assert.equal(options.flag, "wx");
      if (claimed) {
        const error = new Error("exists");
        error.code = "EEXIST";
        throw error;
      }
      claimed = true;
    };
    const outcomes = await Promise.allSettled([
      writeWorkbookExclusively("artifact.xlsx", new Uint8Array([1]), writer),
      writeWorkbookExclusively("artifact.xlsx", new Uint8Array([2]), writer),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    assert.equal(rejected.reason.code, "output_exists");
  });
});

describe("spending workbook file on disk", () => {
  const source = {
    ...fixture,
    sheetName: "Spending model",
    rows: [
      ...fixture.rows,
      {
        structureId: "SM-002",
        component: "Implementation",
        costBasis: "One-off",
        amount: 45000,
        currency: "USD",
        notes: "",
      },
    ],
  };

  it("writes a real XLSX file that ExcelJS reads back with its title, table, and rows", async () => {
    const output = `outputs/test-runs/${randomUUID()}/spending-model.xlsx`;
    const built = await buildSpendingWorkbookRevision({ source, output });
    assert.equal(built.output, output);
    assert.equal(built.rowCount, 2);
    assert.match(built.sha256, /^[a-f0-9]{64}$/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(resolve(import.meta.dirname, "..", output));
    const sheet = workbook.getWorksheet("Spending model");
    assert.equal(sheet.getCell("A1").value, "Spending model structure");
    assert.equal(sheet.getCell("A2").value, "Controlled fixture.");
    assert.equal(sheet.getCell("A3").value, null);
    assert.deepEqual(sheet.getRow(4).values.slice(1), [
      "Structure ID",
      "Component",
      "Cost basis",
      "Amount",
      "Currency",
      "Notes",
    ]);
    assert.deepEqual(sheet.getRow(5).values.slice(1), [
      "SM-001",
      "Usage services",
      "Per active user",
      18.5,
      "USD",
      "Corrected value.",
    ]);
    assert.equal(sheet.getCell("D6").value, 45000);
    assert.equal(sheet.getCell("D6").numFmt, "#,##0.00");
    assert.equal(sheet.getCell("F6").value, "");
    assert.deepEqual(
      sheet.getTables().map(({ table }) => [table.name, table.tableRef]),
      [["SpendingStructure", "A4:F6"]],
    );
    assert.equal(sheet.views[0].ySplit, 4);

    const reopened = await verifySpendingWorkbookRevision({ source, output });
    assert.equal(reopened.verificationDigest, built.verificationDigest);
  });

  it("refuses to overwrite a revision and rejects a file that does not match its source", async () => {
    const output = `outputs/test-runs/${randomUUID()}/spending-model.xlsx`;
    await buildSpendingWorkbookRevision({ source, output });
    await assert.rejects(
      buildSpendingWorkbookRevision({ source, output }),
      /Output already exists/,
    );
    const corrected = structuredClone(source);
    corrected.rows[0].amount = 20;
    await assert.rejects(
      verifySpendingWorkbookRevision({ source: corrected, output }),
      /do not match the controlled input/,
    );
    await assert.rejects(
      buildSpendingWorkbookRevision({ source, output: "elsewhere/spending-model.xlsx" }),
      /below outputs/,
    );
  });
});
