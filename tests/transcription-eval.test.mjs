import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_AUDIO_SECONDS,
  PROVIDER_SPECS,
  assertLiveCredential,
  buildResult,
  loadProviderAdapter,
  normalizeTranscript,
  parseCliArgs,
  parsePcm16MonoWav,
  replayLive,
  resolveEvidencePath,
  scoreDomainTerms,
  scoreTranscriptStability,
  scoreWordErrorRate,
  validateOptions,
} from "../tools/transcription-eval/evaluate.mjs";

function wavBuffer({
  sampleRate = 16000,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  sampleCount = 1600,
} = {}) {
  const blockAlign = channels * (bitsPerSample / 8);
  const dataBytes = sampleCount * blockAlign;
  const out = Buffer.alloc(44 + dataBytes);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(audioFormat, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * blockAlign, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataBytes, 40);
  return out;
}

function offlineResult(overrides = {}) {
  const wav = parsePcm16MonoWav(wavBuffer());
  const referenceText = "UsefulNote reviews photovoltaics at forty three";
  return buildResult({
    wav,
    reference: {
      value: referenceText,
      sha256: "1".repeat(64),
      byteLength: Buffer.byteLength(referenceText),
    },
    provider: "deepgram",
    model: "nova-3",
    inputKind: "synthetic",
    domainTerms: ["UsefulNote", "photovoltaics", "forty three"],
    finalText: referenceText,
    mode: "offline",
    frameMs: 100,
    frameCount: 1,
    ...overrides,
  });
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = FakeWebSocket.CONNECTING;
    this.listeners = new Map();
    this.sent = [];
    this.closeCalls = 0;
    this.onSend = null;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.set(
      type,
      (this.listeners.get(type) || []).filter((candidate) => candidate !== listener),
    );
  }

  emit(type, detail = {}) {
    if (type === "open") this.readyState = FakeWebSocket.OPEN;
    if (type === "close") this.readyState = FakeWebSocket.CLOSED;
    for (const listener of this.listeners.get(type) || []) listener(detail);
  }

  send(value) {
    this.sent.push(value);
    this.onSend?.(value);
  }

  close() {
    this.closeCalls++;
    if (this.readyState !== FakeWebSocket.CLOSED) this.readyState = FakeWebSocket.CLOSING;
  }
}

async function nextSocket() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (FakeWebSocket.instances.length) return FakeWebSocket.instances[0];
    await new Promise((resolveWait) => setTimeout(resolveWait, 1));
  }
  throw new Error("fake adapter socket was not created");
}

function liveReplay(wav) {
  const referenceText = "hello usefulnote";
  return replayLive({
    wav,
    reference: {
      value: referenceText,
      sha256: "2".repeat(64),
      byteLength: Buffer.byteLength(referenceText),
    },
    domainTerms: ["UsefulNote"],
    options: {
      provider: "deepgram",
      model: "nova-3",
      inputKind: "synthetic",
      frameMs: 20,
      finalizeMs: 100,
    },
    apiKey: "inert-test-value",
  });
}

describe("PCM16 mono WAV validation", () => {
  it("returns bounded PCM metadata without serializing audio", () => {
    const parsed = parsePcm16MonoWav(wavBuffer({ sampleCount: 3200 }));
    assert.deepEqual(
      {
        durationMs: parsed.durationMs,
        sampleRate: parsed.sampleRate,
        channels: parsed.channels,
        bitsPerSample: parsed.bitsPerSample,
        encoding: parsed.encoding,
        sampleCount: parsed.sampleCount,
        pcmByteLength: parsed.pcmByteLength,
      },
      {
        durationMs: 200,
        sampleRate: 16000,
        channels: 1,
        bitsPerSample: 16,
        encoding: "pcm_s16le",
        sampleCount: 3200,
        pcmByteLength: 6400,
      },
    );
    assert.match(parsed.sha256, /^[a-f0-9]{64}$/);
  });

  for (const [label, options, message] of [
    ["stereo", { channels: 2 }, "mono"],
    ["floating point", { audioFormat: 3 }, "integer PCM"],
    ["8 bit", { bitsPerSample: 8 }, "16-bit"],
  ]) {
    it(`rejects unsupported ${label} input`, () => {
      assert.throws(() => parsePcm16MonoWav(wavBuffer(options)), new RegExp(message));
    });
  }

  it("rejects truncated RIFF data", () => {
    const input = wavBuffer();
    input.writeUInt32LE(input.length + 5, 4);
    assert.throws(() => parsePcm16MonoWav(input), /RIFF length mismatch/);
  });

  it("enforces the existing 600-second provider limit", () => {
    const sampleRate = 8000;
    const tooLong = wavBuffer({
      sampleRate,
      sampleCount: sampleRate * MAX_AUDIO_SECONDS + 1,
    });
    assert.throws(() => parsePcm16MonoWav(tooLong), /600-second provider cap/);
  });
});

