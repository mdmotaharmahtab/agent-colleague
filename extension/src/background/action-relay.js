// Events from the local action helper: recording them on the session, checking
// each claimed result against verified tool receipts, and posting John's
// messages into Meet chat with a delivery receipt back to the helper. Also
// forwards Meet captions to the helper for the meeting record.

/* global ACTION_CHAT_TIMEOUT_MS, ACTION_COMMUNICATION_KINDS, ACTION_COMMUNICATION_LIMIT,
   ACTION_EVENT_ID_LIMIT, ACTION_EVENT_ID_RE, ACTION_EVENT_LIMIT, ACTION_RECEIPT_TIMEOUT_MS,
   errorText, GENERAL_MEETING_TASK_KIND, isSafeLocalWriteTool, now, SAFE_LOCAL_REMARK_LIMIT,
   SAFE_LOCAL_REMARK_MAX_CHARACTERS, SAFE_LOCAL_REMARK_MIN_INTERVAL_MS, SAFE_LOCAL_SEARCH_TOOL,
   SAFE_LOCAL_TASK_KIND, withTimeout -- from shared.js */
/* global mutateSession, ownsPageSession, pageSenderIdentity, sessionSnapshot
   -- from session-store.js */
/* global actionPayloadDepth, actionSessionContract, boundedActionPayload, boundedActionValue,
   cloneActionContractValue, isSafeLocalFinalizationEvent, retainActionReceipts,
   sameActionContractValue, sameOrderedActionContractValue, verifiedSearchReceiptFromProvider
   -- from action-records.js */
/* exported actionEventQueues, boundedPush, validSafeLocalSearchMatches, applyActionRelayEvent,
   relayPageCaptions */

const actionEventQueues = new Map();

function validActionRelayEnvelope(session, envelope) {
  return Boolean(
    session?.mode === "action" &&
    session.action &&
    envelope &&
    envelope.version === 1 &&
    envelope.runId === session.action.runId &&
    envelope.sessionId === session.sessionId &&
    ACTION_EVENT_ID_RE.test(envelope.eventId || "") &&
    Number.isFinite(envelope.atMs) &&
    ["ready", "event", "complete", "error"].includes(envelope.type) &&
    (envelope.type !== "ready" || envelope.taskKind === session.action.taskKind),
  );
}

function boundedPush(list, value, limit) {
  list.push(value);
  if (list.length > limit) list.splice(0, list.length - limit);
}

function normalizeActionCommunication(envelope) {
  const event = envelope?.event;
  if (
    envelope?.type !== "event" ||
    event?.type !== "communication" ||
    event.requiresDeliveryReceipt !== true ||
    !ACTION_COMMUNICATION_KINDS.has(event.kind) ||
    typeof event.text !== "string"
  ) {
    return null;
  }
  const text = event.text.replace(/\s+/g, " ").trim();
  const stateLabel = text.toLowerCase().replace(/[.!:]/g, "").trim();
  const relatedCallId = ACTION_EVENT_ID_RE.test(event.relatedCallId || "")
    ? event.relatedCallId
    : null;
  const applicationRequestId = [
    event.verifiedResult?.request_id,
    event.intent?.request_id,
    event.applicationRequestId,
  ].find((value) => ACTION_EVENT_ID_RE.test(value || ""));
  if (
    !text ||
    text.length > 2000 ||
    ["working", "done", "needs input", "needs_input", "failed"].includes(stateLabel)
  ) {
    return null;
  }
  return {
    eventId: envelope.eventId,
    kind: event.kind,
    text,
    status: "pending",
    requestedAtMs: envelope.atMs,
    deliveredAtMs: null,
    method: null,
    error: null,
    receiptAtMs: null,
    visible: false,
    ...(relatedCallId ? { relatedCallId } : {}),
    ...(applicationRequestId ? { applicationRequestId } : {}),
    ...(event.intent ? { intent: boundedActionValue(event.intent) } : {}),
    ...(Array.isArray(event.requestedFields)
      ? {
          requestedFields: event.requestedFields
            .filter((field) => typeof field === "string")
            .slice(0, 16)
            .map((field) => field.slice(0, 64)),
        }
      : {}),
    ...(event.verifiedResult ? { verifiedResult: boundedActionValue(event.verifiedResult) } : {}),
  };
}

