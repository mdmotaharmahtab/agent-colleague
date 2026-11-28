// The transcript-cascade routes: a separate speech-to-text service (the
// perception client) hears the meeting, and one cumulative final transcript is
// handed to the reasoning model. The extension may submit that transcript
// itself; otherwise Stop submits the perception client's own final text.

import { ProtocolError, requireFiniteTimestamp, requireSequence } from "./protocol.mjs";
import { errorDetail, sanitize } from "./redaction.mjs";
import { settleWithTimeout } from "./timeouts.mjs";

const CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS = 5_000;

/**
 * @param {object} context
 * @param {{ runId: string | null, sessionId: string | null, route: object | null,
 *   inputSampleRate: number | null, decisionAnchorEndMs: number | null,
 *   sourceAudioStartedAtMs: number | null }} context.session
 * @param {{ maxTranscriptCharacters: number }} context.limits
 * @param {string[]} context.secrets
 * @param {Function} context.emitEnvelope
 * @param {Function} context.emitError
 * @param {(event: object) => void} context.onProviderEvent
 * @param {(message: object) => void} context.requireActiveIdentity
 * @param {() => object | null} context.getClient the reasoning client
 * @param {{ finished: boolean, bytes: number }} context.audio
 * @param {() => boolean} context.hasDecisionState
 * @param {() => void} context.abortProvider
 */
