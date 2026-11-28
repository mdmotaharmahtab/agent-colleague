// Checks that the extension loads, without starting Chrome:
//   npm run check:extension   (or: node scripts/check-extension-load.mjs [repo])
// 1. Every file the manifest, the HTML pages, the worker's importScripts call
//    and the popup's on-demand injection name exists; the popup injects the
//    same list the manifest does; every extension file is in the reload marker.
// 2. The content scripts (in manifest order, twice, to exercise the
//    double-injection guard) and the service worker (with its importScripts
//    files) load in a Node `vm` context with minimal stubs: no syntax errors,
//    duplicate top-level declarations, or load-order ReferenceErrors.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const root = resolve(process.argv[2] || join(fileURLToPath(new URL(".", import.meta.url)), ".."));
const ext = join(root, "extension");
const src = join(ext, "src");
const require = createRequire(join(root, "package.json"));
const { JSDOM } = require("jsdom");
const results = [];
const fail = (message) => {
  results.push(`FAIL ${message}`);
  process.exitCode = 1;
};
const pass = (message) => results.push(`ok   ${message}`);

// --- 1. referenced files -------------------------------------------------
const manifest = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
const referenced = new Set();
referenced.add(manifest.background.service_worker);
for (const entry of manifest.content_scripts) for (const path of entry.js) referenced.add(path);
referenced.add(manifest.action.default_popup);
for (const path of Object.values(manifest.icons)) referenced.add(path);
for (const path of Object.values(manifest.action.default_icon)) referenced.add(path);
for (const page of ["src/popup.html", "src/offscreen.html"]) {
  const html = readFileSync(join(ext, page), "utf8");
  for (const match of html.matchAll(/<script src="([^"]+)"/g)) referenced.add(`src/${match[1]}`);
  referenced.add(page);
}
const backgroundSource = readFileSync(join(src, "background.js"), "utf8");
const importCall = /importScripts\(([\s\S]*?)\);/.exec(backgroundSource);
const importList = [...importCall[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
for (const path of importList) referenced.add(`src/${path}`);
referenced.add("src/meet-audio-bridge.js"); // registered at runtime by the worker
for (const path of referenced) {
  if (existsSync(join(ext, path))) pass(`exists: extension/${path}`);
  else fail(`missing: extension/${path}`);
}

const popupSource = readFileSync(join(src, "popup.js"), "utf8");
const popupFiles = [
  .../executeScript\(\{[\s\S]*?files: \[([\s\S]*?)\]/.exec(popupSource)[1].matchAll(/"([^"]+)"/g),
].map((match) => match[1]);
const manifestContent = manifest.content_scripts[0].js;
if (JSON.stringify(popupFiles) === JSON.stringify(manifestContent)) {
  pass("popup on-demand injection list equals the manifest content_scripts list");
} else {
  fail(
    `popup injects ${JSON.stringify(popupFiles)} but manifest lists ${JSON.stringify(manifestContent)}`,
  );
}

const { SOURCE_MARKER_FILES } = await import(
  pathToFileURL(join(root, "scripts/extension-reload-marker.mjs")).href
);
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [relative(root, full).split("\\").join("/")];
  });
const unmarked = walk(ext).filter((path) => !SOURCE_MARKER_FILES.includes(path));
if (unmarked.length) fail(`not in SOURCE_MARKER_FILES: ${unmarked.join(", ")}`);
else pass(`all ${walk(ext).length} extension files are in SOURCE_MARKER_FILES`);

// --- 2. load in vm ---------------------------------------------------------
const pendingErrors = [];
process.on("unhandledRejection", (error) => pendingErrors.push(error));

function event() {
  return { addListener() {} };
}

function chromeStub() {
  return {
    runtime: {
      id: "static-check",
      sendMessage: async () => null,
      onMessage: event(),
      onStartup: event(),
      getContexts: async () => [],
      reload() {},
    },
    storage: {
      local: {
        get: (_keys, callback) => (callback ? callback({}) : Promise.resolve({})),
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {} },
    },
    alarms: { onAlarm: event(), get: async () => null, create: async () => {} },
    tabs: { onRemoved: event(), onUpdated: event(), query: async () => [], get: async () => null },
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async () => {},
      unregisterContentScripts: async () => {},
    },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
  };
}

