/**
 * The production state machine against a real database and real FFmpeg. The
 * renderer and both providers are test doubles (see support.ts).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { appendEvent } from "../src/db.ts";
import { runJob } from "../src/pipeline.ts";
import { connectorsWith, createHarness, hasFfmpeg, LINES, modelDouble, readZip, speechDouble, type Harness } from "./support.ts";
import { GatewayError } from "../../../packages/gateway/src/http.ts";

const opening = { text: LINES.opening };
const wrong = { text: LINES.repairWrong };
const right = { text: LINES.repairRight };
const delivery = { text: LINES.delivery };
const finalMix = [opening, right, delivery];
/** One word differs, nothing critical is missing and the provider doubts it. */
const unsure = { text: LINES.repairRight.replace("spoken", "broken"), confidence: 0.6 };

describe("pipeline", { skip: hasFfmpeg ? false : "ffmpeg and ffprobe are not available", concurrency: false }, () => {
  let harness: Harness;
  // Each test uses its own harness so chunk reuse never leaks between cases.
  const fresh = async (overrides = {}) => {
    await harness?.close();
    harness = await createHarness(overrides);
    await harness.login();
    return harness;
  };
  before(() => {
    process.env.FAKE_RENDER_DELAY_MS = "0";
  });
  after(async () => {
    await harness?.close();
  });

  const findings = async (jobId: string) => (await harness.request(`/api/v1/jobs/${jobId}/findings`)).data.findings as any[];
  const review = (jobId: string, body: Record<string, unknown>) =>
    harness.request(`/api/v1/jobs/${jobId}/review`, { method: "POST", body });

  test("owner approval repairs one scene and every delivery file downloads intact", async () => {
    await fresh();
    const speech = speechDouble([opening, wrong, delivery, right, finalMix]);
    const connectors = connectorsWith({ speech: speech.client });
    harness.useConnectors(connectors);
    const { jobId } = await harness.startJob();

    let job = await harness.work(jobId, connectors);
    assert.equal(job.state, "NEEDS_INPUT", JSON.stringify(job.failure));
    assert.equal(job.failure.code, "MODEL_UNAVAILABLE");
    const open = (await findings(jobId)).filter((finding) => finding.status === "OPEN");
    assert.deepEqual(open.map((finding) => finding.code), ["NARRATION_MISMATCH"]);

    const clear = await review(jobId, { findingId: open[0].id, decision: "CONFIRM_ASR", reason: "heard it" });
    assert.equal(clear.status, 409, "a clear mismatch cannot be confirmed away");
    const approved = await review(jobId, { findingId: open[0].id, decision: "APPROVE_TAKE", assetId: "take_a_repair", reason: "correct take", generation: job.generation });
    assert.equal(approved.status, 202);

    job = await harness.work(jobId, connectors);
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
    assert.equal(job.generation, 2);
    assert.equal(speech.calls(), 5, "unaffected scenes are not transcribed again");
    assert.equal(speech.deleted.length, 5, "every provider transcript is deleted");
    const attempts = harness.db
      .prepare("SELECT c.scene_id, COUNT(*) AS n FROM attempts a JOIN chunks c ON c.id = a.chunk_id WHERE a.job_id = ? GROUP BY c.scene_id")
      .all(jobId) as { scene_id: string; n: number }[];
    assert.deepEqual(Object.fromEntries(attempts.map((row) => [row.scene_id.split(":")[1], row.n])), { delivery: 1, opening: 1, repair: 2 });
    assert.equal((await findings(jobId)).filter((finding) => finding.status === "OPEN").length, 0);

    const list = (await harness.request("/api/v1/deliveries")).data.deliveries;
    const detail = (await harness.request(`/api/v1/deliveries/${list[0].id}`)).data;
    assert.equal(detail.report.delivered, true);
    assert.equal(detail.report.output.frames, 450);
    assert.deepEqual(
      detail.files.map((file: any) => file.kind),
      ["mp4", "srt", "vtt", "report.json", "report.html", "checksums.sha256"],
    );
    for (const file of detail.files) {
      const download = await harness.request(file.url);
      assert.equal(download.status, 200, file.kind);
      if (file.kind !== "report.html") {
        assert.equal(createHash("sha256").update(download.bytes).digest("hex"), file.sha256, file.kind);
      }
    }
    const mp4 = detail.files[0];
    const whole = (await harness.request(mp4.url)).bytes;
    const tail = await harness.request(mp4.url, { headers: { range: "bytes=-100" } });
    assert.equal(tail.status, 206);
    assert.deepEqual(tail.bytes, whole.subarray(whole.length - 100));
    assert.match(tail.headers.get("content-disposition")!, /\.mp4"$/);
    assert.equal((await harness.request(mp4.url, { headers: { range: `bytes=${whole.length}-` } })).status, 416);

    const bundle = await harness.request(`/api/v1/deliveries/${detail.id}/bundle.zip`);
    assert.equal(bundle.status, 200);
    assert.equal(bundle.headers.get("content-type"), "application/zip");
    assert.equal(Number(bundle.headers.get("content-length")), bundle.bytes.length);
    const members = readZip(bundle.bytes);
    assert.deepEqual([...members.keys()].slice(1), ["captions.srt", "captions.vtt", "report.json", "report.html", "checksums.sha256"]);
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    assert.equal(digest([...members.values()][0]!), mp4.sha256, "the bundled export is the verified export");
    for (const kind of ["srt", "vtt", "report.json", "checksums.sha256"]) {
      const name = kind === "srt" || kind === "vtt" ? `captions.${kind}` : kind;
      assert.equal(digest(members.get(name)!), detail.files.find((file: any) => file.kind === kind).sha256, name);
    }
    assert.equal((await harness.request("/api/v1/deliveries/dlv_missing/bundle.zip")).status, 404);

    assert.equal((await review(jobId, { findingId: open[0].id, decision: "APPROVE_TAKE", assetId: "take_b_repair", reason: "x" })).status, 409);

    // Running a delivered job again is a no-op.
    await harness.work(jobId, connectors);
    assert.equal((await harness.request("/api/v1/deliveries")).data.deliveries.length, 1);

    const removed = await harness.request(`/api/v1/jobs/${jobId}`, { method: "DELETE", body: { confirm: "DELETE" } });
    assert.equal(removed.status, 200, JSON.stringify(removed.error));
    assert.equal((await harness.request("/api/v1/deliveries")).data.deliveries.length, 0);
    assert.equal((await harness.request(mp4.url)).status, 404);
    assert.equal(harness.db.prepare("SELECT COUNT(*) AS n FROM blobs").get()!.n, 0);
  });

  test("a validated model decision repairs the scene without the owner", async () => {
    await fresh();
    const speech = speechDouble([opening, wrong, delivery, right, finalMix]);
    const model = modelDouble();
    const { jobId } = await harness.startJob();
    const job = await harness.work(jobId, connectorsWith({ speech: speech.client, model: model.client }));
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
    assert.equal(model.calls(), 1);
  });

  test("a brief that forbids take swaps never asks the model", async () => {
    await fresh();
    const model = modelDouble();
    const { jobId } = await harness.startJob({ allowApprovedTakeSwap: false });
    const job = await harness.work(jobId, connectorsWith({ speech: speechDouble([opening, wrong, delivery]).client, model: model.client }));
    assert.equal(job.failure.code, "APPROVAL_REQUIRED");
    assert.equal(model.calls(), 0);
  });

  test("a take that already failed is not selected again", async () => {
    await fresh();
    const model = modelDouble();
    const { jobId } = await harness.startJob();
    const job = await harness.work(
      jobId,
      connectorsWith({ speech: speechDouble([opening, wrong, delivery, wrong]).client, model: model.client }),
    );
    assert.equal(job.state, "NEEDS_INPUT");
    assert.equal(job.failure.code, "NO_APPROVED_TAKE");
    assert.equal(model.calls(), 1);
  });

  test("a provider outage is not treated as a wrong take", async () => {
    await fresh();
    const outage = new GatewayError({ message: "unavailable", provider: "assemblyai", path: "/v2/transcript", status: 503 });
    const model = modelDouble();
    const { jobId } = await harness.startJob();
    let job = await harness.work(jobId, connectorsWith({ speech: speechDouble([outage]).client, model: model.client }));
    assert.equal(job.state, "NEEDS_INPUT");
    assert.equal(job.failure.code, "CONNECTOR_UNAVAILABLE");
    assert.equal(model.calls(), 0);
    assert.equal(job.generation, 1);

    await harness.request(`/api/v1/jobs/${jobId}/resume`, { method: "POST", body: {} });
    job = await harness.work(jobId, connectorsWith({ speech: speechDouble([opening, right, delivery, finalMix]).client }));
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
  });

  test("owner-confirmed uncertainty delivers and is reported as human confirmed", async () => {
    await fresh();
    const speech = speechDouble([opening, unsure, delivery, [opening, unsure, delivery]]);
    const connectors = connectorsWith({ speech: speech.client });
    const { jobId } = await harness.startJob();
    let job = await harness.work(jobId, connectors);
    assert.equal(job.failure.code, "TRANSCRIPT_UNCERTAIN", JSON.stringify(job.failure));
    const finding = (await findings(jobId)).find((entry) => entry.status === "OPEN");
    assert.equal(finding.code, "NARRATION_UNCERTAIN");
    assert.equal((await review(jobId, { findingId: finding.id, decision: "CONFIRM_ASR", reason: "I listened" })).status, 202);

    job = await harness.work(jobId, connectors);
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
    const list = (await harness.request("/api/v1/deliveries")).data.deliveries;
    const report = (await harness.request(`/api/v1/deliveries/${list[0].id}`)).data.report;
    assert.equal(report.scenes.find((scene: any) => scene.sceneId === "repair").status, "HUMAN_CONFIRMED");
  });

  test("a final mismatch blocks delivery, keeps a report and can be rejected", async () => {
    await fresh();
    const speech = speechDouble([opening, right, delivery, [opening, wrong, delivery]]);
    const { jobId } = await harness.startJob();
    const job = await harness.work(jobId, connectorsWith({ speech: speech.client }));
    assert.equal(job.state, "NEEDS_INPUT");
    assert.equal((await harness.request("/api/v1/deliveries")).data.deliveries.length, 0);
    const report = await harness.request(`/api/v1/jobs/${jobId}/report`);
    assert.equal(report.status, 200);
    assert.equal(JSON.parse(report.bytes.toString()).delivered, false);
    const finding = (await findings(jobId)).find((entry) => entry.status === "OPEN");
    assert.equal(finding.code, "FINAL_NARRATION_MISMATCH");
    const rejected = await review(jobId, { findingId: finding.id, decision: "REJECT" });
    assert.equal(rejected.data.state, "CANCELLED");
  });

  test("cancel kills the render in flight", async () => {
    await fresh();
    process.env.FAKE_RENDER_DELAY_MS = "30000";
    try {
      const { jobId } = await harness.startJob();
      const started = Date.now();
      const running = harness.work(jobId, connectorsWith());
      while (!harness.db.prepare("SELECT 1 FROM attempts WHERE job_id = ? AND state = 'RUNNING'").get(jobId)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await harness.request(`/api/v1/jobs/${jobId}/cancel`, { method: "POST", body: {} });
      const job = await running;
      assert.equal(job.state, "CANCELLED");
      assert.ok(Date.now() - started < 15_000, "the renderer was not waited for");
      assert.equal(harness.db.prepare("SELECT state FROM attempts WHERE job_id = ?").get(jobId)!.state, "CANCELLED");
    } finally {
      process.env.FAKE_RENDER_DELAY_MS = "0";
    }
  });

  test("a worker that lost its lease cannot commit a finished render", async () => {
    await fresh();
    process.env.FAKE_RENDER_DELAY_MS = "1500";
    try {
      const { jobId } = await harness.startJob();
      const stale = harness.claim(jobId, "wrk_stale");
      const running = runJob(
        { db: harness.db, config: harness.config, connectors: connectorsWith(), blobs: harness.blobs, log: () => {} },
        stale,
      );
      while (!harness.db.prepare("SELECT 1 FROM attempts WHERE job_id = ? AND state = 'RUNNING'").get(jobId)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      harness.claim(jobId, "wrk_new");
      appendEvent(harness.db, { jobId, type: "test.reclaimed", payload: {} });
      await running;
      assert.equal(harness.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE job_id = ? AND state = 'COMMITTED'").get(jobId)!.n, 0);
      assert.equal(harness.db.prepare("SELECT worker_id FROM jobs WHERE id = ?").get(jobId)!.worker_id, "wrk_new");
    } finally {
      process.env.FAKE_RENDER_DELAY_MS = "0";
    }
  });

  test("simulated mode calls no provider and never reports a narration pass", async () => {
    await fresh({ providerMode: "simulated" });
    const speech = speechDouble([]);
    const model = modelDouble();
    const connectors = connectorsWith({ speech: speech.client, model: model.client });
    const { jobId, brief } = await harness.startJob();
    assert.equal(brief.snapshot.providerMode, "simulated");
    assert.equal(brief.snapshot.consent.providerSharing, false);

    let job = await harness.work(jobId, connectors);
    assert.equal(job.state, "NEEDS_INPUT", JSON.stringify(job.failure));
    assert.equal(job.providerMode, "simulated");
    assert.equal(job.failure.code, "OWNER_REVIEW_REQUIRED");
    const finding = (await findings(jobId)).find((entry) => entry.status === "OPEN");
    await review(jobId, { findingId: finding.id, decision: "APPROVE_TAKE", assetId: "take_a_repair", reason: "approved" });
    job = await harness.work(jobId, connectors);
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
    assert.equal(speech.calls(), 0);
    assert.equal(model.calls(), 0);
    assert.equal(job.usage.transcribed_seconds, undefined);

    const list = (await harness.request("/api/v1/deliveries")).data.deliveries;
    assert.equal(list[0].manifest.providerMode, "simulated");
    const detail = (await harness.request(`/api/v1/deliveries/${list[0].id}`)).data;
    assert.equal(detail.report.providerMode, "simulated");
    assert.match(detail.report.limitations[0], /^SIMULATED PROVIDER/);
    assert.deepEqual(detail.report.scenes.map((scene: any) => scene.status), ["SIMULATED", "SIMULATED", "SIMULATED"]);
    assert.ok(detail.report.checks.filter((check: any) => check.type.startsWith("NARRATION_")).every((check: any) => check.status === "SIMULATED"));
    assert.equal(detail.report.toolchain.model, "not called");
    const vtt = await harness.request(detail.files.find((file: any) => file.kind === "vtt").url);
    assert.match(vtt.bytes.toString(), /^WEBVTT\n\nNOTE\nSIMULATED PROVIDER/);
    assert.match(vtt.headers.get("content-disposition")!, /captions\.simulated\.vtt/);
    const html = await harness.request(`/api/v1/deliveries/${list[0].id}/report.html`);
    assert.match(html.bytes.toString(), /class="banner">SIMULATED PROVIDER/);
    const rows = harness.db.prepare("SELECT DISTINCT provider FROM provider_calls").all() as { provider: string }[];
    assert.deepEqual(rows.map((row) => row.provider), ["simulated"]);
  });

  test("a payment refusal is not repeated against the model", async () => {
    await fresh();
    const model = modelDouble();
    let calls = 0;
    model.client.chat = async () => {
      calls += 1;
      throw new GatewayError({ message: "payment", provider: "ollama", path: "/api/chat", status: 402 });
    };
    const connectors = connectorsWith({ speech: speechDouble([opening, wrong, delivery, wrong]).client, model: model.client });
    const { jobId } = await harness.startJob();
    let job = await harness.work(jobId, connectors);
    assert.equal(job.failure.code, "MODEL_UNAVAILABLE");
    await harness.request(`/api/v1/jobs/${jobId}/resume`, { method: "POST", body: {} });
    job = await harness.work(jobId, connectors);
    assert.equal(job.failure.code, "MODEL_UNAVAILABLE");
    assert.equal(calls, 1);
    const status = (await harness.request("/api/v1/status")).data;
    assert.equal(status.connectors[0].inference.state, "UNAVAILABLE");
  });

  test("the disk limit stops work and asks the owner", async () => {
    await fresh();
    harness.config.limits = { ...harness.config.limits, maxDiskBytes: 1 };
    const { jobId } = await harness.startJob();
    const job = await harness.work(jobId, connectorsWith());
    assert.equal(job.state, "NEEDS_INPUT");
    assert.equal(job.failure.code, "DISK_LOW");
    assert.equal(harness.db.prepare("SELECT COUNT(*) AS n FROM attempts").get()!.n, 0);
  });
});
