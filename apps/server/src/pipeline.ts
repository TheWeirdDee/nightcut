import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
/**
 * The plan shape the reviewed adapter consumes. Declared here so the worker does
 * not import the React composition module just to name a type; the runner still
 * executes the exact reviewed `buildProps` implementation.
 */
type PropPlan = {
  baseProps: { title: string };
  scenePlan: {
    id: string;
    label: string;
    body: string;
    startFrame: number;
    endFrame: number;
    bindingKey: string | null;
    approvedAssetIds: string[];
  }[];
  narrationBindings: Record<string, string>;
  declaredAssetIds: string[];
};
import { appendEvent, immediate, newId, nowIso, sha256, type Db } from "./db.ts";
import { ADAPTER_VERSION, chunkCacheKey, planChunks } from "./cache.ts";
import { compareNarration, diffForDisplay, type HeardWord, type NarrationComparison } from "./align.ts";
import { directories, type NightcutConfig } from "./config.ts";
import { NightcutError, classifyProviderFailure, describeGatewayError } from "./errors.ts";
import {
  BlobStore,
  assembleChunks,
  decodeCheck,
  detectMediaEvents,
  extractSpeechAudio,
  probeMedia,
  runProcess,
} from "./media.ts";
import { transcribeAudioFile, type TranscriptionResult } from "./narration.ts";
import { buildSrt, buildVtt, renderReportHtml, type ReportCheck, type ReportScene, type VerificationReport } from "./report.ts";
import { DETERMINISTIC_CLASSIFICATIONS, renderRange } from "./runner.ts";
import { describeAction, proposeRepair, type DecisionContext, type RepairAction, type RepairEvidence } from "./repair.ts";
import type { ConnectorSet } from "./connectors.ts";
import type { ProjectManifest } from "./manifest.ts";

/**
 * The production state machine (PRD 9).
 *
 * Everything the worker does is derived from rows in SQLite, so a killed worker
 * can be replaced: committed chunks keep their hashes, unfinished attempts are
 * marked INTERRUPTED, and the next worker renders only what is missing. A
 * binding change increments the job generation and invalidates exactly the
 * chunks that depend on that binding.
 */

export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Lease lost for job ${jobId}; another worker owns it now.`);
    this.name = "LeaseLostError";
  }
}

export type Lease = { jobId: string; workerId: string; leaseEpoch: number };

export type JobDeps = {
  db: Db;
  config: NightcutConfig;
  connectors: ConnectorSet;
  blobs: BlobStore;
  log: (message: string, data?: Record<string, unknown>) => void;
};

type JobRow = {
  id: string;
  project_id: string;
  project_version_id: string;
  brief_id: string;
  state: string;
  generation: number;
  desired_control: string | null;
  counts_json: string | null;
  failure_code: string | null;
};

type SceneRow = {
  id: string;
  scene_id: string;
  label: string;
  body: string;
  start_frame: number;
  end_frame: number;
  binding_key: string | null;
  active_asset_id: string | null;
  approved_asset_ids_json: string;
  expected_text: string | null;
  narration_state: string;
};

type ChunkRow = {
  id: string;
  scene_id: string;
  chunk_index: number;
  start_frame: number;
  end_frame: number;
  state: string;
  cache_key: string;
  active_asset_id: string | null;
  generation: number;
  attempt_count: number;
  blob_sha256: string | null;
};

const now = (): string => nowIso();

const readJob = (db: Db, jobId: string): JobRow => {
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) throw new NightcutError("NOT_FOUND", { message: `Job ${jobId} does not exist.` });
  return row;
};

const assertLease = (db: Db, lease: Lease): JobRow => {
  const row = readJob(db, lease.jobId);
  const owner = db
    .prepare("SELECT worker_id, lease_epoch FROM jobs WHERE id = ?")
    .get(lease.jobId) as { worker_id: string | null; lease_epoch: number } | undefined;
  if (!owner || owner.worker_id !== lease.workerId || owner.lease_epoch !== lease.leaseEpoch) {
    throw new LeaseLostError(lease.jobId);
  }
  return row;
};

const setState = (
  deps: JobDeps,
  lease: Lease,
  state: string,
  options: { phase?: string | null; failureCode?: string | null; failureMessage?: string | null; terminal?: boolean } = {},
): void => {
  const { db } = deps;
  const result = db
    .prepare(
      `UPDATE jobs SET state = ?, phase = ?, failure_code = COALESCE(?, failure_code),
         failure_message = COALESCE(?, failure_message), updated_at = ?, row_version = row_version + 1,
         terminal_at = ?
       WHERE id = ? AND lease_epoch = ? AND worker_id = ?`,
    )
    .run(
      state,
      options.phase ?? null,
      options.failureCode ?? null,
      options.failureMessage ?? null,
      now(),
      options.terminal ? now() : null,
      lease.jobId,
      lease.leaseEpoch,
      lease.workerId,
    );
  if (result.changes === 0) throw new LeaseLostError(lease.jobId);
  appendEvent(db, {
    jobId: lease.jobId,
    type: "job.state",
    payload: { state, phase: options.phase ?? null, failureCode: options.failureCode ?? null },
    actor: "WORKER",
    generation: readJob(db, lease.jobId).generation,
  });
  deps.log("job.state", { jobId: lease.jobId, state, phase: options.phase ?? null });
};

const controlRequested = (db: Db, jobId: string): string | null => {
  const row = db.prepare("SELECT desired_control FROM jobs WHERE id = ?").get(jobId) as
    | { desired_control: string | null }
    | undefined;
  return row?.desired_control ?? null;
};

const counts = (db: Db, jobId: string) => {
  const scenes = db.prepare("SELECT COUNT(*) AS n FROM job_scenes WHERE job_id = ?").get(jobId) as { n: number };
  const verifiedScenes = db
    .prepare("SELECT COUNT(*) AS n FROM job_scenes WHERE job_id = ? AND narration_state IN ('PASS','NOT_APPLICABLE')")
    .get(jobId) as { n: number };
  const chunks = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ?").get(jobId) as { n: number };
  const committed = db
    .prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ? AND state = 'COMMITTED'")
    .get(jobId) as { n: number };
  return {
    scenes: scenes.n,
    verifiedScenes: verifiedScenes.n,
    chunks: chunks.n,
    committedChunks: committed.n,
  };
};

const persistCounts = (db: Db, jobId: string): void => {
  db.prepare("UPDATE jobs SET counts_json = ? WHERE id = ?").run(JSON.stringify(counts(db, jobId)), jobId);
};

const manifestOf = (db: Db, jobId: string): { manifest: ProjectManifest; manifestHash: string; projectName: string } => {
  const job = readJob(db, jobId);
  const version = db
    .prepare(
      `SELECT v.manifest_json, v.manifest_hash, p.name FROM project_versions v
       JOIN projects p ON p.id = v.project_id WHERE v.id = ?`,
    )
    .get(job.project_version_id) as { manifest_json: string; manifest_hash: string; name: string } | undefined;
  if (!version) throw new NightcutError("NOT_FOUND", { message: "The project version for this job is gone." });
  return {
    manifest: JSON.parse(version.manifest_json) as ProjectManifest,
    manifestHash: version.manifest_hash,
    projectName: version.name,
  };
};

const sceneRows = (db: Db, jobId: string): SceneRow[] =>
  db
    .prepare("SELECT * FROM job_scenes WHERE job_id = ? ORDER BY start_frame")
    .all(jobId) as unknown as SceneRow[];

const chunkRows = (db: Db, jobId: string): ChunkRow[] =>
  db
    .prepare(
      `SELECT c.* FROM chunks c JOIN job_scenes s ON s.id = c.scene_id
       WHERE c.job_id = ? ORDER BY s.start_frame, c.chunk_index`,
    )
    .all(jobId) as unknown as ChunkRow[];

const updateScene = (db: Db, sceneRowId: string, narrationState: string): void => {
  db.prepare("UPDATE job_scenes SET narration_state = ?, state = ?, updated_at = ? WHERE id = ?").run(
    narrationState,
    narrationState === "PASS" ? "VERIFIED" : narrationState === "FAIL" ? "REPAIR_REQUIRED" : "VERIFYING",
    now(),
    sceneRowId,
  );
};

const recordCheck = (
  db: Db,
  input: {
    jobId: string;
    sceneId: string | null;
    artifactKind: string;
    artifactSha256: string | null;
    generation: number;
    type: string;
    status: ReportCheck["status"];
    config: unknown;
    result: unknown;
    elapsedMs?: number | null;
  },
): string => {
  const id = newId("chk");
  db.prepare(
    `INSERT INTO checks (id, job_id, scene_id, artifact_kind, artifact_sha256, generation, type, status,
       config_json, result_json, elapsed_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    input.jobId,
    input.sceneId,
    input.artifactKind,
    input.artifactSha256,
    input.generation,
    input.type,
    input.status,
    JSON.stringify(input.config),
    JSON.stringify(input.result),
    input.elapsedMs ?? null,
    now(),
  );
  appendEvent(db, {
    jobId: input.jobId,
    type: "check.completed",
    payload: { checkId: id, type: input.type, status: input.status, sceneId: input.sceneId },
    actor: "WORKER",
    generation: input.generation,
  });
  return id;
};

const recordFinding = (
  db: Db,
  input: {
    checkId: string;
    jobId: string;
    sceneId: string | null;
    code: string;
    severity: "BLOCKING" | "ADVISORY" | "INFO";
    startMs?: number | null;
    endMs?: number | null;
    expected?: string | null;
    observed?: string | null;
    confidence?: number | null;
    evidence?: unknown;
  },
): string => {
  const id = newId("fnd");
  db.prepare(
    `INSERT INTO findings (id, check_id, job_id, scene_id, code, severity, start_ms, end_ms, expected, observed,
       confidence, evidence_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'OPEN', ?)`,
  ).run(
    id,
    input.checkId,
    input.jobId,
    input.sceneId,
    input.code,
    input.severity,
    input.startMs ?? null,
    input.endMs ?? null,
    input.expected ?? null,
    input.observed ?? null,
    input.confidence ?? null,
    JSON.stringify(input.evidence ?? null),
    now(),
  );
  appendEvent(db, {
    jobId: input.jobId,
    type: "finding.opened",
    payload: {
      findingId: id,
      code: input.code,
      severity: input.severity,
      sceneId: input.sceneId,
      expected: input.expected ?? null,
      observed: input.observed ?? null,
    },
    actor: "WORKER",
  });
  return id;
};

