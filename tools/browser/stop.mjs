import puppeteer from "puppeteer-core";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareControlledBrowserStop, stopControlledBrowser } from "./lib/lifecycle.mjs";
import { withLifecycleLock } from "./lib/lock.mjs";
import {
  connectToActive,
  disconnectBrowserWithTimeout,
  printJson,
  profileName,
  readState,
} from "./lib/runtime.mjs";

const stopPath = fileURLToPath(import.meta.url);

export function stopCommandSucceeded(output) {
  return Boolean(
    output?.stopped &&
    output?.processExitVerified &&
    output?.finalized &&
    (output.connectionReleaseRequired === false ||
      (output.connectionReleaseRequired === true && output.connectionReleaseVerified === true)),
  );
}

export async function runStopCommand({
  name = profileName(),
  puppeteerApi = puppeteer,
  withLock = withLifecycleLock,
  read = readState,
  prepare = prepareControlledBrowserStop,
  connect = connectToActive,
  stop = stopControlledBrowser,
  stopOptions = {},
} = {}) {
  return withLock(name, "stop", async (lock) => {
    const state = await read(name, {
      pendingPublisherRetryMs: 750,
      pendingPollIntervalMs: 25,
    });
    if (!state) throw new Error(`No browser state for profile ${name}. Run browser:start first.`);
    const prepared = await prepare({
      state,
      name,
      fenceToken: lock.token,
    });
    if (prepared.action !== "reconnect") {
      return {
        ...prepared,
        connectionReleaseRequired: false,
        connectionReleaseVerified: true,
        lifecycleClaim: lock.claimPath,
        sessionId: state.sessionId,
        browserPid: state.browserPid,
        profilePreserved: state.userDataDir,
      };
    }

    const connected = await connect(puppeteerApi, name, {
      allowedStatuses: ["running", "stopping", "stop_uncertain"],
    });
    if (
      connected.state.sessionId !== state.sessionId ||
      (connected.state.lifecycleFence ?? null) !== (state.lifecycleFence ?? null)
    ) {
      await disconnectBrowserWithTimeout(connected.browser);
      throw new Error("Browser state changed before stop reconnection; refusing stale control.");
    }
    const result = await stop({
      ...stopOptions,
      browser: connected.browser,
      state: connected.state,
      name,
      fenceToken: lock.token,
    });
    return {
      ...result,
      connectionReleaseRequired: true,
      connectionReleaseVerified: result.disconnect?.resolved === true,
      ownership: connected.ownership,
      lifecycleClaim: lock.claimPath,
      sessionId: state.sessionId,
      browserPid: state.browserPid,
      profilePreserved: state.userDataDir,
    };
  });
}

async function main() {
  const output = await runStopCommand();
  printJson(output);
  if (!stopCommandSucceeded(output)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === stopPath) await main();
