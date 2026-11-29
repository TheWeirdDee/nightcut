import assert from "node:assert/strict";
import { test } from "node:test";
import { compareNarration, normalizeForComparison, type HeardWord } from "../src/align.ts";

const words = (text: string, startMs = 0, confidence = 0.95): HeardWord[] => {
  let cursor = startMs;
  return text.split(" ").map((word) => {
    const entry = { text: word, start: cursor, end: cursor + 300, confidence };
    cursor += 320;
    return entry;
  });
};

// Real transcript of take_b_repair.wav from AssemblyAI (transcript d973b597…).
const TAKE_B =
  "AssemblyAI ignores the narration and delivers the file anyway.";
const APPROVED = "Nightcut checks every spoken line against your approved script.";

test("the deliberate wrong take fails against the approved script", () => {
  const result = compareNarration(APPROVED, words(TAKE_B));
  assert.equal(result.status, "FAIL");
  assert.equal(result.reason, "SCRIPT_MISMATCH");
  assert.ok(result.wer > 0.6, `expected a large WER, got ${result.wer}`);
  assert.ok(result.substitutions >= 5);
});

test("the matching line passes", () => {
  const result = compareNarration(APPROVED, words(APPROVED));
  assert.equal(result.status, "PASS");
  assert.equal(result.wer, 0);
});

test("normalisation folds case, punctuation and number words", () => {
  assert.deepEqual(normalizeForComparison("Two, takes!"), ["2", "takes"]);
  const result = compareNarration("Scene two is ready.", words("scene 2 is ready"));
  assert.equal(result.status, "PASS");
});

test("a provider splitting an approved word is not a word error", () => {
  const approved = "Nightcut keeps every finished scene when a render is interrupted.";
  const heard = words("Night Cut keeps every finished scene when a render is interrupted.");
  const result = compareNarration(approved, heard);
  assert.equal(result.status, "PASS");
  assert.equal(result.wer, 0);
});

test("compound merging never absorbs unrelated words", () => {
  const result = compareNarration("Night cut the scene.", words("night cut the scene"));
  assert.equal(result.status, "PASS");
  assert.equal(result.heardTokens.length, 4);
});

test("a missing critical term blocks even when the rest matches", () => {
  const result = compareNarration(
    "Nightcut checks every line with AssemblyAI.",
    words("Nightcut checks every line with something else"),
    { criticalTerms: ["AssemblyAI"] },
  );
  assert.equal(result.status, "FAIL");
  assert.equal(result.reason, "MISSING_CRITICAL_TERM");
  assert.deepEqual(result.missingTerms, ["assemblyai"]);
});

test("silence for a spoken scene is a failure, not a pass", () => {
  const result = compareNarration(APPROVED, []);
  assert.equal(result.status, "FAIL");
  assert.equal(result.reason, "NO_SPEECH");
});

test("low confidence without a large error is uncertain", () => {
  const result = compareNarration("One approved line for the scene.", words("one approved line for the scene", 0, 0.3));
  assert.equal(result.status, "UNCERTAIN");
  assert.equal(result.reason, "LOW_CONFIDENCE");
});

test("alignment reports timestamps for substituted words", () => {
  const result = compareNarration("alpha beta", words("alpha gamma", 1000));
  const substitution = result.ops.find((op) => op.op === "substitute");
  assert.ok(substitution);
  assert.equal(substitution?.startMs, 1320);
});
