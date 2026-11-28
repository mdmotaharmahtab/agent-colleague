// The action part of a session record: which contract a session runs under (a
// test recording's or a live meeting's), its fresh and restored state, bounded
// event payloads, and the tool receipts kept for the completion checks.

/* global ACTION_COMMUNICATION_KINDS, ACTION_COMMUNICATION_LIMIT, ACTION_EVENT_ID_LIMIT,
   ACTION_EVENT_ID_RE, ACTION_EVENT_LIMIT, ACTION_ROUTES, ACTION_TASK_KINDS, BRIDGE_ID_RE,
   GENERAL_MEETING_TASK_KIND, isSafeLocalWriteTool, now, SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE,
   SAFE_LOCAL_SEARCH_TOOL, SAFE_LOCAL_TASK_KIND -- from shared.js */
/* global ACTION_FIXTURE_CONTRACTS, DEFAULT_ACTION_FIXTURE_IDS -- from fixture-contracts.js */
/* global boundedPush, validSafeLocalSearchMatches -- from action-relay.js */
/* exported boundedActionValue, boundedActionPayload, actionPayloadDepth, actionTaskContract,
   liveActionContract, actionSessionContract, actionContractStartFields, demoFixtureId,
   cloneActionContractValue, sameActionContractValue, sameOrderedActionContractValue,
   sameAllowedCallContract, freshActionState, isSafeLocalFinalizationEvent,
   verifiedSearchReceiptFromProvider, retainActionReceipts, normalizeActionState */

function boundedActionValue(value, depth = 0, maxDepth = 5) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.slice(0, 4000);
  if (depth >= maxDepth || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    return value.slice(-64).map((item) => boundedActionValue(item, depth + 1, maxDepth));
  }
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    if (key !== "project_key" && /key|token|authorization|password|secret|credential/i.test(key)) {
      continue;
    }
    output[key.slice(0, 100)] = boundedActionValue(item, depth + 1, maxDepth);
  }
  return output;
}

function boundedActionPayload(value, maxCharacters = 16000, maxDepth = 5) {
  const safe = boundedActionValue(value, 0, maxDepth);
  let serialized;
  try {
    serialized = JSON.stringify(safe);
  } catch {
    return { truncated: true, reason: "not_serializable" };
  }
  if (serialized.length <= maxCharacters) return safe;
  return {
    truncated: true,
    originalCharacters: serialized.length,
    ...(typeof safe?.type === "string" ? { type: safe.type.slice(0, 100) } : {}),
  };
}

function actionPayloadDepth(taskKind) {
  return [SAFE_LOCAL_TASK_KIND, GENERAL_MEETING_TASK_KIND].includes(taskKind) ? 8 : 5;
}

function actionTaskContract(taskKind, fixtureId) {
  const contract = ACTION_FIXTURE_CONTRACTS[fixtureId];
  return contract?.taskKind === taskKind ? contract : null;
}

// A session started without a recording is a live meeting: there are no
// expected answers to match and no timing gate, so only the meeting date and
// John's own name go to the helper. The meeting companion's tools only make
// evaluation receipts for a recording, so it has no live form.
const LIVE_ACTION_TASK_KINDS = new Set(["action_item", "meeting_summary", SAFE_LOCAL_TASK_KIND]);
const LIVE_ASSISTANT_ALIAS = "John";

