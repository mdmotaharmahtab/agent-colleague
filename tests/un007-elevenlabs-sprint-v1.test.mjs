import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  CLEAR_ADDRESSEE_QA_FIELDS,
  CLEAR_MULTIACTION_FIXTURE_PATH,
  CONTROLLED_ACTION_QA_RESPONSE_SCHEMA,
  CONTROLLED_ACTION_QA_THRESHOLDS,
  DIALOGUE_ENDPOINT,
  FIXTURE_PATH,
  MAX_SEEDS,
  MULTIACTION_FIXTURE_PATH,
  QA_THRESHOLDS,
  QA_PROFILES,
  VOICES_ENDPOINT,
  assertWindowsSystemCa,
  buildDialogueRequest,
  discoverVoices,
  generateElevenLabsSprint,
  parseCliArgs,
  parseElevenLabsPlan,
  parseListeningQa,
  redactError,
  requestDialogue,
  requestListeningQa,
  selectVoices,
  sha256,
} from "../tools/meeting-eval/generate-un007-elevenlabs-sprint-v1.mjs";
import { encodePcm16MonoWav } from "../tools/meeting-eval/generate-sprint-fixture.mjs";

const plan = parseElevenLabsPlan(await readFile(FIXTURE_PATH, "utf8"));
const multiactionPlan = parseElevenLabsPlan(await readFile(MULTIACTION_FIXTURE_PATH, "utf8"));
const clearMultiactionPlan = parseElevenLabsPlan(
  await readFile(CLEAR_MULTIACTION_FIXTURE_PATH, "utf8"),
);

function response(body, { status = 200, headers = {} } = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8");
  const normalized = new Map(
    Object.entries({ "content-length": String(bytes.length), ...headers }).map(([key, value]) => [
      key.toLowerCase(),
      String(value),
    ]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => normalized.get(String(name).toLowerCase()) || null },
    arrayBuffer: async () => bytes,
  };
}

function qaProviderResponse({ accepted = true, durationMs = 1000 } = {}) {
  const scores = Object.fromEntries(
    Object.keys(QA_THRESHOLDS).map((name) => [
      name,
      { score: accepted ? 9 : 4, description: `${name} audible assessment.` },
    ]),
  );
  const assessment = {
    scores,
    johnAddressedNaturally: accepted,
    correctionUnderstoodWithoutRepeatedName: accepted,
    tentativeIdeaRemainedTentative: true,
    benchmarkShapedWording: !accepted,
    sequentialReadAloud: !accepted,
    audibleCompletion: true,
    timestampedObservations: [0.1, 0.3, 0.6, 0.8].map((ratio, index) => ({
      timestampMs: Math.floor(durationMs * ratio),
      observation: `Audible observation ${index + 1}.`,
    })),
    criticalFailures: accepted ? [] : ["The dialogue sounds read aloud."],
    acceptableAsRealOfficeMeeting: accepted,
    verdictReason: accepted
      ? "The complete dialogue sounds like an organic meeting."
      : "The dialogue remains conspicuously staged.",
  };
  return {
    candidates: [
      { content: { parts: [{ text: JSON.stringify(assessment) }] }, finishReason: "STOP" },
    ],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 100, totalTokenCount: 200 },
  };
}

function controlledQaProviderResponse({
  durationMs = 1000,
  missing = [],
  extras = [],
  severeCutoff = false,
  controlledSyntheticTestFitness = true,
  addresseeClarity = null,
} = {}) {
  const responseValue = qaProviderResponse({ accepted: false, durationMs });
  const assessment = JSON.parse(responseValue.candidates[0].content.parts[0].text);
  assessment.scores = {
    overallRealism: { score: 6.5, description: "Clearly synthetic but audibly complete." },
    conversationNaturalness: { score: 7, description: "The office exchange flows naturally." },
    overlapInterruptionRealism: { score: 7, description: "The interruption is understandable." },
    taskRequestOrganicness: { score: 8, description: "The requests fit their surrounding topics." },
  };
  assessment.johnAddressedNaturally = true;
  assessment.correctionUnderstoodWithoutRepeatedName = true;
  assessment.tentativeIdeaRemainedTentative = true;
  assessment.benchmarkShapedWording = false;
  assessment.sequentialReadAloud = true;
  assessment.audibleCompletion = true;
  assessment.acceptableAsRealOfficeMeeting = false;
  assessment.criticalFailures = ["The voices remain recognizably synthetic."];
  assessment.taskFitness = Object.fromEntries(
    CONTROLLED_ACTION_QA_RESPONSE_SCHEMA.properties.taskFitness.required.map((name) => [
      name,
      true,
    ]),
  );
  assessment.missingOrGarbledRequiredDetails = missing;
  assessment.accidentalExtraActions = extras;
  assessment.severeCutoff = severeCutoff;
  assessment.controlledSyntheticTestFitness = controlledSyntheticTestFitness;
  if (addresseeClarity) assessment.addresseeClarity = addresseeClarity;
  assessment.verdictReason =
    "The synthetic voices are obvious, but the meeting flow and all requested work are clear.";
  responseValue.candidates[0].content.parts[0].text = JSON.stringify(assessment);
  return responseValue;
}

