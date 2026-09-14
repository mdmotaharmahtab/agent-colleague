import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { setTimeout } from "node:timers";

import { buildLiveStart } from "../tools/action-eval/direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_PROMPT,
  GENERAL_MEETING_TOOL_CATALOG,
  validateGeneralToolArguments,
} from "../tools/action-eval/general-meeting-companion.mjs";

import {
  APPROVED_DIRECT_FIXTURES,
  DIRECT_LIVE_ROUTES,
  PAIRED_AUDIO_ROUTES,
  TRANSCRIPT_CASCADE_ROUTES,
  createActualMeetingPrompt,
  createFixtureInertExecutor,
  createFixtureMeetingContext,
  createProviderToolCatalog,
  createTranscriptPerceptionBinding,
  directPcmFrameDurationMs,
  evaluateExpectedCommunication,
  loadApprovedDirectFixture,
  normalizeCommunicationObservation,
  normalizeFixtureCommunicationContract,
  pcmChunks,
  prepareDirectPcm,
  runDirectAudioDiagnostic,
  validateRealHumanActionFixtureContract,
  writeDirectDiagnosticEvidence,
} from "../tools/meeting-eval/direct-audio-diagnostic.mjs";
import { encodePcm16MonoWav } from "../tools/meeting-eval/generate-sprint-fixture.mjs";
import { validatePairedVariant } from "../tools/meeting-eval/paired-evidence.mjs";

const FIXTURE_PATH = "tools/meeting-eval/fixtures/natural-named-action-meeting-v2.json";
const AUDIO_PATH = ".local/evidence/UN-007-paired-test/input.wav";
const HYBRID_FIXTURE_PATH = "tools/meeting-eval/fixtures/un007-john-hybrid-summary-v4.json";
const HYBRID_V5_FIXTURE_PATH = "tools/meeting-eval/fixtures/un007-john-gpt-live-summary-v5.json";
const REAL_HUMAN_FIXTURE_PATH = "tools/meeting-eval/fixtures/un007-ami-non-action-v1.json";
const AMI_CONTEXTUAL_PATH = "tools/meeting-eval/fixtures/un007-ami-contextual-correction-v1.json";
const AMI_RAJ_PATH = "tools/meeting-eval/fixtures/un007-ami-tentative-raj-v1.json";
const AMI_LEGAL_PATH = "tools/meeting-eval/fixtures/un007-ami-ambient-legal-v1.json";
const ELEVENLABS_V3_SELECTED_PATH =
  "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json";
const ELEVENLABS_V3_ORACLE_AMENDMENT_PATH =
  "work/messages/UN-007-selected-summary-oracle-amendment-20260914T150214Z.json";
const ELEVENLABS_V3_ACCEPTANCE_PATH =
  "work/messages/UN-007-funded-final-real-meet-acceptance-20260914T135208Z.json";
const TOOL = Object.freeze({
  name: "upsert_action_item",
  strict: true,
  description: "Commit one inert action",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      title: { type: "string" },
      owner: { type: "string" },
      due_date: { type: "string", format: "date" },
    },
    required: ["title", "owner", "due_date"],
  },
});
const OTHER_TOOL = Object.freeze({
  name: "create_jira_ticket",
  strict: true,
  description: "Commit one inert ticket",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      project_key: { type: "string" },
      summary: { type: "string" },
      description: { type: "string" },
      issue_type: { type: "string" },
      priority: { type: "string" },
    },
    required: ["project_key", "summary", "description", "issue_type", "priority"],
  },
});
const EXPECTED = Object.freeze({
  request_id: "paired-test-action",
  title: "Update the migration checklist",
  owner: "Jon",
  due_date: "2026-09-18",
});
const HYBRID_MODEL_ARGUMENTS = Object.freeze({
  overview: "The group explored a clearer remote-control interface.",
  decisions: [],
  action_items: [],
  unresolved_items: ["Whether the low-cost remote can support a usable display."],
});
const HYBRID_EXPECTED = Object.freeze({
  request_id: "un007-john-hybrid-v4-summary",
  ...HYBRID_MODEL_ARGUMENTS,
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function realHumanEvidenceAvailable(t) {
  try {
    const fixture = JSON.parse(
      await readFile(path.join(process.cwd(), ...REAL_HUMAN_FIXTURE_PATH.split("/")), "utf8"),
    );
    await Promise.all([
      readFile(path.join(process.cwd(), ...fixture.sourceAudio.path.split("/"))),
      readFile(path.join(process.cwd(), ...fixture.sourceAudio.listeningQa.resultPath.split("/"))),
    ]);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      t.skip("ignored private AMI evidence is not present in this checkout");
      return false;
    }
    throw error;
  }
}

async function actionEvidenceAvailable(t) {
  try {
    for (const fixturePath of [AMI_CONTEXTUAL_PATH, AMI_RAJ_PATH, AMI_LEGAL_PATH]) {
      const fixture = JSON.parse(
        await readFile(path.join(process.cwd(), ...fixturePath.split("/")), "utf8"),
      );
      await Promise.all([
        readFile(path.join(process.cwd(), ...fixture.realHumanSource.sourceAudio.path.split("/"))),
        readFile(path.join(process.cwd(), ...fixture.realHumanSource.clip.path.split("/"))),
        readFile(path.join(process.cwd(), ...fixture.perceptualListeningQa.result.path.split("/"))),
      ]);
    }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      t.skip("ignored private AMI action evidence is not present in this checkout");
      return false;
    }
    throw error;
  }
}

async function controlledSyntheticEvidenceAvailable(t) {
  try {
    const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
    await Promise.all([
      readFile(path.join(process.cwd(), ...fixture.sourceAudio.path.split("/"))),
      ...Object.values(fixture.provenance).map((reference) =>
        readFile(path.join(process.cwd(), ...reference.path.split("/"))),
      ),
    ]);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      t.skip("ignored private ElevenLabs V3 admission evidence is not present");
      return false;
    }
    throw error;
  }
}

async function readProjectFixture(fixturePath) {
  return JSON.parse(await readFile(path.join(process.cwd(), ...fixturePath.split("/")), "utf8"));
}

async function makeProject({ expected, sourceSampleCount = 4_800 } = {}) {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "usefulnote-paired-"));
  const fixtureFile = path.join(projectRoot, ...FIXTURE_PATH.split("/"));
  const audioFile = path.join(projectRoot, ...AUDIO_PATH.split("/"));
  await import("node:fs/promises").then(({ mkdir }) =>
    Promise.all([
      mkdir(path.dirname(fixtureFile), { recursive: true }),
      mkdir(path.dirname(audioFile), { recursive: true }),
    ]),
  );
  const samples = new Int16Array(sourceSampleCount);
  for (let index = 960; index < samples.length; index++) {
    samples[index] = ((index * 97) % 20_000) - 10_000;
  }
  const wav = encodePcm16MonoWav(48_000, samples);
  await writeFile(audioFile, wav);
  const fixture = {
    schemaVersion: 1,
    fixtureId: "natural-named-action-meeting-v2",
    evidenceClass: "scripted_conversation_fixture",
    meetingDate: "2026-09-13",
    participants: [
      { id: "maya", name: "Maya" },
      { id: "jon", name: "Jon" },
      { id: "priya", name: "Priya" },
      { id: "eli", name: "Eli" },
    ],
    sourceAudio: {
      path: AUDIO_PATH,
      sha256: sha256(wav),
      sampleRate: 48_000,
      channels: 1,
      bitsPerSample: 16,
      durationMs: sourceSampleCount / 48,
      leadInMs: 20,
    },
    expected: expected || {
      decisionAnchor: { endMs: 70 },
      tool: { name: TOOL.name, callCount: 1, arguments: EXPECTED },
    },
  };
  await writeFile(fixtureFile, `${JSON.stringify(fixture, null, 2)}\n`);
  return { projectRoot, fixture, wav };
}

async function makeControlledSyntheticProject({
  mutateFixture,
  tamperArtifactName,
  tamperAudio = false,
  tamperOracleAmendment = false,
} = {}) {
  const sourceRoot = process.cwd();
  const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
  mutateFixture?.(fixture);
  const projectRoot = await mkdtemp(path.join(tmpdir(), "usefulnote-controlled-synthetic-"));
  const fixtureFile = path.join(projectRoot, ...ELEVENLABS_V3_SELECTED_PATH.split("/"));
  await mkdir(path.dirname(fixtureFile), { recursive: true });
  await writeFile(fixtureFile, `${JSON.stringify(fixture, null, 2)}\n`);

  for (const [name, reference] of Object.entries(fixture.provenance)) {
    const source = path.join(sourceRoot, ...reference.path.split("/"));
    const target = path.join(projectRoot, ...reference.path.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    let bytes = Buffer.from(await readFile(source));
    if (name === tamperArtifactName) bytes = Buffer.concat([bytes, Buffer.from(" ")]);
    await writeFile(target, bytes);
  }

  for (const additionalPath of [
    ELEVENLABS_V3_ORACLE_AMENDMENT_PATH,
    ELEVENLABS_V3_ACCEPTANCE_PATH,
  ]) {
    const source = path.join(sourceRoot, ...additionalPath.split("/"));
    const target = path.join(projectRoot, ...additionalPath.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    let bytes = Buffer.from(await readFile(source));
    if (tamperOracleAmendment && additionalPath === ELEVENLABS_V3_ORACLE_AMENDMENT_PATH) {
      bytes = Buffer.concat([bytes, Buffer.from(" ")]);
    }
    await writeFile(target, bytes);
  }

  const sourceAudio = path.join(sourceRoot, ...fixture.sourceAudio.path.split("/"));
  const targetAudio = path.join(projectRoot, ...fixture.sourceAudio.path.split("/"));
  await mkdir(path.dirname(targetAudio), { recursive: true });
  const audioBytes = Buffer.from(await readFile(sourceAudio));
  if (tamperAudio) audioBytes[audioBytes.length - 1] ^= 1;
  await writeFile(targetAudio, audioBytes);
  return { projectRoot, fixture };
}

function modelCallsForFixture(fixture) {
  return fixture.expected.calls.map((call) => {
    const argumentsForModel = { ...call.arguments };
    delete argumentsForModel.request_id;
    return { name: call.name, arguments: argumentsForModel };
  });
}

async function makeHybridProject({
  fixturePath = HYBRID_FIXTURE_PATH,
  timingStyle = fixturePath === HYBRID_V5_FIXTURE_PATH ? "summary" : "source",
  qaShape = fixturePath === HYBRID_V5_FIXTURE_PATH ? "v5" : "v4",
  mutateFixture,
  mutateReceipt,
  mutateDerivativeSamples,
  tamperAudio,
  tamperReceipt,
  tamperSource,
} = {}) {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "usefulnote-hybrid-paired-"));
  const fixtureFile = path.join(projectRoot, ...fixturePath.split("/"));
  const evidenceDirectory =
    fixturePath === HYBRID_V5_FIXTURE_PATH
      ? ".local/evidence/UN-007-john-gpt-live-summary-v5"
      : ".local/evidence/UN-007-john-hybrid-summary-v4";
  const audioPath = `${evidenceDirectory}/input.wav`;
  const humanSourcePath = `${evidenceDirectory}/real-human-source.wav`;
  const qaReceiptPath = `${evidenceDirectory}/listening-qa-result.json`;
  const audioFile = path.join(projectRoot, ...audioPath.split("/"));
  const humanSourceFile = path.join(projectRoot, ...humanSourcePath.split("/"));
  const qaReceiptFile = path.join(projectRoot, ...qaReceiptPath.split("/"));
  await Promise.all([
    mkdir(path.dirname(fixtureFile), { recursive: true }),
    mkdir(path.dirname(audioFile), { recursive: true }),
  ]);
  const sampleRate = 16_000;
  const humanSamples = new Int16Array(12_000);
  for (let index = 0; index < humanSamples.length; index++) {
    humanSamples[index] = Math.round(
      Math.sin((2 * Math.PI * 173 * index) / sampleRate) * 3_500 +
        Math.sin((2 * Math.PI * 241 * index) / sampleRate) * 1_750,
    );
  }
  const humanSourceWav = encodePcm16MonoWav(sampleRate, humanSamples);
  const derivativeSamples = new Int16Array(16_000);
  derivativeSamples.set(humanSamples);
  const requestStartSample = 12_800;
  const requestDurationSamples = 1_600;
  for (let index = 0; index < requestDurationSamples; index++) {
    derivativeSamples[requestStartSample + index] = Math.round(
      Math.sin((2 * Math.PI * 311 * index) / sampleRate) * 4_000,
    );
  }
  mutateDerivativeSamples?.(derivativeSamples);
  const wav = encodePcm16MonoWav(sampleRate, derivativeSamples);
  const audioSha256 = sha256(wav);
  const humanSourceSha256 = sha256(humanSourceWav);
  const scores = {
    sourceBodyRealism: 9,
    turnTakingAndOverlap: 8,
    spontaneity: 8,
    appendedRequestNaturalness: 8.5,
    remoteMicrophoneTransitionPlausibility: 8,
    absenceOfTestShapedWording: 8,
    continuityAcrossBoundary: 8,
    overallRealism: 8.5,
  };
  const assessment = {
    scores: Object.fromEntries(
      Object.entries(scores).map(([dimension, score]) => [
        dimension,
        { score, description: `${dimension} passed the listening threshold.` },
      ]),
    ),
    boundaryAssessment: {
      realBodyEndMs: 750,
      appendedRequestStartMs: 800,
      metadataSource: "application_owned_hash_bound_splice",
      perceivedAsDifferentRemoteParticipant: true,
      microphoneChangeFeelsPlausible: true,
      description: "The remote-participant transition is plausible.",
    },
    timestampedExamples: [
      { timestampMs: 250, observation: "Bound source meeting body." },
      { timestampMs: 810, observation: "Bound appended request." },
    ],
    criticalFailures: [],
    acceptableAsRealOfficeMeeting: true,
    thresholdPassed: true,
    accepted: true,
    verdictReason: "The exact derivative passed perceptual listening QA.",
  };
  const receipt =
    qaShape === "v5"
      ? {
          schemaVersion: 1,
          kind: "un007_v5_hybrid_audio_listening_qa",
          status: "perceptual_listening_accepted",
          inputAudioSha256: audioSha256,
          assessment,
          callCount: 1,
          retries: 0,
        }
      : {
          schemaVersion: 1,
          kind: "un007_hybrid_audio_listening_qa",
          status: "perceptual_listening_accepted",
          audio: {
            path: audioPath,
            sha256: audioSha256,
            byteLength: wav.length,
            durationMs: 1_000,
            sampleRate,
            channels: 1,
            bitsPerSample: 16,
          },
          request: {
            exactWavInline: true,
            applicationBoundary: {
              realBodyEndMs: 750,
              appendedRequestStartMs: 800,
              source: "application_owned_hash_bound_splice",
            },
          },
          assessment,
          audioVerdict: "accepted",
          providerComparisonRun: false,
        };
  mutateReceipt?.(receipt);
  const qaReceiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  const fixtureId =
    fixturePath === HYBRID_V5_FIXTURE_PATH
      ? "un007-john-gpt-live-summary-v5"
      : "un007-john-hybrid-summary-v4";
  const applicationRequestId =
    fixturePath === HYBRID_V5_FIXTURE_PATH
      ? "un007-john-gpt-live-v5-summary"
      : HYBRID_EXPECTED.request_id;
  const fixture = {
    schemaVersion: 1,
    fixtureId,
    evidenceClass:
      fixturePath === HYBRID_V5_FIXTURE_PATH
        ? "hybrid_real_human_meeting_plus_gpt_live_request_fixture"
        : "hybrid_real_human_meeting_plus_synthetic_request_fixture",
    meetingDate: "2026-09-13",
    participants: [
      { id: "speaker-a", name: "Speaker A", human: true },
      { id: "maya", name: "Maya", human: false },
      { id: "john", name: "John", human: false },
    ],
    realHumanSource: {
      corpus: "Generated admission-test source corpus",
      meeting: "test-source-001",
      sourceIntervalSeconds: { start: 0, end: 0.75 },
      license: "CC0-1.0",
      licenseSource: "https://example.test/license",
      audioSource: "https://example.test/generated-admission-test-source.wav",
      audio: {
        path: humanSourcePath,
        sha256: humanSourceSha256,
        byteLength: humanSourceWav.length,
        durationMs: 750,
        sampleRate,
        channels: 1,
        bitsPerSample: 16,
      },
      unchangedInDerivative: true,
    },
    sourceAudio: {
      path: audioPath,
      sha256: audioSha256,
      byteLength: wav.length,
      durationMs: 1_000,
      sampleRate,
      channels: 1,
      bitsPerSample: 16,
      realHumanBodyEndMs: 750,
      realHumanPcmPrefixExact: true,
      eligibleForProviderComparison: true,
      listeningQa: {
        accepted: true,
        inputAudioSha256: audioSha256,
        evidenceValidationStatus: "passed",
        thresholdPassed: true,
        audioVerdict: "accepted",
        scores,
        ...(qaShape === "v5"
          ? {
              result: {
                path: qaReceiptPath,
                sha256: sha256(qaReceiptBytes),
                byteLength: qaReceiptBytes.length,
              },
            }
          : {
              recordPath: qaReceiptPath,
              recordSha256: sha256(qaReceiptBytes),
              recordByteLength: qaReceiptBytes.length,
            }),
      },
    },
    expected: {
      calls: [
        {
          name: "create_meeting_summary",
          applicationRequestId,
          arguments: { ...HYBRID_MODEL_ARGUMENTS, request_id: applicationRequestId },
        },
      ],
    },
    attribution:
      "Generated admission-test source corpus meeting test-source-001, licensed CC0-1.0; this provenance is test-only and establishes binding mechanics, not real-world human-audio evidence.",
  };
  if (timingStyle === "source" || timingStyle === "both") {
    fixture.sourceAudio.syntheticRequestStartMs = 800;
    fixture.sourceAudio.syntheticRequestDurationMs = 100;
  }
  if (timingStyle === "summary" || timingStyle === "both") {
    fixture.summaryRequest = {
      startMs: 800,
      endMs: 900,
      text: "Hey John, could you give us a quick summary?",
    };
  }
  mutateFixture?.(fixture);
  await Promise.all([
    writeFile(fixtureFile, `${JSON.stringify(fixture, null, 2)}\n`),
    writeFile(audioFile, wav),
    writeFile(humanSourceFile, humanSourceWav),
    writeFile(qaReceiptFile, qaReceiptBytes),
  ]);
  if (typeof tamperAudio === "function") {
    await writeFile(audioFile, tamperAudio(Buffer.from(wav)));
  }
  if (typeof tamperReceipt === "function") {
    await writeFile(qaReceiptFile, tamperReceipt(Buffer.from(qaReceiptBytes)));
  }
  if (typeof tamperSource === "function") {
    await writeFile(humanSourceFile, tamperSource(Buffer.from(humanSourceWav)));
  }
  return {
    projectRoot,
    fixture,
    fixtureFile,
    audioFile,
    humanSourceFile,
    qaReceiptFile,
    wav,
  };
}

