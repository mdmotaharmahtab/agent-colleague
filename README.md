# agent-colleague

An AI colleague for Google Meet, in progress. It runs as a Chrome extension
in your own browser, with a small helper program on your computer.
The product's working name is **UsefulNote**, so you will see that name in
the code.

This commit is a snapshot of the code on the day this became true: **Dashboard pages for teammates, tools and settings**.
The newest commit has the full README.

## Timeline so far

| Date       | Milestone                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------- |
| 2026-06-30 | Project started                                                                             |
| 2026-07-21 | Chrome extension in Google Meet: detects the meeting, reads captions, posts to chat         |
| 2026-07-21 | Rolling meeting transcript and a labelled assistant prefix in chat                          |
| 2026-07-21 | Streaming speech-to-text from meeting audio, with side-by-side engine comparison            |
| 2026-09-12 | Tab-audio capture and in-extension transcription                                            |
| 2026-09-13 | A real Google Meet call transcribed end to end                                              |
| 2026-09-13 | First listening-to-action loop: a local helper turns what was said into tool calls          |
| 2026-09-14 | Action engine chosen by testing candidates on realistic meeting audio                       |
| 2026-09-14 | John works a real meeting end to end: hears requests, writes the workbook, confirms in chat |
| 2026-09-14 | The whole demonstration runs from one command                                               |
| 2026-09-19 | A record of every meeting and a local dashboard to browse it                                |
| 2026-09-20 | Dashboard pages for teammates, tools and settings                                           |

## Trying this snapshot

Requirements: Node.js 22 and Google Chrome.

```bash
npm install
npm test
```

Load the extension: open `chrome://extensions`, turn on Developer mode,
choose "Load unpacked" and pick the `extension/` folder. Then join a Google
Meet call.
