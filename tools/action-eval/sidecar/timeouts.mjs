// Waits that never hang a session: settle one promise or a group of promises
// within a time budget, and wrap a fetch so a provider request is aborted when
// it takes too long or when the session is aborted.

import { clearTimeout, setTimeout } from "node:timers";

import { ProtocolError } from "./protocol.mjs";

export function waitForAll(promises, timeoutMs) {
  if (!promises.length) return Promise.resolve({ drained: true, timedOut: false });
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ drained: false, timedOut: true });
    }, timeoutMs);
    Promise.allSettled(promises).then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ drained: true, timedOut: false });
    });
  });
}

export function settleWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error });
      },
    );
  });
}

export function createTimedFetch(fetchFactory, timeoutMs, sessionSignal = null) {
  if (typeof fetchFactory !== "function") return fetchFactory;
  return async function timedFetch(url, init = {}) {
    const abortController =
      typeof globalThis.AbortController === "function" ? new globalThis.AbortController() : null;
    const forwardAbort = () => abortController?.abort();
    if (sessionSignal?.aborted) forwardAbort();
    else sessionSignal?.addEventListener?.("abort", forwardAbort, { once: true });
    try {
      const request = abortController
        ? { ...init, signal: init.signal || abortController.signal }
        : init;
      const outcome = await settleWithTimeout(fetchFactory(url, request), timeoutMs);
      if (outcome.timedOut) {
        abortController?.abort();
        throw new ProtocolError("provider_request_timeout", "Provider request timed out");
      }
      if (outcome.error) throw outcome.error;
      return outcome.value;
    } finally {
      sessionSignal?.removeEventListener?.("abort", forwardAbort);
    }
  };
}
