import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHarness, OWNER, type Harness } from "./support.ts";

let harness: Harness;

before(async () => {
  harness = await createHarness();
});
after(async () => {
  await harness.close();
});
beforeEach(async () => {
  await harness.login();
});

const jobState = async (jobId: string) => (await harness.request(`/api/v1/jobs/${jobId}`)).data.state as string;
const post = (path: string, body: unknown = {}) => harness.request(path, { method: "POST", body });

test("anonymous callers get no private data and no owner name", async () => {
  const anonymous = { headers: { cookie: "" } };
  assert.equal((await harness.request("/api/v1/projects", anonymous)).status, 401);
  assert.equal((await harness.request("/api/v1/deliveries", anonymous)).status, 401);
  const session = await harness.request("/api/v1/auth/session", anonymous);
  assert.equal(session.data.authenticated, false);
  assert.equal(session.data.ownerConfigured, true);
  assert.equal(session.data.login, null);
  const status = await harness.request("/api/v1/status", anonymous);
  assert.equal(status.status, 200);
  assert.ok(!JSON.stringify(status.data).includes("jobId"));
});

test("readiness reports a missing worker as not running", async () => {
  const ready = await harness.request("/api/v1/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.data.checks, { database: true, rendererEntry: true, worker: false });
});

test("a wrong password is refused with a safe message", async () => {
  const result = await post("/api/v1/auth/login", { login: OWNER.login, password: "not the password" });
  assert.equal(result.status, 401);
  assert.equal(result.error.message, "Sign-in failed. Check your credentials.");
});

test("mutations need the CSRF token and a same-origin caller, logout included", async () => {
  for (const path of ["/api/v1/projects/sample", "/api/v1/auth/logout"]) {
    const missing = await harness.request(path, { method: "POST", headers: { "x-csrf-token": "" } });
    assert.equal(missing.status, 403, path);
    const foreign = await harness.request(path, { method: "POST", headers: { origin: "https://evil.example" } });
    assert.equal(foreign.status, 403, path);
  }
});

test("logout revokes the session server-side and expired sessions are refused", async () => {
  assert.equal((await post("/api/v1/auth/logout")).status, 204);
  assert.equal((await harness.request("/api/v1/projects")).status, 401);
  await harness.login();
  harness.db.prepare("UPDATE sessions SET expires_at = ?").run(new Date(Date.now() - 1_000).toISOString());
  assert.equal((await harness.request("/api/v1/projects")).status, 401);
});

test("malformed input is rejected without a server error", async () => {
  for (const body of ["null", "[]", "{not json"]) {
    assert.equal((await harness.request("/api/v1/auth/login", { method: "POST", body })).status, 400, body);
  }
  assert.equal((await harness.request("/api/v1/jobs?limit=abc")).status, 200);
  assert.equal((await harness.request("/api/v1/projects", { headers: { cookie: "other=%E0%A4%A" } })).status, 401);
});

test("the sign-in response and the session agree on the provider mode", async () => {
  const signedIn = await harness.login();
  const session = await harness.request("/api/v1/auth/session");
  assert.equal(signedIn.data.providerMode, "live");
  assert.equal(session.data.providerMode, signedIn.data.providerMode);
});

test("connector state reports observations, not configuration", async () => {
  const status = (await harness.request("/api/v1/status")).data;
  assert.equal(status.providerMode, "live");
  assert.deepEqual(status.connectors.map((connector: any) => connector.state), ["UNAVAILABLE", "UNAVAILABLE"]);
  const result = await post("/api/v1/connections/assemblyai/test");
  assert.equal(result.data.status, "UNAVAILABLE");
});

test("only the reviewed renderer source can be imported", async () => {
  const sample = JSON.parse(await readFile(join(harness.config.sampleProjectDir, "manifest.json"), "utf8"));
  for (const change of [{ registeredSourceId: "unknown_source" }, { fps: 24 }, { width: 1920, height: 1080 }]) {
    const result = await post("/api/v1/projects", { name: "x", manifest: { ...sample, ...change } });
    assert.equal(result.status, 422, JSON.stringify(change));
    assert.equal(result.error.code, "UNSUPPORTED_PROJECT");
  }
  // An approved ID pointed at a different file would render something else.
  const swapped = structuredClone(sample);
  swapped.assets[2] = { ...swapped.assets[1], id: swapped.assets[2].id };
  assert.equal((await post("/api/v1/projects", { name: "x", manifest: swapped })).status, 422);
});

test("a brief can only freeze a version of its own project", async () => {
  const first = await post("/api/v1/projects/sample");
  const second = await post("/api/v1/projects/sample");
  const crossed = await post(`/api/v1/projects/${first.data.projectId}/briefs`, { versionId: second.data.versionId, consent: true });
  assert.equal(crossed.status, 404);
});

test("start is idempotent and rejects a reused key with a different request", async () => {
  const project = await post("/api/v1/projects/sample");
  const brief = async (maxRenderMinutes: number) =>
    (await post(`/api/v1/projects/${project.data.projectId}/briefs`, { versionId: project.data.versionId, consent: true, maxRenderMinutes })).data;
  const start = async (frozen: { briefId: string; hash: string }) =>
    harness.request("/api/v1/jobs", {
      method: "POST",
      headers: { "idempotency-key": "key-1" },
      body: { briefId: frozen.briefId, briefHash: frozen.hash, consentConfirmed: true },
    });
  const frozen = await brief(10);
  const [one, two] = [await start(frozen), await start(frozen)];
  assert.equal(one.status, 202);
  assert.equal(two.data.jobId, one.data.jobId);
  assert.equal((await start(await brief(11))).status, 409);
});

test("profile values are type checked and frozen into new briefs", async () => {
  const save = (profile: unknown) => harness.request("/api/v1/profile", { method: "PUT", body: { profile } });
  for (const profile of [{ glossary: "Nightcut" }, { fps: 23 }, { retentionDays: -1 }, { unknown: 1 }]) {
    assert.equal((await save(profile)).status, 422, JSON.stringify(profile));
  }
  assert.equal((await save({ glossary: ["Nightcut"] })).status, 200);
  const { brief } = await harness.startJob();
  assert.deepEqual(brief.snapshot.creatorProfile.glossary, ["Nightcut"]);
});

test("controls allow only legal state transitions", async () => {
  const { jobId } = await harness.startJob();
  assert.equal((await post(`/api/v1/jobs/${jobId}/retry`)).status, 409, "queued job cannot be retried");
  assert.equal((await post(`/api/v1/jobs/${jobId}/resume`)).status, 409);
  const review = await post(`/api/v1/jobs/${jobId}/review`, { findingId: "fnd_x", decision: "REJECT" });
  assert.equal(review.status, 409, "review needs NEEDS_INPUT");

  assert.equal((await post(`/api/v1/jobs/${jobId}/pause`)).status, 202);
  assert.equal(await jobState(jobId), "PAUSED");
  assert.equal((await post(`/api/v1/jobs/${jobId}/resume`)).status, 202);
  assert.equal(await jobState(jobId), "QUEUED");
  assert.equal((await post(`/api/v1/jobs/${jobId}/cancel`)).status, 202);
  assert.equal(await jobState(jobId), "CANCELLED");
  assert.equal((await post(`/api/v1/jobs/${jobId}/pause`)).status, 409);
  assert.equal((await post(`/api/v1/jobs/${jobId}/resume`)).status, 409);

  const retried = await post(`/api/v1/jobs/${jobId}/retry`);
  assert.equal(retried.status, 202);
  assert.notEqual(retried.data.jobId, jobId);
});

test("a claimed job is flagged, and a waiting job cancels even before its lease clears", async () => {
  const { jobId } = await harness.startJob();
  harness.claim(jobId);
  await post(`/api/v1/jobs/${jobId}/pause`);
  assert.equal(await jobState(jobId), "QUEUED");
  assert.equal(harness.db.prepare("SELECT desired_control AS c FROM jobs WHERE id = ?").get(jobId)!.c, "pause");

  harness.db.prepare("UPDATE jobs SET state = 'NEEDS_INPUT' WHERE id = ?").run(jobId);
  assert.equal((await post(`/api/v1/jobs/${jobId}/pause`)).status, 409);
  await post(`/api/v1/jobs/${jobId}/cancel`);
  assert.equal(await jobState(jobId), "CANCELLED");
});

test("deletion needs confirmation and a finished production", async () => {
  const { jobId } = await harness.startJob();
  const remove = (body: unknown) => harness.request(`/api/v1/jobs/${jobId}`, { method: "DELETE", body });
  assert.equal((await remove({ confirm: "DELETE" })).status, 409);
  await post(`/api/v1/jobs/${jobId}/cancel`);
  assert.equal((await remove({})).status, 422);
  assert.equal((await remove({ confirm: "DELETE" })).status, 200);
  assert.equal((await harness.request(`/api/v1/jobs/${jobId}`)).status, 404);
});

test("the event stream replays after a cursor and names each event", async () => {
  const { jobId } = await harness.startJob();
  await post(`/api/v1/jobs/${jobId}/pause`);
  const cookie = (await harness.login()).headers.getSetCookie()[0]!.split(";")[0]!;
  const read = async (after: number) => {
    const controller = new AbortController();
    const response = await fetch(`${harness.base}/api/v1/jobs/${jobId}/events?after=${after}`, { headers: { cookie }, signal: controller.signal });
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("job.control_requested")) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  };
  const all = await read(0);
  assert.equal(all[0].type, "job.state");
  const replay = await read(all[0].sequence);
  assert.ok(replay.every((event) => event.sequence > all[0].sequence));
});

test("repeated failures are throttled", async () => {
  let last = 0;
  for (let attempt = 0; attempt < 9; attempt += 1) {
    last = (
      await harness.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.9" },
        body: { login: OWNER.login, password: "wrong" },
      })
    ).status;
  }
  assert.equal(last, 429);
  assert.equal((await harness.login()).status, 200, "another client is not locked out");
});
