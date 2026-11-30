import { rm } from "node:fs/promises";
import { join } from "node:path";
import { directories, type NightcutConfig } from "./config.ts";
import { appendEvent, immediate, type Db } from "./db.ts";
import { NightcutError } from "./errors.ts";
import type { ConnectorSet } from "./connectors.ts";
import type { BlobStore } from "./media.ts";
import { deleteTranscriptQuietly } from "./narration.ts";

export type DeletionResult = {
  deleted: true;
  removedFiles: number;
  /** Provider transcripts whose deletion could not be confirmed. */
  unresolvedProviderTranscripts: string[];
};

const FINISHED = ["DELIVERED", "CANCELLED", "FAILED"];

/**
 * SQL for when a finished production expires: its terminal time plus the
 * retention days frozen into its brief. A brief without a retention value never
 * expires, so nothing is deleted on a rule the owner did not approve.
 */
export const EXPIRES_AT_SQL = `CASE WHEN j.terminal_at IS NULL OR json_extract(b.json, '$.creatorProfile.retentionDays') IS NULL THEN NULL
  ELSE strftime('%Y-%m-%dT%H:%M:%fZ', j.terminal_at, '+' || CAST(json_extract(b.json, '$.creatorProfile.retentionDays') AS INTEGER) || ' days') END`;

export type ExpiryResult = { expired: string[]; failed: { jobId: string; reason: string }[] };

