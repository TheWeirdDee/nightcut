import { statfs } from "node:fs/promises";
import { planChunks } from "./cache.ts";
import type { NightcutConfig } from "./config.ts";
import type { ConnectorSet } from "./connectors.ts";
import type { Db } from "./db.ts";
import type { ProjectManifest } from "./manifest.ts";
import { directoryBytes } from "./media.ts";

/**
 * What a production would cost in time, provider usage and disk before the owner
 * starts it (PRD 5.1 productions/new, R04, R14).
 *
 * Every number is either counted from the manifest or measured from earlier
 * renders on this instance. Provider prices are not known here, so the estimate
 * reports quantities the provider bills on and never a currency amount.
 */

export type Preflight = {
  scenes: number;
  narratedScenes: number;
  chunks: number;
  frames: number;
  durationSeconds: number;
  render: { estimatedSeconds: number | null; basis: string };
  provider: { mode: "live" | "simulated"; speechSecondsUpperBound: number; modelCallCap: number; note: string };
  disk: { usedBytes: number; limitBytes: number; freeBytes: number };
  blockers: string[];
};

const MIN_FREE_BYTES = 512 * 1024 ** 2;
const MIN_SAMPLES = 2;

/** Milliseconds per rendered frame over finished attempts (of one job, or the whole instance). */
const measuredMsPerFrame = (db: Db, jobId: string | null = null, minSamples = MIN_SAMPLES): { msPerFrame: number; samples: number } | null => {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS samples,
              SUM((julianday(a.ended_at) - julianday(a.started_at)) * 86400000.0) AS ms,
              SUM(c.end_frame - c.start_frame) AS frames
       FROM attempts a JOIN chunks c ON c.id = a.chunk_id
       WHERE a.state = 'SUCCEEDED' AND a.ended_at IS NOT NULL AND (?1 IS NULL OR a.job_id = ?1)`,
    )
    .get(jobId) as { samples: number; ms: number | null; frames: number | null };
  if (row.samples < minSamples || !row.ms || !row.frames) return null;
  return { msPerFrame: row.ms / row.frames, samples: row.samples };
};

const RENDERING_STATES = ["QUEUED", "PREPARING", "RENDERING"];

export type RenderEta = { seconds: number | null; basis: string } | null;

/**
 * Remaining render time for an active production, measured from its own
 * finished chunks or, before the first one, from this instance's history.
 * Covers rendering only; checks and assembly come after.
 */
export const renderEta = (db: Db, jobId: string, state: string, renderedInFlight = 0): RenderEta => {
  if (!RENDERING_STATES.includes(state)) return null;
  const remaining = db
    .prepare("SELECT COALESCE(SUM(end_frame - start_frame), 0) AS frames, COUNT(*) AS chunks FROM chunks WHERE job_id = ? AND state != 'COMMITTED'")
    .get(jobId) as { frames: number; chunks: number };
  const own = measuredMsPerFrame(db, jobId, 1);
  const rate = own ?? measuredMsPerFrame(db);
  if (!rate || remaining.chunks === 0) return { seconds: null, basis: "Estimating from completed scenes…" };
  const frames = Math.max(0, remaining.frames - renderedInFlight);
  return {
    seconds: Math.round((rate.msPerFrame * frames) / 1000),
    basis: own ? `Estimated from ${own.samples} finished chunk(s) of this production.` : `Estimated from ${rate.samples} earlier render attempts.`,
  };
};

export const buildPreflight = async (
  deps: { db: Db; config: NightcutConfig; connectors: ConnectorSet },
  manifest: ProjectManifest,
): Promise<Preflight> => {
  const { db, config, connectors } = deps;
  const chunks = manifest.scenes.reduce((total, scene) => total + planChunks(scene.startFrame, scene.endFrame).length, 0);
  const narrated = manifest.scenes.filter((scene) => scene.narration);
  const narratedFrames = narrated.reduce((total, scene) => total + (scene.endFrame - scene.startFrame), 0);
  const durationSeconds = manifest.durationFrames / manifest.fps;

  const rate = measuredMsPerFrame(db);
  const render = rate
    ? {
        estimatedSeconds: Math.round((rate.msPerFrame * manifest.durationFrames) / 1000),
        basis: `Estimated from ${rate.samples} finished render attempts on this instance. A first render after a restart also downloads headless Chrome.`,
      }
    : { estimatedSeconds: null, basis: "No render history yet, so there is no estimate. It is measured after the first production." };

  // Each narrated scene is transcribed once, then the assembled export once more.
  // Repairs add a scene's length again, so this is the figure without repairs.
  const speechSeconds = config.providerMode === "live" ? Math.ceil(narratedFrames / manifest.fps + durationSeconds) : 0;
  const provider = {
    mode: config.providerMode,
    speechSecondsUpperBound: speechSeconds,
    modelCallCap: config.providerMode === "live" ? config.limits.maxModelCalls : 0,
    note:
      config.providerMode === "simulated"
        ? "Simulated provider mode: nothing is sent to a provider and narration is not verified."
        : "AssemblyAI bills on audio duration and Ollama on each request. Prices come from your provider accounts; each repair adds that scene's audio again.",
  };

  const usedBytes = await directoryBytes(config.dataDir);
  const volume = await statfs(config.dataDir);
  const freeBytes = volume.bavail * volume.bsize;

  const blockers: string[] = [];
  if (config.limits.maxDiskBytes > 0 && usedBytes >= config.limits.maxDiskBytes) blockers.push("Nightcut data has reached its disk limit. Free storage before continuing.");
  if (freeBytes < MIN_FREE_BYTES) blockers.push("The data volume has less than 512 MB free.");
  if (config.providerMode === "live" && narrated.length > 0 && !connectors.assemblyai.client) {
    blockers.push("No AssemblyAI transport is available, so narration cannot be verified. Reconnect the service in Fly.io.");
  }

  return {
    scenes: manifest.scenes.length,
    narratedScenes: narrated.length,
    chunks,
    frames: manifest.durationFrames,
    durationSeconds,
    render,
    provider,
    disk: { usedBytes, limitBytes: config.limits.maxDiskBytes, freeBytes },
    blockers,
  };
};