describe("provider-neutral transcript scoring", () => {
  it("documents normalization and computes normalized WER", () => {
    assert.equal(normalizeTranscript("  Café—FORTY-TWO!  "), "café forty two");
    const score = scoreWordErrorRate("one two three four", "one too three five");
    assert.equal(score.value, 0.5);
    assert.equal(score.edits, 2);
    assert.equal(score.referenceWordCount, 4);
    assert.equal(score.hypothesisWordCount, 4);
  });

  it("scores repeated domain phrases by reference occurrence", () => {
    const score = scoreDomainTerms(
      "UsefulNote checks red flag and red flag",
      "UsefulNote checks red flag",
      ["UsefulNote", "red flag"],
    );
    assert.equal(score.value, 0.666667);
    assert.equal(score.expectedOccurrences, 3);
    assert.equal(score.correctOccurrences, 2);
    assert.equal(score.termsEvaluated, 2);
    assert.deepEqual(score.missedTerms, ["red flag"]);
  });

  it("rejects terms absent from the exact reference", () => {
    assert.throws(
      () => scoreDomainTerms("alpha beta", "alpha", ["gamma"]),
      /does not occur in the reference/,
    );
  });

  it("separates duplicate events, append-only growth, and visible rewrites", () => {
    const score = scoreTranscriptStability([
      "hello",
      "hello",
      "hello useful",
      "hello usefulnote",
      "hello useful note",
      "hello useful note complete",
    ]);
    assert.equal(score.visibleStateCount, 5);
    assert.equal(score.changedVisibleStateCount, 4);
    assert.equal(score.nonAppendRewriteCount, 1);
    assert.equal(score.revisionCount, undefined);
    assert.match(score.definition.nonAppendRewriteCount, /replace previously shown text/);
    assert.throws(() => scoreTranscriptStability(["valid", null]), /must be strings/);
  });

  it("aligns claims and limitations for every mode and input kind", () => {
    const combinations = [
      {
        mode: "offline",
        inputKind: "synthetic",
        providerTested: false,
        humanTalkingTested: false,
        limitation: "Offline synthetic setup validates WAV metadata and transcript scoring only.",
      },
      {
        mode: "offline",
        inputKind: "human-consented",
        providerTested: false,
        humanTalkingTested: false,
        limitation:
          "Offline scoring used consented human-audio metadata and supplied transcript text only.",
      },
      {
        mode: "live",
        inputKind: "synthetic",
        providerTested: true,
        humanTalkingTested: false,
        limitation:
          "Live synthetic replay proves provider transport and scoring plumbing only for this exact input.",
      },
      {
        mode: "live",
        inputKind: "human-consented",
        providerTested: true,
        humanTalkingTested: true,
        limitation:
          "Live direct replay tests provider transcription of this exact consented human recording.",
      },
    ];
    for (const combination of combinations) {
      const result = offlineResult({
        mode: combination.mode,
        inputKind: combination.inputKind,
        finalEventReceived: combination.mode === "live",
      });
      assert.equal(result.claims.providerTested, combination.providerTested);
      assert.equal(result.claims.humanTalkingTested, combination.humanTalkingTested);
      assert.equal(result.claims.syntheticSetupOnly, combination.inputKind === "synthetic");
      assert.equal(result.limitations[0], combination.limitation);
      if (combination.mode === "offline") {
        assert.match(result.limitations.join(" "), /No provider connection occurred/);
      }
    }
  });

  it("keeps the offline synthetic result provider-neutral and free of raw audio", () => {
    const result = offlineResult();
    assert.equal(result.evidenceClass, "synthetic_setup");
    assert.equal(result.provider.name, "deepgram");
    assert.equal(result.provider.model, "nova-3");
    assert.equal(result.provider.adapterPath, "extension/src/stt/deepgram.js");
    assert.equal(result.latency.firstTextMs, null);
    assert.equal(result.latency.firstNonFinalPartialMs, null);
    assert.equal(result.latency.finalAfterAudioEndMs, null);
    assert.equal(result.stability.visibleStateCount, 1);
    assert.equal(result.stability.changedVisibleStateCount, 0);
    assert.equal(result.stability.nonAppendRewriteCount, 0);
    assert.equal(result.stability.revisionCount, 0);
    assert.equal(result.finalTail.state, "not_measured_offline");
    assert.equal(result.finalTail.finalEventReceived, null);
    assert.equal(result.cleanup.state, "not_started_offline");
    assert.equal(result.replay.mode, "offline");
    assert.equal(result.replay.realTime, false);
    assert.equal(result.transcript.wordErrorRate.value, 0);
    assert.equal(result.transcript.domainTermAccuracy.value, 1);
    assert.doesNotMatch(JSON.stringify(result), /RIFF/);
    assert.doesNotMatch(JSON.stringify(result), /API_KEY/);
  });
});

