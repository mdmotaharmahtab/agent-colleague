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
