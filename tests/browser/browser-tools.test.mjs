import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertNoRecordedBrowserProcessIsLive,
  cleanupFailedBrowserLaunch,
  prepareControlledBrowserStop,
  stopControlledBrowser,
} from "../../tools/browser/lib/lifecycle.mjs";
import { acquireLifecycleLock } from "../../tools/browser/lib/lock.mjs";
import { navigateApprovedPage } from "../../tools/browser/lib/navigation.mjs";
import {
  appendSessionSnapshot,
  appendStateRecord,
  artifactRoot,
  assertBrowserConsumedProfileTree,
  assertBrowserOwnership,
  assertExtensionInstallProvenance,
  browserReadinessTimeoutMs,
  browserSummary,
  browserRoot,
  classifyProcessIdentityFailure,
  createExtensionInstallProvenance,
  ensureRuntimePaths,
  inspectProcessIdentity,
  paths,
  processIdentityAttempts,
  processIdentityTimeoutMs,
  profileName,
  productionExtensionPath,
  redactUrl,
  readState,
  repoRoot,
  resetSelfProcessIdentityCache,
  resolveChromePath,
  safeArtifactName,
  sanitizePublicValue,
  snapshotExtensionSource,
  summarizePages,
  summarizePopupUrls,
  updateActiveState,
  validateBrowserEndpoint,
  validateDedicatedState,
  validateNavigationUrl,
  validateProfileName,
} from "../../tools/browser/lib/runtime.mjs";
import {
  closeProofBrowser,
  compareProofInputSnapshots,
  parseProductionAudioCheckResult,
  snapshotProofFile,
  snapshotProofTree,
} from "../../tools/browser/prove-extension.mjs";
import { runStopCommand, stopCommandSucceeded } from "../../tools/browser/stop.mjs";

const posixSymlinkFixture = {
  skip: process.platform === "win32" ? "requires POSIX symlink fixture support" : false,
};
const posixChromiumSocketFixture = {
  skip: process.platform === "win32" ? "requires POSIX Chromium Unix-socket fixtures" : false,
};

