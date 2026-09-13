import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CAPABILITY_ENUMS,
  CapabilityError,
  capabilityArgumentDigest,
  createCapabilityRegistry,
} from "../tools/capability-runtime/registry.mjs";

const schema = {
  type: "object",
  additionalProperties: false,
  properties: { query: { type: "string" } },
  required: ["query"],
};

function descriptor(overrides = {}) {
  return {
    id: "project.search",
    description: "Search approved project files without changing them.",
    inputSchema: schema,
    scope: { kind: "approved_project" },
    access: "read",
    sideEffect: "none",
    authentication: { state: "not_required" },
    confirmation: "never",
    verification: { kind: "bounded_result_digest" },
    ...overrides,
  };
}

function context(
  grants = { "project.search": { allowed: true } },
  { meetingId = "meeting-1", participantId = "participant-1" } = {},
) {
  return { meetingId, participantId, grants };
}

function confirmationReceipt({
  capabilityId = "artifact.create",
  invocationId = "write-1",
  arguments: args = { query: "spending" },
  meetingId = "meeting-1",
  participantId = "participant-1",
  policy = "per_invocation",
} = {}) {
  return {
    trusted: true,
    policy,
    meetingId,
    participantId,
    capabilityId,
    invocationId: policy === "once_per_meeting" ? null : invocationId,
    argumentDigest: policy === "once_per_meeting" ? null : capabilityArgumentDigest(args),
  };
}

function verifyConfirmation({ receipt, binding }) {
  return (
    receipt?.trusted === true &&
    receipt.policy === binding.policy &&
    receipt.meetingId === binding.meetingId &&
    receipt.participantId === binding.participantId &&
    receipt.capabilityId === binding.capabilityId &&
    receipt.invocationId === binding.invocationId &&
    receipt.argumentDigest === binding.argumentDigest
  );
}

