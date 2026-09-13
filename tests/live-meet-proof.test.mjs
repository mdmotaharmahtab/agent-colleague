import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import {
  ACCEPTANCE_THRESHOLDS,
  acceptanceTimingBudget,
  browserLaunchPolicy,
  classifyMeetControls,
  evaluateAuthenticationAcceptance,
  evaluateTranscriptAcceptance,
  observedProviderSpeakers,
  parseArgs,
  parseFixtureSupportArtifacts,
  requestMeetingJoin,
  speakerAdmissionTiming,
  validateFixtureManifest,
  validateMeetingUrl,
} from "../tools/meeting-eval/live-meet-proof.mjs";
import {
  ensureBootstrapBrowserClosed,
  parseBootstrapArgs,
} from "../tools/meeting-eval/bootstrap-profile.mjs";

const BASE_ARGS = [
  "--meeting-url",
  "https://meet.google.com/abc-defg-hij",
  "--key-file",
  "secrets/openai_api_key/api_key.txt",
  "--speaker-wav",
  ".local/evidence/conversation.wav",
  "--expected-extension-sha256",
  "a".repeat(64),
  "--output",
  ".local/evidence/result.json",
  "--evidence-mode",
  "diagnostic",
];

describe("persistent real-Meet profile arguments", () => {
  it("accepts two distinct bounded project profiles", () => {
    const result = parseArgs([
      ...BASE_ARGS,
      "--listener-profile",
      "un004-auth-listener",
      "--speaker-profile",
      "un004-auth-speaker",
    ]);
    assert.equal(result["listener-profile"], "un004-auth-listener");
    assert.equal(result["speaker-profile"], "un004-auth-speaker");
    assert.equal(result.engine, "openai");
  });

  it("requires persistent profiles and a manifest for acceptance mode", () => {
    const diagnosticIndex = BASE_ARGS.indexOf("diagnostic");
    const acceptanceBase = BASE_ARGS.with(diagnosticIndex, "acceptance");
    assert.throws(() => parseArgs(acceptanceBase), /both persistent authenticated profiles/);
    const withoutWav = acceptanceBase.filter((_value, index) => ![4, 5].includes(index));
    assert.doesNotThrow(() =>
      parseArgs([
        ...withoutWav,
        "--fixture-manifest",
        ".local/evidence/sprint/manifest.json",
        "--listener-profile",
        "un004-auth-listener",
        "--speaker-profile",
        "un004-auth-speaker",
      ]),
    );
  });

  it("accepts each single-provider production engine and rejects compare shortcuts", () => {
    for (const engine of ["openai", "assemblyai", "deepgram"]) {
      assert.equal(parseArgs([...BASE_ARGS, "--engine", engine]).engine, engine);
    }
    for (const engine of ["compare", "compare-openai", "unknown"]) {
      assert.throws(
        () => parseArgs([...BASE_ARGS, "--engine", engine]),
        /openai, assemblyai, or deepgram/,
      );
    }
  });

  it("rejects shared, unbounded, and traversal-like profiles", () => {
    assert.throws(
      () =>
        parseArgs([
          ...BASE_ARGS,
          "--listener-profile",
          "un004-auth-same",
          "--speaker-profile",
          "un004-auth-same",
        ]),
      /must be distinct/,
    );
    assert.throws(
      () => parseArgs([...BASE_ARGS, "--listener-profile", "un004-../personal"]),
      /bounded un004-/,
    );
    assert.throws(
      () => parseArgs([...BASE_ARGS, "--speaker-profile", "Default"]),
      /bounded un004-/,
    );
  });

  it("requires exactly one legacy WAV or fixture manifest", () => {
    const withoutWav = BASE_ARGS.filter((_value, index) => ![4, 5].includes(index));
    assert.equal(
      parseArgs([...withoutWav, "--fixture-manifest", ".local/evidence/sprint/manifest.json"])[
        "fixture-manifest"
      ],
      ".local/evidence/sprint/manifest.json",
    );
    assert.throws(() => parseArgs(withoutWav), /exactly one/);
    assert.throws(
      () => parseArgs([...BASE_ARGS, "--fixture-manifest", ".local/evidence/sprint/manifest.json"]),
      /exactly one/,
    );
  });
});

