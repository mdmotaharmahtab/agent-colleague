// Placeholder data for the clickable mock. Shapes match record.json from
// tools/action-eval/sidecar/meeting-record.mjs so real data drops in later.

const DAY = 24 * 60 * 60 * 1000;
const base = Date.parse("2026-09-19T14:00:00Z");

function record({ code, startedAtMs, durationMs, status, participants, lines, cards, artifacts }) {
  const merged = lines.map(([offsetS, speaker, text]) => ({
    atMs: startedAtMs + offsetS * 1000,
    speaker,
    text,
    source: speaker ? "captions" : "provider",
  }));
  const actions = [];
  const communications = [];
  const teammateSpeech = [];
  for (const card of cards) {
    const atMs = startedAtMs + card.at * 1000;
    if (card.kind === "tool") {
      actions.push({
        atMs,
        completedAtMs: atMs + 900,
        kind: "tool_call",
        name: card.name,
        capabilityId: card.capabilityId,
        ok: card.ok !== false,
        mutationApplied: card.mutationApplied === true,
        resultCode: card.ok === false ? card.code : "capability_verified",
        arguments: card.arguments,
        verification: card.verification ?? null,
        value: card.value ?? null,
      });
    } else if (card.kind === "chat") {
      communications.push({
        atMs,
        requestedAtMs: atMs - 300,
        kind: card.chatKind,
        text: card.text,
        status: card.status ?? "delivered",
        intent: card.intent ?? null,
        reason: card.reason ?? null,
      });
    } else if (card.kind === "said") {
      teammateSpeech.push({ atMs, endAtMs: atMs + 1500, text: card.text });
    }
  }
  return {
    schemaVersion: 1,
    status,
    directoryName: `${new Date(startedAtMs).toISOString().replace(/[:.]/g, "")}-${code}-mock`,
    meeting: {
      code,
      date: new Date(startedAtMs).toISOString().slice(0, 10),
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      endedAt: status === "recording" ? null : new Date(startedAtMs + durationMs).toISOString(),
      endedAtMs: status === "recording" ? null : startedAtMs + durationMs,
      durationMs: status === "recording" ? null : durationMs,
    },
    teammate: {
      alias: "John",
      role: "coder",
      routeId: "openai-live-delegated",
      taskKind: "safe_local_tools",
    },
    participants,
    transcript: {
      captions: merged.filter((l) => l.source === "captions"),
      provider: [],
      merged,
      teammateSpeech,
    },
    actions,
    communications,
    refusals: communications
      .filter((entry) => entry.status !== "delivered")
      .map((entry) => ({
        kind: entry.kind,
        text: entry.text,
        status: entry.status,
        reason: entry.reason,
      })),
    artifacts,
    outcome: {
      reason: status === "complete" ? "stopped" : status,
      counters: { toolCalls: actions.length },
    },
    recorder: {
      eventCount: 140,
      captionCount: merged.length,
      providerSegmentCount: 300,
      failures: [],
    },
  };
}

const people = (...names) =>
  names.map((name) =>
    name === "John" ? { name, kind: "teammate", role: "coder" } : { name, kind: "human" },
  );

export const MOCK_TEAMMATES = [
  {
    alias: "John",
    role: "coder",
    description:
      "Listens for concrete work, keeps the spreadsheet and files honest, confirms each save.",
    tools: [
      "create_workbook",
      "write_rows",
      "read_range",
      "list_workbooks",
      "search_project_files",
    ],
    meetings: 3,
  },
  {
    alias: "Eric",
    role: "financial analyst",
    description: "Placeholder for a future specialist: budgets, run-rates, scenario comparisons.",
    tools: ["create_workbook", "write_rows", "read_range"],
    meetings: 0,
    placeholder: true,
  },
];