function uniqueProfile(label) {
  return `${label}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

async function withEnvironment(values, callback) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await callback();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function chromiumSocketDirectory(prefix, { historicalHidden = false } = {}) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 6);
  return join(tmpdir(), `${historicalHidden ? "." : ""}${prefix}.${suffix}`);
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function createPreservedUnixSocket(socketPath) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      'const net=require("node:net");const server=net.createServer();server.listen(process.argv[1],()=>process.stdout.write("ready\\n"));',
      socketPath,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  await new Promise((resolveReady, rejectReady) => {
    child.once("error", rejectReady);
    child.once("exit", (code, signal) =>
      rejectReady(
        new Error(`Socket fixture exited before ready (${code ?? signal}): ${stderr.trim()}`),
      ),
    );
    child.stdout.once("data", resolveReady);
  });
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal((await lstat(socketPath)).isSocket(), true);
}

async function createChromiumShapedSingletonFixture(
  name,
  {
    prefix = "org.chromium.Chromium",
    historicalHidden = false,
    cookie = "18446744073709551615",
  } = {},
) {
  const runtime = await ensureRuntimePaths(name);
  const socketDirectory = chromiumSocketDirectory(prefix, { historicalHidden });
  const socketTarget = join(socketDirectory, "SingletonSocket");
  await mkdir(socketDirectory, { mode: 0o700 });
  await symlink(cookie, join(socketDirectory, "SingletonCookie"), "file");
  await createPreservedUnixSocket(socketTarget);
  await Promise.all([
    symlink("fixture-host-12345", join(runtime.userDataDir, "SingletonLock"), "file"),
    symlink(cookie, join(runtime.userDataDir, "SingletonCookie"), "file"),
    symlink(socketTarget, join(runtime.userDataDir, "SingletonSocket"), "file"),
  ]);
  return { runtime, socketDirectory, socketTarget };
}

function assertSingletonSocketSafetyFailure(name, predicate, privateValues = []) {
  assert.throws(
    () => assertBrowserConsumedProfileTree(name),
    (error) => {
      assert.equal(error?.name, `ChromiumSingletonSocketSafetyError:${predicate}`);
      assert.equal(error?.message.includes(`Failed safety predicate: ${predicate}.`), true);
      const publicError = JSON.stringify(
        sanitizePublicValue({ errorKind: error.name, error: error.message }),
      );
      for (const privateValue of privateValues) {
        assert.equal(publicError.includes(privateValue), false);
      }
      return true;
    },
  );
}

function stateFor(name, overrides = {}) {
  return {
    browserWSEndpoint: "ws://127.0.0.1:12345/devtools/browser/test",
    browserPid: 1234,
    browserProcessStartTicks: "4242",
    chromePath: "/test/chrome",
    controlHost: "127.0.0.1",
    extensionId: "test-extension",
    extensionPath: productionExtensionPath,
    profileName: name,
    repoRoot,
    sessionId: "browser-test",
    status: "running",
    userDataDir: join(browserRoot, name, "user-data"),
    ...overrides,
  };
}

test("browser runtime stays inside the project-local .local tree", () => {
  assert.equal(browserRoot, join(repoRoot, ".local", "browser"));
  assert.equal(artifactRoot, join(repoRoot, ".local", "artifacts", "browser"));
  assert.equal(productionExtensionPath, join(repoRoot, "extension"));
});

test(
  "Windows process identity is stable for the current PID and distinguishes an absent PID",
  { skip: process.platform !== "win32" ? "requires Windows process identity" : false },
  async () => {
    const first = await inspectProcessIdentity(process.pid);
    const second = await inspectProcessIdentity(process.pid);
    assert.equal(first.alive, true);
    assert.match(first.startTicks, /^\d+$/);
    assert.equal(second.alive, true);
    assert.equal(second.startTicks, first.startTicks);

    const absent = await inspectProcessIdentity(2_147_483_647);
    assert.deepEqual(absent, {
      pid: 2_147_483_647,
      alive: false,
      reason: "process_absent",
    });
  },
);

test("process identity probe budgets are bounded and overridable", async () => {
  assert.equal(processIdentityTimeoutMs(), 15_000);
  assert.equal(processIdentityAttempts(), 3);
  assert.equal(browserReadinessTimeoutMs(), 90_000);

  await withEnvironment(
    {
      USEFULNOTE_PROCESS_IDENTITY_TIMEOUT_MS: "30000",
      USEFULNOTE_PROCESS_IDENTITY_ATTEMPTS: "5",
      USEFULNOTE_BROWSER_READY_TIMEOUT_MS: "120000",
    },
    () => {
      assert.equal(processIdentityTimeoutMs(), 30_000);
      assert.equal(processIdentityAttempts(), 5);
      assert.equal(browserReadinessTimeoutMs(), 120_000);
    },
  );

  // Out-of-range and malformed overrides clamp or fall back instead of producing
  // a zero-length budget that would reintroduce the observed unavailable result.
  await withEnvironment(
    {
      USEFULNOTE_PROCESS_IDENTITY_TIMEOUT_MS: "1",
      USEFULNOTE_PROCESS_IDENTITY_ATTEMPTS: "99",
      USEFULNOTE_BROWSER_READY_TIMEOUT_MS: "0",
    },
    () => {
      assert.equal(processIdentityTimeoutMs(), 1_000);
      assert.equal(processIdentityAttempts(), 10);
      assert.equal(browserReadinessTimeoutMs(), 5_000);
    },
  );

  await withEnvironment(
    {
      USEFULNOTE_PROCESS_IDENTITY_TIMEOUT_MS: "not-a-number",
      USEFULNOTE_PROCESS_IDENTITY_ATTEMPTS: "-2",
      USEFULNOTE_BROWSER_READY_TIMEOUT_MS: " ",
    },
    () => {
      assert.equal(processIdentityTimeoutMs(), 15_000);
      assert.equal(processIdentityAttempts(), 3);
      assert.equal(browserReadinessTimeoutMs(), 90_000);
    },
  );
});

test("a transient identity probe failure is classified apart from a missing interpreter", () => {
  assert.equal(
    classifyProcessIdentityFailure(Object.assign(new Error("timed out"), { killed: true })),
    "process_identity_timeout",
  );
  assert.equal(
    classifyProcessIdentityFailure(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })),
    "process_identity_timeout",
  );
  assert.equal(
    classifyProcessIdentityFailure(Object.assign(new Error("missing"), { code: "ENOENT" })),
    "process_identity_tool_missing",
  );
  assert.equal(classifyProcessIdentityFailure(new Error("other")), "process_identity_unavailable");
  assert.equal(classifyProcessIdentityFailure(undefined), "process_identity_unavailable");
});

test("this process's own identity is observed once and then served from cache", async () => {
  resetSelfProcessIdentityCache();
  const first = await inspectProcessIdentity(process.pid);
  assert.equal(first.alive, true);
  assert.match(first.startTicks, /^\d+$/);

  const startedAt = Date.now();
  const cached = await inspectProcessIdentity(process.pid);
  const cachedDurationMs = Date.now() - startedAt;
  assert.deepEqual(cached, first);
  if (process.platform === "win32") {
    // A real probe spawns powershell.exe and costs over a second on this class of
    // machine, so a sub-250 ms answer can only have come from the cache.
    assert.ok(cachedDurationMs < 250, `cached identity took ${cachedDurationMs} ms`);
  }

  resetSelfProcessIdentityCache();
  const reprobed = await inspectProcessIdentity(process.pid);
  assert.equal(reprobed.alive, true);
  assert.equal(reprobed.startTicks, first.startTicks);
});

test(
  "start reports a host that exits before publishing a ready session",
  { skip: process.platform !== "win32" ? "requires the Windows launch path" : false },
  async () => {
    const profile = uniqueProfile("host-exit");
    const startPath = join(repoRoot, "tools", "browser", "start.mjs");
    const child = spawn(process.execPath, [startPath], {
      cwd: join(repoRoot, "tools", "browser"),
      env: {
        ...process.env,
        USEFULNOTE_BROWSER_PROFILE: profile,
        // The host launches this stand-in instead of Chrome, so it fails and exits
        // without ever starting a browser or touching the real profile.
        USEFULNOTE_CHROME_PATH: process.execPath,
        USEFULNOTE_BROWSER_READY_TIMEOUT_MS: "600000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    // The generous readiness budget proves the fast-fail path rather than a timeout;
    // this guard keeps a regression from hanging the suite.
    const guard = setTimeout(() => child.kill("SIGKILL"), 120_000);
    let code;
    try {
      [code] = await once(child, "exit");
    } finally {
      clearTimeout(guard);
    }

    assert.notEqual(code, 0);
    assert.match(stderr, /exited \(code .*\) before publishing a ready session/);

    const runtime = await ensureRuntimePaths(profile);
    const snapshots = await readdir(runtime.sessionsDir);
    assert.ok(
      snapshots.some((entry) => entry.includes("-host-exited-before-ready-")),
      `expected a host-exit snapshot, saw ${snapshots.join(", ")}`,
    );
  },
);

test(
  "Windows Chrome discovery respects standard-location order and explicit fail-closed overrides",
  { skip: process.platform !== "win32" ? "requires Windows Chrome discovery" : false },
  async () => {
    const fixtureRoot = join(artifactRoot, uniqueProfile("windows-chrome-discovery"));
    const localRoot = join(fixtureRoot, "local-app-data");
    const programRoot = join(fixtureRoot, "program-files");
    const x86Root = join(fixtureRoot, "program-files-x86");
    const localChrome = join(localRoot, "Google", "Chrome", "Application", "chrome.exe");
    const programChrome = join(programRoot, "Google", "Chrome", "Application", "chrome.exe");
    const x86Chrome = join(x86Root, "Google", "Chrome", "Application", "chrome.exe");
    const explicitPrimary = join(fixtureRoot, "explicit-primary.exe");
    const explicitSecondary = join(fixtureRoot, "explicit-secondary.exe");
    await Promise.all([
      mkdir(join(localRoot, "Google", "Chrome", "Application"), { recursive: true }),
      mkdir(join(programRoot, "Google", "Chrome", "Application"), { recursive: true }),
      mkdir(join(x86Root, "Google", "Chrome", "Application"), { recursive: true }),
    ]);
    await Promise.all(
      [localChrome, programChrome, x86Chrome, explicitPrimary, explicitSecondary].map((path) =>
        writeFile(path, "fixture executable\n", { flag: "wx", mode: 0o700 }),
      ),
    );

    await withEnvironment(
      {
        USEFULNOTE_CHROME_PATH: undefined,
        CHROME_PATH: undefined,
        LOCALAPPDATA: localRoot,
        ProgramFiles: programRoot,
        ProgramW6432: programRoot,
        "ProgramFiles(x86)": x86Root,
      },
      async () => {
        assert.equal(await resolveChromePath(), localChrome);
        process.env.LOCALAPPDATA = join(fixtureRoot, "missing-local-app-data");
        assert.equal(await resolveChromePath(), programChrome);

        process.env.USEFULNOTE_CHROME_PATH = explicitPrimary;
        process.env.CHROME_PATH = explicitSecondary;
        assert.equal(await resolveChromePath(), explicitPrimary);

        process.env.USEFULNOTE_CHROME_PATH = join(fixtureRoot, "missing-explicit.exe");
        await assert.rejects(() => resolveChromePath(), /Chrome is not executable/);

        delete process.env.USEFULNOTE_CHROME_PATH;
        assert.equal(await resolveChromePath(), explicitSecondary);
      },
    );
  },
);

test("production browser proof accepts only bounded audio-check aggregates", () => {
  assert.deepEqual(
    parseProductionAudioCheckResult({
      state: "complete",
      resultState: "detected",
      durationMs: "1800",
      frameCount: "37",
      rms: "0.25",
      text: "Audio detected",
    }),
    {
      ok: true,
      state: "detected",
      durationMs: 1800,
      frameCount: 37,
      rms: 0.25,
    },
  );
  assert.deepEqual(
    parseProductionAudioCheckResult({
      state: "complete",
      resultState: "silent",
      durationMs: "1800",
      frameCount: "37",
      rms: "0",
    }),
    { ok: true, state: "silent", durationMs: 1800, frameCount: 37, rms: 0 },
  );
  assert.deepEqual(
    parseProductionAudioCheckResult({
      state: "complete",
      resultState: "detected",
      durationMs: "999999",
      frameCount: "37",
      rms: "0.25",
    }),
    { ok: false, error: "audio_check_result_invalid" },
  );
  assert.deepEqual(parseProductionAudioCheckResult({ state: "failed" }), {
    ok: false,
    error: "audio_check_not_complete",
  });
});

test("profile names reject path traversal", () => {
  const previous = process.env.USEFULNOTE_BROWSER_PROFILE;
  process.env.USEFULNOTE_BROWSER_PROFILE = "../personal-profile";
  assert.throws(() => profileName(), /Invalid browser profile name/);
  if (previous === undefined) delete process.env.USEFULNOTE_BROWSER_PROFILE;
  else process.env.USEFULNOTE_BROWSER_PROFILE = previous;
});

test("profile name validation is independent from process environment", () => {
  assert.equal(validateProfileName("usefulnote-meet-live"), "usefulnote-meet-live");
  assert.throws(() => validateProfileName("../personal"), /Invalid browser profile name/);
  assert.throws(() => validateProfileName("profile/name"), /Invalid browser profile name/);
  assert.throws(() => paths("../../../personal"), /Invalid browser profile name/);
});

test(
  "browser-owned profile components reject project-local directory links",
  posixSymlinkFixture,
  async () => {
    const name = uniqueProfile("linked-profile");
    const runtime = paths(name);
    const target = join(artifactRoot, `${name}-user-data-target`);
    await Promise.all([
      mkdir(runtime.profileRoot, { recursive: true }),
      mkdir(target, { recursive: true }),
    ]);
    await symlink(target, runtime.userDataDir, "dir");

    await assert.rejects(() => ensureRuntimePaths(name), /links|Linked/);
    assert.throws(() => validateDedicatedState(stateFor(name), name), /links|Linked/);
  },
);

test(
  "browser-consumed profile descendants reject linked directories and files",
  posixSymlinkFixture,
  async () => {
    const linkedDirectoryName = uniqueProfile("linked-profile-child-directory");
    const linkedDirectoryRuntime = await ensureRuntimePaths(linkedDirectoryName);
    const directoryTarget = join(artifactRoot, `${linkedDirectoryName}-target`);
    await mkdir(directoryTarget, { recursive: true });
    await symlink(directoryTarget, join(linkedDirectoryRuntime.userDataDir, "Default"), "dir");
    assert.throws(
      () => assertBrowserConsumedProfileTree(linkedDirectoryName),
      /Linked browser profile descendants/,
    );
    await assert.rejects(
      () => ensureRuntimePaths(linkedDirectoryName),
      /Linked browser profile descendants/,
    );

    const linkedFileName = uniqueProfile("linked-profile-child-file");
    const linkedFileRuntime = await ensureRuntimePaths(linkedFileName);
    const fileTarget = join(artifactRoot, `${linkedFileName}-target.json`);
    const nestedProfileDirectory = join(linkedFileRuntime.userDataDir, "Default");
    await mkdir(nestedProfileDirectory, { recursive: false });
    await writeFile(fileTarget, "{}\n", { flag: "wx", mode: 0o600 });
    await symlink(fileTarget, join(nestedProfileDirectory, "History"), "file");
    assert.throws(
      () => assertBrowserConsumedProfileTree(linkedFileName),
      /Linked browser profile descendants/,
    );
  },
);

test(
  "only authenticated current and historical Chromium root singleton links are accepted",
  posixChromiumSocketFixture,
  async () => {
    const cookie = "18446744073709551615";
    let acceptedSocketTarget;
    for (const variant of [
      { label: "current-google", prefix: "com.google.Chrome" },
      { label: "current-chromium", prefix: "org.chromium.Chromium" },
      { label: "historical-google", prefix: "com.google.Chrome", historicalHidden: true },
      {
        label: "historical-chromium",
        prefix: "org.chromium.Chromium",
        historicalHidden: true,
      },
    ]) {
      const name = uniqueProfile(`chromium-singletons-${variant.label}`);
      const fixture = await createChromiumShapedSingletonFixture(name, {
        prefix: variant.prefix,
        historicalHidden: variant.historicalHidden,
        cookie,
      });
      acceptedSocketTarget ||= fixture.socketTarget;
      assert.doesNotThrow(() => assertBrowserConsumedProfileTree(name));
      await ensureRuntimePaths(name);
    }

    const incoherentName = uniqueProfile("incoherent-singleton-cookie");
    const incoherentRuntime = await ensureRuntimePaths(incoherentName);
    await Promise.all([
      symlink("1", join(incoherentRuntime.userDataDir, "SingletonCookie"), "file"),
      symlink(acceptedSocketTarget, join(incoherentRuntime.userDataDir, "SingletonSocket"), "file"),
    ]);
    assertSingletonSocketSafetyFailure(incoherentName, "matching-decimal-cookie-links", [cookie]);

    const unsafeName = uniqueProfile("unsafe-chromium-singleton");
    const unsafeRuntime = await ensureRuntimePaths(unsafeName);
    const privateTargetMarker = `outside-singleton-${randomUUID()}`;
    await symlink(
      join(artifactRoot, privateTargetMarker),
      join(unsafeRuntime.userDataDir, "SingletonSocket"),
      "file",
    );
    assertSingletonSocketSafetyFailure(unsafeName, "temporary-root-lexical-containment", [
      privateTargetMarker,
    ]);

    const lookalikeName = uniqueProfile("lookalike-chromium-singleton");
    const lookalikeRuntime = await ensureRuntimePaths(lookalikeName);
    const lookalikeMarker = `com.google.Chrome.${randomUUID().replaceAll("-", "").slice(0, 7)}`;
    const lookalikeTarget = join(tmpdir(), lookalikeMarker, "SingletonSocket");
    await Promise.all([
      symlink(cookie, join(lookalikeRuntime.userDataDir, "SingletonCookie"), "file"),
      symlink(lookalikeTarget, join(lookalikeRuntime.userDataDir, "SingletonSocket"), "file"),
    ]);
    assertSingletonSocketSafetyFailure(lookalikeName, "temporary-directory-name", [
      lookalikeMarker,
      cookie,
    ]);

    const linkedParentName = uniqueProfile("linked-singleton-parent");
    const linkedParentRuntime = await ensureRuntimePaths(linkedParentName);
    const escapedSocketDirectory = join("/var/tmp", `usefulnote-singleton-escape-${randomUUID()}`);
    const linkedSocketDirectory = chromiumSocketDirectory("org.chromium.Chromium");
    await mkdir(escapedSocketDirectory, { mode: 0o700 });
    await symlink(cookie, join(escapedSocketDirectory, "SingletonCookie"), "file");
    await createPreservedUnixSocket(join(escapedSocketDirectory, "SingletonSocket"));
    await symlink(escapedSocketDirectory, linkedSocketDirectory, "dir");
    await Promise.all([
      symlink(cookie, join(linkedParentRuntime.userDataDir, "SingletonCookie"), "file"),
      symlink(
        join(linkedSocketDirectory, "SingletonSocket"),
        join(linkedParentRuntime.userDataDir, "SingletonSocket"),
        "file",
      ),
    ]);
    assertSingletonSocketSafetyFailure(linkedParentName, "socket-parent-not-linked");

    const danglingName = uniqueProfile("dangling-singleton-socket");
    const danglingRuntime = await ensureRuntimePaths(danglingName);
    const danglingSocketDirectory = chromiumSocketDirectory("com.google.Chrome");
    const danglingSocket = join(danglingSocketDirectory, "SingletonSocket");
    await mkdir(danglingSocketDirectory, { mode: 0o700 });
    await symlink(cookie, join(danglingSocketDirectory, "SingletonCookie"), "file");
    await Promise.all([
      symlink(cookie, join(danglingRuntime.userDataDir, "SingletonCookie"), "file"),
      symlink(danglingSocket, join(danglingRuntime.userDataDir, "SingletonSocket"), "file"),
    ]);
    assertSingletonSocketSafetyFailure(danglingName, "target-exists-and-resolves");

    const wrongModeName = uniqueProfile("wrong-mode-singleton-parent");
    const wrongModeFixture = await createChromiumShapedSingletonFixture(wrongModeName, {
      prefix: "com.google.Chrome",
      cookie,
    });
    await chmod(wrongModeFixture.socketDirectory, 0o755);
    assertSingletonSocketSafetyFailure(wrongModeName, "socket-parent-mode-0700");

    if (typeof process.getuid === "function") {
      const wrongOwnerName = uniqueProfile("wrong-owner-singleton-parent");
      await createChromiumShapedSingletonFixture(wrongOwnerName, {
        prefix: "org.chromium.Chromium",
        cookie,
      });
      const getuid = process.getuid;
      try {
        process.getuid = () => getuid() + 1;
        assertSingletonSocketSafetyFailure(wrongOwnerName, "socket-parent-current-owner");
      } finally {
        process.getuid = getuid;
      }
    }

    const nonSocketName = uniqueProfile("non-socket-singleton-target");
    const nonSocketRuntime = await ensureRuntimePaths(nonSocketName);
    const nonSocketDirectory = chromiumSocketDirectory("com.google.Chrome");
    const nonSocketTarget = join(nonSocketDirectory, "SingletonSocket");
    await mkdir(nonSocketDirectory, { mode: 0o700 });
    await Promise.all([
      symlink(cookie, join(nonSocketDirectory, "SingletonCookie"), "file"),
      writeFile(nonSocketTarget, "not a socket\n", { flag: "wx", mode: 0o600 }),
      symlink(cookie, join(nonSocketRuntime.userDataDir, "SingletonCookie"), "file"),
      symlink(nonSocketTarget, join(nonSocketRuntime.userDataDir, "SingletonSocket"), "file"),
    ]);
    assertSingletonSocketSafetyFailure(nonSocketName, "socket-target-unix-socket");
  },
);

test("browser endpoints require an exact loopback DevTools URL", () => {
  assert.equal(
    validateBrowserEndpoint("ws://127.0.0.1:9222/devtools/browser/abc-123").hostname,
    "127.0.0.1",
  );
  assert.throws(
    () => validateBrowserEndpoint("ws://127.0.0.1:123@evil.example/devtools/browser/abc"),
    /exact loopback/,
  );
  assert.throws(
    () => validateBrowserEndpoint("ws://user@127.0.0.1:9222/devtools/browser/abc"),
    /exact loopback/,
  );
  assert.throws(
    () => validateBrowserEndpoint("ws://127.0.0.1/devtools/browser/abc"),
    /exact loopback/,
  );
  assert.throws(
    () => validateBrowserEndpoint("ws://127.0.0.1:9222/devtools/page/abc"),
    /exact loopback/,
  );
});

test("artifact names cannot escape their generated directory", () => {
  assert.equal(safeArtifactName("../../screen"), "screen.png");
  assert.equal(safeArtifactName("visible.png"), "visible.png");
});

test("browser state must point at the exact dedicated profile and project extension", () => {
  const name = "safety-test";
  const expectedProfile = join(browserRoot, name, "user-data");
  const state = {
    browserWSEndpoint: "ws://127.0.0.1:12345/devtools/browser/test",
    chromePath: "/test/chrome",
    controlHost: "127.0.0.1",
    extensionId: "test-extension",
    extensionPath: productionExtensionPath,
    profileName: name,
    repoRoot,
    sessionId: "browser-test",
    status: "running",
    browserPid: 1234,
    userDataDir: expectedProfile,
  };
  assert.equal(validateDedicatedState(state, name).userDataDir, expectedProfile);
  assert.throws(
    () => validateDedicatedState({ ...state, userDataDir: "/home/user/personal" }, name),
    /dedicated project profile/,
  );
  assert.throws(
    () => validateDedicatedState({ ...state, browserWSEndpoint: "ws://192.0.2.1:1234" }, name),
    /loopback/,
  );
  assert.throws(
    () => validateDedicatedState({ ...state, extensionPath: "/tmp/unrelated" }, name),
    /project extension/,
  );
  assert.throws(() => validateDedicatedState({ ...state, status: "stopped" }, name), /not running/);
});

test("navigation accepts exact Meet and loopback hosts without userinfo", () => {
  assert.equal(
    validateNavigationUrl("https://meet.google.com/abc-defg-hij").hostname,
    "meet.google.com",
  );
  assert.equal(validateNavigationUrl("http://127.0.0.1:4321/test").port, "4321");
  assert.throws(() => validateNavigationUrl("https://user@meet.google.com/"), /user information/);
  assert.throws(() => validateNavigationUrl("https://meet.google.com.example.test/"), /limited/);
  assert.throws(
    () => validateNavigationUrl("https://meet.google.com@evil.example/"),
    /user information|limited/,
  );
  assert.throws(
    () => validateNavigationUrl(pathToFileURL(join(tmpdir(), "outside-project.txt")).href),
    /limited/,
  );
});

test("file navigation rejects a linked project target", posixSymlinkFixture, async () => {
  const fixtureRoot = join(artifactRoot, uniqueProfile("linked-file"));
  const target = join(fixtureRoot, "target.html");
  const linked = join(fixtureRoot, "linked.html");
  await mkdir(fixtureRoot, { recursive: true });
  await writeFile(target, "<!doctype html><title>fixture</title>\n", {
    flag: "wx",
    mode: 0o600,
  });
  await symlink(target, linked, "file");

  assert.throws(() => validateNavigationUrl(pathToFileURL(linked).href), /limited/);
});

test("reported external URLs remove account data and meeting codes", () => {
  assert.equal(
    redactUrl("https://accounts.google.com/reset/sensitive-token?idnf=user@example.com#detail"),
    "https://accounts.google.com/<redacted>",
  );
  assert.equal(
    redactUrl("https://meet.google.com/abc-defg-hij?authuser=1"),
    "https://meet.google.com/<redacted>",
  );
  assert.equal(redactUrl("data:text/plain,private-value"), "data:<redacted>");
  assert.equal(
    redactUrl(pathToFileURL(join(tmpdir(), "person", "private.txt")).href),
    "file:<redacted>",
  );
});

test("page-list and popup evidence serializers redact URLs", async () => {
  const pages = await summarizePages([
    {
      url: () => "https://accounts.google.com/reset/private-token?idnf=user@example.com",
      title: async () => "Rejected",
    },
  ]);
  assert.deepEqual(pages, [
    { index: 0, url: "https://accounts.google.com/<redacted>", title: "Rejected" },
  ]);
  assert.deepEqual(
    summarizePopupUrls(
      { url: () => "https://meet.google.com/abc-defg-hij?authuser=1" },
      { url: () => "chrome-extension://test/popup.html?token=secret" },
    ),
    {
      targetUrl: "https://meet.google.com/<redacted>",
      popupUrl: "chrome-extension://test/popup.html",
    },
  );
});

test("public browser summaries and nested errors redact the DevTools endpoint token", async () => {
  const token = "opaque-endpoint-token-123";
  const endpoint = `ws://127.0.0.1:9222/devtools/browser/${token}`;
  const summary = await browserSummary(
    {
      connected: true,
      pages: async () => [],
      extensions: async () => new Map(),
      version: async () => "Chrome fixture",
    },
    stateFor("public-summary", { browserWSEndpoint: endpoint }),
  );
  const outputs = sanitizePublicValue({
    start: summary,
    status: summary,
    host: summary,
    proof: { error: `Connection failed at ${endpoint}` },
  });
  const serialized = JSON.stringify(outputs);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes("devtools/browser/<redacted>"), true);
});