describe("one-time authentication bootstrap boundary", () => {
  it("accepts only explicit dedicated roles and project profiles", () => {
    assert.deepEqual(
      parseBootstrapArgs(["--role", "listener", "--profile", "un004-auth-listener"]),
      { role: "listener", profile: "un004-auth-listener" },
    );
    assert.throws(
      () => parseBootstrapArgs(["--role", "host", "--profile", "un004-auth-listener"]),
      /listener or speaker/,
    );
    assert.throws(
      () => parseBootstrapArgs(["--role", "speaker", "--profile", "Default"]),
      /bounded un004-/,
    );
  });

  it("uses exact process identity cleanup and fails closed on uncertainty", async () => {
    const browser = { process: () => ({ pid: 44 }), close: async () => {} };
    const identity = { pid: 44, startTicks: "100" };
    let closeCalls = 0;
    assert.equal(
      await ensureBootstrapBrowserClosed(browser, identity, {
        inspectProcess: async () => ({ alive: true, startTicks: "100" }),
        closeOwnedBrowser: async () => {
          closeCalls++;
          return { processExitVerified: true, disconnect: { resolved: true } };
        },
      }),
      true,
    );
    assert.equal(closeCalls, 1);
    assert.equal(
      await ensureBootstrapBrowserClosed(browser, identity, {
        inspectProcess: async () => ({ alive: null, reason: "unavailable" }),
        closeOwnedBrowser: async () => {
          throw new Error("must not target an uncertain process");
        },
      }),
      false,
    );
  });
});

describe("real Meet admission classification", () => {
  it("recognizes primary and same-account Join here too paths", () => {
    assert.deepEqual(classifyMeetControls(["Join now"], "Ready to join"), {
      joined: false,
      joinAvailable: true,
      alternateJoinAvailable: false,
      blocking: false,
    });
    assert.deepEqual(
      classifyMeetControls(["Switch here", "Other ways to join"], "Already in this call"),
      {
        joined: false,
        joinAvailable: false,
        alternateJoinAvailable: true,
        blocking: false,
      },
    );
    assert.equal(classifyMeetControls(["Leave call"], "In call").joined, true);
  });

  it("expands Other ways to join and chooses Join here too", async () => {
    const dom = new JSDOM(`<!doctype html><body>
      <button aria-label="Turn on microphone">mic</button>
      <button aria-label="Turn on camera">camera</button>
      <button id="primary" aria-label="Join now">Join now</button>
      <button id="other" aria-label="Other ways to join">Other ways to join</button>
      <button id="join" aria-label="Join here too" style="display:none">Join here too</button>
    </body>`);
    dom.window.HTMLElement.prototype.getClientRects = function getClientRects() {
      return this.style.display === "none" ? [] : [{}];
    };
    const prior = {
      document: globalThis.document,
      getComputedStyle: globalThis.getComputedStyle,
      HTMLInputElement: globalThis.HTMLInputElement,
      Event: globalThis.Event,
    };
    globalThis.document = dom.window.document;
    globalThis.getComputedStyle = dom.window.getComputedStyle;
    globalThis.HTMLInputElement = dom.window.HTMLInputElement;
    globalThis.Event = dom.window.Event;
    let joined = false;
    let primaryClicked = false;
    dom.window.document.querySelector("#primary").addEventListener("click", () => {
      primaryClicked = true;
    });
    dom.window.document.querySelector("#other").addEventListener("click", () => {
      dom.window.document.querySelector("#join").style.display = "block";
    });
    dom.window.document.querySelector("#join").addEventListener("click", () => {
      joined = true;
    });
    const page = {
      goto: async () => {},
      evaluate: async (callback, value) => callback(value),
    };
    try {
      const result = await requestMeetingJoin(
        page,
        "speaker",
        "UsefulNote Speaker",
        "https://meet.google.com/abc-defg-hij",
        Date.now() + 5_000,
        { requireAuthenticated: true, requireSameAccountJoin: true },
      );
      assert.equal(result.joinMethod, "same-account-join-here-too");
      assert.equal(joined, true);
      assert.equal(primaryClicked, false);
      assert.equal(result.media.microphoneDesiredState, "on");
    } finally {
      globalThis.document = prior.document;
      globalThis.getComputedStyle = prior.getComputedStyle;
      globalThis.HTMLInputElement = prior.HTMLInputElement;
      globalThis.Event = prior.Event;
      dom.window.close();
    }
  });

  it("keeps explicit Google join blockers authoritative", () => {
    assert.equal(
      classifyMeetControls([], "You can't join this call with this account").blocking,
      true,
    );
  });

  it("accepts authentication only when the second profile uses Join here too", () => {
    const base = {
      listenerPersistentProfile: true,
      speakerPersistentProfile: true,
      listenerGuestNameRequested: false,
      speakerGuestNameRequested: false,
      listenerJoinMethod: "primary",
    };
    assert.equal(
      evaluateAuthenticationAcceptance({
        ...base,
        speakerJoinMethod: "same-account-join-here-too",
      }),
      true,
    );
    for (const speakerJoinMethod of ["primary", "already-joined", null]) {
      assert.equal(evaluateAuthenticationAcceptance({ ...base, speakerJoinMethod }), false);
    }
    assert.equal(
      evaluateAuthenticationAcceptance({
        ...base,
        speakerJoinMethod: "same-account-join-here-too",
        speakerGuestNameRequested: true,
      }),
      false,
    );
  });

  it("bounds a stalled Meet page evaluation", async () => {
    const page = {
      goto: async () => {},
      evaluate: async () => new Promise(() => {}),
    };
    await assert.rejects(
      requestMeetingJoin(
        page,
        "listener",
        "UsefulNote Listener",
        "https://meet.google.com/abc-defg-hij",
        Date.now() + 75,
        { requireAuthenticated: true },
      ),
      /timed out|deadline exceeded/i,
    );
  });
});

