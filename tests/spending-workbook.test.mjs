import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  validatePersistedWorkbookContent,
  validateSpendingWorkbookInput,
  writeWorkbookExclusively,
} from "../tools/capability-runtime/build-spending-workbook.mjs";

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

describe("UN-276 spending workbook input", () => {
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
