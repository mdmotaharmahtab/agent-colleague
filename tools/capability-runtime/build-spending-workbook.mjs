import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import ExcelJS from "exceljs";

import { styleCells, usedValues } from "./xlsx-cells.mjs";

const projectRoot = resolve(import.meta.dirname, "../..");
const outputRoot = resolve(projectRoot, "outputs");
const WORKBOOK_HEADERS = Object.freeze([
  "Structure ID",
  "Component",
  "Cost basis",
  "Amount",
  "Currency",
  "Notes",
]);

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

function text(value, label, maximum) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > maximum
  ) {
    fail(`${label} is invalid`);
  }
  return value;
}

function sheetName(value) {
  const name = text(value, "sheetName", 31);
  if (/[\\/?:*[\]]/.test(name) || name.includes("'")) {
    fail("sheetName is invalid");
  }
  return name;
}

export function validateSpendingWorkbookInput(raw) {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.rows) || !raw.rows.length) {
    fail("Workbook input is invalid");
  }
  const seen = new Set();
  const rows = raw.rows.map((row, index) => {
    if (!isRecord(row)) fail(`rows[${index}] is invalid`);
    const structureId = text(row.structureId, `rows[${index}].structureId`, 40);
    if (!/^[A-Z][A-Z0-9-]{1,39}$/.test(structureId) || seen.has(structureId)) {
      fail(`rows[${index}].structureId is duplicate or malformed`);
    }
    seen.add(structureId);
    if (!Number.isFinite(row.amount) || row.amount < 0 || row.amount > 1_000_000_000) {
      fail(`rows[${index}].amount is invalid`);
    }
    return Object.freeze({
      structureId,
      component: text(row.component, `rows[${index}].component`, 100),
      costBasis: text(row.costBasis, `rows[${index}].costBasis`, 80),
      amount: row.amount,
      currency: text(row.currency, `rows[${index}].currency`, 3),
      notes: typeof row.notes === "string" ? row.notes.trim().slice(0, 300) : "",
    });
  });
  return Object.freeze({
    schemaVersion: 1,
    title: text(raw.title, "title", 120),
    context: text(raw.context, "context", 240),
    sheetName: sheetName(raw.sheetName ?? "Spending model"),
    rows,
  });
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!value || !["--input", "--output", "--mode"].includes(name)) {
      fail("Use --input, --output, and optional --mode path/value pairs");
    }
    if (result[name]) fail(`${name} may be supplied only once`);
    result[name] = value;
  }
  if (!result["--input"] || !result["--output"]) fail("--input and --output are required");
  if (result["--mode"] && !["create", "verify-existing"].includes(result["--mode"])) {
    fail("--mode must be create or verify-existing");
  }
  return result;
}

