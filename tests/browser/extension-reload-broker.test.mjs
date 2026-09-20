import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  APPROVED_ACTION_FIXTURE_PATH,
  APPROVED_ACTIVATION_FIXTURES,
  APPROVED_GENERAL_MEETING_FIXTURE_PATH,
  APPROVED_SUMMARY_FIXTURE_PATH,
  APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH,
  APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH,
  APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256,
  APPROVED_UN276_SPENDING_FIXTURE_PATH,
  DEMO_COMMAND_PATH,
  DEMO_CURRENT_PATH,
  DEMO_PHASES,
  DEMO_REPORT_PATH,
  DEMO_STATUS_PATH_PREFIX,
  EXTENSION_RELOAD_BROKER_HOST,
  EXTENSION_RELOAD_BROKER_PATH,
  EXTENSION_RELOAD_BROKER_PORT,
  MAX_DEMO_DETAIL_BYTES,
  MAX_DEMO_EVIDENCE_BYTES,
  SEAT_REQUESTS_PATH,
  SEAT_SESSION_COMMAND_TYPE,
  createDemoCommandStore,
  readSeatRequests,
  startExtensionReloadBroker,
} from "../../tools/browser/extension-reload-broker.mjs";

const VALID_MARKER = `sha256:${"a".repeat(64)}`;

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function urlFor(server, path = EXTENSION_RELOAD_BROKER_PATH) {
  const address = server.address();
  return `http://${EXTENSION_RELOAD_BROKER_HOST}:${address.port}${path}`;
}

test("reload broker binds only to loopback and returns only a validated target", async () => {
  const secret = "must-not-leave-inspector";
  const server = await startExtensionReloadBroker({
    port: 0,
    inspectMarker() {
      return {
        matches: true,
        marker: VALID_MARKER,
        embeddedMarkers: { secret },
        rawPrompt: secret,
      };
    },
  });
  try {
    assert.equal(EXTENSION_RELOAD_BROKER_PORT, 43128);
    assert.equal(EXTENSION_RELOAD_BROKER_PATH, "/v1/extension-reload-target");
    assert.equal(server.address().address, "127.0.0.1");

    const response = await fetch(urlFor(server));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await response.json();
    assert.deepEqual(payload, {
      schemaVersion: 1,
      ok: true,
      targetSourceMarker: VALID_MARKER,
    });
    assert.equal(JSON.stringify(payload).includes(secret), false);

    const missing = await fetch(urlFor(server, "/not-the-broker"));
    assert.equal(missing.status, 404);
    assert.equal("targetSourceMarker" in (await missing.json()), false);
  } finally {
    await closeServer(server);
  }
});

test("reload broker re-inspects on every request and withholds invalid or mid-edit markers", async () => {
  let inspections = 0;
  const server = await startExtensionReloadBroker({
    port: 0,
    inspectMarker() {
      inspections += 1;
      if (inspections === 1) return { matches: true, marker: VALID_MARKER };
      if (inspections === 2) return { matches: false, marker: VALID_MARKER };
      throw new Error("partially written source");
    },
  });
  try {
    assert.equal((await fetch(urlFor(server))).status, 200);
    const invalid = await fetch(urlFor(server));
    assert.equal(invalid.status, 409);
    assert.deepEqual(await invalid.json(), {
      schemaVersion: 1,
      ok: false,
      error: "source_marker_not_ready",
    });
    const midEdit = await fetch(urlFor(server));
    assert.equal(midEdit.status, 409);
    assert.equal("targetSourceMarker" in (await midEdit.json()), false);
    assert.equal(inspections, 3);
  } finally {
    await closeServer(server);
  }
});

