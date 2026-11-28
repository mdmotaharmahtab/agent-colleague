// Runs the safe local tools a real meeting uses: writing rows into an Excel
// workbook and searching project files. It checks each call (timing, arguments,
// permission, search budget), confirms every verified save in chat, and at Stop
// saves and reopens the workbook once more before the closing message.

import { createHash } from "node:crypto";

import {
  EXCEL_WORKBOOK_TOOL_IDS,
  EXCEL_WORKBOOK_TOOL_NAMES,
  EXCEL_WORKBOOK_WRITE_TOOL_IDS,
} from "../tools/capability-runtime/excel-workbook-capability.mjs";

import { ProtocolError, isPlainObject } from "./protocol.mjs";
import {
  safeLocalSearchCompletion,
  safeLocalWorkbookCompletion,
  safeLocalWriteConfirmation,
  safeLocalWriteFailure,
} from "./chat-text.mjs";
import { clone } from "./redaction.mjs";
import { TASK_KINDS } from "./session-start.mjs";
import { settleWithTimeout } from "./timeouts.mjs";

const SAFE_LOCAL_PARTICIPANT_ID = "meeting-participants";
const SAFE_LOCAL_WRITE_ROWS_TOOL = EXCEL_WORKBOOK_TOOL_IDS.writeRows;
const SAFE_LOCAL_SEARCH_TOOL = "search_project_files";
const SAFE_LOCAL_SEARCH_BUDGET = 2;
const SAFE_LOCAL_SEARCH_TOOL_NOTE =
  " Returns matching file paths and line numbers only; it cannot open files or decide which file is newest. Use at most two bounded queries in a meeting, then report what you found and continue with the other work.";
const SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES = Object.freeze([
  SAFE_LOCAL_SEARCH_TOOL,
  ...EXCEL_WORKBOOK_TOOL_NAMES,
]);
const SAFE_LOCAL_WRITE_TOOLS = new Set(EXCEL_WORKBOOK_WRITE_TOOL_IDS);
// Gating and evaluation rejections are the application's business, not the
// room's; only a real failed save is worth a chat line.
const SILENT_FAILURE_CODES = new Set([
  "source_audio_not_started",
  "premature_call",
  "malformed_arguments",
  "provider_tool_not_allowed",
  "search_budget_exhausted",
]);

function safeCapabilityRunId(runId, sessionId) {
  return `un276-${createHash("sha256")
    .update(String(runId))
    .update("\0")
    .update(String(sessionId))
    .digest("hex")
    .slice(0, 24)}`;
}

function capabilityIdForProviderTool(name) {
  return name === SAFE_LOCAL_SEARCH_TOOL ? "project.search" : name;
}

function safeLocalProviderTools(session) {
  const discovered = session.discoverProviderTools();
  if (!Array.isArray(discovered)) return discovered;
  return SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.map((name) => {
    const tool = discovered.find((candidate) => candidate?.name === name);
    if (!tool) return null;
    const value = clone(tool);
    if (name === SAFE_LOCAL_SEARCH_TOOL && typeof value.description === "string") {
      value.description = `${value.description}${SAFE_LOCAL_SEARCH_TOOL_NOTE}`;
    }
    return value;
  });
}

/**
 * @param {object} context
 * @param {{ runId: string | null, sessionId: string | null, taskKind: string, status: string,
 *   terminalCompleteEmitted: boolean, decisionAnchorEndMs: number | null,
 *   decisionReadyAtMs: number | null, sourceAudioStartedAtMs: number | null }} context.session
 * @param {() => number} context.readNow
 * @param {Function} context.emitEnvelope
 * @param {Function} context.emitError
 * @param {Function} context.requestCommunication
 * @param {AbortController} context.capabilityAbortController aborts running capability work
 */
