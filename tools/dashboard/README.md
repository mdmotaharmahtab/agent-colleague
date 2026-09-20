# UsefulNote dashboard

What happened in each meeting and what the AI teammate did, on your own machine.
Plain HTML, CSS, and JavaScript modules; no framework, no build step.

## Run it

```bash
node tools/dashboard/server.mjs
```

Then open <http://127.0.0.1:43129/> for real meeting records (read from
`.local/meetings/`, written by the helper program while John is in a call), or
<http://127.0.0.1:43129/?mock=1> for the clickable mock with placeholder data.

## How the files fit together

| File                | What it is                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `server.mjs`        | The web server: serves `app/`, answers `/api/meetings` and `/api/meetings/<id>`, and streams `/api/meetings/<id>/events` for live updates. |
| `app/index.html`    | The page shell: three regions (sidebar, main, details panel) and one script tag.                                                           |
| `app/app.js`        | The small program in the browser: state, the `#/…` router, `render()`, live follow. Read its header comment first.                         |
| `app/views.mjs`     | Pure functions that turn a meeting record into HTML. No DOM, no fetch, so Node tests can run them.                                         |
| `app/mock-data.mjs` | Placeholder records shaped exactly like the helper's `record.json`, so real data drops in without changing the views.                      |
| `app/styles.css`    | The look: dark, quiet, text-first; one accent colour; humans blue, teammates green.                                                        |
| `app/portal.mjs`    | Pure page functions for Teammates, Customize, and Settings (the portal).                                                                   |
| `store.mjs`         | Portal data on disk: teammates (`.local/dashboard/teammates.json`), the tool catalogue, provider presence, storage totals, trash moves.    |
| `api-portal.mjs`    | The only writes the server accepts: JSON POSTs from the dashboard's own pages to save or remove a teammate, or move a meeting to trash.    |

Tests: `node --test tests/dashboard-views.test.mjs tests/dashboard-server.test.mjs tests/dashboard-portal.test.mjs`.

Things worth knowing:

- Keys are never read, only checked for presence (the file exists and is not
  empty), so no secret can reach the page.
- Nothing is deleted. "Remove" moves a meeting folder to `.local/meetings-trash/`;
  empty that folder yourself when you are sure.
- Writes are refused unless they come from the dashboard's own origin, and the
  whole server answers only to `127.0.0.1` / `localhost` hosts.
- Removing a teammate appends it to `.local/dashboard/teammates.json.removed.jsonl`
  first, so nothing is lost; John is built in and cannot be removed or renamed.
- Every teammate has a stable `id` (John is `tm-john`); it says
  which teammate joins which meeting, so renaming keeps history.
- "Bring into meeting" (Teammates page) asks the helper to open a browser
  window of the teammate's own (a project-local Chrome profile under
  `.local/browser/usefulnote-seat-<name>/`), type the teammate's name into
  Meet's guest box, and ask to join. Your extension, hosting the meeting,
  admits only names that were brought in this way. The seat state lives in
  `.local/dashboard/seats.json`; the code is
  `tools/action-eval/sidecar/teammate-seats.mjs` plus three small operations in
  `tools/browser/operate.mjs` (`join-as-guest`, `meet-status`, `leave`).
