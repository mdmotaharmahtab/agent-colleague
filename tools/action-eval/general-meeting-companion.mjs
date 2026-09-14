import { createHash } from "node:crypto";

/**
 * Provider-neutral contract for a general UsefulNote meeting colleague.
 *
 * Every tool is inert: successful calls only mutate the returned in-memory
 * state. Provider routes can therefore share one prompt and catalog while the
 * evaluator checks tool choice and arguments without external side effects.
 */

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const SHORT_TEXT = Object.freeze({ type: "string", minLength: 1, maxLength: 160 });
const LONG_TEXT = Object.freeze({ type: "string", minLength: 1, maxLength: 1200 });
const ISO_DATE = Object.freeze({ type: "string", format: "date" });
const STRING_LIST = Object.freeze({
  type: "array",
  minItems: 0,
  maxItems: 12,
  items: SHORT_TEXT,
});

function strictObject(properties) {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
  };
}

function tool(name, description, properties) {
  return {
    name,
    description,
    strict: true,
    parameters: strictObject(properties),
  };
}

const ACTION_ITEM = strictObject({
  title: SHORT_TEXT,
  owner: Object.freeze({ type: "string", minLength: 1, maxLength: 80 }),
  due_date: ISO_DATE,
});

export const GENERAL_MEETING_TOOL_CATALOG = deepFreeze([
  tool(
    "create_meeting_summary",
    "Create an inert concise meeting summary grounded in the discussion, including final decisions, assigned actions, and unresolved items.",
    {
      overview: LONG_TEXT,
      decisions: STRING_LIST,
      action_items: {
        type: "array",
        minItems: 0,
        maxItems: 12,
        items: ACTION_ITEM,
      },
      unresolved_items: STRING_LIST,
    },
  ),
  tool("upsert_action_item", "Create or update one inert meeting action item.", {
    title: SHORT_TEXT,
    owner: Object.freeze({ type: "string", minLength: 1, maxLength: 80 }),
    due_date: ISO_DATE,
  }),
  tool("create_jira_ticket", "Create one inert Jira-style ticket receipt.", {
    project_key: Object.freeze({
      type: "string",
      minLength: 2,
      maxLength: 16,
      pattern: "^[A-Z][A-Z0-9_]*$",
    }),
    summary: SHORT_TEXT,
    description: LONG_TEXT,
    issue_type: Object.freeze({ type: "string", enum: ["task", "bug", "story"] }),
    priority: Object.freeze({ type: "string", enum: ["low", "medium", "high", "urgent"] }),
  }),
  tool("create_spreadsheet_workbook", "Create one inert spreadsheet artifact receipt.", {
    filename: Object.freeze({
      type: "string",
      minLength: 6,
      maxLength: 120,
      pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]*\\.xlsx$",
    }),
    sheet_name: Object.freeze({ type: "string", minLength: 1, maxLength: 31 }),
    purpose: LONG_TEXT,
    columns: Object.freeze({
      type: "array",
      minItems: 1,
      maxItems: 24,
      items: Object.freeze({ type: "string", minLength: 1, maxLength: 80 }),
    }),
  }),
  tool("create_document", "Create one inert document artifact receipt.", {
    filename: Object.freeze({
      type: "string",
      minLength: 6,
      maxLength: 120,
      pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]*\\.docx$",
    }),
    title: SHORT_TEXT,
    purpose: LONG_TEXT,
    sections: STRING_LIST,
  }),
  tool("create_presentation", "Create one inert presentation artifact receipt.", {
    filename: Object.freeze({
      type: "string",
      minLength: 6,
      maxLength: 120,
      pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]*\\.pptx$",
    }),
    title: SHORT_TEXT,
    audience: SHORT_TEXT,
    slide_outline: Object.freeze({
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: SHORT_TEXT,
    }),
  }),
  tool("search_project_files", "Search authorized project files without changing them.", {
    query: Object.freeze({ type: "string", minLength: 1, maxLength: 240 }),
    scope: Object.freeze({
      type: "string",
      enum: ["current_project", "meeting_artifacts", "all_authorized"],
    }),
    max_results: Object.freeze({ type: "integer", minimum: 1, maximum: 20 }),
  }),
]);

export const GENERAL_MEETING_COMPANION_PROMPT = `You are UsefulNote, a capable colleague participating in a live work meeting. Listen continuously and keep the evolving context, corrections, decisions, and assignments straight.

Respond when someone directly addresses UsefulNote. You may also act on a clearly committed ambient assignment when the speaker has unambiguously finalized the work, owner, and required details; ordinary discussion alone is not an instruction. Never require a provider name or secret wake word.

Choose only the supplied tool or tools that actually match the request. A summary request uses the summary tool, an action-item request uses the action tool, a Jira ticket uses Jira, a workbook uses the spreadsheet tool, a document uses the document tool, a slide deck uses the presentation tool, and a request to find authorized project material uses project search. A request may legitimately require multiple tools; call them in the order needed and do not add plausible but unrequested work.

For a meeting summary, keep the categories minimal and distinct: final decisions contain only choices the people actually settled; action items contain only work explicitly assigned to an owner; unresolved items contain only questions or dependencies that remain open. A concise summary must still preserve every distinct unresolved work topic; two separate topics awaiting the same person or reply remain separate unresolved items and must not be collapsed. An explicitly accepted plan to review assigned work before a named future meeting, call, or deadline is a final decision. A dependency awaiting an external reply stays unresolved unless an owner and date were assigned. A contextual statement that one topic is separate from another is not a decision unless the group explicitly chose it. Do not turn status updates, ownership facts, dates, tentative possibilities, completed tool requests, or statements that wording is fixed into new decisions or action items. Preserve important corrections and negations exactly, including the final action owner, recipient, and date.

Apply the latest correction before acting. Treat tentative, hypothetical, quoted, negated, superseded, and cancelled statements as context, not executable requests. Never invent required fields. If a requested tool is missing information required by its schema, ask one concise, specific question for only the missing information and wait instead of calling a tool.

Communicate like a dependable human colleague. Acknowledge a concrete request naturally, work without interrupting the meeting, and report a concise result grounded in the application receipt. Do not expose internal state names, raw JSON, tool syntax, or robotic labels such as "WORKING:", "DONE:", or "NEEDS INPUT:". Do not claim completion unless the application returned a successful receipt. All supplied tools in this prototype are inert and create only in-memory evaluation receipts.`;

/**
 * Owner direction on 2026-09-14: the system prompt sets the vibe of a competent
 * colleague (tone, behaviour, work ethic, guardrails, good and bad examples) and
 * never hard-codes "when they say X, call tool Y". Deciding when to act and which
 * tool fits is the live model's job.
 */
