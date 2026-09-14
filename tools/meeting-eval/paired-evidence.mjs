import { createHash } from "node:crypto";

export const PAIRED_EVIDENCE_SCHEMA_VERSION = 1;
export const PAIRED_VARIANTS = Object.freeze({
  REAL_MEET: "real_meet_e2e",
  DIRECT_API: "direct_api_diagnostic",
});

const SHA256 = /^[a-f0-9]{64}$/;
const VARIANT_IDS = new Set(Object.values(PAIRED_VARIANTS));
const MAX_PROMPT_CHARACTERS = 32_768;
const MAX_EVENTS = 4_096;
const MAX_ERRORS = 128;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class PairedEvidenceError extends Error {
  constructor(message) {
    super(message);
    this.name = "PairedEvidenceError";
  }
}

function fail(message) {
  throw new PairedEvidenceError(message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  fail("Evidence contains a value that cannot be canonicalized");
}

export function sha256Value(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function sha256Text(value) {
  if (typeof value !== "string") fail("SHA-256 text input must be a string");
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requireString(value, label, maximum = 512) {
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

function requireFinite(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (!Number.isFinite(value) || value < 0) {
    fail(`${label} must be a non-negative finite number${nullable ? " or null" : ""}`);
  }
  return value;
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") fail(`${label} must be boolean`);
  return value;
}

function requireInteger(value, label, maximum = 128) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    fail(`${label} must be an integer from 0 through ${maximum}`);
  }
  return value;
}

function realIsoDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function meetingContext(value) {
  if (!isRecord(value)) fail("meetingContext is required");
  if (!realIsoDate(value.meetingDate)) fail("meetingContext.meetingDate must be a real ISO date");
  if (
    !Array.isArray(value.participantNames) ||
    value.participantNames.length < 1 ||
    value.participantNames.length > 32
  ) {
    fail("meetingContext.participantNames must contain 1 through 32 names");
  }
  const participantNames = value.participantNames.map((name, index) =>
    requireString(name, `meetingContext.participantNames[${index}]`, 80),
  );
  if (new Set(participantNames).size !== participantNames.length) {
    fail("meetingContext participant names must be unique");
  }
  const semantic = { meetingDate: value.meetingDate, participantNames };
  return {
    source: requireString(value.source, "meetingContext.source", 512),
    ...semantic,
    sha256: sha256Value(semantic),
  };
}

function promptRecord(text, source, label) {
  const promptText = requireString(text, label, MAX_PROMPT_CHARACTERS);
  return {
    source: requireString(source, `${label}Source`, 512),
    text: promptText,
    sha256: sha256Text(promptText),
  };
}

function routeDescriptor(spec) {
  if (!isRecord(spec)) fail("route spec must be an object");
  const id = requireString(spec.id, "route.id", 128);
  const provider = requireString(spec.provider, "route.provider", 64);
  const model = spec.frontendModel || spec.model || spec.primaryModel;
  requireString(model, "route primary model", 128);
  return {
    id,
    provider,
    kind: requireString(spec.kind, "route.kind", 64),
    primaryModel: model,
    backendModel: typeof spec.backendModel === "string" ? spec.backendModel : null,
    transcriptModel: typeof spec.transcriptModel === "string" ? spec.transcriptModel : null,
    inputFormat: requireString(spec.inputFormat, "route.inputFormat", 64),
    inputSampleRate: requireFinite(spec.inputSampleRate, "route.inputSampleRate"),
    functionMode: requireString(spec.functionMode, "route.functionMode", 64),
  };
}

/**
 * Make the immutable shared binding embedded independently in both experiment
 * variants. Prompt text is retained because these fixtures are synthetic and
 * the exact model input must remain inspectable; credentials are never accepted.
 */
function toolCatalog(tools, fallbackTool) {
  const values = Array.isArray(tools) ? tools : fallbackTool ? [fallbackTool] : null;
  if (
    !values ||
    values.length < 1 ||
    values.length > 64 ||
    values.some((tool) => !isRecord(tool))
  ) {
    fail("tool catalog must contain 1 through 64 tool schemas");
  }
  const schemas = clone(values);
  const names = schemas.map((tool, index) => requireString(tool.name, `tools[${index}].name`, 128));
  if (new Set(names).size !== names.length) fail("tool catalog names must be unique");
  return { names, schemas, sha256: sha256Value(schemas) };
}

export function createPairedBinding({
  fixture,
  sourceAudio,
  prompt,
  promptSource,
  backendPrompt,
  backendPromptSource,
  meetingContext: suppliedMeetingContext,
  route,
  tools,
  tool,
}) {
  if (!isRecord(fixture)) fail("fixture binding is required");
  if (!isRecord(sourceAudio)) fail("sourceAudio binding is required");
  const descriptor = routeDescriptor(route);
  const catalog = toolCatalog(tools, tool);
  const context = meetingContext(suppliedMeetingContext);
  const frontend = promptRecord(prompt, promptSource, "prompt");
  const backend = descriptor.backendModel
    ? promptRecord(backendPrompt, backendPromptSource, "backendPrompt")
    : null;
  if (
    descriptor.id === "openai-live-delegated" &&
    (frontend.text !== backend?.text || frontend.sha256 !== backend?.sha256)
  ) {
    fail("GPT-Live frontend and delegated backend must receive the exact same prompt");
  }
  const withoutDigest = {
    schemaVersion: PAIRED_EVIDENCE_SCHEMA_VERSION,
    fixture: {
      id: requireString(fixture.id, "fixture.id", 128),
      path: requireString(fixture.path, "fixture.path", 512),
      sha256: requireSha(fixture.sha256, "fixture.sha256"),
    },
    sourceAudio: {
      path: requireString(sourceAudio.path, "sourceAudio.path", 512),
      sha256: requireSha(sourceAudio.sha256, "sourceAudio.sha256"),
      sampleRate: requireFinite(sourceAudio.sampleRate, "sourceAudio.sampleRate"),
      declaredLeadingSilenceMs: requireFinite(
        sourceAudio.declaredLeadingSilenceMs,
        "sourceAudio.declaredLeadingSilenceMs",
      ),
    },
    meetingContext: context,
    prompt: frontend,
    backendPrompt: backend,
    route: {
      descriptor,
      sha256: sha256Value(descriptor),
    },
    toolCatalog: catalog,
  };
  return Object.freeze({ ...withoutDigest, sha256: sha256Value(withoutDigest) });
}

export function validatePairedBinding(input) {
  if (!isRecord(input) || input.schemaVersion !== PAIRED_EVIDENCE_SCHEMA_VERSION) {
    fail("binding schemaVersion must be 1");
  }
  const rebuilt = createPairedBinding({
    fixture: input.fixture,
    sourceAudio: input.sourceAudio,
    prompt: input.prompt?.text,
    promptSource: input.prompt?.source,
    backendPrompt: input.backendPrompt?.text,
    backendPromptSource: input.backendPrompt?.source,
    meetingContext: input.meetingContext,
    route: input.route?.descriptor,
    tools: input.toolCatalog?.schemas,
  });
  if (input.prompt?.sha256 !== rebuilt.prompt.sha256) fail("binding prompt SHA-256 mismatch");
  if (canonicalJson(input.backendPrompt ?? null) !== canonicalJson(rebuilt.backendPrompt ?? null)) {
    fail("binding backend prompt mismatch");
  }
  if (
    !isRecord(input.meetingContext) ||
    input.meetingContext.sha256 !== rebuilt.meetingContext.sha256
  ) {
    fail("binding meeting context mismatch");
  }
  if (input.route?.sha256 !== rebuilt.route.sha256) fail("binding route SHA-256 mismatch");
  if (
    !isRecord(input.toolCatalog) ||
    canonicalJson(input.toolCatalog.names) !== canonicalJson(rebuilt.toolCatalog.names) ||
    input.toolCatalog.sha256 !== rebuilt.toolCatalog.sha256
  ) {
    fail("binding tool catalog mismatch");
  }
  if (input.sha256 !== rebuilt.sha256) fail("binding SHA-256 mismatch");
  return clone(rebuilt);
}

function validateErrors(errors) {
  if (!Array.isArray(errors) || errors.length > MAX_ERRORS) {
    fail(`variant errors must be an array of at most ${MAX_ERRORS} items`);
  }
  return errors.map((error, index) => {
    if (!isRecord(error)) fail(`variant errors[${index}] must be an object`);
    return {
      code: requireString(error.code, `variant errors[${index}].code`, 128),
      message: requireString(error.message, `variant errors[${index}].message`, 1_024),
    };
  });
}

function validateLatency(latency) {
  if (!isRecord(latency)) fail("variant output.latency must be an object");
  const result = {};
  for (const [key, value] of Object.entries(latency)) {
    requireString(key, "latency key", 96);
    result[key] = requireFinite(value, `latency.${key}`, { nullable: true });
  }
  return result;
}

function validateExpectedOutcome(outcome) {
  if (!isRecord(outcome)) fail("variant output.expectedOutcome must be an object");
  const result = {
    expectedCallCount: requireInteger(
      outcome.expectedCallCount,
      "expectedOutcome.expectedCallCount",
    ),
    committedCallCount: requireInteger(
      outcome.committedCallCount,
      "expectedOutcome.committedCallCount",
    ),
    returnedResultCount: requireInteger(
      outcome.returnedResultCount,
      "expectedOutcome.returnedResultCount",
    ),
    rejectedCallCount: requireInteger(
      outcome.rejectedCallCount,
      "expectedOutcome.rejectedCallCount",
    ),
    unexpectedCallAfterCompletion: requireBoolean(
      outcome.unexpectedCallAfterCompletion,
      "expectedOutcome.unexpectedCallAfterCompletion",
    ),
    matchesExpected: requireBoolean(outcome.matchesExpected, "expectedOutcome.matchesExpected"),
    reason: requireString(outcome.reason, "expectedOutcome.reason", 256),
  };
  if (
    result.matchesExpected &&
    (result.committedCallCount !== result.expectedCallCount ||
      result.returnedResultCount !== result.expectedCallCount ||
      result.rejectedCallCount !== 0 ||
      result.unexpectedCallAfterCompletion)
  ) {
    fail(
      "a matching expected outcome must commit and return exactly the expected calls without rejected attempts",
    );
  }
  return result;
}

function validateClaims(variantId, claims, status) {
  if (!isRecord(claims)) fail("variant evidence.claims must be an object");
  const result = {
    googleMeetTested: requireBoolean(claims.googleMeetTested, "claims.googleMeetTested"),
    productionExtensionTested: requireBoolean(
      claims.productionExtensionTested,
      "claims.productionExtensionTested",
    ),
    providerTested: requireBoolean(claims.providerTested, "claims.providerTested"),
  };
  if (variantId === PAIRED_VARIANTS.REAL_MEET) {
    if (status === "completed" && Object.values(result).some((value) => value !== true)) {
      fail("real_meet_e2e must prove Meet, production extension, and provider use");
    }
  } else {
    if (result.googleMeetTested || result.productionExtensionTested) {
      fail("direct_api_diagnostic must not claim Meet or extension use");
    }
    if (status === "completed" && !result.providerTested) {
      fail("a completed direct_api_diagnostic must claim provider use");
    }
  }
  return result;
}

export function validatePairedVariant(input) {
  if (!isRecord(input) || input.schemaVersion !== PAIRED_EVIDENCE_SCHEMA_VERSION) {
    fail("variant schemaVersion must be 1");
  }
  if (!VARIANT_IDS.has(input.variantId)) fail("variantId is not recognized");
  const binding = validatePairedBinding(input.binding);
  if (!["completed", "failed"].includes(input.status)) {
    fail("variant status must be completed or failed");
  }
  if (!isRecord(input.input) || !isRecord(input.output) || !isRecord(input.cleanup)) {
    fail("variant input, output, and cleanup objects are required");
  }
  if (input.input.sourceAudioSha256 !== binding.sourceAudio.sha256) {
    fail("variant input source WAV does not match its binding");
  }
  if (input.input.declaredLeadingSilenceMs !== binding.sourceAudio.declaredLeadingSilenceMs) {
    fail("variant declared leading silence does not match its binding");
  }
  requireString(input.input.leadingSilenceTreatment, "input.leadingSilenceTreatment", 96);
  const sentSampleRate = requireFinite(input.input.sentSampleRate, "input.sentSampleRate");
  if (sentSampleRate !== binding.route.descriptor.inputSampleRate) {
    fail("variant sent PCM rate does not match its route binding");
  }
  requireSha(input.input.sentPcmSha256, "input.sentPcmSha256");
  if (!Array.isArray(input.output.events) || input.output.events.length > MAX_EVENTS) {
    fail(`variant output.events must be an array of at most ${MAX_EVENTS} items`);
  }
  if (!Array.isArray(input.output.rawToolCalls) || input.output.rawToolCalls.length > 128) {
    fail("variant output.rawToolCalls must be an array of at most 128 items");
  }
  if (
    !Array.isArray(input.output.applicationInjections) ||
    input.output.applicationInjections.length > 128
  ) {
    fail("variant output.applicationInjections must be an array of at most 128 items");
  }
  if (
    input.output.heardTranscript !== null &&
    (typeof input.output.heardTranscript !== "string" ||
      input.output.heardTranscript.length > 65_536)
  ) {
    fail("variant output.heardTranscript must be null or bounded text");
  }
  const evidence = {
    claims: validateClaims(input.variantId, input.evidence?.claims, input.status),
  };
  if (input.variantId === PAIRED_VARIANTS.REAL_MEET) {
    if (input.evidence?.inputPath !== "remote_participant_audio") {
      fail("real_meet_e2e inputPath must be remote_participant_audio");
    }
    evidence.inputPath = input.evidence.inputPath;
  } else {
    if (input.evidence?.inputPath !== "direct_pcm_stream") {
      fail("direct_api_diagnostic inputPath must be direct_pcm_stream");
    }
    evidence.inputPath = input.evidence.inputPath;
  }
  const acceptancePass = requireBoolean(input.acceptance?.pass, "acceptance.pass");
  if (input.variantId === PAIRED_VARIANTS.DIRECT_API && acceptancePass) {
    fail("direct_api_diagnostic cannot satisfy milestone acceptance");
  }
  const cleanup = {
    stopAttempted: requireBoolean(input.cleanup.stopAttempted, "cleanup.stopAttempted"),
    stopCompleted: requireBoolean(input.cleanup.stopCompleted, "cleanup.stopCompleted"),
    idleDrained: requireBoolean(input.cleanup.idleDrained, "cleanup.idleDrained"),
    protocolFinalizationRequired: requireBoolean(
      input.cleanup.protocolFinalizationRequired,
      "cleanup.protocolFinalizationRequired",
    ),
    protocolFinalized: requireBoolean(input.cleanup.protocolFinalized, "cleanup.protocolFinalized"),
    physicalCloseObserved: requireBoolean(
      input.cleanup.physicalCloseObserved,
      "cleanup.physicalCloseObserved",
    ),
    resourcesReleased: requireBoolean(input.cleanup.resourcesReleased, "cleanup.resourcesReleased"),
  };
  if (cleanup.resourcesReleased !== cleanup.physicalCloseObserved) {
    fail("cleanup.resourcesReleased must reflect physical resource release");
  }
  if (
    input.status === "completed" &&
    (!cleanup.stopAttempted ||
      !cleanup.stopCompleted ||
      !cleanup.idleDrained ||
      !cleanup.resourcesReleased ||
      (cleanup.protocolFinalizationRequired && !cleanup.protocolFinalized))
  ) {
    fail("a completed variant must prove clean idle, protocol finalization, and resource release");
  }
  const expectedOutcome = validateExpectedOutcome(input.output.expectedOutcome);
  if (input.status === "completed" && !expectedOutcome.matchesExpected) {
    fail("a completed variant must match the expected inert outcome");
  }
  return {
    schemaVersion: PAIRED_EVIDENCE_SCHEMA_VERSION,
    variantId: input.variantId,
    runId: requireString(input.runId, "runId", 160),
    status: input.status,
    binding,
    input: clone(input.input),
    output: {
      heardTranscript: input.output.heardTranscript,
      rawToolCalls: clone(input.output.rawToolCalls),
      applicationInjections: clone(input.output.applicationInjections),
      canonicalResult: clone(input.output.canonicalResult ?? null),
      visibleOutput:
        input.output.visibleOutput === null
          ? null
          : requireString(input.output.visibleOutput, "output.visibleOutput", 4_096),
      errors: validateErrors(input.output.errors),
      latency: validateLatency(input.output.latency),
      events: clone(input.output.events),
      expectedOutcome,
    },
    cleanup,
    evidence,
    acceptance: {
      pass: acceptancePass,
      reason: requireString(input.acceptance?.reason, "acceptance.reason", 512),
    },
  };
}

function exactEqual(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function words(value) {
  return (
    String(value ?? "")
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || []
  );
}

function transcriptComparison(left, right) {
  if (left === null || right === null) {
    return { availableInBoth: false, exactMatch: null, wordJaccard: null };
  }
  const leftWords = new Set(words(left));
  const rightWords = new Set(words(right));
  const union = new Set([...leftWords, ...rightWords]);
  const intersection = [...leftWords].filter((word) => rightWords.has(word));
  return {
    availableInBoth: true,
    exactMatch: left === right,
    wordJaccard: union.size === 0 ? 1 : Number((intersection.length / union.size).toFixed(6)),
  };
}

function compareLatency(left, right) {
  const result = {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of [...keys].sort()) {
    const meet = left[key] ?? null;
    const direct = right[key] ?? null;
    result[key] = {
      realMeetMs: meet,
      directApiMs: direct,
      deltaMs:
        Number.isFinite(meet) && Number.isFinite(direct)
          ? Number((meet - direct).toFixed(3))
          : null,
    };
  }
  return result;
}

/**
 * Compare the diagnostic control with the production path. A clean direct API
 * result can explain a Meet failure, but it can never pass UN-007 by itself.
 */
export function evaluatePairedExperiment({ realMeet, directApi }) {
  const meet = validatePairedVariant(realMeet);
  const direct = validatePairedVariant(directApi);
  if (meet.variantId !== PAIRED_VARIANTS.REAL_MEET) {
    fail("realMeet must contain the real_meet_e2e variant");
  }
  if (direct.variantId !== PAIRED_VARIANTS.DIRECT_API) {
    fail("directApi must contain the direct_api_diagnostic variant");
  }
  if (meet.binding.sha256 !== direct.binding.sha256) {
    fail("paired variants must bind the exact same fixture, WAV, prompt, route, and tool catalog");
  }
  const directApiHealthy =
    direct.status === "completed" &&
    direct.output.errors.length === 0 &&
    direct.output.expectedOutcome.matchesExpected &&
    direct.cleanup.idleDrained &&
    direct.cleanup.protocolFinalized &&
    direct.cleanup.resourcesReleased;
  const realMeetAccepted =
    meet.status === "completed" &&
    meet.acceptance.pass &&
    meet.output.errors.length === 0 &&
    meet.output.expectedOutcome.matchesExpected &&
    meet.cleanup.idleDrained &&
    meet.cleanup.protocolFinalized &&
    meet.cleanup.resourcesReleased;
  return {
    schemaVersion: PAIRED_EVIDENCE_SCHEMA_VERSION,
    evaluationKind: "paired_real_meet_and_direct_api",
    bindingSha256: meet.binding.sha256,
    routeId: meet.binding.route.descriptor.id,
    fixtureId: meet.binding.fixture.id,
    bindingExact: true,
    comparison: {
      heardTranscript: transcriptComparison(
        meet.output.heardTranscript,
        direct.output.heardTranscript,
      ),
      rawToolCallsExact: exactEqual(meet.output.rawToolCalls, direct.output.rawToolCalls),
      applicationInjectionsExact: exactEqual(
        meet.output.applicationInjections,
        direct.output.applicationInjections,
      ),
      canonicalResultExact: exactEqual(meet.output.canonicalResult, direct.output.canonicalResult),
      errorCounts: {
        realMeet: meet.output.errors.length,
        directApi: direct.output.errors.length,
      },
      audioTransport: {
        sourceSampleRate: meet.binding.sourceAudio.sampleRate,
        providerInputSampleRate: meet.binding.route.descriptor.inputSampleRate,
        declaredLeadingSilenceMs: meet.binding.sourceAudio.declaredLeadingSilenceMs,
        realMeetTreatment: meet.input.leadingSilenceTreatment,
        directApiTreatment: direct.input.leadingSilenceTreatment,
      },
      latency: compareLatency(meet.output.latency, direct.output.latency),
    },
    diagnosis:
      !realMeetAccepted && directApiHealthy
        ? "provider_path_healthy_in_direct_control_investigate_meet_capture_or_extension"
        : realMeetAccepted && !directApiHealthy
          ? "real_meet_passed_direct_control_failed_or_incomplete"
          : realMeetAccepted
            ? "both_variants_completed"
            : "both_variants_failed_or_incomplete",
    acceptance: {
      pass: realMeetAccepted,
      decisiveVariant: PAIRED_VARIANTS.REAL_MEET,
      directApiCanSatisfyMilestone: false,
      reason: realMeetAccepted
        ? "UN-007 acceptance comes from the bound authenticated real-Meet production path."
        : "A direct API result is diagnostic only; UN-007 still requires a passing bound real-Meet run.",
    },
  };
}
