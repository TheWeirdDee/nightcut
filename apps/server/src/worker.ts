import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { directories, ensureDirectories, loadConfig, loadEnvFile } from "./config.ts";
import { appendEvent, immediate, nowIso, openDb, type Db } from "./db.ts";
import { BlobStore } from "./media.ts";
import { resolveConnectors, type ConnectorSet } from "./connectors.ts";
import { startSpriteHold, type SpriteHold } from "./hold.ts";
import { LeaseLostError, runJob, type Lease } from "./pipeline.ts";
import { expireProductions, RETENTION_SWEEP_MS } from "./retention.ts";
import { killActiveRenders } from "./runner.ts";

/**
 * Durable unattended worker (PRD 9.2).
 *
 * A separate process from the API so it can be killed and restarted
 * independently. It claims exactly one job with a fenced lease, renews the lease
 * every 15 s, holds the Sprite awake while it works, and rewrites a heartbeat
 * file every 10 s that the UI reads as truthful liveness. A reclaim increments
 * `lease_epoch`, so a zombie worker's writes are rejected.
 */

loadEnvFile();
const config = loadConfig();
ensureDirectories(config.dataDir);
const db = openDb(config.dataDir);
const blobs = new BlobStore(directories(config.dataDir).blobs);
const workerId = `wrk_${randomUUID().slice(0, 8)}`;
const LEASE_MS = 60_000;
const HEARTBEAT_FILE = join(directories(config.dataDir).logs, "worker.heartbeat.json");

const log = (message: string, data: Record<string, unknown> = {}): void => {
  process.stdout.write(`${JSON.stringify({ ts: nowIso(), level: "info", component: "worker", workerId, message, ...data })}\n`);
};

const ACTIVE_STATES = [
  "QUEUED",
  "PREPARING",
  "RENDERING",
  "VERIFYING",
  "REPAIRING",
  "ASSEMBLING",
  "FINAL_VERIFYING",
  "BACKING_UP",
];

const recover = (): void => {
  const stale = db
    .prepare(
      `SELECT id FROM jobs WHERE state IN (${ACTIVE_STATES.map(() => "?").join(",")})
       AND (worker_id IS NULL OR worker_id != ?) AND (lease_until IS NULL OR lease_until < ?)`,
    )
    .all(...ACTIVE_STATES, workerId, nowIso()) as { id: string }[];

  for (const job of stale) {
    immediate(db, () => {
      const changed = Number(
        db
          .prepare("UPDATE attempts SET state='INTERRUPTED', ended_at=? WHERE job_id=? AND state='RUNNING'")
          .run(nowIso(), job.id).changes,
      );
      db.prepare("UPDATE chunks SET state='PENDING', updated_at=? WHERE job_id=? AND state='RUNNING'").run(nowIso(), job.id);
      // A job that was merely waiting in the queue had nothing to recover.
      if (changed === 0) return;
      appendEvent(db, {
        jobId: job.id,
        type: "worker.recovered",
        payload: { interruptedAttempts: changed, workerId },
        actor: "WORKER",
      });
      log("recovered_interrupted_attempts", { jobId: job.id, interrupted: changed });
    });
  }
};