/** Creates the scene and chunk plan. Idempotent: a re-run never duplicates rows. */
const planJob = (deps: JobDeps, lease: Lease): void => {
  const { db } = deps;
  const job = assertLease(db, lease);
  const { manifest, manifestHash } = manifestOf(db, job.id);
  const assetHashById = new Map(manifest.assets.map((asset) => [asset.id, asset.sha256]));
  const scenesById = new Map(manifest.scenes.map((scene) => [scene.id, scene]));

  immediate(db, () => {
    for (const scene of manifest.scenes) {
      const sceneRowId = `${job.id}:${scene.id}`;
      db.prepare(
        `INSERT OR IGNORE INTO job_scenes (id, job_id, scene_id, label, body, start_frame, end_frame, binding_key,
           active_asset_id, approved_asset_ids_json, expected_text, state, narration_state, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, 'PENDING', ?, ?)`,
      ).run(
        sceneRowId,
        job.id,
        scene.id,
        scene.label,
        scene.body,
        scene.startFrame,
        scene.endFrame,
        scene.narration?.bindingKey ?? null,
        scene.narration?.activeAssetId ?? null,
        JSON.stringify(scene.narration?.approvedAssetIds ?? []),
        scene.narration?.expectedText ?? null,
        scene.narration ? "PENDING" : "NOT_APPLICABLE",
        now(),
      );

      const current = db.prepare("SELECT active_asset_id FROM job_scenes WHERE id = ?").get(sceneRowId) as
        | { active_asset_id: string | null }
        | undefined;
      const activeAssetId = current?.active_asset_id ?? null;

      for (const chunk of planChunks(scene.startFrame, scene.endFrame)) {
        const dependencyDigest = sha256(
          [
            ...scene.dependencyAssetIds.map((id) => `${id}:${assetHashById.get(id) ?? "missing"}`),
            ...(scene.dependsOnSceneIds ?? []).flatMap((sceneId) =>
              (scenesById.get(sceneId)?.dependencyAssetIds ?? []).map((id) => `${id}:${assetHashById.get(id) ?? "missing"}`),
            ),
          ].join("|"),
        );
        const cacheKey = chunkCacheKey({
          sourceDigest: manifestHash,
          compositionId: manifest.compositionId,
          startFrame: chunk.startFrame,
          endFrame: chunk.endFrame,
          baseProps: manifest.baseProps ?? { title: manifest.name },
          activeAssetId,
          dependencyDigest,
          fps: manifest.fps,
          width: manifest.width,
          height: manifest.height,
        });
        db.prepare(
          `INSERT OR IGNORE INTO chunks (id, job_id, scene_id, chunk_index, start_frame, end_frame, state, cache_key,
             active_asset_id, generation, attempt_count, updated_at)
           VALUES (?,?,?,?,?,?, 'PENDING', ?,?,?,0,?)`,
        ).run(
          `${job.id}:${scene.id}:${chunk.index}`,
          job.id,
          sceneRowId,
          chunk.index,
          chunk.startFrame,
          chunk.endFrame,
          cacheKey,
          activeAssetId,
          job.generation,
          now(),
        );
      }
    }
    persistCounts(db, job.id);
  });

  appendEvent(db, {
    jobId: job.id,
    type: "job.planned",
    payload: counts(db, job.id),
    actor: "WORKER",
    generation: job.generation,
  });
};

const buildPlan = (db: Db, jobId: string, manifest: ProjectManifest): PropPlan => {
  const scenes = sceneRows(db, jobId);
  const bindings: Record<string, string> = {};
  for (const scene of scenes) {
    if (scene.binding_key && scene.active_asset_id) bindings[scene.binding_key] = scene.active_asset_id;
  }
  return {
    baseProps: { title: manifest.baseProps?.title ?? manifest.name },
    scenePlan: scenes.map((scene) => ({
      id: scene.scene_id,
      label: scene.label,
      body: scene.body,
      startFrame: scene.start_frame,
      endFrame: scene.end_frame,
      bindingKey: scene.binding_key,
      approvedAssetIds: JSON.parse(scene.approved_asset_ids_json) as string[],
    })),
    narrationBindings: bindings,
    declaredAssetIds: manifest.assets.map((asset) => asset.id),
  };
};

type PauseOutcome = "continue" | "paused" | "cancelled" | "stopped";

const ACTIVE_JOB_STATES = [
  "QUEUED",
  "PREPARING",
  "RENDERING",
  "VERIFYING",
  "REPAIRING",
  "ASSEMBLING",
  "FINAL_VERIFYING",
  "BACKING_UP",
];

/** True while the job is still ours and still meant to run. */
const stillActive = (db: Db, lease: Lease): boolean => {
  const row = readJob(db, lease.jobId);
  return ACTIVE_JOB_STATES.includes(row.state) && row.desired_control !== "pause" && row.desired_control !== "cancel";
};

const honourControl = (deps: JobDeps, lease: Lease): PauseOutcome => {
  const control = controlRequested(deps.db, lease.jobId);
  if (control === "pause") {
    setState(deps, lease, "PAUSED", { phase: "paused_by_owner" });
    deps.db.prepare("UPDATE jobs SET desired_control = NULL WHERE id = ?").run(lease.jobId);
    return "paused";
  }
  if (control === "cancel") {
    setState(deps, lease, "CANCELLED", { phase: "cancelled_by_owner", terminal: true });
    deps.db.prepare("UPDATE jobs SET desired_control = NULL WHERE id = ?").run(lease.jobId);
    return "cancelled";
  }
  return "continue";
};

const verifyChunkMedia = async (
  deps: JobDeps,
  manifest: ProjectManifest,
  chunk: ChunkRow,
  file: string,
): Promise<{ ok: boolean; detail: string; probe: Awaited<ReturnType<typeof probeMedia>> | null }> => {
  const expectedFrames = chunk.end_frame - chunk.start_frame;
  try {
    const probe = await probeMedia(file, deps.config);
    const problems: string[] = [];
    if (probe.video === null) problems.push("no video stream");
    else {
      if (probe.video.frameCount !== expectedFrames) {
        problems.push(`frame count ${String(probe.video.frameCount)} != ${expectedFrames}`);
      }
      if (probe.video.width !== manifest.width || probe.video.height !== manifest.height) {
        problems.push(`resolution ${probe.video.width}x${probe.video.height} != ${manifest.width}x${manifest.height}`);
      }
      if (probe.video.codec !== "h264") problems.push(`video codec ${probe.video.codec}`);
    }
    // Every scene carries a narration track, so a chunk without audio is a real
    // defect and would also break the exact-frame assembly join.
    if (probe.audio === null) problems.push("no audio stream");
    const decode = await decodeCheck(file, deps.config);
    if (!decode.ok) problems.push(`decode errors: ${decode.errors.slice(0, 3).join(" | ")}`);
    if (problems.length > 0) return { ok: false, detail: problems.join("; "), probe };
    return {
      ok: true,
      detail: `${expectedFrames} frames, ${manifest.width}x${manifest.height}, ${probe.video?.fps ?? "?"} fps, decode clean`,
      probe,
    };
  } catch (error) {
    return { ok: false, detail: describeGatewayError(error), probe: null };
  }
};

