// Handles every event the speech model sends: counts it, writes heard speech
// and John's own speech to the meeting record, relays it to the extension, and
// turns John's spoken replies and questions into chat lines. Streamed reply
// pieces are joined until a short quiet gap, then posted once.

import { clearTimeout, setTimeout } from "node:timers";

import { inferRequestedFields, isQuestion, naturalizeProviderText } from "./chat-text.mjs";
import { sanitize } from "./redaction.mjs";
import { TASK_KINDS } from "./session-start.mjs";

const REMARK_FLUSH_QUIET_MS = 1500;
const REMARK_DEDUPE_WINDOW_MS = 60_000;
const MAX_REMARKS_PER_SESSION = 60;

/**
 * @param {object} context
 * @param {{ taskKind: string, status: string, terminalCompleteEmitted: boolean }} context.session
 * @param {string[]} context.secrets
 * @param {() => number} context.readNow
 * @param {() => object | null} context.getRecorder
 * @param {Function} context.emitEnvelope
 * @param {Function} context.emitError
 * @param {Function} context.requestCommunication
 * @param {() => { communicationKinds: string[] }} context.expectedOutcomeContract
 */
export function createProviderEventHandler({
  session,
  secrets,
  readNow,
  getRecorder,
  emitEnvelope,
  emitError,
  requestCommunication,
  expectedOutcomeContract,
}) {
  const providerEventCounts = {};
  let generatedAudioBytesDropped = 0;
  let remarkBuffer = "";
  let remarkTimer = null;
  let remarksForwarded = 0;
  const recentRemarks = [];

  const isActive = () => ["ready", "stopping"].includes(session.status);

  function boundedProviderEvent(value) {
    if (value?.type === "output.audio.dropped") {
      return sanitize(
        {
          type: value.type,
          routeId: value.routeId,
          at: value.at,
          byteLength: value.byteLength,
          correlation: value.correlation,
          generatedAudioDiscarded: true,
        },
        secrets,
      );
    }
    const safe = sanitize(value, secrets);
    const serialized = JSON.stringify(safe);
    // Tool receipts carry the verified matches the extension checks; give them
    // room. The extension bounds relayed events at 16,000 characters.
    const limit = /^tool\./.test(String(value?.type || "")) ? 12_288 : 4096;
    if (serialized.length <= limit) return safe;
    return {
      type: typeof value?.type === "string" ? value.type.slice(0, 120) : "provider_event",
      truncated: true,
      originalCharacterCount: serialized.length,
    };
  }

  function onProviderEvent(rawEvent) {
    const { taskKind } = session;
    if (
      taskKind === TASK_KINDS.safeLocalTools &&
      (session.terminalCompleteEmitted || ["aborted", "closed"].includes(session.status))
    ) {
      return;
    }
    const providerEvent = boundedProviderEvent(rawEvent);
    const providerType =
      typeof providerEvent?.type === "string" ? providerEvent.type : "provider_event";
    providerEventCounts[providerType] = (providerEventCounts[providerType] || 0) + 1;
    const recorder = getRecorder();
    if (recorder) {
      if (rawEvent?.type === "input.transcript" && typeof rawEvent.text === "string") {
        recorder.appendProviderTranscript(rawEvent);
      } else if (
        (rawEvent?.type === "model.output_transcript" ||
          rawEvent?.type === "model.text.completed") &&
        typeof rawEvent.text === "string"
      ) {
        recorder.appendTeammateSpeech({
          text: rawEvent.text,
          isFinal: rawEvent.type === "model.text.completed" || rawEvent.isFinal === true,
        });
      }
    }
    if (providerType === "output.audio.dropped" && Number.isFinite(providerEvent.byteLength)) {
      generatedAudioBytesDropped += providerEvent.byteLength;
    }
    // High-frequency generated-audio notifications remain visible to the live
    // extension but do not displace the later transcript, tool, state, and
    // cleanup evidence from the bounded retained event window.
    emitEnvelope(
      "event",
      { event: { type: "provider", data: providerEvent } },
      { record: providerType !== "output.audio.dropped" },
    );
    if (
      taskKind === TASK_KINDS.safeLocalTools &&
      rawEvent?.type === "model.output_transcript" &&
      rawEvent?.isFinal !== true &&
      typeof rawEvent.text === "string"
    ) {
      // The live front end streams John's spoken reply as transcript deltas
      // without a turn-end marker; a quiet gap closes the remark.
      remarkBuffer = `${remarkBuffer}${rawEvent.text}`.slice(0, 1200);
      clearTimeout(remarkTimer);
      remarkTimer = setTimeout(flushRemark, REMARK_FLUSH_QUIET_MS);
      return;
    }
    const isCompletedText =
      rawEvent?.type === "model.text.completed" ||
      (rawEvent?.type === "model.output_transcript" && rawEvent?.isFinal === true);
    if (!isCompletedText || !isActive()) return;
    if (taskKind === TASK_KINDS.safeLocalTools) {
      if (remarkBuffer.trim()) flushRemark();
      forwardModelRemark(rawEvent.text);
      return;
    }
    const text = naturalizeProviderText(rawEvent.text);
    if (!text) return;
    const question = isQuestion(text);
    // Acknowledgement and completion messages are deterministic and grounded
    // in verified state. Forward only genuine provider questions; posting a second
    // provider completion would duplicate the visible colleague response and
    // make exact communication evidence ambiguous.
    if (
      !question ||
      (taskKind !== TASK_KINDS.safeLocalTools &&
        !expectedOutcomeContract().communicationKinds.includes("clarification"))
    ) {
      return;
    }
    try {
      requestCommunication({
        kind: "clarification",
        text,
        requestedFields: inferRequestedFields(text),
        intent: "clarify_action",
      });
    } catch (error) {
      emitError(error);
    }
  }

  function flushRemark() {
    clearTimeout(remarkTimer);
    remarkTimer = null;
    const text = remarkBuffer;
    remarkBuffer = "";
    forwardModelRemark(text);
  }

  // Forward one of John's own replies to the meeting chat. Questions keep the
  // clarification contract; everything else is a best-effort remark. Repeats
  // within a minute and runaway chatter are dropped.
  function forwardModelRemark(rawText) {
    if (!isActive()) return;
    const text = naturalizeProviderText(
      String(rawText ?? "")
        .replace(/\[[^\]]{0,40}\]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!text) return;
    const normalized = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (!normalized) return;
    // Spoken backchannel ("Yep.", "Mm-hmm.", "On it.") belongs in the room, not
    // in the chat log; only a question or a real sentence is worth posting.
    if (!isQuestion(text) && normalized.split(" ").length < 3) return;
    const nowMs = readNow();
    while (recentRemarks.length && nowMs - recentRemarks[0].atMs > REMARK_DEDUPE_WINDOW_MS) {
      recentRemarks.shift();
    }
    if (recentRemarks.some((entry) => entry.normalized === normalized)) return;
    if (remarksForwarded >= MAX_REMARKS_PER_SESSION) return;
    recentRemarks.push({ normalized, atMs: nowMs });
    remarksForwarded += 1;
    try {
      if (isQuestion(text)) {
        requestCommunication({
          kind: "clarification",
          text,
          requestedFields: inferRequestedFields(text),
          intent: "clarify_action",
          optional: true,
        });
      } else {
        requestCommunication({ kind: "remark", text, intent: "model_remark", optional: true });
      }
    } catch (error) {
      emitError(error);
    }
  }

  // At Stop: post a reply that was still waiting for its quiet gap.
  function flushPendingRemark() {
    if (remarkBuffer.trim()) flushRemark();
    clearTimeout(remarkTimer);
    remarkTimer = null;
  }

  // When pending chat lines are cancelled: drop a half-heard reply unposted.
  function discardPendingRemark() {
    clearTimeout(remarkTimer);
    remarkTimer = null;
    remarkBuffer = "";
  }

  return {
    onProviderEvent,
    flushPendingRemark,
    discardPendingRemark,
    get providerEventCounts() {
      return providerEventCounts;
    },
    get generatedAudioBytesDropped() {
      return generatedAudioBytesDropped;
    },
  };
}