const claim = (): Lease | null =>
  immediate(db, () => {
    const candidate = db
      .prepare(
        `SELECT id, lease_epoch FROM jobs WHERE state IN (${ACTIVE_STATES.map(() => "?").join(",")})
         AND (lease_until IS NULL OR lease_until < ?) AND state != 'PAUSED' AND state != 'NEEDS_INPUT'
         ORDER BY created_at LIMIT 1`,
      )
      .get(...ACTIVE_STATES, nowIso()) as { id: string; lease_epoch: number } | undefined;
    if (!candidate) return null;

    const epoch = candidate.lease_epoch + 1;
    const until = new Date(Date.now() + LEASE_MS).toISOString();
    const changed = db
      .prepare("UPDATE jobs SET worker_id=?, lease_epoch=?, lease_until=?, updated_at=? WHERE id=? AND lease_epoch=?")
      .run(workerId, epoch, until, nowIso(), candidate.id, candidate.lease_epoch).changes;
    if (Number(changed) === 0) return null;

    // Anything still RUNNING under an older lease belongs to a worker that died.
    // Mark it INTERRUPTED and let the chunk render again; committed chunks keep
    // their hashes and are never re-rendered.
    const interrupted = db
      .prepare("UPDATE attempts SET state='INTERRUPTED', ended_at=? WHERE job_id=? AND state='RUNNING' AND lease_epoch != ?")
      .run(nowIso(), candidate.id, epoch).changes;
    db.prepare("UPDATE chunks SET state='PENDING', updated_at=? WHERE job_id=? AND state='RUNNING'").run(
      nowIso(),
      candidate.id,
    );

    appendEvent(db, {
      jobId: candidate.id,
      type: "lease.status",
      payload: { status: "claimed", workerId, epoch, until },
      actor: "WORKER",
    });
    if (Number(interrupted) > 0) {
      appendEvent(db, {
        jobId: candidate.id,
        type: "worker.recovered",
        payload: { interruptedAttempts: Number(interrupted), workerId, epoch },
        actor: "WORKER",
      });
    }
    return { jobId: candidate.id, workerId, leaseEpoch: epoch };
  });

const renew = (db: Db, lease: Lease): boolean => {
  const until = new Date(Date.now() + LEASE_MS).toISOString();
  const changed = db
    .prepare("UPDATE jobs SET lease_until=? WHERE id=? AND worker_id=? AND lease_epoch=?")
    .run(until, lease.jobId, lease.workerId, lease.leaseEpoch).changes;
  return Number(changed) > 0;
};

const release = (lease: Lease, state: string): void => {
  db.prepare("UPDATE jobs SET worker_id=NULL, lease_until=NULL, updated_at=? WHERE id=? AND worker_id=? AND lease_epoch=?").run(
    nowIso(),
    lease.jobId,
    lease.workerId,
    lease.leaseEpoch,
  );
  appendEvent(db, { jobId: lease.jobId, type: "lease.status", payload: { status: "released", state }, actor: "WORKER" });
};

const beat = (jobId: string | null, state: string | null): void => {
  writeFileSync(
    HEARTBEAT_FILE,
    JSON.stringify({ workerId, at: nowIso(), pid: process.pid, jobId, state, node: process.version }),
  );
};

/** The job in hand, so a heartbeat and a shutdown can both see it. */
let active: { lease: Lease; hold: SpriteHold | null } | null = null;
let stopping = false;

const heartbeat = (): void => {
  try {
    const jobId = active?.lease.jobId ?? null;
    const row = jobId ? (db.prepare("SELECT state FROM jobs WHERE id=?").get(jobId) as { state: string } | undefined) : undefined;
    beat(jobId, row?.state ?? null);
  } catch (error) {
    log("heartbeat_failed", { detail: error instanceof Error ? error.message : String(error) });
  }
};

let sweeping = false;

