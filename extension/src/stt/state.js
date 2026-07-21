/**
 * Pure helpers for STT state, shared by the background worker and popup and
 * unit-tested in isolation.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteSttState = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  /** Map an engine setting to the list of engines to run. */
  function enginesFor(setting) {
    if (setting === "compare") {
      return ["deepgram", "assemblyai"];
    }
    return [setting || "deepgram"];
  }

  function emptyTranscripts(engines) {
    const out = {};
    for (const engine of engines || []) {
      out[engine] = { finalText: "", partial: "" };
    }
    return out;
  }

  /**
   * Apply a transcript event to a transcripts map (mutates and returns it).
   * Final results are appended (newline-separated); partials replace the
   * current in-progress text.
   * @param {object} transcripts provider -> { finalText, partial }
   * @param {{provider: string, text: string, isFinal: boolean}} event
   */
  function applyTranscript(transcripts, event) {
    const map = transcripts || {};
    const entry = map[event.provider] || { finalText: "", partial: "" };
    if (event.isFinal) {
      entry.finalText = entry.finalText ? `${entry.finalText}\n${event.text}` : event.text;
      entry.partial = "";
    } else {
      entry.partial = event.text;
    }
    map[event.provider] = entry;
    return map;
  }

  return { enginesFor, emptyTranscripts, applyTranscript };
});
