import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import {
  assertRequiredPhenomena,
  parseFixturePlan,
} from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import { validateFixture } from "../tools/meeting-eval/evaluate-actions.mjs";

const readJson = async (relativePath) =>
  JSON.parse(await readFile(new URL(`../${relativePath}`, import.meta.url), "utf8"));

const plan = parseFixturePlan(
  await readJson("tools/meeting-eval/fixtures/action-meeting-audio-plan-v1.json"),
);
const fixture = validateFixture(
  await readJson("tools/meeting-eval/fixtures/action-meeting-v1.json"),
);

describe("action audio fixture binding", () => {
  it("keeps the generated conversation plan and evaluation transcript identical", () => {
    assert.doesNotThrow(() => assertRequiredPhenomena(plan));
    assert.equal(plan.turns.length, fixture.turns.length);
    assert.deepEqual(
      fixture.turns.map(({ id, speakerId, text }) => ({ id, speaker: speakerId, text })),
      plan.turns.map(({ id, speaker, text }) => ({ id, speaker, text })),
    );
    assert.equal(plan.turns.filter((turn) => turn.overlapWithPreviousMs > 0).length, 1);
  });

  it("binds the final correction word to the rendered turn end and audio digest", () => {
    const correction = fixture.turns.find(
      (turn) => turn.id === fixture.expected.decisionAnchor.turnId,
    );
    assert.ok(correction.text.endsWith("eighteenth."));
    assert.equal(fixture.expected.decisionAnchor.endMs, correction.endMs);
    assert.equal(fixture.sourceAudio.durationMs, fixture.durationMs);
    assert.equal(fixture.sourceAudio.sampleRate, 48_000);
    assert.match(fixture.sourceAudio.sha256, /^[a-f0-9]{64}$/);
    assert.match(fixture.sourceAudio.turnsSha256, /^[a-f0-9]{64}$/);
    assert.match(fixture.sourceAudio.planSha256, /^[a-f0-9]{64}$/);
    assert.equal(fixture.sourceAudio.evidenceClass, "diagnostic_input_preparation_only");
  });

  it("preserves the exact action, ambiguity, negation, correction, and repeat contract", () => {
    assert.deepEqual(fixture.expected.tool.arguments, {
      request_id: "action-meeting-v1-checklist",
      title: "Update the migration checklist",
      owner: "Jon",
      due_date: "2026-09-18",
    });
    assert.deepEqual(fixture.scenarioFeatures.ambiguity.requiredQuestionFields, [
      "owner",
      "due_date",
    ]);
    assert.equal(fixture.scenarioFeatures.negatedActionTurnIds.length, 2);
    assert.equal(fixture.scenarioFeatures.lateCorrectionTurnId, "turn-08");
    assert.equal(fixture.scenarioFeatures.repeatedMentionTurnId, "turn-09");
  });
});
