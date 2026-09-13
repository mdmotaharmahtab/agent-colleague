import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_MARKER_FILES = Object.freeze([
  "extension/src/background.js",
  "extension/src/content.js",
  "extension/src/meet-audio-bridge.js",
]);

const SOURCE_MARKER_LITERAL_RE =
  /const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/g;
const NORMALIZED_SOURCE_MARKER = `const SOURCE_MARKER =\n  "sha256:" + "${"0".repeat(64)}";`;

function portablePath(value) {
  return value.split(sep).join("/");
}

export function normalizeMarkerBytes(bytes, sourcePath = "source") {
  const text = Buffer.from(bytes).toString("utf8");
  const markers = [...text.matchAll(SOURCE_MARKER_LITERAL_RE)].map((match) => match[1] || match[2]);
  if (markers.length !== 1) {
    throw new Error(`${sourcePath}: expected exactly one SOURCE_MARKER literal`);
  }
  return {
    bytes: Buffer.from(text.replace(SOURCE_MARKER_LITERAL_RE, NORMALIZED_SOURCE_MARKER), "utf8"),
    embeddedMarker: `sha256:${markers[0]}`,
  };
}

export function markerFromEntries(entries) {
  const hash = createHash("sha256");
  const embeddedMarkers = {};
  for (const entry of [...entries].sort((left, right) => left.path.localeCompare(right.path))) {
    const sourcePath = portablePath(entry.path);
    const normalized = normalizeMarkerBytes(entry.bytes, sourcePath);
    const header = Buffer.from(`${sourcePath}\0${normalized.bytes.length}\0`, "utf8");
    hash.update(header);
    hash.update(normalized.bytes);
    hash.update(Buffer.from([0]));
    embeddedMarkers[sourcePath] = normalized.embeddedMarker;
  }
  return { marker: `sha256:${hash.digest("hex")}`, embeddedMarkers };
}

export function inspectExtensionReloadMarker(projectRoot) {
  const entries = SOURCE_MARKER_FILES.map((sourcePath) => ({
    path: sourcePath,
    bytes: readFileSync(resolve(projectRoot, sourcePath)),
  }));
  const result = markerFromEntries(entries);
  return {
    algorithm: "sha256-framed-normalized-source-marker-v1",
    sourceFiles: SOURCE_MARKER_FILES,
    ...result,
    matches: Object.values(result.embeddedMarkers).every((value) => value === result.marker),
  };
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const projectRoot = resolve(dirname(scriptPath), "..");
  const result = inspectExtensionReloadMarker(projectRoot);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (process.argv.includes("--check") && !result.matches) process.exitCode = 1;
}
