import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { createCapabilityRegistry } from "../tools/capability-runtime/registry.mjs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  parseRipgrepMatches,
  registerProjectSearch,
  resolveRipgrepExecutable,
  runNodeSearch,
} from "../tools/capability-runtime/local-project-search.mjs";

const projectRoot = resolve(import.meta.dirname, "..");

function event(path, lineNumber) {
  return JSON.stringify({
    type: "match",
    data: { path: { text: path }, line_number: lineNumber },
  });
}

describe("UN-276 read-only project search capability", () => {
  it("returns bounded relative path/line metadata without source snippets", () => {
    const stdout = [
      event("docs/status.html", 10),
      event("secrets/openai_api_key/api_key.txt", 1),
      "not-json",
      event("notes/item-276.json", 2),
      event("notes/item-007.json", 3),
    ].join("\n");
    assert.deepEqual(parseRipgrepMatches(stdout, { projectRoot, maximum: 2 }), [
      { path: "docs/status.html", lineNumber: 10 },
      { path: "notes/item-276.json", lineNumber: 2 },
    ]);
  });

  it("runs through registry discovery, permission, exact-once, and verification", async () => {
    let calls = 0;
    const registry = createCapabilityRegistry();
    registerProjectSearch(registry, {
      projectRoot,
      async search({ query, signal }) {
        calls++;
        assert.equal(query, "UN-007");
        assert.equal(signal, undefined);
        return event("notes/item-007.json", 2);
      },
    });
    const context = {
      meetingId: "meeting-1",
      participantId: "participant-1",
      grants: { "project.search": { allowed: true } },
    };
    assert.deepEqual(
      registry.discover(context).map((entry) => entry.id),
      ["project.search"],
    );
    const invocation = {
      capabilityId: "project.search",
      invocationId: "search-1",
      arguments: { query: "UN-007", maxResults: 5 },
      context,
    };
    const first = registry.invoke(invocation);
    const duplicate = registry.invoke(invocation);
    assert.strictEqual(first, duplicate);
    const result = await first;
    assert.equal(calls, 1);
    assert.deepEqual(result.value.matches, [{ path: "notes/item-007.json", lineNumber: 2 }]);
    assert.equal(result.verification.ok, true);
    assert.match(result.verification.digest, /^sha256:[a-f0-9]{64}$/);
  });

  it("falls back to a bounded pure-Node fixed-string search with ripgrep-shaped matches", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "un276-search-"));
    await mkdir(resolve(root, "docs"), { recursive: true });
    await mkdir(resolve(root, "secrets"), { recursive: true });
    await writeFile(
      resolve(root, "docs", "plan.md"),
      "intro\nlatest spending model assumptions here\nSpending Model Assumptions upper\n",
    );
    await writeFile(
      resolve(root, "secrets", "key.txt"),
      "latest spending model assumptions must never match\n",
    );
    await writeFile(
      resolve(root, "image.png"),
      "latest spending model assumptions inside binary\n",
    );
    const stdout = await runNodeSearch({ projectRoot: root, query: "spending model assumptions" });
    assert.deepEqual(parseRipgrepMatches(stdout, { projectRoot: root, maximum: 10 }), [
      { path: "docs/plan.md", lineNumber: 2 },
    ]);
    assert.equal(resolveRipgrepExecutable({}), "rg");
    assert.equal(
      resolveRipgrepExecutable({ USEFULNOTE_RG_PATH: " C:/tools/rg.exe " }),
      "C:/tools/rg.exe",
    );
  });
});
