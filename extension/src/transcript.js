/**
 * Turns successive Google Meet caption snapshots into a growing, deduplicated
 * transcript.
 *
 * Meet only shows the last few caption lines, and the most recent line grows
 * in place as the person keeps speaking, then scrolls out as new lines appear.
 * This merger reconstructs the full running transcript from those snapshots.
 *
 * Pure and DOM-free so it can be unit-tested. Loaded as a content script
 * (exposes self.UsefulNoteTranscript) and in Node for tests (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteTranscript = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  /**
   * True when `next` is a plausible in-place continuation/edit of `prev` (the
   * same caption line growing as someone keeps talking). Caption lines grow
   * character-by-character (often mid-word), so this is a simple prefix/equality
   * check. Realistic false merges are avoided because finalized (non-last) lines
   * in a snapshot must match exactly during overlap alignment; only the last,
   * in-progress line is allowed to be a growing prefix.
   */
  function _isContinuation(prev, next) {
    if (prev === next) {
      return true;
    }
    return next.startsWith(prev) || prev.startsWith(next);
  }

  /**
   * Create a stateful merger.
   * @param {{maxLines?: number}} [options]
   */
  function createTranscriptMerger(options) {
    const { maxLines = 500 } = options || {};

    /** @type {string[]} committed (finalized) transcript lines */
    let committed = [];
    /** @type {string|null} the in-progress (latest) line, not yet finalized */
    let pending = null;

    function full() {
      return pending !== null ? committed.concat(pending) : committed.slice();
    }

    /**
     * Feed the currently visible caption lines (oldest first). We treat the
     * snapshot as a window that overlaps the tail of what we have already seen:
     * find the largest overlap (allowing the last line to have grown), keep the
     * non-overlapping committed prefix, and adopt the snapshot's newer versions
     * as the tail. The snapshot's last line stays "pending" (in progress).
     * @param {string[]} snapshot
     * @returns {{changed: boolean}}
     */
    function push(snapshot) {
      if (!Array.isArray(snapshot) || snapshot.length === 0) {
        return { changed: false };
      }
      const reconstructed = full();
      const before = reconstructed.join("\n");

      const maxOverlap = Math.min(reconstructed.length, snapshot.length);
      let overlap = 0;
      for (let cand = maxOverlap; cand >= 1; cand--) {
        let ok = true;
        for (let t = 0; t < cand; t++) {
          if (!_isContinuation(reconstructed[reconstructed.length - cand + t], snapshot[t])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          overlap = cand;
          break;
        }
      }

      const base = reconstructed.slice(0, reconstructed.length - overlap);
      const merged = base.concat(snapshot);

      pending = merged.length ? merged[merged.length - 1] : null;
      committed = merged.slice(0, -1);
      if (committed.length > maxLines) {
        committed = committed.slice(committed.length - maxLines);
      }

      return { changed: full().join("\n") !== before };
    }

    /** @returns {string[]} full transcript including the in-progress line */
    function lines() {
      return full();
    }

    function transcriptString() {
      return full().join("\n");
    }

    function reset() {
      committed = [];
      pending = null;
    }

    return { push, lines, transcriptString, reset };
  }

  return { createTranscriptMerger, _isContinuation };
});
