// Sends protocol envelopes to the extension. Each envelope gets the session's
// ids, the next event id and a timestamp, is redacted of route secrets, is
// written to the meeting record, and is kept in a bounded event list for
// snapshots.

import { PROTOCOL_VERSION } from "./protocol.mjs";
import { clone, errorDetail, sanitize } from "./redaction.mjs";

/** Push `value`, dropping the oldest entry (and calling `onDrop`) past `maximum`. */
export function appendBounded(collection, value, maximum, onDrop) {
  collection.push(value);
  if (collection.length > maximum) {
    collection.shift();
    onDrop();
  }
}

/**
 * @param {object} context
 * @param {(envelope: object) => boolean | void} context.send transport; `false` means rejected
 * @param {{ maxEvents: number }} context.limits
 * @param {() => number} context.readNow
 * @param {string[]} context.secrets route secrets to redact (filled in at start)
 * @param {{ runId: string | null, sessionId: string | null }} context.session
 * @param {() => object | null} context.getRecorder the meeting recorder, once created
 */
export function createEnvelopeEmitter({ send, limits, readNow, secrets, session, getRecorder }) {
  const events = [];
  let outboundSequence = 0;
  let droppedEvents = 0;

  function eventId() {
    outboundSequence += 1;
    return `${session.sessionId || "pending"}:${outboundSequence}`;
  }

  function emitEnvelope(type, payload = {}, { record = true, fixedEventId = null } = {}) {
    const envelope = {
      version: PROTOCOL_VERSION,
      type,
      runId: session.runId,
      sessionId: session.sessionId,
      eventId: fixedEventId || eventId(),
      atMs: readNow(),
      ...sanitize(payload, secrets),
    };
    let transportAccepted = false;
    getRecorder()?.appendEvent(envelope);
    try {
      transportAccepted = send(clone(envelope)) !== false;
    } catch {
      transportAccepted = false;
    }
    if (record) {
      appendBounded(
        events,
        { ...clone(envelope), transportAccepted },
        limits.maxEvents,
        () => droppedEvents++,
      );
    }
    return { envelope, transportAccepted };
  }

  function emitError(error, { fatal = error?.fatal === true } = {}) {
    const detail = errorDetail(error, secrets);
    detail.fatal = fatal;
    return emitEnvelope("error", detail).envelope;
  }

  return {
    eventId,
    emitEnvelope,
    emitError,
    events,
    get outboundSequence() {
      return outboundSequence;
    },
    get droppedEvents() {
      return droppedEvents;
    },
  };
}
