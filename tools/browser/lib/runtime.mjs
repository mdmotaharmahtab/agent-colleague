import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  readlinkSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

export const browserToolRoot = resolve(here, "..");
export const repoRoot = resolve(browserToolRoot, "../..");
export const localRoot = join(repoRoot, ".local");
export const browserRoot = join(localRoot, "browser");
export const artifactRoot = join(localRoot, "artifacts", "browser");
export const defaultProfileName = "usefulnote-extension";
export const productionExtensionPath = join(repoRoot, "extension");
export const controlFixturePath = join(repoRoot, "tests", "browser", "fixtures", "control.html");

export function isoTimestamp(date = new Date()) {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

export function profileName() {
  return validateProfileName(process.env.USEFULNOTE_BROWSER_PROFILE || defaultProfileName);
}

export function validateProfileName(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)) {
    throw new Error("Invalid browser profile name.");
  }
  return value;
}

function isContainedPath(boundary, candidate) {
  const child = relative(boundary, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function assertUnlinkedPathSync(boundary, candidate, { requireExisting = false } = {}) {
  const expectedBoundary = resolve(boundary);
  const expectedCandidate = resolve(candidate);
  if (!isContainedPath(expectedBoundary, expectedCandidate)) {
    throw new Error("Path leaves its approved project boundary.");
  }

  const components = relative(expectedBoundary, expectedCandidate).split(sep).filter(Boolean);
  let current = expectedBoundary;
  for (const component of [null, ...components]) {
    if (component) current = join(current, component);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT" && !requireExisting) return null;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error("Linked paths are not allowed.");
  }

  const realBoundary = realpathSync(expectedBoundary);
  const realCandidate = realpathSync(expectedCandidate);
  if (
    realBoundary !== expectedBoundary ||
    realCandidate !== expectedCandidate ||
    !isContainedPath(realBoundary, realCandidate)
  ) {
    throw new Error("Resolved path leaves its approved project boundary.");
  }
  return lstatSync(expectedCandidate);
}

const chromiumSingletonLinks = new Set(["SingletonCookie", "SingletonLock", "SingletonSocket"]);
// Current Chromium uses a visible POSIX temp directory; releases before the
// leading-dot removal used the otherwise identical hidden form. Both branding
// families end with the six base-62 characters produced from the mkdtemp template.
const chromiumSingletonSocketDirectoryPattern =
  /^\.?(?:com\.google\.Chrome|org\.chromium\.Chromium)\.[a-zA-Z0-9]{6}$/;

function rejectChromiumSingletonSocket(predicate, message) {
  const error = new Error(`${message} Failed safety predicate: ${predicate}.`);
  error.name = `ChromiumSingletonSocketSafetyError:${predicate}`;
  throw error;
}

function assertSafeChromiumSingletonLink(userDataDir, candidate) {
  if (dirname(candidate) !== userDataDir || !chromiumSingletonLinks.has(basename(candidate))) {
    throw new Error("Linked browser profile descendants are not allowed.");
  }
  const target = readlinkSync(candidate);
  if (basename(candidate) === "SingletonCookie") {
    if (!/^\d{1,20}$/.test(target)) {
      throw new Error("Chromium SingletonCookie has an unsafe link target.");
    }
    return;
  }
  if (basename(candidate) === "SingletonLock") {
    if (
      target.length > 255 ||
      target.includes("/") ||
      target.includes("\\") ||
      !/^.+-\d+$/.test(target)
    ) {
      throw new Error("Chromium SingletonLock has an unsafe link target.");
    }
    return;
  }

  const resolvedTarget = resolve(dirname(candidate), target);
  const temporaryRoot = resolve(tmpdir());
  const relativeTarget = relative(temporaryRoot, resolvedTarget).split(sep).filter(Boolean);
  if (!isAbsolute(target)) {
    rejectChromiumSingletonSocket(
      "absolute-target",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }
  if (resolve(target) !== target) {
    rejectChromiumSingletonSocket(
      "normalized-target",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }
  if (!isContainedPath(temporaryRoot, resolvedTarget)) {
    rejectChromiumSingletonSocket(
      "temporary-root-lexical-containment",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }
  if (relativeTarget.length !== 2) {
    rejectChromiumSingletonSocket(
      "temporary-root-depth",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }
  if (!chromiumSingletonSocketDirectoryPattern.test(relativeTarget[0])) {
    rejectChromiumSingletonSocket(
      "temporary-directory-name",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }
  if (relativeTarget[1] !== "SingletonSocket") {
    rejectChromiumSingletonSocket(
      "socket-leaf-name",
      "Chromium SingletonSocket has an unsafe link target.",
    );
  }

  const socketParent = dirname(resolvedTarget);
  let parentInfo;
  let socketInfo;
  let realTemporaryRoot;
  let realSocketParent;
  let realSocketTarget;
  try {
    parentInfo = lstatSync(socketParent);
    socketInfo = lstatSync(resolvedTarget);
    realTemporaryRoot = realpathSync(temporaryRoot);
    realSocketParent = realpathSync(socketParent);
    realSocketTarget = realpathSync(resolvedTarget);
  } catch {
    rejectChromiumSingletonSocket(
      "target-exists-and-resolves",
      "Chromium SingletonSocket target must not be dangling.",
    );
  }
  const realRelativeParent = relative(realTemporaryRoot, realSocketParent)
    .split(sep)
    .filter(Boolean);
  if (parentInfo.isSymbolicLink()) {
    rejectChromiumSingletonSocket(
      "socket-parent-not-linked",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (!parentInfo.isDirectory()) {
    rejectChromiumSingletonSocket(
      "socket-parent-directory",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if ((parentInfo.mode & 0o777) !== 0o700) {
    rejectChromiumSingletonSocket(
      "socket-parent-mode-0700",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (typeof process.getuid === "function" && parentInfo.uid !== process.getuid()) {
    rejectChromiumSingletonSocket(
      "socket-parent-current-owner",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (!isContainedPath(realTemporaryRoot, realSocketParent)) {
    rejectChromiumSingletonSocket(
      "temporary-root-real-containment",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (realRelativeParent.length !== 1) {
    rejectChromiumSingletonSocket(
      "temporary-root-real-depth",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (!chromiumSingletonSocketDirectoryPattern.test(realRelativeParent[0])) {
    rejectChromiumSingletonSocket(
      "real-temporary-directory-name",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (socketInfo.isSymbolicLink()) {
    rejectChromiumSingletonSocket(
      "socket-target-not-linked",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (!socketInfo.isSocket()) {
    rejectChromiumSingletonSocket(
      "socket-target-unix-socket",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }
  if (realSocketTarget !== join(realSocketParent, "SingletonSocket")) {
    rejectChromiumSingletonSocket(
      "socket-target-real-location",
      "Chromium SingletonSocket target is not a safe temporary socket.",
    );
  }

  function readCookieLink(path) {
    let info;
    try {
      info = lstatSync(path);
    } catch {
      return null;
    }
    if (!info.isSymbolicLink()) return null;
    const value = readlinkSync(path);
    return /^\d{1,20}$/.test(value) ? value : null;
  }

  const localCookie = readCookieLink(join(userDataDir, "SingletonCookie"));
  const remoteCookie = readCookieLink(join(socketParent, "SingletonCookie"));
  if (!localCookie || localCookie !== remoteCookie) {
    rejectChromiumSingletonSocket(
      "matching-decimal-cookie-links",
      "Chromium singleton cookies are missing or inconsistent.",
    );
  }
}

export function assertBrowserConsumedProfileTree(name = profileName()) {
  const { userDataDir } = paths(name);
  let rootInfo;
  try {
    rootInfo = assertUnlinkedPathSync(repoRoot, userDataDir, { requireExisting: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!rootInfo?.isDirectory()) {
    throw new Error("Browser user-data path must be a real project directory.");
  }

  function visit(directory) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const candidate = join(directory, entry.name);
      let info;
      try {
        info = lstatSync(candidate);
      } catch (error) {
        // A running browser can retire ordinary cache entries during a reuse
        // audit. A vanished entry cannot redirect a later browser access.
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (info.isSymbolicLink()) {
        try {
          assertSafeChromiumSingletonLink(userDataDir, candidate);
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          throw error;
        }
        continue;
      }
      let resolvedCandidate;
      try {
        resolvedCandidate = realpathSync(candidate);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (
        resolvedCandidate !== resolve(candidate) ||
        !isContainedPath(userDataDir, resolvedCandidate)
      ) {
        throw new Error("Browser profile descendants must resolve inside the user-data directory.");
      }
      if (info.isDirectory()) visit(candidate);
    }
  }

  visit(userDataDir);
}

async function ensureUnlinkedDirectory(boundary, candidate) {
  const expectedBoundary = resolve(boundary);
  const expectedCandidate = resolve(candidate);
  if (!isContainedPath(expectedBoundary, expectedCandidate)) {
    throw new Error("Browser-owned path leaves the project.");
  }
  const components = relative(expectedBoundary, expectedCandidate).split(sep).filter(Boolean);
  let current = expectedBoundary;
  for (const component of [null, ...components]) {
    if (component) {
      current = join(current, component);
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Browser-owned paths must be real project directories without links.");
    }
    const resolvedCurrent = await realpath(current);
    if (resolvedCurrent !== current || !isContainedPath(expectedBoundary, resolvedCurrent)) {
      throw new Error("Browser-owned paths must resolve to their exact project directories.");
    }
  }
}

export function assertBrowserOwnedPaths(name = profileName(), { requireExisting = false } = {}) {
  const value = paths(name);
  for (const candidate of [
    value.profileRoot,
    value.userDataDir,
    value.sessionsDir,
    value.stateDir,
    value.lifecycleDir,
  ]) {
    assertUnlinkedPathSync(repoRoot, candidate, { requireExisting });
  }
  for (const candidate of [value.activeState, value.launchLog]) {
    assertUnlinkedPathSync(repoRoot, candidate);
  }
  assertBrowserConsumedProfileTree(name);
  return value;
}

export function validateNavigationUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Navigation URL is invalid.");
  }
  if (url.username || url.password) {
    throw new Error("Navigation URLs cannot contain user information.");
  }
  if (
    url.protocol === "https:" &&
    url.hostname === "meet.google.com" &&
    (url.port === "" || url.port === "443")
  ) {
    return url;
  }
  if (
    (url.protocol === "http:" || url.protocol === "https:") &&
    ["127.0.0.1", "localhost"].includes(url.hostname)
  ) {
    return url;
  }
  if (url.protocol === "file:") {
    const path = resolve(fileURLToPath(url));
    if (isContainedPath(repoRoot, path)) {
      try {
        const info = assertUnlinkedPathSync(repoRoot, path, { requireExisting: true });
        if (info?.isFile()) return url;
      } catch {
        // Keep the public error below generic so a rejected target is not repeated.
      }
    }
  }
  throw new Error("Navigation is limited to Meet and project-local or loopback test pages.");
}

export function redactUrl(value) {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    if (url.protocol === "data:") return "data:<redacted>";
    if (url.protocol === "blob:") return "blob:<redacted>";
    if (url.protocol === "about:" && url.pathname === "blank") return "about:blank";
    if (url.protocol === "file:") {
      return resolve(fileURLToPath(url)) === controlFixturePath ? url.href : "file:<redacted>";
    }
    if (url.protocol === "chrome-extension:") {
      return ["/src/popup.html", "/popup.html"].includes(url.pathname)
        ? url.href
        : `${url.protocol}//${url.host}/<redacted>`;
    }
    if (["127.0.0.1", "localhost"].includes(url.hostname)) {
      return ["/", "/audio-source.html"].includes(url.pathname)
        ? url.href
        : `${url.origin}/<redacted>`;
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
      if (url.hostname === "meet.google.com" && ["", "/"].includes(url.pathname)) {
        return url.origin + "/";
      }
      return `${url.origin}/<redacted>`;
    }
    return `${url.protocol}<redacted>`;
  } catch {
    return "<unparseable-url>";
  }
}

export function paths(name = profileName()) {
  name = validateProfileName(name);
  const profileRoot = join(browserRoot, name);
  return {
    name,
    profileRoot,
    userDataDir: join(profileRoot, "user-data"),
    sessionsDir: join(profileRoot, "sessions"),
    stateDir: join(profileRoot, "state-journal"),
    lifecycleDir: join(profileRoot, "lifecycle-journal"),
    activeState: join(profileRoot, "active.json"),
    launchLog: join(profileRoot, "browser.log"),
  };
}

export function validateBrowserEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error("Browser endpoint is not a valid URL.");
  }
  const port = Number(endpoint.port);
  if (
    endpoint.protocol !== "ws:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint.pathname) ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Browser endpoint is not an exact loopback DevTools browser URL.");
  }
  return endpoint;
}

export async function ensureRuntimePaths(name = profileName()) {
  const value = paths(name);
  await ensureUnlinkedDirectory(repoRoot, browserRoot);
  await ensureUnlinkedDirectory(repoRoot, value.profileRoot);
  await Promise.all([
    ensureUnlinkedDirectory(repoRoot, value.userDataDir),
    ensureUnlinkedDirectory(repoRoot, value.sessionsDir),
    ensureUnlinkedDirectory(repoRoot, value.stateDir),
    ensureUnlinkedDirectory(repoRoot, value.lifecycleDir),
    ensureUnlinkedDirectory(repoRoot, artifactRoot),
  ]);
  assertBrowserOwnedPaths(name, { requireExisting: true });
  return value;
}

async function isExecutable(path) {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findNewestCachedChrome() {
  const candidates = [];
  const roots = [
    join(homedir(), ".cache", "puppeteer", "chrome"),
    join(homedir(), ".cache", "ms-playwright"),
  ];
  for (const root of roots) {
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const possible = root.endsWith("/chrome")
        ? join(root, entry.name, "chrome-linux64", "chrome")
        : join(root, entry.name, "chrome-linux64", "chrome");
      if (await isExecutable(possible)) {
        candidates.push({ path: possible, modified: (await stat(possible)).mtimeMs });
      }
    }
  }
  candidates.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
  return candidates[0]?.path;
}

async function findInstalledWindowsChrome() {
  const roots = [
    process.env.LOCALAPPDATA,
    process.env.ProgramFiles,
    process.env.ProgramW6432,
    process.env["ProgramFiles(x86)"],
  ];
  const seen = new Set();
  for (const root of roots) {
    if (!root) continue;
    const candidate = resolve(root, "Google", "Chrome", "Application", "chrome.exe");
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export async function resolveChromePath() {
  const requested = process.env.USEFULNOTE_CHROME_PATH || process.env.CHROME_PATH;
  if (requested) {
    const resolved = resolve(requested);
    if (!(await isExecutable(resolved))) {
      throw new Error(`Chrome is not executable: ${resolved}`);
    }
    return resolved;
  }
  if (process.platform === "win32") {
    const installed = await findInstalledWindowsChrome();
    if (!installed) {
      throw new Error(
        "No installed Chrome executable was found in the standard Windows locations. Set USEFULNOTE_CHROME_PATH to an explicit executable.",
      );
    }
    return installed;
  }
  const cached = await findNewestCachedChrome();
  if (!cached) {
    throw new Error(
      "No cached Chrome for Testing found. Set USEFULNOTE_CHROME_PATH to an explicit executable.",
    );
  }
  return cached;
}

function stableEntryMetadata(info) {
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    mode: info.mode.toString(),
    size: info.size.toString(),
    mtimeNs: info.mtimeNs.toString(),
    ctimeNs: info.ctimeNs.toString(),
  };
}

function stableEntryMetadataMatches(left, right) {
  return JSON.stringify(stableEntryMetadata(left)) === JSON.stringify(stableEntryMetadata(right));
}

const extensionIntervalFingerprintMethod =
  "SHA-256 over sorted paths, entry types, device/inode, mode, size, mtimeNs, and ctimeNs";

export async function snapshotExtensionSource(root = productionExtensionPath) {
  const sourcePath = resolve(root);
  const records = [];
  const intervalMetadataRecords = [];

  async function visit(candidate, logicalPath) {
    const before = await lstat(candidate, { bigint: true });
    if (before.isSymbolicLink()) {
      throw new Error("Extension source contains a linked path.");
    }
    if (before.isDirectory()) {
      records.push({ path: logicalPath, type: "directory" });
      const entries = await readdir(candidate, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        await visit(join(candidate, entry.name), join(logicalPath, entry.name));
      }
    } else if (before.isFile()) {
      const bytes = await readFile(candidate);
      records.push({
        path: logicalPath,
        type: "file",
        size: bytes.length,
        contentSha256: createHash("sha256").update(bytes).digest("hex"),
      });
    } else {
      throw new Error("Extension source contains an unsupported filesystem entry.");
    }
    const after = await lstat(candidate, { bigint: true });
    if (
      after.isSymbolicLink() ||
      before.isDirectory() !== after.isDirectory() ||
      before.isFile() !== after.isFile() ||
      !stableEntryMetadataMatches(before, after)
    ) {
      throw new Error("Extension source changed while it was being snapshotted.");
    }
    intervalMetadataRecords.push({
      path: logicalPath,
      type: after.isDirectory() ? "directory" : "file",
      ...stableEntryMetadata(after),
    });
  }

  await visit(sourcePath, ".");
  return {
    schemaVersion: 1,
    kind: "chromium-extension-source-tree",
    sourcePath,
    sha256: createHash("sha256").update(JSON.stringify(records)).digest("hex"),
    intervalFingerprintSha256: createHash("sha256")
      .update(JSON.stringify(intervalMetadataRecords))
      .digest("hex"),
    intervalFingerprintMethod: extensionIntervalFingerprintMethod,
    fileCount: records.filter((record) => record.type === "file").length,
    directoryCount: records.filter((record) => record.type === "directory").length,
    method: "SHA-256 over sorted logical paths, file sizes, and file-content SHA-256 values",
  };
}

export function createExtensionInstallProvenance(
  before,
  after,
  { extensionId, intervalStartedAt, intervalCompletedAt } = {},
) {
  if (
    before?.schemaVersion !== 1 ||
    after?.schemaVersion !== 1 ||
    before.kind !== "chromium-extension-source-tree" ||
    after.kind !== "chromium-extension-source-tree" ||
    !/^[a-f0-9]{64}$/.test(before.sha256 || "") ||
    !/^[a-f0-9]{64}$/.test(before.intervalFingerprintSha256 || "") ||
    before.intervalFingerprintMethod !== extensionIntervalFingerprintMethod ||
    after.intervalFingerprintMethod !== extensionIntervalFingerprintMethod ||
    before.sourcePath !== after.sourcePath ||
    before.sha256 !== after.sha256 ||
    before.intervalFingerprintSha256 !== after.intervalFingerprintSha256 ||
    before.fileCount !== after.fileCount ||
    before.directoryCount !== after.directoryCount
  ) {
    throw new Error("Extension source changed during the installation interval.");
  }
  validateRecordId(extensionId, "installed extension ID");
  if (
    typeof intervalStartedAt !== "string" ||
    typeof intervalCompletedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(intervalStartedAt) ||
    !/^\d{4}-\d{2}-\d{2}T/.test(intervalCompletedAt)
  ) {
    throw new Error("Extension installation interval timestamps are invalid.");
  }
  return {
    schemaVersion: 1,
    method: "stable source snapshot before install through service-worker readiness",
    extensionId,
    sourcePath: before.sourcePath,
    sourceSha256: before.sha256,
    intervalFingerprintSha256: before.intervalFingerprintSha256,
    intervalFingerprintMethod: extensionIntervalFingerprintMethod,
    fileCount: before.fileCount,
    directoryCount: before.directoryCount,
    intervalStartedAt,
    intervalCompletedAt,
  };
}

export function assertExtensionInstallProvenance(state, currentSource) {
  const provenance = state?.extensionInstallProvenance;
  if (
    provenance?.schemaVersion !== 1 ||
    provenance.method !==
      "stable source snapshot before install through service-worker readiness" ||
    provenance.extensionId !== state?.extensionId ||
    !/^[a-f0-9]{64}$/.test(provenance.sourceSha256 || "") ||
    !/^[a-f0-9]{64}$/.test(provenance.intervalFingerprintSha256 || "") ||
    provenance.intervalFingerprintMethod !== extensionIntervalFingerprintMethod ||
    !/^\d{4}-\d{2}-\d{2}T/.test(provenance.intervalStartedAt || "") ||
    !/^\d{4}-\d{2}-\d{2}T/.test(provenance.intervalCompletedAt || "") ||
    resolve(provenance.sourcePath || "") !== resolve(state?.extensionPath || "") ||
    currentSource?.schemaVersion !== 1 ||
    currentSource.kind !== "chromium-extension-source-tree" ||
    resolve(currentSource.sourcePath || "") !== resolve(state?.extensionPath || "") ||
    provenance.sourceSha256 !== currentSource.sha256 ||
    provenance.intervalFingerprintSha256 !== currentSource.intervalFingerprintSha256 ||
    provenance.fileCount !== currentSource.fileCount ||
    provenance.directoryCount !== currentSource.directoryCount
  ) {
    throw new Error(
      "The running extension is not proven to match the current extension source; start a fresh dedicated browser.",
    );
  }
  return {
    verified: true,
    method: provenance.method,
    sourceSha256: provenance.sourceSha256,
    intervalFingerprintSha256: provenance.intervalFingerprintSha256,
    intervalFingerprintMethod: provenance.intervalFingerprintMethod,
    intervalStartedAt: provenance.intervalStartedAt,
    intervalCompletedAt: provenance.intervalCompletedAt,
  };
}

export function validateRecordId(value, label = "record identifier") {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

async function writeNewJson(path, value, options = {}) {
  const publisherIdentity =
    options.publisherIdentity ?? (await inspectProcessIdentity(process.pid));
  if (
    publisherIdentity?.alive !== true ||
    publisherIdentity.pid !== process.pid ||
    !/^\d+$/.test(publisherIdentity.startTicks || "")
  ) {
    throw new Error("State publisher process identity could not be recorded.");
  }
  const pendingPath = `${path}.pending-${publisherIdentity.pid}-${publisherIdentity.startTicks}-${randomUUID()}`;
  await writeFile(pendingPath, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await options.beforePublish?.({ path, pendingPath, publisherIdentity });
  await rename(pendingPath, path);
  return path;
}

class LiveStatePublicationError extends Error {
  constructor(pendingPath, publisherIdentity) {
    super("A matching live process is publishing browser state.");
    this.name = "LiveStatePublicationError";
    this.pendingPath = pendingPath;
    this.publisherIdentity = publisherIdentity;
  }
}

const pendingStateRecordPattern = /^\d{12}-[a-zA-Z0-9-]+\.json\.pending-(\d+)-(\d+)-[a-zA-Z0-9-]+$/;
const pendingPublicationVanished = Symbol("pendingPublicationVanished");

async function classifyPendingStatePublication(
  runtime,
  pendingEntries,
  { inspectProcess = inspectProcessIdentity, now = () => Date.now(), pendingMaxAgeMs = 5_000 } = {},
) {
  if (pendingEntries.length !== 1) return null;
  const entry = pendingEntries[0];
  const match = pendingStateRecordPattern.exec(entry.name);
  if (!match) return null;
  const pendingPath = join(runtime.stateDir, entry.name);
  let info;
  try {
    info = await lstat(pendingPath);
  } catch (error) {
    return error?.code === "ENOENT" ? pendingPublicationVanished : null;
  }
  const ageMs = now() - info.mtimeMs;
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    !Number.isFinite(ageMs) ||
    ageMs < -1_000 ||
    ageMs > pendingMaxAgeMs
  ) {
    return null;
  }
  const recorded = { pid: Number(match[1]), startTicks: match[2] };
  const observed = await inspectProcess(recorded.pid);
  return isSameLiveProcess(recorded, observed)
    ? new LiveStatePublicationError(pendingPath, recorded)
    : null;
}

async function readJournal(runtime, options = {}) {
  let entries = [];
  try {
    entries = await readdir(runtime.stateDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const pendingEntries = entries.filter(
    (entry) => entry.isFile() && entry.name.includes(".pending-"),
  );
  if (pendingEntries.length) {
    const livePublication = await classifyPendingStatePublication(runtime, pendingEntries, options);
    if (livePublication === pendingPublicationVanished) {
      if (options.allowPendingRescan !== false) {
        return readJournal(runtime, { ...options, allowPendingRescan: false });
      }
      throw new Error("Browser state is ambiguous because an interrupted state record remains.");
    }
    if (livePublication) throw livePublication;
    throw new Error("Browser state is ambiguous because an interrupted state record remains.");
  }
  if (entries.some((entry) => entry.isSymbolicLink())) {
    throw new Error("Browser state is ambiguous because the journal contains a linked entry.");
  }
  const unexpected = entries.find(
    (entry) => !entry.isFile() || !/^\d{12}-[a-zA-Z0-9-]+\.json$/.test(entry.name),
  );
  if (unexpected) {
    throw new Error("Browser state is ambiguous because the journal contains an unknown record.");
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{12}-[a-zA-Z0-9-]+\.json$/.test(entry.name)) continue;
    const path = join(runtime.stateDir, entry.name);
    let envelope;
    try {
      envelope = JSON.parse(await readFile(path, "utf8"));
      validateRecordId(envelope?.state?.sessionId, "browser session ID");
      validateRecordId(envelope?.state?.status, "browser status");
      if (envelope?.state?.lifecycleFence !== undefined) {
        validateRecordId(envelope.state.lifecycleFence, "lifecycle fence");
      }
      if (!Number.isSafeInteger(envelope.sequence) || envelope.sequence < 1) throw new Error();
      if (
        envelope.schemaVersion !== 1 ||
        !/^\d{4}-\d{2}-\d{2}T/.test(envelope.recordedAt || "") ||
        validateRecordId(envelope.recordId, "state record ID") !==
          entry.name.slice(13, -".json".length) ||
        envelope.sequence !== Number(entry.name.slice(0, 12))
      ) {
        throw new Error();
      }
    } catch {
      throw new Error("Browser state is ambiguous because an immutable record is invalid.");
    }
    records.push({ ...envelope, path });
  }
  records.sort((a, b) => a.sequence - b.sequence || a.path.localeCompare(b.path));
  for (let index = 1; index < records.length; index += 1) {
    if (records[index].sequence !== records[index - 1].sequence + 1) {
      throw new Error("Browser state is ambiguous because journal sequences conflict.");
    }
  }
  if (records.length && records[0].sequence !== 1) {
    throw new Error(
      "Browser state is ambiguous because the journal does not start at sequence one.",
    );
  }
  return records;
}

export async function readState(name = profileName(), options = {}) {
  const {
    pendingPublisherRetryMs = 0,
    pendingPollIntervalMs = 25,
    wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
  } = options;
  if (!Number.isFinite(pendingPublisherRetryMs) || pendingPublisherRetryMs < 0) {
    throw new Error("Pending publisher retry duration is invalid.");
  }
  const deadline = Date.now() + pendingPublisherRetryMs;
  while (true) {
    assertBrowserOwnedPaths(name);
    const runtime = paths(name);
    let records;
    try {
      records = await readJournal(runtime, options);
    } catch (error) {
      if (!(error instanceof LiveStatePublicationError)) throw error;
      const remainingMs = deadline - Date.now();
      if (pendingPublisherRetryMs === 0 || remainingMs <= 0) {
        throw new Error(
          "Browser state is ambiguous because a live state publication did not complete within the bounded retry.",
        );
      }
      await wait(Math.max(1, Math.min(pendingPollIntervalMs, remainingMs)));
      continue;
    }
    if (records.length) return records.at(-1).state;
    try {
      return JSON.parse(await readFile(runtime.activeState, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new Error(
        "Browser state is ambiguous because the legacy pointer is invalid and no immutable journal exists.",
      );
    }
  }
}

export async function appendStateRecord(state, name = profileName(), guards = {}, options = {}) {
  validateRecordId(state?.sessionId, "browser session ID");
  validateRecordId(state?.status, "browser status");
  if (state.lifecycleFence !== undefined && state.lifecycleFence !== null) {
    validateRecordId(state.lifecycleFence, "lifecycle fence");
  }
  if (guards.expectedSessionId !== undefined && guards.expectedSessionId !== null) {
    validateRecordId(guards.expectedSessionId, "expected browser session ID");
  }
  if (guards.expectedLifecycleFence !== undefined && guards.expectedLifecycleFence !== null) {
    validateRecordId(guards.expectedLifecycleFence, "expected lifecycle fence");
  }
  const runtime = await ensureRuntimePaths(name);
  const records = await readJournal(runtime);
  const current = records.length ? records.at(-1).state : await readState(name);
  if (
    Object.hasOwn(guards, "expectedSessionId") &&
    (current?.sessionId ?? null) !== guards.expectedSessionId
  ) {
    throw new Error("Browser state session fence changed; refusing stale state write.");
  }
  if (
    Object.hasOwn(guards, "expectedLifecycleFence") &&
    (current?.lifecycleFence ?? null) !== (guards.expectedLifecycleFence ?? null)
  ) {
    throw new Error("Browser lifecycle fence changed; refusing stale state write.");
  }
  const sequence = (records.at(-1)?.sequence ?? 0) + 1;
  const recordId = randomUUID();
  const envelope = {
    schemaVersion: 1,
    sequence,
    recordId,
    recordedAt: new Date().toISOString(),
    state,
  };
  const path = join(runtime.stateDir, `${String(sequence).padStart(12, "0")}-${recordId}.json`);
  return writeNewJson(path, envelope, options);
}

export function validateDedicatedState(
  state,
  name = profileName(),
  { allowedStatuses = ["running"] } = {},
) {
  const expected = assertBrowserOwnedPaths(name);
  const requiredStrings = [
    "browserWSEndpoint",
    "chromePath",
    "extensionId",
    "extensionPath",
    "profileName",
    "repoRoot",
    "sessionId",
    "userDataDir",
  ];
  for (const field of requiredStrings) {
    if (typeof state?.[field] !== "string" || !state[field]) {
      throw new Error(`Browser state is missing ${field}.`);
    }
  }
  validateRecordId(state.sessionId, "browser session ID");
  if (!Number.isSafeInteger(state.browserPid) || state.browserPid <= 1) {
    throw new Error("Browser state is missing a valid browser PID.");
  }
  if (!allowedStatuses.includes(state.status)) {
    throw new Error(`Browser state is not ${allowedStatuses.join(" or ")}.`);
  }
  if (state.profileName !== name) throw new Error("Browser state profile name does not match.");
  if (resolve(state.repoRoot) !== repoRoot)
    throw new Error("Browser state repository does not match.");
  if (resolve(state.userDataDir) !== expected.userDataDir) {
    throw new Error("Browser state does not identify the dedicated project profile.");
  }
  if (resolve(state.extensionPath) !== productionExtensionPath) {
    throw new Error("Browser state does not identify the project extension.");
  }
  if (state.controlHost !== "127.0.0.1") {
    throw new Error("Browser state control host is not loopback-only.");
  }
  validateBrowserEndpoint(state.browserWSEndpoint);
  return expected;
}

export async function assertBrowserOwnership(browser, state, name = profileName(), options = {}) {
  const expected = validateDedicatedState(state, name, options);
  assertBrowserOwnedPaths(name, { requireExisting: true });
  const browserTarget = browser.target();
  if (!browserTarget) throw new Error("Controlled browser has no browser target.");
  const session = await browserTarget.createCDPSession();
  let argumentsList;
  let processInfo;
  try {
    ({ arguments: argumentsList } = await session.send("Browser.getBrowserCommandLine"));
    ({ processInfo } = await session.send("SystemInfo.getProcessInfo"));
  } finally {
    await session.detach().catch(() => {});
  }
  if (!Array.isArray(argumentsList) || !argumentsList.includes("--enable-automation")) {
    throw new Error("Browser command line does not identify an automation-owned browser.");
  }
  const profileArgument = argumentsList.find((argument) => argument.startsWith("--user-data-dir="));
  const commandLineProfile = profileArgument?.slice("--user-data-dir=".length);
  if (!commandLineProfile || resolve(commandLineProfile) !== expected.userDataDir) {
    throw new Error("Connected browser does not use the recorded dedicated project profile.");
  }
  if (resolve(argumentsList[0] || "") !== resolve(state.chromePath)) {
    throw new Error("Connected browser executable does not match the recorded Chrome binary.");
  }
  const liveBrowserProcess = processInfo?.find((process) => process.type === "browser");
  if (liveBrowserProcess?.id !== state.browserPid) {
    throw new Error("Connected browser PID does not match the recorded browser process.");
  }

  const extension = (await browser.extensions()).get(state.extensionId);
  if (!extension || resolve(extension.path || "") !== productionExtensionPath) {
    throw new Error("Connected browser does not contain the recorded project extension.");
  }
  return {
    verified: true,
    profile: expected.userDataDir,
    extensionId: extension.id,
    extensionPath: extension.path,
    browserPid: liveBrowserProcess.id,
  };
}

export async function writeState(state, name = profileName(), guards = {}) {
  return appendStateRecord(state, name, guards);
}

export async function updateActiveState(state, name = profileName(), guards = {}) {
  return appendStateRecord(state, name, guards);
}

export async function appendSessionSnapshot(state, suffix, name = profileName()) {
  validateRecordId(state?.sessionId, "browser session ID");
  validateRecordId(suffix, "snapshot suffix");
  const runtime = await ensureRuntimePaths(name);
  const path = join(
    runtime.sessionsDir,
    `${state.sessionId}-${suffix}-${isoTimestamp()}-${randomUUID()}.json`,
  );
  return writeNewJson(path, state);
}

export async function makeArtifactDir(label) {
  const safe = String(label || "run").replaceAll(/[^a-zA-Z0-9_-]/g, "-");
  assertUnlinkedPathSync(repoRoot, artifactRoot, { requireExisting: true });
  const path = join(artifactRoot, `${isoTimestamp()}-${safe}`);
  await mkdir(path, { recursive: false });
  return path;
}

export function fileUrl(path) {
  const info = assertUnlinkedPathSync(repoRoot, resolve(path), { requireExisting: true });
  if (!info?.isFile()) throw new Error("Browser fixture target is not a regular project file.");
  return pathToFileURL(path).href;
}

export function safeArtifactName(value, fallback = "screenshot") {
  const clean = basename(String(value || fallback)).replaceAll(/[^a-zA-Z0-9_.-]/g, "-");
  return clean.toLowerCase().endsWith(".png") ? clean : `${clean}.png`;
}

// Windows process start ticks come from a short-lived PowerShell child. Starting
// powershell.exe on Windows costs well over a second even when idle, and
// several seconds while Chrome is cold-launching, so a tight single-shot timeout
// turned an available fact into `process_identity_unavailable` and failed the
// launch, stop, and state-publication paths closed. Keep the same verification and
// the same fail-closed outcome, but give the probe a realistic budget, retry a
// transient failure, and never re-probe this process's own immutable identity.
const defaultProcessIdentityTimeoutMs = 15_000;
const defaultProcessIdentityAttempts = 3;

function boundedEnvInteger(variable, fallback, minimum, maximum) {
  const raw = process.env[variable];
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw.trim())) return fallback;
  return Math.min(Math.max(Number(raw.trim()), minimum), maximum);
}

export function processIdentityTimeoutMs() {
  return boundedEnvInteger(
    "USEFULNOTE_PROCESS_IDENTITY_TIMEOUT_MS",
    defaultProcessIdentityTimeoutMs,
    1_000,
    120_000,
  );
}

// The host must cold-start Chrome, verify identities, install the production
// extension, and wait for its service worker before it publishes `running`. Thirty
// seconds was below the observed cost of that sequence on the test machine.
export function browserReadinessTimeoutMs() {
  return boundedEnvInteger("USEFULNOTE_BROWSER_READY_TIMEOUT_MS", 90_000, 5_000, 600_000);
}

export function processIdentityAttempts() {
  return boundedEnvInteger(
    "USEFULNOTE_PROCESS_IDENTITY_ATTEMPTS",
    defaultProcessIdentityAttempts,
    1,
    10,
  );
}

function windowsPowerShellPath() {
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (typeof systemRoot !== "string" || !systemRoot.trim()) return "powershell.exe";
  // Resolving the absolute interpreter keeps the probe identical whether the
  // command was started from PowerShell, Git Bash, or npm, whose PATH values differ.
  const absolute = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(absolute) ? absolute : "powershell.exe";
}

export function classifyProcessIdentityFailure(error) {
  if (error?.killed === true || error?.code === "ETIMEDOUT") return "process_identity_timeout";
  if (error?.code === "ENOENT") return "process_identity_tool_missing";
  return "process_identity_unavailable";
}

let selfProcessIdentity = null;

export function resetSelfProcessIdentityCache() {
  selfProcessIdentity = null;
}

function rememberSelfProcessIdentity(identity) {
  // A live process cannot change its own start time, and its PID cannot be reused
  // while it is still running, so caching only this process's own observation adds
  // no ambiguity while removing the most frequent probe.
  if (identity.pid === process.pid && identity.alive === true) selfProcessIdentity = identity;
  return identity;
}

export async function inspectProcessIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { pid, alive: null, reason: "invalid_pid" };
  }
  if (pid === process.pid && selfProcessIdentity) return { ...selfProcessIdentity };
  if (process.platform === "win32") {
    // Output is "<process name>|<start ticks>", or "<process name>|start_time_unavailable"
    // when Windows hides the start time (protected system processes such as
    // security agents). A recorded PID can be reused by such a process after
    // our own process exits; the name tells the two apart.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$target = Get-Process -Id ([int]$env:USEFULNOTE_INSPECT_PID) -ErrorAction SilentlyContinue",
      "if ($null -eq $target) { [Console]::Out.Write('process_absent'); exit 0 }",
      "$name = [string]$target.ProcessName",
      "$start = $null",
      "try { $start = $target.StartTime } catch { $start = $null }",
      "if ($null -eq $start) { [Console]::Out.Write($name + '|start_time_unavailable'); exit 0 }",
      "[Console]::Out.Write($name + '|' + $start.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))",
    ].join("; ");
    const command = windowsPowerShellPath();
    const attempts = processIdentityAttempts();
    let reason = "process_identity_unavailable";
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
      }
      try {
        const { stdout } = await execFileAsync(
          command,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
          {
            encoding: "utf8",
            env: { ...process.env, USEFULNOTE_INSPECT_PID: String(pid) },
            maxBuffer: 4_096,
            shell: false,
            timeout: processIdentityTimeoutMs(),
            windowsHide: true,
          },
        );
        const value = stdout.trim();
        if (value === "process_absent") return { pid, alive: false, reason: "process_absent" };
        const separator = value.lastIndexOf("|");
        const processName = separator >= 0 ? value.slice(0, separator) : "";
        const ticks = separator >= 0 ? value.slice(separator + 1) : value;
        if (ticks === "start_time_unavailable") {
          // Only our own kinds of process (the Node host, Chrome) can be the
          // recorded one; anything else holding the PID is a later program.
          if (/^(node|chrome|msedge)$/i.test(processName)) {
            return { pid, alive: null, reason: "start_time_unavailable", processName };
          }
          return { pid, alive: false, reason: "pid_reused_by_other_program", processName };
        }
        if (!/^\d+$/.test(ticks)) {
          return { pid, alive: null, reason: "unparseable_process_identity" };
        }
        return rememberSelfProcessIdentity({ pid, alive: true, startTicks: ticks });
      } catch (error) {
        reason = classifyProcessIdentityFailure(error);
        if (reason === "process_identity_tool_missing") break;
      }
    }
    return { pid, alive: null, reason };
  }
  try {
    const value = await readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = value.lastIndexOf(")");
    const fields = value
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    const processState = fields[0];
    const startTicks = fields[19];
    if (closeParen < 0 || !processState || !/^\d+$/.test(startTicks || "")) {
      return { pid, alive: null, reason: "unparseable_process_identity" };
    }
    return rememberSelfProcessIdentity({
      pid,
      alive: processState !== "Z",
      processState,
      startTicks,
    });
  } catch (error) {
    if (error?.code === "ENOENT") return { pid, alive: false, reason: "process_absent" };
    return { pid, alive: null, reason: "process_identity_unavailable" };
  }
}

export function isSameLiveProcess(recorded, observed) {
  return Boolean(
    observed?.alive === true &&
    typeof recorded?.startTicks === "string" &&
    recorded.startTicks === observed.startTicks,
  );
}

export async function disconnectBrowserWithTimeout(browser, timeoutMs = 1_000) {
  if (!browser || typeof browser.disconnect !== "function") {
    return { resolved: false, errorKind: "DisconnectUnavailable" };
  }
  let timer;
  const disconnect = Promise.resolve()
    .then(() => browser.disconnect())
    .then(
      () => ({ resolved: true }),
      (error) => ({
        resolved: false,
        errorKind: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  try {
    return await Promise.race([
      disconnect,
      new Promise((resolveDisconnect) => {
        timer = setTimeout(
          () => resolveDisconnect({ resolved: false, errorKind: "DisconnectTimeout" }),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function connectToActive(puppeteer, name = profileName(), options = {}) {
  const state = await readState(name);
  if (!state) {
    throw new Error(`No browser state for profile ${name}. Run browser:start first.`);
  }
  validateDedicatedState(state, name, options);
  assertBrowserOwnedPaths(name, { requireExisting: true });
  let browser;
  try {
    browser = await puppeteer.connect({
      browserWSEndpoint: state.browserWSEndpoint,
      // A reconnect should preserve the viewport of the visible window. Avoid
      // applying Puppeteer's emulation state to transient extension popups.
      defaultViewport: null,
    });
  } catch {
    throw new Error("Could not connect to the recorded loopback browser endpoint.");
  }
  try {
    const ownership = await assertBrowserOwnership(browser, state, name, options);
    return { browser, state, ownership };
  } catch (error) {
    await disconnectBrowserWithTimeout(browser);
    throw error;
  }
}

const browserEndpointPattern = /ws:\/\/127\.0\.0\.1:(\d{1,5})\/devtools\/browser\/[a-zA-Z0-9-]+/g;

export function sanitizePublicText(value) {
  return String(value).replace(
    browserEndpointPattern,
    "ws://127.0.0.1:$1/devtools/browser/<redacted>",
  );
}

export function sanitizePublicValue(value) {
  if (typeof value === "string") return sanitizePublicText(value);
  if (Array.isArray(value)) return value.map((entry) => sanitizePublicValue(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizePublicValue(entry)]),
    );
  }
  return value;
}

export function publicBrowserState(state) {
  return sanitizePublicValue(state);
}

export async function browserSummary(browser, state) {
  const pages = await browser.pages();
  const extensions = await browser.extensions();
  return {
    state: publicBrowserState(state),
    connected: browser.connected,
    browserVersion: await browser.version(),
    pages: await summarizePages(pages),
    extensions: [...extensions.values()].map((extension) => ({
      id: extension.id,
      name: extension.name,
      version: extension.version,
      path: extension.path,
      enabled: extension.enabled,
    })),
  };
}

export async function summarizePages(pages) {
  return Promise.all(
    pages.map(async (page, index) => ({
      index,
      url: redactUrl(page.url()),
      title: await page.title().catch(() => ""),
    })),
  );
}

export function summarizePopupUrls(targetPage, popup) {
  return {
    targetUrl: redactUrl(targetPage.url()),
    popupUrl: redactUrl(popup.url()),
  };
}

export function printJson(value) {
  process.stdout.write(`${JSON.stringify(sanitizePublicValue(value), null, 2)}\n`);
}
