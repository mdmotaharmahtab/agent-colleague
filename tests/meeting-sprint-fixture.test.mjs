/**
 * Offline tests for the sprint-meeting fixture generator.
 *
 * Nothing here touches the network. The one filesystem test injects a stub
 * `fetchImpl` that returns synthetic WAV bytes, so the official speech endpoint
 * is never called and no provider spend occurs.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_PLAN_PATH,
  EVIDENCE_ROOT,
  OUTPUT_FILES,
  SECRETS_ROOT,
  SPEECH_ENDPOINT,
  SPEECH_METHOD,
  SPEECH_MODEL,
  SPEECH_RESPONSE_FORMAT,
  SUPPORTED_VOICES,
  assertNoSecretDisclosure,
  assertRequiredPhenomena,
  assertWithinProviderBound,
  buildDisclosureText,
  buildReferenceText,
  buildSpeakersArtifact,
  buildTurnsArtifact,
  encodePcm16MonoWav,
  generateSprintFixture,
  mixTracks,
  normalizeApiKey,
  normalizeForMatching,
  outputPaths,
  parseFixturePlan,
  parseGenerateArgs,
  parseProviderWav,
  publicError,
  redactSecret,
  resamplePcm16,
  resolveKeyFilePath,
  resolveOutputDir,
  scheduleTurns,
} from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import { validateFixtureManifest } from "../tools/meeting-eval/fixture-manifest.mjs";

const trackedPlanText = await readFile(DEFAULT_PLAN_PATH, "utf8");

function clonePlan() {
  return JSON.parse(trackedPlanText);
}

describe("tracked sprint-meeting plan", () => {
  it("parses and describes a realistic four-speaker office sprint meeting", () => {
    const plan = parseFixturePlan(trackedPlanText);
    assert.equal(plan.id, "sprint-meeting-v1");
    assert.equal(plan.synthetic, true);
    assert.equal(plan.acceptanceClass, "diagnostic_input_preparation_only");
    assert.equal(plan.speakers.length, 4);
    assert.ok(plan.turns.length >= 12 && plan.turns.length <= 16);
    assert.equal(new Set(plan.speakers.map((s) => s.voice)).size, 4);
    for (const speaker of plan.speakers) {
      assert.ok(SUPPORTED_VOICES.includes(speaker.voice));
      assert.ok(speaker.instructions.length > 20, "each speaker needs its own instructions");
    }
    assert.equal(plan.provider.endpoint, SPEECH_ENDPOINT);
    assert.equal(plan.provider.method, SPEECH_METHOD);
    assert.equal(plan.provider.model, SPEECH_MODEL);
    assert.equal(plan.provider.responseFormat, SPEECH_RESPONSE_FORMAT);
  });

  it("exercises every required conversational phenomenon", () => {
    const plan = parseFixturePlan(trackedPlanText);
    const { phenomena } = assertRequiredPhenomena(plan);
    for (const required of [
      "status",
      "blocker",
      "correction",
      "polite_interruption",
      "overlap",
      "date",
      "number",
      "decision",
      "action_item",
    ]) {
      assert.ok(phenomena.includes(required), `missing phenomenon: ${required}`);
    }
    const overlaps = plan.turns.filter((turn) => turn.overlapWithPreviousMs > 0);
    assert.ok(overlaps.length >= 1 && overlaps.length <= plan.overlapPolicy.maxOverlapCount);
  });

  it("keeps distinctive marker terms that all occur in the conversation", () => {
    const plan = parseFixturePlan(trackedPlanText);
    const conversation = normalizeForMatching(plan.turns.map((turn) => turn.text).join(" "));
    assert.ok(plan.terms.length >= 3);
    for (const term of plan.terms) {
      assert.ok(
        conversation.includes(normalizeForMatching(term)),
        `marker term absent from conversation: ${term}`,
      );
    }
  });

  it("targets 60-70 seconds so the driver lead stays under the provider bound", () => {
    const plan = parseFixturePlan(trackedPlanText);
    assert.ok(plan.targetDurationMs.min <= 60_000);
    assert.ok(plan.targetDurationMs.max <= 72_000);
    assert.equal(plan.providerBound.driverLeadSilenceMs, 45_000);
    assert.equal(plan.providerBound.absoluteMs, 120_000);
    const worst = assertWithinProviderBound(plan, plan.targetDurationMs.max);
    assert.ok(worst.preparedMs < 120_000);
    assert.ok(worst.marginMs > 0);
  });
});

describe("malformed plans are rejected", () => {
  const cases = {
    "not an object": (plan) => "a string instead of " + JSON.stringify(plan.id),
    "wrong schema version": (plan) => ({ ...plan, schemaVersion: 2 }),
    "not declared synthetic": (plan) => ({ ...plan, synthetic: false }),
    "wrong acceptance class": (plan) => ({ ...plan, acceptanceClass: "milestone_acceptance" }),
    "wrong endpoint": (plan) => ({
      ...plan,
      provider: { ...plan.provider, endpoint: "https://example.test/v1/audio/speech" },
    }),
    "wrong model": (plan) => ({
      ...plan,
      provider: { ...plan.provider, model: "gpt-4o-mini-tts" },
    }),
    "wrong response format": (plan) => ({
      ...plan,
      provider: { ...plan.provider, responseFormat: "mp3" },
    }),
    "stereo audio": (plan) => ({ ...plan, audio: { ...plan.audio, channels: 2 } }),
    "too few speakers": (plan) => ({ ...plan, speakers: plan.speakers.slice(0, 3) }),
    "duplicate voices": (plan) => ({
      ...plan,
      speakers: plan.speakers.map((speaker) => ({ ...speaker, voice: "ash" })),
    }),
    "unsupported voice": (plan) => ({
      ...plan,
      speakers: plan.speakers.map((speaker, index) =>
        index === 0 ? { ...speaker, voice: "definitely-not-a-voice" } : speaker,
      ),
    }),
    "too few turns": (plan) => ({ ...plan, turns: plan.turns.slice(0, 10) }),
    "unknown speaker on a turn": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn, index) => (index === 2 ? { ...turn, speaker: "S9" } : turn)),
    }),
    "duplicate turn ids": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn, index) =>
        index === 2 ? { ...turn, id: plan.turns[1].id } : turn,
      ),
    }),
    "gap and overlap on one turn": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn) =>
        turn.overlapWithPreviousMs > 0 ? { ...turn, gapBeforeMs: 100 } : turn,
      ),
    }),
    "overlap on the first turn": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn, index) =>
        index === 0 ? { ...turn, overlapWithPreviousMs: 200, phenomena: ["overlap"] } : turn,
      ),
    }),
    "overlap phenomenon without overlap milliseconds": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn) =>
        turn.overlapWithPreviousMs > 0
          ? { ...turn, overlapWithPreviousMs: 0, gapBeforeMs: 0 }
          : turn,
      ),
    }),
    "undeclared phenomenon": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn, index) =>
        index === 1 ? { ...turn, phenomena: [...turn.phenomena, "karaoke"] } : turn,
      ),
    }),
    "no overlaps at all": (plan) => ({
      ...plan,
      turns: plan.turns.map((turn) =>
        turn.overlapWithPreviousMs > 0
          ? {
              ...turn,
              overlapWithPreviousMs: 0,
              gapBeforeMs: 100,
              phenomena: turn.phenomena.filter((item) => item !== "overlap"),
            }
          : turn,
      ),
    }),
    "marker term absent from the conversation": (plan) => ({
      ...plan,
      terms: [...plan.terms, "peregrine telemetry"],
    }),
    "duplicate normalized marker terms": (plan) => ({
      ...plan,
      terms: [...plan.terms, plan.terms[0].toUpperCase()],
    }),
    "target duration that reaches the provider bound": (plan) => ({
      ...plan,
      targetDurationMs: { min: 58_000, max: 90_000 },
    }),
  };

  for (const [name, mutate] of Object.entries(cases)) {
    it(`rejects a plan with ${name}`, () => {
      assert.throws(() => parseFixturePlan(mutate(clonePlan())), Error, `accepted ${name}`);
    });
  }

  it("rejects an overlap between two turns by the same speaker", () => {
    const plan = clonePlan();
    const index = plan.turns.findIndex((turn) => turn.overlapWithPreviousMs > 0);
    plan.turns[index].speaker = plan.turns[index - 1].speaker;
    assert.throws(() => parseFixturePlan(plan), /same speaker/);
  });

  it("rejects a three-way overlap", () => {
    const plan = clonePlan();
    const index = plan.turns.findIndex((turn) => turn.overlapWithPreviousMs > 0);
    plan.turns[index - 1] = {
      ...plan.turns[index - 1],
      gapBeforeMs: 0,
      overlapWithPreviousMs: 200,
      phenomena: [...plan.turns[index - 1].phenomena, "overlap"],
    };
    assert.throws(() => parseFixturePlan(plan), /three-way overlap/);
  });

  it("rejects malformed JSON text outright", () => {
    assert.throws(() => parseFixturePlan("{ not json"), SyntaxError);
    assert.throws(() => parseFixturePlan("[]"), /must be a JSON object/);
    assert.throws(() => parseFixturePlan(null), /must be a JSON object/);
  });
});

describe("required conversational phenomena", () => {
  it("fails when a declared phenomenon never appears in a turn", () => {
    const plan = clonePlan();
    plan.requiredPhenomena = [...plan.requiredPhenomena, "escalation"];
    assert.throws(() => assertRequiredPhenomena(plan), /missing required phenomena: escalation/);
  });

  it("fails when the conversation carries no exact date or number", () => {
    const withoutDates = clonePlan();
    withoutDates.turns = withoutDates.turns.map((turn) => ({
      ...turn,
      text: "We talked about it.",
    }));
    assert.throws(() => assertRequiredPhenomena(withoutDates), /exact date/);

    const withoutNumbers = clonePlan();
    withoutNumbers.turns = withoutNumbers.turns.map((turn) => ({
      ...turn,
      text: "We shipped it on Tuesday.",
    }));
    assert.throws(() => assertRequiredPhenomena(withoutNumbers), /exact number/);
  });
});

describe("command line and path containment", () => {
  it("requires both options explicitly", () => {
    assert.deepEqual(
      parseGenerateArgs([
        "--key-file",
        "secrets/openai_api_key/api_key.txt",
        "--output-dir",
        ".local/evidence/un260-fixture",
      ]),
      {
        "key-file": "secrets/openai_api_key/api_key.txt",
        "output-dir": ".local/evidence/un260-fixture",
      },
    );
    assert.throws(() => parseGenerateArgs([]), /--key-file is required|--output-dir is required/);
    assert.throws(
      () => parseGenerateArgs(["--output-dir", ".local/evidence/un260-fixture"]),
      /--key-file is required/,
    );
    assert.throws(
      () => parseGenerateArgs(["--key-file", "secrets/openai_api_key/api_key.txt"]),
      /--output-dir is required/,
    );
  });

  it("rejects positional, unknown, duplicate, and valueless options", () => {
    assert.throws(() => parseGenerateArgs(["generate"]), /positional/);
    assert.throws(() => parseGenerateArgs(["--api-key", "sk-live"]), /Unknown option/);
    assert.throws(
      () =>
        parseGenerateArgs([
          "--key-file",
          "secrets/a.txt",
          "--key-file",
          "secrets/b.txt",
          "--output-dir",
          ".local/evidence/x",
        ]),
      /Duplicate option/,
    );
    assert.throws(
      () => parseGenerateArgs(["--key-file", "--output-dir", ".local/evidence/x"]),
      /Missing value/,
    );
  });

  it("only reads a key file contained in the project secrets directory", () => {
    assert.equal(
      resolveKeyFilePath("secrets/openai_api_key/api_key.txt"),
      join(SECRETS_ROOT, "openai_api_key", "api_key.txt"),
    );
    assert.throws(() => resolveKeyFilePath("secrets/../.env"), /must stay inside secrets/);
    assert.throws(
      () => resolveKeyFilePath(".local/evidence/api_key.txt"),
      /must stay inside secrets/,
    );
    assert.throws(() => resolveKeyFilePath("secrets"), /must not be secrets itself/);
    assert.throws(() => resolveKeyFilePath(""), /must be a path/);
    assert.throws(() => resolveKeyFilePath("secrets/key\0.txt"), /null byte/);
  });

  it("only writes an output directory contained in .local/evidence", () => {
    assert.equal(resolveOutputDir(".local/evidence/un260-x"), join(EVIDENCE_ROOT, "un260-x"));
    assert.throws(() => resolveOutputDir(".local/artifacts/un260-x"), /must stay inside/);
    assert.throws(() => resolveOutputDir(".local/evidence/../artifacts"), /must stay inside/);
    assert.throws(() => resolveOutputDir("work/items"), /must stay inside/);
    assert.throws(() => resolveOutputDir(".local/evidence"), /must not be .local\/evidence itself/);
  });

  it("names every artifact it will write", () => {
    const paths = outputPaths(join(EVIDENCE_ROOT, "un260-x"));
    assert.deepEqual(Object.keys(paths).sort(), Object.keys(OUTPUT_FILES).sort());
    for (const key of Object.keys(OUTPUT_FILES)) {
      assert.equal(paths[key], join(EVIDENCE_ROOT, "un260-x", OUTPUT_FILES[key]));
    }
  });
});

describe("provider WAV validation", () => {
  const samples = Int16Array.from({ length: 480 }, (_, index) => (index % 2 ? 1200 : -1200));
  const canonical = encodePcm16MonoWav(24_000, samples);

  it("accepts a canonical mono PCM16 response", () => {
    const parsed = parseProviderWav(canonical);
    assert.equal(parsed.sampleRate, 24_000);
    assert.equal(parsed.channels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(parsed.encoding, "pcm_s16le");
    assert.equal(parsed.sampleCount, samples.length);
    assert.equal(parsed.durationMs, 20);
    assert.equal(parsed.sha256, createHash("sha256").update(canonical).digest("hex"));
    assert.deepEqual(Array.from(parsed.samples.slice(0, 4)), [-1200, 1200, -1200, 1200]);
  });

  it("accepts the streaming placeholder RIFF and data sizes the endpoint emits", () => {
    const streamed = Buffer.from(canonical);
    streamed.writeUInt32LE(0xffffffff, 4);
    streamed.writeUInt32LE(0xffffffff, 40);
    const parsed = parseProviderWav(streamed);
    assert.equal(parsed.sampleCount, samples.length);
    assert.equal(parsed.sampleRate, 24_000);
  });

  it("accepts an ArrayBuffer or typed array response body", () => {
    const copy = Uint8Array.from(canonical);
    assert.equal(parseProviderWav(copy).sampleCount, samples.length);
    assert.equal(parseProviderWav(copy.buffer).sampleCount, samples.length);
  });

  function mutate(patch) {
    const bytes = Buffer.from(canonical);
    patch(bytes);
    return bytes;
  }

  it("rejects a response that is not a strict mono PCM16 WAV", () => {
    assert.throws(() => parseProviderWav(canonical.subarray(0, 30)), /too short/);
    assert.throws(
      () => parseProviderWav(mutate((b) => b.write("RIFX", 0, "ascii"))),
      /must start with RIFF/,
    );
    assert.throws(() => parseProviderWav(mutate((b) => b.write("AVI ", 8, "ascii"))), /not WAVE/);
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt32LE(999_999, 4))),
      /RIFF length mismatch/,
    );
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt16LE(3, 20))),
      /must be integer PCM/,
    );
    assert.throws(() => parseProviderWav(mutate((b) => b.writeUInt16LE(2, 22))), /must be mono/);
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt16LE(8, 34))),
      /must use 16-bit samples/,
    );
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt32LE(4000, 24))),
      /sample rate must be between/,
    );
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt32LE(1234, 28))),
      /byte rate does not match/,
    );
    assert.throws(
      () => parseProviderWav(mutate((b) => b.write("fmtx", 12, "ascii"))),
      /missing its fmt chunk/,
    );
    assert.throws(
      () => parseProviderWav(encodePcm16MonoWav(24_000, samples).subarray(0, 44)),
      Error,
    );
    assert.throws(() => parseProviderWav("not audio"), /must be a Buffer/);
  });

  it("rejects a WAV whose data chunk escapes the response", () => {
    assert.throws(
      () => parseProviderWav(mutate((b) => b.writeUInt32LE(900_000, 40))),
      /exceeds the response boundary/,
    );
  });
});

describe("resampling", () => {
  it("returns an independent copy when the rates already match", async () => {
    const input = Int16Array.from([0, 100, -100, 200]);
    const output = resamplePcm16(input, 24_000, 24_000);
    assert.deepEqual(Array.from(output), Array.from(input));
    output[0] = 7;
    assert.equal(input[0], 0, "resampling must not alias its input");
  });

  it("scales sample counts to the target rate and preserves the endpoints", async () => {
    const input = Int16Array.from({ length: 2400 }, (_, index) =>
      Math.round(8000 * Math.sin((2 * Math.PI * 200 * index) / 24_000)),
    );
    const up = resamplePcm16(input, 24_000, 48_000);
    assert.equal(up.length, 4800);
    assert.equal(up[0], input[0]);
    const down = resamplePcm16(input, 24_000, 8000);
    assert.equal(down.length, 800);
    assert.equal(down[0], input[0]);
    for (const value of [...up, ...down]) {
      assert.ok(value >= -32_768 && value <= 32_767);
    }
    assert.ok(up instanceof Int16Array && down instanceof Int16Array);
  });

  it("is deterministic and rejects unusable input", async () => {
    const input = Int16Array.from({ length: 1000 }, (_, index) => ((index * 37) % 2000) - 1000);
    assert.deepEqual(
      Array.from(resamplePcm16(input, 24_000, 48_000)),
      Array.from(resamplePcm16(input, 24_000, 48_000)),
    );
    assert.throws(() => resamplePcm16(new Int16Array(0), 24_000, 48_000), /must contain samples/);
    assert.throws(() => resamplePcm16([1, 2, 3], 24_000, 48_000), /must be an Int16Array/);
    assert.throws(() => resamplePcm16(input, 100, 48_000), /source rate must be between/);
  });
});

/* ------------------------------------------------------------------ *
 * A small synthetic plan keeps the scheduling, mixing, and filesystem
 * tests fast and their artifacts tiny.
 * ------------------------------------------------------------------ */