test("failed navigation never repeats the approved input URL", async () => {
  const secretUrl = "https://meet.google.com/reset-token-path";
  await assert.rejects(
    () =>
      navigateApprovedPage(
        {
          goto: async () => {
            throw new Error(`network failed at ${secretUrl}`);
          },
          bringToFront: async () => {},
        },
        secretUrl,
      ),
    (error) => {
      assert.equal(error.message, "Navigation failed for the approved target.");
      assert.equal(error.message.includes("reset-token-path"), false);
      return true;
    },
  );
  assert.throws(
    () => validateNavigationUrl("not a url with private-token"),
    (error) => {
      assert.equal(error.message, "Navigation URL is invalid.");
      assert.equal(error.message.includes("private-token"), false);
      return true;
    },
  );
});

test("mocked ownership validation rejects a mismatched browser PID", async () => {
  const name = "identity-test";
  await ensureRuntimePaths(name);
  const extension = {
    id: "test-extension",
    path: productionExtensionPath,
  };
  const state = {
    browserWSEndpoint: "ws://127.0.0.1:12345/devtools/browser/test",
    browserPid: 1234,
    chromePath: "/test/chrome",
    controlHost: "127.0.0.1",
    extensionId: extension.id,
    extensionPath: productionExtensionPath,
    profileName: name,
    repoRoot,
    sessionId: "browser-test",
    status: "running",
    userDataDir: join(browserRoot, name, "user-data"),
  };
  const session = {
    send: async (method) => {
      if (method === "Browser.getBrowserCommandLine") {
        return {
          arguments: [
            state.chromePath,
            "--enable-automation",
            `--user-data-dir=${state.userDataDir}`,
          ],
        };
      }
      return { processInfo: [{ type: "browser", id: 9999 }] };
    },
    detach: async () => {},
  };
  const browser = {
    target: () => ({ createCDPSession: async () => session }),
    extensions: async () => new Map([[extension.id, extension]]),
  };
  await assert.rejects(() => assertBrowserOwnership(browser, state, name), /PID does not match/);
});

