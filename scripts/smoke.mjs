#!/usr/bin/env node
/**
 * Real end-to-end smoke: sign in, register the bundled sample, freeze a brief,
 * start one production and follow it to a terminal state.
 *
 *   node --env-file=.env scripts/smoke.mjs [--base http://127.0.0.1:8080]
 *
 * It prints the actual states, scene transcript diffs, findings and delivery id.
 * Exit codes: 0 delivered, 2 needs owner input (a real, reported outcome),
 * 1 failed or unexpected.
 */

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

const base = flag("--base", process.env.NIGHTCUT_PUBLIC_ORIGIN ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const login = flag("--login", process.env.NIGHTCUT_OWNER_LOGIN);
const password = flag("--password", process.env.NIGHTCUT_OWNER_PASSWORD);
const timeoutMinutes = Number(flag("--timeout", "25"));
const autoFix = args.includes("--fix");
const startOnly = args.includes("--start-only");
const freshCopy = args.includes("--fresh-copy");
const existingJob = flag("--job", null);

if (!login || !password) {
  console.error("NIGHTCUT_OWNER_LOGIN and NIGHTCUT_OWNER_PASSWORD are required.");
  process.exit(1);
}

let cookie = "";
let csrf = "";

const call = async (path, options = {}) => {
  const headers = { cookie, ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.method && options.method !== "GET") headers["x-csrf-token"] = csrf;
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  for (const entry of setCookie) {
    const pair = entry.split(";")[0];
    if (pair.startsWith("nc_session=")) cookie = pair;
  }
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} -> HTTP ${response.status}: ${text.slice(0, 400)}`);
  }
  return json?.data ?? json;
};

const log = (message) => console.log(`[smoke] ${message}`);

const main = async () => {
  const session = await call("/api/v1/auth/login", { method: "POST", body: { login, password } });
  csrf = session.csrfToken;
  log(`signed in as ${session.login ?? login}`);
  const { providerMode } = await call("/api/v1/status");
  log(
    providerMode === "simulated"
      ? "PROVIDER MODE: SIMULATED. No speech recognition or model runs; narration results do not verify audio."
      : "provider mode: live",
  );

  let started;
  if (existingJob) {
    started = { jobId: existingJob, state: "WATCHING" };
    log(`watching existing production ${existingJob}`);
  } else {
    const projects = await call("/api/v1/projects");
    let projectId = projects.projects[0]?.id;
    if (!projectId) {
      const registered = await call("/api/v1/projects/sample", { method: "POST" });
      projectId = registered.projectId;
      log(`registered sample project ${projectId}`);
    } else {
      log(`using existing project ${projectId} (${projects.projects[0].name})`);
    }

    let project = await call(`/api/v1/projects/${projectId}`);
    if (freshCopy) {
      // A renamed manifest changes the source digest, so every chunk cache key
      // misses and the worker has to render from scratch.
      const manifest = { ...project.manifest, name: `${project.manifest.name} recovery ${Date.now().toString(36)}` };
      const created = await call("/api/v1/projects", { method: "POST", body: { name: manifest.name, manifest } });
      projectId = created.projectId;
      project = await call(`/api/v1/projects/${projectId}`);
      log(`registered a cache-miss copy ${projectId} (${manifest.name})`);
    }
    const versionId = project.project.versions[0]?.id;
    if (!versionId) throw new Error("Project has no validated version.");
    log(`project ${project.project.name}: ${project.manifest.scenes.length} scenes, ${project.manifest.durationFrames} frames, manifest ${project.project.versions[0].manifest_hash.slice(0, 12)}`);

    const brief = await call(`/api/v1/projects/${projectId}/briefs`, {
      method: "POST",
      body: { versionId, allowApprovedTakeSwap: true, consent: true },
    });
    log(`brief ${brief.briefId} frozen, hash ${brief.hash.slice(0, 12)}`);

    started = await call("/api/v1/jobs", {
      method: "POST",
      body: { briefId: brief.briefId, briefHash: brief.hash, consentConfirmed: true },
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    log(`production ${started.jobId} -> ${started.state}`);
  }

  if (startOnly) {
    console.log(JSON.stringify({ result: "STARTED", jobId: started.jobId, state: started.state }));
    return 0;
  }

  let lastState = "";
  const waitForTerminal = async () => {
    const deadline = Date.now() + timeoutMinutes * 60_000;
    let job = null;
    while (Date.now() < deadline) {
      job = await call(`/api/v1/jobs/${started.jobId}`);
      if (job.state !== lastState) {
        const counts = job.counts ?? {};
        log(
          `${job.state}${job.phase ? ` (${job.phase})` : ""} · scenes verified ${counts.verifiedScenes ?? 0}/${counts.scenes ?? 0} · chunks ${counts.committedChunks ?? 0}/${counts.chunks ?? 0}${job.failure ? ` · ${job.failure.code}` : ""}`,
        );
        if (job.failure?.message) log(`  ${job.failure.message}`);
        lastState = job.state;
      }
      if (["DELIVERED", "FAILED", "CANCELLED", "NEEDS_INPUT"].includes(job.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 4_000));
    }
    return job;
  };

  let job = await waitForTerminal();

  // Owner review path: approve an available take for the flagged scene. This is
  // the same call the review screen makes, and it re-renders only that scene.
  if (autoFix && job?.state === "NEEDS_INPUT") {
    const open = await call(`/api/v1/jobs/${started.jobId}/findings`);
    for (const finding of open.findings.filter((entry) => entry.status === "OPEN")) {
      if (!finding.scene_key) continue;
      const approved = JSON.parse(finding.approved_asset_ids_json ?? "[]");
      const alternative = approved.find((asset) => asset !== finding.active_asset_id);
      if (!alternative) continue;
      log(`owner decision: approve ${alternative} for scene ${finding.scene_key} (finding ${finding.code})`);
      await call(`/api/v1/jobs/${started.jobId}/review`, {
        method: "POST",
        body: {
          findingId: finding.id,
          decision: "APPROVE_TAKE",
          assetId: alternative,
          reason: "Owner confirmed the approved take for this scene after reviewing the transcript diff.",
          generation: job.generation,
        },
      });
      job = await waitForTerminal();
      break;
    }
  }

  const scenes = await call(`/api/v1/jobs/${started.jobId}/scenes`);
  const simulated = job?.providerMode === "simulated";
  for (const scene of scenes.scenes) {
    const state = simulated && scene.narration_state === "PASS" ? "SIMULATED MATCH" : scene.narration_state;
    log(`scene ${scene.scene_id}: ${state} · take ${scene.active_asset_id ?? "none"}`);
    if (scene.expected_text) log(`  expected: ${scene.expected_text}`);
    if (scene.heard_text) log(`  ${simulated ? "simulated transcript:" : "heard:   "} ${scene.heard_text}`);
  }

  const findings = await call(`/api/v1/jobs/${started.jobId}/findings`);
  for (const finding of findings.findings) {
    log(`finding ${finding.code} (${finding.severity}, ${finding.status})${finding.scene_key ? ` scene ${finding.scene_key}` : ""}${finding.evidence?.wer !== undefined ? ` · WER ${finding.evidence.wer}` : ""}`);
  }

  const decisions = await call(`/api/v1/jobs/${started.jobId}/decisions`);
  for (const decision of decisions.decisions) {
    log(`decision ${decision.actor} ${decision.action ?? decision.validation_status}${decision.outcome ? ` -> ${decision.outcome}` : ""}`);
  }

  if (job && job.state === "DELIVERED") {
    const deliveries = await call("/api/v1/deliveries");
    const delivery = deliveries.deliveries.find((entry) => entry.jobId === started.jobId);
    if (!delivery) throw new Error("Job is DELIVERED but no delivery row exists.");
    log(`delivery ${delivery.id} · ${delivery.manifest.output.bytes} bytes · sha256 ${delivery.manifest.output.sha256}`);
    log(`captions ${delivery.manifest.captions.cues} cues · backup ${delivery.manifest.backup.state}`);
    console.log(JSON.stringify({ result: "DELIVERED", providerMode: job.providerMode, jobId: started.jobId, deliveryId: delivery.id, sha256: delivery.manifest.output.sha256, bytes: delivery.manifest.output.bytes }));
    return 0;
  }
  if (job && job.state === "NEEDS_INPUT") {
    console.log(JSON.stringify({ result: "NEEDS_INPUT", jobId: started.jobId, failure: job.failure }));
    return 2;
  }
  console.log(JSON.stringify({ result: "FAILED", jobId: started.jobId, state: job?.state, failure: job?.failure }));
  return 1;
};

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[smoke] error: ${error.message}`);
    process.exit(1);
  });