const TEST_SOURCE_RATE = 24_000;
const TEST_OUTPUT_RATE = 8000;
const TEST_DURATIONS_MS = [180, 200, 220, 240, 180, 200, 220, 240, 180, 200, 220, 240];
const TEST_TEXTS = [
  "Status on Halberd is green and the ingest landed Tuesday.",
  "We are holding at forty-two requests per second.",
  "Coverage is ninety-one percent across the board.",
  "Sorry, correction. Ninety-four percent.",
  "QA is blocked on the UsefulNote worker again.",
  "Is that the quorum drift?",
  "Same signature, third time this week.",
  "Sorry to cut in. How long is a restart?",
  "About eight minutes and we lose the run.",
  "I can pin it to the stable node pool.",
  "Decision. We cut the Halberd candidate on March eleventh.",
  "Action item. I will open the pull request today.",
];

function smallPlan(overrides = {}) {
  const speakers = ["ash", "coral", "echo", "sage"].map((voice, index) => ({
    id: `S${index + 1}`,
    label: `Speaker ${index + 1}`,
    role: `role ${index + 1}`,
    voice,
    instructions: `Anonymous speaker ${index + 1} in a quiet office, neutral American English.`,
  }));
  const phenomenaFor = (index) => {
    if (index === 3) return ["correction", "number"];
    if (index === 4) return ["blocker"];
    if (index === 5 || index === 9) return ["overlap", "polite_interruption"];
    if (index === 10) return ["decision", "date"];
    if (index === 11) return ["action_item"];
    if (index === 0) return ["status", "date"];
    return ["status", "number"];
  };
  const turns = TEST_TEXTS.map((text, index) => ({
    id: `t${String(index + 1).padStart(2, "0")}`,
    speaker: `S${(index % 4) + 1}`,
    gapBeforeMs: index === 0 || index === 5 || index === 9 ? 0 : 100,
    overlapWithPreviousMs: index === 5 || index === 9 ? 80 : 0,
    phenomena: phenomenaFor(index),
    text,
  }));
  return {
    schemaVersion: 1,
    id: "sprint-meeting-test",
    title: "Synthetic scheduling fixture",
    synthetic: true,
    syntheticLabel: "SYNTHETIC TEXT-TO-SPEECH AUDIO. No human was recorded.",
    acceptanceClass: "diagnostic_input_preparation_only",
    acceptanceNote: "Diagnostic input preparation only; never milestone acceptance.",
    provider: {
      endpoint: SPEECH_ENDPOINT,
      method: SPEECH_METHOD,
      model: SPEECH_MODEL,
      responseFormat: SPEECH_RESPONSE_FORMAT,
    },
    audio: {
      outputSampleRate: TEST_OUTPUT_RATE,
      channels: 1,
      bitsPerSample: 16,
      leadInMs: 0,
      tailMs: 400,
      peakTarget: 0.89,
    },
    targetDurationMs: { min: 1000, max: 5000 },
    providerBound: { driverLeadSilenceMs: 45_000, driverTailSilenceMs: 2000, absoluteMs: 120_000 },
    overlapPolicy: { maxOverlapMs: 600, maxOverlapCount: 3, maxOverlapRatio: 0.05 },
    requiredPhenomena: [
      "status",
      "blocker",
      "correction",
      "polite_interruption",
      "overlap",
      "date",
      "number",
      "decision",
      "action_item",
    ],
    speakers,
    turns,
    terms: ["Halberd", "UsefulNote", "quorum drift", "forty-two", "March eleventh"],
    ...overrides,
  };
}

