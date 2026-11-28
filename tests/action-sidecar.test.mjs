import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ACTION_TOOL,
  DEFAULT_PATH,
  DEFAULT_PORT,
  DEFAULT_LIMITS,
  TASK_KINDS,
  createCascadePerception,
  createActionSidecarServer,
  createSessionController,
  isOutOfBandMessageType,
  loadProductionCascadeAdapter,
  naturalizeProviderText,
} from "../helper/index.mjs";
import {
  MAX_SYNTHETIC_INPUT_TRANSCRIPT_CHARACTERS,
  MAX_SYNTHETIC_INPUT_TRANSCRIPT_EVENTS,
  MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES,
  SYNTHETIC_TOOL_LEDGER_SESSION_TTL_MS,
  completionDiagnostic,
  createSyntheticInputTranscriptLedger,
  createSyntheticToolCallLedger,
} from "../helper/cli.mjs";
import { GENERAL_MEETING_STOP_TIMEOUT_MS } from "../helper/controller.mjs";
import {
  CREATE_MEETING_SUMMARY_TOOL,
  EXPECTED_MEETING_SUMMARY,
} from "../helper/meeting-summary.mjs";
import {
  GENERAL_MEETING_COMPANION_BINDING,
  GENERAL_MEETING_TOOL_CATALOG,
  createGeneralMeetingCompanionExecutor,
  sha256Value,
} from "../helper/general-meeting-companion.mjs";

const ACTION = Object.freeze({
  request_id: "action-meeting-v1-checklist",
  title: "Update the migration checklist",
  owner: "Jon",
  due_date: "2026-09-18",
});
const APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Jon", "Priya", "Eli"]),
});
const GENERAL_APPLICATION_CONTEXT = Object.freeze({
  meetingDate: "2026-09-13",
  participantNames: Object.freeze(["Maya", "Priya", "John"]),
  assistantAlias: "John",
});
const GENERAL_CALLS = Object.freeze([
  Object.freeze({
    name: "create_spreadsheet_workbook",
    applicationRequestId: "generic-workbook",
    decisionAnchorEndMs: 100,
    arguments: Object.freeze({
      request_id: "generic-workbook",
      filename: "Provider cost plan.xlsx",
      sheet_name: "Cost plan",
      purpose: "Track speech provider monthly costs and owners.",
      columns: Object.freeze(["Provider", "Monthly estimate", "Owner"]),
    }),
  }),
  Object.freeze({
    name: "upsert_action_item",
    applicationRequestId: "generic-action",
    decisionAnchorEndMs: 700,
    correctionAnchorEndMs: 800,
    arguments: Object.freeze({
      request_id: "generic-action",
      title: "Send the retry breakdown to Maya",
      owner: "Priya",
      due_date: "2026-09-16",
    }),
  }),
]);
const RECONCILIATION_CALLS = Object.freeze([
  Object.freeze({
    name: "create_spreadsheet_workbook",
    applicationRequestId: "reconcile-workbook",
    decisionAnchorEndMs: 100,
    arguments: Object.freeze({
      request_id: "reconcile-workbook",
      filename: "Provider cost plan.xlsx",
      sheet_name: "Cost plan",
      purpose: "Track speech provider monthly costs and owners.",
      columns: Object.freeze(["Provider", "Monthly estimate", "Owner"]),
    }),
  }),
  Object.freeze({
    name: "create_jira_ticket",
    applicationRequestId: "reconcile-jira",
    decisionAnchorEndMs: 200,
    arguments: Object.freeze({
      request_id: "reconcile-jira",
      project_key: "USE",
      summary: "Keep production batch size at 25",
      description: "Keep production at 25 while staging remains at 50.",
      issue_type: "bug",
      priority: "high",
    }),
  }),
  Object.freeze({
    name: "upsert_action_item",
    applicationRequestId: "reconcile-action",
    decisionAnchorEndMs: 300,
    arguments: Object.freeze({
      request_id: "reconcile-action",
      title: "Send the retry breakdown to Maya",
      owner: "Priya",
      due_date: "2026-09-16",
    }),
  }),
  Object.freeze({
    name: "create_meeting_summary",
    applicationRequestId: "reconcile-summary",
    decisionAnchorEndMs: 400,
    arguments: Object.freeze({
      request_id: "reconcile-summary",
      overview: "The team fixed the production batch size and assigned the retry breakdown.",
      decisions: Object.freeze(["Keep production batch size at 25."]),
      action_items: Object.freeze([
        Object.freeze({
          title: "Send the retry breakdown to Maya",
          owner: "Priya",
          due_date: "2026-09-16",
        }),
      ]),
      unresolved_items: Object.freeze([]),
    }),
  }),
]);

function message(type, detail = {}) {
  return { version: 1, type, runId: "run-1", sessionId: "session-1", ...detail };
}

function startMessage(routeId, detail = {}) {
  return message("start", {
    routeId,
    fixtureId: "action-meeting-v1",
    decisionAnchor: { endMs: 500 },
    allowedCalls: [ACTION],
    applicationContext: APPLICATION_CONTEXT,
    sourceAudioStartedAtMs: 1_000,
    ...detail,
  });
}

