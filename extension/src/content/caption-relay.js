// Reads Meet's live captions into the running transcript and, while John's
// session runs, relays each newly committed line with its speaker to the
// background for the meeting record.
(function () {
  "use strict";

  function create(host) {
    const { Meet, merger, sendRuntimeMessage } = host;

    // Who said what, for the meeting record. Caption rows carry the
    // speaker; the merger works on joined lines, so remember the speaker per line
    // and relay newly committed lines to the background while John's session runs.
    const CAPTION_RELAY_DEBOUNCE_MS = 1500;
    const CAPTION_RELAY_BATCH = 50;
    const speakerByCaptionLine = new Map();
    const captionFirstSeenAtMs = new Map();
    let captionRelayTimer = null;
    let captionRelayInFlight = false;

    function rememberCaptionEntry(entry, atMs) {
      if (!speakerByCaptionLine.has(entry.line)) {
        speakerByCaptionLine.set(entry.line, entry.speaker);
        captionFirstSeenAtMs.set(entry.line, atMs);
        if (speakerByCaptionLine.size > 1200) {
          const oldest = speakerByCaptionLine.keys().next().value;
          speakerByCaptionLine.delete(oldest);
          captionFirstSeenAtMs.delete(oldest);
        }
      }
    }

    function captionRelayEligible() {
      return Boolean(
        host.active &&
        host.renderedSession?.mode === "action" &&
        host.renderedSession?.sessionId &&
        ["starting", "running"].includes(host.sttStatus),
      );
    }

    function scheduleCaptionRelay() {
      if (captionRelayTimer !== null || !captionRelayEligible()) return;
      captionRelayTimer = setTimeout(() => {
        captionRelayTimer = null;
        void relayCommittedCaptions();
      }, CAPTION_RELAY_DEBOUNCE_MS);
    }

    // Lines already sent are remembered by text so a line Meet refines in place
    // (the merger replaces it rather than appending) is sent again as an update;
    // the helper keeps the longer version.
    const relayedCaptionTexts = [];

    // Mark every caption already on screen as sent, so a session that starts
    // mid-conversation records only what is said from now on.
    function seedCaptionRelay() {
      if (captionRelayTimer !== null) {
        clearTimeout(captionRelayTimer);
        captionRelayTimer = null;
      }
      // Read what Meet shows right now, then mark all of it as already sent.
      try {
        processCaptions();
      } catch {
        // Best effort: an unreadable caption region just means nothing to seed.
      }
      relayedCaptionTexts.length = 0;
      for (const line of merger.lines()) relayedCaptionTexts.push(line);
    }

    // Before Stop leaves the page, send everything still unsent, including the
    // last line that is normally held back as possibly unfinished.
    async function flushCaptionRelay() {
      if (!captionRelayEligible()) return;
      for (let attempt = 0; attempt < 10 && captionRelayInFlight; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      await relayCommittedCaptions({ includeLast: true });
    }

    async function relayCommittedCaptions({ includeLast = false } = {}) {
      if (captionRelayInFlight || !captionRelayEligible()) return;
      const committed = includeLast ? merger.lines() : merger.lines().slice(0, -1);
      const now = Date.now();
      const pending = [];
      for (
        let index = 0;
        index < committed.length && pending.length < CAPTION_RELAY_BATCH;
        index++
      ) {
        const line = committed[index];
        if (index < relayedCaptionTexts.length && relayedCaptionTexts[index] === line) continue;
        const speaker = speakerByCaptionLine.get(line) ?? null;
        const text = speaker && line.startsWith(speaker) ? line.slice(speaker.length).trim() : line;
        pending.push({
          index,
          line,
          entry: { atMs: captionFirstSeenAtMs.get(line) ?? now, speaker, text },
        });
      }
      if (!pending.length) return;
      captionRelayInFlight = true;
      try {
        const response = await sendRuntimeMessage({
          type: "STT_CAPTIONS",
          sessionId: host.renderedSession.sessionId,
          lines: pending.map((item) => item.entry),
        });
        if (response?.ok) {
          for (const item of pending) relayedCaptionTexts[item.index] = item.line;
        }
      } catch {
        // Best effort: the next caption change retries the same lines.
      } finally {
        captionRelayInFlight = false;
      }
      if (merger.lines().length - 1 > relayedCaptionTexts.length) scheduleCaptionRelay();
    }

    function resetCaptionRelay() {
      if (captionRelayTimer !== null) {
        clearTimeout(captionRelayTimer);
        captionRelayTimer = null;
      }
      relayedCaptionTexts.length = 0;
      speakerByCaptionLine.clear();
      captionFirstSeenAtMs.clear();
    }

    function processCaptions() {
      const entries =
        typeof Meet.extractCaptionEntries === "function"
          ? Meet.extractCaptionEntries(document)
          : null;
      const snapshot = entries
        ? entries.map((entry) => entry.line)
        : Meet.extractCaptions(document);
      if (!snapshot.length) return;
      const now = Date.now();
      if (entries) for (const entry of entries) rememberCaptionEntry(entry, now);
      const { changed } = merger.push(snapshot);
      if (changed) scheduleCaptionRelay();
    }

    return { seedCaptionRelay, flushCaptionRelay, resetCaptionRelay, processCaptions };
  }

  self.UsefulNoteCaptionRelay = Object.freeze({ create });
})();
