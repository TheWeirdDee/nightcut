import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Runtime configuration. Every value is validated at startup so a missing
 * setting produces an actionable error instead of a failure mid-render.
 *
 * No provider credentials belong here apart from the owner-supplied AssemblyAI
 * key used only by the direct transcription transport (documented deviation:
 * the Sprites connector is the primary transport and injects its own
 * credential).
 */
export type NightcutConfig = {
  env: "development" | "production";
  mode: "owner" | "demo";
  dataDir: string;
  appRoot: string;
  port: number;
  publicOrigin: string;
  rendererDir: string;
  entryPoint: string;
  sampleProjectDir: string;
  sessionSecret: string;
  model: string;
  sttModels: string[];
  assemblyAiKey: string | null;
  ffmpeg: string;
  ffprobe: string;
  /** `simulated` makes new briefs use the labelled speech fixture and call no provider. */
  providerMode: "live" | "simulated";
  /** `NIGHTCUT_WORKER_ENABLED=0` keeps the worker process idle. */
  workerEnabled: boolean;
  limits: {
    maxJobMinutes: number;
    maxAttemptsPerChunk: number;
    maxRepairCycles: number;
    maxJobRepairs: number;
    maxModelCalls: number;
    maxRenderConcurrency: number;
    maxDiskBytes: number;
  };
};

const num = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Expected a non-negative number, received "${value}".`);
  }
  return parsed;
};

/** A typo must not silently turn a simulation into live calls, or the reverse. */
const providerMode = (value: string | undefined): "live" | "simulated" => {
  const mode = (value ?? "").trim().toLowerCase() || "live";
  if (mode !== "live" && mode !== "simulated") {
    throw new Error(`NIGHTCUT_PROVIDER_MODE must be "live" or "simulated", received "${value}".`);
  }
  return mode;
};

/**
 * The session secret is generated once into the data dir when not supplied, so
 * a fresh Sprite boots without a hand-written secret. It is never logged and
 * lives outside the repository.
 */
const loadSessionSecret = (dataDir: string, fromEnv: string | undefined): string => {
  if (fromEnv && fromEnv.length >= 32) return fromEnv;
  const secretPath = join(dataDir, "secrets", "session.key");
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  mkdirSync(join(dataDir, "secrets"), { recursive: true });
  const generated = randomBytes(48).toString("hex");
  writeFileSync(secretPath, generated, { mode: 0o600 });
  return generated;
};

/**
 * Reads `.env` for the long-running processes, so a service definition does not
 * have to pass `--env-file`. Variables already set in the environment win.
 */
export const loadEnvFile = (): void => {
  const file = join(resolve(process.env.NIGHTCUT_APP_ROOT ?? process.cwd()), ".env");
  if (existsSync(file)) process.loadEnvFile(file);
};

export const loadConfig = (overrides: Partial<NightcutConfig> = {}): NightcutConfig => {
  const appRoot = resolve(process.env.NIGHTCUT_APP_ROOT ?? process.cwd());
  const dataDir = resolve(process.env.NIGHTCUT_DATA_DIR ?? join(appRoot, "data"));
  mkdirSync(dataDir, { recursive: true });

  const sttModels = (process.env.NIGHTCUT_STT_MODELS ?? "assemblyai-stt-3-7")
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model !== "");

  const config: NightcutConfig = {
    env: process.env.NIGHTCUT_ENV === "production" ? "production" : "development",
    mode: process.env.NIGHTCUT_MODE === "demo" ? "demo" : "owner",
    dataDir,
    appRoot,
    port: num(process.env.NIGHTCUT_PORT, 8080),
    publicOrigin: process.env.NIGHTCUT_PUBLIC_ORIGIN ?? `http://127.0.0.1:${num(process.env.NIGHTCUT_PORT, 8080)}`,
    rendererDir: resolve(process.env.NIGHTCUT_RENDERER_DIR ?? join(appRoot, "renderer")),
    entryPoint: resolve(process.env.NIGHTCUT_RENDERER_ENTRY ?? join(appRoot, "renderer", "src", "index.ts")),
    sampleProjectDir: resolve(
      process.env.NIGHTCUT_SAMPLE_PROJECT ?? join(appRoot, "examples", "sample-project"),
    ),
    sessionSecret:
      process.env.NIGHTCUT_SESSION_SECRET && process.env.NIGHTCUT_SESSION_SECRET.length >= 32
        ? process.env.NIGHTCUT_SESSION_SECRET
        : loadSessionSecret(dataDir, process.env.NIGHTCUT_SESSION_SECRET),
    model: process.env.NIGHTCUT_OLLAMA_MODEL ?? "gpt-oss:20b",
    sttModels: sttModels.length > 0 ? sttModels : ["assemblyai-stt-3-7"],
    assemblyAiKey: process.env.ASSEMBLYAI_API_KEY?.trim() || null,
    ffmpeg: process.env.NIGHTCUT_FFMPEG ?? "ffmpeg",
    ffprobe: process.env.NIGHTCUT_FFPROBE ?? "ffprobe",
    providerMode: providerMode(process.env.NIGHTCUT_PROVIDER_MODE),
    workerEnabled: !["0", "false"].includes((process.env.NIGHTCUT_WORKER_ENABLED ?? "1").trim().toLowerCase()),
    limits: {
      maxJobMinutes: num(process.env.NIGHTCUT_MAX_JOB_MINUTES, 180),
      maxAttemptsPerChunk: num(process.env.NIGHTCUT_MAX_ATTEMPTS, 3),
      maxRepairCycles: num(process.env.NIGHTCUT_MAX_REPAIR_CYCLES, 2),
      maxJobRepairs: num(process.env.NIGHTCUT_MAX_JOB_REPAIRS, 10),
      maxModelCalls: num(process.env.NIGHTCUT_MAX_MODEL_CALLS, 20),
      maxRenderConcurrency: Math.max(1, num(process.env.NIGHTCUT_MAX_RENDER_CONCURRENCY, 1)),
      maxDiskBytes: num(process.env.NIGHTCUT_MAX_DISK_BYTES, 20 * 1024 ** 3),
    },
  };

  if (!existsSync(config.entryPoint)) {
    throw new Error(
      `Renderer entry point not found at ${config.entryPoint}. Set NIGHTCUT_RENDERER_ENTRY to the reviewed composition.`,
    );
  }
  return { ...config, ...overrides };
};

export const directories = (dataDir: string) => ({
  db: join(dataDir, "db"),
  dbFile: join(dataDir, "db", "nightcut.sqlite"),
  blobs: join(dataDir, "blobs", "sha256"),
  attempts: join(dataDir, "attempts"),
  deliveries: join(dataDir, "deliveries"),
  logs: join(dataDir, "logs"),
  tmp: join(dataDir, "tmp"),
  backup: join(dataDir, "backup"),
  projects: join(dataDir, "projects"),
});

export const ensureDirectories = (dataDir: string): void => {
  for (const path of Object.values(directories(dataDir))) {
    if (path === directories(dataDir).dbFile) continue;
    mkdirSync(path, { recursive: true });
  }
};
