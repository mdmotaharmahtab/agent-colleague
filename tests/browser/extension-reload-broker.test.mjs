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
  EXTENSION_RELOAD_BROKER_HOST,
  EXTENSION_RELOAD_BROKER_PATH,
  EXTENSION_RELOAD_BROKER_PORT,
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
