// Checks and counts the meeting audio the extension streams in: chunks must
// arrive in sequence, at the route's sample rate, within the size limits. It
// keeps a running SHA-256 of the PCM bytes and simple loudness figures so a
// snapshot can show exactly what audio the session heard.

import { createHash } from "node:crypto";

import { ProtocolError, decodePcmBase64, requireSequence } from "./protocol.mjs";

/**
 * @param {{ maxAudioChunkBytes: number, maxAudioBytes: number }} limits
 */
export function createAudioIntake(limits) {
  let nextAudioSequence = 0;
  let audioBytes = 0;
  let audioSampleCount = 0;
  let audioNonZeroSampleCount = 0;
  let audioNonSilentSampleCount = 0;
  let audioSumSquares = 0;
  let audioPeak = 0;
  const audioSha256 = createHash("sha256");
  let finalizedAudioSha256 = null;
  let audioFinished = false;

  /** Validate one `audio` message and decode its PCM; nothing is counted yet. */
  function acceptChunk(message, inputSampleRate) {
    if (audioFinished) throw new ProtocolError("input_finished", "Audio input is already finished");
    const sequence = requireSequence(message.sequence);
    if (sequence !== nextAudioSequence) {
      throw new ProtocolError(
        "audio_sequence_mismatch",
        `Expected audio sequence ${nextAudioSequence}`,
      );
    }
    if (message.sampleRate !== inputSampleRate) {
      throw new ProtocolError(
        "audio_sample_rate_mismatch",
        `Audio sample rate must be ${inputSampleRate}`,
      );
    }
    const pcm = decodePcmBase64(message.pcmBase64, limits.maxAudioChunkBytes);
    if (audioBytes + pcm.byteLength > limits.maxAudioBytes) {
      throw new ProtocolError("audio_limit_reached", "Session PCM exceeds the audio limit", {
        fatal: true,
      });
    }
    return { sequence, pcm };
  }

  /** Count a chunk once it has been forwarded. */
  function recordChunk(pcm) {
    for (let offset = 0; offset < pcm.byteLength; offset += 2) {
      const sample = pcm.readInt16LE(offset) / 32768;
      const absolute = Math.abs(sample);
      audioSampleCount += 1;
      if (absolute > 0) audioNonZeroSampleCount += 1;
      if (absolute >= 0.005) audioNonSilentSampleCount += 1;
      audioSumSquares += sample * sample;
      audioPeak = Math.max(audioPeak, absolute);
    }
    audioSha256.update(pcm);
    audioBytes += pcm.byteLength;
    nextAudioSequence += 1;
  }

  /** Close the input and fix its digest. Call at most once. */
  function finish() {
    finalizedAudioSha256 = audioSha256.digest("hex");
    audioFinished = true;
  }

  function energySnapshot() {
    return {
      sampleCount: audioSampleCount,
      nonZeroSampleCount: audioNonZeroSampleCount,
      nonSilentSampleCount: audioNonSilentSampleCount,
      rms:
        audioSampleCount > 0
          ? Math.round(Math.sqrt(audioSumSquares / audioSampleCount) * 1000000) / 1000000
          : 0,
      peak: Math.round(audioPeak * 1000000) / 1000000,
    };
  }

  return {
    acceptChunk,
    recordChunk,
    finish,
    energySnapshot,
    get finished() {
      return audioFinished;
    },
    get chunks() {
      return nextAudioSequence;
    },
    get bytes() {
      return audioBytes;
    },
    get pcmSha256() {
      return finalizedAudioSha256;
    },
  };
}
