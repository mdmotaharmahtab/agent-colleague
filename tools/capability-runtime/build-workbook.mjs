import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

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
const runtimeRoot = resolve(projectRoot, ".local", "artifact-runtime");
const runtimeRequire = createRequire(pathToFileURL(resolve(runtimeRoot, "runtime.cjs")));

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

export function columnLetter(index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_WORKBOOK_COLUMNS) {
    fail("Column index is out of range");
  }
  return String.fromCharCode(65 + index);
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

async function artifactRuntime() {
  const artifactEntry = runtimeRequire.resolve("@oai/artifact-tool");
  return import(pathToFileURL(artifactEntry).href);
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

async function createWorkbook(source) {
  const { Workbook } = await artifactRuntime();
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add(source.sheetName);
  sheet.showGridLines = false;
  const lastColumn = columnLetter(source.headers.length - 1);
  const finalRow = 1 + source.rows.length;
  sheet.getRange(`A1:${lastColumn}1`).values = [[...source.headers]];
  if (source.rows.length) {
    sheet.getRange(`A2:${lastColumn}${finalRow}`).values = source.rows.map((row) => [...row]);
  }
  const used = sheet.getRange(`A1:${lastColumn}${finalRow}`);
  used.format.font = { name: "Arial", size: 10, color: "#1F2937" };
  used.format.verticalAlignment = "top";
  sheet.getRange(`A1:${lastColumn}1`).format = {
    fill: "#1F4E78",
    font: { name: "Arial", size: 10, bold: true, color: "#FFFFFF" },
    horizontalAlignment: "center",
    verticalAlignment: "center",
  };
  numericColumns(source).forEach((numeric, column) => {
    if (!numeric) return;
    const letter = columnLetter(column);
    const range = sheet.getRange(`${letter}2:${letter}${finalRow}`);
    range.format.numberFormat = "#,##0.00";
    range.format.horizontalAlignment = "right";
  });
  for (let column = 0; column < source.headers.length; column += 1) {
    const letter = columnLetter(column);
    sheet.getRange(`${letter}1:${letter}${finalRow}`).format.columnWidth = 22;
  }
  sheet.getRange(`A1:${lastColumn}1`).format.rowHeight = 24;
  sheet.freezePanes.freezeRows(1);
  return workbook;
}

async function exportedWorkbookBytes(exported) {
  if (exported?.data instanceof Uint8Array) return exported.data;
  if (typeof exported?.arrayBuffer === "function") {
    return new Uint8Array(await exported.arrayBuffer());
  }
  fail("Workbook export did not return writable XLSX bytes");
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
  const { FileBlob, SpreadsheetFile } = await artifactRuntime();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(outputPath));
  const sheet = workbook.worksheets.getItem(source.sheetName);
  const verification = validatePersistedWorkbookContent(
    { usedValues: sheet.getUsedRange().values },
    source,
  );
  return artifactMetadata(outputPath, source, verification);
}

/** Build one immutable XLSX revision from an in-memory, validated source. */
export async function buildWorkbookRevision({ source: rawSource, output }) {
  const source = validateWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await mustNotExist(outputPath);
  const { SpreadsheetFile } = await artifactRuntime();
  const workbook = await createWorkbook(source);
  await mkdir(dirname(outputPath), { recursive: true });
  const exported = await SpreadsheetFile.exportXlsx(workbook);
  await writeWorkbookExclusively(outputPath, await exportedWorkbookBytes(exported));
  return inspectPersistedWorkbook({ source, outputPath });
}

/** Reopen and verify the exact saved XLSX revision against its expected source. */
export async function verifyWorkbookRevision({ source: rawSource, output }) {
  const source = validateWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await access(outputPath);
  return inspectPersistedWorkbook({ source, outputPath });
}