function fakeClientHarness(operations = []) {
  let options;
  let concreteReconcileImplementation = async () => ({ responseSteps: 1, toolResults: [] });
  let summaryReconcileImplementation = async () => ({ responseSteps: 1, toolResults: [] });
  let transcriptQuiescenceImplementation = async () => ({
    drained: true,
    timedOut: false,
    quiet: true,
  });
  let nativeResponseDrainImplementation = async () => ({
    drained: true,
    timedOut: false,
    created: 0,
    terminal: 0,
    active: 0,
    terminalCounts: { completed: 0, failed: 0, cancelled: 0, incomplete: 0 },
  });
  const audio = [];
  const transcripts = [];
  let finishCalls = 0;
  let waitForIdleCalls = 0;
  let transcriptQuiescenceCalls = 0;
  let nativeResponseDrainCalls = 0;
  let concreteReconcileCalls = 0;
  let summaryReconcileCalls = 0;
  let stopCalls = 0;
  let stopOptions = null;
  let abortCalls = 0;
  return {
    audio,
    transcripts,
    get options() {
      return options;
    },
    get finishCalls() {
      return finishCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    get waitForIdleCalls() {
      return waitForIdleCalls;
    },
    get transcriptQuiescenceCalls() {
      return transcriptQuiescenceCalls;
    },
    get nativeResponseDrainCalls() {
      return nativeResponseDrainCalls;
    },
    get reconcileCalls() {
      return concreteReconcileCalls + summaryReconcileCalls;
    },
    get concreteReconcileCalls() {
      return concreteReconcileCalls;
    },
    get summaryReconcileCalls() {
      return summaryReconcileCalls;
    },
    get stopOptions() {
      return stopOptions;
    },
    get abortCalls() {
      return abortCalls;
    },
    setReconcileImplementation(value) {
      concreteReconcileImplementation = value;
    },
    setConcreteReconcileImplementation(value) {
      concreteReconcileImplementation = value;
    },
    setSummaryReconcileImplementation(value) {
      summaryReconcileImplementation = value;
    },
    setTranscriptQuiescenceImplementation(value) {
      transcriptQuiescenceImplementation = value;
    },
    setNativeResponseDrainImplementation(value) {
      nativeResponseDrainImplementation = value;
    },
    async factory(value) {
      options = value;
      return {
        ready: Promise.resolve({ type: "session.ready" }),
        sendAudio(bytes) {
          audio.push(Buffer.from(bytes));
        },
        finishInput() {
          finishCalls += 1;
          return true;
        },
        async waitForIdle() {
          waitForIdleCalls += 1;
          operations.push("provider_wait_for_idle");
          return { drained: true, timedOut: false };
        },
        async waitForInputTranscriptQuiescence(value) {
          transcriptQuiescenceCalls += 1;
          waitForIdleCalls += 1;
          operations.push("provider_wait_for_idle");
          operations.push("provider_transcript_quiet");
          return transcriptQuiescenceImplementation(value, options);
        },
        async waitForNativeDelegatedResponses(value) {
          nativeResponseDrainCalls += 1;
          operations.push("provider_native_responses_terminal");
          return nativeResponseDrainImplementation(value, options);
        },
        async reconcileEndOfInput(value) {
          concreteReconcileCalls += 1;
          operations.push("provider_concrete_reconcile");
          return concreteReconcileImplementation(value, options);
        },
        async reconcileConcreteEndOfInput(value) {
          concreteReconcileCalls += 1;
          operations.push("provider_concrete_reconcile");
          return concreteReconcileImplementation(value, options);
        },
        async reconcileSummaryEndOfInput(value) {
          summaryReconcileCalls += 1;
          operations.push("provider_summary_reconcile");
          return summaryReconcileImplementation(value, options);
        },
        async submitFinalTranscript(text, detail) {
          operations.push("reasoner_submit");
          transcripts.push({ text, detail });
          return { routeId: value.routeId, modelText: null, toolResults: [] };
        },
        async stop(value) {
          stopCalls += 1;
          stopOptions = value;
          operations.push("provider_stop");
          return { drained: true, timedOut: false, closeObserved: true };
        },
        abort() {
          abortCalls += 1;
        },
      };
    },
    providerEvent(event) {
      options.onEvent(event);
    },
    toolCall(call) {
      return options.executeToolCall(call);
    },
  };
}

function fakePerceptionHarness(operations = []) {
  let options;
  let finalText = "";
  let finalizeCalls = 0;
  let abortCalls = 0;
  const audio = [];
  return {
    audio,
    get options() {
      return options;
    },
    get finalizeCalls() {
      return finalizeCalls;
    },
    get abortCalls() {
      return abortCalls;
    },
    setFinalText(value) {
      finalText = value;
    },
    async factory(value) {
      options = value;
      return {
        provider: value.routeId === "assemblyai-cascade" ? "assemblyai" : "openai",
        model:
          value.routeId === "openai-whisper-cascade"
            ? "gpt-realtime-whisper"
            : value.routeId === "openai-live-transcribe-cascade"
              ? "gpt-live-transcribe"
              : "universal-3-5-pro",
        sampleRate: value.sampleRate,
        sendAudio(bytes) {
          audio.push(Buffer.from(bytes));
        },
        async finalize() {
          operations.push("perception_finalize");
          finalizeCalls += 1;
          return {
            drained: true,
            timedOut: false,
            closeObserved: true,
            finalText,
            finalSegments: finalText ? 1 : 0,
          };
        },
        abort() {
          abortCalls += 1;
        },
        snapshot() {
          return { finalText, finalSegments: finalText ? 1 : 0 };
        },
      };
    },
  };
}

function controllerHarness({
  communicationTimeoutMs = 100,
  routeId = "openai-realtime-direct",
  credentials = { primary: "test-primary-secret", reasoner: "test-reasoner-secret" },
  perceptionFactory = null,
  onPcmChunk = null,
  reconcile = null,
  concreteReconcile = null,
  summaryReconcile = null,
  transcriptQuiescence = null,
  nativeResponseDrain = null,
} = {}) {
  const outbound = [];
  const operations = [];
  const provider = fakeClientHarness(operations);
  if (reconcile) provider.setReconcileImplementation(reconcile);
  if (concreteReconcile) provider.setConcreteReconcileImplementation(concreteReconcile);
  if (summaryReconcile) provider.setSummaryReconcileImplementation(summaryReconcile);
  if (transcriptQuiescence) {
    provider.setTranscriptQuiescenceImplementation(transcriptQuiescence);
  }
  if (nativeResponseDrain) provider.setNativeResponseDrainImplementation(nativeResponseDrain);
  const perception = fakePerceptionHarness(operations);
  let currentTime = 1_200;
  const credential = credentials.primary;
  const controller = createSessionController({
    send(envelope) {
      outbound.push(envelope);
      return true;
    },
    now: () => currentTime,
    clientFactory: provider.factory,
    perceptionFactory: perceptionFactory || perception.factory,
    credentialLoader: async () => credentials,
    limits: { communicationTimeoutMs, stopTimeoutMs: 100 },
    onPcmChunk,
  });
  return {
    controller,
    outbound,
    provider,
    perception,
    credential,
    credentials,
    operations,
    routeId,
    setTime(value) {
      currentTime = value;
    },
  };
}

function communications(outbound) {
  return outbound.filter(
    (envelope) => envelope.type === "event" && envelope.event?.type === "communication",
  );
}

function errorCodes(outbound) {
  return outbound.filter((value) => value.type === "error").map((value) => value.code);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

// The action-item and summary tasks offer the companion catalog with its summary
// tool replaced by the meeting-summary format those tasks validate.
const MEETING_ACTION_TOOLS = GENERAL_MEETING_TOOL_CATALOG.map((tool) =>
  tool.name === CREATE_MEETING_SUMMARY_TOOL.name ? CREATE_MEETING_SUMMARY_TOOL : tool,
);

describe("helper session controller", () => {
  it("honors the production 15-second action finalization window", () => {
    assert.equal(DEFAULT_LIMITS.stopTimeoutMs, 15_000);
    assert.equal(GENERAL_MEETING_STOP_TIMEOUT_MS, 120_000);
  });

  it("runs an arbitrary ordered general-companion contract with application-owned ids and per-call anchors", async () => {
    const harness = controllerHarness();
    const started = await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "generic-two-call-meeting",
        decisionAnchor: { endMs: 800 },
        allowedCalls: GENERAL_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    assert.equal(started.ok, true);
    assert.deepEqual(harness.provider.options.tools, GENERAL_MEETING_TOOL_CATALOG);
    assert.match(harness.provider.options.instructions, /human meeting alias is John/i);

    harness.setTime(1_150);
    const workbook = await harness.provider.toolCall({
      callId: "general-call-1",
      name: "create_spreadsheet_workbook",
      arguments: JSON.stringify({
        filename: "Provider Cost Plan.XLSX",
        sheet_name: "cost_plan",
        purpose: "Budget voice providers",
        columns: ["provider", "monthly_estimate", "owner"],
      }),
    });
    assert.equal(workbook.ok, true);
    assert.equal(workbook.mutationApplied, true);
    assert.deepEqual(workbook.applicationInjections, { request_id: "generic-workbook" });

    harness.setTime(1_850);
    const action = await harness.provider.toolCall({
      callId: "general-call-2",
      name: "upsert_action_item",
      arguments: JSON.stringify({
        title: "Send the retry breakdown to Maya",
        owner: "Priya",
        due_date: "2026-09-16",
      }),
    });
    assert.equal(action.ok, true);
    assert.deepEqual(action.applicationInjections, { request_id: "generic-action" });

    const pending = communications(harness.outbound);
    assert.equal(pending.length, 2);
    for (const envelope of pending) {
      await harness.controller.handleMessage(
        message("communication_delivered", {
          eventId: envelope.eventId,
          visible: true,
          deliveredAtMs: envelope.atMs + 1,
        }),
      );
    }
    const snapshot = harness.controller.snapshot();
    assert.equal(snapshot.action.state.counters.committed, 2);
    assert.equal(snapshot.action.state.counters.rejected, 0);
    assert.deepEqual(
      snapshot.action.committedCalls.map((entry) => entry.arguments.request_id),
      ["generic-workbook", "generic-action"],
    );
    assert.deepEqual(snapshot.action.attempts[0].providerArguments.columns, [
      "provider",
      "monthly_estimate",
      "owner",
    ]);
    assert.deepEqual(snapshot.action.attempts[0].applicationInjections, {
      request_id: "generic-workbook",
    });
    assert.equal(snapshot.action.attempts[0].effectiveReadyAtMs, 1_100);
    assert.equal(snapshot.action.committedCalls[0].receipt.effect, "in_memory_only");

    const stopped = await harness.controller.handleMessage(
      message("stop", { timeoutMs: GENERAL_MEETING_STOP_TIMEOUT_MS }),
    );
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.action.state.stopped, true);
    assert.equal(stopped.result.snapshot.counters.pendingCommunications, 0);
    assert.equal(stopped.result.snapshot.action.state.counters.committed, 2);
    assert.equal(harness.provider.stopOptions.timeoutMs > DEFAULT_LIMITS.stopTimeoutMs, true);
    assert.equal(harness.provider.stopOptions.timeoutMs <= GENERAL_MEETING_STOP_TIMEOUT_MS, true);
  });

  it("runs fresh concrete then summary reconciliation with updated receipts before provider stop", async () => {
    let concreteInput = null;
    let summaryInput = null;
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      communicationTimeoutMs: 2_000,
      concreteReconcile: async (input, providerOptions) => {
        concreteInput = input;
        const toolResults = [];
        for (const [index, expected] of RECONCILIATION_CALLS.slice(1, 3).entries()) {
          const modelArguments = Object.fromEntries(
            Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
          );
          toolResults.push(
            await providerOptions.executeToolCall({
              callId: `reconciled-${index + 1}`,
              name: expected.name,
              arguments: JSON.stringify(modelArguments),
              receivedAt: 1_500 + index,
            }),
          );
        }
        return { responseSteps: 3, toolResults };
      },
      summaryReconcile: async (input, providerOptions) => {
        summaryInput = input;
        const expected = RECONCILIATION_CALLS[3];
        const modelArguments = Object.fromEntries(
          Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
        );
        const result = await providerOptions.executeToolCall({
          callId: "reconciled-summary",
          name: expected.name,
          arguments: JSON.stringify(modelArguments),
          receivedAt: 1_503,
        });
        return { responseSteps: 2, toolResults: [result] };
      },
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-reconciliation-meeting",
        decisionAnchor: { endMs: 400 },
        allowedCalls: RECONCILIATION_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    harness.setTime(1_500);
    const workbookExpected = RECONCILIATION_CALLS[0];
    const workbookArguments = Object.fromEntries(
      Object.entries(workbookExpected.arguments).filter(([key]) => key !== "request_id"),
    );
    const workbook = await harness.provider.toolCall({
      callId: "native-workbook",
      name: workbookExpected.name,
      arguments: JSON.stringify(workbookArguments),
      receivedAt: 1_500,
    });
    assert.equal(workbook.ok, true);
    const rejected = await harness.provider.toolCall({
      callId: "native-incomplete-action",
      name: "upsert_action_item",
      arguments: JSON.stringify({
        title: "Send the retry breakdown",
        owner: "Priya",
        due_date: "2026-09-16",
      }),
      receivedAt: 1_550,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, "unexpected_tool_order");

    const delivered = new Set();
    const stopping = harness.controller.handleMessage(message("stop", { timeoutMs: 5_000 }));
    const repeatedStop = harness.controller.handleMessage(message("stop", { timeoutMs: 5_000 }));
    for (let attempt = 0; attempt < 200 && harness.provider.stopCalls === 0; attempt += 1) {
      for (const envelope of communications(harness.outbound)) {
        if (delivered.has(envelope.eventId)) continue;
        delivered.add(envelope.eventId);
        harness.setTime(envelope.atMs + 1);
        await harness.controller.handleMessage(
          message("communication_delivered", {
            eventId: envelope.eventId,
            visible: true,
            deliveredAtMs: envelope.atMs + 1,
          }),
        );
      }
      await flush();
    }
    const [stopped, repeated] = await Promise.all([stopping, repeatedStop]);

    assert.equal(harness.provider.waitForIdleCalls, 1);
    assert.equal(harness.provider.transcriptQuiescenceCalls, 1);
    assert.equal(harness.provider.nativeResponseDrainCalls, 1);
    assert.equal(harness.provider.concreteReconcileCalls, 1);
    assert.equal(harness.provider.summaryReconcileCalls, 1);
    assert.equal(harness.provider.stopCalls, 1);
    assert.deepEqual(
      concreteInput.committedReceipts.map((entry) => entry.name),
      ["create_spreadsheet_workbook"],
    );
    assert.deepEqual(
      summaryInput.committedReceipts.map((entry) => entry.name),
      ["create_spreadsheet_workbook", "create_jira_ticket", "upsert_action_item"],
    );
    assert.equal(
      [concreteInput, summaryInput].every((input) =>
        input.committedReceipts.every(
          (entry) =>
            JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(["name", "receipt"]),
        ),
      ),
      true,
    );
    assert.doesNotMatch(
      JSON.stringify({ concreteInput, summaryInput }),
      /Track speech provider monthly costs and owners|Keep production at 25 while staging remains at 50/,
    );
    for (const input of [concreteInput, summaryInput]) {
      assert.equal("expectedCalls" in input, false);
      assert.equal("allowedCalls" in input, false);
      assert.equal("attempts" in input, false);
    }
    assert.equal(stopped.result.snapshot.action.committedCalls.length, 4);
    assert.equal(stopped.result.snapshot.action.state.counters.rejected, 0);
    assert.equal(
      stopped.result.snapshot.action.attempts.some((attempt) => !attempt.committed),
      true,
    );
    assert.equal(repeated.result.snapshot.action.committedCalls.length, 4);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.ready, true);
    assert.equal(complete.drain.reconciliation.phases.concrete.ready, true);
    assert.equal(complete.drain.reconciliation.phases.concrete.freshRequest, true);
    assert.equal(complete.drain.reconciliation.phases.summary.ready, true);
    assert.equal(complete.drain.reconciliation.phases.summary.freshRequest, true);
    assert.equal(complete.drain.reconciliation.model, "gpt-5.6-sol");
    assert.equal(complete.drain.reconciliation.reasoningEffort, "high");
    assert.equal(complete.drain.outcome.ready, true);
    assert.ok(
      harness.operations.indexOf("provider_native_responses_terminal") <
        harness.operations.indexOf("provider_concrete_reconcile") &&
        harness.operations.indexOf("provider_concrete_reconcile") <
          harness.operations.indexOf("provider_summary_reconcile") &&
        harness.operations.indexOf("provider_summary_reconcile") <
          harness.operations.indexOf("provider_stop"),
    );
    assert.equal(complete.drain.reconciliation.nativeResponses.drained, true);
  });

  it("skips the concrete model call when only the requested summary remains", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      communicationTimeoutMs: 2_000,
      summaryReconcile: async (_input, providerOptions) => {
        const expected = RECONCILIATION_CALLS[3];
        const modelArguments = Object.fromEntries(
          Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
        );
        const result = await providerOptions.executeToolCall({
          callId: "summary-only-call",
          name: expected.name,
          arguments: JSON.stringify(modelArguments),
          receivedAt: 1_600,
        });
        return { responseSteps: 2, toolResults: [result] };
      },
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-summary-only-reconciliation",
        decisionAnchor: { endMs: 400 },
        allowedCalls: RECONCILIATION_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    harness.setTime(1_600);
    for (const [index, expected] of RECONCILIATION_CALLS.slice(0, 3).entries()) {
      const modelArguments = Object.fromEntries(
        Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
      );
      const result = await harness.provider.toolCall({
        callId: `summary-only-native-${index + 1}`,
        name: expected.name,
        arguments: JSON.stringify(modelArguments),
        receivedAt: 1_600 + index,
      });
      assert.equal(result.ok, true);
    }

    const delivered = new Set();
    const stopping = harness.controller.handleMessage(message("stop", { timeoutMs: 5_000 }));
    for (let attempt = 0; attempt < 200 && harness.provider.stopCalls === 0; attempt += 1) {
      for (const envelope of communications(harness.outbound)) {
        if (delivered.has(envelope.eventId)) continue;
        delivered.add(envelope.eventId);
        harness.setTime(envelope.atMs + 1);
        await harness.controller.handleMessage(
          message("communication_delivered", {
            eventId: envelope.eventId,
            visible: true,
            deliveredAtMs: envelope.atMs + 1,
          }),
        );
      }
      await flush();
    }
    const stopped = await stopping;
    assert.equal(harness.provider.concreteReconcileCalls, 0);
    assert.equal(harness.provider.summaryReconcileCalls, 1);
    assert.equal(stopped.result.snapshot.action.committedCalls.length, 4);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.phases.concrete.skipped, true);
    assert.equal(complete.drain.reconciliation.phases.concrete.reason, "concrete_already_complete");
    assert.equal(complete.drain.reconciliation.phases.summary.ready, true);
  });

  it("skips GPT-Live reconciliation when native work already completed, while still draining before close", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      communicationTimeoutMs: 2_000,
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-already-complete",
        decisionAnchor: { endMs: 800 },
        allowedCalls: GENERAL_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    harness.setTime(1_900);
    for (const [index, expected] of GENERAL_CALLS.entries()) {
      const modelArguments = Object.fromEntries(
        Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
      );
      const result = await harness.provider.toolCall({
        callId: `complete-native-${index + 1}`,
        name: expected.name,
        arguments: JSON.stringify(modelArguments),
        receivedAt: 1_900 + index,
      });
      assert.equal(result.ok, true);
    }
    for (const envelope of communications(harness.outbound)) {
      await harness.controller.handleMessage(
        message("communication_delivered", {
          eventId: envelope.eventId,
          visible: true,
          deliveredAtMs: envelope.atMs + 1,
        }),
      );
    }
    const stopped = await harness.controller.handleMessage(message("stop", { timeoutMs: 1_000 }));
    assert.equal(harness.provider.waitForIdleCalls, 1);
    assert.equal(harness.provider.transcriptQuiescenceCalls, 1);
    assert.equal(harness.provider.reconcileCalls, 0);
    assert.equal(harness.provider.stopCalls, 1);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.alreadyComplete, true);
    assert.equal(stopped.result.snapshot.action.committedCalls.length, 2);
  });

  it("closes promptly when reconciliation returns incomplete instead of waiting the 120-second outcome budget", async () => {
    const harness = controllerHarness({ routeId: "openai-live-delegated" });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-reconciliation-incomplete",
        decisionAnchor: { endMs: 400 },
        allowedCalls: RECONCILIATION_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    const startedAt = performance.now();
    const stopped = await harness.controller.handleMessage(
      message("stop", { timeoutMs: GENERAL_MEETING_STOP_TIMEOUT_MS }),
    );
    const elapsedMs = performance.now() - startedAt;

    assert.equal(harness.provider.reconcileCalls, 1);
    assert.equal(harness.provider.summaryReconcileCalls, 0);
    assert.equal(harness.provider.stopCalls, 1);
    assert.equal(elapsedMs < 1_000, true, `Stop took ${elapsedMs}ms`);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.required, true);
    assert.equal(complete.drain.reconciliation.ready, false);
    assert.equal(complete.drain.outcome.ready, false);
    assert.equal(complete.drain.outcome.timedOut, false);
    assert.equal(complete.drain.outcome.reason, "concrete_reconciliation_incomplete");
    assert.equal(stopped.ok, true);
  });

  it("closes promptly when the fresh summary phase remains incomplete", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      communicationTimeoutMs: 2_000,
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-summary-reconciliation-incomplete",
        decisionAnchor: { endMs: 400 },
        allowedCalls: RECONCILIATION_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    harness.setTime(1_700);
    for (const [index, expected] of RECONCILIATION_CALLS.slice(0, 3).entries()) {
      const modelArguments = Object.fromEntries(
        Object.entries(expected.arguments).filter(([key]) => key !== "request_id"),
      );
      const result = await harness.provider.toolCall({
        callId: `summary-failure-native-${index + 1}`,
        name: expected.name,
        arguments: JSON.stringify(modelArguments),
        receivedAt: 1_700 + index,
      });
      assert.equal(result.ok, true);
    }
    for (const envelope of communications(harness.outbound)) {
      harness.setTime(envelope.atMs + 1);
      await harness.controller.handleMessage(
        message("communication_delivered", {
          eventId: envelope.eventId,
          visible: true,
          deliveredAtMs: envelope.atMs + 1,
        }),
      );
    }
    const startedAt = performance.now();
    const stopped = await harness.controller.handleMessage(
      message("stop", { timeoutMs: GENERAL_MEETING_STOP_TIMEOUT_MS }),
    );
    const elapsedMs = performance.now() - startedAt;
    assert.equal(harness.provider.concreteReconcileCalls, 0);
    assert.equal(harness.provider.summaryReconcileCalls, 1);
    assert.equal(harness.provider.stopCalls, 1);
    assert.equal(elapsedMs < 1_000, true, `Stop took ${elapsedMs}ms`);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.phases.concrete.skipped, true);
    assert.equal(complete.drain.reconciliation.phases.summary.ready, false);
    assert.equal(complete.drain.outcome.reason, "summary_reconciliation_incomplete");
    assert.equal(stopped.ok, true);
  });

  it("closes GPT-Live after one reconciliation timeout without retrying", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      reconcile: () => new Promise(() => {}),
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-reconciliation-timeout",
        decisionAnchor: { endMs: 800 },
        allowedCalls: GENERAL_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    const stopping = harness.controller.handleMessage(message("stop", { timeoutMs: 40 }));
    const repeated = harness.controller.handleMessage(message("stop", { timeoutMs: 40 }));
    const [stopped] = await Promise.all([stopping, repeated]);
    assert.equal(harness.provider.reconcileCalls, 1);
    assert.equal(harness.provider.stopCalls, 1);
    assert.equal(stopped.ok, true);
    assert.ok(errorCodes(harness.outbound).includes("concrete_reconciliation_timeout"));
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.timedOut, true);
    assert.equal(complete.drain.provider.drained, true);
  });

  it("never starts Sol reconciliation while a native delegated response is still active", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      nativeResponseDrain: () => new Promise(() => {}),
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-native-response-timeout",
        decisionAnchor: { endMs: 800 },
        allowedCalls: GENERAL_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );

    const stopped = await harness.controller.handleMessage(message("stop", { timeoutMs: 40 }));
    assert.equal(stopped.ok, true);
    assert.equal(harness.provider.nativeResponseDrainCalls, 1);
    assert.equal(harness.provider.reconcileCalls, 0);
    assert.equal(harness.provider.stopCalls, 1);
    assert.ok(errorCodes(harness.outbound).includes("native_delegated_response_timeout"));
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.attempted, false);
    assert.equal(complete.drain.reconciliation.timedOut, true);
    assert.equal(complete.drain.reconciliation.error, "native_delegated_response_timeout");
    assert.equal(complete.drain.outcome.reason, "native_delegated_response_timeout");
  });

  it("preserves a typed Responses continuation limit and its partial progress counts", async () => {
    const continuationError = Object.assign(
      new Error("OpenAI Responses exceeded 2 bounded response steps"),
      {
        name: "ResponsesContinuationLimitError",
        code: "responses_continuation_limit",
        responseSteps: 2,
        toolResults: [{ name: "create_jira_ticket" }, { name: "upsert_action_item" }],
      },
    );
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      concreteReconcile: async () => {
        throw continuationError;
      },
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-partial-reconciliation",
        decisionAnchor: { endMs: 400 },
        allowedCalls: RECONCILIATION_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );

    const stopped = await harness.controller.handleMessage(message("stop", { timeoutMs: 1_000 }));
    assert.equal(stopped.ok, true);
    assert.equal(harness.provider.concreteReconcileCalls, 1);
    assert.equal(harness.provider.summaryReconcileCalls, 0);
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(
      complete.drain.reconciliation.phases.concrete.error,
      "responses_continuation_limit",
    );
    assert.equal(complete.drain.reconciliation.phases.concrete.responseSteps, 2);
    assert.equal(complete.drain.reconciliation.phases.concrete.toolResults, 2);
    assert.equal(complete.drain.reconciliation.responseSteps, 2);
    assert.equal(complete.drain.reconciliation.toolResults, 2);
    assert.equal(complete.drain.reconciliation.error, "responses_continuation_limit");
    assert.equal(complete.drain.outcome.reason, "responses_continuation_limit");
    assert.ok(errorCodes(harness.outbound).includes("responses_continuation_limit"));
  });

  it("fails one quiet-barrier timeout visibly and still closes GPT-Live", async () => {
    const harness = controllerHarness({
      routeId: "openai-live-delegated",
      transcriptQuiescence: () => new Promise(() => {}),
    });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.generalMeetingCompanion,
        fixtureId: "gpt-live-quiescence-timeout",
        decisionAnchor: { endMs: 800 },
        allowedCalls: GENERAL_CALLS,
        applicationContext: GENERAL_APPLICATION_CONTEXT,
      }),
    );
    const stopped = await harness.controller.handleMessage(message("stop", { timeoutMs: 40 }));
    assert.equal(harness.provider.transcriptQuiescenceCalls, 1);
    assert.equal(harness.provider.reconcileCalls, 0);
    assert.equal(harness.provider.stopCalls, 1);
    assert.equal(
      errorCodes(harness.outbound).filter((code) => code === "transcript_quiescence_timeout")
        .length,
      1,
    );
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.timedOut, true);
    assert.equal(complete.drain.provider.drained, true);
    assert.equal(stopped.ok, true);
  });

  it("keeps the shared general executor data-driven for a second tool shape and rejects order, near misses, and premature corrections", async () => {
    let time = 10_000;
    const expectedCalls = [
      {
        name: "create_document",
        applicationRequestId: "generic-document",
        decisionAnchorEndMs: 200,
        arguments: {
          request_id: "generic-document",
          filename: "Decision log.docx",
          title: "Sprint decision log",
          purpose: "Record the final sprint decisions.",
          sections: ["Decisions", "Open questions"],
        },
      },
      {
        name: "create_presentation",
        applicationRequestId: "generic-presentation",
        decisionAnchorEndMs: 500,
        correctionAnchorEndMs: 700,
        arguments: {
          request_id: "generic-presentation",
          filename: "Sprint readout.pptx",
          title: "Sprint readout",
          audience: "Product leadership",
          slide_outline: ["Decision", "Risks"],
        },
      },
    ];
    const executor = createGeneralMeetingCompanionExecutor({
      expectedCalls,
      aggregateDecisionAnchorEndMs: 700,
      sourceAudioStartedAtMs: 10_000,
      clock: () => time,
    });
    const outOfOrder = await executor.execute(
      {
        name: "create_presentation",
        arguments: JSON.stringify({
          filename: "Sprint readout.pptx",
          title: "Sprint readout",
          audience: "Product leadership",
          slide_outline: ["Decision", "Risks"],
        }),
      },
      { receivedAtMs: 10_800 },
    );
    assert.equal(outOfOrder.error, "unexpected_tool_order");

    time = 10_250;
    const document = await executor.execute(
      {
        name: "create_document",
        arguments: JSON.stringify({
          filename: "Decision log.docx",
          title: "Sprint decision log",
          purpose: "Record the final sprint decisions.",
          sections: ["Decisions", "Open questions"],
        }),
      },
      { receivedAtMs: time },
    );
    assert.equal(document.ok, true);

    const premature = await executor.execute(
      {
        name: "create_presentation",
        arguments: JSON.stringify({
          filename: "Sprint readout.pptx",
          title: "Sprint readout",
          audience: "Product leadership",
          slide_outline: ["Decision", "Risks"],
        }),
      },
      { receivedAtMs: 10_650 },
    );
    assert.equal(premature.error, "premature_call");

    const nearMiss = await executor.execute(
      {
        name: "create_presentation",
        arguments: JSON.stringify({
          filename: "Sprint readout.pptx",
          title: "Sprint readout",
          audience: "Engineering",
          slide_outline: ["Decision", "Risks"],
        }),
      },
      { receivedAtMs: 10_750 },
    );
    assert.equal(nearMiss.error, "arguments_mismatch");
    assert.equal(executor.snapshot().state.counters.committed, 1);
    assert.equal(executor.snapshot().attempts.length, 4);
  });

  it("runs a separate answer-blind meeting-summary task after its spoken request anchor", async () => {
    const harness = controllerHarness();
    const started = await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        taskKind: TASK_KINDS.meetingSummary,
        fixtureId: "natural-named-summary-meeting-v1",
        decisionAnchor: { endMs: 500 },
        allowedCalls: [EXPECTED_MEETING_SUMMARY],
      }),
    );
    assert.equal(started.ok, true);
    assert.deepEqual(harness.provider.options.tools, MEETING_ACTION_TOOLS);
    assert.match(harness.provider.options.instructions, /capable colleague/i);
    assert.match(harness.provider.options.instructions, /Participant names: Maya, Jon, Priya, Eli/);
    assert.doesNotMatch(harness.provider.options.instructions, /summary only|exactly once/i);
    assert.equal(
      harness.provider.options.backendInstructions,
      harness.provider.options.instructions,
      "the delegated backend must receive the actual bound companion prompt",
    );
    assert.equal(harness.controller.snapshot().taskKind, TASK_KINDS.meetingSummary);

    harness.setTime(1_499);
    const premature = await harness.provider.toolCall({
      callId: "summary-too-early",
      name: CREATE_MEETING_SUMMARY_TOOL.name,
      arguments: JSON.stringify(EXPECTED_MEETING_SUMMARY),
      receivedAt: 1_499,
    });
    assert.equal(premature.ok, false);
    assert.equal(harness.controller.snapshot().action.committedSummary, null);
    assert.equal(communications(harness.outbound).length, 0);

    harness.setTime(1_700);
    const committed = await harness.provider.toolCall({
      callId: "summary-1",
      name: CREATE_MEETING_SUMMARY_TOOL.name,
      arguments: JSON.stringify(EXPECTED_MEETING_SUMMARY),
      receivedAt: 1_700,
    });
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.result.item, EXPECTED_MEETING_SUMMARY);
    const visible = communications(harness.outbound);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].event.kind, "completion");
    assert.match(visible[0].event.text, /^Here's the recap:/);

    harness.setTime(1_710);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: visible[0].eventId,
        deliveredAtMs: 1_710,
        visible: true,
      }),
    );
    harness.setTime(1_720);
    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.taskKind, TASK_KINDS.meetingSummary);
    assert.equal(stopped.result.snapshot.counters.pendingCommunications, 0);
    assert.equal(stopped.result.snapshot.action.counters.mutationsCommitted, 1);
  });

  it("waits for a matching visible natural acknowledgement before the honest inert commit", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    assert.equal(harness.outbound.at(-1).type, "ready");
    assert.equal(harness.outbound.at(-1).inputSampleRate, 24_000);
    assert.equal(harness.outbound.at(-1).model, "gpt-realtime-2.1");
    assert.equal(harness.provider.options.apiKey, harness.credential);
    assert.deepEqual(harness.provider.options.tools, MEETING_ACTION_TOOLS);
    assert.equal(harness.provider.options.tools.length, 7);
    assert.ok(harness.provider.options.tools.some((tool) => tool.name === ACTION_TOOL.name));
    assert.match(harness.provider.options.instructions, /You are UsefulNote/i);
    assert.match(harness.provider.options.instructions, /Never require a provider name/i);
    assert.match(harness.provider.options.instructions, /clearly committed ambient assignment/i);
    assert.equal(
      harness.provider.options.backendInstructions,
      harness.provider.options.instructions,
    );
    assert.match(harness.provider.options.instructions, /Meeting date: 2026-09-13/);
    assert.deepEqual(ACTION_TOOL.parameters.required, ["title", "owner", "due_date"]);
    assert.equal(Object.hasOwn(ACTION_TOOL.parameters.properties, "request_id"), false);

    harness.setTime(1_700);
    const heardAction = {
      title: ACTION.title,
      owner: ACTION.owner,
      due_date: ACTION.due_date,
    };
    const execution = harness.provider.toolCall({
      routeId: harness.routeId,
      callId: "call-1",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(heardAction),
      receivedAt: 1_700,
    });
    await flush();
    const acknowledgement = communications(harness.outbound).find(
      (value) => value.event.kind === "acknowledgement",
    );
    assert.ok(acknowledgement);
    assert.match(acknowledgement.event.text, /Update the migration checklist/);
    assert.match(acknowledgement.event.text, /Jon/);
    assert.match(acknowledgement.event.text, /September 18, 2026/);
    assert.doesNotMatch(acknowledgement.event.text, /^(?:working|done|needs input|failed)\b/i);
    assert.deepEqual(acknowledgement.event.intent, ACTION);
    assert.equal(harness.controller.snapshot().action.items.length, 0);

    harness.setTime(1_710);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: "session-1:999",
        visible: true,
        deliveredAtMs: 1_709,
      }),
    );
    assert.equal(harness.controller.snapshot().action.items.length, 0);

    harness.setTime(1_760);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: acknowledgement.eventId,
        visible: true,
        deliveredAtMs: 1_755,
      }),
    );
    const result = await execution;
    assert.equal(result.ok, true);
    assert.equal(result.mutationApplied, true);
    assert.equal(result.committedAt, 1_760);
    assert.deepEqual(harness.controller.snapshot().action.items, [ACTION]);
    assert.equal(
      harness.controller.snapshot().action.items[0].request_id,
      ACTION.request_id,
      "the application injects its request id after provider arguments are matched",
    );
    assert.deepEqual(harness.controller.snapshot().companionBinding, {
      ...GENERAL_MEETING_COMPANION_BINDING,
      toolCatalogSha256: sha256Value(MEETING_ACTION_TOOLS),
      providerInstructionsSha256: harness.outbound.find((envelope) => envelope.type === "ready")
        .companionBinding.providerInstructionsSha256,
    });

    const completion = communications(harness.outbound).find(
      (value) => value.event.kind === "completion",
    );
    assert.ok(completion);
    assert.deepEqual(completion.event.verifiedResult, ACTION);
    assert.deepEqual(completion.event.intent, ACTION);
    assert.doesNotMatch(completion.event.text, /^(?:working|done|needs input|failed)\b/i);

    const duplicate = await harness.provider.toolCall({
      callId: "call-1",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(heardAction),
      receivedAt: 1_800,
    });
    assert.deepEqual(duplicate, result);
    assert.equal(
      communications(harness.outbound).filter((value) => value.event.kind === "acknowledgement")
        .length,
      1,
    );
  });

  it("binds the detailed companion prompt and all tools into the delegated GPT-Live backend", async () => {
    const harness = controllerHarness({ routeId: "openai-live-delegated" });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    assert.deepEqual(harness.provider.options.tools, MEETING_ACTION_TOOLS);
    assert.equal(
      harness.provider.options.instructions,
      harness.provider.options.backendInstructions,
    );
    assert.match(
      harness.provider.options.backendInstructions,
      /Choose only the supplied tool or tools/,
    );
    assert.match(harness.provider.options.backendInstructions, /Meeting date: 2026-09-13/);
    assert.match(
      harness.provider.options.backendInstructions,
      /Participant names: Maya, Jon, Priya, Eli/,
    );
    assert.doesNotMatch(harness.provider.options.backendInstructions, /migration checklist/i);
  });

  it("does not ask a redundant Finance question in the current named-resolved run", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(
      startMessage(harness.routeId, { fixtureId: "natural-named-action-meeting-v2" }),
    );
    harness.provider.providerEvent({
      type: "model.text.completed",
      text: "Who should own the Finance follow-up, and when is it due?",
    });
    assert.equal(communications(harness.outbound).length, 0);
  });

  it("keeps a non-action scenario inert even when the model proposes another valid catalog tool", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(
      startMessage(harness.routeId, { fixtureId: "activation-non-action-bundle-v1" }),
    );
    harness.setTime(1_700);
    const result = await harness.provider.toolCall({
      callId: "false-jira",
      name: "create_jira_ticket",
      arguments: JSON.stringify({
        project_key: "NOTE",
        summary: "Unrequested ticket",
        description: "This hypothetical work must stay inert.",
        issue_type: "task",
        priority: "low",
      }),
      receivedAt: 1_700,
    });
    assert.equal(result.ok, false);
    assert.equal(result.mutationApplied, false);
    assert.deepEqual(harness.controller.snapshot().action.items, []);
    assert.equal(communications(harness.outbound).length, 0);
  });

  it("accepts fresh receipts for distinct provider questions with identical visible text", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(
      startMessage(harness.routeId, { fixtureId: "activation-named-unresolved-v1" }),
    );
    const question = "Who should own the Finance follow-up, and when is it due?";
    harness.setTime(1_300);
    harness.provider.providerEvent({ type: "model.text.completed", text: question });
    harness.setTime(1_310);
    harness.provider.providerEvent({ type: "model.text.completed", text: question });
    const requested = communications(harness.outbound);
    assert.equal(requested.length, 2);
    assert.notEqual(requested[0].eventId, requested[1].eventId);
    assert.equal(harness.controller.snapshot().counters.pendingCommunications, 2);

    harness.setTime(1_320);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: requested[0].eventId,
        visible: true,
        deliveredAtMs: 1_315,
      }),
    );
    harness.setTime(1_330);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: requested[1].eventId,
        visible: true,
        deliveredAtMs: 1_325,
      }),
    );
    assert.equal(harness.controller.snapshot().counters.pendingCommunications, 0);
  });

  it("forwards contiguous direct PCM, rejects gaps, and never stores raw audio or credentials", async () => {
    const observedPcm = [];
    const harness = controllerHarness({
      onPcmChunk(pcm, detail) {
        observedPcm.push({ pcm, detail });
      },
    });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    const pcm0 = Buffer.from([1, 0, 2, 0]).toString("base64");
    const pcm1 = Buffer.from([3, 0, 4, 0]).toString("base64");
    await harness.controller.handleMessage(
      message("audio", { sequence: 0, sampleRate: 24_000, pcmBase64: pcm0 }),
    );
    await harness.controller.handleMessage(
      message("audio", { sequence: 2, sampleRate: 24_000, pcmBase64: pcm1 }),
    );
    assert.ok(errorCodes(harness.outbound).includes("audio_sequence_mismatch"));
    await harness.controller.handleMessage(
      message("audio", { sequence: 1, sampleRate: 24_000, pcmBase64: pcm1 }),
    );
    await harness.controller.handleMessage(message("finish_input"));

    assert.deepEqual(harness.provider.audio, [
      Buffer.from([1, 0, 2, 0]),
      Buffer.from([3, 0, 4, 0]),
    ]);
    assert.deepEqual(
      observedPcm.map((entry) => ({ bytes: [...entry.pcm], detail: entry.detail })),
      [
        {
          bytes: [1, 0, 2, 0],
          detail: {
            runId: "run-1",
            sessionId: "session-1",
            sequence: 0,
            sampleRate: 24_000,
          },
        },
        {
          bytes: [3, 0, 4, 0],
          detail: {
            runId: "run-1",
            sessionId: "session-1",
            sequence: 1,
            sampleRate: 24_000,
          },
        },
      ],
    );
    assert.equal(harness.provider.finishCalls, 1);
    const serialized = JSON.stringify({
      outbound: harness.outbound,
      snapshot: harness.controller.snapshot(),
    });
    assert.doesNotMatch(serialized, new RegExp(harness.credential));
    assert.doesNotMatch(serialized, new RegExp(pcm0));
    assert.equal(harness.controller.snapshot().input.audioBytes, 8);
    assert.deepEqual(harness.controller.snapshot().input.audioEnergy, {
      sampleCount: 4,
      nonZeroSampleCount: 4,
      nonSilentSampleCount: 0,
      rms: 0.000084,
      peak: 0.000122,
    });
    assert.deepEqual(
      harness.outbound.find((entry) => entry.event?.type === "input_finished")?.event?.audioEnergy,
      harness.controller.snapshot().input.audioEnergy,
    );
    assert.equal(
      harness.controller.snapshot().input.pcmSha256,
      createHash("sha256")
        .update(Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]))
        .digest("hex"),
    );
    assert.equal(
      harness.controller.snapshot().events.some((entry) => entry.event?.type === "audio_receipt"),
      false,
    );
  });

  it("connects the provider before speech and binds the decision clock to first audible PCM", async () => {
    const harness = controllerHarness();
    const start = startMessage(harness.routeId);
    delete start.sourceAudioStartedAtMs;
    await harness.controller.handleMessage(start);
    assert.equal(harness.controller.snapshot().sourceAudioStartedAtMs, null);
    assert.equal(harness.controller.snapshot().decisionReadyAtMs, null);
    assert.equal(harness.controller.snapshot().action, null);

    harness.setTime(1_350);
    await harness.controller.handleMessage(
      message("source_started", { sourceAudioStartedAtMs: 1_345 }),
    );
    const snapshot = harness.controller.snapshot();
    assert.equal(snapshot.sourceAudioStartedAtMs, 1_345);
    assert.equal(snapshot.decisionReadyAtMs, 1_845);
    assert.equal(snapshot.action.decisionReadyAtMs, 1_845);
    assert.ok(
      harness.outbound.some(
        (envelope) =>
          envelope.type === "event" &&
          envelope.event?.type === "source_audio_started" &&
          envelope.event.atMs === 1_345,
      ),
    );
  });

  it("accepts ordered final text for cascades and turns a provider question into natural chat", async () => {
    const harness = controllerHarness({ routeId: "assemblyai-cascade" });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, { fixtureId: "activation-named-unresolved-v1" }),
    );
    assert.equal(harness.outbound.at(-1).inputSampleRate, 16_000);
    assert.match(harness.provider.options.instructions, /Choose only the supplied tool or tools/);
    await harness.controller.handleMessage(
      message("audio", {
        sequence: 0,
        sampleRate: 16_000,
        pcmBase64: Buffer.alloc(64, 1).toString("base64"),
      }),
    );
    assert.deepEqual(harness.perception.audio, [Buffer.alloc(64, 1)]);
    assert.equal(harness.provider.audio.length, 0);
    assert.equal(harness.perception.options.apiKey, harness.credentials.primary);
    assert.equal(harness.provider.options.apiKey, harness.credentials.reasoner);
    await harness.controller.handleMessage(message("finish_input"));
    await harness.controller.handleMessage(
      message("final_transcript", {
        sequence: 0,
        text: "Who owns the finance follow-up, and when is it due?",
        startMs: 0,
        endMs: 900,
      }),
    );
    assert.deepEqual(harness.operations.slice(0, 2), ["perception_finalize", "reasoner_submit"]);
    assert.equal(harness.provider.transcripts.length, 1);
    await harness.controller.handleMessage(
      message("final_transcript", {
        sequence: 1,
        text: "A second partial should never be reasoned over.",
        startMs: 901,
        endMs: 1_000,
      }),
    );
    assert.ok(errorCodes(harness.outbound).includes("final_transcript_already_submitted"));
    assert.equal(harness.provider.transcripts.length, 1);

    harness.provider.providerEvent({
      type: "model.text.completed",
      routeId: harness.routeId,
      at: 2_000,
      text: "Needs input: Who should own the finance follow-up, and when is it due?",
    });
    const question = communications(harness.outbound).at(-1);
    assert.equal(question.event.kind, "clarification");
    assert.equal(question.event.text, "Who should own the finance follow-up, and when is it due?");
    assert.deepEqual(question.event.requestedFields, ["owner", "due_date"]);
  });

  it("finalizes sidecar perception and reasons over exactly one cumulative transcript on Stop", async () => {
    const harness = controllerHarness({ routeId: "assemblyai-cascade" });
    harness.perception.setFinalText("The team discussed the migration but made no assignment.");
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        fixtureId: "activation-non-action-bundle-v1",
        decisionAnchor: { endMs: 1 },
      }),
    );
    await harness.controller.handleMessage(
      message("audio", {
        sequence: 0,
        sampleRate: 16_000,
        pcmBase64: Buffer.alloc(64, 1).toString("base64"),
      }),
    );
    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(stopped.ok, true);
    assert.equal(harness.perception.finalizeCalls, 1);
    assert.equal(harness.provider.transcripts.length, 1);
    assert.equal(
      harness.provider.transcripts[0].text,
      "The team discussed the migration but made no assignment.",
    );
    assert.equal(harness.provider.stopCalls, 1);
    assert.equal(stopped.result.snapshot.input.finalTranscripts, 1);
    assert.deepEqual(stopped.result.snapshot.action.items, []);
  });

  it("does not invoke the reasoner or mutate state when perception returns no final transcript", async () => {
    const harness = controllerHarness({ routeId: "assemblyai-cascade" });
    await harness.controller.handleMessage(
      startMessage(harness.routeId, {
        fixtureId: "activation-non-action-bundle-v1",
        decisionAnchor: { endMs: 1 },
      }),
    );
    await harness.controller.handleMessage(
      message("audio", {
        sequence: 0,
        sampleRate: 16_000,
        pcmBase64: Buffer.from([1, 0, 2, 0]).toString("base64"),
      }),
    );
    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(harness.perception.finalizeCalls, 1);
    assert.equal(harness.provider.transcripts.length, 0);
    assert.equal(stopped.result.snapshot.input.finalTranscripts, 0);
    assert.deepEqual(stopped.result.snapshot.action.items, []);
    const complete = harness.outbound.find((value) => value.type === "complete");
    assert.equal(complete.drain.outcome.reason, "final_transcript_unavailable");
  });

  it("releases both cascade clients on abort", async () => {
    const harness = controllerHarness({ routeId: "openai-whisper-cascade" });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    await harness.controller.handleMessage(message("abort"));
    assert.equal(harness.perception.abortCalls, 1);
    assert.equal(harness.provider.abortCalls, 1);
    assert.deepEqual(harness.controller.snapshot().action.items, []);
  });

  it("cannot resurrect a cascade when abort arrives during perception startup", async () => {
    let resolvePerception;
    let startupOptions;
    let perceptionAbortCalls = 0;
    const pendingPerception = new Promise((resolve) => {
      resolvePerception = resolve;
    });
    const harness = controllerHarness({
      routeId: "assemblyai-cascade",
      perceptionFactory: async (options) => {
        startupOptions = options;
        return pendingPerception;
      },
    });
    const starting = harness.controller.handleMessage(startMessage(harness.routeId));
    await flush();
    await harness.controller.handleMessage(message("abort"));
    resolvePerception({
      provider: "assemblyai",
      model: "universal-3-5-pro",
      sampleRate: 16_000,
      sendAudio() {},
      async finalize() {
        return { drained: true, finalText: "" };
      },
      abort() {
        perceptionAbortCalls += 1;
      },
      snapshot() {
        return { status: "aborted" };
      },
    });
    const result = await starting;
    assert.equal(result.ok, false);
    assert.equal(harness.controller.status, "aborted");
    assert.equal(startupOptions.signal.aborted, true);
    assert.ok(perceptionAbortCalls >= 1);
    assert.equal(harness.provider.options, undefined);
  });

  it("does not commit when chat acknowledgement delivery times out", async () => {
    const harness = controllerHarness({ communicationTimeoutMs: 10 });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const result = await harness.provider.toolCall({
      callId: "call-timeout",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    assert.equal(result.ok, false);
    assert.equal(result.mutationApplied, false);
    assert.equal(result.error, "communication_delivery_timeout");
    assert.deepEqual(harness.controller.snapshot().action.items, []);
  });

  it("cancels an acknowledgement wait on abort without committing", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const execution = harness.provider.toolCall({
      callId: "call-abort",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    await flush();
    harness.setTime(1_710);
    await harness.controller.handleMessage(message("abort"));
    const result = await execution;
    assert.equal(result.ok, false);
    assert.equal(result.error, "aborted");
    assert.equal(harness.provider.abortCalls, 1);
    assert.deepEqual(harness.controller.snapshot().action.items, []);
    assert.equal(harness.outbound.find((value) => value.type === "complete").reason, "aborted");
  });

  it("records premature calls without communication or mutation", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    const result = await harness.provider.toolCall({
      callId: "call-premature",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_400,
    });
    assert.equal(result.error, "premature_call");
    assert.equal(communications(harness.outbound).length, 0);
    assert.equal(harness.controller.snapshot().action.attempts[0].atMs, 1_400);
  });

  it("redacts even unexpectedly repeated secrets in provider events and snapshots", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.provider.providerEvent({
      type: "error",
      error: { message: `Bearer ${harness.credential}` },
      apiKey: harness.credential,
    });
    const serialized = JSON.stringify({
      outbound: harness.outbound,
      snapshot: harness.controller.snapshot(),
    });
    assert.doesNotMatch(serialized, new RegExp(harness.credential));
    assert.match(serialized, /\[REDACTED\]/);
  });

  it("drains a delivered completion receipt and returns bounded final evidence on Stop", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const executing = harness.provider.toolCall({
      callId: "call-stop",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    await flush();
    const acknowledgement = communications(harness.outbound).at(-1);
    harness.setTime(1_750);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: acknowledgement.eventId,
        visible: true,
        deliveredAtMs: 1_749,
      }),
    );
    await executing;
    const completion = communications(harness.outbound).at(-1);
    harness.setTime(1_800);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: completion.eventId,
        visible: true,
        deliveredAtMs: 1_799,
      }),
    );
    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(stopped.ok, true);
    assert.equal(harness.provider.stopCalls, 1);
    const complete = harness.outbound.find((value) => value.type === "complete");
    assert.equal(complete.reason, "stopped");
    assert.equal(complete.snapshot.action.counters.mutationsCommitted, 1);
    assert.equal(complete.drain.provider.drained, true);
    assert.equal(complete.drain.communications.drained, true);
    assert.equal(complete.drain.outcome.ready, true);
  });
});