test("reload broker loads the current marker implementation revision on every request", async () => {
  let sourceRevision = 0;
  const imports = [];
  const markers = [`sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`];
  const server = await startExtensionReloadBroker({
    port: 0,
    async readMarkerImplementation() {
      sourceRevision += 1;
      return Buffer.from(`marker implementation revision ${sourceRevision}`);
    },
    async importMarkerImplementation(url) {
      imports.push(url);
      const marker = markers[imports.length - 1];
      return {
        inspectExtensionReloadMarker() {
          return { matches: true, marker };
        },
      };
    },
  });
  try {
    assert.deepEqual(await (await fetch(urlFor(server))).json(), {
      schemaVersion: 1,
      ok: true,
      targetSourceMarker: markers[0],
    });
    assert.deepEqual(await (await fetch(urlFor(server))).json(), {
      schemaVersion: 1,
      ok: true,
      targetSourceMarker: markers[1],
    });
    assert.equal(imports.length, 2);
    assert.notEqual(imports[0], imports[1]);
    assert.match(imports[0], /\?revision=[a-f0-9]{64}$/);
    assert.match(imports[1], /\?revision=[a-f0-9]{64}$/);
  } finally {
    await closeServer(server);
  }
});

test("broker serves only the exact hash-bound approved WAV and rejects drift", async () => {
  const fixture = Buffer.alloc(44);
  fixture.write("RIFF", 0, "ascii");
  fixture.write("WAVE", 8, "ascii");
  const sha256 = createHash("sha256").update(fixture).digest("hex");
  let drifted = false;
  const server = await startExtensionReloadBroker({
    port: 0,
    approvedFixtureSha256: sha256,
    async readFixture() {
      if (!drifted) return fixture;
      const changed = Buffer.from(fixture);
      changed[20] = 1;
      return changed;
    },
  });
  try {
    const response = await fetch(urlFor(server, APPROVED_ACTION_FIXTURE_PATH));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "audio/wav");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-usefulnote-sha256"), sha256);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture);

    const queryVariant = await fetch(urlFor(server, `${APPROVED_ACTION_FIXTURE_PATH}?file=x`));
    assert.equal(queryVariant.status, 404);
    drifted = true;
    const changed = await fetch(urlFor(server, APPROVED_ACTION_FIXTURE_PATH));
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), {
      schemaVersion: 1,
      ok: false,
      error: "approved_fixture_not_ready",
    });
  } finally {
    await closeServer(server);
  }
});

test("broker keeps action and summary fixtures on separate fixed hash-bound paths", async () => {
  const action = Buffer.alloc(44);
  action.write("RIFF", 0, "ascii");
  action.write("WAVE", 8, "ascii");
  const summary = Buffer.from(action);
  summary[20] = 1;
  const actionSha256 = createHash("sha256").update(action).digest("hex");
  const summarySha256 = createHash("sha256").update(summary).digest("hex");
  const reads = [];
  const server = await startExtensionReloadBroker({
    port: 0,
    approvedFixtureRelativePath: "fixtures/action.wav",
    approvedFixtureSha256: actionSha256,
    approvedSummaryFixtureRelativePath: "fixtures/summary.wav",
    approvedSummaryFixtureSha256: summarySha256,
    async readFixture(path) {
      reads.push(path);
      return path.endsWith("summary.wav") ? summary : action;
    },
  });
  try {
    const actionResponse = await fetch(urlFor(server, APPROVED_ACTION_FIXTURE_PATH));
    const summaryResponse = await fetch(urlFor(server, APPROVED_SUMMARY_FIXTURE_PATH));
    assert.equal(actionResponse.headers.get("x-usefulnote-sha256"), actionSha256);
    assert.equal(summaryResponse.headers.get("x-usefulnote-sha256"), summarySha256);
    assert.deepEqual(Buffer.from(await actionResponse.arrayBuffer()), action);
    assert.deepEqual(Buffer.from(await summaryResponse.arrayBuffer()), summary);
    assert.equal(reads.filter((path) => path.endsWith("action.wav")).length, 1);
    assert.equal(reads.filter((path) => path.endsWith("summary.wav")).length, 1);
  } finally {
    await closeServer(server);
  }
});

test("broker keeps the UN-276 spending fixture on its own hash-bound path", async () => {
  const spending = Buffer.alloc(44);
  spending.write("RIFF", 0, "ascii");
  spending.write("WAVE", 8, "ascii");
  spending[20] = 7;
  const spendingSha256 = createHash("sha256").update(spending).digest("hex");
  const reads = [];
  const server = await startExtensionReloadBroker({
    port: 0,
    approvedUn276SpendingFixtureRelativePath: "fixtures/un276-spending.wav",
    approvedUn276SpendingFixtureSha256: spendingSha256,
    async readFixture(path) {
      reads.push(path);
      return spending;
    },
  });
  try {
    const response = await fetch(urlFor(server, APPROVED_UN276_SPENDING_FIXTURE_PATH));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-usefulnote-sha256"), spendingSha256);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), spending);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /fixtures[\\/]un276-spending\.wav$/);
  } finally {
    await closeServer(server);
  }
});

