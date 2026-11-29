#!/usr/bin/env node
/**
 * Live acceptance checks that need real worker timing, run against a Sprite:
 *
 *   --mode controls  pause during a render, resume, cancel, and confirm the
 *                    lease is released and committed chunks survive
 *   --mode budget    freeze a one-minute render budget and confirm the worker
 *                    stops with BUDGET_EXCEEDED instead of delivering
 *   --mode profile   save a profile, freeze it into a brief, restart the worker
 *                    mid-render, and confirm the stored brief is unchanged
 *
 *   /.sprite/bin/node --env-file=.env scripts/acceptance-controls.mjs --mode controls
 *
 * It prints observed values as JSON. Exit 0 means every assertion held.
 */

import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
// The Sprite URL sits behind the platform's own authentication, so these
// checks talk to the loopback listener the service actually exposes.
const base = flag("--base", "http://127.0.0.1:8080").replace(/\/$/, "");
const login = flag("--login", process.env.NIGHTCUT_OWNER_LOGIN);
const password = flag("--password", process.env.NIGHTCUT_OWNER_PASSWORD);
const mode = flag("--mode", "controls");
const timeoutSeconds = Number(flag("--timeout", "600"));
if (!login || !password) {
  console.error("NIGHTCUT_OWNER_LOGIN and NIGHTCUT_OWNER_PASSWORD are required.");
  process.exit(1);
}

const dbPath = resolve(process.env.NIGHTCUT_DATA_DIR ?? join(process.cwd(), "data"), "db", "nightcut.sqlite");
const db = new DatabaseSync(dbPath);