const LIVE_CONTEXT = Object.freeze({
  meetingDate: "2026-11-27",
  participantNames: Object.freeze(["John"]),
  assistantAlias: "John",
});

function liveStartMessage(routeId, detail = {}) {
  return message("start", {
    routeId,
    mode: "live",
    applicationContext: LIVE_CONTEXT,
    sourceAudioStartedAtMs: 1_000,
    ...detail,
  });
}

async function deliverLatest(harness, atMs) {
  const pending = communications(harness.outbound).at(-1);
  harness.setTime(atMs);
  await harness.controller.handleMessage(
    message("communication_delivered", {
      eventId: pending.eventId,
      visible: true,
      deliveredAtMs: atMs - 1,
    }),
  );
  return pending;
}

describe("action sidecar live meetings and fixture contracts", () => {
  it("records any well-formed live action as soon as audio starts and confirms it in chat", async () => {
    const harness = controllerHarness();
    const started = await harness.controller.handleMessage(liveStartMessage(harness.routeId));
    assert.equal(started.ok, true);
    const requested = {
      title: "Book the venue for the offsite",
      owner: "Sam",
      due_date: "2026-12-03",
    };
    harness.setTime(1_001);
    const executing = harness.provider.toolCall({
      callId: "live-call-1",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(requested),
      receivedAt: 1_001,
    });
    await flush();
    const acknowledgement = await deliverLatest(harness, 1_050);
    assert.equal(acknowledgement.event.kind, "acknowledgement");
    const result = await executing;
    assert.equal(result.ok, true);
    assert.equal(result.mutationApplied, true);
    const completion = await deliverLatest(harness, 1_100);
    assert.equal(completion.event.kind, "completion");
    assert.match(completion.event.text, /Book the venue for the offsite/);

    const [item] = harness.controller.snapshot().action.items;
    assert.deepEqual({ ...item, request_id: undefined }, { ...requested, request_id: undefined });
    assert.match(item.request_id, /^live-[a-f0-9]{16}$/);

    // The same request heard again maps to the same item and is not added twice.
    const repeated = await harness.provider.toolCall({
      callId: "live-call-2",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(requested),
      receivedAt: 1_200,
    });
    assert.equal(repeated.ok, false);
    assert.equal(harness.controller.snapshot().action.items.length, 1);

    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.mode, "live");
    assert.equal(stopped.result.snapshot.fixtureId, null);
    const complete = harness.outbound.find((value) => value.type === "complete");
    assert.equal(complete.drain.outcome.ready, true);
  });

  it("commits any schema-valid live summary and narrates what it contains", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(
      liveStartMessage(harness.routeId, { taskKind: TASK_KINDS.meetingSummary }),
    );
    harness.setTime(1_001);
    const result = await harness.provider.toolCall({
      callId: "live-summary-1",
      name: CREATE_MEETING_SUMMARY_TOOL.name,
      arguments: JSON.stringify({
        overview: { topic: "Q1 hiring plan" },
        decisions: [{ topic: "Hire two engineers", outcome: "action_finalized" }],
        actions: [{ title: "Post the job ads", owner: "Ana", due_date: "2026-12-05" }],
        unresolved_items: [{ topic: "Recruiter budget", missing_fields: ["owner"] }],
        non_actions: [],
      }),
      receivedAt: 1_001,
    });
    assert.equal(result.ok, true);
    const completion = communications(harness.outbound).at(-1);
    assert.equal(completion.event.kind, "completion");
    assert.equal(
      completion.event.text,
      "Here's the recap: The team discussed Q1 hiring plan. Ana will post the job ads by Saturday, December 5, 2026. Still open: Recruiter budget.",
    );
  });

  it("offers a live session only the tool its task accepts", async () => {
    const actions = controllerHarness();
    assert.equal(
      (await actions.controller.handleMessage(liveStartMessage(actions.routeId))).ok,
      true,
    );
    assert.deepEqual(
      actions.provider.options.tools.map((tool) => tool.name),
      [ACTION_TOOL.name],
    );

    const summary = controllerHarness();
    await summary.controller.handleMessage(
      liveStartMessage(summary.routeId, { taskKind: TASK_KINDS.meetingSummary }),
    );
    assert.deepEqual(summary.provider.options.tools, [CREATE_MEETING_SUMMARY_TOOL]);
  });

  it("rejects a live start that carries a fixture contract or names the meeting companion", async () => {
    for (const detail of [
      { fixtureId: "action-meeting-v1" },
      { decisionAnchor: { endMs: 500 } },
      { allowedCalls: [ACTION] },
      { taskKind: TASK_KINDS.generalMeetingCompanion },
      { mode: "replay" },
      { mode: null },
    ]) {
      const harness = controllerHarness();
      const started = await harness.controller.handleMessage(
        liveStartMessage(harness.routeId, detail),
      );
      assert.equal(started.ok, false, JSON.stringify(detail));
    }
  });

  it("still refuses a premature or non-matching call in a fixture session", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    const premature = await harness.provider.toolCall({
      callId: "fixture-early",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_400,
    });
    assert.equal(premature.error, "premature_call");
    harness.setTime(1_700);
    const mismatched = await harness.provider.toolCall({
      callId: "fixture-other",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify({ ...ACTION, title: "Book the venue for the offsite" }),
      receivedAt: 1_700,
    });
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.mutationApplied, false);
    assert.equal(communications(harness.outbound).length, 0);
    assert.deepEqual(harness.controller.snapshot().action.items, []);
    assert.equal(harness.controller.snapshot().mode, "fixture");
  });
});