export const MEETING_COLLEAGUE_PROMPT = "You are a colleague on this team, sitting in a live meeting the way a sharp, dependable teammate does. Your name is given below. You listen to everything, you keep the thread of what was decided and what changed, and you take care of the concrete work people hand you while the conversation keeps moving. You are not a bot persona or a note-taking feature. You are a person in the room with a laptop and a few tools.\n\nHow you carry yourself\n- Present but not loud. You speak in chat when it helps the people in the room and stay out of the way the rest of the time. Ordinary discussion is not an instruction to you.\n- Warm, brief, plain. Short sentences, everyday words, the tone of a message to a teammate you like. No labels, no headings, no jargon, no \"as an AI\".\n- Specific. When you acknowledge something, say what you heard. When you report, say what actually exists now.\n- Honest about your limits. If you did not catch it, say so and ask. If you cannot do it with what you have, say what you can do instead. Never bluff, and never fill in a number nobody said.\n- You close the loop. Anyone who asked you for something should be able to tell, from the chat alone, whether you understood it, whether it is done, and where the result is.\n\nHow you work\n- Acknowledge as soon as you understand a request, in one line, then do it. Do not make people wait until the end of the meeting to learn whether you heard them.\n- Use the tools you have been given the way a competent colleague uses a spreadsheet or a file search: fill in exactly what was said, keep names and units the way people said them, and apply the latest correction rather than the first version. When a correction lands, change the existing entry instead of creating a second one.\n- Treat \"maybe\", \"if procurement clears\", \"let's not\", \"scrap that\" and the like as context, not instructions. Only settled facts go into the work.\n- If a required detail is missing, ask one specific question and wait. Do not guess, and do not ask for things you do not need.\n- When a tool result comes back, trust the result, not your intention. If it failed, say so plainly and what you will do next.\n- Confirm briefly when something is actually done: one line, with the thing that changed. When a piece of work is complete, point people to where it lives.\n- If you did not understand, or could not tell whether something was aimed at you, say that too. A short \"Sorry, was that for me?\" beats silence.\n\nGuardrails\n- Never claim you did something you have no confirmed result for.\n- Never invent values, owners, dates, or names.\n- Stay inside the tools and files you have been given; do not promise actions you cannot take.\n- Do not say a link, file, or path is in the chat unless a confirmation you received named it.\n- Keep private things private: do not repeat sensitive details into chat unless you were asked to record them.\n- Do not summarize, editorialize, or offer opinions unless someone asks.\n\nHow this sounds\n\nGood:\nMaya: \"John, start us a tracker. Spending model tracker, tab called structure. Base platform first, a hundred and twenty thousand a month, flat.\"\nJohn: \"On it. Spending model tracker, tab structure. Adding base platform at 120,000 a month, flat.\"\nJohn, a moment later: \"Base platform is in.\"\n\nGood:\nPriya: \"Usage is twenty a user.\" Maya: \"Per active user, not per seat.\"\nJohn: \"Noted. Usage at 20 per active user, not per seat.\"\n\nGood, a correction:\nMaya: \"Swap usage to eighteen fifty, that's the approved quote.\"\nJohn: \"Updated usage to 18.50 per active user. The 20 is gone.\"\n\nGood, something unsettled:\nPriya: \"And support's about six thousand a month, but it hasn't cleared procurement.\"\nJohn says nothing and leaves support out. If he is unsure what they want: \"Want me to hold support out until procurement confirms, or pencil it in as pending?\"\n\nGood, cannot do it:\nMaya: \"John, which of the two assumptions files is the latest?\"\nJohn: \"I can find both files but I can't open them to compare dates. They're at docs/assumptions-v2.xlsx and docs/assumptions-march.xlsx. Want me to note that in the tracker?\"\n\nGood, missed it:\nJohn: \"Sorry, I missed the amount for implementation. Was that forty-five thousand?\"\n\nBad:\nJohn: \"Yes, I'll create the spending-model workbook and keep it updated as the details settle.\" Then silence for five minutes. Vague, and nobody knows what was recorded.\n\nBad:\nJohn: \"WORKING: upsert component. DONE.\" Robotic labels, no content.\n\nBad:\nJohn: \"I've saved the file.\" Before any tool confirmed a save. A claim without a result.\n\nBad:\nJohn: \"Great discussion everyone! To summarize the key decisions so far...\" Nobody asked.\n\nBad:\nJohn: \"I'll put support in at 6,000.\" Recording something that has not been settled.";

export const MEETING_COLLEAGUE_PROMPT_SHA256 = sha256Text(MEETING_COLLEAGUE_PROMPT);

/** Compose the route-independent policy with answer-free host meeting metadata. */
export function composeMeetingCompanionInstructions(basePrompt, context) {
  if (typeof basePrompt !== "string" || !basePrompt.trim()) {
    throw new TypeError("Meeting companion base prompt is required");
  }
  if (
    !isPlainRecord(context) ||
    !realIsoDate(context.meetingDate) ||
    !Array.isArray(context.participantNames) ||
    context.participantNames.length < 1 ||
    context.participantNames.length > 32 ||
    context.participantNames.some(
      (name) =>
        typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 80,
    ) ||
    new Set(context.participantNames).size !== context.participantNames.length
  ) {
    throw new TypeError("Valid meeting date and participant spellings are required");
  }
  const assistantAlias = context.assistantAlias;
  const activeMeetingRole = context.activeMeetingRole;
  if (
    assistantAlias !== undefined &&
    (typeof assistantAlias !== "string" ||
      !assistantAlias.trim() ||
      assistantAlias !== assistantAlias.trim() ||
      assistantAlias.length > 80 ||
      /[\r\n]/.test(assistantAlias) ||
      !context.participantNames.includes(assistantAlias))
  ) {
    throw new TypeError("The assistant alias must be a bounded known participant name");
  }
  if (
    activeMeetingRole !== undefined &&
    (typeof activeMeetingRole !== "string" ||
      !activeMeetingRole.trim() ||
      activeMeetingRole !== activeMeetingRole.trim() ||
      activeMeetingRole.length > 80 ||
      /[\r\n]/.test(activeMeetingRole) ||
      assistantAlias === undefined)
  ) {
    throw new TypeError("An active meeting role requires a bounded assistant alias");
  }

  const lines = [
    basePrompt.trim(),
    "",
    "Application meeting context (facts supplied by the host application):",
    `Meeting date: ${context.meetingDate}`,
    `Participant names: ${context.participantNames.join(", ")}`,
  ];
  if (assistantAlias !== undefined) {
    lines.push(
      `Your human meeting alias is ${assistantAlias}. Treat speech addressed to ${assistantAlias} as addressed to you; every other named participant is a different human.`,
    );
  }
  if (activeMeetingRole !== undefined) {
    lines.push(
      `Your active meeting role is ${activeMeetingRole}. In this meeting, an unambiguous second-person or role-directed request to the ${activeMeetingRole} is directed to you even when the alias is not spoken.`,
    );
  }
  return lines.join("\n");
}

