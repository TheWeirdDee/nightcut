import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { directories } from "./config.ts";

/**
 * Durable state (PRD 11). SQLite in WAL mode on the Sprite's persistent disk.
 *
 * Concurrency model: one worker process holds the lease, the API process only
 * takes short write transactions. Every mutable job write is fenced by
 * `lease_epoch` + `worker_id`, so a worker that lost its lease cannot commit.
 */

export type Db = DatabaseSync;

export const nowIso = (): string => new Date().toISOString();

export const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

const SCHEMA = `
-- busy_timeout comes first: the web and worker processes can open the database
-- at the same moment, and switching to WAL needs a lock.
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('owner','demo')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_credentials (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','demo'))
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  registered_source_id TEXT NOT NULL,
  composition_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS project_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  manifest_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  validated_at TEXT,
  validation_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, manifest_hash)
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  project_version_id TEXT NOT NULL REFERENCES project_versions(id),
  asset_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  UNIQUE (project_version_id, asset_id)
);

CREATE TABLE IF NOT EXISTS briefs (
  id TEXT PRIMARY KEY,
  project_version_id TEXT NOT NULL REFERENCES project_versions(id),
  hash TEXT NOT NULL,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_version_id, hash)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  project_version_id TEXT NOT NULL REFERENCES project_versions(id),
  brief_id TEXT NOT NULL REFERENCES briefs(id),
  state TEXT NOT NULL,
  phase TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  row_version INTEGER NOT NULL DEFAULT 1,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  worker_id TEXT,
  lease_until TEXT,
  desired_control TEXT,
  counts_json TEXT,
  failure_code TEXT,
  failure_message TEXT,
  eta_seconds INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  terminal_at TEXT
);

CREATE TABLE IF NOT EXISTS job_scenes (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  scene_id TEXT NOT NULL,
  label TEXT NOT NULL,
  body TEXT NOT NULL,
  start_frame INTEGER NOT NULL,
  end_frame INTEGER NOT NULL,
  binding_key TEXT,
  active_asset_id TEXT,
  approved_asset_ids_json TEXT NOT NULL,
  expected_text TEXT,
  state TEXT NOT NULL,
  narration_state TEXT NOT NULL DEFAULT 'PENDING',
  updated_at TEXT NOT NULL,
  UNIQUE (job_id, scene_id)
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  scene_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  start_frame INTEGER NOT NULL,
  end_frame INTEGER NOT NULL,
  state TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  active_asset_id TEXT,
  generation INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  blob_sha256 TEXT,
  failure_code TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (job_id, scene_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  chunk_id TEXT NOT NULL REFERENCES chunks(id),
  attempt_number INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  lease_epoch INTEGER NOT NULL,
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL,
  pid INTEGER,
  progress_json TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  failure_code TEXT,
  output_sha256 TEXT,
  UNIQUE (chunk_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  media_type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_verified_at TEXT,
  UNIQUE (workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  chunk_id TEXT,
  blob_sha256 TEXT NOT NULL,
  kind TEXT NOT NULL,
  generation INTEGER NOT NULL,
  verification_status TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  superseded_at TEXT
);

CREATE TABLE IF NOT EXISTS checks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  scene_id TEXT,
  artifact_kind TEXT NOT NULL,
  artifact_sha256 TEXT,
  generation INTEGER NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PASS','WARN','FAIL','UNCERTAIN')),
  config_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  elapsed_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  check_id TEXT NOT NULL REFERENCES checks(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  scene_id TEXT,
  code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('BLOCKING','ADVISORY','INFO')),
  start_ms INTEGER,
  end_ms INTEGER,
  expected TEXT,
  observed TEXT,
  confidence REAL,
  evidence_json TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','SUPERSEDED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  generation INTEGER NOT NULL,
  finding_id TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('MODEL','OWNER','POLICY')),
  proposal_json TEXT,
  validation_status TEXT NOT NULL,
  action TEXT,
  outcome TEXT,
  evidence_json TEXT,
  provider_call_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  generation INTEGER NOT NULL,
  final_blob_sha256 TEXT NOT NULL,
  report_blob_sha256 TEXT NOT NULL,
  srt_blob_sha256 TEXT,
  vtt_blob_sha256 TEXT,
  manifest_json TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  backup_id TEXT,
  availability TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  job_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  generation INTEGER,
  occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_calls (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  provider TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('INTENT','SENT','SUCCEEDED','FAILED','UNKNOWN')),
  external_id TEXT,
  http_status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  redacted_error TEXT,
  next_poll_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transcripts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  scene_id TEXT,
  audio_blob_sha256 TEXT NOT NULL,
  provider_call_id TEXT,
  external_id TEXT,
  model TEXT,
  language TEXT,
  status TEXT NOT NULL,
  words_json TEXT,
  raw_text TEXT,
  config_hash TEXT NOT NULL,
  deleted_provider_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  provider_call_id TEXT,
  metric TEXT NOT NULL,
  quantity_int INTEGER NOT NULL,
  unit TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  target TEXT NOT NULL,
  manifest_blob_sha256 TEXT,
  manifest_hash TEXT,
  object_count INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  failure_code TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connection_checks (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  elapsed_ms INTEGER,
  error_code TEXT,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id TEXT PRIMARY KEY,
  route_key TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (route_key, key_hash)
);

CREATE TABLE IF NOT EXISTS profile (
  id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_events_job ON events(job_id, sequence);
CREATE INDEX IF NOT EXISTS idx_chunks_job ON chunks(job_id, state);
CREATE INDEX IF NOT EXISTS idx_findings_job ON findings(job_id, status);
CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id, kind);
`;