export const MOCK_MEETINGS = [
  record({
    code: "jjj-kkkk-lll",
    startedAtMs: base + 2 * 60 * 60 * 1000,
    durationMs: 0,
    status: "recording",
    participants: people("Maya", "Priya", "Eli", "John"),
    lines: [
      [
        3,
        "Maya",
        "...no, that's off the March deck. We can't walk into the finance review with two models.",
      ],
      [9, "Priya", "Mm. And there's two files in the folder, which is half the problem."],
      [
        14,
        "Maya",
        "Yeah. John, have a poke around the project and work out which spending model assumptions file is actually the latest.",
      ],
      [31, "Eli", "While he does that: base platform is a hundred and twenty a month, flat."],
      [40, "Priya", "Usage is twenty a user."],
      [43, "Maya", "Per active user, not per seat."],
    ],
    cards: [
      {
        kind: "said",
        at: 16,
        text: "I'll look for the spending model assumptions files and report what I can verify.",
      },
      {
        kind: "tool",
        at: 18,
        name: "search_project_files",
        capabilityId: "project.search",
        arguments: { query: "spending model assumptions", max_results: 5 },
        value: {
          matches: [
            { path: "docs/assumptions-v2.xlsx", line: 1 },
            { path: "docs/assumptions-march.xlsx", line: 1 },
          ],
        },
      },
      {
        kind: "chat",
        at: 24,
        chatKind: "clarification",
        text: "I can find both files but I can't open them to compare dates. They're at docs/assumptions-v2.xlsx and docs/assumptions-march.xlsx. Want me to note that in the tracker?",
      },
      {
        kind: "chat",
        at: 45,
        chatKind: "remark",
        text: "Noted. Usage at 20 per active user, not per seat.",
      },
    ],
    artifacts: [],
  }),
  record({
    code: "aaa-bbbb-ccc",
    startedAtMs: base - 4 * 60 * 60 * 1000,
    durationMs: 3 * 60 * 1000 + 4000,
    status: "complete",
    participants: people("Maya", "Priya", "Eli", "John"),
    lines: [
      [3, "Maya", "John, start us a tracker. Spending model tracker, tab called structure."],
      [8, "Maya", "Base platform first, a hundred and twenty thousand a month, flat."],
      [22, "Priya", "Usage is twenty a user."],
      [25, "Maya", "Per active user, not per seat."],
      [48, "Maya", "Swap usage to eighteen fifty, that's the approved quote."],
      [66, "Priya", "And support's about six thousand a month, but it hasn't cleared procurement."],
      [90, "Eli", "Implementation is a one-off, forty-five thousand."],
      [120, null, "Okay, I think that's the structure. Let's wrap."],
    ],
    cards: [
      {
        kind: "said",
        at: 5,
        text: "On it. Spending model tracker, tab structure. Adding base platform at 120,000 a month, flat.",
      },
      {
        kind: "tool",
        at: 10,
        name: "create_workbook",
        capabilityId: "workbook.create",
        mutationApplied: true,
        arguments: {
          filename: "Spending model tracker.xlsx",
          sheet: "structure",
          headers: ["Component", "Amount", "Currency", "Frequency", "Basis", "Notes"],
        },
        value: {
          path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0001.xlsx",
          revision: 1,
          rowCount: 0,
          sha256: "3f0c…9a1e",
          bytes: 3720,
        },
      },
      {
        kind: "chat",
        at: 12,
        chatKind: "progress",
        text: "Created Spending model tracker with Component, Amount, Currency, Frequency, Basis, Notes.",
      },
      {
        kind: "tool",
        at: 13,
        name: "write_rows",
        capabilityId: "workbook.write_rows",
        mutationApplied: true,
        arguments: {
          filename: "Spending model tracker.xlsx",
          sheet: "structure",
          key_column: "Component",
          rows: [
            {
              cells: [
                { column: "Component", value: "Base platform" },
                { column: "Amount", value: 120000 },
                { column: "Frequency", value: "Monthly" },
              ],
            },
          ],
        },
        value: {
          path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0002.xlsx",
          revision: 2,
          rowCount: 1,
          sha256: "77ab…c2d0",
          bytes: 3969,
          rowsUpdated: 0,
        },
      },
      {
        kind: "chat",
        at: 14,
        chatKind: "progress",
        text: "Saved: Base platform (120,000, Monthly). Spending model tracker now has 1 row.",
      },
      { kind: "said", at: 27, text: "Noted. Usage at 20 per active user, not per seat." },
      {
        kind: "tool",
        at: 50,
        name: "write_rows",
        capabilityId: "workbook.write_rows",
        mutationApplied: true,
        arguments: {
          filename: "Spending model tracker.xlsx",
          sheet: "structure",
          key_column: "Component",
          rows: [
            {
              cells: [
                { column: "Component", value: "Usage" },
                { column: "Amount", value: 18.5 },
                { column: "Basis", value: "Per active user" },
              ],
            },
          ],
        },
        value: {
          path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0003.xlsx",
          revision: 3,
          rowCount: 2,
          sha256: "e828…18de",
          bytes: 3968,
          rowsUpdated: 1,
          mergedFromKey: "Usage",
          mergedIntoKey: "Usage services",
        },
      },
      {
        kind: "chat",
        at: 51,
        chatKind: "progress",
        text: 'Updated: Usage (18.5, Per active user) (matched "Usage" to the existing "Usage services" line). Spending model tracker now has 2 rows.',
      },
      { kind: "said", at: 52, text: "Updated usage to 18.50 per active user. The 20 is gone." },
      {
        kind: "chat",
        at: 100,
        chatKind: "completion",
        text: "I created the spending-model workbook with 3 components here: outputs/un-276/un276-5651ada0/Spending model tracker.revision-0003.xlsx. I verified the saved file.",
        status: "failed",
        reason: "completion_before_commit:finalization_receipt",
      },
      {
        kind: "chat",
        at: 124,
        chatKind: "completion",
        text: "I created the spending-model workbook with 3 components here: outputs/un-276/un276-5651ada0/Spending model tracker.revision-0003.xlsx. I verified the saved file.",
      },
    ],
    artifacts: [
      {
        path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0001.xlsx",
        revision: 1,
        rowCount: 0,
        bytes: 3720,
        sha256: "3f0c…9a1e",
        tool: "create_workbook",
      },
      {
        path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0002.xlsx",
        revision: 2,
        rowCount: 1,
        bytes: 3969,
        sha256: "77ab…c2d0",
        tool: "write_rows",
      },
      {
        path: "outputs/un-276/un276-5651ada0/Spending model tracker.revision-0003.xlsx",
        revision: 3,
        rowCount: 3,
        bytes: 3968,
        sha256: "e828…18de",
        tool: "write_rows",
      },
    ],
  }),
  record({
    code: "ddd-eeee-fff",
    startedAtMs: base - DAY - 60 * 60 * 1000,
    durationMs: 3 * 60 * 1000,
    status: "complete",
    participants: people("Maya", "Priya", "John"),
    lines: [
      [2, "Maya", "Quick one. John, which of the two assumptions files is the latest?"],
      [30, "Priya", "I'll send the deck after."],
    ],
    cards: [
      {
        kind: "chat",
        at: 6,
        chatKind: "clarification",
        text: "I can find both files but I can't open them to compare dates. Want me to note that in the tracker?",
      },
    ],
    artifacts: [],
  }),
  record({
    code: "ggg-hhhh-iii",
    startedAtMs: base - DAY - 3 * 60 * 60 * 1000,
    durationMs: 60 * 1000,
    status: "aborted",
    participants: people("Maya", "John"),
    lines: [[1, "Maya", "Testing, testing."]],
    cards: [],
    artifacts: [],
  }),
];

