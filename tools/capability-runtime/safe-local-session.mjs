import { createHash } from "node:crypto";
import { resolve } from "node:path";

import {
  GENERAL_MEETING_TOOL_CATALOG,
  createGeneralMeetingCompanionState,
} from "../action-eval/general-meeting-companion.mjs";
import {
  EXCEL_WORKBOOK_PROVIDER_TOOLS,
  EXCEL_WORKBOOK_TOOL_NAMES,
  registerExcelWorkbookCapabilities,
} from "./excel-workbook-capability.mjs";
import { registerProjectSearch } from "./local-project-search.mjs";
import { createCapabilityRegistry } from "./registry.mjs";
import {
  SPENDING_WORKBOOK_CAPABILITY_DESCRIPTOR,
  SPENDING_WORKBOOK_CAPABILITY_ID,
  registerSpendingWorkbookCapability,
} from "./spending-workbook-capability.mjs";

const APPLICATION_INVOCATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MEETING_TOOL_NAMES = Object.freeze(["create_meeting_summary", "upsert_action_item"]);
const EXTERNAL_OR_UNAPPROVED_TOOL_NAMES = new Set([
  "create_jira_ticket",
  "create_spreadsheet_workbook",
  "create_document",
  "create_presentation",
]);

export const SAFE_LOCAL_GRANT_PROFILE_ID = "un276-safe-local-v1";
export const SPREADSHEET_TOOLSETS = Object.freeze({
  spendingComponent: "spending_component",
  excel: "excel",
});
export const SAFE_LOCAL_GRANTS = deepFreeze({
  create_meeting_summary: { allowed: true },
  upsert_action_item: { allowed: true },
  "project.search": { allowed: true },
  [SPENDING_WORKBOOK_CAPABILITY_ID]: { allowed: true },
  ...Object.fromEntries(EXCEL_WORKBOOK_TOOL_NAMES.map((name) => [name, { allowed: true }])),
});

export class SafeLocalSessionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SafeLocalSessionError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new SafeLocalSessionError(code, message);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireId(value, label) {
  if (typeof value !== "string" || !APPLICATION_INVOCATION_ID_RE.test(value)) {
    fail("invalid_identifier", `${label} is invalid`);
  }
  return value;
}

function meetingCapabilityDescriptor(tool) {
  return {
    id: tool.name,
    description: tool.description,
    inputSchema: clone(tool.parameters),
    scope: { kind: "meeting_state" },
    access: "write",
    sideEffect: "local_reversible",
    authentication: { state: "not_required" },
    confirmation: "never",
    verification: { kind: "application_owned_in_memory_receipt" },
  };
}

function providerTool(tool) {
  return {
    name: tool.name,
    description: tool.description,
    strict: true,
    parameters: clone(tool.parameters),
  };
}

function workbookProviderTool() {
  return {
    name: SPENDING_WORKBOOK_CAPABILITY_ID,
    description: SPENDING_WORKBOOK_CAPABILITY_DESCRIPTOR.description,
    strict: true,
    parameters: clone(SPENDING_WORKBOOK_CAPABILITY_DESCRIPTOR.inputSchema),
  };
}

function projectSearchProviderTool() {
  return {
    name: "search_project_files",
    description: "Search the current approved project without changing it.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 120 },
        scope: { type: "string", enum: ["current_project"] },
        max_results: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["query", "scope", "max_results"],
    },
  };
}

const TOOL_BY_NAME = new Map(GENERAL_MEETING_TOOL_CATALOG.map((tool) => [tool.name, tool]));
const SAFE_PROVIDER_TOOLS = deepFreeze([
  ...MEETING_TOOL_NAMES.map((name) => providerTool(TOOL_BY_NAME.get(name))),
  projectSearchProviderTool(),
  workbookProviderTool(),
]);
const EXCEL_PROVIDER_TOOLS = deepFreeze([
  ...MEETING_TOOL_NAMES.map((name) => providerTool(TOOL_BY_NAME.get(name))),
  projectSearchProviderTool(),
  ...clone(EXCEL_WORKBOOK_PROVIDER_TOOLS),
]);

