import puppeteer from "puppeteer-core";

import { cleanupFailedBrowserLaunch } from "./lib/lifecycle.mjs";
import {
  appendSessionSnapshot,
  browserSummary,
  controlFixturePath,
  createExtensionInstallProvenance,
  ensureRuntimePaths,
  fileUrl,
  inspectProcessIdentity,
  isSameLiveProcess,
  isoTimestamp,
  productionExtensionPath,
  profileName,
  readState,
  repoRoot,
  resolveChromePath,
  snapshotExtensionSource,
  validateRecordId,
  writeState,
} from "./lib/runtime.mjs";

const name = profileName();
const launchAttemptId = process.env.USEFULNOTE_BROWSER_LAUNCH_ID;
const lifecycleFence = process.env.USEFULNOTE_BROWSER_LIFECYCLE_FENCE;
if (!launchAttemptId || !lifecycleFence) {
  throw new Error("Browser host requires a fenced launch attempt.");
}
validateRecordId(launchAttemptId, "browser launch attempt ID");
validateRecordId(lifecycleFence, "browser lifecycle fence");
const runtime = await ensureRuntimePaths(name);
const chromePath = await resolveChromePath();

const parentDeadline = Date.now() + 10_000;
let parentState;
while (Date.now() < parentDeadline) {
  parentState = await readState(name, {
    pendingPublisherRetryMs: 750,
    pendingPollIntervalMs: 25,
  });
  if (
    parentState?.status === "launching" &&
    parentState.sessionId === launchAttemptId &&
    parentState.lifecycleFence === lifecycleFence
  ) {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (
  parentState?.status !== "launching" ||
  parentState.sessionId !== launchAttemptId ||
  parentState.lifecycleFence !== lifecycleFence
) {
  throw new Error("Browser host did not observe its fenced parent launch record.");
}

const extensionIntervalStartedAt = new Date().toISOString();
const extensionSourceBeforeInstall = await snapshotExtensionSource(productionExtensionPath);
let browser;
let recordedBrowserIdentity;
let cleanupBaseState = parentState;
try {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    browser: "chrome",
    headless: false,
    userDataDir: runtime.userDataDir,
    // Puppeteer 25.10 supports runtime extension loading through the Extensions
    // CDP domain. Install explicitly and await it before publishing control state.
    enableExtensions: true,
    dumpio: false,
    pipe: false,
    defaultViewport: { width: 1280, height: 800 },
    args: [
      "--window-size=1280,900",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
    ],
  });

  const launchedBrowserPid = browser.process()?.pid ?? null;
  const launchedBrowserObservation = await inspectProcessIdentity(launchedBrowserPid);
  const launchedIdentityVerified = Boolean(
    launchedBrowserObservation.alive === true &&
    Number.isSafeInteger(launchedBrowserPid) &&
    launchedBrowserPid > 1 &&
    launchedBrowserObservation.startTicks,
  );
  if (launchedIdentityVerified) {
    recordedBrowserIdentity = {
      pid: launchedBrowserPid,
      startTicks: launchedBrowserObservation.startTicks,
    };
  }
  cleanupBaseState = {
    ...parentState,
    status: "browser_launched",
    browserPid: launchedBrowserPid,
    browserProcessStartTicks: launchedBrowserObservation.startTicks ?? null,
    browserProcessIdentityStatus: launchedIdentityVerified ? "verified" : "uncertain",
    browserProcessIdentityReason: launchedBrowserObservation.reason ?? null,
    browserIdentityObservedAt: new Date().toISOString(),
  };
  const launchedStateRecordPath = await writeState(cleanupBaseState, name, {
    expectedSessionId: launchAttemptId,
    expectedLifecycleFence: lifecycleFence,
  });
  cleanupBaseState = { ...cleanupBaseState, browserIdentityStateRecord: launchedStateRecordPath };
  await appendSessionSnapshot(cleanupBaseState, "browser-launched", name);
  if (!launchedIdentityVerified) {
    throw new Error("Browser host could not verify the launched Chrome process identity.");
  }

  const extensionId = await browser.installExtension(productionExtensionPath);
  await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" &&
      target.url().startsWith(`chrome-extension://${extensionId}/`),
    { timeout: 10_000 },
  );
  const extensionSourceAfterInstall = await snapshotExtensionSource(productionExtensionPath);
  const extensionInstallProvenance = createExtensionInstallProvenance(
    extensionSourceBeforeInstall,
    extensionSourceAfterInstall,
    {
      extensionId,
      intervalStartedAt: extensionIntervalStartedAt,
      intervalCompletedAt: new Date().toISOString(),
    },
  );

  const page = (await browser.pages())[0] || (await browser.newPage());
  await page.goto(fileUrl(controlFixturePath), { waitUntil: "domcontentloaded" });
  await page.bringToFront();

  const sessionId = `browser-${isoTimestamp()}`;
  const [browserIdentityBeforePublication, hostIdentity] = await Promise.all([
    inspectProcessIdentity(recordedBrowserIdentity.pid),
    inspectProcessIdentity(process.pid),
  ]);
  if (
    !isSameLiveProcess(recordedBrowserIdentity, browserIdentityBeforePublication) ||
    hostIdentity.alive !== true ||
    !hostIdentity.startTicks
  ) {
    throw new Error("Browser host could not verify its process identities.");
  }
  const state = {
    schemaVersion: 1,
    sessionId,
    launchAttemptId,
    lifecycleFence,
    status: "running",
    startedAt: new Date().toISOString(),
    hostPid: process.pid,
    hostProcessStartTicks: hostIdentity.startTicks,
    browserPid: recordedBrowserIdentity.pid,
    browserProcessStartTicks: recordedBrowserIdentity.startTicks,
    browserIdentityObservedAt: cleanupBaseState.browserIdentityObservedAt,
    browserIdentityStateRecord: cleanupBaseState.browserIdentityStateRecord,
    browserWSEndpoint: browser.wsEndpoint(),
    controlHost: "127.0.0.1",
    chromePath,
    profileName: name,
    userDataDir: runtime.userDataDir,
    extensionPath: productionExtensionPath,
    extensionId,
    extensionInstallProvenance,
    repoRoot,
    nodeVersion: process.version,
    puppeteerVersion: "25.10.0",
    headless: false,
  };
  const summary = await browserSummary(browser, state);
  const stateRecordPath = await writeState(state, name, {
    expectedSessionId: launchAttemptId,
    expectedLifecycleFence: lifecycleFence,
  });
  cleanupBaseState = state;
  process.stdout.write(`${JSON.stringify({ stateRecordPath, ...summary })}\n`);

  if (browser.connected) {
    await new Promise((resolve) => browser.once("disconnected", resolve));
  }
} catch (error) {
  if (browser) {
    await cleanupFailedBrowserLaunch({
      browser,
      state: cleanupBaseState,
      name,
      recordedIdentity: recordedBrowserIdentity,
      failure: error,
    });
  }
  throw error;
}
