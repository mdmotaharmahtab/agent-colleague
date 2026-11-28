# Developer guide

UsefulNote, the AI colleague in this repository, works in four hops: a Chrome
extension listens to a Google Meet tab, a helper program on the same computer
lets a live speech model decide what was asked, the helper runs the matching
tool, and the extension posts the result in the meeting chat. Everything runs
on one computer; there is no server.

**Who this is for:** a developer who knows JavaScript and Node.js, has not
seen this code, and wants to change or extend what John does.

**Four words used throughout.** _John_ is the name the colleague answers to
in the meeting; people address him like any coworker. A _teammate_ is one such
AI colleague with its own name: John works inside your own Meet tab, and other
teammates can join from their own Chrome window. A _session_ is one run from
pressing Start to pressing Stop. A _tool_ is one action John may take, such as
writing rows into a workbook.

**What exists today:** the extension, the helper, the tools (Excel workbooks,
project file search, action items, meeting summaries), the local dashboard,
and teammates who join from their own Chrome window. **What has been proven in
a real meeting:** John acting on a recorded office conversation played into a
real Google Meet call. **Not yet:** John acting on a live conversation in a real
meeting ("live mode" below has passed its tests but has not been tried in
Meet), joining meetings automatically from a calendar, more tools, a hosted
service.

Throughout this guide we follow one real request from that kind of run, on
2026-09-20. In the recorded conversation a colleague says the usage rate is now
18.50 per active user, the approved quote, and John records it. Earlier in the
same meeting John had created an empty "Spending model tracker" workbook, so
the chat then shows
`🤖 UsefulNote: Saved: Component: Usage, Model: 18.50 per active user, Notes:
Approved quote. Spending model tracker now has 1 row.`, and the workbook file
is on disk.

## The whole system

```mermaid
flowchart LR
  Meet["Google Meet tab<br/>(the extension)"]
  Capture["Audio capture<br/>(the extension)"]
  Helper["Helper program<br/>(Node.js, port 43127)"]
  Model["Live speech model<br/>(OpenAI or Gemini)"]
  Tools["Tools"]
  Files[("Workbook files")]
  Record[("Meeting record<br/>.local/meetings/")]
  Dash["Dashboard<br/>(port 43129)"]

  Meet -- "① tab audio" --> Capture
  Capture -- "② audio chunks over a WebSocket" --> Helper
  Helper -- "③ audio stream" --> Model
  Model -- "④ tool call" --> Helper
  Helper -- "⑤ runs the tool" --> Tools
  Tools -- "⑥ writes and re-reads" --> Files
  Helper -- "⑦ chat line after the tool succeeds" --> Meet
  Helper -- "⑧ every event" --> Record
  Record -- "⑨ read" --> Dash
```

**Figure 1.** The parts, and what passes between them in time order.

The usage request goes down this path once. The speaker's voice is in the
tab's audio (①). The extension captures it and sends it to
the helper (②), which streams it to the speech model (③). The model hears
"John" and a request, and answers with a tool call: a request to run one named
tool, here the one that writes rows into a workbook, with the workbook and row
as arguments (④). The helper runs that tool (⑤), which writes the workbook and
reads it back to check every cell (⑥). Only then does the helper send the chat
line, which the extension types into Meet's chat (⑦). Each step is also
appended to the meeting's record (⑧), which the dashboard shows (⑨).

The sections below follow the same order. A short glossary at the end repeats
every term this guide defines.

## The Meet tab: where John listens and speaks

**What it is for.** The extension is how John is present in the meeting
without a separate bot account: it runs inside the user's own Meet tab. It
adds a small UsefulNote panel with a Start button, reads Meet's captions for
speaker names, and types John's replies into the meeting chat. For the usage
request, the "Saved" line appears here.

**What starts it and what runs it.** Chrome loads it from `extension/`;
step 4 of [setup-and-demo.md](setup-and-demo.md) gives the steps. Extension code runs in
three places: a _content script_ runs inside the web page and can read and
click it; a _service worker_ runs in the background, once for the whole
browser, and holds state; an _offscreen page_ is a hidden page the extension
opens because only a page, not the service worker, may hold an audio stream.
They talk to each other by passing Chrome extension messages.
`extension/manifest.json` declares which files run where:

