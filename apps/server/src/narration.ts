import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { AssemblyAiClient } from "../../../packages/gateway/src/assemblyai.ts";
import { GatewayError, sleep } from "../../../packages/gateway/src/http.ts";
import type { HeardWord } from "./align.ts";
import { MAX_SPEECH_BYTES } from "./media.ts";

/**
 * Narration transcription through the AssemblyAI adapter.
 *
 * Send rendered audio only, never the expected script (that would bias the
 * transcript towards the words we are checking). Uploads are direct binary and
 * capped under the provider's 8 MB limit, with a tighter application cap.
 */

export const MAX_UPLOAD_BYTES = MAX_SPEECH_BYTES;

/**
 * A 429 means the request was refused, so repeating it cannot double-bill. Other
 * failures of a POST have an unknown outcome and are never repeated here.
 */
const retryWhenRateLimited = async <T>(call: () => Promise<T>, attempts = 3): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof GatewayError) || error.status !== 429 || attempt >= attempts) throw error;
      await sleep(Math.min(60, error.retryAfterSeconds ?? attempt * 5) * 1000);
    }
  }
};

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
  options: { models: string[]; contentType?: string; pollIntervalMs?: number; timeoutMs?: number },
): Promise<TranscriptionResult> => {
  const startedAt = Date.now();
  const info = await stat(filePath);
  if (info.size > MAX_UPLOAD_BYTES) throw new TranscriptTooLargeError(info.size);
  const bytes = await readFile(filePath);
  const audioSha256 = createHash("sha256").update(bytes).digest("hex");

  const upload = await retryWhenRateLimited(() =>
    client.uploadAudio(new Uint8Array(bytes), { contentType: options.contentType ?? "audio/wav" }),
  );
  const created = await retryWhenRateLimited(() =>
    client.createTranscript({
      audioUrl: upload.uploadUrl,
      speechModels: options.models,
      punctuate: true,
      formatText: true,
    }),
  );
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

/** Asks the provider to delete a transcript. Returns false when it could not be confirmed. */
export const deleteTranscriptQuietly = async (client: AssemblyAiClient | null, id: string | null): Promise<boolean> => {
  if (!client || !id) return false;
  try {
    await client.deleteTranscript(id);
    return true;
  } catch {
    /* cleanup is best effort; the caller records whether it was confirmed */
    return false;
  }
};
