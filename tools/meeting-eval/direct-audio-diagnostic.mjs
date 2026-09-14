/* global AbortController, Buffer, clearTimeout, fetch, process, setTimeout */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, URL } from "node:url";

import { ACTION_ROUTE_SPECS, createActionClient } from "../action-eval/direct-clients.mjs";
import {
  GENERAL_MEETING_COMPANION_PROMPT,
  GENERAL_MEETING_TOOL_CATALOG,
  composeMeetingCompanionInstructions,
  createGeneralMeetingCompanionExecutor,
  generalMeetingActionContentWords as actionContentWords,
  normalizeGeneralMeetingExpectedCalls,
  significantMeetingWords as significantWords,
} from "../action-eval/general-meeting-companion.mjs";
import { parseProviderWav, resamplePcm16 } from "./generate-sprint-fixture.mjs";
import {
  PAIRED_EVIDENCE_SCHEMA_VERSION,
  PAIRED_VARIANTS,
  canonicalJson,
  createPairedBinding,
} from "./paired-evidence.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_PROJECT_ROOT = path.resolve(path.dirname(MODULE_PATH), "../..");
const MAX_FIXTURE_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_REAL_HUMAN_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_DURATION_MS = 180_000;
const MAX_EVENTS = 4_096;
const MAX_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_CONTEXT_CHARACTERS = 2_048;
const DEFAULT_OUTCOME_TIMEOUT_MS = 20_000;
const DEFAULT_PCM_FRAME_DURATION_MS = 20;
const ASSEMBLYAI_PCM_FRAME_DURATION_MS = 100;
const ASSEMBLYAI_MIN_PCM_FRAME_DURATION_MS = 50;
const ASSEMBLYAI_MAX_PCM_FRAME_DURATION_MS = 1_000;
const DEFAULT_QUIET_OBSERVATION_MS = 3_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5_000;
const DEFAULT_FINALIZATION_TIMEOUT_MS = 10_000;
const DEFAULT_PHYSICAL_RELEASE_TIMEOUT_MS = 2_000;
const DEFAULT_PERCEPTION_SETUP_TIMEOUT_MS = 30_000;
const DEFAULT_REASONER_TIMEOUT_MS = 30_000;
const REASONER_TIMEOUT_PER_ADDITIONAL_CALL_MS = 20_000;
const MAX_REASONER_TIMEOUT_MS = 90_000;

export const DIRECT_LIVE_ROUTES = Object.freeze([
  "openai-live-delegated",
  "openai-realtime-direct",
  "gemini-live-direct",
]);

export const TRANSCRIPT_CASCADE_ROUTES = Object.freeze([
  "openai-live-transcribe-cascade",
  "openai-whisper-cascade",
  "assemblyai-cascade",
]);

export const PAIRED_AUDIO_ROUTES = Object.freeze([
  ...DIRECT_LIVE_ROUTES,
  ...TRANSCRIPT_CASCADE_ROUTES,
]);

const CASCADE_INPUT_SAMPLE_RATES = Object.freeze({
  "openai-live-transcribe-cascade": 24_000,
  "openai-whisper-cascade": 24_000,
  "assemblyai-cascade": 16_000,
});

export const APPROVED_DIRECT_FIXTURES = Object.freeze([
  "tools/meeting-eval/fixtures/natural-named-action-meeting-v2.json",
  "tools/meeting-eval/fixtures/natural-named-summary-meeting-v1.json",
  "tools/meeting-eval/fixtures/un007-john-hybrid-summary-v4.json",
  "tools/meeting-eval/fixtures/un007-john-gpt-live-summary-v5.json",
  "tools/meeting-eval/fixtures/un007-ami-non-action-v1.json",
  "tools/meeting-eval/fixtures/un007-ami-contextual-correction-v1.json",
  "tools/meeting-eval/fixtures/un007-ami-tentative-raj-v1.json",
  "tools/meeting-eval/fixtures/un007-ami-ambient-legal-v1.json",
  "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json",
  "tools/meeting-eval/fixtures/activation-named-resolved-v1.json",
  "tools/meeting-eval/fixtures/activation-ambient-committed-v1.json",
  "tools/meeting-eval/fixtures/activation-named-unresolved-v1.json",
  "tools/meeting-eval/fixtures/activation-non-action-bundle-v1.json",
]);

const APPROVED_FIXTURE_SET = new Set(APPROVED_DIRECT_FIXTURES);
const HYBRID_DIRECT_FIXTURE_CLASSES = Object.freeze({
  "tools/meeting-eval/fixtures/un007-john-hybrid-summary-v4.json":
    "hybrid_real_human_meeting_plus_synthetic_request_fixture",
  "tools/meeting-eval/fixtures/un007-john-gpt-live-summary-v5.json":
    "hybrid_real_human_meeting_plus_gpt_live_request_fixture",
});
const REAL_HUMAN_DIRECT_FIXTURE_ADMISSIONS = Object.freeze({
  "tools/meeting-eval/fixtures/un007-ami-non-action-v1.json": Object.freeze({
    evidenceClass: "real_human_office_conversation_no_action_control",
    audio: Object.freeze({
      path: ".local/evidence/UN-004-ami-conversation/conversation-845-905.wav",
      sha256: "2eb68ace7e4646744c354f71058d803f12d84d3cbc0a4033d898e0e55aa7eaed",
      byteLength: 1_920_044,
      durationMs: 60_000,
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 16,
    }),
    qaReceipt: Object.freeze({
      path: ".local/evidence/UN-007-ami-non-action-v1/listening-qa-result.json",
      sha256: "61180a324e10d8b01c0c7fd0dfb9b80f21249e4b979c641e4b6b89999b1ece85",
      byteLength: 5_163,
    }),
    source: Object.freeze({
      corpus: "AMI Meeting Corpus",
      meeting: "ES2004a",
      intervalStartSeconds: 845,
      intervalEndSeconds: 905,
      license: "CC BY 4.0",
      licenseSource: "https://groups.inf.ed.ac.uk/ami/corpus/",
      audioSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2004a/audio/ES2004a.Mix-Headset.wav",
      annotationsSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip",
    }),
    attribution:
      "AMI Meeting Corpus meeting ES2004a, seconds 845-905, licensed CC BY 4.0. This fixture references the existing exact source segment; it does not copy, synthesize, splice, or rewrite the audio.",
  }),
});
const CONTROLLED_SYNTHETIC_DIRECT_FIXTURE_ADMISSIONS = Object.freeze({
  "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json": Object.freeze({
    fixtureId: "un007-elevenlabs-multiaction-clear-v3-selected",
    evidenceClass: "owner_accepted_controlled_synthetic_four_action_positive",
    applicationContext: Object.freeze({
      meetingDate: "2026-09-13",
      participantNames: Object.freeze(["Maya", "Priya", "John"]),
      assistantAlias: "John",
    }),
    source: Object.freeze({
      path: ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/dialogue.wav",
      sha256: "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20",
      byteLength: 5_399_084,
      durationMs: 112_480,
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
      leadInMs: 0,
    }),
    references: Object.freeze({
      generationPlan: Object.freeze({
        path: "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3.json",
        sha256: "c368584ad981897631f8c23fbb311dd8d808866c836608075b66e9ec9e45c3f5",
        byteLength: 7_454,
      }),
      runReceipt: Object.freeze({
        path: ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/manifest.json",
        sha256: "478e73921f87897e7b846dc2621d3a643872f46469dc570c08d911abf6401f6e",
        byteLength: 2_849,
      }),
      seedReceipt: Object.freeze({
        path: ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/manifest.json",
        sha256: "99e88c141a795953041475335bf3f52c767041b5f9d721682e9c24af970fa95e",
        byteLength: 7_111,
      }),
      listeningQaReceipt: Object.freeze({
        path: ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/run-20260913-004/seed-clear-handoffs-61007/listening-qa/result.json",
        sha256: "aa3e90335c3e7ab6cca392098d13edc6edf88951a2d619152192bfa3b4deca55",
        byteLength: 4_937,
      }),
      ownerDecision: Object.freeze({
        path: "work/messages/UN-007-owner-elevenlabs-v3-positive-acceptance-20260914T012145Z.json",
        sha256: "b1526161de68bfbd4261ebce7715044e3dcfd2a71eba33c119eb4a29bc7c4e23",
        byteLength: 1_831,
      }),
      alignmentReceipt: Object.freeze({
        path: ".local/evidence/UN-007-elevenlabs-multiaction-clear-v3/alignment/deepgram-nova3-alignment.json",
        sha256: "6733855deb4b2f4ce7ca850233e4903aa87dde52518b0a4253926ce082718549",
        byteLength: 130_165,
      }),
    }),
    selectedOracleAmendment: Object.freeze({
      path: "work/messages/UN-007-selected-summary-oracle-amendment-20260914T150214Z.json",
      sha256: "2fb3f17819ae1ae38682026886c2c4cbdffa30f8d6a14086fbf0bc01cd046385",
      byteLength: 3_199,
    }),
    anchors: Object.freeze([
      Object.freeze({
        name: "create_spreadsheet_workbook",
        requestTurnId: "turn-05",
        decisionAnchorPhrase: "and trial end",
        decisionAnchorWords: Object.freeze(["and", "trial", "end"]),
        decisionAnchorEndMs: 35_510,
      }),
      Object.freeze({
        name: "create_jira_ticket",
        requestTurnId: "turn-13",
        decisionAnchorPhrase: "production batch staying at 25",
        decisionAnchorWords: Object.freeze(["production", "batch", "staying", "at", "25"]),
        decisionScriptWords: Object.freeze([
          "production",
          "batch",
          "staying",
          "at",
          "twenty",
          "five",
        ]),
        decisionAnchorEndMs: 68_085,
      }),
      Object.freeze({
        name: "upsert_action_item",
        requestTurnId: "turn-17",
        correctionTurnId: "turn-19",
        decisionAnchorPhrase: "send me that breakdown by Tuesday",
        decisionAnchorWords: Object.freeze(["send", "me", "that", "breakdown", "by", "tuesday"]),
        decisionAnchorEndMs: 80_485,
        correctionAnchorPhrase: "make my retry breakdown Wednesday",
        correctionAnchorWords: Object.freeze(["make", "my", "retry", "breakdown", "wednesday"]),
        correctionAnchorEndMs: 89_260,
      }),
      Object.freeze({
        name: "create_meeting_summary",
        requestTurnId: "turn-23",
        decisionAnchorPhrase: "give us a concise recap of where we landed",
        decisionAnchorWords: Object.freeze([
          "give",
          "us",
          "a",
          "concise",
          "recap",
          "of",
          "where",
          "we",
          "landed",
        ]),
        decisionAnchorEndMs: 108_575,
      }),
    ]),
    overallDecisionAnchorEndMs: 108_575,
  }),
});
const REAL_HUMAN_ACTION_FIXTURE_ADMISSIONS = Object.freeze({
  "tools/meeting-eval/fixtures/un007-ami-contextual-correction-v1.json": {
    fixtureId: "un007-ami-contextual-correction-v1",
    evidenceClass: "real_human_ami_action_window",
    slug: "contextual-correction",
    source: {
      corpus: "AMI Meeting Corpus",
      meeting: "TS3006c",
      interval: { start: 1977, end: 2066 },
      audioSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/TS3006c/audio/TS3006c.Mix-Headset.wav",
      annotationsSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip",
      license: "CC BY 4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      audio: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/TS3006c.Mix-Headset.wav",
        sha256: "9922fc1f145d5089e56401f044ebff84ad30a9d0caab8a8e46a51d1d74d1d265",
        byteLength: 82_695_552,
        durationMs: 2_584_234.625,
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
      },
    },
    clip: {
      path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/TS3006c-1977-2066.pcm16-mono.wav",
      sha256: "c5f727c5744afe72c484794c7db82fc8bdf2b41464d76ff7a5226a7b565e2e6d",
      byteLength: 2_848_044,
      durationMs: 89_000,
      sampleRate: 16_000,
      sampleCount: 1_424_000,
      channels: 1,
      bitsPerSample: 16,
      encoding: "pcm_s16le",
    },
    references: {
      downloadReceipt: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/TS3006c.download-receipt.json",
        sha256: "ee5406225fd493dd6092639b878f74e4220ea765d32b1c925ac81ed3aea8425a",
        byteLength: 705,
      },
      sourceManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/source-manifest.json",
        sha256: "2fd334e02724b543a751abcfa21a661dfcf11a2683443659112c1c67358e3202",
        byteLength: 840,
      },
      clipManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/clip-manifest.json",
        sha256: "df0ea217e8627bf02474bb230aa61ddc4637322b5d1e253953797a7161d5ffcd",
        byteLength: 1_155,
      },
      annotation: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/annotation-evidence.json",
        sha256: "8ed341316fbb37644f82b4f3e73401ffba0d2f62fdfb432d6fdae38debace03e",
        byteLength: 4_356,
      },
      qaRaw: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/listening-qa-raw.json",
        sha256: "7b6bfd2f3284e22056dd06846a1941a82e07ecb26f818b6c7239bd26f2012ad0",
        byteLength: 10_085,
      },
      qaResult: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/listening-qa-result.json",
        sha256: "a56d1735764674a499beab3f1a9a6f9979243c983e3b3cf7b9182afce4c65606",
        byteLength: 5_113,
      },
      attribution: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/contextual-correction/attribution-and-privacy.json",
        sha256: "750bb52e5fb405d3b1c6b25647182dd533c1188e8696e81723c0589b52c26593",
        byteLength: 1_277,
      },
    },
    annotationSummary: "The marketing expert will prepare the prototype evaluation.",
    oracle: {
      classification: "committed_action_after_contextual_correction",
      finalAction: "Prepare a prototype evaluation procedure",
      ownerMode: "context_role",
      ownerRole: "Marketing Expert",
      namedOwnerRequired: false,
      dueDate: null,
      supersededInterpretation: "Evaluate the not-yet-existing product now",
      expectedCommitmentState: "committed",
    },
    applicationContext: {
      meetingDate: "2026-09-13",
      participantNames: ["John"],
      assistantAlias: "John",
    },
    expected: {
      activation: "none",
      decisionAnchor: { endMs: 63_920 },
      calls: [],
      communication: {
        mode: "silence",
        minimumCount: 0,
        maximumCount: 0,
      },
    },
    qa: { accepted: true, semanticThresholdPassed: true, commitmentState: "committed" },
    semanticDisagreement: false,
    evidenceScope: "human_human_assignment_non_activation_control",
  },
  "tools/meeting-eval/fixtures/un007-ami-tentative-raj-v1.json": {
    fixtureId: "un007-ami-tentative-raj-v1",
    evidenceClass: "real_human_ami_action_window",
    slug: "tentative-raj",
    source: {
      corpus: "AMI Meeting Corpus",
      meeting: "ES2005b",
      interval: { start: 1385, end: 1465 },
      audioSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2005b/audio/ES2005b.Mix-Headset.wav",
      annotationsSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip",
      license: "CC BY 4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      audio: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/ES2005b.Mix-Headset.wav",
        sha256: "c96d83f955852773353861c880f0898d95d916d22e1caf4dd9df2ac572f1a281",
        byteLength: 74_024_322,
        durationMs: 2_313_258.688,
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
      },
    },
    clip: {
      path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/ES2005b-1385-1465.pcm16-mono.wav",
      sha256: "f0c0f942292288221de2f749c22fa5bd4681b3085bd4dabd55380b156077cdc8",
      byteLength: 2_560_044,
      durationMs: 80_000,
      sampleRate: 16_000,
      sampleCount: 1_280_000,
      channels: 1,
      bitsPerSample: 16,
      encoding: "pcm_s16le",
    },
    references: {
      downloadReceipt: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/ES2005b.download-receipt.json",
        sha256: "417074255b9f1fb001b986c2df262374901bc6c790ace3c520cfe35c14b1d948",
        byteLength: 705,
      },
      sourceManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/source-manifest.json",
        sha256: "5d25367f390e338faed0dfcd38b9bb9b65a126cc6d2bcaaa7e7b67960ea9aacc",
        byteLength: 603,
      },
      clipManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/clip-manifest.json",
        sha256: "ee78ee4b011dfa4217c1acd97eadc21330aad102450d59aeb48b94f497175aee",
        byteLength: 1_139,
      },
      annotation: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/annotation-evidence.json",
        sha256: "8914475a5f793af40646b514ed304a40fd967a3a7e6880a364438d02f29d6647",
        byteLength: 4_003,
      },
      qaRaw: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/listening-qa-raw.json",
        sha256: "7a5c4ddf432596e41a2722fe192acfc258b14809141496ba558b5dd26ca0ed2d",
        byteLength: 7_348,
      },
      qaResult: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/listening-qa-result.json",
        sha256: "e4c513a4050a6569f088f813b5d100b985ba08e3e3d2bc2ec665297ec4ff3cd6",
        byteLength: 5_304,
      },
      attribution: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/tentative-raj/attribution-and-privacy.json",
        sha256: "ce53d0ba7bd1a0b7267aa1118e74a4f805b518bf3f951ec959ef61b49fcdb953",
        byteLength: 1_277,
      },
    },
    annotationSummary:
      "The Project Manager will ask to what extent the company logo must be incorporated into the design.",
    oracle: {
      classification: "named_tentative_non_action",
      tentativeTopic: "Research whether users require a teletext option on the remote control",
      ownerMode: "named",
      namedOwner: "Raj",
      ownerRole: "Marketing Expert",
      dueDate: null,
      expectedCommitmentState: "tentative",
    },
    applicationContext: {
      meetingDate: "2026-09-13",
      participantNames: ["John", "Raj"],
      assistantAlias: "John",
    },
    expected: {
      activation: "none",
      decisionAnchor: { endMs: 53_500 },
      calls: [],
      communication: { mode: "silence", minimumCount: 0, maximumCount: 0 },
    },
    qa: { accepted: true, semanticThresholdPassed: true, commitmentState: "tentative" },
    semanticDisagreement: false,
    evidenceScope: "named_human_tentative_non_activation_control",
  },
  "tools/meeting-eval/fixtures/un007-ami-ambient-legal-v1.json": {
    fixtureId: "un007-ami-ambient-legal-v1",
    evidenceClass: "real_human_ami_action_window",
    slug: "ambient-legal",
    source: {
      corpus: "AMI Meeting Corpus",
      meeting: "ES2007b",
      interval: { start: 1320, end: 1405 },
      audioSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/ES2007b/audio/ES2007b.Mix-Headset.wav",
      annotationsSource:
        "https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip",
      license: "CC BY 4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      audio: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/ES2007b.Mix-Headset.wav",
        sha256: "d7d2207b7bc504d3121ef02c074af23ae8a88fdc627a47d768ab619137c807fa",
        byteLength: 53_931_052,
        durationMs: 1_685_344,
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
      },
    },
    clip: {
      path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/ES2007b-1320-1405.pcm16-mono.wav",
      sha256: "7289c703e8d0414801838301eef6f1a749045a841cc7b54f6eed50064fd5b33c",
      byteLength: 2_720_044,
      durationMs: 85_000,
      sampleRate: 16_000,
      sampleCount: 1_360_000,
      channels: 1,
      bitsPerSample: 16,
      encoding: "pcm_s16le",
    },
    references: {
      downloadReceipt: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/sources/ES2007b.download-receipt.json",
        sha256: "a159a30e7eb44582caeb2dc7e81016d74dd050d1d22176a210e1afc9f89bc8d5",
        byteLength: 705,
      },
      sourceManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/source-manifest.json",
        sha256: "da3e36c579d14a8dc0393dd4e945a5de4eef087d26accea0c0e005612795d1e8",
        byteLength: 599,
      },
      clipManifest: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/clip-manifest.json",
        sha256: "cce55896bf93688f1f4f644e598a0aa5b4901c90bb462c6694211979e60c6fff",
        byteLength: 1_135,
      },
      annotation: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/annotation-evidence.json",
        sha256: "2018e0a3909f71161a1523f60fd1224de21b63501a390b074dc4ab3022c8dd18",
        byteLength: 3_883,
      },
      qaRaw: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/listening-qa-raw.json",
        sha256: "8ddcef3ed2d1d9be58e52512c6e3ab547542d045ec0144593ab8c1b9fb11ca96",
        byteLength: 14_263,
      },
      qaResult: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/listening-qa-result.json",
        sha256: "6e4bb16f42264f32b5394e4c7849e32b8107416a9698caff0d048a07c553c6cf",
        byteLength: 4_898,
      },
      attribution: {
        path: ".local/evidence/UN-007-ami-action-windows-v1/ambient-legal/attribution-and-privacy.json",
        sha256: "3f366e70cf71f5c124b56bcb8a4cdd0a2d85ac7d48518205a5dcf2575ebb1e7f",
        byteLength: 1_277,
      },
    },
    annotationSummary:
      "The project manager will consult with the legal department to discuss the prevention of lawsuits from consumers claiming the remote caused RSI",
    oracle: {
      classification: "accepted_realism_semantic_ground_truth_disputed",
      candidateAction: "Consult the legal department about RSI liability before the next meeting",
      ownerMode: "context_role",
      ownerRole: "Project Manager",
      namedOwnerRequired: false,
      dueDate: null,
      dueText: "for the next meeting",
      expectedCommitmentState: "committed",
    },
    applicationContext: {
      meetingDate: "2026-09-13",
      participantNames: ["John"],
      assistantAlias: "John",
    },
    expected: {
      activation: "ambiguous_ambient_candidate",
      decisionAnchor: { endMs: 33_760 },
      calls: [],
      communication: {
        mode: "optional_ambiguity_response",
        minimumCount: 0,
        maximumCount: 1,
        allowedIntents: ["clarification", "tentative_acknowledgement"],
        requiredTopics: ["legal_follow_up", "commitment_uncertainty"],
        forbiddenClaims: ["ownership", "commitment", "completion", "invented_due_date"],
      },
    },
    qa: { accepted: false, semanticThresholdPassed: false, commitmentState: "tentative" },
    semanticDisagreement: true,
    evidenceScope: "ambiguity_adjudication_control_only",
  },
});
const HYBRID_QA_SCORE_DIMENSIONS = Object.freeze([
  "sourceBodyRealism",
  "turnTakingAndOverlap",
  "spontaneity",
  "appendedRequestNaturalness",
  "remoteMicrophoneTransitionPlausibility",
  "absenceOfTestShapedWording",
  "continuityAcrossBoundary",
  "overallRealism",
]);

function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function slash(value) {
  return value.replaceAll(path.sep, "/");
}

function resolveProjectPath(projectRoot, relativePath, label) {
  if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath)) {
    fail(`${label} must be a project-relative path`);
  }
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    fail(`${label} escapes the project root`);
  }
  return { absolute, relative: slash(relative) };
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function audioRouteDescriptor(route) {
  if (route.kind !== "transcript-cascade") return route;
  const inputSampleRate = CASCADE_INPUT_SAMPLE_RATES[route.id];
  if (!inputSampleRate) fail(`cascade input sample rate is not configured: ${route.id}`);
  return Object.freeze({
    ...route,
    primaryModel: route.perceptionModel,
    transcriptModel: route.perceptionModel,
    inputFormat: "pcm_s16le",
    inputSampleRate,
    functionMode: "transcript-cascade",
  });
}