describe("turn scheduling and limited overlap", () => {
  const plan = parseFixturePlan(smallPlan());

  it("places gaps after the previous turn and overlaps before it ends", () => {
    const schedule = scheduleTurns(plan, TEST_DURATIONS_MS);
    assert.equal(schedule.sampleRate, TEST_OUTPUT_RATE);
    assert.equal(schedule.turns[0].startMs, 0);
    assert.equal(schedule.turns[1].startMs, 180 + 100);
    const overlapping = schedule.turns[5];
    assert.equal(overlapping.overlapWithPreviousMs, 80);
    assert.equal(overlapping.startMs, schedule.turns[4].endMs - 80);
    assert.ok(overlapping.startMs < schedule.turns[4].endMs, "overlap must start before the end");
    assert.ok(overlapping.endMs > schedule.turns[4].endMs, "overlap must not swallow the turn");
    assert.notEqual(overlapping.speaker, schedule.turns[4].speaker);
    assert.equal(schedule.overlapCount, 2);
    assert.equal(schedule.totalOverlapMs, 160);
  });

  it("keeps the timeline, sample offsets, and total duration consistent", () => {
    const schedule = scheduleTurns(plan, TEST_DURATIONS_MS);
    assert.equal(schedule.speechEndMs, 3260);
    assert.equal(schedule.totalMs, 3660);
    assert.equal(schedule.totalSamples, Math.round((3660 * TEST_OUTPUT_RATE) / 1000));
    for (const turn of schedule.turns) {
      assert.equal(turn.startSample, Math.round((turn.startMs * TEST_OUTPUT_RATE) / 1000));
      assert.ok(turn.startSample >= 0);
      assert.ok(
        turn.startSample + Math.round((turn.durationMs * TEST_OUTPUT_RATE) / 1000) <=
          schedule.totalSamples,
      );
    }
  });

  it("keeps overlap limited relative to the whole conversation", () => {
    const schedule = scheduleTurns(plan, TEST_DURATIONS_MS);
    assert.ok(schedule.totalOverlapMs / schedule.totalMs <= plan.overlapPolicy.maxOverlapRatio);
    const wide = parseFixturePlan(
      smallPlan({
        overlapPolicy: { maxOverlapMs: 600, maxOverlapCount: 3, maxOverlapRatio: 0.001 },
      }),
    );
    assert.throws(() => scheduleTurns(wide, TEST_DURATIONS_MS), /limited-overlap ratio/);
  });

  it("rejects durations that do not align with the plan", () => {
    assert.throws(() => scheduleTurns(plan, TEST_DURATIONS_MS.slice(1)), /one-to-one/);
    assert.throws(
      () =>
        scheduleTurns(
          plan,
          TEST_DURATIONS_MS.map(() => 0),
        ),
      /no rendered audio/,
    );
    const tooShort = [...TEST_DURATIONS_MS];
    tooShort[4] = 50;
    assert.throws(() => scheduleTurns(plan, tooShort), /not shorter than both overlapping turns/);
  });

  it("rejects a conversation outside its target duration window", () => {
    assert.throws(
      () =>
        scheduleTurns(
          plan,
          TEST_DURATIONS_MS.map(() => 1000),
        ),
      /outside the 1000-5000 ms target/,
    );
    const demanding = parseFixturePlan(smallPlan({ targetDurationMs: { min: 4000, max: 5000 } }));
    assert.throws(
      () => scheduleTurns(demanding, TEST_DURATIONS_MS),
      /is 3660 ms, outside the 4000-5000 ms target/,
    );
  });
});

