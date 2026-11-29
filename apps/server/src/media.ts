import { spawn } from "node:child_process";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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

/**
 * A chunk that covers no narration range has no audio stream at all. Silence is
 * the correct audio there, and every assembled input needs an audio stream, so
 * add one without touching the rendered video frames.
 * Returns true when a track was added.
 */
export const ensureAudioTrack = async (
  file: string,
  durationSeconds: number,
  config: MediaConfig,
): Promise<boolean> => {
  const probe = await probeMedia(file, config);
  if (probe.audio !== null) return false;
  const temporary = `${file}.silent-audio.mp4`;
  const result = await runProcess(
    config.ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      file,
      "-f",
      "lavfi",
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "48000",
      "-t",
      durationSeconds.toFixed(6),
      "-movflags",
      "+faststart",
      temporary,
    ],
    { timeoutMs: 120_000 },
  );
  if (result.code !== 0) {
    await rm(temporary, { force: true });
    throw new Error(`Adding a silent audio track failed (exit ${String(result.code)}): ${result.stderr.slice(0, 800)}`);
  }
  await rename(temporary, file);
  return true;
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

/** Upload ceiling for speech audio, a margin under the gateway's 8 MB limit. */
export const MAX_SPEECH_BYTES = 7_500_000;

export type SpeechAudio = { path: string; contentType: string; bytes: number; sha256: string };

/**
 * 16 kHz mono PCM, the shape speech providers accept. PCM is 32 KB/s, so audio
 * longer than about 3.9 minutes would exceed the upload cap; it is re-encoded as
 * 48 kb/s MP3 (about 20 minutes under the cap).
 */
export const extractSpeechAudio = async (
  source: string,
  destination: string,
  config: MediaConfig,
  maxBytes: number = MAX_SPEECH_BYTES,
): Promise<SpeechAudio> => {
  await mkdir(dirname(destination), { recursive: true });
  const result = await runProcess(
    config.ffmpeg,
    ["-v", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", destination],
    { timeoutMs: 10 * 60_000 },
  );
  if (result.code !== 0) {
    throw new Error(`Audio extraction failed (exit ${String(result.code)}): ${result.stderr.slice(0, 800)}`);
  }
  let path = destination;
  let contentType = "audio/wav";
  let bytes = await readFile(destination);
  if (bytes.byteLength > maxBytes) {
    path = `${destination}.mp3`;
    contentType = "audio/mpeg";
    const compressed = await runProcess(
      config.ffmpeg,
      ["-v", "error", "-y", "-i", destination, "-c:a", "libmp3lame", "-b:a", "48k", path],
      { timeoutMs: 10 * 60_000 },
    );
    if (compressed.code !== 0) {
      throw new Error(`Audio compression failed (exit ${String(compressed.code)}): ${compressed.stderr.slice(0, 800)}`);
    }
    bytes = await readFile(path);
  }
  return { path, contentType, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
};

/** Bytes used by every regular file below `directory`. Missing entries count as zero. */
export const directoryBytes = async (directory: string): Promise<number> => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(path);
    else if (entry.isFile()) {
      try {
        total += (await stat(path)).size;
      } catch {
        /* removed while walking */
      }
    }
  }
  return total;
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
export const detectMediaEvents = async (
  file: string,
  config: MediaConfig,
  durationSeconds: number | null = null,
): Promise<DetectResult> => {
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
      // peak=true is required for a true-peak figure; per-frame logging is moved
      // below the default level so long exports keep their summary.
      ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0?", "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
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
    // An interval still open at end of stream lasts to the end of the file.
    if (open !== null && durationSeconds !== null) found.push({ startMs: open, endMs: toMs(durationSeconds) });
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

  async remove(hash: string): Promise<void> {
    await rm(this.pathFor(hash), { force: true });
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
