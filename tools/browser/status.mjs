import puppeteer from "puppeteer-core";

import { browserSummary, connectToActive, printJson, profileName } from "./lib/runtime.mjs";

try {
  const { browser, state, ownership } = await connectToActive(puppeteer, profileName());
  const summary = await browserSummary(browser, state);
  await browser.disconnect();
  printJson({ ownership, ...summary });
} catch (error) {
  printJson({ connected: false, error: String(error) });
  process.exitCode = 1;
}