test("stop reports retryable uncertainty when close resolves but Chrome remains live", async () => {
  const name = "stop-live-test";
  const persisted = [];
  const result = await stopControlledBrowser({
    browser: { close: async () => {} },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-live",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      persisted.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "4242" }),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(result.stopped, false);
  assert.equal(result.processExitVerified, false);
  assert.equal(result.retryable, true);
  assert.equal(persisted.at(-1).status, "stop_uncertain");
});

test("stop bounds a never-settling close and disconnects before publishing uncertainty", async () => {
  const name = "stop-close-timeout-test";
  const persisted = [];
  let disconnectCalls = 0;
  const startedAt = Date.now();
  const result = await stopControlledBrowser({
    browser: {
      close: async () => new Promise(() => {}),
      disconnect: async () => {
        disconnectCalls += 1;
      },
    },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-timeout",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      persisted.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "4242" }),
    wait: async () => {},
    closeTimeoutMs: 10,
    disconnectTimeoutMs: 10,
    exitTimeoutMs: 0,
  });
  assert.ok(Date.now() - startedAt < 250);
  assert.equal(result.close.errorKind, "CloseTimeout");
  assert.deepEqual(result.disconnect, { resolved: true });
  assert.equal(disconnectCalls, 1);
  assert.equal(persisted.at(-1).status, "stop_uncertain");
});

test("stop disconnects after Browser.close rejection and preserves process verification", async () => {
  const name = "stop-close-rejection-test";
  let disconnectCalls = 0;
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: false, reason: "process_absent" },
  ];
  const result = await stopControlledBrowser({
    browser: {
      close: async () => {
        throw new TypeError("simulated close rejection");
      },
      disconnect: async () => {
        disconnectCalls += 1;
      },
    },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-rejection",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => `/evidence/${next.status}.json`,
    inspectProcess: async () => observations.shift(),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.deepEqual(result.close, { resolved: false, errorKind: "TypeError" });
  assert.equal(result.stopped, true);
  assert.equal(result.processExitVerified, true);
  assert.equal(disconnectCalls, 1);
});

test("stop disconnects when either pre-close persistence step rejects", async () => {
  for (const failedStep of ["snapshot", "state"]) {
    let closeCalls = 0;
    let disconnectCalls = 0;
    await assert.rejects(
      () =>
        stopControlledBrowser({
          browser: {
            close: async () => {
              closeCalls += 1;
            },
            disconnect: async () => {
              disconnectCalls += 1;
            },
          },
          state: stateFor(`stop-${failedStep}-failure-test`),
          name: `stop-${failedStep}-failure-test`,
          fenceToken: `stop-fence-${failedStep}-failure`,
          persistSnapshot: async () => {
            if (failedStep === "snapshot") throw new Error("snapshot persistence failed");
            return "/evidence/stop-requested.json";
          },
          persistState: async () => {
            if (failedStep === "state") throw new Error("state persistence failed");
            return "/evidence/stopping.json";
          },
          inspectProcess: async () => ({
            pid: 1234,
            alive: true,
            startTicks: "4242",
          }),
        }),
      /persistence failed/,
    );
    assert.equal(closeCalls, 0);
    assert.equal(disconnectCalls, 1);
  }
});

test("stop reports stopped only after the original Chrome identity exits", async () => {
  const name = "stop-exited-test";
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: false, reason: "process_absent" },
  ];
  const result = await stopControlledBrowser({
    browser: { close: async () => {} },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-exited",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => `/evidence/${next.status}.json`,
    inspectProcess: async () => observations.shift(),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.processExitVerified, true);
  assert.equal(result.retryable, false);
});

test("stop treats a live process without a readable start identity as uncertain", async () => {
  const name = "stop-identity-uncertain-test";
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: true },
  ];
  const result = await stopControlledBrowser({
    browser: { close: async () => {} },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-identity-uncertain",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => `/evidence/${next.status}.json`,
    inspectProcess: async () => observations.shift(),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(result.stopped, false);
  assert.equal(result.exit.reason, "identity_unavailable");
  assert.equal(result.retryable, true);
});

test("a second stop finalizes an absent exact identity without reconnecting", async () => {
  const name = uniqueProfile("stop-retry-absent");
  const persisted = [];
  const first = await stopControlledBrowser({
    browser: { close: async () => {} },
    state: stateFor(name, { lifecycleFence: "start-fence" }),
    name,
    fenceToken: "first-stop-fence",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      persisted.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "4242" }),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(first.stopped, false);
  assert.equal(persisted.at(-1).status, "stop_uncertain");

  const retriedStates = [];
  const retry = await prepareControlledBrowserStop({
    state: persisted.at(-1),
    name,
    fenceToken: "second-stop-fence",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      retriedStates.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 1234, alive: false, reason: "process_absent" }),
  });
  assert.equal(retry.action, "finalized_without_reconnect");
  assert.equal(retry.stopped, true);
  assert.equal(retry.finalized, true);
  assert.equal(retriedStates.at(-1).status, "stopped");
  assert.equal(retriedStates.at(-1).recoveredWithoutReconnect, true);
});

