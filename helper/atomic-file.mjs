// Replace a file in one step: write a uniquely named temporary file beside it,
// then rename it over the target, so a reader (the dashboard) never sees half a
// file and two processes never mix their writes. On Windows the rename can
// fail for a moment while another process, such as a file indexer or virus
// scanner, holds the target open, so it is retried briefly.

import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import process from "node:process";

const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write `text` to `path` atomically. Throws the last error if the rename still
 * fails after `attempts` tries; the temporary file is removed in that case.
 */
export function replaceFileAtomically(
  path,
  text,
  { attempts = 5, delayMs = 20, rename = renameSync } = {},
) {
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(temporary, text);
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(temporary, path);
      return;
    } catch (error) {
      if (!RETRYABLE_CODES.has(error?.code) || attempt >= attempts) {
        try {
          unlinkSync(temporary);
        } catch {
          // Already gone or still locked; it is an ignored *.tmp file either way.
        }
        throw error;
      }
      pause(delayMs * attempt);
    }
  }
}
