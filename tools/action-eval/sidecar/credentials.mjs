// Loads the API keys a route needs from files inside the project (for example
// `secrets/openai_api_key/api_key.txt`). A path that escapes the project, a
// missing file or an empty file stops the session with a fatal error.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ProtocolError } from "./protocol.mjs";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROJECT_ROOT = path.resolve(MODULE_DIRECTORY, "../../..");

function assertWithinProject(projectRoot, relativePath) {
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ProtocolError("credential_path_invalid", "Route credential path is invalid", {
      fatal: true,
    });
  }
  return absolute;
}

export function createFileCredentialLoader({ projectRoot = DEFAULT_PROJECT_ROOT } = {}) {
  const root = path.resolve(projectRoot);
  return async function loadRouteCredentials(route) {
    const primaryPath = assertWithinProject(root, route.credentialPath);
    let primary;
    try {
      primary = (await readFile(primaryPath, "utf8")).trim();
    } catch {
      throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
        fatal: true,
      });
    }
    if (!primary) {
      throw new ProtocolError("credential_unavailable", "Route credential is empty", {
        fatal: true,
      });
    }

    let reasoner = null;
    if (route.reasonerCredentialPath) {
      const reasonerPath = assertWithinProject(root, route.reasonerCredentialPath);
      try {
        reasoner = (await readFile(reasonerPath, "utf8")).trim();
      } catch {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is unavailable", {
          fatal: true,
        });
      }
      if (!reasoner) {
        throw new ProtocolError("credential_unavailable", "Reasoner credential is empty", {
          fatal: true,
        });
      }
    }
    return Object.freeze({ primary, reasoner });
  };
}