test("a second stop finalizes a replaced PID identity without reconnecting", async () => {
  const name = uniqueProfile("stop-retry-replaced");
  const persisted = [];
  const retry = await prepareControlledBrowserStop({
    state: stateFor(name, {
      status: "stop_uncertain",
      lifecycleFence: "first-stop-fence",
    }),
    name,
    fenceToken: "second-stop-fence",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      persisted.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "9999" }),
  });
  assert.equal(retry.action, "finalized_without_reconnect");
  assert.equal(retry.exit.reason, "process_replaced_before_reconnect");
  assert.equal(persisted.at(-1).status, "stopped");
});

test("a second stop reconnects only while the exact process identity is still live", async () => {
  const name = uniqueProfile("stop-retry-live");
  const uncertain = stateFor(name, {
    status: "stop_uncertain",
    lifecycleFence: "first-stop-fence",
  });
  const prepared = await prepareControlledBrowserStop({
    state: uncertain,
    name,
    fenceToken: "second-stop-fence",
    inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "4242" }),
  });
  assert.equal(prepared.action, "reconnect");

  let closeCalls = 0;
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: false, reason: "process_absent" },
  ];
  const retry = await stopControlledBrowser({
    browser: { close: async () => (closeCalls += 1) },
    state: uncertain,
    name,
    fenceToken: "second-stop-fence",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => `/evidence/${next.status}.json`,
    inspectProcess: async () => observations.shift(),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(closeCalls, 1);
  assert.equal(retry.stopped, true);
});

test("a second stop keeps an unreadable process identity uncertain", async () => {
  const name = uniqueProfile("stop-retry-unreadable");
  const persisted = [];
  const retry = await prepareControlledBrowserStop({
    state: stateFor(name, {
      status: "stop_uncertain",
      lifecycleFence: "first-stop-fence",
    }),
    name,
    fenceToken: "second-stop-fence",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => {
      persisted.push(next);
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({
      pid: 1234,
      alive: null,
      reason: "process_identity_unavailable",
    }),
  });
  assert.equal(retry.action, "identity_uncertain");
  assert.equal(retry.stopped, false);
  assert.equal(retry.retryable, true);
  assert.equal(persisted.at(-1).status, "stop_uncertain");
});

test("stop refuses a state without the recorded Chrome start identity", async () => {
  let closeCalled = false;
  const name = "stop-missing-start-test";
  await assert.rejects(
    () =>
      stopControlledBrowser({
        browser: { close: async () => (closeCalled = true) },
        state: stateFor(name, { browserProcessStartTicks: undefined }),
        name,
        fenceToken: "stop-fence-missing-start",
      }),
    /start identity is missing/,
  );
  assert.equal(closeCalled, false);
});

test("stop records intent before close and retains it when finalization fails", async () => {
  const name = "stop-order-test";
  const events = [];
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: false, reason: "process_absent" },
  ];
  const result = await stopControlledBrowser({
    browser: {
      close: async () => events.push("close"),
      disconnect: async () => events.push("disconnect"),
    },
    state: stateFor(name),
    name,
    fenceToken: "stop-fence-order",
    persistSnapshot: async (_next, suffix) => {
      events.push(`snapshot:${suffix}`);
      if (suffix === "stopped") throw new Error("simulated snapshot failure");
      return `/evidence/${suffix}.json`;
    },
    persistState: async (next) => {
      events.push(`state:${next.status}`);
      if (next.status === "stopped") throw new Error("simulated state failure");
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => observations.shift(),
  });
  assert.deepEqual(events.slice(0, 3), ["snapshot:stop-requested", "state:stopping", "close"]);
  assert.equal(result.stopped, true);
  assert.equal(result.finalized, false);
  assert.equal(result.finalizationErrors.length, 2);
  assert.equal(events.filter((event) => event === "disconnect").length, 1);
});

