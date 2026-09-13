import { createHash } from "node:crypto";

const CAPABILITY_ID_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const INVOCATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACCESS_MODES = new Set(["read", "write"]);
const SIDE_EFFECT_CLASSES = new Set(["none", "local_reversible", "local_persistent", "external"]);
const AUTH_STATES = new Set(["not_required", "ready", "missing"]);
const CONFIRMATION_POLICIES = new Set([
  "never",
  "once_per_meeting",
  "per_invocation",
  "owner_only",
]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);

export class CapabilityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CapabilityError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new CapabilityError(code, message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isAbortSignal(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  );
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

export function capabilityArgumentDigest(value) {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function requireId(value, label, expression = INVOCATION_ID_RE) {
  if (typeof value !== "string" || !expression.test(value)) {
    fail("invalid_identifier", `${label} is invalid`);
  }
  return value;
}

function validateSchemaDefinition(value, path = "inputSchema", depth = 0) {
  if (!isRecord(value) || !SCHEMA_TYPES.has(value.type) || depth > 8) {
    fail("invalid_descriptor", `${path} has an unsupported schema`);
  }
  if (Array.isArray(value.enum)) {
    if (!value.enum.length || new Set(value.enum.map(stableJson)).size !== value.enum.length) {
      fail("invalid_descriptor", `${path}.enum is invalid`);
    }
  }
  if (value.type === "object") {
    if (value.additionalProperties !== false || !isRecord(value.properties)) {
      fail("invalid_descriptor", `${path} must be a strict object schema`);
    }
    const keys = Object.keys(value.properties).sort();
    const required = Array.isArray(value.required) ? [...value.required].sort() : null;
    if (
      !required ||
      required.length !== new Set(required).size ||
      required.some((key) => typeof key !== "string" || !keys.includes(key))
    ) {
      fail("invalid_descriptor", `${path} required fields are invalid`);
    }
    for (const key of keys) {
      validateSchemaDefinition(value.properties[key], `${path}.properties.${key}`, depth + 1);
    }
  }
  if (value.type === "array") {
    if (!isRecord(value.items)) fail("invalid_descriptor", `${path}.items is required`);
    validateSchemaDefinition(value.items, `${path}.items`, depth + 1);
  }
  for (const key of ["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"]) {
    if (value[key] !== undefined && (!Number.isFinite(value[key]) || value[key] < 0)) {
      fail("invalid_descriptor", `${path}.${key} is invalid`);
    }
  }
}

function validateInputSchema(value) {
  if (!isRecord(value) || value.type !== "object" || value.additionalProperties !== false) {
    fail("invalid_descriptor", "inputSchema must be a strict object schema");
  }
  validateSchemaDefinition(value);
  return clone(value);
}

function schemaErrors(schema, value, path = "arguments", errors = []) {
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => stableJson(candidate) === stableJson(value))
  ) {
    errors.push(`${path}_is_not_an_allowed_value`);
    return errors;
  }
  const matchesType =
    (schema.type === "object" && isRecord(value)) ||
    (schema.type === "array" && Array.isArray(value)) ||
    (schema.type === "string" && typeof value === "string") ||
    (schema.type === "number" && typeof value === "number" && Number.isFinite(value)) ||
    (schema.type === "integer" && Number.isSafeInteger(value)) ||
    (schema.type === "boolean" && typeof value === "boolean");
  if (!matchesType) {
    errors.push(`${path}_must_be_${schema.type}`);
    return errors;
  }
  if (schema.type === "object") {
    for (const required of schema.required) {
      if (!Object.hasOwn(value, required)) errors.push(`${path}.${required}_is_required`);
    }
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) errors.push(`${path}.${key}_is_not_allowed`);
      else schemaErrors(schema.properties[key], value[key], `${path}.${key}`, errors);
    }
  }
  if (schema.type === "array") {
    if (Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      errors.push(`${path}_has_too_few_items`);
    }
    if (Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      errors.push(`${path}_has_too_many_items`);
    }
    value.forEach((item, index) => schemaErrors(schema.items, item, `${path}[${index}]`, errors));
  }
  if (schema.type === "string") {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      errors.push(`${path}_is_too_short`);
    }
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
      errors.push(`${path}_is_too_long`);
    }
  }
  if (["number", "integer"].includes(schema.type)) {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      errors.push(`${path}_is_below_minimum`);
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      errors.push(`${path}_is_above_maximum`);
    }
  }
  return errors;
}

function validateArguments(schema, value) {
  const errors = schemaErrors(schema, value).slice(0, 16);
  if (errors.length) {
    fail("invalid_arguments", `Capability arguments failed schema: ${errors.join(",")}`);
  }
  return clone(value);
}

