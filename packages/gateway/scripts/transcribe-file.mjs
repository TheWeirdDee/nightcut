#!/usr/bin/env node
/**
 * One-shot real transcription. No fixture, no simulated response.
 *
 *   node --env-file=.env packages/gateway/scripts/transcribe-file.mjs <audio> [--keep]
 *
 * Transport: the Sprites `assemblyai` connector when one is authorized for this
 * Sprite, otherwise the owner key from ASSEMBLYAI_API_KEY (direct). The script
 * says which one it used. The transcript is deleted unless --keep is passed.
 *
 * Prints one JSON object on stdout with the word timings, so the caller can diff
 * it against an approved script.
 */
import { readFile, writeFile } from "node:fs/promises";
import { listConnections } from "../src/discovery.ts";
import { createAssemblyAiClient, DEFAULT_SPEECH_MODELS } from "../src/assemblyai.ts";

const args = process.argv.slice(2);
const audioPath = args.find((arg) => !arg.startsWith("--"));
const keep = args.includes("--keep");
const srtPath = (() => {
  const index = args.indexOf("--srt");
  return index === -1 ? null : args[index + 1];
})();

if (!audioPath) {
  console.error("usage: transcribe-file.mjs <audio> [--keep] [--srt out.srt]");
  process.exit(2);
}

// Gateway discovery only works from inside an authorized Sprite; outside one it
// is documented to return 401. That is not a transcription failure, so fall
// through to the direct transport instead of aborting.
let connections = [];
let discovery = "ok";
try {
  connections = await listConnections();
} catch (error) {
  discovery = error?.status === 401 ? "unauthorized-outside-sprite" : `failed:${error?.message ?? error}`;
}
const connector = connections.find((connection) => connection.provider === "assemblyai");
const apiKey = process.env.ASSEMBLYAI_API_KEY?.trim() || null;

let client;
let transport;
if (connector) {
  client = createAssemblyAiClient({ baseUrl: connector.gatewayBaseUrl });
  transport = { kind: "gateway", connection: connector.id };
} else if (apiKey) {
  client = createAssemblyAiClient({ apiKey });
  transport = { kind: "direct", connection: null };
} else {
  console.error("No AssemblyAI transport: no authorized connector and no ASSEMBLYAI_API_KEY.");
  process.exit(3);
}

const bytes = await readFile(audioPath);
const startedAt = Date.now();
const upload = await client.uploadAudio(new Uint8Array(bytes), { contentType: "audio/wav" });
const created = await client.createTranscript({
  audioUrl: upload.uploadUrl,
  speechModels: DEFAULT_SPEECH_MODELS,
  punctuate: true,
  formatText: true,
});
const done = await client.waitForTranscript(created.id, { timeoutMs: 240_000, pollIntervalMs: 3_000 });

const words = Array.isArray(done.raw?.words)
  ? done.raw.words.map((word) => ({
      text: word.text,
      start: word.start,
      end: word.end,
      confidence: word.confidence,
    }))
  : [];

if (srtPath) {
  const stamp = (ms) => {
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    const seconds = Math.floor((ms % 60_000) / 1000);
    const millis = Math.floor(ms % 1000);
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
  };
  const cues = [];
  let cue = [];
  let cueEnd = 0;
  for (const word of words) {
    if (cue.length > 0 && word.end - cue[0].start > 4_000) {
      cues.push([cue[0].start, cueEnd, cue.map((w) => w.text).join(" ")]);
      cue = [];
    }
    cue.push(word);
    cueEnd = word.end;
  }
  if (cue.length > 0) cues.push([cue[0].start, cueEnd, cue.map((w) => w.text).join(" ")]);
  const srt = cues
    .map(([start, end, text], index) => `${index + 1}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`)
    .join("\n");
  await writeFile(srtPath, srt, "utf8");
}

if (!keep) {
  await client.deleteTranscript(done.id);
}

process.stdout.write(
  `${JSON.stringify(
    {
      transport,
      discovery,
      audioPath,
      bytes: bytes.byteLength,
      transcriptId: done.id,
      deleted: !keep,
      model: done.raw?.speech_model ?? null,
      language: done.raw?.language_code ?? null,
      status: done.status,
      audioDurationSeconds: done.audioDurationSeconds,
      text: done.text,
      words,
      elapsedMs: Date.now() - startedAt,
    },
    null,
    2,
  )}\n`,
);