/** Renders every chunk that is not committed. Returns false when the run must stop. */
const renderChunks = async (deps: JobDeps, lease: Lease): Promise<PauseOutcome> => {
  const { db, config, blobs } = deps;
  const { manifest } = manifestOf(db, lease.jobId);

  for (;;) {
    const job = assertLease(db, lease);
    const control = honourControl(deps, lease);
    if (control !== "continue") return control;

    const pending = chunkRows(db, lease.jobId).filter((chunk) => chunk.state !== "COMMITTED");
    if (pending.length === 0) return "continue";
    const chunk = pending[0]!;

    // Reuse a verified, byte-identical artifact from another job when the cache
    // key matches. Narrative checks are keyed separately and still run.
    const cached = db
      .prepare(
        `SELECT blob_sha256 FROM chunks WHERE cache_key = ? AND state = 'COMMITTED' AND blob_sha256 IS NOT NULL
         AND job_id != ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(chunk.cache_key, lease.jobId) as { blob_sha256: string } | undefined;
    if (cached && (await blobs.exists(cached.blob_sha256))) {
      immediate(db, () => {
        db.prepare("UPDATE chunks SET state='COMMITTED', blob_sha256=?, updated_at=? WHERE id=? AND job_id=?").run(
          cached.blob_sha256,
          now(),
          chunk.id,
          lease.jobId,
        );
        db.prepare(
          `INSERT INTO artifacts (id, job_id, chunk_id, blob_sha256, kind, generation, verification_status, metadata_json, created_at)
           VALUES (?,?,?,?, 'scene_chunk', ?, 'VERIFIED', ?, ?)`,
        ).run(newId("art"), lease.jobId, chunk.id, cached.blob_sha256, job.generation, JSON.stringify({ reused: true }), now());
        recordCheck(db, {
          jobId: lease.jobId,
          sceneId: chunk.scene_id,
          artifactKind: "scene_chunk",
          artifactSha256: cached.blob_sha256,
          generation: job.generation,
          type: "CHUNK_CACHE_REUSE",
          status: "PASS",
          config: { cacheKey: chunk.cache_key },
          result: { reusedFromAnotherJob: true },
        });
        persistCounts(db, lease.jobId);
      });
      appendEvent(db, {
        jobId: lease.jobId,
        type: "chunk.reused",
        payload: { chunkId: chunk.id, sha256: cached.blob_sha256 },
        actor: "WORKER",
        generation: job.generation,
      });
      continue;
    }

    if (chunk.state === "INVALIDATED" || chunk.state === "FAILED") {
      db.prepare("UPDATE chunks SET state='PENDING', updated_at=? WHERE id=?").run(now(), chunk.id);
    }

    const attemptNumber = chunk.attempt_count + 1;
    const attemptId = newId("att");
    const attemptDir = join(directories(config.dataDir).attempts, lease.jobId, chunk.scene_id, String(chunk.chunk_index), String(attemptNumber));
    const outputPath = join(attemptDir, "segment.mp4");
    await mkdir(attemptDir, { recursive: true });

    immediate(db, () => {
      db.prepare(
        `INSERT INTO attempts (id, job_id, chunk_id, attempt_number, generation, lease_epoch, worker_id, state,
           started_at) VALUES (?,?,?,?,?,?,?, 'RUNNING', ?)`,
      ).run(attemptId, lease.jobId, chunk.id, attemptNumber, job.generation, lease.leaseEpoch, lease.workerId, now());
      db.prepare("UPDATE chunks SET state='RUNNING', attempt_count=?, updated_at=? WHERE id=?").run(
        attemptNumber,
        now(),
        chunk.id,
      );
      appendEvent(db, {
        jobId: lease.jobId,
        type: "attempt.started",
        payload: { attemptId, chunkId: chunk.id, attempt: attemptNumber, frames: [chunk.start_frame, chunk.end_frame] },
        actor: "WORKER",
        generation: job.generation,
      });
    });

    const plan = buildPlan(db, lease.jobId, manifest);
    const outcome = await renderRange({
      rendererDir: config.rendererDir,
      request: {
        schemaVersion: 1,
        entryPoint: config.entryPoint,
        compositionId: manifest.compositionId,
        plan,
        startFrame: chunk.start_frame,
        endFrame: chunk.end_frame,
        outputPath,
        concurrency: 1,
      },
      noProgressTimeoutMs: 120_000,
      // Wall-clock budget for this chunk: its own duration with a floor of five
      // minutes, capped below the 32-bit setTimeout limit.
      deadlineMs: Math.min(
        2_000_000_000,
        Math.max(5 * 60_000, ((chunk.end_frame - chunk.start_frame) / manifest.fps) * 60_000),
      ),
      onSpawn: (pid) => {
        db.prepare("UPDATE attempts SET pid = ? WHERE id = ?").run(pid, attemptId);
      },
      onEvent: (event) => {
        if (event.event === "progress") {
          db.prepare("UPDATE attempts SET progress_json = ? WHERE id = ?").run(
            JSON.stringify({ renderedFrames: event.renderedFrames, totalFrames: event.totalFrames }),
            attemptId,
          );
          appendEvent(db, {
            jobId: lease.jobId,
            type: "chunk.progress",
            payload: {
              chunkId: chunk.id,
              sceneId: chunk.scene_id,
              renderedFrames: event.renderedFrames,
              totalFrames: event.totalFrames,
            },
            actor: "WORKER",
            generation: job.generation,
          });
        }
      },
    });

    if (!outcome.ok) {
      immediate(db, () => {
        db.prepare("UPDATE attempts SET state='FAILED', ended_at=?, failure_code=? WHERE id=?").run(
          now(),
          outcome.classification,
          attemptId,
        );
        db.prepare("UPDATE chunks SET state='FAILED', failure_code=?, updated_at=? WHERE id=?").run(
          outcome.classification,
          now(),
          chunk.id,
        );
      });
      const action = await handleRenderFailure(deps, lease, chunk, outcome.classification, outcome.details, attemptNumber);
      if (action === "stop") return "stopped";
      continue;
    }

    const media = await verifyChunkMedia(deps, manifest, chunk, outcome.outputPath);
    if (!media.ok) {
      immediate(db, () => {
        db.prepare("UPDATE attempts SET state='FAILED', ended_at=?, failure_code='ARTIFACT_INVALID' WHERE id=?").run(now(), attemptId);
        db.prepare("UPDATE chunks SET state='FAILED', failure_code='ARTIFACT_INVALID', updated_at=? WHERE id=?").run(now(), chunk.id);
        const checkId = recordCheck(db, {
          jobId: lease.jobId,
          sceneId: chunk.scene_id,
          artifactKind: "scene_chunk",
          artifactSha256: null,
          generation: job.generation,
          type: "CHUNK_MEDIA",
          status: "FAIL",
          config: { expectedFrames: chunk.end_frame - chunk.start_frame, width: manifest.width, height: manifest.height },
          result: { detail: media.detail },
        });
        recordFinding(db, {
          checkId,
          jobId: lease.jobId,
          sceneId: chunk.scene_id,
          code: "CHUNK_MEDIA_INVALID",
          severity: "BLOCKING",
          observed: media.detail,
        });
      });
      const rebuild = await handleRenderFailure(
        deps,
        lease,
        chunk,
        "ARTIFACT_INVALID",
        media.detail,
        attemptNumber,
        "REBUILD_CORRUPT_CHUNK",
      );
      if (rebuild === "stop") return "stopped";
      continue;
    }

    const blob = await blobs.putFile(outcome.outputPath);
    immediate(db, () => {
      db.prepare(
        "INSERT OR IGNORE INTO blobs (id, workspace_id, sha256, bytes, relative_path, media_type, created_at, last_verified_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(newId("blb"), "ws_owner", blob.sha256, blob.bytes, `sha256/${blob.sha256.slice(0, 2)}/${blob.sha256}`, "video/mp4", now(), now());
      db.prepare("UPDATE attempts SET state='SUCCEEDED', ended_at=?, output_sha256=?, exit_code=0 WHERE id=?").run(
        now(),
        blob.sha256,
        attemptId,
      );
      db.prepare("UPDATE chunks SET state='COMMITTED', blob_sha256=?, updated_at=? WHERE id=?").run(blob.sha256, now(), chunk.id);
      db.prepare(
        `INSERT INTO artifacts (id, job_id, chunk_id, blob_sha256, kind, generation, verification_status, metadata_json, created_at)
         VALUES (?,?,?,?, 'scene_chunk', ?, 'VERIFIED', ?, ?)`,
      ).run(
        newId("art"),
        lease.jobId,
        chunk.id,
        blob.sha256,
        job.generation,
        JSON.stringify({ frames: chunk.end_frame - chunk.start_frame, probe: media.probe?.video ?? null }),
        now(),
      );
      recordCheck(db, {
        jobId: lease.jobId,
        sceneId: chunk.scene_id,
        artifactKind: "scene_chunk",
        artifactSha256: blob.sha256,
        generation: job.generation,
        type: "CHUNK_MEDIA",
        status: "PASS",
        config: { expectedFrames: chunk.end_frame - chunk.start_frame },
        result: { detail: media.detail, probe: media.probe?.video ?? null },
      });
      persistCounts(db, lease.jobId);
    });
    appendEvent(db, {
      jobId: lease.jobId,
      type: "artifact.committed",
      payload: { chunkId: chunk.id, sha256: blob.sha256, bytes: blob.bytes, frames: chunk.end_frame - chunk.start_frame },
      actor: "WORKER",
      generation: job.generation,
    });
  }
};

type FailureAction = "retry" | "stop";

/**
 * Render failure policy (PRD 9.3): bounded retries for transient faults, one
 * constrained model decision when a model is available, and NEEDS_INPUT when
 * the owner has to act. Deterministic faults are never retried blindly.
 */
const handleRenderFailure = async (
  deps: JobDeps,
  lease: Lease,
  chunk: ChunkRow,
  classification: string,
  details: string,
  attemptNumber: number,
  preferredAction?: RepairAction,
): Promise<FailureAction> => {
  const { db, config } = deps;
  const job = readJob(db, lease.jobId);
  const sceneRowId = chunk.scene_id;
  const sceneRow = db.prepare("SELECT * FROM job_scenes WHERE id = ?").get(sceneRowId) as SceneRow | undefined;
  const remaining = config.limits.maxAttemptsPerChunk - attemptNumber;

  const checkId = recordCheck(db, {
    jobId: lease.jobId,
    sceneId: sceneRowId,
    artifactKind: "scene_chunk",
    artifactSha256: null,
    generation: job.generation,
    type: "CHUNK_RENDER",
    status: "FAIL",
    config: { classification, attemptNumber },
    result: { details: details.slice(0, 2000) },
  });
  const findingId = recordFinding(db, {
    checkId,
    jobId: lease.jobId,
    sceneId: sceneRowId,
    code: classification === "ARTIFACT_INVALID" ? "ARTIFACT_CORRUPT" : "RENDER_FAILED",
    severity: "BLOCKING",
    observed: details.slice(0, 1000),
  });

  const deterministic = DETERMINISTIC_CLASSIFICATIONS.has(classification);
  if (deterministic) {
    setState(deps, lease, "NEEDS_INPUT", { phase: "render_rejected", failureCode: classification });
    return "stop";
  }

  if (remaining > 0 && classification !== "ARTIFACT_INVALID") {
    appendEvent(db, {
      jobId: lease.jobId,
      type: "policy.retry",
      payload: { chunkId: chunk.id, attempt: attemptNumber + 1, reason: classification, remaining },
      actor: "POLICY",
      generation: job.generation,
    });
    return "retry";
  }

  const allowed: RepairAction[] = ["REQUEST_INPUT", "STOP_FAILED"];
  if (preferredAction && remaining > 0) allowed.unshift(preferredAction);
  if (remaining > 0) allowed.unshift("RETRY_CHUNK");

  const evidence: RepairEvidence = {
    jobId: lease.jobId,
    generation: job.generation,
    failureId: findingId,
    failureCode: classification,
    sceneId: sceneRow?.scene_id ?? null,
    sceneLabel: sceneRow?.label ?? null,
    bindingKey: sceneRow?.binding_key ?? null,
    activeAssetId: sceneRow?.active_asset_id ?? null,
    approvedAssetIds: sceneRow ? (JSON.parse(sceneRow.approved_asset_ids_json) as string[]) : [],
    expectedText: sceneRow?.expected_text ?? null,
    heardText: null,
    wer: null,
    substitutions: null,
    missingTerms: [],
    chunkIds: [chunk.id],
    remainingAttempts: remaining,
    currentConcurrency: 1,
    logExcerpt: details.split("\n").slice(0, 20),
    allowedActions: allowed,
  };
  const context: DecisionContext = {
    jobId: lease.jobId,
    generation: job.generation,
    failureId: findingId,
    sceneId: evidence.sceneId,
    bindingKey: evidence.bindingKey,
    approvedAssetIds: evidence.approvedAssetIds,
    activeAssetId: evidence.activeAssetId,
    chunkIds: evidence.chunkIds,
    currentConcurrency: 1,
    remainingAttempts: remaining,
    allowedActions: allowed,
  };

  if (deps.connectors.ollama.client) {
    const outcome = await proposeRepair(deps.connectors.ollama.client, config.model, evidence, context);
    if (outcome.ok) {
      db.prepare(
        `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
         VALUES (?,?,?,?, 'MODEL', ?, 'VALID', ?, 'PROPOSED', ?, ?)`,
      ).run(
        newId("dec"),
        lease.jobId,
        job.generation,
        findingId,
        JSON.stringify(outcome.proposal.decision),
        outcome.proposal.decision.action,
        JSON.stringify({ model: outcome.proposal.model, attempts: outcome.proposal.attempts }),
        now(),
      );
      appendEvent(db, {
        jobId: lease.jobId,
        type: "decision.validated",
        payload: { action: outcome.proposal.decision.action, summary: describeAction(outcome.proposal.decision) },
        actor: "MODEL",
        generation: job.generation,
      });
      if (outcome.proposal.decision.action === "RETRY_CHUNK") {
        db.prepare("UPDATE chunks SET state='PENDING', updated_at=? WHERE id=?").run(now(), chunk.id);
        return "retry";
      }
    } else {
      db.prepare(
        `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
         VALUES (?,?,?,?, 'MODEL', ?, 'REJECTED', NULL, ?, ?, ?)`,
      ).run(
        newId("dec"),
        lease.jobId,
        job.generation,
        findingId,
        outcome.rawOutput === null ? null : JSON.stringify({ raw: outcome.rawOutput.slice(0, 4000) }),
        outcome.reason,
        JSON.stringify({ detail: outcome.detail, status: outcome.status, validationErrors: outcome.validationErrors }),
        now(),
      );
      deps.log("repair.model_unavailable", { jobId: lease.jobId, detail: outcome.detail });
    }
  }

  setState(deps, lease, "NEEDS_INPUT", {
    phase: "render_repair_required",
    failureCode: "RETRY_EXHAUSTED",
    failureMessage: `Scene ${sceneRow?.label ?? chunk.scene_id} failed with ${classification}. ${details.slice(0, 300)}`,
  });
  return "stop";
};

const chunkPathsForScene = async (
  deps: JobDeps,
  jobId: string,
  sceneRowId: string,
): Promise<{ paths: string[]; hashes: string[] }> => {
  const rows = deps.db
    .prepare("SELECT blob_sha256 FROM chunks WHERE job_id = ? AND scene_id = ? AND state = 'COMMITTED' ORDER BY chunk_index")
    .all(jobId, sceneRowId) as { blob_sha256: string }[];
  const paths: string[] = [];
  const hashes: string[] = [];
  for (const row of rows) {
    paths.push(deps.blobs.pathFor(row.blob_sha256));
    hashes.push(row.blob_sha256);
  }
  return { paths, hashes };
};

type SceneVerdict = {
  sceneRow: SceneRow;
  status: "PASS" | "FAIL" | "UNCERTAIN" | "NOT_APPLICABLE";
  comparison: NarrationComparison | null;
  transcript: TranscriptionResult | null;
  findingId: string | null;
};

const verifySceneNarration = async (
  deps: JobDeps,
  lease: Lease,
  scene: SceneRow,
  manifest: ProjectManifest,
  recheck: boolean,
): Promise<SceneVerdict> => {
  const { db, config } = deps;
  if (!scene.expected_text) {
    updateScene(db, scene.id, "NOT_APPLICABLE");
    return { sceneRow: scene, status: "NOT_APPLICABLE", comparison: null, transcript: null, findingId: null };
  }
  const client = deps.connectors.assemblyai.client;
  if (!client) {
    const checkId = recordCheck(db, {
      jobId: lease.jobId,
      sceneId: scene.id,
      artifactKind: "narration",
      artifactSha256: null,
      generation: readJob(db, lease.jobId).generation,
      type: "NARRATION_TRANSCRIPT",
      status: "UNCERTAIN",
      config: { transport: deps.connectors.assemblyai.status.transport },
      result: { detail: deps.connectors.assemblyai.status.detail },
    });
    const findingId = recordFinding(db, {
      checkId,
      jobId: lease.jobId,
      sceneId: scene.id,
      code: "CONNECTOR_UNAVAILABLE",
      severity: "BLOCKING",
      observed: deps.connectors.assemblyai.status.detail,
    });
    updateScene(db, scene.id, "UNCERTAIN");
    return { sceneRow: scene, status: "UNCERTAIN", comparison: null, transcript: null, findingId };
  }

  const { paths, hashes } = await chunkPathsForScene(deps, lease.jobId, scene.id);
  if (paths.length === 0) throw new Error(`Scene ${scene.scene_id} has no committed chunks to verify.`);

  const audioDir = join(directories(config.dataDir).tmp, lease.jobId);
  await mkdir(audioDir, { recursive: true });
  const audioPath = join(audioDir, `${scene.scene_id}.wav`);
  if (paths.length === 1) await extractSpeechAudio(paths[0]!, audioPath, config);
  else {
    const listPath = join(audioDir, `${scene.scene_id}.txt`);
    await writeFile(listPath, paths.map((path) => `file '${path.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
    const run = await runProcess(
      config.ffmpeg,
      ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", listPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", audioPath],
      { timeoutMs: 10 * 60_000 },
    );
    if (run.code !== 0) throw new Error(`Scene audio concat failed: ${run.stderr.slice(0, 400)}`);
  }

  const callId = newId("pc");
  db.prepare(
    `INSERT INTO provider_calls (id, job_id, provider, operation, request_digest, state, attempts, created_at, updated_at)
     VALUES (?,?, 'assemblyai', 'transcribe_scene', ?, 'SENT', 1, ?, ?)`,
  ).run(callId, lease.jobId, sha256(`${hashes.join(",")}:${scene.expected_text}`), now(), now());

  let transcript: TranscriptionResult;
  try {
    transcript = await transcribeAudioFile(client, audioPath, { models: config.sttModels });
  } catch (error) {
    db.prepare("UPDATE provider_calls SET state='FAILED', redacted_error=?, http_status=?, updated_at=? WHERE id=?").run(
      describeGatewayError(error).slice(0, 800),
      (error as { status?: number | null }).status ?? null,
      now(),
      callId,
    );
    const checkId = recordCheck(db, {
      jobId: lease.jobId,
      sceneId: scene.id,
      artifactKind: "narration",
      artifactSha256: hashes.join(","),
      generation: readJob(db, lease.jobId).generation,
      type: "NARRATION_TRANSCRIPT",
      status: "FAIL",
      config: { models: config.sttModels },
      result: { error: describeGatewayError(error) },
    });
    const findingId = recordFinding(db, {
      checkId,
      jobId: lease.jobId,
      sceneId: scene.id,
      code: "TRANSCRIPT_FAILED",
      severity: "BLOCKING",
      observed: describeGatewayError(error).slice(0, 900),
    });
    updateScene(db, scene.id, "FAIL");
    return { sceneRow: scene, status: "FAIL", comparison: null, transcript: null, findingId };
  }

  db.prepare("UPDATE provider_calls SET state='SUCCEEDED', external_id=?, http_status=200, updated_at=? WHERE id=?").run(
    transcript.transcriptId,
    now(),
    callId,
  );
  db.prepare(
    `INSERT INTO transcripts (id, job_id, scene_id, audio_blob_sha256, provider_call_id, external_id, model, language,
       status, words_json, raw_text, config_hash, created_at) VALUES (?,?,?,?,?,?,?,?, 'completed', ?,?,?,?)`,
  ).run(
    newId("trs"),
    lease.jobId,
    scene.id,
    hashes[0] ?? "",
    callId,
    transcript.transcriptId,
    transcript.model,
    transcript.language,
    JSON.stringify(transcript.words),
    transcript.text,
    sha256(`${config.sttModels.join(",")}:${hashes.join(",")}`),
    now(),
  );
  db.prepare(
    "INSERT INTO usage_ledger (id, job_id, provider_call_id, metric, quantity_int, unit, status, source, recorded_at) VALUES (?,?,?,?,?,'seconds','ACTUAL','assemblyai',?)",
  ).run(newId("use"), lease.jobId, callId, "transcribed_seconds", Math.round(transcript.audioDurationSeconds ?? 0), now());

  const criticalTerms = extractCriticalTerms(scene.expected_text);
  const comparison = compareNarration(scene.expected_text, transcript.words, { criticalTerms });
  const status = recheck && comparison.status === "UNCERTAIN" ? "FAIL" : comparison.status;

  const checkId = recordCheck(db, {
    jobId: lease.jobId,
    sceneId: scene.id,
    artifactKind: "narration",
    artifactSha256: hashes.join(","),
    generation: readJob(db, lease.jobId).generation,
    type: "NARRATION_ALIGNMENT",
    status: recheck && status === "FAIL" ? "FAIL" : comparison.status,
    config: { maxWer: 0.34, criticalTerms, models: config.sttModels, recheck },
    result: {
      wer: comparison.wer,
      substitutions: comparison.substitutions,
      deletions: comparison.deletions,
      insertions: comparison.insertions,
      heard: transcript.text,
      expected: scene.expected_text,
      reason: comparison.reason,
    },
    elapsedMs: transcript.elapsedMs,
  });

  let findingId: string | null = null;
  if (status !== "PASS") {
    findingId = recordFinding(db, {
      checkId,
      jobId: lease.jobId,
      sceneId: scene.id,
      code: comparison.reason === "NO_SPEECH" ? "NARRATION_MISSING" : "NARRATION_MISMATCH",
      severity: "BLOCKING",
      expected: scene.expected_text,
      observed: transcript.text,
      confidence: comparison.meanConfidence,
      evidence: {
        wer: comparison.wer,
        diff: diffForDisplay(comparison),
        transcriptId: transcript.transcriptId,
        tossup: comparison.unexpectedTerms.slice(0, 10),
      },
    });
  }
  updateScene(db, scene.id, status === "PASS" ? "PASS" : status === "FAIL" ? "FAIL" : "UNCERTAIN");
  appendEvent(db, {
    jobId: lease.jobId,
    type: "scene.state",
    payload: {
      sceneId: scene.scene_id,
      status,
      wer: comparison.wer,
      heard: transcript.text,
      expected: scene.expected_text,
      transcriptId: transcript.transcriptId,
    },
    actor: "WORKER",
    generation: readJob(db, lease.jobId).generation,
  });
  return { sceneRow: scene, status, comparison, transcript, findingId };
};