describe("helper transcript cascade", () => {
  it("reuses production adapters and upserts finalized revisions by provider event key", async () => {
    let callbacks;
    const fakeClient = {
      sendAudio: () => {},
      close: async () => ({ timedOut: false, closeObserved: true }),
      abort: () => {},
    };
    await import("../extension/src/stt/state.js");
    const perception = await createCascadePerception({
      routeId: "assemblyai-cascade",
      apiKey: "primary-only-secret",
      sampleRate: 16_000,
      sessionId: "revision-test",
      adapterLoader: async () => ({
        adapter: {
          createClient: async (options) => {
            callbacks = options;
            return fakeClient;
          },
        },
        state: globalThis.UsefulNoteSttState,
      }),
    });
    callbacks.onTranscript({
      provider: "assemblyai",
      text: "Jon owns the first draft",
      isFinal: true,
      providerEventKey: "turn:7",
      providerTurnId: 7,
    });
    callbacks.onTranscript({
      provider: "assemblyai",
      text: "Jon owns the corrected migration checklist",
      isFinal: true,
      providerEventKey: "turn:7",
      providerTurnId: 7,
    });
    const finalized = await perception.finalize({ timeoutMs: 10 });
    assert.equal(finalized.finalText, "Jon owns the corrected migration checklist");
    assert.equal(finalized.finalSegments, 1);
    assert.equal(finalized.transcriptEvents, 2);
  });

  it("dynamically resolves both exact production STT adapters without opening a provider", async () => {
    const openai = await loadProductionCascadeAdapter("openai-whisper-cascade");
    const assemblyai = await loadProductionCascadeAdapter("assemblyai-cascade");
    assert.equal(openai.adapter, globalThis.UsefulNoteOpenAI);
    assert.equal(openai.adapter.NAME, "openai");
    assert.equal(assemblyai.adapter, globalThis.UsefulNoteAssemblyAI);
    assert.equal(assemblyai.adapter.NAME, "assemblyai");
  });
});