test("broker serves the UN-276 natural spending candidate on its own hash-bound path", async () => {
  assert.equal(
    APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH,
    "/v1/approved-un276-natural-spending-fixture.wav",
  );
  assert.notEqual(
    APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH,
    APPROVED_UN276_SPENDING_FIXTURE_PATH,
  );
  assert.equal(
    APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH,
    ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav",
  );
  assert.equal(
    APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256,
    "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2",
  );
  const natural = Buffer.alloc(44);
  natural.write("RIFF", 0, "ascii");
  natural.write("WAVE", 8, "ascii");
  natural[20] = 11;
  const naturalSha256 = createHash("sha256").update(natural).digest("hex");
  const reads = [];
  let drifted = false;
  const server = await startExtensionReloadBroker({
    port: 0,
    approvedUn276NaturalSpendingFixtureRelativePath: "fixtures/un276-natural-spending.wav",
    approvedUn276NaturalSpendingFixtureSha256: naturalSha256,
    async readFixture(path) {
      reads.push(path);
      if (!drifted) return natural;
      const changed = Buffer.from(natural);
      changed[20] = 12;
      return changed;
    },
  });
  try {
    const response = await fetch(urlFor(server, APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "audio/wav");
    assert.equal(response.headers.get("x-usefulnote-sha256"), naturalSha256);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), natural);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /fixtures[\\/]un276-natural-spending\.wav$/);

    const queryVariant = await fetch(
      urlFor(server, `${APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH}?attempt=1`),
    );
    assert.equal(queryVariant.status, 404);

    drifted = true;
    const changed = await fetch(urlFor(server, APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH));
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), {
      schemaVersion: 1,
      ok: false,
      error: "approved_fixture_not_ready",
    });
  } finally {
    await closeServer(server);
  }
});

test("broker serves the approved general-meeting fixture on a separate hash-bound path", async () => {
  const conversation = Buffer.alloc(44);
  conversation.write("RIFF", 0, "ascii");
  conversation.write("WAVE", 8, "ascii");
  conversation[20] = 9;
  const conversationSha256 = createHash("sha256").update(conversation).digest("hex");
  const reads = [];
  const server = await startExtensionReloadBroker({
    port: 0,
    approvedGeneralMeetingFixtureRelativePath: "fixtures/general-meeting.wav",
    approvedGeneralMeetingFixtureSha256: conversationSha256,
    async readFixture(path) {
      reads.push(path);
      return conversation;
    },
  });
  try {
    const response = await fetch(urlFor(server, APPROVED_GENERAL_MEETING_FIXTURE_PATH));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-usefulnote-sha256"), conversationSha256);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), conversation);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /fixtures[\\/]general-meeting\.wav$/);

    const queryVariant = await fetch(
      urlFor(server, `${APPROVED_GENERAL_MEETING_FIXTURE_PATH}?fixture=other`),
    );
    assert.equal(queryVariant.status, 404);
  } finally {
    await closeServer(server);
  }
});

