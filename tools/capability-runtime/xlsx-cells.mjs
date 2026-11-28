/**
 * Small ExcelJS helpers shared by the workbook builders: styling a rectangle of
 * cells, and reading a saved sheet back as plain values for verification.
 */

/** Apply the same style properties (font, fill, alignment, ...) to every cell in a rectangle. */
export function styleCells(sheet, { fromRow, toRow, fromColumn, toColumn }, style) {
  for (let row = fromRow; row <= toRow; row += 1) {
    for (let column = fromColumn; column <= toColumn; column += 1) {
      Object.assign(sheet.getCell(row, column), style);
    }
  }
}

function plainValue(cell) {
  const value = cell.value;
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "string") return value;
  // The builders only write text and numbers, so a formula, error, date, or rich
  // text here means the file changed; keep its type so the comparison fails.
  return { unexpected: cell.type };
}

/**
 * Read the sheet from A1 to the last row and column that hold a value, with
 * empty cells as null. Formatting alone does not extend the range, so the
 * result matches exactly what was written.
 */
export function usedValues(sheet) {
  let lastRow = 0;
  let lastColumn = 0;
  sheet.eachRow((row, rowNumber) => {
    row.eachCell((cell, columnNumber) => {
      if (plainValue(cell) === null) return;
      lastRow = Math.max(lastRow, rowNumber);
      lastColumn = Math.max(lastColumn, columnNumber);
    });
  });
  const values = [];
  for (let row = 1; row <= lastRow; row += 1) {
    const cells = [];
    for (let column = 1; column <= lastColumn; column += 1) {
      cells.push(plainValue(sheet.getCell(row, column)));
    }
    values.push(cells);
  }
  return values;
}
