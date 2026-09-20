/* global process, console, Buffer, URL, setInterval, clearInterval */
// The dashboard's web server. Runs on this machine only (127.0.0.1) and does
// three things: serves the files under app/, answers a read-only JSON API over
// the meeting records the helper wrote, and streams new events for a meeting
// that is still recording (server-sent events, so the page updates live).
//
// How to read this file: `createDashboardServer` builds a Node http server;
// `handle` looks at the URL and picks one of the three jobs; everything below
// it is a small helper for one job. No writes, no secrets, no network beyond
// loopback.

import { createReadStream, existsSync, readFileSync, statSync, watch } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MEETING_RECORD_ROOT,
  isSafeDirectoryName,
  listMeetingRecords,
  readMeetingRecord,
} from "../action-eval/sidecar/meeting-record.mjs";
import { handlePortalRequest, safeDecode } from "./api-portal.mjs";

export const DASHBOARD_HOST = "127.0.0.1";
export const DASHBOARD_PORT = 43129;

const APP_ROOT = resolve(fileURLToPath(new URL("./app/", import.meta.url)));
const PROJECT_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CONTENT_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
});
// Only the machine's own browser may read meeting records: a web page that
// rebinds its hostname to 127.0.0.1 arrives with its own Host header (review R10).
const ALLOWED_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** The plugin's version from its manifest, for the Plugins tab. Never throws. */
function readExtensionVersion(projectRoot) {
  try {
    const manifest = JSON.parse(
      readFileSync(join(projectRoot, "extension", "manifest.json"), "utf8"),
    );
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

/** Teammates seen in records (the Teammates page itself reads the portal store). */
export function teammatesFromRecords(records) {
  const byAlias = new Map();
  for (const record of records) {
    const alias = record.teammate?.alias;
    if (!alias) continue;
    const entry = byAlias.get(alias) || {
      alias,
      role: record.teammate.role || null,
      description: "Joins your meetings, keeps the work honest, confirms each save.",
      tools: [],
      meetings: 0,
    };
    entry.meetings += 1;
    for (const action of record.actions || []) {
      if (action.name && !entry.tools.includes(action.name)) entry.tools.push(action.name);
    }
    byAlias.set(alias, entry);
  }
  return [...byAlias.values()];
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function notFound(response) {
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("Not found");
}

function serveStatic(pathname, response) {
  const relative = pathname === "/" ? "/index.html" : pathname;
  const target = normalize(join(APP_ROOT, relative));
  if (!target.startsWith(APP_ROOT) || !existsSync(target) || !statSync(target).isFile()) {
    return notFound(response);
  }
  response.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(target)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  createReadStream(target).pipe(response);
}

/**
 * Stream "an event was appended" notices for one meeting. The page fetches the
 * refreshed record on each notice, so the stream itself carries no content.
 */
function streamEvents(directoryName, options, response) {
  const eventsPath = resolve(options.projectRoot, options.root, directoryName, "events.jsonl");
  if (!existsSync(eventsPath)) return notFound(response);
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  response.write(`event: hello\ndata: ${JSON.stringify({ directoryName })}\n\n`);
  let lastSize = statSync(eventsPath).size;
  let watcher = null;
  const tick = () => {
    try {
      const size = statSync(eventsPath).size;
      if (size !== lastSize) {
        lastSize = size;
        response.write(`data: ${JSON.stringify({ size, at: Date.now() })}\n\n`);
      }
    } catch {
      // The directory may be mid-write; the next tick retries.
    }
  };
  try {
    watcher = watch(eventsPath, tick);
  } catch {
    watcher = null;
  }
  const poll = setInterval(tick, 2000);
  const keepAlive = setInterval(() => response.write(": keep-alive\n\n"), 15_000);
  response.on("close", () => {
    clearInterval(poll);
    clearInterval(keepAlive);
    watcher?.close();
  });
}

export function createDashboardServer({
  root = DEFAULT_MEETING_RECORD_ROOT,
  projectRoot = PROJECT_ROOT,
  settings = null,
  seats = null,
} = {}) {
  const options = { root, projectRoot };
  void settings;
  async function handle(request, response) {
    const url = new URL(request.url || "/", `http://${DASHBOARD_HOST}`);
    const pathname = url.pathname;
    if (!ALLOWED_HOST_RE.test(String(request.headers.host || ""))) {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      return response.end("The dashboard answers only to this machine's own browser.\n");
    }
    // Portal pages (UN-284): teammates, customize, settings. The only writes
    // this server accepts live there, as JSON POSTs from its own pages.
    const handled = await handlePortalRequest(request, response, {
      pathname,
      projectRoot,
      meetingsRoot: root,
      records: () => listMeetingRecords(options),
      // Read per request so a plugin update shows without a restart (R20).
      extensionVersion: readExtensionVersion(projectRoot),
      seats,
    });
    if (handled) return undefined;
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET" });
      return response.end();
    }
    if (pathname === "/api/meetings") {
      const meetings = listMeetingRecords(options);
      return json(response, 200, { meetings, teammates: teammatesFromRecords(meetings) });
    }
    const match = pathname.match(/^\/api\/meetings\/([^/]+)(\/events)?$/);
    if (match) {
      const directoryName = safeDecode(match[1]);
      if (directoryName === null || !isSafeDirectoryName(directoryName)) return notFound(response);
      if (match[2]) return streamEvents(directoryName, options, response);
      const record = readMeetingRecord({ ...options, directoryName });
      return record ? json(response, 200, { directoryName, ...record }) : notFound(response);
    }
    if (pathname.startsWith("/api/")) return notFound(response);
    return serveStatic(pathname, response);
  }
  // The dashboard rides inside the helper program: a bad request must never
  // become an unhandled rejection that takes John's session down with it (R1).
  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      }
      response.end(
        `${JSON.stringify({ ok: false, errors: [String(error?.code || error?.name || "error")] })}\n`,
      );
    });
  });
  return server;
}

export function startDashboardServer({
  port = DASHBOARD_PORT,
  host = DASHBOARD_HOST,
  ...rest
} = {}) {
  const server = createDashboardServer(rest);
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolvePromise({ server, url: `http://${host}:${address.port}/` });
    });
  });
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  const { url } = await startDashboardServer();
  console.log(`UsefulNote dashboard at ${url}  (mock: ${url}?mock=1)`);
}
