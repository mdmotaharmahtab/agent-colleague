import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import {
  SAFE_LOCAL_GRANT_PROFILE_ID,
  createSafeLocalSession,
} from "../tools/capability-runtime/safe-local-session.mjs";

const projectRoot = resolve(import.meta.dirname, "..");

function rgEvent(path, lineNumber) {
  return JSON.stringify({
    type: "match",
    data: { path: { text: path }, line_number: lineNumber },
  });
}

function fakeWorkbook() {
  return {
    async buildRevision({ source, output }) {
      return {
        output,
        bytes: 100 + source.rows.length,
        sha256: "a".repeat(64),
        rowCount: source.rows.length,
        verificationDigest: `sha256:${"b".repeat(64)}`,
      };
    },
    async verifyRevision({ source, output }) {
      return {
        output,
        bytes: 100 + source.rows.length,
        sha256: "a".repeat(64),
        rowCount: source.rows.length,
        verificationDigest: `sha256:${"b".repeat(64)}`,
      };
    },
  };
}

describe("UN-276 safe local meeting session", () => {
  it("discovers only the static approved provider and internal capability subsets", () => {
    const session = createSafeLocalSession({
      meetingId: "meeting-safe-1",
      runId: "discovery-test",
      defaultParticipantId: "participant-1",
      projectRoot,
      workbook: fakeWorkbook(),
    });
    assert.equal(session.grantProfileId, SAFE_LOCAL_GRANT_PROFILE_ID);
    assert.deepEqual(
      session.discoverProviderTools().map((tool) => tool.name),
      [
        "create_meeting_summary",
        "upsert_action_item",
        "search_project_files",
        "upsert_spending_model_component",
      ],
    );
    assert.deepEqual(
      session.discoverCapabilities().map((capability) => capability.id),
      [
        "create_meeting_summary",
        "project.search",
        "upsert_action_item",
        "upsert_spending_model_component",
      ],
    );
    assert.equal(session.snapshot().grantProfileId, "un276-safe-local-v1");
  });

  it("rejects denied external tools and search outside the current project", () => {
    const session = createSafeLocalSession({
      meetingId: "meeting-safe-2",
      runId: "denial-test",
      defaultParticipantId: "participant-1",
      projectRoot,
      workbook: fakeWorkbook(),
    });
    assert.throws(
      () =>
        session.invoke({
          name: "create_jira_ticket",
          arguments: {},
          applicationInvocationId: "app-owned-1",
        }),
      (error) => error.code === "external_capability_not_allowed",
    );
    assert.throws(
      () =>
        session.invoke({
          name: "search_project_files",
          arguments: { query: "UN-276", scope: "all_authorized", max_results: 5 },
          applicationInvocationId: "app-owned-2",
        }),
      (error) => error.code === "capability_scope_not_allowed",
    );
  });

  it("maps provider project search, bounds results, and executes an application id once", async () => {
    let calls = 0;
    let release;
    const waiting = new Promise((resolveWaiting) => {
      release = resolveWaiting;
    });
    const session = createSafeLocalSession({
      meetingId: "meeting-safe-3",
      runId: "search-test",
      defaultParticipantId: "participant-1",
      projectRoot,
      workbook: fakeWorkbook(),
      projectSearch: {
        async search({ query }) {
          calls += 1;
          assert.equal(query, "UN-276");
          await waiting;
          return [
            rgEvent("notes/item-276.json", 2),
            rgEvent("notes/status.md", 10),
            rgEvent("docs/status.html", 20),
          ].join("\n");
        },
      },
    });
    const request = {
      name: "search_project_files",
      arguments: { query: "UN-276", scope: "current_project", max_results: 2 },
      participantId: "participant-1",
      applicationInvocationId: "app-search-1",
    };
    const first = session.invoke(request);
    const duplicate = session.invoke(request);
    assert.strictEqual(first, duplicate);
    release();
    const result = await first;
    assert.equal(calls, 1);
    assert.deepEqual(result.value.matches, [
      { path: "notes/item-276.json", lineNumber: 2 },
      { path: "notes/status.md", lineNumber: 10 },
    ]);
    assert.equal(result.verification.resultCount, 2);
  });

  it("advertises only executable project-search boundaries", async () => {
    const seen = [];
    const session = createSafeLocalSession({
      meetingId: "meeting-safe-4",
      runId: "search-boundaries-test",
      defaultParticipantId: "participant-1",
      projectRoot,
      workbook: fakeWorkbook(),
      projectSearch: {
        async search({ query }) {
          seen.push(query);
          return Array.from({ length: 24 }, (_, index) =>
            rgEvent(`notes/item-${String(index).padStart(3, "0")}.json`, index + 1),
          ).join("\n");
        },
      },
    });
    const search = session.discover().find((tool) => tool.name === "search_project_files");
    assert.deepEqual(search.parameters.properties.scope.enum, ["current_project"]);
    assert.equal(search.parameters.properties.query.minLength, 1);
    assert.equal(search.parameters.properties.query.maxLength, 120);
    assert.equal(search.parameters.properties.max_results.minimum, 1);
    assert.equal(search.parameters.properties.max_results.maximum, 20);

    const minimum = await session.invoke({
      name: "search_project_files",
      arguments: { query: "x", scope: "current_project", max_results: 1 },
      applicationInvocationId: "app-search-boundary-min",
    });
    const maximumQuery = "x".repeat(120);
    const maximum = await session.invoke({
      name: "search_project_files",
      arguments: { query: maximumQuery, scope: "current_project", max_results: 20 },
      applicationInvocationId: "app-search-boundary-max",
    });
    assert.equal(minimum.value.matches.length, 1);
    assert.equal(maximum.value.matches.length, 20);
    assert.deepEqual(seen, ["x", maximumQuery]);
  });
});
