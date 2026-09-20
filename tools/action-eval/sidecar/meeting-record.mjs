/* global process, setTimeout, clearTimeout */
// One durable record per meeting, written by the sidecar while the session runs.
//
// The controller keeps only bounded in-memory windows (events, communications)
// because the extension relay has to stay small. The dashboard needs the whole
// meeting, so this module appends every envelope and every caption line to an
// append-only JSONL file as they happen and writes a summarised record.json at
// start (header), every couple of seconds while the meeting runs (so the
// dashboard can follow it live), and once more at stop or abort (complete).
// Everything is local: `<projectRoot>/.local/meetings/<startedAt>-<meetingCode>-<runId>/`.
//
// The recorder never throws into the controller: every write is wrapped, and a
// failure is remembered in `failures` and surfaced in the record.

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const MEETING_RECORD_SCHEMA_VERSION = 1;
export const DEFAULT_MEETING_RECORD_ROOT = ".local/meetings";
export const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

const MAX_CAPTION_LINES_PER_MESSAGE = 200;
const MAX_CAPTION_TEXT = 600;
const MAX_SPEAKER = 80;
const MAX_CAPTIONS_TOTAL = 20_000;
const MAX_PROVIDER_SEGMENTS = 40_000;
const MAX_EVENT_LINE_BYTES = 64 * 1024;
const DEFAULT_FLUSH_INTERVAL_MS = 2000;
const PROVIDER_FILL_WINDOW_MS = 4000;
// How many recent caption lines a refined caption may reach back over.
const CAPTION_REFINE_LOOKBACK = 8;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value, maximum) {
  let out = "";
  for (const character of String(value ?? "")) {
    const code = character.codePointAt(0);
    // Drop control characters except tab, newline, and carriage return.
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) continue;
    if (code === 127) continue;
    out += character;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, maximum);
}

function safeDirectoryPart(value, maximum = 40) {
  return String(value ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maximum);
}

function compactIso(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, "");
}

function localIsoDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Split a long stretch of heard speech into readable sentence-sized lines.
 * The live model streams text without turn markers, so a two-second quiet gap
 * is the only natural break; sentences make the transcript scannable.
 */