function mapProviderInvocation(name, args, spreadsheetNames) {
  if (!isRecord(args)) fail("invalid_arguments", "Provider tool arguments are required");
  if (name === "search_project_files") {
    if (args.scope !== "current_project") {
      fail("capability_scope_not_allowed", "Only current-project search is allowed");
    }
    const keys = Object.keys(args).sort();
    if (JSON.stringify(keys) !== JSON.stringify(["max_results", "query", "scope"])) {
      fail("invalid_arguments", "Project search arguments do not match the safe contract");
    }
    return {
      capabilityId: "project.search",
      arguments: { query: args.query, maxResults: args.max_results },
    };
  }
  if (spreadsheetNames.has(name) || MEETING_TOOL_NAMES.includes(name)) {
    return { capabilityId: name, arguments: args };
  }
  if (EXTERNAL_OR_UNAPPROVED_TOOL_NAMES.has(name)) {
    fail(
      "external_capability_not_allowed",
      `${name} is not granted by ${SAFE_LOCAL_GRANT_PROFILE_ID}`,
    );
  }
  fail("provider_tool_not_allowed", `${name} is not granted by ${SAFE_LOCAL_GRANT_PROFILE_ID}`);
}

function invocationShape(rawName, rawArguments, rawOptions) {
  if (isRecord(rawName)) {
    return {
      name: rawName.name ?? rawName.toolName,
      arguments: rawName.arguments,
      participantId: rawName.participantId,
      applicationInvocationId: rawName.applicationInvocationId,
      signal: rawName.signal,
    };
  }
  return {
    name: rawName,
    arguments: rawArguments,
    participantId: rawOptions?.participantId,
    applicationInvocationId: rawOptions?.applicationInvocationId,
    signal: rawOptions?.signal,
  };
}

/**
 * Create one meeting-scoped safe-local capability session.
 * Provider call IDs are intentionally not accepted as authority: the host allocates
 * and supplies applicationInvocationId, or lets this session allocate one.
 */
