import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { createSessionController, TASK_KINDS } from "../tools/action-eval/sidecar/index.mjs";
import { createSafeLocalSession } from "../tools/capability-runtime/safe-local-session.mjs";

const projectRoot = resolve(import.meta.dirname, "..");
const applicationContext = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Jon", "Priya", "Eli"]),
});

let harnessSequence = 0;

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolveValue) => {
    resolvePromise = resolveValue;
  });
  return { promise, resolve: resolvePromise };
}

function metadata(source, output) {
  const sha256 = createHash("sha256").update(JSON.stringify(source)).digest("hex");
  return {
    output,
    bytes: 1_000 + source.rows.length,
    sha256,
    rowCount: source.rows.length,
    verificationDigest: `sha256:${createHash("sha256")
      .update(`${output}:${sha256}`)
      .digest("hex")}`,
  };
}

function fakeWorkbook(overrides = {}) {
  return {
    async buildRevision(value) {
      return overrides.buildRevision
        ? overrides.buildRevision(value)
        : metadata(value.source, value.output);
    },
    async verifyRevision(value) {
      return overrides.verifyRevision
        ? overrides.verifyRevision(value)
        : metadata(value.source, value.output);
    },
  };
}

function rgEvent(relativePath, lineNumber) {
  return JSON.stringify({
    type: "match",
    data: { path: { text: relativePath }, line_number: lineNumber },
  });
}

function workbookArguments(component, amount, finalize = false) {
  return {
    filename: "spending-model.xlsx",
    sheet_name: "Spending model",
    component,
    cost_basis:
      component === "Base platform"
        ? "Monthly fixed"
        : component === "Implementation"
          ? "One-time"
          : "Per active user",
    amount,
    currency: "USD",
    notes: component === "Usage services" && amount === 18.5 ? "Corrected from 20.00." : "Final.",
    finalize,
  };
}

function createHarness({ workbook = fakeWorkbook(), search = async () => "" } = {}) {
  harnessSequence += 1;
  const runId = `un276-sidecar-test-${harnessSequence}`;
  const sessionId = `safe-session-${harnessSequence}`;
  const outbound = [];
  const operations = [];
  let providerOptions = null;
  let capabilitySession = null;
  let currentTime = 2_000;
  let providerAbortCalls = 0;
  let providerStopCalls = 0;

  const controller = createSessionController({
    projectRoot,
    send(envelope) {
      outbound.push(envelope);
      return true;
    },
    now: () => currentTime,
    credentialLoader: async () => ({ primary: "test-secret" }),
    capabilitySessionFactory(options) {
      const session = createSafeLocalSession({
        ...options,
        workbook,
        projectSearch: { search },
      });
      capabilitySession = Object.freeze({
        ...session,
        invokeProviderTool(request) {
          operations.push(
            request.name === "upsert_spending_model_component"
              ? `capability:${request.name}:finalize=${request.arguments?.finalize === true}`
              : `capability:${request.name}`,
          );
          return session.invokeProviderTool(request);
        },
      });
      return capabilitySession;
    },
    async clientFactory(options) {
      providerOptions = options;
      return {
        ready: Promise.resolve({ type: "session.ready" }),
        sendAudio() {},
        finishInput() {},
        async stop() {
          operations.push("provider:stop");
          providerStopCalls += 1;
          return { drained: true, timedOut: false, closeObserved: true };
        },
        abort() {
          providerAbortCalls += 1;
        },
      };
    },
    limits: { communicationTimeoutMs: 100, stopTimeoutMs: 100 },
  });

  function envelope(type, detail = {}) {
    return { version: 1, type, runId, sessionId, ...detail };
  }

  async function start() {
    return controller.handleMessage(
      envelope("start", {
        routeId: "openai-realtime-direct",
        taskKind: TASK_KINDS.safeLocalTools,
        fixtureId: "spending-model-safe-tools-v1",
        decisionAnchor: { endMs: 500 },
        applicationContext,
        sourceAudioStartedAtMs: 1_000,
      }),
    );
  }

  function toolCall(callId, name, args) {
    return providerOptions.executeToolCall({
      callId,
      name,
      arguments: JSON.stringify(args),
      receivedAt: currentTime,
    });
  }

  async function deliver(communication) {
    currentTime += 1;
    return controller.handleMessage(
      envelope("communication_delivered", {
        eventId: communication.eventId,
        deliveredAtMs: currentTime,
        visible: true,
      }),
    );
  }

  return {
    controller,
    outbound,
    operations,
    envelope,
    start,
    toolCall,
    deliver,
    providerEvent(event) {
      providerOptions.onEvent(event);
    },
    get providerOptions() {
      return providerOptions;
    },
    get capabilitySession() {
      return capabilitySession;
    },
    get providerAbortCalls() {
      return providerAbortCalls;
    },
    get providerStopCalls() {
      return providerStopCalls;
    },
  };
}