/** Numbers and capitalised product terms must survive transcription. */
export const extractCriticalTerms = (text: string): string[] => {
  const terms = new Set<string>();
  for (const match of text.matchAll(/\b\d+(?:[.,]\d+)?\b/g)) terms.add(match[0]);
  for (const match of text.matchAll(/\b[A-Z][a-zA-Z]{2,}\b/g)) terms.add(match[0]);
  return [...terms];
};

const verifyAllScenes = async (deps: JobDeps, lease: Lease): Promise<SceneVerdict[]> => {
  const { db } = deps;
  const { manifest } = manifestOf(db, lease.jobId);
  const verdicts: SceneVerdict[] = [];
  // Counts are what the UI shows; refresh them after verification so a verified
  // scene is never reported as pending.
  const flushCounts = () => persistCounts(db, lease.jobId);
  for (const scene of sceneRows(db, lease.jobId)) {
    const control = honourControl(deps, lease);
    if (control !== "continue") return verdicts;
    if (scene.narration_state === "PASS" || scene.narration_state === "NOT_APPLICABLE") {
      verdicts.push({ sceneRow: scene, status: scene.narration_state === "PASS" ? "PASS" : "NOT_APPLICABLE", comparison: null, transcript: null, findingId: null });
      continue;
    }
    verdicts.push(await verifySceneNarration(deps, lease, scene, manifest, scene.narration_state === "UNCERTAIN"));
    flushCounts();
  }
  flushCounts();
  return verdicts;
};

