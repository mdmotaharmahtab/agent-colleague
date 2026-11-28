// Runs the model's tool calls one at a time, in the order they arrive. A call
// id seen again with the same name and arguments returns the first result; the
// same id with different content is refused. Stop waits for the queue to drain.

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { requireId } from "./protocol.mjs";
import { settleWithTimeout } from "./timeouts.mjs";

/**
 * @param {object} context
 * @param {{ maxToolCalls: number }} context.limits
 * @param {(call: object) => Promise<object>} context.run executes one call
 * @param {() => boolean} context.refusesNewCalls true once the session no longer takes calls
 */
export function createToolCallQueue({ limits, run, refusesNewCalls }) {
  const toolCalls = new Map();

  function execute(call) {
    if (refusesNewCalls()) {
      return Promise.resolve({
        ok: false,
        result: { code: "session_not_active" },
        committedAt: null,
        mutationApplied: false,
        error: "session_not_active",
      });
    }
    const callId = requireId(call?.callId, "callId");
    const name = String(call?.name || "");
    const argumentText = typeof call?.arguments === "string" ? call.arguments : "";
    const signature = createHash("sha256")
      .update(name)
      .update("\0")
      .update(argumentText)
      .digest("hex");
    const existing = toolCalls.get(callId);
    if (existing) {
      if (existing.signature === signature) return existing.promise;
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "call_id_conflict",
      });
    }
    if (toolCalls.size >= limits.maxToolCalls) {
      return Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_call_capacity_reached",
      });
    }
    if (typeof call?.arguments !== "string" || call.arguments.length > 16_384) {
      const promise = Promise.resolve({
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: "tool_arguments_invalid_or_too_large",
      });
      toolCalls.set(callId, { signature, promise });
      return promise;
    }
    const previous = [...toolCalls.values()].at(-1)?.promise || Promise.resolve();
    const promise = previous.catch(() => undefined).then(() => run(call));
    toolCalls.set(callId, { signature, promise });
    return promise;
  }

  // Wait until every queued call has settled, including calls queued meanwhile.
  async function drain(timeoutMs) {
    const started = performance.now();
    while (true) {
      const pending = [...toolCalls.values()].map((entry) => entry.promise);
      if (!pending.length) return { drained: true, timedOut: false, count: 0 };
      const remaining = Math.max(1, timeoutMs - Math.round(performance.now() - started));
      const settled = await settleWithTimeout(Promise.allSettled(pending), remaining);
      if (settled.timedOut) {
        return { drained: false, timedOut: true, count: pending.length };
      }
      if (toolCalls.size === pending.length) {
        return { drained: true, timedOut: false, count: pending.length };
      }
    }
  }

  return {
    execute,
    drain,
    get size() {
      return toolCalls.size;
    },
  };
}