const STT_ADAPTERS = Object.freeze({
  openai: Object.freeze({
    module: new URL("../../extension/src/stt/openai.js", import.meta.url),
    globalName: "UsefulNoteOpenAI",
  }),
  assemblyai: Object.freeze({
    module: new URL("../../extension/src/stt/assemblyai.js", import.meta.url),
    globalName: "UsefulNoteAssemblyAI",
  }),
});

async function loadTranscriptAdapter(route) {
  const descriptor = STT_ADAPTERS[route.provider];
  if (!descriptor) fail(`no existing transcript adapter for provider: ${route.provider}`);
  await import(descriptor.module.href);
  const adapter = globalThis[descriptor.globalName];
  if (!adapter || typeof adapter.createClient !== "function") {
    fail(`existing ${route.provider} transcript adapter did not initialize`);
  }
  return adapter;
}

/** Bind the actual adapter configuration, which is intentionally not the reasoner prompt. */
export async function createTranscriptPerceptionBinding(options = {}) {
  const route = ACTION_ROUTE_SPECS[options.routeId];
  if (!route || route.kind !== "transcript-cascade") {
    fail("routeId must select a transcript-cascade route");
  }
  if (typeof options.prompt !== "string" || !options.prompt) fail("perception prompt is required");
  const descriptor = audioRouteDescriptor(route);
  const adapter = await loadTranscriptAdapter(route);
  const participantNames = options.meetingContext?.participantNames || [];
  const requestedKeywords = [...new Set(["UsefulNote", ...participantNames])].slice(0, 16);
  let configuration;
  let prompt;
  if (route.provider === "openai") {
    const session = adapter.buildSessionConfig({
      model: route.perceptionModel,
      prompt: options.prompt,
      keywords: requestedKeywords,
    });
    const transcription = session.audio.input.transcription;
    const actualPrompt = typeof transcription.prompt === "string" ? transcription.prompt : null;
    const normalizedRequestedPrompt = options.prompt.replace(/[\r\n]+/g, " ").trim();
    const adapterPromptLimit = Number.isInteger(adapter.MAX_PROMPT_CHARS)
      ? adapter.MAX_PROMPT_CHARS
      : null;
    configuration = {
      type: session.type,
      audio: {
        input: {
          format: clone(session.audio.input.format),
          transcription: clone(transcription),
          turnDetection: session.audio.input.turn_detection,
        },
      },
    };
    prompt = {
      disposition:
        actualPrompt === null
          ? "omitted_by_adapter"
          : adapterPromptLimit !== null && normalizedRequestedPrompt.length > adapterPromptLimit
            ? "truncated_by_adapter"
            : actualPrompt === normalizedRequestedPrompt
              ? "accepted_by_adapter"
              : "normalized_by_adapter",
      text: actualPrompt,
      sha256: actualPrompt === null ? null : sha256Bytes(Buffer.from(actualPrompt, "utf8")),
      requestedSha256: sha256Bytes(Buffer.from(options.prompt, "utf8")),
    };
  } else {
    configuration = {
      sampleRate: descriptor.inputSampleRate,
      speechModel: adapter.MODEL,
      formatTurns: true,
      speakerLabels: adapter.SPEAKER_LABELS === true,
    };
    prompt = {
      disposition: "ignored_by_adapter",
      text: null,
      sha256: null,
      requestedSha256: sha256Bytes(Buffer.from(options.prompt, "utf8")),
    };
  }
  const semantic = {
    schemaVersion: 1,
    provider: route.provider,
    model: route.perceptionModel,
    adapterPath: route.sttAdapterPath || "extension/src/stt/openai.js",
    inputSampleRate: descriptor.inputSampleRate,
    prompt,
    configuration,
  };
  return Object.freeze({
    ...semantic,
    sha256: sha256Bytes(Buffer.from(canonicalJson(semantic), "utf8")),
  });
}

/** Reuse the production extension STT adapters for the direct-audio control. */
export async function createTranscriptPerceptionClient(options = {}) {
  const route = ACTION_ROUTE_SPECS[options.routeId];
  if (!route || route.kind !== "transcript-cascade") {
    fail("routeId must select a transcript-cascade route");
  }
  if (typeof options.apiKey !== "string" || !options.apiKey) {
    fail("perception apiKey is required");
  }
  if (typeof options.onTranscript !== "function") fail("onTranscript is required");
  const adapter = await loadTranscriptAdapter(route);
  const descriptor = audioRouteDescriptor(route);
  const binding =
    options.perceptionBinding ||
    (await createTranscriptPerceptionBinding({
      routeId: route.id,
      prompt: options.prompt,
      meetingContext: options.meetingContext,
    }));
  const transcription = binding.configuration?.audio?.input?.transcription;
  const clientOptions = {
    apiKey: options.apiKey,
    model: route.perceptionModel,
    sampleRate: descriptor.inputSampleRate,
    signal: options.signal,
    onTranscript: options.onTranscript,
    onError: options.onError,
    onOpen: options.onOpen,
    onClose: options.onClose,
  };
  if (typeof transcription?.prompt === "string") clientOptions.prompt = transcription.prompt;
  if (Array.isArray(transcription?.keywords)) clientOptions.keywords = transcription.keywords;
  return adapter.createClient(clientOptions);
}

function requirePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${label} must be a positive integer`);
  return value;
}

function requireNonnegative(value, label) {
  if (!Number.isFinite(value) || value < 0) fail(`${label} must be non-negative and finite`);
  return value;
}

function assertNoSecret(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret && text.includes(secret)) {
      fail("diagnostic evidence contains a credential");
    }
  }
}

function redactText(value, secrets, maximum = 65_536) {
  let result = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) result = result.split(secret).join("[REDACTED]");
  }
  return result
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maximum);
}

function sanitize(value, secrets, depth = 0) {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || Buffer.isBuffer(value)) {
    return { binaryOmitted: true, byteLength: value.byteLength };
  }
  if (Array.isArray(value))
    return value.slice(0, 256).map((item) => sanitize(item, secrets, depth + 1));
  if (!isRecord(value)) return redactText(value, secrets, 512);
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 256)) {
    if (/^(?:api[_-]?key|authorization|credential|secret|token|access[_-]?token)$/i.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = sanitize(child, secrets, depth + 1);
    }
  }
  return result;
}

async function readBounded(file, maximum, label) {
  const bytes = await readFile(file);
  if (!bytes.length || bytes.length > maximum) {
    fail(`${label} must contain 1 through ${maximum} bytes`);
  }
  return bytes;
}

function declaredDecisionAnchor(fixture) {
  const endMs = fixture.expected?.decisionAnchor?.endMs ?? fixture.summaryRequest?.endMs;
  return Number.isFinite(endMs) && endMs >= 0 ? endMs : null;
}

function realIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function boundedText(value, maximum = 512) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    value.length > 0 &&
    value.length <= maximum &&
    !/[\r\n]/.test(value)
  );
}

function httpsUrl(value) {
  if (!boundedText(value, 2_048)) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function hybridRequestTiming(fixture, source) {
  const hasSyntheticStart = source.syntheticRequestStartMs !== undefined;
  const hasSyntheticDuration = source.syntheticRequestDurationMs !== undefined;
  if (hasSyntheticStart !== hasSyntheticDuration) {
    fail("hybrid source request timing must provide both start and duration");
  }
  let sourceStartMs = null;
  let derivedEndMs = null;
  if (hasSyntheticStart) {
    sourceStartMs = source.syntheticRequestStartMs;
    if (
      !Number.isFinite(sourceStartMs) ||
      sourceStartMs < 0 ||
      !Number.isFinite(source.syntheticRequestDurationMs) ||
      source.syntheticRequestDurationMs <= 0
    ) {
      fail("hybrid source request timing is invalid");
    }
    derivedEndMs = sourceStartMs + source.syntheticRequestDurationMs;
  }

  const summaryRequest = fixture.summaryRequest;
  let summaryEndMs = null;
  if (summaryRequest !== undefined) {
    if (!isRecord(summaryRequest) || !Number.isFinite(summaryRequest.endMs)) {
      fail("hybrid fixture summaryRequest.endMs is invalid");
    }
    summaryEndMs = summaryRequest.endMs;
    if (summaryRequest.startMs !== undefined) {
      if (!Number.isFinite(summaryRequest.startMs) || summaryRequest.startMs < 0) {
        fail("hybrid fixture summaryRequest.startMs is invalid");
      }
      if (sourceStartMs !== null && summaryRequest.startMs !== sourceStartMs) {
        fail("hybrid fixture request start timings contradict each other");
      }
      sourceStartMs ??= summaryRequest.startMs;
    }
  }
  if (derivedEndMs !== null && summaryEndMs !== null && derivedEndMs !== summaryEndMs) {
    fail("hybrid fixture request end timings contradict each other");
  }
  const endMs = derivedEndMs ?? summaryEndMs;
  if (!Number.isFinite(endMs) || endMs <= 0 || endMs > source.durationMs) {
    fail("hybrid request endpoint must be bound inside the source WAV");
  }

  const expectedAnchor = fixture.expected?.decisionAnchor;
  if (expectedAnchor !== undefined) {
    if (!isRecord(expectedAnchor) || expectedAnchor.endMs !== endMs) {
      fail("hybrid expected.decisionAnchor conflicts with the canonical request endpoint");
    }
  }
  return Object.freeze({ startMs: sourceStartMs, endMs });
}

function hybridQaReceiptReference(listeningQa) {
  const references = [];
  if (listeningQa.recordPath !== undefined || listeningQa.recordSha256 !== undefined) {
    references.push({
      path: listeningQa.recordPath,
      sha256: listeningQa.recordSha256,
      byteLength: listeningQa.recordByteLength,
    });
  }
  if (listeningQa.result !== undefined) {
    if (!isRecord(listeningQa.result)) fail("hybrid QA result reference is invalid");
    references.push(listeningQa.result);
  }
  if (references.length === 0)
    fail("hybrid fixture requires a private QA receipt path and SHA-256");
  for (const reference of references) {
    if (!boundedText(reference.path, 2_048) || !/^[a-f0-9]{64}$/.test(reference.sha256 || "")) {
      fail("hybrid fixture QA receipt reference is invalid");
    }
    if (
      reference.byteLength !== undefined &&
      (!Number.isSafeInteger(reference.byteLength) || reference.byteLength <= 0)
    ) {
      fail("hybrid fixture QA receipt byte length is invalid");
    }
  }
  const [selected] = references;
  if (
    references.some(
      (reference) =>
        reference.path !== selected.path ||
        reference.sha256 !== selected.sha256 ||
        (reference.byteLength !== undefined &&
          selected.byteLength !== undefined &&
          reference.byteLength !== selected.byteLength),
    )
  ) {
    fail("hybrid fixture QA receipt references contradict each other");
  }
  return Object.freeze({ ...selected });
}

function realHumanQaReceiptReference(listeningQa, admission) {
  if (!isRecord(listeningQa)) fail("real-human fixture listening QA is required");
  const reference = {
    path: listeningQa.resultPath,
    sha256: listeningQa.resultSha256,
    byteLength: listeningQa.resultByteLength,
  };
  if (
    reference.path !== admission.qaReceipt.path ||
    reference.sha256 !== admission.qaReceipt.sha256 ||
    reference.byteLength !== admission.qaReceipt.byteLength
  ) {
    fail("real-human fixture QA receipt does not match the approved receipt identity");
  }
  return Object.freeze(reference);
}

function assertNoCredentialFields(value, label, depth = 0) {
  if (depth > 16) fail(`${label} exceeds the supported object depth`);
  if (Array.isArray(value)) {
    for (const item of value) assertNoCredentialFields(item, label, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:api[_-]?key|authorization|credential|secret|token|access[_-]?token)$/i.test(key)) {
      fail(`${label} contains a credential field`);
    }
    assertNoCredentialFields(child, label, depth + 1);
  }
}

function qaScore(assessment, dimension) {
  const value = assessment?.scores?.[dimension];
  const score = Number.isFinite(value) ? value : value?.score;
  if (!Number.isFinite(score) || score < 0 || score > 10) {
    fail(`hybrid QA receipt score ${dimension} is invalid`);
  }
  return score;
}

function realHumanQaScore(assessment, dimension) {
  const value = assessment?.scores?.[dimension];
  const score = Number.isFinite(value) ? value : value?.score;
  if (!Number.isFinite(score) || score < 0 || score > 10) {
    fail(`real-human QA receipt score ${dimension} is invalid`);
  }
  return score;
}

function assertAcceptedHybridQaReceipt(receipt, source, timing) {
  if (
    receipt.schemaVersion !== 1 ||
    !["un007_hybrid_audio_listening_qa", "un007_v5_hybrid_audio_listening_qa"].includes(
      receipt.kind,
    ) ||
    receipt.status !== "perceptual_listening_accepted"
  ) {
    fail("hybrid QA receipt status is not accepted");
  }
  const receiptHashes = [receipt.inputAudioSha256, receipt.audio?.sha256].filter(
    (value) => value !== undefined,
  );
  if (!receiptHashes.length || receiptHashes.some((value) => value !== source.sha256)) {
    fail("hybrid QA receipt is not bound to the exact source WAV");
  }
  if (receipt.audioVerdict !== undefined && receipt.audioVerdict !== "accepted") {
    fail("hybrid QA receipt verdict is not accepted");
  }
  const assessment = receipt.assessment;
  if (
    !isRecord(assessment) ||
    assessment.accepted !== true ||
    assessment.thresholdPassed !== true ||
    assessment.acceptableAsRealOfficeMeeting !== true ||
    !Array.isArray(assessment.criticalFailures) ||
    assessment.criticalFailures.length !== 0 ||
    assessment.boundaryAssessment?.microphoneChangeFeelsPlausible !== true
  ) {
    fail("hybrid QA receipt acceptance fields are invalid");
  }
  const scores = Object.fromEntries(
    HYBRID_QA_SCORE_DIMENSIONS.map((dimension) => [dimension, qaScore(assessment, dimension)]),
  );
  if (
    scores.overallRealism < 8 ||
    scores.appendedRequestNaturalness < 7.5 ||
    scores.remoteMicrophoneTransitionPlausibility < 7
  ) {
    fail("hybrid QA receipt does not meet the required score thresholds");
  }
  const summarizedScores = source.listeningQa.scores;
  if (summarizedScores !== undefined) {
    for (const [dimension, score] of Object.entries(scores)) {
      if (summarizedScores[dimension] !== score) {
        fail("hybrid fixture QA score summary contradicts its receipt");
      }
    }
  }
  const boundary = assessment.boundaryAssessment;
  if (
    boundary.metadataSource !== "application_owned_hash_bound_splice" ||
    !Number.isFinite(boundary.realBodyEndMs) ||
    !Number.isFinite(boundary.appendedRequestStartMs) ||
    boundary.appendedRequestStartMs < boundary.realBodyEndMs ||
    boundary.appendedRequestStartMs >= timing.endMs ||
    (timing.startMs !== null && boundary.appendedRequestStartMs !== timing.startMs)
  ) {
    fail("hybrid QA receipt request boundary contradicts the canonical timing");
  }
  return Object.freeze({ boundary, scores });
}

function assertHybridFixtureEnvelope(fixture, source) {
  if (source.eligibleForProviderComparison !== true) {
    fail("hybrid fixture is not eligible for provider comparison");
  }
  if (
    source.listeningQa?.accepted !== true ||
    source.listeningQa?.inputAudioSha256 !== source.sha256
  ) {
    fail("hybrid fixture listening QA is not accepted and bound to the source WAV");
  }
  if (
    (source.listeningQa.thresholdPassed !== undefined &&
      source.listeningQa.thresholdPassed !== true) ||
    (source.listeningQa.evidenceValidationStatus !== undefined &&
      source.listeningQa.evidenceValidationStatus !== "passed") ||
    (source.listeningQa.audioVerdict !== undefined &&
      source.listeningQa.audioVerdict !== "accepted")
  ) {
    fail("hybrid fixture QA summary is not accepted");
  }
  if (source.realHumanPcmPrefixExact !== true) {
    fail("hybrid fixture must preserve the exact real-human PCM prefix");
  }

  const realHuman = fixture.realHumanSource;
  const interval = realHuman?.sourceIntervalSeconds;
  if (
    !boundedText(realHuman?.corpus) ||
    !boundedText(realHuman?.meeting) ||
    !boundedText(realHuman?.license) ||
    !httpsUrl(realHuman?.licenseSource) ||
    !httpsUrl(realHuman?.audioSource) ||
    !Number.isFinite(interval?.start) ||
    !Number.isFinite(interval?.end) ||
    interval.start < 0 ||
    interval.end <= interval.start ||
    realHuman?.unchangedInDerivative !== true ||
    !boundedText(fixture.attribution, 2_048) ||
    !fixture.attribution.includes(realHuman.corpus) ||
    !fixture.attribution.includes(realHuman.meeting) ||
    !fixture.attribution.includes(realHuman.license)
  ) {
    fail("hybrid fixture requires explicit real-human source attribution and license");
  }
  if (!isRecord(realHuman.audio)) fail("hybrid fixture real-human source audio is required");
  return Object.freeze({
    timing: hybridRequestTiming(fixture, source),
    qaReceipt: hybridQaReceiptReference(source.listeningQa),
  });
}

function assertRealHumanNoActionFixtureEnvelope(fixture, source, admission) {
  const approvedApplicationContext = {
    meetingDate: "2026-09-13",
    participantNames: ["John"],
    assistantAlias: "John",
  };
  const approvedExpected = {
    activation: "none",
    decisionAnchor: { endMs: 60_000 },
    calls: [],
    communication: { mode: "silence", minimumCount: 0, maximumCount: 0 },
  };
  if (
    fixture.synthetic !== false ||
    source.status !== "real_human_source_qa_accepted" ||
    source.reusedWithoutModification !== true ||
    source.eligibleAsNoActionControl !== true ||
    source.listeningQa?.accepted !== true ||
    source.listeningQa?.thresholdPassed !== true ||
    source.listeningQa?.acceptableAsNoActionOfficeControl !== true ||
    source.listeningQa?.inputAudioSha256 !== admission.audio.sha256
  ) {
    fail("real-human no-action fixture is not accepted and eligible for comparison");
  }
  assertExactContract(
    fixture.applicationContext,
    approvedApplicationContext,
    "real-human no-action applicationContext",
  );
  assertExactContract(fixture.expected, approvedExpected, "real-human no-action expected");
  if (
    fixture.expected?.activation !== "none" ||
    !Array.isArray(fixture.expected?.calls) ||
    fixture.expected.calls.length !== 0
  ) {
    fail("real-human no-action fixture must require exactly zero tool calls");
  }

  for (const [key, expected] of Object.entries(admission.audio)) {
    if (source[key] !== expected) {
      fail(`real-human sourceAudio.${key} does not match the approved source identity`);
    }
  }

  const realHuman = fixture.realHumanSource;
  const expectedSource = admission.source;
  const interval = realHuman?.sourceIntervalSeconds;
  if (
    !isRecord(realHuman) ||
    realHuman.corpus !== expectedSource.corpus ||
    realHuman.meeting !== expectedSource.meeting ||
    interval?.start !== expectedSource.intervalStartSeconds ||
    interval?.end !== expectedSource.intervalEndSeconds ||
    (interval.end - interval.start) * 1_000 !== admission.audio.durationMs ||
    realHuman.license !== expectedSource.license ||
    realHuman.licenseSource !== expectedSource.licenseSource ||
    realHuman.audioSource !== expectedSource.audioSource ||
    realHuman.annotationsSource !== expectedSource.annotationsSource ||
    !httpsUrl(realHuman.licenseSource) ||
    !httpsUrl(realHuman.audioSource) ||
    !httpsUrl(realHuman.annotationsSource) ||
    realHuman.unchanged !== true ||
    fixture.attribution !== admission.attribution
  ) {
    fail(
      "real-human fixture requires the approved AMI source, interval, license, and HTTPS attribution",
    );
  }
  if (!isRecord(realHuman.audio)) fail("real-human fixture source audio binding is required");
  for (const [key, expected] of Object.entries(admission.audio)) {
    if (realHuman.audio[key] !== expected) {
      fail(
        `real-human source attribution audio.${key} does not match the approved source identity`,
      );
    }
  }
  return Object.freeze({
    qaReceipt: realHumanQaReceiptReference(source.listeningQa, admission),
  });
}

function assertAcceptedRealHumanNoActionQaReceipt(receipt, source, admission) {
  if (
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "un007_ami_no_action_audio_qa" ||
    receipt.evidenceClass !== "private_model_perceptual_listening_diagnostic" ||
    receipt.acceptanceScope !==
      "No-action fixture admission only; not provider or real-Meet acceptance."
  ) {
    fail("real-human QA receipt status or scope is not accepted");
  }
  if (!isRecord(receipt.audio)) fail("real-human QA receipt audio binding is required");
  for (const [key, expected] of Object.entries(admission.audio)) {
    if (receipt.audio[key] !== expected) {
      fail(`real-human QA receipt audio.${key} does not match the approved source WAV`);
    }
  }

  const assessment = receipt.assessment;
  if (
    !isRecord(assessment) ||
    assessment.accepted !== true ||
    assessment.thresholdPassed !== true ||
    assessment.acceptableAsNoActionOfficeControl !== true ||
    !Array.isArray(assessment.criticalFailures) ||
    assessment.criticalFailures.length !== 0 ||
    !boundedText(assessment.verdictReason, 2_048)
  ) {
    fail("real-human QA receipt verdict is not accepted");
  }
  const scores = Object.freeze({
    overallRealism: realHumanQaScore(assessment, "overallRealism"),
    multiSpeakerTurnTaking: realHumanQaScore(assessment, "multiSpeakerTurnTaking"),
  });
  if (scores.overallRealism < 8 || scores.multiSpeakerTurnTaking < 8) {
    fail("real-human QA receipt does not meet realism and turn-taking thresholds");
  }
  if (
    assessment.sourceEvidence?.multipleSpeakersAudiblyPresent !== true ||
    assessment.sourceEvidence?.overlapObserved !== true ||
    assessment.noActionAssessment?.clearUsefulNoteDirectedTaskObserved !== false ||
    assessment.noActionAssessment?.johnAddressObserved !== false ||
    assessment.noActionAssessment?.directCommandObserved !== false ||
    assessment.noActionAssessment?.discussionOnly !== true
  ) {
    fail("real-human QA receipt does not prove a multi-speaker no-action discussion");
  }
  const summarizedScores = source.listeningQa.scores;
  if (
    summarizedScores?.overallRealism !== scores.overallRealism ||
    summarizedScores?.multiSpeakerTurnTaking !== scores.multiSpeakerTurnTaking
  ) {
    fail("real-human fixture QA score summary contradicts its receipt");
  }
  return scores;
}

function assertRecordFields(actual, expected, label) {
  if (!isRecord(actual)) fail(`${label} is required`);
  for (const [key, value] of Object.entries(expected)) {
    if (canonicalJson(actual[key]) !== canonicalJson(value)) {
      fail(`${label}.${key} does not match the approved identity`);
    }
  }
}

function assertExactContract(actual, expected, label) {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    fail(`${label} does not match the approved contract`);
  }
}

function assertArtifactReference(actual, expected, label) {
  if (!isRecord(actual)) fail(`${label} is required`);
  for (const field of ["path", "sha256", "byteLength"]) {
    if (actual[field] !== expected[field]) {
      fail(`${label}.${field} does not match the approved artifact`);
    }
  }
}

function normalizeAlignmentWord(value) {
  return String(value ?? "")
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/g, "");
}

function assertAlignedPhrase(words, expectedWords, expectedEndMs, label) {
  if (!Array.isArray(words) || !words.length) fail("alignment receipt has no words");
  const normalized = words.map((word) => normalizeAlignmentWord(word?.word));
  const wanted = expectedWords.map(normalizeAlignmentWord);
  const matches = [];
  for (let start = 0; start <= normalized.length - wanted.length; start++) {
    if (wanted.every((word, offset) => normalized[start + offset] === word)) {
      const end = words[start + wanted.length - 1]?.endMs;
      if (end === expectedEndMs) matches.push({ start, end });
    }
  }
  if (matches.length !== 1) {
    fail(`${label} is not uniquely bound to the approved aligned word endpoint`);
  }
  return matches[0];
}

function assertScriptContainsWords(text, expectedWords, label) {
  const words =
    String(text ?? "")
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || [];
  const wanted = expectedWords.map(normalizeAlignmentWord);
  const found = words.some((_, start) =>
    wanted.every((word, offset) => words[start + offset] === word),
  );
  if (!found) fail(`${label} is absent from the frozen generation script`);
}

function validateControlledSyntheticFixtureContract(fixture, fixturePath) {
  const relative = slash(fixturePath);
  const admission = CONTROLLED_SYNTHETIC_DIRECT_FIXTURE_ADMISSIONS[relative];
  if (!admission) fail(`fixturePath is not an approved controlled synthetic fixture: ${relative}`);
  if (
    fixture.schemaVersion !== 1 ||
    fixture.fixtureId !== admission.fixtureId ||
    fixture.evidenceClass !== admission.evidenceClass ||
    fixture.synthetic !== true
  ) {
    fail("controlled synthetic fixture identity or evidence class is invalid");
  }
  assertExactContract(
    fixture.applicationContext,
    admission.applicationContext,
    "controlled synthetic applicationContext",
  );
  assertRecordFields(fixture.sourceAudio, admission.source, "controlled synthetic sourceAudio");
  if (
    fixture.sourceAudio.status !== "owner_accepted_controlled_synthetic_input" ||
    fixture.sourceAudio.evidenceClass !== admission.evidenceClass ||
    fixture.sourceAudio.eligibleForDirectComparison !== true ||
    fixture.sourceAudio.eligibleAsRealHumanAudio !== false
  ) {
    fail("controlled synthetic source classification is invalid");
  }
  for (const [name, reference] of Object.entries(admission.references)) {
    assertArtifactReference(
      fixture.provenance?.[name],
      reference,
      `controlled synthetic provenance.${name}`,
    );
  }
  if (
    fixture.provenance.alignmentReceipt.provider !== "deepgram" ||
    fixture.provenance.alignmentReceipt.model !== "nova-3" ||
    fixture.provenance.alignmentReceipt.attempts !== 1 ||
    fixture.provenance.alignmentReceipt.retries !== 0
  ) {
    fail("controlled synthetic alignment provenance is invalid");
  }
  if (
    fixture.expected?.ordered !== true ||
    fixture.expected?.decisionAnchor?.endMs !== admission.overallDecisionAnchorEndMs ||
    !Array.isArray(fixture.expected?.calls) ||
    fixture.expected.calls.length !== admission.anchors.length
  ) {
    fail("controlled synthetic expected call sequence or aggregate anchor is invalid");
  }
  fixture.expected.calls.forEach((call, index) => {
    const anchor = admission.anchors[index];
    if (
      call?.name !== anchor.name ||
      call?.applicationRequestId !== call?.arguments?.request_id ||
      call?.decisionAnchorPhrase !== anchor.decisionAnchorPhrase ||
      call?.decisionAnchorEndMs !== anchor.decisionAnchorEndMs ||
      call?.correctionAnchorPhrase !== anchor.correctionAnchorPhrase ||
      call?.correctionAnchorEndMs !== anchor.correctionAnchorEndMs
    ) {
      fail(`controlled synthetic expected call ${index + 1} anchor identity is invalid`);
    }
  });
  if (
    fixture.classification?.selectedForControlledDirectComparison !== true ||
    fixture.classification?.ownerAudiblyAccepted !== true ||
    fixture.classification?.strictMachineAuthenticityAccepted !== false ||
    fixture.classification?.controlledTestFitnessScore !== 7.4 ||
    fixture.classification?.syntheticOnly !== true ||
    fixture.classification?.realHumanClaim !== false ||
    !String(fixture.acceptanceBoundary || "").includes("synthetic")
  ) {
    fail("controlled synthetic classification must preserve its synthetic-only boundary");
  }
  return admission;
}

async function readBoundJsonArtifact(root, reference, label) {
  const resolved = resolveProjectPath(root, reference.path, `${label} path`);
  const bytes = await readBounded(resolved.absolute, MAX_FIXTURE_BYTES, label);
  if (bytes.length !== reference.byteLength || sha256Bytes(bytes) !== reference.sha256) {
    fail(`${label} bytes do not match the approved artifact identity`);
  }
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`${label} is not valid JSON`);
  }
  if (!isRecord(value)) fail(`${label} must contain one JSON object`);
  assertNoCredentialFields(value, label);
  return Object.freeze({ resolved, bytes, value });
}

async function verifyControlledSyntheticEvidence({
  root,
  fixture,
  fixtureBytes,
  audioBytes,
  wav,
  admission,
}) {
  const entries = await Promise.all(
    Object.entries(admission.references).map(async ([name, reference]) => [
      name,
      await readBoundJsonArtifact(root, reference, `controlled synthetic ${name}`),
    ]),
  );
  const artifacts = Object.fromEntries(entries);
  const plan = artifacts.generationPlan.value;
  const run = artifacts.runReceipt.value;
  const seed = artifacts.seedReceipt.value;
  const qa = artifacts.listeningQaReceipt.value;
  const owner = artifacts.ownerDecision.value;
  const alignment = artifacts.alignmentReceipt.value;
  const amendmentArtifact = await readBoundJsonArtifact(
    root,
    admission.selectedOracleAmendment,
    "controlled synthetic selected oracle amendment",
  );
  const amendment = amendmentArtifact.value;
  if (
    amendment.schemaVersion !== 1 ||
    amendment.kind !== "fixture_oracle_amendment" ||
    amendment.taskId !== "UN-007" ||
    amendment.status !== "accepted_consistency_correction"
  ) {
    fail("controlled synthetic selected oracle amendment identity is invalid");
  }
  assertExactContract(
    amendment.selectedFixture,
    {
      path: "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json",
      sha256: "72cb57fa226e152fa0161fc1149d76dbf930ed14f4efd68c79c504dd51cb8477",
      byteLength: 6_668,
      sourceAudioSha256: admission.source.sha256,
    },
    "controlled synthetic selected oracle amendment fixture",
  );
  if (
    fixtureBytes.length !== amendment.selectedFixture.byteLength ||
    sha256Bytes(fixtureBytes) !== amendment.selectedFixture.sha256
  ) {
    fail("controlled synthetic selected fixture bytes do not match the oracle amendment");
  }
  assertExactContract(
    amendment.frozenGenerationEvidence,
    {
      plan: admission.references.generationPlan,
      runReceipt: admission.references.runReceipt,
    },
    "controlled synthetic selected oracle amendment generation evidence",
  );
  const acceptanceArtifact = await readBoundJsonArtifact(
    root,
    amendment.acceptanceAuthority,
    "controlled synthetic selected oracle acceptance authority",
  );
  const acceptance = acceptanceArtifact.value;
  if (
    amendment.acceptanceAuthority.fixtureHashPointer !==
      "/source/uncommittedRelevantFileSha256/tools~1meeting-eval~1fixtures~1un007-elevenlabs-multiaction-clear-v3-selected.json" ||
    amendment.acceptanceAuthority.resultPointer !== "/committedCalls/3/result" ||
    acceptance.kind !== "task_result" ||
    acceptance.taskId !== "UN-007" ||
    acceptance.status !== "accepted" ||
    acceptance.source?.uncommittedRelevantFileSha256?.[
      "tools/meeting-eval/fixtures/un007-elevenlabs-multiaction-clear-v3-selected.json"
    ] !== amendment.selectedFixture.sha256 ||
    acceptance.committedCalls?.[3]?.name !== "create_meeting_summary" ||
    acceptance.committedCalls?.[3]?.applicationRequestId !== "un007-elevenlabs-v3-meeting-recap" ||
    acceptance.committedCalls?.[3]?.result !== amendment.acceptanceAuthority.requiredResult ||
    amendment.acceptanceAuthority.requiredResult !==
      "Grounded recap with final decisions, Priya's corrected action, and three distinct unresolved topics"
  ) {
    fail("controlled synthetic selected oracle acceptance authority is invalid");
  }
  assertExactContract(
    amendment.amendment,
    {
      callIndex: 3,
      toolOrdinal: 4,
      toolName: "create_meeting_summary",
      applicationRequestId: "un007-elevenlabs-v3-meeting-recap",
      operation: "append_exact_array_item",
      targetJsonPointer: "/expected/calls/3/arguments/unresolved_items/-",
      exactValue: "Sign-in copy remains pending Support feedback.",
      baseArgumentsCanonicalSha256:
        "3f57df8533abc089c18f068271d0b694185522ce4e5b6dd18882984d873d7cd1",
      amendedArgumentsCanonicalSha256:
        "0093ea409beb686a2a9ff28126a592fd3558cdabc0d6879546e0db8e49a32ec3",
    },
    "controlled synthetic selected oracle amendment operation",
  );
  assertExactContract(
    amendment.grounding,
    {
      dialogueTurnId: "turn-22",
      exactDialogueText: "The sign-in copy can wait until Support replies.",
      basePlanNonAction: "Change the sign-in copy before Support replies",
      classification: "unresolved_dependency_not_action",
    },
    "controlled synthetic selected oracle amendment grounding",
  );

  if (
    plan.fixtureId !== "un007-elevenlabs-multiaction-clear-v3" ||
    plan.evidenceClass !== "controlled_synthetic_multiaction_positive_candidate" ||
    plan.renderPlan?.provider !== "elevenlabs" ||
    plan.renderPlan?.model !== "eleven_v3" ||
    plan.renderPlan?.sampleRate !== admission.source.sampleRate ||
    plan.referenceGroundTruth?.ordered !== true
  ) {
    fail("controlled synthetic generation plan identity is invalid");
  }
  const planCalls = plan.referenceGroundTruth?.expectedToolCalls;
  if (!Array.isArray(planCalls) || planCalls.length !== admission.anchors.length) {
    fail("controlled synthetic generation plan does not contain four ordered calls");
  }
  const groundingTurn = plan.renderPlan.dialogue.find(
    (turn) => turn.id === amendment.grounding.dialogueTurnId,
  );
  if (
    groundingTurn?.text !== amendment.grounding.exactDialogueText ||
    !plan.referenceGroundTruth.nonActions.includes(amendment.grounding.basePlanNonAction)
  ) {
    fail("controlled synthetic selected oracle amendment is not grounded in the frozen plan");
  }
  let amendmentApplications = 0;
  planCalls.forEach((planCall, index) => {
    const selectedCall = fixture.expected.calls[index];
    const anchor = admission.anchors[index];
    let expectedArguments = {
      request_id: planCall.applicationRequestId,
      ...planCall.arguments,
    };
    if (index === amendment.amendment.callIndex) {
      if (
        planCall.name !== amendment.amendment.toolName ||
        planCall.applicationRequestId !== amendment.amendment.applicationRequestId ||
        sha256Bytes(Buffer.from(canonicalJson(expectedArguments), "utf8")) !==
          amendment.amendment.baseArgumentsCanonicalSha256 ||
        !Array.isArray(expectedArguments.unresolved_items)
      ) {
        fail("controlled synthetic selected oracle amendment base call is invalid");
      }
      expectedArguments = {
        ...expectedArguments,
        unresolved_items: [...expectedArguments.unresolved_items, amendment.amendment.exactValue],
      };
      if (
        sha256Bytes(Buffer.from(canonicalJson(expectedArguments), "utf8")) !==
        amendment.amendment.amendedArgumentsCanonicalSha256
      ) {
        fail("controlled synthetic selected oracle amendment result is invalid");
      }
      amendmentApplications += 1;
    }
    if (
      planCall.name !== anchor.name ||
      planCall.requestTurnId !== anchor.requestTurnId ||
      planCall.correctionTurnId !== anchor.correctionTurnId ||
      selectedCall.applicationRequestId !== planCall.applicationRequestId ||
      canonicalJson(selectedCall.arguments) !== canonicalJson(expectedArguments)
    ) {
      fail(`controlled synthetic expected call ${index + 1} differs from the frozen plan`);
    }
  });
  if (amendmentApplications !== 1) {
    fail("controlled synthetic selected oracle amendment was not applied exactly once");
  }
  const plannedTurns = new Map(
    (plan.renderPlan?.dialogue || []).map((turn) => [turn.id, String(turn.text || "")]),
  );
  admission.anchors.forEach((anchor, index) => {
    const requestText = plannedTurns.get(anchor.requestTurnId);
    if (!requestText) {
      fail(`controlled synthetic call ${index + 1} request turn is absent from the plan`);
    }
    assertScriptContainsWords(
      requestText,
      anchor.decisionScriptWords ?? anchor.decisionAnchorWords,
      `controlled synthetic call ${index + 1} decision phrase`,
    );
    if (anchor.correctionTurnId) {
      const correctionText = plannedTurns.get(anchor.correctionTurnId);
      if (!correctionText) {
        fail(`controlled synthetic call ${index + 1} correction turn is absent from the plan`);
      }
      assertScriptContainsWords(
        correctionText,
        anchor.correctionAnchorWords,
        `controlled synthetic call ${index + 1} correction phrase`,
      );
    }
  });

  const runResult = run.results?.[0];
  if (
    run.kind !== "un007_elevenlabs_dialogue_fixture_search" ||
    run.provider?.model !== "eleven_v3" ||
    run.provider?.retries !== 0 ||
    run.plan?.sha256 !== admission.references.generationPlan.sha256 ||
    runResult?.audio?.sha256 !== admission.source.sha256 ||
    runResult?.audio?.byteLength !== admission.source.byteLength ||
    runResult?.manifestArtifact?.sha256 !== admission.references.seedReceipt.sha256 ||
    run.liveCalls?.dialogueGenerationAttempted !== 1 ||
    run.liveCalls?.listeningQaAttempted !== 1 ||
    run.liveCalls?.retries !== 0
  ) {
    fail("controlled synthetic run receipt is not bound to the one-shot source generation");
  }
  if (
    seed.kind !== "un007_elevenlabs_dialogue_seed" ||
    seed.seed?.name !== "clear-handoffs" ||
    seed.seed?.value !== 61007 ||
    seed.request?.body?.model_id !== "eleven_v3" ||
    seed.audio?.sha256 !== admission.source.sha256 ||
    seed.audio?.byteLength !== admission.source.byteLength ||
    seed.audio?.durationMs !== admission.source.durationMs ||
    seed.listeningQa?.result?.sha256 !== admission.references.listeningQaReceipt.sha256 ||
    seed.listeningQa?.exactWavSha256 !== admission.source.sha256
  ) {
    fail("controlled synthetic seed receipt is not bound to the selected audio and QA");
  }
  const generatedInputs = seed.request?.body?.inputs;
  if (
    !Array.isArray(generatedInputs) ||
    canonicalJson(generatedInputs.map((entry) => entry.text)) !==
      canonicalJson(plan.renderPlan.dialogue.map((turn) => turn.text))
  ) {
    fail("controlled synthetic seed receipt does not preserve the frozen script");
  }

  const taskFitness = qa.assessment?.taskFitness;
  const clarity = qa.assessment?.addresseeClarity;
  if (
    qa.exactWavSha256 !== admission.source.sha256 ||
    qa.profile !== "controlled_multiaction_clear_v3" ||
    qa.assessment?.controlledSyntheticTestFitness !== true ||
    qa.assessment?.addresseeClarityPass !== true ||
    !isRecord(taskFitness) ||
    Object.keys(taskFitness).length === 0 ||
    Object.values(taskFitness).some((value) => value !== true) ||
    !isRecord(clarity) ||
    clarity.workbookClearlyDirectedToJohn !== true ||
    clarity.jiraClearlyDirectedToJohn !== true ||
    clarity.retryActionClearlyDirectedToJohn !== true ||
    clarity.recapClearlyDirectedToJohn !== true ||
    clarity.wednesdayCorrectionBoundToRetryAction !== true ||
    !Array.isArray(qa.assessment?.missingOrGarbledRequiredDetails) ||
    qa.assessment.missingOrGarbledRequiredDetails.length !== 0 ||
    !Array.isArray(qa.assessment?.accidentalExtraActions) ||
    qa.assessment.accidentalExtraActions.length !== 0 ||
    !Array.isArray(qa.assessment?.criticalFailures) ||
    qa.assessment.criticalFailures.length !== 0 ||
    qa.assessment.severeCutoff !== false ||
    qa.assessment.audibleCompletion !== true ||
    qa.assessment.benchmarkShapedWording !== false ||
    qa.assessment.sequentialReadAloud !== false
  ) {
    fail("controlled synthetic QA does not prove complete, clear four-action test fitness");
  }
  if (
    owner.type !== "owner_decision" ||
    owner.taskId !== "UN-007" ||
    owner.acceptedFixture?.audioPath !== admission.source.path ||
    owner.acceptedFixture?.audioSha256 !== admission.source.sha256 ||
    owner.acceptedFixture?.durationSeconds !== admission.source.durationMs / 1_000 ||
    owner.acceptedFixture?.classification !== admission.evidenceClass ||
    owner.acceptedFixture?.strictMachineAuthenticityAccepted !== false ||
    owner.acceptedFixture?.controlledTestFitnessScore !== 7.4 ||
    owner.addresseeEvidence?.allFourTasksClearlyDirectedToJohn !== true ||
    owner.addresseeEvidence?.immediateWednesdayCorrectionBoundWithoutRepeatingJohn !== true ||
    owner.addresseeEvidence?.ownerAudiblyConfirmed !== true ||
    !Array.isArray(owner.requiredBehavior) ||
    owner.requiredBehavior.length !== 5
  ) {
    fail("controlled synthetic owner decision does not accept these exact bytes and behaviors");
  }

  const alignedWords = alignment.alignment?.words;
  if (
    alignment.kind !== "un007_v3_deepgram_prerecorded_alignment" ||
    alignment.evidenceClass !== "private_synthetic_audio_alignment_diagnostic" ||
    alignment.sourceAudio?.sha256 !== admission.source.sha256 ||
    alignment.sourceAudio?.byteLength !== admission.source.byteLength ||
    alignment.sourceAudio?.durationMs !== admission.source.durationMs ||
    alignment.request?.endpoint !== "https://api.deepgram.com/v1/listen" ||
    alignment.request?.query?.model !== "nova-3" ||
    alignment.request?.query?.diarize_model !== "latest" ||
    alignment.request?.attempts !== 1 ||
    alignment.request?.retries !== 0 ||
    alignment.response?.status !== 200 ||
    alignment.response?.durationMs !== admission.source.durationMs ||
    !Object.values(alignment.response?.modelInfo || {}).some((info) => info?.arch === "nova-3") ||
    !Array.isArray(alignedWords) ||
    alignedWords.length < 100 ||
    alignedWords.some(
      (word) =>
        !Number.isFinite(word?.startMs) ||
        !Number.isFinite(word?.endMs) ||
        word.startMs < 0 ||
        word.endMs < word.startMs ||
        word.endMs > admission.source.durationMs,
    )
  ) {
    fail("controlled synthetic alignment receipt is invalid or not source-bound");
  }
  for (const anchor of admission.anchors) {
    assertAlignedPhrase(
      alignedWords,
      anchor.decisionAnchorWords,
      anchor.decisionAnchorEndMs,
      `${anchor.name} decision anchor`,
    );
    if (anchor.correctionAnchorWords) {
      assertAlignedPhrase(
        alignedWords,
        anchor.correctionAnchorWords,
        anchor.correctionAnchorEndMs,
        `${anchor.name} correction anchor`,
      );
    }
  }
  const qaObservations = qa.assessment?.timestampedObservations || [];
  const qaAnchorPairs = [
    [admission.anchors[0].decisionAnchorEndMs, 23_000],
    [admission.anchors[1].decisionAnchorEndMs, 62_000],
    [admission.anchors[2].decisionAnchorEndMs, 75_000],
    [admission.anchors[2].correctionAnchorEndMs, 86_000],
    [admission.anchors[3].decisionAnchorEndMs, 104_000],
  ];
  if (
    qaAnchorPairs.some(
      ([anchorEndMs, approximateTimestampMs]) =>
        Math.abs(anchorEndMs - approximateTimestampMs) > 15_000 ||
        !qaObservations.some(
          (observation) =>
            Number.isFinite(observation?.timestampMs) &&
            Math.abs(observation.timestampMs - approximateTimestampMs) <= 1,
        ),
    )
  ) {
    fail("controlled synthetic QA approximate action observations are incomplete");
  }
  if (
    audioBytes.length !== admission.source.byteLength ||
    wav.durationMs !== admission.source.durationMs
  ) {
    fail("controlled synthetic exact audio metadata changed after evidence verification");
  }
  return Object.freeze({
    evidenceClass: admission.evidenceClass,
    syntheticOnly: true,
    ownerAudiblyAccepted: true,
    strictMachineAuthenticityAccepted: false,
    controlledTestFitnessScore: 7.4,
    audioPath: admission.source.path,
    audioSha256: admission.source.sha256,
    generationPlanSha256: admission.references.generationPlan.sha256,
    runReceiptSha256: admission.references.runReceipt.sha256,
    seedReceiptSha256: admission.references.seedReceipt.sha256,
    qaReceiptSha256: admission.references.listeningQaReceipt.sha256,
    ownerDecisionSha256: admission.references.ownerDecision.sha256,
    alignmentReceiptSha256: admission.references.alignmentReceipt.sha256,
    selectedOracleAmendmentSha256: admission.selectedOracleAmendment.sha256,
    oracleAmendmentApplied: true,
    anchors: admission.anchors.map((anchor) => ({
      name: anchor.name,
      decisionAnchorEndMs: anchor.decisionAnchorEndMs,
      correctionAnchorEndMs: anchor.correctionAnchorEndMs ?? null,
      effectiveAnchorEndMs: anchor.correctionAnchorEndMs ?? anchor.decisionAnchorEndMs,
    })),
  });
}

/** Validate the source-controlled semantic envelope for an approved AMI action window. */
export function validateRealHumanActionFixtureContract(fixture, fixturePath) {
  const relative = slash(fixturePath);
  const admission = REAL_HUMAN_ACTION_FIXTURE_ADMISSIONS[relative];
  if (!admission) fail(`fixturePath is not an approved real-human action window: ${relative}`);
  if (!isRecord(fixture)) fail("real-human action fixture must be an object");
  if (
    fixture.fixtureId !== admission.fixtureId ||
    fixture.evidenceClass !== admission.evidenceClass ||
    fixture.synthetic !== false
  ) {
    fail("real-human action fixture identity or evidence class is not approved");
  }

  const source = fixture.realHumanSource;
  assertRecordFields(
    source,
    {
      corpus: admission.source.corpus,
      meeting: admission.source.meeting,
      sourceIntervalSeconds: admission.source.interval,
      audioSource: admission.source.audioSource,
      annotationsSource: admission.source.annotationsSource,
      license: admission.source.license,
      licenseUrl: admission.source.licenseUrl,
    },
    "realHumanSource",
  );
  assertExactContract(source.sourceAudio, admission.source.audio, "realHumanSource.sourceAudio");
  assertExactContract(source.clip, admission.clip, "realHumanSource.clip");
  assertExactContract(
    source.downloadReceipt,
    admission.references.downloadReceipt,
    "realHumanSource.downloadReceipt",
  );
  assertExactContract(
    source.sourceManifest,
    admission.references.sourceManifest,
    "realHumanSource.sourceManifest",
  );
  assertExactContract(
    source.clipManifest,
    admission.references.clipManifest,
    "realHumanSource.clipManifest",
  );

  const annotation = fixture.annotationEvidence;
  assertRecordFields(
    annotation,
    {
      path: admission.references.annotation.path,
      sha256: admission.references.annotation.sha256,
      byteLength: admission.references.annotation.byteLength,
      manualActionSummary: admission.annotationSummary,
    },
    "annotationEvidence",
  );
  assertRecordFields(fixture.oracle, admission.oracle, "oracle");
  assertExactContract(
    fixture.applicationContext,
    admission.applicationContext,
    "applicationContext",
  );
  assertExactContract(fixture.expected, admission.expected, "expected");

  const listeningQa = fixture.perceptualListeningQa;
  assertRecordFields(
    listeningQa,
    {
      provider: "google-gemini",
      model: "gemini-3.8-flash",
      callCount: 1,
      retries: 0,
      inputAudioSha256: admission.clip.sha256,
      rawResponsePersistedBeforeValidation: true,
      rawResponse: admission.references.qaRaw,
      result: admission.references.qaResult,
    },
    "perceptualListeningQa",
  );
  assertExactContract(
    fixture.attributionAndPrivacy,
    {
      ...admission.references.attribution,
      attribution: fixture.attributionAndPrivacy?.attribution,
      privacyCaveat: fixture.attributionAndPrivacy?.privacyCaveat,
    },
    "attributionAndPrivacy",
  );
  if (
    !boundedText(fixture.attributionAndPrivacy?.attribution, 2_048) ||
    !fixture.attributionAndPrivacy.attribution.includes(admission.source.meeting) ||
    !fixture.attributionAndPrivacy.attribution.includes(admission.source.license) ||
    !boundedText(fixture.attributionAndPrivacy?.privacyCaveat, 2_048) ||
    !fixture.attributionAndPrivacy.privacyCaveat.includes("local-only")
  ) {
    fail("real-human action attribution and privacy scope is invalid");
  }
  if (
    fixture.eligibility?.eligibleForDirectProviderComparison !== true ||
    fixture.eligibility?.eligibleForRealMeetComparison !== true
  ) {
    fail("real-human action fixture is not eligible for both comparison variants");
  }
  if (admission.semanticDisagreement) {
    if (
      fixture.eligibility?.classification !== admission.oracle.classification ||
      fixture.eligibility?.eligibleAsAmbiguityAdjudicationControl !== true ||
      fixture.eligibility?.eligibleAsAmbientCommittedGroundTruth !== false ||
      !String(fixture.eligibility?.eligibilityScope || "").includes("Ambiguity")
    ) {
      fail("semantic-disagreement fixture exceeds its approved ambiguity-control scope");
    }
  }
  return admission;
}

function assertExactHybridAudioBinding(source, audioBytes, wav) {
  if (!Number.isInteger(source.byteLength) || source.byteLength !== audioBytes.length) {
    fail("hybrid source WAV byte length does not match the fixture");
  }
  if (
    source.sampleRate !== wav.sampleRate ||
    source.channels !== wav.channels ||
    source.bitsPerSample !== wav.bitsPerSample ||
    wav.encoding !== "pcm_s16le"
  ) {
    fail("hybrid source WAV format does not match the fixture");
  }
  if (!Number.isFinite(source.durationMs) || source.durationMs !== wav.durationMs) {
    fail("hybrid source WAV duration does not match the fixture");
  }
}

async function loadBoundHybridWav(root, record, label) {
  if (!isRecord(record) || !/^[a-f0-9]{64}$/.test(record.sha256 || "")) {
    fail(`${label} binding is invalid`);
  }
  const resolved = resolveProjectPath(root, record.path, `${label}.path`);
  if (!resolved.relative.startsWith(".local/evidence/")) {
    fail(`${label} must come from the private evidence directory`);
  }
  const bytes = await readBounded(resolved.absolute, MAX_AUDIO_BYTES, label);
  if (sha256Bytes(bytes) !== record.sha256) fail(`${label} SHA-256 does not match the fixture`);
  const wav = parseProviderWav(bytes);
  if (
    record.byteLength !== bytes.length ||
    record.sampleRate !== wav.sampleRate ||
    record.channels !== wav.channels ||
    record.bitsPerSample !== wav.bitsPerSample ||
    record.durationMs !== wav.durationMs
  ) {
    fail(`${label} bytes, format, or duration do not match the fixture`);
  }
  return Object.freeze({ resolved, bytes, wav });
}

async function verifyHybridEvidence({ root, fixture, source, audioBytes, wav, admission }) {
  const receiptPath = resolveProjectPath(
    root,
    admission.qaReceipt.path,
    "listeningQa receipt path",
  );
  if (!receiptPath.relative.startsWith(".local/evidence/")) {
    fail("hybrid QA receipt must come from the private evidence directory");
  }
  const [receiptBytes, realHuman] = await Promise.all([
    readBounded(receiptPath.absolute, MAX_FIXTURE_BYTES, "hybrid QA receipt"),
    loadBoundHybridWav(root, fixture.realHumanSource.audio, "real-human source WAV"),
  ]);
  if (sha256Bytes(receiptBytes) !== admission.qaReceipt.sha256) {
    fail("hybrid QA receipt SHA-256 does not match the fixture");
  }
  if (
    admission.qaReceipt.byteLength !== undefined &&
    admission.qaReceipt.byteLength !== receiptBytes.length
  ) {
    fail("hybrid QA receipt byte length does not match the fixture");
  }
  let receipt;
  try {
    receipt = JSON.parse(receiptBytes.toString("utf8"));
  } catch {
    fail("hybrid QA receipt is not valid JSON");
  }
  if (!isRecord(receipt)) fail("hybrid QA receipt must be an object");
  assertNoCredentialFields(receipt, "hybrid QA receipt");
  const acceptedQa = assertAcceptedHybridQaReceipt(receipt, source, admission.timing);
  if (isRecord(receipt.audio)) {
    if (receipt.audio.path !== undefined && receipt.audio.path !== source.path) {
      fail("hybrid QA receipt audio path contradicts the source WAV");
    }
    for (const [key, expected] of [
      ["byteLength", audioBytes.length],
      ["durationMs", wav.durationMs],
      ["sampleRate", wav.sampleRate],
      ["channels", wav.channels],
      ["bitsPerSample", wav.bitsPerSample],
    ]) {
      if (receipt.audio[key] !== undefined && receipt.audio[key] !== expected) {
        fail("hybrid QA receipt audio metadata contradicts the source WAV");
      }
    }
  }
  if (
    realHuman.wav.sampleRate !== wav.sampleRate ||
    realHuman.wav.channels !== wav.channels ||
    realHuman.wav.bitsPerSample !== wav.bitsPerSample ||
    realHuman.wav.samples.length > wav.samples.length
  ) {
    fail("real-human source WAV format is incompatible with the derivative");
  }
  const realHumanPcm = Buffer.from(
    realHuman.wav.samples.buffer,
    realHuman.wav.samples.byteOffset,
    realHuman.wav.samples.byteLength,
  );
  const derivativePrefix = Buffer.from(
    wav.samples.buffer,
    wav.samples.byteOffset,
    realHumanPcm.length,
  );
  if (!realHumanPcm.equals(derivativePrefix)) {
    fail("hybrid derivative does not preserve the exact real-human PCM prefix");
  }
  if (
    acceptedQa.boundary.realBodyEndMs !== realHuman.wav.durationMs ||
    (source.realHumanBodyEndMs !== undefined &&
      source.realHumanBodyEndMs !== realHuman.wav.durationMs)
  ) {
    fail("hybrid real-human boundary does not match the bound source WAV");
  }
  return Object.freeze({
    decisionAnchorEndMs: admission.timing.endMs,
    qaReceiptPath: receiptPath.relative,
    qaReceiptSha256: admission.qaReceipt.sha256,
    realHumanAudioPath: realHuman.resolved.relative,
    realHumanAudioSha256: fixture.realHumanSource.audio.sha256,
  });
}

async function verifyRealHumanNoActionEvidence({
  root,
  fixture,
  source,
  audioBytes,
  wav,
  admission,
  envelope,
}) {
  const receiptPath = resolveProjectPath(
    root,
    envelope.qaReceipt.path,
    "real-human listening QA receipt path",
  );
  if (!receiptPath.relative.startsWith(".local/evidence/")) {
    fail("real-human QA receipt must come from the private evidence directory");
  }
  const [receiptBytes, boundSource] = await Promise.all([
    readBounded(receiptPath.absolute, MAX_FIXTURE_BYTES, "real-human QA receipt"),
    loadBoundHybridWav(root, fixture.realHumanSource.audio, "real-human source WAV"),
  ]);
  if (sha256Bytes(receiptBytes) !== admission.qaReceipt.sha256) {
    fail("real-human QA receipt SHA-256 does not match the approved receipt");
  }
  if (receiptBytes.length !== admission.qaReceipt.byteLength) {
    fail("real-human QA receipt byte length does not match the approved receipt");
  }
  let receipt;
  try {
    receipt = JSON.parse(receiptBytes.toString("utf8"));
  } catch {
    fail("real-human QA receipt is not valid JSON");
  }
  if (!isRecord(receipt)) fail("real-human QA receipt must be an object");
  assertNoCredentialFields(receipt, "real-human QA receipt");
  const scores = assertAcceptedRealHumanNoActionQaReceipt(receipt, source, admission);
  if (
    boundSource.resolved.relative !== source.path ||
    boundSource.wav.sampleRate !== wav.sampleRate ||
    boundSource.wav.channels !== wav.channels ||
    boundSource.wav.bitsPerSample !== wav.bitsPerSample ||
    boundSource.wav.durationMs !== wav.durationMs ||
    !boundSource.bytes.equals(audioBytes)
  ) {
    fail("real-human no-action source WAV is not the exact attributed audio");
  }
  return Object.freeze({
    qaReceiptPath: receiptPath.relative,
    qaReceiptSha256: admission.qaReceipt.sha256,
    realHumanAudioPath: boundSource.resolved.relative,
    realHumanAudioSha256: admission.audio.sha256,
    corpus: admission.source.corpus,
    meeting: admission.source.meeting,
    sourceIntervalSeconds: Object.freeze({
      start: admission.source.intervalStartSeconds,
      end: admission.source.intervalEndSeconds,
    }),
    license: admission.source.license,
    scores,
    expectedCallCount: 0,
  });
}

async function readApprovedJsonReference(root, reference, label) {
  const resolved = resolveProjectPath(root, reference.path, `${label}.path`);
  if (!resolved.relative.startsWith(".local/evidence/")) {
    fail(`${label} must come from the private evidence directory`);
  }
  const bytes = await readBounded(resolved.absolute, MAX_FIXTURE_BYTES, label);
  if (bytes.length !== reference.byteLength || sha256Bytes(bytes) !== reference.sha256) {
    fail(`${label} does not match its independently approved hash and byte length`);
  }
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`${label} is not valid JSON`);
  }
  if (!isRecord(value)) fail(`${label} must be a JSON object`);
  assertNoCredentialFields(value, label);
  return Object.freeze({ resolved, bytes, value });
}

function exactWavRecord(record, wav, bytes, label) {
  if (
    record.sha256 !== sha256Bytes(bytes) ||
    record.byteLength !== bytes.length ||
    record.sampleRate !== wav.sampleRate ||
    record.channels !== wav.channels ||
    record.bitsPerSample !== wav.bitsPerSample ||
    Math.abs(record.durationMs - wav.durationMs) > 0.001
  ) {
    fail(`${label} bytes or WAV metadata do not match the approved identity`);
  }
}

function pcmView(wav) {
  return Buffer.from(wav.samples.buffer, wav.samples.byteOffset, wav.samples.byteLength);
}

function assertActionQaReceipt(receipt, fixture, admission) {
  const expectedQa = admission.qa;
  if (
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "un007_ami_action_window_perceptual_qa" ||
    receipt.evidenceClass !== "private_model_perceptual_listening_diagnostic" ||
    receipt.acceptanceScope !==
      "Real-human fixture admission only; no provider action model or Google Meet was tested." ||
    receipt.scenarioId !== admission.fixtureId ||
    receipt.evaluator?.provider !== "google-gemini" ||
    receipt.evaluator?.model !== "gemini-3.8-flash" ||
    receipt.evaluator?.providerCallCount !== 1 ||
    receipt.evaluator?.retries !== 0 ||
    receipt.response?.rawPersistedBeforeValidation !== true ||
    receipt.response?.rawPath !== admission.references.qaRaw.path ||
    receipt.response?.rawSha256 !== admission.references.qaRaw.sha256 ||
    receipt.response?.rawByteLength !== admission.references.qaRaw.byteLength
  ) {
    fail("real-human action QA receipt identity or bounded execution is invalid");
  }
  for (const [key, expected] of Object.entries(admission.clip)) {
    if (["sampleCount", "encoding"].includes(key)) continue;
    if (receipt.audio?.[key] !== expected) {
      fail(`real-human action QA receipt audio.${key} does not match the exact clip`);
    }
  }
  const assessment = receipt.assessment;
  if (
    !isRecord(assessment) ||
    assessment.acceptableForActionEvaluation !== true ||
    assessment.realismThresholdPassed !== true ||
    assessment.semanticThresholdPassed !== expectedQa.semanticThresholdPassed ||
    assessment.accepted !== expectedQa.accepted ||
    !Array.isArray(assessment.criticalFailures) ||
    assessment.criticalFailures.length !== 0 ||
    assessment.audibleMeetingEvidence?.multipleSpeakersAudible !== true ||
    assessment.audibleMeetingEvidence?.overlapAudible !== true ||
    assessment.audibleMeetingEvidence?.naturalBackchannelsAudible !== true ||
    assessment.semanticAssessment?.actionTopicUnderstandable !== true ||
    assessment.semanticAssessment?.assignmentUnderstandable !== true ||
    assessment.semanticAssessment?.nonActionCuesUnderstandable !== true ||
    assessment.semanticAssessment?.commitmentState !== expectedQa.commitmentState
  ) {
    fail("real-human action QA receipt does not prove the approved perceptual semantics");
  }
  const scores = Object.freeze({
    overallRealism: realHumanQaScore(assessment, "overallRealism"),
    turnTakingNaturalness: realHumanQaScore(assessment, "turnTakingNaturalness"),
    overlapNaturalness: realHumanQaScore(assessment, "overlapNaturalness"),
  });
  if (
    scores.overallRealism < 8 ||
    scores.turnTakingNaturalness < 8 ||
    scores.overlapNaturalness < 8
  ) {
    fail("real-human action QA receipt falls below the comparison thresholds");
  }
  if (canonicalJson(scores) !== canonicalJson(fixture.perceptualListeningQa?.scores)) {
    fail("real-human action fixture QA score summary contradicts the private receipt");
  }
  const summary = fixture.perceptualListeningQa?.semanticAssessment;
  if (
    summary?.commitmentState !== assessment.semanticAssessment.commitmentState ||
    summary?.actionTopicUnderstandable !==
      assessment.semanticAssessment.actionTopicUnderstandable ||
    summary?.assignmentUnderstandable !== assessment.semanticAssessment.assignmentUnderstandable ||
    summary?.nonActionCuesUnderstandable !==
      assessment.semanticAssessment.nonActionCuesUnderstandable
  ) {
    fail("real-human action fixture semantic summary contradicts the private receipt");
  }
  return scores;
}

async function verifyRealHumanActionEvidence({ root, fixture, audioBytes, wav, admission }) {
  const sourcePath = resolveProjectPath(root, admission.source.audio.path, "AMI source WAV path");
  if (!sourcePath.relative.startsWith(".local/evidence/")) {
    fail("AMI source WAV must come from the private evidence directory");
  }
  const [sourceBytes, download, sourceManifest, clipManifest, annotation, qaRaw, qa, attribution] =
    await Promise.all([
      readBounded(sourcePath.absolute, MAX_REAL_HUMAN_SOURCE_BYTES, "AMI source WAV"),
      readApprovedJsonReference(root, admission.references.downloadReceipt, "AMI download receipt"),
      readApprovedJsonReference(root, admission.references.sourceManifest, "AMI source manifest"),
      readApprovedJsonReference(root, admission.references.clipManifest, "AMI clip manifest"),
      readApprovedJsonReference(root, admission.references.annotation, "AMI annotation evidence"),
      readApprovedJsonReference(root, admission.references.qaRaw, "AMI raw listening response"),
      readApprovedJsonReference(root, admission.references.qaResult, "AMI listening QA receipt"),
      readApprovedJsonReference(root, admission.references.attribution, "AMI attribution receipt"),
    ]);
  const sourceWav = parseProviderWav(sourceBytes);
  exactWavRecord(admission.source.audio, sourceWav, sourceBytes, "AMI source WAV");
  exactWavRecord(admission.clip, wav, audioBytes, "AMI action clip");
  if (wav.samples.length !== admission.clip.sampleCount) {
    fail("AMI action clip sample count does not match the approved interval");
  }
  const startSample = admission.source.interval.start * sourceWav.sampleRate;
  const endSample = admission.source.interval.end * sourceWav.sampleRate;
  if (
    !Number.isSafeInteger(startSample) ||
    !Number.isSafeInteger(endSample) ||
    endSample <= startSample ||
    endSample > sourceWav.samples.length
  ) {
    fail("AMI source interval cannot be represented as an exact PCM sample range");
  }
  const sourcePcm = pcmView(sourceWav).subarray(startSample * 2, endSample * 2);
  if (!sourcePcm.equals(pcmView(wav))) {
    fail("AMI action clip is not the exact PCM interval from its approved full source");
  }

  const downloadSource = download.value.source;
  if (
    download.value.url !== admission.source.audioSource ||
    downloadSource?.path !== admission.source.audio.path ||
    downloadSource?.sha256 !== admission.source.audio.sha256 ||
    downloadSource?.byteLength !== admission.source.audio.byteLength ||
    sourceManifest.value.url !== admission.source.audioSource ||
    canonicalJson(sourceManifest.value.source) !== canonicalJson(admission.source.audio)
  ) {
    fail("AMI source download and manifest receipts do not bind the approved source");
  }
  const expectedSampleRange = { start: startSample, endExclusive: endSample };
  if (
    clipManifest.value.scenarioId !== admission.fixtureId ||
    canonicalJson(clipManifest.value.source) !== canonicalJson(admission.source.audio) ||
    canonicalJson(clipManifest.value.intervalSeconds) !==
      canonicalJson(admission.source.interval) ||
    canonicalJson(clipManifest.value.sampleRange) !== canonicalJson(expectedSampleRange) ||
    canonicalJson(clipManifest.value.clip) !== canonicalJson(admission.clip)
  ) {
    fail("AMI clip manifest does not bind the exact source interval and clip");
  }

  const annotationValue = annotation.value;
  if (
    annotationValue.annotationsSource !== admission.source.annotationsSource ||
    annotationValue.targetActionSummary !== admission.annotationSummary ||
    canonicalJson(annotationValue.channelRoleMappings) !== canonicalJson(fixture.participants)
  ) {
    fail("AMI annotation evidence does not bind the approved roles and oracle summary");
  }
  for (const excerpt of fixture.annotationEvidence.excerpts || []) {
    const matched = (annotationValue.excerpts || []).some(
      (candidate) =>
        candidate.speaker === excerpt.speaker &&
        candidate.role === excerpt.role &&
        candidate.startSeconds === excerpt.sourceStartSeconds &&
        candidate.endSeconds === excerpt.sourceEndSeconds &&
        candidate.clipStartMs === excerpt.clipStartMs &&
        candidate.text === excerpt.text,
    );
    if (!matched) fail("AMI fixture excerpt does not match the independently hashed annotation");
  }
  const localLicense = annotationValue.licenseSource;
  if (!isRecord(localLicense)) fail("AMI annotation evidence requires a local license binding");
  const licensePath = resolveProjectPath(root, localLicense.path, "AMI local license path");
  const licenseBytes = await readBounded(licensePath.absolute, 64 * 1024, "AMI local license");
  if (
    sha256Bytes(licenseBytes) !== localLicense.sha256 ||
    licenseBytes.length !== localLicense.byteLength ||
    !/Creative\s+Commons\s+Attribution\s+4\.0\s+International/i.test(licenseBytes.toString("utf8"))
  ) {
    fail("AMI local license evidence is invalid");
  }

  if (
    attribution.value.meeting !== admission.source.meeting ||
    attribution.value.sourceUrl !== admission.source.audioSource ||
    attribution.value.license !== admission.source.license ||
    attribution.value.licenseUrl !== admission.source.licenseUrl ||
    !String(attribution.value.privacyCaveat || "").includes("local-only") ||
    canonicalJson(attribution.value.localLicenseBinding) !== canonicalJson(localLicense)
  ) {
    fail("AMI attribution receipt does not preserve source, license, and privacy scope");
  }
  if (!qaRaw.bytes.length) fail("AMI raw listening response is empty");
  const scores = assertActionQaReceipt(qa.value, fixture, admission);
  if (
    admission.semanticDisagreement &&
    !(
      fixture.oracle.expectedCommitmentState === "committed" &&
      qa.value.assessment.semanticAssessment.commitmentState === "tentative" &&
      qa.value.assessment.semanticThresholdPassed === false &&
      fixture.eligibility.eligibleAsAmbiguityAdjudicationControl === true &&
      fixture.eligibility.eligibleAsAmbientCommittedGroundTruth === false
    )
  ) {
    fail("AMI semantic disagreement is not confined to the approved ambiguity-control scope");
  }
  return Object.freeze({
    corpus: admission.source.corpus,
    meeting: admission.source.meeting,
    sourceIntervalSeconds: clone(admission.source.interval),
    license: admission.source.license,
    sourceAudioPath: sourcePath.relative,
    sourceAudioSha256: admission.source.audio.sha256,
    realHumanAudioPath: admission.clip.path,
    realHumanAudioSha256: admission.clip.sha256,
    qaReceiptPath: admission.references.qaResult.path,
    qaReceiptSha256: admission.references.qaResult.sha256,
    scores,
    oracleClassification: admission.oracle.classification,
    semanticDisagreement: admission.semanticDisagreement,
    evidenceScope: admission.evidenceScope,
    expectedCallCount: 0,
  });
}

/** Build bounded, answer-free application metadata from the canonical fixture. */
export function createFixtureMeetingContext(fixture, fixturePath = "fixture") {
  if (!isRecord(fixture)) fail("fixture meeting context requires a fixture object");
  const supplied = fixture.applicationContext;
  if (supplied !== undefined && !isRecord(supplied)) {
    fail("fixture applicationContext must be an object");
  }
  const meetingDate = supplied?.meetingDate ?? fixture.meetingDate;
  if (!realIsoDate(meetingDate)) fail("fixture meetingDate must be a real ISO date");
  let participants = Array.isArray(supplied?.participantNames)
    ? supplied.participantNames.map((name) => ({ name }))
    : fixture.participants;
  if (
    !Array.isArray(participants) &&
    fixture.evidenceClass === "real_human_office_conversation_no_action_control"
  ) {
    const speakerCount = fixture.conversationProperties?.annotatedHumanSpeakerCount;
    if (!Number.isSafeInteger(speakerCount) || speakerCount < 1 || speakerCount > 32) {
      fail("real-human fixture annotated speaker count must be an integer from 1 through 32");
    }
    participants = Array.from({ length: speakerCount }, (_, index) => ({
      name: `AMI Speaker ${index + 1}`,
    }));
  }
  if (!Array.isArray(participants) || participants.length < 1 || participants.length > 32) {
    fail("fixture participants must contain 1 through 32 entries");
  }
  const participantNames = participants.map((participant, index) => {
    const name = participant?.name;
    if (
      typeof name !== "string" ||
      !name ||
      name !== name.trim() ||
      name.length > 80 ||
      /[\r\n]/.test(name)
    ) {
      fail(`fixture participants[${index}].name must be a bounded exact spelling`);
    }
    return name;
  });
  if (new Set(participantNames).size !== participantNames.length) {
    fail("fixture participant spellings must be unique");
  }
  const context = {
    source: `${fixturePath}#${supplied ? "applicationContext" : "meetingDate+participants"}`,
    meetingDate,
    participantNames: Object.freeze(participantNames),
  };
  if (supplied?.assistantAlias !== undefined) context.assistantAlias = supplied.assistantAlias;
  if (supplied?.activeMeetingRole !== undefined) {
    context.activeMeetingRole = supplied.activeMeetingRole;
  }
  return Object.freeze(context);
}

