import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  LISTENING_PROMPT,
  SCORE_DIMENSIONS,
  checkAudioListeningQa,
  evaluateAudioListeningQa,
  parseCliArgs,
} from "../tools/meeting-eval/audio-listening-qa.mjs";

function wavBytes({ sampleRate = 16000, durationMs = 1000 } = {}) {
  const samples = Math.round((sampleRate * durationMs) / 1000);
  const output = Buffer.alloc(44 + samples * 2);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(output.length - 8, 4);
  output.write("WAVE", 8, "ascii");
  output.write("fmt ", 12, "ascii");
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36, "ascii");
  output.writeUInt32LE(samples * 2, 40);
  return output;
}

function assessment(acceptableAsRealOfficeMeeting) {
  return {
    scores: Object.fromEntries(
      SCORE_DIMENSIONS.map((dimension, index) => [
        dimension,
        { score: index % 10, description: `Audible ${dimension} assessment.` },
      ]),
    ),
    timestampedExamples: [
      { timestampMs: 50, dimension: "turnSpacing", observation: "First audible example." },
      { timestampMs: 400, dimension: "prosody", observation: "Second audible example." },
      { timestampMs: 800, dimension: "pacing", observation: "Third audible example." },
    ],
    aliasAddressing: {
      observedAlias: "John",
      directlyAddressed: true,
      description: "The alias is audible in a direct request.",
    },
    criticalFailures: acceptableAsRealOfficeMeeting ? [] : ["The turns sound concatenated."],
    acceptableAsRealOfficeMeeting,
    verdictReason: acceptableAsRealOfficeMeeting
      ? "The recording sounds like an office meeting."
      : "The recording sounds staged.",
    audioEvidenceBasis: "The assessment uses audible timing and voice delivery across the WAV.",
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "usefulnote-listening-qa-"));
  const audioPath = join(root, "fixture.wav");
  const credentialPath = join(root, "api-key.txt");
  const evidenceRoot = join(root, "evidence");
  const wav = wavBytes();
  await Promise.all([writeFile(audioPath, wav), writeFile(credentialPath, "test-secret\n")]);
  return { root, audioPath, credentialPath, evidenceRoot, wav };
}

describe("audio listening QA", () => {
  it("sends the actual WAV once and writes a private hash-bound perceptual result", async () => {
    const item = await fixture();
    const calls = [];
    const clock = [new Date("2026-09-13T20:00:00.000Z"), new Date("2026-09-13T20:00:02.250Z")];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                finishReason: "STOP",
                content: { parts: [{ text: JSON.stringify(assessment(false)) }] },
              },
            ],
            usageMetadata: { promptTokenCount: 100, totalTokenCount: 200, secret: "no" },
          };
        },
      };
    };

    const { record, outputPath } = await evaluateAudioListeningQa({
      audioPath: item.audioPath,
      projectRoot: item.root,
      evidenceRoot: item.evidenceRoot,
      credentialPath: item.credentialPath,
      fetchImpl,
      now: () => clock.shift(),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("gemini-3.8-flash:generateContent");
    expect(calls[0].options.headers["x-goog-api-key"]).toBe("test-secret");
    const body = JSON.parse(calls[0].options.body);
    expect(body.contents[0].parts[0].text).toBe(LISTENING_PROMPT);
    expect(Buffer.from(body.contents[0].parts[1].inlineData.data, "base64")).toEqual(item.wav);
    expect(body.contents[0].parts[1].inlineData.mimeType).toBe("audio/wav");

    const expectedHash = createHash("sha256").update(item.wav).digest("hex");
    expect(record.audio).toMatchObject({
      sha256: expectedHash,
      byteLength: item.wav.length,
      durationMs: 1000,
    });
    expect(record.response.latencyMs).toBe(2250);
    expect(record.assessment.acceptableAsRealOfficeMeeting).toBe(false);
    expect(record.response.usageMetadata).toEqual({ promptTokenCount: 100, totalTokenCount: 200 });
    const persisted = await readFile(outputPath, "utf8");
    expect(persisted).not.toContain("test-secret");
    expect(JSON.parse(persisted)).toEqual(record);
  });

  it("passes check only for the exact WAV hash with a true listening verdict", async () => {
    const item = await fixture();
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: JSON.stringify(assessment(true)) }] } }],
        };
      },
    });
    await evaluateAudioListeningQa({
      audioPath: item.audioPath,
      projectRoot: item.root,
      evidenceRoot: item.evidenceRoot,
      credentialPath: item.credentialPath,
      fetchImpl,
    });
    await expect(
      checkAudioListeningQa({
        audioPath: item.audioPath,
        projectRoot: item.root,
        evidenceRoot: item.evidenceRoot,
      }),
    ).resolves.toMatchObject({ ok: true, acceptableAsRealOfficeMeeting: true });

    const changedPath = join(item.root, "changed.wav");
    await writeFile(changedPath, wavBytes({ durationMs: 900 }));
    await expect(
      checkAudioListeningQa({
        audioPath: changedPath,
        projectRoot: item.root,
        evidenceRoot: item.evidenceRoot,
      }),
    ).rejects.toThrow("No hash-matching listening QA exists");
  });

  it("fails check when the exact audio was audibly rejected or has no listening QA", async () => {
    const item = await fixture();
    await mkdir(item.evidenceRoot, { recursive: true });
    await expect(
      checkAudioListeningQa({
        audioPath: item.audioPath,
        projectRoot: item.root,
        evidenceRoot: item.evidenceRoot,
      }),
    ).rejects.toThrow("No hash-matching listening QA exists");

    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: JSON.stringify(assessment(false)) }] } }],
        };
      },
    });
    await evaluateAudioListeningQa({
      audioPath: item.audioPath,
      projectRoot: item.root,
      evidenceRoot: item.evidenceRoot,
      credentialPath: item.credentialPath,
      fetchImpl,
    });
    await expect(
      checkAudioListeningQa({
        audioPath: item.audioPath,
        projectRoot: item.root,
        evidenceRoot: item.evidenceRoot,
      }),
    ).rejects.toThrow("Listening QA rejected audio");
  });

  it("parses bounded evaluate and check CLI contracts", () => {
    expect(parseCliArgs(["evaluate", "--audio", "sample.wav", "--model", "model-a"])).toEqual({
      mode: "evaluate",
      audioPath: "sample.wav",
      model: "model-a",
    });
    expect(parseCliArgs(["check", "--audio", "sample.wav"])).toEqual({
      mode: "check",
      audioPath: "sample.wav",
    });
    expect(() => parseCliArgs(["check", "--audio", "sample.wav", "--credential", "x"])).toThrow(
      "check mode does not read credentials",
    );
  });
});
