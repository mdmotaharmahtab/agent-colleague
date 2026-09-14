/* global process */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FORBIDDEN_SEGMENTS = new Set([".git", ".local", "node_modules", "outputs", "secrets"]);
// Extra directories the plain walk skips when neither ripgrep nor Git can scope
// the search by .gitignore (bundled runtimes and local environments).
const WALK_SKIP_SEGMENTS = new Set([".tools", ".venv", ".conda", "dist", "coverage", ".cache"]);
// Bounds for the pure-Node fallback so a missing ripgrep never turns into an
// unbounded filesystem walk inside a live meeting.
const FALLBACK_LIMITS = Object.freeze({
  maxFiles: 6000,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 96 * 1024 * 1024,
  timeoutMs: 5000,
});
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".wav",
  ".mp3",
  ".pcm16le",
  ".xlsx",
  ".zip",
  ".gz",
  ".exe",
  ".dll",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
]);

export const PROJECT_SEARCH_DESCRIPTOR = Object.freeze({
  id: "project.search",
  description: "Find matching lines in approved project files without changing them.",
  inputSchema: Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: Object.freeze({
      query: Object.freeze({ type: "string", minLength: 1, maxLength: 120 }),
      maxResults: Object.freeze({ type: "integer", minimum: 1, maximum: 20 }),
    }),
    required: Object.freeze(["query"]),
  }),
  scope: Object.freeze({ kind: "approved_project" }),
  access: "read",
  sideEffect: "none",
  authentication: Object.freeze({ state: "not_required" }),
  confirmation: "never",
  verification: Object.freeze({ kind: "bounded_path_line_digest" }),
});

function portable(value) {
  return value.split(sep).join("/");
}

function safeRelativePath(root, candidate) {
  const absolute = resolve(root, candidate);
  const child = relative(root, absolute);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return null;
  const normalized = portable(child);
  const segments = normalized.toLowerCase().split("/");
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) return null;
  return normalized;
}

export function parseRipgrepMatches(stdout, { projectRoot, maximum }) {
  const matches = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line || matches.length >= maximum) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== "match") continue;
    const path = safeRelativePath(projectRoot, event.data?.path?.text || "");
    const lineNumber = event.data?.line_number;
    if (!path || !Number.isSafeInteger(lineNumber) || lineNumber < 1) continue;
    matches.push({ path, lineNumber });
  }
  return matches;
}

export function resolveRipgrepExecutable(env = process.env) {
  const explicit = env.USEFULNOTE_RG_PATH;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  return "rg";
}

function isBinaryPath(path) {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && BINARY_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * Pure-Node fallback with ripgrep's default semantics for this capability:
 * case-sensitive fixed-string matching over UTF-8 text files, excluding the
 * same forbidden directories, returning rg-style JSON match lines.
 */
async function listGitScopedFiles(root, signal) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 4000,
        windowsHide: true,
        signal,
      },
    );
    return stdout.split("\u0000").filter(Boolean);
  } catch {
    return null;
  }
}

export async function runNodeSearch({ projectRoot, query, signal, limits = FALLBACK_LIMITS }) {
  const root = resolve(projectRoot);
  const deadline = Date.now() + limits.timeoutMs;
  const lines = [];
  let files = 0;
  let totalBytes = 0;
  async function scanFile(absolute, relativePath) {
    if (isBinaryPath(relativePath)) return;
    let info;
    try {
      info = await stat(absolute);
    } catch {
      return;
    }
    if (!info.isFile() || info.size > limits.maxFileBytes) return;
    files += 1;
    totalBytes += info.size;
    let text;
    try {
      text = await readFile(absolute, "utf8");
    } catch {
      return;
    }
    if (text.includes("\u0000") || !text.includes(query)) return;
    const fileLines = text.split(/\r?\n/);
    for (let index = 0; index < fileLines.length; index += 1) {
      if (fileLines[index].includes(query)) {
        lines.push(
          JSON.stringify({
            type: "match",
            data: { path: { text: relativePath }, line_number: index + 1 },
          }),
        );
      }
    }
  }
  // Preferred scope: the Git index plus untracked-but-not-ignored files, which
  // is exactly what ripgrep searches by default.
  const gitScoped = await listGitScopedFiles(root, signal);
  if (gitScoped) {
    for (const candidate of gitScoped) {
      if (signal?.aborted) throw new Error("search_aborted");
      if (Date.now() > deadline) break;
      if (files >= limits.maxFiles || totalBytes >= limits.maxTotalBytes) break;
      const relativePath = safeRelativePath(root, candidate);
      if (!relativePath) continue;
      await scanFile(resolve(root, candidate), relativePath);
    }
    return lines.join("\n");
  }
  async function walk(directory) {
    if (signal?.aborted) throw new Error("search_aborted");
    if (Date.now() > deadline) throw new Error("search_timeout");
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (files >= limits.maxFiles || totalBytes >= limits.maxTotalBytes) return;
      const absolute = join(directory, entry.name);
      const relativePath = safeRelativePath(root, absolute);
      if (!relativePath) continue;
      if (entry.isDirectory()) {
        if (WALK_SKIP_SEGMENTS.has(entry.name.toLowerCase())) continue;
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      await scanFile(absolute, relativePath);
    }
  }
  await walk(root);
  return lines.join("\n");
}

async function runRipgrep({ projectRoot, query, signal }) {
  const args = [
    "--json",
    "--fixed-strings",
    "--color",
    "never",
    "--glob",
    "!.git/**",
    "--glob",
    "!.local/**",
    "--glob",
    "!node_modules/**",
    "--glob",
    "!outputs/**",
    "--glob",
    "!secrets/**",
    "--",
    query,
    ".",
  ];
  try {
    const { stdout } = await execFileAsync(resolveRipgrepExecutable(), args, {
      cwd: projectRoot,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      timeout: 5000,
      windowsHide: true,
      signal,
    });
    return stdout;
  } catch (error) {
    if (error?.code === 1) return error.stdout || "";
    // ripgrep is not installed on every device that runs the prototype. Fall
    // back to the bounded Node search instead of failing the meeting request.
    if (error?.code === "ENOENT") return runNodeSearch({ projectRoot, query, signal });
    throw error;
  }
}

function verificationFor(value, maximum, projectRoot) {
  if (
    !value ||
    !Array.isArray(value.matches) ||
    value.matches.length > maximum ||
    value.matches.some(
      (match) =>
        !match ||
        safeRelativePath(projectRoot, match.path) !== match.path ||
        !Number.isSafeInteger(match.lineNumber) ||
        match.lineNumber < 1,
    )
  ) {
    return { ok: false };
  }
  const digest = createHash("sha256").update(JSON.stringify(value.matches)).digest("hex");
  return { ok: true, resultCount: value.matches.length, digest: `sha256:${digest}` };
}

export function registerProjectSearch(registry, { projectRoot, search = runRipgrep } = {}) {
  const root = resolve(projectRoot || ".");
  return registry.register(
    PROJECT_SEARCH_DESCRIPTOR,
    async ({ arguments: args, signal }) => {
      const maximum = args.maxResults ?? 10;
      const stdout = await search({ projectRoot: root, query: args.query, signal });
      return {
        query: args.query,
        matches: parseRipgrepMatches(stdout, { projectRoot: root, maximum }),
      };
    },
    async ({ value, arguments: args }) => verificationFor(value, args.maxResults ?? 10, root),
  );
}