describe("provider duration bound", () => {
  const plan = parseFixturePlan(smallPlan());

  it("reports the prepared media length including the driver lead and tail", () => {
    const bound = assertWithinProviderBound(plan, 65_000);
    assert.equal(bound.conversationMs, 65_000);
    assert.equal(bound.preparedMs, 65_000 + 45_000 + 2000);
    assert.equal(bound.absoluteMs, 120_000);
    assert.equal(bound.marginMs, 8000);
  });

  it("refuses media that reaches or passes the 120-second provider bound", () => {
    assert.throws(() => assertWithinProviderBound(plan, 73_000), /provider bound/);
    assert.throws(() => assertWithinProviderBound(plan, 80_000), /provider bound/);
  });

  it("refuses a plan whose target window could reach the bound", () => {
    // The plan-level invariant is the outer gate: no accepted target window can
    // produce media that reaches 120 seconds once the driver lead and tail are added.
    assert.throws(
      () => parseFixturePlan(smallPlan({ targetDurationMs: { min: 1000, max: 100_000 } })),
      /reaches the provider bound/,
    );
    assert.throws(
      () =>
        parseFixturePlan(
          smallPlan({
            targetDurationMs: { min: 1000, max: 5000 },
            providerBound: {
              driverLeadSilenceMs: 114_000,
              driverTailSilenceMs: 2000,
              absoluteMs: 120_000,
            },
          }),
        ),
      /reaches the provider bound/,
    );
  });

  it("reports the bound alongside every accepted schedule", () => {
    const schedule = scheduleTurns(plan, TEST_DURATIONS_MS);
    assert.equal(schedule.providerBound.conversationMs, schedule.totalMs);
    assert.equal(schedule.providerBound.preparedMs, schedule.totalMs + 45_000 + 2000);
    assert.ok(schedule.providerBound.preparedMs < 120_000);
    assert.ok(schedule.providerBound.marginMs > 0);
  });
});

