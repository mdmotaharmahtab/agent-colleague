// File handling shared by the workbook builders: where a workbook may be
// written, writing it without replacing an existing revision, and the
// project-relative path its receipt names.

import { access, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const projectRoot = resolve(import.meta.dirname, "../..");
const outputRoot = resolve(projectRoot, "outputs");

export function fail(message) {
  throw new Error(message);
}

export function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function contained(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

export function artifactPath(output) {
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

export async function mustNotExist(path) {
  try {
    await access(path);
    fail("Output already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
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

export function portableProjectPath(path) {
  return relative(projectRoot, path).split(sep).join("/");
}