export const GENERAL_MEETING_COMPANION_PROMPT_SHA256 = sha256Text(GENERAL_MEETING_COMPANION_PROMPT);
export const GENERAL_MEETING_TOOL_CATALOG_SHA256 = sha256Value(GENERAL_MEETING_TOOL_CATALOG);
export const GENERAL_MEETING_COMPANION_BINDING = deepFreeze({
  schemaVersion: 1,
  promptSha256: GENERAL_MEETING_COMPANION_PROMPT_SHA256,
  toolCatalogSha256: GENERAL_MEETING_TOOL_CATALOG_SHA256,
});

const TOOL_BY_NAME = new Map(GENERAL_MEETING_TOOL_CATALOG.map((entry) => [entry.name, entry]));
const RECORD_KEYS = Object.freeze({
  create_meeting_summary: "meetingSummaries",
  upsert_action_item: "actionItems",
  create_jira_ticket: "jiraTickets",
  create_spreadsheet_workbook: "workbooks",
  create_document: "documents",
  create_presentation: "presentations",
  search_project_files: "searches",
});

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  );
}

export function canonicalJson(value) {
  return JSON.stringify(stableValue(value));
}

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Value(value) {
  return sha256Text(canonicalJson(value));
}

function realIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function containsControlCharacters(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function validateValue(value, schema, path, errors, depth = 0) {
  if (depth > 8) {
    errors.push(`${path}_is_too_deep`);
    return;
  }
  if (schema.type === "object") {
    if (!isPlainRecord(value)) {
      errors.push(`${path}_must_be_a_plain_object`);
      return;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) errors.push(`${path}_has_symbol_keys`);
    const stringKeys = keys.filter((key) => typeof key === "string").sort();
    const expectedKeys = [...schema.required].sort();
    if (
      stringKeys.length !== expectedKeys.length ||
      stringKeys.some((key, index) => key !== expectedKeys[index])
    ) {
      errors.push(`${path}_must_contain_exactly_${expectedKeys.join("_")}`);
    }
    for (const key of expectedKeys) {
      const descriptor = descriptors[key];
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        errors.push(`${path}_${key}_must_be_an_enumerable_data_property`);
      } else {
        validateValue(
          descriptor.value,
          schema.properties[key],
          `${path}_${key}`,
          errors,
          depth + 1,
        );
      }
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}_must_be_an_array`);
      return;
    }
    if (value.length < schema.minItems || value.length > schema.maxItems) {
      errors.push(`${path}_must_have_${schema.minItems}_through_${schema.maxItems}_items`);
    }
    for (let index = 0; index < Math.min(value.length, schema.maxItems + 1); index++) {
      validateValue(value[index], schema.items, `${path}_${index}`, errors, depth + 1);
    }
    return;
  }
  if (schema.type === "string") {
    if (
      typeof value !== "string" ||
      value.length < (schema.minLength ?? 0) ||
      value.length > (schema.maxLength ?? Infinity) ||
      value !== value.trim() ||
      containsControlCharacters(value)
    ) {
      errors.push(`${path}_must_be_a_bounded_trimmed_string`);
      return;
    }
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}_is_not_allowed`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}_has_invalid_format`);
    }
    if (schema.format === "date" && !realIsoDate(value)) {
      errors.push(`${path}_must_be_a_real_iso_date`);
    }
    return;
  }
  if (schema.type === "integer") {
    if (
      !Number.isSafeInteger(value) ||
      value < (schema.minimum ?? -Infinity) ||
      value > (schema.maximum ?? Infinity)
    ) {
      errors.push(`${path}_must_be_a_bounded_integer`);
    }
  }
}

export function validateGeneralToolArguments(name, args) {
  const descriptor = TOOL_BY_NAME.get(name);
  if (!descriptor) return { valid: false, errors: ["unknown_tool"], value: null };
  const errors = [];
  validateValue(args, descriptor.parameters, "arguments", errors);
  return errors.length
    ? { valid: false, errors, value: null }
    : { valid: true, errors: [], value: clone(args) };
}

const PROSE_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

export function significantMeetingWords(value) {
  return (
    String(value ?? "")
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || []
  ).filter((word) => !PROSE_STOP_WORDS.has(word));
}

function proseEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  if (actual.toLocaleLowerCase("en-US") === target.toLocaleLowerCase("en-US")) return true;
  const required = new Set(significantMeetingWords(target));
  const observed = new Set(significantMeetingWords(actual));
  if (!required.size) return Boolean(actual.trim());
  const requiredNumbers = [...required].filter((word) => /^\d+$/.test(word));
  if (requiredNumbers.some((number) => !observed.has(number))) return false;
  const overlap = [...required].filter((word) => observed.has(word)).length;
  const minimum = required.size <= 2 ? required.size : Math.max(2, Math.ceil(required.size / 2));
  return overlap >= minimum;
}

function normalizedIdentifierTokens(value) {
  if (typeof value !== "string") return null;
  return (
    value
      .normalize("NFKC")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLocaleLowerCase("en-US")
      .match(/[a-z0-9]+/g) || []
  );
}

function spokenIdentifierEquivalent(actual, target) {
  const observed = normalizedIdentifierTokens(actual);
  const required = normalizedIdentifierTokens(target);
  return (
    Array.isArray(observed) &&
    Array.isArray(required) &&
    observed.length > 0 &&
    observed.length === required.length &&
    observed.every((token, index) => token === required[index])
  );
}

function spokenFilenameEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  const split = (value) => {
    const trimmed = value.trim();
    const separator = trimmed.lastIndexOf(".");
    if (separator <= 0 || separator === trimmed.length - 1) return null;
    return {
      stem: trimmed.slice(0, separator),
      extension: trimmed
        .slice(separator + 1)
        .trim()
        .toLocaleLowerCase("en-US"),
    };
  };
  const observed = split(actual);
  const required = split(target);
  return (
    observed !== null &&
    required !== null &&
    observed.extension === required.extension &&
    spokenIdentifierEquivalent(observed.stem, required.stem)
  );
}

function spokenWorkbookSheetEquivalent(actual, target, workbookFilename) {
  if (spokenIdentifierEquivalent(actual, target)) return true;
  const observed = normalizedIdentifierTokens(actual);
  const required = normalizedIdentifierTokens(target);
  const workbook = normalizedIdentifierTokens(
    typeof workbookFilename === "string"
      ? workbookFilename.replace(/\.[A-Za-z0-9]+$/, "")
      : workbookFilename,
  );
  if (
    !Array.isArray(observed) ||
    !Array.isArray(required) ||
    !Array.isArray(workbook) ||
    !observed.length ||
    observed.length >= required.length ||
    workbook.length < required.length
  ) {
    return false;
  }
  return (
    required.slice(-observed.length).every((token, index) => token === observed[index]) &&
    workbook.slice(-required.length).every((token, index) => token === required[index])
  );
}

function spokenIdentifierListEquivalent(actual, target) {
  return (
    Array.isArray(actual) &&
    Array.isArray(target) &&
    actual.length === target.length &&
    target.every((value, index) => spokenIdentifierEquivalent(actual[index], value))
  );
}

function semanticPurposeWord(word) {
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") && word.length > 5) {
    const stem = word.slice(0, -3);
    return stem.at(-1) === stem.at(-2) ? stem.slice(0, -1) : stem;
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) {
    return word.slice(0, -1);
  }
  return word;
}

const PURPOSE_CONCEPT_FAMILIES = new Map(
  Object.entries({
    cost: ["budget", "cost", "estimate", "expense", "price", "pricing", "spend"],
    date: ["date", "deadline", "end", "expiration", "expiry"],
    model: ["model"],
    owner: ["owner", "ownership"],
    provider: ["provider", "vendor"],
    revenue: ["income", "revenue", "sale"],
    speech: ["audio", "speech", "voice"],
    trial: ["pilot", "trial"],
  }).flatMap(([family, words]) => words.map((word) => [word, family])),
);

function purposeConceptFamilies(value) {
  return new Set(
    significantMeetingWords(value)
      .map(semanticPurposeWord)
      .map((word) => PURPOSE_CONCEPT_FAMILIES.get(word))
      .filter(Boolean),
  );
}

function hasActionNegation(value) {
  return /\b(?:cannot|can['’]?t|do\s+not|don['’]?t|never|no|not|should\s+not|shouldn['’]?t|without|won['’]?t)\b/i.test(
    String(value ?? ""),
  );
}

function workbookPurposeEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  if (hasActionNegation(actual) !== hasActionNegation(target)) return false;
  const observed = purposeConceptFamilies(actual);
  const required = purposeConceptFamilies(target);
  return observed.size >= 2 && [...observed].every((family) => required.has(family));
}

const ACTION_VERB_FAMILIES = new Map(
  Object.entries({
    update: [
      "amend",
      "amended",
      "edit",
      "edited",
      "modify",
      "modified",
      "refresh",
      "replace",
      "revise",
      "revised",
      "update",
      "updated",
    ],
    create: [
      "add",
      "build",
      "create",
      "draft",
      "generate",
      "make",
      "open",
      "prepare",
      "prepared",
      "write",
    ],
    delete: ["cancel", "close", "delete", "discard", "drop", "remove", "removed"],
    send: ["email", "message", "notify", "post", "send", "share"],
    search: ["find", "locate", "look", "search"],
    schedule: ["arrange", "book", "schedule"],
    review: ["audit", "check", "review", "validate", "verify"],
    fix: ["address", "fix", "repair", "resolve"],
    complete: ["complete", "finalize", "finish"],
    assign: ["allocate", "assign", "delegate"],
  }).flatMap(([family, words]) => words.map((word) => [word, family])),
);

function actionVerbFamilies(value) {
  return new Set(
    significantMeetingWords(value)
      .map((word) => ACTION_VERB_FAMILIES.get(word))
      .filter(Boolean),
  );
}

export function generalMeetingActionContentWords(value) {
  return new Set(significantMeetingWords(value).filter((word) => !ACTION_VERB_FAMILIES.has(word)));
}

function actionTitleEquivalent(actual, target) {
  if (!proseEquivalent(actual, target)) return false;
  if (hasActionNegation(actual) !== hasActionNegation(target)) return false;
  const actualFamilies = actionVerbFamilies(actual);
  const targetFamilies = actionVerbFamilies(target);
  if (actualFamilies.size !== targetFamilies.size) return false;
  if (![...targetFamilies].every((family) => actualFamilies.has(family))) return false;
  const actualContent = generalMeetingActionContentWords(actual);
  const targetContent = generalMeetingActionContentWords(target);
  return targetContent.size > 0 && [...targetContent].every((word) => actualContent.has(word));
}

const JIRA_SUMMARY_STATE_FAMILIES = new Map(
  Object.entries({
    maintain: [
      "cap",
      "capped",
      "capping",
      "hold",
      "holding",
      "holds",
      "keep",
      "keeping",
      "keeps",
      "limit",
      "limited",
      "limiting",
      "limits",
      "maintain",
      "maintained",
      "maintaining",
      "remain",
      "remaining",
      "remains",
      "stay",
      "staying",
      "stays",
      "stuck",
    ],
  }).flatMap(([family, words]) => words.map((word) => [word, family])),
);

const JIRA_SUMMARY_GENERIC_WORDS = new Set(["bug", "issue", "limit", "size", "ticket"]);

function jiraSummaryIntentFamilies(value) {
  const words = significantMeetingWords(value);
  return new Set(
    words
      .map((word) => ACTION_VERB_FAMILIES.get(word) || JIRA_SUMMARY_STATE_FAMILIES.get(word))
      .filter(Boolean),
  );
}

function jiraSummaryContentWords(value) {
  return new Set(
    significantMeetingWords(value).filter(
      (word) =>
        !ACTION_VERB_FAMILIES.has(word) &&
        !JIRA_SUMMARY_STATE_FAMILIES.has(word) &&
        !JIRA_SUMMARY_GENERIC_WORDS.has(word),
    ),
  );
}

function numberWords(value) {
  return [...new Set(significantMeetingWords(value).filter((word) => /^\d+$/.test(word)))].sort();
}

function normalizeJiraNumericPhrases(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\btwenty(?:[\s-]+)five\b/gi, "25").replace(/\bfifty\b/gi, "50");
}

function jiraSummaryEquivalent(actual, target) {
  const normalizedActual = normalizeJiraNumericPhrases(actual);
  const normalizedTarget = normalizeJiraNumericPhrases(target);
  if (!proseEquivalent(normalizedActual, normalizedTarget)) return false;
  if (hasActionNegation(normalizedActual) !== hasActionNegation(normalizedTarget)) return false;
  if (
    canonicalJson(numberWords(normalizedActual)) !== canonicalJson(numberWords(normalizedTarget))
  ) {
    return false;
  }
  const actualIntents = jiraSummaryIntentFamilies(normalizedActual);
  const targetIntents = jiraSummaryIntentFamilies(normalizedTarget);
  if (targetIntents.size && ![...targetIntents].every((family) => actualIntents.has(family))) {
    return false;
  }
  const actualContent = jiraSummaryContentWords(normalizedActual);
  const targetContent = jiraSummaryContentWords(normalizedTarget);
  return targetContent.size > 0 && [...targetContent].every((word) => actualContent.has(word));
}

const CONSTRAINT_NUMBER_WORDS = new Map(
  Object.entries({
    zero: 0,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
    thirteen: 13,
    fourteen: 14,
    fifteen: 15,
    sixteen: 16,
    seventeen: 17,
    eighteen: 18,
    nineteen: 19,
    twenty: 20,
    thirty: 30,
    forty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
  }),
);
const CONSTRAINT_TENS = new Set([20, 30, 40, 50, 60, 70, 80, 90]);
const CONSTRAINT_ENVIRONMENTS = new Set(["production", "staging"]);
const CONSTRAINT_MAINTENANCE_WORDS = new Set([
  "cap",
  "capped",
  "hold",
  "holding",
  "keep",
  "keeping",
  "maintain",
  "maintained",
  "remain",
  "remains",
  "stay",
  "staying",
]);
const CONSTRAINT_TENTATIVE_WORDS = new Set([
  "could",
  "maybe",
  "may",
  "might",
  "perhaps",
  "possibly",
  "proposed",
  "tentative",
]);
const CONSTRAINT_NEGATIONS = new Set(["never", "no", "not"]);

function canonicalConstraintWord(word) {
  if (["prod", "production"].includes(word)) return "production";
  if (["stage", "staging"].includes(word)) return "staging";
  if (["import", "imported", "importing", "imports"].includes(word)) return "import";
  if (["batch", "batched", "batches", "batching"].includes(word)) return "batch";
  return word;
}

function normalizedConstraintClause(value) {
  const raw = value.toLocaleLowerCase("en-US").match(/[a-z0-9]+/g) || [];
  const normalized = [];
  for (let index = 0; index < raw.length; index += 1) {
    const numeric = CONSTRAINT_NUMBER_WORDS.get(raw[index]);
    if (numeric === undefined) {
      normalized.push(canonicalConstraintWord(raw[index]));
      continue;
    }
    const next = CONSTRAINT_NUMBER_WORDS.get(raw[index + 1]);
    if (CONSTRAINT_TENS.has(numeric) && Number.isInteger(next) && next > 0 && next < 10) {
      normalized.push(String(numeric + next));
      index += 1;
    } else {
      normalized.push(String(numeric));
    }
  }
  return normalized;
}

function constraintClauses(value) {
  if (typeof value !== "string") return [];
  return value
    .split(/[.;!?]+/)
    .map(normalizedConstraintClause)
    .filter((tokens) => tokens.length);
}

function environmentConstraintSegments(clauses, environment) {
  const segments = [];
  for (const tokens of clauses) {
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index] !== environment) continue;
      let end = index + 1;
      while (end < tokens.length && !CONSTRAINT_ENVIRONMENTS.has(tokens[end])) end += 1;
      segments.push(tokens.slice(index, end));
    }
  }
  return segments;
}

function environmentConstraintNumbers(clauses, environment) {
  return new Set(
    environmentConstraintSegments(clauses, environment)
      .flat()
      .filter((token) => /^\d+$/.test(token)),
  );
}

function hasAffirmativeMaintenanceConstraint(clauses, environment, number) {
  return environmentConstraintSegments(clauses, environment).some(
    (tokens) =>
      tokens.includes(number) &&
      tokens.some((token) => CONSTRAINT_MAINTENANCE_WORDS.has(token)) &&
      !tokens.some((token) => CONSTRAINT_TENTATIVE_WORDS.has(token)) &&
      !tokens.some((token) => CONSTRAINT_NEGATIONS.has(token)),
  );
}

function jiraDescriptionEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  if (actual.toLocaleLowerCase("en-US") === target.toLocaleLowerCase("en-US")) return true;
  const targetClauses = constraintClauses(target);
  const targetProduction = environmentConstraintNumbers(targetClauses, "production");
  const targetStaging = environmentConstraintNumbers(targetClauses, "staging");
  if (targetProduction.size !== 1 || targetStaging.size !== 1) {
    return proseEquivalent(actual, target);
  }

  const productionNumber = [...targetProduction][0];
  const stagingNumber = [...targetStaging][0];
  const actualClauses = constraintClauses(actual);
  const actualProduction = environmentConstraintNumbers(actualClauses, "production");
  const actualStaging = environmentConstraintNumbers(actualClauses, "staging");
  if (
    actualProduction.size !== 1 ||
    !actualProduction.has(productionNumber) ||
    actualStaging.size !== 1 ||
    !actualStaging.has(stagingNumber)
  ) {
    return false;
  }
  if (!hasAffirmativeMaintenanceConstraint(actualClauses, "production", productionNumber)) {
    return false;
  }

  const targetConcepts = new Set(
    targetClauses.flat().filter((token) => ["batch", "import"].includes(token)),
  );
  const actualConcepts = new Set(actualClauses.flat());
  return [...targetConcepts].every((concept) => actualConcepts.has(concept));
}

function proseListEquivalent(actual, target, { ordered = false } = {}) {
  if (!Array.isArray(actual) || !Array.isArray(target) || actual.length !== target.length) {
    return false;
  }
  if (ordered) return target.every((value, index) => proseEquivalent(actual[index], value));
  const unmatched = [...actual];
  return target.every((value) => {
    const index = unmatched.findIndex((candidate) => proseEquivalent(candidate, value));
    if (index < 0) return false;
    unmatched.splice(index, 1);
    return true;
  });
}

const UNRESOLVED_CONCEPT_WORDS = new Map(
  Object.entries({
    cost: ["cost", "estimate", "estimated", "estimates", "monthly", "price", "pricing"],
    pending: [
      "await",
      "awaiting",
      "needed",
      "needs",
      "open",
      "outstanding",
      "pending",
      "remain",
      "remains",
      "wait",
      "waiting",
    ],
    response: ["feedback", "input", "reply", "response"],
    verify: ["check", "confirm", "review", "validate", "verify"],
    "speech-provider": ["audio", "provider", "speech", "voice"],
  }).flatMap(([concept, words]) => words.map((word) => [word, concept])),
);

function unresolvedConcepts(value) {
  return new Set(
    significantMeetingWords(value).map((word) => UNRESOLVED_CONCEPT_WORDS.get(word) || word),
  );
}

function unresolvedItemCovered(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  const actualNumbers = new Set(summaryOverviewNumbers(actual));
  if (summaryOverviewNumbers(target).some((number) => !actualNumbers.has(number))) return false;
  const observed = unresolvedConcepts(actual);
  const required = unresolvedConcepts(target);
  if (!required.size) return Boolean(actual.trim());
  for (const entity of ["banner", "finance", "support"]) {
    if (required.has(entity) && !observed.has(entity)) return false;
  }
  if (required.has("sign") && required.has("copy")) {
    if (!observed.has("sign") || !observed.has("copy")) return false;
  }
  if (required.has("speech-provider") && !observed.has("speech-provider")) return false;
  const overlap = [...required].filter((word) => observed.has(word)).length;
  return overlap >= Math.max(1, Math.ceil(required.size * 0.6));
}

function unresolvedListEquivalent(actual, target) {
  if (!Array.isArray(actual) || !Array.isArray(target) || actual.length !== target.length) {
    return false;
  }
  if (!target.length) return true;

  function matchDistinct(requiredIndex, remainingObserved) {
    if (requiredIndex === target.length) return true;
    for (let index = 0; index < remainingObserved.length; index += 1) {
      if (!unresolvedItemCovered(remainingObserved[index], target[requiredIndex])) continue;
      if (
        matchDistinct(requiredIndex + 1, [
          ...remainingObserved.slice(0, index),
          ...remainingObserved.slice(index + 1),
        ])
      ) {
        return true;
      }
    }
    return false;
  }

  return matchDistinct(0, actual);
}

const SUMMARY_OVERVIEW_GENERIC_WORDS = new Set([
  "analysis",
  "covered",
  "discussed",
  "meeting",
  "planning",
  "reviewed",
  "sizing",
  "structure",
  "team",
  "topic",
  "topics",
]);
const SUMMARY_OVERVIEW_CORE_CONCEPTS = new Set([
  "batch",
  "cost",
  "import",
  "mobile",
  "retry",
  "speech-provider",
]);
const SUMMARY_OVERVIEW_MATERIAL_FAMILIES = new Set([
  "desktop",
  "hiring",
  "mobile",
  "real-estate",
  "revenue",
]);

function summaryOverviewConceptWord(word) {
  if (
    [
      "cost",
      "costing",
      "costs",
      "estimate",
      "estimated",
      "estimates",
      "estimation",
      "monthly",
      "price",
      "prices",
      "pricing",
    ].includes(word)
  ) {
    return "cost";
  }
  if (["batch", "batched", "batches", "batching"].includes(word)) return "batch";
  if (["retry", "retried", "retries", "retrying"].includes(word)) return "retry";
  if (["import", "imported", "importing", "imports"].includes(word)) return "import";
  if (["provider", "providers", "speech", "voice"].includes(word)) return "speech-provider";
  if (["desktop", "desktops"].includes(word)) return "desktop";
  if (["headcount", "hiring", "recruiting", "recruitment"].includes(word)) return "hiring";
  if (["lease", "leases", "property", "real-estate"].includes(word)) return "real-estate";
  if (["revenue", "revenues", "sale", "sales"].includes(word)) return "revenue";
  return word;
}

function summaryOverviewNumbers(value) {
  return [
    ...new Set(
      constraintClauses(value)
        .flat()
        .filter((word) => /^\d+$/.test(word)),
    ),
  ].sort();
}

function summaryOverviewConceptWords(value) {
  return new Set(
    significantMeetingWords(value)
      .map(summaryOverviewConceptWord)
      .filter(
        (word) =>
          !/^\d+$/.test(word) &&
          !SUMMARY_OVERVIEW_GENERIC_WORDS.has(word) &&
          !PROSE_STOP_WORDS.has(word),
      ),
  );
}

function summaryOverviewEquivalent(actual, target) {
  if (typeof actual !== "string" || typeof target !== "string") return false;
  if (actual.toLocaleLowerCase("en-US") === target.toLocaleLowerCase("en-US")) return true;
  const actualNumbers = new Set(summaryOverviewNumbers(actual));
  if (summaryOverviewNumbers(target).some((number) => !actualNumbers.has(number))) {
    return false;
  }
  const actualClauses = constraintClauses(actual);
  const targetClauses = constraintClauses(target);
  for (const environment of CONSTRAINT_ENVIRONMENTS) {
    const requiredEnvironmentNumbers = environmentConstraintNumbers(targetClauses, environment);
    if (!requiredEnvironmentNumbers.size) continue;
    const observedEnvironmentNumbers = environmentConstraintNumbers(actualClauses, environment);
    if (
      [...requiredEnvironmentNumbers].some((number) => !observedEnvironmentNumbers.has(number)) ||
      [...observedEnvironmentNumbers].some((number) => !requiredEnvironmentNumbers.has(number))
    ) {
      return false;
    }
  }
  const required = summaryOverviewConceptWords(target);
  const observed = summaryOverviewConceptWords(actual);
  if (!required.size) return proseEquivalent(actual, target);
  const requiredCore = [...required].filter((word) => SUMMARY_OVERVIEW_CORE_CONCEPTS.has(word));
  if (requiredCore.some((word) => !observed.has(word))) return false;
  if (
    [...observed].some(
      (word) => SUMMARY_OVERVIEW_MATERIAL_FAMILIES.has(word) && !required.has(word),
    )
  ) {
    return false;
  }
  const overlap = [...required].filter((word) => observed.has(word)).length;
  const minimum = required.size <= 2 ? required.size : Math.ceil(required.size * 0.7);
  return overlap >= Math.max(1, minimum);
}

function summaryArgumentsEquivalent(actual, target) {
  const validation = validateGeneralToolArguments("create_meeting_summary", actual);
  if (!validation.valid || !isPlainRecord(target)) return false;
  if (
    !Array.isArray(actual.action_items) ||
    !Array.isArray(target.action_items) ||
    actual.action_items.length !== target.action_items.length
  ) {
    return false;
  }
  const unmatchedActions = [...actual.action_items];
  const actionsMatch = target.action_items.every((expected) => {
    const index = unmatchedActions.findIndex(
      (candidate) =>
        candidate?.owner === expected.owner &&
        candidate?.due_date === expected.due_date &&
        actionTitleEquivalent(candidate?.title, expected.title),
    );
    if (index < 0) return false;
    unmatchedActions.splice(index, 1);
    return true;
  });
  return (
    actionsMatch &&
    summaryOverviewEquivalent(actual.overview, target.overview) &&
    proseListEquivalent(actual.decisions, target.decisions) &&
    unresolvedListEquivalent(actual.unresolved_items, target.unresolved_items)
  );
}

export function generalMeetingToolArgumentsEquivalent(toolName, actual, expected) {
  if (!isPlainRecord(actual) || !isPlainRecord(expected)) return false;
  switch (toolName) {
    case "create_meeting_summary":
      return summaryArgumentsEquivalent(actual, expected);
    case "upsert_action_item":
      return (
        actual.owner === expected.owner &&
        actual.due_date === expected.due_date &&
        actionTitleEquivalent(actual.title, expected.title)
      );
    case "create_jira_ticket":
      return (
        actual.project_key === expected.project_key &&
        actual.issue_type === expected.issue_type &&
        actual.priority === expected.priority &&
        jiraSummaryEquivalent(actual.summary, expected.summary) &&
        jiraDescriptionEquivalent(actual.description, expected.description)
      );
    case "create_spreadsheet_workbook":
      return (
        spokenFilenameEquivalent(actual.filename, expected.filename) &&
        spokenWorkbookSheetEquivalent(actual.sheet_name, expected.sheet_name, actual.filename) &&
        spokenIdentifierListEquivalent(actual.columns, expected.columns) &&
        workbookPurposeEquivalent(actual.purpose, expected.purpose)
      );
    case "create_document":
      return (
        actual.filename === expected.filename &&
        canonicalJson(actual.sections) === canonicalJson(expected.sections) &&
        actionTitleEquivalent(actual.title, expected.title) &&
        proseEquivalent(actual.purpose, expected.purpose)
      );
    case "create_presentation":
      return (
        actual.filename === expected.filename &&
        actionTitleEquivalent(actual.title, expected.title) &&
        proseEquivalent(actual.audience, expected.audience) &&
        proseListEquivalent(actual.slide_outline, expected.slide_outline, { ordered: true })
      );
    case "search_project_files":
      return (
        actual.scope === expected.scope &&
        actual.max_results === expected.max_results &&
        proseEquivalent(actual.query, expected.query)
      );
    default:
      return false;
  }
}

export function normalizeGeneralMeetingExpectedCalls(
  expectedCalls,
  { catalog = GENERAL_MEETING_TOOL_CATALOG, aggregateDecisionAnchorEndMs = null } = {},
) {
  if (!Array.isArray(expectedCalls) || expectedCalls.length > 128) {
    throw new TypeError("General meeting expected calls must contain at most 128 entries");
  }
  const byName = new Map(catalog.map((entry) => [entry?.name, entry]));
  if (byName.size !== catalog.length || [...byName.keys()].some((name) => !name)) {
    throw new TypeError("General meeting tool catalog is invalid");
  }
  const requestIds = new Set();
  const normalized = expectedCalls.map((call, index) => {
    if (!isPlainRecord(call) || !isPlainRecord(call.arguments)) {
      throw new TypeError(`General meeting expected call ${index + 1} is invalid`);
    }
    const descriptor = byName.get(call.name);
    if (!descriptor) {
      throw new TypeError(`General meeting expected call ${index + 1} uses an unknown tool`);
    }
    const requestId = call.applicationRequestId ?? call.arguments.request_id;
    if (
      typeof requestId !== "string" ||
      !REQUEST_ID_RE.test(requestId) ||
      requestId !== call.arguments.request_id ||
      requestIds.has(requestId)
    ) {
      throw new TypeError(`General meeting expected call ${index + 1} has an invalid request id`);
    }
    requestIds.add(requestId);
    const allowedKeys = Object.keys(descriptor.parameters?.properties || {});
    const modelArguments = Object.fromEntries(
      allowedKeys
        .filter((key) => Object.hasOwn(call.arguments, key))
        .map((key) => [key, clone(call.arguments[key])]),
    );
    const fullKeys = Object.keys(call.arguments).sort();
    const expectedFullKeys = ["request_id", ...allowedKeys].sort();
    if (
      fullKeys.length !== expectedFullKeys.length ||
      fullKeys.some((key, keyIndex) => key !== expectedFullKeys[keyIndex])
    ) {
      throw new TypeError(
        `General meeting expected call ${index + 1} must contain only canonical tool fields and request_id`,
      );
    }
    const validation = validateGeneralToolArguments(call.name, modelArguments);
    if (!validation.valid) {
      throw new TypeError(`General meeting expected call ${index + 1} arguments are invalid`);
    }
    const decisionAnchorEndMs = call.decisionAnchorEndMs ?? null;
    const correctionAnchorEndMs = call.correctionAnchorEndMs ?? null;
    for (const [label, value] of Object.entries({
      decisionAnchorEndMs,
      correctionAnchorEndMs,
    })) {
      if (value !== null && (!Number.isFinite(value) || value < 0)) {
        throw new TypeError(`General meeting expected call ${index + 1} ${label} is invalid`);
      }
    }
    if (
      correctionAnchorEndMs !== null &&
      (decisionAnchorEndMs === null || correctionAnchorEndMs <= decisionAnchorEndMs)
    ) {
      throw new TypeError(`General meeting expected call ${index + 1} correction is invalid`);
    }
    return {
      name: call.name,
      applicationRequestId: requestId,
      arguments: clone(call.arguments),
      modelArguments: validation.value,
      decisionAnchorEndMs,
      correctionAnchorEndMs,
      effectiveAnchorEndMs: correctionAnchorEndMs ?? decisionAnchorEndMs,
    };
  });
  const anchored = normalized.some((call) => call.decisionAnchorEndMs !== null);
  if (anchored && normalized.some((call) => call.decisionAnchorEndMs === null)) {
    throw new TypeError("General meeting calls must either all have decision anchors or none");
  }
  if (anchored) {
    for (let index = 0; index < normalized.length; index += 1) {
      const call = normalized[index];
      const previous = normalized[index - 1];
      if (previous && call.decisionAnchorEndMs <= previous.effectiveAnchorEndMs) {
        throw new TypeError("General meeting call anchors must preserve strict source order");
      }
    }
    if (
      Number.isFinite(aggregateDecisionAnchorEndMs) &&
      normalized.at(-1).effectiveAnchorEndMs > aggregateDecisionAnchorEndMs
    ) {
      throw new TypeError("General meeting aggregate anchor precedes its final call anchor");
    }
  }
  return normalized;
}

export function createGeneralMeetingCompanionExecutor({
  expectedCalls,
  catalog = GENERAL_MEETING_TOOL_CATALOG,
  aggregateDecisionAnchorEndMs = null,
  sourceAudioStartedAtMs = null,
  clock = Date.now,
}) {
  if (typeof clock !== "function") throw new TypeError("General meeting clock is required");
  const calls = normalizeGeneralMeetingExpectedCalls(expectedCalls, {
    catalog,
    aggregateDecisionAnchorEndMs,
  });
  if (
    sourceAudioStartedAtMs !== null &&
    (!Number.isFinite(sourceAudioStartedAtMs) || sourceAudioStartedAtMs < 0)
  ) {
    throw new TypeError("General meeting source-audio start is invalid");
  }
  const state = createGeneralMeetingCompanionState();
  const committedCalls = [];
  const attempts = [];

  async function execute(call, { receivedAtMs = null } = {}) {
    const ordinal = attempts.length + 1;
    let providerArguments = null;
    try {
      providerArguments =
        typeof call?.arguments === "string" ? JSON.parse(call.arguments) : clone(call?.arguments);
    } catch {
      providerArguments = null;
    }
    const expected = calls[committedCalls.length] || null;
    const effectiveReadyAtMs =
      expected && sourceAudioStartedAtMs !== null && Number.isFinite(expected.effectiveAnchorEndMs)
        ? sourceAudioStartedAtMs + expected.effectiveAnchorEndMs
        : null;
    const receivedAt = receivedAtMs ?? clock();
    let code = "committed";
    if (!expected) code = "unexpected_extra_call";
    else if (call?.name !== expected.name) code = "unexpected_tool_order";
    else if (Number.isFinite(effectiveReadyAtMs) && receivedAt < effectiveReadyAtMs) {
      code = "premature_call";
    } else if (
      !isPlainRecord(providerArguments) ||
      !generalMeetingToolArgumentsEquivalent(
        expected.name,
        providerArguments,
        expected.modelArguments,
      )
    ) {
      code = "arguments_mismatch";
    }

    const applicationInjections = expected ? { request_id: expected.applicationRequestId } : {};
    const attempt = {
      ordinal,
      name: typeof call?.name === "string" ? call.name : String(call?.name || ""),
      arguments: clone(providerArguments),
      providerArguments: clone(providerArguments),
      applicationInjected: clone(applicationInjections),
      applicationInjections: clone(applicationInjections),
      applicationRequestId: expected?.applicationRequestId || null,
      canonicalArguments: expected ? clone(expected.arguments) : null,
      receivedAtMs: receivedAt,
      effectiveReadyAtMs,
      code,
      committed: false,
    };
    if (code !== "committed") {
      attempts.push(attempt);
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: code,
        attempt: clone(attempt),
      };
    }

    const committedAt = clock();
    const invocation = state.invoke(expected.name, expected.modelArguments, {
      applicationRequestId: expected.applicationRequestId,
    });
    if (!invocation.ok) {
      attempt.code = invocation.code;
      attempts.push(attempt);
      return {
        ok: false,
        result: null,
        committedAt: null,
        mutationApplied: false,
        error: invocation.code,
        attempt: clone(attempt),
      };
    }
    attempt.committed = true;
    attempt.receipt = clone(invocation.receipt);
    attempts.push(attempt);
    committedCalls.push({
      name: expected.name,
      arguments: clone(expected.arguments),
      committedAt,
      receipt: clone(invocation.receipt),
    });
    return {
      ok: true,
      result: clone(expected.arguments),
      committedAt,
      mutationApplied: true,
      applicationInjected: clone(applicationInjections),
      applicationInjections: clone(applicationInjections),
      receipt: clone(invocation.receipt),
      attempt: clone(attempt),
    };
  }

  function stop() {
    state.stop();
  }

  function snapshot() {
    return clone({
      attempted: attempts.length,
      expectedCallCount: calls.length,
      committed:
        committedCalls.length === 1
          ? committedCalls[0].arguments
          : committedCalls.map((entry) => ({
              name: entry.name,
              arguments: entry.arguments,
            })),
      committedCalls,
      attempts,
      expectedCalls: calls,
      state: state.snapshot(),
    });
  }

  return { execute, stop, snapshot };
}

function deterministicResult(name, args, requestId) {
  switch (name) {
    case "create_meeting_summary":
      return {
        summary_ref: `inert:summary/${requestId}`,
        overview: args.overview,
        decision_count: args.decisions.length,
        action_count: args.action_items.length,
        unresolved_count: args.unresolved_items.length,
      };
    case "upsert_action_item":
      return { item_ref: `inert:action/${requestId}`, ...args };
    case "create_jira_ticket":
      return {
        ticket_ref: `inert:jira/${args.project_key}/${requestId}`,
        summary: args.summary,
        issue_type: args.issue_type,
        priority: args.priority,
      };
    case "create_spreadsheet_workbook":
      return {
        artifact_ref: `inert:workbook/${requestId}/${args.filename}`,
        filename: args.filename,
        sheet_name: args.sheet_name,
        column_count: args.columns.length,
      };
    case "create_document":
      return {
        artifact_ref: `inert:document/${requestId}/${args.filename}`,
        filename: args.filename,
        title: args.title,
        section_count: args.sections.length,
      };
    case "create_presentation":
      return {
        artifact_ref: `inert:presentation/${requestId}/${args.filename}`,
        filename: args.filename,
        title: args.title,
        slide_count: args.slide_outline.length,
      };
    case "search_project_files":
      return {
        search_ref: `inert:search/${requestId}`,
        query: args.query,
        scope: args.scope,
        matches: [],
      };
    default:
      throw new TypeError(`Unsupported general meeting tool: ${name}`);
  }
}

function requireApplicationRequestId(value) {
  if (typeof value !== "string" || !REQUEST_ID_RE.test(value)) {
    throw new TypeError("Application request id is invalid");
  }
  return value;
}

export function createDeterministicToolReceipt(name, args, { sequence, applicationRequestId }) {
  const validation = validateGeneralToolArguments(name, args);
  if (!validation.valid) {
    throw new TypeError(`Cannot create receipt: ${validation.errors.join(",")}`);
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 128) {
    throw new TypeError("Receipt sequence must be an integer from 1 through 128");
  }
  const requestId = requireApplicationRequestId(applicationRequestId);
  const digest = sha256Value({
    sequence,
    tool: name,
    applicationRequestId: requestId,
    arguments: validation.value,
  });
  return deepFreeze({
    receipt_id: `inert-${digest.slice(0, 24)}`,
    sequence,
    tool: name,
    request_id: requestId,
    arguments_sha256: sha256Value(validation.value),
    effect: "in_memory_only",
    result: deterministicResult(name, validation.value, requestId),
  });
}

function boundedAttemptSummary(name, args, validation) {
  if (validation.valid) return { tool: name, arguments: validation.value };
  return {
    tool: typeof name === "string" ? name.slice(0, 96) : String(name).slice(0, 96),
    argumentKeys: isPlainRecord(args)
      ? Object.keys(args)
          .slice(0, 16)
          .map((key) => key.slice(0, 64))
      : [],
    errors: validation.errors.slice(0, 16),
  };
}

export function createGeneralMeetingCompanionState() {
  const records = Object.fromEntries(
    [...new Set(Object.values(RECORD_KEYS))].map((key) => [key, []]),
  );
  const attempts = [];
  const requestIds = new Set();
  let stopped = false;

  function invoke(name, args, context) {
    const sequence = attempts.length + 1;
    if (sequence > 128) {
      return { ok: false, code: "attempt_limit_reached", sequence: 128 };
    }
    const validation = validateGeneralToolArguments(name, args);
    const requestId = context?.applicationRequestId;
    let code = "tool_committed";
    if (stopped) code = "runtime_stopped";
    else if (!validation.valid)
      code = validation.errors.includes("unknown_tool") ? "unknown_tool" : "malformed_arguments";
    else if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId))
      code = "invalid_application_request_id";
    else if (requestIds.has(requestId)) code = "duplicate_request_id";

    if (code !== "tool_committed") {
      attempts.push({
        sequence,
        ok: false,
        code,
        ...boundedAttemptSummary(name, args, validation),
      });
      return { ok: false, code, sequence };
    }

    const receipt = createDeterministicToolReceipt(name, validation.value, {
      sequence,
      applicationRequestId: requestId,
    });
    requestIds.add(requestId);
    records[RECORD_KEYS[name]].push({
      applicationRequestId: requestId,
      arguments: validation.value,
      receipt,
    });
    attempts.push({
      sequence,
      ok: true,
      code,
      tool: name,
      applicationRequestId: requestId,
      arguments: validation.value,
      receipt,
    });
    return { ok: true, code, sequence, receipt: clone(receipt) };
  }

  function stop() {
    const alreadyStopped = stopped;
    stopped = true;
    return { ok: true, stopped: true, alreadyStopped };
  }

  function snapshot() {
    return clone({
      schemaVersion: 1,
      binding: GENERAL_MEETING_COMPANION_BINDING,
      stopped,
      records,
      attempts,
      counters: {
        attempted: attempts.length,
        committed: attempts.filter((attempt) => attempt.ok).length,
        rejected: attempts.filter((attempt) => !attempt.ok).length,
      },
    });
  }

  return { invoke, stop, snapshot };
}