function runFile(context, label, path) {
  try {
    vm.runInContext(readFileSync(path, "utf8"), context, { filename: label });
    return true;
  } catch (error) {
    fail(`${label}: ${error?.name}: ${error?.message}`);
    return false;
  }
}

// Content scripts: one isolated-world global per page, shared by all files.
{
  const dom = new JSDOM("<html><body></body></html>", {
    url: "https://meet.google.com/abc-defg-hij",
  });
  const context = vm.createContext({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    sessionStorage: dom.window.sessionStorage,
    MutationObserver: dom.window.MutationObserver,
    Event: dom.window.Event,
    URLSearchParams,
    console: { info() {}, log() {}, warn() {}, error() {} },
    chrome: chromeStub(),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    addEventListener() {},
    crypto: globalThis.crypto,
    btoa,
    atob,
  });
  context.self = vm.runInContext("this", context);
  let loaded = true;
  for (const round of [1, 2]) {
    for (const path of manifestContent) {
      loaded = runFile(context, `content round ${round}: ${path}`, join(ext, path)) && loaded;
    }
  }
  const namespaces = [
    "UsefulNoteMeet",
    "UsefulNoteTranscript",
    "UsefulNoteFixtures",
    "UsefulNoteMeetButtons",
    "UsefulNoteTestPanel",
    "UsefulNoteCaptionRelay",
    "UsefulNoteLobbyAdmission",
    "UsefulNoteDemoDriver",
  ].filter((name) => !context.self[name]);
  if (namespaces.length) fail(`content namespaces missing: ${namespaces.join(", ")}`);
  if (loaded && !namespaces.length && context.self.__usefulNoteContentLoaded === true) {
    pass(
      `content scripts load in manifest order (${manifestContent.length} files), twice, with the double-injection guard set`,
    );
  }
}

// Service worker: background.js plus every importScripts file, one global scope.
{
  const context = vm.createContext({
    chrome: chromeStub(),
    console: { info() {}, log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    btoa,
    atob,
  });
  context.self = vm.runInContext("this", context);
  const imported = [];
  context.importScripts = (...paths) => {
    for (const path of paths) {
      imported.push(path);
      vm.runInContext(readFileSync(join(src, path), "utf8"), context, { filename: path });
    }
  };
  const ok = runFile(context, "service worker: src/background.js", join(src, "background.js"));
  const sharedNames = [
    "SOURCE_MARKER",
    "ACTION_FIXTURE_CONTRACTS",
    "audioCheckState",
    "bridgeRuns",
  ];
  const evaluate = (expression) => {
    try {
      return vm.runInContext(expression, context);
    } catch {
      return false; // a binding left uninitialized by a failed load
    }
  };
  const reachable = sharedNames.every((name) => evaluate(`typeof ${name} !== "undefined"`));
  const hasRouter = evaluate("typeof processActionRelayEvent === 'function'");
  if (ok && reachable && hasRouter && imported.length === importList.length) {
    pass(
      `service worker loads with ${imported.length} importScripts files: ${imported.join(", ")}`,
    );
  } else if (ok) {
    fail(`service worker loaded but shared names missing (imported ${imported.length})`);
  }
}

await new Promise((resolveTimer) => setTimeout(resolveTimer, 200));
for (const error of pendingErrors) fail(`unhandled rejection at load: ${error?.message || error}`);
console.log(results.join("\n"));
console.log(process.exitCode ? "STATIC LOAD CHECK: FAILED" : "STATIC LOAD CHECK: PASSED");
