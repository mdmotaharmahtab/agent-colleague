import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  inspectExtensionReloadMarker,
  markerFromEntries,
  SOURCE_MARKER_FILES,
} from "../scripts/extension-reload-marker.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

describe("extension reload source marker", () => {
  it("binds the same exact-source marker into background, content, and the MAIN bridge", () => {
    const result = inspectExtensionReloadMarker(projectRoot);

    expect(result.sourceFiles).toEqual(SOURCE_MARKER_FILES);
    expect(result.marker).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.matches).toBe(true);
    expect(new Set(Object.values(result.embeddedMarkers))).toEqual(new Set([result.marker]));
  });

  it("changes when any normalized source byte changes", () => {
    const entries = SOURCE_MARKER_FILES.map((sourcePath) => ({
      path: sourcePath,
      bytes: readFileSync(new URL(`../${sourcePath}`, import.meta.url)),
    }));
    const original = markerFromEntries(entries).marker;
    const changed = markerFromEntries(
      entries.map((entry, index) =>
        index === 2
          ? { ...entry, bytes: Buffer.concat([entry.bytes, Buffer.from("\n// changed")]) }
          : entry,
      ),
    ).marker;

    expect(changed).not.toBe(original);
  });

  it("does not require the broad management manifest permission", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"),
    );

    expect(manifest.permissions).not.toContain("management");
  });
});