| Script                                                                                       | Runs in            | Job                                                                                                                                                 |
| -------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/content.js` and the files in `src/content/`, with `src/meet.js` and `src/transcript.js` | The Meet page      | The panel, captions, posting chat lines, letting teammates in from the waiting room, and a test panel for replaying recordings                      |
| `src/background.js`, which loads the files in `src/background/`                              | The service worker | Owns the session: starts and stops it (`session-lifecycle.js`), checks each chat line from the helper and passes it to the page (`action-relay.js`) |
| `src/offscreen.js`, with `src/audio.js` and `src/action/relay.js`                            | The offscreen page | Captures the tab's audio and holds the connection to the helper (next section)                                                                      |
| `src/popup.js`                                                                               | The toolbar popup  | Settings, including which engine John uses                                                                                                          |

**Table 1.** The extension's scripts.

`src/meet.js` keeps every Meet page detail (buttons, chat box, captions) in
one place, because Meet changes its page often. `postChatMessage()` there
types a line into the chat and adds the visible prefix `🤖 UsefulNote:` so
people can tell John's lines from the user's.

**What it reads and writes.** It reads the page and Meet's captions, and keeps
the session's state in Chrome's session storage, which lasts until the browser
closes. It writes nothing to disk. Chat lines arrive from the service worker
as messages of type `POST_CHAT`.

**How it fails, and how you would notice.** When Meet changes its page,
buttons are not found: the panel cannot join or post. Update the page details
in `src/meet.js` and the sample page in `tests/meet.test.js` together. When the
helper is not running, the session cannot start.

## Audio capture: from the tab to the helper

**What it is for.** The speech model needs the meeting's audio, not Meet's
captions. The offscreen page captures the tab's audio stream, converts it to
the sample rate the model expects, and sends it to the helper in chunks. For
the usage request, this is how the speaker's words reach the model at all.

**What starts it and what runs it.** When the user presses Start, the
background worker gets a capture stream for the tab from Chrome
(`chrome.tabCapture`) and opens `src/offscreen.js`. That page resamples with
`src/audio.js` and sends audio through `src/action/relay.js`, a WebSocket
client for `ws://127.0.0.1:43127/v1/action`. The same connection later
carries John's chat lines back.

```text
tab capture (chrome.tabCapture) ─► offscreen.js ─► audio.js (resample) ─► relay.js ─► helper
```

**Figure 2.** The audio path inside the extension.

In a replayed test meeting, `src/meet-audio-bridge.js` also runs inside the
Meet page and plays the recording into the call as if it came from a
microphone. In an ordinary meeting it stays switched off.

**What it reads and writes.** It reads the tab's audio and writes a start
message, then audio chunks, then a stop message to the helper. The start
message names three things:

- the _route_: which engine and model John uses, such as
  `openai-live-delegated` (OpenAI) or `gemini-live-direct` (Gemini). An engine
  that can call tools is an _action engine_;
- the _task kind_: which set of tools John gets. The usage request uses
  `safe_local_tools` (workbooks and file search); the others are
  `action_item`, `meeting_summary` and `general_meeting_companion` (every kind
  of tool at once);
- the _mode_: live for a real conversation, fixture for a replayed recording
  ("Live mode and fixture mode" below).

**How it fails, and how you would notice.** No sound reaches the model when
the tab is muted or capture is refused; the panel shows no transcript. The
transcription-only engines (Deepgram, AssemblyAI) take another path: their
speech-to-text clients in `src/stt/` show a transcript in the panel, never
reach the helper, and never call tools.

## The helper decides and runs a tool

**What it is for.** The helper is the only place that talks to an action
engine and the only place that touches files. Keeping both in one local
program means the extension never holds the engine's API key and the model
can never write a file directly. Older code and test names call the helper
the "sidecar". For the usage request, this is where the tool call arrives and
becomes a saved row:

```text
model's tool call ─► is this tool allowed for John? ─► tool writes a new revision
   ─► reopen the file, compare every cell ─► result to the model ─► chat line to Meet
                       (any "no" or mismatch: John reports the failure instead)
```

**Figure 3.** What happens to one tool call.

**What starts it and what runs it.** You start it with
`node helper/cli.mjs`. It listens on
`ws://127.0.0.1:43127/v1/action` (`server.mjs`; the message format is in
`protocol.mjs`). When the extension sends a
start message, `createSessionController()` in `controller.mjs` opens one
session: it connects to the chosen model through `direct-clients.mjs`,
forwards audio, and handles each tool call the model makes. `controller.mjs`
is the session's wiring; each job has its own module next to it, such as
`session-start.mjs` (checking the start message), `audio-intake.mjs`,
`safe-local-calls.mjs` (workbook and search tools), `chat-text.mjs` (the words
John posts) and `delivery.mjs` (confirming a chat line was posted).