describe("mixing without clipping", () => {
  it("scales overlapping full-scale tracks below full scale", () => {
    const loud = Int16Array.from({ length: 800 }, () => 32_000);
    const mix = mixTracks(
      [
        { startSample: 0, samples: loud },
        { startSample: 400, samples: loud },
      ],
      { sampleRate: 8000, totalSamples: 1600, peakTarget: 0.89 },
    );
    assert.ok(mix.sourcePeak > 32_767, "the unscaled sum must have exceeded full scale");
    assert.ok(mix.gain < 1);
    assert.ok(mix.mixedPeak <= Math.round(0.89 * 32_767));
    assert.ok(mix.mixedPeak < 32_767);
    for (const sample of mix.samples) assert.ok(Math.abs(sample) < 32_767);
  });

  it("leaves quiet audio untouched", () => {
    const quiet = Int16Array.from({ length: 100 }, (_, index) => index * 10);
    const mix = mixTracks([{ startSample: 10, samples: quiet }], {
      sampleRate: 8000,
      totalSamples: 200,
      peakTarget: 0.89,
    });
    assert.equal(mix.gain, 1);
    assert.deepEqual(Array.from(mix.samples.slice(10, 110)), Array.from(quiet));
    assert.equal(mix.samples[0], 0);
    assert.equal(mix.samples[199], 0);
  });

  it("is deterministic and rejects tracks that escape the timeline", () => {
    const tracks = [
      { startSample: 0, samples: Int16Array.from({ length: 50 }, (_, i) => (i % 7) * 3000) },
      { startSample: 20, samples: Int16Array.from({ length: 50 }, (_, i) => (i % 5) * -4000) },
    ];
    const options = { sampleRate: 8000, totalSamples: 100, peakTarget: 0.89 };
    assert.deepEqual(
      Array.from(mixTracks(tracks, options).samples),
      Array.from(mixTracks(tracks, options).samples),
    );
    assert.throws(
      () => mixTracks([{ startSample: 80, samples: new Int16Array(50) }], options),
      /past the mixed timeline/,
    );
    assert.throws(() => mixTracks([], options), /at least one track/);
    assert.throws(
      () => mixTracks(tracks, { ...options, peakTarget: 1.5 }),
      /peak target must be a number/,
    );
  });
});

