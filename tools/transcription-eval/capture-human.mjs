/* global Buffer, URL, console, process, setImmediate */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parsePcm16MonoWav } from "./evaluate.mjs";

export const CAPTURE_DURATION_SECONDS = 90;
export const REFERENCE_SCRIPT =
  "Hello, this is a consented UsefulNote transcription test. During today's project meeting, we agreed that the photovoltaics review starts at forty-three minutes. Alex will prepare the technical summary, Priya will verify the action items, and Jordan will schedule the follow-up for next Tuesday at nine thirty. Please remember that this recording is read speech for a provider comparison, not a live Google Meet conversation.";
export const DOMAIN_TERMS = Object.freeze([
  "UsefulNote",
  "photovoltaics",
  "forty-three",
  "Priya",
  "next Tuesday",
]);
export const CAPTURE_PURPOSE =
  "Create one explicitly consented read-speech fixture for the UsefulNote transcription-provider comparison. This capture tool keeps the recording on this laptop and never sends it to a provider.";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_EVIDENCE_ROOT = resolve(PROJECT_ROOT, ".local", "evidence");
const MAX_REFERENCE_BYTES = 64 * 1024;
const ACTIVE_SAMPLE_THRESHOLD = 256;
const MIN_HUMAN_PEAK_NORMALIZED = 0.01;
const MIN_HUMAN_RMS_NORMALIZED = 0.002;
const MIN_HUMAN_ACTIVE_RATIO = 0.01;
const SOURCE_PROFILES = Object.freeze({
  "human-consented": Object.freeze({
    directoryPrefix: "UN-236-human-read-speech",
    evidenceClass: "consented_human_read_speech",
    sourceKind: "human-consented",
    captureLabel: "consented human read speech",
    claims: Object.freeze({
      humanSpeechCaptured: true,
      microphoneCaptureTested: true,
      spontaneousConversationTested: false,
      googleMeetTested: false,
      providerTested: false,
      externallyUploaded: false,
    }),
  }),
  "synthetic-browser": Object.freeze({
    directoryPrefix: "UN-236-fake-browser-smoke",
    evidenceClass: "synthetic_browser_audio_smoke",
    sourceKind: "synthetic",
    captureLabel: "generated browser audio",
    claims: Object.freeze({
      humanSpeechCaptured: false,
      microphoneCaptureTested: false,
      spontaneousConversationTested: false,
      googleMeetTested: false,
      providerTested: false,
      externallyUploaded: false,
    }),
  }),
});

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function round(value, places = 6) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isoForPath(value) {
  return value.toISOString().replaceAll(/[-:.]/g, "");
}

function validateSessionId(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(value)) {
    throw new Error("Capture session ID must contain 8-80 letters, numbers, or hyphens");
  }
  return value;
}

function sourceProfile(sourceMode) {
  const profile = SOURCE_PROFILES[sourceMode];
  if (!profile) throw new Error(`Unsupported capture source mode: ${sourceMode}`);
  return profile;
}

function normalizeRelativePath(path) {
  return path.replaceAll("\\", "/");
}

function maxUploadBytes(durationSeconds) {
  // A 48 kHz mono PCM16 WAV needs 96,000 bytes per second. The small allowance
  // permits legitimate non-audio RIFF chunks while keeping request memory bounded.
  return 44 + durationSeconds * 48_000 * 2 + 64 * 1024;
}

