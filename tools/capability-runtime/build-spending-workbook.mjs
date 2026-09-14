import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(import.meta.dirname, "../..");
const outputRoot = resolve(projectRoot, "outputs");
const runtimeRoot = resolve(projectRoot, ".local", "artifact-runtime");
const runtimeRequire = createRequire(pathToFileURL(resolve(runtimeRoot, "runtime.cjs")));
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
    if (!value || !["--input", "--output", "--preview", "--mode"].includes(name)) {
      fail("Use --input, --output, and optional --preview/--mode path/value pairs");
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

function artifactPaths(output, preview) {
  const outputPath = resolve(projectRoot, output);
  const previewPath = preview ? resolve(projectRoot, preview) : null;
  if (
    !contained(outputRoot, outputPath) ||
    outputPath === outputRoot ||
    !outputPath.endsWith(".xlsx")
  ) {
    fail("Output must be an XLSX file below outputs/");
  }
  if (
    previewPath &&
    (!contained(outputRoot, previewPath) ||
      previewPath === outputRoot ||
      !previewPath.endsWith(".png"))
  ) {
    fail("Preview must be a PNG file below outputs/");
  }
  return { outputPath, previewPath };
}

function workbookPaths(input, output, preview) {
  const inputPath = resolve(projectRoot, input);
  if (!contained(projectRoot, inputPath) || !inputPath.endsWith(".json")) {
    fail("Input must be a project JSON file");
  }
  return { inputPath, ...artifactPaths(output, preview) };
}

async function loadSource(inputPath) {
  return validateSpendingWorkbookInput(
    JSON.parse((await readFile(inputPath, "utf8")).replace(/^\uFEFF/, "")),
  );
}

async function inspectWorkbook(workbook, source) {
  const inspection = await workbook.inspect({
    kind: "table",
    range: `${source.sheetName}!A1:F${4 + source.rows.length}`,
    include: "values,formulas",
    tableMaxRows: 20,
    tableMaxCols: 8,
    maxChars: 6000,
  });
  const errors = await workbook.inspect({
    kind: "match",
    searchTerm: "#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!",
    options: { useRegex: true, maxResults: 50 },
    summary: "final formula error scan",
    maxChars: 3000,
  });
  if (/"count"\s*:\s*[1-9]/.test(errors.ndjson)) fail("Workbook contains formula errors");
  return { inspection, errors };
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
  const sheet = workbook.worksheets.getItem(source.sheetName);
  const tables = sheet.tables.items.map((table) => ({
    name: table.name,
    headers: table.getHeaderRowRange().values,
  }));
  return validatePersistedWorkbookContent(
    { usedValues: sheet.getUsedRange().values, tables },
    source,
  );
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

async function savePreview(workbook, source, previewPath) {
  if (!previewPath) return;
  const rendered = await workbook.render({
    sheetName: source.sheetName,
    range: `A1:F${4 + source.rows.length}`,
    scale: 2,
    format: "png",
  });
  await writeFile(previewPath, new Uint8Array(await rendered.arrayBuffer()), { flag: "wx" });
}

async function artifactRuntime() {
  const artifactEntry = runtimeRequire.resolve("@oai/artifact-tool");
  return import(pathToFileURL(artifactEntry).href);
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

async function createWorkbook(source) {
  const { Workbook } = await artifactRuntime();
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add(source.sheetName);
  sheet.showGridLines = false;
  sheet.getRange("A1:F1").values = [[source.title, null, null, null, null, null]];
  sheet.getRange("A2:F2").values = [[source.context, null, null, null, null, null]];
  sheet.getRange("A4:F4").values = [[...WORKBOOK_HEADERS]];
  sheet.getRange(`A5:F${4 + source.rows.length}`).values = source.rows.map((row) => [
    row.structureId,
    row.component,
    row.costBasis,
    row.amount,
    row.currency,
    row.notes,
  ]);
  const used = sheet.getRange(`A1:F${4 + source.rows.length}`);
  used.format.font = { name: "Arial", size: 10, color: "#1F2937" };
  sheet.getRange("A1:F1").format.font = {
    name: "Arial",
    size: 14,
    bold: true,
    color: "#111827",
  };
  sheet.getRange("A2:F2").format.font = {
    name: "Arial",
    size: 10,
    italic: true,
    color: "#4B5563",
  };
  sheet.getRange("A4:F4").format = {
    fill: "#1F4E78",
    font: { name: "Arial", size: 10, bold: true, color: "#FFFFFF" },
    horizontalAlignment: "center",
    verticalAlignment: "center",
    borders: { preset: "inside", style: "thin", color: "#FFFFFF" },
  };
  sheet.getRange(`D5:D${4 + source.rows.length}`).format.numberFormat = "#,##0.00";
  sheet.getRange(`D5:E${4 + source.rows.length}`).format.horizontalAlignment = "right";
  sheet.getRange(`A5:C${4 + source.rows.length}`).format.verticalAlignment = "top";
  sheet.getRange(`F5:F${4 + source.rows.length}`).format.wrapText = true;
  const finalRow = 4 + source.rows.length;
  sheet.getRange(`A1:A${finalRow}`).format.columnWidth = 15;
  sheet.getRange(`B1:B${finalRow}`).format.columnWidth = 24;
  sheet.getRange(`C1:C${finalRow}`).format.columnWidth = 20;
  sheet.getRange(`D1:D${finalRow}`).format.columnWidth = 14;
  sheet.getRange(`E1:E${finalRow}`).format.columnWidth = 10;
  sheet.getRange(`F1:F${finalRow}`).format.columnWidth = 38;
  sheet.getRange("A4:F4").format.rowHeight = 24;
  sheet.getRange(`A5:F${finalRow}`).format.rowHeight = 30;
  sheet.freezePanes.freezeRows(4);
  const table = sheet.tables.add(`A4:F${4 + source.rows.length}`, true, "SpendingStructure");
  table.style = "TableStyleMedium2";
  return workbook;
}

async function exportedWorkbookBytes(exported) {
  if (exported?.data instanceof Uint8Array) return exported.data;
  if (typeof exported?.arrayBuffer === "function") {
    return new Uint8Array(await exported.arrayBuffer());
  }
  fail("Workbook export did not return writable XLSX bytes");
}

async function persistWorkbookRevision({ source, outputPath, previewPath }) {
  const { SpreadsheetFile } = await artifactRuntime();
  const workbook = await createWorkbook(source);
  await mkdir(dirname(outputPath), { recursive: true });
  const exported = await SpreadsheetFile.exportXlsx(workbook);
  await writeWorkbookExclusively(outputPath, await exportedWorkbookBytes(exported));
  const verified = await inspectPersistedWorkbook({ source, outputPath, previewPath });
  return verified;
}

async function inspectPersistedWorkbook({ source, outputPath, previewPath = null }) {
  const { FileBlob, SpreadsheetFile } = await artifactRuntime();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(outputPath));
  const verification = verifyWorkbookContent(workbook, source);
  const { inspection, errors } = await inspectWorkbook(workbook, source);
  await savePreview(workbook, source, previewPath);
  return {
    ...(await artifactMetadata(outputPath, source, verification)),
    preview: previewPath ? portableProjectPath(previewPath) : null,
    inspection: inspection.ndjson,
    formulaErrors: errors.ndjson,
  };
}

/** Build one immutable XLSX revision from an in-memory, validated source. */
export async function buildSpendingWorkbookRevision({ source: rawSource, output, preview = null }) {
  const source = validateSpendingWorkbookInput(rawSource);
  const { outputPath, previewPath } = artifactPaths(output, preview);
  await mustNotExist(outputPath, "Output");
  if (previewPath) await mustNotExist(previewPath, "Preview");
  return persistWorkbookRevision({ source, outputPath, previewPath });
}

/** Reopen and verify the exact saved XLSX revision against its expected source. */
export async function verifySpendingWorkbookRevision({ source: rawSource, output }) {
  const source = validateSpendingWorkbookInput(rawSource);
  const { outputPath } = artifactPaths(output, null);
  await access(outputPath);
  return inspectPersistedWorkbook({ source, outputPath });
}

export async function buildSpendingWorkbook({ input, output, preview = null }) {
  const { inputPath, outputPath, previewPath } = workbookPaths(input, output, preview);
  const source = await loadSource(inputPath);
  await mustNotExist(outputPath, "Output");
  if (previewPath) await mustNotExist(previewPath, "Preview");
  const result = await persistWorkbookRevision({ source, outputPath, previewPath });
  return {
    output: result.output,
    preview: result.preview,
    rowCount: result.rowCount,
    inspection: result.inspection,
    formulaErrors: result.formulaErrors,
  };
}

export async function verifyExistingSpendingWorkbook({ input, output, preview }) {
  const { inputPath, outputPath, previewPath } = workbookPaths(input, output, preview);
  await access(outputPath);
  if (previewPath) await mustNotExist(previewPath, "Preview");
  const source = await loadSource(inputPath);
  const result = await inspectPersistedWorkbook({ source, outputPath, previewPath });
  return {
    output: result.output,
    preview: result.preview,
    rowCount: result.rowCount,
    inspection: result.inspection,
    formulaErrors: result.formulaErrors,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  const options = {
    input: args["--input"],
    output: args["--output"],
    preview: args["--preview"] || null,
  };
  const result =
    args["--mode"] === "verify-existing"
      ? await verifyExistingSpendingWorkbook(options)
      : await buildSpendingWorkbook(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = 0;
}
