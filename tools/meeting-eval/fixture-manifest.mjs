// Checks the manifest written next to a generated conversation fixture: the
// audio, reference text, domain terms, turns and speakers files it lists, and
// that the audio fits the speech provider's session length once the speaker
// tab's lead and tail silence are added.

const PROVIDER_ABSOLUTE_MS = 120_000;
const SPEAKER_LEAD_SILENCE_MS = 45_000;
const SPEAKER_TAIL_SILENCE_MS = 2_000;

function fail(message) {
  throw new Error(message);
}

export function validateFixtureManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Fixture manifest must be an object");
  }
  if (value.schemaVersion !== 1) fail("Fixture manifest schemaVersion must be 1");
  if (value.acceptanceClassification !== "diagnostic-input-only") {
    fail("Fixture manifest must classify generated audio as diagnostic input only");
  }
  if (typeof value.fixtureClass !== "string" || !value.fixtureClass.includes("conversation")) {
    fail("Fixture manifest must identify a conversation fixture");
  }
  const validateFile = (record, label) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      fail(`${label} manifest record is required`);
    }
    if (typeof record.path !== "string" || !record.path) fail(`${label} path is required`);
    if (!/^[a-f0-9]{64}$/.test(record.sha256 || "")) fail(`${label} SHA-256 is invalid`);
    if (!Number.isSafeInteger(record.byteLength) || record.byteLength < 1) {
      fail(`${label} byteLength is invalid`);
    }
  };
  validateFile(value.audio, "Audio");
  validateFile(value.reference, "Reference");
  validateFile(value.domainTerms, "Domain terms");
  validateFile(value.turns, "Turns");
  validateFile(value.speakers, "Speakers");
  if (
    value.audio.channels !== 1 ||
    value.audio.bitsPerSample !== 16 ||
    !Number.isSafeInteger(value.audio.sampleRate) ||
    value.audio.sampleRate < 8_000 ||
    value.audio.sampleRate > 48_000 ||
    typeof value.audio.durationMs !== "number" ||
    !Number.isFinite(value.audio.durationMs) ||
    value.audio.durationMs <= 0 ||
    value.audio.durationMs + SPEAKER_LEAD_SILENCE_MS + SPEAKER_TAIL_SILENCE_MS >=
      PROVIDER_ABSOLUTE_MS
  ) {
    fail("Fixture audio format or duration is outside the real-Meet provider bound");
  }
  return value;
}
