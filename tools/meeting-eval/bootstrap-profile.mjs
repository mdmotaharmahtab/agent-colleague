/* global process, setTimeout, clearTimeout */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import puppeteer from "../browser/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js";

import { closeProofBrowser } from "../browser/prove-extension.mjs";
import {
  createExtensionInstallProvenance,
  ensureRuntimePaths,
  inspectProcessIdentity,
  productionExtensionPath,
  resolveChromePath,
  snapshotExtensionSource,
} from "../browser/lib/runtime.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const BOOTSTRAP_TIMEOUT_MS = 15 * 60 * 1000;

export function parseBootstrapArgs(argv) {
  const values = {};
  const allowed = new Set(["role", "profile"]);
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error("Unexpected positional argument");
    const name = token.slice(2);
    if (!allowed.has(name)) throw new Error(`Unknown option: --${name}`);
    if (Object.hasOwn(values, name)) throw new Error(`Duplicate option: --${name}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
    values[name] = value;
  }
  if (!new Set(["listener", "speaker"]).has(values.role)) {
    throw new Error("--role must be listener or speaker");
  }
  if (
    !/^un004-[a-z0-9][a-z0-9._-]{2,63}$/.test(values.profile || "") ||
    values.profile.includes("..")
  ) {
    throw new Error("--profile must be a bounded un004-* project profile name");
  }
  return values;
}

export async function ensureBootstrapBrowserClosed(
  browser,
  processIdentity,
  { inspectProcess = inspectProcessIdentity, closeOwnedBrowser = closeProofBrowser } = {},
) {
  if (!browser) return true;
  if (processIdentity) {
    const observed = await inspectProcess(processIdentity.pid);
    if (observed.alive === false) return true;
    if (observed.alive === true && observed.startTicks === processIdentity.startTicks) {
      const cleanup = await closeOwnedBrowser(browser, processIdentity).catch(() => null);
      return Boolean(cleanup?.processExitVerified && cleanup?.disconnect?.resolved);
    }
    return false;
  }
  const pid = browser.process()?.pid ?? null;
  await browser.close().catch(() => {});
  return pid ? (await inspectProcess(pid)).alive === false : true;
}

export async function bootstrapProfile({ role, profile }) {
  const runtime = await ensureRuntimePaths(profile);
  const executablePath = await resolveChromePath();
  let browser = null;
  let processIdentity = null;
  let primaryError = null;
  let timer = null;
  const abortHandlers = new Map();
  try {
    browser = await puppeteer.launch({
      executablePath,
      browser: "chrome",
      headless: false,
      userDataDir: runtime.userDataDir,
      enableExtensions: role === "listener",
      pipe: false,
      defaultViewport: null,
      timeout: 20_000,
      args: [
        "--window-size=1200,850",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
      ],
    });
    const pid = browser.process()?.pid ?? null;
    const identity = await inspectProcessIdentity(pid);
    if (identity.alive !== true || !identity.startTicks) {
      throw new Error("Profile browser identity could not be verified");
    }
    processIdentity = { pid, startTicks: identity.startTicks };
    let extension = null;
    if (role === "listener") {
      const before = await snapshotExtensionSource(productionExtensionPath);
      const intervalStartedAt = new Date().toISOString();
      const extensionId = await browser.installExtension(productionExtensionPath);
      await browser.waitForTarget(
        (target) =>
          target.type() === "service_worker" &&
          target.url().startsWith(`chrome-extension://${extensionId}/`),
        { timeout: 10_000 },
      );
      const after = await snapshotExtensionSource(productionExtensionPath);
      extension = createExtensionInstallProvenance(before, after, {
        extensionId,
        intervalStartedAt,
        intervalCompletedAt: new Date().toISOString(),
      });
    }
    const page = (await browser.pages())[0] || (await browser.newPage());
    await page.goto("https://meet.google.com/", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    process.stdout.write(
      `${JSON.stringify({
        stage: "profile_window_ready",
        role,
        profile,
        browserPid: pid,
        extensionId: extension?.extensionId || null,
        instruction: "Sign in legitimately, verify Meet home, then close this dedicated window.",
      })}\n`,
    );
    const interrupted = new Promise((_resolve, reject) => {
      for (const signal of ["SIGINT", "SIGTERM"]) {
        const handler = () => reject(new Error(`Profile bootstrap interrupted by ${signal}`));
        abortHandlers.set(signal, handler);
        process.once(signal, handler);
      }
    });
    await Promise.race([
      new Promise((resolveDisconnect) => browser.once("disconnected", resolveDisconnect)),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Profile bootstrap timed out after 15 minutes")),
          BOOTSTRAP_TIMEOUT_MS,
        );
      }),
      interrupted,
    ]);
  } catch (error) {
    primaryError = error;
  } finally {
    clearTimeout(timer);
    for (const [signal, handler] of abortHandlers) process.removeListener(signal, handler);
    const cleanupVerified = await ensureBootstrapBrowserClosed(browser, processIdentity);
    if (!cleanupVerified) {
      primaryError ||= new Error("Profile browser cleanup could not be verified");
    }
  }
  if (primaryError) throw primaryError;
  process.stdout.write(
    `${JSON.stringify({ stage: "profile_window_closed", role, profile, browserExitVerified: true })}\n`,
  );
}

async function main() {
  const options = parseBootstrapArgs(process.argv.slice(2));
  await bootstrapProfile(options);
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await main();
}