**What it reads and writes.** A tool call arrives as a name and arguments,
for example:

```json
{
  "name": "write_rows",
  "arguments": {
    "filename": "Spending model tracker",
    "sheet": "Structure",
    "rows": [
      {
        "cells": [
          { "column": "Component", "value": "Usage" },
          { "column": "Model", "value": "18.50 per active user" },
          { "column": "Notes", "value": "Approved quote" }
        ]
      }
    ],
    "key_column": "Component"
  }
}
```

`key_column` names the column that identifies a row: if a row with
Component "Usage" already existed, John would update it instead of adding a
second one.

`runToolCall()` in `controller.mjs` routes it by task kind; for the workbook
and search tools, `runCall()` in `safe-local-calls.mjs` checks that John may
use the tool, then hands it to the tool. The workbook tool writes a new
revision of the file, never overwriting an earlier one, so a bad save cannot
destroy good data and the record can point at the exact file. Here that is
`outputs/un-276/<run id>/spending model tracker.revision-0001.xlsx`, one
folder per session; `un-276` is an old milestone number kept in paths and file
names. The tool then reopens the file and compares every cell with what it
meant to write. The helper sends the model the result and the extension the
chat line: `Saved: …`. API keys are read from
`secrets/<provider>_api_key/api_key.txt` and never leave this process.

**How it fails, and how you would notice.** No speech-model key: the session
never starts and the extension shows the error. A tool John may not use: the
model is told it was refused, and nothing is written. A wrong cell
after saving: the tool raises an error, and the chat says the save failed
rather than "Saved".

## The tools

**What they are for.** A tool is one thing John may do on the computer. Each
one is permission-controlled: a session lists the tools John is granted, and
anything else is refused before it runs. For the usage request, the tool is
the workbook writer.

**How John decides which tool to call.** The code never decides; the model
does, from two texts it receives when the session starts. The first is John's
instructions: `MEETING_COLLEAGUE_PROMPT` and `GENERAL_MEETING_COMPANION_PROMPT`
in `helper/general-meeting-companion.mjs`, combined with the meeting's date,
participants and John's name in `helper/session-start.mjs`. The second is each
tool's name, description and argument schema. For `write_rows` the description
says it adds rows "or update[s] the row whose key_column value matches". To
change how John behaves, edit these texts first, then the code.

**What runs them.** They live in `tools/capability-runtime/`:

| File                                                              | Tool or role                                                                                                                                             |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry.mjs`                                                    | Registers each tool with its argument schema, what it may touch, and how its result is verified                                                          |
| `safe-local-session.mjs`                                          | One meeting's session: which tools John is granted and where they may write                                                                              |
| `excel-workbook-capability.mjs`                                   | `create_workbook`, `write_rows`, `read_range`, `list_workbooks`                                                                                          |
| `build-workbook.mjs`, `xlsx-cells.mjs`, `workbook-files.mjs`      | Write the `.xlsx` with ExcelJS, read it back, and save each revision without overwriting                                                                 |
| `spending-workbook-capability.mjs`, `build-spending-workbook.mjs` | An older tool with one fixed spending layout, used when a session does not turn on the workbook tools above; they reuse its matching of spoken row names |
| `local-project-search.mjs`                                        | `search_project_files`, a read-only search of the project folder                                                                                         |

**Table 2.** The tool files.

Action items (`upsert_action_item`) and meeting summaries
(`create_meeting_summary`) write no file, so they skip revisions and receipts.
`extension/src/action-state.js` and `helper/meeting-summary.mjs` keep them in
memory for the session and post them to chat.

**What they write.** Only below `outputs/`, each save a new numbered
revision. The helper also keeps a _receipt_ for each call: its record that the
tool really ran and what it produced. Before John may post "Saved" or "Done",
the extension checks that a matching receipt exists, so the model cannot
announce work that never happened.

**How they fail.** Every failure has a code (for example
`workbook_not_found`, or `premature_call` when a replayed test meeting has not
yet reached the request) that the model receives and that the meeting record
keeps.

## The meeting record and the dashboard

**What they are for.** Everything a session sees and does is kept on disk so
you can look back: who said what, which tools ran, which files changed, which
chat lines went out. The dashboard is a local web page to browse that.

**What runs them.** `helper/meeting-record.mjs` writes one
folder per meeting, `.local/meetings/<started>-<meeting code>-<run>/`, with
`events.jsonl` (every event as it happens) and `record.json` (the meeting so
far: transcript from captions and the model, tool calls, files, chat lines).
The helper starts the dashboard, `tools/dashboard/server.mjs`, at
`http://127.0.0.1:43129`. The page itself is plain JavaScript in
`tools/dashboard/app/`; `tools/dashboard/store.mjs` keeps your teammates in
`.local/dashboard/teammates.json`.