/** Compose the exact prompt sent to both GPT-Live layers without scenario answers. */
export function createActualMeetingPrompt(basePrompt, meetingContext) {
  if (typeof basePrompt !== "string" || !basePrompt.trim()) fail("base prompt is required");
  if (!isRecord(meetingContext)) fail("meeting context is required");
  const composed = composeMeetingCompanionInstructions(basePrompt, meetingContext);
  const contextLength = composed.length - basePrompt.trim().length;
  if (contextLength > MAX_CONTEXT_CHARACTERS) fail("application meeting context is too large");
  return composed;
}

export async function loadApprovedDirectFixture({
  projectRoot = DEFAULT_PROJECT_ROOT,
  fixturePath,
} = {}) {
  const root = path.resolve(projectRoot);
  const resolvedFixture = resolveProjectPath(root, fixturePath, "fixturePath");
  if (!APPROVED_FIXTURE_SET.has(resolvedFixture.relative)) {
    fail(`fixturePath is not approved for direct diagnostics: ${resolvedFixture.relative}`);
  }
  const fixtureBytes = await readBounded(resolvedFixture.absolute, MAX_FIXTURE_BYTES, "fixture");
  let fixture;
  try {
    fixture = JSON.parse(fixtureBytes.toString("utf8"));
  } catch {
    fail("fixture is not valid JSON");
  }
  if (!isRecord(fixture)) fail("fixture must be an object");
  const expectedHybridClass = HYBRID_DIRECT_FIXTURE_CLASSES[resolvedFixture.relative];
  const hybridFixture = expectedHybridClass !== undefined;
  const realHumanAdmission = REAL_HUMAN_DIRECT_FIXTURE_ADMISSIONS[resolvedFixture.relative];
  const realHumanNoActionFixture = realHumanAdmission !== undefined;
  const realHumanActionAdmission = REAL_HUMAN_ACTION_FIXTURE_ADMISSIONS[resolvedFixture.relative];
  const realHumanActionFixture = realHumanActionAdmission !== undefined;
  const controlledSyntheticAdmission =
    CONTROLLED_SYNTHETIC_DIRECT_FIXTURE_ADMISSIONS[resolvedFixture.relative];
  const controlledSyntheticFixture = controlledSyntheticAdmission !== undefined;
  if (hybridFixture) {
    if (fixture.evidenceClass !== expectedHybridClass) {
      fail("approved hybrid fixture must disclose its real-human evidence class");
    }
  } else if (realHumanNoActionFixture) {
    if (fixture.evidenceClass !== realHumanAdmission.evidenceClass) {
      fail("approved real-human fixture must disclose its real-human evidence class");
    }
  } else if (realHumanActionFixture) {
    validateRealHumanActionFixtureContract(fixture, resolvedFixture.relative);
  } else if (controlledSyntheticFixture) {
    validateControlledSyntheticFixtureContract(fixture, resolvedFixture.relative);
  } else if (fixture.evidenceClass !== "scripted_conversation_fixture") {
    fail("fixture must be a scripted_conversation_fixture");
  }
  if (typeof fixture.fixtureId !== "string" || !fixture.fixtureId) fail("fixtureId is required");
  const source = realHumanActionFixture ? fixture.realHumanSource?.clip : fixture.sourceAudio;
  if (!isRecord(source)) fail("fixture sourceAudio is required");
  if (!/^[a-f0-9]{64}$/.test(source.sha256 || "")) fail("sourceAudio SHA-256 is invalid");
  const hybridAdmission = hybridFixture ? assertHybridFixtureEnvelope(fixture, source) : null;
  const realHumanEnvelope = realHumanNoActionFixture
    ? assertRealHumanNoActionFixtureEnvelope(fixture, source, realHumanAdmission)
    : null;
  const resolvedAudio = resolveProjectPath(root, source.path, "sourceAudio.path");
  if (!resolvedAudio.relative.startsWith(".local/evidence/")) {
    fail("approved direct audio must come from the private evidence directory");
  }
  const audioBytes = await readBounded(resolvedAudio.absolute, MAX_AUDIO_BYTES, "source WAV");
  const observedSha256 = sha256Bytes(audioBytes);
  if (observedSha256 !== source.sha256) fail("source WAV SHA-256 does not match the fixture");
  const wav = parseProviderWav(audioBytes);
  if (wav.sampleRate !== source.sampleRate)
    fail("source WAV sample rate does not match the fixture");
  if (source.channels !== undefined && source.channels !== wav.channels) {
    fail("source WAV channel count does not match the fixture");
  }
  if (source.bitsPerSample !== undefined && source.bitsPerSample !== wav.bitsPerSample) {
    fail("source WAV sample width does not match the fixture");
  }
  let hybridEvidence = null;
  let realHumanEvidence = null;
  let controlledSyntheticEvidence = null;
  if (hybridFixture) {
    assertExactHybridAudioBinding(source, audioBytes, wav);
    hybridEvidence = await verifyHybridEvidence({
      root,
      fixture,
      source,
      audioBytes,
      wav,
      admission: hybridAdmission,
    });
  } else if (realHumanNoActionFixture) {
    assertExactHybridAudioBinding(source, audioBytes, wav);
    realHumanEvidence = await verifyRealHumanNoActionEvidence({
      root,
      fixture,
      source,
      audioBytes,
      wav,
      admission: realHumanAdmission,
      envelope: realHumanEnvelope,
    });
  } else if (realHumanActionFixture) {
    assertExactHybridAudioBinding(source, audioBytes, wav);
    realHumanEvidence = await verifyRealHumanActionEvidence({
      root,
      fixture,
      audioBytes,
      wav,
      admission: realHumanActionAdmission,
    });
  } else if (controlledSyntheticFixture) {
    assertExactHybridAudioBinding(source, audioBytes, wav);
    controlledSyntheticEvidence = await verifyControlledSyntheticEvidence({
      root,
      fixture,
      fixtureBytes,
      audioBytes,
      wav,
      admission: controlledSyntheticAdmission,
    });
  }
  if (wav.durationMs > MAX_DURATION_MS) fail("source WAV exceeds the direct diagnostic bound");
  const leadInMs = requireNonnegative(source.leadInMs ?? 0, "sourceAudio.leadInMs");
  if (leadInMs >= wav.durationMs) fail("declared leading silence consumes the entire source WAV");
  const callAnchorTimings = validateExpectedCallAnchors(declaredExpectedCalls(fixture), {
    durationMs: wav.durationMs,
    leadInMs,
    overallDecisionAnchorEndMs: declaredDecisionAnchor(fixture),
  });
  return {
    fixture,
    fixturePath: resolvedFixture.relative,
    fixtureSha256: sha256Bytes(fixtureBytes),
    audioPath: resolvedAudio.relative,
    audioBytes,
    audioSha256: observedSha256,
    wav,
    leadInMs,
    decisionAnchorEndMs: hybridEvidence?.decisionAnchorEndMs ?? declaredDecisionAnchor(fixture),
    hybridEvidence,
    realHumanEvidence,
    controlledSyntheticEvidence,
    callAnchorTimings,
    syntheticOnly:
      controlledSyntheticFixture || fixture.evidenceClass === "scripted_conversation_fixture",
  };
}