describe("artifact shapes", () => {
  const plan = parseFixturePlan(smallPlan());
  const schedule = scheduleTurns(plan, TEST_DURATIONS_MS);

  it("writes the exact reference in scheduled start order", () => {
    const reference = buildReferenceText(plan, schedule);
    const lines = reference.trimEnd().split("\n");
    assert.equal(lines.length, plan.turns.length);
    assert.equal(lines[0], TEST_TEXTS[0]);
    assert.equal(lines[5], TEST_TEXTS[5]);
    assert.ok(reference.endsWith("\n"));
    for (const term of plan.terms) {
      assert.ok(normalizeForMatching(reference).includes(normalizeForMatching(term)));
    }
  });

  it("describes every turn with its timing, phenomena, and synthetic label", () => {
    const turns = buildTurnsArtifact(plan, schedule);
    assert.equal(turns.length, plan.turns.length);
    for (const turn of turns) {
      assert.equal(turn.synthetic, true);
      assert.ok(turn.end > turn.start);
      assert.ok(Array.isArray(turn.phenomena) && turn.phenomena.length > 0);
    }
    assert.equal(turns[5].overlapWithPreviousMs, 80);
  });

  it("describes anonymous speakers, their distinct voices, and the exact model", () => {
    const speakers = buildSpeakersArtifact(plan, []);
    assert.equal(speakers.length, 4);
    assert.equal(new Set(speakers.map((speaker) => speaker.voice)).size, 4);
    for (const speaker of speakers) {
      assert.equal(speaker.anonymous, true);
      assert.equal(speaker.synthetic, true);
      assert.equal(speaker.model, SPEECH_MODEL);
      assert.ok(speaker.turnIds.length > 0);
      assert.ok(speaker.instructions.length > 0);
    }
  });

  it("labels the audio as synthetic and diagnostic only", () => {
    const disclosure = buildDisclosureText(plan);
    assert.match(disclosure, /SYNTHETIC TEXT-TO-SPEECH AUDIO/);
    assert.match(disclosure, /diagnostic_input_preparation_only/);
    assert.match(disclosure, /never milestone acceptance/i);
    assert.ok(disclosure.includes(SPEECH_MODEL));
  });
});

describe("secret non-disclosure", () => {
  it("redacts an exact key and bearer tokens from any message", () => {
    const key = "sk-un260-selftest-not-a-real-key-0000";
    assert.equal(redactSecret(`failed with ${key}`, key), "failed with [REDACTED]");
    assert.equal(redactSecret(`token ${key}`), "token [REDACTED]");
    assert.equal(
      redactSecret("Authorization: Bearer abcdefgh1234"),
      "Authorization: Bearer [REDACTED]",
    );
    assert.equal(publicError(new Error(`boom ${key}`), key), "boom [REDACTED]");
    assert.ok(redactSecret("x".repeat(5000)).length <= 1000);
  });

  it("refuses to persist an artifact that would carry the key", () => {
    const key = "sk-un260-selftest-not-a-real-key-0000";
    assert.throws(() => assertNoSecretDisclosure({ note: key }, key), /disclose the provider key/);
    assert.throws(() => assertNoSecretDisclosure(`header ${key}`), /disclose a bearer token/);
    assert.equal(assertNoSecretDisclosure({ credential: "excluded" }, key), true);
  });

  it("accepts only a single whitespace-free key file", () => {
    assert.equal(normalizeApiKey(Buffer.from("  sk-abc123def\n")), "sk-abc123def");
    assert.equal(normalizeApiKey(Buffer.from("﻿sk-abc123def")), "sk-abc123def");
    assert.throws(() => normalizeApiKey(Buffer.from("   \n")), /empty/);
    assert.throws(() => normalizeApiKey(Buffer.from("sk-one sk-two")), /whitespace-free/);
    assert.throws(() => normalizeApiKey(Buffer.from("x".repeat(5000))), /too large/);
  });
});

