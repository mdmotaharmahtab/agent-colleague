import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import process from "node:process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXTENSION_RELOAD_BROKER_HOST = "127.0.0.1";
export const EXTENSION_RELOAD_BROKER_PORT = 43128;
export const EXTENSION_RELOAD_BROKER_PATH = "/v1/extension-reload-target";
export const APPROVED_ACTION_FIXTURE_PATH = "/v1/approved-action-fixture.wav";
export const APPROVED_ACTION_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-natural-named-fixture-v1/sprint-meeting-natural-named.wav";
export const APPROVED_ACTION_FIXTURE_SHA256 =
  "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
export const APPROVED_SUMMARY_FIXTURE_PATH = "/v1/approved-summary-fixture.wav";
export const APPROVED_SUMMARY_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-natural-summary-fixture-v1/sprint-meeting-natural-summary.wav";
export const APPROVED_SUMMARY_FIXTURE_SHA256 =
  "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8";
export const APPROVED_UN276_SPENDING_FIXTURE_PATH = "/v1/approved-un276-spending-fixture.wav";
export const APPROVED_UN276_SPENDING_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-276-spending-fixture-v1/spending-model-meeting-local-sapi.wav";
export const APPROVED_UN276_SPENDING_FIXTURE_SHA256 =
  "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0";
// Candidate natural John-alias fixture (attempt 2). Perceptual listening QA has
// not accepted these bytes, so the route only makes the candidate reachable; it
// is not milestone acceptance evidence.
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH =
  "/v1/approved-un276-natural-spending-fixture.wav";
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-276-natural-spending-v1/attempt-2/un276-natural-spending.wav";
export const APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256 =
  "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2";
export const APPROVED_GENERAL_MEETING_FIXTURE_PATH = "/v1/approved-general-meeting-fixture.wav";
export const APPROVED_GENERAL_MEETING_FIXTURE_RELATIVE_PATH =
  ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/dialogue.wav";
export const APPROVED_GENERAL_MEETING_FIXTURE_SHA256 =
  "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20";
export const APPROVED_ACTIVATION_FIXTURES = Object.freeze({
  "/v1/approved-activation-named-resolved-fixture.wav": Object.freeze({
    fixtureId: "activation-named-resolved-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/named-resolved.wav",
    expectedSha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
  }),
  "/v1/approved-activation-ambient-committed-fixture.wav": Object.freeze({
    fixtureId: "activation-ambient-committed-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/ambient-committed.wav",
    expectedSha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
  }),
  "/v1/approved-activation-named-unresolved-fixture.wav": Object.freeze({
    fixtureId: "activation-named-unresolved-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/named-unresolved.wav",
    expectedSha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
  }),
  "/v1/approved-activation-non-action-fixture.wav": Object.freeze({
    fixtureId: "activation-non-action-bundle-v1",
    relativePath: ".local/evidence/UN-007-activation-scenarios-v1/non-action-bundle.wav",
    expectedSha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
  }),
});
// Each named approved fixture keeps its own fixed path, its own default source
// path and SHA-256 pin, and its own option overrides for tests.
const NAMED_APPROVED_FIXTURES = Object.freeze({
  [APPROVED_ACTION_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedFixtureRelativePath",
    sha256Option: "approvedFixtureSha256",
    relativePath: APPROVED_ACTION_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_ACTION_FIXTURE_SHA256,
  }),
  [APPROVED_SUMMARY_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedSummaryFixtureRelativePath",
    sha256Option: "approvedSummaryFixtureSha256",
    relativePath: APPROVED_SUMMARY_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_SUMMARY_FIXTURE_SHA256,
  }),
  [APPROVED_UN276_SPENDING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedUn276SpendingFixtureRelativePath",
    sha256Option: "approvedUn276SpendingFixtureSha256",
    relativePath: APPROVED_UN276_SPENDING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_UN276_SPENDING_FIXTURE_SHA256,
  }),
  [APPROVED_UN276_NATURAL_SPENDING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedUn276NaturalSpendingFixtureRelativePath",
    sha256Option: "approvedUn276NaturalSpendingFixtureSha256",
    relativePath: APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256,
  }),
  [APPROVED_GENERAL_MEETING_FIXTURE_PATH]: Object.freeze({
    relativePathOption: "approvedGeneralMeetingFixtureRelativePath",
    sha256Option: "approvedGeneralMeetingFixtureSha256",
    relativePath: APPROVED_GENERAL_MEETING_FIXTURE_RELATIVE_PATH,
    expectedSha256: APPROVED_GENERAL_MEETING_FIXTURE_SHA256,
  }),
});
const MAX_FIXTURE_BYTES = 24 * 1024 * 1024;

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const markerImplementationUrl = new URL(
  "../../scripts/extension-reload-marker.mjs",
  import.meta.url,
);
const markerImplementationPath = fileURLToPath(markerImplementationUrl);