function isAllowedVerifiedResult(action, value, intent = null) {
  const contract = actionSessionContract(action?.taskKind, action?.fixtureId);
  if (contract?.taskKind === SAFE_LOCAL_TASK_KIND) {
    if (intent === SAFE_LOCAL_SEARCH_TOOL) {
      return isVerifiedSafeLocalSearchResult(action, value);
    }
    // The finalization receipt is the proof; a search is not required for a
    // spreadsheet-only meeting.
    return isSafeLocalWriteTool(intent) && isVerifiedSafeLocalWorkbookResult(action, value);
  }
  if (contract?.taskKind === GENERAL_MEETING_TASK_KIND) {
    const expected = contract.allowedCalls.find(
      (call) => call.name === intent && sameOrderedActionContractValue(value, call.arguments),
    );
    return Boolean(
      expected &&
      action.events.some(
        (record) =>
          record?.event?.type === "tool_execution" &&
          record.event.name === expected.name &&
          record.event.applicationRequestId === expected.applicationRequestId &&
          record.event.mutationApplied === true &&
          Number.isFinite(record.event.committedAtMs),
      ),
    );
  }
  if (contract?.mode === "live") {
    // No expected answers in a live meeting: the result must be exactly what
    // the helper received from the colleague's tool call in this session. The
    // receipts outlast the event window, which a long meeting overruns.
    return (
      (action.receipts?.liveCalls || []).some((receipt) =>
        sameActionContractValue(receipt.arguments, value),
      ) ||
      action.events.some(
        (record) =>
          record?.event?.type === "tool_call_received" &&
          sameActionContractValue(record.event.arguments, value),
      )
    );
  }
  return Boolean(
    contract && contract.allowedCalls.some((allowed) => sameActionContractValue(value, allowed)),
  );
}

function validSafeLocalSearchMatches(value, { requireMatch = false } = {}) {
  if (!Array.isArray(value) || value.length > 20 || (requireMatch && value.length === 0)) {
    return false;
  }
  return value.every(
    (match) =>
      match &&
      typeof match === "object" &&
      !Array.isArray(match) &&
      Object.keys(match).sort().join(",") === "lineNumber,path" &&
      typeof match.path === "string" &&
      match.path.length > 0 &&
      match.path.length <= 500 &&
      !match.path.startsWith("/") &&
      !match.path.startsWith("\\") &&
      !match.path.split(/[\\/]/).includes("..") &&
      Number.isSafeInteger(match.lineNumber) &&
      match.lineNumber > 0,
  );
}

function verifiedSafeLocalSearchExecution(action, { requireMatch = false } = {}) {
  const accepted = (receipt) => receipt && (!requireMatch || receipt.matches.length > 0);
  for (const receipt of [...(action.receipts?.searches || [])].reverse()) {
    if (accepted(receipt)) {
      return { ...receipt, matches: cloneActionContractValue(receipt.matches) };
    }
  }
  // Fallback for action state recorded before the receipts ledger existed.
  for (const record of [...action.events].reverse()) {
    const receipt =
      record?.event?.type === "provider"
        ? verifiedSearchReceiptFromProvider(record.event.data)
        : null;
    if (accepted(receipt)) return receipt;
  }
  return null;
}

function isVerifiedSafeLocalSearchResult(action, value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "digest,matches,resultCount" ||
    !validSafeLocalSearchMatches(value.matches) ||
    value.resultCount !== value.matches.length ||
    !/^sha256:[a-f0-9]{64}$/.test(value.digest || "")
  ) {
    return false;
  }
  const verified = verifiedSafeLocalSearchExecution(action);
  return Boolean(
    verified &&
    verified.resultCount === value.resultCount &&
    verified.digest === value.digest &&
    sameActionContractValue(verified.matches, value.matches),
  );
}

function safeLocalCompletionRequiresMutation(action, intent) {
  return action?.taskKind !== SAFE_LOCAL_TASK_KIND || intent !== SAFE_LOCAL_SEARCH_TOOL;
}

