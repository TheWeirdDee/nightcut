import { spawn } from "node:child_process";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { mkdir } from "node:fs/promises";

/**
 * Media inspection and assembly with the real FFmpeg/FFprobe binaries.
 *
 * Nothing here trusts a container duration: frame counts come from
 * `-count_frames` and the whole file is decoded with `-xerror`. Argument arrays
 * only — no shell, no user-controlled flags.
 */

export type ProcessResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
};

export const runProcess = (
  command: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; input?: string } = {},
): Promise<ProcessResult> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 120_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut, elapsedMs: Date.now() - startedAt });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, elapsedMs: Date.now() - startedAt });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });

export type MediaProbe = {
  format: { durationSeconds: number | null; sizeBytes: number; formatName: string; bitRate: number | null };
  video: {
    codec: string;
    width: number;
    height: number;
    pixelFormat: string;
    fps: string;
    fpsValue: number | null;
    frameCount: number | null;
    durationSeconds: number | null;
  } | null;
  audio: {
    codec: string;
    sampleRate: number;
    channels: number;
    durationSeconds: number | null;
  } | null;
  raw: unknown;
};

export type MediaConfig = { ffmpeg: string; ffprobe: string };

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const ratioToNumber = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const [num, den] = value.split("/").map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return (num as number) / (den as number);
};

export const probeMedia = async (file: string, config: MediaConfig): Promise<MediaProbe> => {
  const result = await runProcess(
    config.ffprobe,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-count_frames", file],
    { timeoutMs: 120_000 },
  );
  if (result.code !== 0) {
    throw new Error(`ffprobe failed (exit ${String(result.code)}): ${result.stderr.slice(0, 800)}`);
  }
  const parsed = JSON.parse(result.stdout) as {
    format?: Record<string, unknown>;
    streams?: Record<string, unknown>[];
  };
  const streams = parsed.streams ?? [];
  const videoStream = streams.find((stream) => stream.codec_type === "video");
  const audioStream = streams.find((stream) => stream.codec_type === "audio");
  const format = parsed.format ?? {};

  return {
    format: {
      durationSeconds: asNumber(Number(format.duration)) ?? null,
      sizeBytes: asNumber(Number(format.size)) ?? 0,
      formatName: typeof format.format_name === "string" ? format.format_name : "",
      bitRate: asNumber(Number(format.bit_rate)) ?? null,
    },
    video: videoStream
      ? {
          codec: String(videoStream.codec_name ?? ""),
          width: Number(videoStream.width ?? 0),
          height: Number(videoStream.height ?? 0),
          pixelFormat: String(videoStream.pix_fmt ?? ""),
          fps: String(videoStream.r_frame_rate ?? videoStream.avg_frame_rate ?? ""),
          fpsValue: ratioToNumber(videoStream.r_frame_rate ?? videoStream.avg_frame_rate),
          frameCount: asNumber(Number(videoStream.nb_read_frames ?? videoStream.nb_frames)) ?? null,
          durationSeconds: asNumber(Number(videoStream.duration)) ?? null,
        }
      : null,
    audio: audioStream
      ? {
          codec: String(audioStream.codec_name ?? ""),
          sampleRate: Number(audioStream.sample_rate ?? 0),
          channels: Number(audioStream.channels ?? 0),
          durationSeconds: asNumber(Number(audioStream.duration)) ?? null,
        }
      : null,
    raw: parsed,
  };
};

export type DecodeResult = { ok: boolean; errors: string[]; elapsedMs: number };

/** Full decode of every stream; any decoder error fails the check. */
export const decodeCheck = async (file: string, config: MediaConfig): Promise<DecodeResult> => {
  const result = await runProcess(
    config.ffmpeg,
    ["-v", "error", "-xerror", "-i", file, "-map", "0:v:0", "-map", "0:a:0?", "-f", "null", "-"],
    { timeoutMs: 30 * 60_000 },
  );
  const errors = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return { ok: result.code === 0 && errors.length === 0, errors: errors.slice(0, 20), elapsedMs: result.elapsedMs };
};

