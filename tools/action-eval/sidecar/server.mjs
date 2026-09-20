import { createServer } from "node:http";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";

import WebSocket, { WebSocketServer } from "ws";

import { createSessionController } from "./controller.mjs";
import {
  DEFAULT_HOST,
  DEFAULT_LIMITS,
  DEFAULT_PATH,
  DEFAULT_PORT,
  ProtocolError,
  parseProtocolMessage,
} from "./protocol.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

export function isOutOfBandMessageType(type) {
  return ["communication_delivered", "snapshot", "abort"].includes(type);
}

function validateBindOptions(host, port, pathname) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ProtocolError("non_loopback_bind", "Action sidecar may bind only to loopback");
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new ProtocolError("invalid_port", "Action sidecar port is invalid");
  }
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.length > 128) {
    throw new ProtocolError("invalid_path", "Action sidecar path is invalid");
  }
}

export function createProviderWebSocketFactory(WebSocketClass = WebSocket) {
  return async function providerWebSocketFactory({ url, headers }) {
    return new WebSocketClass(url, { headers });
  };
}

function waitForServerClose(server, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    server.close(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false });
    });
  });
}

export async function createActionSidecarServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const pathname = options.path ?? DEFAULT_PATH;
  validateBindOptions(host, port, pathname);

  const httpServer = createServer((request, response) => {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  });
  const maxMessageBytes = Math.min(
    Number.isSafeInteger(options.maxMessageBytes) && options.maxMessageBytes > 0
      ? options.maxMessageBytes
      : DEFAULT_LIMITS.maxMessageBytes,
    DEFAULT_LIMITS.maxMessageBytes,
  );
  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: maxMessageBytes,
    perMessageDeflate: false,
  });
  const controllers = new Map();

  httpServer.on("upgrade", (request, socket, head) => {
    let requestedPath = null;
    try {
      const authority = host.includes(":") ? `[${host}]` : host;
      requestedPath = new URL(request.url || "/", `http://${authority}`).pathname;
    } catch {
      requestedPath = null;
    }
    if (requestedPath !== pathname) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit("connection", websocket, request);
    });
  });

  websocketServer.on("connection", (websocket) => {
    const controller = createSessionController({
      send(envelope) {
        if (websocket.readyState !== WebSocket.OPEN) return false;
        websocket.send(JSON.stringify(envelope));
        if (typeof options.onEnvelope === "function") {
          try {
            options.onEnvelope(envelope);
          } catch {
            // Diagnostics must never affect the relay transport.
          }
        }
        return true;
      },
      projectRoot: options.projectRoot,
      // The running sidecar keeps one local record per meeting for the dashboard;
      // tests construct controllers directly and opt in explicitly.
      meetingRecords: options.meetingRecords !== false,
      meetingRecordRoot: options.meetingRecordRoot,
      credentialLoader: options.credentialLoader,
      clientFactory: options.clientFactory,
      websocketFactory:
        options.providerWebSocketFactory || createProviderWebSocketFactory(options.WebSocketClass),
      fetchFactory: options.fetchFactory,
      now: options.now,
      limits: options.limits,
      onPcmChunk: options.onPcmChunk,
    });
    controllers.set(websocket, controller);
    let inboundQueue = Promise.resolve();

    websocket.on("message", (data, isBinary) => {
      if (isBinary) {
        controller.abort({ sendComplete: false, reason: "binary_message_not_supported" });
        websocket.close(1003, "text messages required");
        return;
      }
      let message;
      try {
        message = parseProtocolMessage(data, maxMessageBytes);
      } catch {
        void controller.handleRawMessage(data);
        return;
      }
      // Preserve ordered audio/control delivery, but let receipts and aborts
      // pass a long provider turn. A transcript or Stop may be awaiting the
      // visible acknowledgement that a delivery receipt resolves.
      if (isOutOfBandMessageType(message.type)) {
        void controller.handleMessage(message);
        return;
      }
      inboundQueue = inboundQueue
        .catch(() => undefined)
        .then(() => controller.handleMessage(message));
    });
    websocket.on("close", () => {
      controller.abort({ sendComplete: false, reason: "browser_disconnected" });
      controllers.delete(websocket);
    });
    websocket.on("error", () => {
      controller.abort({ sendComplete: false, reason: "browser_transport_error" });
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(port, host);
  });
  const address = httpServer.address();
  const boundPort = typeof address === "object" && address ? address.port : port;

  async function close({ timeoutMs = DEFAULT_LIMITS.stopTimeoutMs } = {}) {
    for (const controller of controllers.values()) {
      controller.abort({ sendComplete: false, reason: "sidecar_shutdown" });
    }
    for (const websocket of websocketServer.clients) websocket.close(1001, "sidecar shutdown");
    websocketServer.close();
    const outcome = await waitForServerClose(httpServer, timeoutMs);
    if (outcome.timedOut) {
      for (const websocket of websocketServer.clients) websocket.terminate();
      httpServer.closeAllConnections?.();
    }
    return outcome;
  }

  return Object.freeze({
    host,
    port: boundPort,
    path: pathname,
    url: `ws://${host.includes(":") ? `[${host}]` : host}:${boundPort}${pathname}`,
    close,
    get activeConnections() {
      return controllers.size;
    },
  });
}