/**
 * Applies a take swap: one generation step, a new cache key for the affected
 * scene's chunks, and no change at all to any other scene's artifacts.
 */
const swapTake = (db: Db, jobId: string, sceneRowId: string, assetId: string): { generation: number; sceneKey: string } => {
  const { manifest, manifestHash } = manifestOf(db, jobId);
  const assetHashById = new Map(manifest.assets.map((asset) => [asset.id, asset.sha256]));
  const scene = db.prepare("SELECT * FROM job_scenes WHERE id = ?").get(sceneRowId) as SceneRow;
  const manifestScene = manifest.scenes.find((entry) => entry.id === scene.scene_id)!;
  const newGeneration = readJob(db, jobId).generation + 1;

  immediate(db, () => {
    db.prepare("UPDATE jobs SET generation = ?, updated_at = ?, row_version = row_version + 1 WHERE id = ?").run(
      newGeneration,
      now(),
      jobId,
    );
    db.prepare(
      "UPDATE job_scenes SET active_asset_id = ?, narration_state = 'PENDING', state = 'INVALIDATED', updated_at = ? WHERE id = ?",
    ).run(assetId, now(), sceneRowId);

    const dependencyDigest = sha256(
      manifestScene.dependencyAssetIds.map((id) => `${id}:${assetHashById.get(id) ?? "missing"}`).join("|"),
    );
    const chunks = db.prepare("SELECT * FROM chunks WHERE job_id = ? AND scene_id = ?").all(jobId, sceneRowId) as unknown as ChunkRow[];
    for (const chunk of chunks) {
      const cacheKey = chunkCacheKey({
        sourceDigest: manifestHash,
        compositionId: manifest.compositionId,
        startFrame: chunk.start_frame,
        endFrame: chunk.end_frame,
        baseProps: manifest.baseProps ?? { title: manifest.name },
        activeAssetId: assetId,
        dependencyDigest,
        fps: manifest.fps,
        width: manifest.width,
        height: manifest.height,
      });
      db.prepare(
        "UPDATE chunks SET state='INVALIDATED', active_asset_id=?, cache_key=?, generation=?, updated_at=? WHERE id=?",
      ).run(assetId, cacheKey, newGeneration, now(), chunk.id);
      db.prepare("UPDATE artifacts SET superseded_at = ? WHERE chunk_id = ? AND superseded_at IS NULL").run(now(), chunk.id);
    }
    persistCounts(db, jobId);
  });

  appendEvent(db, {
    jobId,
    type: "artifact.invalidated",
    payload: { sceneId: scene.scene_id, assetId, generation: newGeneration },
    actor: "POLICY",
    generation: newGeneration,
  });
  return { generation: newGeneration, sceneKey: scene.scene_id };
};

const applyTakeSwap = (deps: JobDeps, lease: Lease, sceneRowId: string, assetId: string): void => {
  assertLease(deps.db, lease);
  swapTake(deps.db, lease.jobId, sceneRowId, assetId);
};

/**
 * Owner-approved take swap from the review screen. Same invalidation path as a
 * model decision, recorded as an owner decision so the report shows who acted.
 */
export const ownerApproveTake = (
  deps: { db: Db; config: NightcutConfig },
  input: { jobId: string; sceneRowId: string; assetId: string; findingId: string; reason: string },
): void => {
  const { db } = deps;
  const scene = db.prepare("SELECT * FROM job_scenes WHERE id = ? AND job_id = ?").get(input.sceneRowId, input.jobId) as
    | SceneRow
    | undefined;
  if (!scene) throw new NightcutError("NOT_FOUND", { message: "That scene is not part of this production." });
  const approved = JSON.parse(scene.approved_asset_ids_json) as string[];
  if (!approved.includes(input.assetId)) {
    throw new NightcutError("NO_APPROVED_TAKE", {
      message: `Take ${input.assetId} is not approved for binding ${scene.binding_key ?? "none"}. Approved: ${approved.join(", ")}.`,
    });
  }
  if (scene.active_asset_id === input.assetId) {
    throw new NightcutError("CONFLICT", { message: `${input.assetId} is already the active take for this scene.` });
  }
  const { generation } = swapTake(db, input.jobId, input.sceneRowId, input.assetId);
  db.prepare(
    `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
     VALUES (?,?,?,?, 'OWNER', ?, 'VALID', 'USE_APPROVED_TAKE', 'EXECUTED', ?, ?)`,
  ).run(
    newId("dec"),
    input.jobId,
    generation - 1,
    input.findingId,
    JSON.stringify({ bindingKey: scene.binding_key, assetId: input.assetId, previousAssetId: scene.active_asset_id }),
    JSON.stringify({ reason: input.reason, sceneId: scene.scene_id }),
    now(),
  );
  appendEvent(db, {
    jobId: input.jobId,
    type: "decision.executed",
    payload: { actor: "OWNER", action: "USE_APPROVED_TAKE", sceneId: scene.scene_id, assetId: input.assetId, generation },
    actor: "OWNER",
    generation,
  });
};

type RepairResolution = "repaired" | "needs_input" | "stopped";

