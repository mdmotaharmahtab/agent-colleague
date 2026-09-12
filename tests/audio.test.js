import { describe, it, expect } from "vitest";

import "../extension/src/audio.js";

const Audio = globalThis.UsefulNoteAudio;

describe("downsample", () => {
  it("halves the length when downsampling 32k -> 16k", () => {
    const input = new Float32Array(32000).fill(0.5);
    const out = Audio.downsample(input, 32000, 16000);
    expect(out.length).toBe(16000);
    expect(out[0]).toBeCloseTo(0.5, 5);
  });

  it("returns input unchanged when already at/below target", () => {
    const input = new Float32Array([0.1, 0.2, 0.3]);
    expect(Audio.downsample(input, 16000, 16000)).toBe(input);
    expect(Audio.downsample(input, 8000, 16000)).toBe(input);
  });

  it("averages samples across the decimation window", () => {
    const input = new Float32Array([0, 1, 0, 1]);
    const out = Audio.downsample(input, 32000, 16000);
    expect(out.length).toBe(2);
    expect(out[0]).toBeCloseTo(0.5, 5);
    expect(out[1]).toBeCloseTo(0.5, 5);
  });

  it("handles the real 48000 -> 16000 rate without NaN", () => {
    const input = new Float32Array(4800).fill(0.3); // 0.1s at 48k
    const out = Audio.downsample(input, 48000, 16000);
    expect(out.length).toBe(1600);
    expect(out.every((v) => !Number.isNaN(v))).toBe(true);
    expect(out[0]).toBeCloseTo(0.3, 5);
    expect(out[out.length - 1]).toBeCloseTo(0.3, 5);
  });

  it("handles the non-integer 44100 -> 16000 rate", () => {
    const input = new Float32Array(4410).fill(-0.2);
    const out = Audio.downsample(input, 44100, 16000);
    expect(out.length).toBe(1600);
    expect(out.every((v) => !Number.isNaN(v))).toBe(true);
    expect(out[0]).toBeCloseTo(-0.2, 5);
  });
});

describe("floatTo16BitPCM", () => {
  it("maps [-1,1] to int16 range and clamps", () => {
    const out = Audio.floatTo16BitPCM(new Float32Array([0, 1, -1, 2, -2]));
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(32767);
    expect(out[2]).toBe(-32768);
    expect(out[3]).toBe(32767); // clamped
    expect(out[4]).toBe(-32768); // clamped
  });
});

describe("toPcm16", () => {
  it("produces a byte buffer of 2 bytes per output sample", () => {
    const input = new Float32Array(32000).fill(0.25);
    const buf = Audio.toPcm16(input, 32000, 16000);
    expect(buf.byteLength).toBe(16000 * 2);
  });
});

describe("audio health aggregates", () => {
  it("calculates RMS without retaining or returning sample data", () => {
    const samples = new Float32Array([0.5, -0.5, 0.5, -0.5]);
    expect(Audio.rms(samples)).toBeCloseTo(0.5, 6);
    expect(Audio.rms(new Float32Array())).toBe(0);
    expect(Audio.rms(new Float32Array([Number.NaN, Number.POSITIVE_INFINITY]))).toBe(0);
  });

  it("distinguishes detected audio from captured silence with bounded metrics", () => {
    expect(Audio.summarizeAudioHealth(1800.4, 36, 0.25)).toEqual({
      state: "detected",
      durationMs: 1800,
      frameCount: 36,
      rms: 0.25,
    });
    expect(Audio.summarizeAudioHealth(1800, 36, 0)).toEqual({
      state: "silent",
      durationMs: 1800,
      frameCount: 36,
      rms: 0,
    });
  });

  it("clamps every public health metric to its fixed production bound", () => {
    expect(Audio.summarizeAudioHealth(99_999, 99_999, 20)).toEqual({
      state: "detected",
      durationMs: Audio.AUDIO_HEALTH_MAX_DURATION_MS,
      frameCount: Audio.AUDIO_HEALTH_MAX_FRAMES,
      rms: 1,
    });
    expect(Audio.summarizeAudioHealth(-20, -2, Number.NaN)).toEqual({
      state: "silent",
      durationMs: 0,
      frameCount: 0,
      rms: 0,
    });
  });
});
