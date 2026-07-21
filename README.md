# UsefulNote

An extensible AI meeting participant for Google Meet, built as a **Chrome extension**.
The long-term goal is an active teammate that listens, remembers across meetings,
answers when addressed, and takes actions through pluggable tools — built
incrementally, one verifiable step at a time.

## Why a Chrome extension (not a joining bot)?

As of 2026, Google Meet flags third-party notetaker **bots** as "potential risk"
and defaults to denying them entry, and self-hosted/DIY bots reliably hit
reCAPTCHA and "you can't join" from datacenter IPs. The industry (tl;dv,
Fireflies, Fathom, Supernormal) has pivoted to **Chrome extensions** and
desktop capture for Meet. An extension rides your own authenticated Meet
session, so there is no bot to admit, no reCAPTCHA, no vendor account, and no
company email required — and from inside the tab it can read captions, read the
chat, and post to the chat (the agent's text "chime in").

## Current status — Step 1

The extension can:

- detect when you are in a Google Meet and show an "active" badge,
- read live captions into a buffer (when captions are turned on in Meet),
- post a message into the meeting chat from the popup.

Nothing else yet: no backend, no transcription pipeline, no agent/LLM, no memory.

## Project layout

- `extension/manifest.json` — MV3 manifest.
- `extension/src/meet.js` — pure, testable Meet DOM helpers (selectors live here).
- `extension/src/content.js` — content script (presence badge, captions, messaging).
- `extension/src/popup.{html,css,js}` — popup UI (status, captions, post-to-chat).
- `tests/` — unit tests (Vitest + jsdom) for the DOM helpers.

## Develop

```bash
npm install
npm test              # unit tests
npm run lint          # eslint
npm run format        # prettier --write
pre-commit install    # optional: run hooks on commit
```

## Load & test in Chrome

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** and select the `extension/` folder.
3. Join a Google Meet (a personal Google account is fine — no company email needed).
   If the Meet tab was already open before loading the extension, the popup will
   inject itself on first open; a tab reload also works if anything seems stale.
4. Click the UsefulNote toolbar icon: it should show `In meeting <code>`.
5. Type a message and click **Post to chat** — it should appear in the Meet chat.
6. Turn on captions in Meet to see live captions in the popup.

> The DOM selectors in `extension/src/meet.js` target Meet's current UI and may
> need updating if Google changes it. They are isolated and unit-tested so tuning
> them is easy.

## Known limitations (Step 1)

- **Selectors are English-only and UI-version-specific.** They rely on Meet's
  `aria-label`s (e.g. "Send a message", "Chat with everyone", "Captions"). Other
  locales or a Meet UI change will require updating `extension/src/meet.js`.
- **Chat composer may be a rich editor.** If Meet uses a `contenteditable`
  editor, setting text + dispatching `input` may not always enable send; the code
  handles textarea and contenteditable plus an Enter fallback, but this path
  needs verification against live Meet.
- **Captions must be turned on** in Meet, and only the currently visible lines
  are captured (no long-term history yet).
- Real end-to-end verification (bot-free, in an actual meeting) is a manual step
  — see "Load & test in Chrome" above.
