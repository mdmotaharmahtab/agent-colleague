import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ACTION_TOOL,
  DEFAULT_PATH,
  DEFAULT_PORT,
  createActionSidecarServer,
  createSessionController,
  isOutOfBandMessageType,
  naturalizeProviderText,
} from "../tools/action-eval/sidecar/index.mjs";

const ACTION = Object.freeze({
  request_id: "action-meeting-v1-checklist",
  title: "Update the migration checklist",
  owner: "Jon",
  due_date: "2026-09-18",
});

function message(type, detail = {}) {
  return { version: 1, type, runId: "run-1", sessionId: "session-1", ...detail };
}

function startMessage(routeId, detail = {}) {
  return message("start", {
    routeId,
    fixtureId: "action-meeting-v1",
    decisionAnchor: { endMs: 500 },
    allowedCalls: [ACTION],
    sourceAudioStartedAtMs: 1_000,
    ...detail,
  });
}

function fakeClientHarness() {
  let options;
  const audio = [];
  const transcripts = [];
  let finishCalls = 0;
  let stopCalls = 0;
  let abortCalls = 0;
  return {
    audio,
    transcripts,
    get options() {
      return options;
    },
    get finishCalls() {
      return finishCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    get abortCalls() {
      return abortCalls;
    },
    async factory(value) {
      options = value;
      return {
        ready: Promise.resolve({ type: "session.ready" }),
        sendAudio(bytes) {
          audio.push(Buffer.from(bytes));
        },
        finishInput() {
          finishCalls += 1;
          return true;
        },
        async submitFinalTranscript(text, detail) {
          transcripts.push({ text, detail });
          return { routeId: value.routeId, modelText: null, toolResults: [] };
        },
        async stop() {
          stopCalls += 1;
          return { drained: true, timedOut: false, closeObserved: true };
        },
        abort() {
          abortCalls += 1;
        },
      };
    },
    providerEvent(event) {
      options.onEvent(event);
    },
    toolCall(call) {
      return options.executeToolCall(call);
    },
  };
}

function controllerHarness({
  communicationTimeoutMs = 100,
  routeId = "openai-realtime-direct",
} = {}) {
  const outbound = [];
  const provider = fakeClientHarness();
  let currentTime = 1_200;
  const credential = "test-secret-never-output";
  const controller = createSessionController({
    send(envelope) {
      outbound.push(envelope);
      return true;
    },
    now: () => currentTime,
    clientFactory: provider.factory,
    credentialLoader: async () => ({ primary: credential, reasoner: credential }),
    limits: { communicationTimeoutMs, stopTimeoutMs: 100 },
  });
  return {
    controller,
    outbound,
    provider,
    credential,
    routeId,
    setTime(value) {
      currentTime = value;
    },
  };
}

function communications(outbound) {
  return outbound.filter(
    (envelope) => envelope.type === "event" && envelope.event?.type === "communication",
  );
}

function errorCodes(outbound) {
  return outbound.filter((value) => value.type === "error").map((value) => value.code);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("UN-007 action sidecar controller", () => {
  it("waits for a matching visible natural acknowledgement before the honest inert commit", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    assert.equal(harness.outbound.at(-1).type, "ready");
    assert.equal(harness.outbound.at(-1).inputSampleRate, 24_000);
    assert.equal(harness.outbound.at(-1).model, "gpt-realtime-2.1");
    assert.equal(harness.provider.options.apiKey, harness.credential);
    assert.deepEqual(harness.provider.options.tool, ACTION_TOOL);
    assert.deepEqual(ACTION_TOOL.parameters.required, ["title", "owner", "due_date"]);
    assert.equal(Object.hasOwn(ACTION_TOOL.parameters.properties, "request_id"), false);

    harness.setTime(1_700);
    const heardAction = {
      title: ACTION.title,
      owner: ACTION.owner,
      due_date: ACTION.due_date,
    };
    const execution = harness.provider.toolCall({
      routeId: harness.routeId,
      callId: "call-1",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(heardAction),
      receivedAt: 1_700,
    });
    await flush();
    const acknowledgement = communications(harness.outbound).find(
      (value) => value.event.kind === "acknowledgement",
    );
    assert.ok(acknowledgement);
    assert.match(acknowledgement.event.text, /Update the migration checklist/);
    assert.match(acknowledgement.event.text, /Jon/);
    assert.match(acknowledgement.event.text, /September 18, 2026/);
    assert.doesNotMatch(acknowledgement.event.text, /^(?:working|done|needs input|failed)\b/i);
    assert.deepEqual(acknowledgement.event.intent, ACTION);
    assert.equal(harness.controller.snapshot().action.items.length, 0);

    harness.setTime(1_710);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: "session-1:999",
        visible: true,
        deliveredAtMs: 1_709,
      }),
    );
    assert.equal(harness.controller.snapshot().action.items.length, 0);

    harness.setTime(1_760);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: acknowledgement.eventId,
        visible: true,
        deliveredAtMs: 1_755,
      }),
    );
    const result = await execution;
    assert.equal(result.ok, true);
    assert.equal(result.mutationApplied, true);
    assert.equal(result.committedAt, 1_760);
    assert.deepEqual(harness.controller.snapshot().action.items, [ACTION]);

    const completion = communications(harness.outbound).find(
      (value) => value.event.kind === "completion",
    );
    assert.ok(completion);
    assert.deepEqual(completion.event.verifiedResult, ACTION);
    assert.deepEqual(completion.event.intent, ACTION);
    assert.doesNotMatch(completion.event.text, /^(?:working|done|needs input|failed)\b/i);

    const duplicate = await harness.provider.toolCall({
      callId: "call-1",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(heardAction),
      receivedAt: 1_800,
    });
    assert.deepEqual(duplicate, result);
    assert.equal(
      communications(harness.outbound).filter((value) => value.event.kind === "acknowledgement")
        .length,
      1,
    );
  });

  it("forwards contiguous direct PCM, rejects gaps, and never stores raw audio or credentials", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    const pcm0 = Buffer.from([1, 0, 2, 0]).toString("base64");
    const pcm1 = Buffer.from([3, 0, 4, 0]).toString("base64");
    await harness.controller.handleMessage(
      message("audio", { sequence: 0, sampleRate: 24_000, pcmBase64: pcm0 }),
    );
    await harness.controller.handleMessage(
      message("audio", { sequence: 2, sampleRate: 24_000, pcmBase64: pcm1 }),
    );
    assert.ok(errorCodes(harness.outbound).includes("audio_sequence_mismatch"));
    await harness.controller.handleMessage(
      message("audio", { sequence: 1, sampleRate: 24_000, pcmBase64: pcm1 }),
    );
    await harness.controller.handleMessage(message("finish_input"));

    assert.deepEqual(harness.provider.audio, [
      Buffer.from([1, 0, 2, 0]),
      Buffer.from([3, 0, 4, 0]),
    ]);
    assert.equal(harness.provider.finishCalls, 1);
    const serialized = JSON.stringify({
      outbound: harness.outbound,
      snapshot: harness.controller.snapshot(),
    });
    assert.doesNotMatch(serialized, new RegExp(harness.credential));
    assert.doesNotMatch(serialized, new RegExp(pcm0));
    assert.equal(harness.controller.snapshot().input.audioBytes, 8);
  });

  it("connects the provider before speech and binds the decision clock to first audible PCM", async () => {
    const harness = controllerHarness();
    const start = startMessage(harness.routeId);
    delete start.sourceAudioStartedAtMs;
    await harness.controller.handleMessage(start);
    assert.equal(harness.controller.snapshot().sourceAudioStartedAtMs, null);
    assert.equal(harness.controller.snapshot().decisionReadyAtMs, null);
    assert.equal(harness.controller.snapshot().action, null);

    harness.setTime(1_350);
    await harness.controller.handleMessage(
      message("source_started", { sourceAudioStartedAtMs: 1_345 }),
    );
    const snapshot = harness.controller.snapshot();
    assert.equal(snapshot.sourceAudioStartedAtMs, 1_345);
    assert.equal(snapshot.decisionReadyAtMs, 1_845);
    assert.equal(snapshot.action.decisionReadyAtMs, 1_845);
    assert.ok(
      harness.outbound.some(
        (envelope) =>
          envelope.type === "event" &&
          envelope.event?.type === "source_audio_started" &&
          envelope.event.atMs === 1_345,
      ),
    );
  });

  it("accepts ordered final text for cascades and turns a provider question into natural chat", async () => {
    const harness = controllerHarness({ routeId: "assemblyai-cascade" });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    assert.equal(harness.outbound.at(-1).inputSampleRate, 16_000);
    await harness.controller.handleMessage(
      message("audio", {
        sequence: 0,
        sampleRate: 16_000,
        pcmBase64: Buffer.from([1, 0, 2, 0]).toString("base64"),
      }),
    );
    assert.equal(harness.provider.audio.length, 0);
    await harness.controller.handleMessage(message("finish_input"));
    await harness.controller.handleMessage(
      message("final_transcript", {
        sequence: 0,
        text: "Who owns the finance follow-up, and when is it due?",
        startMs: 0,
        endMs: 900,
      }),
    );
    assert.equal(harness.provider.transcripts.length, 1);
    await harness.controller.handleMessage(
      message("final_transcript", {
        sequence: 1,
        text: "A second partial should never be reasoned over.",
        startMs: 901,
        endMs: 1_000,
      }),
    );
    assert.ok(errorCodes(harness.outbound).includes("final_transcript_already_submitted"));
    assert.equal(harness.provider.transcripts.length, 1);

    harness.provider.providerEvent({
      type: "model.text.completed",
      routeId: harness.routeId,
      at: 2_000,
      text: "Needs input: Who should own the finance follow-up, and when is it due?",
    });
    const question = communications(harness.outbound).at(-1);
    assert.equal(question.event.kind, "clarification");
    assert.equal(question.event.text, "Who should own the finance follow-up, and when is it due?");
    assert.deepEqual(question.event.requestedFields, ["owner", "due_date"]);
  });

  it("does not commit when chat acknowledgement delivery times out", async () => {
    const harness = controllerHarness({ communicationTimeoutMs: 10 });
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const result = await harness.provider.toolCall({
      callId: "call-timeout",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    assert.equal(result.ok, false);
    assert.equal(result.mutationApplied, false);
    assert.equal(result.error, "communication_delivery_timeout");
    assert.deepEqual(harness.controller.snapshot().action.items, []);
  });

  it("cancels an acknowledgement wait on abort without committing", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const execution = harness.provider.toolCall({
      callId: "call-abort",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    await flush();
    harness.setTime(1_710);
    await harness.controller.handleMessage(message("abort"));
    const result = await execution;
    assert.equal(result.ok, false);
    assert.equal(result.error, "aborted");
    assert.equal(harness.provider.abortCalls, 1);
    assert.deepEqual(harness.controller.snapshot().action.items, []);
    assert.equal(harness.outbound.find((value) => value.type === "complete").reason, "aborted");
  });

  it("records premature calls without communication or mutation", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    const result = await harness.provider.toolCall({
      callId: "call-premature",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_400,
    });
    assert.equal(result.error, "premature_call");
    assert.equal(communications(harness.outbound).length, 0);
    assert.equal(harness.controller.snapshot().action.attempts[0].atMs, 1_400);
  });

  it("redacts even unexpectedly repeated secrets in provider events and snapshots", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.provider.providerEvent({
      type: "error",
      error: { message: `Bearer ${harness.credential}` },
      apiKey: harness.credential,
    });
    const serialized = JSON.stringify({
      outbound: harness.outbound,
      snapshot: harness.controller.snapshot(),
    });
    assert.doesNotMatch(serialized, new RegExp(harness.credential));
    assert.match(serialized, /\[REDACTED\]/);
  });

  it("drains a delivered completion receipt and returns bounded final evidence on Stop", async () => {
    const harness = controllerHarness();
    await harness.controller.handleMessage(startMessage(harness.routeId));
    harness.setTime(1_700);
    const executing = harness.provider.toolCall({
      callId: "call-stop",
      name: ACTION_TOOL.name,
      arguments: JSON.stringify(ACTION),
      receivedAt: 1_700,
    });
    await flush();
    const acknowledgement = communications(harness.outbound).at(-1);
    harness.setTime(1_750);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: acknowledgement.eventId,
        visible: true,
        deliveredAtMs: 1_749,
      }),
    );
    await executing;
    const completion = communications(harness.outbound).at(-1);
    harness.setTime(1_800);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: completion.eventId,
        visible: true,
        deliveredAtMs: 1_799,
      }),
    );
    harness.provider.providerEvent({
      type: "model.text.completed",
      routeId: harness.routeId,
      at: 1_801,
      text: "Who should own the finance follow-up, and when is it due?",
    });
    const clarification = communications(harness.outbound).at(-1);
    harness.setTime(1_810);
    await harness.controller.handleMessage(
      message("communication_delivered", {
        eventId: clarification.eventId,
        visible: true,
        deliveredAtMs: 1_809,
      }),
    );
    const stopped = await harness.controller.handleMessage(message("stop"));
    assert.equal(stopped.ok, true);
    assert.equal(harness.provider.stopCalls, 1);
    const complete = harness.outbound.find((value) => value.type === "complete");
    assert.equal(complete.reason, "stopped");
    assert.equal(complete.snapshot.action.counters.mutationsCommitted, 1);
    assert.equal(complete.drain.provider.drained, true);
    assert.equal(complete.drain.communications.drained, true);
    assert.equal(complete.drain.outcome.ready, true);
  });
});

describe("UN-007 action sidecar server boundary", () => {
  it("fixes the loopback endpoint and rejects non-loopback binding before listening", async () => {
    assert.equal(DEFAULT_PORT, 43_127);
    assert.equal(DEFAULT_PATH, "/v1/action");
    await assert.rejects(
      () => createActionSidecarServer({ host: "0.0.0.0", port: 0 }),
      /only to loopback/,
    );
  });

  it("keeps controls ordered while delivery receipts can unblock provider work", () => {
    assert.equal(isOutOfBandMessageType("communication_delivered"), true);
    assert.equal(isOutOfBandMessageType("abort"), true);
    assert.equal(isOutOfBandMessageType("snapshot"), true);
    assert.equal(isOutOfBandMessageType("final_transcript"), false);
    assert.equal(isOutOfBandMessageType("stop"), false);
    assert.equal(isOutOfBandMessageType("audio"), false);
  });

  it("removes robotic state prefixes from provider wording", () => {
    assert.equal(naturalizeProviderText("Done: I created the ticket."), "I created the ticket.");
    assert.equal(
      naturalizeProviderText("needs_input - Which project should I use?"),
      "Which project should I use?",
    );
  });
});