test("proof cleanup bounds close, disconnects, and retains exit verification", async () => {
  let disconnectCalls = 0;
  const startedAt = Date.now();
  const cleanup = await closeProofBrowser(
    {
      close: async () => new Promise(() => {}),
      disconnect: async () => {
        disconnectCalls += 1;
      },
    },
    { pid: 4321, startTicks: "9876" },
    {
      closeTimeoutMs: 10,
      disconnectTimeoutMs: 10,
      waitForExit: async () => ({
        verified: false,
        reason: "process_still_live",
        observed: { pid: 4321, alive: true, startTicks: "9876" },
      }),
    },
  );
  assert.ok(Date.now() - startedAt < 250);
  assert.equal(cleanup.close.errorKind, "CloseTimeout");
  assert.deepEqual(cleanup.disconnect, { resolved: true });
  assert.equal(cleanup.processExitVerified, false);
  assert.equal(disconnectCalls, 1);
});

test("failed launch cleanup journals uncertainty and fences a still-live exact child", async () => {
  const name = "launch-cleanup-live-test";
  const launchState = stateFor(name, {
    sessionId: "launch-cleanup-live",
    lifecycleFence: "launch-cleanup-live-fence",
    status: "browser_launched",
    browserPid: 4321,
    browserProcessStartTicks: "9876",
  });
  const persisted = [];
  let disconnectCalls = 0;
  const result = await cleanupFailedBrowserLaunch({
    browser: {
      close: async () => new Promise(() => {}),
      disconnect: async () => {
        disconnectCalls += 1;
      },
    },
    state: launchState,
    name,
    recordedIdentity: { pid: 4321, startTicks: "9876" },
    failure: new Error("simulated provenance failure"),
    persistSnapshot: async (next, suffix) => {
      persisted.push({ kind: "snapshot", next, suffix });
      return `/evidence/${suffix}.json`;
    },
    persistState: async (next, profile, guards) => {
      persisted.push({ kind: "state", next, profile, guards });
      return `/evidence/${next.status}.json`;
    },
    inspectProcess: async () => ({ pid: 4321, alive: true, startTicks: "9876" }),
    wait: async () => {},
    closeTimeoutMs: 10,
    disconnectTimeoutMs: 10,
    exitTimeoutMs: 0,
  });
  assert.equal(result.cleanupState.status, "launch_cleanup_uncertain");
  assert.equal(result.cleanupState.browserPid, 4321);
  assert.equal(result.cleanupState.browserProcessStartTicks, "9876");
  assert.equal(result.processExitVerified, false);
  assert.equal(result.retryable, true);
  assert.equal(result.close.errorKind, "CloseTimeout");
  assert.equal(disconnectCalls, 1);
  const statePublication = persisted.find((entry) => entry.kind === "state");
  assert.deepEqual(statePublication.guards, {
    expectedSessionId: "launch-cleanup-live",
    expectedLifecycleFence: "launch-cleanup-live-fence",
  });
  await assert.rejects(
    () =>
      assertNoRecordedBrowserProcessIsLive(result.cleanupState, {
        inspectProcess: async (pid) => ({ pid, alive: true, startTicks: "9876" }),
      }),
    /Recorded Chrome is still live/,
  );
});

test("failed launch cleanup reports verified only after the exact child is gone", async () => {
  const name = "launch-cleanup-exited-test";
  const launchState = stateFor(name, {
    sessionId: "launch-cleanup-exited",
    lifecycleFence: "launch-cleanup-exited-fence",
    status: "browser_launched",
    browserPid: 5432,
    browserProcessStartTicks: "8765",
  });
  const result = await cleanupFailedBrowserLaunch({
    browser: { close: async () => {}, disconnect: async () => {} },
    state: launchState,
    name,
    recordedIdentity: { pid: 5432, startTicks: "8765" },
    failure: new Error("simulated installation failure"),
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next) => `/evidence/${next.status}.json`,
    inspectProcess: async () => ({ pid: 5432, alive: false, reason: "process_absent" }),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(result.cleanupState.status, "launch_cleanup_verified");
  assert.equal(result.processExitVerified, true);
  assert.equal(result.retryable, false);
  await assert.doesNotReject(() =>
    assertNoRecordedBrowserProcessIsLive(result.cleanupState, {
      inspectProcess: async (pid) => ({ pid, alive: false, reason: "process_absent" }),
    }),
  );
});

test("the stop command completes boundedly when Browser.close never settles", async () => {
  const name = "bounded-stop-command-test";
  let disconnectCalls = 0;
  const browser = {
    close: async () => new Promise(() => {}),
    disconnect: async () => {
      disconnectCalls += 1;
    },
  };
  const state = stateFor(name);
  const command = runStopCommand({
    name,
    withLock: async (_profile, _operation, callback) =>
      callback({ token: "bounded-stop-fence", claimPath: "/evidence/lifecycle-claim" }),
    read: async () => state,
    prepare: async () => ({ action: "reconnect" }),
    connect: async () => ({ browser, state, ownership: { verified: true } }),
    stopOptions: {
      persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
      persistState: async (next) => `/evidence/${next.status}.json`,
      inspectProcess: async () => ({ pid: 1234, alive: true, startTicks: "4242" }),
      wait: async () => {},
      closeTimeoutMs: 10,
      disconnectTimeoutMs: 10,
      exitTimeoutMs: 0,
    },
  });
  const output = await Promise.race([
    command,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("stop command exceeded its test deadline")), 250),
    ),
  ]);
  assert.equal(output.stopped, false);
  assert.equal(output.close.errorKind, "CloseTimeout");
  assert.equal(disconnectCalls, 1);
});

test("stop command failure preserves process evidence when disconnect rejects or times out", async () => {
  for (const disconnectBehavior of ["reject", "timeout"]) {
    const name = `stop-disconnect-${disconnectBehavior}-test`;
    const state = stateFor(name);
    const observations = [
      { pid: 1234, alive: true, startTicks: "4242" },
      { pid: 1234, alive: false, reason: "process_absent" },
    ];
    const startedAt = Date.now();
    const output = await runStopCommand({
      name,
      withLock: async (_profile, _operation, callback) =>
        callback({
          token: `disconnect-${disconnectBehavior}-fence`,
          claimPath: "/evidence/lifecycle-claim",
        }),
      read: async () => state,
      prepare: async () => ({ action: "reconnect" }),
      connect: async () => ({
        browser: {
          close: async () => {},
          disconnect:
            disconnectBehavior === "reject"
              ? async () => {
                  throw new TypeError("simulated disconnect rejection");
                }
              : async () => new Promise(() => {}),
        },
        state,
        ownership: { verified: true },
      }),
      stopOptions: {
        persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
        persistState: async (next) => `/evidence/${next.status}.json`,
        inspectProcess: async () => observations.shift(),
        wait: async () => {},
        closeTimeoutMs: 10,
        disconnectTimeoutMs: 10,
        exitTimeoutMs: 0,
      },
    });
    assert.equal(output.stopped, true);
    assert.equal(output.processExitVerified, true);
    assert.equal(output.finalized, true);
    assert.equal(output.connectionReleaseRequired, true);
    assert.equal(output.connectionReleaseVerified, false);
    assert.equal(output.disconnect.resolved, false);
    assert.equal(
      output.disconnect.errorKind,
      disconnectBehavior === "reject" ? "TypeError" : "DisconnectTimeout",
    );
    assert.equal(stopCommandSucceeded(output), false);
    assert.ok(Date.now() - startedAt < 1_000);
  }
  assert.equal(
    stopCommandSucceeded({
      stopped: true,
      processExitVerified: true,
      finalized: true,
      connectionReleaseRequired: true,
      connectionReleaseVerified: true,
    }),
    true,
  );
  assert.equal(
    stopCommandSucceeded({
      stopped: true,
      processExitVerified: true,
      finalized: true,
    }),
    false,
  );
});

