import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { AssemblyAiClient } from "../../../packages/gateway/src/assemblyai.ts";
import type { HeardWord } from "./align.ts";

/**
 * Narration transcription through the AssemblyAI adapter.
 *
 * Send rendered audio only, never the expected script (that would bias the
 * transcript towards the words we are checking). Uploads are direct binary and
 * capped under the provider's 8 MB limit, with a tighter application cap.
 */

export const MAX_UPLOAD_BYTES = 7_500_000;

export type TranscriptionResult = {
  transcriptId: string;
  text: string;
  words: HeardWord[];
  language: string | null;
  model: string | null;
  audioDurationSeconds: number | null;
  audioSha256: string;
  uploadBytes: number;
  elapsedMs: number;
  raw: unknown;
};

export class TranscriptTooLargeError extends Error {
  readonly bytes: number;

  constructor(bytes: number) {
    super(`Rendered audio segment is ${bytes} bytes, above the ${MAX_UPLOAD_BYTES} byte upload cap.`);
    this.name = "TranscriptTooLargeError";
    this.bytes = bytes;
  }
}

export const transcribeAudioFile = async (
  client: AssemblyAiClient,
  filePath: string,
  options: { models: string[]; pollIntervalMs?: number; timeoutMs?: number },
): Promise<TranscriptionResult> => {
  const startedAt = Date.now();
  const info = await stat(filePath);
  if (info.size > MAX_UPLOAD_BYTES) throw new TranscriptTooLargeError(info.size);
  const bytes = await readFile(filePath);
  const audioSha256 = createHash("sha256").update(bytes).digest("hex");

  const upload = await client.uploadAudio(new Uint8Array(bytes), { contentType: "audio/wav" });
  const created = await client.createTranscript({
    audioUrl: upload.uploadUrl,
    speechModels: options.models,
    punctuate: true,
    formatText: true,
  });
  const done = await client.waitForTranscript(created.id, {
    timeoutMs: options.timeoutMs ?? 600_000,
    pollIntervalMs: options.pollIntervalMs ?? 3_000,
  });

  const rawWords = Array.isArray((done.raw as { words?: unknown }).words)
    ? ((done.raw as { words: Record<string, unknown>[] }).words)
    : [];
  const words: HeardWord[] = rawWords
    .filter((word) => typeof word.text === "string")
    .map((word) => ({
      text: String(word.text),
      start: Number(word.start ?? 0),
      end: Number(word.end ?? 0),
      ...(typeof word.confidence === "number" ? { confidence: word.confidence } : {}),
    }));

  return {
    transcriptId: done.id,
    text: done.text ?? "",
    words,
    language: typeof (done.raw as { language_code?: unknown }).language_code === "string"
      ? String((done.raw as { language_code: string }).language_code)
      : null,
    model: typeof (done.raw as { speech_model?: unknown }).speech_model === "string"
      ? String((done.raw as { speech_model: string }).speech_model)
      : null,
    audioDurationSeconds: done.audioDurationSeconds,
    audioSha256,
    uploadBytes: info.size,
    elapsedMs: Date.now() - startedAt,
    raw: done.raw,
  };
};

export const deleteTranscriptQuietly = async (client: AssemblyAiClient | null, id: string | null): Promise<void> => {
  if (!client || !id) return;
  try {
    await client.deleteTranscript(id);
  } catch {
    /* cleanup is best effort; the cleanup state is recorded by the caller */
  }
};
