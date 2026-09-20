// The dashboard server: static files, read-only meetings API, and the live stream.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { get as httpGet, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { startDashboardServer, teammatesFromRecords } from "../tools/dashboard/server.mjs";

const record = {
  schemaVersion: 1,
  status: "recording",
  meeting: {
    code: "abc-defg-hij",
    date: "2026-09-20",
    startedAt: "2026-09-20T01:00:00.000Z",
    startedAtMs: 1_789_600_000_000,
  },
  teammate: {
    alias: "John",
    role: "coder",
    routeId: "openai-live-delegated",
    taskKind: "safe_local_tools",
  },
  participants: [
    { name: "Maya", kind: "human" },
    { name: "John", kind: "teammate", role: "coder" },
  ],
  transcript: { captions: [], provider: [], merged: [], teammateSpeech: [] },
  actions: [{ name: "write_rows", kind: "tool_call", ok: true, mutationApplied: true }],
  communications: [],
  refusals: [],
  artifacts: [],
  outcome: null,
  recorder: { eventCount: 0, captionCount: 0, providerSegmentCount: 0, failures: [] },
};

describe("dashboard server", () => {
  let projectRoot;
  let server;
  let url;
  const directoryName = "20260920T010000000Z-abc-defg-hij-run1";

  before(async () => {
    projectRoot = mkdtempSync(join(tmpdir(), "un283-dashboard-"));
    mkdirSync(join(projectRoot, "meetings", directoryName), { recursive: true });
    writeFileSync(
      join(projectRoot, "meetings", directoryName, "record.json"),
      JSON.stringify(record),
    );
    writeFileSync(join(projectRoot, "meetings", directoryName, "events.jsonl"), "");
    ({ server, url } = await startDashboardServer({ port: 0, root: "meetings", projectRoot }));
  });

  after(() => server?.close());

  it("refuses dot-only meeting names and requests from a foreign host (review R10)", async () => {
    assert.equal((await fetch(`${url}api/meetings/..`)).status, 404);
    assert.equal((await fetch(`${url}api/meetings/../events`)).status, 404);
    assert.equal((await fetch(`${url}api/meetings/.`)).status, 404);
    // fetch() drops a custom Host header, so ask over the plain HTTP client.
    const statusWithHost = (host) =>
      new Promise((resolvePromise, reject) => {
        const { port } = new URL(url);
        httpGet(
          { host: "127.0.0.1", port, path: "/api/meetings", headers: { host } },
          (response) => {
            response.resume();
            response.on("end", () => resolvePromise(response.statusCode));
          },
        ).on("error", reject);
      });
    assert.equal(await statusWithHost("evil.example"), 403);
    assert.equal(await statusWithHost("evil.example:43129"), 403);
    assert.equal(await statusWithHost("localhost:43129"), 200);
    assert.equal(await statusWithHost("127.0.0.1"), 200);
    // The Host rule also covers writes, and a bad escape in a meeting path is a plain 404.
    const foreignPost = await new Promise((resolvePromise, reject) => {
      const { port } = new URL(url);
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/teammates",
          method: "POST",
          headers: { host: "evil.example", "content-type": "application/json" },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolvePromise(response.statusCode));
        },
      );
      request.on("error", reject);
      request.end('{"alias":"Mallory","role":"x"}');
    });
    assert.equal(foreignPost, 403);
    assert.equal((await fetch(`${url}api/meetings/%zz`)).status, 404);
  });

  it("serves the portal and accepts a teammate save from its own page (UN-284)", async () => {
    const portal = await (await fetch(`${url}api/portal`)).json();
    assert.equal(portal.teammates[0].alias, "John");
    assert.ok(Array.isArray(portal.customize.skills));
    assert.equal(portal.settings.storage.meetings, 1);
    const saved = await fetch(`${url}api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: "Eric", role: "financial analyst", tools: ["write_rows"] }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(
      (await saved.json()).teammates.map((t) => t.alias),
      ["John", "Eric"],
    );
    // Other POSTs are still refused: the server is read-only outside the portal.
    assert.equal((await fetch(`${url}api/meetings`, { method: "POST" })).status, 405);
  });

  it("serves the app shell and refuses paths outside the app folder", async () => {
    const index = await fetch(url);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<div id="app"/);
    const js = await fetch(`${url}app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type"), /javascript/);
    const escape = await fetch(`${url}..%2F..%2Fpackage.json`);
    assert.equal(escape.status, 404);
  });

  it("lists meetings with teammates derived from the records and reads one record", async () => {
    const list = await fetch(`${url}api/meetings`);
    assert.equal(list.status, 200);
    const payload = await list.json();
    assert.equal(payload.meetings.length, 1);
    assert.equal(payload.meetings[0].directoryName, directoryName);
    assert.deepEqual(
      payload.teammates.map((t) => [t.alias, t.role, t.meetings, t.tools]),
      [["John", "coder", 1, ["write_rows"]]],
    );
    const one = await fetch(`${url}api/meetings/${directoryName}`);
    assert.equal(one.status, 200);
    assert.equal((await one.json()).meeting.code, "abc-defg-hij");
    assert.equal((await fetch(`${url}api/meetings/..%2Fother`)).status, 404);
    assert.equal((await fetch(`${url}api/meetings/does-not-exist`)).status, 404);
    assert.equal((await fetch(`${url}api/meetings`, { method: "POST" })).status, 405);
  });

  it("streams a notice when the meeting's events file grows", async () => {
    const controller = new AbortController();
    const response = await fetch(`${url}api/meetings/${directoryName}/events`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (predicate) => {
      const deadline = Date.now() + 8000;
      while (!predicate(text) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    };
    await readUntil((t) => t.includes("event: hello"));
    appendFileSync(
      join(projectRoot, "meetings", directoryName, "events.jsonl"),
      `${JSON.stringify({ kind: "captions" })}\n`,
    );
    await readUntil((t) => /data: \{"size":\d+/.test(t));
    assert.match(text, /data: \{"size":\d+/);
    controller.abort();
  });

  it("derives no teammates from records without one", () => {
    assert.deepEqual(teammatesFromRecords([{ ...record, teammate: null }]), []);
  });
});