function normalizeDescriptor(raw) {
  if (!isRecord(raw)) fail("invalid_descriptor", "Capability descriptor is required");
  const id = requireId(raw.id, "capability id", CAPABILITY_ID_RE);
  if (
    typeof raw.description !== "string" ||
    !raw.description.trim() ||
    raw.description.length > 300
  ) {
    fail("invalid_descriptor", "Capability description is invalid");
  }
  if (!ACCESS_MODES.has(raw.access)) fail("invalid_descriptor", "Capability access is invalid");
  if (!SIDE_EFFECT_CLASSES.has(raw.sideEffect)) {
    fail("invalid_descriptor", "Capability side-effect class is invalid");
  }
  if (!isRecord(raw.scope) || typeof raw.scope.kind !== "string" || !raw.scope.kind) {
    fail("invalid_descriptor", "Capability scope is invalid");
  }
  if (!isRecord(raw.authentication) || !AUTH_STATES.has(raw.authentication.state)) {
    fail("invalid_descriptor", "Capability authentication state is invalid");
  }
  if (!CONFIRMATION_POLICIES.has(raw.confirmation)) {
    fail("invalid_descriptor", "Capability confirmation policy is invalid");
  }
  if (!isRecord(raw.verification) || typeof raw.verification.kind !== "string") {
    fail("invalid_descriptor", "Capability verification contract is invalid");
  }
  if (raw.access === "write" && raw.sideEffect === "none") {
    fail("invalid_descriptor", "A write capability must declare a side effect");
  }
  if (raw.sideEffect === "external" && raw.confirmation === "never") {
    fail("invalid_descriptor", "An external capability cannot skip confirmation");
  }
  return Object.freeze({
    id,
    description: raw.description.trim(),
    inputSchema: validateInputSchema(raw.inputSchema),
    scope: clone(raw.scope),
    access: raw.access,
    sideEffect: raw.sideEffect,
    authentication: clone(raw.authentication),
    confirmation: raw.confirmation,
    verification: clone(raw.verification),
  });
}

function normalizeContext(raw) {
  if (!isRecord(raw)) fail("invalid_context", "Invocation context is required");
  const meetingId = requireId(raw.meetingId, "meeting id");
  const participantId = requireId(raw.participantId, "participant id");
  const grants = isRecord(raw.grants) ? raw.grants : {};
  return Object.freeze({ meetingId, participantId, grants: clone(grants) });
}

function grantFor(context, capabilityId) {
  const grant = context.grants[capabilityId];
  return isRecord(grant) && grant.allowed === true ? grant : null;
}

function assertAuthorized(capability, context, invocation, verifyConfirmation) {
  const grant = grantFor(context, capability.descriptor.id);
  if (!grant) fail("capability_not_allowed", "Capability is not allowed in this meeting context");
  if (capability.descriptor.authentication.state === "missing") {
    fail("authentication_missing", "Capability authentication is not ready");
  }
  const policy = capability.descriptor.confirmation;
  if (policy === "never") return;
  if (typeof verifyConfirmation !== "function") {
    fail("confirmation_verifier_unavailable", "A trusted confirmation verifier is required");
  }
  const binding = Object.freeze({
    policy,
    meetingId: context.meetingId,
    participantId: context.participantId,
    capabilityId: capability.descriptor.id,
    invocationId: policy === "once_per_meeting" ? null : invocation.invocationId,
    argumentDigest: policy === "once_per_meeting" ? null : invocation.argumentDigest,
  });
  if (verifyConfirmation({ receipt: invocation.confirmation, binding }) !== true) {
    fail(
      policy === "owner_only" ? "owner_confirmation_required" : "confirmation_required",
      "A trusted confirmation bound to this operation is required",
    );
  }
}

function publicDescriptor(descriptor) {
  return clone({
    id: descriptor.id,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
    scope: descriptor.scope,
    access: descriptor.access,
    sideEffect: descriptor.sideEffect,
    authentication: descriptor.authentication,
    confirmation: descriptor.confirmation,
    verification: descriptor.verification,
  });
}

