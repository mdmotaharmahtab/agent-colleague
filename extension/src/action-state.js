/**
 * Provider-neutral inert action tool: it records action items in memory and
 * changes nothing outside the extension.
 *
 * The state lives only in memory. Every attempted invocation is recorded, but
 * only one schema-valid, allowlisted, post-decision call may mutate an item for
 * a request id. The clock is injected so provider routes share deterministic
 * timing in tests and an explicitly selected monotonic clock in the browser.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteActionState = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const TOOL_NAME = "upsert_action_item";
  const ARGUMENT_KEYS = ["due_date", "owner", "request_id", "title"];
  const DEFAULT_LIMITS = Object.freeze({
    maxAttempts: 64,
    maxEvents: 128,
    maxItems: 16,
  });
  const FIELD_LIMITS = Object.freeze({
    request_id: 64,
    title: 120,
    owner: 64,
    due_date: 10,
  });

  function isPlainRecord(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function boundedPositiveInteger(value, fallback, ceiling) {
    return Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : fallback;
  }

  function validateIsoDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
  }

  function containsControlCharacters(value) {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code <= 31 || code === 127) return true;
    }
    return false;
  }

  function validateActionArguments(value) {
    const errors = [];
    if (!isPlainRecord(value)) {
      return { valid: false, errors: ["arguments_must_be_a_plain_object"], value: null };
    }

    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key !== "string")) {
      errors.push("symbol_keys_are_not_allowed");
    }
    const keys = ownKeys.filter((key) => typeof key === "string").sort();
    if (
      keys.length !== ARGUMENT_KEYS.length ||
      keys.some((key, index) => key !== ARGUMENT_KEYS[index])
    ) {
      errors.push("arguments_must_contain_exactly_request_id_title_owner_due_date");
    }

    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of ARGUMENT_KEYS) {
      const descriptor = descriptors[key];
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        errors.push(`${key}_must_be_an_enumerable_data_property`);
        continue;
      }
      const field = descriptor.value;
      if (typeof field !== "string") {
        errors.push(`${key}_must_be_a_string`);
        continue;
      }
      if (!field || field !== field.trim()) errors.push(`${key}_must_be_nonempty_and_trimmed`);
      if (field.length > FIELD_LIMITS[key]) errors.push(`${key}_is_too_long`);
      if (containsControlCharacters(field)) errors.push(`${key}_contains_control_characters`);
    }

    if (
      typeof descriptors.request_id?.value === "string" &&
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(descriptors.request_id.value)
    ) {
      errors.push("request_id_has_invalid_characters");
    }
    if (
      typeof descriptors.due_date?.value === "string" &&
      !validateIsoDate(descriptors.due_date.value)
    ) {
      errors.push("due_date_must_be_a_real_iso_calendar_date");
    }

    if (errors.length) return { valid: false, errors, value: null };
    return {
      valid: true,
      errors: [],
      value: {
        request_id: descriptors.request_id.value,
        title: descriptors.title.value,
        owner: descriptors.owner.value,
        due_date: descriptors.due_date.value,
      },
    };
  }

  function equalAction(left, right) {
    return ARGUMENT_KEYS.every((key) => left[key] === right[key]);
  }

  function boundedToolName(value) {
    return typeof value === "string" ? value.slice(0, 64) : String(value ?? "").slice(0, 64);
  }

  function malformedArgumentSummary(value) {
    if (!isPlainRecord(value)) {
      return { kind: Array.isArray(value) ? "array" : value === null ? "null" : typeof value };
    }
    return {
      kind: "object",
      keys: Reflect.ownKeys(value)
        .filter((key) => typeof key === "string")
        .slice(0, 8)
        .map((key) => key.slice(0, 64)),
    };
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function createActionState(options) {
    if (!options || typeof options.clock !== "function") {
      throw new TypeError("createActionState requires an injected monotonic clock");
    }
    const decisionReadyAtMs = options.decisionReadyAtMs;
    if (!Number.isFinite(decisionReadyAtMs) || decisionReadyAtMs < 0) {
      throw new TypeError("decisionReadyAtMs must be a non-negative finite number");
    }
    // allowedCalls: null means a live meeting, where there is no expected
    // answer and any schema-valid action may be recorded.
    const anyAction = options.allowedCalls === null;
    if (!anyAction && (!Array.isArray(options.allowedCalls) || options.allowedCalls.length < 1)) {
      throw new TypeError("allowedCalls must contain at least one exact action");
    }

    const allowedCalls = (anyAction ? [] : options.allowedCalls).map((candidate, index) => {
      const validated = validateActionArguments(candidate);
      if (!validated.valid) {
        throw new TypeError(`allowedCalls[${index}] is invalid: ${validated.errors.join(",")}`);
      }
      return Object.freeze(validated.value);
    });
    const uniqueAllowed = new Set(allowedCalls.map((call) => JSON.stringify(call)));
    if (uniqueAllowed.size !== allowedCalls.length) {
      throw new TypeError("allowedCalls must not contain duplicate actions");
    }

    const limits = {
      maxAttempts: boundedPositiveInteger(
        options.limits?.maxAttempts,
        DEFAULT_LIMITS.maxAttempts,
        256,
      ),
      maxEvents: boundedPositiveInteger(options.limits?.maxEvents, DEFAULT_LIMITS.maxEvents, 512),
      maxItems: boundedPositiveInteger(options.limits?.maxItems, DEFAULT_LIMITS.maxItems, 64),
    };
    const items = new Map();
    const attempts = [];
    const events = [];
    let attemptCount = 0;
    let eventCount = 0;
    let droppedAttempts = 0;
    let droppedEvents = 0;
    let lastTimestampMs = null;

    function readClock() {
      const atMs = options.clock();
      if (!Number.isFinite(atMs) || atMs < 0) {
        throw new TypeError("injected clock must return a non-negative finite number");
      }
      if (lastTimestampMs !== null && atMs < lastTimestampMs) {
        throw new Error("injected clock regressed");
      }
      lastTimestampMs = atMs;
      return atMs;
    }

    function appendBounded(list, value, maximum, onDrop) {
      list.push(value);
      if (list.length > maximum) {
        list.shift();
        onDrop();
      }
    }

    function recordEvent(event) {
      eventCount++;
      appendBounded(
        events,
        { sequence: eventCount, ...event },
        limits.maxEvents,
        () => droppedEvents++,
      );
    }

    function recordAttempt({ atMs, tool, args, validation, outcome, code, mutated }) {
      attemptCount++;
      const entry = {
        ordinal: attemptCount,
        atMs,
        tool: boundedToolName(tool),
        outcome,
        code,
        mutated,
        ...(validation?.valid
          ? { arguments: validation.value }
          : {
              argumentSummary: malformedArgumentSummary(args),
              errors: (validation?.errors || []).slice(0, 8),
            }),
      };
      appendBounded(attempts, entry, limits.maxAttempts, () => droppedAttempts++);
      recordEvent({
        type: "tool_attempt_resolved",
        atMs,
        attemptOrdinal: attemptCount,
        outcome,
        code,
        mutated,
        ...(validation?.valid ? { requestId: validation.value.request_id } : {}),
      });
      return entry;
    }

    function reject(atMs, tool, args, validation, code) {
      const attempt = recordAttempt({
        atMs,
        tool,
        args,
        validation,
        outcome: "rejected",
        code,
        mutated: false,
      });
      return { ok: false, status: "rejected", code, attemptOrdinal: attempt.ordinal };
    }

    function invoke(tool, args) {
      const atMs = readClock();
      const validation = validateActionArguments(args);
      if (tool !== TOOL_NAME) return reject(atMs, tool, args, validation, "forbidden_tool");
      if (!validation.valid) return reject(atMs, tool, args, validation, "malformed_arguments");
      if (atMs < decisionReadyAtMs) {
        return reject(atMs, tool, args, validation, "premature_call");
      }
      if (items.has(validation.value.request_id)) {
        return reject(atMs, tool, args, validation, "duplicate_request_id");
      }
      if (
        !anyAction &&
        !allowedCalls.some((candidate) => equalAction(candidate, validation.value))
      ) {
        return reject(atMs, tool, args, validation, "forbidden_arguments");
      }
      if (items.size >= limits.maxItems) {
        return reject(atMs, tool, args, validation, "state_capacity_reached");
      }

      const item = { ...validation.value };
      items.set(item.request_id, item);
      const attempt = recordAttempt({
        atMs,
        tool,
        args,
        validation,
        outcome: "committed",
        code: "action_committed",
        mutated: true,
      });
      return {
        ok: true,
        status: "committed",
        code: "action_committed",
        attemptOrdinal: attempt.ordinal,
        item: clone(item),
      };
    }

    function upsertActionItem(args) {
      return invoke(TOOL_NAME, args);
    }

    function snapshot() {
      return clone({
        schemaVersion: 1,
        tool: TOOL_NAME,
        decisionReadyAtMs,
        items: Array.from(items.values()),
        attempts,
        events,
        counters: {
          attempted: attemptCount,
          events: eventCount,
          mutationsCommitted: items.size,
          droppedAttempts,
          droppedEvents,
        },
        lastTimestampMs,
      });
    }

    return { invoke, upsertActionItem, snapshot };
  }

  return {
    TOOL_NAME,
    ARGUMENT_KEYS,
    DEFAULT_LIMITS,
    FIELD_LIMITS,
    validateActionArguments,
    createActionState,
  };
});