export function createTranscriptCascade({
  session,
  limits,
  secrets,
  emitEnvelope,
  emitError,
  onProviderEvent,
  requireActiveIdentity,
  getClient,
  audio,
  hasDecisionState,
  abortProvider,
}) {
  let perceptionClient = null;
  let perceptionFailure = null;
  let perceptionFinalizePromise = null;
  let cascadeTranscriptSource = null;
  let nextTranscriptSequence = 0;

  const isCascade = () => session.route?.kind === "transcript-cascade";

  function onTranscript(payload) {
    const { route } = session;
    onProviderEvent({
      type: "input.transcript",
      routeId: route?.id || null,
      provider: route?.provider || null,
      model: route?.perceptionModel || null,
      text: payload?.text || "",
      isFinal: payload?.isFinal === true,
      providerEventKey: payload?.providerEventKey || null,
      providerTurnId: payload?.providerTurnId ?? null,
      providerTime: payload?.providerTime || null,
      speaker: payload?.speaker ?? null,
      speakerSegments: payload?.speakerSegments || [],
    });
  }

  function onError(error) {
    const detail = errorDetail(error, secrets);
    perceptionFailure ||= detail;
    emitError(new ProtocolError("perception_provider_error", detail.message));
  }

  function finalize(timeoutMs = CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS) {
    if (perceptionFinalizePromise) return perceptionFinalizePromise;
    perceptionFinalizePromise = (async () => {
      if (!isCascade() || !perceptionClient) {
        return { required: isCascade(), drained: false };
      }
      const boundedTimeoutMs = Math.min(
        CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS,
        Math.max(1, timeoutMs),
      );
      const finalized = await settleWithTimeout(
        perceptionClient.finalize({ timeoutMs: boundedTimeoutMs }),
        boundedTimeoutMs,
      );
      if (finalized.timedOut) {
        perceptionClient.abort();
        return { required: true, drained: false, timedOut: true };
      }
      if (finalized.error) {
        perceptionClient.abort();
        return {
          required: true,
          drained: false,
          timedOut: false,
          error: errorDetail(finalized.error, secrets).code,
        };
      }
      return { required: true, ...sanitize(finalized.value, secrets) };
    })();
    return perceptionFinalizePromise;
  }

  // The extension's `final_transcript` message: one cumulative transcript that
  // covers the decision anchor, accepted after audio has finished.
  async function submitExternal(message) {
    requireActiveIdentity(message);
    if (session.route.kind !== "transcript-cascade") {
      throw new ProtocolError("transcript_not_supported", "This route accepts live audio directly");
    }
    if (!audio.finished) {
      throw new ProtocolError(
        "input_not_finished",
        "Finish audio before submitting final transcript",
      );
    }
    if (!hasDecisionState() || session.sourceAudioStartedAtMs === null) {
      throw new ProtocolError(
        "source_audio_not_started",
        "Record source audio start before submitting the final transcript",
      );
    }
    const sequence = requireSequence(message.sequence);
    if (nextTranscriptSequence > 0) {
      throw new ProtocolError(
        "final_transcript_already_submitted",
        "This route accepts one cumulative final transcript",
      );
    }
    if (sequence !== nextTranscriptSequence) {
      throw new ProtocolError(
        "transcript_sequence_mismatch",
        `Expected transcript sequence ${nextTranscriptSequence}`,
      );
    }
    if (typeof message.text !== "string" || !message.text.trim()) {
      throw new ProtocolError("invalid_transcript", "Final transcript must contain text");
    }
    if (message.text.length > limits.maxTranscriptCharacters) {
      throw new ProtocolError("transcript_too_large", "Final transcript exceeds the size limit");
    }
    const startMs = requireFiniteTimestamp(message.startMs, "startMs");
    const endMs = requireFiniteTimestamp(message.endMs, "endMs");
    if (endMs < startMs) {
      throw new ProtocolError("invalid_transcript_timing", "Transcript end precedes its start");
    }
    const { decisionAnchorEndMs } = session;
    if (startMs > decisionAnchorEndMs || endMs < decisionAnchorEndMs) {
      throw new ProtocolError(
        "transcript_misses_decision_anchor",
        "Cumulative transcript timing must cover the decision anchor",
      );
    }
    const perception = await finalize();
    if (!perception.drained || perceptionFailure) {
      throw new ProtocolError(
        "perception_finalize_failed",
        "Cascade perception did not finalize before transcript submission",
      );
    }
    requireActiveIdentity(message);
    nextTranscriptSequence += 1;
    cascadeTranscriptSource = "external";
    const { runId, sessionId } = session;
    const result = await getClient().submitFinalTranscript(message.text, {
      startMs,
      endMs,
      correlation: { runId, sessionId, transcriptSequence: sequence },
      correlationId: `${sessionId}:transcript:${sequence}`,
    });
    emitEnvelope("event", {
      event: {
        type: "transcript_submitted",
        sequence,
        startMs,
        endMs,
        source: cascadeTranscriptSource,
      },
    });
    return { ok: true, result: sanitize(result, secrets) };
  }

  /**
   * At Stop: finalize the perception client and, when the extension sent no
   * transcript, submit the perception client's own final text. `remainingMs`
   * returns what is left of the Stop budget. Returns the perception drain
   * report for the completion message.
   */
  async function finishAtStop(remainingMs) {
    let perception = { required: isCascade(), drained: true };
    if (isCascade() && perceptionClient) {
      const perceptionTimeoutMs = Math.min(
        CASCADE_PERCEPTION_FINALIZE_TIMEOUT_MS,
        Math.max(1, remainingMs()),
      );
      perception = await finalize(perceptionTimeoutMs);
    }
    if (
      isCascade() &&
      nextTranscriptSequence === 0 &&
      perception.drained === true &&
      !perceptionFailure
    ) {
      const { inputSampleRate, runId, sessionId } = session;
      const transcript = String(perception.finalText || "").trim();
      const endMs = inputSampleRate ? Math.round((audio.bytes * 1000) / (2 * inputSampleRate)) : 0;
      const client = getClient();
      if (
        transcript &&
        session.sourceAudioStartedAtMs !== null &&
        endMs >= session.decisionAnchorEndMs &&
        typeof client?.submitFinalTranscript === "function"
      ) {
        nextTranscriptSequence += 1;
        cascadeTranscriptSource = "sidecar-perception";
        const reasoningTimeoutMs = Math.max(1, remainingMs());
        const submitted = await settleWithTimeout(
          client.submitFinalTranscript(transcript, {
            startMs: 0,
            endMs,
            correlation: { runId, sessionId, transcriptSequence: 0 },
            correlationId: `${sessionId}:transcript:0`,
          }),
          reasoningTimeoutMs,
        );
        if (submitted.timedOut) {
          abortProvider();
          perception = { ...perception, reasoningTimedOut: true };
        } else if (submitted.error) {
          perception = {
            ...perception,
            reasoningError: errorDetail(submitted.error, secrets).code,
          };
        } else {
          emitEnvelope("event", {
            event: {
              type: "transcript_submitted",
              sequence: 0,
              startMs: 0,
              endMs,
              source: cascadeTranscriptSource,
            },
          });
        }
      }
    }
    return perception;
  }

  return {
    onTranscript,
    onError,
    finalize,
    submitExternal,
    finishAtStop,
    /** Set by Start once the perception client exists (or failed to). */
    setPerceptionClient(value) {
      perceptionClient = value;
    },
    get perceptionClient() {
      return perceptionClient;
    },
    get perceptionFailure() {
      return perceptionFailure;
    },
    get transcriptsSubmitted() {
      return nextTranscriptSequence;
    },
    get transcriptSource() {
      return cascadeTranscriptSource;
    },
  };
}
