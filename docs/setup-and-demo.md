# Set up and run the demo

This guide takes you from a fresh clone to John working a real Google Meet
call. He hears the recorded budget meeting that every proven run used, builds
the spending spreadsheet, and replies in the meeting chat. It takes about
30 minutes the first time. For how the parts work inside, read
[developer-guide.md](developer-guide.md); for what is proven and what to build
next, read [project-status.md](project-status.md).

**The demo in one paragraph.** One command creates a Meet call in your Chrome
and opens it in two tabs. One tab plays the recording into the call as if it
were a person speaking, and the other is where John listens. The recording is
110 seconds of two colleagues, Maya and Priya, talking through a budget.
Three times they ask "John" by name: find the latest assumptions file, start a
spreadsheet, and correct a price. In between they add two more lines without
saying his name. A correct run ends with a workbook
of three rows: base platform 120,000 a month, usage 18.50 per active user,
implementation 45,000 one-off, and no row for support.

## Before you start

| You need                                        | Check it                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| Windows (the only system it has been tested on) | -                                                                         |
| Node.js 22                                      | `node --version` prints `v22.` something                                  |
| Google Chrome                                   | -                                                                         |
| A Google account signed in to that Chrome       | Opening `https://meet.google.com/new` starts a meeting                    |
| An OpenAI API key with credit                   | The default engine uses `gpt-live-1`, `gpt-5.5` and `gpt-5.6-sol` with it |
| (Optional) a Google Gemini API key              | Only for the alternative engine, see step 7                               |

The demo plays its audio through the extension, so you need no microphone,
camera or second device.

## Steps

**1. Clone and install.** Use the address from the repository's green
**Code** button on GitHub, or your fork's.

```bash
git clone <repository address>
cd agent-colleague
npm install
npm --prefix tools/browser ci
```

Expected: both installs finish without errors. The second one is for the
browser test kit and for teammates joining from their own window.

**2. Check the code before you change anything.**

```bash
npm test
npm run test:node
npm run test:browser-tools
npm run check:extension
```

Expected: every suite ends with zero failures. A few tests report as skipped
(2 in `test:node`, 5 in `test:browser-tools`): they need files or symbolic
links a fresh clone does not have. `npm install` also prints vulnerability
warnings from development packages; they do not stop anything here. One of
the tests confirms that
the recording in `tools/meeting-eval/fixtures/audio/` is byte for byte the
one the extension expects. If that test fails, the file was altered or not
fully downloaded: clone again.

**3. Put your OpenAI key where the helper reads it.**

Create the file `secrets/openai_api_key/api_key.txt` containing only the key.
The `secrets/` folder is ignored by git, so the key never gets committed.

**4. Load the extension in Chrome.**

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `extension/` folder of your clone.
3. Pin the UsefulNote icon to the toolbar.

Expected: "UsefulNote" appears in the list with no red "Errors" button. It
must be loaded this way, unpacked: the demo controls work only in a
development install.

**5. Run the demo.**

Keep Chrome open with a normal window, not minimised, then run:

```bash
node tools/meeting-eval/demo-run.mjs
```

The command starts the helper program, the dashboard and a small local server
that hands the recording to the extension, if they are not already running.
In its output the helper is called the "action sidecar" and the local server
the "reload broker"; the extension is "the plugin". The extension checks the
local server every 30 seconds, so "The plugin picked up the request." can take
up to half a minute. Expected output, over about three minutes:

```text
Started action sidecar (pid 1234); log: <clone>/.local/runtime/logs/sidecar-un281-<time>.stdout.log
Started reload broker (pid 5678); log: <clone>/.local/runtime/logs/reload-broker-un281-<time>.stdout.log
Plugin files are up to date.
Asked the plugin to create a meeting and run the demo.
The plugin picked up the request.
Meeting created: abc-defg-hij
Both tabs are open on the meeting.
Both tabs joined.
Both tabs prepared (one listens, one speaks).
John started.
Conversation playing (110 s)
Conversation finished.
Stopped, finishing…
Done.
Meeting: abc-defg-hij
Chat lines delivered: 10 of 10
Workbook: outputs/un-276/<run id>/Spending model tracker.revision-0003.xlsx (sha256 …)
Record: .local/runs/demo-run-<time>.json
```

The counts and the workbook's name vary: the model names the file, and the
number after `revision-` counts its saves. While it plays, watch the Meet chat
in the listening tab. John answers the requests, asks if something is unclear,
and confirms the rows once they are saved. The exact words differ from run to
run, because a model writes them.