const handleNarrationRepairs = async (deps: JobDeps, lease: Lease, failures: SceneVerdict[]): Promise<RepairResolution> => {
  const { db, config } = deps;
  const job = readJob(db, lease.jobId);
  let repairedAny = false;
  const blocked: { scene: SceneRow; code: string; message: string }[] = [];

  for (const failure of failures) {
    if (failure.status !== "FAIL" || failure.findingId === null) continue;
    const scene = failure.sceneRow;
    const approved = JSON.parse(scene.approved_asset_ids_json) as string[];
    const alternatives = approved.filter((id) => id !== scene.active_asset_id);

    if (alternatives.length === 0) {
      const blockedCode = failure.comparison?.reason === "NO_SPEECH" ? "NARRATION_MISSING" : "NO_APPROVED_TAKE";
      const checkId = recordCheck(db, {
        jobId: lease.jobId,
        sceneId: scene.id,
        artifactKind: "narration",
        artifactSha256: null,
        generation: job.generation,
        type: "REPAIR_OPTIONS",
        status: "FAIL",
        config: {},
        result: { approved, active: scene.active_asset_id, reason: failure.comparison?.reason ?? null },
      });
      recordFinding(db, {
        checkId,
        jobId: lease.jobId,
        sceneId: scene.id,
        code: blockedCode,
        severity: "BLOCKING",
        observed: `Only ${scene.active_asset_id ?? "no take"} is approved for binding ${scene.binding_key ?? "none"}. Heard: ${failure.transcript?.text ?? "nothing"}`,
      });
      blocked.push({
        scene,
        code: blockedCode,
        message: `The narration for ${scene.label} does not match the approved script and no other approved take exists.`,
      });
      continue;
    }

    const allowed: RepairAction[] = ["USE_APPROVED_TAKE", "REQUEST_INPUT", "STOP_FAILED"];
    const evidence: RepairEvidence = {
      jobId: lease.jobId,
      generation: job.generation,
      failureId: failure.findingId,
      failureCode: "NARRATION_MISMATCH",
      sceneId: scene.scene_id,
      sceneLabel: scene.label,
      bindingKey: scene.binding_key,
      activeAssetId: scene.active_asset_id,
      approvedAssetIds: approved,
      expectedText: scene.expected_text,
      heardText: failure.transcript?.text ?? null,
      wer: failure.comparison?.wer ?? null,
      substitutions: failure.comparison?.substitutions ?? null,
      missingTerms: failure.comparison?.missingTerms ?? [],
      chunkIds: [],
      remainingAttempts: config.limits.maxAttemptsPerChunk,
      currentConcurrency: 1,
      logExcerpt: [`expected: ${scene.expected_text ?? ""}`, `heard: ${failure.transcript?.text ?? ""}`],
      allowedActions: allowed,
    };
    const context: DecisionContext = {
      jobId: lease.jobId,
      generation: job.generation,
      failureId: failure.findingId,
      sceneId: scene.scene_id,
      bindingKey: scene.binding_key,
      approvedAssetIds: approved,
      activeAssetId: scene.active_asset_id,
      chunkIds: [],
      currentConcurrency: 1,
      remainingAttempts: 0,
      allowedActions: allowed,
    };

    if (!deps.connectors.ollama.client) {
      await recordModelUnavailable(deps, lease, failure.findingId, "No Ollama connector is authorized for this Sprite.");
      blocked.push({
        scene,
        code: "MODEL_UNAVAILABLE",
        message: `Narration for ${scene.label} differs from the approved script. A replacement take (${alternatives.join(", ")}) is approved; approve it to resume.`,
      });
      continue;
    }

    const outcome = await proposeRepair(deps.connectors.ollama.client, config.model, evidence, context);
    if (!outcome.ok) {
      await recordModelFailure(deps, lease, failure.findingId, outcome);
      blocked.push({
        scene,
        code: "MODEL_UNAVAILABLE",
        message: `Narration for ${scene.label} differs from the approved script. ${outcome.detail.slice(0, 240)}`,
      });
      continue;
    }

    const decisionId = newId("dec");
    db.prepare(
      `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
       VALUES (?,?,?,?, 'MODEL', ?, 'VALID', ?, 'VALIDATED', ?, ?)`,
    ).run(
      decisionId,
      lease.jobId,
      job.generation,
      failure.findingId,
      JSON.stringify(outcome.proposal.decision),
      outcome.proposal.decision.action,
      JSON.stringify({ model: outcome.proposal.model, attempts: outcome.proposal.attempts }),
      now(),
    );
    appendEvent(db, {
      jobId: lease.jobId,
      type: "decision.validated",
      payload: { decisionId, action: outcome.proposal.decision.action, summary: describeAction(outcome.proposal.decision) },
      actor: "MODEL",
      generation: job.generation,
    });

    if (outcome.proposal.decision.action !== "USE_APPROVED_TAKE") {
      db.prepare("UPDATE decisions SET outcome = 'NEEDS_INPUT' WHERE id = ?").run(decisionId);
      blocked.push({
        scene,
        code: "TRANSCRIPT_UNCERTAIN",
        message: `The model chose ${outcome.proposal.decision.action}: ${outcome.proposal.decision.summary}`,
      });
      continue;
    }

    const assetId = String(outcome.proposal.decision.args.assetId);
    applyTakeSwap(deps, lease, scene.id, assetId);
    db.prepare("UPDATE decisions SET outcome = 'EXECUTED' WHERE id = ?").run(decisionId);
    appendEvent(db, {
      jobId: lease.jobId,
      type: "decision.executed",
      payload: { decisionId, action: "USE_APPROVED_TAKE", sceneId: scene.scene_id, assetId },
      actor: "POLICY",
      generation: job.generation + 1,
    });
    repairedAny = true;
    break;
  }

  if (repairedAny) return "repaired";

  const first = blocked[0];
  setState(deps, lease, "NEEDS_INPUT", {
    phase: first?.code === "NO_APPROVED_TAKE" || first?.code === "NARRATION_MISSING" ? "no_approved_replacement" : "narration_review",
    failureCode: first?.code ?? "TRANSCRIPT_UNCERTAIN",
    failureMessage:
      blocked.length > 1
        ? `${first?.message ?? "Narration review required."} (${blocked.length} scenes need review.)`
        : (first?.message ?? "Narration review required."),
  });
  return "needs_input";
};

const recordModelUnavailable = async (deps: JobDeps, lease: Lease, findingId: string, detail: string): Promise<void> => {
  deps.db.prepare(
    `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
     VALUES (?,?,?,?, 'POLICY', NULL, 'UNAVAILABLE', NULL, 'NEEDS_INPUT', ?, ?)`,
  ).run(newId("dec"), lease.jobId, readJob(deps.db, lease.jobId).generation, findingId, JSON.stringify({ detail }), now());
  appendEvent(deps.db, {
    jobId: lease.jobId,
    type: "decision.proposed",
    payload: { detail, outcome: "NEEDS_INPUT" },
    actor: "POLICY",
  });
};

const recordModelFailure = async (
  deps: JobDeps,
  lease: Lease,
  findingId: string,
  outcome: { reason: string; detail: string; rawOutput: string | null; validationErrors: string[]; status: number | null },
): Promise<void> => {
  deps.db.prepare(
    `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
     VALUES (?,?,?,?, 'MODEL', ?, 'REJECTED', NULL, ?, ?, ?)`,
  ).run(
    newId("dec"),
    lease.jobId,
    readJob(deps.db, lease.jobId).generation,
    findingId,
    outcome.rawOutput === null ? null : JSON.stringify({ raw: outcome.rawOutput.slice(0, 4000) }),
    outcome.reason,
    JSON.stringify({ detail: outcome.detail.slice(0, 1200), status: outcome.status, validationErrors: outcome.validationErrors }),
    now(),
  );
  appendEvent(deps.db, {
    jobId: lease.jobId,
    type: "decision.proposed",
    payload: { reason: outcome.reason, detail: outcome.detail.slice(0, 500) },
    actor: "MODEL",
  });
};

