/**
 * Pure helpers for STT session/transcript state. The background worker persists
 * this shape in chrome.storage.session; the popup only renders it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteSttState = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const SESSION_STATUSES = ["starting", "running", "stopping", "stopped", "error"];
  const ACTIVE_STATUSES = ["starting", "running", "stopping"];
  const DEFAULT_MAX_SEGMENTS = 200;
  const DEFAULT_MAX_CHARS = 50000;
  const DEFAULT_MAX_PARTIAL_CHARS = 4000;
  const DEFAULT_MAX_EVENTS = 500;
  const DEFAULT_MAX_EVENT_HISTORY_CHARS = 500000;
  const DEFAULT_MAX_SPEAKER_SEGMENTS = 500;

  /** Map an engine setting to the list of engines to run. */
  function enginesFor(setting) {
    if (setting === "compare") {
      return ["deepgram", "assemblyai"];
    }
    if (setting === "compare-openai") {
      return ["openai", "assemblyai"];
    }
    return [setting || "deepgram"];
  }

  function emptyTranscript() {
    return {
      finalText: "",
      partial: "",
      segments: [],
      partialMetadata: null,
      partialTruncated: false,
      events: [],
      eventsTruncated: false,
      truncated: false,
    };
  }

  function emptyTranscripts(engines) {
    const out = {};
    for (const engine of engines || []) {
      out[engine] = emptyTranscript();
    }
    return out;
  }

  function isSpeakerId(value) {
    return (
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && Boolean(value) && value.length <= 128)
    );
  }

  function optionalString(value, maxLength = 512) {
    return typeof value === "string" && value ? value.slice(0, maxLength) : null;
  }

  function optionalNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function optionalIdentifier(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return optionalString(value);
  }

  function positiveLimit(value, fallback) {
    return Number.isSafeInteger(value) && value > 0 ? Math.min(value, fallback) : fallback;
  }

  function normalizeSpeakerSegments(parts, maxChars, maxSegments) {
    if (!Array.isArray(parts)) return { segments: [], truncated: false };
    let remaining = maxChars;
    let truncated = false;
    const segments = [];
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      if (!part || !part.text) continue;
      if (remaining <= 0 || segments.length >= maxSegments) {
        truncated = true;
        continue;
      }
      const originalText = String(part.text);
      const text = originalText.slice(-remaining);
      if (text.length < originalText.length) truncated = true;
      remaining -= text.length;
      segments.unshift({
        speaker: isSpeakerId(part.speaker) ? part.speaker : null,
        text,
        ...(optionalNumber(part.startMs) !== null ? { startMs: part.startMs } : {}),
        ...(optionalNumber(part.endMs) !== null ? { endMs: part.endMs } : {}),
      });
    }
    return { segments, truncated };
  }

  function normalizeProviderTime(value) {
    const time = value && typeof value === "object" ? value : {};
    const startMs = optionalNumber(time.startMs);
    const endMs = optionalNumber(time.endMs);
    if (startMs === null && endMs === null) return null;
    return { startMs, endMs };
  }

  /** Normalize the durable, source-preserving event envelope. */
  function normalizeTranscriptEvent(event, options) {
    if (!event || typeof event.provider !== "string" || !event.provider || !event.text) {
      return null;
    }
    const finality = event.finality === "final" || event.isFinal ? "final" : "interim";
    const textLimit =
      finality === "final"
        ? positiveLimit(options?.maxEventChars ?? options?.maxChars, DEFAULT_MAX_CHARS)
        : positiveLimit(
            options?.maxEventChars ?? options?.maxPartialChars,
            DEFAULT_MAX_PARTIAL_CHARS,
          );
    const originalText = String(event.text);
    const text = originalText.slice(-textLimit);
    const maxSpeakerSegments = positiveLimit(
      options?.maxSpeakerSegments,
      DEFAULT_MAX_SPEAKER_SEGMENTS,
    );
    const normalizedSpeakers = normalizeSpeakerSegments(
      event.speakerSegments,
      textLimit,
      maxSpeakerSegments,
    );
    const providerSpeakerId = isSpeakerId(event.participant?.providerSpeakerId)
      ? event.participant.providerSpeakerId
      : isSpeakerId(event.speaker)
        ? event.speaker
        : null;
    const participantName = optionalString(event.participant?.name);
    const participantId = optionalString(event.participant?.id);
    const sequence =
      Number.isSafeInteger(event.sequence) && event.sequence > 0 ? event.sequence : null;
    const providerStreamId = optionalString(event.providerStreamId);
    const eventId =
      optionalString(event.eventId) ||
      (providerStreamId && sequence !== null ? `${providerStreamId}:${sequence}` : null);
    const turnId = optionalIdentifier(event.providerTurnId ?? event.turnOrder);
    const providerItemOrdinal =
      Number.isSafeInteger(event.providerItemOrdinal) && event.providerItemOrdinal > 0
        ? event.providerItemOrdinal
        : null;
    const providerEventKey =
      optionalString(event.providerEventKey) || (turnId !== null ? `turn:${String(turnId)}` : null);

    return {
      eventId: optionalString(eventId, 1024),
      meetingCode: optionalString(event.meetingCode, 128),
      captureSessionId: optionalString(event.captureSessionId, 512),
      provider: event.provider.slice(0, 64),
      providerStreamId,
      providerSessionId: optionalString(event.providerSessionId, 512),
      providerEventKey,
      providerTurnId: turnId,
      providerItemOrdinal,
      inputSource: {
        kind: optionalString(event.inputSource?.kind, 64) || "unknown",
        tabId: Number.isInteger(event.inputSource?.tabId) ? event.inputSource.tabId : null,
      },
      participant: {
        status: participantName || participantId ? "identified" : "unknown",
        id: participantId,
        name: participantName,
        providerSpeakerId,
      },
      sequence,
      receivedAtMs: optionalNumber(event.receivedAtMs),
      finality,
      text,
      contentTruncated:
        Boolean(event.contentTruncated) ||
        text.length < originalText.length ||
        normalizedSpeakers.truncated,
      providerTime: normalizeProviderTime(event.providerTime),
      speakerSegments: normalizedSpeakers.segments,
      rawEvidenceRef: optionalString(event.rawEvidenceRef, 2048),
    };
  }

  function withoutText(event) {
    const metadata = { ...event };
    delete metadata.text;
    return metadata;
  }

  function normalizeStoredSegment(segment, options) {
    if (!segment || !segment.text) return null;
    const normalized = normalizeTranscriptEvent(segment, options);
    const maxChars = positiveLimit(options?.maxChars, DEFAULT_MAX_CHARS);
    const text = String(segment.text).slice(-maxChars);
    return (
      normalized || {
        ...segment,
        text,
        contentTruncated:
          Boolean(segment.contentTruncated) || text.length < String(segment.text).length,
      }
    );
  }

  function serializedChars(value) {
    try {
      return JSON.stringify(value).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  function fitEventToSerializedLimit(event, maxChars) {
    if (serializedChars(event) <= maxChars) return event;

    // Speaker spans repeat transcript text and carry per-word metadata. When
    // their envelope is too large, retain the provider text and fall back to
    // the popup's complete-text rendering rather than exceeding storage.
    const fitted = { ...event, speakerSegments: [], contentTruncated: true };
    if (serializedChars(fitted) <= maxChars) return fitted;

    let low = 0;
    let high = fitted.text.length;
    while (low < high) {
      const midpoint = Math.ceil((low + high) / 2);
      fitted.text = event.text.slice(-midpoint);
      if (serializedChars(fitted) <= maxChars) low = midpoint;
      else high = midpoint - 1;
    }
    fitted.text = event.text.slice(-low);
    return fitted.text && serializedChars(fitted) <= maxChars ? fitted : null;
  }

  function trimEvents(entry, options) {
    const maxEvents = positiveLimit(options?.maxEvents, DEFAULT_MAX_EVENTS);
    const maxHistoryChars = positiveLimit(
      options?.maxEventHistoryChars,
      DEFAULT_MAX_EVENT_HISTORY_CHARS,
    );
    entry.events = entry.events
      .map((event) => {
        const fitted = fitEventToSerializedLimit(event, maxHistoryChars);
        if (fitted !== event) entry.eventsTruncated = true;
        return fitted;
      })
      .filter(Boolean);
    if (entry.events.some((event) => event.contentTruncated)) entry.eventsTruncated = true;
    let totalChars = entry.events.reduce((total, event) => total + serializedChars(event), 0);
    while (
      entry.events.length > 0 &&
      (entry.events.length > maxEvents || totalChars > maxHistoryChars)
    ) {
      const removed = entry.events.shift();
      totalChars -= serializedChars(removed);
      entry.eventsTruncated = true;
    }
  }

  function normalizeEntry(value, options) {
    const entry = value && typeof value === "object" ? value : {};
    let segments = Array.isArray(entry.segments)
      ? entry.segments.map((segment) => normalizeStoredSegment(segment, options)).filter(Boolean)
      : [];
    const events = Array.isArray(entry.events)
      ? entry.events.map((event) => normalizeTranscriptEvent(event, options)).filter(Boolean)
      : [];

    // Upgrade the prototype's old persisted shape without dropping its text.
    if (!segments.length && entry.finalText) {
      segments = String(entry.finalText)
        .split("\n")
        .filter(Boolean)
        .map((text) => normalizeStoredSegment({ text }, options));
    }

    const maxPartialChars = positiveLimit(options?.maxPartialChars, DEFAULT_MAX_PARTIAL_CHARS);
    const originalPartial = typeof entry.partial === "string" ? entry.partial : "";
    const normalized = {
      finalText: segments.map((segment) => segment.text).join("\n"),
      partial: originalPartial.slice(-maxPartialChars),
      segments,
      partialMetadata:
        entry.partialMetadata && typeof entry.partialMetadata === "object"
          ? entry.partialMetadata
          : null,
      partialTruncated: Boolean(entry.partialTruncated) || originalPartial.length > maxPartialChars,
      events,
      eventsTruncated: Boolean(entry.eventsTruncated),
      truncated: Boolean(entry.truncated),
    };
    trimEntry(normalized, options);
    trimEvents(normalized, options);
    return normalized;
  }

  function trimEntry(entry, options) {
    const opts = options || {};
    const maxSegments = positiveLimit(opts.maxSegments, DEFAULT_MAX_SEGMENTS);
    const maxChars = positiveLimit(opts.maxChars, DEFAULT_MAX_CHARS);
    let totalChars = entry.segments.reduce((total, segment) => total + segment.text.length, 0);

    while (
      entry.segments.length > 1 &&
      (entry.segments.length > maxSegments || totalChars > maxChars)
    ) {
      const removed = entry.segments.shift();
      totalChars -= removed.text.length;
      entry.truncated = true;
    }

    if (entry.segments.length === 1 && entry.segments[0].text.length > maxChars) {
      entry.segments[0] = {
        ...entry.segments[0],
        text: entry.segments[0].text.slice(-maxChars),
      };
      entry.truncated = true;
    }
    entry.finalText = entry.segments.map((segment) => segment.text).join("\n");
  }

  function sortOpenAIStreamByItemOrdinal(segments, streamId) {
    const positions = [];
    const ordered = [];
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      if (
        segment.provider === "openai" &&
        segment.providerStreamId === streamId &&
        Number.isSafeInteger(segment.providerItemOrdinal) &&
        segment.providerItemOrdinal > 0
      ) {
        positions.push(index);
        ordered.push(segment);
      }
    }
    ordered.sort((left, right) => left.providerItemOrdinal - right.providerItemOrdinal);
    for (let index = 0; index < positions.length; index++) {
      segments[positions[index]] = ordered[index];
    }
  }

  /**
   * Apply a correlated provider event to a transcript map (mutates and returns
   * it). Final segments retain provider speaker/turn metadata without assigning
   * those provider labels to real meeting participants.
   */
  function applyTranscript(transcripts, event, options) {
    const map = transcripts || {};
    if (!event || typeof event.provider !== "string" || !event.text) {
      return map;
    }

    const entry = normalizeEntry(map[event.provider], options);
    const normalized = normalizeTranscriptEvent(event, options);
    if (!normalized) return map;
    if (normalized.eventId && entry.events.some((item) => item.eventId === normalized.eventId)) {
      map[event.provider] = entry;
      return map;
    }

    entry.events.push(normalized);
    trimEvents(entry, options);

    if (normalized.finality === "final") {
      const matchingIndex = normalized.providerEventKey
        ? entry.segments.findIndex(
            (segment) =>
              segment.providerStreamId === normalized.providerStreamId &&
              segment.providerEventKey === normalized.providerEventKey,
          )
        : -1;
      if (matchingIndex >= 0) entry.segments[matchingIndex] = normalized;
      else entry.segments.push(normalized);
      if (normalized.provider === "openai" && normalized.providerStreamId) {
        sortOpenAIStreamByItemOrdinal(entry.segments, normalized.providerStreamId);
      }
      const partial = entry.partialMetadata;
      const hasCorrelation =
        normalized.providerStreamId &&
        normalized.providerEventKey &&
        partial?.providerStreamId &&
        partial?.providerEventKey;
      if (
        !entry.partial ||
        !hasCorrelation ||
        (partial.providerStreamId === normalized.providerStreamId &&
          partial.providerEventKey === normalized.providerEventKey)
      ) {
        entry.partial = "";
        entry.partialMetadata = null;
        entry.partialTruncated = false;
      }
      if (normalized.contentTruncated) entry.truncated = true;
      trimEntry(entry, options);
    } else {
      const maxPartialChars = positiveLimit(
        options && options.maxPartialChars,
        DEFAULT_MAX_PARTIAL_CHARS,
      );
      entry.partial = normalized.text.slice(-maxPartialChars);
      entry.partialMetadata = withoutText(normalized);
      entry.partialTruncated = normalized.contentTruncated;
    }
    map[event.provider] = entry;
    return map;
  }

  function isSessionStatus(value) {
    return SESSION_STATUSES.includes(value);
  }

  function isActiveStatus(value) {
    return ACTIVE_STATUSES.includes(value);
  }

  return {
    SESSION_STATUSES,
    ACTIVE_STATUSES,
    DEFAULT_MAX_SEGMENTS,
    DEFAULT_MAX_CHARS,
    DEFAULT_MAX_EVENTS,
    DEFAULT_MAX_EVENT_HISTORY_CHARS,
    DEFAULT_MAX_SPEAKER_SEGMENTS,
    enginesFor,
    emptyTranscript,
    emptyTranscripts,
    normalizeEntry,
    normalizeTranscriptEvent,
    applyTranscript,
    isSessionStatus,
    isActiveStatus,
  };
});