**6. Check the result.**

- **The workbook** is the path on the `Workbook:` line. Open it in Excel: it
  should have the three rows from the paragraph at the top. The usage row
  should say 18.50, because the price correction replaced 20.
- **The meeting record** is in `.local/meetings/<time>-<meeting code>-<run id>/`.
  `record.json` holds what was said, by whom, and John's chat lines;
  `events.jsonl` holds every tool call and result.
- **The dashboard** at http://127.0.0.1:43129 shows the same record as a page.
- **The run record** on the `Record:` line holds each phase with its time,
  the chat lines and the workbook's fingerprint.

**7. (Optional) Try the other engine.**

```bash
node tools/meeting-eval/demo-run.mjs --engine gemini-live-direct
```

It needs `secrets/gemini_api_key/api_key.txt`. Gemini Live connects and
talks, but it is weaker here: in three runs it wrote a complete workbook in
none, and in one it stopped at two rows.

**8. (Optional) Try John in a meeting of your own.**

This is live mode: no recording and no expected answers. It passes its tests
but has not yet been tried in a real meeting, so treat a run as an experiment.

1. Start the helper and dashboard with `node helper/cli.mjs`, unless a demo
   run already started them (check http://127.0.0.1:43129).
2. Join a Meet call. The UsefulNote panel sits at the bottom left of the call.
3. In the panel, choose the engine "GPT-Live + GPT-5.5 actions" (the
   preselected engine only transcribes), choose **Spending tools**, leave the
   **Test meeting** menu on "Live meeting", and press **Start**.
4. Say something like "John, start a spreadsheet called Team Budget and put
   rent in at 2,000 a month." Press **Stop** when you are done.

The transcription-only engines (OpenAI, Deepgram, AssemblyAI) take their keys
in the toolbar icon's **Settings** panel instead of `secrets/`; they show a
transcript but never call tools.

## If a step fails

| What you see                                    | Likely cause and fix                                                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No "picked up" line after a minute              | The extension is not loaded unpacked, or Chrome is closed. Repeat step 4 and keep a Chrome window open                                                                                                        |
| "Plugin files changed; refreshing…" then a wait | Normal after editing `extension/`: the extension reloads itself within a minute                                                                                                                               |
| `Failed: demo_meeting_create_timeout`           | Meet was slow to create the meeting. Run the command again                                                                                                                                                    |
| `Failed: join_failed`                           | A tab did not get into the call. Look at the tab: a sign-in page means Chrome is not signed in to Google; anything else, run again. Every join failure seen so far (5 of 33 runs) was fixed or did not repeat |
| `Failed: start_failed`                          | The speech model refused the session: a missing or empty key file, or an OpenAI account with no credit left. The helper's log (`.local/runtime/logs/sidecar-un281-<time>.stdout.log`) names the reason        |
| Any other `Failed:` reason                      | The run record on the `Record:` line shows the last phase reached; the same name appears in `tools/meeting-eval/demo-run.mjs` and `extension/src/background/demo-runner.js`                                   |
| `Done.` but no `Workbook:` line                 | John heard the requests but no row was saved. Open `events.jsonl` in the meeting record: a refused tool call there names the reason                                                                           |
| Your helper change has no effect                | The demo reuses a helper already running on port 43127. Stop that process after changing helper code, and the next run starts a fresh one                                                                     |

## What happens behind the command

The command queues a request on the local server (port 43128). The extension
picks it up, opens the two tabs and joins them. The speaking tab sends the
recording into the call in place of a microphone. The listening tab captures
the call's audio and streams it to the helper (port 43127), which passes it to
the speech model. When the model asks for a tool, the helper checks the tool
is allowed, runs it, reads the file back, and only then sends the chat line.
In this demo each call is also checked against the ones the recording should
produce, at the moment it should produce them. A test that replays a
recording this way is called a fixture; the developer guide's "Live mode and
fixture mode" section has the details.

**Changing the recording.** The recording was voiced with Google's Gemini
text-to-speech from the plan in `tools/meeting-eval/fixtures/un276-natural-spending-v1.json`
by `generate-un276-natural-spending-v1.mjs`. A voice model never produces the
same bytes twice, so a new recording has a new fingerprint. Update it in both
places that pin it: `tools/browser/extension-reload-broker.mjs` and
`extension/src/background/fixture-contracts.js`. Then run the fingerprint
test and listen to the new file before trusting it.
