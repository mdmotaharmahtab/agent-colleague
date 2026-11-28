# agent-colleague

An AI colleague that joins your Google Meet call under a human name, listens
to the conversation, does real work when someone asks, and answers in the
meeting chat.

In a typical meeting someone says "John, can you put the platform cost in the
spending tracker, 120,000 a month?". John, the AI colleague, says in chat that
he is on it, writes the row into an Excel workbook on the computer, and
confirms each line as it is saved. Nobody has to open a separate app or type a
command.

The product's working name is **UsefulNote**, so you will see that name in the
code.

## How it works

Three pieces work together on your own computer.

1. **A Chrome extension** runs inside your Google Meet tab. It hears the
   meeting audio and reads Meet's captions for speaker names. It also posts
   John's replies into the meeting chat.
2. **A helper program** (Node.js) receives the audio from the extension and
   streams it to a live speech model. It decides when someone is asking John
   for something and runs the matching tool, such as creating or editing a
   workbook or searching project files. Every tool is permission-controlled:
   John can only use the tools the session grants him, and anything else is
   refused before it runs.
3. **A local dashboard** (http://127.0.0.1:43129) shows a record of every
   meeting: what was said, by whom, what John did, and the files he changed.
   It also lets you define teammates (name, role, tools) and choose providers.

A teammate can also join as **their own participant**. The helper opens a
separate Chrome window signed in to the teammate's Google account. That window
asks to join the meeting, and your extension recognises the name and lets it in
from the waiting room. The teammate then listens and replies from its own
window.

## Timeline

| Date       | Milestone                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-06-30 | Project started                                                                                                                               |
| 2026-07-21 | Extension in Meet: presence, captions, posting to chat; first live transcription                                                              |
| 2026-09-13 | Reliable transcription of a real Meet call from the tab's own audio                                                                           |
| 2026-09-14 | John holds up his end of a real meeting: hears requests, writes the workbook, confirms in chat. The whole demonstration runs from one command |
| 2026-09-19 | A record of every meeting and a local dashboard to browse it                                                                                  |
| 2026-09-20 | Teammates, tools and settings pages; teammates join Meet under their own name and are admitted automatically                                  |

The first commits follow these milestones, each a snapshot of the code on the
day the milestone was reached. The commits after them prepare the code for
other readers: clearer structure, comments and documentation, plus a few fixes
and live mode, each named in its commit message.

## Where things are

| Folder                      | What it holds                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `extension/`                | The Chrome extension: Meet integration, audio capture, chat                        |
| `helper/`                   | The helper program John runs in                                                    |
| `tools/capability-runtime/` | The tools John can use (workbooks, project search)                                 |
| `tools/dashboard/`          | The local dashboard                                                                |
| `tools/browser/`            | A kit that drives a project-local Chrome for end-to-end tests and teammate windows |
| `tools/meeting-eval/`       | Meeting fixtures, generators and evaluators used to choose and test the engine     |
| `tools/transcription-eval/` | The speech-to-text provider comparison                                             |
| `docs/setup-and-demo.md`    | Step-by-step setup, and running the demo with the recorded budget meeting          |
| `docs/project-status.md`    | What is proven, with the numbers, and what to build next                           |
| `docs/developer-guide.md`   | How the parts work together, how to change them, and what comes next               |
| `docs/vision.md`            | The product vision, written before the build                                       |

## Running it

Follow [docs/setup-and-demo.md](docs/setup-and-demo.md): about 30 minutes
from a fresh clone to John working a real Meet call. It ends with one command,

```bash
node tools/meeting-eval/demo-run.mjs
```

which creates a Meet call, plays the recorded budget meeting into it from a
second tab, and reports what John did. The recording ships in
`tools/meeting-eval/fixtures/audio/`.

Where the project stands and what to build next:
[docs/project-status.md](docs/project-status.md). A coding agent should start
from [AGENTS.md](AGENTS.md).

## Limits

This is a working prototype, not a product.

- The meetings John has been proven in used a recorded office conversation
  played into a real Google Meet call. Acting on a live conversation passes
  its tests but has not yet been tried in a real meeting.
- It runs on one computer, in your own browser. There is no hosted service.
- The tools you pick for a teammate on the dashboard are saved but not yet
  applied: every session gets the same fixed set of tools.
- John replies in chat. A teammate's own window has no microphone, so it does
  not speak.
- A teammate joining under its own name needs a Google account of its own,
  signed in once in its window. Meetings created by personal Google accounts
  do not admit visitors who are not signed in.
- Built and tested on Windows with Chrome and Node.js 22. Teammates joining
  from their own window currently need Windows.
- Workbooks are written with the open-source ExcelJS library and have no
  picture preview; open the .xlsx file to see one.

## Third-party material

Evaluation fixtures in earlier commits (from 2026-09-14) contain transcript
excerpts from the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/)
(University of Edinburgh and partners), licensed CC BY 4.0, reformatted for
those tests. Their audio was downloaded by a script, never stored here.

The demo recording in `tools/meeting-eval/fixtures/audio/` was voiced with
Google Gemini text-to-speech from the script in
`tools/meeting-eval/fixtures/un276-natural-spending-v1.json`.

## License

See [LICENSE](LICENSE).