const assembleAndDeliver = async (deps: JobDeps, lease: Lease): Promise<void> => {
  const { db, config, blobs } = deps;
  const job = assertLease(db, lease);
  const { manifest, manifestHash, projectName } = manifestOf(db, lease.jobId);
  const dirs = directories(config.dataDir);
  const deliveryDir = join(dirs.deliveries, lease.jobId);
  await mkdir(deliveryDir, { recursive: true });

  setState(deps, lease, "ASSEMBLING", { phase: "assembly" });
  const chunks = chunkRows(db, lease.jobId);
  const missing = chunks.filter((chunk) => chunk.state !== "COMMITTED");
  if (missing.length > 0) throw new Error(`${missing.length} chunks are not committed; refusing to assemble.`);
  const orderedPaths = chunks.map((chunk) => blobs.pathFor(chunk.blob_sha256!));
  const outputPath = join(deliveryDir, `${manifest.name.replace(/[^a-zA-Z0-9_-]+/g, "-")}.mp4`);
  const assembly = await assembleChunks(orderedPaths, outputPath, {
    ...config,
    fps: manifest.fps,
    width: manifest.width,
    height: manifest.height,
    expectedFrames: manifest.durationFrames,
  });
  appendEvent(db, {
    jobId: lease.jobId,
    type: "job.assembled",
    payload: { elapsedMs: assembly.elapsedMs, chunks: chunks.length },
    actor: "WORKER",
    generation: job.generation,
  });

  setState(deps, lease, "FINAL_VERIFYING", { phase: "final_verification" });
  const checks: ReportCheck[] = [];
  const probe = await probeMedia(outputPath, config);
  const decode = await decodeCheck(outputPath, config);
  const frameOk = probe.video?.frameCount === manifest.durationFrames;
  const sizeOk = probe.video?.width === manifest.width && probe.video?.height === manifest.height;
  const fpsOk = probe.video?.fpsValue !== null && Math.abs((probe.video?.fpsValue ?? 0) - manifest.fps) < 0.01;
  const audioOk = probe.audio !== null;
  const durationTolerance = 1 / manifest.fps + 0.1;
  const durationOk =
    probe.format.durationSeconds !== null &&
    Math.abs(probe.format.durationSeconds - manifest.durationFrames / manifest.fps) <= durationTolerance;

  checks.push({
    type: "FINAL_FRAME_COUNT",
    status: frameOk ? "PASS" : "FAIL",
    scope: "final export",
    detail: `${String(probe.video?.frameCount)} frames, declared ${manifest.durationFrames}`,
    observed: { frameCount: probe.video?.frameCount, declared: manifest.durationFrames },
  });
  checks.push({
    type: "FINAL_FORMAT",
    status: sizeOk && fpsOk && audioOk ? "PASS" : "FAIL",
    scope: "final export",
    detail: `${String(probe.video?.width)}x${String(probe.video?.height)} ${String(probe.video?.fps)} fps, ${probe.video?.codec ?? "no video"}, audio ${probe.audio?.codec ?? "none"} ${String(probe.audio?.sampleRate ?? 0)} Hz`,
    observed: { video: probe.video, audio: probe.audio },
  });
  checks.push({
    type: "FINAL_DECODE",
    status: decode.ok ? "PASS" : "FAIL",
    scope: "all streams",
    detail: decode.ok ? `full decode clean in ${decode.elapsedMs} ms` : decode.errors.slice(0, 3).join(" | "),
    observed: { errors: decode.errors },
  });
  checks.push({
    type: "FINAL_DURATION",
    status: durationOk ? "PASS" : "WARN",
    scope: "container",
    detail: `${(probe.format.durationSeconds ?? 0).toFixed(3)} s, expected ${(manifest.durationFrames / manifest.fps).toFixed(3)} s (tolerance ${durationTolerance.toFixed(3)} s)`,
    observed: { duration: probe.format.durationSeconds },
  });

  const events = await detectMediaEvents(outputPath, config);
  const intentionalSilence = manifest.scenes.flatMap((scene) =>
    (scene.intentionalSilenceRanges ?? []).map(([start, end]) => ({
      startMs: Math.round((start / manifest.fps) * 1000),
      endMs: Math.round((end / manifest.fps) * 1000),
    })),
  );
  const intentionalBlack = manifest.scenes.flatMap((scene) =>
    (scene.intentionalBlackRanges ?? []).map(([start, end]) => ({
      startMs: Math.round((start / manifest.fps) * 1000),
      endMs: Math.round((end / manifest.fps) * 1000),
    })),
  );
  const overlaps = (ms: number, ranges: { startMs: number; endMs: number }[]) =>
    ranges.some((range) => ms >= range.startMs - 50 && ms <= range.endMs + 50);
  const unexpectedSilence = events.silence.filter((interval) => !overlaps(interval.startMs, intentionalSilence));
  const unexpectedBlack = events.black.filter((interval) => !overlaps(interval.startMs, intentionalBlack));

  checks.push({
    type: "SILENCE",
    status: unexpectedSilence.length === 0 ? "PASS" : "WARN",
    scope: "final mix",
    detail:
      unexpectedSilence.length === 0
        ? "no unexpected silence detected (threshold -50 dBFS, 0.5 s)"
        : `${unexpectedSilence.length} silence interval(s): ${unexpectedSilence.map((entry) => `${entry.startMs}-${entry.endMs} ms`).join(", ")}`,
    observed: { intervals: events.silence, intentionalSilence, threshold: { noiseDb: -50, minDurationSeconds: 0.5 } },
  });
  checks.push({
    type: "BLACK_FRAMES",
    status: unexpectedBlack.length === 0 ? "PASS" : "WARN",
    scope: "final video",
    detail:
      unexpectedBlack.length === 0
        ? "no unexpected black intervals (pix_th 0.10, 0.5 s)"
        : `${unexpectedBlack.length} black interval(s): ${unexpectedBlack.map((entry) => `${entry.startMs}-${entry.endMs} ms`).join(", ")}`,
    observed: { intervals: events.black, intentionalBlack, thresholds: { pixelThreshold: 0.1, minDurationSeconds: 0.5 } },
  });
  checks.push({
    type: "FREEZE",
    status: events.freeze.length === 0 ? "PASS" : "WARN",
    scope: "final video",
    detail:
      events.freeze.length === 0
        ? "no freeze intervals (n 0.001, 2 s)"
        : `${events.freeze.length} freeze interval(s)`,
    observed: { intervals: events.freeze, thresholds: { noise: 0.001, minDurationSeconds: 2 } },
  });
  checks.push({
    type: "LOUDNESS",
    status:
      events.loudness.integratedLufs !== null && events.loudness.integratedLufs >= -18 && events.loudness.integratedLufs <= -14
        ? "PASS"
        : "WARN",
    scope: "final mix",
    detail: `integrated ${events.loudness.integratedLufs ?? "n/a"} LUFS, true peak ${events.loudness.truePeakDb ?? "n/a"} dBFS (advisory target -16 LUFS ±2)`,
    observed: events.loudness,
  });

  const finalChecksPass = checks.every((check) => check.status === "PASS" || check.status === "WARN");

  // Final narration pass on the delivered audio itself.
  const speechPath = join(deliveryDir, "final-speech.wav");
  await extractSpeechAudio(outputPath, speechPath, config);
  const sceneReports: ReportScene[] = [];
  let fullWordList: HeardWord[] = [];
  const client = deps.connectors.assemblyai.client;

  if (!client) {
    for (const check of checks) {
      db.prepare(
        `INSERT INTO checks (id, job_id, scene_id, artifact_kind, artifact_sha256, generation, type, status, config_json, result_json, elapsed_ms, created_at)
         VALUES (?,?, NULL, 'final_export', NULL, ?, ?, ?, '{}', ?, NULL, ?)`,
      ).run(newId("chk"), lease.jobId, job.generation, check.type, check.status, JSON.stringify(check.observed), now());
    }
    setState(deps, lease, "NEEDS_INPUT", {
      phase: "final_narration_unverified",
      failureCode: "CONNECTOR_UNAVAILABLE",
      failureMessage: "The export is assembled but final narration could not be transcribed because no AssemblyAI transport is configured.",
    });
    return;
  }

  const finalCallId = newId("pc");
  let finalTranscript: TranscriptionResult;
  try {
    finalTranscript = await transcribeAudioFile(client, speechPath, { models: config.sttModels });
  } catch (error) {
    setState(deps, lease, "NEEDS_INPUT", {
      phase: "final_narration_unverified",
      failureCode: classifyProviderFailure(error) === "UNAUTHORIZED" ? "CONNECTOR_UNAVAILABLE" : "TRANSCRIPT_UNCERTAIN",
      failureMessage: `The export is assembled but final transcription failed: ${describeGatewayError(error).slice(0, 300)}`,
    });
    return;
  }
  fullWordList = finalTranscript.words;
  db.prepare(
    "INSERT INTO usage_ledger (id, job_id, provider_call_id, metric, quantity_int, unit, status, source, recorded_at) VALUES (?,?,?,?,?,'seconds','ACTUAL','assemblyai',?)",
  ).run(newId("use"), lease.jobId, finalCallId, "transcribed_seconds", Math.round(finalTranscript.audioDurationSeconds ?? 0), now());

  let blocking = !finalChecksPass;
  for (const sceneRow of sceneRows(db, lease.jobId)) {
    if (!sceneRow.expected_text) {
      sceneReports.push({
        sceneId: sceneRow.scene_id,
        label: sceneRow.label,
        startFrame: sceneRow.start_frame,
        endFrame: sceneRow.end_frame,
        bindingKey: sceneRow.binding_key,
        activeAssetId: sceneRow.active_asset_id,
        expectedText: null,
        heardText: null,
        wer: null,
        status: "PENDING",
        diff: null,
      });
      continue;
    }
    const sceneStartMs = (sceneRow.start_frame / manifest.fps) * 1000;
    const sceneEndMs = (sceneRow.end_frame / manifest.fps) * 1000;
    const sceneWords = finalTranscript.words.filter(
      (word) => word.end >= sceneStartMs - 200 && word.start <= sceneEndMs + 200,
    );
    const comparison = compareNarration(sceneRow.expected_text, sceneWords, {
      criticalTerms: extractCriticalTerms(sceneRow.expected_text),
    });
    const heard = sceneWords.map((word) => word.text).join(" ");
    if (comparison.status === "FAIL") blocking = true;
    sceneReports.push({
      sceneId: sceneRow.scene_id,
      label: sceneRow.label,
      startFrame: sceneRow.start_frame,
      endFrame: sceneRow.end_frame,
      bindingKey: sceneRow.binding_key,
      activeAssetId: sceneRow.active_asset_id,
      expectedText: sceneRow.expected_text,
      heardText: heard,
      wer: comparison.wer,
      status: comparison.status,
      diff: diffForDisplay(comparison),
    });
    const checkId = recordCheck(db, {
      jobId: lease.jobId,
      sceneId: sceneRow.id,
      artifactKind: "final_export",
      artifactSha256: null,
      generation: job.generation,
      type: "FINAL_NARRATION",
      status: comparison.status,
      config: { window: [sceneStartMs, sceneEndMs], models: config.sttModels },
      result: { wer: comparison.wer, heard, expected: sceneRow.expected_text, reason: comparison.reason },
    });
    if (comparison.status === "FAIL") {
      recordFinding(db, {
        checkId,
        jobId: lease.jobId,
        sceneId: sceneRow.id,
        code: "FINAL_NARRATION_MISMATCH",
        severity: "BLOCKING",
        startMs: Math.round(sceneStartMs),
        endMs: Math.round(sceneEndMs),
        expected: sceneRow.expected_text,
        observed: heard,
        confidence: comparison.meanConfidence,
        evidence: { wer: comparison.wer, diff: diffForDisplay(comparison), transcriptId: finalTranscript.transcriptId },
      });
    }
  }

  const srt = buildSrt(fullWordList);
  const vtt = buildVtt(fullWordList);
  const srtSha = sha256(srt);
  const vttSha = sha256(vtt);
  const finalBlob = await blobs.putFile(outputPath);

  const report: VerificationReport = {
    schemaVersion: 1,
    jobId: lease.jobId,
    projectName,
    sourceHash: manifestHash,
    manifestHash,
    generation: job.generation,
    generatedAt: now(),
    delivered: !blocking,
    scope: [
      "exact frame count via ffprobe -count_frames",
      "full decode of video and audio with -xerror",
      "resolution, frame rate, container duration",
      "silence, black, freeze and loudness (advisory thresholds recorded)",
      "narration transcribed from the delivered audio and aligned per scene",
      "captions generated from transcript word timings",
    ],
    limitations: [
      "Narration checks confirm words against the approved script; they do not judge delivery quality or intent.",
      "Black, freeze and loudness checks are advisory against recorded thresholds, not universal broadcast standards.",
      "Off-Sprite backup is not configured on this deployment, so recovery is limited to this Sprite's disk.",
    ],
    output: {
      sha256: finalBlob.sha256,
      bytes: finalBlob.bytes,
      frames: probe.video?.frameCount ?? null,
      durationSeconds: probe.format.durationSeconds,
      width: probe.video?.width ?? null,
      height: probe.video?.height ?? null,
      fps: probe.video?.fps ?? null,
      videoCodec: probe.video?.codec ?? null,
      audioCodec: probe.audio?.codec ?? null,
      audioSampleRate: probe.audio?.sampleRate ?? null,
    },
    checks: [
      ...checks,
      ...sceneReports
        .filter((scene) => scene.expectedText !== null)
        .map<ReportCheck>((scene) => ({
          type: `NARRATION_${scene.sceneId.toUpperCase()}`,
          status: scene.status === "PENDING" ? "UNCERTAIN" : scene.status,
          scope: scene.label,
          detail: `WER ${scene.wer?.toFixed(3) ?? "n/a"} against the approved script`,
          observed: { expected: scene.expectedText, heard: scene.heardText },
        })),
    ],
    scenes: sceneReports,
    findings: (
      db.prepare("SELECT code, severity, scene_id, expected, observed FROM findings WHERE job_id = ? AND status = 'OPEN'").all(lease.jobId) as {
        code: string;
        severity: string;
        scene_id: string | null;
        expected: string | null;
        observed: string | null;
      }[]
    ).map((row) => ({
      code: row.code,
      severity: row.severity,
      sceneId: row.scene_id,
      expected: row.expected,
      observed: row.observed,
    })),
    decisions: (
      db.prepare("SELECT actor, action, outcome, validation_status FROM decisions WHERE job_id = ? ORDER BY created_at").all(lease.jobId) as {
        actor: string;
        action: string | null;
        outcome: string | null;
        validation_status: string;
      }[]
    ).map((row) => ({ actor: row.actor, action: row.action, outcome: row.outcome, validation: row.validation_status })),
    backup: {
      target: "Sprite local data directory",
      state: "LOCAL_ONLY",
      verifiedAt: null,
      note: "No S3-compatible backup target is configured on this deployment.",
    },
    captions: { srtSha256: srtSha, vttSha256: vttSha, cues: (srt.match(/-->/g) ?? []).length },
    toolchain: {
      node: process.version,
      remotion: "4.0.547",
      adapter: ADAPTER_VERSION,
      sttModels: config.sttModels.join(","),
      model: config.model,
    },
  };

  if (blocking) {
    const blockedReportJson = JSON.stringify(report, null, 2);
    const reportSha = sha256(blockedReportJson);
    await blobs.putText(reportSha, blockedReportJson);
    setState(deps, lease, "NEEDS_INPUT", {
      phase: "final_verification_failed",
      failureCode: "TRANSCRIPT_UNCERTAIN",
      failureMessage: "The assembled export did not pass every required check. Review the findings.",
    });
    return;
  }

  setState(deps, lease, "BACKING_UP", { phase: "backup" });
  const backupDir = join(dirs.backup, lease.jobId);
  await mkdir(backupDir, { recursive: true });
  const srtPath = join(deliveryDir, "captions.srt");
  const vttPath = join(deliveryDir, "captions.vtt");
  await writeFile(srtPath, srt, "utf8");
  await writeFile(vttPath, vtt, "utf8");
  const srtBlob = await blobs.putFile(srtPath);
  const vttBlob = await blobs.putFile(vttPath);
  // One serialisation is both hashed and stored, so the recorded sha256 always
  // describes the exact bytes of the report artifact.
  const reportJson = JSON.stringify(report, null, 2);
  const reportSha = sha256(reportJson);
  const reportJsonPath = join(deliveryDir, "report.json");
  await blobs.putText(reportSha, reportJson);
  await writeFile(reportJsonPath, reportJson, "utf8");
  const htmlPath = join(deliveryDir, "report.html");
  await writeFile(htmlPath, renderReportHtml(report), "utf8");

  const blobHashes = db
    .prepare("SELECT DISTINCT sha256 FROM blobs WHERE workspace_id = 'ws_owner'")
    .all() as { sha256: string }[];
  const snapshotPath = join(backupDir, "nightcut.sqlite");
  db.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  const manifestRecord = {
    jobId: lease.jobId,
    generation: job.generation,
    createdAt: now(),
    outputSha256: finalBlob.sha256,
    reportSha256: reportSha,
    srtSha256: srtSha,
    vttSha256: vttSha,
    blobs: blobHashes.map((row) => row.sha256),
    sqliteSnapshot: "nightcut.sqlite",
    scope: "local",
  };
  const backupManifestHash = sha256(JSON.stringify(manifestRecord));
  await writeFile(join(backupDir, "manifest.json"), JSON.stringify(manifestRecord, null, 2), "utf8");
  const backupId = newId("bkp");
  db.prepare(
    `INSERT INTO backups (id, job_id, target, manifest_blob_sha256, manifest_hash, object_count, state, verified_at, created_at)
     VALUES (?,?, 'local', ?, ?, ?, 'LOCAL_ONLY', ?, ?)`,
  ).run(backupId, lease.jobId, null, backupManifestHash, blobHashes.length, now(), now());

  const deliveryId = newId("dlv");
  const deliveryManifest = {
    deliveryId,
    jobId: lease.jobId,
    generation: job.generation,
    output: { sha256: finalBlob.sha256, bytes: finalBlob.bytes, name: `${manifest.name}.mp4` },
    report: { sha256: reportSha },
    captions: { srt: srtSha, vtt: vttSha, cues: report.captions.cues },
    backup: { id: backupId, state: "LOCAL_ONLY", manifestHash: backupManifestHash },
    verifiedAt: now(),
    checks: checks.map((check) => ({ type: check.type, status: check.status })),
  };
  db.prepare(
    `INSERT INTO artifacts (id, job_id, chunk_id, blob_sha256, kind, generation, verification_status, metadata_json, created_at)
     VALUES (?,?, NULL, ?, 'final_export', ?, 'VERIFIED', ?, ?)`,
  ).run(newId("art"), lease.jobId, finalBlob.sha256, job.generation, JSON.stringify({ deliveryId }), now());
  db.prepare(
    `INSERT INTO artifacts (id, job_id, chunk_id, blob_sha256, kind, generation, verification_status, metadata_json, created_at)
     VALUES (?,?, NULL, ?, 'report', ?, 'VERIFIED', ?, ?)`,
  ).run(newId("art"), lease.jobId, reportSha, job.generation, JSON.stringify({ deliveryId }), now());

  immediate(db, () => {
    db.prepare(
      `INSERT INTO deliveries (id, job_id, generation, final_blob_sha256, report_blob_sha256, srt_blob_sha256,
         vtt_blob_sha256, manifest_json, verified_at, backup_id, availability, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'available', ?)`,
    ).run(
      deliveryId,
      lease.jobId,
      job.generation,
      finalBlob.sha256,
      reportSha,
      srtBlob.sha256,
      vttBlob.sha256,
      JSON.stringify(deliveryManifest),
      now(),
      backupId,
      now(),
    );
  });

  setState(deps, lease, "DELIVERED", { phase: "delivered", terminal: true });
  appendEvent(db, {
    jobId: lease.jobId,
    type: "delivery.ready",
    payload: { deliveryId, sha256: finalBlob.sha256, bytes: finalBlob.bytes },
    actor: "WORKER",
    generation: job.generation,
  });
};