export function createCaptureSession({
  evidenceRoot = DEFAULT_EVIDENCE_ROOT,
  sourceMode = "human-consented",
  now = new Date(),
  sessionId = randomUUID(),
  durationCapSeconds = CAPTURE_DURATION_SECONDS,
} = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.valueOf())) {
    throw new Error("Capture session time must be a valid Date");
  }
  if (
    !Number.isInteger(durationCapSeconds) ||
    durationCapSeconds < 1 ||
    durationCapSeconds > CAPTURE_DURATION_SECONDS
  ) {
    throw new Error(
      `Capture duration must be an integer from 1 through ${CAPTURE_DURATION_SECONDS}`,
    );
  }
  const profile = sourceProfile(sourceMode);
  const safeSessionId = validateSessionId(sessionId);
  const directoryName = `${profile.directoryPrefix}-${isoForPath(now)}-${safeSessionId}`;
  const absoluteDirectory = resolve(evidenceRoot, directoryName);
  const relativeDirectory = normalizeRelativePath(relative(PROJECT_ROOT, absoluteDirectory));
  if (
    !relativeDirectory ||
    relativeDirectory.startsWith("../") ||
    relativeDirectory === ".." ||
    resolve(absoluteDirectory) !== absoluteDirectory
  ) {
    throw new Error("Capture destination must remain inside the UsefulNote project");
  }
  return Object.freeze({
    id: safeSessionId,
    createdAt: now.toISOString(),
    durationCapSeconds,
    sourceMode,
    profile,
    evidenceRoot: resolve(evidenceRoot),
    directoryName,
    absoluteDirectory,
    relativeDirectory,
  });
}

function captureFiles(session) {
  return Object.freeze({
    audio: resolve(session.absoluteDirectory, "capture.wav"),
    reference: resolve(session.absoluteDirectory, "reference.txt"),
    domainTerms: resolve(session.absoluteDirectory, "domain-terms.json"),
    metadata: resolve(session.absoluteDirectory, "capture.json"),
  });
}

export function analyzePcmSignal(pcm) {
  let peakAbsoluteSample = 0;
  let sumSquares = 0;
  let activeSamples = 0;
  const sampleCount = pcm.length / 2;
  for (let offset = 0; offset < pcm.length; offset += 2) {
    const absolute = Math.abs(pcm.readInt16LE(offset));
    peakAbsoluteSample = Math.max(peakAbsoluteSample, absolute);
    sumSquares += absolute * absolute;
    if (absolute >= ACTIVE_SAMPLE_THRESHOLD) activeSamples++;
  }
  const peakNormalized = peakAbsoluteSample / 32768;
  const rmsNormalized = Math.sqrt(sumSquares / sampleCount) / 32768;
  const activeSampleRatio = activeSamples / sampleCount;
  return Object.freeze({
    peakAbsoluteSample,
    peakNormalized: round(peakNormalized),
    rmsNormalized: round(rmsNormalized),
    activeSampleRatio: round(activeSampleRatio),
    activeSampleThreshold: ACTIVE_SAMPLE_THRESHOLD,
    activityDetected:
      peakNormalized >= MIN_HUMAN_PEAK_NORMALIZED &&
      rmsNormalized >= MIN_HUMAN_RMS_NORMALIZED &&
      activeSampleRatio >= MIN_HUMAN_ACTIVE_RATIO,
  });
}

function validateCaptureWav(session, audioBytes) {
  const wav = parsePcm16MonoWav(audioBytes);
  if (wav.durationMs > session.durationCapSeconds * 1000) {
    throw new HttpError(
      413,
      `WAV duration exceeds the ${session.durationCapSeconds}-second capture cap`,
    );
  }
  const signal = analyzePcmSignal(wav.pcm);
  if (session.sourceMode === "human-consented" && !signal.activityDetected) {
    throw new HttpError(
      422,
      "Human read-speech capture does not contain enough audible activity; nothing was written",
    );
  }
  return { wav, signal };
}