/* ------------------------------------------------------------------ *
 * Filesystem generation with a stub speech endpoint. No network.
 * ------------------------------------------------------------------ */

const SELFTEST_KEY = "sk-un260-selftest-not-a-real-key-0000";
const SELFTEST_KEY_DIR = join(SECRETS_ROOT, "un260-generator-selftest");
const SELFTEST_KEY_FILE = join(SELFTEST_KEY_DIR, "fake-api-key.txt");

async function ensureSelftestKeyFile() {
  await mkdir(SELFTEST_KEY_DIR, { recursive: true });
  try {
    await access(SELFTEST_KEY_FILE);
  } catch {
    await writeFile(SELFTEST_KEY_FILE, `${SELFTEST_KEY}\n`, { flag: "wx" }).catch(() => {});
  }
  return SELFTEST_KEY_FILE;
}

/** Deterministic stub of POST /v1/audio/speech that records what it was asked. */
function createStubSpeechEndpoint(calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({
      url,
      method: init.method,
      authorization: init.headers.authorization,
      model: body.model,
      voice: body.voice,
      instructions: body.instructions,
      input: body.input,
      responseFormat: body.response_format,
    });
    const index = calls.length - 1;
    const durationMs = TEST_DURATIONS_MS[index];
    const sampleCount = (TEST_SOURCE_RATE * durationMs) / 1000;
    const amplitude = 9000 + index * 400;
    const samples = Int16Array.from({ length: sampleCount }, (_, position) =>
      Math.round(
        amplitude * Math.sin((2 * Math.PI * (140 + index * 11) * position) / TEST_SOURCE_RATE),
      ),
    );
    const wav = encodePcm16MonoWav(TEST_SOURCE_RATE, samples);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
    };
  };
}

async function readOutputs(dir) {
  const names = await readdir(dir);
  const contents = new Map();
  for (const name of names.sort()) contents.set(name, await readFile(join(dir, name)));
  return contents;
}