function safeLocalCompletionRefusal(action, event) {
  const intent = event?.intent;
  if (
    safeLocalCompletionRequiresMutation(action, intent) &&
    !Number.isFinite(action?.committedAtMs)
  ) {
    return "no_commit";
  }
  const contract = actionSessionContract(action?.taskKind, action?.fixtureId);
  if (contract?.taskKind === SAFE_LOCAL_TASK_KIND && intent !== SAFE_LOCAL_SEARCH_TOOL) {
    if (!isSafeLocalWriteTool(intent)) return "intent";
    if (!isVerifiedSafeLocalWorkbookResult(action, event?.verifiedResult)) {
      const value = event?.verifiedResult;
      const shapeOnly =
        value &&
        typeof value === "object" &&
        JSON.stringify(Object.keys(value).sort()) ===
          JSON.stringify(["bytes", "path", "revision", "rowCount", "sha256", "verificationDigest"]);
      return shapeOnly ? "finalization_receipt" : "verified_result_shape";
    }
  }
  return isAllowedVerifiedResult(action, event?.verifiedResult, intent) ? null : "verified_result";
}

function completionRefusalError(action, event) {
  const reason = safeLocalCompletionRefusal(action, event);
  return reason ? `completion_before_commit:${reason}` : "completion_before_commit";
}

function isVerifiedSafeLocalWorkbookResult(action, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (
    JSON.stringify(keys) !==
    JSON.stringify(["bytes", "path", "revision", "rowCount", "sha256", "verificationDigest"])
  ) {
    return false;
  }
  if (
    typeof value.path !== "string" ||
    !/^outputs\/un-276\/un276-[a-f0-9]{24}\/[A-Za-z0-9._ -]+\.revision-\d{4}\.xlsx$/.test(
      value.path,
    ) ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > 100 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(value.sha256 || "") ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !value.path.endsWith(`.revision-${String(value.revision).padStart(4, "0")}.xlsx`) ||
    !Number.isSafeInteger(value.rowCount) ||
    value.rowCount < 1 ||
    !/^sha256:[a-f0-9]{64}$/.test(value.verificationDigest || "")
  ) {
    return false;
  }
  const matchesFinalization = (event) => {
    const verification = event?.verification;
    return Boolean(
      isSafeLocalFinalizationEvent(event) &&
      verification.path === value.path &&
      verification.bytes === value.bytes &&
      verification.sha256 === value.sha256 &&
      verification.rowCount === value.rowCount &&
      verification.digest === value.verificationDigest,
    );
  };
  return (
    (action.receipts?.finalizations || []).some(matchesFinalization) ||
    action.events.some((record) => matchesFinalization(record?.event))
  );
}

function hasToolReceipt(action, callId) {
  return (
    (action.receipts?.toolCalls || []).includes(callId) ||
    action.events.some(
      (record) =>
        record?.event?.type === "provider" &&
        record.event.data?.type === "tool.call.completed" &&
        record.event.data?.correlation?.callId === callId,
    )
  );
}

async function sendActionDeliveryReceipt(
  sessionId,
  eventId,
  deliveredAtMs,
  { visible = true, reason = null } = {},
) {
  let response;
  try {
    response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "ACTION_COMMUNICATION_DELIVERED",
        sessionId,
        eventId,
        deliveredAtMs,
        visible,
        ...(typeof reason === "string" && reason ? { reason: reason.slice(0, 100) } : {}),
      }),
      ACTION_RECEIPT_TIMEOUT_MS,
      "action_receipt_timeout",
    );
  } catch {
    response = null;
  }
  if (response?.ok) {
    await mutateSession((session) => {
      if (session.sessionId !== sessionId || !session.action) return;
      const record = session.action.communications.find((entry) => entry.eventId === eventId);
      if (record?.status === "delivered") record.receiptAtMs = now();
    });
    return true;
  }
  return false;
}

async function ensureActionTabVisible(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.active === true) return false;
    await chrome.tabs.update(tabId, { active: true });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return true;
  } catch {
    return false;
  }
}