describe("echo-free browser launch policy", () => {
  it("mutes only the fake-microphone speaker output", () => {
    const speaker = browserLaunchPolicy({
      role: "speaker",
      mediaPath: "C:/fixture.wav",
      loopMedia: false,
    });
    assert.equal(speaker.localOutputMuted, true);
    assert.ok(speaker.args.includes("--mute-audio"));
    assert.ok(speaker.args.some((arg) => arg.endsWith("fixture.wav%noloop")));
    assert.deepEqual(speaker.ignoreDefaultArgs, []);

    const listener = browserLaunchPolicy({
      role: "listener",
      mediaPath: "C:/silence.wav",
      loopMedia: true,
    });
    assert.equal(listener.localOutputMuted, false);
    assert.ok(!listener.args.includes("--mute-audio"));
    assert.deepEqual(listener.ignoreDefaultArgs, ["--mute-audio"]);
  });
});

describe("realistic conversation fixture binding", () => {
  const valid = {
    schemaVersion: 1,
    fixtureClass: "synthetic-tts-sprint-conversation",
    acceptanceClassification: "diagnostic-input-only",
    audio: {
      path: "meeting.wav",
      sha256: "1".repeat(64),
      byteLength: 1000,
      sampleRate: 48000,
      channels: 1,
      bitsPerSample: 16,
      durationMs: 65000,
    },
    reference: { path: "reference.txt", sha256: "2".repeat(64), byteLength: 500 },
    domainTerms: { path: "domain-terms.json", sha256: "3".repeat(64), byteLength: 80 },
    turns: { path: "turns.json", sha256: "4".repeat(64), byteLength: 500 },
    speakers: { path: "speakers.json", sha256: "5".repeat(64), byteLength: 200 },
  };

  it("accepts a bounded diagnostic conversation manifest", () => {
    assert.deepEqual(validateFixtureManifest(structuredClone(valid)), valid);
  });

  it("rejects acceptance overclaim and audio that exceeds the provider window", () => {
    assert.throws(
      () => validateFixtureManifest({ ...structuredClone(valid), acceptanceClassification: "e2e" }),
      /diagnostic input only/,
    );
    const overlong = structuredClone(valid);
    overlong.audio.durationMs = 73000;
    assert.throws(() => validateFixtureManifest(overlong), /provider bound/);
  });
});

