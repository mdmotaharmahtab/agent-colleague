import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import ExcelJS from "exceljs";

import { styleCells, usedValues } from "./xlsx-cells.mjs";

/**
 * Generic immutable XLSX writer for the Excel workbook toolset.
 *
 * It knows nothing about spending models: a revision is one sheet, one header
 * row, and zero or more data rows of text or numbers. Every revision is a new
 * file below `outputs/`, written exclusively, then reopened and compared cell
 * by cell against the exact in-memory source before it is reported as saved.
 */

const projectRoot = resolve(import.meta.dirname, "../..");
const outputRoot = resolve(projectRoot, "outputs");

export const MAX_WORKBOOK_COLUMNS = 12;
export const MAX_WORKBOOK_ROWS = 200;
export const MAX_HEADER_LENGTH = 40;
export const MAX_CELL_TEXT_LENGTH = 300;
export const MAX_CELL_NUMBER = 1_000_000_000_000;

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function contained(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function normalizedHeaderKey(value) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function headerText(value, label) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    value.length > MAX_HEADER_LENGTH
  ) {
    fail(`${label} is invalid`);
  }
  return value;
}

function sheetNameOf(value) {
  if (typeof value !== "string" || value !== value.trim() || !value || value.length > 31) {
    fail("sheetName is invalid");
  }
  if (/[\\/?:*[\]]/.test(value) || value.includes("'")) fail("sheetName is invalid");
  return value;
}

function cellValue(value, label) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_CELL_NUMBER) fail(`${label} is invalid`);
    return value;
  }
  if (typeof value !== "string" || value.length > MAX_CELL_TEXT_LENGTH) {
    fail(`${label} is invalid`);
  }
  return value;
}

/** Validate one workbook revision source: a sheet, a header row, and its data rows. */
export function validateWorkbookInput(raw) {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.headers)) {
    fail("Workbook input is invalid");
  }
  if (!raw.headers.length || raw.headers.length > MAX_WORKBOOK_COLUMNS) {
    fail("Workbook headers must be between 1 and 12 columns");
  }
  const headers = raw.headers.map((header, index) => headerText(header, `headers[${index}]`));
  const headerKeys = new Set(headers.map(normalizedHeaderKey));
  if (headerKeys.size !== headers.length || headerKeys.has("")) {
    fail("Workbook headers must be distinct");
  }
  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  if (rawRows.length > MAX_WORKBOOK_ROWS) fail("Workbook has too many rows");
  const rows = rawRows.map((row, index) => {
    if (!Array.isArray(row) || row.length !== headers.length) fail(`rows[${index}] is invalid`);
    const cells = row.map((value, column) => cellValue(value, `rows[${index}][${column}]`));
    if (cells.every((value) => value === null)) fail(`rows[${index}] is empty`);
    return Object.freeze(cells);
  });
  return Object.freeze({
    schemaVersion: 1,
    sheetName: sheetNameOf(raw.sheetName),
    headers: Object.freeze(headers),
    rows: Object.freeze(rows),
  });
}

function expectedWorkbookValues(source) {
  return [[...source.headers], ...source.rows.map((row) => [...row])];
}

/** Compare the reopened workbook content against the controlled source. */
export function validatePersistedWorkbookContent(rawContent, rawSource) {
  const source = validateWorkbookInput(rawSource);
  if (!isRecord(rawContent) || !Array.isArray(rawContent.usedValues)) {
    fail("Saved workbook content is invalid");
  }
  if (JSON.stringify(rawContent.usedValues) !== JSON.stringify(expectedWorkbookValues(source))) {
    fail("Saved workbook values or exact used extent do not match the controlled input");
  }
  return { rowCount: source.rows.length, headers: [...source.headers] };
}

function artifactPath(output) {
  const outputPath = resolve(projectRoot, output);
  if (
    !contained(outputRoot, outputPath) ||
    outputPath === outputRoot ||
    !outputPath.endsWith(".xlsx")
  ) {
    fail("Output must be an XLSX file below outputs/");
  }
  return outputPath;
}

async function mustNotExist(path) {
  try {
    await access(path);
    fail("Output already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function portableProjectPath(path) {
  return relative(projectRoot, path).split(sep).join("/");
}

function numericColumns(source) {
  return source.headers.map(
    (_header, column) =>
      source.rows.length > 0 &&
      source.rows.every((row) => row[column] === null || typeof row[column] === "number"),
  );
}

function createWorkbook(source) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(source.sheetName, {
    views: [{ state: "frozen", ySplit: 1, showGridLines: false }],
  });
  sheet.addRows([[...source.headers], ...source.rows.map((row) => [...row])]);
  const lastColumn = source.headers.length;
  const finalRow = 1 + source.rows.length;
  styleCells(
    sheet,
    { fromRow: 1, toRow: finalRow, fromColumn: 1, toColumn: lastColumn },
    {
      font: { name: "Arial", size: 10, color: { argb: "FF1F2937" } },
      alignment: { vertical: "top" },
    },
  );
  styleCells(
    sheet,
    { fromRow: 1, toRow: 1, fromColumn: 1, toColumn: lastColumn },
    {
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } },
      font: { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } },
      alignment: { horizontal: "center", vertical: "middle" },
    },
  );
  numericColumns(source).forEach((numeric, column) => {
    if (!numeric) return;
    styleCells(
      sheet,
      { fromRow: 2, toRow: finalRow, fromColumn: column + 1, toColumn: column + 1 },
      { numFmt: "#,##0.00", alignment: { horizontal: "right", vertical: "top" } },
    );
  });
  for (let column = 1; column <= lastColumn; column += 1) sheet.getColumn(column).width = 22;
  sheet.getRow(1).height = 24;
  return workbook;
}

async function writeWorkbookExclusively(path, bytes) {
  try {
    await writeFile(path, bytes, { flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") {
      const conflict = new Error("Workbook output already exists");
      conflict.code = "output_exists";
      throw conflict;
    }
    throw error;
  }
}

async function artifactMetadata(outputPath, source, verification) {
  const bytes = await readFile(outputPath);
  const output = portableProjectPath(outputPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const info = await stat(outputPath);
  if (!info.isFile() || info.size !== bytes.byteLength) fail("Saved workbook bytes are invalid");
  const verificationDigest = `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        output,
        bytes: bytes.byteLength,
        sha256,
        rowCount: verification.rowCount,
        headers: verification.headers,
        source,
      }),
    )
    .digest("hex")}`;
  return {
    output,
    bytes: bytes.byteLength,
    sha256,
    rowCount: verification.rowCount,
    verificationDigest,
  };
}

async function inspectPersistedWorkbook({ source, outputPath }) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(outputPath);
  const sheet = workbook.getWorksheet(source.sheetName);
  if (!sheet) fail("Saved workbook sheet is missing");
  const verification = validatePersistedWorkbookContent({ usedValues: usedValues(sheet) }, source);
  return artifactMetadata(outputPath, source, verification);
}

/** Build one immutable XLSX revision from an in-memory, validated source. */
export async function buildWorkbookRevision({ source: rawSource, output }) {
  const source = validateWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await mustNotExist(outputPath);
  const bytes = await createWorkbook(source).xlsx.writeBuffer();
  await mkdir(dirname(outputPath), { recursive: true });
  await writeWorkbookExclusively(outputPath, bytes);
  return inspectPersistedWorkbook({ source, outputPath });
}

/** Reopen and verify the exact saved XLSX revision against its expected source. */
export async function verifyWorkbookRevision({ source: rawSource, output }) {
  const source = validateWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await access(outputPath);
  return inspectPersistedWorkbook({ source, outputPath });
}
