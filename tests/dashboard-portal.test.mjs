// Portal (UN-284): teammates store, storage summary, trash move, request
// handler, and the pure page renderers.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { handlePortalRequest } from "../tools/dashboard/api-portal.mjs";
import {
  renderCustomizePage,
  renderSeatControl,
  renderSettingsPage,
  renderTeammateForm,
  renderTeammatesPage,
} from "../tools/dashboard/app/portal.mjs";
import {
  TOOL_CATALOGUE,
  credentialConfigured,
  portalSnapshot,
  readTeammates,
  removeTeammate,
  storageSummary,
  trashMeetingRecord,
  upsertTeammate,
  validateTeammate,
} from "../tools/dashboard/store.mjs";

const records = [
  {
    directoryName: "20260920T010000000Z-abc-defg-hij-run1",
    status: "complete",
    meeting: { code: "abc-defg-hij", date: "2026-09-20", startedAtMs: 1 },
    teammate: { alias: "John" },
    actions: [{ name: "write_rows" }, { name: "search_project_files" }],
  },
];

describe("teammates store", () => {
  it("validates owner input with plain messages", () => {
    assert.equal(
      validateTeammate({ alias: "Eric", role: "financial analyst", tools: ["write_rows"] }).ok,
      true,
    );
    const bad = validateTeammate({ alias: "<x>", role: "", tools: ["rm_rf"], color: "puce" });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.startsWith("alias:")));
    assert.ok(bad.errors.some((e) => e.startsWith("role:")));
    assert.ok(bad.errors.some((e) => e.includes("rm_rf")));
    assert.ok(bad.errors.some((e) => e.startsWith("color:")));
    const clash = validateTeammate({ alias: "john", role: "x" }, { existingAliases: ["John"] });
    assert.equal(clash.ok, false);
  });

  it("starts with the built-in John, saves new teammates atomically, and protects John", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un284-store-"));
    const options = { projectRoot, root: "dashboard" };
    assert.deepEqual(
      readTeammates(options).map((t) => [t.alias, t.builtIn]),
      [["John", true]],
    );
    const created = upsertTeammate(
      {
        alias: "Eric",
        role: "financial analyst",
        description: "Numbers.",
        tools: ["write_rows", "read_range"],
        color: "amber",
      },
      options,
    );
    assert.equal(created.ok, true);
    assert.equal(existsSync(join(projectRoot, "dashboard", "teammates.json")), true);
    assert.equal(existsSync(join(projectRoot, "dashboard", "teammates.json.tmp")), false);
    assert.deepEqual(
      readTeammates(options).map((t) => t.alias),
      ["John", "Eric"],
    );
    // Edit keeps identity through previousAlias and rejects a clash.
    const renamed = upsertTeammate(
      { previousAlias: "Eric", alias: "Erik", role: "analyst", tools: [] },
      options,
    );
    assert.equal(renamed.ok, true);
    assert.deepEqual(
      readTeammates(options).map((t) => t.alias),
      ["John", "Erik"],
    );
    // Creating with a taken name is an error, never a silent overwrite (review R2).
    const clash = upsertTeammate({ alias: "john", role: "impostor" }, options);
    assert.equal(clash.ok, false);
    assert.ok(clash.errors.some((e) => e.includes("already uses this name")));
    assert.equal(readTeammates(options)[0].role, "coder");
    const clash2 = upsertTeammate({ alias: "ERIK", role: "duplicate" }, options);
    assert.equal(clash2.ok, false);
    // Editing John through previousAlias is allowed; renaming him is not.
    const johnEdit = upsertTeammate(
      { previousAlias: "John", alias: "John", role: "lead coder" },
      options,
    );
    assert.equal(johnEdit.ok, true);
    assert.equal(readTeammates(options)[0].builtIn, true);
    assert.equal(readTeammates(options)[0].role, "lead coder");
    assert.equal(readTeammates(options)[0].id, "tm-john");
    assert.equal(
      upsertTeammate({ previousAlias: "John", alias: "Johnny", role: "x" }, options).ok,
      false,
    );
    assert.equal(
      upsertTeammate({ previousAlias: "Ghost", alias: "Ghost", role: "x" }, options).ok,
      false,
    );
    // Ids are stable across a rename (review R7).
    const erikId = readTeammates(options).find((t) => t.alias === "Erik").id;
    assert.match(erikId, /^tm-/);
    upsertTeammate({ previousAlias: "Erik", alias: "Eric", role: "analyst" }, options);
    assert.equal(readTeammates(options).find((t) => t.alias === "Eric").id, erikId);
    upsertTeammate({ previousAlias: "Eric", alias: "Erik", role: "analyst" }, options);
    // Unicode names are welcome; page addresses are not (review R18, R11).
    assert.equal(upsertTeammate({ alias: "Zoë 李", role: "designer" }, options).ok, true);
    assert.equal(validateTeammate({ alias: "new", role: "x" }).ok, false);
    assert.equal(removeTeammate("Zoë 李", options).ok, true);
    assert.equal(removeTeammate("John", options).ok, false);
    assert.equal(removeTeammate("Erik", options).ok, true);
    assert.deepEqual(
      readTeammates(options).map((t) => t.alias),
      ["John"],
    );
    // A removed teammate is kept in a side file, never deleted (review R4).
    const kept = join(projectRoot, "dashboard", "teammates.json.removed.jsonl");
    assert.equal(existsSync(kept), true);
    assert.ok(readFileSync(kept, "utf8").includes('"alias":"Erik"'));
    // A hand-edited file with the wrong shapes still renders (review R5).
    writeFileSync(
      join(projectRoot, "dashboard", "teammates.json"),
      JSON.stringify({
        schemaVersion: 1,
        teammates: [{ alias: "Odd", tools: "write_rows", role: 7, color: "puce" }],
      }),
    );
    const odd = readTeammates(options).find((t) => t.alias === "Odd");
    assert.deepEqual(odd.tools, []);
    assert.equal(odd.role, "");
    assert.equal(odd.color, "blue");
    assert.match(
      renderTeammatesPage({ teammates: readTeammates(options), catalogue: TOOL_CATALOGUE }),
      /Odd/,
    );
    // A corrupt file falls back to the built-in list instead of throwing.
    writeFileSync(join(projectRoot, "dashboard", "teammates.json"), "{not json");
    assert.deepEqual(
      readTeammates(options).map((t) => t.alias),
      ["John"],
    );
  });

  it("reports credential presence without reading the key, sums storage, and trashes a record", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un284-storage-"));
    mkdirSync(join(projectRoot, "secrets", "openai_api_key"), { recursive: true });
    assert.equal(credentialConfigured(projectRoot, "secrets/openai_api_key/api_key.txt"), false);
    writeFileSync(join(projectRoot, "secrets", "openai_api_key", "api_key.txt"), "sk-test");
    assert.equal(credentialConfigured(projectRoot, "secrets/openai_api_key/api_key.txt"), true);
    assert.equal(credentialConfigured(projectRoot, "../outside.txt"), false);

    const meetings = join(projectRoot, "meetings");
    mkdirSync(join(meetings, "20260920T010000000Z-abc-defg-hij-run1"), { recursive: true });
    writeFileSync(join(meetings, "20260920T010000000Z-abc-defg-hij-run1", "record.json"), "{}");
    const summary = storageSummary({ projectRoot, meetingsRoot: "meetings", trashRoot: "trash" });
    assert.equal(summary.meetings, 1);
    assert.equal(summary.bytes, 2);
    assert.equal(summary.trashed, 0);

    assert.equal(
      trashMeetingRecord({ projectRoot, meetingsRoot: "meetings", directoryName: ".." }).ok,
      false,
    );
    assert.equal(
      trashMeetingRecord({ projectRoot, meetingsRoot: "meetings", directoryName: "missing" }).ok,
      false,
    );
    const moved = trashMeetingRecord({
      projectRoot,
      meetingsRoot: "meetings",
      trashRoot: "trash",
      directoryName: "20260920T010000000Z-abc-defg-hij-run1",
    });
    assert.equal(moved.ok, true);
    assert.equal(
      existsSync(
        join(projectRoot, "trash", "20260920T010000000Z-abc-defg-hij-run1", "record.json"),
      ),
      true,
    );
    assert.equal(existsSync(join(meetings, "20260920T010000000Z-abc-defg-hij-run1")), false);
    assert.equal(
      storageSummary({ projectRoot, meetingsRoot: "meetings", trashRoot: "trash" }).trashed,
      1,
    );
  });

  it("builds the portal snapshot from records and the store", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un284-snapshot-"));
    const snapshot = portalSnapshot({
      projectRoot,
      meetingsRoot: "meetings",
      portalRoot: "dashboard",
      records,
      extensionVersion: "0.9.0",
    });
    assert.equal(snapshot.teammates[0].alias, "John");
    assert.equal(snapshot.teammates[0].meetings, 1);
    assert.equal(snapshot.customize.skills.find((s) => s.id === "write_rows").users, 1);
    assert.equal(snapshot.customize.connectors[0].name, "Google Meet");
    assert.equal(snapshot.customize.connectors.find((c) => c.id === "openai").configured, false);
    assert.equal(snapshot.customize.plugins[0].version, "0.9.0");
    assert.equal(snapshot.settings.providers.length, 3);
    assert.equal(snapshot.settings.account.mode, "local");
    // No secret material anywhere in the payload.
    assert.equal(JSON.stringify(snapshot).includes("sk-"), false);
  });
});