test("broker exposes every rendered activation fixture only on its approved fixed path", async () => {
  const byFilename = new Map();
  const fixtureOverrides = {};
  let index = 0;
  for (const path of Object.keys(APPROVED_ACTIVATION_FIXTURES)) {
    const bytes = Buffer.alloc(44);
    bytes.write("RIFF", 0, "ascii");
    bytes.write("WAVE", 8, "ascii");
    bytes[20] = ++index;
    const relativePath = `fixtures/activation-${index}.wav`;
    byFilename.set(`activation-${index}.wav`, bytes);
    fixtureOverrides[path] = {
      relativePath,
      expectedSha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  const server = await startExtensionReloadBroker({
    port: 0,
    fixtureOverrides,
    async readFixture(path) {
      return byFilename.get(path.split(/[\\/]/).at(-1));
    },
  });
  try {
    for (const [path, override] of Object.entries(fixtureOverrides)) {
      const response = await fetch(urlFor(server, path));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-usefulnote-sha256"), override.expectedSha256);
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        byFilename.get(override.relativePath.split("/").at(-1)),
      );
    }
  } finally {
    await closeServer(server);
  }
});

// ---------------------------------------------------------------------------
// UN-281 demo command channel
// ---------------------------------------------------------------------------

function demoCommandBody(overrides = {}) {
  return {
    taskKind: "safe_local_tools",
    fixtureId: "un276-natural-spending-v1",
    engineSetting: "openai-live-delegated",
    meetingCode: null,
    playbackGraceMs: 20000,
    stopTimeoutMs: 300000,
    ...overrides,
  };
}

async function postJson(server, path, body) {
  const response = await fetch(urlFor(server, path), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json() };
}

async function getJson(server, path) {
  const response = await fetch(urlFor(server, path));
  return {
    status: response.status,
    payload: response.status === 204 ? null : await response.json(),
  };
}

test("demo channel accepts one bounded command and reports it to the poller", async () => {
  let identifier = 0;
  const server = await startExtensionReloadBroker({
    port: 0,
    now: () => Date.parse("2026-09-15T00:00:00.000Z"),
    newCommandId: () => `command-${++identifier}`,
  });
  try {
    assert.equal(DEMO_COMMAND_PATH, "/v1/demo-command");
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).status, 204);

    const created = await postJson(
      server,
      DEMO_COMMAND_PATH,
      demoCommandBody({ meetingCode: "abc-defg-hij" }),
    );
    assert.equal(created.status, 201);
    assert.equal(created.payload.commandId, "command-1");
    assert.equal(created.payload.requestedAt, "2026-09-15T00:00:00.000Z");

    const pending = await getJson(server, DEMO_COMMAND_PATH);
    assert.equal(pending.status, 200);
    assert.equal(pending.payload.type, "run_demo");
    assert.equal(pending.payload.commandId, "command-1");
    assert.equal(pending.payload.meetingCode, "abc-defg-hij");
    assert.equal(pending.payload.fixtureId, "un276-natural-spending-v1");
    assert.equal(pending.payload.engineSetting, "openai-live-delegated");
    assert.equal(pending.payload.playbackGraceMs, 20000);
    assert.equal(pending.payload.stopTimeoutMs, 300000);

    // A second command is refused while the first is unfinished.
    const second = await postJson(server, DEMO_COMMAND_PATH, demoCommandBody());
    assert.equal(second.status, 409);
    assert.equal(second.payload.error, "demo_command_active");

    // Claiming removes it from the poll queue.
    const claimed = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-1",
      phase: "claimed",
      at: "2026-09-15T00:00:05.000Z",
    });
    assert.equal(claimed.status, 200);
    assert.deepEqual(claimed.payload, { schemaVersion: 1, ok: true });
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).status, 204);
  } finally {
    await closeServer(server);
  }
});

test("demo channel rejects out-of-bounds command fields", async () => {
  const server = await startExtensionReloadBroker({ port: 0 });
  try {
    const cases = [
      [demoCommandBody({ taskKind: "not valid!" }), "invalid_taskKind"],
      [demoCommandBody({ fixtureId: "x".repeat(65) }), "invalid_fixtureId"],
      [demoCommandBody({ engineSetting: 7 }), "invalid_engineSetting"],
      [demoCommandBody({ meetingCode: "ABC-DEFG-HIJ" }), "invalid_meetingCode"],
      [demoCommandBody({ meetingCode: "abcdefghij" }), "invalid_meetingCode"],
      [demoCommandBody({ playbackGraceMs: -1 }), "invalid_playbackGraceMs"],
      [demoCommandBody({ stopTimeoutMs: 9000000 }), "invalid_stopTimeoutMs"],
    ];
    for (const [body, error] of cases) {
      const response = await postJson(server, DEMO_COMMAND_PATH, body);
      assert.equal(response.status, 400, `${error} should be rejected`);
      assert.equal(response.payload.error, error);
    }
    // No rejected command occupies the single slot.
    assert.equal((await postJson(server, DEMO_COMMAND_PATH, demoCommandBody())).status, 201);
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).payload.meetingCode, null);
  } finally {
    await closeServer(server);
  }
});