const SQLITE_BUSY = 5;
const SCHEMA_ATTEMPTS = 50;

/**
 * SQLite does not call the busy handler while another connection is switching a
 * new file to WAL, so the web and worker processes starting together on an empty
 * data directory can see SQLITE_BUSY at once. The schema is idempotent, so retry.
 */
const applySchema = (db: Db): void => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      db.exec(SCHEMA);
      return;
    } catch (error) {
      // Extended codes such as SQLITE_BUSY_RECOVERY keep the primary code in the low byte.
      const busy = (((error as { errcode?: number }).errcode ?? 0) & 0xff) === SQLITE_BUSY;
      if (!busy || attempt >= SCHEMA_ATTEMPTS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
};

export const openDb = (dataDir: string): Db => {
  const file = directories(dataDir).dbFile;
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 5000 });
  applySchema(db);
  db.prepare(
    "INSERT OR IGNORE INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)",
  ).run(1, sha256(SCHEMA).slice(0, 16), nowIso());

  const workspace = db.prepare("SELECT id FROM workspaces LIMIT 1").get() as { id: string } | undefined;
  if (!workspace) {
    db.prepare("INSERT INTO workspaces (id, name, mode, created_at) VALUES (?, ?, ?, ?)").run(
      "ws_owner",
      "Nightcut workspace",
      "owner",
      nowIso(),
    );
  }
  return db;
};

export const WORKSPACE_ID = "ws_owner";

/** Runs `fn` inside BEGIN IMMEDIATE, rolling back on any throw. */
export const immediate = <T>(db: Db, fn: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaction already closed */
    }
    throw error;
  }
};

export type EventInput = {
  jobId: string | null;
  type: string;
  payload: unknown;
  actor?: "SYSTEM" | "WORKER" | "OWNER" | "MODEL" | "POLICY";
  generation?: number | null;
};

/**
 * Appends a durable event. The sequence is a global integer, so SSE replay is a
 * cursor comparison rather than a timestamp guess.
 */
export const appendEvent = (db: Db, event: EventInput): number => {
  const result = db
    .prepare(
      `INSERT INTO events (workspace_id, job_id, event_type, payload_json, actor, generation, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      WORKSPACE_ID,
      event.jobId,
      event.type,
      JSON.stringify(event.payload),
      event.actor ?? "SYSTEM",
      event.generation ?? null,
      nowIso(),
    );
  return Number(result.lastInsertRowid);
};

export const newId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