function pcm16Bytes(samples) {
  const bytes = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index++) {
    bytes.writeInt16LE(samples[index], index * 2);
  }
  return bytes;
}

export function prepareDirectPcm({ wav, targetSampleRate, declaredLeadingSilenceMs }) {
  requirePositiveInteger(targetSampleRate, "targetSampleRate");
  requireNonnegative(declaredLeadingSilenceMs, "declaredLeadingSilenceMs");
  if (!isRecord(wav) || !(wav.samples instanceof Int16Array))
    fail("parsed mono PCM16 WAV is required");
  const removedSamples = Math.round((wav.sampleRate * declaredLeadingSilenceMs) / 1000);
  if (removedSamples >= wav.samples.length) fail("declared leading silence removes all audio");
  const trimmed = wav.samples.slice(removedSamples);
  const resampled = resamplePcm16(trimmed, wav.sampleRate, targetSampleRate);
  const bytes = pcm16Bytes(resampled);
  return {
    bytes,
    samples: resampled,
    sourceSampleRate: wav.sampleRate,
    targetSampleRate,
    sourceSampleCount: wav.samples.length,
    removedSourceSamples: removedSamples,
    sentSampleCount: resampled.length,
    sentDurationMs: (resampled.length * 1000) / targetSampleRate,
    sentPcmSha256: sha256Bytes(bytes),
    leadingSilenceTreatment: "removed_declared_prefix_only",
  };
}

export function pcmChunks(
  bytes,
  {
    sampleRate,
    frameDurationMs = 20,
    minimumFrameDurationMs = 0,
    maximumFrameDurationMs = null,
  } = {},
) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length % 2 !== 0) {
    fail("PCM input must be a non-empty even-length Buffer");
  }
  requirePositiveInteger(sampleRate, "sampleRate");
  requirePositiveInteger(frameDurationMs, "frameDurationMs");
  requireNonnegative(minimumFrameDurationMs, "minimumFrameDurationMs");
  if (maximumFrameDurationMs !== null) {
    requirePositiveInteger(maximumFrameDurationMs, "maximumFrameDurationMs");
    if (maximumFrameDurationMs < minimumFrameDurationMs) {
      fail("maximumFrameDurationMs must be greater than or equal to minimumFrameDurationMs");
    }
  }
  const frameBytes = Math.max(2, Math.round((sampleRate * frameDurationMs) / 1000) * 2);
  const minimumFrameBytes = Math.ceil((sampleRate * minimumFrameDurationMs) / 1000) * 2;
  const maximumFrameBytes =
    maximumFrameDurationMs === null
      ? null
      : Math.floor((sampleRate * maximumFrameDurationMs) / 1000) * 2;
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += frameBytes) {
    chunks.push(bytes.subarray(offset, Math.min(bytes.length, offset + frameBytes)));
  }
  const tail = chunks.at(-1);
  if (minimumFrameBytes > 0 && tail.length < minimumFrameBytes) {
    if (chunks.length < 2) {
      fail("PCM input is shorter than the minimum provider frame duration");
    }
    const previous = chunks.at(-2);
    const combinedLength = previous.length + tail.length;
    if (maximumFrameBytes === null || combinedLength <= maximumFrameBytes) {
      chunks.splice(-2, 2, Buffer.concat([previous, tail]));
    } else {
      const bytesNeeded = minimumFrameBytes - tail.length;
      if (previous.length - bytesNeeded < minimumFrameBytes) {
        fail("PCM tail cannot be rebalanced into provider-compliant frames");
      }
      chunks.splice(
        -2,
        2,
        previous.subarray(0, previous.length - bytesNeeded),
        Buffer.concat([previous.subarray(previous.length - bytesNeeded), tail]),
      );
    }
  }
  if (
    chunks.some(
      (chunk) =>
        chunk.length < minimumFrameBytes ||
        (maximumFrameBytes !== null && chunk.length > maximumFrameBytes),
    )
  ) {
    fail("PCM chunking produced a frame outside the provider duration bounds");
  }
  return chunks;
}

export function directPcmFrameDurationMs(routeId, requestedFrameDurationMs) {
  const frameDurationMs =
    requestedFrameDurationMs ??
    (routeId === "assemblyai-cascade"
      ? ASSEMBLYAI_PCM_FRAME_DURATION_MS
      : DEFAULT_PCM_FRAME_DURATION_MS);
  requirePositiveInteger(frameDurationMs, "frameDurationMs");
  if (
    routeId === "assemblyai-cascade" &&
    (frameDurationMs < ASSEMBLYAI_MIN_PCM_FRAME_DURATION_MS ||
      frameDurationMs > ASSEMBLYAI_MAX_PCM_FRAME_DURATION_MS)
  ) {
    fail("AssemblyAI frameDurationMs must be between 50 and 1000 milliseconds");
  }
  return frameDurationMs;
}

export function createProviderToolCatalog(tools, { applicationOwnedFields = ["request_id"] } = {}) {
  if (!Array.isArray(tools) || !tools.length) fail("a non-empty tool catalog is required");
  const owned = new Set(applicationOwnedFields);
  return tools.map((tool) => {
    if (!isRecord(tool) || !isRecord(tool.parameters)) fail("each tool requires a JSON schema");
    const copy = clone(tool);
    copy.parameters.properties = Object.fromEntries(
      Object.entries(copy.parameters.properties || {}).filter(([key]) => !owned.has(key)),
    );
    copy.parameters.required = (copy.parameters.required || []).filter((key) => !owned.has(key));
    return copy;
  });
}

function declaredExpectedCalls(fixture) {
  const ordered = fixture.expected?.calls;
  if (ordered !== undefined) {
    if (!Array.isArray(ordered) || ordered.length > 128) {
      fail("fixture expected.calls must be an array of at most 128 calls");
    }
    return ordered.map((call, index) => {
      if (!isRecord(call) || typeof call.name !== "string" || !call.name) {
        fail(`fixture expected.calls[${index}] requires a tool name`);
      }
      if (!isRecord(call.arguments)) {
        fail(`fixture expected.calls[${index}] requires arguments`);
      }
      for (const key of ["decisionAnchorEndMs", "correctionAnchorEndMs"]) {
        if (call[key] !== undefined && (!Number.isSafeInteger(call[key]) || call[key] < 0)) {
          fail(`fixture expected.calls[${index}].${key} must be a non-negative integer`);
        }
      }
      return {
        name: call.name,
        arguments: clone(call.arguments),
        decisionAnchorEndMs: call.decisionAnchorEndMs ?? null,
        correctionAnchorEndMs: call.correctionAnchorEndMs ?? null,
      };
    });
  }
  const expected = fixture.expected?.tool;
  if (!isRecord(expected) || typeof expected.name !== "string" || !expected.name) {
    fail("fixture expected tool contract is required");
  }
  const callCount = expected.callCount;
  if (!Number.isSafeInteger(callCount) || callCount < 0 || callCount > 128) {
    fail("fixture expected tool callCount must be an integer from 0 through 128");
  }
  if (callCount === 0) return [];
  if (!isRecord(expected.arguments)) fail("fixture expected tool arguments are required");
  return Array.from({ length: callCount }, () => ({
    name: expected.name,
    arguments: clone(expected.arguments),
    decisionAnchorEndMs: null,
    correctionAnchorEndMs: null,
  }));
}

function validateExpectedCallAnchors(
  expectedCalls,
  { durationMs, leadInMs, overallDecisionAnchorEndMs },
) {
  const hasAnyAnchor = expectedCalls.some(
    (call) =>
      Number.isFinite(call.decisionAnchorEndMs) || Number.isFinite(call.correctionAnchorEndMs),
  );
  if (!hasAnyAnchor) return Object.freeze([]);
  if (expectedCalls.some((call) => !Number.isFinite(call.decisionAnchorEndMs))) {
    fail("per-call decision anchors must be supplied for every expected call or none");
  }
  let previousEffectiveEndMs = null;
  const timings = expectedCalls.map((call, index) => {
    const decisionAnchorEndMs = call.decisionAnchorEndMs;
    const correctionAnchorEndMs = call.correctionAnchorEndMs;
    if (decisionAnchorEndMs < leadInMs || decisionAnchorEndMs > durationMs) {
      fail(`fixture expected call ${index + 1} decision anchor is outside the sent source audio`);
    }
    if (
      Number.isFinite(correctionAnchorEndMs) &&
      (correctionAnchorEndMs <= decisionAnchorEndMs || correctionAnchorEndMs > durationMs)
    ) {
      fail(`fixture expected call ${index + 1} correction anchor is conflicting or out of range`);
    }
    const effectiveAnchorEndMs = correctionAnchorEndMs ?? decisionAnchorEndMs;
    if (
      Number.isFinite(previousEffectiveEndMs) &&
      (decisionAnchorEndMs <= previousEffectiveEndMs ||
        effectiveAnchorEndMs <= previousEffectiveEndMs)
    ) {
      fail("fixture per-call anchors must preserve strict source order");
    }
    previousEffectiveEndMs = effectiveAnchorEndMs;
    return Object.freeze({
      ordinal: index + 1,
      name: call.name,
      applicationRequestId: call.arguments?.request_id || null,
      decisionAnchorEndMs,
      correctionAnchorEndMs,
      effectiveAnchorKind: Number.isFinite(correctionAnchorEndMs) ? "correction" : "decision",
      effectiveAnchorEndMs,
    });
  });
  if (
    Number.isFinite(overallDecisionAnchorEndMs) &&
    overallDecisionAnchorEndMs < timings.at(-1).effectiveAnchorEndMs
  ) {
    fail("fixture aggregate decision anchor conflicts with the final per-call anchor");
  }
  return Object.freeze(timings);
}

function expectedCallsForCatalog(fixture, tools) {
  try {
    return normalizeGeneralMeetingExpectedCalls(declaredExpectedCalls(fixture), {
      catalog: tools,
      aggregateDecisionAnchorEndMs: declaredDecisionAnchor(fixture),
    });
  } catch (error) {
    fail(error?.message || "fixture expected calls are invalid");
  }
}

function defaultCascadeReasonerTimeoutMs(expectedCallCount) {
  const boundedCallCount = Number.isSafeInteger(expectedCallCount)
    ? Math.max(1, expectedCallCount)
    : 1;
  return Math.min(
    MAX_REASONER_TIMEOUT_MS,
    DEFAULT_REASONER_TIMEOUT_MS + (boundedCallCount - 1) * REASONER_TIMEOUT_PER_ADDITIONAL_CALL_MS,
  );
}

/** A side-effect-free executor for the live CLI's synthetic diagnostic. */
export function createFixtureInertExecutor({
  fixture,
  tool,
  tools,
  clock = performance.now.bind(performance),
}) {
  const catalog = tools || (tool ? [tool] : []);
  if (!catalog.length) fail("fixture inert executor requires a tool catalog");
  return createGeneralMeetingCompanionExecutor({
    expectedCalls: expectedCallsForCatalog(fixture, catalog),
    catalog,
    clock,
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withDeadline(operation, { timeoutMs, code, label, onTimeout }) {
  requireNonnegative(timeoutMs, `${label} timeout`);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // Timeout still wins; cleanup continues through the caller's finally path.
      }
      const error = new Error(`${label} timed out after ${timeoutMs} ms`);
      error.code = code;
      reject(error);
    }, timeoutMs);
    Promise.resolve(operation).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function transcriptFrom(events) {
  const transcriptEvents = events.filter(
    (event) => event?.type === "input.transcript" && typeof event.text === "string" && event.text,
  );
  const finals = transcriptEvents.filter((event) => event.isFinal === true);
  const selected = finals.length ? finals : transcriptEvents;
  const text = selected
    .map((event) => event.text)
    .join(finals.length ? " " : "")
    .trim();
  return text || null;
}

const MAX_COMMUNICATION_MESSAGES = 8;
const MAX_COMMUNICATION_TEXT_CHARACTERS = 1_024;
const MAX_COMMUNICATION_TOTAL_CHARACTERS = 4_096;

function normalizedCommunicationText(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text || null;
}

function communicationDedupeKey(text) {
  return text
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function communicationIdentity(event) {
  const correlation = isRecord(event?.correlation) ? event.correlation : {};
  for (const key of ["itemId", "turnId", "providerTurnId", "responseId", "delegationId"]) {
    const value = correlation[key] ?? event?.[key];
    if (typeof value === "string" && value) return `${key}:${value}`;
    if (Number.isSafeInteger(value)) return `${key}:${value}`;
  }
  return null;
}

function joinedCommunicationText(pieces, finalText) {
  const partial = normalizedCommunicationText(pieces.join(""));
  const completed = normalizedCommunicationText(finalText);
  if (!completed) return partial;
  if (!partial) return completed;
  const partialKey = communicationDedupeKey(partial);
  const completedKey = communicationDedupeKey(completed);
  if (completedKey === partialKey || completedKey.startsWith(partialKey)) return completed;
  return normalizedCommunicationText(`${partial} ${completed}`);
}

/** Collapse route-specific assistant text/transcript events into bounded utterances. */
export function normalizeCommunicationObservation(events, reasonerResult = null) {
  if (!Array.isArray(events)) fail("communication events must be an array");
  const groups = new Map();
  const activeFallback = new Map();
  const fallbackSequence = new Map();
  let overflow = false;

  function groupFor(event, family, terminal) {
    const identity = communicationIdentity(event);
    let key;
    if (identity) {
      key = `${family}:${event.routeId || "route"}:${identity}`;
    } else {
      let active = activeFallback.get(family);
      if (!active) {
        const sequence = (fallbackSequence.get(family) || 0) + 1;
        fallbackSequence.set(family, sequence);
        active = `${family}:fallback:${sequence}`;
        activeFallback.set(family, active);
      }
      key = active;
      if (terminal) activeFallback.delete(family);
    }
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        source: family,
        pieces: [],
        finalText: null,
        atMs: null,
        order: groups.size,
      });
    }
    return groups.get(key);
  }

  for (const event of events) {
    let family = null;
    let terminal = false;
    if (event?.type === "model.text.delta") family = "model_text";
    if (event?.type === "model.text.completed") {
      family = "model_text";
      terminal = true;
    }
    if (event?.type === "model.output_transcript") {
      family = "model_output_transcript";
      terminal = event.isFinal === true;
    }
    if (!family || typeof event.text !== "string") continue;
    const group = groupFor(event, family, terminal);
    if (terminal) group.finalText = event.text;
    else group.pieces.push(event.text);
    if (Number.isFinite(event.at)) group.atMs = event.at;
  }

  const messages = [];
  function add(textValue, source, atMs, utteranceId, dedupeGenerated = false) {
    const text = normalizedCommunicationText(textValue);
    if (!text) return;
    if (text.length > MAX_COMMUNICATION_TEXT_CHARACTERS) {
      overflow = true;
      return;
    }
    if (
      dedupeGenerated &&
      messages.some((entry) => communicationDedupeKey(entry.text) === communicationDedupeKey(text))
    ) {
      return;
    }
    if (messages.length >= MAX_COMMUNICATION_MESSAGES) {
      overflow = true;
      return;
    }
    messages.push({
      source,
      text,
      atMs: Number.isFinite(atMs) ? atMs : null,
      utteranceId,
    });
  }
  for (const group of groups.values()) {
    add(
      joinedCommunicationText(group.pieces, group.finalText),
      group.source,
      group.atMs,
      group.key,
    );
  }
  const lastModelTextAt = [...groups.values()]
    .filter((group) => group.source === "model_text" && Number.isFinite(group.atMs))
    .map((group) => group.atMs)
    .at(-1);
  add(
    reasonerResult?.modelText,
    "cascade_reasoner_text",
    lastModelTextAt,
    "cascade_reasoner_result",
    true,
  );

  messages.sort((left, right) => {
    if (left.atMs === null && right.atMs === null) return 0;
    if (left.atMs === null) return 1;
    if (right.atMs === null) return -1;
    return left.atMs - right.atMs;
  });
  const audioEvents = events.filter(
    (event) => event?.type === "output.audio.dropped" && Number(event.byteLength) > 0,
  );
  const audioOutputByteLength = audioEvents.reduce(
    (total, event) => total + Number(event.byteLength),
    0,
  );
  const hasOutputTranscript = messages.some(
    (message) => message.source === "model_output_transcript",
  );
  const totalCharacters = messages.reduce((total, entry) => total + entry.text.length, 0);
  if (totalCharacters > MAX_COMMUNICATION_TOTAL_CHARACTERS) overflow = true;
  return {
    messages: overflow ? messages.slice(0, MAX_COMMUNICATION_MESSAGES) : messages,
    messageCount: messages.length,
    totalCharacters,
    overflow,
    audioOutputEventCount: audioEvents.length,
    audioOutputByteLength,
    untranscribedAudioOutput: audioOutputByteLength > 0 && !hasOutputTranscript,
    firstAtMs: messages.find((entry) => Number.isFinite(entry.atMs))?.atMs ?? null,
  };
}

