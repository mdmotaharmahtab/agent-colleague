import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { replaceFileAtomically } from "../helper/atomic-file.mjs";

function lockedFor(failures, code = "EPERM") {
  let left = failures;
  const calls = [];
  const rename = (from, to) => {
    calls.push(to);
    if (left > 0) {
      left -= 1;
      throw Object.assign(new Error(`${code}: rename`), { code });
    }
    renameSync(from, to);
  };
  return { rename, calls };
}

describe("replaceFileAtomically", () => {
  it("writes the whole file and leaves no temporary file behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-"));
    const path = join(dir, "record.json");
    replaceFileAtomically(path, '{"a":1}\n');
    replaceFileAtomically(path, '{"a":2}\n');
    assert.equal(readFileSync(path, "utf8"), '{"a":2}\n');
    assert.deepEqual(readdirSync(dir), ["record.json"]);
  });

  it("retries a rename that Windows refuses for a moment", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-"));
    const path = join(dir, "teammates.json");
    const { rename, calls } = lockedFor(2);
    replaceFileAtomically(path, "ok\n", { rename, delayMs: 1 });
    assert.equal(calls.length, 3);
    assert.equal(readFileSync(path, "utf8"), "ok\n");
  });

  it("gives up after the last attempt, removes its temporary file, and reports the error", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-"));
    const path = join(dir, "seats.json");
    const { rename } = lockedFor(10);
    assert.throws(() => replaceFileAtomically(path, "x", { rename, attempts: 3, delayMs: 1 }), {
      code: "EPERM",
    });
    assert.equal(existsSync(path), false);
    assert.deepEqual(readdirSync(dir), []);
  });

  it("does not retry errors that will not go away", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-"));
    const { rename, calls } = lockedFor(5, "ENOENT");
    assert.throws(() => replaceFileAtomically(join(dir, "x.json"), "x", { rename, delayMs: 1 }), {
      code: "ENOENT",
    });
    assert.equal(calls.length, 1);
  });
});
