# UsefulNote browser proof tools

These tools control a visible, dedicated Chrome window through Puppeteer 25.10.0. On Windows they discover an installed Google Chrome in the standard per-user or Program Files locations; on Linux they use the existing project-supported cached Chrome discovery. `USEFULNOTE_CHROME_PATH` and then `CHROME_PATH` remain explicit, fail-closed overrides. Every browser uses an explicit project-local profile under `.local/browser/`; screenshots and machine-readable reports go under `.local/artifacts/browser/`. The tools do not select a personal Chrome profile or delete profile data.

The wrapper scripts expect Node 22.23.2 unpacked under `.tools/` (for example `.tools/node-v22.23.2-linux-x64/` or `.tools/node-v22.23.2-win-x64/`, from nodejs.org), and the kit's packages installed with `npm --prefix tools/browser ci`.

Run commands from the repository root:

```bash
scripts/browser/run.sh start
scripts/browser/run.sh status
scripts/browser/run.sh screenshot visible-browser
scripts/browser/run.sh operate trigger-action
scripts/browser/run.sh prove
scripts/browser/run.sh stop
scripts/browser/run.sh test
```

On Windows, use the pinned Node 22 PowerShell wrapper with the same seven commands:

```powershell
scripts/browser/run.ps1 start
scripts/browser/run.ps1 status
scripts/browser/run.ps1 screenshot visible-browser
scripts/browser/run.ps1 operate trigger-action
scripts/browser/run.ps1 prove
scripts/browser/run.ps1 stop
scripts/browser/run.ps1 test
```

`start` leaves the visible browser running and records its PID, process start identity, loopback DevTools endpoint, Chrome path, extension ID, loaded-extension source digest, and profile in an append-only journal under `.local/browser/<profile>/state-journal/`. The browser PID and process-start identity are journaled immediately after launch, before extension installation. If later launch work fails, bounded cleanup verifies that exact child's exit and appends `launch_cleanup_verified` or retains it as `launch_cleanup_uncertain`. The extension digest and inode/mode/time fingerprint span a stable source interval that begins before installation and ends after its service worker is ready, so changing and then restoring bytes still invalidates provenance. The matching append-only lifecycle journal serializes start and stop operations. Each lifecycle sequence has one atomically published terminal record guarded by an exclusive terminal claim, so a release and recovery cannot record conflicting outcomes. A corrupt legacy `active.json` does not hide valid journal evidence; interrupted or conflicting journal records fence further control instead of guessing. Start/host polling retries briefly only when a pending record identifies its exact still-live publisher process; abandoned, expired, or mismatched pending records remain fenced.

Browser-owned directories and every browser-consumed descendant in the user-data tree must resolve to their exact project paths without symlinks or junctions. The only link exceptions are Chromium's root `SingletonLock`, `SingletonCookie`, and `SingletonSocket` artifacts. An accepted socket must resolve through a real, owner-controlled `0700` Chromium temporary directory to an actual Unix socket, with matching local and remote cookie links; dangling or intermediate-linked targets are refused. Project-local `file:` navigation likewise requires an existing regular file reached without linked path components. Before reconnecting, operating, or stopping, the tool checks the live browser command line for the exact dedicated profile and executable and checks the installed extension path. `stop` first checks the persisted PID and process-start identity under the lifecycle lock. An absent or replaced identity is finalized as stopped without reconnecting, a known live identity retries the close, and an unreadable identity remains retryable and uncertain. Close, disconnect, and exit waits are bounded; the Puppeteer connection is released on success, rejection, timeout, and persistence failure, and a connected stop cannot report command success unless bounded disconnect resolves. Profiles, session snapshots, lifecycle records, and state evidence are preserved.

Public command JSON keeps the loopback address usable for diagnosis but replaces the opaque `/devtools/browser/...` endpoint token with `<redacted>`, including nested error text and proof reports.

Set `USEFULNOTE_BROWSER_PROFILE` to select another dedicated profile. For example, the live Meet test profile is separate from the local capability profile:

```bash
USEFULNOTE_BROWSER_PROFILE=usefulnote-meet-live scripts/browser/run.sh start
USEFULNOTE_BROWSER_PROFILE=usefulnote-meet-live scripts/browser/run.sh operate navigate https://meet.google.com/
```

You sign in to the visible Meet window and handle any Google consent or two-factor prompts. Credentials never enter the scripts or artifacts.

`prove` has two deliberately separate checks:

- It invokes the real UsefulNote production extension action with Puppeteer's `Extension.triggerAction(Page)` and captures the actual popup.
- It installs the same production UsefulNote extension in a separate project-local profile, opens a known local 880 Hz Web Audio source, clicks the production `Check tab audio` action, and records its bounded duration/frame/RMS result. This proves the production popup, `chrome.tabCapture.getMediaStreamId()`, offscreen `getUserMedia`, playback-restoration, and aggregate-audio path. It is not a Google Meet, microphone, speaker-loopback, or speech-to-text provider test.

Before the proof operates a browser, it snapshots each named input using paths, bytes, file modes, sizes, and modification times and rejects linked entries. It also requires the current production-extension byte digest to match the stable installation provenance recorded by `start`; a browser loaded before an intervening source change is refused. The proof repeats its input snapshot after cleanup and fails if any input drifted. Diagnostic-browser close and disconnect are bounded and its exact process exit is checked, while its unique profile and all success or failure artifacts remain. A live Meet/provider result must be recorded separately after the owner signs in and supplies the test provider settings.