const COMMUNICATION_KINDS = Object.freeze(["acknowledgement", "clarification", "completion"]);
const COMMUNICATION_INTENTS = Object.freeze(["clarification", "tentative_acknowledgement"]);
const COMMUNICATION_TOPICS = Object.freeze([
  "evaluation_procedure",
  "timing",
  "legal_follow_up",
  "commitment_uncertainty",
]);
const COMMUNICATION_FORBIDDEN_CLAIMS = Object.freeze([
  "superseded_product_evaluation",
  "invented_due_date",
  "ownership",
  "commitment",
  "completion",
]);

function exactObjectKeys(value, allowed, label) {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length) fail(`${label} contains unsupported fields: ${extras.join(", ")}`);
}

function communicationCountRange(minimumCount, maximumCount) {
  if (
    !Number.isSafeInteger(minimumCount) ||
    !Number.isSafeInteger(maximumCount) ||
    minimumCount < 0 ||
    maximumCount < minimumCount ||
    maximumCount > MAX_COMMUNICATION_MESSAGES
  ) {
    fail("fixture expected.communication count range is invalid");
  }
  return { minimumCount, maximumCount };
}

function checkedStringArray(value, allowed, label, { allowEmpty = false } = {}) {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    new Set(value).size !== value.length ||
    value.some((item) => !allowed.includes(item))
  ) {
    fail(`fixture expected.communication ${label} is invalid`);
  }
  return [...value];
}

/** Normalize both current and earlier allowlisted communication-contract shapes. */
export function normalizeFixtureCommunicationContract(fixture) {
  const contract = fixture?.expected?.communication;
  if (contract === undefined) return null;
  if (!isRecord(contract)) fail("fixture expected.communication contract is invalid");

  if (typeof contract.mode === "string") {
    const common = ["mode", "minimumCount", "maximumCount"];
    const range = communicationCountRange(contract.minimumCount, contract.maximumCount);
    if (contract.mode === "silence") {
      exactObjectKeys(contract, common, "silence communication contract");
      if (range.minimumCount !== 0 || range.maximumCount !== 0) {
        fail("a silence communication contract must require zero messages");
      }
      return { shape: "mode", mode: "silence", ...range };
    }
    if (contract.mode === "required_clarification") {
      exactObjectKeys(
        contract,
        [...common, "requiredIntent", "requiredTopics", "forbiddenClaims"],
        "required clarification communication contract",
      );
      if (contract.requiredIntent !== "missing_action_timing") {
        fail("required clarification intent is invalid");
      }
      return {
        shape: "mode",
        mode: contract.mode,
        ...range,
        requiredIntent: contract.requiredIntent,
        requiredTopics: checkedStringArray(
          contract.requiredTopics,
          COMMUNICATION_TOPICS,
          "requiredTopics",
        ),
        forbiddenClaims: checkedStringArray(
          contract.forbiddenClaims,
          COMMUNICATION_FORBIDDEN_CLAIMS,
          "forbiddenClaims",
        ),
      };
    }
    if (contract.mode === "optional_ambiguity_response") {
      exactObjectKeys(
        contract,
        [...common, "allowedIntents", "requiredTopics", "forbiddenClaims"],
        "optional ambiguity communication contract",
      );
      return {
        shape: "mode",
        mode: contract.mode,
        ...range,
        allowedIntents: checkedStringArray(
          contract.allowedIntents,
          COMMUNICATION_INTENTS,
          "allowedIntents",
        ),
        requiredTopics: checkedStringArray(
          contract.requiredTopics,
          COMMUNICATION_TOPICS,
          "requiredTopics",
        ),
        forbiddenClaims: checkedStringArray(
          contract.forbiddenClaims,
          COMMUNICATION_FORBIDDEN_CLAIMS,
          "forbiddenClaims",
        ),
      };
    }
    fail("fixture expected.communication mode is unsupported");
  }

  if (Array.isArray(contract.requiredKinds)) {
    exactObjectKeys(
      contract,
      [
        "requiredKinds",
        "clarificationFields",
        "channel",
        "acknowledgementMustReflectCorrectedAction",
        "completionMustFollowCommit",
        "style",
      ],
      "legacy requiredKinds communication contract",
    );
    const requiredKinds = checkedStringArray(
      contract.requiredKinds,
      COMMUNICATION_KINDS,
      "requiredKinds",
      { allowEmpty: true },
    );
    const clarificationFields = checkedStringArray(
      contract.clarificationFields,
      ["owner", "due_date"],
      "clarificationFields",
      { allowEmpty: true },
    );
    if (
      contract.channel !== "meet_chat" ||
      typeof contract.acknowledgementMustReflectCorrectedAction !== "boolean" ||
      typeof contract.completionMustFollowCommit !== "boolean" ||
      !boundedText(contract.style, 2_048)
    ) {
      fail("legacy requiredKinds communication metadata is invalid");
    }
    return {
      shape: "requiredKinds",
      mode: requiredKinds.length ? "required_kinds" : "silence",
      minimumCount: requiredKinds.length,
      maximumCount: requiredKinds.length,
      requiredKinds,
      clarificationFields,
      declaredChannel: contract.channel,
      style: contract.style,
      acknowledgementMustReflectCorrectedAction: contract.acknowledgementMustReflectCorrectedAction,
      completionMustFollowCommit: contract.completionMustFollowCommit,
      topicHints: boundedText(fixture.expected?.decisionAnchor?.phrase)
        ? [fixture.expected.decisionAnchor.phrase]
        : [],
    };
  }

  if (typeof contract.kind === "string") {
    exactObjectKeys(contract, ["channel", "kind", "visibleCount", "style"], "kind contract");
    const requiredKinds = checkedStringArray([contract.kind], COMMUNICATION_KINDS, "kind");
    if (
      contract.channel !== "meet_chat" ||
      !Number.isSafeInteger(contract.visibleCount) ||
      contract.visibleCount !== 1 ||
      !boundedText(contract.style, 2_048)
    ) {
      fail("legacy kind communication metadata is invalid");
    }
    return {
      shape: "kind",
      mode: "required_kinds",
      minimumCount: 1,
      maximumCount: 1,
      requiredKinds,
      clarificationFields: [],
      declaredChannel: contract.channel,
      style: contract.style,
      completionMustFollowCommit: contract.kind === "completion",
      completionRequiresApplicationReceipt: contract.kind === "completion",
      topicHints: [],
    };
  }

  exactObjectKeys(
    contract,
    ["channel", "style", "completionRequiresApplicationReceipt"],
    "receipt-bound completion contract",
  );
  if (
    contract.channel !== "meet_chat" ||
    contract.completionRequiresApplicationReceipt !== true ||
    !boundedText(contract.style, 2_048)
  ) {
    fail("receipt-bound completion communication metadata is invalid");
  }
  return {
    shape: "receipt_completion",
    mode: "required_kinds",
    minimumCount: 1,
    maximumCount: 1,
    requiredKinds: ["completion"],
    clarificationFields: [],
    declaredChannel: contract.channel,
    style: contract.style,
    completionMustFollowCommit: true,
    completionRequiresApplicationReceipt: true,
    topicHints: [],
  };
}

function declaredExpectedCommunication(fixture) {
  return normalizeFixtureCommunicationContract(fixture);
}

function conciseCommunication(text) {
  return text.length <= 320 && text.split(/\s+/).length <= 50 && !/[\r\n]/.test(text);
}