test("demo channel expires an unclaimed command after ten minutes", async () => {
  let clock = Date.parse("2026-09-15T00:00:00.000Z");
  let identifier = 0;
  const server = await startExtensionReloadBroker({
    port: 0,
    now: () => clock,
    newCommandId: () => `command-${++identifier}`,
  });
  try {
    await postJson(server, DEMO_COMMAND_PATH, demoCommandBody());
    clock += 9 * 60 * 1000;
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).status, 200);

    clock += 2 * 60 * 1000;
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).status, 204);
    const status = await getJson(server, `${DEMO_STATUS_PATH_PREFIX}command-1`);
    assert.equal(status.status, 200);
    assert.equal(status.payload.final.phase, "failed");
    assert.equal(status.payload.final.detail.reason, "not_claimed");
    assert.equal(status.payload.command.finalPhase, "failed");

    // The slot is free again.
    const next = await postJson(server, DEMO_COMMAND_PATH, demoCommandBody());
    assert.equal(next.status, 201);
    assert.equal(next.payload.commandId, "command-2");

    // Reports for an expired command are refused.
    const late = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-1",
      phase: "claimed",
      at: new Date(clock).toISOString(),
    });
    assert.equal(late.status, 409);
    assert.equal(late.payload.error, "command_already_final");
  } finally {
    await closeServer(server);
  }
});

test("demo channel keeps report order, bounds payloads, and closes on a final phase", async () => {
  const server = await startExtensionReloadBroker({
    port: 0,
    newCommandId: () => "command-order",
  });
  try {
    await postJson(server, DEMO_COMMAND_PATH, demoCommandBody());
    const phases = [
      "claimed",
      "meeting_created",
      "tabs_ready",
      "joined",
      "prepared",
      "listener_reseat",
      "started",
      "playing",
      "playback_complete",
      "stopped",
    ];
    let second = 0;
    for (const phase of phases) {
      const response = await postJson(server, DEMO_REPORT_PATH, {
        commandId: "command-order",
        phase,
        at: new Date(Date.parse("2026-09-15T00:00:00.000Z") + ++second * 1000).toISOString(),
        detail: { note: phase },
      });
      assert.equal(response.status, 200, `${phase} should be accepted`);
    }

    assert.deepEqual(DEMO_PHASES.slice(0, 10), phases);

    const unknownPhase = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "teleported",
      at: "2026-09-15T00:00:20.000Z",
    });
    assert.equal(unknownPhase.status, 400);
    assert.equal(unknownPhase.payload.error, "invalid_phase");

    const unknownCommand = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-nope",
      phase: "claimed",
      at: "2026-09-15T00:00:20.000Z",
    });
    assert.equal(unknownCommand.status, 404);
    assert.equal(unknownCommand.payload.error, "unknown_command");

    const badTime = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "playing",
      at: "not-a-time",
    });
    assert.equal(badTime.status, 400);
    assert.equal(badTime.payload.error, "invalid_at");

    const earlyEvidence = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "playing",
      at: "2026-09-15T00:00:21.000Z",
      evidence: { meetingCode: "abc-defg-hij" },
    });
    assert.equal(earlyEvidence.status, 400);
    assert.equal(earlyEvidence.payload.error, "evidence_not_allowed");

    const hugeDetail = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "playing",
      at: "2026-09-15T00:00:22.000Z",
      detail: { blob: "x".repeat(MAX_DEMO_DETAIL_BYTES + 1) },
    });
    assert.equal(hugeDetail.status, 400);
    assert.equal(hugeDetail.payload.error, "invalid_detail");

    const hugeEvidence = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "complete",
      at: "2026-09-15T00:00:23.000Z",
      evidence: { blob: "x".repeat(MAX_DEMO_EVIDENCE_BYTES + 1) },
    });
    assert.equal(hugeEvidence.status, 400);
    assert.equal(hugeEvidence.payload.error, "invalid_evidence");

    const complete = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "complete",
      at: "2026-09-15T00:00:24.000Z",
      evidence: {
        meetingCode: "abc-defg-hij",
        chatMessages: [{ at: "2026-09-15T00:00:10.000Z", text: "hello", status: "delivered" }],
        workbook: { path: ".local/evidence/demo.xlsx", sha256: "a".repeat(64) },
      },
    });
    assert.equal(complete.status, 200);

    const after = await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-order",
      phase: "stopped",
      at: "2026-09-15T00:00:25.000Z",
    });
    assert.equal(after.status, 409);
    assert.equal(after.payload.error, "command_already_final");

    const status = await getJson(server, `${DEMO_STATUS_PATH_PREFIX}command-order`);
    assert.equal(status.status, 200);
    assert.deepEqual(
      status.payload.reports.map((entry) => entry.phase),
      [...phases, "complete"],
    );
    assert.equal(status.payload.final.phase, "complete");
    assert.equal(status.payload.final.evidence.workbook.path, ".local/evidence/demo.xlsx");
    assert.equal(status.payload.command.claimedAt, "2026-09-15T00:00:01.000Z");

    const missing = await getJson(server, `${DEMO_STATUS_PATH_PREFIX}command-missing`);
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.error, "unknown_command");

    // A finished command frees the slot for the next run.
    assert.equal((await postJson(server, DEMO_COMMAND_PATH, demoCommandBody())).status, 201);
  } finally {
    await closeServer(server);
  }
});