test("stop refuses state already marked stopped before closing", async () => {
  let closeCalled = false;
  const name = "stopped-test";
  await assert.rejects(
    () =>
      stopControlledBrowser({
        browser: { close: async () => (closeCalled = true) },
        state: stateFor(name, { status: "stopped" }),
        name,
        fenceToken: "stop-fence-refused",
      }),
    /not running or stopping or stop_uncertain/,
  );
  assert.equal(closeCalled, false);
});

test("immutable state journal recovers past a corrupt legacy pointer and fences stale writes", async () => {
  const name = uniqueProfile("state-recovery");
  const initial = stateFor(name, {
    sessionId: "browser-initial",
    lifecycleFence: "fence-initial",
  });
  await appendStateRecord(initial, name, {
    expectedSessionId: null,
    expectedLifecycleFence: null,
  });
  const runtime = paths(name);
  await writeFile(runtime.activeState, "{truncated legacy pointer", {
    flag: "wx",
    mode: 0o600,
  });
  assert.equal((await readState(name)).sessionId, "browser-initial");

  const replacement = stateFor(name, {
    sessionId: "browser-replacement",
    lifecycleFence: "fence-replacement",
  });
  await updateActiveState(replacement, name, {
    expectedSessionId: "browser-initial",
    expectedLifecycleFence: "fence-initial",
  });
  await assert.rejects(
    () =>
      updateActiveState({ ...initial, status: "stopped" }, name, {
        expectedSessionId: "browser-initial",
        expectedLifecycleFence: "fence-initial",
      }),
    /session fence changed/,
  );
  assert.equal((await readState(name)).sessionId, "browser-replacement");
});

test("a delayed stop result cannot overwrite a replacement browser session", async () => {
  const name = uniqueProfile("delayed-stop-fence");
  const initial = stateFor(name, {
    sessionId: "browser-old",
    lifecycleFence: "fence-old",
  });
  await appendStateRecord(initial, name, {
    expectedSessionId: null,
    expectedLifecycleFence: null,
  });
  const observations = [
    { pid: 1234, alive: true, startTicks: "4242" },
    { pid: 1234, alive: false, reason: "process_absent" },
  ];
  let replacementWritten = false;
  const result = await stopControlledBrowser({
    browser: { close: async () => {} },
    state: initial,
    name,
    fenceToken: "fence-stop",
    persistSnapshot: async (_next, suffix) => `/evidence/${suffix}.json`,
    persistState: async (next, profile, guards) => {
      if (next.status === "stopped" && !replacementWritten) {
        replacementWritten = true;
        await updateActiveState(
          stateFor(name, {
            sessionId: "browser-replacement",
            lifecycleFence: "fence-replacement",
          }),
          profile,
          {
            expectedSessionId: "browser-old",
            expectedLifecycleFence: "fence-stop",
          },
        );
      }
      return updateActiveState(next, profile, guards);
    },
    inspectProcess: async () => observations.shift(),
    wait: async () => {},
    exitTimeoutMs: 0,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.finalized, false);
  assert.equal((await readState(name)).sessionId, "browser-replacement");
});

test("interrupted immutable state records make state ambiguous and fence recovery", async () => {
  const name = uniqueProfile("state-interrupted");
  const runtime = await ensureRuntimePaths(name);
  await writeFile(
    join(runtime.stateDir, "000000000001-test.json.pending-interrupted"),
    "{partial",
    { flag: "wx", mode: 0o600 },
  );
  await assert.rejects(() => readState(name), /interrupted state record remains/);
  await assert.rejects(
    () => appendStateRecord(stateFor(name), name, { expectedSessionId: null }),
    /interrupted state record remains/,
  );
});

test("host polling boundedly retries its live matching parent state publisher", async () => {
  const name = uniqueProfile("state-live-parent-publisher");
  const pendingCreated = deferred();
  const allowPublication = deferred();
  const readerInspectedPublisher = deferred();
  let pendingPublisher;
  const expectedState = stateFor(name, {
    sessionId: "launch-parent-barrier",
    lifecycleFence: "launch-parent-fence",
    status: "launching",
  });
  const publishing = appendStateRecord(
    expectedState,
    name,
    { expectedSessionId: null, expectedLifecycleFence: null },
    {
      beforePublish: async ({ publisherIdentity }) => {
        pendingPublisher = publisherIdentity;
        pendingCreated.resolve();
        await allowPublication.promise;
      },
    },
  );
  await pendingCreated.promise;

  const reading = readState(name, {
    pendingPublisherRetryMs: 1_000,
    pendingPollIntervalMs: 5,
    inspectProcess: async (pid) => {
      assert.equal(pid, pendingPublisher.pid);
      readerInspectedPublisher.resolve();
      return pendingPublisher;
    },
  });
  await readerInspectedPublisher.promise;
  allowPublication.resolve();
  await publishing;
  assert.deepEqual(await reading, expectedState);
});

test("mismatched, abandoned, and expired pending publishers remain fenced", async () => {
  const currentIdentity = await inspectProcessIdentity(process.pid);
  assert.equal(currentIdentity.alive, true);
  for (const fixture of [
    {
      label: "mismatched",
      pid: process.pid,
      startTicks: `${currentIdentity.startTicks}9`,
      makeExpired: false,
    },
    { label: "abandoned", pid: 2_147_483_647, startTicks: "1", makeExpired: false },
    {
      label: "expired",
      pid: process.pid,
      startTicks: currentIdentity.startTicks,
      makeExpired: true,
    },
  ]) {
    const name = uniqueProfile(`state-${fixture.label}-publisher`);
    const runtime = await ensureRuntimePaths(name);
    const pendingPath = join(
      runtime.stateDir,
      `000000000001-test.json.pending-${fixture.pid}-${fixture.startTicks}-${randomUUID()}`,
    );
    await writeFile(pendingPath, "{partial\n", { flag: "wx", mode: 0o600 });
    if (fixture.makeExpired) {
      await utimes(pendingPath, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    }
    await assert.rejects(
      () =>
        readState(name, {
          pendingPublisherRetryMs: 100,
          pendingPollIntervalMs: 5,
        }),
      /interrupted state record remains/,
    );
  }
});

test("a matching live publisher is fenced after the bounded retry expires", async () => {
  const name = uniqueProfile("state-live-publisher-timeout");
  const runtime = await ensureRuntimePaths(name);
  const currentIdentity = await inspectProcessIdentity(process.pid);
  const pendingPath = join(
    runtime.stateDir,
    `000000000001-test.json.pending-${process.pid}-${currentIdentity.startTicks}-${randomUUID()}`,
  );
  await writeFile(pendingPath, "{partial\n", { flag: "wx", mode: 0o600 });
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      readState(name, {
        pendingPublisherRetryMs: 20,
        pendingPollIntervalMs: 5,
      }),
    /live state publication did not complete within the bounded retry/,
  );
  assert.ok(Date.now() - startedAt < 1_000);
});

test("session snapshots reject traversal in persisted identifiers", async () => {
  const name = uniqueProfile("snapshot-validation");
  await assert.rejects(
    () => appendSessionSnapshot(stateFor(name, { sessionId: "../../escape" }), "status", name),
    /Invalid browser session ID/,
  );
  await assert.rejects(
    () => appendSessionSnapshot(stateFor(name), "../../escape", name),
    /Invalid snapshot suffix/,
  );
});

test("lifecycle claims serialize concurrent operations for one profile", async () => {
  const name = uniqueProfile("lifecycle-lock");
  const first = await acquireLifecycleLock(name, "start");
  await assert.rejects(() => acquireLifecycleLock(name, "start"), /lifecycle is busy/);
  await first.release("test-finished");

  const second = await acquireLifecycleLock(name, "stop");
  assert.equal(second.sequence, first.sequence + 1);
  await second.release("test-finished");
});

test("release wins a stale recovery snapshot through one exclusive terminal record", async () => {
  const name = uniqueProfile("lifecycle-release-race");
  const first = await acquireLifecycleLock(name, "start");
  const inspectionStarted = deferred();
  const continueInspection = deferred();
  let inspections = 0;
  const acquiring = acquireLifecycleLock(name, "stop", {
    inspectProcess: async (pid) => {
      inspections += 1;
      if (inspections === 1) {
        inspectionStarted.resolve();
        await continueInspection.promise;
        return { pid, alive: false, reason: "process_absent" };
      }
      return { pid, alive: true, startTicks: first.ownerStartTicks };
    },
  });

  await inspectionStarted.promise;
  await first.release("owner-finished");
  continueInspection.resolve();
  const second = await acquiring;
  assert.equal(second.sequence, first.sequence + 1);

  const runtime = paths(name);
  const firstPrefix = String(first.sequence).padStart(12, "0");
  const terminals = (await readdir(runtime.lifecycleDir)).filter(
    (entry) => entry === `${firstPrefix}-terminal.json`,
  );
  assert.deepEqual(terminals, [`${firstPrefix}-terminal.json`]);
  const terminal = JSON.parse(await readFile(join(runtime.lifecycleDir, terminals[0]), "utf8"));
  assert.equal(terminal.type, "released");
  await second.release("test-finished");
});

test("two recoverers cannot publish contradictory terminal outcomes", async () => {
  const name = uniqueProfile("lifecycle-recoverer-race");
  const orphan = await acquireLifecycleLock(name, "start");
  const bothInspected = deferred();
  const continueRecovery = deferred();
  let initialInspections = 0;

  function recoveryInspector() {
    let inspections = 0;
    return async (pid) => {
      inspections += 1;
      if (inspections === 1) {
        initialInspections += 1;
        if (initialInspections === 2) bothInspected.resolve();
        await continueRecovery.promise;
        return { pid, alive: false, reason: "process_absent" };
      }
      return { pid, alive: true, startTicks: orphan.ownerStartTicks };
    };
  }

  const recoveries = [
    acquireLifecycleLock(name, "recover-one", { inspectProcess: recoveryInspector() }),
    acquireLifecycleLock(name, "recover-two", { inspectProcess: recoveryInspector() }),
  ];
  await bothInspected.promise;
  continueRecovery.resolve();
  const results = await Promise.allSettled(recoveries);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /lifecycle is busy/);

  const runtime = paths(name);
  const orphanPrefix = String(orphan.sequence).padStart(12, "0");
  const terminals = (await readdir(runtime.lifecycleDir)).filter(
    (entry) => entry === `${orphanPrefix}-terminal.json`,
  );
  assert.deepEqual(terminals, [`${orphanPrefix}-terminal.json`]);
  const terminal = JSON.parse(await readFile(join(runtime.lifecycleDir, terminals[0]), "utf8"));
  assert.equal(terminal.type, "abandoned");

  await orphan.release("late-owner-release");
  assert.equal(
    (await readdir(runtime.lifecycleDir)).filter(
      (entry) => entry === `${orphanPrefix}-terminal.json`,
    ).length,
    1,
  );
  await fulfilled[0].value.release("test-finished");
});

