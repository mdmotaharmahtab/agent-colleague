// The end-of-input pass for GPT-Live sessions. The live model may miss a request
// spoken late or subtly, so after audio ends one fresh reasoning pass reads the
// whole transcript with receipts of what is already done; missing work runs
// through the normal tool path and nothing already committed is repeated.

import { performance } from "node:perf_hooks";

import { ProtocolError } from "./protocol.mjs";
import { clone, errorDetail } from "./redaction.mjs";
import { TASK_KINDS } from "./session-start.mjs";
import { settleWithTimeout } from "./timeouts.mjs";

const GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS = 8_000;

function reconciliationErrorProgress(error) {
  return {
    responseSteps:
      Number.isSafeInteger(error?.responseSteps) && error.responseSteps >= 0
        ? error.responseSteps
        : 0,
    toolResults: Array.isArray(error?.toolResults) ? error.toolResults.length : 0,
  };
}

// Whether every expected tool name has a committed call (one call per name).
function toolNamesComplete(expectedNames, committedCalls) {
  const remainingNames = [...expectedNames];
  const committedNames = (committedCalls || []).map((entry) => entry.name);
  for (const name of committedNames) {
    const index = remainingNames.indexOf(name);
    if (index >= 0) remainingNames.splice(index, 1);
  }
  return remainingNames.length === 0;
}

function committedCallReceipts(committedCalls) {
  if (!Array.isArray(committedCalls)) return [];
  return committedCalls.map((entry) => ({
    name: entry.name,
    receipt: clone(entry.receipt),
  }));
}

/**
 * The shared context of both passes.
 * @typedef {object} ReconciliationContext
 * @property {object} client the provider client (GPT-Live)
 * @property {object} route the session route
 * @property {string[]} secrets
 * @property {Function} emitError
 * @property {(timeoutMs: number) => Promise<object>} drainToolCalls waits for queued tool calls
 * @property {() => void} abortProvider aborts provider work after a timeout
 */

/**
 * Safe-local GPT-Live sessions: the live front end may never delegate a line
 * that was spoken late or subtly, so after input ends the application runs
 * one fresh reasoning pass over the complete transcript with the same two
 * safe tools and the committed receipts. Missing lines are written through
 * the normal tool path; nothing already committed is repeated. Failure here
 * is recorded and never turns a verified partial workbook into a false
 * success, because finalization still requires reopened-file verification.
 * @param {number} timeoutMs
 * @param {ReconciliationContext & { committedReceipts: () => object[] }} context
 */
export async function reconcileSafeLocalEndOfInput(
  timeoutMs,
  { client, route, secrets, emitError, drainToolCalls, abortProvider, committedReceipts },
) {
  const startedAt = performance.now();
  const remaining = (reserveMs = 0) =>
    Math.max(1, timeoutMs - Math.round(performance.now() - startedAt) - reserveMs);
  const base = {
    required: true,
    attempted: false,
    ready: false,
    timedOut: false,
    model: route.reconciliationModel ?? null,
    reasoningEffort: route.reconciliationReasoningEffort ?? null,
    responseSteps: 0,
    toolResults: 0,
    nonFatal: true,
  };
  const failure = (code, extra = {}) => {
    emitError(new ProtocolError(code, "Safe-local end-of-input reconciliation did not complete"));
    return { ...base, ...extra, error: code };
  };
  if (
    typeof client?.waitForInputTranscriptQuiescence !== "function" ||
    typeof client?.waitForNativeDelegatedResponses !== "function" ||
    typeof client?.reconcileConcreteEndOfInput !== "function"
  ) {
    return failure("safe_local_reconciliation_unavailable");
  }
  const quiescenceTimeoutMs = Math.min(GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS, remaining());
  const quiescence = await settleWithTimeout(
    client.waitForInputTranscriptQuiescence({ timeoutMs: quiescenceTimeoutMs }),
    quiescenceTimeoutMs,
  );
  if (
    quiescence.timedOut ||
    quiescence.error ||
    quiescence.value?.drained === false ||
    quiescence.value?.quiet !== true
  ) {
    return failure("transcript_quiescence_incomplete", {
      timedOut: quiescence.timedOut === true,
      quiescence: quiescence.value ?? null,
    });
  }
  const nativeWait = await settleWithTimeout(
    client.waitForNativeDelegatedResponses({ timeoutMs: remaining() }),
    remaining(),
  );
  if (nativeWait.timedOut || nativeWait.error || nativeWait.value?.drained !== true) {
    return failure("native_delegated_response_incomplete", {
      timedOut: nativeWait.timedOut === true,
      quiescence: quiescence.value,
      nativeResponses: nativeWait.value ?? null,
    });
  }
  const concrete = await settleWithTimeout(
    client.reconcileConcreteEndOfInput({
      committedReceipts: committedReceipts(),
      nativeResponseTimeoutMs: remaining(),
    }),
    remaining(Math.min(500, Math.floor(timeoutMs / 4))),
  );
  if (concrete.timedOut || concrete.error) {
    if (concrete.timedOut) abortProvider();
    const progress = concrete.timedOut
      ? { responseSteps: 0, toolResults: 0 }
      : reconciliationErrorProgress(concrete.error);
    const detail = concrete.timedOut
      ? { code: "safe_local_reconciliation_timeout" }
      : errorDetail(concrete.error, secrets, "safe_local_reconciliation_failed");
    return failure(detail.code, {
      attempted: true,
      timedOut: concrete.timedOut === true,
      quiescence: quiescence.value,
      nativeResponses: nativeWait.value,
      responseSteps: progress.responseSteps,
      toolResults: progress.toolResults,
    });
  }
  const toolDrain = await drainToolCalls(remaining());
  return {
    ...base,
    attempted: true,
    ready: toolDrain.drained === true,
    timedOut: toolDrain.timedOut === true,
    quiescence: quiescence.value,
    nativeResponses: nativeWait.value,
    toolDrain,
    model: concrete.value?.model ?? route.reconciliationModel ?? null,
    reasoningEffort: concrete.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
    responseSteps: concrete.value?.responseSteps ?? null,
    toolResults: Array.isArray(concrete.value?.toolResults) ? concrete.value.toolResults.length : 0,
    committedReceipts: committedReceipts().length,
  };
}