test("demo channel refuses the wrong method and unparsable bodies", async () => {
  const server = await startExtensionReloadBroker({ port: 0 });
  try {
    const wrongMethod = await fetch(urlFor(server, DEMO_REPORT_PATH));
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).error, "method_not_allowed");

    const badJson = await fetch(urlFor(server, DEMO_COMMAND_PATH), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, "invalid_json");

    const empty = await fetch(urlFor(server, DEMO_COMMAND_PATH), { method: "POST" });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).error, "invalid_body");
  } finally {
    await closeServer(server);
  }
});

test("demo routes match on the pathname so a query string is not mistaken for a fixture", async () => {
  const server = await startExtensionReloadBroker({
    port: 0,
    newCommandId: () => "command-query",
  });
  try {
    const emptyQueue = await getJson(server, `${DEMO_COMMAND_PATH}?from=extension`);
    assert.equal(emptyQueue.status, 204);

    assert.equal(
      (await postJson(server, `${DEMO_COMMAND_PATH}?v=1`, demoCommandBody())).status,
      201,
    );
    const queued = await getJson(server, `${DEMO_COMMAND_PATH}?from=extension`);
    assert.equal(queued.status, 200);
    assert.equal(queued.payload.commandId, "command-query");

    const reported = await postJson(server, `${DEMO_REPORT_PATH}?attempt=1`, {
      commandId: "command-query",
      phase: "claimed",
      at: "2026-09-15T00:00:01.000Z",
      detail: { sourceMarker: `sha256:${"d".repeat(64)}` },
    });
    assert.equal(reported.status, 200);

    const status = await getJson(server, `${DEMO_STATUS_PATH_PREFIX}command-query?verbose=1`);
    assert.equal(status.status, 200);
    assert.equal(status.payload.reports[0].detail.sourceMarker, `sha256:${"d".repeat(64)}`);

    // A wrong method on a demo path with a query string still answers 405,
    // never the fixture handler's 404.
    const wrongMethod = await fetch(urlFor(server, `${DEMO_REPORT_PATH}?attempt=2`), {
      method: "PUT",
      body: "{}",
    });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await closeServer(server);
  }
});

