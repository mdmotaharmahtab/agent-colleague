// Keeps track of every chat line John asks the extension to post. Each request
// is sent as a `communication` event and waits for the extension's delivery
// receipt; a line that is never confirmed times out, and Stop or Abort cancel
// what is still waiting.

import { clearTimeout, setTimeout } from "node:timers";

import { ProtocolError, requireFiniteTimestamp, requireId } from "./protocol.mjs";
import { naturalizeProviderText } from "./chat-text.mjs";
import { appendBounded } from "./outbound.mjs";
import { clone } from "./redaction.mjs";

/**
 * @param {object} context
 * @param {{ maxCommunications: number, communicationTimeoutMs: number }} context.limits
 * @param {() => number} context.readNow
 * @param {() => string} context.eventId allocates the next outbound event id
 * @param {Function} context.emitEnvelope
 * @param {() => void} context.onSettled called after a delivery receipt is applied
 */
export function createCommunicationDelivery({ limits, readNow, eventId, emitEnvelope, onSettled }) {
  const communications = [];
  const communicationWaiters = new Map();
  let droppedCommunications = 0;

  function request({
    kind,
    text,
    requestedFields,
    intent,
    verifiedResult,
    relatedCallId,
    optional = false,
  }) {
    const naturalText = naturalizeProviderText(text);
    if (!naturalText) return null;
    if (communicationWaiters.size >= limits.maxCommunications) {
      throw new ProtocolError(
        "communication_capacity_reached",
        "Too many undelivered communication requests",
      );
    }

    const id = eventId();
    const createdAtMs = readNow();
    let resolveDelivery;
    const delivery = new Promise((resolve) => {
      resolveDelivery = resolve;
    });
    const record = {
      eventId: id,
      kind,
      text: naturalText,
      createdAtMs,
      status: "requested",
      ...(requestedFields?.length ? { requestedFields: [...requestedFields] } : {}),
      ...(intent ? { intent } : {}),
      ...(verifiedResult ? { verifiedResult: clone(verifiedResult) } : {}),
      ...(relatedCallId ? { relatedCallId } : {}),
      ...(optional ? { optional: true } : {}),
    };
    appendBounded(communications, record, limits.maxCommunications, () => {
      droppedCommunications++;
    });

    const timer = setTimeout(() => {
      const waiter = communicationWaiters.get(id);
      if (!waiter) return;
      communicationWaiters.delete(id);
      record.status = "timed_out";
      const observedAtMs = readNow();
      record.resolvedAtMs = observedAtMs;
      resolveDelivery({ visible: false, reason: "communication_delivery_timeout", observedAtMs });
    }, limits.communicationTimeoutMs);
    communicationWaiters.set(id, { resolve: resolveDelivery, timer, record, delivery });

    const { transportAccepted } = emitEnvelope(
      "event",
      {
        event: {
          type: "communication",
          kind,
          text: naturalText,
          ...(requestedFields?.length ? { requestedFields } : {}),
          ...(intent ? { intent } : {}),
          ...(verifiedResult ? { verifiedResult } : {}),
          ...(relatedCallId ? { relatedCallId } : {}),
          requiresDeliveryReceipt: true,
        },
      },
      { fixedEventId: id },
    );
    if (!transportAccepted) {
      clearTimeout(timer);
      communicationWaiters.delete(id);
      record.status = "transport_rejected";
      record.resolvedAtMs = readNow();
      resolveDelivery({
        visible: false,
        reason: "communication_transport_rejected",
        observedAtMs: record.resolvedAtMs,
      });
    }
    return { eventId: id, delivery, record };
  }

  // Apply a `communication_delivered` receipt; the caller has already checked
  // that the message belongs to the active session.
  function settle(message) {
    const targetEventId = requireId(message.eventId, "eventId");
    requireFiniteTimestamp(message.deliveredAtMs, "deliveredAtMs");
    const waiter = communicationWaiters.get(targetEventId);
    if (!waiter) {
      emitEnvelope("event", {
        event: { type: "communication_receipt_ignored", targetEventId },
      });
      return { accepted: false, reason: "unknown_or_settled_communication" };
    }
    const observedAtMs = readNow();
    if (
      message.deliveredAtMs < waiter.record.createdAtMs ||
      message.deliveredAtMs > observedAtMs + 1_000
    ) {
      throw new ProtocolError(
        "invalid_delivery_timestamp",
        "Communication delivery timestamp is outside the observed request interval",
      );
    }
    clearTimeout(waiter.timer);
    communicationWaiters.delete(targetEventId);
    const visible = message.visible === true;
    const reportedReason =
      !visible && typeof message.reason === "string" && message.reason.trim()
        ? message.reason.trim().slice(0, 100)
        : null;
    if (reportedReason) waiter.record.reason = reportedReason;
    waiter.record.status = visible ? "delivered" : "delivery_failed";
    waiter.record.deliveredAtMs = message.deliveredAtMs;
    waiter.record.resolvedAtMs = observedAtMs;
    waiter.resolve({
      visible,
      deliveredAtMs: message.deliveredAtMs,
      observedAtMs,
      reason: visible ? null : reportedReason || "communication_not_visible",
    });
    emitEnvelope("event", {
      event: {
        type: "communication_receipt",
        targetEventId,
        visible,
        ...(reportedReason ? { reason: reportedReason } : {}),
        deliveredAtMs: message.deliveredAtMs,
        observedAtMs,
      },
    });
    onSettled();
    return { accepted: true, visible };
  }

  function cancelPending(reason) {
    const observedAtMs = readNow();
    for (const [id, waiter] of communicationWaiters) {
      clearTimeout(waiter.timer);
      waiter.record.status = "cancelled";
      waiter.record.resolvedAtMs = observedAtMs;
      waiter.resolve({ visible: false, reason, observedAtMs });
      communicationWaiters.delete(id);
    }
  }

  // Whether a required (non-optional) line is still waiting for its receipt.
  function hasPendingRequired() {
    return [...communicationWaiters.values()].some((waiter) => waiter.record.optional !== true);
  }

  function pendingRequiredDeliveries() {
    return [...communicationWaiters.values()]
      .filter((waiter) => waiter.record.optional !== true)
      .map((waiter) => waiter.delivery);
  }

  return {
    request,
    settle,
    cancelPending,
    hasPendingRequired,
    pendingRequiredDeliveries,
    communications,
    get pendingCount() {
      return communicationWaiters.size;
    },
    get droppedCommunications() {
      return droppedCommunications;
    },
  };
}
