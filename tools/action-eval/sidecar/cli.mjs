import process from "node:process";

import { createActionSidecarServer } from "./server.mjs";

const server = await createActionSidecarServer();
process.stdout.write(`UsefulNote action sidecar listening at ${server.url}\n`);

let closing = false;
async function close(signal) {
  if (closing) return;
  closing = true;
  const outcome = await server.close();
  process.stdout.write(
    `UsefulNote action sidecar stopped after ${signal}${outcome.timedOut ? " (forced transport close)" : ""}\n`,
  );
  process.exitCode = outcome.timedOut ? 1 : 0;
}

process.once("SIGINT", () => void close("SIGINT"));
process.once("SIGTERM", () => void close("SIGTERM"));
