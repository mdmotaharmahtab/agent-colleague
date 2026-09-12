import { join } from "node:path";

import puppeteer from "puppeteer-core";

import { navigateApprovedPage } from "./lib/navigation.mjs";
import {
  connectToActive,
  makeArtifactDir,
  printJson,
  productionExtensionPath,
  profileName,
  redactUrl,
  summarizePages,
  summarizePopupUrls,
} from "./lib/runtime.mjs";

const [operation = "list", argument] = process.argv.slice(2);
const { browser, state, ownership } = await connectToActive(puppeteer, profileName());

try {
  const pages = await browser.pages();
  let page = pages.find((candidate) => !candidate.url().startsWith("chrome-extension://"));
  if (!page) page = await browser.newPage();

  if (operation === "list") {
    printJson({
      sessionId: state.sessionId,
      ownership,
      pages: await summarizePages(pages),
    });
  } else if (operation === "navigate") {
    if (!argument) throw new Error("navigate requires a URL argument");
    await navigateApprovedPage(page, argument);
    printJson({
      sessionId: state.sessionId,
      ownership,
      operation,
      url: redactUrl(page.url()),
      title: await page.title(),
    });
  } else if (operation === "trigger-action") {
    await page.bringToFront();
    const extensions = await browser.extensions();
    const extension =
      extensions.get(state.extensionId) ||
      [...extensions.values()].find(
        (candidate) =>
          candidate.path === productionExtensionPath || candidate.name === "UsefulNote",
      );
    if (!extension) throw new Error("The UsefulNote extension is not loaded.");
    const priorTargets = new Set(browser.targets());
    await extension.triggerAction(page);
    const popupTarget = await browser.waitForTarget(
      (target) =>
        !priorTargets.has(target) &&
        target.type() === "page" &&
        target.url().startsWith(`chrome-extension://${extension.id}/`) &&
        target.url().endsWith("popup.html"),
      { timeout: 10_000 },
    );
    const popup = await popupTarget.asPage();
    const artifactDir = await makeArtifactDir("trigger-action");
    const popupScreenshot = join(artifactDir, "usefulnote-popup.png");
    await popup.screenshot({ path: popupScreenshot });
    printJson({
      sessionId: state.sessionId,
      ownership,
      operation,
      extension: { id: extension.id, name: extension.name, version: extension.version },
      ...summarizePopupUrls(page, popup),
      popupTitle: await popup.title(),
      popupScreenshot,
    });
  } else {
    throw new Error(`Unknown operation: ${operation}`);
  }
} finally {
  await browser.disconnect();
}
