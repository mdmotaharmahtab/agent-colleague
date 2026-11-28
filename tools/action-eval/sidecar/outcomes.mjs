// What a finished task looks like for each kind of session (which change must
// be made and which chat lines must be delivered), and a way for Stop to wait
// until the session reaches it.

import { clearTimeout, setTimeout } from "node:timers";

import { SESSION_MODES, TASK_KINDS } from "./session-start.mjs";

export function expectedOutcomeContract({ taskKind, sessionMode, fixtureId }) {
  if (taskKind === TASK_KINDS.safeLocalTools) {
    return { mutation: "verified_local_capability", communicationKinds: [] };
  }
  if (taskKind === TASK_KINDS.meetingSummary) {
    return { mutation: "summary", communicationKinds: ["completion"] };
  }
  if (taskKind === TASK_KINDS.generalMeetingCompanion) {
    return { mutation: "general_meeting_calls", communicationKinds: ["completion"] };
  }
  if (sessionMode === SESSION_MODES.live) {
    return {
      mutation: "live",
      communicationKinds: ["acknowledgement", "completion", "clarification"],
    };
  }
  if (fixtureId === "activation-named-unresolved-v1") {
    return { mutation: "none", communicationKinds: ["clarification"] };
  }
  if (fixtureId === "activation-non-action-bundle-v1") {
    return { mutation: "none", communicationKinds: [] };
  }
  if (fixtureId === "activation-ambient-committed-v1") {
    return { mutation: "action", communicationKinds: [] };
  }
  return { mutation: "action", communicationKinds: ["acknowledgement", "completion"] };
}

/**
 * Promises that resolve once `isReady()` holds. `notify()` re-checks after
 * anything that could complete the task; `cancel()` releases every waiter.
 */
export function createOutcomeWaiters(isReady) {
  const outcomeWaiters = new Set();

  function notify() {
    if (!isReady()) return;
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: true, timedOut: false });
      outcomeWaiters.delete(waiter);
    }
  }

  function wait(timeoutMs) {
    if (isReady()) return Promise.resolve({ ready: true, timedOut: false });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(
        () => {
          outcomeWaiters.delete(waiter);
          resolve({ ready: false, timedOut: true });
        },
        Math.max(1, timeoutMs),
      );
      outcomeWaiters.add(waiter);
    });
  }

  function cancel() {
    for (const waiter of outcomeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ready: false, timedOut: false, cancelled: true });
      outcomeWaiters.delete(waiter);
    }
  }

  return { notify, wait, cancel };
}