function buildMetadata({
  session,
  wav,
  signal,
  referenceBytes,
  domainTermBytes,
  consentIssuedAt,
  receivedAt,
}) {
  return {
    schemaVersion: 1,
    captureKind: "usefulnote_transcription_provider_fixture",
    evidenceClass: session.profile.evidenceClass,
    sourceClassification: session.profile.sourceKind,
    claims: { ...session.profile.claims },
    consent: {
      explicitStartRequired: true,
      issuedAt: consentIssuedAt,
      captureReceivedAt: receivedAt,
      purposeShown: CAPTURE_PURPOSE,
      durationCapSeconds: session.durationCapSeconds,
      exactScriptShown: true,
    },
    input: {
      audioFile: "capture.wav",
      sha256: wav.sha256,
      byteLength: wav.byteLength,
      pcmByteLength: wav.pcmByteLength,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      encoding: wav.encoding,
      captureLabel: session.profile.captureLabel,
      signal,
    },
    reference: {
      file: "reference.txt",
      sha256: sha256(referenceBytes),
      byteLength: referenceBytes.length,
      exactText: REFERENCE_SCRIPT,
    },
    domainTerms: {
      file: "domain-terms.json",
      sha256: sha256(domainTermBytes),
      byteLength: domainTermBytes.length,
      count: DOMAIN_TERMS.length,
    },
    evaluatorArguments: {
      wav: "capture.wav",
      reference: "reference.txt",
      domainTerms: "domain-terms.json",
      inputKind: session.profile.sourceKind,
    },
    storage: {
      directory: session.relativeDirectory,
      localOnly: true,
      uniqueNoOverwrite: true,
    },
    limitations: [
      session.sourceMode === "human-consented"
        ? "This is consented read speech, not spontaneous conversation."
        : "This is generated browser audio and contains no human speech or microphone evidence.",
      "Signal activity checks confirm audible PCM energy only; they do not identify a speaker.",
      "This capture does not test Google Meet or any transcription provider.",
      "The capture tool performs no external upload or provider request.",
    ],
  };
}