async function deliverActionCommunication(sessionId, eventId) {
  const delivery = await mutateSession((session) => {
    if (session.sessionId !== sessionId || !session.action) return null;
    const record = session.action.communications.find((entry) => entry.eventId === eventId);
    if (!record) return null;
    if (record.status === "delivered") {
      return {
        alreadyDelivered: true,
        tabId: session.tabId,
        deliveredAtMs: record.deliveredAtMs,
      };
    }
    if (record.status !== "pending") return null;
    const communicationEvent = session.action.events.find(
      (entry) => entry.eventId === eventId,
    )?.event;
    const completionIntent = communicationEvent?.intent;
    if (
      record.kind === "completion" &&
      ((safeLocalCompletionRequiresMutation(session.action, completionIntent) &&
        !Number.isFinite(session.action.committedAtMs)) ||
        !isAllowedVerifiedResult(
          session.action,
          communicationEvent?.verifiedResult,
          completionIntent,
        ))
    ) {
      record.status = "failed";
      record.error = completionRefusalError(session.action, communicationEvent);
      return { rejected: true, error: record.error };
    }
    record.status = "delivering";
    return { alreadyDelivered: false, tabId: session.tabId, text: record.text };
  });
  if (!delivery) return { ok: false, error: "communication_not_deliverable" };
  if (delivery.rejected) {
    await sendActionDeliveryReceipt(sessionId, eventId, now(), {
      visible: false,
      reason: delivery.error || "completion_before_commit",
    });
    return { ok: false, error: "communication_not_deliverable" };
  }
  // Google Meet throttles a hidden tab and may move the call into a
  // picture-in-picture window, which hides the chat input from the content
  // script. Front the tab before posting so the message can be typed and seen.
  await ensureActionTabVisible(delivery.tabId);
  if (delivery.alreadyDelivered) {
    const receipt = await sendActionDeliveryReceipt(sessionId, eventId, delivery.deliveredAtMs);
    return { ok: receipt, duplicate: true };
  }

  let response;
  try {
    response = await withTimeout(
      chrome.tabs.sendMessage(delivery.tabId, {
        type: "POST_CHAT",
        text: delivery.text,
        eventId,
      }),
      ACTION_CHAT_TIMEOUT_MS,
      "action_chat_timeout",
    );
  } catch {
    response = null;
  }
  const postedAtMs = Number.isFinite(response?.postedAtMs) ? response.postedAtMs : null;
  const posted = Boolean(
    response?.ok === true &&
    response.eventId === eventId &&
    postedAtMs !== null &&
    typeof response.method === "string",
  );
  await mutateSession((session) => {
    if (session.sessionId !== sessionId || !session.action) return;
    const record = session.action.communications.find((entry) => entry.eventId === eventId);
    if (!record || record.status !== "delivering") return;
    record.status = posted ? "delivered" : "failed";
    record.deliveredAtMs = postedAtMs;
    record.visible = posted;
    record.method = posted ? response.method.slice(0, 32) : null;
    record.error = posted
      ? null
      : String(response?.reason || "meet_chat_delivery_failed").slice(0, 100);
    if (posted) session.action.counters.delivered += 1;
  });
  if (!posted) {
    await sendActionDeliveryReceipt(sessionId, eventId, now(), {
      visible: false,
      reason: String(response?.reason || "meet_chat_delivery_failed").slice(0, 100),
    });
    return { ok: false, error: "meet_chat_delivery_failed" };
  }
  const receipt = await sendActionDeliveryReceipt(sessionId, eventId, postedAtMs);
  return { ok: receipt, deliveredAtMs: postedAtMs };
}

