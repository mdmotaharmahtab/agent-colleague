/* global Buffer, process */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PAIRED_EVIDENCE_SCHEMA_VERSION,
  PAIRED_VARIANTS,
  canonicalJson,
  evaluatePairedExperiment,
  sha256Value,
  validatePairedVariant,
} from "./paired-evidence.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_PROJECT_ROOT = path.resolve(path.dirname(MODULE_PATH), "../..");
const SHA256 = /^[a-f0-9]{64}$/;
const SOURCE_MARKER = /^sha256:[a-f0-9]{64}$/;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 24 * 1024 * 1024;
const MAX_CHAT_MESSAGES = 16;
const MAX_EVENTS = 4_096;
const SENSITIVE_KEY =
  /(?:api[_-]?key|authorization|bearer|credential|secret|access[_-]?token|password|cookie)/i;
const MEETING_ID_KEY = /^(?:meeting|meet)(?:url|code|id)$/i;
const MEET_URL = /https?:\/\/(?:www\.)?meet\.google\.com\//i;
const MEET_CODE = /\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i;
const CREDENTIAL_VALUE =
  /(?:\bBearer\s+\S+|\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}|\bAIzaSy[A-Za-z0-9_-]{20,}|\bdg_[A-Za-z0-9_-]{12,})/;

export class RealMeetPairedEvidenceError extends Error {
  constructor(message) {
    super(message);
    this.name = "RealMeetPairedEvidenceError";
  }
}

function fail(message) {
  throw new RealMeetPairedEvidenceError(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function requireRecord(value, label) {
  if (!isRecord(value)) fail(`${label} must be an object`);
  return value;
}

function requireBoolean(value, label, expected = undefined) {
  if (typeof value !== "boolean") fail(`${label} must be boolean`);
  if (expected !== undefined && value !== expected) fail(`${label} must be ${expected}`);
  return value;
}

function requireString(value, label, maximum = 1_024) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > maximum) {
    fail(`${label} must be a non-empty trimmed string of at most ${maximum} characters`);
  }
  return value;
}