async function importMarkerImplementation(url) {
  return import(url);
}

async function currentMarkerInspector(options) {
  if (options.inspectMarker) return options.inspectMarker;
  const bytes = await (options.readMarkerImplementation || readFile)(markerImplementationPath);
  const revision = createHash("sha256").update(bytes).digest("hex");
  const load = options.importMarkerImplementation || importMarkerImplementation;
  const implementation = await load(`${markerImplementationUrl.href}?revision=${revision}`);
  if (typeof implementation?.inspectExtensionReloadMarker !== "function") {
    throw new Error("marker_inspector_unavailable");
  }
  return implementation.inspectExtensionReloadMarker;
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function sendBytes(response, bytes, sha256) {
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-length": bytes.length,
    "content-type": "audio/wav",
    "x-content-type-options": "nosniff",
    "x-usefulnote-sha256": sha256,
  });
  response.end(bytes);
}

async function approvedFixture(root, { relativePath, expectedSha256, readFixture }) {
  const fixturePath = resolve(root, relativePath);
  const bytes = await (readFixture || readFile)(fixturePath);
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 44 ||
    bytes.length > MAX_FIXTURE_BYTES ||
    bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
    bytes.subarray(8, 12).toString("ascii") !== "WAVE" ||
    createHash("sha256").update(bytes).digest("hex") !== expectedSha256
  ) {
    return null;
  }
  return { bytes, sha256: expectedSha256 };
}

export function createExtensionReloadBroker(options = {}) {
  const root = resolve(options.projectRoot || projectRoot);
  return createServer((request, response) => {
    void (async () => {
      if (request.method !== "GET") {
        sendJson(response, 405, { schemaVersion: 1, ok: false, error: "method_not_allowed" });
        return;
      }
      const named = NAMED_APPROVED_FIXTURES[request.url];
      const defaultFixtureSpec = named
        ? {
            relativePath: options[named.relativePathOption] || named.relativePath,
            expectedSha256: options[named.sha256Option] || named.expectedSha256,
            readFixture: options.readFixture,
          }
        : APPROVED_ACTIVATION_FIXTURES[request.url] || null;
      const override = options.fixtureOverrides?.[request.url];
      const fixtureSpec = defaultFixtureSpec
        ? {
            ...defaultFixtureSpec,
            ...(override || {}),
            readFixture: options.readFixture,
          }
        : null;
      if (fixtureSpec) {
        try {
          const fixture = await approvedFixture(root, fixtureSpec);
          if (!fixture) throw new Error("fixture_not_ready");
          sendBytes(response, fixture.bytes, fixture.sha256);
        } catch {
          sendJson(response, 409, {
            schemaVersion: 1,
            ok: false,
            error: "approved_fixture_not_ready",
          });
        }
        return;
      }
      if (request.url !== EXTENSION_RELOAD_BROKER_PATH) {
        sendJson(response, 404, { schemaVersion: 1, ok: false, error: "not_found" });
        return;
      }
      try {
        const inspectMarker = await currentMarkerInspector(options);
        const marker = await inspectMarker(root);
        if (!marker?.matches || !/^sha256:[a-f0-9]{64}$/.test(marker.marker || "")) {
          sendJson(response, 409, {
            schemaVersion: 1,
            ok: false,
            error: "source_marker_not_ready",
          });
          return;
        }
        sendJson(response, 200, {
          schemaVersion: 1,
          ok: true,
          targetSourceMarker: marker.marker,
        });
      } catch {
        sendJson(response, 409, {
          schemaVersion: 1,
          ok: false,
          error: "source_marker_not_ready",
        });
      }
    })();
  });
}

export async function startExtensionReloadBroker(options = {}) {
  const server = createExtensionReloadBroker(options);
  const port = options.port ?? EXTENSION_RELOAD_BROKER_PORT;
  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, EXTENSION_RELOAD_BROKER_HOST, () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  return server;
}

async function stopServer(server) {
  await new Promise((resolveStopped, rejectStopped) => {
    server.close((error) => (error ? rejectStopped(error) : resolveStopped()));
  });
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const server = await startExtensionReloadBroker();
  process.stdout.write(
    `UsefulNote extension reload broker listening on http://${EXTENSION_RELOAD_BROKER_HOST}:${EXTENSION_RELOAD_BROKER_PORT}${EXTENSION_RELOAD_BROKER_PATH}\n`,
  );
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    await stopServer(server);
    process.stdout.write(`UsefulNote extension reload broker stopped after ${signal}\n`);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
}