/** Deletes every finished production whose retention period has passed (R14). */
export const expireProductions = async (
  deps: { db: Db; config: NightcutConfig; blobs: BlobStore; connectors: ConnectorSet },
  now: Date = new Date(),
): Promise<ExpiryResult> => {
  const due = deps.db
    .prepare(
      `SELECT j.id FROM jobs j JOIN briefs b ON b.id = j.brief_id
       WHERE j.state IN (${FINISHED.map(() => "?").join(",")}) AND j.worker_id IS NULL
         AND (${EXPIRES_AT_SQL}) <= ? ORDER BY j.terminal_at`,
    )
    .all(...FINISHED, now.toISOString()) as { id: string }[];
  const result: ExpiryResult = { expired: [], failed: [] };
  for (const { id } of due) {
    try {
      await deleteProduction(deps, id);
      appendEvent(deps.db, { jobId: null, type: "retention.expired", payload: { jobId: id }, actor: "SYSTEM" });
      result.expired.push(id);
    } catch (error) {
      result.failed.push({ jobId: id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
};

export const RETENTION_SWEEP_MS = 10 * 60_000;

/**
 * Permanently removes one finished production: provider transcripts, database
 * rows, working directories and every blob nothing else refers to. Usage totals
 * are kept, because the work was really done and metered.
 */
export const deleteProduction = async (
  deps: { db: Db; config: NightcutConfig; blobs: BlobStore; connectors: ConnectorSet },
  jobId: string,
): Promise<DeletionResult> => {
  const { db, config, blobs } = deps;
  const job = db.prepare("SELECT state, worker_id FROM jobs WHERE id = ?").get(jobId) as
    | { state: string; worker_id: string | null }
    | undefined;
  if (!job) throw new NightcutError("NOT_FOUND");
  if (!FINISHED.includes(job.state)) {
    throw new NightcutError("CONFLICT", { message: "Only a finished production can be deleted." });
  }
  if (job.worker_id) {
    throw new NightcutError("CONFLICT", { message: "The worker is still releasing this production. Try again shortly." });
  }

  const unresolved: string[] = [];
  const transcripts = db
    .prepare("SELECT external_id FROM transcripts WHERE job_id = ? AND deleted_provider_at IS NULL AND external_id IS NOT NULL")
    .all(jobId) as { external_id: string }[];
  for (const transcript of transcripts) {
    const confirmed = await deleteTranscriptQuietly(deps.connectors.assemblyai.client, transcript.external_id);
    if (!confirmed) unresolved.push(transcript.external_id);
  }

  const hashes = (
    db
      .prepare(
        `SELECT blob_sha256 AS h FROM chunks WHERE job_id = ?1
         UNION SELECT blob_sha256 FROM artifacts WHERE job_id = ?1
         UNION SELECT final_blob_sha256 FROM deliveries WHERE job_id = ?1
         UNION SELECT report_blob_sha256 FROM deliveries WHERE job_id = ?1
         UNION SELECT srt_blob_sha256 FROM deliveries WHERE job_id = ?1
         UNION SELECT vtt_blob_sha256 FROM deliveries WHERE job_id = ?1
         UNION SELECT json_extract(manifest_json, '$.checksums') FROM deliveries WHERE job_id = ?1`,
      )
      .all(jobId) as { h: string | null }[]
  )
    .map((row) => row.h)
    .filter((hash): hash is string => hash !== null);

  const orphaned = immediate(db, () => {
    // Child rows first: findings reference checks, attempts reference chunks.
    for (const table of ["findings", "checks", "decisions", "transcripts", "provider_calls", "attempts", "artifacts", "chunks", "job_scenes", "deliveries", "backups", "events"]) {
      db.prepare(`DELETE FROM ${table} WHERE job_id = ?`).run(jobId);
    }
    db.prepare("DELETE FROM idempotency_keys WHERE instr(response_json, ?) > 0").run(jobId);
    db.prepare("DELETE FROM jobs WHERE id = ?").run(jobId);

    const stillUsed = db.prepare(
      `SELECT 1 FROM chunks WHERE blob_sha256 = ?1
       UNION ALL SELECT 1 FROM artifacts WHERE blob_sha256 = ?1
       UNION ALL SELECT 1 FROM deliveries WHERE ?1 IN (final_blob_sha256, report_blob_sha256, srt_blob_sha256, vtt_blob_sha256, json_extract(manifest_json, '$.checksums'))
       LIMIT 1`,
    );
    const unused = hashes.filter((hash) => stillUsed.get(hash) === undefined);
    for (const hash of unused) db.prepare("DELETE FROM blobs WHERE sha256 = ?").run(hash);
    appendEvent(db, {
      jobId: null,
      type: "job.deleted",
      payload: { jobId, unresolvedProviderTranscripts: unresolved.length },
      actor: "OWNER",
    });
    return unused;
  });

  for (const hash of orphaned) await blobs.remove(hash);
  const dirs = directories(config.dataDir);
  for (const root of [dirs.attempts, dirs.deliveries, dirs.tmp, dirs.backup]) {
    await rm(join(root, jobId), { recursive: true, force: true });
  }
  return { deleted: true, removedFiles: orphaned.length, unresolvedProviderTranscripts: unresolved };
};

export type ProjectDeletionResult = {
  deleted: true;
  productionsDeleted: number;
  removedFiles: number;
  unresolvedProviderTranscripts: string[];
};

/**
 * Deletes a project and every production made from it (R13). Refused while any
 * production is still running, so a delete never races the worker.
 */
export const deleteProject = async (
  deps: { db: Db; config: NightcutConfig; blobs: BlobStore; connectors: ConnectorSet },
  projectId: string,
): Promise<ProjectDeletionResult> => {
  const { db } = deps;
  const project = db.prepare("SELECT id FROM projects WHERE id = ? AND deleted_at IS NULL").get(projectId);
  if (!project) throw new NightcutError("NOT_FOUND");
  const jobs = db.prepare("SELECT id, state FROM jobs WHERE project_id = ?").all(projectId) as { id: string; state: string }[];
  const running = jobs.filter((job) => !FINISHED.includes(job.state));
  if (running.length > 0) {
    throw new NightcutError("CONFLICT", {
      message: `${running.length} production(s) of this project are still active. Cancel them before deleting the project.`,
    });
  }

  const result: ProjectDeletionResult = { deleted: true, productionsDeleted: 0, removedFiles: 0, unresolvedProviderTranscripts: [] };
  for (const job of jobs) {
    const removed = await deleteProduction(deps, job.id);
    result.productionsDeleted += 1;
    result.removedFiles += removed.removedFiles;
    result.unresolvedProviderTranscripts.push(...removed.unresolvedProviderTranscripts);
  }
  immediate(db, () => {
    db.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), projectId);
    appendEvent(db, { jobId: null, type: "project.deleted", payload: { projectId, productions: result.productionsDeleted }, actor: "OWNER" });
  });
  return result;
};