| You want to see                          | Look in                                 |
| ---------------------------------------- | --------------------------------------- |
| The usage request's tool call and result | `events.jsonl`, the `write_rows` events |
| What John said in chat                   | `record.json`, the chat lines           |
| The same, as a page                      | The dashboard, open the meeting         |

**Table 3.** Where to look.

**How it fails.** If the helper stops mid-meeting, `events.jsonl` still has
everything up to that point; `record.json` is rewritten whole each time, so it
is never half-written.

## Teammates in their own window

**What it is for.** Besides John inside the user's own tab, another teammate
can join as a separate participant with its own name. The helper opens a
separate Chrome window, signed in once to the teammate's own Google account,
with its own copy of the extension; that window asks to join. The user's
extension recognises the name in Meet's waiting room and lets it in. The
teammates are listed on the dashboard's Teammates page.

**What runs it.** `helper/teammate-seats.mjs` drives the browser kit
(`tools/browser/`, explained in `tools/browser/README.md`) to start the
window, open the meeting and ask to join. A small local server on port 43128,
`tools/browser/extension-reload-broker.mjs`, tells the user's extension which
teammates are waiting; `src/content/lobby-admission.js` admits only those
names. The server was first written to reload the extension during
development, hence its name.

```text
Teammates page "Bring into meeting" ─► teammate-seats.mjs ─► browser kit opens the teammate's window
   ─► window asks to join ─► broker lists the teammate as waiting
   ─► user's extension sees the name in Meet's waiting room ─► clicks Admit
   ─► teammate's own extension starts a live session in its window
```

**Figure 4.** A teammate joining a meeting.

**How it fails.** Meet refuses visitors who are not signed in to meetings
created by personal accounts, so an unsigned window is never admitted. The
window has no microphone, so a teammate replies in chat, not by voice. The
window is managed with PowerShell, so teammate windows work only on Windows.

## One request, hop by hop

| Hop | What happens                        | Where in the code                                                                         |
| --- | ----------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | Speaker talks in Meet               | the user's Meet tab (audio only)                                                          |
| 2   | Tab audio captured                  | `src/background/session-lifecycle.js` → `src/offscreen.js`                                |
| 3   | Audio sent to the helper            | `src/action/relay.js` → `ws://127.0.0.1:43127/v1/action`                                  |
| 4   | Session receives audio              | `helper/server.mjs` → `controller.mjs` `createSessionController()`                        |
| 5   | Audio streamed to the model         | `direct-clients.mjs` (route `openai-live-delegated`)                                      |
| 6   | Model calls `write_rows`            | `controller.mjs` `runToolCall()` → `safe-local-calls.mjs` `runCall()`                     |
| 7   | Tool allowed? Then write and verify | `capability-runtime/excel-workbook-capability.mjs`, `build-workbook.mjs`                  |
| 8   | Receipt and chat text               | `safe-local-calls.mjs`, `chat-text.mjs` `safeLocalWriteConfirmation()`                    |
| 9   | Chat line to the extension          | `src/action/relay.js` → `src/background/action-relay.js` (`POST_CHAT`) → `src/content.js` |
| 10  | Typed into Meet chat                | `src/meet.js` `postChatMessage()`                                                         |
| 11  | Kept for later                      | `helper/meeting-record.mjs` → `.local/meetings/…`                                         |

**Table 4.** The usage request through the code.

In hop 9 the chat line travels back over the same WebSocket to the offscreen
page, whose `relay.js` passes it to the service worker. The worker's
`action-relay.js` checks the receipt, then sends `POST_CHAT` to the page.

Every hop has tests; hops 4 to 8 are exercised end to end, without Meet, in
`tests/un276-sidecar-integration.test.mjs`.

## Live mode and fixture mode

