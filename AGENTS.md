# Working on agent-colleague

This file is for a coding agent (Claude Code, Codex, Cursor or similar) or a
developer opening the repository for the first time.

## What this is

An AI colleague, John, who joins a Google Meet call, listens, uses
permission-controlled tools (workbooks, project file search), and replies in
the meeting chat. Three parts: a Chrome extension (`extension/`), a local
Node.js helper (`helper/`), and the tools (`tools/capability-runtime/`). The
product's working name in the code is UsefulNote.

## Read first, in this order

1. `docs/project-status.md`: what is proven, what is not, and the next steps.
   Start new work from its "What to do next" list.
2. `docs/setup-and-demo.md`: how to set up and run the demo meeting.
3. `docs/developer-guide.md`: how the parts work together and where to change
   them.

## Rules for changing the code

- **Run the checks before calling anything done:** `npm test`,
  `npm run test:node`, `npm run test:browser-tools`, `npm run lint`,
  `npm run format:check`, `npm run check:extension`. GitHub runs the same on
  every push to `main`.
- **After editing anything in `extension/`, refresh its source fingerprint:**
  `node scripts/extension-reload-marker.mjs --write`. A test fails if you
  forget, and the demo would run stale code.
- **The extension has no build step.** Its scripts share one scope; each file
  lists the names it uses from others in a `/* global … -- from X */` comment.
  Keep those comments and the load order in `background.js` current: ESLint
  rejects a name used without one, and `npm run check:extension` checks the
  load order.
- **Tools are granted, not assumed.** A new tool is registered, granted,
  offered to the model, and given a chat line; the developer guide's "Adding a
  tool" section lists the four places.
- **Never claim a file was created before it is checked on disk.** John's own
  chat lines follow this rule: "saved" is posted only after the tool's result
  is read back.
- **Name the evidence when reporting a result:** a unit test, a replay of the
  recording, or a real Meet call. Only a real Meet call proves the product
  works.
- **Keep secrets out of git.** API keys live in `secrets/`, and meeting
  records and logs in `.local/`; both are ignored. Never commit a meeting code,
  a personal path or a key.
- **The demo recording is pinned by its fingerprint** (a SHA-256 hash) in
  `tools/browser/extension-reload-broker.mjs` and
  `extension/src/background/fixture-contracts.js`. Do not change the file
  without updating both pins.

## Good first tasks

The first item in `docs/project-status.md` ("Prove live mode in a real
meeting") needs a person in the meeting. Without one, the code-only items are
applying the dashboard's tool choices to each session, and building one of
the listed but unbuilt tools.
