import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { canonicalJson, validateManifest } from "./manifest.ts";
import type { ProjectManifest } from "./manifest.ts";
import { appendEvent, immediate, newId, nowIso, sha256, WORKSPACE_ID, type Db } from "./db.ts";
import { directories, type NightcutConfig } from "./config.ts";
import { ERROR_COPY, NightcutError, describeGatewayError, type ErrorCode } from "./errors.ts";
import type { ConnectorSet } from "./connectors.ts";
import type { BlobStore } from "./media.ts";
import { ownerApproveTake, ownerConfirmTranscript } from "./pipeline.ts";
import { deleteProduction, deleteProject, EXPIRES_AT_SQL } from "./retention.ts";
import { SIMULATED_MODEL } from "./simulated.ts";
import { writeZip, ZipAbortedError, type ZipEntry } from "./zip.ts";
import { buildPreflight, renderEta } from "./preflight.ts";

/**
 * HTTP API v1 (PRD 12).
 *
 * Same-origin only, session cookie + CSRF header on mutations, typed error
 * envelope with a request id. No route trusts a workspace id from the body: the
 * session decides the workspace.
 */

export type ApiDeps = {
  db: Db;
  config: NightcutConfig;
  blobs: BlobStore;
  getConnectors: () => ConnectorSet;
  refreshConnectors: () => Promise<ConnectorSet>;
};

const MAX_BODY = 4 * 1024 * 1024;
const SESSION_COOKIE = "nc_session";
const TOKEN_BYTES = 32;

type SessionRow = { id: string; csrf_token: string; role: "owner" | "demo"; expires_at: string; login: string };

const json = (res: ServerResponse, status: number, data: unknown, meta: Record<string, unknown> = {}): void => {
  const body = JSON.stringify({ data, meta: { requestId: randomBytes(6).toString("hex"), at: nowIso(), ...meta } });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
};

const errorJson = (res: ServerResponse, error: unknown): void => {
  const requestId = randomBytes(6).toString("hex");
  // The browser gets a safe sentence and a reference; the cause stays in the log.
  if (!(error instanceof NightcutError)) {
    process.stderr.write(`${JSON.stringify({ ts: nowIso(), level: "error", component: "api", requestId, detail: error instanceof Error ? error.stack : String(error) })}\n`);
  }
  const code: ErrorCode = error instanceof NightcutError ? error.code : "INTERNAL";
  const status = error instanceof NightcutError ? error.status : 500;
  const details =
    error instanceof NightcutError
      ? { message: error.message, fieldErrors: error.fieldErrors, retryable: error.retryable }
      : { message: ERROR_COPY.INTERNAL.message, fieldErrors: [], retryable: false };
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
  });
  res.end(
    JSON.stringify({
      error: { code, ...details, action: ERROR_COPY[code].action },
      meta: { requestId, at: nowIso() },
    }),
  );
};

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY) throw new NightcutError("VALIDATION", { status: 413, message: "Request body too large." });
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NightcutError("VALIDATION", { status: 400, message: "Request body is not valid JSON." });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NightcutError("VALIDATION", { status: 400, message: "Request body must be a JSON object." });
  }
  return parsed;
};

const parseCookies = (req: IncomingMessage): Record<string, string> => {
  const header = req.headers.cookie ?? "";
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const value = part.slice(index + 1).trim();
    try {
      result[part.slice(0, index).trim()] = decodeURIComponent(value);
    } catch {
      /* a malformed cookie from another application is ignored */
    }
  }
  return result;
};

export const hashPassword = (password: string, salt = randomBytes(16).toString("hex")): { salt: string; hash: string } => ({
  salt,
  hash: scryptSync(password.normalize("NFKC"), salt, 64).toString("hex"),
});

export const verifyPassword = (password: string, salt: string, expected: string): boolean => {
  const candidate = scryptSync(password.normalize("NFKC"), salt, 64);
  const target = Buffer.from(expected, "hex");
  return candidate.length === target.length && timingSafeEqual(candidate, target);
};

export const ensureOwner = (db: Db, login: string, password: string): boolean => {
  const existing = db.prepare("SELECT id FROM owner_credentials LIMIT 1").get();
  if (existing) return false;
  if (password.length < 12) throw new Error("Owner password must be at least 12 characters.");
  const { salt, hash } = hashPassword(password);
  db.prepare(
    "INSERT INTO owner_credentials (id, login, salt, password_hash, created_at, updated_at) VALUES (?,?,?,?,?,?)",
  ).run(newId("own"), login, salt, hash, nowIso(), nowIso());
  return true;
};

const sessionFrom = (db: Db, req: IncomingMessage): SessionRow | null => {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const hashed = sha256(token);
  const session = db
    .prepare(
      `SELECT s.id, s.csrf_token, s.role, s.expires_at, COALESCE(c.login, 'demo') AS login
       FROM sessions s LEFT JOIN owner_credentials c ON s.role = 'owner'
       WHERE s.token_hash = ?`,
    )
    .get(hashed) as SessionRow | undefined;
  if (!session) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    return null;
  }
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(nowIso(), session.id);
  return session;
};

const requireSession = (db: Db, req: IncomingMessage): SessionRow => {
  const session = sessionFrom(db, req);
  if (!session) throw new NightcutError("SESSION_EXPIRED");
  return session;
};

