import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  createSessionController,
  listMeetingRecords,
  TASK_KINDS,
} from "../tools/action-eval/sidecar/index.mjs";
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

/**
 * One spoken spending line, expressed the way the model uses the general Excel
 * tools: a row of cells keyed by the Component column. `finalize` is the flag a
 * model must never be able to use; the application forces it to false.
 */
function workbookArguments(component, amount, finalize = false) {
  const costBasis =
    component === "Base platform"
      ? "Monthly fixed"
      : component === "Implementation"
        ? "One-time"
        : "Per active user";
  return {
    filename: "spending-model.xlsx",
    sheet: "Spending model",
    key_column: "Component",
    rows: [
      {
        cells: [
          { column: "Component", value: component },
          { column: "Cost basis", value: costBasis },
          { column: "Amount", value: String(amount) },
          { column: "Currency", value: "USD" },
          {
            column: "Notes",
            value:
              component === "Usage services" && amount === 18.5
                ? "Corrected from 20.00."
                : "Final.",
          },
        ],
      },
    ],
    finalize,
  };
}

function createHarness({
  workbook = fakeWorkbook(),
  search = async () => "",
  clientExtras = null,
  routeId = "openai-realtime-direct",
  meetingRecordRoot = null,
} = {}) {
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
    meetingRecords: Boolean(meetingRecordRoot),
    meetingRecordRoot: meetingRecordRoot || undefined,
    send(envelope) {
      outbound.push(envelope);
      return true;
    },
    now: () => currentTime,
    credentialLoader: async () => ({ primary: "test-secret" }),
    capabilitySessionFactory(options) {
      const session = createSafeLocalSession({
        ...options,
        spreadsheet: workbook,
        projectSearch: { search },
      });
      capabilitySession = Object.freeze({
        ...session,
        invokeProviderTool(request) {
          operations.push(
            request.name === "write_rows"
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
        ...(clientExtras ? clientExtras(options) : {}),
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

  async function start(overrides = {}) {
    return controller.handleMessage(
      envelope("start", {
        routeId,
        taskKind: TASK_KINDS.safeLocalTools,
        fixtureId: "spending-model-safe-tools-v1",
        decisionAnchor: { endMs: 500 },
        applicationContext,
        sourceAudioStartedAtMs: 1_000,
        ...overrides,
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
    setTime(value) {
      currentTime = value;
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
      ["search_project_files", "create_workbook", "write_rows", "read_range", "list_workbooks"],
    );
    const workbookTool = harness.providerOptions.tools.find((tool) => tool.name === "write_rows");
    assert.equal(Object.hasOwn(workbookTool.parameters.properties, "finalize"), false);
    assert.equal(workbookTool.parameters.required.includes("finalize"), false);
    assert.doesNotMatch(harness.providerOptions.instructions, /only in-memory evaluation receipts/);
    assert.match(harness.providerOptions.instructions, /verified receipt/i);
    assert.match(harness.providerOptions.instructions, /How this sounds/);
    assert.doesNotMatch(harness.providerOptions.instructions, /write_rows once/);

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

  it("writes one durable meeting record with captions, provider transcript, actions, and chat lines (UN-283)", async () => {
    const meetingRecordRoot = mkdtempSync(join(tmpdir(), "un283-sidecar-"));
    const harness = createHarness({
      meetingRecordRoot,
      search: async () => [rgEvent("notes/item-276.json", 2)].join("\n"),
    });
    const started = await harness.start({ meetingCode: "abc-defg-hij" });
    assert.equal(started.ok, true);
    const noMeeting = await harness.controller.handleMessage(
      harness.envelope("captions", {
        lines: [{ atMs: 1_500, speaker: "Maya", text: "John, start a tracker." }],
      }),
    );
    assert.equal(noMeeting.ok, true);
    assert.equal(noMeeting.result.accepted, 1);
    const rejected = await harness.controller.handleMessage(
      harness.envelope("captions", { lines: "nope" }),
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "captions_lines_required");

    harness.providerEvent({
      type: "input.transcript",
      text: "Base platform is",
      isFinal: false,
      startMs: 3_000,
    });
    harness.providerEvent({
      type: "input.transcript",
      text: " one twenty a month.",
      isFinal: false,
      startMs: 3_400,
    });
    harness.providerEvent({ type: "model.output_transcript", text: "On it.", isFinal: true });

    const search = await harness.toolCall("search-1", "search_project_files", {
      query: "UN-276",
      scope: "current_project",
      max_results: 1,
    });
    assert.equal(search.ok, true);

    const stopping = harness.controller.handleMessage(harness.envelope("stop"));
    await flush();
    const completion = communications(harness.outbound, "completion")[0];
    assert.ok(completion);
    await harness.deliver(completion);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.snapshot.meetingCode, "abc-defg-hij");
    assert.equal(stopped.result.snapshot.meetingRecord.captionCount, 1);

    const records = listMeetingRecords({ root: meetingRecordRoot, projectRoot });
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.status, "complete");
    assert.equal(record.meeting.code, "abc-defg-hij");
    assert.equal(record.teammate.taskKind, TASK_KINDS.safeLocalTools);
    assert.deepEqual(record.transcript.captions, [
      { atMs: 1_500, speaker: "Maya", text: "John, start a tracker." },
    ]);
    assert.equal(record.transcript.provider.length, 1);
    assert.equal(record.transcript.provider[0].text, "Base platform is one twenty a month.");
    // The harness clock places the heard line within a few seconds of the
    // caption, and captions win there (they carry the speaker), so the merged
    // transcript shows the caption only; the provider text stays in `provider`.
    assert.deepEqual(
      record.transcript.merged.map((line) => line.source),
      ["captions"],
    );
    assert.deepEqual(
      record.transcript.teammateSpeech.map((line) => line.text),
      ["On it."],
    );
    assert.equal(record.actions.length, 1);
    assert.equal(record.actions[0].name, "search_project_files");
    assert.deepEqual(record.actions[0].arguments, {
      query: "UN-276",
      scope: "current_project",
      max_results: 1,
    });
    assert.equal(
      record.communications.some(
        (entry) => entry.kind === "completion" && entry.status === "delivered",
      ),
      true,
    );
    assert.equal(record.refusals.length, 0);
    assert.equal(record.recorder.failures.length, 0);
    const events = readFileSync(
      join(meetingRecordRoot, record.directoryName, "events.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(
      events.some((entry) => entry.kind === "captions"),
      true,
    );
    assert.equal(
      events.some((entry) => entry.kind === "inbound" && entry.type === "stop"),
      true,
    );
    assert.equal(
      events.some((entry) => entry.kind === "envelope" && entry.envelope.type === "complete"),
      true,
    );
  });

  it("relays a provider search receipt with every match intact", async () => {
    const harness = createHarness();
    await harness.start();
    const matches = Array.from({ length: 17 }, (_, index) => ({
      path: `docs/assumptions-${index}.md`,
      lineNumber: index + 1,
    }));
    harness.providerEvent({
      type: "tool.result.sent",
      routeId: "openai-live-delegated",
      name: "search_project_files",
      execution: {
        ok: true,
        mutationApplied: false,
        committedAt: null,
        receivedAt: 1_000,
        result: {
          code: "capability_verified",
          capabilityId: "project.search",
          applicationInvocationId: "un276:0123456789ab:0001",
          value: { query: "spending model assumptions", matches },
          verification: { ok: true, resultCount: 17, digest: `sha256:${"a".repeat(64)}` },
        },
      },
      correlation: { callId: "call_search_1", delegationId: "item_1", responseId: "resp_1" },
    });
    await flush();
    const relayed = harness.outbound.find(
      (envelope) =>
        envelope.type === "event" &&
        envelope.event?.type === "provider" &&
        envelope.event.data?.type === "tool.result.sent",
    );
    assert.ok(relayed, "search receipt relayed");
    assert.deepEqual(relayed.event.data.execution.result.value.matches, matches);
    assert.equal(relayed.event.data.execution.result.verification.resultCount, 17);
    assert.equal(relayed.event.data.truncated, undefined);
  });

  it("forwards John's spoken replies to chat as remarks and questions as clarifications", async () => {
    const harness = createHarness();
    await harness.start();

    // The live front end streams the spoken reply as transcript deltas; a quiet
    // gap closes the remark.
    for (const piece of ["On it. ", "Adding base platform ", "at 120,000 a month, flat."]) {
      harness.providerEvent({ type: "model.output_transcript", text: piece, isFinal: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_700));
    const remarks = communications(harness.outbound, "remark");
    assert.equal(remarks.length, 1);
    assert.equal(remarks[0].event.text, "On it. Adding base platform at 120,000 a month, flat.");
    assert.equal(remarks[0].event.intent, "model_remark");
    assert.equal(remarks[0].event.requiresDeliveryReceipt, true);

    // A repeat within a minute is dropped; a question is a clarification.
    harness.providerEvent({
      type: "model.text.completed",
      text: "On it. Adding base platform at 120,000 a month, flat.",
    });
    harness.providerEvent({ type: "model.text.completed", text: "Per active user or per seat?" });
    // Spoken backchannel stays in the room and never reaches the chat.
    // Stage directions are stripped; what remains is judged as spoken words.
    harness.providerEvent({
      type: "model.text.completed",
      text: "[lip smack] Okay, getting that in.",
    });
    await flush();
    const cleaned = communications(harness.outbound, "remark");
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[1].event.text, "Okay, getting that in.");
    harness.providerEvent({ type: "model.text.completed", text: "Mm-hmm." });
    harness.providerEvent({ type: "model.text.completed", text: "Yep, okay." });
    await flush();
    assert.equal(communications(harness.outbound, "remark").length, 2);
    assert.equal(communications(harness.outbound, "remark").length, 2);
    const clarifications = communications(harness.outbound, "clarification");
    assert.equal(clarifications.length, 1);
    assert.equal(clarifications[0].event.text, "Per active user or per seat?");

    // Stop does not wait for undelivered best-effort remarks.
    const stopping = harness.controller.handleMessage(
      harness.envelope("stop", { timeoutMs: 5_000 }),
    );
    await flush();
    const complete = await stopping;
    assert.equal(complete.ok, true);
    assert.equal(complete.result.communications.drained, true);
    const snapshotRemarks = complete.result.snapshot.communications.filter(
      (entry) => entry.kind === "remark",
    );
    assert.equal(snapshotRemarks.length, 2);
    assert.ok(
      ["cancelled", "timed_out"].includes(snapshotRemarks[0].status),
      "best-effort remark is not awaited",
    );
  });

  it("ignores premature model finalization, applies the later correction, and completes only after application drain", async () => {
    const harness = createHarness();
    await harness.start();

    const first = harness.toolCall(
      "workbook-1",
      "write_rows",
      workbookArguments("Base platform", 120_000),
    );
    const duplicate = harness.toolCall(
      "workbook-1",
      "write_rows",
      workbookArguments("Base platform", 120_000),
    );
    assert.strictEqual(first, duplicate);
    await flush();
    // No fixed acknowledgement any more: John speaks for himself and the
    // application confirms after the verified save.
    assert.equal(communications(harness.outbound, "acknowledgement").length, 0);
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.result.value.revision, 1);
    await flush();
    const firstProgress = communications(harness.outbound, "progress");
    assert.equal(firstProgress.length, 1);
    assert.match(firstProgress[0].event.text, /^Saved: .*Base platform.*120,000.*now has 1 row\.$/);
    assert.equal(firstProgress[0].event.relatedCallId, "workbook-1");

    const second = harness.toolCall(
      "workbook-2",
      "write_rows",
      workbookArguments("Usage services", 20, true),
    );
    const third = harness.toolCall(
      "workbook-3",
      "write_rows",
      workbookArguments("Implementation", 45_000),
    );
    const final = harness.toolCall(
      "workbook-4",
      "write_rows",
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
    assert.equal(beforeStop.capability.session.spreadsheet.workbooks[0].finalized, false);
    assert.equal(beforeStop.capability.session.spreadsheet.workbooks[0].revision, 4);
    assert.deepEqual(
      beforeStop.capability.session.spreadsheet.workbooks[0].rows.map((row) => row[0]),
      ["Base platform", "Usage services", "Implementation"],
    );
    assert.equal(
      beforeStop.capability.session.spreadsheet.workbooks[0].rows.some(
        (row) => row[0] === "Support",
      ),
      false,
    );
    assert.equal(
      beforeStop.capability.session.spreadsheet.workbooks[0].rows.find(
        (row) => row[0] === "Usage services",
      )[2],
      18.5,
    );
    assert.equal(communications(harness.outbound, "acknowledgement").length, 0);
    const progress = communications(harness.outbound, "progress");
    assert.ok(progress.length >= 2, "one confirmation per verified save");
    assert.ok(
      progress.some((entry) => /^Updated: .*Usage services.*18\.5/.test(entry.event.text)),
      "the correction is reported as an update",
    );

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
    assert.equal(stopped.result.snapshot.capability.session.spreadsheet.pendingCount, 0);
    assert.equal(stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].revision, 5);
    assert.equal(
      stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].finalized,
      true,
    );
    assert.equal(
      stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].rows.find(
        (row) => row[0] === "Usage services",
      )[2],
      18.5,
    );
    assert.equal(stopped.result.snapshot.capability.executions.length, 5);
    assert.equal(
      stopped.result.snapshot.capability.executions.at(-1).phase,
      "application_finalization",
    );
    assert.deepEqual(harness.operations.slice(-2), [
      "provider:stop",
      "capability:write_rows:finalize=true",
    ]);
    assert.equal(
      harness.operations.filter((operation) => operation === "capability:write_rows:finalize=false")
        .length,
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
      "write_rows",
      workbookArguments("Base platform", 120_000, true),
    );
    await flush();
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
    assert.equal(stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].revision, 1);
    assert.equal(
      stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].finalized,
      false,
    );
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
      "write_rows",
      workbookArguments("Base platform", 120_000, true),
    );
    await flush();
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
      harness.outbound[terminalIndex].snapshot.capability.session.spreadsheet.pendingCount,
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
    assert.equal(harness.controller.snapshot().capability.session.spreadsheet.pendingCount, 0);
    assert.equal(communications(harness.outbound, "completion").length, 0);
  });

  // Reproduces the recorded UN-276 defect: with only the aggregate anchor the
  // sidecar rejects every early search/workbook call until the final 106 s mark.
  it("rejects early progressive calls when only the aggregate decision anchor is supplied", async () => {
    const harness = createHarness();
    await harness.start({ decisionAnchor: { endMs: 106_046.5 } });
    harness.setTime(1_000 + 25_000);
    const search = await harness.toolCall("agg-search-1", "search_project_files", {
      query: "latest spending model assumptions",
      scope: "current_project",
      max_results: 5,
    });
    assert.equal(search.ok, false);
    assert.equal(search.error, "premature_call");
    harness.setTime(1_000 + 40_000);
    const workbook = await harness.toolCall(
      "agg-workbook-1",
      "write_rows",
      workbookArguments("Base platform", 120_000),
    );
    assert.equal(workbook.ok, false);
    assert.equal(workbook.error, "premature_call");
    const snapshot = harness.controller.snapshot();
    assert.deepEqual(snapshot.capability.decisionAnchors, {
      aggregateEndMs: 106_046.5,
      progressive: [],
      admittedCallCounts: {},
    });
    assert.deepEqual(
      snapshot.capability.executions.map((entry) => entry.anchor),
      [
        {
          basis: "aggregate",
          anchorId: null,
          ordinal: null,
          anchorEndMs: 106_046.5,
          readyAtMs: 107_046.5,
        },
        {
          basis: "aggregate",
          anchorId: null,
          ordinal: null,
          anchorEndMs: 106_046.5,
          readyAtMs: 107_046.5,
        },
      ],
    );
    assert.equal(communications(harness.outbound).length, 0);
  });

  it("gates each safe-local call by its own progressive anchor instead of the final aggregate anchor", async () => {
    const searches = [];
    const harness = createHarness({
      search: async ({ query }) => {
        searches.push(query);
        return rgEvent("docs/services.md", 4);
      },
    });
    const progressive = [
      { id: "search-request", tool: "search_project_files", endMs: 21_579.875 },
      { id: "base-platform-commit", tool: "write_rows", endMs: 39_147.5 },
      { id: "usage-initial-commit", tool: "write_rows", endMs: 44_960.375 },
      { id: "implementation-commit", tool: "write_rows", endMs: 59_803.188 },
      {
        id: "usage-final-correction-and-share",
        tool: "write_rows",
        endMs: 106_046.5,
      },
    ];
    const started = await harness.start({ decisionAnchor: { endMs: 106_046.5, progressive } });
    assert.equal(started.ok, true);
    assert.deepEqual(harness.controller.snapshot().capability.decisionAnchors, {
      aggregateEndMs: 106_046.5,
      progressive,
      admittedCallCounts: {},
    });

    const workbook = (callId, component, amount) =>
      harness.toolCall(callId, "write_rows", workbookArguments(component, amount));

    harness.setTime(1_000 + 22_000);
    const search = await harness.toolCall("prog-search-1", "search_project_files", {
      query: "latest spending model assumptions",
      scope: "current_project",
      max_results: 5,
    });
    assert.equal(search.ok, true);
    assert.deepEqual(searches, ["latest spending model assumptions"]);

    harness.setTime(1_000 + 30_000);
    const earlyBase = await workbook("prog-workbook-early-1", "Base platform", 120_000);
    assert.equal(earlyBase.ok, false);
    assert.equal(earlyBase.error, "premature_call");
    assert.equal(communications(harness.outbound, "acknowledgement").length, 0);

    harness.setTime(1_000 + 40_000);
    const base = workbook("prog-workbook-1", "Base platform", 120_000);
    await flush();
    const baseResult = await base;
    assert.equal(baseResult.ok, true);
    assert.equal(baseResult.result.value.revision, 1);

    harness.setTime(1_000 + 44_000);
    const earlyUsage = await workbook("prog-workbook-early-2", "Usage services", 20);
    assert.equal(earlyUsage.error, "premature_call");
    harness.setTime(1_000 + 46_000);
    const usage = await workbook("prog-workbook-2", "Usage services", 20);
    assert.equal(usage.ok, true);
    assert.equal(usage.result.value.revision, 2);

    harness.setTime(1_000 + 55_000);
    const earlyImplementation = await workbook("prog-workbook-early-3", "Implementation", 45_000);
    assert.equal(earlyImplementation.error, "premature_call");
    harness.setTime(1_000 + 61_000);
    const implementation = await workbook("prog-workbook-3", "Implementation", 45_000);
    assert.equal(implementation.ok, true);
    assert.equal(implementation.result.value.revision, 3);

    harness.setTime(1_000 + 90_000);
    const earlyCorrection = await workbook("prog-workbook-early-4", "Usage services", 18.5);
    assert.equal(earlyCorrection.error, "premature_call");
    harness.setTime(1_000 + 107_000);
    const correction = await workbook("prog-workbook-4", "Usage services", 18.5);
    assert.equal(correction.ok, true);
    assert.equal(correction.result.value.revision, 4);

    const snapshot = harness.controller.snapshot();
    assert.deepEqual(snapshot.capability.decisionAnchors.admittedCallCounts, {
      search_project_files: 1,
      write_rows: 4,
    });
    const anchors = snapshot.capability.executions.map((entry) => [
      entry.ok,
      entry.code || "capability_verified",
      entry.anchor.anchorId,
      entry.anchor.ordinal,
      entry.anchor.readyAtMs,
    ]);
    assert.deepEqual(anchors, [
      [true, "capability_verified", "search-request", 1, 22_579.875],
      [false, "premature_call", "base-platform-commit", 1, 40_147.5],
      [true, "capability_verified", "base-platform-commit", 1, 40_147.5],
      [false, "premature_call", "usage-initial-commit", 2, 45_960.375],
      [true, "capability_verified", "usage-initial-commit", 2, 45_960.375],
      [false, "premature_call", "implementation-commit", 3, 60_803.188],
      [true, "capability_verified", "implementation-commit", 3, 60_803.188],
      [false, "premature_call", "usage-final-correction-and-share", 4, 107_046.5],
      [true, "capability_verified", "usage-final-correction-and-share", 4, 107_046.5],
    ]);
    const received = harness.outbound.filter(
      (entry) => entry.type === "event" && entry.event?.type === "tool_call_received",
    );
    assert.equal(received.length, 5);
    assert.ok(received.every((entry) => entry.event.receivedAfterAnchorMs >= 0));
    assert.ok(
      snapshot.capability.executions
        .filter((entry) => entry.ok)
        .every((entry) => entry.completedAfterAnchorMs >= 0),
    );

    const stopping = harness.controller.handleMessage(harness.envelope("stop"));
    await flush();
    const completion = communications(harness.outbound, "completion")[0];
    assert.ok(completion);
    assert.equal(completion.event.verifiedResult.revision, 5);
    await harness.deliver(completion);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    const rows = stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].rows;
    assert.deepEqual(
      rows.map((row) => [row[0], row[2]]),
      [
        ["Base platform", 120_000],
        ["Usage services", 18.5],
        ["Implementation", 45_000],
      ],
    );
  });

  it("runs application-owned end-of-input reconciliation for GPT-Live safe-local sessions and writes the missed lines", async () => {
    let reconcileCalls = 0;
    let receiptsSeen = null;
    const harness = createHarness({
      routeId: "openai-live-delegated",
      clientExtras: (options) => ({
        async waitForInputTranscriptQuiescence() {
          return { drained: true, quiet: true, quietIntervalMs: 2000 };
        },
        async waitForNativeDelegatedResponses() {
          return { drained: true, timedOut: false };
        },
        async reconcileConcreteEndOfInput({ committedReceipts }) {
          reconcileCalls += 1;
          receiptsSeen = committedReceipts;
          // The reasoner issues the two lines the live front end never delegated.
          const usage = options.executeToolCall({
            callId: "reconcile-usage",
            name: "write_rows",
            arguments: JSON.stringify(workbookArguments("Usage services", 18.5)),
            receivedAt: 200_000,
          });
          const implementation = options.executeToolCall({
            callId: "reconcile-implementation",
            name: "write_rows",
            arguments: JSON.stringify(workbookArguments("Implementation", 45_000)),
            receivedAt: 200_001,
          });
          await Promise.all([usage, implementation]);
          return {
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            responseSteps: 1,
            toolResults: 2,
          };
        },
      }),
    });
    await harness.start({ decisionAnchor: { endMs: 500 } });
    harness.setTime(150_000);
    const base = harness.toolCall(
      "live-base",
      "write_rows",
      workbookArguments("Base platform", 120_000),
    );
    await flush();
    assert.equal((await base).ok, true);

    harness.setTime(200_000);
    await harness.controller.handleMessage(
      harness.envelope("audio", { sequence: 0, sampleRate: 24_000, pcmBase64: "AAAAAA==" }),
    );
    await harness.controller.handleMessage(harness.envelope("finish_input"));
    const stopping = harness.controller.handleMessage(
      harness.envelope("stop", { timeoutMs: 120_000 }),
    );
    await flush();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
    const completion = communications(harness.outbound, "completion")[0];
    assert.ok(completion, "completion after reconciliation");
    await harness.deliver(completion);
    const stopped = await stopping;
    assert.equal(stopped.ok, true);
    assert.equal(reconcileCalls, 1);
    assert.equal(
      receiptsSeen.some((entry) => entry.name === "current_workbook_rows"),
      true,
    );
    const rows = stopped.result.snapshot.capability.session.spreadsheet.workbooks[0].rows;
    assert.deepEqual(
      rows.map((row) => [row[0], row[2]]),
      [
        ["Base platform", 120_000],
        ["Usage services", 18.5],
        ["Implementation", 45_000],
      ],
    );
    const complete = harness.outbound.find((entry) => entry.type === "complete");
    assert.equal(complete.drain.reconciliation.attempted, true);
    assert.equal(complete.drain.reconciliation.ready, true);
    assert.equal(complete.drain.capabilities.finalization.ready, true);
    assert.match(completion.event.text, /with 3 components/);
  });

  it("runs a request in a live meeting as soon as audio has started, with no recording timing", async () => {
    const live = {
      mode: "live",
      fixtureId: undefined,
      decisionAnchor: undefined,
      applicationContext: {
        meetingDate: "2026-11-27",
        participantNames: ["John"],
        assistantAlias: "John",
      },
    };
    const harness = createHarness({ search: async () => rgEvent("notes/status.md", 3) });
    const started = await harness.start(live);
    assert.equal(started.ok, true);
    assert.match(harness.providerOptions.instructions, /human meeting alias is John/);
    harness.setTime(1_001);
    const search = await harness.toolCall("live-search-1", "search_project_files", {
      query: "offsite budget",
      scope: "current_project",
      max_results: 5,
    });
    assert.equal(search.ok, true);
    const snapshot = harness.controller.snapshot();
    assert.equal(snapshot.mode, "live");
    assert.equal(snapshot.fixtureId, null);
    assert.deepEqual(snapshot.capability.executions[0].anchor, {
      basis: "aggregate",
      anchorId: null,
      ordinal: null,
      anchorEndMs: 0,
      readyAtMs: 1_000,
    });

    // A live start may not smuggle in a recording's timing.
    const mixed = createHarness();
    const mixedStart = await mixed.start({ ...live, decisionAnchor: { endMs: 500 } });
    assert.equal(mixedStart.ok, false);
    assert.equal(mixedStart.error.code, "invalid_live_start");
  });

  it("rejects progressive anchors that end after the aggregate anchor or move earlier per tool", async () => {
    const late = createHarness();
    const lateStart = await late.start({
      decisionAnchor: {
        endMs: 500,
        progressive: [{ id: "too-late", tool: "search_project_files", endMs: 501 }],
      },
    });
    assert.equal(lateStart.ok, false);
    assert.equal(lateStart.error.code, "invalid_decision_anchor");

    const regressing = createHarness();
    const regressingStart = await regressing.start({
      decisionAnchor: {
        endMs: 500,
        progressive: [
          { id: "second", tool: "write_rows", endMs: 400 },
          { id: "first", tool: "write_rows", endMs: 300 },
        ],
      },
    });
    assert.equal(regressingStart.ok, false);
    assert.equal(regressingStart.error.code, "invalid_decision_anchor");
  });
});