async function processActionRelayEvent(message) {
  const sessionId = message?.sessionId;
  const envelope = message?.payload;
  let communication = null;
  let duplicateDelivery = null;
  const admitted = await mutateSession((session) => {
    if (
      session.sessionId !== sessionId ||
      !["starting", "running", "stopping"].includes(session.status) ||
      !validActionRelayEnvelope(session, envelope)
    ) {
      return false;
    }
    const action = session.action;
    if (action.seenEventIds.includes(envelope.eventId)) {
      action.counters.duplicates += 1;
      const prior = action.communications.find((entry) => entry.eventId === envelope.eventId);
      if (prior?.status === "delivered") duplicateDelivery = prior;
      return true;
    }
    boundedPush(action.seenEventIds, envelope.eventId, ACTION_EVENT_ID_LIMIT);
    const record = {
      eventId: envelope.eventId,
      type: envelope.type,
      atMs: envelope.atMs,
      ...(envelope.event
        ? {
            event: boundedActionPayload(envelope.event, 16000, actionPayloadDepth(action.taskKind)),
          }
        : {}),
      ...(typeof envelope.code === "string" ? { code: envelope.code.slice(0, 100) } : {}),
      ...(envelope.type === "ready"
        ? {
            routeId: typeof envelope.routeId === "string" ? envelope.routeId.slice(0, 100) : null,
            taskKind: typeof envelope.taskKind === "string" ? envelope.taskKind.slice(0, 32) : null,
            inputSampleRate: Number.isSafeInteger(envelope.inputSampleRate)
              ? envelope.inputSampleRate
              : null,
            model: typeof envelope.model === "string" ? envelope.model.slice(0, 100) : null,
            backendModel:
              typeof envelope.backendModel === "string"
                ? envelope.backendModel.slice(0, 100)
                : null,
          }
        : {}),
    };
    boundedPush(action.events, record, ACTION_EVENT_LIMIT);
    action.counters.events += 1;
    retainActionReceipts(action, record);

    if (envelope.type === "ready") {
      action.status = "ready";
      action.inputSampleRate = Number.isSafeInteger(envelope.inputSampleRate)
        ? envelope.inputSampleRate
        : action.inputSampleRate;
      action.model = typeof envelope.model === "string" ? envelope.model.slice(0, 100) : null;
      action.backendModel =
        typeof envelope.backendModel === "string" ? envelope.backendModel.slice(0, 100) : null;
    }
    if (
      envelope.type === "event" &&
      envelope.event?.type === "tool_execution" &&
      envelope.event.mutationApplied === true &&
      Number.isFinite(envelope.event.committedAtMs)
    ) {
      action.committedAtMs = envelope.event.committedAtMs;
    }
    if (envelope.type === "event" && envelope.event?.type === "evidence_snapshot") {
      action.snapshot = boundedActionPayload(
        envelope.event.snapshot,
        128000,
        actionPayloadDepth(action.taskKind),
      );
    }
    if (envelope.type === "complete") {
      const { snapshot, ...completion } = envelope;
      action.completion = boundedActionPayload(
        completion,
        16000,
        actionPayloadDepth(action.taskKind),
      );
      if (snapshot) {
        action.snapshot = boundedActionPayload(
          snapshot,
          128000,
          actionPayloadDepth(action.taskKind),
        );
      }
      action.status = "complete";
    }
    if (envelope.type === "error") {
      action.error = String(envelope.message || envelope.code || "action_relay_error").slice(
        0,
        500,
      );
      if (envelope.fatal === true) action.status = "error";
    }

    communication = normalizeActionCommunication(envelope);
    if (communication) {
      const priorDeliveredIdentity = action.communications.find(
        (prior) =>
          prior.status === "delivered" &&
          prior.kind === communication.kind &&
          ((communication.relatedCallId && prior.relatedCallId === communication.relatedCallId) ||
            (communication.applicationRequestId &&
              prior.applicationRequestId === communication.applicationRequestId)),
      );
      if (priorDeliveredIdentity) {
        action.counters.duplicates += 1;
        duplicateDelivery = {
          eventId: communication.eventId,
          deliveredAtMs: now(),
        };
        communication = null;
      }
    }
    if (communication) {
      if (communication.kind === "acknowledgement") {
        const relatedCallId = envelope.event?.relatedCallId;
        const validActionAcknowledgement =
          action.taskKind === "action_item" &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isAllowedVerifiedResult(action, envelope.event?.intent);
        const validSafeLocalAcknowledgement =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isSafeLocalWriteTool(envelope.event?.intent);
        if (!validActionAcknowledgement && !validSafeLocalAcknowledgement) communication = null;
      }
      if (communication && communication.kind === "progress") {
        // A per-write confirmation must follow the tool call it confirms.
        const relatedCallId = envelope.event?.relatedCallId;
        const valid =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          typeof relatedCallId === "string" &&
          hasToolReceipt(action, relatedCallId) &&
          isSafeLocalWriteTool(envelope.event?.intent);
        if (!valid) communication = null;
      }
      if (communication && communication.kind === "remark") {
        // John's own words: bounded length, paced, and only in a safe-local session.
        const lastRemark = [...action.communications]
          .reverse()
          .find((entry) => entry.kind === "remark");
        const remarkCount = Number.isSafeInteger(action.counters.remarks)
          ? action.counters.remarks
          : 0;
        const valid =
          action.taskKind === SAFE_LOCAL_TASK_KIND &&
          communication.text.length <= SAFE_LOCAL_REMARK_MAX_CHARACTERS &&
          remarkCount < SAFE_LOCAL_REMARK_LIMIT &&
          (!lastRemark ||
            !Number.isFinite(lastRemark.requestedAtMs) ||
            !Number.isFinite(communication.requestedAtMs) ||
            communication.requestedAtMs - lastRemark.requestedAtMs >=
              SAFE_LOCAL_REMARK_MIN_INTERVAL_MS);
        if (!valid) communication = null;
        else action.counters.remarks = remarkCount + 1;
      }
      if (
        communication &&
        action.taskKind === SAFE_LOCAL_TASK_KIND &&
        ![
          "acknowledgement",
          "clarification",
          "completion",
          "failure",
          "progress",
          "remark",
        ].includes(communication.kind)
      ) {
        communication = null;
      } else if (
        communication &&
        action.taskKind === SAFE_LOCAL_TASK_KIND &&
        communication.kind === "clarification" &&
        (envelope.event?.intent !== "clarify_action" || !/\?\s*$/.test(communication.text))
      ) {
        communication = null;
      } else if (
        communication &&
        communication.kind === "completion" &&
        ((safeLocalCompletionRequiresMutation(action, envelope.event?.intent) &&
          !Number.isFinite(action.committedAtMs)) ||
          !isAllowedVerifiedResult(action, envelope.event?.verifiedResult, envelope.event?.intent))
      ) {
        communication.status = "failed";
        communication.error = completionRefusalError(action, envelope.event);
      }
      if (communication) {
        boundedPush(action.communications, communication, ACTION_COMMUNICATION_LIMIT);
        action.counters.communications += 1;
      }
    }
    return true;
  });
  if (!admitted) return { ok: false, stale: true };
  if (duplicateDelivery) {
    const receipt = await sendActionDeliveryReceipt(
      sessionId,
      duplicateDelivery.eventId,
      duplicateDelivery.deliveredAtMs,
    );
    return { ok: receipt, duplicate: true };
  }
  if (communication?.status === "pending") {
    return deliverActionCommunication(sessionId, communication.eventId);
  }
  if (communication?.status === "failed") {
    await sendActionDeliveryReceipt(sessionId, communication.eventId, now(), {
      visible: false,
      reason: communication.error || "communication_rejected",
    });
    return { ok: false, error: "communication_not_deliverable" };
  }
  return { ok: true };
}

