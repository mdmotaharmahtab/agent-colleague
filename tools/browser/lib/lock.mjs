import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ensureRuntimePaths,
  inspectProcessIdentity,
  isSameLiveProcess,
  validateRecordId,
} from "./runtime.mjs";

function sequencePrefix(sequence) {
  return String(sequence).padStart(12, "0");
}

async function readJson(path, description) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Browser lifecycle is ambiguous because ${description} is invalid.`);
  }
}

function terminalPath(runtime, sequence) {
  return join(runtime.lifecycleDir, `${sequencePrefix(sequence)}-terminal.json`);
}

function terminalClaimPath(runtime, sequence) {
  return join(runtime.lifecycleDir, `${sequencePrefix(sequence)}-terminal-claim`);
}

function validateTerminal(terminal, claim, sequence) {
  if (
    terminal?.schemaVersion !== 1 ||
    terminal.sequence !== sequence ||
    terminal.token !== claim.token ||
    !["released", "abandoned"].includes(terminal.type)
  ) {
    throw new Error("Browser lifecycle is ambiguous because a terminal record is unfenced.");
  }
  return terminal;
}

async function publishTerminal(runtime, claim, terminal) {
  const path = terminalPath(runtime, claim.sequence);
  const claimPath = terminalClaimPath(runtime, claim.sequence);
  try {
    await mkdir(claimPath, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        const existing = validateTerminal(
          await readJson(path, "a lifecycle terminal record"),
          claim,
          claim.sequence,
        );
        return { path, terminal: existing, published: false };
      } catch (readError) {
        if (!String(readError?.message).includes("is invalid")) throw readError;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    throw new Error("Browser lifecycle is ambiguous because terminal publication is incomplete.");
  }

  const pendingPath = join(claimPath, `terminal-${process.pid}-${randomUUID()}.json`);
  await writeFile(pendingPath, `${JSON.stringify(terminal, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await rename(pendingPath, path);
  return { path, terminal, published: true };
}

async function currentClaim(runtime) {
  const entries = await readdir(runtime.lifecycleDir, { withFileTypes: true });
  if (entries.some((entry) => entry.isSymbolicLink())) {
    throw new Error("Browser lifecycle is ambiguous because the journal contains a linked entry.");
  }
  const claims = entries
    .filter((entry) => entry.isFile() && /^\d{12}-claim\.json$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!claims.length) return null;
  const entry = claims.at(-1);
  const sequence = Number(entry.name.slice(0, 12));
  const prefix = sequencePrefix(sequence);
  const claim = await readJson(join(runtime.lifecycleDir, entry.name), "a lifecycle claim");
  if (
    claim.sequence !== sequence ||
    !Number.isSafeInteger(claim.ownerPid) ||
    !/^\d+$/.test(claim.ownerStartTicks || "") ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(claim.token || "")
  ) {
    throw new Error("Browser lifecycle is ambiguous because a claim has invalid identity data.");
  }
  const terminalEntries = entries.filter(
    (candidate) =>
      candidate.isFile() &&
      (candidate.name === `${prefix}-terminal.json` ||
        candidate.name === `${prefix}-released.json` ||
        candidate.name.startsWith(`${prefix}-abandoned-`)),
  );
  const terminalClaim = entries.find(
    (candidate) => candidate.isDirectory() && candidate.name === `${prefix}-terminal-claim`,
  );
  if (
    terminalClaim &&
    !terminalEntries.some((candidate) => candidate.name === `${prefix}-terminal.json`)
  ) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await readJson(terminalPath(runtime, sequence), "a lifecycle terminal record");
        terminalEntries.push({ name: `${prefix}-terminal.json`, isFile: () => true });
        break;
      } catch (error) {
        if (!String(error?.message).includes("is invalid")) throw error;
        if (attempt === 19) {
          throw new Error(
            "Browser lifecycle is ambiguous because terminal publication is incomplete.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
  }
  for (const terminalEntry of terminalEntries) {
    const terminal = await readJson(
      join(runtime.lifecycleDir, terminalEntry.name),
      "a lifecycle terminal record",
    );
    if (terminalEntry.name === `${prefix}-terminal.json`) {
      validateTerminal(terminal, claim, sequence);
    } else if (terminal.token !== claim.token || terminal.sequence !== sequence) {
      throw new Error(
        "Browser lifecycle is ambiguous because a legacy terminal record is unfenced.",
      );
    }
  }
  if (terminalEntries.length > 1) {
    throw new Error("Browser lifecycle is ambiguous because a claim has multiple outcomes.");
  }
  return { claim, sequence, terminal: terminalEntries.length > 0 };
}

export async function acquireLifecycleLock(
  name,
  operation,
  { inspectProcess = inspectProcessIdentity } = {},
) {
  validateRecordId(operation, "lifecycle operation");
  const runtime = await ensureRuntimePaths(name);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const previous = await currentClaim(runtime);
    if (previous && !previous.terminal) {
      const observed = await inspectProcess(previous.claim.ownerPid);
      if (isSameLiveProcess({ startTicks: previous.claim.ownerStartTicks }, observed)) {
        throw new Error(
          `Browser lifecycle is busy with ${previous.claim.operation || "another operation"}.`,
        );
      }
      if (observed.alive === null) {
        throw new Error("Browser lifecycle owner identity is unavailable; refusing recovery.");
      }
      const abandoned = {
        schemaVersion: 1,
        sequence: previous.sequence,
        token: previous.claim.token,
        type: "abandoned",
        abandonedAt: new Date().toISOString(),
        reason: "recorded owner process identity is no longer live",
        recoveredByPid: process.pid,
      };
      await publishTerminal(runtime, previous.claim, abandoned);
      continue;
    }

    const identity = await inspectProcess(process.pid);
    if (identity.alive !== true || typeof identity.startTicks !== "string") {
      throw new Error("Cannot establish the lifecycle owner process identity.");
    }
    const sequence = (previous?.sequence ?? 0) + 1;
    const token = randomUUID();
    const claim = {
      schemaVersion: 1,
      sequence,
      token,
      operation,
      ownerPid: process.pid,
      ownerStartTicks: identity.startTicks,
      acquiredAt: new Date().toISOString(),
    };
    const claimPath = join(runtime.lifecycleDir, `${sequencePrefix(sequence)}-claim.json`);
    try {
      await writeFile(claimPath, `${JSON.stringify(claim, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      throw error;
    }

    let released = false;
    return {
      ...claim,
      claimPath,
      async release(outcome = "finished") {
        if (released) return null;
        const terminal = await publishTerminal(runtime, claim, {
          schemaVersion: 1,
          sequence,
          token,
          type: "released",
          outcome,
          releasedAt: new Date().toISOString(),
        });
        released = true;
        return terminal.path;
      },
    };
  }
  throw new Error("Could not acquire the browser lifecycle after concurrent claims.");
}

export async function withLifecycleLock(name, operation, callback) {
  const lock = await acquireLifecycleLock(name, operation);
  let outcome = "failed";
  try {
    const result = await callback(lock);
    outcome = "finished";
    return result;
  } finally {
    await lock.release(outcome);
  }
}