function localIsoDate(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function liveActionContract(taskKind, meetingDate = localIsoDate(now())) {
  if (!LIVE_ACTION_TASK_KINDS.has(taskKind)) return null;
  return {
    mode: "live",
    taskKind,
    fixtureId: null,
    applicationContext: {
      meetingDate,
      participantNames: [LIVE_ASSISTANT_ALIAS],
      assistantAlias: LIVE_ASSISTANT_ALIAS,
    },
  };
}

// A fixtureId names the recording a session is checked against; a session
// without one is live.
function actionSessionContract(taskKind, fixtureId) {
  return fixtureId ? actionTaskContract(taskKind, fixtureId) : liveActionContract(taskKind);
}

// The contract part of the start message the helper receives.
function actionContractStartFields(contract) {
  const applicationContext = cloneActionContractValue(contract.applicationContext);
  return contract.mode === "live"
    ? { mode: "live", applicationContext }
    : {
        fixtureId: contract.fixtureId,
        decisionAnchor: { ...contract.decisionAnchor },
        allowedCalls: cloneActionContractValue(contract.allowedCalls),
        applicationContext,
      };
}

// A demo replays a recording, so a demo that names none uses the task's default.
function demoFixtureId(command) {
  return command.fixtureId || DEFAULT_ACTION_FIXTURE_IDS[command.taskKind];
}

function cloneActionContractValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalActionContractValue(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalActionContractValue)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalActionContractValue(value[key])]),
  );
}

function sameActionContractValue(left, right) {
  return (
    JSON.stringify(canonicalActionContractValue(left)) ===
    JSON.stringify(canonicalActionContractValue(right))
  );
}

function canonicalOrderedActionContractValue(value) {
  if (Array.isArray(value)) return value.map(canonicalOrderedActionContractValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalOrderedActionContractValue(value[key])]),
  );
}

function sameOrderedActionContractValue(left, right) {
  return (
    JSON.stringify(canonicalOrderedActionContractValue(left)) ===
    JSON.stringify(canonicalOrderedActionContractValue(right))
  );
}

function sameAllowedCallContract(taskKind, left, right) {
  return taskKind === GENERAL_MEETING_TASK_KIND
    ? sameOrderedActionContractValue(left, right)
    : sameActionContractValue(left, right);
}

function freshActionState(routeId, runId, taskKind = "action_item", fixtureId = null) {
  const contract =
    actionSessionContract(taskKind, fixtureId) ||
    actionTaskContract("action_item", DEFAULT_ACTION_FIXTURE_IDS.action_item);
  return {
    routeId,
    runId,
    taskKind: contract.taskKind,
    fixtureId: contract.fixtureId,
    applicationContext: cloneActionContractValue(contract.applicationContext),
    status: "starting",
    inputSampleRate: null,
    model: null,
    backendModel: null,
    perception: null,
    events: [],
    communications: [],
    seenEventIds: [],
    receipts: freshActionReceipts(),
    snapshot: null,
    completion: null,
    committedAtMs: null,
    error: null,
    counters: { events: 0, communications: 0, delivered: 0, duplicates: 0, remarks: 0 },
  };
}

// Verified tool receipts must outlive the bounded event window. A real meeting
// relays far more than ACTION_EVENT_LIMIT events between the early project
// search and the completion message that has to cite it, so the receipts the
// completion gates depend on are retained separately from the event log.
const ACTION_RECEIPT_LIMIT = 32;

function freshActionReceipts() {
  return { toolCalls: [], searches: [], finalizations: [] };
}

function normalizeActionReceipts(raw) {
  const receipts = freshActionReceipts();
  if (!raw || typeof raw !== "object") return receipts;
  if (Array.isArray(raw.toolCalls)) {
    receipts.toolCalls = raw.toolCalls
      .filter((id) => typeof id === "string" && id.length > 0 && id.length <= 200)
      .slice(-ACTION_RECEIPT_LIMIT);
  }
  if (Array.isArray(raw.searches)) {
    receipts.searches = raw.searches
      .filter(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(entry.applicationInvocationId || "") &&
          validSafeLocalSearchMatches(entry.matches) &&
          entry.resultCount === entry.matches.length &&
          /^sha256:[a-f0-9]{64}$/.test(entry.digest || ""),
      )
      .slice(-ACTION_RECEIPT_LIMIT)
      .map((entry) => ({
        applicationInvocationId: entry.applicationInvocationId,
        matches: cloneActionContractValue(entry.matches),
        resultCount: entry.resultCount,
        digest: entry.digest,
      }));
  }
  if (Array.isArray(raw.finalizations)) {
    receipts.finalizations = raw.finalizations
      .map((entry) => boundedActionPayload(entry, 4000, 8))
      .filter((entry) => isSafeLocalFinalizationEvent(entry))
      .slice(-ACTION_RECEIPT_LIMIT);
  }
  return receipts;
}