export function createSafeLocalSession({
  meetingId: rawMeetingId,
  runId,
  defaultParticipantId = null,
  projectRoot = resolve(import.meta.dirname, "../.."),
  clock = Date.now,
  applicationInvocationIdFactory = null,
  meetingState = createGeneralMeetingCompanionState(),
  projectSearch = {},
  workbook = {},
  spreadsheetToolset = SPREADSHEET_TOOLSETS.spendingComponent,
  spreadsheet = {},
} = {}) {
  const meetingId = requireId(rawMeetingId, "meetingId");
  if (defaultParticipantId !== null) requireId(defaultParticipantId, "defaultParticipantId");
  if (
    applicationInvocationIdFactory !== null &&
    typeof applicationInvocationIdFactory !== "function"
  ) {
    throw new TypeError("applicationInvocationIdFactory must be a function");
  }
  if (!meetingState || typeof meetingState.invoke !== "function") {
    throw new TypeError("meetingState must expose invoke and snapshot");
  }
  if (!Object.values(SPREADSHEET_TOOLSETS).includes(spreadsheetToolset)) {
    throw new TypeError("spreadsheetToolset must be spending_component or excel");
  }
  const excelToolsetActive = spreadsheetToolset === SPREADSHEET_TOOLSETS.excel;

  const registry = createCapabilityRegistry({ clock });
  for (const name of MEETING_TOOL_NAMES) {
    const tool = TOOL_BY_NAME.get(name);
    registry.register(
      meetingCapabilityDescriptor(tool),
      async ({ arguments: args, invocationId }) => {
        const outcome = meetingState.invoke(name, args, { applicationRequestId: invocationId });
        if (!outcome?.ok) {
          fail(outcome?.code || "meeting_state_rejected", "Meeting state rejected the operation");
        }
        return { receipt: outcome.receipt };
      },
      async ({ value, invocationId }) => ({
        ok:
          value?.receipt?.tool === name &&
          value?.receipt?.request_id === invocationId &&
          value?.receipt?.effect === "in_memory_only",
        digest: value?.receipt?.arguments_sha256,
      }),
    );
  }
  registerProjectSearch(registry, { projectRoot, ...projectSearch });
  const workbookCapability = excelToolsetActive
    ? null
    : registerSpendingWorkbookCapability(registry, { runId, meetingId, ...workbook });
  const spreadsheetCapability = excelToolsetActive
    ? registerExcelWorkbookCapabilities(registry, { runId, meetingId, ...spreadsheet })
    : null;
  const spreadsheetNames = new Set(
    excelToolsetActive ? EXCEL_WORKBOOK_TOOL_NAMES : [SPENDING_WORKBOOK_CAPABILITY_ID],
  );

  let invocationSequence = 0;
  function allocateApplicationInvocationId() {
    invocationSequence += 1;
    const generated = applicationInvocationIdFactory
      ? applicationInvocationIdFactory({ meetingId, sequence: invocationSequence })
      : `un276:${createHash("sha256").update(meetingId).digest("hex").slice(0, 12)}:${String(
          invocationSequence,
        ).padStart(4, "0")}`;
    return requireId(generated, "applicationInvocationId");
  }

  function contextFor(participantId) {
    return {
      meetingId,
      participantId: requireId(participantId ?? defaultParticipantId, "participantId"),
      grants: SAFE_LOCAL_GRANTS,
    };
  }

  function discoverCapabilities(participantId = defaultParticipantId) {
    return registry.discover(contextFor(participantId));
  }

  function discoverProviderTools(participantId = defaultParticipantId) {
    contextFor(participantId);
    return clone(excelToolsetActive ? EXCEL_PROVIDER_TOOLS : SAFE_PROVIDER_TOOLS);
  }

  function invokeProviderTool(rawName, rawArguments, rawOptions = {}) {
    const request = invocationShape(rawName, rawArguments, rawOptions);
    if (typeof request.name !== "string")
      fail("invalid_tool_name", "Provider tool name is invalid");
    const mapped = mapProviderInvocation(request.name, request.arguments, spreadsheetNames);
    const applicationInvocationId = request.applicationInvocationId
      ? requireId(request.applicationInvocationId, "applicationInvocationId")
      : allocateApplicationInvocationId();
    return registry.invoke({
      capabilityId: mapped.capabilityId,
      invocationId: applicationInvocationId,
      arguments: mapped.arguments,
      context: contextFor(request.participantId),
      signal: request.signal,
    });
  }

  function snapshot() {
    return {
      schemaVersion: 1,
      grantProfileId: SAFE_LOCAL_GRANT_PROFILE_ID,
      spreadsheetToolset,
      meetingId,
      registry: registry.snapshot(),
      meetingState: meetingState.snapshot(),
      workbook: workbookCapability ? workbookCapability.snapshot() : null,
      spreadsheet: spreadsheetCapability ? spreadsheetCapability.snapshot() : null,
      applicationInvocationSequence: invocationSequence,
    };
  }

  /**
   * Arguments for the application-only final save, or null when there is nothing
   * to finalize. The sidecar calls invokeProviderTool("write_rows", these) after
   * the model is done; the legacy toolset keeps its own replay path.
   */
  function spreadsheetFinalizeArguments(filename = null) {
    return spreadsheetCapability ? spreadsheetCapability.finalizeArguments(filename) : null;
  }

  return Object.freeze({
    grantProfileId: SAFE_LOCAL_GRANT_PROFILE_ID,
    spreadsheetToolset,
    spreadsheetFinalizeArguments,
    registry,
    allocateApplicationInvocationId,
    discoverCapabilities,
    discoverProviderTools,
    discover: discoverProviderTools,
    invokeProviderTool,
    invoke: invokeProviderTool,
    snapshot,
  });
}
