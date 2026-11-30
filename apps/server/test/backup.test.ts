/**
 * Backup and restore against a real delivered production (real SQLite, real
 * FFmpeg; the renderer is the harness stand-in, providers are simulated).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { BackupError, createBackup, restoreBackup, verifyBackup } from "../src/backup.ts";
import { directories } from "../src/config.ts";
import { connectorsWith, createHarness, hasFfmpeg, type Harness } from "./support.ts";

describe("backup and restore", { skip: hasFfmpeg ? false : "ffmpeg and ffprobe are not available", concurrency: false }, () => {
  let harness: Harness;
  let scratch: string;
  let deliveryId: string;

  before(async () => {
    process.env.FAKE_RENDER_DELAY_MS = "0";
    harness = await createHarness({ providerMode: "simulated" });
    await harness.login();
    const connectors = connectorsWith();
    const { jobId } = await harness.startJob();
    await harness.work(jobId, connectors);
    const finding = (await harness.request(`/api/v1/jobs/${jobId}/findings`)).data.findings.find((entry: { status: string }) => entry.status === "OPEN");
    await harness.request(`/api/v1/jobs/${jobId}/review`, {
      method: "POST",
      body: { findingId: finding.id, decision: "APPROVE_TAKE", assetId: "take_a_repair", reason: "approved" },
    });
    const job = await harness.work(jobId, connectors);
    assert.equal(job.state, "DELIVERED", JSON.stringify(job.failure));
    deliveryId = (await harness.request("/api/v1/deliveries")).data.deliveries[0].id;
    scratch = mkdtempSync(join(tmpdir(), "nightcut-backup-"));
  });
  after(async () => {
    await harness?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  test("a restored instance serves the same delivery byte for byte", async () => {
    const backupDir = join(scratch, "good");
    const { manifest } = await createBackup(harness.config.dataDir, backupDir);
    assert.equal(manifest.counts.deliveries, 1);
    assert.ok(manifest.blobs.length > 0);

    const restoredDir = join(scratch, "restored");
    const report = await restoreBackup(backupDir, restoredDir);
    assert.equal(report.deliveriesVerified, 1);
    assert.equal(report.blobsVerified, manifest.blobs.length);
    assert.ok(report.sessionsRevoked >= 1, "the owner's live session does not carry over");

    const restored = new DatabaseSync(directories(restoredDir).dbFile, { readOnly: true });
    const row = restored.prepare("SELECT final_blob_sha256 FROM deliveries WHERE id = ?").get(deliveryId) as { final_blob_sha256: string };
    const restoredEvents = restored.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'backup.restored'").get() as { n: number };
    restored.close();
    const original = readFileSync(harness.blobs.pathFor(row.final_blob_sha256));
    const copy = readFileSync(join(directories(restoredDir).blobs, row.final_blob_sha256.slice(0, 2), row.final_blob_sha256));
    assert.deepEqual(copy, original);
    assert.equal(restoredEvents.n, 1);
  });

  test("restore refuses a data directory that already has a database", async () => {
    const backupDir = join(scratch, "refuse");
    await createBackup(harness.config.dataDir, backupDir);
    await assert.rejects(restoreBackup(backupDir, harness.config.dataDir), BackupError);
  });

  test("restore refuses a data directory that has blobs but no database, and leaves them alone", async () => {
    const backupDir = join(scratch, "blobs-only-source");
    await createBackup(harness.config.dataDir, backupDir);
    const target = join(scratch, "blobs-only");
    const keeper = join(directories(target).blobs, "ab", "keep-me");
    mkdirSync(join(directories(target).blobs, "ab"), { recursive: true });
    writeFileSync(keeper, "existing");
    await assert.rejects(restoreBackup(backupDir, target), BackupError);
    assert.equal(readFileSync(keeper, "utf8"), "existing");
  });

  test("backup refuses to write into a directory that is not empty", async () => {
    const target = join(scratch, "occupied");
    await createBackup(harness.config.dataDir, target);
    await assert.rejects(createBackup(harness.config.dataDir, target), BackupError);
  });

  test("a corrupted blob fails verification and leaves no half-restored instance", async () => {
    const backupDir = join(scratch, "corrupt");
    const { manifest } = await createBackup(harness.config.dataDir, backupDir);
    const victim = manifest.blobs[0]!.sha256;
    writeFileSync(join(backupDir, "blobs", victim.slice(0, 2), victim), "tampered");
    await assert.rejects(verifyBackup(backupDir), /corrupt/);

    const target = join(scratch, "never");
    await assert.rejects(restoreBackup(backupDir, target), BackupError);
    assert.equal(existsSync(directories(target).dbFile), false);
  });

  test("a manifest that points outside the backup is rejected", async () => {
    const backupDir = join(scratch, "traversal");
    await createBackup(harness.config.dataDir, backupDir);
    const manifestFile = join(backupDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    manifest.blobs.push({ sha256: "../../etc/passwd", bytes: 1 });
    writeFileSync(manifestFile, JSON.stringify(manifest));
    await assert.rejects(verifyBackup(backupDir), /malformed/);
  });
});