describe("portal request handler", () => {
  let projectRoot;
  let server;
  let url;
  before(async () => {
    projectRoot = mkdtempSync(join(tmpdir(), "un284-api-"));
    mkdirSync(join(projectRoot, "meetings", "20260920T010000000Z-abc-defg-hij-run1"), {
      recursive: true,
    });
    writeFileSync(
      join(projectRoot, "meetings", "20260920T010000000Z-abc-defg-hij-run1", "record.json"),
      "{}",
    );
    server = createServer(async (request, response) => {
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      const handled = await handlePortalRequest(request, response, {
        pathname,
        projectRoot,
        meetingsRoot: "meetings",
        portalRoot: "dashboard",
        records: () => records,
      });
      if (!handled) {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server?.close());

  it("serves the snapshot, accepts JSON writes from its own pages, and refuses foreign origins", async () => {
    const snapshot = await (await fetch(`${url}/api/portal`)).json();
    assert.equal(snapshot.teammates[0].alias, "John");

    const foreign = await fetch(`${url}/api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ alias: "Mallory", role: "x" }),
    });
    assert.equal(foreign.status, 403);

    const wrongType = await fetch(`${url}/api/teammates`, { method: "POST", body: "alias=Eric" });
    assert.equal(wrongType.status, 415);

    const created = await fetch(`${url}/api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({
        alias: "Eric",
        role: "financial analyst",
        tools: ["write_rows"],
        color: "amber",
      }),
    });
    assert.equal(created.status, 200);
    const payload = await created.json();
    assert.deepEqual(
      payload.teammates.map((t) => t.alias),
      ["John", "Eric"],
    );
    assert.equal(payload.portal.teammates.length, 2);

    const invalid = await fetch(`${url}/api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: "", role: "" }),
    });
    assert.equal(invalid.status, 400);
    assert.ok((await invalid.json()).errors.length >= 2);

    const removed = await fetch(`${url}/api/teammates/Eric/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(
      readTeammates({ projectRoot, root: "dashboard" }).map((t) => t.alias),
      ["John"],
    );

    const trashed = await fetch(
      `${url}/api/meetings/20260920T010000000Z-abc-defg-hij-run1/remove`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(trashed.status, 200);
    assert.equal(
      existsSync(
        join(projectRoot, ".local", "meetings-trash", "20260920T010000000Z-abc-defg-hij-run1"),
      ),
      true,
    );
    assert.equal((await fetch(`${url}/api/other`, { method: "POST" })).status, 404);

    // Malformed percent-escapes answer 404 instead of crashing the process (review R1).
    const badEscape = await fetch(`${url}/api/teammates/%zz/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badEscape.status, 404);
    const badMeeting = await fetch(`${url}/api/meetings/%zz/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badMeeting.status, 404);
    // Malformed JSON is a 400; an oversized body is a 413 that actually arrives (review R3).
    const badJson = await fetch(`${url}/api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);
    const huge = await fetch(`${url}/api/teammates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: "Big", role: "x", description: "y".repeat(70_000) }),
    });
    assert.equal(huge.status, 413);
    assert.match((await huge.json()).errors[0], /body_too_large/);
    // A meeting still recording cannot be moved (review R10).
    mkdirSync(join(projectRoot, "meetings", "20260920T020000000Z-liv-eeee-now-run2"), {
      recursive: true,
    });
    writeFileSync(
      join(projectRoot, "meetings", "20260920T020000000Z-liv-eeee-now-run2", "record.json"),
      JSON.stringify({ schemaVersion: 1, status: "recording" }),
    );
    const live = await fetch(`${url}/api/meetings/20260920T020000000Z-liv-eeee-now-run2/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(live.status, 409);
  });
});

describe("portal pages", () => {
  const teammates = [
    {
      alias: "John",
      role: "coder",
      description: "Keeps files honest.",
      tools: ["write_rows"],
      color: "green",
      builtIn: true,
      meetings: 3,
    },
    {
      alias: "Eric <b>",
      role: "analyst",
      description: "x",
      tools: [],
      color: "amber",
      builtIn: false,
      meetings: 0,
    },
  ];

  it("renders the teammates list with escaped names and an edit form", () => {
    const html = renderTeammatesPage({ teammates, catalogue: TOOL_CATALOGUE, editing: "new" });
    assert.match(html, /Eric &lt;b&gt;/);
    assert.equal(html.includes("Eric <b>"), false);
    assert.match(html, /data-action="remove-teammate" data-alias="Eric &lt;b&gt;"/);
    assert.equal(
      /data-action="remove-teammate" data-alias="John"/.test(html),
      false,
      "John cannot be removed",
    );
    assert.match(html, /New teammate/);
    assert.match(html, /name="tools" value="write_rows"/);
    const edit = renderTeammateForm({ teammate: teammates[0], catalogue: TOOL_CATALOGUE });
    assert.match(edit, /Edit John/);
    assert.match(edit, /value="write_rows" checked/);
    assert.match(edit, /readonly/);
  });

  it("renders customize tabs with search and connector state", () => {
    const customize = {
      skills: [
        {
          id: "write_rows",
          name: "write_rows",
          description: "Append rows",
          by: "UsefulNote",
          added: true,
          users: 2,
        },
      ],
      connectors: [
        {
          id: "openai",
          name: "OpenAI",
          description: "d",
          by: "OpenAI",
          added: false,
          configured: false,
          routes: ["a"],
        },
      ],
      plugins: [
        {
          id: "x",
          name: "UsefulNote for Chrome",
          by: "UsefulNote",
          description: "d",
          version: "1.2.3",
          added: true,
        },
      ],
    };
    assert.match(renderCustomizePage(customize, { tab: "skills", scope: "yours" }), /write rows/);
    assert.match(
      renderCustomizePage(customize, { tab: "connectors", scope: "discover" }),
      /Key missing/,
    );
    assert.match(renderCustomizePage(customize, { tab: "plugins", scope: "yours" }), /v1\.2\.3/);
    assert.match(
      renderCustomizePage(customize, { tab: "skills", scope: "yours", query: "nothing" }),
      /Nothing matches/,
    );
    assert.match(
      renderCustomizePage(customize, { tab: "skills", scope: "yours", query: '"><i>' }),
      /&quot;&gt;&lt;i&gt;/,
    );
  });

  it("renders settings with provider state, storage, and per-meeting removal", () => {
    const html = renderSettingsPage(
      {
        providers: [
          { id: "openai", name: "OpenAI", configured: true },
          { id: "gemini", name: "Google Gemini", configured: false },
        ],
        storage: {
          root: ".local/meetings",
          meetings: 1,
          bytes: 2048,
          trashed: 1,
          trashRoot: ".local/meetings-trash",
          retention: "Forever",
        },
        account: { label: "Local workspace on this machine" },
      },
      [
        ...records,
        {
          directoryName: "live-1",
          status: "recording",
          meeting: { code: "liv-eeee-now", date: "2026-09-20", startedAtMs: 2 },
        },
      ],
    );
    assert.match(html, /OpenAI[\s\S]*configured/);
    assert.match(html, /not configured/);
    assert.match(html, /2 KB/);
    assert.match(html, /1 removed meeting/);
    assert.match(
      html,
      /data-action="remove-meeting" data-directory="20260920T010000000Z-abc-defg-hij-run1"/,
    );
    assert.match(html, /data-directory="live-1" disabled/);
    assert.equal(html.includes("sk-"), false);
  });
});

describe("teammate seats through the portal (UN-285 S1)", () => {
  it("renders the seat control for every state and escapes the alias", () => {
    const teammate = { alias: "Eric <b>", role: "analyst", tools: [], color: "amber", meetings: 0 };
    const idle = renderSeatControl(teammate, null);
    assert.match(idle, /data-form="seat" data-alias="Eric &lt;b&gt;"/);
    assert.match(idle, /Bring into meeting/);
    const asking = renderSeatControl(teammate, {
      alias: "Eric <b>",
      status: "asking",
      meetingCode: "abc-defg-hij",
    });
    assert.match(asking, /asking to join/);
    assert.match(asking, /data-action="seat-leave"/);
    assert.equal(asking.includes("Bring into meeting"), false);
    const failed = renderSeatControl(teammate, {
      alias: "Eric <b>",
      status: "failed",
      lastError: "start: Chrome not found",
    });
    assert.match(failed, /could not join: start: Chrome not found/);
    assert.equal(renderSeatControl(teammate, null, { available: false }), "");
    const page = renderTeammatesPage({
      teammates: [teammate],
      catalogue: TOOL_CATALOGUE,
      seats: [{ alias: "eric <b>", status: "in_meeting", meetingCode: "abc-defg-hij" }],
    });
    assert.match(page, /in the meeting/);
  });

  it("drives the seat manager from the API and reports when seats are unavailable", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "un285-api-"));
    const calls = [];
    const fakeSeats = {
      list: () => [{ alias: "John", status: "asking", meetingCode: "abc-defg-hij" }],
      join: async (input) => {
        calls.push(["join", input]);
        return input.meetingCode === "abc-defg-hij"
          ? { ok: true, seat: { alias: input.alias, status: "asking" } }
          : { ok: false, errors: ["meetingCode: use the xxx-xxxx-xxx form from the Meet link."] };
      },
      leave: async (alias) => {
        calls.push(["leave", alias]);
        return { ok: true, seat: { alias, status: "stopped" } };
      },
      refresh: async (alias) => {
        calls.push(["refresh", alias]);
        return { ok: true, seat: { alias, status: "in_meeting" } };
      },
    };
    const make = (seats) =>
      createServer(async (request, response) => {
        const pathname = new URL(request.url, "http://127.0.0.1").pathname;
        const handled = await handlePortalRequest(request, response, {
          pathname,
          projectRoot,
          meetingsRoot: "meetings",
          portalRoot: "dashboard",
          records: () => [],
          seats,
        });
        if (!handled) {
          response.writeHead(404);
          response.end();
        }
      });
    const withSeats = make(fakeSeats);
    await new Promise((done) => withSeats.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${withSeats.address().port}`;
    try {
      const snapshot = await (await fetch(`${url}/api/portal`)).json();
      assert.equal(snapshot.seatsAvailable, true);
      assert.equal(snapshot.seats[0].alias, "John");
      const post = (body) =>
        fetch(`${url}/api/teammates/John/seat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      assert.equal((await post({ action: "join", meetingCode: "abc-defg-hij" })).status, 200);
      assert.equal((await post({ action: "join", meetingCode: "nope" })).status, 400);
      assert.equal((await post({ action: "leave" })).status, 200);
      assert.equal((await post({ action: "refresh" })).status, 200);
      assert.equal((await post({ action: "dance" })).status, 400);
      assert.deepEqual(
        calls.map((c) => c[0]),
        ["join", "join", "leave", "refresh"],
      );
    } finally {
      withSeats.close();
    }
    const without = make(null);
    await new Promise((done) => without.listen(0, "127.0.0.1", done));
    try {
      const base = `http://127.0.0.1:${without.address().port}`;
      assert.equal((await (await fetch(`${base}/api/portal`)).json()).seatsAvailable, false);
      const refused = await fetch(`${base}/api/teammates/John/seat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "join", meetingCode: "abc-defg-hij" }),
      });
      assert.equal(refused.status, 501);
    } finally {
      without.close();
    }
  });
});
