import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HeardWord } from "./align.ts";
import { sha256 } from "./db.ts";
import { NightcutError } from "./errors.ts";
import type { TranscriptionResult } from "./narration.ts";

/**
 * Simulated provider mode, for demonstrating the workflow without paid services.
 *
 * Nothing here listens to audio. The words come from a fixture that records what
 * each bundled sample take was scripted to say, and the timings are spread evenly
 * across the take. Every record, screen and report produced from it says so, and
 * a narration result from it is never reported as a PASS. The real connector
 * integration is untouched and is what a live brief uses.
 */

export type ProviderMode = "live" | "simulated";

export const SIMULATED_NOTICE =
  "SIMULATED PROVIDER: no speech recognition ran and no model was called. Transcript words and caption timings come from a fixture describing the bundled sample takes, so narration results do not verify the audio. Rendering, media checks, assembly and delivery are real.";

export const SIMULATED_MODEL = "simulated-fixture";

/** One take as it sits on the timeline of the audio being "transcribed". */
export type SimulatedSegment = { assetId: string; assetSha256: string; startMs: number; durationMs: number };

type Fixture = { takes: Record<string, { sha256: string; speechMs: number; text: string }> };

export const simulatedTranscript = async (
  sampleProjectDir: string,
  segments: SimulatedSegment[],
): Promise<TranscriptionResult> => {
  const fixture = JSON.parse(await readFile(join(sampleProjectDir, "simulated-transcripts.json"), "utf8")) as Fixture;
  const words: HeardWord[] = segments.flatMap((segment) => {
    const take = Object.hasOwn(fixture.takes, segment.assetId) ? fixture.takes[segment.assetId] : undefined;
    if (!take || take.sha256 !== segment.assetSha256) {
      throw new NightcutError("UNSUPPORTED_PROJECT", {
        message: `Simulated mode only covers the bundled sample takes; there is no fixture for ${segment.assetId}.`,
      });
    }
    const tokens = take.text.split(" ");
    const step = Math.min(take.speechMs, segment.durationMs) / tokens.length;
    return tokens.map((text, index) => ({
      text,
      start: Math.round(segment.startMs + index * step),
      end: Math.round(segment.startMs + (index + 1) * step) - 1,
    }));
  });
  const text = words.map((word) => word.text).join(" ");
  const digest = sha256(JSON.stringify(segments));
  return {
    transcriptId: `simulated-${digest.slice(0, 12)}`,
    text,
    words,
    language: "en",
    model: SIMULATED_MODEL,
    audioDurationSeconds: null,
    audioSha256: digest,
    uploadBytes: 0,
    elapsedMs: 0,
    raw: { simulated: true },
  };
};
