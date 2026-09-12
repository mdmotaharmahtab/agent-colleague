import { join } from "node:path";

import puppeteer from "puppeteer-core";

import {
  connectToActive,
  makeArtifactDir,
  printJson,
  profileName,
  redactUrl,
  safeArtifactName,
} from "./lib/runtime.mjs";

const label = process.argv[2] || "manual";
const { browser, state, ownership } = await connectToActive(puppeteer, profileName());
try {
  const pages = await browser.pages();
  const page =
    pages.find((candidate) => !candidate.url().startsWith("chrome-extension://")) || pages[0];
  if (!page) throw new Error("The controlled browser has no page to capture.");
  const artifactDir = await makeArtifactDir(label);
  const screenshotPath = join(artifactDir, safeArtifactName(label));
  await page.screenshot({ path: screenshotPath, fullPage: true });
  printJson({
    sessionId: state.sessionId,
    ownership,
    screenshotPath,
    url: redactUrl(page.url()),
    title: await page.title(),
    visibilityState: await page.evaluate(() => document.visibilityState),
  });
} finally {
  await browser.disconnect();
}