function communications(outbound, kind = null) {
  return outbound.filter(
    (entry) =>
      entry.type === "event" &&
      entry.event?.type === "communication" &&
      (!kind || entry.event.kind === kind),
  );
}

async function flush() {
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
}

describe("UN-276 safe-local sidecar integration", () => {
  it("passes only approved tools and maps bounded project search through an app-owned invocation", async () => {
    const searches = [];
    const harness = createHarness({
      search: async ({ query }) => {
        searches.push(query);
        return [
          rgEvent("notes/item-276.json", 2),
          rgEvent("notes/status.md", 10),
          rgEvent("docs/status.html", 20),
        ].join("\n");
      },
    });
    const started = await harness.start();
    assert.equal(started.ok, true);
    assert.deepEqual(
      harness.providerOptions.tools.map((tool) => tool.name),
      ["search_project_files", "upsert_spending_model_component"],
    );
    const workbookTool = harness.providerOptions.tools.find(
      (tool) => tool.name === "upsert_spending_model_component",
    );
    assert.equal(Object.hasOwn(workbookTool.parameters.properties, "finalize"), false);
    assert.equal(workbookTool.parameters.required.includes("finalize"), false);
    assert.doesNotMatch(harness.providerOptions.instructions, /only in-memory evaluation receipts/);
    assert.match(
      harness.providerOptions.instructions,
      /application—not the model—owns invocation identity/i,
    );

    const search = await harness.toolCall("search-1", "search_project_files", {
      query: "UN-276",
      scope: "current_project",
      max_results: 2,
    });
    assert.equal(search.ok, true);
    assert.equal(search.mutationApplied, false);
    assert.equal(search.result.capabilityId, "project.search");
    assert.match(search.result.applicationInvocationId, /^un276:[a-f0-9]{12}:0001$/);
    assert.equal(search.result.value.matches.length, 2);
    assert.deepEqual(searches, ["UN-276"]);
    assert.equal(communications(harness.outbound).length, 0);

    const denied = await harness.toolCall("external-1", "create_jira_ticket", {
      project_key: "NOTE",
      summary: "Must remain unavailable",
      description: "No external write is granted.",
      issue_type: "task",
      priority: "low",
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.error, "provider_tool_not_allowed");
    const hiddenMeetingWrite = await harness.toolCall("hidden-action-1", "upsert_action_item", {
      title: "This hidden tool must not run",
      owner: "Jon",
      due_date: "2026-09-18",
    });
    assert.equal(hiddenMeetingWrite.ok, false);
    assert.equal(hiddenMeetingWrite.error, "provider_tool_not_allowed");
    assert.equal(communications(harness.outbound).length, 0);
    assert.equal(harness.capabilitySession.snapshot().registry.invocationCount, 1);

    const stopping = harness.controller.handleMessage(harness.envelope("stop"));
    await flush();
    const completion = communications(harness.outbound, "completion")[0];
    assert.ok(completion);
    assert.match(completion.event.text, /notes\/item-276\.json:2/);
    assert.equal(completion.event.verifiedResult.resultCount, 2);
    await harness.deliver(completion);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.outcome.ready, true);
    assert.equal(complete.drain.outcome.timedOut, false);
    assert.equal(complete.drain.capabilities.calls.drained, true);
  });

  it("ignores premature model finalization, applies the later correction, and completes only after application drain", async () => {
    const harness = createHarness();
    await harness.start();

    const first = harness.toolCall(
      "workbook-1",
      "upsert_spending_model_component",
      workbookArguments("Base platform", 120_000),
    );
    const duplicate = harness.toolCall(
      "workbook-1",
      "upsert_spending_model_component",
      workbookArguments("Base platform", 120_000),
    );
    assert.strictEqual(first, duplicate);
    await flush();
    const acknowledgement = communications(harness.outbound, "acknowledgement")[0];
    assert.ok(acknowledgement);
    assert.match(acknowledgement.event.text, /create the spending-model workbook/i);
    assert.equal(harness.capabilitySession.snapshot().registry.invocationCount, 0);
    await harness.deliver(acknowledgement);
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.result.value.revision, 1);

    const second = harness.toolCall(
      "workbook-2",
      "upsert_spending_model_component",
      workbookArguments("Usage services", 20, true),
    );
    const third = harness.toolCall(
      "workbook-3",
      "upsert_spending_model_component",
      workbookArguments("Implementation", 45_000),
    );
    const final = harness.toolCall(
      "workbook-4",
      "upsert_spending_model_component",
      workbookArguments("Usage services", 18.5, true),
    );
    assert.equal(communications(harness.outbound, "completion").length, 0);
    const [secondResult, thirdResult, finalResult] = await Promise.all([second, third, final]);
    assert.deepEqual(
      [secondResult, thirdResult, finalResult].map((result) => result.result.value.revision),
      [2, 3, 4],
    );
    assert.equal(finalResult.ok, true);
    assert.equal(finalResult.result.verification.ok, true);
    assert.equal(finalResult.result.value.revision, 4);
    assert.equal(finalResult.result.value.finalized, false);
    assert.equal(communications(harness.outbound, "completion").length, 0);

    const beforeStop = harness.controller.snapshot();
    assert.equal(beforeStop.capability.executions.length, 4);
    assert.deepEqual(
      beforeStop.capability.executions.map((entry) => entry.providerCallId),
      ["workbook-1", "workbook-2", "workbook-3", "workbook-4"],
    );
    assert.equal(
      new Set(beforeStop.capability.executions.map((entry) => entry.applicationInvocationId)).size,
      4,
    );
    assert.equal(beforeStop.capability.session.workbook.workbooks[0].finalized, false);
    assert.equal(beforeStop.capability.session.workbook.workbooks[0].revision, 4);
    assert.deepEqual(
      beforeStop.capability.session.workbook.workbooks[0].rows.map((row) => row.component),
      ["Base platform", "Usage services", "Implementation"],
    );
    assert.equal(
      beforeStop.capability.session.workbook.workbooks[0].rows.some(
        (row) => row.component === "Support",
      ),
      false,
    );
    assert.equal(
      beforeStop.capability.session.workbook.workbooks[0].rows.find(
        (row) => row.component === "Usage services",
      ).amount,
      18.5,
    );
    assert.equal(communications(harness.outbound, "acknowledgement").length, 1);

    const stopping = harness.controller.handleMessage(harness.envelope("stop"));
    await flush();
    const completion = communications(harness.outbound, "completion")[0];
    assert.ok(completion);
    assert.match(completion.event.text, /verified the saved file/i);
    assert.notEqual(completion.event.verifiedResult.path, finalResult.result.value.path);
    assert.equal(completion.event.verifiedResult.revision, 5);
    await harness.deliver(completion);

    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.capability.terminalVerified, true);
    assert.equal(stopped.result.snapshot.capability.abortRequested, true);
    assert.equal(stopped.result.snapshot.capability.session.workbook.pendingCount, 0);
    assert.equal(stopped.result.snapshot.capability.session.workbook.workbooks[0].revision, 5);
    assert.equal(stopped.result.snapshot.capability.session.workbook.workbooks[0].finalized, true);
    assert.equal(
      stopped.result.snapshot.capability.session.workbook.workbooks[0].rows.find(
        (row) => row.component === "Usage services",
      ).amount,
      18.5,
    );
    assert.equal(stopped.result.snapshot.capability.executions.length, 5);
    assert.equal(
      stopped.result.snapshot.capability.executions.at(-1).phase,
      "application_finalization",
    );
    assert.deepEqual(harness.operations.slice(-2), [
      "provider:stop",
      "capability:upsert_spending_model_component:finalize=true",
    ]);
    assert.equal(
      harness.operations.filter(
        (operation) => operation === "capability:upsert_spending_model_component:finalize=false",
      ).length,
      4,
    );
    assert.equal(harness.providerStopCalls, 1);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.outcome.ready, true);
    assert.equal(complete.drain.capabilities.calls.drained, true);
    assert.equal(complete.drain.capabilities.finalization.ready, true);
  });

  it("never emits completion when workbook reopen verification fails", async () => {
    let verificationCalls = 0;
    const harness = createHarness({
      workbook: fakeWorkbook({
        async verifyRevision({ source, output }) {
          verificationCalls += 1;
          const verified = metadata(source, output);
          return verificationCalls === 1 ? verified : { ...verified, bytes: 999_999 };
        },
      }),
    });
    await harness.start();
    const execution = harness.toolCall(
      "verify-failure-1",
      "upsert_spending_model_component",
      workbookArguments("Base platform", 120_000, true),
    );
    await flush();
    await harness.deliver(communications(harness.outbound, "acknowledgement")[0]);
    const intermediate = await execution;
    assert.equal(intermediate.ok, true);
    assert.equal(communications(harness.outbound, "completion").length, 0);

    const stopping = harness.controller.handleMessage(harness.envelope("stop"));
    await flush();
    assert.equal(communications(harness.outbound, "failure").length, 1);
    await harness.deliver(communications(harness.outbound, "failure")[0]);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.capability.terminalVerified, false);
    assert.equal(stopped.result.snapshot.capability.completionRequested, false);
    assert.equal(stopped.result.snapshot.capability.session.workbook.workbooks[0].revision, 1);
    assert.equal(stopped.result.snapshot.capability.session.workbook.workbooks[0].finalized, false);
    assert.equal(communications(harness.outbound, "completion").length, 0);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.outcome.ready, false);
    assert.equal(complete.drain.capabilities.finalization.reason, "result_verification_failed");
  });

  it("aborts an in-flight local write and releases both provider and capability resources", async () => {
    const buildStarted = deferred();
    const finishBuild = deferred();
    const harness = createHarness({
      workbook: fakeWorkbook({
        async buildRevision({ source, output }) {
          buildStarted.resolve();
          await finishBuild.promise;
          return metadata(source, output);
        },
      }),
    });
    await harness.start();
    const execution = harness.toolCall(
      "abort-workbook-1",
      "upsert_spending_model_component",
      workbookArguments("Base platform", 120_000, true),
    );
    await flush();
    await harness.deliver(communications(harness.outbound, "acknowledgement")[0]);
    await buildStarted.promise;
    const aborting = harness.controller.handleMessage(harness.envelope("abort"));
    const failed = await execution;
    const aborted = await aborting;
    assert.equal(aborted.ok, true);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "invocation_cancelled");
    assert.equal(harness.providerAbortCalls, 1);
    assert.equal(harness.controller.snapshot().capability.abortRequested, true);
    const terminalIndex = harness.outbound.findIndex((entry) => entry.type === "complete");
    assert.ok(terminalIndex > 0);
    assert.equal(harness.outbound.at(-1).type, "complete");
    assert.equal(harness.outbound[terminalIndex].reason, "aborted");
    assert.equal(harness.outbound[terminalIndex].drain.capabilities.calls.drained, true);
    assert.equal(
      harness.outbound[terminalIndex].snapshot.capability.session.workbook.pendingCount,
      0,
    );
    assert.equal(harness.outbound[terminalIndex].snapshot.status, aborted.result.status);
    assert.equal(
      harness.outbound[terminalIndex].snapshot.capability.abortRequested,
      aborted.result.capability.abortRequested,
    );
    assert.deepEqual(
      harness.outbound[terminalIndex].snapshot.capability.executions,
      aborted.result.capability.executions,
    );
    const terminalLength = harness.outbound.length;
    finishBuild.resolve();
    await flush();
    harness.providerEvent({ type: "model.text.completed", text: "A late provider event." });
    await flush();
    assert.equal(harness.outbound.length, terminalLength);
    assert.equal(harness.outbound.at(-1).type, "complete");
    assert.equal(harness.controller.snapshot().capability.session.workbook.pendingCount, 0);
    assert.equal(communications(harness.outbound, "completion").length, 0);
  });
});