function raceAbort(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) {
    return Promise.reject(new CapabilityError("invocation_cancelled", "Invocation was cancelled"));
  }
  return new Promise((resolveRace, rejectRace) => {
    let settled = false;
    const finish = (callback, result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(result);
    };
    const onAbort = () =>
      finish(
        rejectRace,
        new CapabilityError("invocation_cancelled", "Invocation was cancelled during execution"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(value).then(
      (result) => finish(resolveRace, result),
      (error) => finish(rejectRace, error),
    );
  });
}

export function createCapabilityRegistry({ clock = Date.now, verifyConfirmation = null } = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const capabilities = new Map();
  const invocations = new Map();

  function register(rawDescriptor, execute, verify) {
    const descriptor = normalizeDescriptor(rawDescriptor);
    if (capabilities.has(descriptor.id))
      fail("duplicate_capability", "Capability is already registered");
    if (typeof execute !== "function" || typeof verify !== "function") {
      fail("invalid_handler", "Capability execute and verify functions are required");
    }
    capabilities.set(descriptor.id, Object.freeze({ descriptor, execute, verify }));
    return publicDescriptor(descriptor);
  }

  function discover(rawContext) {
    const context = normalizeContext(rawContext);
    return [...capabilities.values()]
      .filter(
        (capability) =>
          grantFor(context, capability.descriptor.id) &&
          capability.descriptor.authentication.state !== "missing",
      )
      .map((capability) => publicDescriptor(capability.descriptor))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  function invoke(rawInvocation) {
    if (!isRecord(rawInvocation)) fail("invalid_invocation", "Invocation is required");
    const capabilityId = requireId(rawInvocation.capabilityId, "capability id", CAPABILITY_ID_RE);
    const invocationId = requireId(rawInvocation.invocationId, "invocation id");
    const context = normalizeContext(rawInvocation.context);
    const capability = capabilities.get(capabilityId);
    if (!capability) fail("unknown_capability", "Capability is not registered");
    const validatedArguments = validateArguments(
      capability.descriptor.inputSchema,
      rawInvocation.arguments,
    );
    if (rawInvocation.signal !== undefined && !isAbortSignal(rawInvocation.signal)) {
      fail("invalid_abort_signal", "signal must be an AbortSignal");
    }
    const signal = rawInvocation.signal;
    const digest = capabilityArgumentDigest(validatedArguments);
    assertAuthorized(
      capability,
      context,
      { ...rawInvocation, invocationId, argumentDigest: digest },
      verifyConfirmation,
    );
    const identity = `${context.meetingId}:${context.participantId}:${invocationId}`;
    const canonical = stableJson({ capabilityId, arguments: validatedArguments });
    const existing = invocations.get(identity);
    if (existing) {
      if (existing.canonical !== canonical) {
        fail("invocation_identity_conflict", "Invocation id was reused for different work");
      }
      return existing.promise;
    }

    if (signal?.aborted) fail("invocation_cancelled", "Invocation was cancelled before execution");
    const startedAtMs = clock();
    if (!Number.isFinite(startedAtMs) || startedAtMs < 0) {
      throw new TypeError("clock must return a non-negative finite number");
    }

    const record = { canonical, promise: null };
    record.promise = Promise.resolve()
      .then(() =>
        raceAbort(
          capability.execute({
            arguments: clone(validatedArguments),
            context: { meetingId: context.meetingId, participantId: context.participantId },
            invocationId,
            signal,
          }),
          signal,
        ),
      )
      .then(async (value) => {
        if (signal?.aborted)
          fail("invocation_cancelled", "Invocation was cancelled during execution");
        const verification = await raceAbort(
          capability.verify({
            value: clone(value),
            arguments: clone(validatedArguments),
            context: { meetingId: context.meetingId, participantId: context.participantId },
            invocationId,
            signal,
          }),
          signal,
        );
        if (signal?.aborted)
          fail("invocation_cancelled", "Invocation was cancelled during verification");
        if (!isRecord(verification) || verification.ok !== true) {
          fail("result_verification_failed", "Capability result could not be verified");
        }
        const completedAtMs = clock();
        if (signal?.aborted)
          fail("invocation_cancelled", "Invocation was cancelled before success");
        if (!Number.isFinite(completedAtMs) || completedAtMs < startedAtMs) {
          throw new TypeError("clock must remain monotonic during invocation");
        }
        return Object.freeze({
          ok: true,
          capabilityId,
          invocationId,
          value: clone(value),
          verification: clone(verification),
          startedAtMs,
          completedAtMs,
        });
      });
    invocations.set(identity, record);
    return record.promise;
  }

  function snapshot() {
    return {
      schemaVersion: 1,
      capabilities: [...capabilities.values()]
        .map((capability) => publicDescriptor(capability.descriptor))
        .sort((left, right) => left.id.localeCompare(right.id)),
      invocationCount: invocations.size,
    };
  }

  return Object.freeze({ register, discover, invoke, snapshot });
}

export const CAPABILITY_ENUMS = Object.freeze({
  access: Object.freeze([...ACCESS_MODES]),
  sideEffect: Object.freeze([...SIDE_EFFECT_CLASSES]),
  authenticationState: Object.freeze([...AUTH_STATES]),
  confirmation: Object.freeze([...CONFIRMATION_POLICIES]),
});
