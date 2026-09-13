import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FORBIDDEN_SEGMENTS = new Set([".git", ".local", "node_modules", "outputs", "secrets"]);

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
    const { stdout } = await execFileAsync("rg", args, {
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