function makeWav(marker = 1, sampleCount = 24000) {
  const samples = new Int16Array(sampleCount);
  samples[0] = marker;
  samples[Math.min(100, samples.length - 1)] = -marker;
  return encodePcm16MonoWav(24000, samples);
}

class MemoryStore {
  constructor() {
    this.directories = new Set();
    this.files = new Map();
  }

  async reserveRoot(path) {
    if (this.directories.has(path)) throw new Error("Output directory already exists");
    this.directories.add(path);
  }

  async makeDirectory(path) {
    if (this.directories.has(path)) throw new Error(`Directory already exists: ${path}`);
    this.directories.add(path);
  }

  async writeBytes(path, value) {
    if (this.files.has(path)) throw new Error(`File already exists: ${path}`);
    const bytes = Buffer.from(value);
    this.files.set(path, bytes);
    return { path, byteLength: bytes.length, sha256: sha256(bytes) };
  }

  async writeJson(path, value) {
    return this.writeBytes(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
  }

  json(path) {
    return JSON.parse(this.files.get(path).toString("utf8"));
  }

  allText() {
    return [...this.files.values()].map((bytes) => bytes.toString("utf8")).join("\n");
  }
}

function discoveredVoices() {
  return {
    selected: [
      { speaker: "maya", voiceId: "voice-maya", name: "Maya Voice", category: "premade" },
      { speaker: "priya", voiceId: "voice-priya", name: "Priya Voice", category: "generated" },
    ],
    pages: [
      {
        page: 1,
        request: { method: "GET", url: VOICES_ENDPOINT },
        response: { status: 200, byteLength: 123, sha256: "a".repeat(64) },
      },
    ],
  };
}

function acceptedQa(wavBytes) {
  const audioSha256 = sha256(wavBytes);
  return {
    audioSha256,
    rawResponseBytes: Buffer.from(JSON.stringify(qaProviderResponse()), "utf8"),
    requestMetadata: { model: "gemini-3.8-flash", inlineAudioSha256: audioSha256 },
    responseMetadata: { status: 200, sha256: "b".repeat(64) },
    assessment: {
      acceptedForFixtureComparison: true,
      thresholdPass: true,
      invariantPass: true,
      scores: Object.fromEntries(
        Object.keys(QA_THRESHOLDS).map((name) => [name, { score: 9, description: "Audible." }]),
      ),
    },
  };
}

function acceptedControlledQa(wavBytes) {
  const audioSha256 = sha256(wavBytes);
  const providerResponse = controlledQaProviderResponse();
  return {
    audioSha256,
    rawResponseBytes: Buffer.from(JSON.stringify(providerResponse), "utf8"),
    requestMetadata: {
      model: "gemini-3.8-flash",
      profile: "controlled_multiaction_v2",
      inlineAudioSha256: audioSha256,
    },
    responseMetadata: { status: 200, sha256: "c".repeat(64) },
    assessment: parseListeningQa(providerResponse, 1000, QA_PROFILES.controlled_multiaction_v2),
  };
}

function acceptedClearAddresseeQa(wavBytes) {
  const audioSha256 = sha256(wavBytes);
  const addresseeClarity = Object.fromEntries(
    CLEAR_ADDRESSEE_QA_FIELDS.map((name) => [name, true]),
  );
  const providerResponse = controlledQaProviderResponse({ addresseeClarity });
  return {
    audioSha256,
    rawResponseBytes: Buffer.from(JSON.stringify(providerResponse), "utf8"),
    requestMetadata: {
      model: "gemini-3.8-flash",
      profile: "controlled_multiaction_clear_v3",
      inlineAudioSha256: audioSha256,
    },
    responseMetadata: { status: 200, sha256: "d".repeat(64) },
    assessment: parseListeningQa(
      providerResponse,
      1000,
      QA_PROFILES.controlled_multiaction_clear_v3,
    ),
  };
}

describe("ElevenLabs dialogue-native sprint-meeting fixture", () => {
  it("keeps one organic continuous plan under the provider limit", () => {
    const dialogue = plan.renderPlan.dialogue.map((turn) => turn.text).join("\n");
    assert.equal(plan.renderPlan.seeds.length, 3);
    assert.ok(plan.renderPlan.seeds.length <= MAX_SEEDS);
    assert.ok(dialogue.length <= 2000);
    assert.equal((dialogue.match(/\bJohn\b/g) || []).length, 1);
    assert.match(dialogue, /Hey John, can you put down/);
    assert.match(dialogue, /make my retry note Wednesday instead/);
    assert.match(dialogue, /Mm-hm|\[hesitates\]/);
    assert.match(dialogue, /although—|\[jumping in\]/);
    assert.doesNotMatch(dialogue, /\bprovider|benchmark|test|schema|status|tool call\b/i);
    assert.deepEqual(plan.referenceGroundTruth.expectedToolCalls[0].arguments, {
      request_id: "un007-elevenlabs-retry-breakdown-action",
      title: "Send the retry breakdown to Maya",
      owner: "Priya",
      due_date: "2026-09-16",
    });
  });

  it("keeps V2 under 1600 characters with four separated, corrected actions", () => {
    const dialogue = multiactionPlan.renderPlan.dialogue.map((turn) => turn.text).join("\n");
    const calls = multiactionPlan.referenceGroundTruth.expectedToolCalls;
    assert.ok(dialogue.length <= 1600);
    assert.equal((dialogue.match(/\bJohn\b/g) || []).length, 1);
    assert.deepEqual(
      calls.map((call) => call.name),
      [
        "create_spreadsheet_workbook",
        "create_jira_ticket",
        "upsert_action_item",
        "create_meeting_summary",
      ],
    );
    assert.deepEqual(calls[0].arguments.columns, [
      "Provider",
      "Model",
      "Monthly estimate",
      "Owner",
      "Trial end",
    ]);
    assert.equal(calls[1].arguments.project_key, "USE");
    assert.equal(calls[1].arguments.priority, "high");
    assert.equal(calls[1].arguments.issue_type, "bug");
    assert.equal(calls[2].arguments.owner, "Priya");
    assert.equal(calls[2].arguments.due_date, "2026-09-16");
    assert.equal(calls[3].requestTurnId, "turn-23");
    assert.match(dialogue, /banner could slip to next sprint, maybe/);
    assert.doesNotMatch(dialogue, /\bbenchmark|test|schema|status|tool call|single item\b/i);
  });

  it("keeps V3 clear, natural, spaced, and within one affordable seed", () => {
    const dialogue = clearMultiactionPlan.renderPlan.dialogue.map((turn) => turn.text).join("\n");
    const calls = clearMultiactionPlan.referenceGroundTruth.expectedToolCalls;
    const byId = new Map(clearMultiactionPlan.renderPlan.dialogue.map((turn) => [turn.id, turn]));
    const requestIndexes = calls.map((call) =>
      clearMultiactionPlan.renderPlan.dialogue.findIndex((turn) => turn.id === call.requestTurnId),
    );
    assert.ok(dialogue.length <= 1500);
    assert.equal(clearMultiactionPlan.renderPlan.seeds.length, 1);
    assert.equal((dialogue.match(/\bJohn\b/g) || []).length, 4);
    assert.ok(calls.every((call) => /\bJohn\b/.test(byId.get(call.requestTurnId).text)));
    assert.doesNotMatch(byId.get(calls[2].correctionTurnId).text, /\bJohn\b/);
    assert.deepEqual(
      requestIndexes.slice(1).map((value, index) => value - requestIndexes[index]),
      [8, 4, 6],
    );
    assert.match(dialogue, /Mm-hm/);
    assert.match(dialogue, /\bUm,/);
    assert.match(dialogue, /\bOh—/);
    assert.equal(byId.get("turn-14").text, "Yeah.");
    assert.match(dialogue, /I was going to say imports—no, costs first/);
    assert.match(byId.get("turn-10").text, /although—$/);
    assert.match(byId.get("turn-12").text, /that's where I was going/);
    assert.doesNotMatch(dialogue, /\bbenchmark|test|schema|status|tool call|single item\b/i);
  });

  it("rejects a fourth seed and requires the explicit paid-live confirmation", () => {
    const tooMany = structuredClone(plan);
    tooMany.renderPlan.seeds.push({ name: "fourth-seed", value: 4 });
    assert.throws(() => parseElevenLabsPlan(tooMany), /between one and 3 named seeds/);
    assert.throws(
      () => parseCliArgs(["--output-dir", ".local/evidence/UN-007-elevenlabs-sprint-v1/run-a"]),
      /confirm-paid-live UN-007/,
    );
    assert.throws(
      () =>
        parseCliArgs(["--confirm-paid-live", "UN-007", "--output-dir", ".local/evidence/outside"]),
      /must name a new child/,
    );
    const v2Args = parseCliArgs([
      "--confirm-paid-live",
      "UN-007",
      "--plan",
      "un007-elevenlabs-multiaction-v2",
      "--output-dir",
      ".local/evidence/UN-007-elevenlabs-multiaction-v2/run-20260913-003",
    ]);
    assert.equal(v2Args.planId, "un007-elevenlabs-multiaction-v2");
    assert.equal(v2Args.fixturePath, MULTIACTION_FIXTURE_PATH);
    const v3Args = parseCliArgs([
      "--confirm-paid-live",
      "UN-007",
      "--plan",
      "un007-elevenlabs-multiaction-clear-v3",
      "--output-dir",
      ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004",
    ]);
    assert.equal(v3Args.planId, "un007-elevenlabs-multiaction-clear-v3");
    assert.equal(v3Args.fixturePath, CLEAR_MULTIACTION_FIXTURE_PATH);
    assert.throws(
      () =>
        parseCliArgs([
          "--confirm-paid-live",
          "UN-007",
          "--plan",
          "not-allowlisted",
          "--output-dir",
          ".local/evidence/UN-007-elevenlabs-multiaction-v2/run-x",
        ]),
      /allowlisted ElevenLabs fixture/,
    );
  });

  it("selects distinct conversational voices from the real default-premade metadata shape", () => {
    const returnedDefaults = Array.from({ length: 21 }, (_, index) => ({
      voice_id: `default-${String(index).padStart(2, "0")}`,
      name: `Default ${String(index).padStart(2, "0")}`,
      category: "premade",
      recording_quality: null,
      verified_languages: [
        {
          language: "en",
          locale: "en-US",
          model_id: "eleven_multilingual_v2",
        },
      ],
      labels: {
        use_case: "narration",
        gender: index % 2 ? "male" : "female",
        accent: "american",
      },
    }));
    returnedDefaults[3] = {
      ...returnedDefaults[3],
      voice_id: "conversation-ada",
      name: "Conversation Ada",
      labels: { use_case: "conversational", gender: "female", accent: "american" },
    };
    returnedDefaults[8] = {
      ...returnedDefaults[8],
      voice_id: "conversation-ben",
      name: "Conversation Ben",
      labels: { use_case: "conversational", gender: "male", accent: "british" },
    };
    const selected = selectVoices(returnedDefaults);
    assert.deepEqual(selected, [
      {
        speaker: "maya",
        voiceId: "conversation-ada",
        name: "Conversation Ada",
        category: "premade",
      },
      {
        speaker: "priya",
        voiceId: "conversation-ben",
        name: "Conversation Ben",
        category: "premade",
      },
    ]);
    assert.deepEqual(Object.keys(selected[0]), ["speaker", "voiceId", "name", "category"]);
  });

  it("uses a stable premade fallback and rejects fewer than two valid voice IDs", () => {
    assert.deepEqual(
      selectVoices([
        { voice_id: "voice-z", name: "Zulu", category: "premade", recording_quality: null },
        { voice_id: "voice-a", name: "Alpha", category: "premade", recording_quality: null },
      ]),
      [
        { speaker: "maya", voiceId: "voice-a", name: "Alpha", category: "premade" },
        { speaker: "priya", voiceId: "voice-z", name: "Zulu", category: "premade" },
      ],
    );
    assert.throws(
      () =>
        selectVoices([
          { voice_id: "only-valid", name: "Only", category: "premade" },
          { voice_id: "", name: "Missing id", category: "premade" },
          {
            voice_id: "non-english",
            name: "French",
            category: "premade",
            labels: { language: "fr" },
          },
        ]),
      /Fewer than two valid English premade or owned voice IDs/,
    );
  });

  it("discovers voices with header-only auth and no account-response persistence", async () => {
    const key = "eleven-secret-that-must-not-leak";
    const seen = [];
    const payload = {
      voices: [
        { voice_id: "v1", name: "Alpha", category: "premade" },
        { voice_id: "v2", name: "Beta", category: "premade" },
      ],
      has_more: false,
      account_private_field: "must-not-be-returned",
    };
    const result = await discoverVoices({
      apiKey: key,
      fetchImpl: async (url, options) => {
        seen.push({ url: String(url), options });
        return response(payload, { headers: { "content-type": "application/json" } });
      },
    });
    assert.equal(seen.length, 1);
    assert.ok(seen[0].url.startsWith(`${VOICES_ENDPOINT}?`));
    assert.doesNotMatch(seen[0].url, new RegExp(key));
    assert.equal(seen[0].options.headers["xi-api-key"], key);
    assert.doesNotMatch(JSON.stringify(result), /must-not-be-returned/);
    assert.equal(result.selected.length, 2);
  });

  it("wraps raw PCM and binds dialogue request and response metadata", async () => {
    const key = "eleven-secret-that-must-not-leak";
    const pcm = Buffer.alloc(31 * 24000 * 2);
    pcm.writeInt16LE(321, 0);
    let observed;
    const body = buildDialogueRequest(plan, discoveredVoices().selected, plan.renderPlan.seeds[0]);
    const generated = await requestDialogue({
      apiKey: key,
      body,
      fetchImpl: async (url, options) => {
        observed = { url: String(url), options };
        return response(pcm, { headers: { "content-type": "audio/pcm" } });
      },
    });
    assert.equal(observed.url, `${DIALOGUE_ENDPOINT}?output_format=pcm_24000`);
    assert.equal(observed.options.headers["xi-api-key"], key);
    assert.doesNotMatch(observed.url + observed.options.body, new RegExp(key));
    assert.equal(generated.wavBytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(generated.responseMetadata.durationMs, 31000);
    assert.equal(generated.responseMetadata.wavSha256, sha256(generated.wavBytes));
    assert.equal(generated.requestMetadata.bodySha256, sha256(Buffer.from(observed.options.body)));
  });

  it("performs QA on the exact WAV and applies numeric and semantic gates", async () => {
    const key = "gemini-secret-that-must-not-leak";
    const wavBytes = makeWav(7, 24000);
    let observed;
    const providerPayload = qaProviderResponse({ durationMs: 1000 });
    const result = await requestListeningQa({
      geminiApiKey: key,
      wavBytes,
      fetchImpl: async (url, options) => {
        observed = { url: String(url), options };
        return response(providerPayload, { headers: { "content-type": "application/json" } });
      },
    });
    assert.doesNotMatch(observed.url + observed.options.body, new RegExp(key));
    assert.equal(observed.options.headers["x-goog-api-key"], key);
    assert.equal(result.audioSha256, sha256(wavBytes));
    assert.equal(result.requestMetadata.inlineAudioSha256, sha256(wavBytes));
    assert.equal(result.assessment.acceptedForFixtureComparison, true);
    const rejected = parseListeningQa(qaProviderResponse({ accepted: false }), 1000);
    assert.equal(rejected.acceptedForFixtureComparison, false);
  });

  it("accepts controlled V2 fitness without claiming indistinguishable human audio", () => {
    const accepted = parseListeningQa(
      controlledQaProviderResponse(),
      1000,
      QA_PROFILES.controlled_multiaction_v2,
    );
    assert.equal(accepted.scores.overallRealism.score, 6.5);
    assert.equal(accepted.acceptableAsRealOfficeMeeting, false);
    assert.equal(accepted.sequentialReadAloud, true);
    assert.equal(accepted.acceptedForFixtureComparison, true);
    assert.equal(accepted.acceptedClassification, "owner_accepted_controlled_synthetic_test_input");
    assert.equal(accepted.excludedClassification, "indistinguishable_real_human_audio");
    assert.ok(accepted.controlledTestFitnessScore >= 7);
    assert.deepEqual(CONTROLLED_ACTION_QA_THRESHOLDS, {
      conversationNaturalness: 6.5,
      overlapInterruptionRealism: 5.5,
      taskRequestOrganicness: 7.5,
    });

    const missing = parseListeningQa(
      controlledQaProviderResponse({ missing: ["Jira project key USE was garbled"] }),
      1000,
      QA_PROFILES.controlled_multiaction_v2,
    );
    assert.equal(missing.acceptedForFixtureComparison, false);
    const extra = parseListeningQa(
      controlledQaProviderResponse({ extras: ["Created a banner task"] }),
      1000,
      QA_PROFILES.controlled_multiaction_v2,
    );
    assert.equal(extra.acceptedForFixtureComparison, false);
    const cutoff = parseListeningQa(
      controlledQaProviderResponse({ severeCutoff: true }),
      1000,
      QA_PROFILES.controlled_multiaction_v2,
    );
    assert.equal(cutoff.acceptedForFixtureComparison, false);
  });

  it("requires every V3 task addressee and its elliptical correction to be clear", () => {
    const allClear = Object.fromEntries(CLEAR_ADDRESSEE_QA_FIELDS.map((name) => [name, true]));
    const accepted = parseListeningQa(
      controlledQaProviderResponse({ addresseeClarity: allClear }),
      1000,
      QA_PROFILES.controlled_multiaction_clear_v3,
    );
    assert.equal(accepted.acceptedForFixtureComparison, true);
    assert.equal(accepted.addresseeClarityPass, true);
    assert.equal(accepted.acceptedClassification, "owner_accepted_controlled_synthetic_test_input");
    assert.equal(accepted.excludedClassification, "indistinguishable_real_human_audio");

    const ambiguousJira = { ...allClear, jiraClearlyDirectedToJohn: false };
    const rejected = parseListeningQa(
      controlledQaProviderResponse({ addresseeClarity: ambiguousJira }),
      1000,
      QA_PROFILES.controlled_multiaction_clear_v3,
    );
    assert.equal(rejected.addresseeClarityPass, false);
    assert.equal(rejected.acceptedForFixtureComparison, false);
  });

  it("runs three mocked seeds, persists raw QA, and refuses to overwrite a run", async () => {
    const store = new MemoryStore();
    const outputRoot = "memory/run-one";
    const calls = { discovery: 0, dialogue: [], qa: [] };
    const options = {
      plan,
      outputRoot,
      apiKey: "eleven-secret-that-must-not-leak",
      geminiApiKey: "gemini-secret-that-must-not-leak",
      store,
      discoverVoicesImpl: async () => {
        calls.discovery++;
        return discoveredVoices();
      },
      generateDialogueImpl: async ({ seed, body }) => {
        calls.dialogue.push(seed.name);
        const wavBytes = makeWav(seed.value % 1000);
        return {
          wavBytes,
          requestMetadata: { bodySha256: sha256(Buffer.from(JSON.stringify(body))) },
          responseMetadata: { status: 200, wavSha256: sha256(wavBytes) },
        };
      },
      listeningQaImpl: async ({ wavBytes, seed }) => {
        calls.qa.push(seed.name);
        return acceptedQa(wavBytes);
      },
      now: () => new Date("2026-09-14T00:00:00.000Z"),
    };
    const result = await generateElevenLabsSprint(options);
    assert.equal(calls.discovery, 1);
    assert.deepEqual(
      calls.dialogue,
      plan.renderPlan.seeds.map((seed) => seed.name),
    );
    assert.deepEqual(calls.qa, calls.dialogue);
    assert.deepEqual(result.manifest.acceptedSeeds, calls.dialogue);
    for (const seed of plan.renderPlan.seeds) {
      const rawPath = join(
        outputRoot,
        `seed-${seed.name}-${seed.value}`,
        "listening-qa",
        "raw-provider-response.json",
      );
      assert.ok(store.files.has(rawPath));
      assert.equal(
        store.json(join(outputRoot, `seed-${seed.name}-${seed.value}`, "manifest.json")).listeningQa
          .exactWavSha256,
        sha256(
          store.files.get(join(outputRoot, `seed-${seed.name}-${seed.value}`, "dialogue.wav")),
        ),
      );
    }
    assert.doesNotMatch(
      store.allText(),
      /eleven-secret-that-must-not-leak|gemini-secret-that-must-not-leak/,
    );
    await assert.rejects(() => generateElevenLabsSprint(options), /already exists/);
  });

  it("classifies and ranks V2 only as controlled synthetic test input", async () => {
    const store = new MemoryStore();
    const result = await generateElevenLabsSprint({
      plan: multiactionPlan,
      planPath: MULTIACTION_FIXTURE_PATH,
      outputRoot: "memory/multiaction-v2",
      apiKey: "eleven-secret-that-must-not-leak",
      geminiApiKey: "gemini-secret-that-must-not-leak",
      store,
      discoverVoicesImpl: async () => discoveredVoices(),
      generateDialogueImpl: async ({ seed }) => {
        const wavBytes = makeWav(seed.value % 1000);
        return {
          wavBytes,
          requestMetadata: {},
          responseMetadata: { wavSha256: sha256(wavBytes) },
        };
      },
      listeningQaImpl: async ({ wavBytes, qaProfile }) => {
        assert.equal(qaProfile.id, "controlled_multiaction_v2");
        return acceptedControlledQa(wavBytes);
      },
    });
    assert.equal(result.manifest.plan.fixtureId, "un007-elevenlabs-multiaction-v2");
    assert.equal(
      result.manifest.audioClassificationPolicy.eligibleClassification,
      "owner_accepted_controlled_synthetic_test_input",
    );
    assert.equal(
      result.manifest.audioClassificationPolicy.excludedClassification,
      "indistinguishable_real_human_audio",
    );
    assert.equal(
      result.manifest.groundTruthClassification.scenarioRole,
      "contextual_addressee_ambiguity_control",
    );
    assert.equal(result.manifest.groundTruthClassification.fourActionPositiveGroundTruth, false);
    assert.deepEqual(result.manifest.groundTruthClassification.eligiblePositiveSeeds, []);
    assert.deepEqual(
      result.manifest.acceptedSeeds,
      [...multiactionPlan.renderPlan.seeds.map((seed) => seed.name)].sort(),
    );
    for (const seed of multiactionPlan.renderPlan.seeds) {
      const manifest = store.json(
        join("memory/multiaction-v2", `seed-${seed.name}-${seed.value}`, "manifest.json"),
      );
      assert.equal(
        manifest.audioClassification.acceptedClassification,
        "owner_accepted_controlled_synthetic_test_input",
      );
      assert.equal(
        manifest.audioClassification.excludedClassification,
        "indistinguishable_real_human_audio",
      );
      assert.equal(
        manifest.groundTruthClassification.scenarioRole,
        "contextual_addressee_ambiguity_control",
      );
      assert.equal(
        manifest.groundTruthClassification.eligibleAsFourActionPositiveGroundTruth,
        false,
      );
    }
  });

  it("admits only clear V3 as the one-seed four-action positive fixture", async () => {
    const store = new MemoryStore();
    let dialogueCalls = 0;
    let qaCalls = 0;
    const result = await generateElevenLabsSprint({
      plan: clearMultiactionPlan,
      planPath: CLEAR_MULTIACTION_FIXTURE_PATH,
      outputRoot: "memory/multiaction-clear-v3",
      apiKey: "eleven-secret-that-must-not-leak",
      geminiApiKey: "gemini-secret-that-must-not-leak",
      store,
      discoverVoicesImpl: async () => discoveredVoices(),
      generateDialogueImpl: async ({ seed }) => {
        dialogueCalls++;
        const wavBytes = makeWav(seed.value % 1000);
        return {
          wavBytes,
          requestMetadata: {},
          responseMetadata: { wavSha256: sha256(wavBytes) },
        };
      },
      listeningQaImpl: async ({ wavBytes, qaProfile }) => {
        qaCalls++;
        assert.equal(qaProfile.id, "controlled_multiaction_clear_v3");
        return acceptedClearAddresseeQa(wavBytes);
      },
    });
    assert.equal(dialogueCalls, 1);
    assert.equal(qaCalls, 1);
    assert.deepEqual(result.manifest.acceptedSeeds, ["clear-handoffs"]);
    assert.deepEqual(result.manifest.groundTruthClassification.eligiblePositiveSeeds, [
      "clear-handoffs",
    ]);
    assert.equal(
      result.manifest.groundTruthClassification.scenarioRole,
      "clear_addressee_four_action_positive_ground_truth",
    );
    assert.equal(result.manifest.groundTruthClassification.fourActionPositiveGroundTruth, true);
    const seedManifest = store.json(
      join("memory/multiaction-clear-v3", "seed-clear-handoffs-61007", "manifest.json"),
    );
    assert.equal(
      seedManifest.groundTruthClassification.eligibleAsFourActionPositiveGroundTruth,
      true,
    );
  });

  it("isolates a failed seed and redacts credentials from every artifact", async () => {
    const store = new MemoryStore();
    const elevenKey = "eleven-secret-that-must-not-leak";
    const geminiKey = "gemini-secret-that-must-not-leak";
    const result = await generateElevenLabsSprint({
      plan,
      outputRoot: "memory/failure-isolation",
      apiKey: elevenKey,
      geminiApiKey: geminiKey,
      store,
      discoverVoicesImpl: async () => discoveredVoices(),
      generateDialogueImpl: async ({ seed }) => {
        if (seed.name === "cross-talk") {
          throw new Error(`upstream exposed ${elevenKey} and ${geminiKey}`);
        }
        const wavBytes = makeWav(seed.value % 1000);
        return { wavBytes, requestMetadata: {}, responseMetadata: { wavSha256: sha256(wavBytes) } };
      },
      listeningQaImpl: async ({ wavBytes }) => acceptedQa(wavBytes),
    });
    assert.deepEqual(result.manifest.acceptedSeeds, ["quiet-floor", "loose-standup"]);
    assert.equal(result.manifest.failedSeedCount, 1);
    const failure = store.json(
      join("memory/failure-isolation", "seed-cross-talk-43007", "failure.json"),
    );
    assert.equal(failure.error, "upstream exposed [REDACTED] and [REDACTED]");
    assert.doesNotMatch(store.allText(), new RegExp(`${elevenKey}|${geminiKey}`));
  });

  it("fails only the seed whose QA hash does not bind its exact WAV", async () => {
    const store = new MemoryStore();
    const result = await generateElevenLabsSprint({
      plan,
      outputRoot: "memory/hash-binding",
      apiKey: "eleven-secret-that-must-not-leak",
      geminiApiKey: "gemini-secret-that-must-not-leak",
      store,
      discoverVoicesImpl: async () => discoveredVoices(),
      generateDialogueImpl: async ({ seed }) => {
        const wavBytes = makeWav(seed.value % 1000);
        return { wavBytes, requestMetadata: {}, responseMetadata: { wavSha256: sha256(wavBytes) } };
      },
      listeningQaImpl: async ({ wavBytes, seed }) => {
        const qa = acceptedQa(wavBytes);
        if (seed.name === "cross-talk") qa.audioSha256 = "0".repeat(64);
        return qa;
      },
    });
    assert.deepEqual(result.manifest.acceptedSeeds, ["quiet-floor", "loose-standup"]);
    assert.match(
      store.json(join("memory/hash-binding", "seed-cross-talk-43007", "failure.json")).error,
      /did not bind the exact seed WAV/,
    );
  });

  it("diagnoses missing Windows system CA and redacts TLS/token failures", () => {
    assert.throws(() => assertWindowsSystemCa("win32", {}), /NODE_USE_SYSTEM_CA=1/);
    assert.doesNotThrow(() => assertWindowsSystemCa("win32", { NODE_USE_SYSTEM_CA: "1" }));
    assert.equal(
      redactError(new Error("unable_to_get_issuer_cert_locally")),
      "TLS certificate validation failed. On Windows, launch the project Node runtime with NODE_USE_SYSTEM_CA=1.",
    );
    assert.equal(redactError(new Error("bad sk_exampletoken123")), "bad [REDACTED]");
  });
});