export function splitIntoSentences(text, maximum = 220) {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return [];
  const pieces = clean.split(/(?<=[.!?])\s+(?=[A-Z"'([])/);
  const out = [];
  for (const piece of pieces) {
    if (piece.length <= maximum) {
      out.push(piece);
      continue;
    }
    // Very long run without punctuation: break at commas or spaces near the limit.
    let rest = piece;
    while (rest.length > maximum) {
      let cut = rest.lastIndexOf(", ", maximum);
      if (cut < maximum / 2) cut = rest.lastIndexOf(" ", maximum);
      if (cut <= 0) cut = maximum;
      out.push(rest.slice(0, cut + (rest[cut] === "," ? 1 : 0)).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/**
 * Validate one inbound `captions` message from the extension. Returns the
 * bounded lines or throws a TypeError with a short code as its message.
 */
export function normalizeCaptionLines(value) {
  if (!Array.isArray(value)) throw new TypeError("captions_lines_required");
  if (value.length > MAX_CAPTION_LINES_PER_MESSAGE) throw new TypeError("captions_too_many");
  const lines = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) throw new TypeError("captions_line_invalid");
    const atMs = Number(entry.atMs);
    if (!Number.isFinite(atMs) || atMs < 0) throw new TypeError("captions_line_time_invalid");
    const text = boundedText(entry.text, MAX_CAPTION_TEXT);
    if (!text) continue;
    const speaker = entry.speaker == null ? null : boundedText(entry.speaker, MAX_SPEAKER) || null;
    lines.push({ atMs: Math.round(atMs), speaker, text });
  }
  return lines;
}

/**
 * Merge Meet caption lines (who said what, wall-clock time) with the
 * provider's transcript segments (what the model heard, session-relative
 * time) into one ordered transcript. Captions win when both exist for the
 * same moment because they carry the speaker; provider text fills gaps
 * (captions off, or a line Meet never showed). Pure and unit-tested.
 */
export function mergeTranscript({ captions = [], providerSegments = [], sourceAudioStartedAtMs }) {
  const merged = [];
  for (const line of captions) {
    merged.push({
      atMs: line.atMs,
      speaker: line.speaker,
      text: line.text,
      source: "captions",
    });
  }
  const base = Number.isFinite(sourceAudioStartedAtMs) ? sourceAudioStartedAtMs : null;
  const captionText = new Set(captions.map((line) => normalizeWords(line.text)));
  const captionTimes = captions.map((line) => line.atMs).filter(Number.isFinite);
  for (const segment of providerSegments) {
    if (!segment?.isFinal || !segment.text) continue;
    const words = normalizeWords(segment.text);
    if (!words || captionText.has(words)) continue;
    // A provider segment that is contained in some caption line is the same speech.
    if ([...captionText].some((known) => known.includes(words))) continue;
    const atMs =
      base !== null && Number.isFinite(segment.startMs)
        ? base + segment.startMs
        : Number.isFinite(segment.atMs)
          ? segment.atMs
          : null;
    // Captions carry the speaker, so where captions exist around this moment
    // they are the transcript; the provider only fills stretches without them.
    if (
      Number.isFinite(atMs) &&
      captionTimes.some((time) => Math.abs(time - atMs) <= PROVIDER_FILL_WINDOW_MS)
    ) {
      continue;
    }
    merged.push({ atMs, speaker: null, text: segment.text, source: "provider" });
  }
  merged.sort((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity));
  return merged;
}

function normalizeWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function artifactsFromExecutions(executions) {
  const byPath = new Map();
  for (const execution of executions) {
    const value = execution?.value;
    const verification = execution?.verification;
    const path = typeof value?.path === "string" ? value.path : verification?.path;
    if (typeof path !== "string" || !path) continue;
    byPath.set(path, {
      path,
      sha256: value?.sha256 ?? verification?.sha256 ?? null,
      bytes: value?.bytes ?? verification?.bytes ?? null,
      revision: value?.revision ?? verification?.revision ?? null,
      rowCount: value?.rowCount ?? verification?.rowCount ?? null,
      tool: execution.name ?? null,
      atMs: execution.completedAtMs ?? execution.receivedAtMs ?? null,
    });
  }
  return [...byPath.values()].sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
}

function actionsFromExecutions(executions, toolCallArguments) {
  return executions.map((execution) => ({
    atMs: execution.receivedAtMs ?? null,
    completedAtMs: execution.completedAtMs ?? null,
    kind: execution.phase === "application_finalization" ? "finalization" : "tool_call",
    name: execution.name ?? null,
    capabilityId: execution.capabilityId ?? null,
    ok: execution.ok === true,
    mutationApplied: execution.mutationApplied === true,
    resultCode: execution.resultCode ?? (execution.ok === true ? "capability_verified" : null),
    arguments: toolCallArguments.get(execution.providerCallId) ?? null,
    verification: execution.verification ?? null,
    value: execution.value ?? null,
  }));
}

/**
 * Create the recorder for one session. `write` failures never propagate.
 * `snapshot` is a function returning the controller's current snapshot; the
 * recorder calls it for the periodic live flushes.
 */
export function createMeetingRecorder({
  root = DEFAULT_MEETING_RECORD_ROOT,
  projectRoot = process.cwd(),
  runId,
  sessionId,
  meetingCode = null,
  applicationContext = null,
  routeId = null,
  taskKind = null,
  startedAtMs,
  now = Date.now,
  snapshot = null,
  flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
} = {}) {
  if (typeof runId !== "string" || !runId) throw new TypeError("runId is required");
  if (typeof sessionId !== "string" || !sessionId) throw new TypeError("sessionId is required");
  const startedAt = Number.isFinite(startedAtMs) ? startedAtMs : now();
  const code = MEETING_CODE_RE.test(meetingCode || "") ? meetingCode : null;
  const baseDirectoryName = `${compactIso(startedAt)}-${code || "no-meeting"}-${safeDirectoryPart(runId).slice(-24)}`;
  // `let`: when another session already owns this name the recorder falls back
  // to a suffixed directory instead of silently recording nothing (review R7).
  let directoryName = baseDirectoryName;
  let directory = resolve(projectRoot, root, directoryName);
  let eventsPath = join(directory, "events.jsonl");
  let recordPath = join(directory, "record.json");
  const failures = [];
  const captions = [];
  const providerSegments = [];
  const teammateSpeech = [];
  const toolCallArguments = new Map();
  let captionCount = 0;
  let providerSegmentCount = 0;
  let eventCount = 0;
  let sourceAudioStartedAtMs = null;
  let ready = false;
  let finalized = false;
  let flushTimer = null;

  const alias = applicationContext?.assistantAlias ?? null;
  const participants = [
    ...(applicationContext?.participantNames ?? []).map((name) => ({
      name,
      kind: name === alias ? "teammate" : "human",
      ...(name === alias && applicationContext?.activeMeetingRole
        ? { role: applicationContext.activeMeetingRole }
        : {}),
    })),
  ];

  function guard(label, action) {
    try {
      return action();
    } catch (error) {
      if (failures.length < 20) {
        failures.push({
          atMs: now(),
          label,
          message: String(error?.message || error).slice(0, 200),
        });
      }
      return null;
    }
  }

  function header(status = "recording") {
    const writtenAtMs = now();
    return {
      schemaVersion: MEETING_RECORD_SCHEMA_VERSION,
      status,
      // When this file was last written; a "recording" record that stops being
      // rewritten is a helper that died mid-meeting (review R12).
      updatedAt: new Date(writtenAtMs).toISOString(),
      updatedAtMs: writtenAtMs,
      meeting: {
        code,
        // The calendar day the meeting really happened, in this machine's local time.
        date: localIsoDate(startedAt),
        // A fixture may declare its own in-story date; keep it separately.
        contextMeetingDate: applicationContext?.meetingDate ?? null,
        startedAt: new Date(startedAt).toISOString(),
        startedAtMs: startedAt,
        endedAt: null,
        endedAtMs: null,
        durationMs: null,
      },
      teammate: alias
        ? { alias, role: applicationContext?.activeMeetingRole ?? null, routeId, taskKind }
        : { alias: null, role: null, routeId, taskKind },
      participants,
      runId,
      sessionId,
      files: { events: "events.jsonl", record: "record.json" },
      // Always-present collections so a header-only record renders everywhere.
      transcript: { captions: [], provider: [], merged: [], teammateSpeech: [] },
      actions: [],
      communications: [],
      refusals: [],
      artifacts: [],
      outcome: null,
      recorder: { eventCount, captionCount, providerSegmentCount, failures: [] },
    };
  }

  function ensureReady() {
    if (ready) return true;
    return (
      guard("create", () => {
        for (let attempt = 0; ; attempt++) {
          mkdirSync(directory, { recursive: true });
          try {
            writeFileSync(recordPath, `${JSON.stringify(header(), null, 2)}\n`, { flag: "wx" });
            break;
          } catch (error) {
            // Another session already owns this directory name: take the next
            // suffix rather than recording nothing (review R7).
            if (error?.code !== "EEXIST" || attempt >= 3) throw error;
            directoryName = `${baseDirectoryName}-${attempt + 1}`;
            directory = resolve(projectRoot, root, directoryName);
            eventsPath = join(directory, "events.jsonl");
            recordPath = join(directory, "record.json");
          }
        }
        writeFileSync(eventsPath, "", { flag: "a" });
        ready = true;
        return true;
      }) === true
    );
  }

  // Readers (the dashboard) may open record.json at any moment; write the new
  // version beside it and rename so they never see a half-written file (R6).
  function writeRecordFile(record) {
    const temporary = `${recordPath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(temporary, recordPath);
    return true;
  }

  function scheduleFlush() {
    if (finalized || flushTimer || typeof snapshot !== "function") return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (finalized) return;
      let value = null;
      try {
        value = snapshot();
      } catch {
        value = null;
      }
      // A session may have heard speech before any envelope created the
      // directory; make sure it exists before the first live flush.
      if (!ensureReady()) return;
      guard("flush", () => writeRecordFile(buildRecord({ snapshot: value, status: "recording" })));
    }, flushIntervalMs);
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  }

  function appendJsonl(entry) {
    if (!ensureReady()) return false;
    const ok =
      guard("append", () => {
        let line = JSON.stringify(entry);
        if (line.length > MAX_EVENT_LINE_BYTES) {
          line = JSON.stringify({
            kind: entry.kind,
            atMs: entry.atMs,
            truncated: true,
            originalCharacterCount: line.length,
            type: entry.envelope?.type ?? entry.type ?? null,
          });
        }
        appendFileSync(eventsPath, `${line}\n`);
        eventCount += 1;
        return true;
      }) === true;
    if (ok) scheduleFlush();
    return ok;
  }

  /** Outbound envelope from the controller (already sanitized). */
  function appendEvent(envelope) {
    if (!isPlainObject(envelope)) return false;
    const event = envelope.event;
    if (event?.type === "tool_call_received" && event.relatedCallId) {
      toolCallArguments.set(event.relatedCallId, event.arguments ?? null);
    }
    return appendJsonl({ kind: "envelope", atMs: envelope.atMs ?? now(), envelope });
  }

  /** Inbound message from the extension worth keeping (never audio). */
  function appendInbound(message) {
    if (!isPlainObject(message) || message.type === "audio") return false;
    const { type, ...rest } = message;
    return appendJsonl({ kind: "inbound", atMs: now(), type, message: rest });
  }

  // Meet refines a caption in place while the person keeps talking ("Now
  // that's" → "Now that's off the March deck."), and the page may resend the
  // refined line after other people have spoken. Find the recent line of the
  // same speaker that this one refines, if any (review R1).
  function findRefinedCaption(line) {
    // Meet also re-punctuates as it refines ("Now!" → "Now that's off." →
    // "Now that's off the March deck"), so compare words, not characters
    // (seen live in a test meeting: 83 growth steps of one line).
    const words = normalizeWords(line.text);
    if (!words) return null;
    const stop = Math.max(0, captions.length - CAPTION_REFINE_LOOKBACK);
    let sameSpeakerSeen = 0;
    for (let index = captions.length - 1; index >= stop; index--) {
      const candidate = captions[index];
      if (candidate.speaker !== line.speaker) continue;
      sameSpeakerSeen += 1;
      const known = normalizeWords(candidate.text);
      const extendsKnown = words.startsWith(known);
      const shortensKnown = known.startsWith(words);
      // The speaker's latest line: any prefix relation is a refinement. An
      // older line of theirs: only a longer version counts, because a short
      // new line that merely starts the same way is a new utterance.
      if (extendsKnown || (sameSpeakerSeen === 1 && shortensKnown)) return candidate;
    }
    return null;
  }

  function appendCaptions(lines) {
    if (!Array.isArray(lines) || !lines.length) return 0;
    const acceptedLines = [];
    for (const line of lines) {
      const refined = findRefinedCaption(line);
      if (refined) {
        // Keep the longer version in place; a repeat or a shorter echo adds nothing.
        if (line.text.length <= refined.text.length) continue;
        refined.text = line.text;
        acceptedLines.push({ ...line });
        continue;
      }
      if (captionCount >= MAX_CAPTIONS_TOTAL) break;
      captions.push({ ...line });
      captionCount += 1;
      acceptedLines.push({ ...line });
    }
    // Log exactly the lines that changed the transcript (review R2).
    if (acceptedLines.length) appendJsonl({ kind: "captions", atMs: now(), lines: acceptedLines });
    return acceptedLines.length;
  }

  function appendProviderTranscript(segment) {
    if (!isPlainObject(segment) || typeof segment.text !== "string") return false;
    if (providerSegmentCount >= MAX_PROVIDER_SEGMENTS) return false;
    providerSegments.push({
      atMs: now(),
      text: segment.text.slice(0, 4000),
      isFinal: segment.isFinal === true,
      startMs: Number.isFinite(segment.startMs) ? segment.startMs : null,
      endMs: Number.isFinite(segment.endMs) ? segment.endMs : null,
    });
    providerSegmentCount += 1;
    scheduleFlush();
    return true;
  }

  function appendTeammateSpeech(segment) {
    if (!isPlainObject(segment) || typeof segment.text !== "string" || !segment.text) return false;
    if (teammateSpeech.length >= MAX_PROVIDER_SEGMENTS) return false;
    teammateSpeech.push({
      atMs: now(),
      text: segment.text.slice(0, 4000),
      isFinal: segment.isFinal === true,
    });
    scheduleFlush();
    return true;
  }

  function noteSourceAudioStarted(atMs) {
    if (Number.isFinite(atMs)) sourceAudioStartedAtMs = atMs;
  }

  /** Aggregate provider deltas into readable lines: a final segment or a gap of 2 s closes a line. */
  function providerLines() {
    const lines = [];
    let current = null;
    for (const segment of providerSegments) {
      if (!current || segment.atMs - current.lastAtMs > 2000) {
        if (current) lines.push(current);
        current = {
          atMs: segment.atMs,
          lastAtMs: segment.atMs,
          startMs: segment.startMs,
          text: segment.text,
          isFinal: segment.isFinal,
        };
        continue;
      }
      current.text = segment.isFinal ? segment.text : `${current.text}${segment.text}`;
      current.lastAtMs = segment.atMs;
      current.isFinal ||= segment.isFinal;
      if (segment.isFinal) {
        lines.push(current);
        current = null;
      }
    }
    if (current) lines.push(current);
    // A "completed" transcript that lands after the 2 s gap repeats the text
    // already assembled from deltas; keep one copy, the longer (review R8).
    const distinct = [];
    for (const line of lines) {
      const previous = distinct[distinct.length - 1];
      const previousText = previous?.text.trim() ?? null;
      const text = line.text.trim();
      if (
        previous &&
        (previousText === text || text.startsWith(previousText) || previousText.startsWith(text))
      ) {
        if (text.length > previousText.length) previous.text = line.text;
        previous.lastAtMs = line.lastAtMs;
        previous.isFinal ||= line.isFinal;
        continue;
      }
      distinct.push(line);
    }
    // Spread each chunk's sentences across its time span so the order is kept
    // and each line has a plausible moment.
    const out = [];
    for (const { lastAtMs, ...line } of distinct) {
      const sentences = splitIntoSentences(line.text);
      const span = Math.max(0, lastAtMs - line.atMs);
      sentences.forEach((sentence, index) => {
        const fraction = sentences.length > 1 ? index / (sentences.length - 1) : 0;
        out.push({
          atMs: Math.round(line.atMs + span * fraction),
          endAtMs: index === sentences.length - 1 ? lastAtMs : null,
          startMs: Number.isFinite(line.startMs) ? line.startMs : null,
          text: sentence,
          isFinal: true,
        });
      });
    }
    return out;
  }

  function teammateLines() {
    const lines = [];
    let current = null;
    for (const segment of teammateSpeech) {
      if (!current || segment.atMs - current.endAtMs > 1500) {
        if (current) lines.push(current);
        current = { atMs: segment.atMs, endAtMs: segment.atMs, text: segment.text };
        continue;
      }
      current.text = segment.isFinal ? segment.text : `${current.text}${segment.text}`;
      current.endAtMs = segment.atMs;
    }
    if (current) lines.push(current);
    return lines
      .map((line) => ({ ...line, text: line.text.replace(/\s+/g, " ").trim() }))
      .filter((line) => line.text);
  }

  /** The full record from the current in-memory state plus the controller snapshot. */
  function buildRecord({
    snapshot: value = null,
    status = "recording",
    reason = null,
    drain = null,
    endedAtMs = null,
  } = {}) {
    const executions = Array.isArray(value?.capability?.executions)
      ? value.capability.executions
      : [];
    const communications = Array.isArray(value?.communications) ? value.communications : [];
    const providerText = providerLines();
    const base = header(status);
    return {
      ...base,
      meeting: {
        ...base.meeting,
        endedAt: endedAtMs === null ? null : new Date(endedAtMs).toISOString(),
        endedAtMs,
        durationMs: endedAtMs === null ? null : endedAtMs - startedAt,
      },
      participants: [
        ...participants,
        ...[...new Set(captions.map((line) => line.speaker).filter(Boolean))]
          .filter((name) => !participants.some((entry) => entry.name === name))
          .map((name) => ({ name, kind: "human", source: "captions" })),
      ],
      transcript: {
        captions,
        provider: providerText,
        merged: mergeTranscript({
          captions,
          providerSegments: providerText.map((line) => ({
            text: line.text,
            isFinal: true,
            startMs: line.startMs,
            atMs: line.atMs,
          })),
          sourceAudioStartedAtMs,
        }),
        teammateSpeech: teammateLines(),
      },
      actions: actionsFromExecutions(executions, toolCallArguments),
      communications: communications.map((entry) => ({
        atMs: entry.resolvedAtMs ?? entry.createdAtMs ?? null,
        requestedAtMs: entry.createdAtMs ?? null,
        kind: entry.kind,
        text: entry.text,
        status: entry.status,
        intent: entry.intent ?? null,
        relatedCallId: entry.relatedCallId ?? null,
        visible: entry.visible ?? null,
        reason: entry.reason ?? entry.error ?? null,
      })),
      refusals: communications
        .filter((entry) => ["failed", "timed_out", "transport_rejected"].includes(entry.status))
        .map((entry) => ({
          kind: entry.kind,
          text: entry.text,
          status: entry.status,
          reason: entry.reason ?? entry.error ?? null,
        })),
      artifacts: artifactsFromExecutions(executions),
      outcome:
        reason === null && drain === null
          ? null
          : {
              reason,
              drain,
              counters: value?.counters ?? null,
              capability: value?.capability
                ? {
                    acknowledged: value.capability.acknowledged,
                    terminalVerified: value.capability.terminalVerified,
                    completionRequested: value.capability.completionRequested,
                    writeAttempted: value.capability.writeAttempted,
                  }
                : null,
            },
      recorder: { eventCount, captionCount, providerSegmentCount, failures },
    };
  }

  function finalize({ snapshot: value = null, reason = "stopped", drain = null } = {}) {
    if (!ensureReady()) return null;
    finalized = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const record = buildRecord({
      snapshot: value,
      status: reason === "stopped" ? "complete" : reason,
      reason,
      drain,
      endedAtMs: now(),
    });
    guard("finalize", () => writeRecordFile(record));
    return record;
  }

  function summary() {
    return {
      directory: join(root, directoryName),
      meetingCode: code,
      eventCount,
      captionCount,
      failures: failures.length,
    };
  }

  return Object.freeze({
    get directory() {
      return directory;
    },
    get directoryName() {
      return directoryName;
    },
    appendEvent,
    appendInbound,
    appendCaptions,
    appendProviderTranscript,
    appendTeammateSpeech,
    noteSourceAudioStarted,
    finalize,
    summary,
    get failures() {
      return failures.slice();
    },
  });
}

/** Read-only helpers for the dashboard and tests. */
export function listMeetingRecords({
  root = DEFAULT_MEETING_RECORD_ROOT,
  projectRoot = process.cwd(),
} = {}) {
  const base = resolve(projectRoot, root);
  let names = [];
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    const record = readMeetingRecord({ root, projectRoot, directoryName: name });
    if (record) records.push({ directoryName: name, ...record });
  }
  return records;
}

/** A meeting directory name the dashboard may open: one path segment, never dots only (review R10). */
export function isSafeDirectoryName(name) {
  return typeof name === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(name) && !/^\.+$/.test(name);
}

export function readMeetingRecord({
  root = DEFAULT_MEETING_RECORD_ROOT,
  projectRoot = process.cwd(),
  directoryName,
}) {
  if (!isSafeDirectoryName(directoryName)) return null;
  try {
    const text = readFileSync(resolve(projectRoot, root, directoryName, "record.json"), "utf8");
    const value = JSON.parse(text);
    return isPlainObject(value) && value.schemaVersion === MEETING_RECORD_SCHEMA_VERSION
      ? value
      : null;
  } catch {
    return null;
  }
}
