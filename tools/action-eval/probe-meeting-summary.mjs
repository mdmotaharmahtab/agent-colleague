/* global Buffer, fetch, process */

/**
 * Bounded component preflight for the answer-blind meeting-summary reasoner.
 * This never substitutes for the required production-extension real-Meet run.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { callResponsesForAction } from "./direct-clients.mjs";
import {
  CREATE_MEETING_SUMMARY_TOOL,
  EXPECTED_MEETING_SUMMARY,
  MEETING_SUMMARY_REASONER_PROMPT,
  createMeetingSummaryState,
  evaluateMeetingSummary,
  renderMeetingSummaryChat,
} from "./meeting-summary.mjs";

const FILE_PATH = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(FILE_PATH), "../..");
const KEY_PATH = resolve(ROOT, "secrets/openai_api_key/api_key.txt");
const TRANSCRIPT_PATH = resolve(
  ROOT,
  ".local/evidence/UN-007-natural-summary-fixture-v1/reference.txt",
);
const OUTPUT_PATH = resolve(ROOT, ".local/evidence/UN-007-summary-component/openai-gpt55-v4.json");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function main() {
  let apiKey = "";
  try {
    const [keyBytes, transcriptBytes] = await Promise.all([
      readFile(KEY_PATH),
      readFile(TRANSCRIPT_PATH),
    ]);
    apiKey = keyBytes.toString("utf8").trim();
    if (!apiKey) throw new Error("OpenAI API key is unavailable");
    const transcript = transcriptBytes.toString("utf8").trim();
    const events = [];
    let proposedArgs = null;
    let clock = Date.now();
    const state = createMeetingSummaryState({ clock: () => ++clock });
    const response = await callResponsesForAction({
      routeId: "openai-live-transcribe-cascade",
      apiKey,
      transcript,
      tool: CREATE_MEETING_SUMMARY_TOOL,
      instructions: MEETING_SUMMARY_REASONER_PROMPT,
      fetchFactory: async (url, init) => {
        const response = await fetch(url, init);
        if (response.ok) return response;
        let detail = "unknown request error";
        try {
          const payload = await response.clone().json();
          detail = String(payload?.error?.message || detail).slice(0, 500);
        } catch {
          // Keep a bounded status-only fallback.
        }
        throw new Error(`OpenAI Responses ${response.status}: ${detail}`);
      },
      now: () => ++clock,
      onEvent: (event) => {
        events.push({ type: event.type, at: event.at, correlation: event.correlation || {} });
      },
      executeToolCall: async (call) => {
        let args = null;
        try {
          args = JSON.parse(call.arguments);
          proposedArgs = args;
        } catch {
          return {
            ok: false,
            result: { code: "malformed_summary" },
            committedAt: null,
            mutationApplied: false,
            error: "malformed_summary",
          };
        }
        const result = state.invoke(call.name, args);
        return {
          ok: result.ok,
          result: result.ok ? { code: result.code, item: result.summary } : { code: result.code },
          committedAt: result.ok ? clock : null,
          mutationApplied: result.ok,
          ...(result.ok ? {} : { error: result.code }),
        };
      },
    });
    const snapshot = state.snapshot();
    const evaluation = evaluateMeetingSummary(snapshot.committedSummary);
    const report = {
      schemaVersion: 1,
      evidenceClass: "component_diagnostic",
      realMeetAcceptance: false,
      routeId: response.routeId,
      backendModel: "gpt-5.5",
      transcript: {
        sha256: sha256(transcriptBytes),
        byteLength: transcriptBytes.length,
      },
      promptAnswerBlind: ![
        "Jon",
        "2026-09-18",
        "Finance renewal follow-up",
        "Update the migration checklist",
      ].some((value) => MEETING_SUMMARY_REASONER_PROMPT.includes(value)),
      toolResults: response.toolResults.map((result) => ({
        name: result.name,
        ok: result.execution?.ok === true,
        mutationApplied: result.execution?.mutationApplied === true,
      })),
      proposedArgs,
      state: snapshot,
      evaluation,
      visibleChatCandidate: evaluation.pass ? renderMeetingSummaryChat(snapshot) : null,
      eventTypes: events.map((event) => event.type),
      expectedRequestId: EXPECTED_MEETING_SUMMARY.request_id,
    };
    await mkdir(dirname(OUTPUT_PATH), { recursive: true });
    await writeFile(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(
      `${JSON.stringify({
        stage: "summary_component_probe_complete",
        pass: evaluation.pass,
        toolCalls: response.toolResults.length,
        outputSha256: sha256(Buffer.from(`${JSON.stringify(report, null, 2)}\n`)),
      })}\n`,
    );
    if (!evaluation.pass) process.exitCode = 1;
  } finally {
    apiKey = "";
  }
}

await main();
