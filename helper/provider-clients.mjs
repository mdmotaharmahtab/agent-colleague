// Loads a route's API keys and opens the clients a session talks to: the
// speech-to-text client on transcript-cascade routes, then the model client,
// then waits until the model client is ready. If any step fails or Start is
// cancelled meanwhile, both clients are closed again before the error goes on.

import { ProtocolError } from "./protocol.mjs";
import { settleWithTimeout } from "./timeouts.mjs";

/**
 * @param {object} context
 * @param {object} context.route
 * @param {(route: object) => Promise<{ primary: string, reasoner?: string | null }>} context.credentialLoader
 * @param {string[]} context.secrets the keys are added here so every outbound value is redacted
 * @param {() => void} context.requireStartActive throws once Start has been cancelled
 * @param {number} context.startTimeoutMs how long the model client may take to become ready
 * @param {(apiKey: string) => Promise<object>} context.openPerception
 * @param {(apiKey: string) => Promise<object>} context.openClient
 * @param {(client: object | null) => void} context.onPerceptionClient
 * @param {(client: object | null) => void} context.onClient
 */
export async function openProviderClients({
  route,
  credentialLoader,
  secrets,
  requireStartActive,
  startTimeoutMs,
  openPerception,
  openClient,
  onPerceptionClient,
  onClient,
}) {
  const credentials = await credentialLoader(route);
  requireStartActive();
  if (!credentials || typeof credentials.primary !== "string" || !credentials.primary) {
    throw new ProtocolError("credential_unavailable", "Route credential is unavailable", {
      fatal: true,
    });
  }
  secrets.push(credentials.primary);
  if (credentials.reasoner) secrets.push(credentials.reasoner);
  // A cascade route hears with the primary key and reasons with the reasoner key.
  const apiKey =
    route.kind === "transcript-cascade" && credentials.reasoner
      ? credentials.reasoner
      : credentials.primary;

  let configuredClient = null;
  let configuredPerception = null;
  try {
    if (route.kind === "transcript-cascade") {
      configuredPerception = await openPerception(credentials.primary);
      onPerceptionClient(configuredPerception);
      requireStartActive();
    }
    configuredClient = await openClient(apiKey);
    onClient(configuredClient);
    requireStartActive();
    if (configuredClient?.ready) {
      const readiness = await settleWithTimeout(configuredClient.ready, startTimeoutMs);
      if (readiness.timedOut) {
        throw new ProtocolError("provider_start_timeout", "Provider did not become ready in time", {
          fatal: true,
        });
      }
      if (readiness.error) throw readiness.error;
      requireStartActive();
    }
  } catch (error) {
    configuredPerception?.abort?.();
    configuredClient?.abort?.();
    if (!configuredClient?.abort && configuredClient?.stop) {
      void configuredClient.stop({ timeoutMs: 0 });
    }
    throw error;
  }
  onPerceptionClient(configuredPerception);
  onClient(configuredClient);
}