export const MOCK_CUSTOMIZE = {
  skills: [
    {
      name: "spreadsheet-tracker",
      by: "UsefulNote",
      desc: "Keep a running tracker of decisions and figures as they are said; confirm each save.",
      users: 3,
      added: true,
    },
    {
      name: "project-search",
      by: "UsefulNote",
      desc: "Find files and lines in the approved project folder, read-only.",
      users: 3,
      added: true,
    },
    {
      name: "meeting-summary",
      by: "UsefulNote",
      desc: "Draft a grounded recap from the transcript when asked. (placeholder)",
      users: 0,
    },
  ],
  connectors: [
    {
      name: "Google Meet",
      by: "UsefulNote",
      desc: "Listen and speak in Meet through the extension.",
      users: 3,
      added: true,
    },
    {
      name: "Jira",
      by: "placeholder",
      desc: "Create and update tickets from the meeting. Arrives with the tool ecosystem milestone.",
      users: 0,
    },
    {
      name: "Slack",
      by: "placeholder",
      desc: "Post recaps and follow-ups to a channel.",
      users: 0,
    },
  ],
  plugins: [
    {
      name: "Excel workbook toolset",
      by: "UsefulNote",
      desc: "create_workbook, write_rows, read_range, list_workbooks with verified receipts.",
      users: 3,
      added: true,
    },
  ],
};