describe("UN-276 capability registry contract", () => {
  it("publishes only allowed, authentication-ready capabilities without executable internals", () => {
    const registry = createCapabilityRegistry();
    registry.register(
      descriptor(),
      async () => ({ matches: [] }),
      async () => ({ ok: true }),
    );
    registry.register(
      descriptor({
        id: "artifact.create",
        description: "Create an approved local artifact.",
        access: "write",
        sideEffect: "local_persistent",
        authentication: { state: "missing", kind: "workspace" },
        confirmation: "per_invocation",
      }),
      async () => ({ path: "artifact.xlsx" }),
      async () => ({ ok: true }),
    );

    const discovered = registry.discover(
      context({
        "project.search": { allowed: true },
        "artifact.create": { allowed: true },
      }),
    );
    assert.deepEqual(
      discovered.map((entry) => entry.id),
      ["project.search"],
    );
    assert.equal("execute" in discovered[0], false);
    assert.equal("verify" in discovered[0], false);
    assert.deepEqual(CAPABILITY_ENUMS.access, ["read", "write"]);
  });

  it("executes and verifies an allowed read exactly once for concurrent duplicates", async () => {
    let calls = 0;
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let time = 100;
    const registry = createCapabilityRegistry({ clock: () => time++ });
    registry.register(
      descriptor(),
      async ({ arguments: args }) => {
        calls++;
        await pending;
        return { matches: [`docs/${args.query}.md`] };
      },
      async ({ value }) => ({ ok: value.matches.length === 1, digest: "sha256:test" }),
    );
    const invocation = {
      capabilityId: "project.search",
      invocationId: "invoke-1",
      arguments: { query: "plan" },
      context: context(),
    };
    const first = registry.invoke(invocation);
    const duplicate = registry.invoke(invocation);
    release();
    assert.strictEqual(first, duplicate);
    const result = await first;
    assert.equal(calls, 1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.matches, ["docs/plan.md"]);
    assert.equal(registry.snapshot().invocationCount, 1);
  });

  it("authorizes every replay and isolates invocation identities by participant", async () => {
    let calls = 0;
    const registry = createCapabilityRegistry();
    registry.register(
      descriptor(),
      async () => ({ matches: [`call-${++calls}`] }),
      async () => ({ ok: true }),
    );
    const first = await registry.invoke({
      capabilityId: "project.search",
      invocationId: "shared-id",
      arguments: { query: "plan" },
      context: context(),
    });
    assert.throws(
      () =>
        registry.invoke({
          capabilityId: "project.search",
          invocationId: "shared-id",
          arguments: { query: "plan" },
          context: context({}, { participantId: "participant-2" }),
        }),
      (error) => error.code === "capability_not_allowed",
    );
    const second = await registry.invoke({
      capabilityId: "project.search",
      invocationId: "shared-id",
      arguments: { query: "plan" },
      context: context({ "project.search": { allowed: true } }, { participantId: "participant-2" }),
    });
    assert.notDeepEqual(second.value, first.value);
    assert.equal(calls, 2);
  });

  it("requires matching confirmation for a persistent local write", async () => {
    const registry = createCapabilityRegistry({ verifyConfirmation });
    registry.register(
      descriptor({
        id: "artifact.create",
        description: "Create an approved local spreadsheet artifact.",
        access: "write",
        sideEffect: "local_persistent",
        confirmation: "per_invocation",
      }),
      async () => ({ path: "artifacts/spending.xlsx" }),
      async () => ({ ok: true, exists: true }),
    );
    const invocation = {
      capabilityId: "artifact.create",
      invocationId: "write-1",
      arguments: { query: "spending" },
      context: context({ "artifact.create": { allowed: true } }),
    };
    assert.throws(
      () => registry.invoke(invocation),
      (error) => {
        assert.equal(error.code, "confirmation_required");
        return true;
      },
    );
    const result = await registry.invoke({
      ...invocation,
      confirmation: confirmationReceipt(),
    });
    assert.equal(result.verification.exists, true);

    assert.throws(
      () =>
        registry.invoke({
          ...invocation,
          invocationId: "write-2",
          arguments: { query: "changed" },
          confirmation: confirmationReceipt(),
        }),
      (error) => error.code === "confirmation_required",
    );
    assert.throws(
      () =>
        registry.invoke({
          ...invocation,
          invocationId: "write-3",
          context: context({ "artifact.create": { allowed: true } }, { meetingId: "meeting-2" }),
          confirmation: confirmationReceipt(),
        }),
      (error) => error.code === "confirmation_required",
    );
  });

  it("enforces required fields, primitive types, and additionalProperties before execution", () => {
    let calls = 0;
    const registry = createCapabilityRegistry();
    registry.register(
      descriptor(),
      async () => ({ matches: [String(++calls)] }),
      async () => ({ ok: true }),
    );
    for (const args of [{}, { query: 42 }, { query: "plan", extra: true }]) {
      assert.throws(
        () =>
          registry.invoke({
            capabilityId: "project.search",
            invocationId: `invalid-${JSON.stringify(args).length}`,
            arguments: args,
            context: context(),
          }),
        (error) => error.code === "invalid_arguments",
      );
    }
    assert.equal(calls, 0);
  });

  it("rejects denied discovery, conflicting idempotency, failed verification, and cancellation", async () => {
    const registry = createCapabilityRegistry();
    registry.register(
      descriptor(),
      async () => ({ matches: [] }),
      async () => ({ ok: false }),
    );
    assert.deepEqual(registry.discover(context({})), []);
    assert.throws(
      () =>
        registry.invoke({
          capabilityId: "project.search",
          invocationId: "denied-1",
          arguments: { query: "x" },
          context: context({}),
        }),
      (error) => error instanceof CapabilityError && error.code === "capability_not_allowed",
    );
    await assert.rejects(
      registry.invoke({
        capabilityId: "project.search",
        invocationId: "verify-1",
        arguments: { query: "x" },
        context: context(),
      }),
      (error) => error.code === "result_verification_failed",
    );
    assert.throws(
      () =>
        registry.invoke({
          capabilityId: "project.search",
          invocationId: "verify-1",
          arguments: { query: "different" },
          context: context(),
        }),
      (error) => error.code === "invocation_identity_conflict",
    );

    const controller = new AbortController();
    controller.abort();
    assert.throws(
      () =>
        registry.invoke({
          capabilityId: "project.search",
          invocationId: "cancelled-1",
          arguments: { query: "x" },
          context: context(),
          signal: controller.signal,
        }),
      (error) => error.code === "invocation_cancelled",
    );
  });

  it("rejects descriptors that hide write or external side effects", () => {
    const registry = createCapabilityRegistry();
    assert.throws(
      () =>
        registry.register(
          descriptor({ access: "write" }),
          async () => ({}),
          async () => ({}),
        ),
      /write capability must declare a side effect/,
    );
    assert.throws(
      () =>
        registry.register(
          descriptor({ sideEffect: "external" }),
          async () => ({}),
          async () => ({}),
        ),
      /external capability cannot skip confirmation/,
    );
  });

  it("rejects promptly when cancellation arrives during execution or verification", async () => {
    let releaseExecution;
    const executionPending = new Promise((resolve) => {
      releaseExecution = resolve;
    });
    const executionRegistry = createCapabilityRegistry();
    executionRegistry.register(
      descriptor(),
      async () => executionPending,
      async () => ({ ok: true }),
    );
    const executionController = new AbortController();
    const executing = executionRegistry.invoke({
      capabilityId: "project.search",
      invocationId: "cancel-execution",
      arguments: { query: "plan" },
      context: context(),
      signal: executionController.signal,
    });
    await Promise.resolve();
    executionController.abort();
    await assert.rejects(executing, (error) => error.code === "invocation_cancelled");
    releaseExecution({ matches: [] });

    let verificationStarted;
    let releaseVerification;
    const beganVerification = new Promise((resolve) => {
      verificationStarted = resolve;
    });
    const verificationPending = new Promise((resolve) => {
      releaseVerification = resolve;
    });
    const verificationRegistry = createCapabilityRegistry();
    verificationRegistry.register(
      descriptor(),
      async () => ({ matches: [] }),
      async () => {
        verificationStarted();
        return verificationPending;
      },
    );
    const verificationController = new AbortController();
    const verifying = verificationRegistry.invoke({
      capabilityId: "project.search",
      invocationId: "cancel-verification",
      arguments: { query: "plan" },
      context: context(),
      signal: verificationController.signal,
    });
    await beganVerification;
    verificationController.abort();
    await assert.rejects(verifying, (error) => error.code === "invocation_cancelled");
    releaseVerification({ ok: true });
  });
});