const setSessionCookie = (res: ServerResponse, token: string, config: NightcutConfig): void => {
  const secure = config.publicOrigin.startsWith("https://") ? "; Secure" : "";
  res.setHeader(
    "set-cookie",
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}`,
  );
};

const requireCsrf = (req: IncomingMessage, session: SessionRow): void => {
  const header = req.headers["x-csrf-token"];
  if (typeof header !== "string" || header !== session.csrf_token) {
    throw new NightcutError("FORBIDDEN", { message: "CSRF token missing or stale. Reload the page." });
  }
};

const assertSameOrigin = (req: IncomingMessage, config: NightcutConfig): void => {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin === "") return;
  const allowed = new Set([
    config.publicOrigin.replace(/\/$/, ""),
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
  ]);
  if (!allowed.has(origin.replace(/\/$/, ""))) {
    throw new NightcutError("FORBIDDEN", { message: "Cross-origin mutation rejected." });
  }
};

const sessionDto = (db: Db) => {
  const owner = db.prepare("SELECT login FROM owner_credentials LIMIT 1").get() as { login: string } | undefined;
  return { ownerConfigured: owner !== undefined, login: owner?.login ?? null };
};

const PAUSABLE_STATES = ["QUEUED", "PREPARING", "RENDERING", "VERIFYING", "REPAIRING", "ASSEMBLING", "FINAL_VERIFYING"];

/** The one reviewed source this build can render, with the profile it fixes. */
const assertReviewedSource = async (config: NightcutConfig, manifest: ProjectManifest): Promise<void> => {
  const reviewed = JSON.parse(await readFile(join(config.sampleProjectDir, "manifest.json"), "utf8")) as ProjectManifest;
  const problems: { path: string; message: string }[] = [];
  for (const field of ["registeredSourceId", "compositionId", "fps", "width", "height"] as const) {
    if (manifest[field] !== reviewed[field]) {
      problems.push({ path: field, message: `The reviewed source requires ${field} = ${String(reviewed[field])}.` });
    }
  }
  if (manifest.durationFrames > reviewed.durationFrames) {
    problems.push({ path: "durationFrames", message: `The reviewed composition is ${reviewed.durationFrames} frames long.` });
  }
  // The renderer plays the take bundled under an ID, whatever a manifest says, so
  // each declared asset must be exactly that bundled file.
  for (const asset of manifest.assets) {
    const bundled = reviewed.assets.find((entry) => entry.id === asset.id);
    if (!bundled || bundled.sha256 !== asset.sha256) {
      problems.push({ path: `assets.${asset.id}`, message: "This asset is not part of the reviewed renderer build." });
    }
  }
  if (problems.length > 0) {
    throw new NightcutError("UNSUPPORTED_PROJECT", {
      fieldErrors: problems.slice(0, 20),
      message: "This manifest does not match the reviewed renderer source.",
    });
  }
};

type ConnectorState = "VERIFIED" | "UNAVAILABLE" | "NOT TESTED";

/**
 * What has actually been observed about each Sprites connector. "Configured" is
 * never reported as working, and a direct owner key says nothing about a
 * connector.
 */
const connectorSummary = (db: Db, connectors: ConnectorSet) =>
  (["ollama", "assemblyai"] as const).map((provider) => {
    const { client, status } = connectors[provider];
    const check = db
      .prepare("SELECT status, checked_at, detail_json FROM connection_checks WHERE provider = ? ORDER BY checked_at DESC LIMIT 1")
      .get(provider) as { status: string; checked_at: string; detail_json: string | null } | undefined;
    let state: ConnectorState = "NOT TESTED";
    let evidence = "No connection test has run.";
    if (status.transport !== "gateway") {
      state = "UNAVAILABLE";
      evidence =
        status.transport === "direct"
          ? "No connector is authorized. A direct owner key is configured; it is not a Sprites connector."
          : "No connector is authorized for this Sprite.";
    } else if (check) {
      state = check.status === "VERIFIED" ? "VERIFIED" : "UNAVAILABLE";
      const detail = JSON.parse(check.detail_json ?? "null") as { scope?: string; detail?: string } | null;
      evidence = detail?.scope ?? detail?.detail ?? check.status;
    }
    let inference: { state: ConnectorState; evidence: string; at: string | null } | null = null;
    if (provider === "ollama") {
      const last = db
        .prepare(
          `SELECT validation_status, created_at, json_extract(evidence_json, '$.status') AS http
           FROM decisions WHERE actor = 'MODEL' ORDER BY created_at DESC LIMIT 1`,
        )
        .get() as { validation_status: string; created_at: string; http: number | null } | undefined;
      inference = !last
        ? { state: "NOT TESTED", evidence: "No model call has been recorded.", at: null }
        : last.validation_status === "VALID"
          ? { state: "VERIFIED", evidence: "A model reply passed validation.", at: last.created_at }
          : {
              state: "UNAVAILABLE",
              evidence: last.http === 402 ? "HTTP 402: the account has no usage credits." : `The last model call failed${last.http ? ` (HTTP ${last.http})` : ""}.`,
              at: last.created_at,
            };
    }
    return {
      provider,
      transport: status.transport,
      configured: client !== null,
      state,
      evidence,
      checkedAt: status.transport === "gateway" ? (check?.checked_at ?? null) : null,
      inference,
    };
  });

const jobDto = (db: Db, jobId: string) => {
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<string, unknown> | undefined;
  if (!row) throw new NightcutError("NOT_FOUND");
  const project = db.prepare("SELECT name FROM projects WHERE id = ?").get(row.project_id as string) as { name: string } | undefined;
  const lastEvent = db.prepare("SELECT MAX(sequence) AS seq FROM events WHERE job_id = ?").get(jobId) as { seq: number | null };
  const decision = db
    .prepare("SELECT action, outcome, validation_status, created_at FROM decisions WHERE job_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(jobId) as { action: string | null; outcome: string | null; validation_status: string; created_at: string } | undefined;
  const attempt = db
    .prepare(
      `SELECT a.chunk_id, a.attempt_number, a.progress_json, c.scene_id, c.start_frame, c.end_frame
       FROM attempts a JOIN chunks c ON c.id = a.chunk_id WHERE a.job_id = ? AND a.state = 'RUNNING' ORDER BY a.started_at DESC LIMIT 1`,
    )
    .get(jobId) as
    | { chunk_id: string; attempt_number: number; progress_json: string | null; scene_id: string; start_frame: number; end_frame: number }
    | undefined;
  const brief = db.prepare("SELECT json_extract(json, '$.providerMode') AS mode FROM briefs WHERE id = ?").get(row.brief_id as string) as
    | { mode: string | null }
    | undefined;
  const countsRow = row.counts_json ? (JSON.parse(row.counts_json as string) as unknown) : null;
  const usage = db
    .prepare("SELECT metric, SUM(quantity_int) AS total FROM usage_ledger WHERE job_id = ? GROUP BY metric")
    .all(jobId) as { metric: string; total: number }[];

  const state = String(row.state);
  const allowedActions: string[] = [];
  if (PAUSABLE_STATES.includes(state)) allowedActions.push("pause", "cancel");
  if (state === "BACKING_UP") allowedActions.push("cancel");
  if (state === "PAUSED") allowedActions.push("resume", "cancel");
  if (state === "NEEDS_INPUT") allowedActions.push("review", "resume", "cancel");
  if (state === "FAILED" || state === "CANCELLED") allowedActions.push("retry", "delete");
  if (state === "DELIVERED") allowedActions.push("download", "delete");

  return {
    id: row.id,
    projectId: row.project_id,
    projectName: project?.name ?? "Unknown project",
    providerMode: brief?.mode === "simulated" ? "simulated" : "live",
    state,
    phase: row.phase,
    generation: row.generation,
    rowVersion: row.row_version,
    counts: countsRow,
    activeAttempt: attempt
      ? {
          chunkId: attempt.chunk_id,
          sceneId: attempt.scene_id,
          attempt: attempt.attempt_number,
          progress: attempt.progress_json ? JSON.parse(attempt.progress_json) : null,
          frames: [attempt.start_frame, attempt.end_frame],
        }
      : null,
    latestDecision: decision
      ? {
          action: decision.action,
          outcome: decision.outcome,
          validation: decision.validation_status,
          at: decision.created_at,
          summary: decision.action ? actionCopy(decision.action) : null,
        }
      : null,
    lease: { workerId: row.worker_id, expiresAt: row.lease_until, epoch: row.lease_epoch },
    failure: row.failure_code ? { code: row.failure_code, message: row.failure_message } : null,
    etaSeconds: row.eta_seconds,
    renderEta: renderEta(db, jobId, state, (attempt?.progress_json ? (JSON.parse(attempt.progress_json) as { renderedFrames?: number }).renderedFrames : 0) ?? 0),
    lastEventId: lastEvent.seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    terminalAt: row.terminal_at,
    allowedActions,
    usage: Object.fromEntries(usage.map((entry) => [entry.metric, entry.total])),
  };
};

const actionCopy = (action: string): string => {
  const copy: Record<string, string> = {
    USE_APPROVED_TAKE: "Replace the take with an approved alternative.",
    RETRY_CHUNK: "Retry the failed scene chunk.",
    LOWER_CONCURRENCY: "Render with lower concurrency.",
    REBUILD_CORRUPT_CHUNK: "Rebuild a corrupt chunk.",
    REMUX_EXPORT: "Remux the export without creative changes.",
    REGENERATE_CAPTIONS: "Regenerate captions from the verified transcript.",
    REQUEST_INPUT: "Ask the owner for a decision.",
    STOP_FAILED: "Stop the production.",
  };
  return copy[action] ?? action;
};

const listProjects = (db: Db) =>
  db
    .prepare(
      `SELECT p.id, p.name, p.registered_source_id, p.composition_id, p.created_at,
              (SELECT COUNT(*) FROM project_versions v WHERE v.project_id = p.id) AS versions,
              (SELECT v.manifest_hash FROM project_versions v WHERE v.project_id = p.id ORDER BY v.created_at DESC LIMIT 1) AS latest_hash
       FROM projects p WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC`,
    )
    .all() as Record<string, unknown>[];

const registerProject = async (
  deps: ApiDeps,
  input: { name: string; manifest: unknown; sourceDir?: string | null },
) => {
  const { db, config } = deps;
  const { issues, manifest } = validateManifest(input.manifest);
  if (!manifest) {
    throw new NightcutError("PROJECT_INVALID", {
      fieldErrors: issues.slice(0, 20).map((issue) => ({ path: issue.path, message: issue.message })),
      message: `The manifest has ${issues.length} problem(s).`,
    });
  }
  await assertReviewedSource(config, manifest);
  const sourceDir = input.sourceDir ?? config.sampleProjectDir;
  const assetProblems: { path: string; message: string }[] = [];
  for (const asset of manifest.assets) {
    const file = join(sourceDir, asset.path);
    try {
      const info = await stat(file);
      const content = await readFile(file);
      const digest = createHash("sha256").update(content).digest("hex");
      if (digest !== asset.sha256) {
        assetProblems.push({ path: asset.path, message: `Declared sha256 ${asset.sha256.slice(0, 12)}… but the file hashes to ${digest.slice(0, 12)}…` });
      }
      if (info.size !== asset.bytes) {
        assetProblems.push({ path: asset.path, message: `Declared ${asset.bytes} bytes but the file is ${info.size}.` });
      }
    } catch {
      assetProblems.push({ path: asset.path, message: `Asset file is missing at ${file}.` });
    }
  }
  if (assetProblems.length > 0) {
    throw new NightcutError("ASSET_MISSING", { fieldErrors: assetProblems, message: `${assetProblems.length} asset(s) failed verification.` });
  }

  const manifestJson = canonicalJson(manifest);
  const manifestHash = sha256(manifestJson);
  const projectId = newId("prj");
  const versionId = newId("ver");

  immediate(db, () => {
    db.prepare("INSERT INTO projects (id, name, registered_source_id, composition_id, created_at) VALUES (?,?,?,?,?)").run(
      projectId,
      input.name,
      manifest.registeredSourceId,
      manifest.compositionId,
      nowIso(),
    );
    db.prepare(
      "INSERT INTO project_versions (id, project_id, manifest_hash, manifest_json, validated_at, validation_json, created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(
      versionId,
      projectId,
      manifestHash,
      JSON.stringify(manifest),
      nowIso(),
      JSON.stringify({ issues: [], assetsVerified: manifest.assets.length, validatedAt: nowIso() }),
      nowIso(),
    );
    for (const asset of manifest.assets) {
      db.prepare(
        "INSERT INTO assets (id, project_version_id, asset_id, path, kind, sha256, bytes) VALUES (?,?,?,?,?,?,?)",
      ).run(newId("ast"), versionId, asset.id, asset.path, asset.kind, asset.sha256, asset.bytes);
    }
  });
  appendEvent(db, { jobId: null, type: "project.registered", payload: { projectId, versionId, manifestHash }, actor: "OWNER" });
  return { projectId, versionId, manifestHash };
};

type CreatorProfile = {
  resolution: string;
  fps: number;
  language: string;
  captions: string[];
  glossary: string[];
  loudnessTargetLufs: number;
  retentionDays: number;
};

const DEFAULT_CREATOR_PROFILE: CreatorProfile = {
  resolution: "1280x720",
  fps: 30,
  language: "en",
  captions: ["srt", "vtt"],
  glossary: [],
  loudnessTargetLufs: -16,
  retentionDays: 30,
};

const parseProfile = (input: Record<string, unknown>): Partial<CreatorProfile> => {
  const isInt = (value: unknown, min: number, max: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  const isStrings = (value: unknown, max: number) =>
    Array.isArray(value) && value.length <= max && value.every((entry) => typeof entry === "string" && entry.length <= 120);
  const rules: Record<keyof CreatorProfile, (value: unknown) => boolean> = {
    resolution: (value) => ["1280x720", "1920x1080", "720x1280", "1080x1920"].includes(value as string),
    fps: (value) => [24, 25, 30, 60].includes(value as number),
    language: (value) => value === "en",
    captions: (value) => isStrings(value, 2) && (value as string[]).every((entry) => entry === "srt" || entry === "vtt"),
    glossary: (value) => isStrings(value, 100),
    loudnessTargetLufs: (value) => typeof value === "number" && value >= -40 && value <= -5,
    retentionDays: (value) => isInt(value, 1, 365),
  };
  const fieldErrors: { path: string; message: string }[] = [];
  for (const [key, value] of Object.entries(input)) {
    const rule = Object.hasOwn(rules, key) ? rules[key as keyof CreatorProfile] : undefined;
    if (!rule) fieldErrors.push({ path: key, message: `Unknown profile field ${key}.` });
    else if (!rule(value)) fieldErrors.push({ path: key, message: "That value is not supported." });
  }
  if (fieldErrors.length > 0) {
    throw new NightcutError("VALIDATION", {
      status: 422,
      fieldErrors,
      message: `Rejected profile field(s): ${fieldErrors.map((issue) => issue.path).join(", ")}.`,
    });
  }
  return input as Partial<CreatorProfile>;
};

/** The owner's saved preferences, or the documented defaults when nothing is saved. */
const readCreatorProfile = (db: Db): CreatorProfile => {
  const row = db.prepare("SELECT json FROM profile LIMIT 1").get() as { json: string } | undefined;
  const stored = row ? (JSON.parse(row.json) as Partial<CreatorProfile>) : {};
  return { ...DEFAULT_CREATOR_PROFILE, ...stored, glossary: stored.glossary ?? [] };
};

const buildBrief = (
  deps: ApiDeps,
  projectId: string,
  projectVersionId: string,
  options: { allowApprovedTakeSwap: boolean; maxRenderMinutes?: number },
) => {
  const { db, config } = deps;
  const version = db
    .prepare(
      `SELECT v.manifest_json, v.manifest_hash FROM project_versions v JOIN projects p ON p.id = v.project_id
       WHERE v.id = ? AND v.project_id = ? AND p.deleted_at IS NULL`,
    )
    .get(projectVersionId, projectId) as { manifest_json: string; manifest_hash: string } | undefined;
  if (!version) throw new NightcutError("NOT_FOUND", { message: "That project version does not exist." });
  const manifest = JSON.parse(version.manifest_json) as ProjectManifest;
  const creatorProfile = readCreatorProfile(db);
  // The per-production cap is frozen with the brief so a settings change later
  // cannot silently widen or narrow work the owner already approved.
  const requestedBudget = Number(options.maxRenderMinutes ?? config.limits.maxJobMinutes);
  // A quarter minute is the smallest useful cap; the upper bound is the global
  // job limit. Fractions let an owner verify the guard without wasting a render.
  const maxRenderMinutes = Math.max(
    0.25,
    Math.min(config.limits.maxJobMinutes, Number.isFinite(requestedBudget) ? requestedBudget : config.limits.maxJobMinutes),
  );

  const snapshot = {
    creatorProfile,
    projectVersionId,
    manifestHash: version.manifest_hash,
    sourceHash: version.manifest_hash,
    scripts: manifest.scenes.map((scene) => ({
      sceneId: scene.id,
      expectedText: scene.narration?.expectedText ?? null,
      speechRanges: scene.narration?.expectedSpeechRanges ?? [],
    })),
    approvedAssetIds: manifest.assets.map((asset) => ({ id: asset.id, sha256: asset.sha256 })),
    initialBindings: Object.fromEntries(
      manifest.scenes
        .filter((scene) => scene.narration)
        .map((scene) => [scene.narration!.bindingKey, scene.narration!.activeAssetId]),
    ),
    outputProfile: {
      width: manifest.width,
      height: manifest.height,
      fps: manifest.fps,
      videoCodec: "h264",
      pixelFormat: "yuv420p",
      audioCodec: "aac",
      audioSampleRate: 48000,
      captions: ["srt", "vtt"],
    },
    providerMode: config.providerMode,
    model: config.providerMode === "simulated" ? "not called" : config.model,
    sttModels: config.providerMode === "simulated" ? [SIMULATED_MODEL] : config.sttModels,
    policy: {
      allowTransientRetry: true,
      allowLowerConcurrency: true,
      allowApprovedTakeSwap: options.allowApprovedTakeSwap,
      allowTechnicalRemux: true,
      allowRegenerateCaptions: true,
      maxAttemptsPerChunk: config.limits.maxAttemptsPerChunk,
      maxRepairCycles: config.limits.maxRepairCycles,
      maxJobMinutes: config.limits.maxJobMinutes,
      maxRenderMinutes,
    },
    consent: {
      providerSharing: config.providerMode === "live",
      confirmedAt: nowIso(),
      statement:
        config.providerMode === "simulated"
          ? "Simulated provider mode: no audio or diagnostics are sent to any provider, and narration is not verified."
          : "Rendered audio is sent to AssemblyAI and bounded redacted diagnostics to Ollama through the configured transport.",
    },
  };
  const hash = sha256(canonicalJson(snapshot));
  const existing = db.prepare("SELECT id FROM briefs WHERE project_version_id = ? AND hash = ?").get(projectVersionId, hash) as
    | { id: string }
    | undefined;
  if (existing) return { briefId: existing.id, hash, snapshot };

  const briefId = newId("brf");
  db.prepare("INSERT INTO briefs (id, project_version_id, hash, json, created_at) VALUES (?,?,?,?,?)").run(
    briefId,
    projectVersionId,
    hash,
    JSON.stringify(snapshot),
    nowIso(),
  );
  return { briefId, hash, snapshot };
};

const startJob = (deps: ApiDeps, briefId: string, briefHash: string) => {
  const { db } = deps;
  const brief = db.prepare("SELECT * FROM briefs WHERE id = ?").get(briefId) as
    | { id: string; project_version_id: string; hash: string }
    | undefined;
  if (!brief) throw new NightcutError("NOT_FOUND", { message: "That brief does not exist." });
  if (brief.hash !== briefHash) throw new NightcutError("CONFLICT", { message: "The brief changed. Reload before starting." });

  const version = db.prepare("SELECT project_id FROM project_versions WHERE id = ?").get(brief.project_version_id) as
    | { project_id: string }
    | undefined;
  if (!version) throw new NightcutError("NOT_FOUND");

  const jobId = newId("job");
  immediate(db, () => {
    db.prepare(
      `INSERT INTO jobs (id, project_id, project_version_id, brief_id, state, phase, generation, row_version,
         lease_epoch, counts_json, created_at, updated_at)
       VALUES (?,?,?,?, 'QUEUED', 'queued', 1, 1, 0, '{"scenes":0,"verifiedScenes":0,"chunks":0,"committedChunks":0}', ?, ?)`,
    ).run(jobId, version.project_id, brief.project_version_id, brief.id, nowIso(), nowIso());
  });
  appendEvent(db, { jobId, type: "job.state", payload: { state: "QUEUED", briefId: brief.id }, actor: "OWNER", generation: 1 });
  return { jobId, state: "QUEUED", rowVersion: 1 };
};

const serveFile = async (
  res: ServerResponse,
  filePath: string,
  request: IncomingMessage,
  contentType: string,
  etag: string,
  filename: string,
): Promise<void> => {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new NightcutError("NOT_FOUND", { message: "This file is no longer available." });
  }
  const download = contentType === "video/mp4" && !request.url?.includes("download=1") ? "inline" : "attachment";
  const range = request.headers.range;
  const commonHeaders = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    etag: `"${etag}"`,
    "cache-control": "private, max-age=0, must-revalidate",
    "x-content-type-options": "nosniff",
    "content-disposition": `${download}; filename="${filename}"`,
  };
  const send = (start: number, end: number) =>
    pipeline(createReadStream(filePath, { start, end }), res, () => {
      /* a viewer that seeks or leaves closes the stream early; nothing to do */
    });
  if (typeof range === "string") {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    // "bytes=-500" means the last 500 bytes, not the first 501.
    const suffix = match !== null && match[1] === "" && match[2] !== "";
    const start = !match ? -1 : suffix ? Math.max(0, info.size - Number(match[2])) : Number(match[1]);
    const end = !match || suffix || match[2] === "" ? info.size - 1 : Math.min(Number(match[2]), info.size - 1);
    const empty = match !== null && ((match[1] === "" && match[2] === "") || (suffix && Number(match[2]) === 0));
    if (!match || empty || start > end || start >= info.size) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...commonHeaders,
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "content-length": String(end - start + 1),
    });
    send(start, end);
    return;
  }
  res.writeHead(200, { ...commonHeaders, "content-length": String(info.size) });
  if (info.size === 0) {
    res.end();
    return;
  }
  send(0, info.size - 1);
};

/** What a stored hash is, so a download gets a real name and media type. */
const describeArtifact = (db: Db, hash: string): { mediaType: string; filename: string } | null => {
  const delivery = db
    .prepare(
      `SELECT id, final_blob_sha256, report_blob_sha256, srt_blob_sha256, vtt_blob_sha256, manifest_json FROM deliveries
       WHERE ?1 IN (final_blob_sha256, report_blob_sha256, srt_blob_sha256, vtt_blob_sha256, json_extract(manifest_json, '$.checksums'))
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(hash) as Record<string, string> | undefined;
  if (delivery) {
    const manifest = JSON.parse(delivery.manifest_json!) as { output: { name: string } };
    if (hash === delivery.final_blob_sha256) return { mediaType: "video/mp4", filename: manifest.output.name.replace(/[^a-zA-Z0-9._-]+/g, "-") };
    // SubRip has no comment syntax, so a simulated file says so in its name.
    const mark = (JSON.parse(delivery.manifest_json!) as { providerMode?: string }).providerMode === "simulated" ? ".simulated" : "";
    if (hash === delivery.srt_blob_sha256) return { mediaType: "application/x-subrip", filename: `captions${mark}.srt` };
    if (hash === delivery.vtt_blob_sha256) return { mediaType: "text/vtt", filename: `captions${mark}.vtt` };
    if (hash === delivery.report_blob_sha256) return { mediaType: "application/json", filename: "verification.json" };
    return { mediaType: "text/plain; charset=utf-8", filename: "checksums.sha256" };
  }
  const blob = db.prepare("SELECT media_type FROM blobs WHERE sha256 = ?").get(hash) as { media_type: string } | undefined;
  if (!blob) return null;
  return { mediaType: blob.media_type, filename: `${hash.slice(0, 16)}${blob.media_type === "video/mp4" ? ".mp4" : ""}` };
};