function requireSha(value, label) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    fail(`${label} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function requirePositiveInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    fail(`${label} must be a positive integer`);
  }
  return value;
}

function requireFinite(value, label, { positive = false, nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (!Number.isFinite(value) || value < 0 || (positive && value <= 0)) {
    fail(`${label} must be ${positive ? "positive" : "non-negative"} and finite`);
  }
  return value;
}

function assertSafeEvidenceValue(value, label = "observation", depth = 0) {
  if (depth > 16) fail(`${label} exceeds the maximum nesting depth`);
  if (typeof value === "string") {
    if (MEET_URL.test(value) || MEET_CODE.test(value)) {
      fail(`${label} must not persist a Google Meet URL or meeting code`);
    }
    if (CREDENTIAL_VALUE.test(value)) fail(`${label} must not contain a credential`);
    return;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      assertSafeEvidenceValue(item, `${label}[${index}]`, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) fail(`${label} contains an unsupported value`);
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) fail(`${label}.${key} is a credential-bearing field`);
    if (MEETING_ID_KEY.test(key)) fail(`${label}.${key} may persist a meeting identifier`);
    assertSafeEvidenceValue(child, `${label}.${key}`, depth + 1);
  }
}

function slash(value) {
  return value.replaceAll(path.sep, "/");
}

function localEvidencePath(projectRoot, candidate, label) {
  if (typeof candidate !== "string" || !candidate || path.isAbsolute(candidate)) {
    fail(`${label} must be a project-relative path`);
  }
  const absolute = path.resolve(projectRoot, candidate);
  const relative = slash(path.relative(projectRoot, absolute));
  if (relative.startsWith("../") || path.isAbsolute(relative))
    fail(`${label} escapes project root`);
  if (!relative.startsWith(".local/evidence/")) {
    fail(`${label} must stay under .local/evidence`);
  }
  if (MEET_CODE.test(relative) || MEET_URL.test(relative)) {
    fail(`${label} must not persist a meeting URL or code`);
  }
  return { absolute, relative };
}

function requireArray(value, label, maximum) {
  if (!Array.isArray(value) || value.length > maximum) {
    fail(`${label} must be an array of at most ${maximum} items`);
  }
  return value;
}

function exactEqual(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function validateAvailability(value, label, observedValue, unavailableValue) {
  requireRecord(value, label);
  const available = requireBoolean(value.available, `${label}.available`);
  if (available) {
    if (value.reason !== null) fail(`${label}.reason must be null when data is available`);
    if (observedValue === unavailableValue) fail(`${label} marks unavailable data as available`);
  } else {
    requireString(value.reason, `${label}.reason`, 256);
    if (!exactEqual(observedValue, unavailableValue)) {
      fail(`${label} unavailable data must use its explicit empty representation`);
    }
  }
  return { available, reason: value.reason };
}

function validateExpectedOutcome(value, directOutcome) {
  requireRecord(value, "observation.output.expectedOutcome");
  for (const key of [
    "expectedCallCount",
    "committedCallCount",
    "returnedResultCount",
    "rejectedCallCount",
  ]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) {
      fail(`observation.output.expectedOutcome.${key} must be a non-negative integer`);
    }
  }
  requireBoolean(
    value.unexpectedCallAfterCompletion,
    "expectedOutcome.unexpectedCallAfterCompletion",
  );
  requireBoolean(value.matchesExpected, "expectedOutcome.matchesExpected", true);
  requireString(value.reason, "expectedOutcome.reason", 256);
  if (!exactEqual(value, directOutcome)) {
    fail("real-Meet expected-outcome counters must exactly match the validated direct control");
  }
  return clone(value);
}

function validateLatency(value) {
  requireRecord(value, "observation.output.latency");
  if (!Object.hasOwn(value, "decisionPointToCommitMs")) {
    fail("observation.output.latency.decisionPointToCommitMs is required");
  }
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    requireString(key, "latency key", 96);
    result[key] = requireFinite(item, `observation.output.latency.${key}`, { nullable: true });
  }
  if (!Number.isFinite(result.decisionPointToCommitMs)) {
    fail("observation.output.latency.decisionPointToCommitMs must be available for a passing run");
  }
  return result;
}

function validateChat(value) {
  requireRecord(value, "observation.chat");
  requireBoolean(value.observationCompleted, "observation.chat.observationCompleted", true);
  const expected = requireArray(
    value.expectedMessages,
    "observation.chat.expectedMessages",
    MAX_CHAT_MESSAGES,
  ).map((text, index) => requireString(text, `observation.chat.expectedMessages[${index}]`, 2_048));
  if (expected.length < 1) fail("a passing real-Meet observation must include visible chat output");
  const observed = requireArray(
    value.observedMessages,
    "observation.chat.observedMessages",
    MAX_CHAT_MESSAGES,
  ).map((entry, index) => {
    requireRecord(entry, `observation.chat.observedMessages[${index}]`);
    return {
      text: requireString(entry.text, `observation.chat.observedMessages[${index}].text`, 2_048),
      independentlyObservedInMeetDom: requireBoolean(
        entry.independentlyObservedInMeetDom,
        `observation.chat.observedMessages[${index}].independentlyObservedInMeetDom`,
        true,
      ),
      outsideExtensionPanel: requireBoolean(
        entry.outsideExtensionPanel,
        `observation.chat.observedMessages[${index}].outsideExtensionPanel`,
        true,
      ),
    };
  });
  if (
    !exactEqual(
      expected,
      observed.map((entry) => entry.text),
    )
  ) {
    fail("observed Meet-chat messages must exactly equal the expected messages in order");
  }
  return { observationCompleted: true, expectedMessages: expected, observedMessages: observed };
}

function validateObservationAgainstDirect(observation, direct) {
  requireRecord(observation, "observation");
  if (observation.schemaVersion !== 1) fail("observation.schemaVersion must be 1");
  assertSafeEvidenceValue(observation);
  const runId = requireString(observation.runId, "observation.runId", 160);

  const binding = requireRecord(observation.binding, "observation.binding");
  if (binding.fixtureId !== direct.binding.fixture.id)
    fail("observation fixtureId binding mismatch");
  if (binding.fixtureSha256 !== direct.binding.fixture.sha256) {
    fail("observation fixture SHA-256 binding mismatch");
  }
  if (binding.sourceAudioSha256 !== direct.binding.sourceAudio.sha256) {
    fail("observation source WAV SHA-256 binding mismatch");
  }

  const host = requireRecord(observation.host, "observation.host");
  requireBoolean(host.authenticated, "observation.host.authenticated", true);
  requireBoolean(host.signedIn, "observation.host.signedIn", true);
  requireBoolean(host.hostControlsObserved, "observation.host.hostControlsObserved", true);
  if (host.meetRole !== "host") fail("observation.host.meetRole must be host");
  requireString(host.browserProfileRole, "observation.host.browserProfileRole", 160);

  const extension = requireRecord(observation.extension, "observation.extension");
  requireBoolean(extension.productionExtension, "observation.extension.productionExtension", true);
  requireBoolean(
    extension.visibleStartObserved,
    "observation.extension.visibleStartObserved",
    true,
  );
  requireBoolean(extension.visibleStopObserved, "observation.extension.visibleStopObserved", true);
  if (
    typeof extension.loadedSourceMarker !== "string" ||
    !SOURCE_MARKER.test(extension.loadedSourceMarker)
  ) {
    fail("observation.extension.loadedSourceMarker must be an exact sha256: marker");
  }

  const speaker = requireRecord(observation.speaker, "observation.speaker");
  if (speaker.role !== "controlled_remote_participant") {
    fail("observation.speaker.role must be controlled_remote_participant");
  }
  if (speaker.sourceAudioSha256 !== direct.binding.sourceAudio.sha256) {
    fail("controlled speaker source WAV SHA-256 binding mismatch");
  }
  requireBoolean(speaker.playbackStarted, "observation.speaker.playbackStarted", true);
  requireBoolean(speaker.playbackCompleted, "observation.speaker.playbackCompleted", true);
  requireFinite(speaker.playbackDurationMs, "observation.speaker.playbackDurationMs", {
    positive: true,
  });
  requireBoolean(speaker.released, "observation.speaker.released", true);

  const remotePcm = requireRecord(observation.remotePcm, "observation.remotePcm");
  if (remotePcm.format !== "pcm_s16le_mono") {
    fail("observation.remotePcm.format must be pcm_s16le_mono");
  }
  requireBoolean(remotePcm.captureCompleted, "observation.remotePcm.captureCompleted", true);
  requireSha(remotePcm.sha256, "observation.remotePcm.sha256");
  const sampleRate = requirePositiveInteger(
    remotePcm.sampleRate,
    "observation.remotePcm.sampleRate",
  );
  if (sampleRate !== direct.binding.route.descriptor.inputSampleRate) {
    fail("remote PCM sample rate must match the paired route input sample rate");
  }
  const byteLength = requirePositiveInteger(
    remotePcm.byteLength,
    "observation.remotePcm.byteLength",
    128 * 1024 * 1024,
  );
  if (byteLength % 2 !== 0) fail("remote PCM byte length must contain complete 16-bit samples");
  const durationMs = requireFinite(remotePcm.durationMs, "observation.remotePcm.durationMs", {
    positive: true,
  });
  const durationFromBytes = (byteLength / 2 / sampleRate) * 1_000;
  if (Math.abs(durationMs - durationFromBytes) > Math.max(1, 1_000 / sampleRate)) {
    fail("remote PCM duration is inconsistent with its mono PCM16 byte length and sample rate");
  }
  if (remotePcm.leadingSilenceTreatment !== "preserved_in_meet_playback_and_remote_capture") {
    fail(
      "observation.remotePcm.leadingSilenceTreatment must document preserved Meet playback silence",
    );
  }

  const chat = validateChat(observation.chat);
  const output = requireRecord(observation.output, "observation.output");
  const heardTranscript = output.heardTranscript;
  if (
    heardTranscript !== null &&
    (typeof heardTranscript !== "string" || heardTranscript.length > 65_536)
  ) {
    fail("observation.output.heardTranscript must be null or bounded text");
  }
  const heardTranscriptAvailability = validateAvailability(
    output.heardTranscriptAvailability,
    "observation.output.heardTranscriptAvailability",
    heardTranscript,
    null,
  );
  if (heardTranscriptAvailability.available) {
    requireString(heardTranscript, "observation.output.heardTranscript", 65_536);
  }
  const rawToolCalls = requireArray(output.rawToolCalls, "observation.output.rawToolCalls", 128);
  const rawToolCallsAvailability = validateAvailability(
    output.rawToolCallsAvailability,
    "observation.output.rawToolCallsAvailability",
    rawToolCalls,
    [],
  );
  const expectedOutcome = validateExpectedOutcome(
    output.expectedOutcome,
    direct.output.expectedOutcome,
  );
  if (
    rawToolCallsAvailability.available &&
    rawToolCalls.length < expectedOutcome.expectedCallCount
  ) {
    fail("available raw tool-call evidence is missing an expected call");
  }
  const applicationInjections = clone(
    requireArray(output.applicationInjections, "observation.output.applicationInjections", 128),
  );
  if (applicationInjections.length !== expectedOutcome.committedCallCount) {
    fail("application injection count must equal the committed expected-outcome count");
  }
  if (!exactEqual(output.canonicalResult, direct.output.canonicalResult)) {
    fail("real-Meet canonical inert result must exactly match the validated direct control");
  }
  const errors = clone(requireArray(output.errors, "observation.output.errors", 128));
  if (errors.length !== 0)
    fail("a strengthened passing real-Meet observation cannot contain errors");
  const events = clone(requireArray(output.events, "observation.output.events", MAX_EVENTS));
  const latency = validateLatency(output.latency);

  const providerSession = requireRecord(observation.providerSession, "observation.providerSession");
  requireBoolean(
    providerSession.providerTested,
    "observation.providerSession.providerTested",
    true,
  );
  requireBoolean(providerSession.stopped, "observation.providerSession.stopped", true);
  requireBoolean(providerSession.drained, "observation.providerSession.drained", true);
  requireBoolean(
    providerSession.communicationsDrained,
    "observation.providerSession.communicationsDrained",
    true,
  );
  const protocolFinalizationRequired = requireBoolean(
    providerSession.protocolFinalizationRequired,
    "observation.providerSession.protocolFinalizationRequired",
  );
  const protocolFinalized = requireBoolean(
    providerSession.protocolFinalized,
    "observation.providerSession.protocolFinalized",
  );
  if (protocolFinalizationRequired && !protocolFinalized) {
    fail("required provider protocol finalization was not observed");
  }
  requireBoolean(
    providerSession.physicalCloseObserved,
    "observation.providerSession.physicalCloseObserved",
    true,
  );

  const listenerBridge = requireRecord(observation.listenerBridge, "observation.listenerBridge");
  requireBoolean(
    listenerBridge.cleanupRequested,
    "observation.listenerBridge.cleanupRequested",
    true,
  );
  requireBoolean(listenerBridge.cleaned, "observation.listenerBridge.cleaned", true);
  requireBoolean(
    listenerBridge.backgroundRegistrationReleased,
    "observation.listenerBridge.backgroundRegistrationReleased",
    true,
  );

  const screenshot = requireRecord(observation.screenshot, "observation.screenshot");
  requireSha(screenshot.sha256, "observation.screenshot.sha256");
  requireBoolean(
    screenshot.chatMessagesVisible,
    "observation.screenshot.chatMessagesVisible",
    true,
  );
  requireBoolean(
    screenshot.extensionStateVisible,
    "observation.screenshot.extensionStateVisible",
    true,
  );
  requireBoolean(
    screenshot.meetingIdentityRedacted,
    "observation.screenshot.meetingIdentityRedacted",
    true,
  );

  return {
    schemaVersion: 1,
    runId,
    binding: {
      fixtureId: binding.fixtureId,
      fixtureSha256: binding.fixtureSha256,
      sourceAudioSha256: binding.sourceAudioSha256,
    },
    host: clone(host),
    extension: clone(extension),
    speaker: clone(speaker),
    remotePcm: clone(remotePcm),
    chat,
    output: {
      heardTranscript,
      heardTranscriptAvailability,
      rawToolCalls: clone(rawToolCalls),
      rawToolCallsAvailability,
      applicationInjections,
      canonicalResult: clone(output.canonicalResult),
      expectedOutcome,
      errors,
      events,
      latency,
    },
    providerSession: clone(providerSession),
    listenerBridge: clone(listenerBridge),
    screenshot: clone(screenshot),
  };
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Strengthen one successful direct control with separately observed real-Meet
 * proof. The observation supplies every production fact; nothing is copied
 * from the direct run except the immutable binding and expected inert oracle.
 */
export async function createRealMeetPairedEvidence({
  directApi,
  observation,
  projectRoot = DEFAULT_PROJECT_ROOT,
  readArtifact = readFile,
} = {}) {
  const direct = validatePairedVariant(directApi);
  if (direct.variantId !== PAIRED_VARIANTS.DIRECT_API || direct.status !== "completed") {
    fail("directApi must be a completed validated direct_api_diagnostic variant");
  }
  if (!direct.output.expectedOutcome.matchesExpected || !direct.cleanup.resourcesReleased) {
    fail("directApi must have the exact expected inert outcome and complete cleanup");
  }
  const observed = validateObservationAgainstDirect(observation, direct);
  const screenshotPath = localEvidencePath(
    path.resolve(projectRoot),
    observed.screenshot.path,
    "observation.screenshot.path",
  );
  const screenshotBytes = await readArtifact(screenshotPath.absolute);
  if (!Buffer.isBuffer(screenshotBytes) && !(screenshotBytes instanceof Uint8Array)) {
    fail("screenshot reader must return bytes");
  }
  if (!screenshotBytes.byteLength || screenshotBytes.byteLength > MAX_SCREENSHOT_BYTES) {
    fail(`screenshot must contain 1 through ${MAX_SCREENSHOT_BYTES} bytes`);
  }
  if (sha256Bytes(screenshotBytes) !== observed.screenshot.sha256) {
    fail("screenshot SHA-256 does not match its observed artifact");
  }
  observed.screenshot.path = screenshotPath.relative;

  const visibleMessages = observed.chat.observedMessages.map((entry) => entry.text);
  const realMeet = {
    schemaVersion: PAIRED_EVIDENCE_SCHEMA_VERSION,
    variantId: PAIRED_VARIANTS.REAL_MEET,
    runId: observed.runId,
    status: "completed",
    binding: clone(direct.binding),
    input: {
      syntheticOnly: false,
      sourceAudioSha256: direct.binding.sourceAudio.sha256,
      declaredLeadingSilenceMs: direct.binding.sourceAudio.declaredLeadingSilenceMs,
      leadingSilenceTreatment: observed.remotePcm.leadingSilenceTreatment,
      sentSampleRate: observed.remotePcm.sampleRate,
      sentPcmSha256: observed.remotePcm.sha256,
      sentPcmByteLength: observed.remotePcm.byteLength,
      sentDurationMs: observed.remotePcm.durationMs,
      transport: "remote_participant_audio_through_google_meet",
    },
    output: {
      heardTranscript: observed.output.heardTranscript,
      rawToolCalls: observed.output.rawToolCalls,
      applicationInjections: observed.output.applicationInjections,
      canonicalResult: observed.output.canonicalResult,
      visibleOutput: visibleMessages.join("\n"),
      errors: observed.output.errors,
      latency: observed.output.latency,
      events: observed.output.events,
      expectedOutcome: observed.output.expectedOutcome,
      availability: {
        heardTranscript: observed.output.heardTranscriptAvailability,
        rawToolCalls: observed.output.rawToolCallsAvailability,
      },
    },
    cleanup: {
      stopAttempted: observed.extension.visibleStopObserved,
      stopCompleted: observed.providerSession.stopped,
      idleDrained:
        observed.providerSession.drained && observed.providerSession.communicationsDrained,
      protocolFinalizationRequired: observed.providerSession.protocolFinalizationRequired,
      protocolFinalized: observed.providerSession.protocolFinalized,
      physicalCloseObserved: observed.providerSession.physicalCloseObserved,
      resourcesReleased:
        observed.providerSession.physicalCloseObserved &&
        observed.listenerBridge.cleaned &&
        observed.listenerBridge.backgroundRegistrationReleased &&
        observed.speaker.released,
      listenerBridge: observed.listenerBridge,
      speakerReleased: observed.speaker.released,
    },
    evidence: {
      claims: {
        googleMeetTested: true,
        productionExtensionTested: true,
        providerTested: observed.providerSession.providerTested,
      },
      inputPath: "remote_participant_audio",
      realMeet: {
        host: observed.host,
        extension: observed.extension,
        sourceBinding: observed.binding,
        speaker: observed.speaker,
        remotePcm: observed.remotePcm,
        chat: observed.chat,
        providerSession: observed.providerSession,
        listenerBridge: observed.listenerBridge,
        screenshot: observed.screenshot,
        proofSha256: null,
      },
    },
    acceptance: {
      pass: true,
      reason:
        "The bound authenticated real-Meet production extension reached the exact inert outcome, exposed exact Meet-chat output, and released provider, bridge, and speaker resources.",
    },
  };
  const proofWithoutDigest = clone(realMeet.evidence.realMeet);
  delete proofWithoutDigest.proofSha256;
  realMeet.evidence.realMeet.proofSha256 = sha256Value(proofWithoutDigest);
  assertSafeEvidenceValue(realMeet, "realMeet");
  validatePairedVariant(realMeet);
  const evaluation = evaluatePairedExperiment({ realMeet, directApi: direct });
  if (!evaluation.acceptance.pass) fail("the strengthened paired evaluation did not pass");
  return { realMeet, evaluation };
}

async function readJsonFile(file, label) {
  const bytes = await readFile(file);
  if (!bytes.length || bytes.length > MAX_JSON_BYTES) {
    fail(`${label} must contain 1 through ${MAX_JSON_BYTES} bytes`);
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`${label} must contain valid JSON`);
  }
}

async function writeNewJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

export async function runRealMeetPairedEvidenceAdapter(
  {
    projectRoot = DEFAULT_PROJECT_ROOT,
    directPath,
    observationPath,
    realOutputPath,
    evaluationOutputPath,
  } = {},
  injected = {},
) {
  const root = path.resolve(projectRoot);
  const directFile = localEvidencePath(root, directPath, "directPath");
  const observationFile = localEvidencePath(root, observationPath, "observationPath");
  const realOutputFile = localEvidencePath(root, realOutputPath, "realOutputPath");
  const evaluationOutputFile = localEvidencePath(
    root,
    evaluationOutputPath,
    "evaluationOutputPath",
  );
  if (realOutputFile.absolute === evaluationOutputFile.absolute) {
    fail("real and evaluation outputs must use different paths");
  }
  const readJson = injected.readJson || readJsonFile;
  const writeJson = injected.writeJson || writeNewJson;
  const directApi = await readJson(directFile.absolute, "direct evidence");
  const observation = await readJson(observationFile.absolute, "real-Meet observation");
  const { realMeet, evaluation } = await createRealMeetPairedEvidence({
    directApi,
    observation,
    projectRoot: root,
    readArtifact: injected.readArtifact || readFile,
  });
  await writeJson(realOutputFile.absolute, realMeet);
  await writeJson(evaluationOutputFile.absolute, evaluation);
  return {
    stage: "real_meet_paired_evidence_written",
    runId: realMeet.runId,
    routeId: evaluation.routeId,
    fixtureId: evaluation.fixtureId,
    bindingSha256: evaluation.bindingSha256,
    extensionSourceMarker: realMeet.evidence.realMeet.extension.loadedSourceMarker,
    realOutputPath: realOutputFile.relative,
    evaluationOutputPath: evaluationOutputFile.relative,
    acceptancePass: evaluation.acceptance.pass,
  };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) fail(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`--${key} requires a value`);
    if (Object.hasOwn(result, key)) fail(`--${key} may be supplied only once`);
    result[key] = value;
  }
  return result;
}

export const HELP = `UsefulNote real-Meet paired evidence adapter

This command performs no browser or provider calls. It strengthens an already
observed production run and compares it with an existing bound direct control:

  .\\.tools\\node-v22.23.2-win-x64\\node.exe tools/meeting-eval/real-meet-paired-evidence.mjs --direct .local/evidence/UN-007-paired/direct.json --observation .local/evidence/UN-007-paired/meet-observation.json --real-output .local/evidence/UN-007-paired/real-meet.json --evaluation-output .local/evidence/UN-007-paired/evaluation.json
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const key of ["direct", "observation", "real-output", "evaluation-output"]) {
    if (!args[key]) fail(`--${key} is required`);
  }
  const summary = await runRealMeetPairedEvidenceAdapter({
    directPath: args.direct,
    observationPath: args.observation,
    realOutputPath: args["real-output"],
    evaluationOutputPath: args["evaluation-output"],
  });
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  if (process.argv.includes("--help")) {
    process.stdout.write(HELP);
  } else {
    await main().catch((error) => {
      process.stderr.write(
        `${JSON.stringify({ stage: "real_meet_paired_evidence_failed", error: error.message })}\n`,
      );
      process.exitCode = 1;
    });
  }
}