The start message sets the mode, and the mode decides when John may act. A
_fixture_ is a recorded test meeting together with the tool calls it should
lead to.

|                              | Live mode                                      | Fixture mode                                                                                |
| ---------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Used by                      | Start in a real meeting; every teammate window | The one-command demo (`tools/meeting-eval/demo-run.mjs`); the test panel                    |
| Audio                        | The meeting as it happens                      | The fixture's recording, played into a real Meet call                                       |
| A tool call is accepted when | Its arguments match the tool's schema          | It is a call the fixture expects, and the recording has reached the moment it was asked for |
| Why                          | There is no script to compare against          | A change that breaks John's behaviour fails a test                                          |

**Table 5.** The two modes.

The usage request ran in fixture mode. Live mode was added afterwards; it
passes its unit and integration tests but has not yet run in a real meeting.
The `general_meeting_companion` task kind still needs a fixture: it has no
live form yet, because its checks were built around a fixture's expected
calls.

## Working on the code

### Running and testing

```bash
npm install
npm --prefix tools/browser ci
```

| Command                      | What it checks                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `npm test`                   | The extension and other `*.test.js` files, with Vitest                                            |
| `npm run test:node`          | The helper, tools, dashboard and fixtures, with Node's built-in test runner                       |
| `npm run test:browser-tools` | The browser kit                                                                                   |
| `npm run lint`               | ESLint (`eslint.config.js`)                                                                       |
| `npm run format:check`       | Prettier (`.prettierrc.json`)                                                                     |
| `npm run check:extension`    | That every file the extension names exists and its scripts load in order, without starting Chrome |

**Table 6.** The checks. GitHub runs all of them on every push and pull
request to `main` (`.github/workflows/ci.yml`);
[setup-and-demo.md](setup-and-demo.md) has the steps to run John in a meeting.
In a fresh clone, 2 node:test tests and 5 browser-kit tests report as skipped:
they need local recordings or symbolic links. `tests/human-capture.test.mjs`
is in no script on purpose: it opens Chrome to test an evaluation tool, not
the product.

### Conventions

- **Two kinds of JavaScript.** The extension is plain browser scripts with no
  build step, so Chrome loads the files as written. Everything else is Node.js
  ECMAScript (ES) modules (`.mjs`).
- **Comments say what and why, in the present tense.** History belongs in
  commit messages.
- **Extension files share one scope.** Chrome runs the worker's files, and
  the content script's files, as plain scripts in one shared scope. Each file
  lists at its top which names it uses from the others, for example
  `/* global … -- from shared.js */`, which doubles as a map of who depends
  on whom.
- **The extension carries a fingerprint of its own source.** `background.js`,
  `content.js` and `meet-audio-bridge.js` embed a hash of the extension's
  files, which the test tools compare with the files on disk to know the
  loaded extension is current. After editing anything in `extension/`, run
  `node scripts/extension-reload-marker.mjs --write`; a test fails if you
  forget.
- **Nothing secret in the repository.** Keys live in `secrets/`, and
  meeting records and logs in `.local/`; both are ignored by git. The one
  recording that ships is the demo's, in `tools/meeting-eval/fixtures/audio/`.

### Adding a tool or an engine

A new tool needs four changes:

```text
register it ─► grant it ─► offer it to the model ─► give it a chat line
(a file like     (SAFE_LOCAL_     (SAFE_LOCAL_APPROVED_      (chat-text.mjs)
 excel-workbook-  GRANTS)          PROVIDER_TOOL_NAMES)
 capability.mjs)
```

**Figure 5.** Where a new tool is wired in.

1. Register it in a file like `excel-workbook-capability.mjs`, with
   `createCapabilityRegistry().register()` (`registry.mjs`): its name,
   description and argument schema, what it runs, and how its result is
   verified. The existing workbook tools are the worked example to copy.
2. Grant it in `SAFE_LOCAL_GRANTS` (`safe-local-session.mjs`). The grant is
   the check at run time: an ungranted call is refused.
3. Offer it to the model: add its name to
   `SAFE_LOCAL_APPROVED_PROVIDER_TOOL_NAMES` in `safe-local-calls.mjs`. The
   offer decides what the model is told exists. Keeping the two lists apart
   means a tool can be built and tested before John is told about it.
4. Give it a chat line for its result in `chat-text.mjs`, and a test.

