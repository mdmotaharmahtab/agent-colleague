// Handles the model's calls for three kinds of session: one meeting action
// item (acknowledged in chat, then recorded), one meeting summary, and the
// general meeting companion's tools. A fixture checks each call against its
// expected calls and timing; a live meeting accepts any well-formed call.

import "../../../extension/src/action-state.js";
import {
  createGeneralMeetingCompanionExecutor,
  normalizeGeneralMeetingExpectedCalls,
  sha256Value,
} from "../general-meeting-companion.mjs";
import {
  CREATE_MEETING_SUMMARY_TOOL,
  createMeetingSummaryState,
  evaluateMeetingSummary,
  renderMeetingSummaryChat,
  validateMeetingSummaryArguments,
} from "../meeting-summary.mjs";

import { ProtocolError, isPlainObject } from "./protocol.mjs";
import {
  acknowledgementForAction,
  completionForAction,
  generalMeetingCompletion,
} from "./chat-text.mjs";
import { SESSION_MODES, TASK_KINDS } from "./session-start.mjs";

const ACTION_API = globalThis.UsefulNoteActionState;

if (!ACTION_API) throw new Error("UsefulNote action-state module did not initialize");

export const { TOOL_NAME, createActionState, validateActionArguments } = ACTION_API;

function canonicalAction(value) {
  return JSON.stringify({
    request_id: value.request_id,
    title: value.title,
    owner: value.owner,
    due_date: value.due_date,
  });
}

function executionResult(stateResult, committedAtMs = null) {
  const committedValue = stateResult.item ?? stateResult.summary;
  return {
    ok: stateResult.ok === true,
    result: stateResult.ok
      ? { code: stateResult.code, item: committedValue }
      : { code: stateResult.code },
    committedAt: stateResult.ok ? committedAtMs : null,
    mutationApplied: stateResult.ok === true,
    ...(stateResult.ok ? {} : { error: stateResult.code }),
  };
}

/**
 * @param {object} context
 * @param {{ taskKind: string, sessionMode: string, status: string,
 *   decisionReadyAtMs: number | null, sourceAudioStartedAtMs: number | null }} context.session
 * @param {() => number} context.readNow
 * @param {Function} context.emitEnvelope
 * @param {Function} context.requestCommunication
 * @param {() => void} context.notifyOutcomeWaiters
 * @param {() => { communicationKinds: string[] }} context.expectedOutcomeContract
 */