/** 16 kHz mono PCM, the shape speech providers accept, capped well under 7.5 MB. */
export const extractSpeechAudio = async (
  source: string,
  destination: string,
  config: MediaConfig,
): Promise<{ bytes: number; sha256: string }> => {
  await mkdir(dirname(destination), { recursive: true });
  const result = await runProcess(
    config.ffmpeg,
    ["-v", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", destination],
    { timeoutMs: 10 * 60_000 },
  );
  if (result.code !== 0) {
    throw new Error(`Audio extraction failed (exit ${String(result.code)}): ${result.stderr.slice(0, 800)}`);
  }
  const bytes = await readFile(destination);
  return { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
};

export type DetectResult = {
  silence: { startMs: number; endMs: number }[];
  black: { startMs: number; endMs: number }[];
  freeze: { startMs: number; endMs: number }[];
  loudness: { integratedLufs: number | null; truePeakDb: number | null; thresholdLufs: number | null };
  raw: { silence: string; black: string; freeze: string; loudness: string };
};

const toMs = (seconds: number): number => Math.round(seconds * 1000);

/**
 * Advisory filters (PRD 10.1). Output is parsed from FFmpeg's own log lines; the
 * raw thresholds and intervals are stored with the finding so a reader can tell
 * a declared pause from an unexpected one.
 */
export const detectMediaEvents = async (file: string, config: MediaConfig): Promise<DetectResult> => {
  const [silenceRun, blackRun, freezeRun, loudnessRun] = await Promise.all([
    runProcess(
      config.ffmpeg,
      ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0?", "-af", "silencedetect=n=-50dB:d=0.5", "-f", "null", "-"],
      { timeoutMs: 15 * 60_000 },
    ),
    runProcess(
      config.ffmpeg,
      ["-hide_banner", "-nostats", "-i", file, "-map", "0:v:0", "-vf", "blackdetect=d=0.5:pix_th=0.10", "-f", "null", "-"],
      { timeoutMs: 15 * 60_000 },
    ),
    runProcess(
      config.ffmpeg,
      ["-hide_banner", "-nostats", "-i", file, "-map", "0:v:0", "-vf", "freezedetect=n=0.001:d=2", "-f", "null", "-"],
      { timeoutMs: 15 * 60_000 },
    ),
    runProcess(
      config.ffmpeg,
      ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0?", "-af", "ebur128", "-f", "null", "-"],
      { timeoutMs: 15 * 60_000 },
    ),
  ]);

  const intervals = (log: string, startPattern: RegExp, endPattern: RegExp) => {
    const found: { startMs: number; endMs: number }[] = [];
    let open: number | null = null;
    for (const line of log.split("\n")) {
      const start = startPattern.exec(line);
      if (start?.[1]) open = toMs(Number(start[1]));
      const end = endPattern.exec(line);
      if (end?.[1] && open !== null) {
        found.push({ startMs: open, endMs: toMs(Number(end[1])) });
        open = null;
      }
    }
    return found;
  };

  const loudnessLog = loudnessRun.stderr;
  const summary = /Integrated loudness:[\s\S]*?I:\s+(-?\d+(?:\.\d+)?) LUFS[\s\S]*?LRA:\s+(-?\d+(?:\.\d+)?) LU/.exec(loudnessLog);
  const peak = /True peak:[\s\S]*?Peak:\s+(-?\d+(?:\.\d+)?) dBFS/.exec(loudnessLog);
  const threshold = /Integrated loudness:[\s\S]*?Threshold:\s+(-?\d+(?:\.\d+)?) LUFS/.exec(loudnessLog);

  return {
    silence: intervals(silenceRun.stderr, /silence_start:\s*(-?\d+(?:\.\d+)?)/, /silence_end:\s*(-?\d+(?:\.\d+)?)/),
    black: intervals(blackRun.stderr, /black_start:(-?\d+(?:\.\d+)?)/, /black_end:(-?\d+(?:\.\d+)?)/),
    freeze: intervals(freezeRun.stderr, /freeze_start:\s*(-?\d+(?:\.\d+)?)/, /freeze_end:\s*(-?\d+(?:\.\d+)?)/),
    loudness: {
      integratedLufs: summary?.[1] ? Number(summary[1]) : null,
      truePeakDb: peak?.[1] ? Number(peak[1]) : null,
      thresholdLufs: threshold?.[1] ? Number(threshold[1]) : null,
    },
    raw: {
      silence: silenceRun.stderr.slice(-4000),
      black: blackRun.stderr.slice(-4000),
      freeze: freezeRun.stderr.slice(-4000),
      loudness: loudnessLog.slice(-4000),
    },
  };
};

/**
 * Joins verified chunk files in order and encodes the delivery once (PRD 8.4).
 *
 * The concat *filter* is used rather than the concat demuxer: the demuxer pads
 * video to the AAC-padded container duration of each chunk, which produced 452
 * frames for a declared 450. The filter joins exactly the decoded frames that
 * exist, `fps_mode passthrough` keeps their timestamps, and `-frames:v` caps the
 * result at the declared duration as a hard guarantee. One video encode
 * normalises stream parameters and one AAC encode avoids per-chunk priming.
 */
export const assembleChunks = async (
  chunkPaths: string[],
  outputPath: string,
  config: MediaConfig & { fps: number; width: number; height: number; expectedFrames: number },
): Promise<{ elapsedMs: number }> => {
  if (chunkPaths.length === 0) throw new Error("No verified chunks to assemble.");
  await mkdir(dirname(outputPath), { recursive: true });
  const inputs = chunkPaths.flatMap((path) => ["-i", path]);
  const filter =
    chunkPaths.map((_, index) => `[${index}:v:0][${index}:a:0]`).join("") +
    `concat=n=${chunkPaths.length}:v=1:a=1[v][a]`;
  const startedAt = Date.now();
  const result = await runProcess(
    config.ffmpeg,
    [
      "-v", "error", "-y",
      ...inputs,
      "-filter_complex", filter,
      "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18",
      "-pix_fmt", "yuv420p", "-fps_mode", "passthrough",
      "-frames:v", String(config.expectedFrames),
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k",
      "-movflags", "+faststart",
      outputPath,
    ],
    { timeoutMs: 60 * 60_000 },
  );
  if (result.code !== 0) {
    throw new Error(`Assembly failed (exit ${String(result.code)}): ${result.stderr.slice(0, 1200)}`);
  }
  return { elapsedMs: Date.now() - startedAt };
};

export const fileBytes = async (file: string): Promise<number> => (await stat(file)).size;

/**
 * Content-addressed blob store: `blobs/sha256/ab/<hash>`. Writes go to a
 * temporary file on the same filesystem and are renamed into place, so a partial
 * render can never be served as a verified artifact.
 */
export class BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  pathFor(hash: string): string {
    return join(this.root, hash.slice(0, 2), hash);
  }

  async putFile(sourcePath: string): Promise<{ sha256: string; bytes: number; path: string }> {
    const bytes = await readFile(sourcePath);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const target = this.pathFor(hash);
    await mkdir(dirname(target), { recursive: true });
    try {
      await stat(target);
    } catch {
      const partial = `${target}.${process.pid}.${Date.now()}.partial`;
      await writeFile(partial, bytes);
      await rename(partial, target);
    }
    return { sha256: hash, bytes: bytes.byteLength, path: target };
  }

  async putText(hash: string, text: string): Promise<{ sha256: string; bytes: number; path: string }> {
    const bytes = Buffer.from(text, "utf8");
    const computed = createHash("sha256").update(bytes).digest("hex");
    if (computed !== hash) throw new Error(`Text hash mismatch: expected ${hash}, computed ${computed}.`);
    const target = this.pathFor(hash);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return { sha256: hash, bytes: bytes.byteLength, path: target };
  }

  async read(hash: string): Promise<Buffer> {
    return readFile(this.pathFor(hash));
  }

  async exists(hash: string): Promise<boolean> {
    try {
      await stat(this.pathFor(hash));
      return true;
    } catch {
      return false;
    }
  }
}