describe("no-network live replay lifecycle", () => {
  it("fails a clean provider close before all audio frames are sent", async () => {
    FakeWebSocket.instances = [];
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = FakeWebSocket;
    try {
      const pending = liveReplay(
        parsePcm16MonoWav(wavBuffer({ sampleRate: 8000, sampleCount: 320 })),
      );
      const socket = await nextSocket();
      socket.onSend = (value) => {
        if (typeof value !== "string") socket.emit("close", { code: 1000, reason: "clean" });
      };
      socket.emit("open");
      await assert.rejects(pending, /provider_connection_closed_before_replay_complete/);
      assert.equal(socket.sent.filter((value) => typeof value !== "string").length, 1);
      assert.equal(socket.readyState, FakeWebSocket.CLOSED);
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it("completes full replay and tracks the intended provider close", async () => {
    FakeWebSocket.instances = [];
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = FakeWebSocket;
    try {
      const pending = liveReplay(
        parsePcm16MonoWav(wavBuffer({ sampleRate: 8000, sampleCount: 160 })),
      );
      const socket = await nextSocket();
      socket.onSend = (value) => {
        if (typeof value === "string" && value.includes("CloseStream")) {
          socket.emit("message", {
            data: JSON.stringify({
              type: "Results",
              is_final: true,
              channel: { alternatives: [{ transcript: "hello usefulnote", words: [] }] },
            }),
          });
          socket.emit("close", { code: 1000, reason: "complete" });
        }
      };
      socket.emit("open");
      const result = await pending;
      assert.equal(socket.sent.filter((value) => typeof value !== "string").length, 1);
      assert.equal(result.cleanup.state, "closed");
      assert.equal(result.cleanup.graceful, true);
      assert.equal(result.cleanup.providerCloseObserved, true);
      assert.equal(result.cleanup.providerCloseCode, 1000);
      assert.equal(result.transcript.finalText, "hello usefulnote");
      assert.notEqual(result.latency.firstTextMs, null);
      assert.equal(result.latency.firstNonFinalPartialMs, null);
      assert.equal(result.stability.visibleStateCount, 1);
      assert.equal(result.stability.nonAppendRewriteCount, 0);
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it("aborts the socket promptly after a provider error", async () => {
    FakeWebSocket.instances = [];
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = FakeWebSocket;
    try {
      const pending = liveReplay(
        parsePcm16MonoWav(wavBuffer({ sampleRate: 8000, sampleCount: 320 })),
      );
      const socket = await nextSocket();
      socket.onSend = (value) => {
        if (typeof value !== "string") socket.emit("error");
      };
      socket.emit("open");
      await assert.rejects(pending, /Deepgram WebSocket error/);
      assert.equal(socket.closeCalls, 1);
      assert.notEqual(socket.readyState, FakeWebSocket.OPEN);
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  });
});

describe("CLI and provider fail-closed boundaries", () => {
  it("requires explicit supported provider, model, input, and evidence class", () => {
    assert.throws(() => validateOptions({ mode: "live" }), /--provider/);
    assert.throws(() => validateOptions({ mode: "live", provider: "deepgram" }), /--model/);
    assert.throws(
      () => validateOptions({ mode: "live", provider: "deepgram", model: "nova-3" }),
      /--wav/,
    );
    assert.throws(
      () =>
        validateOptions({
          mode: "live",
          provider: "deepgram",
          model: "other",
          wav: "a.wav",
        }),
      new RegExp(PROVIDER_SPECS.deepgram.model),
    );
  });

  it("requires the provider-specific environment credential only for live mode", () => {
    assert.throws(() => assertLiveCredential({ provider: "deepgram" }, {}), /DEEPGRAM_API_KEY/);
    assert.throws(() => assertLiveCredential({ provider: "assemblyai" }, {}), /ASSEMBLYAI_API_KEY/);
  });

  it("rejects duplicate, unknown, or valueless CLI options", () => {
    assert.throws(
      () => parseCliArgs(["--provider", "deepgram", "--provider", "deepgram"]),
      /only once/,
    );
    assert.throws(() => parseCliArgs(["--secret", "value"]), /Unknown option/);
    assert.throws(() => parseCliArgs(["--wav"]), /Missing value/);
  });

  it("allows output only as a JSON child of project .local/evidence", () => {
    assert.match(
      resolveEvidencePath(".local/evidence/UN-227/example.json"),
      /[\\/]\.local[\\/]evidence[\\/]UN-227[\\/]example\.json$/,
    );
    assert.throws(() => resolveEvidencePath("work/messages/not-private.json"), /.local\/evidence/);
    assert.throws(() => resolveEvidencePath(".local/evidence/not-json.txt"), /end in .json/);
  });

  it("loads the exact current adapters without opening a provider connection", async () => {
    const deepgram = await loadProviderAdapter("deepgram");
    const assemblyai = await loadProviderAdapter("assemblyai");
    assert.equal(deepgram.adapter.NAME, "deepgram");
    assert.match(
      deepgram.adapter.buildStreamUrl({ model: "nova-3", sampleRate: 16000 }),
      /model=nova-3/,
    );
    assert.equal(assemblyai.adapter.NAME, "assemblyai");
    assert.match(
      assemblyai.adapter.buildStreamUrl("local-test-token", { sampleRate: 16000 }),
      /sample_rate=16000/,
    );
  });
});
