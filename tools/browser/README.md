# Browser kit

Scripts that drive a visible Chrome window with Puppeteer, for end-to-end
tests of the extension and for a teammate's own window in a meeting. Each
browser uses its own project-local profile under `.local/browser/<profile>/`,
never your personal Chrome profile, and nothing here deletes profile data.

## Setup

The wrapper scripts expect Node 22.23.2 unpacked under `.tools/` (for example
`.tools/node-v22.23.2-linux-x64/` or `.tools/node-v22.23.2-win-x64/`, from
nodejs.org) and the kit's packages installed:

```bash
npm --prefix tools/browser ci
```

Chrome is found in its standard install locations; set `USEFULNOTE_CHROME_PATH`
to use another one.

## Commands

Run from the repository root (`scripts/browser/run.ps1` on Windows takes the
same arguments):

| Command                                     | What it does                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/browser/run.sh start`              | Opens the dedicated Chrome with the extension loaded and records it                                                                             |
| `scripts/browser/run.sh status`             | Reports whether that browser is running                                                                                                         |
| `scripts/browser/run.sh operate <op>`       | One action in the open page: `navigate <url>`, `trigger-action`, `join-as-guest <name>`, `meet-status`, `leave`, `controls`, `seat-diagnostics` |
| `scripts/browser/run.sh screenshot <label>` | Saves a screenshot under `.local/artifacts/browser/`                                                                                            |
| `scripts/browser/run.sh prove`              | Checks the extension end to end without Meet (below)                                                                                            |
| `scripts/browser/run.sh stop`               | Closes the browser and confirms its process exited                                                                                              |
| `scripts/browser/run.sh test`               | Runs the kit's own tests                                                                                                                        |

Set `USEFULNOTE_BROWSER_PROFILE` to choose a profile, for example a separate
one for Meet:

```bash
USEFULNOTE_BROWSER_PROFILE=usefulnote-meet-live scripts/browser/run.sh start
USEFULNOTE_BROWSER_PROFILE=usefulnote-meet-live scripts/browser/run.sh operate navigate https://meet.google.com/
```

You sign in to the visible window yourself; credentials never enter the
scripts or their output.

## What `prove` checks

It opens the extension's popup through Chrome's own extension action, then, in
a second profile, plays a known 880 Hz tone in a local page and runs the
popup's "Check tab audio". That proves the tab-audio capture path works. It is
not a Meet or speech-provider test.

## How the kit stays safe to rerun

Every start and stop is recorded in an append-only journal under the profile
folder, with the browser's process identity. A command refuses to act on a
browser it cannot positively identify as its own (a different profile, a
replaced process, a changed extension), and it never guesses: an unclear state
is reported, not overwritten.

## The development broker

`extension-reload-broker.mjs` is a small local server (port 43128) used during
development. It tells the extension when its source changed so it reloads
itself, serves the demo's test audio, carries the one-command demo's request to
the extension, and lists which teammates are waiting to be let into a meeting.
