/* global AudioContext, document, getComputedStyle, window */

import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import puppeteer from "puppeteer-core";

import {
  CAPTURE_DURATION_SECONDS,
  CAPTURE_PURPOSE,
  DOMAIN_TERMS,
  REFERENCE_SCRIPT,
  buildCapturePage,
  createCaptureServer,
  createCaptureSession,
  persistCapture,
} from "../tools/transcription-eval/capture-human.mjs";
import { parsePcm16MonoWav } from "../tools/transcription-eval/evaluate.mjs";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function wavBuffer({
  sampleRate = 16_000,
  durationMs = 500,
  frequency = 440,
  amplitude = 5000,
} = {}) {
  const sampleCount = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const bytes = Buffer.alloc(44 + sampleCount * 2);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVE", 8, "ascii");
  bytes.write("fmt ", 12, "ascii");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "ascii");
  bytes.writeUInt32LE(sampleCount * 2, 40);
  for (let index = 0; index < sampleCount; index++) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude);
    bytes.writeInt16LE(value, 44 + index * 2);
  }
  return bytes;
}

function requestHeaders(server, extra = {}) {
  return { origin: server.origin, ...extra };
}

async function issueConsent(server) {
  const response = await fetch(`${server.origin}/api/consent`, {
    method: "POST",
    headers: requestHeaders(server, { "content-type": "application/json" }),
    body: "{}",
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function postCapture(server, token, body, extraHeaders = {}) {
  return fetch(`${server.origin}/api/capture`, {
    method: "POST",
    headers: requestHeaders(server, {
      "content-type": "audio/wav",
      "x-usefulnote-consent": token,
      ...extraHeaders,
    }),
    body,
  });
}

function fakePersistRecorder() {
  const calls = [];
  return {
    calls,
    async persist(input) {
      calls.push(input);
      const wav = parsePcm16MonoWav(input.wavBytes);
      return {
        destination: input.session.relativeDirectory,
        audioSha256: wav.sha256,
        audioByteLength: wav.byteLength,
        durationMs: wav.durationMs,
        sampleRate: wav.sampleRate,
        channels: wav.channels,
        bitsPerSample: wav.bitsPerSample,
      };
    },
  };
}

async function existingChromePath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : null,
    process.env.PROGRAMFILES
      ? resolve(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")
      : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue to the next explicit installed-browser candidate.
    }
  }
  return null;
}

describe("consent and localhost boundaries", () => {
  it("shows purpose, exact script, cap, destination, and visible Stop without requesting capture", async () => {
    const session = createCaptureSession({
      now: new Date("2026-09-12T17:15:00.000Z"),
      sessionId: "page-contract-test",
    });
    const page = buildCapturePage(session, "fixednonce");
    assert.match(page, new RegExp(CAPTURE_PURPOSE.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(page.includes(REFERENCE_SCRIPT.replaceAll("'", "&#39;")));
    assert.match(
      page,
      new RegExp(session.relativeDirectory.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    assert.match(page, new RegExp(`id="duration-cap">${CAPTURE_DURATION_SECONDS}</span> seconds`));
    assert.match(page, /id="stop" type="button" disabled/);
    assert.match(page, /id="start" type="button" disabled/);
    assert.doesNotMatch(page, /enumerateDevices/);
    assert.doesNotMatch(page, /https:\/\//);
    const firstMediaRequest = page.indexOf("getUserMedia");
    const clickBinding = page.indexOf('startButton.addEventListener("click", startRecording)');
    assert.ok(firstMediaRequest > 0 && clickBinding > firstMediaRequest);
  });

  it("does not invoke persistence or write evidence without a consent handshake", async () => {
    const recorder = fakePersistRecorder();
    const server = await createCaptureServer({
      persist: recorder.persist,
      closeAfterCapture: false,
    });
    try {
      const response = await postCapture(server, "not-issued", wavBuffer());
      assert.equal(response.status, 403);
      assert.match((await response.json()).error, /Start must be pressed/);
      assert.equal(recorder.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it("rejects malformed and oversized uploads before persistence", async () => {
    const recorder = fakePersistRecorder();
    const session = createCaptureSession({
      sourceMode: "synthetic-browser",
      durationCapSeconds: 1,
      sessionId: `invalid-${randomUUID()}`,
    });
    const server = await createCaptureServer({
      session,
      persist: recorder.persist,
      closeAfterCapture: false,
    });
    try {
      let consent = await issueConsent(server);
      let response = await postCapture(server, consent.captureToken, Buffer.from("not a wav"));
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /WAV is too short/);
      assert.equal(recorder.calls.length, 0);

      consent = await issueConsent(server);
      response = await postCapture(
        server,
        consent.captureToken,
        wavBuffer({ sampleRate: 8000, durationMs: 1100 }),
      );
      assert.equal(response.status, 413);
      assert.match((await response.json()).error, /duration exceeds the 1-second capture cap/);
      assert.equal(recorder.calls.length, 0);

      consent = await issueConsent(server);
      response = await postCapture(server, consent.captureToken, Buffer.alloc(200_000));
      assert.equal(response.status, 413);
      assert.match((await response.json()).error, /size limit/);
      assert.equal(recorder.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it("rejects silent human-mode PCM without creating its evidence directory", async () => {
    const session = createCaptureSession({
      sourceMode: "human-consented",
      durationCapSeconds: 2,
      sessionId: `silent-${randomUUID()}`,
    });
    const server = await createCaptureServer({ session, closeAfterCapture: false });
    try {
      const consent = await issueConsent(server);
      const response = await postCapture(
        server,
        consent.captureToken,
        wavBuffer({ durationMs: 500, amplitude: 0 }),
      );
      assert.equal(response.status, 422);
      assert.match((await response.json()).error, /not contain enough audible activity/);
      await assert.rejects(access(session.absoluteDirectory), /ENOENT/);
    } finally {
      await server.close();
    }
  });

  it("rejects cross-origin consent even though the listener is loopback-only", async () => {
    const recorder = fakePersistRecorder();
    const server = await createCaptureServer({
      persist: recorder.persist,
      closeAfterCapture: false,
    });
    try {
      const response = await fetch(`${server.origin}/api/consent`, {
        method: "POST",
        headers: { origin: "https://example.invalid", "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 403);
      assert.equal(recorder.calls.length, 0);
    } finally {
      await server.close();
    }
  });
});

describe("evaluator-compatible evidence persistence", () => {
  it("binds strict WAV metadata, exact reference, terms, and preserves an existing unique path", async () => {
    const session = createCaptureSession({
      sourceMode: "synthetic-browser",
      now: new Date(),
      sessionId: `binding-${randomUUID()}`,
    });
    const audio = wavBuffer({ sampleRate: 16_000, durationMs: 750 });
    const consentIssuedAt = new Date().toISOString();
    const result = await persistCapture({ session, wavBytes: audio, consentIssuedAt });

    const audioOnDisk = await readFile(result.files.audio);
    const referenceOnDisk = await readFile(result.files.reference);
    const termsOnDisk = await readFile(result.files.domainTerms);
    const metadataOnDisk = await readFile(result.files.metadata);
    const metadata = JSON.parse(metadataOnDisk.toString("utf8"));
    const parsed = parsePcm16MonoWav(audioOnDisk);

    assert.equal(parsed.encoding, "pcm_s16le");
    assert.equal(parsed.channels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(metadata.input.sha256, sha256(audioOnDisk));
    assert.equal(metadata.input.byteLength, audioOnDisk.length);
    assert.equal(metadata.input.durationMs, parsed.durationMs);
    assert.equal(metadata.reference.exactText, REFERENCE_SCRIPT);
    assert.equal(referenceOnDisk.toString("utf8"), `${REFERENCE_SCRIPT}\n`);
    assert.equal(metadata.reference.sha256, sha256(referenceOnDisk));
    assert.deepEqual(JSON.parse(termsOnDisk.toString("utf8")), DOMAIN_TERMS);
    assert.equal(metadata.domainTerms.sha256, sha256(termsOnDisk));
    assert.equal(metadata.evidenceClass, "synthetic_browser_audio_smoke");
    assert.equal(metadata.claims.humanSpeechCaptured, false);
    assert.equal(metadata.claims.googleMeetTested, false);
    assert.equal(metadata.claims.providerTested, false);
    assert.equal(metadata.claims.externallyUploaded, false);
    assert.doesNotMatch(metadataOnDisk.toString("utf8"), /deviceLabel|deviceId|API_KEY/);

    await assert.rejects(
      persistCapture({ session, wavBytes: wavBuffer({ frequency: 880 }), consentIssuedAt }),
      /nothing was overwritten/,
    );
    assert.deepEqual(await readFile(result.files.audio), audioOnDisk);
    assert.deepEqual(await readFile(result.files.metadata), metadataOnDisk);
  });

  it("automatically closes the one-shot server after a valid consented capture", async () => {
    const recorder = fakePersistRecorder();
    const server = await createCaptureServer({ persist: recorder.persist });
    const consent = await issueConsent(server);
    const response = await postCapture(server, consent.captureToken, wavBuffer());
    assert.equal(response.status, 201);
    await server.closed;
    assert.equal(server.server.listening, false);
    assert.equal(recorder.calls.length, 1);
  });
});

describe("generated-audio browser smoke", () => {
  it(
    "runs visible consent, Start, automatic stop, WAV save, and shutdown without a microphone",
    { timeout: 30_000 },
    async (testContext) => {
      const chromePath = await existingChromePath();
      if (!chromePath) {
        testContext.skip("Installed Chrome was unavailable for the local fake-audio smoke");
        return;
      }

      const runId = randomUUID();
      const session = createCaptureSession({
        sourceMode: "synthetic-browser",
        durationCapSeconds: 1,
        sessionId: `browser-${runId}`,
      });
      const profilePath = resolve(
        PROJECT_ROOT,
        ".local",
        "browser-profiles",
        `UN-236-fake-smoke-${runId}`,
      );
      await mkdir(profilePath, { recursive: true });
      const captureServer = await createCaptureServer({ session });
      let browser;
      try {
        browser = await puppeteer.launch({
          executablePath: chromePath,
          userDataDir: profilePath,
          headless: true,
          args: [
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--autoplay-policy=no-user-gesture-required",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          ],
        });
        const page = await browser.newPage();
        await page.evaluateOnNewDocument(() => {
          window.__un236FakeGetUserMediaCalls = 0;
          const generatedAudio = async () => {
            window.__un236FakeGetUserMediaCalls++;
            const context = new AudioContext();
            const oscillator = context.createOscillator();
            const gain = context.createGain();
            const destination = context.createMediaStreamDestination();
            oscillator.frequency.value = 523.25;
            gain.gain.value = 0.12;
            oscillator.connect(gain).connect(destination);
            oscillator.start();
            await context.resume();
            const track = destination.stream.getAudioTracks()[0];
            track.addEventListener(
              "ended",
              () => {
                try {
                  oscillator.stop();
                } catch {
                  // The recorder already stopped the generated stream.
                }
                void context.close();
              },
              { once: true },
            );
            return destination.stream;
          };
          Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
            configurable: true,
            value: generatedAudio,
          });
        });
        await page.goto(captureServer.url, { waitUntil: "domcontentloaded" });

        assert.equal(await page.evaluate(() => window.__un236FakeGetUserMediaCalls), 0);
        assert.equal(await page.$eval("#start", (button) => button.disabled), true);
        assert.equal(await page.$eval("#stop", (button) => button.disabled), true);
        assert.notEqual(
          await page.$eval("#stop", (button) => getComputedStyle(button).display),
          "none",
        );
        assert.equal(
          await page.$eval("#reference-script", (element) => element.textContent),
          REFERENCE_SCRIPT,
        );
        assert.equal(
          await page.$eval("#destination", (element) => element.textContent),
          session.relativeDirectory,
        );

        await page.click("#consent");
        assert.equal(await page.$eval("#start", (button) => button.disabled), false);
        await page.click("#start");
        await page.waitForFunction(
          () => document.querySelector("#status")?.dataset.state === "recording",
          { timeout: 10_000 },
        );
        assert.equal(await page.evaluate(() => window.__un236FakeGetUserMediaCalls), 1);
        assert.equal(await page.$eval("#stop", (button) => button.disabled), false);
        const automaticStopDeadline = Date.now() + 5000;
        await page.waitForFunction(
          () => ["complete", "idle"].includes(document.querySelector("#status")?.dataset.state),
          { timeout: 5000 },
        );
        assert.ok(Date.now() <= automaticStopDeadline);
        const finalPageState = await page.$eval("#status", (element) => ({
          state: element.dataset.state,
          text: element.textContent,
        }));
        assert.equal(finalPageState.state, "complete", finalPageState.text);
        assert.match(await page.$eval("#saved", (element) => element.textContent), /Saved locally/);
        await captureServer.closed;

        const files = {
          audio: resolve(session.absoluteDirectory, "capture.wav"),
          reference: resolve(session.absoluteDirectory, "reference.txt"),
          terms: resolve(session.absoluteDirectory, "domain-terms.json"),
          metadata: resolve(session.absoluteDirectory, "capture.json"),
        };
        const capturedAudio = await readFile(files.audio);
        const parsed = parsePcm16MonoWav(capturedAudio);
        const hasSignal = parsed.pcm.some((value) => value !== 0);
        const metadata = JSON.parse(await readFile(files.metadata, "utf8"));
        assert.equal(hasSignal, true);
        assert.ok(parsed.durationMs <= 1000);
        assert.equal(metadata.evidenceClass, "synthetic_browser_audio_smoke");
        assert.equal(metadata.input.signal.activityDetected, true);
        assert.equal(metadata.claims.humanSpeechCaptured, false);
        assert.equal(metadata.storage.localOnly, true);
        assert.equal((await readFile(files.reference, "utf8")).trim(), REFERENCE_SCRIPT);
        assert.deepEqual(JSON.parse(await readFile(files.terms, "utf8")), DOMAIN_TERMS);
        testContext.diagnostic(`UN-236 fake browser evidence: ${session.relativeDirectory}`);
      } finally {
        if (browser) await browser.close();
        await captureServer.close();
      }
    },
  );
});
