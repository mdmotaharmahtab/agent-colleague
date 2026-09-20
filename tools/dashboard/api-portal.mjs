/* global process, Buffer */
// Portal requests for the dashboard server (UN-284): read the portal snapshot,
// create or edit a teammate, remove a teammate, move a meeting record to the
// trash. Loopback only; the server already refuses foreign Host headers.
//
// Writes are POST with a JSON body. A browser page from another site cannot
// send one: JSON bodies need a CORS preflight, and this server never answers
// one. We still check the Origin header when a browser sends it, so only the
// dashboard's own pages can change anything.

import {
  DEFAULT_MEETING_RECORD_ROOT,
  isSafeDirectoryName,
  readMeetingRecord,
} from "../action-eval/sidecar/meeting-record.mjs";
import {
  DEFAULT_PORTAL_ROOT,
  portalSnapshot,
  readTeammates,
  removeTeammate,
  trashMeetingRecord,
  upsertTeammate,
} from "./store.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function json(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`${JSON.stringify(payload)}\n`);
}

function originAllowed(request) {
  const origin = request.headers.origin;
  // Same-origin fetches and local command-line tools send no Origin; on a
  // loopback-only server that is accepted on purpose. A browser page from
  // another site always sends one, and it will not match.
  if (typeof origin !== "string" || !origin) return true;
  const host = String(request.headers.host || "");
  return origin === `http://${host}`;
}

// A malformed percent-escape must be a 404, never an exception (review R1).
export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function readJsonBody(request) {
  return new Promise((resolvePromise, reject) => {
    const type = String(request.headers["content-type"] || "");
    if (!/^application\/json\b/i.test(type)) {
      reject(Object.assign(new Error("json_body_required"), { status: 415 }));
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk) => {
      if (tooLarge) return; // keep draining so the 413 can still be written (R3)
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error("body_too_large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolvePromise(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("json_invalid"), { status: 400 }));
      }
    });
    request.on("error", (error) => reject(Object.assign(error, { status: 400 })));
  });
}

/**
 * Handle a portal request. Returns true when the request was answered here,
 * false when it belongs to another part of the server.
 */
export async function handlePortalRequest(
  request,
  response,
  {
    pathname,
    projectRoot = process.cwd(),
    meetingsRoot = DEFAULT_MEETING_RECORD_ROOT,
    portalRoot = DEFAULT_PORTAL_ROOT,
    records = () => [],
    extensionVersion = null,
    seats = null,
  } = {},
) {
  const options = { projectRoot, meetingsRoot, portalRoot };
  const snapshot = () => ({
    ...portalSnapshot({ ...options, records: records(), extensionVersion }),
    // UN-285: which teammates currently sit in a meeting from their own window.
    seats: seats ? seats.list() : [],
    seatsAvailable: Boolean(seats),
  });

  if (request.method === "GET" && pathname === "/api/portal") {
    json(response, 200, snapshot());
    return true;
  }
  if (request.method !== "POST") return false;
  const teammateRemove = pathname.match(/^\/api\/teammates\/([^/]+)\/remove$/);
  const teammateSeat = pathname.match(/^\/api\/teammates\/([^/]+)\/seat$/);
  const meetingRemove = pathname.match(/^\/api\/meetings\/([^/]+)\/remove$/);
  if (pathname !== "/api/teammates" && !teammateRemove && !teammateSeat && !meetingRemove) {
    return false;
  }

  if (!originAllowed(request)) {
    json(response, 403, {
      ok: false,
      errors: ["origin: only the dashboard's own pages may change settings."],
    });
    return true;
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    json(response, error.status || 400, { ok: false, errors: [String(error.message)] });
    return true;
  }
  if (pathname === "/api/teammates") {
    const result = upsertTeammate(body, { projectRoot, root: portalRoot });
    json(response, result.ok ? 200 : 400, result.ok ? { ...result, portal: snapshot() } : result);
    return true;
  }
  if (teammateSeat) {
    // UN-285 S1: bring a teammate into a meeting from its own seat, or take it out.
    const alias = safeDecode(teammateSeat[1]);
    if (alias === null) {
      json(response, 404, { ok: false, errors: ["alias: not a valid name."] });
      return true;
    }
    if (!seats) {
      json(response, 501, {
        ok: false,
        errors: ["seats: this helper was started without teammate seats."],
      });
      return true;
    }
    const action = String(body?.action || "");
    let result;
    if (action === "join") {
      // The seat knocks under its Google account's name; tell the door-opener.
      const teammate = readTeammates({ projectRoot, root: portalRoot }).find(
        (entry) => entry.alias.toLowerCase() === alias.toLowerCase(),
      );
      result = await seats.join({
        alias,
        meetingCode: body?.meetingCode,
        accountName: teammate?.accountName || null,
      });
    } else if (action === "leave") result = await seats.leave(alias);
    else if (action === "refresh") result = await seats.refresh(alias);
    else result = { ok: false, errors: ["action: one of join, leave, refresh."] };
    json(response, result.ok ? 200 : 400, result.ok ? { ...result, portal: snapshot() } : result);
    return true;
  }
  if (teammateRemove) {
    const alias = safeDecode(teammateRemove[1]);
    if (alias === null) {
      json(response, 404, { ok: false, errors: ["alias: not a valid name."] });
      return true;
    }
    const result = removeTeammate(alias, { projectRoot, root: portalRoot });
    json(response, result.ok ? 200 : 400, result.ok ? { ...result, portal: snapshot() } : result);
    return true;
  }
  const directoryName = safeDecode(meetingRemove[1]);
  if (directoryName === null || !isSafeDirectoryName(directoryName)) {
    json(response, 404, { ok: false, errors: ["meeting: not a valid name."] });
    return true;
  }
  // A meeting still being recorded stays where the helper is writing it (R10).
  const record = readMeetingRecord({ projectRoot, root: meetingsRoot, directoryName });
  if (record?.status === "recording") {
    json(response, 409, { ok: false, errors: ["meeting: still recording; stop it first."] });
    return true;
  }
  const result = trashMeetingRecord({ projectRoot, meetingsRoot, directoryName });
  json(response, result.ok ? 200 : 400, result);
  return true;
}
