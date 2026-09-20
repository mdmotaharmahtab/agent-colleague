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

Tests: `node --test tests/dashboard-views.test.mjs tests/dashboard-server.test.mjs`.