function applyActionRelayEvent(message) {
  const sessionId = message?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    return Promise.resolve({ ok: false, stale: true });
  }
  const prior = actionEventQueues.get(sessionId) || Promise.resolve();
  const operation = prior.catch(() => {}).then(() => processActionRelayEvent(message));
  const tracked = operation.finally(() => {
    if (actionEventQueues.get(sessionId) === tracked) actionEventQueues.delete(sessionId);
  });
  actionEventQueues.set(sessionId, tracked);
  return operation;
}

// Meet caption lines from the page that owns the running action session are
// forwarded to the offscreen relay for the meeting record. They never
// enter the model's input; the sidecar stores them beside the provider transcript.
const PAGE_CAPTION_LINE_LIMIT = 200;
async function relayPageCaptions(message, sender) {
  const identity = pageSenderIdentity(sender);
  if (!identity.ok) return identity;
  const session = await sessionSnapshot();
  if (
    !session.sessionId ||
    session.sessionId !== message?.sessionId ||
    !ownsPageSession(session, identity) ||
    !session.action ||
    !["starting", "running"].includes(session.status)
  ) {
    return { ok: false, error: "not_session_owner" };
  }
  const lines = Array.isArray(message.lines)
    ? message.lines
        .slice(0, PAGE_CAPTION_LINE_LIMIT)
        .map((line) => ({
          atMs: Number(line?.atMs),
          speaker: typeof line?.speaker === "string" ? line.speaker.slice(0, 80) : null,
          text: typeof line?.text === "string" ? line.text.slice(0, 600) : "",
        }))
        .filter((line) => line.text.trim() && Number.isFinite(line.atMs) && line.atMs >= 0)
    : [];
  if (!lines.length) return { ok: false, error: "no_caption_lines" };
  try {
    const response = await withTimeout(
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "ACTION_CAPTIONS",
        sessionId: session.sessionId,
        lines,
      }),
      5_000,
      "caption_relay_timeout",
    );
    return response && typeof response === "object"
      ? response
      : { ok: false, error: "offscreen_no_response" };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