async function mustNotExist(path, label) {
  try {
    await access(path);
    fail(`${label} already exists`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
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

function workbookPaths(input, output) {
  const inputPath = resolve(projectRoot, input);
  if (!contained(projectRoot, inputPath) || !inputPath.endsWith(".json")) {
    fail("Input must be a project JSON file");
  }
  return { inputPath, outputPath: artifactPath(output) };
}

async function loadSource(inputPath) {
  return validateSpendingWorkbookInput(
    JSON.parse((await readFile(inputPath, "utf8")).replace(/^\uFEFF/, "")),
  );
}

function expectedWorkbookValues(source) {
  return [
    [source.title, null, null, null, null, null],
    [source.context, null, null, null, null, null],
    [null, null, null, null, null, null],
    [...WORKBOOK_HEADERS],
    ...source.rows.map((row) => [
      row.structureId,
      row.component,
      row.costBasis,
      row.amount,
      row.currency,
      row.notes,
    ]),
  ];
}

export function validatePersistedWorkbookContent(rawContent, rawSource) {
  const source = validateSpendingWorkbookInput(rawSource);
  if (!isRecord(rawContent) || !Array.isArray(rawContent.usedValues)) {
    fail("Saved workbook content is invalid");
  }
  if (JSON.stringify(rawContent.usedValues) !== JSON.stringify(expectedWorkbookValues(source))) {
    fail("Saved workbook values or exact used extent do not match the controlled input");
  }
  if (
    !Array.isArray(rawContent.tables) ||
    rawContent.tables.length !== 1 ||
    rawContent.tables[0]?.name !== "SpendingStructure" ||
    JSON.stringify(rawContent.tables[0]?.headers) !== JSON.stringify([WORKBOOK_HEADERS])
  ) {
    fail("Saved workbook table identity or headers do not match");
  }
  return { rowCount: source.rows.length, structureIds: source.rows.map((row) => row.structureId) };
}

function verifyWorkbookContent(workbook, source) {
  const sheet = workbook.getWorksheet(source.sheetName);
  if (!sheet) fail("Saved workbook sheet is missing");
  const tables = sheet.getTables().map(({ table }) => ({
    name: table.name,
    headers: [table.columns.map((column) => column.name)],
  }));
  return validatePersistedWorkbookContent({ usedValues: usedValues(sheet), tables }, source);
}

export async function writeWorkbookExclusively(path, bytes, writer = writeFile) {
  try {
    await writer(path, bytes, { flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") {
      const conflict = new Error("Workbook output already exists");
      conflict.code = "output_exists";
      throw conflict;
    }
    throw error;
  }
}

function portableProjectPath(path) {
  return relative(projectRoot, path).split(sep).join("/");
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
        structureIds: verification.structureIds,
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

function createWorkbook(source) {
  const finalRow = 4 + source.rows.length;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(source.sheetName, {
    views: [{ state: "frozen", ySplit: 4, showGridLines: false }],
  });
  sheet.getCell("A1").value = source.title;
  sheet.getCell("A2").value = source.context;
  // The table writes its own header row (row 4) and data rows below it.
  sheet.addTable({
    name: "SpendingStructure",
    ref: "A4",
    headerRow: true,
    style: { theme: "TableStyleMedium2", showRowStripes: true },
    columns: WORKBOOK_HEADERS.map((name) => ({ name })),
    rows: source.rows.map((row) => [
      row.structureId,
      row.component,
      row.costBasis,
      row.amount,
      row.currency,
      row.notes,
    ]),
  });
  const cells = (fromRow, toRow, fromColumn, toColumn) => ({
    fromRow,
    toRow,
    fromColumn,
    toColumn,
  });
  const white = { argb: "FFFFFFFF" };
  styleCells(sheet, cells(1, finalRow, 1, 6), {
    font: { name: "Arial", size: 10, color: { argb: "FF1F2937" } },
  });
  styleCells(sheet, cells(1, 1, 1, 6), {
    font: { name: "Arial", size: 14, bold: true, color: { argb: "FF111827" } },
  });
  styleCells(sheet, cells(2, 2, 1, 6), {
    font: { name: "Arial", size: 10, italic: true, color: { argb: "FF4B5563" } },
  });
  styleCells(sheet, cells(4, 4, 1, 6), {
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } },
    font: { name: "Arial", size: 10, bold: true, color: white },
    alignment: { horizontal: "center", vertical: "middle" },
  });
  // Thin white lines between the header cells, not around the outside.
  styleCells(sheet, cells(4, 4, 1, 5), { border: { right: { style: "thin", color: white } } });
  styleCells(sheet, cells(5, finalRow, 4, 4), { numFmt: "#,##0.00" });
  styleCells(sheet, cells(5, finalRow, 4, 5), { alignment: { horizontal: "right" } });
  styleCells(sheet, cells(5, finalRow, 1, 3), { alignment: { vertical: "top" } });
  styleCells(sheet, cells(5, finalRow, 6, 6), { alignment: { wrapText: true } });
  [15, 24, 20, 14, 10, 38].forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
  sheet.getRow(4).height = 24;
  for (let row = 5; row <= finalRow; row += 1) sheet.getRow(row).height = 30;
  return workbook;
}

async function persistWorkbookRevision({ source, outputPath }) {
  const bytes = await createWorkbook(source).xlsx.writeBuffer();
  await mkdir(dirname(outputPath), { recursive: true });
  await writeWorkbookExclusively(outputPath, bytes);
  return inspectPersistedWorkbook({ source, outputPath });
}

async function inspectPersistedWorkbook({ source, outputPath }) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(outputPath);
  const verification = verifyWorkbookContent(workbook, source);
  return artifactMetadata(outputPath, source, verification);
}

/** Build one immutable XLSX revision from an in-memory, validated source. */
export async function buildSpendingWorkbookRevision({ source: rawSource, output }) {
  const source = validateSpendingWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await mustNotExist(outputPath, "Output");
  return persistWorkbookRevision({ source, outputPath });
}

/** Reopen and verify the exact saved XLSX revision against its expected source. */
export async function verifySpendingWorkbookRevision({ source: rawSource, output }) {
  const source = validateSpendingWorkbookInput(rawSource);
  const outputPath = artifactPath(output);
  await access(outputPath);
  return inspectPersistedWorkbook({ source, outputPath });
}

export async function buildSpendingWorkbook({ input, output }) {
  const { inputPath, outputPath } = workbookPaths(input, output);
  const source = await loadSource(inputPath);
  await mustNotExist(outputPath, "Output");
  const result = await persistWorkbookRevision({ source, outputPath });
  return { output: result.output, rowCount: result.rowCount };
}

export async function verifyExistingSpendingWorkbook({ input, output }) {
  const { inputPath, outputPath } = workbookPaths(input, output);
  await access(outputPath);
  const source = await loadSource(inputPath);
  const result = await inspectPersistedWorkbook({ source, outputPath });
  return { output: result.output, rowCount: result.rowCount };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  const options = { input: args["--input"], output: args["--output"] };
  const result =
    args["--mode"] === "verify-existing"
      ? await verifyExistingSpendingWorkbook(options)
      : await buildSpendingWorkbook(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = 0;
}