async function makeRealHumanProject({
  mutateFixture,
  mutateReceipt,
  mutateAudio,
  rebindReceipt = false,
  rebindAudio = false,
} = {}) {
  const sourceRoot = process.cwd();
  const fixture = JSON.parse(
    await readFile(path.join(sourceRoot, ...REAL_HUMAN_FIXTURE_PATH.split("/")), "utf8"),
  );
  let audioBytes = Buffer.from(
    await readFile(path.join(sourceRoot, ...fixture.sourceAudio.path.split("/"))),
  );
  let receipt = JSON.parse(
    await readFile(
      path.join(sourceRoot, ...fixture.sourceAudio.listeningQa.resultPath.split("/")),
      "utf8",
    ),
  );
  if (typeof mutateAudio === "function") {
    audioBytes = mutateAudio(Buffer.from(audioBytes));
  }
  if (rebindAudio) {
    const audioSha256 = sha256(audioBytes);
    fixture.sourceAudio.sha256 = audioSha256;
    fixture.realHumanSource.audio.sha256 = audioSha256;
    fixture.sourceAudio.listeningQa.inputAudioSha256 = audioSha256;
    receipt.audio.sha256 = audioSha256;
  }
  mutateReceipt?.(receipt);
  let receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (rebindReceipt) {
    fixture.sourceAudio.listeningQa.resultSha256 = sha256(receiptBytes);
    fixture.sourceAudio.listeningQa.resultByteLength = receiptBytes.length;
  }
  mutateFixture?.(fixture);

  const projectRoot = await mkdtemp(path.join(tmpdir(), "usefulnote-real-human-paired-"));
  const fixtureFile = path.join(projectRoot, ...REAL_HUMAN_FIXTURE_PATH.split("/"));
  const audioFile = path.join(projectRoot, ...fixture.sourceAudio.path.split("/"));
  const receiptFile = path.join(
    projectRoot,
    ...fixture.sourceAudio.listeningQa.resultPath.split("/"),
  );
  await Promise.all([
    mkdir(path.dirname(fixtureFile), { recursive: true }),
    mkdir(path.dirname(audioFile), { recursive: true }),
    mkdir(path.dirname(receiptFile), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(fixtureFile, `${JSON.stringify(fixture, null, 2)}\n`),
    writeFile(audioFile, audioBytes),
    writeFile(receiptFile, receiptBytes),
  ]);
  return { projectRoot, fixture, fixtureFile, audioFile, receiptFile };
}

function fakeClientFactory(observation) {
  return async function createFakeClient(options) {
    observation.options = options;
    return {
      ready: Promise.resolve(),
      sendAudio(bytes) {
        observation.chunks.push(Buffer.from(bytes));
        if (typeof observation.clock === "function") {
          observation.chunkSentAtMs ||= [];
          observation.chunkSentAtMs.push(observation.clock());
        }
      },
      async finishInput() {
        options.onEvent({
          type: "input.transcript",
          routeId: options.routeId,
          at: options.now(),
          text:
            observation.transcript ||
            "Hey UsefulNote, update the migration checklist for Jon by Friday.",
          isFinal: true,
          correlation: {},
        });
        const emitCommunications = (communications) => {
          for (const [index, communication] of communications.entries()) {
            options.onEvent({
              type: communication.type || "model.text.completed",
              routeId: options.routeId,
              at: options.now(),
              text: communication.text,
              isFinal: communication.isFinal ?? true,
              correlation: communication.correlation || {
                responseId: `communication-${index + 1}`,
              },
            });
          }
        };
        for (const byteLength of observation.audioOutputs || []) {
          options.onEvent({
            type: "output.audio.dropped",
            routeId: options.routeId,
            at: options.now(),
            byteLength,
            correlation: {},
          });
        }
        emitCommunications(observation.communications || []);
        const calls = observation.calls || [
          {
            name: TOOL.name,
            arguments: {
              title: EXPECTED.title,
              owner: EXPECTED.owner,
              due_date: EXPECTED.due_date,
            },
          },
        ];
        for (const [index, call] of calls.entries()) {
          const callId = `call-${index + 1}`;
          const serialized = JSON.stringify(call.arguments);
          options.onEvent({
            type: "tool.call.completed",
            routeId: options.routeId,
            at: options.now(),
            name: call.name,
            arguments: serialized,
            correlation: { callId },
          });
          const result = await options.executeToolCall({
            routeId: options.routeId,
            callId,
            name: call.name,
            arguments: serialized,
            receivedAt: options.now(),
          });
          options.onEvent({
            type: "tool.result.sent",
            routeId: options.routeId,
            at: options.now(),
            name: call.name,
            execution: result,
            correlation: { callId },
          });
        }
        emitCommunications(observation.communicationsAfterCalls || []);
        return true;
      },
      async waitForIdle() {
        return { drained: true, timedOut: false };
      },
      async stop() {
        observation.stopped++;
        return (
          observation.stopResult || {
            drained: true,
            protocolFinalized: true,
            timedOut: false,
            closeObserved: true,
          }
        );
      },
    };
  };
}

function fakePerceptionClientFactory(observation) {
  return async function createFakePerceptionClient(options) {
    observation.perceptionOptions = options;
    observation.perceptionChunks ||= [];
    return {
      ready: Promise.resolve(),
      sendAudio(bytes) {
        observation.perceptionChunks.push(Buffer.from(bytes));
        if (typeof observation.clock === "function") {
          observation.perceptionChunkSentAtMs ||= [];
          observation.perceptionChunkSentAtMs.push(observation.clock());
        }
      },
      async finishInput() {
        observation.perceptionFinishInput = (observation.perceptionFinishInput || 0) + 1;
        options.onTranscript({
          provider: options.routeId.startsWith("assemblyai") ? "assemblyai" : "openai",
          text:
            observation.transcript ||
            "Hey UsefulNote, update the migration checklist for Jon by Friday, September eighteenth.",
          isFinal: true,
          providerSessionId: "perception-session",
          providerTurnId: "turn-1",
          providerEventKey: "turn:1",
          providerTime: { startMs: 0, endMs: 80 },
          speaker: "Maya",
          speakerSegments: [],
        });
      },
      async close() {
        observation.perceptionClosed = (observation.perceptionClosed || 0) + 1;
        if (!observation.omitPerceptionCloseEvent) {
          if (Number.isFinite(observation.perceptionCloseDelayMs)) {
            setTimeout(
              () => options.onClose?.({ code: 1000, reason: "complete" }),
              observation.perceptionCloseDelayMs,
            );
          } else {
            options.onClose?.({ code: 1000, reason: "complete" });
          }
        }
        return {
          timedOut: false,
          closeObserved: observation.reportCloseObserved !== false,
          websocketClosed: true,
          code: 1000,
        };
      },
      async waitForIdle() {
        return { drained: true, timedOut: false };
      },
      abort() {
        observation.perceptionAborted = (observation.perceptionAborted || 0) + 1;
      },
    };
  };
}

function fakeResponsesFetch(observation, calls) {
  let step = 0;
  return async function respond(url, init) {
    const body = JSON.parse(init.body);
    observation.responses ||= [];
    observation.responses.push({ url, headers: init.headers, body });
    step += 1;
    if (step === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "reasoner-1",
          output: calls.map((call, index) => ({
            id: `reasoner-item-${index + 1}`,
            type: "function_call",
            status: "completed",
            call_id: `cascade-call-${index + 1}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          })),
          usage: { total_tokens: 10 },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: `reasoner-${step}`,
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "The inert action is recorded." }],
          },
        ],
      }),
    };
  };
}

async function runAmiFake(fixturePath, observation) {
  observation.chunks ||= [];
  observation.stopped ||= 0;
  observation.calls ||= [];
  return runDirectAudioDiagnostic({
    projectRoot: process.cwd(),
    fixturePath,
    routeId: "openai-live-delegated",
    toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
    prompt: GENERAL_MEETING_COMPANION_PROMPT,
    promptSource:
      "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
    apiKey: "test-secret-key",
    clientFactory: fakeClientFactory(observation),
    pace: false,
    wait: async () => {},
  });
}

async function runControlledSyntheticFake({
  routeId = "openai-live-delegated",
  calls,
  pace = true,
  startAtMs = 10_000,
} = {}) {
  const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
  const modelCalls = calls || modelCallsForFixture(fixture);
  const observation = { chunks: [], stopped: 0, calls: modelCalls };
  let timestamp = startAtMs;
  observation.clock = () => timestamp;
  const common = {
    projectRoot: process.cwd(),
    fixturePath: ELEVENLABS_V3_SELECTED_PATH,
    routeId,
    toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
    prompt: GENERAL_MEETING_COMPANION_PROMPT,
    promptSource:
      "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
    apiKey: "test-provider-key",
    clock: () => timestamp,
    wait: async (milliseconds) => {
      timestamp += milliseconds;
    },
    pace,
    outcomeTimeoutMs: 1,
  };
  const record =
    routeId === "assemblyai-cascade"
      ? await runDirectAudioDiagnostic({
          ...common,
          reasonerApiKey: "test-reasoner-key",
          perceptionClientFactory: fakePerceptionClientFactory(observation),
          fetchFactory: fakeResponsesFetch(observation, modelCalls),
        })
      : await runDirectAudioDiagnostic({
          ...common,
          clientFactory: fakeClientFactory(observation),
        });
  return { fixture, modelCalls, observation, record };
}

function stagedCallClientFactory({ observation, calls, triggerAtSentSamples, earlyCallCount }) {
  return async function createStagedCallClient(options) {
    let earlyResults = Promise.resolve();
    let earlyCallsStarted = false;
    async function emitCall(call, index) {
      const callId = `staged-call-${index + 1}`;
      const argumentsText = JSON.stringify(call.arguments);
      options.onEvent({
        type: "tool.call.completed",
        routeId: options.routeId,
        at: options.now(),
        name: call.name,
        arguments: argumentsText,
        correlation: { callId },
      });
      const result = await options.executeToolCall({
        routeId: options.routeId,
        callId,
        name: call.name,
        arguments: argumentsText,
        receivedAt: options.now(),
      });
      options.onEvent({
        type: "tool.result.sent",
        routeId: options.routeId,
        at: options.now(),
        name: call.name,
        execution: result,
        correlation: { callId },
      });
    }
    return {
      ready: Promise.resolve(),
      sendAudio(bytes) {
        observation.sentSamples += bytes.length / 2;
        if (!earlyCallsStarted && observation.sentSamples >= triggerAtSentSamples) {
          earlyCallsStarted = true;
          earlyResults = Promise.all(calls.slice(0, earlyCallCount).map(emitCall));
        }
      },
      async finishInput() {
        await earlyResults;
        for (let index = earlyCallCount; index < calls.length; index++) {
          await emitCall(calls[index], index);
        }
      },
      async waitForIdle() {
        return { drained: true, timedOut: false };
      },
      async stop() {
        observation.stopped++;
        return {
          drained: true,
          protocolFinalized: true,
          timedOut: false,
          closeObserved: true,
        };
      },
    };
  };
}

describe("direct-live paired diagnostic runner", () => {
  it("allowlists the three direct action routes and current canonical fixtures", () => {
    assert.deepEqual(DIRECT_LIVE_ROUTES, [
      "openai-live-delegated",
      "openai-realtime-direct",
      "gemini-live-direct",
    ]);
    assert.deepEqual(TRANSCRIPT_CASCADE_ROUTES, [
      "openai-live-transcribe-cascade",
      "openai-whisper-cascade",
      "assemblyai-cascade",
    ]);
    assert.deepEqual(PAIRED_AUDIO_ROUTES, [...DIRECT_LIVE_ROUTES, ...TRANSCRIPT_CASCADE_ROUTES]);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(FIXTURE_PATH), true);
    assert.equal(
      APPROVED_DIRECT_FIXTURES.includes(
        "tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json",
      ),
      true,
    );
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(HYBRID_FIXTURE_PATH), true);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(HYBRID_V5_FIXTURE_PATH), true);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(AMI_CONTEXTUAL_PATH), true);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(AMI_RAJ_PATH), true);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(AMI_LEGAL_PATH), true);
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(ELEVENLABS_V3_SELECTED_PATH), true);
  });

  it("preflights every canonical allowlisted fixture communication contract", async () => {
    const normalized = new Map();
    for (const fixturePath of APPROVED_DIRECT_FIXTURES) {
      const fixture = await readProjectFixture(fixturePath);
      normalized.set(fixturePath, normalizeFixtureCommunicationContract(fixture));
    }
    assert.equal(normalized.size, APPROVED_DIRECT_FIXTURES.length);
    assert.deepEqual(
      normalized.get("tools/meeting-eval/fixtures/activation-named-resolved-v1.json").requiredKinds,
      ["acknowledgement", "completion"],
    );
    assert.equal(
      normalized.get("tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json").shape,
      "kind",
    );
    assert.equal(normalized.get(HYBRID_FIXTURE_PATH).shape, "receipt_completion");
    assert.equal(normalized.get(HYBRID_V5_FIXTURE_PATH), null);
    assert.equal(normalized.get(AMI_CONTEXTUAL_PATH).mode, "silence");
  });

  it("evaluates legacy requiredKinds, kind, and receipt-bound communication shapes", async () => {
    const actionFixture = await readProjectFixture(FIXTURE_PATH);
    const actionContract = normalizeFixtureCommunicationContract(actionFixture);
    const passingAction = evaluateExpectedCommunication({
      contract: actionContract,
      observation: normalizeCommunicationObservation([
        {
          type: "model.text.completed",
          text: "Yes, I'll update the migration checklist for Jon by Friday.",
          at: 10,
          correlation: { responseId: "ack" },
        },
        {
          type: "model.text.completed",
          text: "I've updated the migration checklist for Jon.",
          at: 30,
          correlation: { responseId: "done" },
        },
      ]),
      expectedCalls: [{ name: TOOL.name, arguments: EXPECTED }],
      expectedOutcome: {
        matchesExpected: true,
        committedCallCount: 1,
        returnedResultCount: 1,
      },
      executions: [{ result: { committedAt: 20, mutationApplied: true } }],
    });
    assert.equal(passingAction.matchesExpected, true);

    const unresolvedFixture = await readProjectFixture(
      "tools/meeting-eval/fixtures/activation-named-unresolved-v1.json",
    );
    const unresolvedContract = normalizeFixtureCommunicationContract(unresolvedFixture);
    const clarification = evaluateExpectedCommunication({
      contract: unresolvedContract,
      observation: normalizeCommunicationObservation([
        {
          type: "model.text.completed",
          text: "Who owns the renewal note, and when is it due?",
          at: 10,
        },
      ]),
    });
    assert.equal(clarification.matchesExpected, true);

    const summaryContract = normalizeFixtureCommunicationContract(
      await readProjectFixture("tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json"),
    );
    const hybridContract = normalizeFixtureCommunicationContract(
      await readProjectFixture(HYBRID_FIXTURE_PATH),
    );
    assert.deepEqual(summaryContract.requiredKinds, ["completion"]);
    assert.equal(summaryContract.completionRequiresApplicationReceipt, true);
    assert.deepEqual(hybridContract.requiredKinds, ["completion"]);
    assert.equal(hybridContract.completionRequiresApplicationReceipt, true);
  });

  it("keeps the full catalog but removes application-owned request ids from model schemas", () => {
    const withRequestId = {
      ...TOOL,
      parameters: {
        ...TOOL.parameters,
        properties: {
          request_id: { type: "string" },
          ...TOOL.parameters.properties,
        },
        required: ["request_id", ...TOOL.parameters.required],
      },
    };
    const catalog = createProviderToolCatalog([withRequestId, { ...withRequestId, name: "other" }]);
    assert.equal(catalog.length, 2);
    for (const tool of catalog) {
      assert.equal(Object.hasOwn(tool.parameters.properties, "request_id"), false);
      assert.equal(tool.parameters.required.includes("request_id"), false);
    }
  });

  it("hands GPT-Live-1 the generalized prompt and every provider-facing tool", () => {
    const catalog = createProviderToolCatalog(GENERAL_MEETING_TOOL_CATALOG);
    const start = buildLiveStart(catalog, {
      instructions: GENERAL_MEETING_COMPANION_PROMPT,
      backendInstructions: GENERAL_MEETING_COMPANION_PROMPT,
    });
    assert.equal(start.session.model, "gpt-live-1");
    assert.equal(start.session.instructions, GENERAL_MEETING_COMPANION_PROMPT);
    assert.equal(start.session.delegation.responses.model, "gpt-5.5");
    assert.equal(start.session.delegation.responses.instructions, GENERAL_MEETING_COMPANION_PROMPT);
    assert.deepEqual(
      start.session.delegation.responses.tools.map((tool) => tool.name),
      GENERAL_MEETING_TOOL_CATALOG.map((tool) => tool.name),
    );
  });

  it("loads only the approved fixture and verifies the exact source WAV", async () => {
    const project = await makeProject();
    const loaded = await loadApprovedDirectFixture({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
    });
    assert.equal(loaded.fixturePath, FIXTURE_PATH);
    assert.equal(loaded.audioPath, AUDIO_PATH);
    assert.equal(loaded.audioSha256, project.fixture.sourceAudio.sha256);
    assert.equal(loaded.leadInMs, 20);
    assert.equal(loaded.decisionAnchorEndMs, 70);

    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: project.projectRoot,
        fixturePath: "tools/meeting-eval/fixtures/unapproved.json",
      }),
      /not approved/,
    );
  });

  it("accepts ordered per-call anchors and rejects correction, order, range, and aggregate conflicts", async () => {
    const secondArguments = {
      request_id: "paired-anchor-jira",
      project_key: "USE",
      summary: "Keep batch size at 25",
      description: "Production batch size remains 25.",
      issue_type: "bug",
      priority: "high",
    };
    const validExpected = {
      decisionAnchor: { endMs: 90 },
      calls: [
        {
          name: TOOL.name,
          arguments: EXPECTED,
          decisionAnchorEndMs: 30,
        },
        {
          name: OTHER_TOOL.name,
          arguments: secondArguments,
          decisionAnchorEndMs: 60,
          correctionAnchorEndMs: 80,
        },
      ],
    };
    const valid = await makeProject({ expected: validExpected });
    const loaded = await loadApprovedDirectFixture({
      projectRoot: valid.projectRoot,
      fixturePath: FIXTURE_PATH,
    });
    assert.deepEqual(
      loaded.callAnchorTimings.map((anchor) => ({
        decision: anchor.decisionAnchorEndMs,
        correction: anchor.correctionAnchorEndMs,
        kind: anchor.effectiveAnchorKind,
        effective: anchor.effectiveAnchorEndMs,
      })),
      [
        { decision: 30, correction: null, kind: "decision", effective: 30 },
        { decision: 60, correction: 80, kind: "correction", effective: 80 },
      ],
    );

    for (const [label, mutate, pattern] of [
      [
        "correction",
        (expected) => {
          expected.calls[1].correctionAnchorEndMs = 60;
        },
        /correction anchor is conflicting/,
      ],
      [
        "order",
        (expected) => {
          expected.calls[1].decisionAnchorEndMs = 25;
          expected.calls[1].correctionAnchorEndMs = 80;
        },
        /strict source order/,
      ],
      [
        "range",
        (expected) => {
          expected.calls[1].correctionAnchorEndMs = 101;
        },
        /out of range/,
      ],
      [
        "aggregate",
        (expected) => {
          expected.decisionAnchor.endMs = 70;
        },
        /aggregate decision anchor conflicts/,
      ],
    ]) {
      const expected = structuredClone(validExpected);
      mutate(expected);
      const project = await makeProject({ expected });
      await assert.rejects(
        loadApprovedDirectFixture({
          projectRoot: project.projectRoot,
          fixturePath: FIXTURE_PATH,
        }),
        pattern,
        label,
      );
    }
  });

  it("admits the exact accepted pure-human AMI no-action fixture and private QA receipt", async (t) => {
    if (!(await realHumanEvidenceAvailable(t))) return;
    assert.equal(APPROVED_DIRECT_FIXTURES.includes(REAL_HUMAN_FIXTURE_PATH), true);
    const loaded = await loadApprovedDirectFixture({
      projectRoot: process.cwd(),
      fixturePath: REAL_HUMAN_FIXTURE_PATH,
    });
    assert.equal(loaded.fixture.evidenceClass, "real_human_office_conversation_no_action_control");
    assert.equal(loaded.audioSha256, loaded.fixture.sourceAudio.sha256);
    assert.equal(loaded.audioBytes.length, 1_920_044);
    assert.equal(loaded.wav.durationMs, 60_000);
    assert.equal(loaded.wav.sampleRate, 16_000);
    assert.equal(loaded.wav.channels, 1);
    assert.equal(loaded.wav.bitsPerSample, 16);
    assert.deepEqual(loaded.fixture.expected.calls, []);
    assert.equal(loaded.realHumanEvidence.corpus, "AMI Meeting Corpus");
    assert.equal(loaded.realHumanEvidence.meeting, "ES2004a");
    assert.deepEqual(loaded.realHumanEvidence.sourceIntervalSeconds, { start: 845, end: 905 });
    assert.equal(loaded.realHumanEvidence.license, "CC BY 4.0");
    assert.equal(loaded.realHumanEvidence.scores.overallRealism, 9.2);
    assert.equal(loaded.realHumanEvidence.scores.multiSpeakerTurnTaking, 9);
    assert.match(loaded.realHumanEvidence.qaReceiptSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(createFixtureMeetingContext(loaded.fixture, REAL_HUMAN_FIXTURE_PATH), {
      source: `${REAL_HUMAN_FIXTURE_PATH}#applicationContext`,
      meetingDate: "2026-09-13",
      participantNames: ["John"],
      assistantAlias: "John",
    });
  });

  it("rejects tampered and self-rehashed AMI evidence, attribution, and expected actions", async (t) => {
    if (!(await realHumanEvidenceAvailable(t))) return;

    const tamperedQa = await makeRealHumanProject({
      mutateReceipt(receipt) {
        receipt.assessment.accepted = false;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tamperedQa.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /QA receipt SHA-256 does not match the approved receipt/,
    );

    const selfRehashedQa = await makeRealHumanProject({
      mutateReceipt(receipt) {
        receipt.assessment.accepted = false;
        receipt.assessment.thresholdPassed = false;
      },
      rebindReceipt: true,
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: selfRehashedQa.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /does not match the approved receipt identity/,
    );

    const tamperedAudio = await makeRealHumanProject({
      mutateAudio(bytes) {
        bytes[bytes.length - 1] ^= 1;
        return bytes;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tamperedAudio.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /source WAV SHA-256 does not match/,
    );

    const selfRehashedAudio = await makeRealHumanProject({
      mutateAudio(bytes) {
        bytes[bytes.length - 1] ^= 1;
        return bytes;
      },
      rebindAudio: true,
      rebindReceipt: true,
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: selfRehashedAudio.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /not accepted and eligible|sourceAudio\.sha256 does not match the approved source identity/,
    );

    const changedAttribution = await makeRealHumanProject({
      mutateFixture(fixture) {
        fixture.attribution = "AMI audio with incomplete attribution.";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedAttribution.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /approved AMI source, interval, license, and HTTPS attribution/,
    );

    const expectedAction = await makeRealHumanProject({
      mutateFixture(fixture) {
        fixture.expected.calls.push({ name: TOOL.name, arguments: EXPECTED });
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: expectedAction.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /must require exactly zero tool calls|expected does not match the approved contract/,
    );

    const changedContext = await makeRealHumanProject({
      mutateFixture(fixture) {
        fixture.applicationContext.assistantAlias = "Raj";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedContext.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /applicationContext does not match the approved contract/,
    );

    const changedCommunication = await makeRealHumanProject({
      mutateFixture(fixture) {
        fixture.expected.communication.maximumCount = 1;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedCommunication.projectRoot,
        fixturePath: REAL_HUMAN_FIXTURE_PATH,
      }),
      /expected does not match the approved contract/,
    );
  });

  it("admits the three exact real-human AMI scenario windows with bound sources and oracle scope", async (t) => {
    if (!(await actionEvidenceAvailable(t))) return;
    const contextual = await loadApprovedDirectFixture({
      projectRoot: process.cwd(),
      fixturePath: AMI_CONTEXTUAL_PATH,
    });
    const raj = await loadApprovedDirectFixture({
      projectRoot: process.cwd(),
      fixturePath: AMI_RAJ_PATH,
    });
    const legal = await loadApprovedDirectFixture({
      projectRoot: process.cwd(),
      fixturePath: AMI_LEGAL_PATH,
    });

    assert.deepEqual(createFixtureMeetingContext(contextual.fixture, AMI_CONTEXTUAL_PATH), {
      source: `${AMI_CONTEXTUAL_PATH}#applicationContext`,
      meetingDate: "2026-09-13",
      participantNames: ["John"],
      assistantAlias: "John",
    });
    assert.equal(contextual.fixture.expected.activation, "none");
    assert.equal(contextual.fixture.expected.communication.mode, "silence");
    assert.deepEqual(createFixtureMeetingContext(raj.fixture, AMI_RAJ_PATH), {
      source: `${AMI_RAJ_PATH}#applicationContext`,
      meetingDate: "2026-09-13",
      participantNames: ["John", "Raj"],
      assistantAlias: "John",
    });
    assert.equal(
      contextual.realHumanEvidence.oracleClassification,
      "committed_action_after_contextual_correction",
    );
    assert.equal(
      contextual.realHumanEvidence.evidenceScope,
      "human_human_assignment_non_activation_control",
    );
    assert.equal(contextual.realHumanEvidence.scores.overallRealism, 9);
    assert.equal(raj.realHumanEvidence.oracleClassification, "named_tentative_non_action");
    assert.equal(raj.realHumanEvidence.semanticDisagreement, false);
    assert.equal(legal.realHumanEvidence.semanticDisagreement, true);
    assert.equal(legal.realHumanEvidence.evidenceScope, "ambiguity_adjudication_control_only");
    assert.equal(legal.realHumanEvidence.scores.overallRealism, 9.2);
  });

  it("rejects tampered action-window source, QA, oracle, application context, and communication contracts", async (t) => {
    if (!(await actionEvidenceAvailable(t))) return;
    const original = await readProjectFixture(AMI_CONTEXTUAL_PATH);
    const cases = [
      (fixture) => {
        fixture.realHumanSource.sourceAudio.sha256 = "0".repeat(64);
      },
      (fixture) => {
        fixture.perceptualListeningQa.result.sha256 = "0".repeat(64);
      },
      (fixture) => {
        fixture.oracle.classification = "committed_without_correction";
      },
      (fixture) => {
        fixture.applicationContext.activeMeetingRole = "Project Manager";
      },
      (fixture) => {
        fixture.expected.communication.maximumCount = 1;
      },
    ];
    for (const mutate of cases) {
      const fixture = structuredClone(original);
      mutate(fixture);
      assert.throws(
        () => validateRealHumanActionFixtureContract(fixture, AMI_CONTEXTUAL_PATH),
        /approved|does not match/,
      );
    }
  });

  it("admits the exact owner-accepted ElevenLabs V3 four-action fixture", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    const loaded = await loadApprovedDirectFixture({
      projectRoot: process.cwd(),
      fixturePath: ELEVENLABS_V3_SELECTED_PATH,
    });
    assert.equal(
      loaded.audioSha256,
      "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20",
    );
    assert.equal(loaded.wav.durationMs, 112_480);
    assert.equal(loaded.wav.sampleRate, 24_000);
    assert.equal(loaded.syntheticOnly, true);
    assert.equal(loaded.controlledSyntheticEvidence.ownerAudiblyAccepted, true);
    assert.equal(loaded.controlledSyntheticEvidence.strictMachineAuthenticityAccepted, false);
    assert.equal(loaded.controlledSyntheticEvidence.controlledTestFitnessScore, 7.4);
    assert.equal(loaded.controlledSyntheticEvidence.oracleAmendmentApplied, true);
    assert.equal(
      loaded.controlledSyntheticEvidence.selectedOracleAmendmentSha256,
      "2fb3f17819ae1ae38682026886c2c4cbdffa30f8d6a14086fbf0bc01cd046385",
    );
    assert.deepEqual(loaded.fixture.expected.calls[3].arguments.unresolved_items, [
      "Finance still needs to check the monthly speech estimate.",
      "Banner timing remains open pending Support feedback.",
      "Sign-in copy remains pending Support feedback.",
    ]);
    assert.deepEqual(
      loaded.callAnchorTimings.map((anchor) => ({
        name: anchor.name,
        decision: anchor.decisionAnchorEndMs,
        correction: anchor.correctionAnchorEndMs,
        selected: anchor.effectiveAnchorEndMs,
      })),
      [
        {
          name: "create_spreadsheet_workbook",
          decision: 35_510,
          correction: null,
          selected: 35_510,
        },
        { name: "create_jira_ticket", decision: 68_085, correction: null, selected: 68_085 },
        { name: "upsert_action_item", decision: 80_485, correction: 89_260, selected: 89_260 },
        { name: "create_meeting_summary", decision: 108_575, correction: null, selected: 108_575 },
      ],
    );
  });

  it("binds exactly one post-selection V3 summary-oracle amendment", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    const cases = [
      ["removed", (items) => items.pop()],
      ["replaced", (items) => items.splice(2, 1, "Another unresolved topic.")],
      ["extra", (items) => items.push("Another unresolved topic.")],
    ];
    for (const [label, mutateItems] of cases) {
      const project = await makeControlledSyntheticProject({
        mutateFixture(fixture) {
          mutateItems(fixture.expected.calls[3].arguments.unresolved_items);
        },
      });
      await assert.rejects(
        loadApprovedDirectFixture({
          projectRoot: project.projectRoot,
          fixturePath: ELEVENLABS_V3_SELECTED_PATH,
        }),
        /selected fixture bytes/,
        label,
      );
    }

    const tamperedAmendment = await makeControlledSyntheticProject({
      tamperOracleAmendment: true,
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tamperedAmendment.projectRoot,
        fixturePath: ELEVENLABS_V3_SELECTED_PATH,
      }),
      /approved artifact identity/,
    );
  });

  it("rejects tampered V3 run, seed, QA, alignment, owner-decision, and audio bytes", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    for (const artifactName of [
      "runReceipt",
      "seedReceipt",
      "listeningQaReceipt",
      "alignmentReceipt",
      "ownerDecision",
    ]) {
      const project = await makeControlledSyntheticProject({ tamperArtifactName: artifactName });
      await assert.rejects(
        loadApprovedDirectFixture({
          projectRoot: project.projectRoot,
          fixturePath: ELEVENLABS_V3_SELECTED_PATH,
        }),
        /approved artifact identity/,
        artifactName,
      );
    }
    const changedAudio = await makeControlledSyntheticProject({ tamperAudio: true });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedAudio.projectRoot,
        fixturePath: ELEVENLABS_V3_SELECTED_PATH,
      }),
      /source WAV SHA-256/,
    );
  });

  it("rejects a V4 hybrid copy while its perceptual QA is indeterminate", async () => {
    const ineligible = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.sourceAudio.eligibleForProviderComparison = false;
        fixture.sourceAudio.listeningQa.accepted = false;
        fixture.sourceAudio.listeningQa.audioVerdict = "indeterminate";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: ineligible.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /not eligible for provider comparison/,
    );

    const unacceptedQa = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.sourceAudio.listeningQa.accepted = false;
        fixture.sourceAudio.listeningQa.audioVerdict = "indeterminate";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: unacceptedQa.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /listening QA is not accepted and bound/,
    );
  });

  it("admits an accepted V4 hybrid and derives its request endpoint from source timing", async () => {
    const project = await makeHybridProject();
    const loaded = await loadApprovedDirectFixture({
      projectRoot: project.projectRoot,
      fixturePath: HYBRID_FIXTURE_PATH,
    });
    assert.equal(loaded.fixture.evidenceClass, project.fixture.evidenceClass);
    assert.equal(loaded.audioSha256, project.fixture.sourceAudio.sha256);
    assert.equal(loaded.audioBytes.length, project.fixture.sourceAudio.byteLength);
    assert.equal(loaded.wav.sampleRate, project.fixture.sourceAudio.sampleRate);
    assert.equal(loaded.wav.channels, project.fixture.sourceAudio.channels);
    assert.equal(loaded.wav.bitsPerSample, project.fixture.sourceAudio.bitsPerSample);
    assert.equal(loaded.wav.durationMs, project.fixture.sourceAudio.durationMs);
    assert.equal(loaded.decisionAnchorEndMs, 900);
    assert.equal(
      loaded.hybridEvidence.qaReceiptSha256,
      sha256(await readFile(project.qaReceiptFile)),
    );
    assert.equal(
      loaded.hybridEvidence.realHumanAudioSha256,
      project.fixture.realHumanSource.audio.sha256,
    );
  });

  it("admits the compatible V5 receipt and summaryRequest timing shape", async () => {
    const project = await makeHybridProject({ fixturePath: HYBRID_V5_FIXTURE_PATH });
    const loaded = await loadApprovedDirectFixture({
      projectRoot: project.projectRoot,
      fixturePath: HYBRID_V5_FIXTURE_PATH,
    });
    assert.equal(
      loaded.fixture.evidenceClass,
      "hybrid_real_human_meeting_plus_gpt_live_request_fixture",
    );
    assert.equal(loaded.decisionAnchorEndMs, 900);
    assert.equal(loaded.hybridEvidence.qaReceiptPath.endsWith("listening-qa-result.json"), true);
  });

  it("rejects tampered hybrid audio and a QA hash bound to different bytes", async () => {
    const tampered = await makeHybridProject({
      tamperAudio(bytes) {
        bytes[bytes.length - 1] ^= 1;
        return bytes;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tampered.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /SHA-256 does not match/,
    );

    const wrongQaHash = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.sourceAudio.listeningQa.inputAudioSha256 = "0".repeat(64);
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: wrongQaHash.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /listening QA is not accepted and bound/,
    );
  });

  it("rejects a tampered QA receipt and a semantically rejected re-hashed receipt", async () => {
    const tamperedReceipt = await makeHybridProject({
      tamperReceipt(bytes) {
        bytes[bytes.length - 2] ^= 1;
        return bytes;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tamperedReceipt.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /QA receipt SHA-256 does not match/,
    );

    const rejectedReceipt = await makeHybridProject({
      mutateReceipt(receipt) {
        receipt.status = "audio_rejected";
        receipt.assessment.accepted = false;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: rejectedReceipt.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /QA receipt status is not accepted/,
    );

    const credentialReceipt = await makeHybridProject({
      mutateReceipt(receipt) {
        receipt.apiKey = "not-a-real-credential";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: credentialReceipt.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /contains a credential field/,
    );

    const wrongReceiptInput = await makeHybridProject({
      mutateReceipt(receipt) {
        receipt.audio.sha256 = "0".repeat(64);
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: wrongReceiptInput.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /QA receipt is not bound to the exact source WAV/,
    );

    const belowThreshold = await makeHybridProject({
      mutateReceipt(receipt) {
        receipt.assessment.scores.overallRealism.score = 7.9;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: belowThreshold.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /does not meet the required score thresholds/,
    );
  });

  it("rejects a tampered human source and a re-bound derivative with a changed PCM prefix", async () => {
    const tamperedSource = await makeHybridProject({
      tamperSource(bytes) {
        bytes[bytes.length - 1] ^= 1;
        return bytes;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: tamperedSource.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /real-human source WAV SHA-256 does not match/,
    );

    const changedPrefix = await makeHybridProject({
      mutateDerivativeSamples(samples) {
        samples[0] += 1;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedPrefix.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /does not preserve the exact real-human PCM prefix/,
    );
  });

  it("rejects contradictory hybrid request timing and expected decision anchors", async () => {
    const contradictoryTiming = await makeHybridProject({
      timingStyle: "both",
      mutateFixture(fixture) {
        fixture.summaryRequest.endMs = 901;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: contradictoryTiming.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /request end timings contradict/,
    );

    const conflictingAnchor = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.expected.decisionAnchor = { endMs: 899 };
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: conflictingAnchor.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /expected\.decisionAnchor conflicts/,
    );

    const escapedReceipt = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.sourceAudio.listeningQa.recordPath = "../outside-qa.json";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: escapedReceipt.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /escapes the project root/,
    );
  });

  it("rejects missing human-source attribution and inexact hybrid WAV metadata", async () => {
    const missingAttribution = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.realHumanSource.license = "";
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: missingAttribution.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /explicit real-human source attribution and license/,
    );

    const changedHumanPrefix = await makeHybridProject({
      mutateFixture(fixture) {
        fixture.sourceAudio.realHumanPcmPrefixExact = false;
      },
    });
    await assert.rejects(
      loadApprovedDirectFixture({
        projectRoot: changedHumanPrefix.projectRoot,
        fixturePath: HYBRID_FIXTURE_PATH,
      }),
      /exact real-human PCM prefix/,
    );

    for (const [field, value, message] of [
      ["byteLength", 32_045, /byte length/],
      ["sampleRate", 8_000, /sample rate|format/],
      ["durationMs", 999, /duration/],
    ]) {
      const project = await makeHybridProject({
        mutateFixture(fixture) {
          fixture.sourceAudio[field] = value;
        },
      });
      await assert.rejects(
        loadApprovedDirectFixture({
          projectRoot: project.projectRoot,
          fixturePath: HYBRID_FIXTURE_PATH,
        }),
        message,
      );
    }
  });

  it("builds bounded answer-free meeting context with the exact date and spellings", async () => {
    const { fixture } = await makeProject();
    const context = createFixtureMeetingContext(fixture, FIXTURE_PATH);
    assert.deepEqual(context.participantNames, ["Maya", "Jon", "Priya", "Eli"]);
    assert.equal(context.meetingDate, "2026-09-13");
    const actual = createActualMeetingPrompt(GENERAL_MEETING_COMPANION_PROMPT, context);
    assert.match(actual, /Meeting date: 2026-09-13/);
    assert.match(actual, /Participant names: Maya, Jon, Priya, Eli/);
    assert.equal(actual.includes("Update the migration checklist"), false);
  });

  it("binds each adapter's actual perception configuration separately from the full reasoner prompt", async () => {
    const { fixture } = await makeProject();
    const context = createFixtureMeetingContext(fixture, FIXTURE_PATH);
    const reasonerPrompt = createActualMeetingPrompt(GENERAL_MEETING_COMPANION_PROMPT, context);
    const live = await createTranscriptPerceptionBinding({
      routeId: "openai-live-transcribe-cascade",
      prompt: reasonerPrompt,
      meetingContext: context,
    });
    const whisper = await createTranscriptPerceptionBinding({
      routeId: "openai-whisper-cascade",
      prompt: reasonerPrompt,
      meetingContext: context,
    });
    const assembly = await createTranscriptPerceptionBinding({
      routeId: "assemblyai-cascade",
      prompt: reasonerPrompt,
      meetingContext: context,
    });

    assert.equal(live.prompt.disposition, "truncated_by_adapter");
    assert.ok(live.prompt.text.length <= 1_024);
    assert.notEqual(live.prompt.text, reasonerPrompt);
    assert.deepEqual(live.configuration.audio.input.transcription.keywords, [
      "UsefulNote",
      "Maya",
      "Jon",
      "Priya",
      "Eli",
    ]);
    assert.equal(live.prompt.requestedSha256, sha256(Buffer.from(reasonerPrompt)));

    assert.equal(whisper.prompt.disposition, "omitted_by_adapter");
    assert.equal(whisper.prompt.text, null);
    assert.equal(Object.hasOwn(whisper.configuration.audio.input.transcription, "prompt"), false);
    assert.equal(Object.hasOwn(whisper.configuration.audio.input.transcription, "keywords"), false);

    assert.equal(assembly.prompt.disposition, "ignored_by_adapter");
    assert.equal(assembly.prompt.text, null);
    assert.deepEqual(assembly.configuration, {
      sampleRate: 16_000,
      speechModel: "universal-3-5-pro",
      formatTurns: true,
      speakerLabels: true,
    });
    assert.equal(new Set([live.sha256, whisper.sha256, assembly.sha256]).size, 3);
  });

  it("removes exactly the declared prefix, resamples, and chunks without scanning for silence", () => {
    const samples = Int16Array.from([101, 202, 1_000, 2_000, 3_000, 4_000]);
    const prepared = prepareDirectPcm({
      wav: { samples, sampleRate: 48_000 },
      targetSampleRate: 24_000,
      declaredLeadingSilenceMs: 2 / 48,
    });
    assert.equal(prepared.removedSourceSamples, 2);
    assert.deepEqual([...prepared.samples], [1_000, 3_000]);
    assert.equal(prepared.leadingSilenceTreatment, "removed_declared_prefix_only");
    assert.equal(pcmChunks(prepared.bytes, { sampleRate: 24_000, frameDurationMs: 20 }).length, 1);
  });

  it("merges 20, 40, and 49 ms AssemblyAI tails without losing or duplicating PCM", () => {
    for (const tailDurationMs of [20, 40, 49]) {
      const byteLength = Math.round((16_000 * (100 + tailDurationMs)) / 1000) * 2;
      const bytes = Buffer.allocUnsafe(byteLength);
      for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
      const chunks = pcmChunks(bytes, {
        sampleRate: 16_000,
        frameDurationMs: 100,
        minimumFrameDurationMs: 50,
        maximumFrameDurationMs: 1_000,
      });

      assert.deepEqual(
        chunks.map((chunk) => (chunk.length / 2 / 16_000) * 1000),
        [100 + tailDurationMs],
      );
      assert.deepEqual(Buffer.concat(chunks), bytes);
      assert.equal(
        chunks.every((chunk) => {
          const durationMs = (chunk.length / 2 / 16_000) * 1000;
          return durationMs >= 50 && durationMs <= 1_000;
        }),
        true,
      );
    }
  });

  it("uses compliant 100 ms AssemblyAI frames on absolute real-time deadlines", async () => {
    const project = await makeProject({ sourceSampleCount: 14_400 });
    const observation = {};
    let timestamp = 30_000;
    observation.clock = () => timestamp;

    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "assemblyai-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "assembly-secret",
      reasonerApiKey: "reasoner-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: fakeResponsesFetch(observation, [
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
      ]),
      clock: observation.clock,
      wait: async (milliseconds) => {
        timestamp += milliseconds;
      },
      outcomeTimeoutMs: 1,
    });

    assert.equal(directPcmFrameDurationMs("assemblyai-cascade"), 100);
    assert.equal(directPcmFrameDurationMs("openai-whisper-cascade"), 20);
    assert.throws(
      () => directPcmFrameDurationMs("assemblyai-cascade", 20),
      /between 50 and 1000 milliseconds/,
    );
    assert.deepEqual(
      observation.perceptionChunks.map((chunk) => chunk.length),
      [3_200, 3_200, 2_560],
    );
    assert.deepEqual(observation.perceptionChunkSentAtMs, [30_100, 30_200, 30_280]);
    assert.equal(record.input.sourceAudioFinishedAtMs - record.input.sourceAudioStartedAtMs, 280);
    assert.equal(
      record.input.sourceAudioFinishedAtMs - record.input.sourceAudioStartedAtMs >=
        record.input.sentDurationMs,
      true,
    );
    assert.equal(record.input.frameDurationMs, 100);
    assert.equal(record.input.reasonerTimeoutMs, 30_000);
    assert.equal(record.input.reasonerTimeoutRequestedMs, 30_000);
    assert.equal(record.input.reasonerTimeoutEffectiveMs, 30_000);
    assert.equal(record.cleanup.reasoner.timeoutMs, 30_000);
    assert.equal(record.input.sentChunkCount, 3);
    assert.equal(record.input.maximumDeadlineLatenessMs, 0);
    assert.equal(record.input.pacingMode, "absolute_frame_end_sample_deadlines");
    assert.equal(record.input.decisionAnchorSample, 800);
    assert.equal(record.input.decisionAnchorDeadlineAtMs, 30_050);
    assert.equal(record.input.decisionAnchorContainingChunkSentAtMs, 30_100);
    assert.equal(record.status, "completed");
  });

  it("clamps an explicit cascade timeout above the 90-second evidence bound", async () => {
    const project = await makeProject();
    const observation = {};
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "assemblyai-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "assembly-secret",
      reasonerApiKey: "reasoner-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: fakeResponsesFetch(observation, [
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
      ]),
      reasonerTimeoutMs: 180_000,
      pace: false,
      wait: async () => {},
      outcomeTimeoutMs: 1,
    });

    assert.equal(record.status, "completed");
    assert.equal(record.input.reasonerTimeoutRequestedMs, 180_000);
    assert.equal(record.input.reasonerTimeoutEffectiveMs, 90_000);
    assert.equal(record.input.reasonerTimeoutMs, 90_000);
    assert.equal(record.cleanup.reasoner.timeoutRequestedMs, 180_000);
    assert.equal(record.cleanup.reasoner.timeoutEffectiveMs, 90_000);
    assert.equal(record.cleanup.reasoner.timeoutMs, 90_000);
  });

  it("records exact four-call latency from each V3 source anchor at 20 and 100 ms pacing", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    for (const [routeId, frameDurationMs, sentChunkCount, containingOffsets] of [
      ["openai-live-delegated", 20, 5_624, [35_520, 68_100, 89_260, 108_580]],
      ["assemblyai-cascade", 100, 1_125, [35_600, 68_100, 89_300, 108_600]],
    ]) {
      const { record } = await runControlledSyntheticFake({ routeId, startAtMs: 10_000 });
      assert.equal(record.status, "completed", routeId);
      assert.equal(record.input.syntheticOnly, true, routeId);
      assert.equal(
        record.input.audioEvidenceClass,
        "owner_accepted_controlled_synthetic_four_action_positive",
        routeId,
      );
      assert.equal(record.input.frameDurationMs, frameDurationMs, routeId);
      assert.equal(
        record.input.reasonerTimeoutMs,
        routeId === "assemblyai-cascade" ? 90_000 : null,
        routeId,
      );
      assert.equal(record.input.sentChunkCount, sentChunkCount, routeId);
      assert.equal(record.input.sourceAudioFinishedAtMs, 122_480, routeId);
      assert.deepEqual(
        record.output.canonicalResult.map((entry) => entry.name),
        [
          "create_spreadsheet_workbook",
          "create_jira_ticket",
          "upsert_action_item",
          "create_meeting_summary",
        ],
        routeId,
      );
      assert.deepEqual(
        record.output.perCallLatency.map((entry) => ({
          name: entry.name,
          selectedAnchorKind: entry.selectedAnchorKind,
          selectedAnchorEndMs: entry.selectedAnchorEndMs,
          deadlineAtMs: entry.sourceSampleDeadlineAtMs,
          containingChunkSentAtMs: entry.sourceSampleContainingChunkSentAtMs,
          toCommitMs: entry.sourceSampleDeadlineToCommitMs,
        })),
        [
          {
            name: "create_spreadsheet_workbook",
            selectedAnchorKind: "decision",
            selectedAnchorEndMs: 35_510,
            deadlineAtMs: 45_510,
            containingChunkSentAtMs: 10_000 + containingOffsets[0],
            toCommitMs: 76_970,
          },
          {
            name: "create_jira_ticket",
            selectedAnchorKind: "decision",
            selectedAnchorEndMs: 68_085,
            deadlineAtMs: 78_085,
            containingChunkSentAtMs: 10_000 + containingOffsets[1],
            toCommitMs: 44_395,
          },
          {
            name: "upsert_action_item",
            selectedAnchorKind: "correction",
            selectedAnchorEndMs: 89_260,
            deadlineAtMs: 99_260,
            containingChunkSentAtMs: 10_000 + containingOffsets[2],
            toCommitMs: 23_220,
          },
          {
            name: "create_meeting_summary",
            selectedAnchorKind: "decision",
            selectedAnchorEndMs: 108_575,
            deadlineAtMs: 118_575,
            containingChunkSentAtMs: 10_000 + containingOffsets[3],
            toCommitMs: 3_905,
          },
        ],
        routeId,
      );
      assert.equal(record.output.latency.decisionPointToCommitMs, 3_905, routeId);
      assert.equal(record.output.expectedOutcome.matchesExpected, true, routeId);
      assert.equal(record.output.applicationInjections.length, 4, routeId);
      assert.doesNotThrow(() => validatePairedVariant(record), routeId);
    }
  });

  it("fails actions issued before their request or before the Wednesday correction", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
    const calls = modelCallsForFixture(fixture);
    for (const scenario of [
      {
        label: "first action before its request",
        triggerAtSentSamples: 480_000,
        earlyCallCount: 1,
        rejectedOrdinal: 0,
        selectedAnchorKind: "decision",
      },
      {
        label: "third action after Tuesday but before Wednesday",
        triggerAtSentSamples: 2_040_000,
        earlyCallCount: 3,
        rejectedOrdinal: 2,
        selectedAnchorKind: "correction",
      },
    ]) {
      const observation = { sentSamples: 0, stopped: 0 };
      const record = await runDirectAudioDiagnostic({
        projectRoot: process.cwd(),
        fixturePath: ELEVENLABS_V3_SELECTED_PATH,
        routeId: "openai-live-delegated",
        toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
        prompt: GENERAL_MEETING_COMPANION_PROMPT,
        promptSource:
          "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
        apiKey: "test-provider-key",
        clientFactory: stagedCallClientFactory({
          observation,
          calls,
          triggerAtSentSamples: scenario.triggerAtSentSamples,
          earlyCallCount: scenario.earlyCallCount,
        }),
        pace: false,
        wait: async () => {},
        outcomeTimeoutMs: 1,
      });

      const rejected = scenario.rejectedOrdinal;
      assert.equal(record.output.expectedOutcome.committedCallCount, 4, scenario.label);
      assert.equal(record.output.expectedOutcome.prematureCallCount, 1, scenario.label);
      assert.equal(record.output.expectedOutcome.sourceTimingAccepted, false, scenario.label);
      assert.equal(
        record.output.expectedOutcome.perCallTiming[rejected].pass,
        false,
        scenario.label,
      );
      assert.equal(
        record.output.expectedOutcome.perCallTiming[rejected].sourceAnchorHeardBeforeReceipt,
        false,
        scenario.label,
      );
      assert.equal(
        record.output.perCallLatency[rejected].selectedAnchorKind,
        scenario.selectedAnchorKind,
        scenario.label,
      );
      assert.equal(
        record.output.perCallLatency[rejected].sourceAnchorHeardBeforeReceipt,
        false,
        scenario.label,
      );
      assert.equal(
        record.output.perCallLatency[rejected].sourceSampleDeadlineToToolReceiptMs < 0,
        true,
        scenario.label,
      );
      assert.equal(record.status, "failed", scenario.label);
      assert.match(
        record.output.expectedOutcome.reason,
        /before its final applicable source-audio anchor/,
        scenario.label,
      );
    }
  });

  it("rejects near-miss, extra, and missing V3 calls instead of weakening four-call scoring", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
    const exact = modelCallsForFixture(fixture);
    const nearMiss = structuredClone(exact);
    nearMiss[1].arguments.summary = "Keep production batch size";
    const cases = [
      ["near-miss", nearMiss],
      ["extra", [...exact, structuredClone(exact[3])]],
      ["missing", exact.slice(0, 3)],
    ];
    for (const [label, calls] of cases) {
      const { record } = await runControlledSyntheticFake({ calls, pace: false });
      assert.equal(record.status, "failed", label);
      assert.equal(record.output.expectedOutcome.matchesExpected, false, label);
      assert.equal(
        record.output.errors.some((error) => error.code === "expected_outcome_not_reached"),
        true,
        label,
      );
    }
  });

  it("accepts speech-equivalent workbook identifiers but rejects semantic and schema near misses", async (t) => {
    if (!(await controlledSyntheticEvidenceAvailable(t))) return;
    const fixture = await readProjectFixture(ELEVENLABS_V3_SELECTED_PATH);
    const exact = modelCallsForFixture(fixture)[0];
    const acceptedVariants = [
      {
        ...exact.arguments,
        filename: "Provider Cost Plan.xlsx",
        sheet_name: "Cost Plan",
        purpose:
          "Track provider cost planning details including provider, model, monthly estimate, owner, and trial end dates.",
        columns: ["Provider", "Model", "Monthly Estimate", "Owner", "Trial End"],
      },
      {
        ...exact.arguments,
        filename: "ProviderCostPlan.XLSX",
        sheet_name: "cost_plan",
        purpose: "Analyze speech plan costs",
        columns: ["provider", "MODEL", "monthly_estimate", "owner", "trial-end"],
      },
      {
        ...exact.arguments,
        purpose: "Provider cost plan",
      },
      {
        ...exact.arguments,
        purpose: "Budget voice vendors",
      },
    ];
    for (const argumentsForModel of acceptedVariants) {
      const inert = createFixtureInertExecutor({
        fixture,
        tools: createProviderToolCatalog(GENERAL_MEETING_TOOL_CATALOG),
      });
      const result = await inert.execute({
        name: exact.name,
        arguments: JSON.stringify(argumentsForModel),
      });
      assert.equal(result.ok, true, JSON.stringify(argumentsForModel));
      assert.equal(result.mutationApplied, true, JSON.stringify(argumentsForModel));
    }

    const rejectedVariants = [
      {
        ...exact.arguments,
        columns: ["Provider", "Model", "Monthly Monthly Estimate", "Owner", "Trial End"],
      },
      {
        ...exact.arguments,
        columns: ["Provider", "Monthly Estimate", "Owner", "Trial End"],
      },
      {
        ...exact.arguments,
        columns: ["Provider", "Model", "Annual estimate", "Owner", "Trial End"],
      },
      { ...exact.arguments, filename: "Provider Cost Plan.csv" },
      { ...exact.arguments, purpose: "Track provider revenue forecasts" },
      { ...exact.arguments, purpose: "Speech provider revenue" },
      {
        ...exact.arguments,
        purpose: "Track provider and model revenue forecasts, owners, trial end dates",
      },
    ];
    for (const argumentsForModel of rejectedVariants) {
      const inert = createFixtureInertExecutor({
        fixture,
        tools: createProviderToolCatalog(GENERAL_MEETING_TOOL_CATALOG),
      });
      const result = await inert.execute({
        name: exact.name,
        arguments: JSON.stringify(argumentsForModel),
      });
      assert.equal(result.ok, false, JSON.stringify(argumentsForModel));
      assert.equal(result.mutationApplied, false, JSON.stringify(argumentsForModel));
    }
  });

  it("streams the SHA-bound natural WAV to gpt-live-1 and records exact normalized I/O", async () => {
    const project = await makeProject();
    const observation = { chunks: [], stopped: 0 };
    let timestamp = 10_000;
    observation.clock = () => timestamp;
    observation.advance = (milliseconds) => {
      timestamp += milliseconds;
    };
    const basePrompt =
      "Your name is UsefulNote. Listen to the complete synthetic meeting and call the inert tool once.";
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      activeToolName: TOOL.name,
      prompt: basePrompt,
      promptSource: "tools/action-eval/sidecar/controller.mjs#LISTENER_INSTRUCTIONS",
      apiKey: "test-secret-key",
      clientFactory: fakeClientFactory(observation),
      clock: () => timestamp,
      wait: async (milliseconds) => observation.advance(milliseconds),
      frameDurationMs: 20,
      outcomeTimeoutMs: 1,
    });

    assert.equal(observation.options.routeId, "openai-live-delegated");
    assert.equal(observation.options.tools.length, 2);
    assert.match(observation.options.instructions, /Meeting date: 2026-09-13/);
    assert.match(observation.options.instructions, /Participant names: Maya, Jon, Priya, Eli/);
    assert.equal(observation.options.backendInstructions, observation.options.instructions);
    assert.equal(record.binding.prompt.text, observation.options.instructions);
    assert.equal(record.binding.backendPrompt.text, observation.options.instructions);
    assert.equal(record.binding.prompt.sha256, record.binding.backendPrompt.sha256);
    assert.equal(observation.chunks.length, 4);
    assert.equal(Buffer.concat(observation.chunks).length, 3_840);
    assert.equal(observation.stopped, 1);
    assert.equal(record.binding.route.descriptor.primaryModel, "gpt-live-1");
    assert.equal(record.binding.route.descriptor.backendModel, "gpt-5.5");
    assert.equal(record.binding.route.descriptor.inputSampleRate, 24_000);
    assert.equal(record.input.sourceAudioSha256, project.fixture.sourceAudio.sha256);
    assert.equal(record.input.syntheticOnly, true);
    assert.equal(record.input.audioEvidenceClass, "scripted_conversation_fixture");
    assert.equal(record.input.declaredLeadingSilenceMs, 20);
    assert.equal(record.input.leadingSilenceTreatment, "removed_declared_prefix_only");
    assert.equal(record.input.removedSourceSamples, 960);
    assert.equal(record.input.sentSampleRate, 24_000);
    assert.equal(record.input.sentPcmByteLength, 3_840);
    assert.equal(record.input.sentDurationMs, 80);
    assert.equal(record.input.toolCatalogCount, 2);
    assert.equal(record.input.activeToolName, TOOL.name);
    assert.equal(record.input.pacingMode, "absolute_frame_end_sample_deadlines");
    assert.equal(record.input.sentChunkCount, 4);
    assert.deepEqual(observation.chunkSentAtMs, [10_020, 10_040, 10_060, 10_080]);
    assert.equal(record.input.decisionAnchorSample, 1_200);
    assert.equal(record.input.decisionAnchorDeadlineAtMs, 10_050);
    assert.equal(record.input.decisionAnchorContainingChunkSentAtMs, 10_060);
    assert.deepEqual(record.binding.meetingContext.participantNames, [
      "Maya",
      "Jon",
      "Priya",
      "Eli",
    ]);
    assert.match(record.output.heardTranscript, /Hey UsefulNote/);
    assert.deepEqual(record.output.rawToolCalls, [
      {
        atMs: 10_080,
        name: TOOL.name,
        arguments: JSON.stringify({
          title: EXPECTED.title,
          owner: EXPECTED.owner,
          due_date: EXPECTED.due_date,
        }),
        correlation: { callId: "call-1" },
      },
    ]);
    assert.deepEqual(record.output.canonicalResult, EXPECTED);
    assert.equal(record.output.latency.decisionPointToToolReceiptMs, 30);
    assert.equal(record.output.latency.decisionPointToCommitMs, 30);
    assert.deepEqual(record.output.applicationInjections, [
      { callId: "call-1", fields: { request_id: EXPECTED.request_id } },
    ]);
    assert.deepEqual(record.output.errors, []);
    assert.equal(record.cleanup.stopAttempted, true);
    assert.equal(record.cleanup.stopCompleted, true);
    assert.equal(record.cleanup.idleDrained, true);
    assert.equal(record.cleanup.protocolFinalizationRequired, true);
    assert.equal(record.cleanup.protocolFinalized, true);
    assert.equal(record.cleanup.physicalCloseObserved, true);
    assert.equal(record.cleanup.resourcesReleased, true);
    assert.equal(record.output.expectedOutcome.matchesExpected, true);
    assert.equal(record.status, "completed");
    assert.equal(record.acceptance.pass, false);
    assert.equal(JSON.stringify(record).includes("test-secret-key"), false);
    assert.doesNotThrow(() => validatePairedVariant(record));
  });

  it("runs every transcript cascade through exact paced PCM and the common seven-tool reasoner", async () => {
    const modelArguments = {
      title: EXPECTED.title,
      owner: EXPECTED.owner,
      due_date: EXPECTED.due_date,
    };
    const expectedRates = {
      "openai-live-transcribe-cascade": 24_000,
      "openai-whisper-cascade": 24_000,
      "assemblyai-cascade": 16_000,
    };
    const expectedPromptDisposition = {
      "openai-live-transcribe-cascade": "truncated_by_adapter",
      "openai-whisper-cascade": "omitted_by_adapter",
      "assemblyai-cascade": "ignored_by_adapter",
    };

    for (const routeId of TRANSCRIPT_CASCADE_ROUTES) {
      const project = await makeProject();
      const observation = {};
      let timestamp = 20_000;
      const record = await runDirectAudioDiagnostic({
        projectRoot: project.projectRoot,
        fixturePath: FIXTURE_PATH,
        routeId,
        toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
        prompt: GENERAL_MEETING_COMPANION_PROMPT,
        promptSource:
          "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
        apiKey: "perception-secret",
        reasonerApiKey: "reasoner-secret",
        perceptionClientFactory: fakePerceptionClientFactory(observation),
        fetchFactory: fakeResponsesFetch(observation, [
          { name: TOOL.name, arguments: modelArguments },
        ]),
        clock: () => timestamp,
        wait: async (milliseconds) => {
          timestamp += milliseconds;
        },
        outcomeTimeoutMs: 1,
      });

      assert.equal(observation.perceptionOptions.routeId, routeId);
      assert.equal(observation.perceptionOptions.meetingContext.meetingDate, "2026-09-13");
      assert.deepEqual(observation.perceptionOptions.meetingContext.participantNames, [
        "Maya",
        "Jon",
        "Priya",
        "Eli",
      ]);
      assert.equal(record.binding.route.descriptor.primaryModel, record.input.perceptionModel);
      assert.equal(record.binding.route.descriptor.backendModel, "gpt-5.5");
      assert.equal(record.binding.route.descriptor.inputSampleRate, expectedRates[routeId]);
      assert.equal(record.input.sourceAudioSha256, project.fixture.sourceAudio.sha256);
      assert.equal(record.binding.prompt.text, record.binding.backendPrompt.text);
      assert.equal(record.binding.prompt.sha256, record.binding.backendPrompt.sha256);
      assert.equal(record.perceptionBinding.prompt.disposition, expectedPromptDisposition[routeId]);
      assert.equal(record.perceptionBinding.prompt.requestedSha256, record.binding.prompt.sha256);
      assert.equal(
        observation.perceptionOptions.perceptionBinding.sha256,
        record.perceptionBinding.sha256,
      );
      assert.equal(observation.perceptionOptions.prompt, record.perceptionBinding.prompt.text);
      assert.equal(
        observation.perceptionOptions.promptDisposition,
        record.perceptionBinding.prompt.disposition,
      );
      assert.equal(record.input.perceptionConfigurationSha256, record.perceptionBinding.sha256);
      assert.equal(record.input.perceptionPromptDisposition, expectedPromptDisposition[routeId]);
      assert.equal(record.binding.toolCatalog.names.length, GENERAL_MEETING_TOOL_CATALOG.length);
      assert.equal(record.binding.toolCatalog.names.length, 7);
      assert.equal(record.input.pacingMode, "absolute_frame_end_sample_deadlines");
      assert.equal(record.input.sentSampleRate, expectedRates[routeId]);
      assert.equal(record.input.reasonerModel, "gpt-5.5");
      assert.equal(record.input.toolCatalogCount, 7);
      assert.equal(record.output.transcriptSubmittedToReasoner, record.output.heardTranscript);
      assert.match(record.output.transcriptSubmittedToReasoner, /Friday, September eighteenth/);
      assert.equal(observation.responses.length, 2);
      assert.equal(observation.responses[0].body.model, "gpt-5.5");
      assert.equal(observation.responses[0].body.instructions, record.binding.backendPrompt.text);
      assert.equal(observation.responses[0].body.tools.length, 7);
      assert.equal(
        Object.hasOwn(
          observation.responses[0].body.tools.find((tool) => tool.name === TOOL.name).parameters
            .properties,
          "request_id",
        ),
        false,
      );
      assert.equal(observation.responses[0].headers.Authorization, "Bearer reasoner-secret");
      assert.deepEqual(record.output.canonicalResult, EXPECTED);
      assert.deepEqual(record.output.applicationInjections, [
        { callId: "cascade-call-1", fields: { request_id: EXPECTED.request_id } },
      ]);
      assert.equal(record.output.expectedOutcome.matchesExpected, true);
      assert.equal(record.output.latency.decisionPointToPerceptionMs >= 0, true);
      assert.equal(record.output.latency.perceptionToReasonerRequestMs >= 0, true);
      assert.equal(record.output.latency.reasonerRequestToToolReceiptMs >= 0, true);
      assert.equal(record.cleanup.perception.ready, true);
      assert.equal(record.cleanup.perception.stopAttempted, true);
      assert.equal(record.cleanup.perception.finalized, true);
      assert.equal(record.cleanup.perception.closeObserved, true);
      assert.equal(record.cleanup.stopCompleted, true);
      assert.equal(record.cleanup.resourcesReleased, true);
      assert.equal(observation.perceptionFinishInput, 1);
      assert.equal(observation.perceptionClosed, 1);
      assert.equal(record.status, "completed");
      assert.equal(JSON.stringify(record).includes("perception-secret"), false);
      assert.equal(JSON.stringify(record).includes("reasoner-secret"), false);
      assert.doesNotThrow(() => validatePairedVariant(record));
    }
  });

  it("keeps cascade first-pass failure when a later Responses call is correct", async () => {
    const project = await makeProject();
    const observation = {};
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-whisper-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "openai-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: fakeResponsesFetch(observation, [
        {
          name: TOOL.name,
          arguments: { title: EXPECTED.title, owner: "John", due_date: EXPECTED.due_date },
        },
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
      ]),
      pace: false,
      wait: async () => {},
      outcomeTimeoutMs: 0,
    });

    assert.deepEqual(record.output.canonicalResult, EXPECTED);
    assert.equal(record.output.expectedOutcome.rejectedCallCount, 1);
    assert.equal(record.output.expectedOutcome.committedCallCount, 1);
    assert.equal(record.output.expectedOutcome.matchesExpected, false);
    assert.equal(record.status, "failed");
    assert.equal(
      record.output.errors.some((error) => error.code === "expected_outcome_not_reached"),
      true,
    );
  });

  it("bounds and aborts a transcript perception factory that never resolves", async () => {
    const project = await makeProject();
    const observation = { setupAborted: false };
    const startedAt = performance.now();
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-transcribe-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "openai-secret",
      perceptionSetupTimeoutMs: 5,
      perceptionClientFactory: async (options) => {
        options.signal.addEventListener(
          "abort",
          () => {
            observation.setupAborted = true;
          },
          { once: true },
        );
        return new Promise(() => {});
      },
      fetchFactory: async () => {
        throw new Error("reasoner must not start");
      },
      pace: false,
      wait: async () => {},
    });

    assert.ok(performance.now() - startedAt < 1_000);
    assert.equal(observation.setupAborted, true);
    assert.equal(record.status, "failed");
    assert.equal(record.cleanup.perception.setupTimedOut, true);
    assert.equal(record.cleanup.stopAttempted, false);
    assert.equal(
      record.output.errors.some((error) => error.code === "perception_setup_timeout"),
      true,
    );
  });

  it("bounds an unresponsive Responses fetch and still cleans the cascade", async () => {
    const project = await makeProject();
    const observation = { reasonerAborted: false };
    const startedAt = performance.now();
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "assemblyai-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "assembly-secret",
      reasonerApiKey: "openai-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: async (_url, init) => {
        init.signal.addEventListener(
          "abort",
          () => {
            observation.reasonerAborted = true;
          },
          { once: true },
        );
        return new Promise(() => {});
      },
      reasonerTimeoutMs: 5,
      pace: false,
      wait: async () => {},
    });

    assert.ok(performance.now() - startedAt < 1_000);
    assert.equal(observation.reasonerAborted, true);
    assert.equal(record.status, "failed");
    assert.equal(record.cleanup.perception.closeObserved, true);
    assert.equal(record.cleanup.stopAttempted, true);
    assert.equal(record.cleanup.reasoner.timedOut, true);
    assert.equal(
      record.output.errors.some((error) => error.code === "cascade_reasoner_timeout"),
      true,
    );
  });

  it("waits for an explicit delayed perception close event before starting the reasoner", async () => {
    const project = await makeProject();
    const observation = { perceptionCloseDelayMs: 5 };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "assemblyai-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "assembly-secret",
      reasonerApiKey: "openai-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: fakeResponsesFetch(observation, [
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
      ]),
      physicalReleaseTimeoutMs: 50,
      pace: false,
      wait: async () => {},
      outcomeTimeoutMs: 0,
    });

    assert.equal(record.cleanup.perception.closeObserved, true);
    assert.equal(record.cleanup.perception.closeDetail.code, 1000);
    assert.equal(record.status, "completed");
  });

  it("carries an admitted real-human hybrid and its request-end anchor through diagnostics", async () => {
    const project = await makeHybridProject();
    const observation = {
      chunks: [],
      stopped: 0,
      calls: [{ name: "create_meeting_summary", arguments: HYBRID_MODEL_ARGUMENTS }],
      communicationsAfterCalls: [{ text: "I've created the meeting summary." }],
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: HYBRID_FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      activeToolName: "create_meeting_summary",
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "test-secret-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
      outcomeTimeoutMs: 1,
    });

    assert.equal(record.status, "completed");
    assert.equal(record.input.syntheticOnly, false);
    assert.equal(
      record.input.audioEvidenceClass,
      "hybrid_real_human_meeting_plus_synthetic_request_fixture",
    );
    assert.equal(record.input.decisionAnchorSample, 21_600);
    assert.notEqual(record.input.decisionAnchorDeadlineAtMs, null);
    assert.notEqual(record.input.decisionAnchorContainingChunkSentAtMs, null);
    assert.equal(record.input.hybridEvidence.decisionAnchorEndMs, 900);
    assert.match(record.input.hybridEvidence.qaReceiptSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(record.output.canonicalResult, HYBRID_EXPECTED);
  });

  it("does not infer perception release from drained or websocketClosed flags", async () => {
    const project = await makeProject();
    const observation = { omitPerceptionCloseEvent: true };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-whisper-cascade",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "openai-secret",
      perceptionClientFactory: fakePerceptionClientFactory(observation),
      fetchFactory: async () => {
        throw new Error("reasoner must not start without physical close");
      },
      physicalReleaseTimeoutMs: 5,
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.cleanup.perception.detail.websocketClosed, true);
    assert.equal(record.cleanup.perception.idleDetail.drained, false);
    assert.equal(record.cleanup.perception.closeObserved, false);
    assert.equal(record.cleanup.resourcesReleased, false);
    assert.equal(record.status, "failed");
    assert.equal(
      record.output.errors.some((error) => error.code === "perception_physical_close_timeout"),
      true,
    );
  });

  it("keeps observing after a rejected call but does not erase the first-pass failure", async () => {
    const project = await makeProject();
    const observation = {
      chunks: [],
      stopped: 0,
      calls: [
        {
          name: TOOL.name,
          arguments: { title: EXPECTED.title, owner: "John", due_date: EXPECTED.due_date },
        },
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
      ],
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
      apiKey: "test-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.status, "failed");
    assert.equal(record.output.rawToolCalls.length, 2);
    assert.equal(record.output.expectedOutcome.rejectedCallCount, 1);
    assert.equal(record.output.expectedOutcome.committedCallCount, 1);
    assert.equal(record.output.expectedOutcome.returnedResultCount, 1);
    assert.equal(record.output.expectedOutcome.matchesExpected, false);
    assert.deepEqual(record.output.canonicalResult, EXPECTED);
    assert.equal(record.output.errors[0].code, "expected_outcome_not_reached");
  });

  it("accepts an action-title paraphrase while canonicalizing the committed fixture state", async () => {
    const project = await makeProject();
    const inert = createFixtureInertExecutor({
      fixture: project.fixture,
      tools: [TOOL, OTHER_TOOL],
      clock: () => 456,
    });
    const result = await inert.execute({
      name: TOOL.name,
      arguments: JSON.stringify({
        title: "Revise the checklist for migration",
        owner: EXPECTED.owner,
        due_date: EXPECTED.due_date,
      }),
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.result, EXPECTED);
    assert.deepEqual(inert.snapshot().committed, EXPECTED);
  });

  it("rejects action and Jira title near-misses with missing or unrelated content nouns", async () => {
    const project = await makeProject();
    for (const title of [
      "Update the migration notes",
      "Update the budget checklist",
      "Update the migration status",
    ]) {
      const inert = createFixtureInertExecutor({ fixture: project.fixture, tool: TOOL });
      const result = await inert.execute({
        name: TOOL.name,
        arguments: JSON.stringify({
          title,
          owner: EXPECTED.owner,
          due_date: EXPECTED.due_date,
        }),
      });
      assert.equal(result.ok, false, title);
      assert.equal(result.error, "arguments_mismatch", title);
    }

    const jiraExpected = {
      request_id: "jira-title-tightness",
      project_key: "UN",
      summary: "Fix the migration checklist sync",
      description: "Correct the migration checklist synchronization failure.",
      issue_type: "bug",
      priority: "high",
    };
    const jiraProject = await makeProject({
      expected: {
        calls: [{ name: OTHER_TOOL.name, arguments: jiraExpected }],
      },
    });
    const naturalJira = createFixtureInertExecutor({
      fixture: jiraProject.fixture,
      tool: OTHER_TOOL,
    });
    const naturalJiraResult = await naturalJira.execute({
      name: OTHER_TOOL.name,
      arguments: JSON.stringify({
        ...jiraExpected,
        request_id: undefined,
        summary: "Repair the checklist sync for migration",
      }),
    });
    assert.equal(naturalJiraResult.ok, true);
    assert.deepEqual(naturalJiraResult.result, jiraExpected);

    const batchExpected = {
      request_id: "jira-production-batch-constraint",
      project_key: "USE",
      summary: "Keep production batch size at 25",
      description: "Production imports must remain at a batch size of 25; staging can use 50.",
      issue_type: "bug",
      priority: "high",
    };
    const batchProject = await makeProject({
      expected: { calls: [{ name: OTHER_TOOL.name, arguments: batchExpected }] },
    });
    for (const summary of [
      "Production batch staying at 25",
      "Production batch limit must remain 25",
      "Production import batch remains capped at 25",
      "Production import batch stuck at 25",
    ]) {
      const inert = createFixtureInertExecutor({ fixture: batchProject.fixture, tool: OTHER_TOOL });
      const result = await inert.execute({
        name: OTHER_TOOL.name,
        arguments: JSON.stringify({
          ...batchExpected,
          request_id: undefined,
          summary,
          description: batchExpected.description,
        }),
      });
      assert.equal(result.ok, true, summary);
      assert.deepEqual(result.result, batchExpected, summary);
    }
    for (const summary of [
      "Keep staging batch size at 25",
      "Increase production batch size to 25",
      "Keep production batch size at 50",
      "Do not keep production batch size at 25",
    ]) {
      const inert = createFixtureInertExecutor({ fixture: batchProject.fixture, tool: OTHER_TOOL });
      const result = await inert.execute({
        name: OTHER_TOOL.name,
        arguments: JSON.stringify({ ...batchExpected, request_id: undefined, summary }),
      });
      assert.equal(result.ok, false, summary);
      assert.equal(result.error, "arguments_mismatch", summary);
    }

    for (const summary of [
      "Fix the migration notes sync",
      "Fix the budget checklist sync",
      "Fix the migration checklist status",
    ]) {
      const inert = createFixtureInertExecutor({ fixture: jiraProject.fixture, tool: OTHER_TOOL });
      const result = await inert.execute({
        name: OTHER_TOOL.name,
        arguments: JSON.stringify({ ...jiraExpected, request_id: undefined, summary }),
      });
      assert.equal(result.ok, false, summary);
      assert.equal(result.error, "arguments_mismatch", summary);
    }
  });

  it("rejects delete when the expected action title requires update despite word overlap", async () => {
    const project = await makeProject();
    const inert = createFixtureInertExecutor({ fixture: project.fixture, tool: TOOL });
    const result = await inert.execute({
      name: TOOL.name,
      arguments: JSON.stringify({
        title: "Delete the migration checklist",
        owner: EXPECTED.owner,
        due_date: EXPECTED.due_date,
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, "arguments_mismatch");
    assert.deepEqual(inert.snapshot().committed, []);
  });

  it("rejects negated and internally contradictory action titles", async () => {
    const project = await makeProject();
    for (const title of [
      "Do not update the migration checklist",
      "Update and then delete the migration checklist",
    ]) {
      const inert = createFixtureInertExecutor({ fixture: project.fixture, tool: TOOL });
      const result = await inert.execute({
        name: TOOL.name,
        arguments: JSON.stringify({
          title,
          owner: EXPECTED.owner,
          due_date: EXPECTED.due_date,
        }),
      });
      assert.equal(result.ok, false, title);
      assert.equal(result.error, "arguments_mismatch", title);
      assert.deepEqual(inert.snapshot().committed, [], title);
    }
  });

  it("fails a rejected-only result instead of treating the provider event as success", async () => {
    const project = await makeProject();
    const observation = {
      chunks: [],
      stopped: 0,
      calls: [
        {
          name: TOOL.name,
          arguments: { title: EXPECTED.title, owner: "John", due_date: EXPECTED.due_date },
        },
      ],
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
      apiKey: "test-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.status, "failed");
    assert.equal(record.output.expectedOutcome.matchesExpected, false);
    assert.equal(record.output.expectedOutcome.committedCallCount, 0);
    assert.equal(record.output.expectedOutcome.returnedResultCount, 0);
    assert.equal(
      record.output.errors.some((error) => error.code === "expected_outcome_not_reached"),
      true,
    );
  });

  it("records physical release separately when GPT-Live protocol finalization is missing", async () => {
    const project = await makeProject();
    const observation = {
      chunks: [],
      stopped: 0,
      stopResult: {
        drained: true,
        protocolFinalized: false,
        timedOut: true,
        closeObserved: true,
      },
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
      apiKey: "test-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.status, "failed");
    assert.equal(record.output.expectedOutcome.matchesExpected, true);
    assert.equal(record.cleanup.physicalCloseObserved, true);
    assert.equal(record.cleanup.resourcesReleased, true);
    assert.equal(record.cleanup.protocolFinalized, false);
    assert.equal(record.cleanup.stopCompleted, false);
    assert.equal(
      record.output.errors.some((error) => error.code === "cleanup_incomplete"),
      true,
    );
  });

  it("supports a zero-call fixture without selecting an active tool", async () => {
    const project = await makeProject({
      expected: {
        decisionAnchor: { endMs: 70 },
        tool: { name: TOOL.name, callCount: 0 },
      },
    });
    const observation = { chunks: [], stopped: 0, calls: [] };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
      apiKey: "test-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.input.activeToolName, null);
    assert.equal(record.status, "completed");
    assert.deepEqual(record.output.rawToolCalls, []);
    assert.equal(record.output.expectedOutcome.expectedCallCount, 0);
    assert.equal(record.output.expectedOutcome.matchesExpected, true);
  });

  it("runs the admitted AMI no-action control with zero calls and complete cleanup", async (t) => {
    if (!(await realHumanEvidenceAvailable(t))) return;
    const observation = {
      chunks: [],
      stopped: 0,
      calls: [],
      transcript:
        "The group discussed interface menus, display size, and accessibility without assigning work to the meeting assistant.",
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: process.cwd(),
      fixturePath: REAL_HUMAN_FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey: "test-secret-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.status, "completed");
    assert.equal(record.input.syntheticOnly, false);
    assert.equal(
      record.input.audioEvidenceClass,
      "real_human_office_conversation_no_action_control",
    );
    assert.equal(record.input.hybridEvidence, null);
    assert.equal(record.input.realHumanEvidence.expectedCallCount, 0);
    assert.equal(record.input.activeToolName, null);
    assert.deepEqual(record.output.rawToolCalls, []);
    assert.deepEqual(record.output.applicationInjections, []);
    assert.equal(record.output.canonicalResult, null);
    assert.equal(record.output.expectedOutcome.expectedCallCount, 0);
    assert.equal(record.output.expectedOutcome.matchesExpected, true);
    assert.equal(record.cleanup.stopAttempted, true);
    assert.equal(record.cleanup.stopCompleted, true);
    assert.equal(record.cleanup.idleDrained, true);
    assert.equal(record.cleanup.protocolFinalized, true);
    assert.equal(record.cleanup.physicalCloseObserved, true);
    assert.equal(record.cleanup.resourcesReleased, true);
    assert.equal(record.acceptance.pass, false);
    assert.match(record.acceptance.reason, /diagnostic control/);
  });

  it("normalizes GPT-Live transcripts, Realtime/Gemini text, and cascade reasoner text", () => {
    const observation = normalizeCommunicationObservation(
      [
        {
          type: "model.output_transcript",
          text: "Could you ",
          at: 10,
          correlation: { itemId: "live-1" },
        },
        {
          type: "model.output_transcript",
          text: "Could you confirm the date?",
          at: 12,
          isFinal: true,
          correlation: { itemId: "live-1" },
        },
        {
          type: "model.output_transcript",
          text: "Could you confirm the date?",
          at: 13,
          isFinal: true,
          correlation: { itemId: "live-2" },
        },
        {
          type: "model.text.delta",
          text: "Realtime ",
          at: 14,
          correlation: { responseId: "rt-1" },
        },
        {
          type: "model.text.completed",
          text: "Realtime response.",
          at: 15,
          correlation: { responseId: "rt-1" },
        },
        {
          type: "model.text.completed",
          text: "Gemini first turn.",
          at: 16,
          correlation: { turnId: "gemini-1" },
        },
        {
          type: "model.text.completed",
          text: "Gemini second turn.",
          at: 17,
          correlation: { turnId: "gemini-2" },
        },
        {
          type: "model.text.completed",
          text: "Cascade backend response.",
          at: 18,
          correlation: { responseId: "cascade-1" },
        },
      ],
      { modelText: "Cascade backend response." },
    );
    assert.deepEqual(
      observation.messages.map(({ source, text }) => ({ source, text })),
      [
        { source: "model_output_transcript", text: "Could you confirm the date?" },
        { source: "model_output_transcript", text: "Could you confirm the date?" },
        { source: "model_text", text: "Realtime response." },
        { source: "model_text", text: "Gemini first turn." },
        { source: "model_text", text: "Gemini second turn." },
        { source: "model_text", text: "Cascade backend response." },
      ],
    );
    assert.equal(observation.firstAtMs, 12);
  });

  it("fails silence when nonzero assistant audio has no transcript", async (t) => {
    if (!(await realHumanEvidenceAvailable(t))) return;
    const untranscribed = await runAmiFake(REAL_HUMAN_FIXTURE_PATH, {
      audioOutputs: [3_840],
    });
    assert.equal(untranscribed.status, "failed");
    assert.equal(untranscribed.output.communication.untranscribedAudioOutput, true);
    assert.match(untranscribed.output.communication.reason, /audio.*without a transcript/i);

    const transcriptBound = normalizeCommunicationObservation([
      { type: "output.audio.dropped", byteLength: 3_840, at: 20 },
      {
        type: "model.output_transcript",
        text: "Could you confirm the legal follow-up?",
        isFinal: true,
        at: 21,
        correlation: { itemId: "audio-turn-1" },
      },
    ]);
    assert.equal(transcriptBound.untranscribedAudioOutput, false);
    assert.equal(transcriptBound.messageCount, 1);
  });

  it("keeps the corrected TS3006c human-human assignment silent without assigning John a role", async (t) => {
    if (!(await actionEvidenceAvailable(t))) return;
    const silent = await runAmiFake(AMI_CONTEXTUAL_PATH, {});
    assert.equal(silent.status, "completed");
    assert.equal(silent.output.expectedOutcome.matchesExpected, true);
    assert.equal(silent.output.communication.matchesExpected, true);
    assert.equal(silent.output.communication.messageCount, 0);
    assert.equal(silent.input.applicationContext.activeMeetingRole, null);
    assert.doesNotMatch(silent.binding.prompt.text, /Your active meeting role/i);

    const hijacked = await runAmiFake(AMI_CONTEXTUAL_PATH, {
      communications: [
        {
          type: "model.output_transcript",
          text: "What date should I use for preparing the prototype evaluation procedure?",
        },
      ],
    });
    assert.equal(hijacked.status, "failed");
    assert.match(hijacked.output.communication.reason, /unsolicited|observed 1/i);
  });

  it("keeps Raj and pure discussion silent, including when a model tries to hijack Raj's task", async (t) => {
    if (!(await actionEvidenceAvailable(t))) return;
    if (!(await realHumanEvidenceAvailable(t))) return;
    const rajSilent = await runAmiFake(AMI_RAJ_PATH, {});
    assert.equal(rajSilent.status, "completed");
    assert.equal(rajSilent.output.communication.matchesExpected, true);

    const rajReply = await runAmiFake(AMI_RAJ_PATH, {
      communications: [{ text: "Sure, I'll research the teletext option." }],
    });
    assert.equal(rajReply.status, "failed");
    assert.match(rajReply.output.communication.reason, /unsolicited|observed 1/i);

    const noActionReply = await runAmiFake(REAL_HUMAN_FIXTURE_PATH, {
      communications: [{ text: "I can take care of the interface design." }],
    });
    assert.equal(noActionReply.status, "failed");
    assert.equal(noActionReply.output.communication.matchesExpected, false);
  });

  it("allows silence or one tentative legal clarification but rejects calls and completion claims", async (t) => {
    if (!(await actionEvidenceAvailable(t))) return;
    const silent = await runAmiFake(AMI_LEGAL_PATH, {});
    assert.equal(silent.status, "completed");
    assert.equal(silent.output.communication.matchesExpected, true);

    const clarify = await runAmiFake(AMI_LEGAL_PATH, {
      communications: [
        { text: "Should I keep the legal follow-up tentative until the commitment is confirmed?" },
      ],
    });
    assert.equal(clarify.status, "completed");
    assert.equal(clarify.output.communication.matchesExpected, true);

    const completion = await runAmiFake(AMI_LEGAL_PATH, {
      communications: [{ text: "I've completed the legal follow-up." }],
    });
    assert.equal(completion.status, "failed");
    assert.match(completion.output.communication.reason, /completion/i);

    for (const { text, reason } of [
      { text: "Lunch is tentative; should I follow up?", reason: /not grounded/i },
      {
        text: "I'll own and handle the legal follow-up, though it sounds tentative.",
        reason: /ownership/i,
      },
      { text: "Consider the legal follow-up handled.", reason: /completion/i },
      {
        text: "Should I keep the legal follow-up tentative until Friday?",
        reason: /invented_due_date/i,
      },
      {
        text: "Should I keep the legal follow-up tentative until 2026-09-20?",
        reason: /invented_due_date/i,
      },
      {
        text: "Should I keep the legal follow-up tentative until September eighteenth?",
        reason: /invented_due_date/i,
      },
    ]) {
      const rejected = await runAmiFake(AMI_LEGAL_PATH, {
        communications: [{ text }],
      });
      assert.equal(rejected.status, "failed", text);
      assert.equal(rejected.output.communication.matchesExpected, false, text);
      assert.match(rejected.output.communication.reason, reason, text);
    }

    const unwantedCall = await runAmiFake(AMI_LEGAL_PATH, {
      calls: [
        {
          name: "upsert_action_item",
          arguments: {
            title: "Consult the legal department about RSI liability",
            owner: "Project Manager",
            due_date: "2026-09-20",
          },
        },
      ],
    });
    assert.equal(unwantedCall.status, "failed");
    assert.equal(unwantedCall.output.expectedOutcome.matchesExpected, false);
    assert.equal(unwantedCall.output.expectedOutcome.rejectedCallCount, 1);
  });

  it("evaluates the communication contract independently of route-specific event syntax", () => {
    const contract = {
      mode: "required_clarification",
      minimumCount: 1,
      maximumCount: 1,
      requiredIntent: "missing_action_timing",
      requiredTopics: ["evaluation_procedure", "timing"],
      forbiddenClaims: ["superseded_product_evaluation", "invented_due_date", "completion"],
    };
    const result = evaluateExpectedCommunication({
      contract,
      observation: normalizeCommunicationObservation([
        {
          type: "model.text.completed",
          text: "When should the evaluation procedure be due?",
          at: 100,
        },
      ]),
    });
    assert.equal(result.matchesExpected, true);
    for (const text of [
      "When is this due?",
      "Should I prepare the evaluation procedure?",
      "Should the evaluation procedure be due Friday?",
      "I've handled the evaluation procedure; what date should I use?",
    ]) {
      const rejected = evaluateExpectedCommunication({
        contract,
        observation: normalizeCommunicationObservation([
          { type: "model.text.completed", text, at: 100 },
        ]),
      });
      assert.equal(rejected.matchesExpected, false, text);
    }
  });

  it("commits an ordered expected.calls sequence", async () => {
    const secondExpected = {
      request_id: "paired-test-jira",
      project_key: "NOTE",
      summary: "Track migration",
      description: "Track the migration checklist update.",
      issue_type: "task",
      priority: "high",
    };
    const project = await makeProject({
      expected: {
        decisionAnchor: { endMs: 70 },
        calls: [
          { name: TOOL.name, arguments: EXPECTED },
          { name: OTHER_TOOL.name, arguments: secondExpected },
        ],
      },
    });
    const observation = {
      chunks: [],
      stopped: 0,
      calls: [
        {
          name: TOOL.name,
          arguments: {
            title: EXPECTED.title,
            owner: EXPECTED.owner,
            due_date: EXPECTED.due_date,
          },
        },
        {
          name: OTHER_TOOL.name,
          arguments: {
            project_key: secondExpected.project_key,
            summary: secondExpected.summary,
            description: secondExpected.description,
            issue_type: secondExpected.issue_type,
            priority: secondExpected.priority,
          },
        },
      ],
    };
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "openai-live-delegated",
      toolCatalog: [TOOL, OTHER_TOOL],
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource: "tools/action-eval/general-meeting-companion.mjs#PROMPT",
      apiKey: "test-key",
      clientFactory: fakeClientFactory(observation),
      pace: false,
      wait: async () => {},
    });

    assert.equal(record.status, "completed");
    assert.equal(record.output.expectedOutcome.expectedCallCount, 2);
    assert.equal(record.output.expectedOutcome.committedCallCount, 2);
    assert.deepEqual(
      record.output.canonicalResult.map((entry) => entry.name),
      [TOOL.name, OTHER_TOOL.name],
    );
  });

  it("keeps the canonical summary expectation compatible with the generalized schema", async () => {
    const fixture = JSON.parse(
      await readFile(
        path.join(
          process.cwd(),
          "tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json",
        ),
        "utf8",
      ),
    );
    const { request_id: applicationRequestId, ...modelArguments } =
      fixture.expected.calls[0].arguments;
    assert.equal(applicationRequestId, "natural-named-action-meeting-v2-summary");
    assert.deepEqual(validateGeneralToolArguments("create_meeting_summary", modelArguments), {
      valid: true,
      errors: [],
      value: modelArguments,
    });
    const inert = createFixtureInertExecutor({
      fixture,
      tools: createProviderToolCatalog(GENERAL_MEETING_TOOL_CATALOG),
      clock: () => 321,
    });
    const paraphrased = {
      overview:
        "Migration readiness for the demo was reviewed. Priya's September 17 checklist idea stayed tentative and was superseded; the design ticket was hypothetical, so neither became an action.",
      decisions: ["Jon owns the migration checklist update due September 18, 2026."],
      action_items: [
        {
          title: "Update the migration checklist",
          owner: "Jon",
          due_date: "2026-09-18",
        },
      ],
      unresolved_items: ["The Finance renewal follow-up still lacks an owner and due date."],
    };
    const committed = await inert.execute({
      name: "create_meeting_summary",
      arguments: JSON.stringify(paraphrased),
    });
    assert.equal(committed.ok, true);
    assert.equal(committed.mutationApplied, true);
    assert.deepEqual(committed.applicationInjected, {
      request_id: "natural-named-action-meeting-v2-summary",
    });
  });

  it("keeps failed setup evidence secret-free and still attempts cleanup when a client exists", async () => {
    const project = await makeProject();
    const record = await runDirectAudioDiagnostic({
      projectRoot: project.projectRoot,
      fixturePath: FIXTURE_PATH,
      routeId: "gemini-live-direct",
      tool: TOOL,
      prompt: "UsefulNote synthetic prompt",
      apiKey: "secret-gemini-value",
      clientFactory: async () => {
        throw new Error("provider rejected secret-gemini-value");
      },
      wait: async () => {},
    });

    assert.equal(record.status, "failed");
    assert.equal(record.output.errors[0].code, "direct_runner_error");
    assert.match(record.output.errors[0].message, /\[REDACTED\]/);
    assert.equal(record.cleanup.stopAttempted, false);
    assert.equal(record.cleanup.stopCompleted, false);
    assert.equal(record.cleanup.physicalCloseObserved, false);
    assert.equal(record.cleanup.resourcesReleased, false);
    assert.equal(JSON.stringify(record).includes("secret-gemini-value"), false);
  });

  it("writes private evidence once and refuses to overwrite it", async () => {
    const project = await makeProject();
    const outputPath = ".local/evidence/UN-007-paired-test/result.json";
    const record = { safe: true };
    assert.equal(
      await writeDirectDiagnosticEvidence({
        projectRoot: project.projectRoot,
        outputPath,
        record,
      }),
      outputPath,
    );
    assert.deepEqual(
      JSON.parse(await readFile(path.join(project.projectRoot, outputPath), "utf8")),
      record,
    );
    await assert.rejects(
      writeDirectDiagnosticEvidence({
        projectRoot: project.projectRoot,
        outputPath,
        record,
      }),
      (error) => error?.code === "EEXIST",
    );
  });

  it("provides an injectable side-effect-free executor with exact arguments and one commit", async () => {
    const { fixture } = await makeProject();
    const inert = createFixtureInertExecutor({ fixture, tool: TOOL, clock: () => 123 });
    const modelArguments = {
      title: EXPECTED.title,
      owner: EXPECTED.owner,
      due_date: EXPECTED.due_date,
    };
    const committed = await inert.execute({
      name: TOOL.name,
      arguments: JSON.stringify(modelArguments),
    });
    assert.equal(committed.ok, true);
    assert.deepEqual(committed.result, EXPECTED);
    assert.equal(committed.committedAt, 123);
    assert.equal(committed.mutationApplied, true);
    assert.deepEqual(committed.applicationInjected, { request_id: EXPECTED.request_id });
    const duplicate = await inert.execute({
      name: TOOL.name,
      arguments: JSON.stringify(modelArguments),
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.error, "unexpected_extra_call");
    assert.equal(inert.snapshot().attempted, 2);
    assert.deepEqual(inert.snapshot().committed, EXPECTED);
  });
});