/** Removes finished productions past their retention date. Never overlaps itself. */
const sweepRetention = async (connectors: ConnectorSet): Promise<void> => {
  if (sweeping) return;
  sweeping = true;
  try {
    const { expired, failed } = await expireProductions({ db, config, blobs, connectors });
    if (expired.length > 0 || failed.length > 0) log("retention_sweep", { expired, failed });
  } catch (error) {
    log("retention_sweep_failed", { detail: error instanceof Error ? error.message : String(error) });
  } finally {
    sweeping = false;
  }
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CONNECTOR_TTL_MS = 120_000;

const main = async (): Promise<void> => {
  log("worker_started", { dataDir: config.dataDir, model: config.model });
  if (!config.workerEnabled) {
    // Staying alive keeps a managed service from restarting in a loop.
    log("worker_disabled", { detail: "NIGHTCUT_WORKER_ENABLED is 0; no job will be claimed." });
    setInterval(() => undefined, 60_000);
    return;
  }
  recover();
  heartbeat();
  setInterval(heartbeat, 10_000);

  let connectors: ConnectorSet | null = null;
  let resolvedAt = 0;
  const currentConnectors = async (): Promise<ConnectorSet> => {
    if (connectors && Date.now() - resolvedAt < CONNECTOR_TTL_MS) return connectors;
    // A connector added or revoked while the worker runs takes effect next job.
    connectors = await resolveConnectors(config);
    resolvedAt = Date.now();
    log("connectors_resolved", {
      discovery: connectors.discovery,
      ollama: connectors.ollama.status.transport,
      assemblyai: connectors.assemblyai.status.transport,
    });
    return connectors;
  };
  await sweepRetention(await currentConnectors());
  setInterval(() => {
    currentConnectors()
      .then(sweepRetention)
      .catch((error: unknown) => log("retention_sweep_failed", { detail: error instanceof Error ? error.message : String(error) }));
  }, RETENTION_SWEEP_MS);

  while (!stopping) {
    let lease: Lease | null = null;
    try {
      lease = claim();
    } catch (error) {
      log("claim_failed", { detail: error instanceof Error ? error.message : String(error) });
    }
    if (!lease) {
      await pause(2_000);
      continue;
    }
    const claimed = lease;

    active = { lease: claimed, hold: null };
    const timer = setInterval(() => {
      try {
        if (!renew(db, claimed)) log("lease_lost", { jobId: claimed.jobId });
      } catch (error) {
        log("lease_renew_failed", { jobId: claimed.jobId, detail: error instanceof Error ? error.message : String(error) });
      }
    }, 15_000);

    try {
      heartbeat();
      active.hold = await startSpriteHold({
        jobId: claimed.jobId,
        onStatus: (status, detail) => {
          log("hold_status", { jobId: claimed.jobId, status, detail });
          appendEvent(db, { jobId: claimed.jobId, type: "hold.status", payload: { status, detail }, actor: "WORKER" });
        },
      });
      log("job_claimed", { jobId: claimed.jobId, epoch: claimed.leaseEpoch });
      await runJob({ db, config, connectors: await currentConnectors(), blobs, log }, claimed);
      const finalState = db.prepare("SELECT state FROM jobs WHERE id=?").get(claimed.jobId) as { state: string } | undefined;
      log("job_finished", { jobId: claimed.jobId, state: finalState?.state });
    } catch (error) {
      if (!(error instanceof LeaseLostError)) {
        log("job_error", { jobId: claimed.jobId, detail: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      clearInterval(timer);
      await active?.hold?.release();
      const finalState = db.prepare("SELECT state, worker_id FROM jobs WHERE id=?").get(claimed.jobId) as
        | { state: string; worker_id: string | null }
        | undefined;
      if (finalState?.worker_id === workerId) release(claimed, finalState.state);
      active = null;
      heartbeat();
    }
  }
};

/**
 * A planned stop (deploy, service restart) kills the renderer and hands the
 * lease back, so the replacement worker resumes at once instead of waiting for
 * the lease to expire.
 */
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  log("worker_stopping", { signal });
  const current = active;
  try {
    // The attempt is deliberately left RUNNING: whoever claims the job next
    // marks it INTERRUPTED and records the recovery.
    if (current) release(current.lease, "interrupted");
  } catch (error) {
    log("shutdown_release_failed", { detail: error instanceof Error ? error.message : String(error) });
  }
  // Releasing first means the renderer's exit cannot be recorded as a failure.
  killActiveRenders();
  void Promise.resolve(current?.hold?.release()).finally(() => process.exit(0));
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main().catch((error) => {
  log("worker_crashed", { detail: error instanceof Error ? error.stack : String(error) });
  process.exit(1);
});