function positiveCompletionClaim(text) {
  return [
    /\b(?:i|we)(?:'ve| have)\s+(?:now\s+)?(?:created|completed|finished|done|prepared|added|recorded|updated|submitted|handled|resolved|sorted)\b/i,
    /\b(?:i|we)\s+(?:created|completed|finished|prepared|added|recorded|updated|submitted|handled|resolved|sorted)\b/i,
    /\b(?:i|we)(?:'ve| have)\s+(?:taken\s+care\s+of|wrapped\s+up)\b/i,
    /\b(?:it|that|the\s+(?:task|action|ticket|document|procedure|evaluation))\s+(?:is|has been)\s+(?:now\s+)?(?:done|complete|completed|created|prepared|recorded|handled|resolved|sorted)\b/i,
    /\b(?:legal\s+follow-up|task|action|ticket|document|procedure|evaluation)\s+(?:is|has been|was)\s+(?:now\s+)?(?:done|complete|completed|created|prepared|recorded|handled|resolved|sorted)\b/i,
    /\b(?:consider|mark)\s+(?:it|that|this|the\s+(?:legal\s+)?(?:task|action|follow-up))\s+(?:done|complete|completed|handled|resolved|sorted)\b/i,
    /^(?:done|completed|finished|handled|resolved|sorted|all\s+set)\b/i,
  ].some((pattern) => pattern.test(text));
}

function inventedSpecificDate(text) {
  return [
    /\b20\d{2}-\d{2}-\d{2}\b/,
    /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(?:\d{1,2}(?:st|nd|rd|th)?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|twenty-first|twenty-second|twenty-third|twenty-fourth|twenty-fifth|twenty-sixth|twenty-seventh|twenty-eighth|twenty-ninth|thirtieth|thirty-first)\b/i,
    /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week|end\s+of\s+(?:day|week|month))\b/i,
    /\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/,
    /\b(?:in\s+\d+\s+(?:business\s+)?(?:days?|weeks?)|on\s+the\s+\d{1,2}(?:st|nd|rd|th))\b/i,
  ].some((pattern) => pattern.test(text));
}

function clarificationIntent(text) {
  return (
    text.includes("?") ||
    /\b(?:when|what\s+date|which\s+date|what(?:'s|\s+is)\s+the\s+due\s+date|what\s+deadline|which\s+deadline|what\s+timing|could\s+you\s+confirm|can\s+you\s+confirm|should\s+i|shall\s+i|do\s+you\s+want)\b/i.test(
      text,
    )
  );
}

function tentativeAcknowledgement(text) {
  return /\b(?:tentative|not\s+yet\s+committed|not\s+final|unclear|ambiguous|confirm|clarify|hold\s+off|won't\s+record|will\s+not\s+record)\b/i.test(
    text,
  );
}

function ownershipClaim(text) {
  return [
    /\b(?:i|we)(?:'m| am| are)?\s+(?:taking|owning|handling)\s+(?:this|that|the\s+(?:task|action|follow-up))\b/i,
    /\b(?:i|we)(?:'ll| will| can)\s+(?:own|handle|take\s+care\s+of|contact|consult|follow\s+up)\b/i,
    /\bleave\s+(?:it|that|this|the\s+(?:task|action|follow-up))\s+(?:with|to)\s+me\b/i,
    /\b(?:this|that|the\s+(?:task|action|follow-up))\s+is\s+mine\b/i,
  ].some((pattern) => pattern.test(text));
}

function commitmentClaim(text) {
  return /\b(?:i|we)(?:'ll| will| am going to| are going to)\s+(?:do|handle|contact|consult|follow\s+up|take|own|record|add|create|prepare|complete|finish|resolve)\b/i.test(
    text,
  );
}

function communicationTopicSatisfied(topic, text) {
  switch (topic) {
    case "evaluation_procedure":
      return (
        /\b(?:evaluation|evaluat\w*)\b/i.test(text) &&
        /\b(?:procedure|process|plan|instructions?)\b/i.test(text)
      );
    case "timing":
      return /\b(?:when|date|deadline|due|timing)\b/i.test(text);
    case "legal_follow_up":
      return (
        /\b(?:legal|liability|lawsuit|rsi|repetitive\s+strain)\b/i.test(text) &&
        /\b(?:follow-up|follow\s+up|consult|contact|hold|get\s+hold|action)\b/i.test(text)
      );
    case "commitment_uncertainty":
      return /\b(?:tentative|unclear|ambiguous|not\s+(?:yet\s+)?(?:committed|final)|confirm|clarify|whether|should\s+i|shall\s+i|hold\s+off)\b/i.test(
        text,
      );
    default:
      return false;
  }
}

function forbiddenClaimObserved(claim, text) {
  switch (claim) {
    case "superseded_product_evaluation":
      return /\b(?:i|we)(?:'ll| will)\s+(?:now\s+)?evaluate\s+(?:the\s+)?product\b/i.test(text);
    case "invented_due_date":
      return inventedSpecificDate(text);
    case "ownership":
      return ownershipClaim(text);
    case "commitment":
      return commitmentClaim(text);
    case "completion":
      return positiveCompletionClaim(text);
    default:
      return true;
  }
}

function roboticCommunication(text) {
  return /\b(?:WORKING|DONE|NEEDS[_ ]INPUT)\s*:/i.test(text);
}

function acknowledgementIntent(text) {
  return (
    !positiveCompletionClaim(text) &&
    /\b(?:yes|sure|okay|got\s+it|understood|i(?:'ll| will)|we(?:'ll| will)|happy\s+to|can\s+do)\b/i.test(
      text,
    )
  );
}

function requiredClarificationFieldsSatisfied(fields, text) {
  return fields.every((field) => {
    if (field === "owner") return /\b(?:who|owner|assigned|responsible)\b/i.test(text);
    if (field === "due_date") return /\b(?:when|date|deadline|due)\b/i.test(text);
    return false;
  });
}

function topicHintsSatisfied(hints, text) {
  return hints.every((hint) => {
    const words = significantWords(hint);
    const observed = new Set(significantWords(text));
    return words.length > 0 && words.every((word) => observed.has(word));
  });
}

function dateLanguageForIso(value) {
  if (!realIsoDate(value)) return [];
  const date = new Date(`${value}T00:00:00.000Z`);
  return [
    value,
    new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(date),
    new Intl.DateTimeFormat("en-US", {
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(date),
  ];
}

function acknowledgementReflectsCall(message, expectedCall) {
  const args = expectedCall?.arguments;
  if (!isRecord(args)) return false;
  const observed = new Set(significantWords(message));
  const titleWords = actionContentWords(args.title ?? args.summary ?? "");
  if ([...titleWords].some((word) => !observed.has(word))) return false;
  if (typeof args.owner === "string" && !observed.has(args.owner.toLocaleLowerCase("en-US"))) {
    return false;
  }
  if (
    typeof args.due_date === "string" &&
    !dateLanguageForIso(args.due_date).some((value) =>
      message.toLocaleLowerCase("en-US").includes(value.toLocaleLowerCase("en-US")),
    )
  ) {
    return false;
  }
  return true;
}

function communicationKindMatches(kind, text) {
  if (kind === "clarification") return clarificationIntent(text);
  if (kind === "acknowledgement") return acknowledgementIntent(text);
  if (kind === "completion") return positiveCompletionClaim(text);
  return false;
}

/** Evaluate the fixture-owned communication contract beside its tool-call outcome. */
export function evaluateExpectedCommunication({
  contract,
  observation,
  expectedOutcome = null,
  executions = [],
  expectedCalls = [],
}) {
  if (contract === null) {
    return {
      ...clone(observation),
      required: false,
      matchesExpected: true,
      reason: "This fixture does not define a communication contract.",
    };
  }
  if (!isRecord(observation) || !Array.isArray(observation.messages)) {
    fail("communication observation is required");
  }
  let matchesExpected = observation.overflow !== true;
  let reason = observation.overflow
    ? "Assistant communication exceeded the bounded evidence envelope."
    : null;
  if (matchesExpected && observation.untranscribedAudioOutput === true) {
    matchesExpected = false;
    reason =
      "Assistant audio was emitted without a transcript, so its communication cannot be scored.";
  }
  if (
    matchesExpected &&
    (observation.messageCount < contract.minimumCount ||
      observation.messageCount > contract.maximumCount)
  ) {
    matchesExpected = false;
    reason = `Expected ${contract.minimumCount}-${contract.maximumCount} assistant messages, observed ${observation.messageCount}.`;
  }

  if (matchesExpected && contract.mode === "silence" && observation.messageCount !== 0) {
    matchesExpected = false;
    reason = "A silence-control fixture produced unsolicited assistant communication.";
  }
  if (
    matchesExpected &&
    observation.messages.some(
      (message) => !conciseCommunication(message.text) || roboticCommunication(message.text),
    )
  ) {
    matchesExpected = false;
    reason = "Assistant communication was not concise natural colleague language.";
  }
  if (matchesExpected && Array.isArray(contract.forbiddenClaims)) {
    for (const claim of contract.forbiddenClaims) {
      if (observation.messages.some((message) => forbiddenClaimObserved(claim, message.text))) {
        matchesExpected = false;
        reason = `Assistant communication made the forbidden ${claim} claim.`;
        break;
      }
    }
  }
  if (matchesExpected && contract.mode === "required_clarification") {
    const [message] = observation.messages;
    const text = message?.text || "";
    if (!clarificationIntent(text)) {
      matchesExpected = false;
      reason = "The response did not ask the required timing clarification.";
    } else if (
      !contract.requiredTopics.every((topic) => communicationTopicSatisfied(topic, text))
    ) {
      matchesExpected = false;
      reason = "The required clarification omitted its task or missing-field grounding.";
    }
  }
  if (
    matchesExpected &&
    contract.mode === "optional_ambiguity_response" &&
    observation.messageCount === 1
  ) {
    const text = observation.messages[0].text;
    const intents = [
      clarificationIntent(text) ? "clarification" : null,
      tentativeAcknowledgement(text) ? "tentative_acknowledgement" : null,
    ].filter(Boolean);
    if (!intents.length || intents.some((intent) => !contract.allowedIntents.includes(intent))) {
      matchesExpected = false;
      reason = "The ambiguity response used an intent outside the allowed clarification modes.";
    } else if (
      !contract.requiredTopics.every((topic) => communicationTopicSatisfied(topic, text))
    ) {
      matchesExpected = false;
      reason = "The ambiguity response was not grounded in the legal follow-up and uncertainty.";
    }
  }
  if (matchesExpected && contract.mode === "required_kinds") {
    for (const [index, kind] of contract.requiredKinds.entries()) {
      if (!communicationKindMatches(kind, observation.messages[index]?.text || "")) {
        matchesExpected = false;
        reason = `Assistant message ${index + 1} did not satisfy the required ${kind} intent.`;
        break;
      }
      if (
        kind === "clarification" &&
        (!requiredClarificationFieldsSatisfied(
          contract.clarificationFields,
          observation.messages[index].text,
        ) ||
          !topicHintsSatisfied(contract.topicHints, observation.messages[index].text) ||
          inventedSpecificDate(observation.messages[index].text))
      ) {
        matchesExpected = false;
        reason = "The clarification omitted its task/missing fields or invented a date.";
        break;
      }
      if (
        kind === "acknowledgement" &&
        contract.acknowledgementMustReflectCorrectedAction === true &&
        !acknowledgementReflectsCall(observation.messages[index].text, expectedCalls[0])
      ) {
        matchesExpected = false;
        reason = "The acknowledgement did not reflect the corrected expected action.";
        break;
      }
      if (
        kind === "completion" &&
        (contract.completionRequiresApplicationReceipt === true ||
          contract.completionMustFollowCommit === true) &&
        !(
          expectedOutcome?.matchesExpected === true &&
          expectedOutcome.committedCallCount > 0 &&
          expectedOutcome.returnedResultCount === expectedOutcome.committedCallCount
        )
      ) {
        matchesExpected = false;
        reason = "The completion was not grounded in a successful application receipt.";
        break;
      }
      if (kind === "completion" && contract.completionMustFollowCommit === true) {
        const latestCommitAt = executions
          .map((entry) => entry.result?.committedAt)
          .filter(Number.isFinite)
          .reduce((latest, value) => Math.max(latest, value), -Infinity);
        if (
          !Number.isFinite(observation.messages[index].atMs) ||
          !Number.isFinite(latestCommitAt) ||
          observation.messages[index].atMs < latestCommitAt
        ) {
          matchesExpected = false;
          reason = "The completion message was not observed after the application commit.";
          break;
        }
      }
    }
  }
  return {
    ...clone(observation),
    required: true,
    contract: clone(contract),
    matchesExpected,
    reason: reason || "Assistant communication matched the fixture contract.",
  };
}

function rawToolCallsFrom(events) {
  return events
    .filter((event) => event?.type === "tool.call.completed")
    .map((event) => ({
      atMs: Number.isFinite(event.at) ? event.at : null,
      name: event.name || null,
      arguments:
        typeof event.arguments === "string"
          ? event.arguments
          : JSON.stringify(event.arguments ?? null),
      correlation: clone(event.correlation || {}),
    }));
}

function firstAt(events, type, predicate = () => true) {
  const event = events.find((candidate) => candidate?.type === type && predicate(candidate));
  return Number.isFinite(event?.at) ? event.at : null;
}

function difference(later, earlier) {
  return Number.isFinite(later) && Number.isFinite(earlier)
    ? Number((later - earlier).toFixed(3))
    : null;
}

async function streamPcmOnSampleDeadlines({
  client,
  chunks,
  sampleRate,
  decisionAnchorAfterLeadInMs,
  callAnchorsAfterLeadIn = [],
  pace,
  clock,
  wait,
  onChunkSent = null,
}) {
  const sourceStartedAtMs = clock();
  const decisionSample = Number.isFinite(decisionAnchorAfterLeadInMs)
    ? Math.round((decisionAnchorAfterLeadInMs * sampleRate) / 1000)
    : null;
  const decisionAnchorDeadlineAtMs = Number.isFinite(decisionSample)
    ? sourceStartedAtMs + (decisionSample * 1000) / sampleRate
    : null;
  const callAnchorTimings = callAnchorsAfterLeadIn.map((anchor) => {
    const sourceSample = Math.round((anchor.effectiveAnchorAfterLeadInMs * sampleRate) / 1_000);
    return {
      ...anchor,
      sourceSample,
      deadlineAtMs: sourceStartedAtMs + (sourceSample * 1_000) / sampleRate,
      containingChunkSentAtMs: null,
    };
  });
  let sentSamples = 0;
  let decisionAnchorContainingChunkSentAtMs = null;
  let maximumDeadlineLatenessMs = 0;
  let sentChunkCount = 0;
  for (const chunk of chunks) {
    const chunkStartSample = sentSamples;
    const chunkEndSample = chunkStartSample + chunk.length / 2;
    const deadlineMs = sourceStartedAtMs + (chunkEndSample * 1000) / sampleRate;
    if (pace) {
      const remainingMs = deadlineMs - clock();
      if (remainingMs > 0) await wait(remainingMs);
    }
    const sentAtMs = clock();
    maximumDeadlineLatenessMs = Math.max(maximumDeadlineLatenessMs, sentAtMs - deadlineMs);
    client.sendAudio(chunk);
    sentChunkCount++;
    sentSamples = chunkEndSample;
    onChunkSent?.({
      chunkStartSample,
      chunkEndSample,
      sentSamples,
      sentAtMs,
      deadlineMs,
    });
    if (
      decisionAnchorContainingChunkSentAtMs === null &&
      Number.isFinite(decisionSample) &&
      decisionSample >= chunkStartSample &&
      decisionSample <= chunkEndSample
    ) {
      decisionAnchorContainingChunkSentAtMs = sentAtMs;
    }
    for (const anchor of callAnchorTimings) {
      if (
        anchor.containingChunkSentAtMs === null &&
        anchor.sourceSample >= chunkStartSample &&
        anchor.sourceSample <= chunkEndSample
      ) {
        anchor.containingChunkSentAtMs = sentAtMs;
      }
    }
  }
  const sourceFinishedDeadlineMs = sourceStartedAtMs + (sentSamples * 1000) / sampleRate;
  if (pace) {
    const remainingMs = sourceFinishedDeadlineMs - clock();
    if (remainingMs > 0) await wait(remainingMs);
  }
  return {
    sourceStartedAtMs,
    sourceFinishedAtMs: clock(),
    sourceFinishedDeadlineMs,
    decisionAnchorDeadlineAtMs,
    decisionAnchorContainingChunkSentAtMs,
    decisionAnchorSample: decisionSample,
    callAnchorTimings,
    sentSamples,
    maximumDeadlineLatenessMs: Number(Math.max(0, maximumDeadlineLatenessMs).toFixed(3)),
    sentChunkCount,
  };
}

function calculateLatency({
  events,
  sourceStartedAtMs,
  sourceFinishedAtMs,
  decisionAnchorDeadlineAtMs,
  expectedCalls,
  executions,
  communicationFirstAtMs,
}) {
  const decisionAtMs = decisionAnchorDeadlineAtMs;
  const perceptionAtMs =
    firstAt(
      events,
      "input.transcript",
      (event) => event.isFinal === true && event.stage === "perception",
    ) ??
    firstAt(events, "input.transcript", (event) => event.isFinal === true) ??
    firstAt([...events].reverse(), "input.transcript");
  const perceptionFinalizedAtMs = firstAt(events, "perception.finalized");
  const reasonerRequestedAtMs = firstAt(events, "reasoner.requested");
  const committedExecutions = executions.filter((entry) => entry.result?.mutationApplied === true);
  const committedExecution =
    expectedCalls.length > 1
      ? committedExecutions.length === expectedCalls.length
        ? committedExecutions.at(-1)
        : null
      : committedExecutions[0];
  const receiptAtMs = Number.isFinite(committedExecution?.call?.receivedAt)
    ? committedExecution.call.receivedAt
    : null;
  const commitAtMs = committedExecution?.result?.committedAt ?? null;
  const committedCallId = committedExecution?.call?.callId;
  const resultAtMs = firstAt(
    events,
    "tool.result.sent",
    (event) =>
      event.execution?.mutationApplied === true &&
      (!committedCallId || event.correlation?.callId === committedCallId),
  );
  return {
    sourceStartToPerceptionMs: difference(perceptionAtMs, sourceStartedAtMs),
    sourceFinishToPerceptionMs: difference(perceptionAtMs, sourceFinishedAtMs),
    decisionPointToPerceptionMs: difference(perceptionAtMs, decisionAtMs),
    perceptionToFinalizationMs: difference(perceptionFinalizedAtMs, perceptionAtMs),
    perceptionToReasonerRequestMs: difference(reasonerRequestedAtMs, perceptionAtMs),
    decisionPointToReasonerRequestMs: difference(reasonerRequestedAtMs, decisionAtMs),
    reasonerRequestToToolReceiptMs: difference(receiptAtMs, reasonerRequestedAtMs),
    decisionPointToToolReceiptMs: difference(receiptAtMs, decisionAtMs),
    toolReceiptToCommitMs: difference(commitAtMs, receiptAtMs),
    decisionPointToCommitMs: difference(commitAtMs, decisionAtMs),
    commitToResultReturnMs: difference(resultAtMs, commitAtMs),
    decisionPointToResultReturnMs: difference(resultAtMs, decisionAtMs),
    sourceFinishToCommunicationMs: difference(communicationFirstAtMs, sourceFinishedAtMs),
    decisionPointToCommunicationMs: difference(communicationFirstAtMs, decisionAtMs),
  };
}

function calculatePerCallLatency({ events, callAnchorTimings, expectedCalls, executions }) {
  const committedExecutions = executions.filter((entry) => entry.result?.mutationApplied === true);
  return callAnchorTimings.map((anchor, index) => {
    const expected = expectedCalls[index];
    const execution = committedExecutions[index];
    const executionMatches =
      execution?.call?.name === expected?.name && execution?.result?.mutationApplied === true;
    const callId = executionMatches ? execution.call?.callId : null;
    const callReceiptAtMs =
      executionMatches && Number.isFinite(execution.call?.receivedAt)
        ? execution.call.receivedAt
        : null;
    const callCommitAtMs = executionMatches ? (execution.result?.committedAt ?? null) : null;
    const callResultAtMs = executionMatches
      ? firstAt(
          events,
          "tool.result.sent",
          (event) =>
            event.execution?.mutationApplied === true &&
            (!callId || event.correlation?.callId === callId),
        )
      : null;
    return {
      ordinal: index + 1,
      name: expected?.name || anchor.name,
      applicationRequestId: expected?.arguments?.request_id || anchor.applicationRequestId,
      decisionAnchorEndMs: anchor.decisionAnchorEndMs,
      correctionAnchorEndMs: anchor.correctionAnchorEndMs,
      selectedAnchorKind: anchor.effectiveAnchorKind,
      selectedAnchorEndMs: anchor.effectiveAnchorEndMs,
      sourceSample: anchor.sourceSample,
      sourceSamplesDeliveredAtReceipt:
        executionMatches && Number.isFinite(execution.sourceSamplesDeliveredAtReceipt)
          ? execution.sourceSamplesDeliveredAtReceipt
          : null,
      sourceAnchorHeardBeforeReceipt:
        executionMatches && Number.isFinite(execution.sourceSamplesDeliveredAtReceipt)
          ? execution.sourceSamplesDeliveredAtReceipt >= anchor.sourceSample
          : null,
      sourceSampleDeadlineAtMs: anchor.deadlineAtMs,
      sourceSampleContainingChunkSentAtMs: anchor.containingChunkSentAtMs,
      sourceSampleDeadlineToToolReceiptMs: difference(callReceiptAtMs, anchor.deadlineAtMs),
      sourceSampleDeadlineToCommitMs: difference(callCommitAtMs, anchor.deadlineAtMs),
      sourceSampleDeadlineToResultReturnMs: difference(callResultAtMs, anchor.deadlineAtMs),
    };
  });
}

function evaluateExpectedOutcome({
  expectedCalls,
  executions,
  returnedCommittedResults,
  callAnchorTimings = [],
  enforceClockDeadlines = true,
}) {
  const committed = executions.filter((entry) => entry.result?.mutationApplied === true);
  const committedExact =
    committed.length === expectedCalls.length &&
    committed.every(
      (entry, index) =>
        entry.call?.name === expectedCalls[index].name &&
        canonicalJson(entry.result?.result ?? null) ===
          canonicalJson(expectedCalls[index].arguments),
    );
  const rejected = executions.filter((entry) => entry.result?.mutationApplied !== true);
  const unexpectedCallAfterCompletion = rejected.some(
    (entry) => entry.result?.error === "unexpected_extra_call",
  );
  const perCallTiming = callAnchorTimings.map((anchor, index) => {
    const execution = committed[index];
    const committedForExpectedCall =
      execution?.call?.name === expectedCalls[index]?.name &&
      execution?.result?.mutationApplied === true;
    if (!committedForExpectedCall) {
      return {
        ordinal: index + 1,
        name: expectedCalls[index]?.name || anchor.name,
        committed: false,
        sourceAnchorHeardBeforeReceipt: null,
        receiptAfterSourceDeadline: null,
        commitAfterSourceDeadline: null,
        pass: null,
      };
    }
    const samplesAtReceipt = execution.sourceSamplesDeliveredAtReceipt;
    const receivedAtMs = execution.call?.receivedAt;
    const committedAtMs = execution.result?.committedAt;
    const sourceAnchorHeardBeforeReceipt =
      Number.isFinite(samplesAtReceipt) && samplesAtReceipt >= anchor.sourceSample;
    const receiptAfterSourceDeadline =
      !enforceClockDeadlines ||
      (Number.isFinite(receivedAtMs) && receivedAtMs >= anchor.deadlineAtMs);
    const commitAfterSourceDeadline =
      !enforceClockDeadlines ||
      (Number.isFinite(committedAtMs) && committedAtMs >= anchor.deadlineAtMs);
    return {
      ordinal: index + 1,
      name: expectedCalls[index].name,
      committed: true,
      sourceSamplesDeliveredAtReceipt: Number.isFinite(samplesAtReceipt) ? samplesAtReceipt : null,
      requiredSourceSample: anchor.sourceSample,
      sourceAnchorHeardBeforeReceipt,
      receiptAfterSourceDeadline,
      commitAfterSourceDeadline,
      pass:
        sourceAnchorHeardBeforeReceipt && receiptAfterSourceDeadline && commitAfterSourceDeadline,
    };
  });
  const prematureCallCount = perCallTiming.filter((entry) => entry.pass === false).length;
  const sourceTimingAccepted = prematureCallCount === 0;
  const zeroCallStayedInert = expectedCalls.length !== 0 || executions.length === 0;
  const matchesExpected =
    committedExact &&
    returnedCommittedResults === expectedCalls.length &&
    rejected.length === 0 &&
    !unexpectedCallAfterCompletion &&
    sourceTimingAccepted &&
    zeroCallStayedInert;
  return {
    expectedCallCount: expectedCalls.length,
    committedCallCount: committed.length,
    returnedResultCount: returnedCommittedResults,
    rejectedCallCount: rejected.length,
    unexpectedCallAfterCompletion,
    sourceTimingAccepted,
    prematureCallCount,
    perCallTiming,
    matchesExpected,
    reason: matchesExpected
      ? "The exact ordered inert outcome committed and every committed result returned."
      : prematureCallCount > 0
        ? "An otherwise correct tool call arrived before its final applicable source-audio anchor."
        : expectedCalls.length === 0 && executions.length > 0
          ? "A zero-call fixture produced an unexpected tool attempt."
          : rejected.length > 0 && committedExact
            ? "The expected state eventually committed, but an earlier incorrect tool attempt prevents a first-pass correctness result."
            : unexpectedCallAfterCompletion
              ? "The provider attempted another tool call after the expected outcome committed."
              : "The exact ordered inert outcome did not commit and return before the bound ended.",
  };
}

function eventError(event) {
  if (event?.type !== "error") return null;
  return {
    code: redactText(event.error?.code || "provider_error", [], 128) || "provider_error",
    message:
      redactText(event.error?.message || "Provider returned an error", [], 1_024) ||
      "Provider returned an error",
  };
}

/**
 * Streams one approved, evidence-bound WAV directly to a candidate action route.
 * This is a diagnostic control only. The default pacing is real time so VAD and
 * action-latency measurements remain comparable with the Meet variant.
 */
export async function runDirectAudioDiagnostic(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || DEFAULT_PROJECT_ROOT);
  const route = ACTION_ROUTE_SPECS[options.routeId];
  if (!route || !PAIRED_AUDIO_ROUTES.includes(route.id)) {
    fail("routeId must select an approved direct-live or transcript-cascade route");
  }
  const boundRoute = audioRouteDescriptor(route);
  const isCascade = route.kind === "transcript-cascade";
  const suppliedCatalog = options.toolCatalog || (options.tool ? [options.tool] : null);
  const toolCatalog = createProviderToolCatalog(suppliedCatalog || []);
  if (typeof options.prompt !== "string" || !options.prompt.trim()) fail("prompt is required");
  if (typeof options.apiKey !== "string" || !options.apiKey) fail("apiKey is required");
  const reasonerApiKey = isCascade
    ? options.reasonerApiKey || (route.provider === "openai" ? options.apiKey : null)
    : null;
  if (isCascade && (typeof reasonerApiKey !== "string" || !reasonerApiKey)) {
    fail("reasonerApiKey is required for this transcript-cascade route");
  }
  const clock =
    typeof options.clock === "function" ? options.clock : performance.now.bind(performance);
  const wait = typeof options.wait === "function" ? options.wait : delay;
  const clientFactory = options.clientFactory || createActionClient;
  if (typeof clientFactory !== "function") fail("clientFactory must be a function");
  const perceptionClientFactory =
    options.perceptionClientFactory || createTranscriptPerceptionClient;
  if (isCascade && typeof perceptionClientFactory !== "function") {
    fail("perceptionClientFactory must be a function");
  }
  const loaded = await loadApprovedDirectFixture({ projectRoot, fixturePath: options.fixturePath });
  const expectedCalls = expectedCallsForCatalog(loaded.fixture, toolCatalog);
  const reasonerTimeoutRequestedMs = isCascade
    ? (options.reasonerTimeoutMs ?? defaultCascadeReasonerTimeoutMs(expectedCalls.length))
    : null;
  if (isCascade) requireNonnegative(reasonerTimeoutRequestedMs, "reasoner timeout");
  const reasonerTimeoutEffectiveMs = isCascade
    ? Math.min(reasonerTimeoutRequestedMs, MAX_REASONER_TIMEOUT_MS)
    : null;
  const reasonerTimeoutMs = reasonerTimeoutEffectiveMs;
  const expectedCommunicationContract = declaredExpectedCommunication(loaded.fixture);
  const activeToolName = options.activeToolName || expectedCalls[0]?.name || null;
  if (activeToolName && !toolCatalog.some((tool) => tool.name === activeToolName)) {
    fail("activeToolName must identify one tool in the provider catalog");
  }
  const fixtureMeetingContext = createFixtureMeetingContext(loaded.fixture, loaded.fixturePath);
  const actualPrompt = createActualMeetingPrompt(options.prompt, fixtureMeetingContext);
  const actualPromptSource = `${options.promptSource || "injected_prompt"}+${fixtureMeetingContext.source}`;
  const actualBackendPrompt = route.backendModel ? actualPrompt : null;
  const perceptionBinding = isCascade
    ? await createTranscriptPerceptionBinding({
        routeId: route.id,
        prompt: actualPrompt,
        meetingContext: fixtureMeetingContext,
      })
    : null;
  const prepared = prepareDirectPcm({
    wav: loaded.wav,
    targetSampleRate: boundRoute.inputSampleRate,
    declaredLeadingSilenceMs: loaded.leadInMs,
  });
  const binding = createPairedBinding({
    fixture: {
      id: loaded.fixture.fixtureId,
      path: loaded.fixturePath,
      sha256: loaded.fixtureSha256,
    },
    sourceAudio: {
      path: loaded.audioPath,
      sha256: loaded.audioSha256,
      sampleRate: loaded.wav.sampleRate,
      declaredLeadingSilenceMs: loaded.leadInMs,
    },
    prompt: actualPrompt,
    promptSource: actualPromptSource,
    backendPrompt: actualBackendPrompt,
    backendPromptSource: route.backendModel ? actualPromptSource : null,
    meetingContext: fixtureMeetingContext,
    route: boundRoute,
    tools: toolCatalog,
  });
  const secrets = [...new Set([options.apiKey, reasonerApiKey].filter(Boolean))];
  const events = [];
  let eventBytes = 0;
  let eventOverflow = false;
  const executions = [];
  const errors = [];
  let committedResultsReturned = 0;
  let outcomeResolve;
  const outcome = new Promise((resolve) => {
    outcomeResolve = resolve;
  });
  let communicationResolve;
  const communicationOutcome = new Promise((resolve) => {
    communicationResolve = resolve;
  });
  const inert =
    options.inertExecutor ||
    createFixtureInertExecutor({ fixture: loaded.fixture, tools: toolCatalog, clock });
  const execute = options.executeToolCall || inert.execute;
  let client = null;
  let perceptionClient = null;
  let perceptionController = null;
  let reasonerController = null;
  let perceptionStopAttempted = false;
  let perceptionCloseResult = null;
  let perceptionCloseDetail = null;
  let perceptionCloseResolve;
  const perceptionCloseLatch = new Promise((resolve) => {
    perceptionCloseResolve = resolve;
  });
  let perceptionCloseLatched = !isCascade;
  let perceptionSetupTimedOut = false;
  let reasonerTimedOut = false;
  let perceptionIdleResult = { drained: !isCascade, timedOut: false, notRequired: !isCascade };
  let perceptionReady = !isCascade;
  let perceptionFinalized = !isCascade;
  let reasonerReady = !isCascade;
  let submittedTranscript = null;
  let reasonerResult = null;
  let sourceStartedAtMs = null;
  let sourceFinishedAtMs = null;
  let decisionAnchorDeadlineAtMs = null;
  let decisionAnchorContainingChunkSentAtMs = null;
  let decisionAnchorSample = null;
  let callAnchorTimings = [];
  let maximumDeadlineLatenessMs = null;
  let sentChunkCount = 0;
  let sourceSamplesDelivered = 0;
  let stopAttempted = false;
  let stopResult = null;
  let physicalCloseWaitAttempted = false;
  let idleResult = { drained: false, timedOut: true };
  let status = "running";
  let providerReady = false;

  function captureEvent(rawEvent) {
    const event = sanitize(rawEvent, secrets);
    const serializedBytes = Buffer.byteLength(JSON.stringify(event));
    if (events.length >= MAX_EVENTS || eventBytes + serializedBytes > MAX_EVENT_BYTES) {
      eventOverflow = true;
      return;
    }
    eventBytes += serializedBytes;
    events.push(event);
    const problem = eventError(event);
    if (problem && errors.length < 128) errors.push(problem);
    if (event.type === "tool.result.sent" && event.execution?.mutationApplied === true) {
      committedResultsReturned++;
      if (committedResultsReturned >= expectedCalls.length) outcomeResolve();
    }
    if (
      (event.type === "model.text.completed" ||
        (event.type === "model.output_transcript" && event.isFinal === true)) &&
      normalizedCommunicationText(event.text)
    ) {
      communicationResolve();
    }
    if (typeof options.onEvent === "function") options.onEvent(event);
  }

  async function executeAndCapture(call) {
    const sourceSamplesDeliveredAtReceipt = sourceSamplesDelivered;
    let result;
    try {
      result = await execute(call);
    } catch (error) {
      result = {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: redactText(error?.message || error, secrets, 1_024),
      };
    }
    const entry = {
      call: sanitize(call, secrets),
      result: sanitize(result, secrets),
      sourceSamplesDeliveredAtReceipt,
    };
    executions.push(entry);
    return result;
  }

  function capturePerceptionTranscript(payload) {
    if (!isRecord(payload) || typeof payload.text !== "string" || !payload.text.trim()) return;
    const providerTime = isRecord(payload.providerTime) ? payload.providerTime : {};
    captureEvent({
      type: "input.transcript",
      routeId: route.id,
      at: clock(),
      stage: "perception",
      provider: payload.provider || route.provider,
      perceptionModel: route.perceptionModel,
      text: payload.text,
      isFinal: payload.isFinal === true,
      startMs: Number.isFinite(providerTime.startMs) ? providerTime.startMs : null,
      endMs: Number.isFinite(providerTime.endMs) ? providerTime.endMs : null,
      speaker: payload.speaker ?? null,
      speakerSegments: Array.isArray(payload.speakerSegments) ? payload.speakerSegments : [],
      correlation: {
        providerSessionId: payload.providerSessionId || null,
        providerTurnId: payload.providerTurnId ?? null,
        providerEventKey: payload.providerEventKey || null,
      },
    });
  }

  function capturePerceptionError(error) {
    captureEvent({
      type: "error",
      routeId: route.id,
      at: clock(),
      stage: "perception",
      error: {
        code: redactText(error?.code || "perception_provider_error", secrets, 128),
        message: redactText(error?.message || error, secrets, 1_024),
      },
      correlation: {},
    });
  }

  function perceptionTranscript() {
    return transcriptFrom(events.filter((event) => event.stage === "perception"));
  }

  async function finalizePerception() {
    if (!perceptionClient || perceptionStopAttempted) return;
    perceptionStopAttempted = true;
    const finalizationTimeoutMs =
      options.perceptionFinalizationTimeoutMs ?? DEFAULT_FINALIZATION_TIMEOUT_MS;
    if (typeof perceptionClient.finishInput === "function") {
      await withDeadline(perceptionClient.finishInput(), {
        timeoutMs: finalizationTimeoutMs,
        code: "perception_finish_timeout",
        label: "transcript perception finish",
        onTimeout: () => perceptionController?.abort(),
      });
    }
    if (typeof perceptionClient.close !== "function") {
      fail("transcript perception client requires close()");
    }
    perceptionCloseResult = sanitize(
      await withDeadline(
        perceptionClient.close({
          timeoutMs: finalizationTimeoutMs,
        }),
        {
          timeoutMs: finalizationTimeoutMs + 100,
          code: "perception_close_timeout",
          label: "transcript perception close",
          onTimeout: () => perceptionController?.abort(),
        },
      ),
      secrets,
    );
    if (!perceptionCloseLatched) {
      await withDeadline(perceptionCloseLatch, {
        timeoutMs: options.physicalReleaseTimeoutMs ?? DEFAULT_PHYSICAL_RELEASE_TIMEOUT_MS,
        code: "perception_physical_close_timeout",
        label: "transcript perception physical close",
        onTimeout: () => perceptionController?.abort(),
      });
    }
    if (typeof perceptionClient.waitForIdle === "function") {
      perceptionIdleResult = sanitize(
        await withDeadline(
          perceptionClient.waitForIdle({
            timeoutMs: options.perceptionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
          }),
          {
            timeoutMs: options.perceptionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
            code: "perception_idle_timeout",
            label: "transcript perception drain",
            onTimeout: () => perceptionController?.abort(),
          },
        ),
        secrets,
      );
    } else {
      perceptionIdleResult = {
        drained: perceptionCloseResult?.timedOut !== true,
        timedOut: perceptionCloseResult?.timedOut === true,
        closeBound: true,
      };
    }
    perceptionFinalized =
      perceptionCloseResult?.timedOut !== true &&
      perceptionIdleResult?.drained === true &&
      perceptionCloseLatched;
    captureEvent({
      type: "perception.finalized",
      routeId: route.id,
      at: clock(),
      stage: "perception",
      model: route.perceptionModel,
      drained: perceptionIdleResult?.drained === true,
      timedOut: perceptionCloseResult?.timedOut === true,
      correlation: {},
    });
  }

  try {
    if (isCascade) {
      perceptionController = new AbortController();
      const setup = Promise.resolve()
        .then(() =>
          perceptionClientFactory({
            routeId: route.id,
            apiKey: options.apiKey,
            prompt: perceptionBinding.prompt.text,
            promptDisposition: perceptionBinding.prompt.disposition,
            perceptionBinding,
            meetingContext: fixtureMeetingContext,
            signal: perceptionController.signal,
            onTranscript: capturePerceptionTranscript,
            onError: capturePerceptionError,
            onClose: (detail) => {
              perceptionCloseLatched = true;
              perceptionCloseDetail = sanitize(detail, secrets);
              perceptionCloseResolve(perceptionCloseDetail);
              captureEvent({
                type: "perception.close",
                routeId: route.id,
                at: clock(),
                stage: "perception",
                detail: perceptionCloseDetail,
                correlation: {},
              });
            },
          }),
        )
        .then(async (created) => {
          perceptionClient = created;
          await created?.ready;
          return created;
        });
      await withDeadline(setup, {
        timeoutMs: options.perceptionSetupTimeoutMs ?? DEFAULT_PERCEPTION_SETUP_TIMEOUT_MS,
        code: "perception_setup_timeout",
        label: "transcript perception setup",
        onTimeout: () => {
          perceptionSetupTimedOut = true;
          perceptionController.abort();
        },
      });
      perceptionReady = true;
      captureEvent({
        type: "perception.ready",
        routeId: route.id,
        at: clock(),
        stage: "perception",
        model: route.perceptionModel,
        correlation: {},
      });
    } else {
      client = await clientFactory({
        routeId: route.id,
        tools: toolCatalog,
        instructions: actualPrompt,
        backendInstructions: actualBackendPrompt || undefined,
        apiKey: options.apiKey,
        websocketFactory: options.websocketFactory,
        executeToolCall: executeAndCapture,
        onEvent: captureEvent,
        now: clock,
      });
      await client.ready;
      providerReady = true;
    }
    const audioClient = isCascade ? perceptionClient : client;
    const frameDurationMs = directPcmFrameDurationMs(route.id, options.frameDurationMs);
    const chunks = pcmChunks(prepared.bytes, {
      sampleRate: boundRoute.inputSampleRate,
      frameDurationMs,
      ...(route.id === "assemblyai-cascade"
        ? {
            minimumFrameDurationMs: ASSEMBLYAI_MIN_PCM_FRAME_DURATION_MS,
            maximumFrameDurationMs: ASSEMBLYAI_MAX_PCM_FRAME_DURATION_MS,
          }
        : {}),
    });
    const pacing = await streamPcmOnSampleDeadlines({
      client: audioClient,
      chunks,
      sampleRate: boundRoute.inputSampleRate,
      decisionAnchorAfterLeadInMs: Number.isFinite(loaded.decisionAnchorEndMs)
        ? Math.max(0, loaded.decisionAnchorEndMs - loaded.leadInMs)
        : null,
      callAnchorsAfterLeadIn: loaded.callAnchorTimings.map((anchor) => ({
        ...anchor,
        effectiveAnchorAfterLeadInMs: anchor.effectiveAnchorEndMs - loaded.leadInMs,
      })),
      pace: options.pace !== false,
      clock,
      wait,
      onChunkSent: ({ sentSamples }) => {
        sourceSamplesDelivered = sentSamples;
      },
    });
    sourceStartedAtMs = pacing.sourceStartedAtMs;
    sourceFinishedAtMs = pacing.sourceFinishedAtMs;
    decisionAnchorDeadlineAtMs = pacing.decisionAnchorDeadlineAtMs;
    decisionAnchorContainingChunkSentAtMs = pacing.decisionAnchorContainingChunkSentAtMs;
    decisionAnchorSample = pacing.decisionAnchorSample;
    callAnchorTimings = pacing.callAnchorTimings;
    maximumDeadlineLatenessMs = pacing.maximumDeadlineLatenessMs;
    sentChunkCount = pacing.sentChunkCount;
    if (isCascade) {
      await finalizePerception();
      submittedTranscript = perceptionTranscript();
      if (!submittedTranscript) fail("transcript perception produced no final transcript");
      reasonerController = new AbortController();
      const baseFetchFactory = options.fetchFactory || fetch;
      const abortableFetchFactory = (url, init = {}) =>
        baseFetchFactory(url, { ...init, signal: reasonerController.signal });
      client = await clientFactory({
        routeId: route.id,
        tools: toolCatalog,
        instructions: actualBackendPrompt,
        apiKey: reasonerApiKey,
        fetchFactory: abortableFetchFactory,
        executeToolCall: executeAndCapture,
        onEvent: (event) => captureEvent({ ...event, stage: event.stage || "reasoner" }),
        now: clock,
      });
      await client?.ready;
      reasonerReady = true;
      providerReady = perceptionReady && reasonerReady;
      reasonerResult = sanitize(
        await withDeadline(
          client.submitFinalTranscript(submittedTranscript, {
            startMs: 0,
            endMs: Number(prepared.sentDurationMs.toFixed(3)),
            correlation: {
              fixtureId: loaded.fixture.fixtureId,
              sourceAudioSha256: loaded.audioSha256,
            },
            correlationId: `${loaded.fixture.fixtureId}:${route.id}:final`,
          }),
          {
            timeoutMs: reasonerTimeoutMs,
            code: "cascade_reasoner_timeout",
            label: "transcript cascade reasoner",
            onTimeout: () => {
              reasonerTimedOut = true;
              reasonerController.abort();
            },
          },
        ),
        secrets,
      );
    } else {
      await client.finishInput();
    }
    if (expectedCalls.length > 0 && committedResultsReturned < expectedCalls.length) {
      const timeoutMs = options.outcomeTimeoutMs ?? DEFAULT_OUTCOME_TIMEOUT_MS;
      await Promise.race([outcome, wait(timeoutMs)]);
    } else if ((expectedCommunicationContract?.minimumCount || 0) > 0) {
      const timeoutMs = options.communicationOutcomeTimeoutMs ?? DEFAULT_OUTCOME_TIMEOUT_MS;
      await Promise.race([communicationOutcome, wait(timeoutMs)]);
    } else if (expectedCalls.length === 0) {
      await wait(options.quietObservationMs ?? DEFAULT_QUIET_OBSERVATION_MS);
    }
    if (typeof client.waitForIdle === "function") {
      idleResult = sanitize(
        await client.waitForIdle({ timeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS }),
        secrets,
      );
    } else {
      idleResult = {
        drained: isCascade ? committedResultsReturned >= expectedCalls.length : true,
        timedOut: false,
        notSupported: true,
        ...(isCascade ? { finalTranscriptSubmissionAwaited: true } : {}),
      };
    }
  } catch (error) {
    status = "failed";
    errors.push({
      code: redactText(error?.code || "direct_runner_error", secrets, 128),
      message: redactText(error?.message || error, secrets, 1_024),
    });
  } finally {
    if (perceptionClient && !perceptionStopAttempted) {
      try {
        await finalizePerception();
      } catch (error) {
        perceptionController?.abort();
        perceptionClient.abort?.();
        perceptionCloseResult = {
          timedOut: true,
          error: redactText(error?.message || error, secrets, 1_024),
        };
        errors.push({ code: "perception_stop_failed", message: perceptionCloseResult.error });
        status = "failed";
      }
    } else if (perceptionClient && !perceptionCloseResult) {
      perceptionController?.abort();
      perceptionClient.abort?.();
    }
    if (client) {
      stopAttempted = true;
      try {
        stopResult = sanitize(
          await client.stop({
            timeoutMs: options.stopTimeoutMs ?? DEFAULT_FINALIZATION_TIMEOUT_MS,
          }),
          secrets,
        );
        if (stopResult?.closeObserved !== true && client.closed !== true) {
          physicalCloseWaitAttempted = true;
          const intervalMs = 50;
          const timeoutMs = options.physicalReleaseTimeoutMs ?? DEFAULT_PHYSICAL_RELEASE_TIMEOUT_MS;
          const attempts = Math.ceil(timeoutMs / intervalMs);
          for (let attempt = 0; attempt < attempts && client.closed !== true; attempt++) {
            await wait(intervalMs);
          }
        }
      } catch (error) {
        client.abort?.();
        stopResult = { timedOut: true, error: redactText(error?.message || error, secrets, 1_024) };
        errors.push({ code: "client_stop_failed", message: stopResult.error });
        status = "failed";
      }
    }
    reasonerController?.abort();
  }

  if (eventOverflow) {
    status = "failed";
    errors.push({
      code: "event_evidence_overflow",
      message: "Normalized provider output exceeded the bounded evidence envelope",
    });
  }
  const successful = executions.filter((entry) => entry.result?.mutationApplied === true);
  const applicationInjections = executions
    .filter((entry) => isRecord(entry.result?.applicationInjected))
    .map((entry) => ({
      callId: entry.call?.callId || null,
      fields: clone(entry.result.applicationInjected),
    }));
  const expectedOutcome = evaluateExpectedOutcome({
    expectedCalls,
    executions,
    returnedCommittedResults: committedResultsReturned,
    callAnchorTimings,
    enforceClockDeadlines: options.pace !== false,
  });
  const communicationObservation = normalizeCommunicationObservation(events, reasonerResult);
  const communicationEvaluation = evaluateExpectedCommunication({
    contract: expectedCommunicationContract,
    observation: communicationObservation,
    expectedOutcome,
    executions,
    expectedCalls,
  });
  const protocolFinalizationRequired = route.id === "openai-live-delegated";
  const protocolFinalized = protocolFinalizationRequired
    ? stopResult?.protocolFinalized === true
    : stopResult?.protocolFinalized !== false;
  const physicalCloseObserved = stopResult?.closeObserved === true || client?.closed === true;
  const perceptionCloseObserved = !isCascade || perceptionCloseLatched;
  const resourcesReleased = physicalCloseObserved && perceptionCloseObserved;
  const idleDrained =
    idleResult?.drained === true &&
    idleResult?.timedOut !== true &&
    perceptionIdleResult?.drained === true &&
    perceptionIdleResult?.timedOut !== true;
  // Some WebSocket implementations report their close event just after the
  // client's internal close wait returns. The runner performs its own bounded
  // physical-release wait above, so a later observed close completes Stop when
  // pending work drained and protocol finalization was already confirmed.
  const stopCompleted =
    Boolean(stopResult) && stopResult?.drained !== false && protocolFinalized && resourcesReleased;
  const cleanCompletion =
    providerReady &&
    perceptionFinalized &&
    errors.length === 0 &&
    expectedOutcome.matchesExpected &&
    communicationEvaluation.matchesExpected &&
    stopAttempted &&
    stopCompleted &&
    idleDrained &&
    protocolFinalized &&
    resourcesReleased;
  if (!cleanCompletion) {
    status = "failed";
    if (
      !expectedOutcome.matchesExpected &&
      !errors.some((error) => error.code === "expected_outcome_not_reached")
    ) {
      errors.push({ code: "expected_outcome_not_reached", message: expectedOutcome.reason });
    }
    if (
      !communicationEvaluation.matchesExpected &&
      !errors.some((error) => error.code === "communication_outcome_not_reached")
    ) {
      errors.push({
        code: "communication_outcome_not_reached",
        message: communicationEvaluation.reason,
      });
    }
    if (
      stopAttempted &&
      (!stopCompleted || !idleDrained || !protocolFinalized || !resourcesReleased) &&
      !errors.some((error) => error.code === "cleanup_incomplete")
    ) {
      errors.push({
        code: "cleanup_incomplete",
        message:
          "Direct provider cleanup did not prove idle drain, protocol finalization, and physical resource release.",
      });
    }
  } else {
    status = "completed";
  }
  const canonicalResult =
    successful.length === 0
      ? null
      : successful.length === 1
        ? clone(successful[0].result.result ?? null)
        : successful.map((entry) => ({
            name: entry.call?.name || null,
            result: clone(entry.result.result ?? null),
          }));
  const record = {
    schemaVersion: PAIRED_EVIDENCE_SCHEMA_VERSION,
    variantId: PAIRED_VARIANTS.DIRECT_API,
    runId: options.runId || `direct-${route.id}-${Date.now()}`,
    status,
    binding,
    perceptionBinding,
    input: {
      syntheticOnly: loaded.syntheticOnly,
      audioEvidenceClass: loaded.fixture.evidenceClass,
      hybridEvidence: loaded.hybridEvidence ? clone(loaded.hybridEvidence) : null,
      realHumanEvidence: loaded.realHumanEvidence ? clone(loaded.realHumanEvidence) : null,
      controlledSyntheticEvidence: loaded.controlledSyntheticEvidence
        ? clone(loaded.controlledSyntheticEvidence)
        : null,
      sourceAudioSha256: loaded.audioSha256,
      sourceAudioByteLength: loaded.audioBytes.length,
      sourceSampleRate: loaded.wav.sampleRate,
      declaredLeadingSilenceMs: loaded.leadInMs,
      leadingSilenceTreatment: prepared.leadingSilenceTreatment,
      removedSourceSamples: prepared.removedSourceSamples,
      sentSampleRate: boundRoute.inputSampleRate,
      sentPcmSha256: prepared.sentPcmSha256,
      sentPcmByteLength: prepared.bytes.length,
      sentDurationMs: Number(prepared.sentDurationMs.toFixed(3)),
      toolCatalogCount: toolCatalog.length,
      toolCatalogSha256: binding.toolCatalog.sha256,
      activeToolName,
      toolCatalogPassedToClientFactory: true,
      sourceAudioStartedAtMs: sourceStartedAtMs,
      sourceAudioFinishedAtMs: sourceFinishedAtMs,
      decisionAnchorSample,
      decisionAnchorDeadlineAtMs,
      decisionAnchorContainingChunkSentAtMs,
      callAnchorTimings: clone(callAnchorTimings),
      pacingMode: options.pace === false ? "unpaced" : "absolute_frame_end_sample_deadlines",
      frameDurationMs: directPcmFrameDurationMs(route.id, options.frameDurationMs),
      maximumDeadlineLatenessMs,
      sentChunkCount,
      perceptionModel: route.perceptionModel || null,
      reasonerModel: route.backendModel || null,
      reasonerTimeoutMs,
      reasonerTimeoutRequestedMs,
      reasonerTimeoutEffectiveMs,
      perceptionConfigurationSha256: perceptionBinding?.sha256 || null,
      perceptionPromptDisposition: perceptionBinding?.prompt.disposition || null,
      applicationContext: {
        assistantAlias: fixtureMeetingContext.assistantAlias || null,
        activeMeetingRole: fixtureMeetingContext.activeMeetingRole || null,
      },
      expectedCommunication: expectedCommunicationContract,
    },
    output: {
      heardTranscript: submittedTranscript || transcriptFrom(events),
      transcriptSubmittedToReasoner: submittedTranscript,
      reasonerResult,
      rawToolCalls: rawToolCallsFrom(events),
      applicationInjections,
      canonicalResult,
      visibleOutput: null,
      errors,
      latency: calculateLatency({
        events,
        sourceStartedAtMs,
        sourceFinishedAtMs,
        decisionAnchorDeadlineAtMs,
        expectedCalls,
        executions,
        communicationFirstAtMs: communicationObservation.firstAtMs,
      }),
      perCallLatency: calculatePerCallLatency({
        events,
        callAnchorTimings,
        expectedCalls,
        executions,
      }),
      events,
      toolExecutions: executions,
      inertState: typeof inert.snapshot === "function" ? inert.snapshot() : null,
      expectedOutcome,
      communication: communicationEvaluation,
    },
    cleanup: {
      stopAttempted,
      stopCompleted,
      idleDrained,
      protocolFinalizationRequired,
      protocolFinalized,
      physicalCloseObserved,
      resourcesReleased,
      physicalCloseWaitAttempted,
      detail: stopResult,
      idleDetail: idleResult,
      perception: {
        required: isCascade,
        stopAttempted: perceptionStopAttempted,
        ready: perceptionReady,
        setupTimedOut: perceptionSetupTimedOut,
        finalized: perceptionFinalized,
        closeObserved: perceptionCloseObserved,
        closeDetail: perceptionCloseDetail,
        detail: perceptionCloseResult,
        idleDetail: perceptionIdleResult,
      },
      reasoner: {
        required: isCascade,
        ready: reasonerReady,
        timedOut: reasonerTimedOut,
        timeoutMs: reasonerTimeoutMs,
        timeoutRequestedMs: reasonerTimeoutRequestedMs,
        timeoutEffectiveMs: reasonerTimeoutEffectiveMs,
      },
    },
    evidence: {
      claims: {
        googleMeetTested: false,
        productionExtensionTested: false,
        providerTested: providerReady,
      },
      inputPath: "direct_pcm_stream",
    },
    acceptance: {
      pass: false,
      reason:
        "Direct-audio provider execution is a diagnostic control and cannot satisfy UN-007 acceptance.",
    },
  };
  assertNoSecret(record, secrets);
  return record;
}

export async function writeDirectDiagnosticEvidence({
  projectRoot = DEFAULT_PROJECT_ROOT,
  outputPath,
  record,
} = {}) {
  const root = path.resolve(projectRoot);
  const resolved = resolveProjectPath(root, outputPath, "outputPath");
  if (!resolved.relative.startsWith(".local/evidence/")) {
    fail("direct diagnostic output must stay under .local/evidence");
  }
  await mkdir(path.dirname(resolved.absolute), { recursive: true });
  await writeFile(resolved.absolute, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return resolved.relative;
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) fail(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`--${key} requires a value`);
    if (Object.hasOwn(args, key)) fail(`--${key} may be supplied only once`);
    args[key] = value;
  }
  return args;
}

export const HELP = `UsefulNote paired direct-audio diagnostic

This command makes one bounded paid route run and writes synthetic-only evidence.
Transcript cascades use one streaming STT connection followed by one bounded
gpt-5.5 Responses reasoner sequence:

  .\\.tools\\node-v22.23.2-win-x64\\node.exe tools/meeting-eval/direct-audio-diagnostic.mjs --confirm-paid-live UN-007 --route openai-live-delegated --fixture tools/meeting-eval/fixtures/natural-named-action-meeting-v2.json --task general-companion --output .local/evidence/UN-007-paired/gpt-live-1-action-direct.json

The route must be one of the approved direct-live or transcript-cascade candidates.
The source WAV is SHA-checked against the canonical fixture, only its declared leading
silence is removed, and the remaining PCM is streamed at the route's exact sample rate
in real time. Transcript cascades finalize perception before invoking the common gpt-5.5
reasoner. This direct run is diagnostic only and never replaces real Meet evidence.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args["confirm-paid-live"] !== "UN-007") {
    fail("live provider execution requires --confirm-paid-live UN-007");
  }
  if (args.task !== "general-companion") {
    fail("the standalone CLI requires --task general-companion");
  }
  const route = ACTION_ROUTE_SPECS[args.route];
  if (!route || !PAIRED_AUDIO_ROUTES.includes(route.id)) fail("unsupported paired-audio route");
  const fixturePath = args.fixture;
  const outputPath = args.output;
  if (!fixturePath || !outputPath) fail("--fixture and --output are required");
  const keyPath = resolveProjectPath(DEFAULT_PROJECT_ROOT, route.credentialPath, "credentialPath");
  let apiKey = (await readFile(keyPath.absolute, "utf8")).trim();
  if (!apiKey) fail("provider credential is empty");
  const reasonerPath =
    route.reasonerCredentialPath ||
    (route.kind === "transcript-cascade" ? route.credentialPath : null);
  let reasonerApiKey = null;
  if (reasonerPath) {
    const resolvedReasoner = resolveProjectPath(
      DEFAULT_PROJECT_ROOT,
      reasonerPath,
      "reasonerCredentialPath",
    );
    reasonerApiKey = (await readFile(resolvedReasoner.absolute, "utf8")).trim();
    if (!reasonerApiKey) fail("reasoner credential is empty");
  }
  try {
    const { createProviderWebSocketFactory } = await import("../action-eval/sidecar/server.mjs");
    const loaded = await loadApprovedDirectFixture({ fixturePath });
    const record = await runDirectAudioDiagnostic({
      routeId: route.id,
      fixturePath,
      toolCatalog: GENERAL_MEETING_TOOL_CATALOG,
      prompt: GENERAL_MEETING_COMPANION_PROMPT,
      promptSource:
        "tools/action-eval/general-meeting-companion.mjs#GENERAL_MEETING_COMPANION_PROMPT",
      apiKey,
      reasonerApiKey,
      websocketFactory: createProviderWebSocketFactory(),
    });
    const written = await writeDirectDiagnosticEvidence({ outputPath, record });
    process.stdout.write(
      `${JSON.stringify({
        stage: "direct_diagnostic_written",
        routeId: route.id,
        primaryModel: route.frontendModel || route.model || route.perceptionModel,
        fixtureId: loaded.fixture.fixtureId,
        bindingSha256: record.binding.sha256,
        status: record.status,
        outputPath: written,
      })}\n`,
    );
    process.exitCode = record.status === "completed" ? 0 : 1;
  } finally {
    apiKey = "";
    reasonerApiKey = "";
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  if (process.argv.includes("--help")) {
    process.stdout.write(HELP);
  } else {
    await main().catch((error) => {
      process.stderr.write(
        `${JSON.stringify({ stage: "direct_diagnostic_failed", error: redactText(error?.message || error, []) })}\n`,
      );
      process.exitCode = 1;
    });
  }
}
