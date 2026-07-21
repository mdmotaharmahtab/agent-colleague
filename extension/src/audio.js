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

  return { TARGET_SAMPLE_RATE, downsample, floatTo16BitPCM, toPcm16 };
});