test("proof input snapshots bind stable bytes plus metadata", async () => {
  const fixtureRoot = join(artifactRoot, uniqueProfile("proof-snapshot"));
  const stableRoot = join(fixtureRoot, "stable");
  await mkdir(stableRoot, { recursive: true });
  const stableFile = join(stableRoot, "input.txt");
  await writeFile(stableFile, "stable proof input\n", { flag: "wx", mode: 0o600 });

  const before = await snapshotProofTree(stableRoot, "fixture-tree");
  const unchanged = await snapshotProofTree(stableRoot, "fixture-tree");
  assert.equal(before.sha256, unchanged.sha256);
  assert.equal(before.fileCount, 1);

  await utimes(stableFile, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
  const fileBefore = await snapshotProofFile(stableFile, "fixture-file");
  await utimes(stableFile, new Date("2021-01-01T00:00:00Z"), new Date("2021-01-01T00:00:00Z"));
  const fileAfter = await snapshotProofFile(stableFile, "fixture-file");
  assert.notEqual(fileBefore.sha256, fileAfter.sha256);
});

test("proof input snapshots reject links", posixSymlinkFixture, async () => {
  const linkedRoot = join(artifactRoot, uniqueProfile("proof-snapshot-linked"));
  await mkdir(linkedRoot, { recursive: true });
  const target = join(linkedRoot, "target.txt");
  await writeFile(target, "linked proof input\n", { flag: "wx", mode: 0o600 });
  await symlink(target, join(linkedRoot, "input-link.txt"), "file");
  await assert.rejects(
    () => snapshotProofTree(linkedRoot, "linked-tree"),
    /contains a linked path/,
  );
});

test("proof refuses persistent and A-to-B-to-A extension source changes", async () => {
  const extensionRoot = join(artifactRoot, uniqueProfile("extension-install-provenance"));
  await mkdir(extensionRoot, { recursive: true });
  const manifestPath = join(extensionRoot, "manifest.json");
  const sourceA = `${JSON.stringify({ manifest_version: 3, name: "Fixture A", version: "1" })}\n`;
  const sourceB = `${JSON.stringify({ manifest_version: 3, name: "Fixture B", version: "1" })}\n`;
  await writeFile(manifestPath, sourceA, { flag: "wx", mode: 0o600 });
  const initialManifestStat = await stat(manifestPath);
  const installedSource = await snapshotExtensionSource(extensionRoot);
  const extensionId = "abcdefghijklmnopabcdefghijklmnop";
  const extensionInstallProvenance = createExtensionInstallProvenance(
    installedSource,
    structuredClone(installedSource),
    {
      extensionId,
      intervalStartedAt: "2026-09-10T22:00:00.000Z",
      intervalCompletedAt: "2026-09-10T22:00:01.000Z",
    },
  );
  const state = {
    extensionId,
    extensionPath: extensionRoot,
    extensionInstallProvenance,
  };
  assert.equal(
    assertExtensionInstallProvenance(state, installedSource).sourceSha256,
    installedSource.sha256,
  );

  await writeFile(`${extensionRoot}-transient-source-b.json`, sourceB, {
    flag: "wx",
    mode: 0o600,
  });
  await writeFile(manifestPath, sourceB);
  await writeFile(manifestPath, sourceA);
  await utimes(manifestPath, initialManifestStat.atime, initialManifestStat.mtime);
  const restoredSource = await snapshotExtensionSource(extensionRoot);
  assert.equal(restoredSource.sha256, installedSource.sha256);
  assert.notEqual(
    restoredSource.intervalFingerprintSha256,
    installedSource.intervalFingerprintSha256,
  );
  assert.throws(
    () =>
      createExtensionInstallProvenance(installedSource, restoredSource, {
        extensionId,
        intervalStartedAt: "2026-09-10T22:00:00.000Z",
        intervalCompletedAt: "2026-09-10T22:00:01.000Z",
      }),
    /changed during the installation interval/,
  );
  assert.throws(
    () => assertExtensionInstallProvenance(state, restoredSource),
    /not proven to match the current extension source/,
  );

  await writeFile(join(extensionRoot, "intervening-change.js"), "globalThis.changed = true;\n", {
    flag: "wx",
    mode: 0o600,
  });
  const changedSource = await snapshotExtensionSource(extensionRoot);
  assert.notEqual(changedSource.sha256, installedSource.sha256);
  assert.throws(
    () => assertExtensionInstallProvenance(state, changedSource),
    /not proven to match the current extension source/,
  );
  assert.throws(
    () =>
      createExtensionInstallProvenance(installedSource, changedSource, {
        extensionId,
        intervalStartedAt: "2026-09-10T22:00:00.000Z",
        intervalCompletedAt: "2026-09-10T22:00:01.000Z",
      }),
    /changed during the installation interval/,
  );
});

test("proof input snapshot comparison reports exact drift", () => {
  const before = {
    schemaVersion: 1,
    inputs: {
      extension: { sha256: "aaa", fileCount: 2 },
      runner: { sha256: "bbb", fileCount: 1 },
    },
    sha256: "whole-before",
  };
  assert.deepEqual(compareProofInputSnapshots(before, structuredClone(before)), {
    stable: true,
    changedInputs: [],
    beforeSha256: "whole-before",
    afterSha256: "whole-before",
  });

  const after = structuredClone(before);
  after.inputs.runner.sha256 = "changed";
  after.sha256 = "whole-after";
  assert.deepEqual(compareProofInputSnapshots(before, after), {
    stable: false,
    changedInputs: ["runner"],
    beforeSha256: "whole-before",
    afterSha256: "whole-after",
  });
});
