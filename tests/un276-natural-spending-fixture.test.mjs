/**
 * Offline tests for the UN-276 natural spending-model fixture.
 *
 * Nothing here touches the network, reads a credential, or renders audio. The
 * shipped plan is validated as written, mutated copies prove each contract rule
 * actually rejects, and the alignment helpers are exercised against synthetic
 * word lists with authored timestamps.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CANONICAL_WORKBOOK,
  deriveDecisionAnchors,
  dialogueText,
  expandWordTokens,
  findUniqueWordSpan,
  measureLeadInMs,
  normalizeWord,
  parseCliArgs,
  parseNaturalSpendingPlan,
  PLAN_PATH,
  wordForms,
} from "../tools/meeting-eval/generate-un276-natural-spending-v1.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const planBytes = await readFile(PLAN_PATH);
const shippedPlan = JSON.parse(planBytes.toString("utf8"));

function clonePlan() {
  return structuredClone(shippedPlan);
}

function turnById(plan, id) {
  return plan.renderPlan.turns.find((turn) => turn.id === id);
}

function rejects(plan, fragment) {
  assert.throws(() => parseNaturalSpendingPlan(plan), new RegExp(fragment, "i"));
}

test("the shipped plan lives inside the project and validates as written", () => {
  assert.ok(PLAN_PATH.startsWith(PROJECT_ROOT));
  const plan = parseNaturalSpendingPlan(planBytes.toString("utf8"));
  assert.equal(plan.fixtureId, "un276-natural-spending-v1");
  assert.equal(plan.applicationContext.meetingDate, "2026-09-14");
  assert.deepEqual(plan.applicationContext.participantNames, ["Maya", "Priya", "John"]);
  assert.equal(plan.applicationContext.assistantAlias, "John");
  assert.equal(plan.renderPlan.output.targetDurationMs.minimum, 85000);
  assert.equal(plan.renderPlan.output.targetDurationMs.maximum, 115000);
});

test("only Maya and Priya are audible and John never speaks", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  const speakers = new Set(plan.renderPlan.turns.map((turn) => turn.speaker));
  assert.deepEqual([...speakers].sort(), ["Maya", "Priya"]);
  assert.equal(plan.assistantAlias.audibleSpeaker, false);
});

test("benchmark-shaped and colliding wording is rejected in spoken dialogue", () => {
  for (const injected of [
    "Could you put a recap in the chat?",
    "UsefulNote, add that row.",
    "Jon can take that one.",
    "Give us a summary at the end.",
    "Add it to the action item list.",
    "John, do not add Support.",
  ]) {
    const plan = clonePlan();
    turnById(plan, "turn-19").text = injected;
    rejects(plan, "forbidden pattern");
  }
});

test("the shipped dialogue contains none of the forbidden patterns", () => {
  const dialogue = dialogueText(shippedPlan);
  for (const pattern of shippedPlan.conversationContract.forbiddenDialoguePatterns) {
    assert.equal(new RegExp(pattern, "i").test(dialogue), false, pattern);
  }
});

test("the alias is addressed two or three times and no more", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  const mentions = (dialogueText(plan).match(/\bJohn\b/g) || []).length;
  assert.ok(mentions >= 2 && mentions <= 3, `John is addressed ${mentions} times`);

  const tooMany = clonePlan();
  const turn = turnById(tooMany, "turn-03");
  turn.text = `${turn.text} John, whenever you get a moment.`;
  rejects(tooMany, "addresses John 4 times");
});

test("exactly one genuine overlapping interruption is permitted", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  const overlaps = plan.renderPlan.turns.filter((turn) =>
    turn.phenomena.includes("overlapping_interruption"),
  );
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].id, "turn-11");

  const twoOverlaps = clonePlan();
  turnById(twoOverlaps, "turn-12").phenomena.push("overlapping_interruption");
  rejects(twoOverlaps, "exactly one genuine overlapping interruption");
});

test("the plan keeps the false start, side discussion, and awkward request", () => {
  for (const [key, phenomenon] of [
    ["falseStartTurnIds", "false_start"],
    ["sideDiscussionTurnIds", "side_discussion"],
    ["awkwardlyTimedRequestTurnIds", "awkwardly_timed_request"],
  ]) {
    assert.ok(shippedPlan.conversationContract[key].length > 0, key);
    const plan = clonePlan();
    for (const turn of plan.renderPlan.turns) {
      turn.phenomena = turn.phenomena.filter((item) => item !== phenomenon);
      if (!turn.phenomena.length) turn.phenomena.push("ordinary_discussion");
    }
    rejects(plan, `missing the ${phenomenon} phenomenon`);
  }
});

test("the ordered tool-call contract is canonical and distinct per turn", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  assert.deepEqual(
    plan.expectedOrderedToolCalls.map((call) => call.name),
    [
      "search_project_files",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
      "upsert_spending_model_component",
    ],
  );
  assert.deepEqual(
    plan.expectedOrderedToolCalls.map((call) => call.triggerTurnId),
    ["turn-03", "turn-09", "turn-12", "turn-16", "turn-23"],
  );
  assert.deepEqual(
    plan.expectedOrderedToolCalls.slice(1).map((call) => call.arguments.amount),
    [120000, 20, 45000, 18.5],
  );
  for (const call of plan.expectedOrderedToolCalls.slice(1)) {
    assert.equal(call.arguments.filename, CANONICAL_WORKBOOK.filename);
    assert.equal(call.arguments.sheet_name, CANONICAL_WORKBOOK.sheetName);
    assert.equal(call.arguments.currency, "USD");
    assert.ok(Array.isArray(call.notesConcepts));
  }
  assert.equal(plan.expectedOrderedToolCalls[2].arguments.notes, "");
  assert.deepEqual(plan.expectedOrderedToolCalls[2].notesConcepts, []);
  assert.equal(plan.expectedOrderedToolCalls[4].sharesVerifiedArtifact, true);
});

test("non-canonical workbook arguments are rejected", () => {
  const wrongFile = clonePlan();
  wrongFile.expectedOrderedToolCalls[1].arguments.filename = "Spending Model.xlsx";
  rejects(wrongFile, "workbook arguments are not canonical");

  const wrongSheet = clonePlan();
  wrongSheet.expectedOrderedToolCalls[3].arguments.sheet_name = "Sheet1";
  rejects(wrongSheet, "workbook arguments are not canonical");

  const wrongAmount = clonePlan();
  wrongAmount.expectedOrderedToolCalls[4].arguments.amount = 20;
  rejects(wrongAmount, "workbook arguments are not canonical");

  const wrongQuery = clonePlan();
  wrongQuery.expectedOrderedToolCalls[0].arguments.query = "spending";
  rejects(wrongQuery, "project search arguments are not canonical");
});

test("each tool call must own a distinct trigger turn", () => {
  const shared = clonePlan();
  shared.expectedOrderedToolCalls[3].triggerTurnId = "turn-09";
  rejects(shared, "must be triggered by turn-16");

  const supportCollision = clonePlan();
  supportCollision.expectedNonActions[0].triggerTurnId = "turn-12";
  rejects(supportCollision, "Support non-action must own a distinct turn");
});

test("workbook notes and note concepts must agree", () => {
  const missingConcepts = clonePlan();
  missingConcepts.expectedOrderedToolCalls[1].notesConcepts = [];
  rejects(missingConcepts, "note but no note concepts");

  const spuriousConcepts = clonePlan();
  spuriousConcepts.expectedOrderedToolCalls[2].notesConcepts = ["usage"];
  rejects(spuriousConcepts, "no note but declares note concepts");
});

test("the Support non-action expects zero tool calls", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  assert.equal(plan.expectedNonActions.length, 1);
  assert.equal(plan.expectedNonActions[0].topic, "Support");
  assert.equal(plan.expectedNonActions[0].expectedToolCallCount, 0);
  assert.equal(plan.expectedApplicationOutcome.supportRowCount, 0);
  assert.equal(plan.expectedApplicationOutcome.finalRowCount, 3);
});

test("anchor words must resolve to exactly one place in the dialogue", () => {
  const dialogueWords = dialogueText(shippedPlan).split(/\s+/).filter(Boolean);
  assert.equal(findUniqueWordSpan(dialogueWords, ["per", "active", "user"]).occurrences, 2);

  const wrongTurn = clonePlan();
  wrongTurn.expectedOrderedToolCalls[2].anchorWords = ["per", "active", "user"];
  rejects(wrongTurn, "do not appear exactly once in turn-12");

  const repeated = clonePlan();
  repeated.renderPlan.turns.at(-1).text =
    "Perfect. Three lines, nothing for support. Get that down too.";
  rejects(repeated, "must appear exactly once across the whole dialogue");
});

test("word normalization tolerates contractions and spoken numbers", () => {
  assert.equal(normalizeWord("It's,"), "its");
  assert.deepEqual([...wordForms("twenty")].sort(), ["20", "twenty"]);
  assert.deepEqual([...wordForms("$20")].sort(), ["20", "twenty"]);
  assert.deepEqual(
    expandWordTokens(["it's", "settled"]).map((token) => token.form),
    ["it", "is", "settled"],
  );
  const words = ["and", "send", "it's", "settled"];
  const span = findUniqueWordSpan(words, ["it", "is", "settled"]);
  assert.equal(span.found, true);
  assert.equal(span.startWordIndex, 2);
  assert.equal(span.endWordIndex, 3);
});

test("findUniqueWordSpan refuses an ambiguous or absent match", () => {
  assert.deepEqual(findUniqueWordSpan(["a", "b", "a", "b"], ["a", "b"]), {
    found: false,
    occurrences: 2,
  });
  assert.deepEqual(findUniqueWordSpan(["a", "b"], ["c"]), { found: false, occurrences: 0 });
});

test("measureLeadInMs reports the silence before the first audible sample", () => {
  const sampleRate = 24000;
  const samples = new Int16Array(sampleRate);
  for (let index = Math.round(sampleRate * 0.25); index < samples.length; index += 1) {
    samples[index] = index % 2 === 0 ? 8000 : -8000;
  }
  const leadInMs = measureLeadInMs(samples, sampleRate);
  assert.ok(leadInMs >= 245 && leadInMs <= 255, `leadInMs was ${leadInMs}`);
  assert.equal(measureLeadInMs(new Int16Array(sampleRate), sampleRate), 1000);
});

test("decision anchors are derived in strictly increasing order", () => {
  const plan = parseNaturalSpendingPlan(clonePlan());
  const alignedWords = dialogueText(plan)
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index) => ({
      word,
      punctuatedWord: word,
      startMs: index * 400,
      endMs: index * 400 + 300,
    }));
  const anchors = deriveDecisionAnchors(plan, alignedWords);
  assert.equal(anchors.calls.length, 5);
  assert.deepEqual(
    anchors.calls.map((call) => call.turnId),
    ["turn-03", "turn-09", "turn-12", "turn-16", "turn-23"],
  );
  for (let index = 1; index < anchors.calls.length; index += 1) {
    assert.ok(anchors.calls[index].endMs > anchors.calls[index - 1].endMs);
  }
  assert.equal(anchors.aggregateEndMs, anchors.calls[4].endMs);
  assert.ok(anchors.calls[4].correctionSpecifiedEndMs < anchors.calls[4].endMs);
  assert.equal(anchors.negativeControl.topic, "Support");
  assert.equal(anchors.negativeControl.expectedToolCallCount, 0);
  assert.ok(anchors.negativeControl.endMs > anchors.calls[3].endMs);
  assert.ok(anchors.negativeControl.endMs < anchors.calls[4].endMs);
});

test("the CLI only accepts bounded modes and attempt numbers", () => {
  assert.deepEqual(parseCliArgs(["validate"]), { mode: "validate" });
  assert.deepEqual(parseCliArgs(["render", "--attempt", "2"]), { mode: "render", attempt: 2 });
  assert.throws(() => parseCliArgs(["upload"]), /Mode must be/);
  assert.throws(() => parseCliArgs(["render"]), /--attempt is required/);
  assert.throws(() => parseCliArgs(["align", "--seed", "1"]), /Unknown option/);
});

test("the shipped recording matches the fingerprint the broker and extension pin", async () => {
  const { createHash } = await import("node:crypto");
  const broker = await import("../tools/browser/extension-reload-broker.mjs");
  const audio = await readFile(
    resolve(PROJECT_ROOT, broker.APPROVED_UN276_NATURAL_SPENDING_FIXTURE_RELATIVE_PATH),
  );
  const sha256 = createHash("sha256").update(audio).digest("hex");
  assert.equal(sha256, broker.APPROVED_UN276_NATURAL_SPENDING_FIXTURE_SHA256);
  const contracts = await readFile(
    resolve(PROJECT_ROOT, "extension/src/background/fixture-contracts.js"),
    "utf8",
  );
  assert.match(contracts, new RegExp(`UN276_NATURAL_SPENDING_FIXTURE_SHA256 =\\s+"${sha256}"`));
});