export const runJob = async (deps: JobDeps, lease: Lease): Promise<void> => {
  const { db, config } = deps;
  try {
    assertLease(db, lease);
    const job = readJob(db, lease.jobId);
    if (job.state === "DELIVERED" || job.state === "CANCELLED") return;

    setState(deps, lease, "PREPARING", { phase: "planning" });
    planJob(deps, lease);
    setState(deps, lease, "RENDERING", { phase: "scene_rendering" });

    const renderOutcome = await renderChunks(deps, lease);
    if (renderOutcome !== "continue") return;

    setState(deps, lease, "VERIFYING", { phase: "narration_verification" });
    let repairsApplied = 0;
    for (;;) {
      if (!stillActive(db, lease)) return;
      const verdicts = await verifyAllScenes(deps, lease);
      if (!stillActive(db, lease)) return;
      const failures = verdicts.filter((verdict) => verdict.status === "FAIL");
      const uncertain = verdicts.filter((verdict) => verdict.status === "UNCERTAIN");
      if (failures.length === 0 && uncertain.length === 0) break;

      if (uncertain.length > 0) {
        const target = uncertain[0]!;
        setState(deps, lease, "NEEDS_INPUT", {
          phase: "narration_review",
          failureCode: "TRANSCRIPT_UNCERTAIN",
          failureMessage: `The spoken take for ${target.sceneRow.label} could not be confirmed. ${target.comparison ? `WER ${target.comparison.wer}` : ""}`.trim(),
        });
        return;
      }

      repairsApplied += 1;
      if (repairsApplied > config.limits.maxRepairCycles) {
        setState(deps, lease, "NEEDS_INPUT", {
          phase: "repair_exhausted",
          failureCode: "RETRY_EXHAUSTED",
          failureMessage: `Repair cycles for generation ${job.generation} are exhausted.`,
        });
        return;
      }

      setState(deps, lease, "REPAIRING", { phase: "narration_repair" });
      const resolution = await handleNarrationRepairs(deps, lease, failures);
      if (resolution !== "repaired") return;

      const rerender = await renderChunks(deps, lease);
      if (rerender !== "continue") return;
      setState(deps, lease, "VERIFYING", { phase: "reverify_after_repair" });
    }

    if (!stillActive(db, lease)) return;
    await assembleAndDeliver(deps, lease);
  } catch (error) {
    if (error instanceof LeaseLostError) {
      deps.log("job.lease_lost", { jobId: lease.jobId });
      return;
    }
    const detail = describeGatewayError(error);
    deps.log("job.failed", { jobId: lease.jobId, detail });
    try {
      const state = readJob(db, lease.jobId).state;
      if (state !== "DELIVERED" && state !== "CANCELLED") {
        setState(deps, lease, "FAILED", {
          phase: "unhandled",
          failureCode: "INTERNAL",
          failureMessage: detail.slice(0, 600),
          terminal: true,
        });
      }
    } catch {
      /* lease already gone; nothing to write */
    }
  }
};

export { chunkPathsForScene };
