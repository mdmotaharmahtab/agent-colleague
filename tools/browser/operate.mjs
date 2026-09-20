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

// What Meet's page says about this seat (UN-285): a signed-out visitor sees a
// "Your name" box and an "Ask to join" button before the call, a "Leave call"
// control inside it, and a waiting notice while the host decides. Read-only.
async function meetStatus(page) {
  return page.evaluate(() => {
    const visible = (el) => el && !el.hidden && el.getAttribute("aria-hidden") !== "true";
    const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
    const text = (el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const aria = (el) => el.getAttribute("aria-label") || "";
    const body = (document.body?.innerText || "").replace(/\s+/g, " ");
    const nameBox = [...document.querySelectorAll("input")].find(
      (el) => visible(el) && /your name/i.test(`${el.placeholder || ""} ${aria(el)}`),
    );
    // The waiting room also shows a red hang-up control; only a page without
    // the waiting notice counts as inside the call.
    const waiting =
      /asking to join|when someone lets you in|someone will let you in soon|waiting for the host|please wait until a meeting host brings you into the call/i.test(
        body,
      );
    // While Meet redraws the waiting room, the notice can be missing for a
    // moment while the hang-up control is already there; only a control that
    // exists inside the call itself confirms admission.
    const inCallControls = buttons.some((el) =>
      /raise hand|present now|turn on captions|chat with everyone|meeting details|show everyone|^people\b/i.test(
        aria(el),
      ),
    );
    return {
      inMeeting: buttons.some((el) => /leave call/i.test(aria(el))) && !waiting && inCallControls,
      hasNameBox: Boolean(nameBox),
      canAsk: buttons.some((el) => /^(ask to join|join now)$/i.test(text(el))),
      asking: waiting,
      refused: /you can'?t join|denied your request|no one responded|meeting (has )?ended/i.test(
        body,
      ),
      left: /you (have )?left the (meeting|call)|you'?ve left/i.test(body),
      // Meet asks a device-less window to confirm before showing the guest box.
      needsDeviceConfirm: buttons.some((el) =>
        /continue without (microphone|camera)/i.test(text(el)),
      ),
      visibleButtons: buttons
        .map((el) => text(el) || aria(el))
        .filter(Boolean)
        .slice(0, 12),
    };
  });
}

function pause(ms) {
  return new Promise((done) => setTimeout(done, ms));
}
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
  } else if (operation === "join-as-guest") {
    // UN-285: type the teammate's name into Meet's guest box and ask to join.
    if (!argument) throw new Error("join-as-guest requires the teammate's name");
    const name = String(argument).slice(0, 60);
    await page.bringToFront();
    // Meet's pre-join card changes shape while it loads (device question, name
    // box, Ask to join), and re-renders often, so this is a small loop that
    // reacts to whatever is on screen each second instead of a fixed sequence.
    const clickButton = (pattern) =>
      page.evaluate((source) => {
        const re = new RegExp(source, "i");
        const button = [...document.querySelectorAll('button, [role="button"]')].find((el) =>
          re.test((el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()),
        );
        if (!button) return false;
        button.click();
        return true;
      }, pattern.source);
    const deadline = Date.now() + 60_000;
    let status = await meetStatus(page);
    let typed = false;
    let asked = false;
    let confirmedDevices = false;
    while (Date.now() < deadline && !status.inMeeting && !status.asking && !status.refused) {
      if (status.needsDeviceConfirm && !confirmedDevices) {
        // The seat has no microphone or camera of its own; tell Meet so.
        confirmedDevices = await clickButton(/continue without (microphone|camera)/);
      } else if (status.hasNameBox && !typed) {
        // Element handles go stale between renders; focus by selector and type.
        await page.focus('input[aria-label*="name" i], input[placeholder*="name" i]');
        await page.keyboard.down("Control");
        await page.keyboard.press("A");
        await page.keyboard.up("Control");
        await page.keyboard.type(name, { delay: 20 });
        typed = true;
      } else if ((typed || !status.hasNameBox) && status.canAsk && !asked) {
        // A signed-in seat has no name box: its account name is the name.
        asked = await clickButton(/^(ask to join|join now)$/);
      } else if (asked && !status.canAsk) {
        // The request went out; give Meet a moment to show the waiting notice.
        await pause(1_500);
        status = await meetStatus(page);
        break;
      }
      await pause(1_000);
      status = await meetStatus(page);
    }
    printJson({
      sessionId: state.sessionId,
      ownership,
      operation,
      name,
      typed,
      asked,
      meet: status,
    });
  } else if (operation === "controls") {
    // Diagnostic: every visible control on the page with its label, so the
    // plugin's selectors can be checked against the real Meet layout.
    const controls = await page.evaluate(() =>
      [...document.querySelectorAll('button, [role="button"], [role="tab"]')]
        .filter((el) => !el.hidden && el.getAttribute("aria-hidden") !== "true")
        .map((el) => ({
          text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60),
          aria: (el.getAttribute("aria-label") || "").slice(0, 80),
          tooltip: (el.getAttribute("data-tooltip") || "").slice(0, 60),
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
        }))
        .filter((c) => c.text || c.aria || c.tooltip)
        .slice(0, 80),
    );
    printJson({ sessionId: state.sessionId, ownership, operation, controls });
  } else if (operation === "seat-diagnostics") {
    // Diagnostic: is the plugin alive on this page? Its badge and panel, the
    // marks it leaves on the document, its service worker, and whether the
    // listener bridge activation is armed for this meeting.
    const page_ = await page.evaluate(() => {
      const dataset = {};
      for (const [key, value] of Object.entries(document.documentElement.dataset || {})) {
        if (key.toLowerCase().startsWith("usefulnote")) dataset[key] = String(value).slice(0, 64);
      }
      let armed = null;
      try {
        armed = sessionStorage.getItem("usefulnote.meetAudioBridge.v1");
      } catch {
        armed = "unavailable";
      }
      const badge = document.getElementById("usefulnote-badge");
      const status = document.getElementById("usefulnote-stt-status");
      return {
        path: location.pathname,
        search: location.search.slice(0, 200),
        badge: badge ? (badge.innerText || badge.textContent || "").trim().slice(0, 80) : null,
        panel: Boolean(document.getElementById("usefulnote-stt-panel")),
        status: status ? (status.innerText || status.textContent || "").trim().slice(0, 200) : null,
        dataset,
        armedForPath: armed && armed !== "unavailable" ? JSON.parse(armed).meetingPath : armed,
      };
    });
    const targets = browser.targets().map((target) => ({
      type: target.type(),
      url: redactUrl(target.url()).slice(0, 120),
    }));
    printJson({
      sessionId: state.sessionId,
      ownership,
      operation,
      page: page_,
      extensionTargets: targets.filter((t) => t.url.startsWith("chrome-extension://")),
      pages: targets.filter((t) => t.type === "page").length,
    });
  } else if (operation === "meet-status") {
    printJson({ sessionId: state.sessionId, ownership, operation, meet: await meetStatus(page) });
  } else if (operation === "leave") {
    const [leave] = await page.$$("xpath/.//button[contains(@aria-label,'Leave call')]");
    if (leave) await leave.click();
    await pause(1_000);
    printJson({
      sessionId: state.sessionId,
      ownership,
      operation,
      left: Boolean(leave),
      meet: await meetStatus(page),
    });
  } else {
    throw new Error(`Unknown operation: ${operation}`);
  }
} finally {
  await browser.disconnect();
}