function isSafeLocalFinalizationEvent(event) {
  return Boolean(
    event &&
    typeof event === "object" &&
    event.type === "tool_execution" &&
    event.source === "application_finalization" &&
    isSafeLocalWriteTool(event.name) &&
    SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(event.applicationInvocationId || "") &&
    event.mutationApplied === true &&
    Number.isFinite(event.committedAtMs) &&
    event.resultCode === "capability_verified" &&
    event.verification?.ok === true,
  );
}

function verifiedSearchReceiptFromProvider(data) {
  const execution = data?.execution;
  const result = execution?.result;
  const value = result?.value;
  const verification = result?.verification;
  if (
    data?.type === "tool.result.sent" &&
    data.name === SAFE_LOCAL_SEARCH_TOOL &&
    execution?.ok === true &&
    execution.mutationApplied === false &&
    result?.code === "capability_verified" &&
    result.capabilityId === "project.search" &&
    SAFE_LOCAL_APPLICATION_INVOCATION_ID_RE.test(result.applicationInvocationId || "") &&
    validSafeLocalSearchMatches(value?.matches) &&
    verification?.ok === true &&
    verification.resultCount === value.matches.length &&
    /^sha256:[a-f0-9]{64}$/.test(verification.digest || "")
  ) {
    return {
      applicationInvocationId: result.applicationInvocationId,
      matches: cloneActionContractValue(value.matches),
      resultCount: verification.resultCount,
      digest: verification.digest,
    };
  }
  return null;
}

function retainActionReceipts(action, record) {
  const event = record?.event;
  if (!event || typeof event !== "object") return;
  if (!action.receipts) action.receipts = freshActionReceipts();
  if (event.type === "provider") {
    const data = event.data;
    const callId = data?.type === "tool.call.completed" ? data.correlation?.callId : null;
    if (typeof callId === "string" && callId) {
      boundedPush(action.receipts.toolCalls, callId.slice(0, 200), ACTION_RECEIPT_LIMIT);
    }
    const search = verifiedSearchReceiptFromProvider(data);
    if (search) boundedPush(action.receipts.searches, search, ACTION_RECEIPT_LIMIT);
    return;
  }
  if (isSafeLocalFinalizationEvent(event)) {
    boundedPush(
      action.receipts.finalizations,
      boundedActionPayload(event, 4000, 8),
      ACTION_RECEIPT_LIMIT,
    );
  }
}