describe("generation against a stub speech endpoint", async () => {
  const keyFile = await ensureSelftestKeyFile();
  await mkdir(EVIDENCE_ROOT, { recursive: true });
  const scratch = await mkdtemp(join(EVIDENCE_ROOT, "un260-fixture-selftest-"));
  const planPath = join(scratch, "plan.json");
  await writeFile(planPath, `${JSON.stringify(smallPlan(), null, 2)}\n`);

  const firstDir = join(scratch, "run-a");
  const secondDir = join(scratch, "run-b");
  const firstCalls = [];
  const secondCalls = [];
  const fixedNow = () => new Date("2026-09-12T23:00:00.000Z");

  const first = await generateSprintFixture({
    keyFile,
    outputDir: firstDir,
    planPath,
    fetchImpl: createStubSpeechEndpoint(firstCalls),
    now: fixedNow,
  });
  const second = await generateSprintFixture({
    keyFile,
    outputDir: secondDir,
    planPath,
    fetchImpl: createStubSpeechEndpoint(secondCalls),
    now: fixedNow,
  });

  it("calls the official speech endpoint once per turn with per-speaker settings", () => {
    assert.equal(firstCalls.length, TEST_TEXTS.length);
    const voices = new Set();
    firstCalls.forEach((call, index) => {
      assert.equal(call.url, SPEECH_ENDPOINT);
      assert.equal(call.method, "POST");
      assert.equal(call.model, SPEECH_MODEL);
      assert.equal(call.responseFormat, "wav");
      assert.equal(call.input, TEST_TEXTS[index]);
      assert.ok(SUPPORTED_VOICES.includes(call.voice));
      assert.ok(call.instructions.length > 0, "each request carries speaker instructions");
      assert.equal(call.authorization, `Bearer ${SELFTEST_KEY}`);
      voices.add(call.voice);
    });
    assert.equal(voices.size, 4, "all four distinct voices are used");
  });

  it("writes every artifact with a matching SHA-256 manifest", async () => {
    const outputs = await readOutputs(firstDir);
    assert.deepEqual(
      [...outputs.keys()],
      Object.values(OUTPUT_FILES).sort((left, right) => left.localeCompare(right)),
    );
    const manifest = JSON.parse(outputs.get(OUTPUT_FILES.manifest).toString("utf8"));
    assert.deepEqual(validateFixtureManifest(structuredClone(manifest)), manifest);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.synthetic, true);
    assert.equal(manifest.acceptanceClass, "diagnostic_input_preparation_only");
    assert.equal(manifest.fixtureClass, "synthetic-tts-sprint-conversation");
    assert.equal(manifest.acceptanceClassification, "diagnostic-input-only");
    assert.equal(manifest.provider.model, SPEECH_MODEL);
    assert.equal(manifest.provider.endpoint, SPEECH_ENDPOINT);
    assert.equal(manifest.conversation.speakers, 4);
    assert.equal(manifest.conversation.turns, TEST_TEXTS.length);
    assert.equal(manifest.conversation.overlapCount, 2);
    assert.equal(manifest.audio.clipped, false);
    assert.equal(manifest.audio.sampleRate, TEST_OUTPUT_RATE);
    assert.equal(manifest.audio.durationMs, 3660);
    assert.equal(manifest.audio.path, OUTPUT_FILES.audio);
    assert.equal(manifest.reference.path, OUTPUT_FILES.reference);
    assert.equal(manifest.domainTerms.path, OUTPUT_FILES.terms);
    assert.equal(manifest.turns.path, OUTPUT_FILES.turns);
    assert.equal(manifest.speakers.path, OUTPUT_FILES.speakers);
    for (const record of [
      manifest.audio,
      manifest.reference,
      manifest.domainTerms,
      manifest.turns,
      manifest.speakers,
    ]) {
      assert.match(record.sha256, /^[a-f0-9]{64}$/);
      assert.ok(Number.isSafeInteger(record.byteLength) && record.byteLength > 0);
    }
    assert.equal(manifest.renders.length, TEST_TEXTS.length);
    for (const render of manifest.renders) {
      assert.equal(render.sourceSampleRate, TEST_SOURCE_RATE);
      assert.equal(
        render.resampled,
        true,
        "24 kHz provider audio is resampled to the project rate",
      );
      assert.match(render.sourceSha256, /^[a-f0-9]{64}$/);
    }
    for (const file of manifest.files) {
      const bytes = outputs.get(file.name);
      assert.ok(bytes, `manifest names a missing file: ${file.name}`);
      assert.equal(bytes.length, file.byteLength);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    }
    assert.equal(manifest.files.length, Object.keys(OUTPUT_FILES).length - 1);
    assert.equal(first.durationMs, 3660);
    assert.equal(first.providerBound.preparedMs, 3660 + 45_000 + 2000);
    assert.ok(first.providerBound.marginMs > 0);
  });

  it("writes a valid mono PCM16 WAV at the project sample rate", async () => {
    const audio = parseProviderWav(await readFile(join(firstDir, OUTPUT_FILES.audio)));
    assert.equal(audio.sampleRate, TEST_OUTPUT_RATE);
    assert.equal(audio.channels, 1);
    assert.equal(audio.bitsPerSample, 16);
    assert.equal(audio.sampleCount, Math.round((3660 * TEST_OUTPUT_RATE) / 1000));
    let peak = 0;
    for (const sample of audio.samples) peak = Math.max(peak, Math.abs(sample));
    assert.ok(peak > 0, "generated audio must not be silent");
    assert.ok(peak < 32_767, "generated audio must not clip");
  });

  it("produces byte-identical artifacts from identical inputs", async () => {
    const left = await readOutputs(firstDir);
    const right = await readOutputs(secondDir);
    assert.deepEqual([...left.keys()], [...right.keys()]);
    for (const [name, bytes] of left) {
      assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        createHash("sha256").update(right.get(name)).digest("hex"),
        `${name} is not deterministic`,
      );
    }
    assert.deepEqual(first.files, second.files);
  });

  it("never writes the key, its path, or the secrets directory into any artifact", async () => {
    for (const [name, bytes] of await readOutputs(firstDir)) {
      const text = bytes.toString("latin1");
      assert.ok(!text.includes(SELFTEST_KEY), `${name} contains the key`);
      assert.ok(!/\bsk-[A-Za-z0-9_-]{8,}/.test(text), `${name} contains a bearer token`);
      assert.ok(!text.includes("secrets/"), `${name} names the secrets directory`);
      assert.ok(!text.includes("fake-api-key"), `${name} names the key file`);
    }
    const summary = JSON.stringify(first);
    assert.ok(!summary.includes(SELFTEST_KEY));
    assert.ok(!summary.includes("secrets"));
  });

  it("refuses to overwrite an existing output directory", async () => {
    const calls = [];
    await assert.rejects(
      generateSprintFixture({
        keyFile,
        outputDir: firstDir,
        planPath,
        fetchImpl: createStubSpeechEndpoint(calls),
        now: fixedNow,
      }),
      /Output directory already exists/,
    );
    assert.equal(calls.length, 0, "refusal must happen before any speech request");
  });

  it("refuses an output directory outside .local/evidence before calling the endpoint", async () => {
    const calls = [];
    await assert.rejects(
      generateSprintFixture({
        keyFile,
        outputDir: join(process.cwd(), "work", "items", "un260-fixture"),
        planPath,
        fetchImpl: createStubSpeechEndpoint(calls),
        now: fixedNow,
      }),
      /must stay inside/,
    );
    assert.equal(calls.length, 0);
  });

  it("refuses a key file outside the project secrets directory", async () => {
    const calls = [];
    await assert.rejects(
      generateSprintFixture({
        keyFile: join(scratch, "key.txt"),
        outputDir: join(scratch, "run-c"),
        planPath,
        fetchImpl: createStubSpeechEndpoint(calls),
        now: fixedNow,
      }),
      /must stay inside secrets/,
    );
    assert.equal(calls.length, 0);
  });

  it("refuses a malformed plan before creating anything or calling the endpoint", async () => {
    const calls = [];
    const badPlanPath = join(scratch, "bad-plan.json");
    await writeFile(badPlanPath, JSON.stringify({ schemaVersion: 1, id: "bad" }));
    await assert.rejects(
      generateSprintFixture({
        keyFile,
        outputDir: join(scratch, "run-d"),
        planPath: badPlanPath,
        fetchImpl: createStubSpeechEndpoint(calls),
        now: fixedNow,
      }),
      Error,
    );
    assert.equal(calls.length, 0);
    await assert.rejects(access(join(scratch, "run-d")));
  });
});