export function createMeetingActions({
  session,
  readNow,
  emitEnvelope,
  requestCommunication,
  notifyOutcomeWaiters,
  expectedOutcomeContract,
}) {
  let allowedCalls = [];
  let allowedActionSet = new Set();
  let actionState = null;
  let generalMeetingExecutor = null;
  let forcedStateTimestamp = null;

  /**
   * Read the fixture's expected calls from the start message. A live session
   * expects nothing. Safe-local sessions do not use this.
   */
  function expectCalls(message, { live }) {
    allowedCalls = [];
    if (live) {
      allowedActionSet = new Set();
    } else if (session.taskKind === TASK_KINDS.meetingSummary) {
      if (message.allowedCalls.length !== 1) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          "meeting_summary requires exactly one expected summary",
        );
      }
      const validation = validateMeetingSummaryArguments(message.allowedCalls[0]);
      if (!validation.valid) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          "allowedCalls contains an invalid meeting summary",
        );
      }
      allowedCalls.push(validation.value);
      allowedActionSet = new Set();
    } else if (session.taskKind === TASK_KINDS.generalMeetingCompanion) {
      try {
        allowedCalls = normalizeGeneralMeetingExpectedCalls(message.allowedCalls, {
          aggregateDecisionAnchorEndMs: session.decisionAnchorEndMs,
        });
      } catch (error) {
        throw new ProtocolError(
          "invalid_allowed_calls",
          error?.message || "General meeting calls are invalid",
        );
      }
      allowedActionSet = new Set();
    } else {
      allowedActionSet = new Set(
        message.allowedCalls.map((value) => {
          const validation = validateActionArguments(value);
          if (!validation.valid) {
            throw new ProtocolError(
              "invalid_allowed_calls",
              "allowedCalls contains invalid arguments",
            );
          }
          allowedCalls.push(validation.value);
          return canonicalAction(validation.value);
        }),
      );
    }
  }

  // Create the decision state once source audio has started; its clock reads
  // the call's received time while a call is being judged.
  function startDecisions() {
    const clock = () => (forcedStateTimestamp === null ? readNow() : forcedStateTimestamp);
    const { taskKind, sourceAudioStartedAtMs, decisionReadyAtMs } = session;
    if (taskKind === TASK_KINDS.safeLocalTools) {
      actionState = null;
    } else if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      actionState = null;
      generalMeetingExecutor = createGeneralMeetingCompanionExecutor({
        expectedCalls: allowedCalls,
        sourceAudioStartedAtMs,
        clock,
      });
    } else {
      actionState =
        taskKind === TASK_KINDS.meetingSummary
          ? createMeetingSummaryState({ clock, expected: expectedSummary(), decisionReadyAtMs })
          : createActionState({
              clock,
              decisionReadyAtMs,
              allowedCalls: session.sessionMode === SESSION_MODES.live ? null : allowedCalls,
            });
    }
  }

  function invokeStateAt(timestamp, name, args) {
    forcedStateTimestamp = timestamp;
    try {
      return actionState.invoke(name, args);
    } finally {
      forcedStateTimestamp = null;
    }
  }

  // The expected summary of a fixture; null in a live meeting, where any
  // schema-valid summary is accepted.
  function expectedSummary() {
    return session.sessionMode === SESSION_MODES.live ? null : allowedCalls[0];
  }

  // The model's tool schema has no request id, so a live call gets one derived
  // from its content: the same request heard twice maps to the same id and is
  // recorded once.
  function withLiveRequestId(value) {
    if (!isPlainObject(value) || value.request_id !== undefined) return value;
    return { ...value, request_id: `live-${sha256Value(value).slice(0, 16)}` };
  }

  function resolveLiveAction(value) {
    const candidate = withLiveRequestId(value);
    const validation =
      session.taskKind === TASK_KINDS.meetingSummary
        ? validateMeetingSummaryArguments(candidate)
        : validateActionArguments(candidate);
    return validation.valid ? validation.value : null;
  }

  function resolveRequestedAction(value) {
    if (session.sessionMode === SESSION_MODES.live) return resolveLiveAction(value);
    if (session.taskKind === TASK_KINDS.meetingSummary) {
      const validation = validateMeetingSummaryArguments(value);
      if (!validation.valid || allowedCalls.length !== 1) return null;
      return evaluateMeetingSummary(validation.value, allowedCalls[0]).pass
        ? validation.value
        : null;
    }
    if (!isPlainObject(value)) return null;
    const keys = Object.keys(value).sort();
    const acceptedKeys = ["due_date", "owner", "title"];
    const acceptedWithId = ["due_date", "owner", "request_id", "title"];
    if (
      JSON.stringify(keys) !== JSON.stringify(acceptedKeys) &&
      JSON.stringify(keys) !== JSON.stringify(acceptedWithId)
    ) {
      return null;
    }
    const matches = allowedCalls.filter(
      (candidate) =>
        candidate.title === value.title &&
        candidate.owner === value.owner &&
        candidate.due_date === value.due_date &&
        (value.request_id === undefined || candidate.request_id === value.request_id),
    );
    return matches.length === 1 ? matches[0] : null;
  }

  function rejectedInvocation(name, args, receivedAt) {
    if (!actionState) {
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name,
          receivedAtMs: receivedAt,
          mutationApplied: false,
          resultCode: "source_audio_not_started",
        },
      });
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "source_audio_not_started",
      };
    }
    const stateResult = invokeStateAt(receivedAt, name, args);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name,
        receivedAtMs: receivedAt,
        mutationApplied: false,
        resultCode: stateResult.code,
      },
    });
    return executionResult(stateResult);
  }

  // One action-item or meeting-summary call.
  async function runActionCall(call) {
    const { taskKind, decisionReadyAtMs } = session;
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!actionState || decisionReadyAtMs === null) {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    let args = null;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      return rejectedInvocation(call.name, null, receivedAt);
    }
    const resolvedAction = resolveRequestedAction(args);
    const expectedToolName =
      taskKind === TASK_KINDS.meetingSummary ? CREATE_MEETING_SUMMARY_TOOL.name : TOOL_NAME;
    if (call.name !== expectedToolName || !resolvedAction || receivedAt < decisionReadyAtMs) {
      return rejectedInvocation(call.name, args, receivedAt);
    }

    if (taskKind === TASK_KINDS.meetingSummary) {
      if (actionState.snapshot().committedSummary) {
        return rejectedInvocation(call.name, resolvedAction, receivedAt);
      }
      emitEnvelope("event", {
        event: {
          type: "tool_call_received",
          name: call.name,
          relatedCallId: call.callId,
          receivedAtMs: receivedAt,
          arguments: resolvedAction,
        },
      });
      const commitAt = readNow();
      if (commitAt < receivedAt) {
        throw new ProtocolError("clock_regressed", "Clock regressed before summary commit", {
          fatal: true,
        });
      }
      const stateResult = invokeStateAt(commitAt, call.name, resolvedAction);
      emitEnvelope("event", {
        event: {
          type: "tool_execution",
          name: call.name,
          relatedCallId: call.callId,
          receivedAtMs: receivedAt,
          committedAtMs: stateResult.ok ? commitAt : null,
          mutationApplied: stateResult.ok === true,
          resultCode: stateResult.code,
        },
      });
      if (stateResult.ok) {
        requestCommunication({
          kind: "completion",
          text: renderMeetingSummaryChat(actionState.snapshot(), expectedSummary()),
          intent: CREATE_MEETING_SUMMARY_TOOL.name,
          relatedCallId: call.callId,
          verifiedResult: stateResult.summary,
        });
      } else {
        requestCommunication({
          kind: "failure",
          text: "I couldn’t create a reliable recap because the proposed summary did not match what was agreed in the meeting.",
          intent: CREATE_MEETING_SUMMARY_TOOL.name,
          relatedCallId: call.callId,
        });
      }
      return executionResult(stateResult, commitAt);
    }

    const alreadyCommitted = actionState
      .snapshot()
      .items.some((item) => item.request_id === resolvedAction.request_id);
    const allowed =
      session.sessionMode === SESSION_MODES.live ||
      allowedActionSet.has(canonicalAction(resolvedAction));
    if (!allowed || alreadyCommitted) {
      return rejectedInvocation(call.name, resolvedAction, receivedAt);
    }

    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        arguments: resolvedAction,
      },
    });

    const outcomeContract = expectedOutcomeContract();
    if (outcomeContract.communicationKinds.includes("acknowledgement")) {
      const acknowledgement = requestCommunication({
        kind: "acknowledgement",
        text: acknowledgementForAction(resolvedAction),
        intent: resolvedAction,
        relatedCallId: call.callId,
      });
      if (!acknowledgement) {
        return {
          ok: false,
          result: null,
          committedAt: null,
          mutationApplied: false,
          error: "acknowledgement_unavailable",
        };
      }
      const delivery = await acknowledgement.delivery;
      if (!delivery.visible || session.status === "aborted" || session.status === "closed") {
        emitEnvelope("event", {
          event: {
            type: "tool_execution",
            name: call.name,
            relatedCallId: call.callId,
            receivedAtMs: receivedAt,
            mutationApplied: false,
            resultCode: delivery.reason || "acknowledgement_not_visible",
          },
        });
        return {
          ok: false,
          result: null,
          committedAt: null,
          mutationApplied: false,
          error: delivery.reason || "acknowledgement_not_visible",
        };
      }
    }

    const commitAt = readNow();
    if (commitAt < receivedAt) {
      throw new ProtocolError("clock_regressed", "Clock regressed before action commit", {
        fatal: true,
      });
    }
    const stateResult = invokeStateAt(commitAt, call.name, resolvedAction);
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        committedAtMs: stateResult.ok ? commitAt : null,
        mutationApplied: stateResult.ok === true,
        resultCode: stateResult.code,
      },
    });
    if (stateResult.ok) {
      if (outcomeContract.communicationKinds.includes("completion")) {
        requestCommunication({
          kind: "completion",
          text: completionForAction(stateResult.item),
          intent: stateResult.item,
          relatedCallId: call.callId,
          verifiedResult: stateResult.item,
        });
      }
    } else {
      requestCommunication({
        kind: "failure",
        text: "I couldn’t add that action because its final details did not match the agreed request.",
        intent: TOOL_NAME,
        relatedCallId: call.callId,
      });
    }
    return executionResult(stateResult, commitAt);
  }

  // One general meeting companion call.
  async function runGeneralCall(call) {
    const receivedAt = Number.isFinite(call.receivedAt) ? call.receivedAt : readNow();
    if (!generalMeetingExecutor || session.sourceAudioStartedAtMs === null) {
      return {
        ok: false,
        result: { code: "source_audio_not_started" },
        committedAt: null,
        mutationApplied: false,
        error: "source_audio_not_started",
      };
    }
    const execution = await generalMeetingExecutor.execute(call, { receivedAtMs: receivedAt });
    const attempt = execution.attempt || null;
    emitEnvelope("event", {
      event: {
        type: "tool_call_received",
        name: call.name,
        relatedCallId: call.callId,
        receivedAtMs: receivedAt,
        rawProviderArguments: attempt?.providerArguments ?? null,
        applicationInjections: attempt?.applicationInjections || {},
        arguments: attempt?.canonicalArguments || attempt?.providerArguments || null,
      },
    });
    emitEnvelope("event", {
      event: {
        type: "tool_execution",
        name: call.name,
        relatedCallId: call.callId,
        applicationRequestId: attempt?.applicationRequestId || null,
        receivedAtMs: receivedAt,
        committedAtMs: execution.ok ? execution.committedAt : null,
        mutationApplied: execution.ok === true,
        resultCode: execution.ok ? "tool_committed" : execution.error,
      },
    });
    if (execution.ok) {
      requestCommunication({
        kind: "completion",
        text: generalMeetingCompletion(call.name, attempt.canonicalArguments),
        intent: call.name,
        relatedCallId: call.callId,
        verifiedResult: attempt.canonicalArguments,
      });
    }
    notifyOutcomeWaiters();
    return execution;
  }

  /**
   * Whether the task is done for these kinds of session. `communications` is
   * every chat line requested so far; `hasPendingRequired` reports a required
   * line still waiting for its delivery receipt.
   */
  function outcomeReady(communications, hasPendingRequired) {
    const { taskKind } = session;
    if (taskKind === TASK_KINDS.generalMeetingCompanion) {
      const state = generalMeetingExecutor?.snapshot();
      if (state?.committedCalls?.length !== allowedCalls.length) {
        return false;
      }
      const delivered = communications.filter(
        (communication) =>
          communication.kind === "completion" && communication.status === "delivered",
      );
      return delivered.length === allowedCalls.length;
    }
    const state = actionState?.snapshot();
    if (session.sessionMode === SESSION_MODES.live) {
      // Nothing was scripted, so the meeting is settled when every action John
      // committed has its confirmation in chat and no reply is still on its way.
      const committed =
        taskKind === TASK_KINDS.meetingSummary
          ? Number(Boolean(state?.committedSummary))
          : state?.items?.length || 0;
      const confirmed = communications.filter(
        (entry) => entry.kind === "completion" && entry.status === "delivered",
      ).length;
      const awaiting = hasPendingRequired();
      return confirmed === committed && !awaiting;
    }
    const contract = expectedOutcomeContract();
    const mutationReady =
      contract.mutation === "summary"
        ? Boolean(state?.committedSummary)
        : contract.mutation === "action"
          ? state?.items?.length === 1
          : state?.items?.length === 0;
    if (!mutationReady) {
      return false;
    }
    const deliveredKinds = communications
      .filter((communication) => communication.status === "delivered")
      .map((communication) => communication.kind);
    return (
      deliveredKinds.length === contract.communicationKinds.length &&
      contract.communicationKinds.every(
        (kind) => deliveredKinds.filter((delivered) => delivered === kind).length === 1,
      )
    );
  }

  return {
    expectCalls,
    startDecisions,
    runActionCall,
    runGeneralCall,
    outcomeReady,
    /** Whether the decision state exists (source audio has started). */
    hasDecisionState: () => Boolean(actionState || generalMeetingExecutor),
    /** The general companion's expected tool names, in fixture order. */
    expectedCallNames: () => allowedCalls.map((call) => call.name),
    expectedCallCount: () => allowedCalls.length,
    /** The general companion's committed calls so far, or undefined. */
    committedGeneralCalls: () => generalMeetingExecutor?.snapshot()?.committedCalls,
    snapshotAction: () =>
      session.taskKind === TASK_KINDS.generalMeetingCompanion
        ? generalMeetingExecutor?.snapshot() || null
        : actionState?.snapshot() || null,
    stopGeneralExecutor: () => generalMeetingExecutor?.stop(),
  };
}
