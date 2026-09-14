import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { encodePcm16MonoWav } from "./generate-sprint-fixture.mjs";

function fail(message) {
  throw new Error(message);
}

function projectEvidencePath(value, label) {
  if (typeof value !== "string" || !value) fail(`${label} is required`);
  const root = process.cwd();
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute).replaceAll("\\", "/");
  if (relative.startsWith("../") || !relative.startsWith(".local/evidence/")) {
    fail(`${label} must stay under .local/evidence`);
  }
  return { absolute, relative };
}

function args(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || !value) fail("Arguments must be --name value pairs");
    values[key.slice(2)] = value;
  }
  return values;
}

const options = args(process.argv.slice(2));
const input = projectEvidencePath(options.input, "input");
const output = projectEvidencePath(options.output, "output");
const sampleRate = Number(options["sample-rate"]);
const tailSeconds = Number(options["tail-seconds"] || 0);
if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
  fail("sample-rate must be an integer from 8000 through 96000");
}
if (!Number.isFinite(tailSeconds) || tailSeconds < 0 || tailSeconds > 600) {
  fail("tail-seconds must be from 0 through 600");
}

const pcm = await readFile(input.absolute);
if (!pcm.byteLength || pcm.byteLength % 2 !== 0) fail("input must be PCM16LE bytes");
const availableSamples = pcm.byteLength / 2;
const selectedSamples = tailSeconds
  ? Math.min(availableSamples, Math.round(tailSeconds * sampleRate))
  : availableSamples;
const startByte = (availableSamples - selectedSamples) * 2;
const samples = new Int16Array(selectedSamples);
for (let index = 0; index < selectedSamples; index += 1) {
  samples[index] = pcm.readInt16LE(startByte + index * 2);
}
const wav = encodePcm16MonoWav(sampleRate, samples);
await writeFile(output.absolute, wav, { flag: "wx" });
process.stdout.write(
  `${JSON.stringify({
    input: input.relative,
    inputSha256: createHash("sha256").update(pcm).digest("hex"),
    output: output.relative,
    outputSha256: createHash("sha256").update(wav).digest("hex"),
    sampleRate,
    selectedSamples,
    durationMs: Math.round((selectedSamples * 1000) / sampleRate),
  })}\n`,
);