const sse = (deps: ApiDeps, req: IncomingMessage, res: ServerResponse, jobId: string): void => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const lastEventHeader = req.headers["last-event-id"];
  // A reconnecting browser sends Last-Event-ID, which is newer than the query.
  let cursor = Number(
    (typeof lastEventHeader === "string" ? lastEventHeader : null) ?? url.searchParams.get("after") ?? "0",
  );
  if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "private, no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(": nightcut event stream\n\n");

  const send = (row: { sequence: number; event_type: string; payload_json: string; occurred_at: string; generation: number | null }) => {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    res.write(
      `id: ${row.sequence}\nevent: ${row.event_type}\ndata: ${JSON.stringify({
        schemaVersion: 1,
        type: row.event_type,
        jobId,
        sequence: row.sequence,
        generation: row.generation,
        occurredAt: row.occurred_at,
        payload,
      })}\n\n`,
    );
    cursor = row.sequence;
  };

  const flush = () => {
    try {
      const rows = deps.db
        .prepare("SELECT sequence, event_type, payload_json, occurred_at, generation FROM events WHERE job_id = ? AND sequence > ? ORDER BY sequence LIMIT 200")
        .all(jobId, cursor) as { sequence: number; event_type: string; payload_json: string; occurred_at: string; generation: number | null }[];
      for (const row of rows) send(row);
    } catch {
      /* a busy database is retried on the next tick */
    }
  };

  flush();
  const poll = setInterval(flush, 700);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  // The response closes when the viewer leaves; the request stream does not.
  res.on("close", () => {
    clearInterval(poll);
    clearInterval(heartbeat);
  });
};

