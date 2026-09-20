import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  inspectExtensionReloadMarker,
  markerFromEntries,
  normalizeMarkerBytes,
  SOURCE_MARKER_EMBEDDED_FILES,
  SOURCE_MARKER_FILES,
} from "../scripts/extension-reload-marker.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

describe("extension reload source marker", () => {
  it("binds the same exact-source marker into background, content, and the MAIN bridge", () => {
    const result = inspectExtensionReloadMarker(projectRoot);

    expect(result.sourceFiles).toEqual(SOURCE_MARKER_FILES);
    expect(result.marker).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.matches).toBe(true);
    expect(Object.keys(result.embeddedMarkers).sort()).toEqual(
      [...SOURCE_MARKER_EMBEDDED_FILES].sort(),
    );
    expect(new Set(Object.values(result.embeddedMarkers))).toEqual(new Set([result.marker]));
  });

  it("gives a CRLF checkout and an LF checkout the same marker", () => {
    const entries = SOURCE_MARKER_FILES.map((sourcePath) => ({
      path: sourcePath,
      bytes: readFileSync(new URL(`../${sourcePath}`, import.meta.url)),
    }));
    const toLf = (bytes) => Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
    const lf = entries.map((entry) =>
      entry.path.endsWith(".png") ? entry : { ...entry, bytes: toLf(entry.bytes) },
    );
    const crlf = lf.map((entry) =>
      entry.path.endsWith(".png")
        ? entry
        : { ...entry, bytes: Buffer.from(entry.bytes.toString("utf8").replaceAll("\n", "\r\n")) },
    );

    expect(crlf.some((entry) => entry.bytes.includes("\r".charCodeAt(0)))).toBe(true);
    expect(markerFromEntries(crlf).marker).toBe(markerFromEntries(lf).marker);
    expect(markerFromEntries(crlf).embeddedMarkers).toEqual(markerFromEntries(lf).embeddedMarkers);
  });

  it("keeps binary sources byte-exact rather than rewriting their carriage returns", () => {
    const icon = {
      path: "extension/icons/icon-16.png",
      bytes: readFileSync(new URL("../extension/icons/icon-16.png", import.meta.url)),
    };
    const normalized = normalizeMarkerBytes(icon.bytes, icon.path);

    expect(normalized.embeddedMarker).toBeNull();
    expect(Buffer.compare(normalized.bytes, icon.bytes)).toBe(0);
  });

  it("changes when a markerless runtime source byte changes", () => {
    const entries = SOURCE_MARKER_FILES.map((sourcePath) => ({
      path: sourcePath,
      bytes: readFileSync(new URL(`../${sourcePath}`, import.meta.url)),
    }));
    const original = markerFromEntries(entries).marker;
    const changed = markerFromEntries(
      entries.map((entry) =>
        entry.path === "extension/src/meet.js"
          ? { ...entry, bytes: Buffer.concat([entry.bytes, Buffer.from("\n// changed")]) }
          : entry,
      ),
    ).marker;

    expect(changed).not.toBe(original);
  });

  it("preserves nested source indentation while normalizing marker bytes", () => {
    const digest = "f".repeat(64);
    const normalized = normalizeMarkerBytes(
      Buffer.from(`  const SOURCE_MARKER =\n    "sha256:" + "${digest}";`),
      "nested.js",
    );

    expect(normalized.embeddedMarker).toBe(`sha256:${digest}`);
    expect(normalized.bytes.toString("utf8")).toBe(
      `  const SOURCE_MARKER =\n    "sha256:" + "${"0".repeat(64)}";`,
    );
  });

  it("does not require the broad management manifest permission", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"),
    );

    expect(manifest.permissions).not.toContain("management");
  });
});