function normalizeActionState(raw) {
  if (!raw || !ACTION_ROUTES.has(raw.routeId) || !BRIDGE_ID_RE.test(raw.runId || "")) {
    return null;
  }
  const taskKind = raw.taskKind === undefined ? "action_item" : raw.taskKind;
  if (!ACTION_TASK_KINDS.has(taskKind)) return null;
  const contract = actionSessionContract(taskKind, raw.fixtureId);
  if (!contract) return null;
  const action = freshActionState(raw.routeId, raw.runId, taskKind, contract.fixtureId);
  action.status = [
    "starting",
    "ready",
    "running",
    "stopping",
    "stopped",
    "complete",
    "error",
  ].includes(raw.status)
    ? raw.status
    : "error";
  action.inputSampleRate =
    Number.isSafeInteger(raw.inputSampleRate) && [16000, 24000].includes(raw.inputSampleRate)
      ? raw.inputSampleRate
      : null;
  action.model = typeof raw.model === "string" ? raw.model.slice(0, 100) : null;
  action.backendModel =
    typeof raw.backendModel === "string" ? raw.backendModel.slice(0, 100) : null;
  action.perception = raw.perception ? boundedActionPayload(raw.perception, 4000) : null;
  action.events = Array.isArray(raw.events)
    ? raw.events
        .slice(-ACTION_EVENT_LIMIT)
        .map((event) => boundedActionPayload(event, 16000, actionPayloadDepth(taskKind)))
    : [];
  action.communications = Array.isArray(raw.communications)
    ? raw.communications
        .filter(
          (entry) =>
            entry &&
            ACTION_EVENT_ID_RE.test(entry.eventId || "") &&
            ACTION_COMMUNICATION_KINDS.has(entry.kind) &&
            typeof entry.text === "string",
        )
        .slice(-ACTION_COMMUNICATION_LIMIT)
        .map((entry) => ({
          eventId: entry.eventId,
          kind: entry.kind,
          text: entry.text.slice(0, 2000),
          status: ["pending", "delivering", "delivered", "failed"].includes(entry.status)
            ? entry.status
            : "failed",
          requestedAtMs: Number.isFinite(entry.requestedAtMs) ? entry.requestedAtMs : null,
          deliveredAtMs: Number.isFinite(entry.deliveredAtMs) ? entry.deliveredAtMs : null,
          method: typeof entry.method === "string" ? entry.method.slice(0, 32) : null,
          error: typeof entry.error === "string" ? entry.error.slice(0, 100) : null,
          receiptAtMs: Number.isFinite(entry.receiptAtMs) ? entry.receiptAtMs : null,
          visible: entry.visible === true,
          ...(ACTION_EVENT_ID_RE.test(entry.relatedCallId || "")
            ? { relatedCallId: entry.relatedCallId }
            : {}),
          ...(ACTION_EVENT_ID_RE.test(entry.applicationRequestId || "")
            ? { applicationRequestId: entry.applicationRequestId }
            : {}),
          ...(entry.intent ? { intent: boundedActionValue(entry.intent) } : {}),
          ...(Array.isArray(entry.requestedFields)
            ? {
                requestedFields: entry.requestedFields
                  .filter((field) => typeof field === "string")
                  .slice(0, 16)
                  .map((field) => field.slice(0, 64)),
              }
            : {}),
          ...(entry.verifiedResult
            ? { verifiedResult: boundedActionValue(entry.verifiedResult) }
            : {}),
        }))
    : [];
  action.seenEventIds = Array.isArray(raw.seenEventIds)
    ? [...new Set(raw.seenEventIds.filter((id) => ACTION_EVENT_ID_RE.test(id)))].slice(
        -ACTION_EVENT_ID_LIMIT,
      )
    : [];
  action.snapshot = raw.snapshot
    ? boundedActionPayload(raw.snapshot, 128000, actionPayloadDepth(taskKind))
    : null;
  action.completion = raw.completion
    ? boundedActionPayload(raw.completion, 16000, actionPayloadDepth(taskKind))
    : null;
  action.committedAtMs = Number.isFinite(raw.committedAtMs) ? raw.committedAtMs : null;
  action.receipts = normalizeActionReceipts(raw.receipts);
  action.error = typeof raw.error === "string" ? raw.error.slice(0, 500) : null;
  action.counters = {
    events: Number.isSafeInteger(raw.counters?.events) ? raw.counters.events : action.events.length,
    communications: Number.isSafeInteger(raw.counters?.communications)
      ? raw.counters.communications
      : action.communications.length,
    delivered: Number.isSafeInteger(raw.counters?.delivered)
      ? raw.counters.delivered
      : action.communications.filter((entry) => entry.status === "delivered").length,
    duplicates: Number.isSafeInteger(raw.counters?.duplicates) ? raw.counters.duplicates : 0,
    remarks: Number.isSafeInteger(raw.counters?.remarks) ? raw.counters.remarks : 0,
  };
  return action;
}