/**
 * The general meeting companion's pass: first the concrete tools, then the
 * meeting summary, each only when its expected calls are still missing.
 * @param {number} timeoutMs
 * @param {ReconciliationContext & { taskKind: string, expectedNames: string[],
 *   committedCalls: () => object[] | undefined }} context
 */
export async function reconcileGptLiveEndOfInput(
  timeoutMs,
  {
    taskKind,
    client,
    route,
    secrets,
    emitError,
    drainToolCalls,
    abortProvider,
    expectedNames,
    committedCalls,
  },
) {
  const generalMeetingCallsComplete = () =>
    taskKind === TASK_KINDS.generalMeetingCompanion &&
    committedCalls()?.length === expectedNames.length;
  const generalMeetingToolNamesComplete = (names) => toolNamesComplete(names, committedCalls());
  const verifiedCommittedReceipts = () => committedCallReceipts(committedCalls());
  const startedAt = performance.now();
  const remaining = (reserveMs = 0) =>
    Math.max(1, timeoutMs - Math.round(performance.now() - startedAt) - reserveMs);
  if (taskKind !== TASK_KINDS.generalMeetingCompanion || route?.id !== "openai-live-delegated") {
    return { required: false, attempted: false };
  }
  if (typeof client?.waitForInputTranscriptQuiescence !== "function") {
    const error = new ProtocolError(
      "transcript_quiescence_unavailable",
      "GPT-Live cannot reconcile before its input transcript becomes quiet",
    );
    emitError(error);
    return { required: true, attempted: false, ready: false, error: error.code };
  }
  const quiescenceTimeoutMs = Math.min(GPT_LIVE_TRANSCRIPT_QUIESCENCE_TIMEOUT_MS, remaining());
  const quiescence = await settleWithTimeout(
    client.waitForInputTranscriptQuiescence({ timeoutMs: quiescenceTimeoutMs }),
    quiescenceTimeoutMs,
  );
  if (
    quiescence.timedOut ||
    quiescence.error ||
    quiescence.value?.drained === false ||
    quiescence.value?.quiet !== true
  ) {
    const code =
      quiescence.timedOut || quiescence.value?.timedOut
        ? "transcript_quiescence_timeout"
        : quiescence.error
          ? errorDetail(quiescence.error, secrets).code
          : "transcript_quiescence_incomplete";
    emitError(
      new ProtocolError(
        code,
        "GPT-Live input transcript did not become quiet before reconciliation",
      ),
    );
    return {
      required: true,
      attempted: false,
      ready: false,
      timedOut: quiescence.timedOut || quiescence.value?.timedOut === true,
      error: code,
    };
  }
  if (typeof client?.waitForNativeDelegatedResponses !== "function") {
    const error = new ProtocolError(
      "native_delegated_response_drain_unavailable",
      "GPT-Live cannot reconcile before its delegated Responses work is terminal",
    );
    emitError(error);
    return {
      required: true,
      attempted: false,
      ready: false,
      timedOut: false,
      error: error.code,
      quiescence: quiescence.value,
    };
  }
  const nativeResponseTimeoutMs = remaining();
  const nativeResponseWait = await settleWithTimeout(
    client.waitForNativeDelegatedResponses({ timeoutMs: nativeResponseTimeoutMs }),
    nativeResponseTimeoutMs,
  );
  const nativeResponses = nativeResponseWait.value || {
    drained: false,
    timedOut: nativeResponseWait.timedOut === true,
  };
  if (nativeResponseWait.timedOut || nativeResponseWait.error || nativeResponses.drained !== true) {
    const code =
      nativeResponseWait.timedOut || nativeResponses.timedOut
        ? "native_delegated_response_timeout"
        : nativeResponseWait.error
          ? errorDetail(nativeResponseWait.error, secrets, "native_delegated_response_failed").code
          : "native_delegated_response_incomplete";
    emitError(
      new ProtocolError(
        code,
        "GPT-Live delegated Responses work did not reach a terminal event before reconciliation",
      ),
    );
    return {
      required: true,
      attempted: false,
      ready: false,
      timedOut: nativeResponseWait.timedOut || nativeResponses.timedOut === true,
      error: code,
      quiescence: quiescence.value,
      nativeResponses,
    };
  }
  const concreteExpectedNames = expectedNames.filter((name) => name !== "create_meeting_summary");
  const summaryExpected = expectedNames.includes("create_meeting_summary");
  const skippedPhase = (reason) => ({
    attempted: false,
    skipped: true,
    reason,
    freshRequest: true,
    model: route.reconciliationModel ?? null,
    reasoningEffort: route.reconciliationReasoningEffort ?? null,
    responseSteps: 0,
    toolResults: 0,
  });
  const phases = {
    concrete: skippedPhase("not_needed"),
    summary: skippedPhase(summaryExpected ? "not_needed" : "summary_not_expected"),
  };
  const reconciliationWasRequired = !generalMeetingCallsComplete();
  const result = (overrides = {}) => ({
    required: reconciliationWasRequired,
    attempted: phases.concrete.attempted || phases.summary.attempted,
    ready: generalMeetingCallsComplete(),
    timedOut: phases.concrete.timedOut === true || phases.summary.timedOut === true,
    quiescence: quiescence.value,
    nativeResponses,
    phases,
    freshRequest: true,
    model: route.reconciliationModel ?? null,
    reasoningEffort: route.reconciliationReasoningEffort ?? null,
    responseSteps: (phases.concrete.responseSteps || 0) + (phases.summary.responseSteps || 0),
    toolResults: (phases.concrete.toolResults || 0) + (phases.summary.toolResults || 0),
    ...overrides,
  });
  if (generalMeetingCallsComplete()) {
    phases.concrete = skippedPhase("already_complete");
    phases.summary = skippedPhase("already_complete");
    return result({ required: false, attempted: false, ready: true, alreadyComplete: true });
  }

  if (!generalMeetingToolNamesComplete(concreteExpectedNames)) {
    if (typeof client?.reconcileConcreteEndOfInput !== "function") {
      const error = new ProtocolError(
        "concrete_reconciliation_unavailable",
        "GPT-Live concrete end-of-input reconciliation is unavailable",
      );
      emitError(error);
      phases.concrete = {
        ...skippedPhase(error.code),
        skipped: false,
        error: error.code,
      };
      phases.summary = skippedPhase("concrete_incomplete");
      return result({ ready: false, error: error.code });
    }
    const concrete = await settleWithTimeout(
      client.reconcileConcreteEndOfInput({
        committedReceipts: verifiedCommittedReceipts(),
        nativeResponseTimeoutMs: remaining(),
      }),
      remaining(Math.min(500, Math.floor(timeoutMs / 4))),
    );
    if (concrete.timedOut || concrete.error) {
      if (concrete.timedOut) abortProvider();
      const progress = concrete.timedOut
        ? { responseSteps: 0, toolResults: 0 }
        : reconciliationErrorProgress(concrete.error);
      const detail = concrete.timedOut
        ? {
            code: "concrete_reconciliation_timeout",
            message: "GPT-Live concrete reconciliation timed out",
          }
        : errorDetail(concrete.error, secrets, "concrete_reconciliation_failed");
      emitError(new ProtocolError(detail.code, detail.message));
      phases.concrete = {
        attempted: true,
        skipped: false,
        freshRequest: true,
        ready: false,
        timedOut: concrete.timedOut === true,
        error: detail.code,
        model: route.reconciliationModel ?? null,
        reasoningEffort: route.reconciliationReasoningEffort ?? null,
        responseSteps: progress.responseSteps,
        toolResults: progress.toolResults,
      };
      phases.summary = skippedPhase("concrete_failed");
      return result({ ready: false, error: detail.code });
    }
    const toolDrain = await drainToolCalls(remaining());
    phases.concrete = {
      attempted: true,
      skipped: false,
      freshRequest: true,
      ready: generalMeetingToolNamesComplete(concreteExpectedNames) && toolDrain.drained,
      timedOut: toolDrain.timedOut,
      toolDrain,
      model: concrete.value?.model ?? route.reconciliationModel ?? null,
      reasoningEffort:
        concrete.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
      responseSteps: concrete.value?.responseSteps ?? null,
      toolResults: Array.isArray(concrete.value?.toolResults)
        ? concrete.value.toolResults.length
        : 0,
    };
    if (!phases.concrete.ready) {
      phases.summary = skippedPhase("concrete_incomplete");
      return result({ ready: false, error: "concrete_reconciliation_incomplete" });
    }
  } else {
    phases.concrete = skippedPhase(
      concreteExpectedNames.length ? "concrete_already_complete" : "no_concrete_expected",
    );
  }

  if (summaryExpected && !generalMeetingToolNamesComplete(["create_meeting_summary"])) {
    if (typeof client?.reconcileSummaryEndOfInput !== "function") {
      const error = new ProtocolError(
        "summary_reconciliation_unavailable",
        "GPT-Live summary reconciliation is unavailable",
      );
      emitError(error);
      phases.summary = { ...skippedPhase(error.code), skipped: false, error: error.code };
      return result({ ready: false, error: error.code });
    }
    const summary = await settleWithTimeout(
      client.reconcileSummaryEndOfInput({
        committedReceipts: verifiedCommittedReceipts(),
        nativeResponseTimeoutMs: remaining(),
      }),
      remaining(Math.min(500, Math.floor(timeoutMs / 4))),
    );
    if (summary.timedOut || summary.error) {
      if (summary.timedOut) abortProvider();
      const progress = summary.timedOut
        ? { responseSteps: 0, toolResults: 0 }
        : reconciliationErrorProgress(summary.error);
      const detail = summary.timedOut
        ? {
            code: "summary_reconciliation_timeout",
            message: "GPT-Live summary reconciliation timed out",
          }
        : errorDetail(summary.error, secrets, "summary_reconciliation_failed");
      emitError(new ProtocolError(detail.code, detail.message));
      phases.summary = {
        attempted: true,
        skipped: false,
        freshRequest: true,
        ready: false,
        timedOut: summary.timedOut === true,
        error: detail.code,
        model: route.reconciliationModel ?? null,
        reasoningEffort: route.reconciliationReasoningEffort ?? null,
        responseSteps: progress.responseSteps,
        toolResults: progress.toolResults,
      };
      return result({ ready: false, error: detail.code });
    }
    const toolDrain = await drainToolCalls(remaining());
    phases.summary = {
      attempted: true,
      skipped: false,
      freshRequest: true,
      ready: generalMeetingToolNamesComplete(["create_meeting_summary"]) && toolDrain.drained,
      timedOut: toolDrain.timedOut,
      toolDrain,
      model: summary.value?.model ?? route.reconciliationModel ?? null,
      reasoningEffort:
        summary.value?.reasoningEffort ?? route.reconciliationReasoningEffort ?? null,
      responseSteps: summary.value?.responseSteps ?? null,
      toolResults: Array.isArray(summary.value?.toolResults) ? summary.value.toolResults.length : 0,
    };
    if (!phases.summary.ready) {
      return result({ ready: false, error: "summary_reconciliation_incomplete" });
    }
  } else {
    phases.summary = skippedPhase(
      summaryExpected ? "summary_already_complete" : "summary_not_expected",
    );
  }
  return result({ required: true, ready: generalMeetingCallsComplete() });
}