describe("acceptance timing and transcript quality", () => {
  it("accepts the longest declared sprint fixture with an explicit stop margin", () => {
    const budget = acceptanceTimingBudget(72_000);
    assert.equal(budget.requiredMs, 116_000);
    assert.equal(budget.marginMs, 1_000);
    assert.throws(() => acceptanceTimingBudget(73_000), /provider work deadline/);
  });

  it("requires observed admission before the first possible speech sample", () => {
    assert.deepEqual(
      speakerAdmissionTiming({
        navigationStartedAt: 1_000,
        joinedAt: 20_000,
        leadingSilenceMs: 20_000,
      }),
      { earliestSpeechOnsetAt: 21_000, joinMarginMs: 1_000, passed: true },
    );
    assert.throws(
      () =>
        speakerAdmissionTiming({
          navigationStartedAt: 1_000,
          joinedAt: 21_001,
          leadingSilenceMs: 20_000,
        }),
      /first possible speech sample/,
    );
  });

  it("requires accurate visible text, bounded echo, terms, and multiple speakers", () => {
    const reference = "Halberd fixes quorum drift on March eleventh with forty two checks";
    const passing = evaluateTranscriptAcceptance({
      reference,
      finalText: reference,
      renderedText: `[assemblyai participant unknown] ${reference}`,
      domainTerms: ["Halberd", "quorum drift", "March eleventh"],
      observedSpeakers: ["A", "B"],
      expectedSpeakerCount: 4,
    });
    assert.equal(passing.passed, true);
    assert.deepEqual(
      passing.checks,
      Object.fromEntries(Object.keys(passing.checks).map((key) => [key, true])),
    );
    assert.equal(passing.thresholds, ACCEPTANCE_THRESHOLDS);

    const noUi = evaluateTranscriptAcceptance({
      reference,
      finalText: reference,
      renderedText: "",
      domainTerms: ["Halberd"],
      observedSpeakers: ["A", "B"],
      expectedSpeakerCount: 4,
    });
    assert.equal(noUi.checks.renderedTextNonEmpty, false);
    assert.equal(noUi.passed, false);

    const echoed = evaluateTranscriptAcceptance({
      reference,
      finalText: `${reference} ${reference}`,
      renderedText: `${reference} ${reference}`,
      domainTerms: ["Halberd"],
      observedSpeakers: ["A", "B"],
      expectedSpeakerCount: 4,
    });
    assert.equal(echoed.checks.echoUpperBound, false);
    assert.equal(echoed.passed, false);

    const unknownSpeakers = evaluateTranscriptAcceptance({
      reference,
      finalText: reference,
      renderedText: reference,
      domainTerms: ["Halberd"],
      observedSpeakers: [],
      expectedSpeakerCount: 4,
    });
    assert.equal(unknownSpeakers.checks.speakerCoverage, false);
    assert.equal(unknownSpeakers.passed, false);
  });

  it("binds turn text to known speaker artifacts and collects normalized provider speakers", () => {
    const turns = [
      { id: "t1", speaker: "S1", startMs: 0, text: "first turn" },
      { id: "t2", speaker: "S2", startMs: 500, text: "second turn" },
    ];
    const speakers = [{ id: "S1" }, { id: "S2" }];
    assert.deepEqual(
      parseFixtureSupportArtifacts(
        Buffer.from(JSON.stringify(turns)),
        Buffer.from(JSON.stringify(speakers)),
        "first turn second turn",
      ),
      {
        expectedSpeakerCount: 2,
        expectedTurnCount: 2,
        speakerIds: ["S1", "S2"],
        turnIds: ["t1", "t2"],
      },
    );
    assert.throws(
      () =>
        parseFixtureSupportArtifacts(
          Buffer.from(JSON.stringify([{ ...turns[0], speaker: "missing" }, turns[1]])),
          Buffer.from(JSON.stringify(speakers)),
          "first turn second turn",
        ),
      /known speakers/,
    );
    assert.deepEqual(
      observedProviderSpeakers({
        segments: [
          { speaker: 0, speakerSegments: [{ speaker: 0 }, { speaker: 1 }] },
          {
            speaker: " PENDING ",
            providerSpeakerId: "unknown",
            participant: { providerSpeakerId: "B" },
            speakerSegments: [{ speaker: "UNKNOWN" }, { speaker: "pending" }],
          },
        ],
      }),
      ["0", "1", "B"],
    );
  });
});

describe("meeting identity boundary", () => {
  it("accepts only exact Google Meet code URLs", () => {
    assert.equal(
      validateMeetingUrl("https://meet.google.com/abc-defg-hij").meetingCode,
      "abc-defg-hij",
    );
    for (const value of [
      "https://meet.google.com/abc-defg-hij?authuser=0",
      "https://example.com/abc-defg-hij",
      "https://meet.google.com/new",
    ]) {
      assert.throws(() => validateMeetingUrl(value), /exact Google Meet code URL/);
    }
  });
});
