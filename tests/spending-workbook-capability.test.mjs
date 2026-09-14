import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { createSafeLocalSession } from "../tools/capability-runtime/safe-local-session.mjs";
import {
  normalizeSpendingComponentIdentity,
  normalizeWorkbookKey,
  resolveExistingComponentKey,
} from "../tools/capability-runtime/spending-workbook-capability.mjs";

function argumentsFor(component, amount, finalize = false) {
  return {
    filename: "spending-model.xlsx",
    sheet_name: "Spending model",
    component,
    cost_basis:
      component.toLocaleLowerCase("en-US") === "base platform"
        ? "Monthly fixed"
        : component.toLocaleLowerCase("en-US") === "implementation"
          ? "One-time"
          : "Per active user",
    amount,
    currency: "USD",
    notes: component === "Usage services" && amount === 18.5 ? "Corrected from 20.00." : "Final.",
    finalize,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function metadata(source, output) {
  const sha256 = createHash("sha256").update(JSON.stringify(source)).digest("hex");
  return {
    output,
    bytes: 1000 + source.rows.length,
    sha256,
    rowCount: source.rows.length,
    verificationDigest: `sha256:${createHash("sha256").update(`${output}:${sha256}`).digest("hex")}`,
  };
}

function fakeSerializedWorkbook(overrides = {}) {
  return {
    async buildRevision({ source, output }) {
      if (overrides.buildRevision) return overrides.buildRevision({ source, output });
      return metadata(source, output);
    },
    async verifyRevision({ source, output }) {
      if (overrides.verifyRevision) return overrides.verifyRevision({ source, output });
      return metadata(source, output);
    },
  };
}

function cancellationSession(workbook = fakeSerializedWorkbook()) {
  return createSafeLocalSession({
    meetingId: `meeting-cancel-${randomUUID()}`,
    runId: `test-${randomUUID()}`,
    defaultParticipantId: "participant-1",
    workbook,
  });
}

function workbookInvocation(session, id, args, signal) {
  return session.invoke({
    name: "upsert_spending_model_component",
    arguments: args,
    applicationInvocationId: id,
    signal,
  });
}

function assertCleanRows(session, expectedComponents) {
  const workbook = session.snapshot().workbook;
  assert.equal(workbook.pendingCount, 0);
  assert.deepEqual(
    workbook.workbooks[0]?.rows.map((row) => row.component),
    expectedComponents,
  );
}

describe("UN-276 immutable spending workbook capability", () => {
  it("uses a stable application-owned component identity across a correction", () => {
    assert.equal(
      normalizeSpendingComponentIdentity("Usage services").structureId,
      normalizeSpendingComponentIdentity("USAGE   SERVICES").structureId,
    );
  });

  it("keys workbooks by spoken-name spelling and merges a shortened component mention into its row", async () => {
    assert.equal(normalizeWorkbookKey("Spending Model Tracker.xlsx"), "spending model tracker");
    assert.equal(normalizeWorkbookKey("spending_model_tracker.xlsx"), "spending model tracker");
    assert.equal(normalizeWorkbookKey("spending-model tracker.XLSX"), "spending model tracker");
    assert.notEqual(normalizeWorkbookKey("provider cost plan.xlsx"), "spending model tracker");

    assert.equal(
      resolveExistingComponentKey(["base platform", "usage services"], "usage"),
      "usage services",
    );
    assert.equal(resolveExistingComponentKey(["usage"], "usage services"), "usage");
    assert.equal(
      resolveExistingComponentKey(["base platform", "usage services"], "usage services"),
      "usage services",
    );
    assert.equal(
      resolveExistingComponentKey(["base platform", "usage services"], "implementation"),
      null,
    );
    assert.equal(resolveExistingComponentKey(["usage services", "usage fees"], "usage"), null);

    const session = createSafeLocalSession({
      meetingId: `meeting-normalize-${randomUUID()}`,
      runId: `test-${randomUUID()}`,
      defaultParticipantId: "participant-1",
      workbook: fakeSerializedWorkbook(),
    });
    const call = (id, args) =>
      session.invokeProviderTool({
        name: "upsert_spending_model_component",
        arguments: args,
        applicationInvocationId: id,
      });
    const first = await call("norm-1", {
      ...argumentsFor("Usage services", 20),
      filename: "Spending Model Tracker.xlsx",
      sheet_name: "Structure",
    });
    assert.equal(first.ok, true);
    const second = await call("norm-2", {
      ...argumentsFor("Usage", 18.5),
      filename: "spending_model_tracker.xlsx",
      sheet_name: "structure",
      notes: "Approved quote; supersedes 20.",
    });
    assert.equal(second.ok, true);
    const workbooks = session.snapshot().workbook.workbooks;
    assert.equal(workbooks.length, 1, "one tracker despite two spellings");
    assert.equal(workbooks[0].filename, "Spending Model Tracker.xlsx");
    assert.equal(workbooks[0].sheetName, "Structure");
    assert.equal(workbooks[0].revision, 2);
    assert.deepEqual(
      workbooks[0].rows.map((row) => [row.component, row.amount, row.notes]),
      [["Usage services", 18.5, "Approved quote; supersedes 20."]],
    );
  });

  it("writes four immutable verified revisions and finishes with three corrected rows", async () => {
    const runId = `test-${randomUUID()}`;
    const session = createSafeLocalSession({
      meetingId: "meeting-spending-1",
      runId,
      defaultParticipantId: "participant-1",
    });
    const updates = [
      argumentsFor("Base platform", 120000),
      argumentsFor("Usage services", 20),
      argumentsFor("Implementation", 45000),
      argumentsFor("Usage services", 18.5, true),
    ];
    assert.equal(
      updates.some((update) => update.component === "Support"),
      false,
      "Support is absent because no Support update was supplied to this component test",
    );
    const results = [];
    for (let index = 0; index < updates.length; index++) {
      results.push(
        await session.invoke({
          name: "upsert_spending_model_component",
          arguments: updates[index],
          applicationInvocationId: `app-workbook-${index + 1}`,
        }),
      );
    }

    assert.deepEqual(
      results.map((result) => result.value.revision),
      [1, 2, 3, 4],
    );
    assert.equal(new Set(results.map((result) => result.value.path)).size, 4);
    for (const [index, result] of results.entries()) {
      assert.match(
        result.value.path,
        new RegExp(`^outputs/un-276/${runId}/spending-model\\.revision-000${index + 1}\\.xlsx$`),
      );
      assert.ok(result.value.bytes > 0);
      assert.match(result.value.sha256, /^[a-f0-9]{64}$/);
      assert.match(result.value.verificationDigest, /^sha256:[a-f0-9]{64}$/);
      assert.equal(result.verification.path, result.value.path);
      assert.equal(result.verification.digest, result.value.verificationDigest);
    }

    assert.equal(results[1].value.componentId, results[3].value.componentId);
    const workbook = session.snapshot().workbook.workbooks[0];
    assert.equal(workbook.revision, 4);
    assert.equal(workbook.finalized, true);
    assert.equal(workbook.rows.length, 3);
    assert.equal(
      workbook.rows.some((row) => row.component === "Support"),
      false,
    );
    assert.equal(workbook.rows.find((row) => row.component === "Usage services").amount, 18.5);
  });

  it("does not report success or commit state when reopen verification fails", async () => {
    const session = createSafeLocalSession({
      meetingId: "meeting-spending-2",
      runId: `test-${randomUUID()}`,
      defaultParticipantId: "participant-1",
      workbook: {
        async buildRevision({ source, output }) {
          return {
            output,
            bytes: 123,
            sha256: "a".repeat(64),
            rowCount: source.rows.length,
            verificationDigest: `sha256:${"b".repeat(64)}`,
          };
        },
        async verifyRevision({ source, output }) {
          return {
            output,
            bytes: 124,
            sha256: "c".repeat(64),
            rowCount: source.rows.length,
            verificationDigest: `sha256:${"d".repeat(64)}`,
          };
        },
      },
    });
    await assert.rejects(
      session.invoke({
        name: "upsert_spending_model_component",
        arguments: argumentsFor("Base platform", 120000, true),
        applicationInvocationId: "app-failed-verify-1",
      }),
      (error) => error.code === "result_verification_failed",
    );
    assert.deepEqual(session.snapshot().workbook.workbooks, []);
  });

  it("does not enter the serial queue when already cancelled and the next revision succeeds", async () => {
    const session = cancellationSession();
    const controller = new AbortController();
    controller.abort();
    assert.throws(
      () =>
        workbookInvocation(
          session,
          "app-cancel-before-start",
          argumentsFor("Cancelled", 1),
          controller.signal,
        ),
      (error) => error.code === "invocation_cancelled",
    );
    const following = await workbookInvocation(
      session,
      "app-after-before-start",
      argumentsFor("Base platform", 120000),
    );
    assert.equal(following.value.revision, 1);
    assertCleanRows(session, ["Base platform"]);
  });

  it("keeps a queued cancelled slot ordered until its predecessor releases", async () => {
    const firstBuild = deferred();
    const firstStarted = deferred();
    let buildCount = 0;
    const session = cancellationSession(
      fakeSerializedWorkbook({
        async buildRevision({ source, output }) {
          buildCount += 1;
          if (buildCount === 1) {
            firstStarted.resolve();
            await firstBuild.promise;
          }
          return metadata(source, output);
        },
      }),
    );
    const first = workbookInvocation(
      session,
      "app-queue-first",
      argumentsFor("Base platform", 120000),
    );
    await firstStarted.promise;
    const controller = new AbortController();
    const queued = workbookInvocation(
      session,
      "app-queue-cancelled",
      argumentsFor("Usage services", 20),
      controller.signal,
    );
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
    controller.abort();
    const cancelled = assert.rejects(queued, (error) => error.code === "invocation_cancelled");
    let followingSettled = false;
    const following = workbookInvocation(
      session,
      "app-queue-following",
      argumentsFor("Implementation", 45000),
    ).then((value) => {
      followingSettled = true;
      return value;
    });
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
    assert.equal(followingSettled, false);
    firstBuild.resolve();
    const firstResult = await first;
    await cancelled;
    const followingResult = await following;
    assert.deepEqual([firstResult.value.revision, followingResult.value.revision], [1, 2]);
    assertCleanRows(session, ["Base platform", "Implementation"]);
  });

  it("does not release a cancelled build early or lose committed rows", async () => {
    const buildStarted = deferred();
    const finishBuild = deferred();
    let buildCount = 0;
    const session = cancellationSession(
      fakeSerializedWorkbook({
        async buildRevision({ source, output }) {
          buildCount += 1;
          if (buildCount === 2) {
            buildStarted.resolve();
            await finishBuild.promise;
          }
          return metadata(source, output);
        },
      }),
    );
    const first = await workbookInvocation(
      session,
      "app-build-first",
      argumentsFor("Base platform", 120000),
    );
    const controller = new AbortController();
    const building = workbookInvocation(
      session,
      "app-build-cancelled",
      argumentsFor("Usage services", 20),
      controller.signal,
    );
    await buildStarted.promise;
    controller.abort();
    const cancelled = assert.rejects(building, (error) => error.code === "invocation_cancelled");
    let followingSettled = false;
    const following = workbookInvocation(
      session,
      "app-build-following",
      argumentsFor("Implementation", 45000),
    ).then((value) => {
      followingSettled = true;
      return value;
    });
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
    assert.equal(followingSettled, false);
    finishBuild.resolve();
    await cancelled;
    const followingResult = await following;
    assert.deepEqual([first.value.revision, followingResult.value.revision], [1, 3]);
    assertCleanRows(session, ["Base platform", "Implementation"]);
  });

  it("does not release a cancelled verification early or commit its staged row", async () => {
    const verifyStarted = deferred();
    const finishVerify = deferred();
    let verifyCount = 0;
    const session = cancellationSession(
      fakeSerializedWorkbook({
        async verifyRevision({ source, output }) {
          verifyCount += 1;
          if (verifyCount === 2) {
            verifyStarted.resolve();
            await finishVerify.promise;
          }
          return metadata(source, output);
        },
      }),
    );
    const first = await workbookInvocation(
      session,
      "app-verify-first",
      argumentsFor("Base platform", 120000),
    );
    const controller = new AbortController();
    const verifying = workbookInvocation(
      session,
      "app-verify-cancelled",
      argumentsFor("Usage services", 20),
      controller.signal,
    );
    await verifyStarted.promise;
    controller.abort();
    const cancelled = assert.rejects(verifying, (error) => error.code === "invocation_cancelled");
    let followingSettled = false;
    const following = workbookInvocation(
      session,
      "app-verify-following",
      argumentsFor("Implementation", 45000),
    ).then((value) => {
      followingSettled = true;
      return value;
    });
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
    assert.equal(followingSettled, false);
    finishVerify.resolve();
    await cancelled;
    const followingResult = await following;
    assert.deepEqual([first.value.revision, followingResult.value.revision], [1, 3]);
    assertCleanRows(session, ["Base platform", "Implementation"]);
  });
});