const checksumFile = (manifestJson: string) => {
  const sha = (JSON.parse(manifestJson) as { checksums?: string }).checksums;
  return sha ? [{ kind: "checksums.sha256", sha256: sha, url: `/api/v1/artifacts/${sha}/content` }] : [];
};

const SAFE_FILENAME = /^[A-Za-z0-9._-]{1,120}$/;

/** One ZIP with the export, captions, both reports and the checksum list (R12). */
const sendDeliveryBundle = async (deps: ApiDeps, res: ServerResponse, deliveryId: string): Promise<void> => {
  const row = deps.db
    .prepare("SELECT id, final_blob_sha256, report_blob_sha256, srt_blob_sha256, vtt_blob_sha256, manifest_json, verified_at FROM deliveries WHERE id = ?")
    .get(deliveryId) as
    | { id: string; final_blob_sha256: string; report_blob_sha256: string; srt_blob_sha256: string | null; vtt_blob_sha256: string | null; manifest_json: string; verified_at: string }
    | undefined;
  if (!row) throw new NightcutError("NOT_FOUND");
  const manifest = JSON.parse(row.manifest_json) as { output?: { name?: string }; checksums?: string };
  const outputName = manifest.output?.name && SAFE_FILENAME.test(manifest.output.name) ? manifest.output.name : "nightcut-export.mp4";
  const reportText = (await deps.blobs.read(row.report_blob_sha256)).toString("utf8");
  const { renderReportHtml } = await import("./report.ts");

  const entries: ZipEntry[] = [{ name: outputName, path: deps.blobs.pathFor(row.final_blob_sha256) }];
  if (row.srt_blob_sha256) entries.push({ name: "captions.srt", path: deps.blobs.pathFor(row.srt_blob_sha256) });
  if (row.vtt_blob_sha256) entries.push({ name: "captions.vtt", path: deps.blobs.pathFor(row.vtt_blob_sha256) });
  entries.push({ name: "report.json", data: Buffer.from(reportText, "utf8") });
  entries.push({ name: "report.html", data: Buffer.from(renderReportHtml(JSON.parse(reportText)), "utf8") });
  if (manifest.checksums) entries.push({ name: "checksums.sha256", path: deps.blobs.pathFor(manifest.checksums) });
  for (const entry of entries) {
    if ("path" in entry && !existsSync(entry.path)) {
      throw new NightcutError("NOT_FOUND", { message: "This file is no longer available." });
    }
  }

  try {
    await writeZip(res, entries, new Date(row.verified_at), (bytes) =>
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": String(bytes),
        "content-disposition": `attachment; filename="nightcut-${row.id}.zip"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      }),
    );
  } catch (error) {
    // Before the headers the caller still gets a JSON error; after them the only
    // honest signal is a cut connection, so a truncated ZIP is never "complete".
    if (!res.headersSent) throw error;
    if (!(error instanceof ZipAbortedError)) {
      process.stderr.write(`${JSON.stringify({ ts: nowIso(), level: "error", component: "api", deliveryId, detail: error instanceof Error ? error.message : String(error) })}\n`);
    }
    res.destroy();
    return;
  }
  res.end();
};

const requeue = (db: Db, jobId: string, phase: string): void => {
  db.prepare(
    "UPDATE jobs SET state='QUEUED', phase=?, desired_control=NULL, failure_code=NULL, failure_message=NULL, updated_at=?, row_version=row_version+1 WHERE id=?",
  ).run(phase, nowIso(), jobId);
};

const cancelNow = (db: Db, jobId: string): void => {
  db.prepare(
    "UPDATE jobs SET state='CANCELLED', phase='cancelled_by_owner', desired_control=NULL, terminal_at=?, updated_at=?, row_version=row_version+1 WHERE id=?",
  ).run(nowIso(), nowIso(), jobId);
};

export const createApi = (deps: ApiDeps) => {
  const { db, config } = deps;
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (!path.startsWith("/api/v1")) return false;
    const method = req.method ?? "GET";

    try {
      // ---- public auth routes -------------------------------------------------
      if (path === "/api/v1/auth/session" && method === "GET") {
        const session = sessionFrom(db, req);
        const owner = sessionDto(db);
        json(res, 200, {
          authenticated: session !== null,
          role: session?.role ?? null,
          csrfToken: session?.csrf_token ?? null,
          expiresAt: session?.expires_at ?? null,
          ownerConfigured: owner.ownerConfigured,
          providerMode: config.providerMode,
          // The login name is not disclosed to anonymous visitors.
          login: session ? owner.login : null,
        });
        return true;
      }

      if (path === "/api/v1/auth/login" && method === "POST") {
        const peer = req.socket.remoteAddress ?? "unknown";
        // Behind a loopback proxy every visitor shares one peer address, so take
        // the hop that proxy appended. A direct client cannot choose its bucket.
        const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
        const ip = /^(::1|::ffff:127\.|127\.)/.test(peer) && forwarded ? forwarded : peer;
        const now = Date.now();
        const bucket = loginAttempts.get(ip);
        if (bucket && bucket.resetAt > now && bucket.count >= 8) {
          throw new NightcutError("RATE_LIMITED", { message: "Too many attempts. Try again later." });
        }
        const body = (await readBody(req)) as { login?: unknown; password?: unknown };
        if (typeof body.login !== "string" || typeof body.password !== "string") {
          throw new NightcutError("VALIDATION", { status: 400, message: "Sign-in failed. Check your credentials." });
        }
        const owner = db.prepare("SELECT * FROM owner_credentials LIMIT 1").get() as
          | { id: string; login: string; salt: string; password_hash: string }
          | undefined;
        const ok = owner !== undefined && owner.login === body.login && verifyPassword(body.password, owner.salt, owner.password_hash);
        if (!ok) {
          loginAttempts.set(ip, { count: (bucket && bucket.resetAt > now ? bucket.count : 0) + 1, resetAt: now + 15 * 60_000 });
          throw new NightcutError("FORBIDDEN", { status: 401, message: "Sign-in failed. Check your credentials." });
        }
        loginAttempts.delete(ip);
        db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowIso());
        const token = randomBytes(TOKEN_BYTES).toString("base64url");
        const csrf = randomBytes(24).toString("base64url");
        const expiresAt = new Date(Date.now() + 12 * 3_600_000).toISOString();
        db.prepare("INSERT INTO sessions (id, token_hash, csrf_token, created_at, last_seen_at, expires_at, role) VALUES (?,?,?,?,?,?, 'owner')").run(
          newId("ses"),
          sha256(token),
          csrf,
          nowIso(),
          nowIso(),
          expiresAt,
        );
        setSessionCookie(res, token, config);
        // The UI keeps this response as its session, so it carries the mode too.
        json(res, 200, { authenticated: true, csrfToken: csrf, expiresAt, providerMode: config.providerMode, ...sessionDto(db) });
        return true;
      }

      if (path === "/api/v1/health/live" && method === "GET") {
        json(res, 200, { status: "ok", service: "nightcut-api", at: nowIso() });
        return true;
      }

      if (path === "/api/v1/health/ready" && method === "GET") {
        const heartbeat = workerHeartbeat(config);
        const checks = {
          database: (db.prepare("SELECT 1 AS ok").get() as { ok: number }).ok === 1,
          rendererEntry: existsSync(config.entryPoint),
          worker: heartbeat !== null && !heartbeat.stale,
        };
        const ready = checks.database;
        json(res, ready ? 200 : 503, { ready, checks }, { readiness: ready ? "ready" : "not_ready" });
        return true;
      }

      if (path === "/api/v1/status" && method === "GET") {
        const connectors = deps.getConnectors();
        const lastChecks = db
          .prepare("SELECT provider, status, checked_at, elapsed_ms FROM connection_checks ORDER BY checked_at DESC LIMIT 4")
          .all() as { provider: string; status: string; checked_at: string; elapsed_ms: number | null }[];
        const heartbeat = workerHeartbeat(config);
        json(res, 200, {
          service: heartbeat && !heartbeat.stale ? "operational" : "degraded",
          checkedAt: nowIso(),
          // Public route: liveness only, never which production is running.
          worker: heartbeat ? { at: heartbeat.at, stale: heartbeat.stale } : null,
          providerMode: config.providerMode,
          // "configured" means a transport exists; only `state` says what was observed.
          connectors: connectorSummary(db, connectors),
          lastChecks,
        });
        return true;
      }

      // ---- authenticated routes ----------------------------------------------
      const session = requireSession(db, req);
      if (method !== "GET" && method !== "HEAD") {
        requireCsrf(req, session);
        assertSameOrigin(req, config);
      }

      if (path === "/api/v1/auth/logout" && method === "POST") {
        db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
        res.setHeader("set-cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
        res.writeHead(204);
        res.end();
        return true;
      }

      if (path === "/api/v1/overview" && method === "GET") {
        const active = db
          .prepare("SELECT id FROM jobs WHERE state NOT IN ('DELIVERED','CANCELLED','FAILED') ORDER BY updated_at DESC LIMIT 5")
          .all() as { id: string }[];
        const waiting = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'NEEDS_INPUT'").get() as { n: number };
        const deliveries = db.prepare("SELECT COUNT(*) AS n FROM deliveries").get() as { n: number };
        const delivered = db
          .prepare(
            `SELECT d.id, d.job_id, d.verified_at, d.manifest_json, j.project_id
             FROM deliveries d JOIN jobs j ON j.id = d.job_id ORDER BY d.verified_at DESC LIMIT 4`,
          )
          .all() as { id: string; job_id: string; verified_at: string; manifest_json: string; project_id: string }[];
        const usage = db
          .prepare("SELECT metric, SUM(quantity_int) AS total FROM usage_ledger GROUP BY metric")
          .all() as { metric: string; total: number }[];
        const activeCount = db
          .prepare("SELECT COUNT(*) AS n FROM jobs WHERE state NOT IN ('DELIVERED','CANCELLED','FAILED')")
          .get() as { n: number };
        json(res, 200, {
          activeCount: activeCount.n,
          activeJobs: active.map((job) => jobDto(db, job.id)),
          waitingDecisions: waiting.n,
          deliveryCount: deliveries.n,
          recentDeliveries: delivered.map((row) => ({
            id: row.id,
            jobId: row.job_id,
            verifiedAt: row.verified_at,
            bytes: (JSON.parse(row.manifest_json) as { output: { bytes: number } }).output.bytes,
          })),
          usage: Object.fromEntries(usage.map((entry) => [entry.metric, entry.total])),
          projects: listProjects(db).length,
          worker: workerHeartbeat(config),
        });
        return true;
      }

      // ---- profile -----------------------------------------------------------
      if (path === "/api/v1/profile") {
        if (method === "GET") {
          const row = db.prepare("SELECT json, updated_at FROM profile LIMIT 1").get() as { json: string; updated_at: string } | undefined;
          json(res, 200, { profile: readCreatorProfile(db), updatedAt: row?.updated_at ?? null });
          return true;
        }
        if (method === "PUT") {
          const body = (await readBody(req)) as { profile?: unknown };
          const input = body.profile;
          if (!input || typeof input !== "object" || Array.isArray(input)) throw new NightcutError("VALIDATION", { status: 422 });
          const profile = parseProfile(input as Record<string, unknown>);
          immediate(db, () => {
            db.prepare("DELETE FROM profile").run();
            db.prepare("INSERT INTO profile (id, json, updated_at) VALUES ('owner', ?, ?)").run(JSON.stringify(profile), nowIso());
          });
          json(res, 200, { profile: readCreatorProfile(db), updatedAt: nowIso() });
          return true;
        }
      }

      // ---- projects ----------------------------------------------------------
      if (path === "/api/v1/projects" && method === "GET") {
        json(res, 200, { projects: listProjects(db) });
        return true;
      }

      if (path === "/api/v1/projects" && method === "POST") {
        const body = (await readBody(req)) as { name?: unknown; manifest?: unknown };
        if (typeof body.name !== "string" || body.manifest === undefined) {
          throw new NightcutError("VALIDATION", { status: 422, message: "name and manifest are required." });
        }
        const result = await registerProject(deps, { name: body.name, manifest: body.manifest });
        json(res, 201, result);
        return true;
      }

      if (path === "/api/v1/projects/sample" && method === "POST") {
        const manifestText = await readFile(join(config.sampleProjectDir, "manifest.json"), "utf8");
        const result = await registerProject(deps, {
          name: "Nightcut Hacksgiving sample",
          manifest: JSON.parse(manifestText),
          sourceDir: config.sampleProjectDir,
        });
        json(res, 201, result);
        return true;
      }

      const projectMatch = /^\/api\/v1\/projects\/([A-Za-z0-9_-]+)$/.exec(path);
      if (projectMatch && method === "GET") {
        const project = db.prepare("SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL").get(projectMatch[1]!) as
          | Record<string, unknown>
          | undefined;
        if (!project) throw new NightcutError("NOT_FOUND");
        const versions = db
          .prepare("SELECT id, manifest_hash, validated_at, validation_json, created_at FROM project_versions WHERE project_id = ? ORDER BY created_at DESC")
          .all(projectMatch[1]!) as Record<string, unknown>[];
        const latest = versions[0];
        const manifest = latest
          ? (JSON.parse((db.prepare("SELECT manifest_json FROM project_versions WHERE id = ?").get(latest.id as string) as { manifest_json: string }).manifest_json) as ProjectManifest)
          : null;
        const jobs = db
          .prepare("SELECT id FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 10")
          .all(projectMatch[1]!) as { id: string }[];
        json(res, 200, {
          project: { ...project, versions },
          manifest,
          assets: latest
            ? (db.prepare("SELECT asset_id, path, kind, sha256, bytes FROM assets WHERE project_version_id = ? ORDER BY path").all(latest.id as string) as unknown[])
            : [],
          jobs: jobs.map((job) => jobDto(db, job.id)),
          productionCount: (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ?").get(projectMatch[1]!) as { n: number }).n,
        });
        return true;
      }

      if (projectMatch && method === "DELETE") {
        const body = (await readBody(req)) as { confirm?: unknown };
        if (body.confirm !== "DELETE") {
          throw new NightcutError("VALIDATION", { status: 422, message: 'Deletion is permanent. Send {"confirm":"DELETE"}.' });
        }
        json(res, 200, await deleteProject({ ...deps, connectors: deps.getConnectors() }, projectMatch[1]!));
        return true;
      }

      const versionMatch = /^\/api\/v1\/projects\/([A-Za-z0-9_-]+)\/versions\/([A-Za-z0-9_-]+)\/validate$/.exec(path);
      if (versionMatch && method === "POST") {
        const version = db.prepare("SELECT manifest_json FROM project_versions WHERE id = ?").get(versionMatch[2]!) as
          | { manifest_json: string }
          | undefined;
        if (!version) throw new NightcutError("NOT_FOUND");
        const { issues, manifest } = validateManifest(JSON.parse(version.manifest_json));
        const validation = { issues, valid: manifest !== null, checkedAt: nowIso() };
        db.prepare("UPDATE project_versions SET validated_at = ?, validation_json = ? WHERE id = ?").run(
          nowIso(),
          JSON.stringify(validation),
          versionMatch[2]!,
        );
        json(res, 200, validation);
        return true;
      }

      const preflightMatch = /^\/api\/v1\/projects\/([A-Za-z0-9_-]+)\/preflight$/.exec(path);
      if (preflightMatch && method === "GET") {
        const versionId = url.searchParams.get("versionId");
        const version = (
          versionId
            ? db.prepare("SELECT v.manifest_json FROM project_versions v JOIN projects p ON p.id = v.project_id WHERE v.id = ? AND v.project_id = ? AND p.deleted_at IS NULL").get(versionId, preflightMatch[1]!)
            : db.prepare("SELECT v.manifest_json FROM project_versions v JOIN projects p ON p.id = v.project_id WHERE v.project_id = ? AND p.deleted_at IS NULL ORDER BY v.created_at DESC LIMIT 1").get(preflightMatch[1]!)
        ) as { manifest_json: string } | undefined;
        if (!version) throw new NightcutError("NOT_FOUND", { message: "That project version does not exist." });
        const manifest = JSON.parse(version.manifest_json) as ProjectManifest;
        json(res, 200, await buildPreflight({ db, config, connectors: deps.getConnectors() }, manifest));
        return true;
      }

      if (path === "/api/v1/registered-sources" && method === "GET") {
        const sources = db
          .prepare("SELECT DISTINCT registered_source_id AS id, p.name, p.composition_id FROM projects p WHERE p.deleted_at IS NULL")
          .all();
        json(res, 200, {
          sources,
          note: "Source code is registered by the operator CLI; the browser can only attach validated manifests and assets to an already reviewed source.",
        });
        return true;
      }

      // ---- briefs and jobs ----------------------------------------------------
      const briefMatch = /^\/api\/v1\/projects\/([A-Za-z0-9_-]+)\/briefs$/.exec(path);
      if (briefMatch && method === "POST") {
        const body = (await readBody(req)) as {
          versionId?: unknown;
          allowApprovedTakeSwap?: unknown;
          consent?: unknown;
          maxRenderMinutes?: unknown;
        };
        if (body.consent !== true) {
          throw new NightcutError("VALIDATION", { status: 422, message: "Provider sharing consent is required before a brief is created." });
        }
        if (typeof body.versionId !== "string") throw new NightcutError("VALIDATION", { status: 422, message: "versionId is required." });
        if (body.maxRenderMinutes !== undefined && (typeof body.maxRenderMinutes !== "number" || !Number.isFinite(body.maxRenderMinutes))) {
          throw new NightcutError("VALIDATION", { status: 422, message: "maxRenderMinutes must be a number." });
        }
        const brief = buildBrief(deps, briefMatch[1]!, body.versionId, {
          allowApprovedTakeSwap: body.allowApprovedTakeSwap === true,
          ...(typeof body.maxRenderMinutes === "number" ? { maxRenderMinutes: body.maxRenderMinutes } : {}),
        });
        json(res, 201, { briefId: brief.briefId, hash: brief.hash, snapshot: brief.snapshot });
        return true;
      }

      if (path === "/api/v1/jobs" && method === "POST") {
        const idempotencyKey = req.headers["idempotency-key"];
        const body = (await readBody(req)) as { briefId?: unknown; briefHash?: unknown; consentConfirmed?: unknown };
        if (typeof body.briefId !== "string" || typeof body.briefHash !== "string") {
          throw new NightcutError("VALIDATION", { status: 422, message: "briefId and briefHash are required." });
        }
        if (body.consentConfirmed !== true) {
          throw new NightcutError("VALIDATION", { status: 422, message: "Confirm provider data sharing before starting." });
        }
        if (typeof idempotencyKey === "string" && idempotencyKey !== "") {
          const keyHash = sha256(idempotencyKey);
          const requestHash = sha256(body.briefId + body.briefHash);
          const existing = db
            .prepare("SELECT response_code, response_json, request_hash FROM idempotency_keys WHERE route_key = 'start_job' AND key_hash = ?")
            .get(keyHash) as { response_code: number; response_json: string; request_hash: string } | undefined;
          if (existing) {
            if (existing.request_hash !== requestHash) {
              throw new NightcutError("CONFLICT", { message: "This idempotency key was used with a different request." });
            }
            json(res, existing.response_code, JSON.parse(existing.response_json));
            return true;
          }
          const result = startJob(deps, body.briefId, body.briefHash);
          db.prepare(
            "INSERT INTO idempotency_keys (id, route_key, key_hash, request_hash, response_code, response_json, expires_at) VALUES (?,?,?,?,?,?,?)",
          ).run(newId("idm"), "start_job", keyHash, requestHash, 202, JSON.stringify({ ...result, url: `/app/productions/${result.jobId}` }), new Date(Date.now() + 86_400_000).toISOString());
          json(res, 202, { ...result, url: `/app/productions/${result.jobId}` });
          return true;
        }
        const result = startJob(deps, body.briefId, body.briefHash);
        json(res, 202, { ...result, url: `/app/productions/${result.jobId}` });
        return true;
      }

      if (path === "/api/v1/jobs" && method === "GET") {
        const requested = Math.trunc(Number(url.searchParams.get("limit") ?? 25));
        const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, requested)) : 25;
        const where: string[] = [];
        const params: (string | number)[] = [];
        const filter = (clause: string, value: string | null) => {
          if (value) {
            where.push(clause);
            params.push(value);
          }
        };
        filter("state = ?", url.searchParams.get("state"));
        filter("project_id = ?", url.searchParams.get("projectId"));
        filter("created_at >= ?", url.searchParams.get("since"));
        const cursor = url.searchParams.get("cursor");
        if (cursor) {
          const [createdAt, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
          if (!createdAt || !id) throw new NightcutError("VALIDATION", { status: 422, message: "That cursor is not valid." });
          where.push("(created_at, id) < (?, ?)");
          params.push(createdAt, id);
        }
        const rows = db
          .prepare(
            `SELECT id, created_at FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit + 1) as { id: string; created_at: string }[];
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor = rows.length > limit && last ? Buffer.from(`${last.created_at}|${last.id}`, "utf8").toString("base64url") : null;
        json(res, 200, { jobs: page.map((row) => jobDto(db, row.id)), nextCursor });
        return true;
      }

      const jobMatch = /^\/api\/v1\/jobs\/([A-Za-z0-9_-]+)$/.exec(path);
      if (jobMatch && method === "GET") {
        json(res, 200, jobDto(db, jobMatch[1]!));
        return true;
      }

      const jobSub = /^\/api\/v1\/jobs\/([A-Za-z0-9_-]+)\/(scenes|findings|decisions|events|report|pause|resume|cancel|retry|review)$/.exec(path);
      if (jobSub) {
        const jobId = jobSub[1]!;
        const sub = jobSub[2]!;
        const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<string, unknown> | undefined;
        if (!job) throw new NightcutError("NOT_FOUND");

        if (sub === "scenes" && method === "GET") {
          const scenes = db
            .prepare(
              `SELECT s.scene_id, s.label, s.start_frame, s.end_frame, s.binding_key, s.active_asset_id, s.state,
                      s.narration_state, s.expected_text,
                      (SELECT t.raw_text FROM transcripts t WHERE t.job_id = s.job_id AND t.scene_id = s.id ORDER BY t.created_at DESC LIMIT 1) AS heard_text
               FROM job_scenes s WHERE s.job_id = ? ORDER BY s.start_frame`,
            )
            .all(jobId) as Record<string, unknown>[];
          const chunks = db
            .prepare(
              `SELECT c.id, c.scene_id, c.chunk_index, c.start_frame, c.end_frame, c.state, c.blob_sha256, c.attempt_count
               FROM chunks c JOIN job_scenes s ON s.id = c.scene_id WHERE c.job_id = ? ORDER BY s.start_frame, c.chunk_index`,
            )
            .all(jobId) as Record<string, unknown>[];
          json(res, 200, { scenes, chunks });
          return true;
        }

        if (sub === "findings" && method === "GET") {
          const findings = db
            .prepare(
              `SELECT f.id, f.code, f.severity, f.status, f.start_ms, f.end_ms, f.expected, f.observed, f.confidence,
                      f.evidence_json, f.created_at, s.scene_id AS scene_key, s.label AS scene_label, s.binding_key,
                      s.active_asset_id, s.approved_asset_ids_json
               FROM findings f LEFT JOIN job_scenes s ON s.id = f.scene_id
               WHERE f.job_id = ? ORDER BY f.created_at DESC`,
            )
            .all(jobId) as Record<string, unknown>[];
          json(res, 200, { findings: findings.map((row) => ({ ...row, evidence: row.evidence_json ? JSON.parse(row.evidence_json as string) : null })) });
          return true;
        }

        if (sub === "decisions" && method === "GET") {
          const decisions = db
            .prepare("SELECT id, actor, action, outcome, validation_status, proposal_json, evidence_json, created_at FROM decisions WHERE job_id = ? ORDER BY created_at")
            .all(jobId) as Record<string, unknown>[];
          json(res, 200, {
            decisions: decisions.map((row) => ({
              ...row,
              proposal: row.proposal_json ? JSON.parse(row.proposal_json as string) : null,
              evidence: row.evidence_json ? JSON.parse(row.evidence_json as string) : null,
            })),
          });
          return true;
        }

        if (sub === "events" && method === "GET") {
          sse(deps, req, res, jobId);
          return true;
        }

        if (sub === "report" && method === "GET") {
          const delivery = db.prepare("SELECT report_blob_sha256 FROM deliveries WHERE job_id = ?").get(jobId) as
            | { report_blob_sha256: string }
            | undefined;
          // A production blocked at final verification still has a report to read.
          const blocked = db
            .prepare("SELECT blob_sha256 FROM artifacts WHERE job_id = ? AND kind = 'blocked_report' ORDER BY created_at DESC, rowid DESC LIMIT 1")
            .get(jobId) as { blob_sha256: string } | undefined;
          const hash = delivery?.report_blob_sha256 ?? blocked?.blob_sha256;
          if (!hash) throw new NightcutError("NOT_FOUND", { message: "This production has no report yet." });
          const content = await deps.blobs.read(hash);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" });
          res.end(content);
          return true;
        }

        if (sub === "pause" && method === "POST") {
          const state = String(job.state);
          if (state === "PAUSED") {
            json(res, 202, jobDto(db, jobId));
            return true;
          }
          if (!PAUSABLE_STATES.includes(state)) {
            throw new NightcutError("CONFLICT", { message: `Cannot pause a production in ${state}.` });
          }
          immediate(db, () => {
            // Only a queued job with no worker pauses immediately; a claimed job
            // gets a flag and pauses at its next safe boundary.
            const direct = db
              .prepare("UPDATE jobs SET state='PAUSED', phase='paused_by_owner', desired_control=NULL, updated_at=?, row_version=row_version+1 WHERE id=? AND state='QUEUED' AND worker_id IS NULL")
              .run(nowIso(), jobId);
            if (Number(direct.changes) === 0) {
              db.prepare("UPDATE jobs SET desired_control='pause', updated_at=?, row_version=row_version+1 WHERE id=?").run(nowIso(), jobId);
            }
            appendEvent(db, { jobId, type: "job.control_requested", payload: { control: "pause" }, actor: "OWNER" });
          });
          json(res, 202, jobDto(db, jobId));
          return true;
        }

        if (sub === "resume" && method === "POST") {
          if (job.state !== "PAUSED" && job.state !== "NEEDS_INPUT") {
            throw new NightcutError("CONFLICT", { message: "Only a paused or waiting production can resume." });
          }
          requeue(db, jobId, "resumed");
          appendEvent(db, { jobId, type: "job.state", payload: { state: "QUEUED", reason: "owner_resume" }, actor: "OWNER" });
          json(res, 202, jobDto(db, jobId));
          return true;
        }

        if (sub === "cancel" && method === "POST") {
          const state = String(job.state);
          if (state === "CANCELLED") {
            json(res, 202, jobDto(db, jobId));
            return true;
          }
          if (state === "DELIVERED" || state === "FAILED") {
            throw new NightcutError("CONFLICT", { message: `This production already finished as ${state}; cancel is not possible.` });
          }
          immediate(db, () => {
            // Read again under the write lock: a worker may have just claimed it.
            const fresh = db.prepare("SELECT state, worker_id FROM jobs WHERE id = ?").get(jobId) as {
              state: string;
              worker_id: string | null;
            };
            if (fresh.state === "DELIVERED" || fresh.state === "FAILED") {
              throw new NightcutError("CONFLICT", { message: `This production already finished as ${fresh.state}; cancel is not possible.` });
            }
            if (fresh.state === "PAUSED" || fresh.state === "NEEDS_INPUT" || !fresh.worker_id) cancelNow(db, jobId);
            else db.prepare("UPDATE jobs SET desired_control='cancel', updated_at=?, row_version=row_version+1 WHERE id=?").run(nowIso(), jobId);
            appendEvent(db, { jobId, type: "job.control_requested", payload: { control: "cancel" }, actor: "OWNER" });
          });
          json(res, 202, jobDto(db, jobId));
          return true;
        }

        if (sub === "retry" && method === "POST") {
          if (job.state !== "FAILED" && job.state !== "CANCELLED") {
            throw new NightcutError("CONFLICT", { message: "Only a failed or cancelled production can be retried." });
          }
          const briefId = job.brief_id as string;
          const brief = db.prepare("SELECT hash FROM briefs WHERE id = ?").get(briefId) as { hash: string } | undefined;
          if (!brief) throw new NightcutError("NOT_FOUND");
          const result = startJob(deps, briefId, brief.hash);
          appendEvent(db, { jobId: result.jobId, type: "job.state", payload: { state: "QUEUED", retryOf: jobId }, actor: "OWNER" });
          json(res, 202, { ...result, url: `/app/productions/${result.jobId}` });
          return true;
        }

        if (sub === "review" && method === "POST") {
          const body = (await readBody(req)) as {
            findingId?: unknown;
            decision?: unknown;
            assetId?: unknown;
            reason?: unknown;
            generation?: unknown;
          };
          const allowed = ["APPROVE_TAKE", "CONFIRM_ASR", "REVISE_BRIEF", "RETRY_BACKUP", "RETRY_CONNECTION", "REJECT"];
          if (typeof body.findingId !== "string" || typeof body.decision !== "string" || !allowed.includes(body.decision)) {
            throw new NightcutError("VALIDATION", { status: 422, message: "findingId and a supported decision are required." });
          }
          // Re-read after the body arrived: the production may have moved on.
          const current = db.prepare("SELECT state, generation FROM jobs WHERE id = ?").get(jobId) as
            | { state: string; generation: number }
            | undefined;
          if (!current) throw new NightcutError("NOT_FOUND");
          if (current.state !== "NEEDS_INPUT") {
            throw new NightcutError("CONFLICT", { message: "Only a production that needs input accepts a review decision." });
          }
          if (typeof body.generation === "number" && body.generation !== current.generation) {
            throw new NightcutError("CONFLICT", { message: "This production changed. Reload before deciding." });
          }
          const finding = db
            .prepare("SELECT f.*, s.id AS scene_row_id, s.scene_id AS scene_key FROM findings f LEFT JOIN job_scenes s ON s.id = f.scene_id WHERE f.id = ? AND f.job_id = ? AND f.status = 'OPEN'")
            .get(body.findingId, jobId) as
            | { id: string; scene_row_id: string | null; scene_key: string | null; code: string }
            | undefined;
          if (!finding) throw new NightcutError("NOT_FOUND", { message: "That finding is not open on this production." });
          const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
          if ((body.decision === "APPROVE_TAKE" || body.decision === "CONFIRM_ASR") && reason === "") {
            throw new NightcutError("VALIDATION", { status: 422, message: "A reason is required for this decision." });
          }

          if (body.decision === "APPROVE_TAKE") {
            if (typeof body.assetId !== "string") {
              throw new NightcutError("VALIDATION", { status: 422, message: "assetId is required for this decision." });
            }
            if (!finding.scene_row_id || !finding.scene_key) {
              throw new NightcutError("VALIDATION", { status: 422, message: "This finding is not attached to a scene." });
            }
            ownerApproveTake(deps, { jobId, sceneRowId: finding.scene_row_id, assetId: body.assetId, findingId: finding.id, reason });
          } else if (body.decision === "CONFIRM_ASR") {
            ownerConfirmTranscript(deps, { jobId, findingId: finding.id, reason });
          } else {
            db.prepare(
              `INSERT INTO decisions (id, job_id, generation, finding_id, actor, proposal_json, validation_status, action, outcome, evidence_json, created_at)
               VALUES (?,?,?,?, 'OWNER', ?, 'VALID', ?, 'EXECUTED', ?, ?)`,
            ).run(
              newId("dec"),
              jobId,
              current.generation,
              finding.id,
              JSON.stringify({ decision: body.decision, reason }),
              body.decision,
              JSON.stringify({ findingCode: finding.code, reason }),
              nowIso(),
            );
          }

          // Rejecting, or revising the brief, ends this production. A revision is
          // a new brief, because the frozen one cannot change.
          const stops = body.decision === "REJECT" || body.decision === "REVISE_BRIEF";
          immediate(db, () => {
            if (stops) cancelNow(db, jobId);
            else {
              db.prepare("UPDATE findings SET status = 'RESOLVED' WHERE id = ?").run(finding.id);
              requeue(db, jobId, "owner_decision");
            }
            appendEvent(db, { jobId, type: "decision.executed", payload: { actor: "OWNER", decision: body.decision, findingId: finding.id }, actor: "OWNER" });
          });
          json(res, 202, jobDto(db, jobId));
          return true;
        }
      }

      const deleteJob = /^\/api\/v1\/jobs\/([A-Za-z0-9_-]+)$/.exec(path);
      if (deleteJob && method === "DELETE") {
        const body = (await readBody(req)) as { confirm?: unknown };
        if (body.confirm !== "DELETE") {
          throw new NightcutError("VALIDATION", { status: 422, message: 'Deletion is permanent. Send {"confirm":"DELETE"}.' });
        }
        json(res, 200, await deleteProduction({ ...deps, connectors: deps.getConnectors() }, deleteJob[1]!));
        return true;
      }

      // ---- deliveries ---------------------------------------------------------
      if (path === "/api/v1/deliveries" && method === "GET") {
        const rows = db
          .prepare(
            `SELECT d.id, d.job_id, d.verified_at, d.availability, d.manifest_json, j.project_id, p.name AS project_name,
                    ${EXPIRES_AT_SQL} AS expires_at
             FROM deliveries d JOIN jobs j ON j.id = d.job_id JOIN projects p ON p.id = j.project_id JOIN briefs b ON b.id = j.brief_id
             ORDER BY d.verified_at DESC`,
          )
          .all() as { id: string; job_id: string; verified_at: string; availability: string; manifest_json: string; project_id: string; project_name: string; expires_at: string | null }[];
        json(res, 200, {
          deliveries: rows.map((row) => ({
            id: row.id,
            jobId: row.job_id,
            projectId: row.project_id,
            projectName: row.project_name,
            verifiedAt: row.verified_at,
            availability: row.availability,
            expiresAt: row.expires_at,
            manifest: JSON.parse(row.manifest_json),
          })),
        });
        return true;
      }

      const bundleMatch = /^\/api\/v1\/deliveries\/([A-Za-z0-9_-]+)\/bundle\.zip$/.exec(path);
      if (bundleMatch && method === "GET") {
        await sendDeliveryBundle(deps, res, bundleMatch[1]!);
        return true;
      }

      const deliveryMatch = /^\/api\/v1\/deliveries\/([A-Za-z0-9_-]+)(\/report\.html)?$/.exec(path);
      if (deliveryMatch && method === "GET") {
        const row = db.prepare("SELECT * FROM deliveries WHERE id = ?").get(deliveryMatch[1]!) as Record<string, unknown> | undefined;
        if (!row) throw new NightcutError("NOT_FOUND");
        if (deliveryMatch[2]!) {
          const reportText = (await deps.blobs.read(row.report_blob_sha256 as string)).toString("utf8");
          const { renderReportHtml } = await import("./report.ts");
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" });
          res.end(renderReportHtml(JSON.parse(reportText)));
          return true;
        }
        const report = JSON.parse((await deps.blobs.read(row.report_blob_sha256 as string)).toString("utf8"));
        json(res, 200, {
          id: row.id,
          jobId: row.job_id,
          verifiedAt: row.verified_at,
          availability: row.availability,
          manifest: JSON.parse(row.manifest_json as string),
          report,
          files: [
            { kind: "mp4", sha256: row.final_blob_sha256, url: `/api/v1/artifacts/${row.final_blob_sha256}/content` },
            { kind: "srt", sha256: row.srt_blob_sha256, url: `/api/v1/artifacts/${row.srt_blob_sha256}/content` },
            { kind: "vtt", sha256: row.vtt_blob_sha256, url: `/api/v1/artifacts/${row.vtt_blob_sha256}/content` },
            { kind: "report.json", sha256: row.report_blob_sha256, url: `/api/v1/artifacts/${row.report_blob_sha256}/content` },
            { kind: "report.html", sha256: row.report_blob_sha256, url: `/api/v1/deliveries/${row.id}/report.html` },
            ...checksumFile(row.manifest_json as string),
          ],
        });
        return true;
      }

      const artifactMatch = /^\/api\/v1\/artifacts\/([a-f0-9]{64})\/content$/.exec(path);
      if (artifactMatch && method === "GET") {
        const hash = artifactMatch[1]!;
        const artifact = describeArtifact(db, hash);
        if (!artifact) throw new NightcutError("NOT_FOUND");
        await serveFile(res, deps.blobs.pathFor(hash), req, artifact.mediaType, hash, artifact.filename);
        return true;
      }

      // ---- connections --------------------------------------------------------
      if (path === "/api/v1/connections" && method === "GET") {
        const { discovery, ollama, assemblyai } = deps.getConnectors();
        const checks = db
          .prepare("SELECT provider, status, checked_at, elapsed_ms, error_code, detail_json FROM connection_checks ORDER BY checked_at DESC LIMIT 10")
          .all() as Record<string, unknown>[];
        // Status only: client objects never leave the server.
        const connectors = { discovery, ollama: { status: ollama.status }, assemblyai: { status: assemblyai.status } };
        json(res, 200, {
          connectors,
          summary: connectorSummary(db, deps.getConnectors()),
          providerMode: config.providerMode,
          checks,
          worker: workerHeartbeat(config),
        });
        return true;
      }

      const testMatch = /^\/api\/v1\/connections\/(ollama|assemblyai)\/test$/.exec(path);
      if (testMatch && method === "POST") {
        const provider = testMatch[1]! as "ollama" | "assemblyai";
        const connectors = await deps.refreshConnectors();
        const started = Date.now();
        let status = "UNKNOWN";
        let errorCode: string | null = null;
        let detail: unknown = null;
        try {
          if (provider === "ollama") {
            if (!connectors.ollama.client) throw new NightcutError("CONNECTOR_UNAVAILABLE", { message: connectors.ollama.status.detail });
            const models = await connectors.ollama.client.listModels();
            status = "VERIFIED";
            detail = {
              scope: `Model listing only (GET /api/tags returned ${models.length} models). No inference was run.`,
              transport: connectors.ollama.status.transport,
              sample: models.slice(0, 5).map((model) => model.name),
            };
          } else if (connectors.assemblyai.status.transport !== "gateway" || !connectors.assemblyai.client) {
            // Only the connector is tested here; a direct owner key is never used for it.
            throw new NightcutError("CONNECTOR_UNAVAILABLE", { message: "No AssemblyAI connector is authorized for this Sprite." });
          } else {
            // A malformed-id lookup is a real, unbilled authorization probe:
            // 404 proves the credential reached AssemblyAI; 401/403 proves it did not.
            try {
              await connectors.assemblyai.client.getTranscript("00000000-0000-0000-0000-000000000000");
            } catch (error) {
              if ((error as { status?: number | null }).status !== 404) throw error;
            }
            status = "VERIFIED";
            detail = {
              scope: "Authorization probe only (a lookup of a synthetic transcript id). No audio was transcribed.",
              transport: connectors.assemblyai.status.transport,
            };
          }
        } catch (error) {
          status = "UNAVAILABLE";
          errorCode = error instanceof NightcutError ? error.code : "INTERNAL";
          detail = { detail: describeGatewayError(error) };
        }
        db.prepare(
          "INSERT INTO connection_checks (id, provider, status, checked_at, elapsed_ms, error_code, detail_json) VALUES (?,?,?,?,?,?,?)",
        ).run(newId("cck"), provider, status, nowIso(), Date.now() - started, errorCode, JSON.stringify(detail));
        json(res, 200, { provider, status, elapsedMs: Date.now() - started, errorCode, detail });
        return true;
      }

      // ---- budgets and usage --------------------------------------------------
      if (path === "/api/v1/budgets" && method === "GET") {
        const settings = db.prepare("SELECT value FROM settings WHERE key = 'budgets'").get() as { value: string } | undefined;
        const usage = db.prepare("SELECT metric, SUM(quantity_int) AS total FROM usage_ledger GROUP BY metric").all() as {
          metric: string;
          total: number;
        }[];
        json(res, 200, {
          effective: {
            maxJobMinutes: config.limits.maxJobMinutes,
            maxRenderMinutes: config.limits.maxJobMinutes,
            maxAttemptsPerChunk: config.limits.maxAttemptsPerChunk,
            maxRepairCycles: config.limits.maxRepairCycles,
            maxJobRepairs: config.limits.maxJobRepairs,
            maxModelCalls: config.limits.maxModelCalls,
            maxRenderConcurrency: config.limits.maxRenderConcurrency,
            maxDiskBytes: config.limits.maxDiskBytes,
          },
          saved: settings ? JSON.parse(settings.value) : null,
          usage: Object.fromEntries(usage.map((entry) => [entry.metric, entry.total])),
          note: "The render budget is frozen into each brief; a brief may ask for less than the global maximum. Hard limits are enforced by the worker.",
        });
        return true;
      }

      if (path === "/api/v1/usage" && method === "GET") {
        const rows = db
          .prepare("SELECT metric, SUM(quantity_int) AS total, unit, status, source, MAX(recorded_at) AS last FROM usage_ledger GROUP BY metric, unit, status, source")
          .all();
        json(res, 200, { usage: rows });
        return true;
      }

      if (path === "/api/v1/data/export" && method === "GET") {
        const projects = listProjects(db);
        const jobs = (db.prepare("SELECT id FROM jobs ORDER BY created_at").all() as { id: string }[]).map((row) => jobDto(db, row.id));
        const deliveries = db.prepare("SELECT id, job_id, verified_at, manifest_json FROM deliveries").all();
        res.writeHead(200, {
          "content-type": "application/json",
          "content-disposition": 'attachment; filename="nightcut-export.json"',
          "cache-control": "private, no-store",
        });
        res.end(JSON.stringify({ exportedAt: nowIso(), workspace: WORKSPACE_ID, projects, jobs, deliveries }, null, 2));
        return true;
      }

      throw new NightcutError("NOT_FOUND", { message: `No route for ${method} ${path}.` });
    } catch (error) {
      errorJson(res, error);
      return true;
    }
  };
};

export const workerHeartbeat = (config: NightcutConfig): { at: string; jobId: string | null; stale: boolean } | null => {
  try {
    const raw = readFileSync(join(directories(config.dataDir).logs, "worker.heartbeat.json"), "utf8");
    const parsed = JSON.parse(raw) as { at: string; jobId: string | null };
    return { at: parsed.at, jobId: parsed.jobId, stale: Date.now() - new Date(parsed.at).getTime() > 30_000 };
  } catch {
    return null;
  }
};