test("the current-command view lets an operator see an in-flight run without the id", async () => {
  const server = await startExtensionReloadBroker({ port: 0, newCommandId: () => "command-live" });
  try {
    const idle = await getJson(server, DEMO_CURRENT_PATH);
    assert.equal(idle.status, 200);
    assert.equal(idle.payload.command, null);

    await postJson(server, DEMO_COMMAND_PATH, demoCommandBody());
    await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-live",
      phase: "claimed",
      at: "2026-09-15T00:00:01.000Z",
    });
    // Claimed means GET /v1/demo-command is empty, but a run is still in flight.
    assert.equal((await getJson(server, DEMO_COMMAND_PATH)).status, 204);
    const running = await getJson(server, DEMO_CURRENT_PATH);
    assert.equal(running.payload.command.commandId, "command-live");
    assert.equal(running.payload.command.claimedAt, "2026-09-15T00:00:01.000Z");
    assert.equal(running.payload.command.finalPhase, null);

    await postJson(server, DEMO_REPORT_PATH, {
      commandId: "command-live",
      phase: "failed",
      at: "2026-09-15T00:00:09.000Z",
      detail: { reason: "meeting_not_found" },
    });
    const done = await getJson(server, DEMO_CURRENT_PATH);
    assert.equal(done.payload.command.finalPhase, "failed");
  } finally {
    await closeServer(server);
  }
});

test("seat requests name only teammates that are still asking, read from the seats file", async () => {
  const seatsFile = JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-09-20T05:00:00.000Z",
    seats: [
      { alias: "John", status: "asking", meetingCode: "abc-defg-hij" },
      { alias: "Eric", status: "failed", meetingCode: "abc-defg-hij" },
      { alias: "Zed", status: "in_meeting", meetingCode: "abc-defg-hij" },
    ],
  });
  const fromFile = await readSeatRequests("C:/anywhere", async () => seatsFile);
  assert.deepEqual(fromFile, {
    updatedAt: "2026-09-20T05:00:00.000Z",
    asking: [{ alias: "John", meetingCode: "abc-defg-hij", accountName: null }],
    leaving: [],
  });
  const missing = await readSeatRequests("C:/anywhere", async () => {
    throw new Error("ENOENT");
  });
  assert.deepEqual(missing, { updatedAt: null, asking: [], leaving: [] });

  // Commands can be addressed to one seat; each addressee has its own slot.
  const store = createDemoCommandStore({ newCommandId: () => `cmd-${Math.random()}` });
  const base = { taskKind: "safe_local_tools", engineSetting: "openai-live-delegated" };
  const owner = store.submit({ ...base, fixtureId: "un276-natural-spending-v1" });
  const seat = store.submit({
    ...base,
    type: SEAT_SESSION_COMMAND_TYPE,
    seat: "john",
    meetingCode: "abc-defg-hij",
  });
  assert.notEqual(owner.commandId, seat.commandId);
  assert.equal(store.pending().commandId, owner.commandId);
  assert.equal(store.pending("john").commandId, seat.commandId);
  assert.equal(store.pending("john").fixtureId, null);
  assert.equal(store.pending("john").type, SEAT_SESSION_COMMAND_TYPE);
  assert.equal(store.pending("eric"), null);
  assert.throws(() => store.submit({ ...base, seat: "Bad Seat!" }), /invalid_seat/);
  assert.throws(() => store.submit({ ...base, type: "dance" }), /invalid_type/);
  assert.throws(() => store.submit({ ...base, type: SEAT_SESSION_COMMAND_TYPE }), /invalid_seat/);
  assert.throws(() => store.submit({ ...base, seat: "john" }), /demo_command_active/);
  // A seat that joins again replaces the session its earlier window left
  // unfinished; the owner's slot never does.
  const again = store.submit({
    ...base,
    type: SEAT_SESSION_COMMAND_TYPE,
    seat: "john",
    meetingCode: "abc-defg-hij",
    supersede: true,
  });
  assert.notEqual(again.commandId, seat.commandId);
  assert.equal(store.pending("john").commandId, again.commandId);
  assert.throws(
    () => store.submit({ ...base, fixtureId: "un276-natural-spending-v1", supersede: true }),
    /demo_command_active/,
  );

  const server = await startExtensionReloadBroker({
    port: 0,
    inspectMarker() {
      return { matches: true, marker: VALID_MARKER, embeddedMarkers: {} };
    },
  });
  try {
    const response = await fetch(urlFor(server, SEAT_REQUESTS_PATH));
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.ok(Array.isArray(payload.asking));
    const refused = await fetch(urlFor(server, SEAT_REQUESTS_PATH), { method: "POST" });
    assert.equal(refused.status, 405);
  } finally {
    await closeServer(server);
  }
});
