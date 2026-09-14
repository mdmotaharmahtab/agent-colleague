import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_MARKER_FILES = Object.freeze([
  "extension/manifest.json",
  "extension/icons/icon-16.png",
  "extension/icons/icon-32.png",
  "extension/icons/icon-48.png",
  "extension/icons/icon-128.png",
  "extension/src/action-state.js",
  "extension/src/action/relay.js",
  "extension/src/audio.js",
  "extension/src/background.js",
  "extension/src/content.js",
  "extension/src/meet-audio-bridge.js",
  "extension/src/meet.js",
  "extension/src/offscreen.html",
  "extension/src/offscreen.js",
  "extension/src/popup.css",
  "extension/src/popup.html",
  "extension/src/popup.js",
  "extension/src/stt/assemblyai.js",
  "extension/src/stt/deepgram.js",
  "extension/src/stt/openai.js",
  "extension/src/stt/state.js",
  "extension/src/transcript.js",
]);

export const SOURCE_MARKER_EMBEDDED_FILES = Object.freeze([
  "extension/src/background.js",
  "extension/src/content.js",
  "extension/src/meet-audio-bridge.js",
]);

const SOURCE_MARKER_LITERAL_RE =
  /(^[\t ]*)const SOURCE_MARKER\s*=\s*(?:"sha256:([a-f0-9]{64})"|"sha256:"\s*\+\s*"([a-f0-9]{64})");/gm;

function sourceMarkerLiteral(indentation, digest) {
  return `${indentation}const SOURCE_MARKER =\n${indentation}  "sha256:" + "${digest}";`;
}

function portablePath(value) {
  return value.split(sep).join("/");
}

export function normalizeMarkerBytes(bytes, sourcePath = "source") {
  const text = Buffer.from(bytes).toString("utf8");
  const markers = [...text.matchAll(SOURCE_MARKER_LITERAL_RE)].map((match) => match[2] || match[3]);
  if (markers.length > 1) {
    throw new Error(`${sourcePath}: expected at most one SOURCE_MARKER literal`);
  }
  return {
    bytes:
      markers.length === 1
        ? Buffer.from(
            text.replace(SOURCE_MARKER_LITERAL_RE, (_match, indentation) =>
              sourceMarkerLiteral(indentation, "0".repeat(64)),
            ),
            "utf8",
          )
        : Buffer.from(bytes),
    embeddedMarker: markers.length === 1 ? `sha256:${markers[0]}` : null,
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
    if (normalized.embeddedMarker) embeddedMarkers[sourcePath] = normalized.embeddedMarker;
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
    matches:
      Object.keys(result.embeddedMarkers).length === SOURCE_MARKER_EMBEDDED_FILES.length &&
      SOURCE_MARKER_EMBEDDED_FILES.every(
        (sourcePath) => result.embeddedMarkers[sourcePath] === result.marker,
      ),
  };
}

export function synchronizeExtensionReloadMarker(projectRoot) {
  const before = inspectExtensionReloadMarker(projectRoot);
  for (const sourcePath of SOURCE_MARKER_EMBEDDED_FILES) {
    const absolutePath = resolve(projectRoot, sourcePath);
    const text = readFileSync(absolutePath, "utf8");
    const markers = [...text.matchAll(SOURCE_MARKER_LITERAL_RE)];
    if (markers.length !== 1) {
      throw new Error(`${sourcePath}: expected exactly one SOURCE_MARKER literal`);
    }
    writeFileSync(
      absolutePath,
      text.replace(SOURCE_MARKER_LITERAL_RE, (_match, indentation) =>
        sourceMarkerLiteral(indentation, before.marker.slice("sha256:".length)),
      ),
      "utf8",
    );
  }
  const after = inspectExtensionReloadMarker(projectRoot);
  if (!after.matches || after.marker !== before.marker) {
    throw new Error("extension source marker synchronization failed");
  }
  return after;
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const projectRoot = resolve(dirname(scriptPath), "..");
  const result = process.argv.includes("--write")
    ? synchronizeExtensionReloadMarker(projectRoot)
    : inspectExtensionReloadMarker(projectRoot);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (process.argv.includes("--check") && !result.matches) process.exitCode = 1;
}