let cookie = "";
let csrf = "";
const request = async (path, options = {}) => {
  const headers = { cookie, ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.method && options.method !== "GET") headers["x-csrf-token"] = csrf;
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  for (const entry of response.headers.getSetCookie?.() ?? []) {
    const pair = entry.split(";")[0];
    if (pair.startsWith("nc_session=")) cookie = pair;
  }
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
const call = async (path, options) => {
  const result = await request(path, options);
  if (result.status >= 400) throw new Error(`${options?.method ?? "GET"} ${path} -> HTTP ${result.status}: ${JSON.stringify(result.body).slice(0, 400)}`);
  return result.body?.data ?? result.body;
};
const log = (message) => console.log(`[acceptance] ${message}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const waitFor = async (label, predicate, seconds = timeoutSeconds) => {
  const deadline = Date.now() + seconds * 1000;
  let last = null;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const jobOf = async (id) => call(`/api/v1/jobs/${id}`);
const jobRow = (id) => db.prepare("SELECT state, phase, desired_control, worker_id, brief_id FROM jobs WHERE id = ?").get(id);
const eventsOf = (id) => db.prepare("SELECT event_type, payload_json FROM events WHERE job_id = ? ORDER BY sequence").all(id);

/**
 * Register a renamed copy of the reviewed sample so every chunk cache key
 * misses. The composition fixes 450 frames at 1280x720/30, so the copy keeps
 * exactly that shape; only the name changes.
 */
const freshProject = async (label = "acceptance") => {
  const projects = await call("/api/v1/projects");
  const sample = projects.projects.find((project) => project.name === "Nightcut Hacksgiving sample") ?? projects.projects[0];
  if (!sample) throw new Error("Register the sample project before running acceptance checks.");
  const detail = await call(`/api/v1/projects/${sample.id}`);
  const manifest = structuredClone(detail.manifest);
  const unique = `${manifest.name} ${label} ${Date.now().toString(36)}`;
  manifest.name = unique;
  // The plan is what the chunk cache keys on, so a unique title (not just the
  // project name) is what guarantees a real render instead of cache reuse.
  manifest.baseProps = { ...manifest.baseProps, title: unique };
  const created = await call("/api/v1/projects", { method: "POST", body: { name: manifest.name, manifest } });
  log(`registered cache-miss project ${created.projectId} (${manifest.name}, ${manifest.durationFrames} frames)`);
  return { projectId: created.projectId, versionId: created.versionId, manifest };
};

const freezeBrief = (projectId, versionId, extra = {}) =>
  call(`/api/v1/projects/${projectId}/briefs`, {
    method: "POST",
    body: { versionId, allowApprovedTakeSwap: true, consent: true, ...extra },
  });

const startJob = async (brief) =>
  call("/api/v1/jobs", {
    method: "POST",
    body: { briefId: brief.briefId, briefHash: brief.hash, consentConfirmed: true },
    headers: { "idempotency-key": crypto.randomUUID() },
  });

const control = (jobId, action) => request(`/api/v1/jobs/${jobId}/${action}`, { method: "POST", body: {} });

/** The sample's repair scene deliberately uses the wrong take; approve the
 *  other declared take exactly as the review screen does, then wait again. */
const approveWrongTake = async (jobId, job) => {
  const findings = await call(`/api/v1/jobs/${jobId}/findings`);
  for (const finding of findings.findings.filter((entry) => entry.status === "OPEN")) {
    if (!finding.scene_key) continue;
    const approved = JSON.parse(finding.approved_asset_ids_json ?? "[]");
    const alternative = approved.find((asset) => asset !== finding.active_asset_id);
    if (!alternative) continue;
    log(`approving ${alternative} for scene ${finding.scene_key} (${finding.code})`);
    await call(`/api/v1/jobs/${jobId}/review`, {
      method: "POST",
      body: {
        findingId: finding.id,
        decision: "APPROVE_TAKE",
        assetId: alternative,
        reason: "Acceptance check: the approved replacement take for this scene after reviewing the transcript diff.",
        generation: job.generation,
      },
    });
    return true;
  }
  return false;
};

const assert = (conditions) => {
  const failed = Object.entries(conditions).filter(([, value]) => !value).map(([key]) => key);
  if (failed.length > 0) throw new Error(`assertions failed: ${failed.join(", ")}`);
};

const controls = async () => {
  const project = await freshProject("controls");
  const brief = await freezeBrief(project.projectId, project.versionId);
  const started = await startJob(brief);
  log(`production ${started.jobId} started`);

  // Pause only once the renderer is visibly working, so this exercises the
  // request being honoured at a chunk boundary rather than a queued shortcut.
  const rendering = await waitFor("a rendering attempt with progress", async () => {
    const job = await jobOf(started.jobId);
    const frames = job.activeAttempt?.progress?.renderedFrames ?? 0;
    return job.state === "RENDERING" && job.activeAttempt && frames > 0 ? job : null;
  });
  log(`pausing at ${rendering.activeAttempt.progress?.renderedFrames}/${rendering.activeAttempt.progress?.totalFrames} frames`);
  const pauseResponse = await control(started.jobId, "pause");
  assert({ pauseAccepted: pauseResponse.status === 202 });

  const paused = await waitFor("PAUSED", async () => {
    const job = await jobOf(started.jobId);
    return job.state === "PAUSED" ? job : null;
  }, 180);
  const pausedRow = jobRow(started.jobId);
  const pausedChunks = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ? AND state = 'COMMITTED'").get(started.jobId).n;
  log(`paused: ${pausedChunks} committed chunk(s), phase ${paused.phase}`);

  await sleep(3000);
  const stillPaused = await jobOf(started.jobId);
  assert({
    pausedState: stillPaused.state === "PAUSED",
    controlCleared: pausedRow.desired_control === null,
    leaseReleased: stillPaused.lease.workerId === null,
    workPreserved: pausedChunks >= 1,
    notRunning: stillPaused.activeAttempt === null,
  });

  const resumed = await control(started.jobId, "resume");
  assert({ resumeAccepted: resumed.status === 202 });
  await waitFor("rendering to continue after resume", async () => {
    const job = await jobOf(started.jobId);
    const committed = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ? AND state = 'COMMITTED'").get(started.jobId).n;
    return committed > pausedChunks || job.state === "DELIVERED" ? job : null;
  }, 180);
  log("render continued from the preserved chunks");

  const cancelResponse = await control(started.jobId, "cancel");
  assert({ cancelAccepted: cancelResponse.status === 202 });
  const cancelled = await waitFor("CANCELLED", async () => {
    const job = await jobOf(started.jobId);
    return job.state === "CANCELLED" ? job : null;
  }, 180);
  const countsAtCancel = JSON.stringify(cancelled.counts);
  await sleep(5000);
  const afterCancel = await jobOf(started.jobId);
  const runningAttempts = db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE job_id = ? AND state = 'RUNNING'").get(started.jobId).n;

  const resumeAfterCancel = await control(started.jobId, "resume");
  const pauseAfterCancel = await control(started.jobId, "pause");
  assert({
    cancelledState: afterCancel.state === "CANCELLED",
    countsFrozen: JSON.stringify(afterCancel.counts) === countsAtCancel,
    noRunningAttempts: runningAttempts === 0,
    resumeRejected: resumeAfterCancel.status === 409,
    pauseRejected: pauseAfterCancel.status === 409,
  });

  return {
    result: "CONTROLS_OK",
    jobId: started.jobId,
    pausedChunks,
    committedAtCancel: cancelled.counts?.committedChunks ?? null,
    totalChunks: cancelled.counts?.chunks ?? null,
    resumeRejected: resumeAfterCancel.status,
    pauseRejected: pauseAfterCancel.status,
  };
};

const budget = async () => {
  const project = await freshProject("budget");
  // The reviewed composition is 450 frames and renders in about 40 s here, so a
  // half-minute cap can actually be reached without fabricating a larger plan.
  const brief = await freezeBrief(project.projectId, project.versionId, { maxRenderMinutes: 0.5 });
  assert({
    budgetFrozen: brief.snapshot.policy.maxRenderMinutes === 0.5,
    profileFrozen: brief.snapshot.creatorProfile !== undefined,
  });
  const started = await startJob(brief);
  log(`production ${started.jobId} started with a 0.5-minute render budget`);

  const finished = await waitFor("a terminal state", async () => {
    const job = await jobOf(started.jobId);
    return ["DELIVERED", "FAILED", "CANCELLED", "NEEDS_INPUT"].includes(job.state) ? job : null;
  }, 600);
  const used = finished.usage?.render_seconds ?? 0;
  const committed = finished.counts?.committedChunks ?? 0;
  const total = finished.counts?.chunks ?? 0;
  const limitSeconds = 30;
  const budgetEvent = eventsOf(started.jobId).find((event) => event.event_type === "job.budget_exceeded");
  const deliveries = await call("/api/v1/deliveries");
  const delivered = deliveries.deliveries.some((entry) => entry.jobId === started.jobId);
  log(`stopped ${finished.state}/${finished.phase}: ${used}s of ${committed}/${total} chunks`);

  assert({
    stopped: finished.state === "FAILED",
    explicitCode: finished.failure?.code === "BUDGET_EXCEEDED",
    explicitPhase: finished.phase === "budget_exceeded",
    budgetRecorded: budgetEvent !== undefined,
    capReached: used >= limitSeconds,
    workStarted: committed > 0,
    notDelivered: !delivered,
  });

  return {
    result: "BUDGET_OK",
    jobId: started.jobId,
    state: finished.state,
    phase: finished.phase,
    failure: finished.failure,
    renderSeconds: used,
    committedChunks: committed,
    totalChunks: total,
    delivered,
  };
};

const profile = async () => {
  const original = await call("/api/v1/profile");
  const project = await freshProject("profile");

  try {
    const profileBody = {
      resolution: "1920x1080",
      fps: 24,
      language: "en",
      captions: ["srt", "vtt"],
      glossary: ["Nightcut", "AssemblyAI"],
      loudnessTargetLufs: -16,
      retentionDays: 30,
    };
    await call("/api/v1/profile", { method: "PUT", body: { profile: profileBody } });
    const storedProfile = await call("/api/v1/profile");
    assert({ profileSaved: storedProfile.profile.resolution === "1920x1080" && storedProfile.profile.glossary.length === 2 });

    const brief = await freezeBrief(project.projectId, project.versionId);
    const beforeRow = db.prepare("SELECT json, hash FROM briefs WHERE id = ?").get(brief.briefId);
    assert({
      frozenIntoBrief: brief.snapshot.creatorProfile.resolution === "1920x1080" && brief.snapshot.creatorProfile.glossary.includes("AssemblyAI"),
      storedAsFrozen: beforeRow.json === JSON.stringify(brief.snapshot),
    });
    log(`brief ${brief.briefId} frozen with profile ${brief.snapshot.creatorProfile.resolution}@${brief.snapshot.creatorProfile.fps}`);

    const started = await startJob(brief);
    await waitFor("a committed chunk before restart", async () => {
      const job = await jobOf(started.jobId);
      const committed = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ? AND state = 'COMMITTED'").get(started.jobId).n;
      return job.state === "RENDERING" && committed >= 1 ? job : null;
    }, 300);

    log("restarting nightcut-worker mid-render");
    execFileSync("/.sprite/bin/sprite-env", ["services", "restart", "nightcut-worker"], { stdio: "inherit" });

    let finished = await waitFor("the restarted worker to finish", async () => {
      const job = await jobOf(started.jobId);
      return ["DELIVERED", "FAILED", "CANCELLED", "NEEDS_INPUT"].includes(job.state) ? job : null;
    }, 600);
    if (finished.state === "NEEDS_INPUT" && (await approveWrongTake(started.jobId, finished))) {
      finished = await waitFor("delivery after the approved take", async () => {
        const job = await jobOf(started.jobId);
        return ["DELIVERED", "FAILED", "CANCELLED", "NEEDS_INPUT"].includes(job.state) && job.rowVersion > finished.rowVersion
          ? job
          : null;
      }, 600);
    }
    const afterRow = db.prepare("SELECT json, hash FROM briefs WHERE id = ?").get(brief.briefId);
    const recovered = eventsOf(started.jobId).find((event) => event.event_type === "worker.recovered");

    assert({
      briefHashUnchanged: afterRow.hash === beforeRow.hash,
      briefJsonUnchanged: afterRow.json === beforeRow.json,
      profileStillInherited: JSON.parse(afterRow.json).creatorProfile.glossary.includes("AssemblyAI"),
      jobRecovered: recovered !== undefined,
      jobFinished: finished.state === "DELIVERED",
    });

    return {
      result: "PROFILE_OK",
      jobId: started.jobId,
      briefId: brief.briefId,
      briefHash: beforeRow.hash,
      profile: JSON.parse(afterRow.json).creatorProfile,
      state: finished.state,
      workerRecovered: recovered ? JSON.parse(recovered.payload_json) : null,
    };
  } finally {
    await call("/api/v1/profile", { method: "PUT", body: { profile: original.profile } });
  }
};

const main = async () => {
  const session = await call("/api/v1/auth/login", { method: "POST", body: { login, password } });
  csrf = session.csrfToken;
  log(`signed in; mode ${mode}`);
  const result = mode === "budget" ? await budget() : mode === "profile" ? await profile() : await controls();
  console.log(JSON.stringify(result));
};

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(`[acceptance] failed: ${error.message}`);
    process.exit(1);
  });
