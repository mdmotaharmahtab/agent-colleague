/**
 * Pure audio helpers for the STT pipeline: downsample captured tab audio to
 * 16 kHz mono and convert float samples to 16-bit PCM (what Deepgram and
 * AssemblyAI streaming expect).
 *
 * DOM/AudioContext-free so it can be unit-tested. Loaded as a classic script
 * (exposes self.UsefulNoteAudio) and in Node for tests (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteAudio = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const TARGET_SAMPLE_RATE = 16000;
  const AUDIO_HEALTH_RMS_THRESHOLD = 0.005;
  const AUDIO_HEALTH_MAX_DURATION_MS = 5000;
  const AUDIO_HEALTH_MAX_FRAMES = 128;

  /**
   * Downsample a mono Float32 buffer to the target sample rate using block
   * averaging. Returns the input unchanged when already at/below target.
   * @param {Float32Array} input
   * @param {number} inputRate
   * @param {number} [targetRate=16000]
   * @returns {Float32Array}
   */
  function downsample(input, inputRate, targetRate) {
    const target = targetRate || TARGET_SAMPLE_RATE;
    if (!input || !input.length || target >= inputRate) {
      return input;
    }
    const ratio = inputRate / target;
    const newLength = Math.floor(input.length / ratio);
    const output = new Float32Array(newLength);
    let offset = 0;
    for (let i = 0; i < newLength; i++) {
      const nextOffset = Math.floor((i + 1) * ratio);
      let sum = 0;
      let count = 0;
      for (let j = offset; j < nextOffset && j < input.length; j++) {
        sum += input[j];
        count++;
      }
      output[i] = count > 0 ? sum / count : 0;
      offset = nextOffset;
    }
    return output;
  }

  /**
   * Convert a Float32 buffer in [-1, 1] to little-endian 16-bit PCM.
   * @param {Float32Array} input
   * @returns {Int16Array}
   */
  function floatTo16BitPCM(input) {
    const output = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return output;
  }

  /**
   * Downsample then convert to PCM16, returning the underlying ArrayBuffer
   * ready to send over a WebSocket.
   * @param {Float32Array} input
   * @param {number} inputRate
   * @param {number} [targetRate=16000]
   * @returns {ArrayBuffer}
   */
  function toPcm16(input, inputRate, targetRate) {
    const down = downsample(input, inputRate, targetRate);
    return floatTo16BitPCM(down).buffer;
  }

  /**
   * Calculate RMS for one time-domain sample window. Values are clamped to the
   * Web Audio range so a malformed sample cannot make the public aggregate
   * unbounded. The samples themselves are never retained.
   * @param {Float32Array|number[]} input
   * @returns {number}
   */
  function rms(input) {
    if (!input || !input.length) return 0;
    let sumSquares = 0;
    for (const value of input) {
      const finite = Number.isFinite(value) ? value : 0;
      const sample = Math.max(-1, Math.min(1, finite));
      sumSquares += sample * sample;
    }
    return Math.sqrt(sumSquares / input.length);
  }

  /**
   * Produce the complete, bounded public result for an audio health check.
   * `rms` is the maximum RMS observed across sampled windows, not raw audio.
   */
  function summarizeAudioHealth(durationMs, frameCount, maxRms) {
    const boundedDuration = Math.max(
      0,
      Math.min(
        AUDIO_HEALTH_MAX_DURATION_MS,
        Number.isFinite(durationMs) ? Math.round(durationMs) : 0,
      ),
    );
    const boundedFrames = Math.max(
      0,
      Math.min(AUDIO_HEALTH_MAX_FRAMES, Number.isFinite(frameCount) ? Math.floor(frameCount) : 0),
    );
    const boundedRms = Math.max(0, Math.min(1, Number.isFinite(maxRms) ? maxRms : 0));
    const roundedRms = Math.round(boundedRms * 1_000_000) / 1_000_000;
    return {
      state: roundedRms > AUDIO_HEALTH_RMS_THRESHOLD ? "detected" : "silent",
      durationMs: boundedDuration,
      frameCount: boundedFrames,
      rms: roundedRms,
    };
  }

  return {
    TARGET_SAMPLE_RATE,
    AUDIO_HEALTH_RMS_THRESHOLD,
    AUDIO_HEALTH_MAX_DURATION_MS,
    AUDIO_HEALTH_MAX_FRAMES,
    downsample,
    floatTo16BitPCM,
    toPcm16,
    rms,
    summarizeAudioHealth,
  };
});