export function createSafeLocalCalls({
  session,
  readNow,
  emitEnvelope,
  emitError,
  requestCommunication,
  capabilityAbortController,
}) {
  let capabilitySession = null;
  let capabilityRunId = null;
  let providerToolCatalogSha256 = null;
  let safeProviderToolNames = new Set();
  let safeCapabilityDescriptors = new Map();
  let safeLocalAcknowledged = false;
  let safeLocalCompletionRequested = false;
  const safeLocalRowCounts = new Map();
  let safeLocalTerminalVerified = false;
  let safeLocalWriteAttempted = false;
  let safeLocalWorkbookFailure = false;
  let lastSafeLocalWorkbookFilename = null;
  let safeLocalSearchCalls = 0;
  let safeLocalWorkbookCorrections = 0;
  let lastSafeLocalSearchOutcome = null;
  let safeLocalProgressiveAnchors = [];
  const safeLocalAdmittedCallCounts = new Map();
  const capabilityExecutions = [];

  function setProgressiveAnchors(anchors) {
    safeLocalProgressiveAnchors = anchors;
  }

  /**
   * Open the capability session and check the tools it offers: exactly the
   * approved search and workbook tools, each bound to an executable
   * capability. Returns the tool list given to the model.
   */
  async function openSession({ capabilitySessionFactory, projectRoot, requireStartActive }) {
    capabilityRunId = safeCapabilityRunId(session.runId, session.sessionId);
    capabilitySession = await capabilitySessionFactory({
      meetingId: session.sessionId,
      runId: capabilityRunId,
      defaultParticipantId: SAFE_LOCAL_PARTICIPANT_ID,
      projectRoot,
      spreadsheetToolset: "excel",
      clock: readNow,
      signal: capabilityAbortController.signal,
    });
    requireStartActive();
    if (
      !capabilitySession ||
      typeof capabilitySession.allocateApplicationInvocationId !== "function" ||
      typeof capabilitySession.discoverProviderTools !== "function" ||
      typeof capabilitySession.discoverCapabilities !== "function" ||
      typeof capabilitySession.invokeProviderTool !== "function" ||
      typeof capabilitySession.snapshot !== "function"
    ) {
      throw new ProtocolError(
        "capability_session_invalid",
        "Safe-local capability session does not expose the required contract",
        { fatal: true },
      );
    }
    const providerTools = safeLocalProviderTools(capabilitySession);
    if (!Array.isArray(providerTools) || !providerTools.length) {
      throw new ProtocolError(
        "capability_discovery_empty",
        "Safe-local capability discovery returned no provider tools",
        { fatal: true },
      );
    }
    safeProviderToolNames = new Set(providerTools.map((tool) => tool?.name));
    if (
      safeProviderToolNames.size !== providerTools.length ||
      [...safeProviderToolNames].some((name) => typeof name !== "string" || !name) ||
      SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.some((name) => !safeProviderToolNames.has(name)) ||
      [...safeProviderToolNames].some(
        (name) => !SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES.includes(name),
      )
    ) {
      throw new ProtocolError(
        "capability_discovery_invalid",
        "Safe-local capability discovery returned invalid provider tools",
        { fatal: true },
      );
    }
    safeCapabilityDescriptors = new Map(
      capabilitySession.discoverCapabilities().map((descriptor) => [descriptor.id, descriptor]),
    );
    if (
      [...safeProviderToolNames].some(
        (name) => !safeCapabilityDescriptors.has(capabilityIdForProviderTool(name)),
      )
    ) {
      throw new ProtocolError(
        "capability_discovery_invalid",
        "Safe-local provider tools are not bound to executable capability descriptors",
        { fatal: true },
      );
    }
    providerToolCatalogSha256 = createHash("sha256")
      .update(JSON.stringify(providerTools), "utf8")
      .digest("hex");
    return providerTools;
  }

  // Each safe-local tool call is gated by the anchor for its own ordinal: the
  // k-th admitted call of a tool waits for that tool's k-th anchor instead of
  // the single aggregate anchor that marks the end of the whole scenario.
  // Without progressive anchors the legacy aggregate gate still applies.
  function safeLocalCallTiming(toolName) {
    const { sourceAudioStartedAtMs } = session;
    const anchors = safeLocalProgressiveAnchors.filter((anchor) => anchor.tool === toolName);
    if (!anchors.length || sourceAudioStartedAtMs === null) {
      return {
        basis: "aggregate",
        anchorId: null,
        ordinal: null,
        anchorEndMs: session.decisionAnchorEndMs,
        readyAtMs: session.decisionReadyAtMs,
      };
    }
    const admitted = safeLocalAdmittedCallCounts.get(toolName) || 0;
    const anchor = anchors[Math.min(admitted, anchors.length - 1)];
    return {
      basis: "progressive",
      anchorId: anchor.id,
      ordinal: admitted + 1,
      anchorEndMs: anchor.endMs,
      readyAtMs: sourceAudioStartedAtMs + anchor.endMs,
    };
  }

  function safeLocalFailure({
    call,
    receivedAt,
    applicationInvocationId = null,
    code,
    timing = null,
  }) {
    if (SAFE_LOCAL_WRITE_TOOLS.has(call.name)) safeLocalWorkbookFailure = true;
    if (
      SAFE_LOCAL_WRITE_TOOLS.has(call.name) &&
      !SILENT_FAILURE_CODES.has(code) &&
      !session.terminalCompleteEmitted
    ) {
      try {
        requestCommunication({
          kind: "failure",
          text: safeLocalWriteFailure(call.arguments, code),
          intent: call.name,
          relatedCallId: call.callId,
          optional: true,
        });
      } catch (error) {
        emitError(error);
      }
    }
    const record = {
      providerCallId: call.callId,
      applicationInvocationId,
      name: call.name,
      receivedAtMs: receivedAt,
      completedAtMs: readNow(),
      ok: false,
      code,
      mutationApplied: false,
      ...(timing ? { anchor: { ...timing } } : {}),
    };
    if (!session.terminalCompleteEmitted) {
      capabilityExecutions.push(record);
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          applicationInvocationId,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: code,
          ...(timing ? { anchor: { ...timing } } : {}),
        },
      });
    }
    return {
      ok: false,
      result: { code },
      committedAt: null,
      mutationApplied: false,
      error: code,
    };
  }

  async function runCall(call) {
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!capabilitySession || session.decisionReadyAtMs === null) {
      return safeLocalFailure({ call, receivedAt, code: "source_audio_not_started" });
    }
    const timing = safeLocalCallTiming(call.name);
    if (receivedAt < timing.readyAtMs) {
      return safeLocalFailure({ call, receivedAt, code: "premature_call", timing });
    }

    let args;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return safeLocalFailure({ call, receivedAt, code: "malformed_arguments" });
    }

    if (!safeProviderToolNames.has(call.name)) {
      return safeLocalFailure({ call, receivedAt, code: "provider_tool_not_allowed" });
    }
    if (call.name === SAFE_LOCAL_SEARCH_TOOL) {
      if (safeLocalSearchCalls >= SAFE_LOCAL_SEARCH_BUDGET) {
        return safeLocalFailure({ call, receivedAt, code: "search_budget_exhausted", timing });
      }
      safeLocalSearchCalls += 1;
    }

    const applicationInvocationId = capabilitySession.allocateApplicationInvocationId();
    const capabilityId = capabilityIdForProviderTool(call.name);
    const descriptor = safeCapabilityDescriptors.get(capabilityId) || null;
    const isWrite = descriptor?.access === "write";
    if (isWrite) safeLocalWriteAttempted = true;

    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        applicationInvocationId,
        receivedAtMs: receivedAt,
        anchor: { ...timing },
        receivedAfterAnchorMs: receivedAt - timing.readyAtMs,
        arguments: args,
      },
    });

    try {
      const invocationArguments =
        call.name === SAFE_LOCAL_WRITE_ROWS_TOOL && isPlainObject(args)
          ? { ...args, finalize: false }
          : args;
      const outcome = await capabilitySession.invokeProviderTool({
        name: call.name,
        arguments: invocationArguments,
        applicationInvocationId,
        signal: capabilityAbortController.signal,
      });
      const completedAtMs = Number.isFinite(outcome?.completedAtMs)
        ? outcome.completedAtMs
        : readNow();
      const mutationApplied = isWrite && outcome?.ok === true;
      if (outcome?.ok === true) {
        safeLocalAdmittedCallCounts.set(
          call.name,
          (safeLocalAdmittedCallCounts.get(call.name) || 0) + 1,
        );
      }
      const result = {
        code: "capability_verified",
        capabilityId: outcome.capabilityId,
        applicationInvocationId: outcome.invocationId,
        value: outcome.value,
        verification: outcome.verification,
      };
      capabilityExecutions.push({
        providerCallId: call.callId,
        applicationInvocationId,
        name: call.name,
        capabilityId: outcome.capabilityId,
        receivedAtMs: receivedAt,
        completedAtMs,
        ok: true,
        mutationApplied,
        anchor: { ...timing },
        completedAfterAnchorMs: completedAtMs - timing.readyAtMs,
        verification: clone(outcome.verification),
        value: clone(outcome.value),
      });
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          applicationInvocationId,
          receivedAtMs: receivedAt,
          committedAtMs: mutationApplied ? completedAtMs : null,
          mutationApplied,
          resultCode: "capability_verified",
          verification: outcome.verification,
        },
      });

      if (mutationApplied && SAFE_LOCAL_WRITE_TOOLS.has(call.name)) {
        const workbookKey = String(invocationArguments?.filename || "")
          .trim()
          .toLowerCase();
        const rowCount = Number.isSafeInteger(outcome?.verification?.rowCount)
          ? outcome.verification.rowCount
          : null;
        const previousRowCount = safeLocalRowCounts.get(workbookKey);
        if (rowCount !== null) safeLocalRowCounts.set(workbookKey, rowCount);
        safeLocalAcknowledged = true;
        const rowsUpdated = Number.isSafeInteger(outcome?.value?.rowsUpdated)
          ? outcome.value.rowsUpdated
          : null;
        try {
          requestCommunication({
            kind: "progress",
            text: safeLocalWriteConfirmation(invocationArguments, {
              rowCount,
              updated:
                rowsUpdated !== null
                  ? rowsUpdated > 0
                  : rowCount !== null && previousRowCount === rowCount,
              mergedFromKey:
                typeof outcome?.value?.mergedFromKey === "string"
                  ? outcome.value.mergedFromKey
                  : null,
              mergedIntoKey:
                typeof outcome?.value?.mergedIntoKey === "string"
                  ? outcome.value.mergedIntoKey
                  : null,
            }),
            intent: call.name,
            relatedCallId: call.callId,
            optional: true,
          });
        } catch (error) {
          emitError(error);
        }
      }
      if (mutationApplied && SAFE_LOCAL_WRITE_TOOLS.has(call.name)) {
        lastSafeLocalWorkbookFilename =
          typeof outcome?.value?.filename === "string" && outcome.value.filename
            ? outcome.value.filename
            : (invocationArguments?.filename ?? lastSafeLocalWorkbookFilename);
        safeLocalWorkbookFailure = false;
        // A row the model updated instead of adding is a correction the room made.
        if (Number.isSafeInteger(outcome?.value?.rowsUpdated) && outcome.value.rowsUpdated > 0) {
          safeLocalWorkbookCorrections += outcome.value.rowsUpdated;
        }
      } else if (call.name === SAFE_LOCAL_SEARCH_TOOL) {
        lastSafeLocalSearchOutcome = clone(outcome);
      }
      return {
        ok: outcome?.ok === true,
        result,
        committedAt: mutationApplied ? completedAtMs : null,
        mutationApplied,
      };
    } catch (error) {
      const code =
        typeof error?.code === "string" && error.code ? error.code : "capability_execution_failed";
      if (isWrite && ["ready", "stopping"].includes(session.status)) {
        try {
          requestCommunication({
            kind: "failure",
            text: "I couldn’t verify the saved result, so I’m not reporting the workbook as complete.",
            intent: call.name,
            relatedCallId: call.callId,
          });
        } catch (communicationError) {
          emitError(communicationError);
        }
      }
      return safeLocalFailure({ call, receivedAt, applicationInvocationId, code });
    }
  }

  function requestSafeLocalCompletion({ text, intent, relatedCallId = null, verifiedResult }) {
    if (safeLocalCompletionRequested) return true;
    try {
      const completion = requestCommunication({
        kind: "completion",
        text,
        intent,
        relatedCallId,
        verifiedResult,
      });
      safeLocalCompletionRequested = Boolean(completion);
      return safeLocalCompletionRequested;
    } catch (error) {
      emitError(error);
      return false;
    }
  }

  // The closing step at Stop: a final verified save, then the closing chat
  // message. Without a workbook, a verified search result closes the task.
  async function finalize(timeoutMs) {
    if (session.taskKind !== TASK_KINDS.safeLocalTools) {
      return { required: false, ready: true, timedOut: false };
    }
    if (safeLocalWorkbookFailure) {
      return {
        required: true,
        ready: false,
        timedOut: false,
        reason: "latest_workbook_update_failed",
      };
    }
    // The application-only final save: one more revision of the workbook the
    // meeting wrote, reopened and verified, with no new data of its own.
    const finalizeArguments =
      typeof capabilitySession?.spreadsheetFinalizeArguments === "function"
        ? capabilitySession.spreadsheetFinalizeArguments(lastSafeLocalWorkbookFilename)
        : null;
    if (finalizeArguments) {
      const applicationInvocationId = capabilitySession.allocateApplicationInvocationId();
      const finalized = await settleWithTimeout(
        capabilitySession.invokeProviderTool({
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          arguments: finalizeArguments,
          applicationInvocationId,
          signal: capabilityAbortController.signal,
        }),
        Math.max(1, timeoutMs),
      );
      if (finalized.timedOut) {
        capabilityAbortController.abort();
        return { required: true, ready: false, timedOut: true, reason: "finalization_timeout" };
      }
      if (finalized.error) {
        const code =
          typeof finalized.error?.code === "string" && finalized.error.code
            ? finalized.error.code
            : "capability_finalization_failed";
        safeLocalWorkbookFailure = true;
        capabilityExecutions.push({
          phase: "application_finalization",
          providerCallId: null,
          applicationInvocationId,
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          completedAtMs: readNow(),
          ok: false,
          code,
          mutationApplied: false,
        });
        emitEnvelope("event", {
          event: {
            type: "tool_execution",
            source: "application_finalization",
            name: SAFE_LOCAL_WRITE_ROWS_TOOL,
            applicationInvocationId,
            mutationApplied: false,
            resultCode: code,
          },
        });
        try {
          requestCommunication({
            kind: "failure",
            text: "I couldn’t verify the saved workbook, so I’m not reporting it as complete.",
            intent: SAFE_LOCAL_WRITE_ROWS_TOOL,
          });
        } catch (communicationError) {
          emitError(communicationError);
        }
        return { required: true, ready: false, timedOut: false, reason: code };
      }

      const outcome = finalized.value;
      const verified =
        outcome?.ok === true &&
        outcome.capabilityId === SAFE_LOCAL_WRITE_ROWS_TOOL &&
        outcome.verification?.ok === true &&
        typeof outcome.value?.path === "string" &&
        outcome.value.finalized === true &&
        outcome.verification.path === outcome.value.path &&
        outcome.verification.sha256 === outcome.value.sha256 &&
        outcome.verification.digest === outcome.value.verificationDigest;
      if (!verified) {
        safeLocalWorkbookFailure = true;
        return {
          required: true,
          ready: false,
          timedOut: false,
          reason: "capability_receipt_invalid",
        };
      }
      capabilityExecutions.push({
        phase: "application_finalization",
        providerCallId: null,
        applicationInvocationId,
        name: SAFE_LOCAL_WRITE_ROWS_TOOL,
        capabilityId: outcome.capabilityId,
        completedAtMs: outcome.completedAtMs,
        ok: true,
        mutationApplied: true,
        verification: clone(outcome.verification),
        value: clone(outcome.value),
      });
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          source: "application_finalization",
          name: SAFE_LOCAL_WRITE_ROWS_TOOL,
          applicationInvocationId,
          committedAtMs: outcome.completedAtMs,
          mutationApplied: true,
          resultCode: "capability_verified",
          verification: outcome.verification,
        },
      });
      safeLocalTerminalVerified = true;
      requestSafeLocalCompletion({
        text: safeLocalWorkbookCompletion(outcome.value, {
          rowCount: outcome.verification.rowCount,
          corrections: safeLocalWorkbookCorrections,
        }),
        intent: SAFE_LOCAL_WRITE_ROWS_TOOL,
        verifiedResult: {
          path: outcome.value.path,
          bytes: outcome.value.bytes,
          sha256: outcome.value.sha256,
          revision: outcome.value.revision,
          rowCount: outcome.verification.rowCount,
          verificationDigest: outcome.verification.digest,
        },
      });
      return { required: true, ready: safeLocalCompletionRequested, timedOut: false };
    }

    if (lastSafeLocalSearchOutcome?.verification?.ok === true) {
      safeLocalTerminalVerified = true;
      requestSafeLocalCompletion({
        text: safeLocalSearchCompletion(lastSafeLocalSearchOutcome),
        intent: SAFE_LOCAL_SEARCH_TOOL,
        verifiedResult: {
          matches: clone(lastSafeLocalSearchOutcome.value.matches),
          resultCount: lastSafeLocalSearchOutcome.verification.resultCount,
          digest: lastSafeLocalSearchOutcome.verification.digest,
        },
      });
      return { required: true, ready: safeLocalCompletionRequested, timedOut: false };
    }
    return {
      required: true,
      ready: false,
      timedOut: false,
      reason: "no_verified_capability_result",
    };
  }

  /**
   * The safe-local part of Stop: wait for queued tool calls, then finalize
   * when both the provider and the calls drained. `remainingMs` returns what
   * is left of the Stop budget.
   */
  async function drainAndFinalize({ provider, remainingMs, drainToolCalls }) {
    const callDrainTimeoutMs = Math.max(1, remainingMs());
    const capabilityDrain = {
      required: true,
      ...(await drainToolCalls(callDrainTimeoutMs)),
    };
    const finalizationTimeoutMs = Math.max(1, remainingMs());
    const capabilityFinalization =
      provider.drained !== false && !provider.timedOut && capabilityDrain.drained
        ? await finalize(finalizationTimeoutMs)
        : {
            required: true,
            ready: false,
            timedOut: provider.timedOut || capabilityDrain.timedOut,
            reason: provider.timedOut ? "provider_not_drained" : "capability_calls_not_drained",
          };
    return { capabilityDrain, capabilityFinalization };
  }

  // Receipts of what is already saved, given to the end-of-input reasoning
  // pass so it does not repeat committed work.
  function committedReceipts() {
    const receipts = capabilityExecutions
      .filter((entry) => entry?.ok === true && entry.providerCallId)
      .map((entry) => ({
        name: entry.name,
        receipt: {
          applicationInvocationId: entry.applicationInvocationId,
          ...(SAFE_LOCAL_WRITE_TOOLS.has(entry.name)
            ? {
                revision: entry.value?.revision ?? null,
                rowCount: entry.verification?.rowCount ?? null,
              }
            : { resultCount: entry.verification?.resultCount ?? null }),
        },
      }));
    const sheet = capabilitySession?.snapshot?.()?.spreadsheet?.workbooks?.[0];
    if (sheet && Array.isArray(sheet.rows)) {
      receipts.push({
        name: "current_workbook_rows",
        receipt: {
          filename: sheet.filename,
          sheet: sheet.sheetName,
          headers: clone(sheet.headers),
          rows: clone(sheet.rows),
        },
      });
    }
    return receipts;
  }

  // Done when the closing message, grounded in a verified result, is
  // delivered. John's own remarks and the per-write confirmations are best
  // effort and do not count.
  function outcomeReady(communications) {
    if (!safeLocalTerminalVerified || !safeLocalCompletionRequested) return false;
    const completions = communications.filter((entry) => entry.kind === "completion");
    return completions.length === 1 && completions.every((entry) => entry.status === "delivered");
  }

  // The companion binding reported at ready and in snapshots, once a
  // capability session exists.
  function companionBinding(providerInstructionsSha256) {
    return {
      schemaVersion: 1,
      grantProfileId: capabilitySession.grantProfileId,
      providerInstructionsSha256,
      providerToolCatalogSha256,
    };
  }

  function snapshot() {
    return {
      runId: capabilityRunId,
      acknowledged: safeLocalAcknowledged,
      terminalVerified: safeLocalTerminalVerified,
      completionRequested: safeLocalCompletionRequested,
      writeAttempted: safeLocalWriteAttempted,
      latestWorkbookUpdateFailed: safeLocalWorkbookFailure,
      abortRequested: capabilityAbortController.signal.aborted,
      providerTools: [...safeProviderToolNames],
      decisionAnchors: {
        aggregateEndMs: session.decisionAnchorEndMs,
        progressive: safeLocalProgressiveAnchors.map((anchor) => ({ ...anchor })),
        admittedCallCounts: Object.fromEntries(safeLocalAdmittedCallCounts),
      },
      executions: capabilityExecutions.map((execution) => clone(execution)),
      session: capabilitySession?.snapshot?.() || null,
    };
  }

  return {
    setProgressiveAnchors,
    openSession,
    runCall,
    finalize,
    drainAndFinalize,
    committedReceipts,
    outcomeReady,
    companionBinding,
    snapshot,
    hasSession: () => Boolean(capabilitySession),
    get grantProfileId() {
      return capabilitySession.grantProfileId;
    },
    providerToolNames: () => [...safeProviderToolNames],
  };
}