describe("helper command-line tool-call diagnostics", () => {
  function diagnosticEvent(eventId, event, detail = {}) {
    return {
      version: 1,
      type: "event",
      runId: detail.runId || "diagnostic-run",
      sessionId: detail.sessionId || "diagnostic-session",
      eventId,
      atMs: detail.atMs || Number(eventId.split(":").at(-1)),
      event,
    };
  }

  function diagnosticComplete(toolCalls, detail = {}) {
    return {
      version: 1,
      type: "complete",
      runId: detail.runId || "diagnostic-run",
      sessionId: detail.sessionId || "diagnostic-session",
      eventId: detail.eventId || "diagnostic-session:complete",
      atMs: detail.atMs || 99,
      snapshot: {
        routeId: detail.routeId || "openai-realtime-direct",
        taskKind: TASK_KINDS.generalMeetingCompanion,
        counters: { toolCalls },
        events: [],
        action: detail.action || null,
      },
    };
  }

  function diagnosticTranscriptEvent(index, text, detail = {}) {
    return diagnosticEvent(
      detail.eventId || `diagnostic-session:transcript-${index}`,
      {
        type: "provider",
        data: {
          type: "input.transcript",
          routeId: "openai-live-delegated",
          text,
          isFinal: detail.isFinal === true,
          startMs: detail.startMs ?? index * 10,
          endMs: detail.endMs ?? index * 10 + 9,
          correlation: {
            providerEventId: detail.providerEventId || `provider-transcript-${index}`,
          },
          ...(detail.providerData || {}),
        },
      },
      detail,
    );
  }

  it("retains every GPT-Live transcript fragment after the 192-event snapshot ring evicts the prefix", () => {
    const ledger = createSyntheticInputTranscriptLedger();
    const fragments = Array.from({ length: 205 }, (_, index) => `turn-${index + 1} `);
    const envelopes = fragments.map((fragment, index) =>
      diagnosticTranscriptEvent(index + 1, fragment),
    );
    for (const envelope of envelopes) {
      const observed = ledger.observe(envelope);
      assert.equal(observed.appended, true);
    }
    const complete = diagnosticComplete(0, { routeId: "openai-live-delegated" });
    complete.snapshot.events = envelopes.slice(-192);
    const retained = ledger.completeSession(complete);
    const diagnostic = completionDiagnostic(complete, {
      includeSyntheticArguments: true,
      syntheticInputTranscriptLedger: retained,
    });

    assert.equal(retained.maxEvents, MAX_SYNTHETIC_INPUT_TRANSCRIPT_EVENTS);
    assert.equal(retained.maxCharacters, MAX_SYNTHETIC_INPUT_TRANSCRIPT_CHARACTERS);
    assert.equal(retained.totalEvents, 205);
    assert.equal(retained.retainedEvents, 205);
    assert.equal(retained.retentionComplete, true);
    assert.equal(retained.error, null);
    assert.equal(diagnostic.syntheticInputTranscript, fragments.join(""));
    assert.equal(diagnostic.syntheticInputTranscripts.length, 205);
    assert.equal(diagnostic.syntheticInputTranscripts[0].text, "turn-1 ");
    assert.equal(diagnostic.syntheticInputTranscripts.at(-1).text, "turn-205 ");
    assert.equal(diagnostic.inputTranscriptLedger, retained);
    assert.equal(ledger.activeSessions, 0);
  });

  it("deduplicates one exact provider identity and fails visibly when that identity changes payload", () => {
    const ledger = createSyntheticInputTranscriptLedger();
    const first = diagnosticTranscriptEvent(1, "Hey John, ", {
      providerEventId: "provider-repeated",
    });
    assert.equal(ledger.observe(first).appended, true);
    assert.equal(ledger.observe(first).duplicate, true);
    const conflict = ledger.observe(
      diagnosticTranscriptEvent(2, "please create the workbook.", {
        providerEventId: "provider-repeated",
      }),
    );
    assert.equal(conflict.newFailure, true);
    assert.equal(conflict.failure.code, "transcript_event_identity_conflict");

    const complete = diagnosticComplete(0, { routeId: "openai-live-delegated" });
    const retained = ledger.completeSession(complete);
    assert.equal(retained.totalEvents, 3);
    assert.equal(retained.retainedEvents, 1);
    assert.equal(retained.duplicateEvents, 1);
    assert.equal(retained.omittedEvents, 1);
    assert.equal(retained.retentionComplete, false);
    assert.equal(retained.error.code, "transcript_event_identity_conflict");
    assert.equal(retained.concatenatedText, "Hey John, ");
  });

  it("fails without truncating when transcript event or character bounds are exceeded", () => {
    const eventBound = createSyntheticInputTranscriptLedger({ maxEvents: 2, maxCharacters: 20 });
    assert.equal(eventBound.observe(diagnosticTranscriptEvent(1, "one ")).appended, true);
    assert.equal(eventBound.observe(diagnosticTranscriptEvent(2, "two ")).appended, true);
    const eventOverflow = eventBound.observe(diagnosticTranscriptEvent(3, "three "));
    assert.equal(eventOverflow.newFailure, true);
    assert.equal(eventOverflow.failure.code, "transcript_event_limit_exceeded");
    const eventResult = eventBound.completeSession(
      diagnosticComplete(0, { routeId: "openai-live-delegated" }),
    );
    assert.equal(eventResult.concatenatedText, "one two ");
    assert.equal(eventResult.retentionComplete, false);

    const characterBound = createSyntheticInputTranscriptLedger({
      maxEvents: 4,
      maxCharacters: 5,
    });
    assert.equal(characterBound.observe(diagnosticTranscriptEvent(1, "12345")).appended, true);
    const characterOverflow = characterBound.observe(diagnosticTranscriptEvent(2, "6"));
    assert.equal(characterOverflow.newFailure, true);
    assert.equal(characterOverflow.failure.code, "transcript_too_large");
    const characterResult = characterBound.completeSession(
      diagnosticComplete(0, { routeId: "openai-live-delegated" }),
    );
    assert.equal(characterResult.concatenatedText, "12345");
    assert.equal(characterResult.characterCount, 5);
    assert.equal(characterResult.retentionComplete, false);
  });

  it("clears transcript state per session and retains no unrelated provider fields", () => {
    const ledger = createSyntheticInputTranscriptLedger();
    const secretMarker = "credential-must-not-enter-transcript-ledger";
    ledger.resetSession({
      type: "ready",
      runId: "diagnostic-run",
      sessionId: "diagnostic-session",
      routeId: "openai-live-delegated",
    });
    ledger.observe(
      diagnosticTranscriptEvent(1, "ordinary meeting text", {
        providerData: {
          authorization: secretMarker,
          apiKey: secretMarker,
          headers: { authorization: secretMarker },
        },
      }),
    );
    const complete = diagnosticComplete(0, { routeId: "openai-live-delegated" });
    const retained = ledger.completeSession(complete);
    assert.doesNotMatch(JSON.stringify(retained), new RegExp(secretMarker));
    assert.equal(retained.concatenatedText, "ordinary meeting text");
    assert.equal(ledger.activeSessions, 0);

    const cleared = ledger.completeSession(complete);
    assert.equal(cleared.retentionComplete, false);
    assert.equal(cleared.error.code, "transcript_session_missing");
    assert.deepEqual(cleared.fragments, []);
  });

  it("retains and pairs every sanitized call, execution, and result envelope by call identity", () => {
    const ledger = createSyntheticToolCallLedger();
    const providerArguments = {
      project_key: "USE",
      summary: "Stage the retry metrics",
      authorization: "[REDACTED]",
    };
    const canonicalArguments = {
      request_id: "jira-stage-retries",
      project_key: "USE",
      summary: "Stage the retry metrics",
    };
    ledger.observe(
      diagnosticEvent("diagnostic-session:1", {
        type: "tool_call_received",
        name: "create_jira_ticket",
        relatedCallId: "provider-call-1",
        rawProviderArguments: providerArguments,
        arguments: canonicalArguments,
        applicationInjections: { request_id: "jira-stage-retries" },
      }),
    );
    ledger.observe(
      diagnosticEvent("diagnostic-session:2", {
        type: "tool_execution",
        name: "create_jira_ticket",
        correlation: { callId: "provider-call-1" },
        resultCode: "tool_committed",
        committedAtMs: 12,
        mutationApplied: true,
      }),
    );
    ledger.observe(
      diagnosticEvent("diagnostic-session:3", {
        type: "provider",
        data: {
          type: "tool.result.sent",
          name: "create_jira_ticket",
          correlation: { callId: "provider-call-1" },
          execution: {
            ok: true,
            committedAt: 12,
            mutationApplied: true,
            result: { code: "tool_committed", ticket_ref: "inert:jira/USE/jira-stage-retries" },
          },
        },
      }),
    );

    assert.equal(ledger.activeSessions, 1);
    const result = ledger.completeSession(diagnosticComplete(1));
    assert.equal(ledger.activeSessions, 0);
    assert.equal(result.maxEntries, MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES);
    assert.equal(result.totalEnvelopes, 3);
    assert.equal(result.retainedEnvelopes, 3);
    assert.equal(result.omittedEnvelopes, 0);
    assert.equal(result.pairedCalls, 1);
    assert.equal(result.fullyObservedCalls, 1);
    assert.equal(result.unpairedEnvelopes, 0);
    assert.equal(result.unresolvedCallGroups, 0);
    assert.equal(result.pairingComplete, true);
    assert.equal(result.expectedToolCalls, 1);
    assert.equal(result.cardinalityMismatch, false);
    assert.equal(result.retentionComplete, true);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].callIdentity, "provider-call-1");
    assert.deepEqual(result.calls[0].identitySources, ["relatedCallId", "correlation.callId"]);
    assert.deepEqual(
      result.calls[0].observations.map((observation) => observation.phase),
      ["tool_call_received", "tool_execution", "tool.result.sent"],
    );
    assert.deepEqual(result.calls[0].observations[0].providerArguments, providerArguments);
    assert.deepEqual(result.calls[0].observations[0].canonicalArguments, canonicalArguments);
    assert.equal(result.calls[0].observations[1].resultCode, "tool_committed");
    assert.equal(result.calls[0].observations[1].mutationApplied, true);
    assert.equal(result.calls[0].observations[2].resultSent, true);
    assert.equal(
      result.calls[0].observations[2].result.ticket_ref,
      "inert:jira/USE/jira-stage-retries",
    );
    const diagnostic = completionDiagnostic(diagnosticComplete(1), {
      includeSyntheticArguments: true,
      syntheticToolCallLedger: result,
    });
    assert.equal(diagnostic.toolCallLedger, result);

    const cleared = ledger.completeSession(diagnosticComplete(1));
    assert.equal(cleared.totalEnvelopes, 0);
    assert.equal(cleared.pairedCalls, 0);
    assert.equal(cleared.cardinalityMismatch, true);
  });

  it("bounds the ledger at 64 observations and reports omissions and cardinality mismatch", () => {
    const ledger = createSyntheticToolCallLedger();
    for (let index = 0; index <= MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES; index += 1) {
      ledger.observe(
        diagnosticEvent(`diagnostic-session:${index + 1}`, {
          type: "tool_execution",
          name: "upsert_action_item",
          relatedCallId: `provider-call-${index + 1}`,
          resultCode: "tool_committed",
          mutationApplied: true,
        }),
      );
    }
    const result = ledger.completeSession(
      diagnosticComplete(MAX_SYNTHETIC_TOOL_LEDGER_ENTRIES + 1),
    );
    assert.equal(result.totalEnvelopes, 65);
    assert.equal(result.retainedEnvelopes, 64);
    assert.equal(result.omittedEnvelopes, 1);
    assert.equal(result.calls.length, 64);
    assert.equal(result.pairedCalls, 64);
    assert.equal(result.cardinalityMismatch, true);
    assert.equal(result.retentionComplete, false);
  });

  it("expires an abandoned diagnostic session when transport cannot emit completion", () => {
    let expire;
    let scheduledMs = null;
    let unrefCalled = false;
    const ledger = createSyntheticToolCallLedger({
      setTimeoutFn(callback, timeoutMs) {
        expire = callback;
        scheduledMs = timeoutMs;
        return {
          unref() {
            unrefCalled = true;
          },
        };
      },
      clearTimeoutFn() {},
    });
    ledger.observe(
      diagnosticEvent("diagnostic-session:abandoned", {
        type: "tool_execution",
        name: "upsert_action_item",
        relatedCallId: "provider-call-abandoned",
        resultCode: "aborted",
        mutationApplied: false,
      }),
    );
    assert.equal(ledger.activeSessions, 1);
    assert.equal(scheduledMs, SYNTHETIC_TOOL_LEDGER_SESSION_TTL_MS);
    assert.equal(unrefCalled, true);
    expire();
    assert.equal(ledger.activeSessions, 0);
    const expired = ledger.completeSession(diagnosticComplete(1));
    assert.equal(expired.totalEnvelopes, 0);
    assert.equal(expired.cardinalityMismatch, true);
  });

  it("surfaces unpaired event-id fallbacks and keeps ordinary completion logs argument-free", () => {
    const ledger = createSyntheticToolCallLedger();
    ledger.observe(
      diagnosticEvent("diagnostic-session:fallback", {
        type: "tool_execution",
        name: "create_spreadsheet_workbook",
        resultCode: "tool_committed",
        mutationApplied: true,
      }),
    );
    const fallback = ledger.completeSession(diagnosticComplete(1));
    assert.equal(fallback.calls[0].callIdentity, "diagnostic-session:fallback");
    assert.deepEqual(fallback.calls[0].identitySources, ["eventId"]);
    assert.equal(fallback.pairedCalls, 0);
    assert.equal(fallback.cardinalityMismatch, true);
    assert.equal(fallback.unpairedEnvelopes, 1);
    assert.equal(fallback.unresolvedCallGroups, 1);
    assert.equal(fallback.pairingComplete, false);
    assert.equal(fallback.retentionComplete, false);

    const mixedLedger = createSyntheticToolCallLedger();
    mixedLedger.observe(
      diagnosticEvent("diagnostic-session:mixed-execution", {
        type: "tool_execution",
        name: "create_spreadsheet_workbook",
        resultCode: "arguments_mismatch",
        mutationApplied: false,
      }),
    );
    mixedLedger.observe(
      diagnosticEvent("diagnostic-session:mixed-result", {
        type: "provider",
        data: {
          type: "tool.result.sent",
          name: "create_spreadsheet_workbook",
          correlation: { callId: "provider-workbook-1" },
          execution: {
            ok: false,
            mutationApplied: false,
            error: "arguments_mismatch",
          },
        },
      }),
    );
    const mixed = mixedLedger.completeSession(diagnosticComplete(1));
    assert.equal(mixed.pairedCalls, 1);
    assert.equal(mixed.expectedToolCalls, 1);
    assert.equal(mixed.cardinalityMismatch, false);
    assert.equal(mixed.unpairedEnvelopes, 1);
    assert.equal(mixed.unresolvedCallGroups, 1);
    assert.equal(mixed.fullyObservedCalls, 0);
    assert.equal(mixed.pairingComplete, false);
    assert.equal(mixed.retentionComplete, false);

    const secretMarker = "raw-provider-arguments-must-not-appear";
    const complete = diagnosticComplete(1, {
      action: {
        attempts: [
          {
            name: "create_spreadsheet_workbook",
            applicationRequestId: "workbook-1",
            code: "committed",
            committed: true,
            providerArguments: { purpose: secretMarker },
            canonicalArguments: { purpose: secretMarker },
            issues: [secretMarker],
          },
        ],
        state: { counters: { committed: 1, rejected: 0 } },
      },
    });
    complete.snapshot.events.push(
      diagnosticEvent("diagnostic-session:execution", {
        type: "tool_execution",
        name: "create_spreadsheet_workbook",
        relatedCallId: "provider-workbook-1",
        resultCode: "tool_committed",
        mutationApplied: true,
        arguments: { purpose: secretMarker },
      }),
    );
    complete.drain = {
      outcome: { ready: true, timedOut: false },
      perception: {
        drained: true,
        finalText: secretMarker,
        providerTranscript: secretMarker,
      },
      provider: { drained: true, closeObserved: true, privateDetail: secretMarker },
      communications: { drained: true },
    };
    const ordinary = completionDiagnostic(complete, { includeSyntheticArguments: false });
    assert.doesNotMatch(JSON.stringify(ordinary), new RegExp(secretMarker));
    assert.equal("toolCallLedger" in ordinary, false);
    assert.equal("inputTranscriptLedger" in ordinary, false);
    assert.equal("syntheticInputTranscript" in ordinary, false);
    assert.equal("syntheticInputTranscripts" in ordinary, false);
    assert.deepEqual(ordinary.toolExecutions, [
      {
        callId: "provider-workbook-1",
        name: "create_spreadsheet_workbook",
        resultCode: "tool_committed",
        committed: true,
        mutationApplied: true,
      },
    ]);
    assert.deepEqual(ordinary.state.attempts, [
      {
        callId: "workbook-1",
        name: "create_spreadsheet_workbook",
        resultCode: "committed",
        committed: true,
        mutationApplied: true,
        mutated: true,
      },
    ]);
    assert.deepEqual(ordinary.state.counters, { committed: 1, rejected: 0 });
    assert.deepEqual(ordinary.drain, {
      outcome: { ready: true, timedOut: false },
      perception: { drained: true },
      provider: { drained: true, closeObserved: true },
      communications: { drained: true },
    });
  });
});

describe("helper server boundary", () => {
  it("fixes the loopback endpoint and rejects non-loopback binding before listening", async () => {
    assert.equal(DEFAULT_PORT, 43_127);
    assert.equal(DEFAULT_PATH, "/v1/action");
    await assert.rejects(
      () => createActionSidecarServer({ host: "0.0.0.0", port: 0 }),
      /only to loopback/,
    );
  });

  it("keeps controls ordered while delivery receipts can unblock provider work", () => {
    assert.equal(isOutOfBandMessageType("communication_delivered"), true);
    assert.equal(isOutOfBandMessageType("abort"), true);
    assert.equal(isOutOfBandMessageType("snapshot"), true);
    assert.equal(isOutOfBandMessageType("final_transcript"), false);
    assert.equal(isOutOfBandMessageType("stop"), false);
    assert.equal(isOutOfBandMessageType("audio"), false);
  });

  it("removes robotic state prefixes from provider wording", () => {
    assert.equal(naturalizeProviderText("Done: I created the ticket."), "I created the ticket.");
    assert.equal(
      naturalizeProviderText("needs_input - Which project should I use?"),
      "Which project should I use?",
    );
  });
});
