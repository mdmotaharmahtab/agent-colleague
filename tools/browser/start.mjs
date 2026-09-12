import { closeSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import puppeteer from "puppeteer-core";

import { assertNoRecordedBrowserProcessIsLive } from "./lib/lifecycle.mjs";
import { withLifecycleLock } from "./lib/lock.mjs";
import {
  appendSessionSnapshot,
  assertExtensionInstallProvenance,
  browserSummary,
  connectToActive,
  disconnectBrowserWithTimeout,
  ensureRuntimePaths,
  inspectProcessIdentity,
  isoTimestamp,
  printJson,
  productionExtensionPath,
  profileName,
  readState,
  repoRoot,
  resolveChromePath,
  snapshotExtensionSource,
  updateActiveState,
  writeState,
} from "./lib/runtime.mjs";

const name = profileName();
const pollingStateRead = { pendingPublisherRetryMs: 750, pendingPollIntervalMs: 25 };
const output = await withLifecycleLock(name, "start", async (lock) => {
  const existing = await readState(name, pollingStateRead);
  if (existing) {
    try {
      const { browser, ownership } = await connectToActive(puppeteer, name);
      let loadedSourceBinding;
      let summary;
      let connectionRelease;
      try {
        loadedSourceBinding = assertExtensionInstallProvenance(
          existing,
          await snapshotExtensionSource(productionExtensionPath),
        );
        summary = await browserSummary(browser, existing);
      } finally {
        connectionRelease = await disconnectBrowserWithTimeout(browser);
      }
      if (!connectionRelease.resolved) {
        throw new Error("Browser control connection could not be released.");
      }
      return {
        reused: true,
        lifecycleClaim: lock.claimPath,
        ownership,
        loadedSourceBinding,
        connectionRelease,
        ...summary,
      };
    } catch {
      await assertNoRecordedBrowserProcessIsLive(existing);
    }
  }

  const runtime = await ensureRuntimePaths(name);
  const attemptId = `launch-${isoTimestamp()}`;
  const attempt = {
    schemaVersion: 1,
    sessionId: attemptId,
    launchAttemptId: attemptId,
    lifecycleFence: lock.token,
    status: "launch_preparing",
    startedAt: new Date().toISOString(),
    profileName: name,
    userDataDir: runtime.userDataDir,
    extensionPath: productionExtensionPath,
    repoRoot,
    chromePath: await resolveChromePath(),
    controlHost: "127.0.0.1",
  };
  const attemptStateRecord = await writeState(attempt, name, {
    expectedSessionId: existing?.sessionId ?? null,
    expectedLifecycleFence: existing?.lifecycleFence ?? null,
  });

  const hostPath = fileURLToPath(new URL("host.mjs", import.meta.url));
  const logFd = openSync(runtime.launchLog, "a", 0o600);
  const host = spawn(process.execPath, [hostPath], {
    cwd: dirname(hostPath),
    detached: true,
    env: {
      ...process.env,
      USEFULNOTE_BROWSER_PROFILE: name,
      USEFULNOTE_BROWSER_LAUNCH_ID: attemptId,
      USEFULNOTE_BROWSER_LIFECYCLE_FENCE: lock.token,
    },
    stdio: ["ignore", logFd, logFd],
  });
  let hostIdentity;
  try {
    if (!Number.isSafeInteger(host.pid) || host.pid <= 1) {
      throw new Error("Browser host did not obtain a process ID.");
    }
    hostIdentity = await inspectProcessIdentity(host.pid);
    if (hostIdentity.alive !== true || typeof hostIdentity.startTicks !== "string") {
      throw new Error("Browser host process identity could not be recorded.");
    }
    const launchedAttempt = {
      ...attempt,
      status: "launching",
      hostPid: host.pid,
      hostProcessStartTicks: hostIdentity.startTicks,
      hostStartedAt: new Date().toISOString(),
    };
    await appendSessionSnapshot(launchedAttempt, "host-started", name);
    await updateActiveState(launchedAttempt, name, {
      expectedSessionId: attemptId,
      expectedLifecycleFence: lock.token,
    });
    host.unref();
  } catch (error) {
    host.kill("SIGTERM");
    const failedAttempt = {
      ...attempt,
      status: "launch_record_failed",
      hostPid: Number.isSafeInteger(host.pid) ? host.pid : null,
      hostProcessStartTicks: hostIdentity?.startTicks ?? null,
      launchErrorKind: error instanceof Error ? error.name : "UnknownError",
      failedAt: new Date().toISOString(),
    };
    await Promise.allSettled([
      appendSessionSnapshot(failedAttempt, "launch-record-failed", name),
      updateActiveState(failedAttempt, name, {
        expectedSessionId: attemptId,
        expectedLifecycleFence: lock.token,
      }),
    ]);
    throw error;
  } finally {
    closeSync(logFd);
  }

  const deadline = Date.now() + 30_000;
  let latestState;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    latestState = await readState(name, pollingStateRead);
    if (
      latestState?.status !== "running" ||
      latestState.launchAttemptId !== attemptId ||
      latestState.lifecycleFence !== lock.token
    ) {
      continue;
    }
    try {
      const { browser, ownership } = await connectToActive(puppeteer, name);
      let loadedSourceBinding;
      let summary;
      let connectionRelease;
      try {
        loadedSourceBinding = assertExtensionInstallProvenance(
          latestState,
          await snapshotExtensionSource(productionExtensionPath),
        );
        summary = await browserSummary(browser, latestState);
      } finally {
        connectionRelease = await disconnectBrowserWithTimeout(browser);
      }
      if (!connectionRelease.resolved) {
        throw new Error("Browser control connection could not be released.");
      }
      return {
        reused: false,
        lifecycleClaim: lock.claimPath,
        launchAttemptStateRecord: attemptStateRecord,
        hostPid: host.pid,
        launchLog: runtime.launchLog,
        ownership,
        loadedSourceBinding,
        connectionRelease,
        ...summary,
      };
    } catch {
      // The immutable state remains authoritative; retry only until this attempt's deadline.
    }
  }

  const pendingAttempt = {
    ...(latestState?.launchAttemptId === attemptId ? latestState : attempt),
    lifecycleFence: lock.token,
    status: "host_pending",
    hostPid: host.pid,
    readinessTimedOutAt: new Date().toISOString(),
  };
  await appendSessionSnapshot(pendingAttempt, "readiness-timeout", name);
  throw new Error(`Tracked browser host ${host.pid} did not become ready; inspect the launch log.`);
});

printJson(output);
