import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { directories, ensureDirectories, loadConfig } from "./config.ts";
import { appendEvent, immediate, nowIso, openDb, type Db } from "./db.ts";
import { BlobStore } from "./media.ts";
import { resolveConnectors } from "./connectors.ts";
import { LeaseLostError, runJob, type Lease } from "./pipeline.ts";

/**
 * Durable unattended worker (PRD 9.2).
 *
 * A separate process from the API so it can be killed and restarted
 * independently. It claims exactly one job with a fenced lease, renews the lease
 * every 15 s, and writes a heartbeat file the UI can read as truthful liveness.
 * A reclaim increments `lease_epoch`, so a zombie worker's writes are rejected.
 */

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
    const interrupted = immediate(db, () => {
      const changed = db
        .prepare("UPDATE attempts SET state='INTERRUPTED', ended_at=? WHERE job_id=? AND state='RUNNING'")
        .run(nowIso(), job.id).changes;
      db.prepare("UPDATE chunks SET state='PENDING', updated_at=? WHERE job_id=? AND state='RUNNING'").run(nowIso(), job.id);
      appendEvent(db, {
        jobId: job.id,
        type: "worker.recovered",
        payload: { interruptedAttempts: Number(changed), workerId },
        actor: "WORKER",
      });
      return Number(changed);
    });
    if (interrupted > 0) log("recovered_interrupted_attempts", { jobId: job.id, interrupted });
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
    db.prepare("UPDATE jobs SET desired_control = NULL WHERE id = ? AND desired_control = 'pause_ack'").run(candidate.id);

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
      type: "hold.status",
      payload: { status: "active", workerId, epoch, until },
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
  appendEvent(db, { jobId: lease.jobId, type: "hold.status", payload: { status: "released", state }, actor: "WORKER" });
};

const beat = (jobId: string | null, state: string | null): void => {
  writeFileSync(
    HEARTBEAT_FILE,
    JSON.stringify({ workerId, at: nowIso(), pid: process.pid, jobId, state, node: process.version }),
  );
};

const main = async (): Promise<void> => {
  log("worker_started", { dataDir: config.dataDir, model: config.model });
  recover();
  beat(null, null);

  const connectors = await resolveConnectors(config);
  log("connectors_resolved", {
    discovery: connectors.discovery,
    ollama: connectors.ollama.status.transport,
    assemblyai: connectors.assemblyai.status.transport,
  });
  if (!connectors.assemblyai.client) log("assemblyai_unavailable", { detail: connectors.assemblyai.status.detail });
  if (!connectors.ollama.client) log("ollama_unavailable", { detail: connectors.ollama.status.detail });

  const deps = { db, config, connectors, blobs, log };
  const idle = setTimeout(() => undefined, 0);
  clearTimeout(idle);

  for (;;) {
    const lease = claim();
    if (!lease) {
      beat(null, null);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      continue;
    }

    let alive = true;
    const timer = setInterval(() => {
      if (alive && !renew(db, lease)) {
        alive = false;
        log("lease_lost", { jobId: lease.jobId });
      }
    }, 15_000);

    try {
      const job = db.prepare("SELECT state FROM jobs WHERE id=?").get(lease.jobId) as { state: string } | undefined;
      beat(lease.jobId, job?.state ?? null);
      log("job_claimed", { jobId: lease.jobId, epoch: lease.leaseEpoch, state: job?.state });
      await runJob(deps, lease);
      const finalState = db.prepare("SELECT state FROM jobs WHERE id=?").get(lease.jobId) as { state: string } | undefined;
      log("job_finished", { jobId: lease.jobId, state: finalState?.state });
    } catch (error) {
      if (!(error instanceof LeaseLostError)) {
        log("job_error", { jobId: lease.jobId, detail: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      clearInterval(timer);
      alive = false;
      const finalState = db.prepare("SELECT state, worker_id FROM jobs WHERE id=?").get(lease.jobId) as
        | { state: string; worker_id: string | null }
        | undefined;
      if (finalState?.worker_id === workerId) release(lease, finalState.state);
      beat(null, null);
    }
  }
};

process.on("SIGTERM", () => {
  log("worker_stopping", { signal: "SIGTERM" });
  process.exit(0);
});

main().catch((error) => {
  log("worker_crashed", { detail: error instanceof Error ? error.stack : String(error) });
  process.exit(1);
});
