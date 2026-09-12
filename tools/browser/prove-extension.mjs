import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import puppeteer from "puppeteer-core";

import { closeBrowserWithTimeout, waitForProcessExit } from "./lib/lifecycle.mjs";
import {
  assertExtensionInstallProvenance,
  browserToolRoot,
  connectToActive,
  disconnectBrowserWithTimeout,
  ensureRuntimePaths,
  inspectProcessIdentity,
  isoTimestamp,
  makeArtifactDir,
  printJson,
  productionExtensionPath,
  profileName,
  redactUrl,
  repoRoot,
  resolveChromePath,
  sanitizePublicText,
  sanitizePublicValue,
  snapshotExtensionSource,
  summarizePopupUrls,
} from "./lib/runtime.mjs";

const audioFixture = join(repoRoot, "tests", "browser", "fixtures", "audio-source.html");
const proofRunnerPath = fileURLToPath(import.meta.url);

function digestJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function relevantMetadata(info) {
  return {
    mode: Number(info.mode & 0o7777n),
    size: info.size.toString(),
    mtimeNs: info.mtimeNs.toString(),
  };
}

function metadataMatches(left, right) {
  return JSON.stringify(relevantMetadata(left)) === JSON.stringify(relevantMetadata(right));
}

async function snapshotFileRecord(path, logicalPath, label) {
  const before = await lstat(path, { bigint: true });
  if (before.isSymbolicLink()) {
    throw new Error(`Proof input ${label} contains a linked path.`);
  }
  if (!before.isFile()) throw new Error(`Proof input ${label} contains a non-regular file.`);
  const bytes = await readFile(path);
  const after = await lstat(path, { bigint: true });
  if (!after.isFile() || after.isSymbolicLink() || !metadataMatches(before, after)) {
    throw new Error(`Proof input ${label} changed while it was being snapshotted.`);
  }
  return {
    path: logicalPath,
    type: "file",
    ...relevantMetadata(after),
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function snapshotProofFile(path, label = "file") {
  const record = await snapshotFileRecord(path, label, label);
  return {
    label,
    kind: "file",
    sha256: digestJson(record),
    fileCount: 1,
    directoryCount: 0,
  };
}

export async function snapshotProofTree(root, label = "tree", { excludeNodeModules = false } = {}) {
  const records = [];
  async function visit(directory, logicalDirectory) {
    const before = await lstat(directory, { bigint: true });
    if (before.isSymbolicLink()) {
      throw new Error(`Proof input ${label} contains a linked path.`);
    }
    if (!before.isDirectory()) throw new Error(`Proof input ${label} is not a directory tree.`);
    records.push({
      path: logicalDirectory,
      type: "directory",
      mode: Number(before.mode & 0o7777n),
      mtimeNs: before.mtimeNs.toString(),
    });
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const logicalPath = logicalDirectory ? join(logicalDirectory, entry.name) : entry.name;
      const info = await lstat(path, { bigint: true });
      if (info.isSymbolicLink()) {
        throw new Error(`Proof input ${label} contains a linked path.`);
      }
      if (info.isDirectory()) {
        if (excludeNodeModules && entry.name === "node_modules") continue;
        await visit(path, logicalPath);
      } else if (info.isFile()) {
        records.push(await snapshotFileRecord(path, logicalPath, label));
      } else {
        throw new Error(`Proof input ${label} contains an unsupported filesystem entry.`);
      }
    }
    const after = await lstat(directory, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || !metadataMatches(before, after)) {
      throw new Error(`Proof input ${label} changed while it was being snapshotted.`);
    }
  }
  await visit(root, ".");
  return {
    label,
    kind: "tree",
    sha256: digestJson(records),
    fileCount: records.filter((record) => record.type === "file").length,
    directoryCount: records.filter((record) => record.type === "directory").length,
  };
}

async function snapshotProofSources(roots, label) {
  const trees = [];
  for (const [rootLabel, root] of [...roots].sort(([a], [b]) => a.localeCompare(b))) {
    trees.push(await snapshotProofTree(root, rootLabel, { excludeNodeModules: true }));
  }
  return {
    label,
    kind: "source-set",
    sha256: digestJson(trees),
    fileCount: trees.reduce((total, tree) => total + tree.fileCount, 0),
    directoryCount: trees.reduce((total, tree) => total + tree.directoryCount, 0),
  };
}

async function captureCurrentProofInputs() {
  const [
    productionExtension,
    productionExtensionLoadedBytes,
    proofRunner,
    browserHarness,
    audioSourceFixture,
    controlPageFixture,
  ] = await Promise.all([
    snapshotProofTree(productionExtensionPath, "production-extension"),
    snapshotExtensionSource(productionExtensionPath),
    snapshotProofFile(proofRunnerPath, "proof-runner"),
    snapshotProofSources(
      [
        ["scripts/browser", join(repoRoot, "scripts", "browser")],
        ["tests/browser", join(repoRoot, "tests", "browser")],
        ["tools/browser", browserToolRoot],
      ],
      "browser-harness",
    ),
    snapshotProofFile(audioFixture, "audio-source-fixture"),
    snapshotProofFile(
      join(repoRoot, "tests", "browser", "fixtures", "control.html"),
      "control-page-fixture",
    ),
  ]);
  const inputs = {
    productionExtension,
    productionExtensionLoadedBytes,
    proofRunner,
    browserHarness,
    audioSourceFixture,
    controlPageFixture,
  };
  return {
    schemaVersion: 1,
    inputs,
    sha256: digestJson(inputs),
  };
}

export function compareProofInputSnapshots(before, after) {
  const comparable =
    before?.schemaVersion === 1 &&
    after?.schemaVersion === 1 &&
    typeof before.sha256 === "string" &&
    typeof after.sha256 === "string" &&
    before.inputs !== null &&
    typeof before.inputs === "object" &&
    after.inputs !== null &&
    typeof after.inputs === "object";
  const names = [
    ...new Set([...Object.keys(before?.inputs || {}), ...Object.keys(after?.inputs || {})]),
  ].sort();
  const changedInputs = names.filter(
    (name) => JSON.stringify(before?.inputs?.[name]) !== JSON.stringify(after?.inputs?.[name]),
  );
  return {
    stable: comparable && changedInputs.length === 0 && before.sha256 === after.sha256,
    changedInputs,
    beforeSha256: before?.sha256 ?? null,
    afterSha256: after?.sha256 ?? null,
  };
}

export function parseProductionAudioCheckResult(snapshot) {
  if (!snapshot || snapshot.state !== "complete") {
    return { ok: false, error: "audio_check_not_complete" };
  }
  const state = snapshot.resultState;
  const durationMs = Number(snapshot.durationMs);
  const frameCount = Number(snapshot.frameCount);
  const rms = Number(snapshot.rms);
  if (
    !["detected", "silent"].includes(state) ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0 ||
    durationMs > 5000 ||
    !Number.isSafeInteger(frameCount) ||
    frameCount < 1 ||
    frameCount > 128 ||
    !Number.isFinite(rms) ||
    rms < 0 ||
    rms > 1
  ) {
    return { ok: false, error: "audio_check_result_invalid" };
  }
  return { ok: true, state, durationMs, frameCount, rms };
}

function runtimeDigests(snapshot) {
  const { inputs } = snapshot;
  return {
    productionExtensionSha256: inputs.productionExtension.sha256,
    loadedExtensionSourceSha256: inputs.productionExtensionLoadedBytes.sha256,
    loadedExtensionIntervalFingerprintSha256:
      inputs.productionExtensionLoadedBytes.intervalFingerprintSha256,
    proofRunnerSha256: inputs.proofRunner.sha256,
    browserHarnessSha256: inputs.browserHarness.sha256,
    audioSourceFixtureSha256: inputs.audioSourceFixture.sha256,
    controlPageFixtureSha256: inputs.controlPageFixture.sha256,
    proofInputSnapshotSha256: snapshot.sha256,
    proofInputSnapshotMethod:
      "SHA-256 over paths, bytes, file modes, sizes, and mtimes; links rejected",
  };
}

function gitHead() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function openPopup(browser, extension, targetPage) {
  await targetPage.bringToFront();
  const before = new Set(browser.targets());
  await extension.triggerAction(targetPage);
  const target = await browser.waitForTarget(
    (candidate) =>
      !before.has(candidate) &&
      candidate.type() === "page" &&
      candidate.url().startsWith(`chrome-extension://${extension.id}/`) &&
      candidate.url().endsWith("popup.html"),
    { timeout: 10_000 },
  );
  return target.asPage();
}

async function startFixtureServer() {
  const html = await readFile(audioFixture);
  const server = createServer((request, response) => {
    if (request.url !== "/" && request.url !== "/audio-source.html") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}/audio-source.html` };
}

async function closeServer(server) {
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

export async function closeProofBrowser(
  browser,
  recordedIdentity,
  {
    closeTimeoutMs = 5_000,
    disconnectTimeoutMs = 1_000,
    exitTimeoutMs = 5_000,
    waitForExit = waitForProcessExit,
  } = {},
) {
  const close = await closeBrowserWithTimeout(browser, closeTimeoutMs);
  const disconnect = await disconnectBrowserWithTimeout(browser, disconnectTimeoutMs);
  if (!recordedIdentity) {
    return {
      close,
      disconnect,
      processExitVerified: false,
      exitReason: "process_identity_was_not_recorded",
    };
  }
  const exit = await waitForExit(recordedIdentity, { timeoutMs: exitTimeoutMs });
  return { close, disconnect, processExitVerified: exit.verified, exit };
}

async function main() {
  const artifactDir = await makeArtifactDir("extension-proof");
  const reportPath = join(artifactDir, "proof.json");
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    classification: {
      productionExtensionAction: "real production extension in a dedicated discovered Chrome",
      tabAudioCapability:
        "production UsefulNote health check using real chrome.tabCapture and Web Audio",
      audioProvider: "known local 880 Hz Web Audio oscillator; no STT provider",
      liveGoogleMeet: false,
    },
    runtime: {
      node: process.version,
      puppeteer: "25.10.0",
      gitHead: gitHead(),
      gitHeadScope: "tracked repository baseline; source snapshots cover working-tree proof inputs",
    },
    artifacts: {},
  };
  let proofInputSnapshot;

  function mark(step) {
    report.currentStep = step;
    process.stderr.write(`[browser-proof] ${step}\n`);
  }

  let probeBrowser;
  let probeIdentity;
  let fixtureServer;
  try {
    mark("snapshot-proof-inputs");
    proofInputSnapshot = await captureCurrentProofInputs();
    Object.assign(report.runtime, {
      chromePath: await resolveChromePath(),
      ...runtimeDigests(proofInputSnapshot),
    });
    mark("connect-production-browser");
    const {
      browser: productionBrowser,
      state,
      ownership,
    } = await connectToActive(puppeteer, profileName());
    let productionConnectionRelease;
    try {
      const loadedSourceBinding = assertExtensionInstallProvenance(
        state,
        proofInputSnapshot.inputs.productionExtensionLoadedBytes,
      );
      const extensions = await productionBrowser.extensions();
      const extension = extensions.get(state.extensionId);
      if (!extension) throw new Error(`Production extension ${state.extensionId} is not loaded.`);
      const pages = await productionBrowser.pages();
      const targetPage = pages.find((page) => !page.url().startsWith("chrome-extension://"));
      if (!targetPage) throw new Error("Production browser has no ordinary target page.");
      mark("trigger-production-extension-action");
      const popup = await openPopup(productionBrowser, extension, targetPage);
      const screenshot = join(artifactDir, "production-usefulnote-popup.png");
      await popup.screenshot({ path: screenshot });
      report.productionExtension = {
        ok: true,
        browserSessionId: state.sessionId,
        browserPid: state.browserPid,
        headless: state.headless,
        ownership,
        profile: state.userDataDir,
        extension: {
          id: extension.id,
          name: extension.name,
          version: extension.version,
          path: extension.path,
        },
        loadedSourceBinding,
        actionApi: "Puppeteer Extension.triggerAction(Page)",
        ...summarizePopupUrls(targetPage, popup),
        popupText: await popup.$eval("body", (element) => element.innerText),
      };
      report.artifacts.productionPopupScreenshot = screenshot;
    } finally {
      productionConnectionRelease = await disconnectBrowserWithTimeout(productionBrowser);
      report.productionConnectionRelease = productionConnectionRelease;
    }
    if (!productionConnectionRelease.resolved) {
      throw new Error("Production browser control connection could not be released.");
    }

    mark("start-known-audio-fixture-server");
    const fixture = await startFixtureServer();
    fixtureServer = fixture.server;
    const probeProfileName = `production-audio-check-${isoTimestamp()}`;
    const probeRuntime = await ensureRuntimePaths(probeProfileName);
    mark("launch-tab-audio-probe-browser");
    probeBrowser = await puppeteer.launch({
      executablePath: report.runtime.chromePath,
      browser: "chrome",
      headless: false,
      userDataDir: probeRuntime.userDataDir,
      enableExtensions: true,
      pipe: false,
      defaultViewport: null,
      ignoreDefaultArgs: ["--mute-audio"],
      args: ["--window-size=1100,820", "--no-first-run", "--no-default-browser-check"],
    });
    const probePid = probeBrowser.process()?.pid ?? null;
    const observedProbe = await inspectProcessIdentity(probePid);
    if (observedProbe.alive !== true || typeof observedProbe.startTicks !== "string") {
      throw new Error("Tab-audio probe browser process identity could not be recorded.");
    }
    probeIdentity = { pid: probePid, startTicks: observedProbe.startTicks };
    mark("install-production-extension-for-tab-audio-check");
    const probeExtensionId = await probeBrowser.installExtension(productionExtensionPath);
    await probeBrowser.waitForTarget(
      (target) =>
        target.type() === "service_worker" &&
        target.url().startsWith(`chrome-extension://${probeExtensionId}/`),
      { timeout: 10_000 },
    );
    const probeExtension = (await probeBrowser.extensions()).get(probeExtensionId);
    if (!probeExtension)
      throw new Error(`Production extension ${probeExtensionId} did not register.`);

    const pages = await probeBrowser.pages();
    const audioPage = pages[0] || (await probeBrowser.newPage());
    mark("open-known-audio-source");
    await audioPage.goto(fixture.url, { waitUntil: "domcontentloaded" });
    await audioPage.bringToFront();
    mark("start-known-880hz-tone");
    await audioPage.click("#start-tone");
    await audioPage.waitForSelector("#tone-status[data-playing=true]", { timeout: 10_000 });
    mark("trigger-production-tab-audio-action");
    const popup = await openPopup(probeBrowser, probeExtension, audioPage);
    mark("run-production-tab-audio-check");
    await popup.waitForSelector("#audio-check:not([disabled])", { timeout: 10_000 });
    await popup.click("#audio-check");
    await popup.waitForFunction(
      () =>
        ["complete", "failed"].includes(
          document.querySelector("#audio-check-status")?.dataset.state,
        ),
      { timeout: 15_000 },
    );
    const popupResult = await popup.$eval("#audio-check-status", (element) => ({
      state: element.dataset.state,
      resultState: element.dataset.resultState,
      durationMs: element.dataset.durationMs,
      frameCount: element.dataset.frameCount,
      rms: element.dataset.rms,
      text: element.textContent,
    }));
    const measurement = parseProductionAudioCheckResult(popupResult);

    const popupScreenshot = join(artifactDir, "production-tab-audio-check.png");
    const sourceScreenshot = join(artifactDir, "known-audio-source.png");
    await popup.screenshot({ path: popupScreenshot });
    await audioPage.screenshot({ path: sourceScreenshot, fullPage: true });
    report.tabAudioCapability = {
      ok:
        popupResult.state === "complete" &&
        measurement.ok === true &&
        measurement.state === "detected",
      fixtureOnly: true,
      browserPid: probeIdentity.pid,
      profile: probeRuntime.userDataDir,
      extension: {
        id: probeExtension.id,
        name: probeExtension.name,
        version: probeExtension.version,
        path: probeExtension.path,
      },
      actionApi: "Puppeteer Extension.triggerAction(Page)",
      source: {
        type: "Web Audio OscillatorNode",
        frequencyHz: 880,
        url: redactUrl(fixture.url),
      },
      measurement,
      popupText: sanitizePublicText(popupResult.text),
    };
    report.artifacts.tabCaptureScreenshot = popupScreenshot;
    report.artifacts.audioSourceScreenshot = sourceScreenshot;

    if (!report.productionExtension.ok || !report.tabAudioCapability.ok) {
      throw new Error("One or more browser capability checks failed.");
    }
    report.ok = true;
    mark("complete");
  } catch (error) {
    report.ok = false;
    const kind = error instanceof Error ? error.name : "UnknownError";
    const message = sanitizePublicText(error instanceof Error ? error.message : String(error));
    report.error = `${kind}: ${message}`;
    const publicError = new Error(message);
    publicError.name = kind;
    throw publicError;
  } finally {
    if (probeBrowser) {
      report.probeCleanup = await closeProofBrowser(probeBrowser, probeIdentity);
      if (!report.probeCleanup.processExitVerified || !report.probeCleanup.disconnect.resolved) {
        report.ok = false;
        report.error ||= "Probe browser process exit could not be verified.";
        process.exitCode = 1;
      }
    }
    if (fixtureServer) await closeServer(fixtureServer).catch(() => {});
    if (proofInputSnapshot) {
      try {
        const after = await captureCurrentProofInputs();
        report.inputStability = compareProofInputSnapshots(proofInputSnapshot, after);
        if (!report.inputStability.stable) {
          report.ok = false;
          report.error ||= "Proof inputs changed while the browser proof was executing.";
          process.exitCode = 1;
        }
      } catch (error) {
        report.ok = false;
        report.inputStability = {
          stable: false,
          error: sanitizePublicText(error instanceof Error ? error.message : String(error)),
        };
        report.error ||= "Proof inputs could not be verified after browser execution.";
        process.exitCode = 1;
      }
    }
    report.finishedAt = new Date().toISOString();
    const publicReport = sanitizePublicValue(report);
    await writeFile(reportPath, `${JSON.stringify(publicReport, null, 2)}\n`, { flag: "wx" });
    printJson({ reportPath, ...publicReport });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === proofRunnerPath) await main();
