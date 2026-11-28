// Makes values safe to send to the extension or keep in a record: removes route
// secrets and credential-looking fields, bounds text length and nesting depth,
// copies values to plain JSON, and turns an error into a short code and message.

export function redactText(value, secrets = [], maximum = 4096) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maximum);
}

// Relayed envelopes are sanitized twice (once as a provider event, once as the
// envelope), and a search receipt nests envelope → event → data → execution →
// result → value → matches → match → path. Six levels would turn every match
// into "[TRUNCATED]" and the extension could never verify the search.
const SANITIZE_MAX_DEPTH = 10;

export function sanitize(value, secrets, depth = 0) {
  if (depth > SANITIZE_MAX_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { binaryOmitted: true, byteLength: value.byteLength };
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value))
    return value.slice(0, 64).map((item) => sanitize(item, secrets, depth + 1));
  if (!value || typeof value !== "object") return String(value ?? "").slice(0, 256);
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 64)) {
    if (/^(?:api[_-]?key|authorization|credential|secret|token|access[_-]?token)$/i.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = sanitize(child, secrets, depth + 1);
    }
  }
  return result;
}

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function errorDetail(error, secrets = [], fallback = "sidecar_error") {
  return {
    code: typeof error?.code === "string" && error.code ? error.code.slice(0, 80) : fallback,
    message: redactText(
      error?.message || "The action sidecar could not complete the request",
      secrets,
      512,
    ),
    fatal: error?.fatal === true,
  };
}