An engine starts as a new entry in `ACTION_ROUTE_SPECS`
(`direct-clients.mjs`): provider, model, WebSocket address and key file, plus
a client for that provider's live protocol. The list of route names is
repeated in the extension (popup, panel, service worker, relay),
`session-start.mjs` and the dashboard, so search the repository for an
existing route name such as `gemini-live-direct` and add the new one next to
each match.

## What comes next

| Next step                             | Why                                                                             | Where to start                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prove live mode in a real meeting     | It is tested only below the Meet level                                          | Start in a meeting with an action engine                                                                                                             |
| A live form for the meeting companion | It still needs a fixture                                                        | `helper/general-meeting-companion.mjs`, `helper/meeting-actions.mjs`                                                                                 |
| Join meetings from the calendar       | Teammates arrive without anyone pressing Start                                  | The dashboard's Teammates page, `teammate-seats.mjs`                                                                                                 |
| Apply the dashboard's tool choices    | Every session gets the same tools, whatever was picked for the teammate         | Each teammate's `tools` list in `tools/dashboard/store.mjs`, and `SAFE_LOCAL_GRANTS` in `safe-local-session.mjs`, which a session's grants come from |
| A voice for teammates                 | Their windows have no microphone                                                | `meet-audio-bridge.js`                                                                                                                               |
| Teammate windows on Linux and macOS   | They manage the window with PowerShell                                          | `teammate-seats.mjs`                                                                                                                                 |
| More tools                            | Jira tickets, documents and presentations are in John's tool list but not built | `GENERAL_MEETING_TOOL_CATALOG` in `helper/general-meeting-companion.mjs`, then "Adding a tool"                                                       |

**Table 7.** The path forward.

## When a result looks wrong

Walk the path backwards, from what you saw to what produced it.

| You see                      | Look at                                                                                        | It usually means                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| A wrong or missing chat line | The meeting in the dashboard, or `.local/meetings/…/events.jsonl`                              | Whether there was a tool call and a result                          |
| A result, but no chat line   | The chat line's delivery result in `events.jsonl`, then `src/meet.js`                          | No receipt matched, or Meet's chat box moved                        |
| No tool call at all          | The transcript in `record.json`, then the route and mode in the start message (`events.jsonl`) | The model did not hear a request                                    |
| A refused tool call          | The code in its result                                                                         | The tool was not granted, or the arguments did not match its schema |
| A wrong file                 | The receipt and the revision it names                                                          | Compare the revision with what the tool call asked for              |
| Nothing happens              | Port 43127, and the extension panel                                                            | The helper is not running, or the session never started             |

**Table 8.** Debugging backwards.

## Glossary

| Term                                           | Meaning                                                                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| John                                           | The name the colleague answers to in the meeting.                                                                                                    |
| Teammate                                       | An AI colleague with its own name; John in your own tab, others in their own Chrome window.                                                          |
| Session                                        | One run from pressing Start to pressing Stop.                                                                                                        |
| Tool                                           | One action John may take, such as `write_rows`.                                                                                                      |
| Extension                                      | The Chrome extension in `extension/`, running inside the user's Meet tab.                                                                            |
| Content script, service worker, offscreen page | Where extension code runs: inside the web page; in the background for the whole browser; in a hidden page that may hold audio.                       |
| Helper                                         | The local Node.js program in `helper/`; older code calls it the "sidecar".                                                                           |
| Route                                          | An engine choice, such as `openai-live-delegated` or `gemini-live-direct`. An engine that can call tools is an action engine.                        |
| Task kind                                      | What John is set up to do in a session: `safe_local_tools` (workbooks and search), `action_item`, `meeting_summary`, or `general_meeting_companion`. |
| Tool call                                      | The model's request to run one named tool with arguments, such as `write_rows`.                                                                      |
| Receipt                                        | The helper's record that a tool really ran and what it produced, kept so John only reports work that happened.                                       |
| Fixture                                        | A recorded test meeting together with the tool calls it should lead to.                                                                              |
| Live mode / fixture mode                       | Live: a real conversation, any request. Fixture: a fixture's recording replayed and checked against the calls it expects.                            |
| Teammate seat                                  | A teammate's own Chrome window that joins a meeting as a separate participant.                                                                       |
| Broker                                         | The small local server on port 43128 that lists waiting teammates and reloads the extension during development.                                      |
| `un276`, `un007` in names                      | Old milestone numbers from the original project, kept because tests and paths use them.                                                              |
