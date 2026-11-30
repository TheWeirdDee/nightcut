import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareNarration } from "../src/align.ts";
import { redact } from "../src/errors.ts";
import { startSpriteHold, type HoldStatus } from "../src/hold.ts";
import { extractSpeechAudio, runProcess } from "../src/media.ts";
import { buildSrt } from "../src/report.ts";
import { extractCriticalTerms } from "../src/pipeline.ts";
import { createAssemblyAiClient } from "../../../packages/gateway/src/assemblyai.ts";
import { buildProps, PropsRejectedError, type PropPlan } from "../../../renderer/src/adapter.ts";
import { hasFfmpeg } from "./support.ts";

const heard = (text: string) => text.split(" ").map((word, index) => ({ text: word, start: index * 300, end: index * 300 + 250, confidence: 0.99 }));

test("one changed word never passes, and only a doubted one is uncertain", () => {
  const approved = "Nightcut keeps every finished scene when a render is interrupted.";
  for (const line of [
    "Nightcut keeps every finished scene when a render is not interrupted.",
    "Nightcut keeps no finished scene when a render is interrupted.",
    "Nightcut keeps every finished scene when a render is.",
  ]) {
    assert.equal(compareNarration(approved, heard(line)).status, "FAIL", line);
  }
  const doubted = heard("Nightcut keeps every finished scene when the render is interrupted.").map((word) =>
    word.text === "the" ? { ...word, confidence: 0.4 } : word,
  );
  assert.equal(compareNarration(approved, doubted).status, "UNCERTAIN");
});

test("captions stay within two lines of 42 characters", () => {
  const srt = buildSrt(heard("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen"));
  for (const cue of srt.trim().split("\n\n")) {
    const lines = cue.split("\n").slice(2);
    assert.ok(lines.length <= 2 && lines.every((line) => line.length <= 42), cue);
  }
  assert.ok(srt.includes("eighteen"));
});

test("numbers and punctuation compare as spoken", () => {
  assert.equal(compareNarration("It costs twenty one dollars.", heard("It costs 21 dollars.")).wer, 0);
  assert.equal(compareNarration("It costs 21 dollars.", heard("It costs twenty one dollars.")).wer, 0);
  assert.equal(compareNarration("It costs twenty-one dollars.", heard("It costs 21 dollars.")).wer, 0);
  assert.equal(compareNarration("We sold 1,000 seats.", heard("We sold 1,000 seats.")).wer, 0);
  assert.equal(compareNarration("Call the constructor.", heard("Call the constructor.")).wer, 0);
  assert.notEqual(compareNarration("It costs 21 dollars.", heard("It costs 20 dollars.")).status, "PASS");
});

test("glossary terms are critical only where the approved line says them", () => {
  const terms = extractCriticalTerms("the sprite keeps working", ["Sprite", "AssemblyAI"]);
  assert.deepEqual(terms, ["Sprite"]);
  const result = compareNarration("the sprite keeps working", heard("the spite keeps working"), { criticalTerms: terms });
  assert.equal(result.status, "FAIL");
});

test("redaction removes credentials and directory paths", () => {
  const text = redact("Authorization: Bearer abc123 failed in /home/sprite/nightcut/data/x.mp4 api_key=zzz");
  assert.ok(!text.includes("abc123") && !text.includes("zzz") && !text.includes("/home/sprite"), text);
  assert.ok(text.includes("x.mp4"));
});

const plan = (take: string, declared: string[] = ["take_a", "take_b"]): PropPlan => ({
  baseProps: { title: "t" },
  scenePlan: [{ id: "s", label: "S", body: "b", startFrame: 0, endFrame: 10, bindingKey: "k", approvedAssetIds: ["take_a", "take_c"] }],
  narrationBindings: { k: take },
  declaredAssetIds: declared,
});

test("the render adapter refuses unapproved and undeclared takes", () => {
  assert.equal(buildProps(plan("take_a")).scenes[0]!.narrationAssetId, "take_a");
  for (const [input, code] of [
    [plan("take_b"), "TAKE_NOT_APPROVED"],
    [plan("take_c"), "TAKE_NOT_DECLARED"],
    [{ ...plan("take_a"), narrationBindings: { other: "take_a" } }, "BINDING_UNKNOWN"],
    [{ ...plan("take_a"), narrationBindings: {} }, "TAKE_UNBOUND"],
  ] as const) {
    assert.throws(() => buildProps(input), (error) => error instanceof PropsRejectedError && error.code === code, code);
  }
});

test("the Sprite hold creates, refreshes and releases its task", async () => {
  const calls: string[] = [];
  const statuses: HoldStatus[] = [];
  const hold = await startSpriteHold({
    jobId: "job_abc",
    refreshMs: 5,
    transport: async (method, path) => {
      calls.push(`${method} ${path}`);
      return 200;
    },
    onStatus: (status) => statuses.push(status),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await hold.release();
  assert.equal(calls[0], "POST /v1/tasks");
  assert.ok(calls.includes("PUT /v1/tasks/nightcut-job-abc"));
  assert.equal(calls.at(-1), "DELETE /v1/tasks/nightcut-job-abc");
  assert.deepEqual(statuses, ["active", "released"]);
});

test("a hold failure is reported and never throws", async () => {
  const statuses: HoldStatus[] = [];
  const hold = await startSpriteHold({
    jobId: "job_abc",
    transport: async () => {
      throw new Error("socket closed");
    },
    onStatus: (status) => statuses.push(status),
  });
  await hold.release();
  assert.deepEqual(statuses, ["failed"]);
});

test("transcript polling retries transient failures", async () => {
  const responses = [503, 429, 200];
  const client = createAssemblyAiClient({
    apiKey: "test",
    wait: async () => {},
    fetchImpl: async () => {
      const status = responses.shift()!;
      return new Response(status === 200 ? JSON.stringify({ id: "t1", status: "completed", text: "ok" }) : "busy", { status });
    },
  });
  assert.equal((await client.waitForTranscript("t1")).text, "ok");
});

test("speech audio over the upload cap is compressed", { skip: !hasFfmpeg }, async () => {
  const root = mkdtempSync(join(tmpdir(), "nightcut-audio-"));
  const config = { ffmpeg: process.env.NIGHTCUT_FFMPEG ?? "ffmpeg", ffprobe: process.env.NIGHTCUT_FFPROBE ?? "ffprobe" };
  try {
    const source = join(root, "tone.wav");
    await runProcess(config.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=20", source]);
    const small = await extractSpeechAudio(source, join(root, "small.wav"), config);
    assert.equal(small.contentType, "audio/wav");
    const capped = await extractSpeechAudio(source, join(root, "capped.wav"), config, 200_000);
    assert.equal(capped.contentType, "audio/mpeg");
    assert.ok(capped.bytes < 200_000, String(capped.bytes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a zip whose receiver closes mid-stream stops instead of waiting forever", async () => {
  const { Writable } = await import("node:stream");
  const { writeZip, ZipAbortedError } = await import("../src/zip.ts");
  // A receiver that never reads: the first large write fills its buffer.
  const stalled = new Writable({ highWaterMark: 16, write: () => undefined });
  const writing = writeZip(stalled, [{ name: "big.bin", data: Buffer.alloc(1024 * 1024) }]);
  setTimeout(() => stalled.destroy(), 20);
  await assert.rejects(writing, ZipAbortedError);
});
