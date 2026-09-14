import { Buffer } from "node:buffer";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 43127;
export const DEFAULT_PATH = "/v1/action";

export const DEFAULT_LIMITS = Object.freeze({
  maxMessageBytes: 1024 * 1024,
  maxAudioChunkBytes: 256 * 1024,
  maxAudioBytes: 16 * 1024 * 1024,
  maxTranscriptCharacters: 128 * 1024,
  maxEvents: 192,
  maxCommunications: 64,
  maxToolCalls: 64,
  communicationTimeoutMs: 15_000,
  startTimeoutMs: 10_000,
  providerRequestTimeoutMs: 30_000,
  // Match the production relay/offscreen drain window. A lower sidecar cap
  // closed otherwise healthy Realtime requests before the caller's 15-second
  // finalization allowance had elapsed.
  stopTimeoutMs: 15_000,
});

export class ProtocolError extends Error {
  constructor(code, message, { fatal = false } = {}) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.fatal = fatal;
  }
}

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function requireId(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new ProtocolError("invalid_identity", `${label} is invalid`);
  }
  return value;
}

export function requireFiniteTimestamp(value, label) {
  if (!Number.isFinite(value) || value < 0) {
    throw new ProtocolError("invalid_timestamp", `${label} must be a non-negative timestamp`);
  }
  return value;
}

export function requireSequence(value, label = "sequence") {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError("invalid_sequence", `${label} must be a non-negative integer`);
  }
  return value;
}

export function parseProtocolMessage(raw, maximumBytes = DEFAULT_LIMITS.maxMessageBytes) {
  const bytes = Buffer.isBuffer(raw)
    ? raw
    : raw instanceof ArrayBuffer
      ? Buffer.from(raw)
      : ArrayBuffer.isView(raw)
        ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
        : Buffer.from(String(raw), "utf8");
  if (bytes.byteLength > maximumBytes) {
    throw new ProtocolError("message_too_large", "Protocol message exceeds the size limit", {
      fatal: true,
    });
  }
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ProtocolError("invalid_json", "Protocol message must be valid JSON");
  }
  if (!isPlainObject(value)) {
    throw new ProtocolError("invalid_message", "Protocol message must be an object");
  }
  return value;
}

export function validateCommonEnvelope(message) {
  if (!isPlainObject(message)) {
    throw new ProtocolError("invalid_message", "Protocol message must be an object");
  }
  if (message.version !== PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported_version", `Protocol version must be ${PROTOCOL_VERSION}`);
  }
  if (typeof message.type !== "string" || !message.type) {
    throw new ProtocolError("invalid_type", "Protocol message type is required");
  }
  return {
    type: message.type,
    runId: requireId(message.runId, "runId"),
    sessionId: requireId(message.sessionId, "sessionId"),
  };
}

export function decodePcmBase64(value, maximumBytes = DEFAULT_LIMITS.maxAudioChunkBytes) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    throw new ProtocolError("invalid_audio", "pcmBase64 must be canonical base64 PCM");
  }
  const bytes = Buffer.from(value, "base64");
  if (!bytes.byteLength || bytes.byteLength > maximumBytes || bytes.byteLength % 2 !== 0) {
    throw new ProtocolError(
      "invalid_audio",
      "PCM chunk must contain a bounded, non-empty number of 16-bit samples",
    );
  }
  if (bytes.toString("base64") !== value) {
    throw new ProtocolError("invalid_audio", "pcmBase64 must be canonical base64 PCM");
  }
  return bytes;
}

export function boundedLimits(overrides = {}) {
  const result = { ...DEFAULT_LIMITS };
  for (const [key, fallback] of Object.entries(DEFAULT_LIMITS)) {
    const value = overrides[key];
    if (Number.isSafeInteger(value) && value > 0) result[key] = Math.min(value, fallback);
  }
  return Object.freeze(result);
}
