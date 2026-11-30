/**
 * Preflight, production filtering, project deletion and retention expiry over
 * the real HTTP API and SQLite. No render runs, so FFmpeg is not needed.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { renderEta } from "../src/preflight.ts";
import { expireProductions } from "../src/retention.ts";
import { connectorsWith, createHarness, type Harness } from "./support.ts";

let harness: Harness;

before(async () => {
  harness = await createHarness({ providerMode: "simulated" });
});
after(async () => {
  await harness.close();
});
beforeEach(async () => {
  await harness.login();
});

const cancel = (jobId: string) => harness.request(`/api/v1/jobs/${jobId}/cancel`, { method: "POST", body: {} });

test("preflight counts the sample plan and claims no render estimate without history", async () => {
  const { projectId } = await harness.startJob();
  const preflight = await harness.request(`/api/v1/projects/${projectId}/preflight`);
  assert.equal(preflight.status, 200, JSON.stringify(preflight.error));
  assert.equal(preflight.data.scenes, 3);
  assert.equal(preflight.data.chunks, 3);
  assert.equal(preflight.data.frames, 450);
  assert.equal(preflight.data.render.estimatedSeconds, null);
  assert.equal(preflight.data.provider.speechSecondsUpperBound, 0, "simulated mode sends no audio");
  assert.deepEqual(preflight.data.blockers, []);
});

test("preflight refuses a version from another project", async () => {
  const first = await harness.startJob();
  const second = await harness.startJob();
  const versionId = harness.db.prepare("SELECT project_version_id AS v FROM jobs WHERE id = ?").get(second.jobId)!.v as string;
  const crossed = await harness.request(`/api/v1/projects/${first.projectId}/preflight?versionId=${versionId}`);
  assert.equal(crossed.status, 404);
});

test("productions filter by project and page with a cursor", async () => {
  const { projectId } = await harness.startJob();
  for (let index = 0; index < 2; index += 1) {
    const brief = harness.db.prepare("SELECT brief_id AS b FROM jobs WHERE project_id = ? LIMIT 1").get(projectId)!.b as string;
    const hash = harness.db.prepare("SELECT hash FROM briefs WHERE id = ?").get(brief)!.hash as string;
    await harness.request("/api/v1/jobs", { method: "POST", body: { briefId: brief, briefHash: hash, consentConfirmed: true } });
  }
  const first = await harness.request(`/api/v1/jobs?projectId=${projectId}&limit=2`);
  assert.equal(first.data.jobs.length, 2);
  assert.ok(first.data.nextCursor);
  const second = await harness.request(`/api/v1/jobs?projectId=${projectId}&limit=2&cursor=${first.data.nextCursor}`);
  assert.equal(second.data.jobs.length, 1);
  assert.equal(second.data.nextCursor, null);
  const ids = [...first.data.jobs, ...second.data.jobs].map((job: { id: string }) => job.id);
  assert.equal(new Set(ids).size, 3, "no production appears on two pages");
  assert.ok([...first.data.jobs, ...second.data.jobs].every((job: { projectId: string }) => job.projectId === projectId));
  assert.equal((await harness.request("/api/v1/jobs?cursor=bm9wZQ")).status, 422);
});

test("a project with an active production cannot be deleted", async () => {
  const { projectId } = await harness.startJob();
  const refused = await harness.request(`/api/v1/projects/${projectId}`, { method: "DELETE", body: { confirm: "DELETE" } });
  assert.equal(refused.status, 409);
  assert.equal((await harness.request(`/api/v1/projects/${projectId}`)).status, 200);
});

test("deleting a project removes it and its finished productions", async () => {
  const { projectId, jobId } = await harness.startJob();
  assert.equal((await cancel(jobId)).status, 202);
  assert.equal((await harness.request(`/api/v1/projects/${projectId}`, { method: "DELETE", body: {} })).status, 422, "typed confirmation is required");
  const removed = await harness.request(`/api/v1/projects/${projectId}`, { method: "DELETE", body: { confirm: "DELETE" } });
  assert.equal(removed.status, 200, JSON.stringify(removed.error));
  assert.equal(removed.data.productionsDeleted, 1);
  assert.equal((await harness.request(`/api/v1/projects/${projectId}`)).status, 404);
  assert.equal((await harness.request(`/api/v1/jobs/${jobId}`)).status, 404);
});

test("retention deletes only finished productions past their frozen retention date", async () => {
  const expiring = await harness.startJob();
  const recent = await harness.startJob();
  const active = await harness.startJob();
  await cancel(expiring.jobId);
  await cancel(recent.jobId);
  const longAgo = new Date(Date.now() - 31 * 86_400_000).toISOString();
  harness.db.prepare("UPDATE jobs SET terminal_at = ? WHERE id IN (?, ?)").run(longAgo, expiring.jobId, active.jobId);

  const result = await expireProductions({ db: harness.db, config: harness.config, blobs: harness.blobs, connectors: connectorsWith() });
  assert.deepEqual(result.expired, [expiring.jobId]);
  assert.equal((await harness.request(`/api/v1/jobs/${expiring.jobId}`)).status, 404);
  assert.equal((await harness.request(`/api/v1/jobs/${recent.jobId}`)).status, 200, "a production inside its retention period is kept");
  assert.equal((await harness.request(`/api/v1/jobs/${active.jobId}`)).status, 200, "an active production is never expired");
});

test("the render estimate comes from this production's own finished chunks", async () => {
  const { jobId } = await harness.startJob();
  const insertChunk = harness.db.prepare(
    `INSERT INTO chunks (id, job_id, scene_id, chunk_index, start_frame, end_frame, state, cache_key, generation, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, 1, ?)`,
  );
  const now = new Date().toISOString();
  insertChunk.run(`chk_done_${jobId}`, jobId, "scene:a", 0, 150, "COMMITTED", "k1", now);
  insertChunk.run(`chk_todo_${jobId}`, jobId, "scene:b", 150, 300, "PENDING", "k2", now);
  harness.db
    .prepare(
      `INSERT INTO attempts (id, job_id, chunk_id, attempt_number, generation, lease_epoch, worker_id, state, started_at, ended_at)
       VALUES (?, ?, ?, 1, 1, 1, 'wrk_test', 'SUCCEEDED', ?, ?)`,
    )
    .run(`att_${jobId}`, jobId, `chk_done_${jobId}`, "2026-11-29T10:00:00.000Z", "2026-11-29T10:00:10.000Z");

  assert.deepEqual(renderEta(harness.db, jobId, "RENDERING"), {
    seconds: 10,
    basis: "Estimated from 1 finished chunk(s) of this production.",
  });
  assert.equal(renderEta(harness.db, jobId, "RENDERING", 75)!.seconds, 5, "frames already rendered in flight are not counted again");
  assert.equal(renderEta(harness.db, jobId, "DELIVERED"), null, "a finished production has no estimate");
});