/** Validate and persist one capture into a new exclusive evidence directory. */
export async function persistCapture({
  session,
  wavBytes,
  consentIssuedAt,
  receivedAt = new Date().toISOString(),
} = {}) {
  if (!session?.absoluteDirectory || !session?.profile) {
    throw new Error("A valid capture session is required");
  }
  if (typeof consentIssuedAt !== "string" || !consentIssuedAt) {
    throw new Error("An explicit consent timestamp is required");
  }
  const audioBytes = Buffer.isBuffer(wavBytes) ? wavBytes : Buffer.from(wavBytes || []);
  const { wav, signal } = validateCaptureWav(session, audioBytes);
  const referenceBytes = Buffer.from(`${REFERENCE_SCRIPT}\n`, "utf8");
  if (referenceBytes.length > MAX_REFERENCE_BYTES) {
    throw new Error("Reference transcript exceeds the local capture bound");
  }
  const domainTermBytes = jsonBytes(DOMAIN_TERMS);
  const metadata = buildMetadata({
    session,
    wav,
    signal,
    referenceBytes,
    domainTermBytes,
    consentIssuedAt,
    receivedAt,
  });
  const metadataBytes = jsonBytes(metadata);
  const files = captureFiles(session);

  await mkdir(session.evidenceRoot, { recursive: true });
  try {
    await mkdir(session.absoluteDirectory, { recursive: false });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new HttpError(
        409,
        "The unique capture destination already exists; nothing was overwritten",
      );
    }
    throw error;
  }
  await writeFile(files.audio, audioBytes, { flag: "wx" });
  await writeFile(files.reference, referenceBytes, { flag: "wx" });
  await writeFile(files.domainTerms, domainTermBytes, { flag: "wx" });
  await writeFile(files.metadata, metadataBytes, { flag: "wx" });

  return {
    destination: session.relativeDirectory,
    audioSha256: wav.sha256,
    audioByteLength: wav.byteLength,
    durationMs: wav.durationMs,
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bitsPerSample: wav.bitsPerSample,
    metadataSha256: sha256(metadataBytes),
    files,
    metadata,
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function scriptJson(value) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function buildCapturePage(session, nonce = randomUUID().replaceAll("-", "")) {
  const config = {
    durationCapSeconds: session.durationCapSeconds,
    destination: session.relativeDirectory,
    sourceMode: session.sourceMode,
  };
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>UsefulNote consented speech capture</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
    body { max-width: 820px; margin: 2rem auto; padding: 0 1.25rem; }
    h1 { line-height: 1.2; }
    .panel { border: 1px solid #8888; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
    .script { font-size: 1.08rem; white-space: pre-wrap; }
    dt { font-weight: 700; margin-top: .55rem; }
    dd { margin-left: 0; overflow-wrap: anywhere; }
    label { display: block; font-weight: 650; margin: 1rem 0; }
    button { font: inherit; padding: .65rem 1.1rem; margin-right: .5rem; }
    #stop { display: inline-block; }
    #status { min-height: 1.5rem; font-weight: 650; }
    .warning { border-left: 4px solid #d97706; padding-left: .75rem; }
  </style>
</head>
<body>
  <main>
    <h1>UsefulNote read-speech capture</h1>
    <p class="warning"><strong>Nothing is recorded when this page opens.</strong> Recording starts only after you check the consent box and press Start. This page never enumerates microphone devices or sends audio to a provider.</p>
    <section class="panel" aria-labelledby="details-title">
      <h2 id="details-title">Before you start</h2>
      <dl>
        <dt>Purpose</dt><dd id="purpose">${escapeHtml(CAPTURE_PURPOSE)}</dd>
        <dt>Hard duration cap</dt><dd><span id="duration-cap">${session.durationCapSeconds}</span> seconds; the page stops automatically even if Stop is not pressed.</dd>
        <dt>Local destination</dt><dd><code id="destination">${escapeHtml(session.relativeDirectory)}</code></dd>
        <dt>Format</dt><dd>Mono 16-bit PCM WAV at the browser audio sample rate (8-48 kHz).</dd>
        <dt>Evidence label</dt><dd>${escapeHtml(session.profile.captureLabel)}; never spontaneous conversation or Google Meet evidence.</dd>
      </dl>
    </section>
    <section class="panel" aria-labelledby="script-title">
      <h2 id="script-title">Read this exact script</h2>
      <p id="reference-script" class="script">${escapeHtml(REFERENCE_SCRIPT)}</p>
    </section>
    <section class="panel" aria-labelledby="controls-title">
      <h2 id="controls-title">Consent and controls</h2>
      <label><input id="consent" type="checkbox"> I consent to recording this exact read-speech fixture locally for the stated purpose.</label>
      <button id="start" type="button" disabled>Start recording</button>
      <button id="stop" type="button" disabled>Stop and save</button>
      <p id="elapsed" aria-live="polite">Elapsed: 0.0 seconds</p>
      <p id="status" data-state="idle" role="status" aria-live="polite">Ready. Nothing has been recorded.</p>
      <p id="saved" hidden></p>
    </section>
  </main>
  <script nonce="${nonce}">
    "use strict";
    const config = ${scriptJson(config)};
    const consentBox = document.querySelector("#consent");
    const startButton = document.querySelector("#start");
    const stopButton = document.querySelector("#stop");
    const status = document.querySelector("#status");
    const elapsed = document.querySelector("#elapsed");
    const saved = document.querySelector("#saved");
    let state = "idle";
    let mediaStream = null;
    let audioContext = null;
    let sourceNode = null;
    let processorNode = null;
    let chunks = [];
    let sampleCount = 0;
    let captureToken = null;
    let stopTimer = null;
    let elapsedTimer = null;
    let startedAt = 0;

    function setStatus(nextState, message) {
      state = nextState;
      status.dataset.state = nextState;
      status.textContent = message;
    }

    function stopMediaOnly() {
      clearTimeout(stopTimer);
      clearInterval(elapsedTimer);
      stopTimer = null;
      elapsedTimer = null;
      try { sourceNode?.disconnect(); } catch {}
      try { processorNode?.disconnect(); } catch {}
      if (processorNode) processorNode.onaudioprocess = null;
      for (const track of mediaStream?.getTracks?.() || []) track.stop();
      mediaStream = null;
      sourceNode = null;
      processorNode = null;
    }

    async function closeAudioContext() {
      const context = audioContext;
      audioContext = null;
      if (context && context.state !== "closed") {
        try { await context.close(); } catch {}
      }
    }

    function encodeWav(parts, totalSamples, sampleRate) {
      const output = new ArrayBuffer(44 + totalSamples * 2);
      const view = new DataView(output);
      const writeAscii = (offset, text) => {
        for (let index = 0; index < text.length; index++) view.setUint8(offset + index, text.charCodeAt(index));
      };
      writeAscii(0, "RIFF");
      view.setUint32(4, output.byteLength - 8, true);
      writeAscii(8, "WAVE");
      writeAscii(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeAscii(36, "data");
      view.setUint32(40, totalSamples * 2, true);
      let outputOffset = 44;
      for (const part of parts) {
        for (let index = 0; index < part.length; index++) {
          const clipped = Math.max(-1, Math.min(1, part[index]));
          view.setInt16(outputOffset, clipped < 0 ? clipped * 32768 : clipped * 32767, true);
          outputOffset += 2;
        }
      }
      return output;
    }

    async function requestConsentToken() {
      const response = await fetch("/api/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("The local consent service rejected the request.");
      return (await response.json()).captureToken;
    }

    async function startRecording() {
      if (state !== "idle" || !consentBox.checked) return;
      startButton.disabled = true;
      consentBox.disabled = true;
      setStatus("requesting", "Requesting microphone access. Recording has not started yet.");
      try {
        captureToken = await requestConsentToken();
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
        const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
        audioContext = new AudioContextConstructor();
        if (audioContext.sampleRate < 8000 || audioContext.sampleRate > 48000) {
          throw new Error("Browser sample rate is outside the evaluator's 8-48 kHz range.");
        }
        sourceNode = audioContext.createMediaStreamSource(mediaStream);
        processorNode = audioContext.createScriptProcessor(4096, 1, 1);
        chunks = [];
        sampleCount = 0;
        const maximumSamples = Math.floor(audioContext.sampleRate * config.durationCapSeconds);
        processorNode.onaudioprocess = (event) => {
          event.outputBuffer.getChannelData(0).fill(0);
          if (state !== "recording") return;
          const input = event.inputBuffer.getChannelData(0);
          const remaining = maximumSamples - sampleCount;
          const take = Math.min(input.length, Math.max(0, remaining));
          if (take > 0) {
            const copy = new Float32Array(take);
            copy.set(input.subarray(0, take));
            chunks.push(copy);
            sampleCount += take;
          }
          if (sampleCount >= maximumSamples) queueMicrotask(() => stopAndSave(true));
        };
        sourceNode.connect(processorNode);
        processorNode.connect(audioContext.destination);
        await audioContext.resume();
        startedAt = performance.now();
        setStatus(
          "recording",
          "Recording " +
            (config.sourceMode === "human-consented"
              ? "consented read speech"
              : "generated browser audio") +
            " locally.",
        );
        stopButton.disabled = false;
        stopTimer = setTimeout(() => stopAndSave(true), config.durationCapSeconds * 1000);
        elapsedTimer = setInterval(() => {
          const seconds = Math.min(config.durationCapSeconds, (performance.now() - startedAt) / 1000);
          elapsed.textContent = "Elapsed: " + seconds.toFixed(1) + " seconds";
        }, 100);
      } catch (error) {
        stopMediaOnly();
        await closeAudioContext();
        consentBox.disabled = false;
        startButton.disabled = !consentBox.checked;
        setStatus(
          "idle",
          "Recording did not start: " +
            (error instanceof Error ? error.message : "unknown error"),
        );
      }
    }

    async function stopAndSave(automatic = false) {
      if (state !== "recording") return;
      setStatus(
        "saving",
        automatic
          ? "The " + config.durationCapSeconds + "-second cap was reached. Saving locally."
          : "Recording stopped. Saving locally.",
      );
      stopButton.disabled = true;
      const sampleRate = audioContext.sampleRate;
      stopMediaOnly();
      await closeAudioContext();
      if (!sampleCount) {
        consentBox.disabled = false;
        startButton.disabled = !consentBox.checked;
        setStatus("idle", "No audio samples were captured; nothing was written. You may try again.");
        return;
      }
      try {
        const wav = encodeWav(chunks, sampleCount, sampleRate);
        chunks = [];
        const response = await fetch("/api/capture", {
          method: "POST",
          headers: {
            "content-type": "audio/wav",
            "x-usefulnote-consent": captureToken,
          },
          body: wav,
          cache: "no-store",
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "The local capture service rejected the WAV.");
        saved.hidden = false;
        saved.textContent =
          "Saved locally to " +
          result.destination +
          " (" +
          result.durationMs +
          " ms, SHA-256 " +
          result.audioSha256 +
          ").";
        setStatus("complete", "Capture saved. The local server has stopped; no provider was contacted.");
      } catch (error) {
        consentBox.disabled = false;
        startButton.disabled = !consentBox.checked;
        setStatus(
          "idle",
          "Nothing was saved: " +
            (error instanceof Error ? error.message : "unknown error"),
        );
      }
    }

    consentBox.addEventListener("change", () => {
      startButton.disabled = !consentBox.checked || state !== "idle";
    });
    startButton.addEventListener("click", startRecording);
    stopButton.addEventListener("click", () => stopAndSave(false));
    window.addEventListener("pagehide", () => {
      stopMediaOnly();
      void closeAudioContext();
    });
  </script>
</body>
</html>`;
}

function isLoopbackAddress(value) {
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

function responseHeaders(contentType) {
  return {
    "content-type": contentType,
    "cache-control": "no-store, max-age=0",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
  };
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, responseHeaders("application/json; charset=utf-8"));
  response.end(`${JSON.stringify(body)}\n`);
}

async function readRequestBody(request, limit) {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    request.resume();
    throw new HttpError(413, "Request exceeds the local capture size limit");
  }
  const parts = [];
  let total = 0;
  let exceeded = false;
  for await (const part of request) {
    total += part.length;
    if (total > limit) {
      exceeded = true;
      continue;
    }
    parts.push(part);
  }
  if (exceeded) throw new HttpError(413, "Request exceeds the local capture size limit");
  return Buffer.concat(parts, total);
}

function publicError(error) {
  if (error instanceof HttpError) return error;
  if (error?.message?.startsWith("WAV ") || error?.message?.startsWith("RIFF ")) {
    return new HttpError(400, error.message);
  }
  return new HttpError(500, "The local capture could not be saved");
}

export async function createCaptureServer({
  session = createCaptureSession(),
  persist = persistCapture,
  closeAfterCapture = true,
} = {}) {
  const nonce = randomUUID().replaceAll("-", "");
  const page = buildCapturePage(session, nonce);
  let origin = null;
  let captureToken = null;
  let consentIssuedAt = null;
  let completed = false;
  let closingPromise = null;
  let resolveClosed;
  const closed = new Promise((resolveClosedPromise) => {
    resolveClosed = resolveClosedPromise;
  });

  const server = createServer(async (request, response) => {
    try {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        request.resume();
        throw new HttpError(403, "Only loopback requests are allowed");
      }
      const requestUrl = new URL(request.url || "/", origin);
      if (request.method === "GET" && requestUrl.pathname === "/") {
        response.writeHead(200, {
          ...responseHeaders("text/html; charset=utf-8"),
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'none'; media-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
          "permissions-policy": "microphone=(self), camera=(), geolocation=()",
        });
        response.end(page);
        return;
      }
      if (request.method !== "POST") {
        request.resume();
        throw new HttpError(404, "Not found");
      }
      if (request.headers.origin !== origin) {
        request.resume();
        throw new HttpError(403, "The request did not come from this local capture page");
      }
      if (requestUrl.pathname === "/api/consent") {
        if (!String(request.headers["content-type"] || "").startsWith("application/json")) {
          request.resume();
          throw new HttpError(415, "Consent requests must use JSON");
        }
        const body = await readRequestBody(request, 1024);
        let parsed;
        try {
          parsed = JSON.parse(body.toString("utf8") || "null");
        } catch {
          throw new HttpError(400, "Consent request JSON is malformed");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new HttpError(400, "Consent request JSON must be an object");
        }
        if (completed) throw new HttpError(409, "This one-shot capture is already complete");
        captureToken = randomUUID();
        consentIssuedAt = new Date().toISOString();
        sendJson(response, 200, {
          captureToken,
          durationCapSeconds: session.durationCapSeconds,
          destination: session.relativeDirectory,
        });
        return;
      }
      if (requestUrl.pathname === "/api/capture") {
        if (completed) {
          request.resume();
          throw new HttpError(409, "This one-shot capture is already complete");
        }
        if (
          !captureToken ||
          !consentIssuedAt ||
          request.headers["x-usefulnote-consent"] !== captureToken
        ) {
          request.resume();
          throw new HttpError(403, "Start must be pressed before any capture can be saved");
        }
        if (!String(request.headers["content-type"] || "").startsWith("audio/wav")) {
          request.resume();
          throw new HttpError(415, "Capture uploads must be audio/wav");
        }
        const wavBytes = await readRequestBody(request, maxUploadBytes(session.durationCapSeconds));
        validateCaptureWav(session, wavBytes);
        const result = await persist({
          session,
          wavBytes,
          consentIssuedAt,
          receivedAt: new Date().toISOString(),
        });
        completed = true;
        captureToken = null;
        sendJson(response, 201, {
          destination: result.destination,
          audioSha256: result.audioSha256,
          audioByteLength: result.audioByteLength,
          durationMs: result.durationMs,
          sampleRate: result.sampleRate,
          channels: result.channels,
          bitsPerSample: result.bitsPerSample,
        });
        if (closeAfterCapture) {
          response.once("finish", () => setImmediate(() => void close()));
        }
        return;
      }
      request.resume();
      throw new HttpError(404, "Not found");
    } catch (error) {
      const safe = publicError(error);
      if (!response.headersSent) sendJson(response, safe.statusCode, { error: safe.message });
      else response.end();
    }
  });
  server.on("close", () => resolveClosed());

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;

  function close() {
    if (closingPromise) return closingPromise;
    if (!server.listening) return closed;
    closingPromise = new Promise((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
      server.closeIdleConnections?.();
    });
    return closingPromise;
  }

  return Object.freeze({
    url: `${origin}/`,
    origin,
    session,
    server,
    closed,
    close,
  });
}

export const HELP = `UsefulNote consented human read-speech capture

Usage:
  node tools/transcription-eval/capture-human.mjs

The command starts a one-shot HTTP server bound only to 127.0.0.1. Open the printed
URL in a browser. The page records nothing until the consent box is checked and Start
is pressed. It stops after at most ${CAPTURE_DURATION_SECONDS} seconds and writes a new, non-overwriting
directory below .local/evidence. It does not call any transcription provider.
`;

async function main() {
  if (process.argv.slice(2).includes("--help")) {
    console.log(HELP);
    return;
  }
  if (process.argv.length > 2) throw new Error("Unknown option; use --help for usage");
  const capture = await createCaptureServer();
  console.log("UsefulNote consented read-speech capture is ready.");
  console.log(`Open this local URL: ${capture.url}`);
  console.log(`Destination after consent: ${capture.session.relativeDirectory}`);
  console.log(`Hard duration cap: ${capture.session.durationCapSeconds} seconds`);
  console.log("Nothing is recorded until the owner checks consent and presses Start.");
  console.log(
    "The server closes automatically after one successful local save. Press Ctrl+C to stop without saving.",
  );

  const stopWithoutSaving = async () => {
    await capture.close();
  };
  process.once("SIGINT", stopWithoutSaving);
  process.once("SIGTERM", stopWithoutSaving);
  await capture.closed;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(`human-capture: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  });
}
