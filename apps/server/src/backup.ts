import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { directories } from "./config.ts";
import { appendEvent, newId, nowIso, openDb, sha256 } from "./db.ts";
import { BlobStore } from "./media.ts";

/**
 * Portable workspace backup and verified restore (PRD R09, T12).
 *
 * A backup is a plain directory: a consistent SQLite snapshot (VACUUM INTO), a
 * copy of every content-addressed blob the snapshot refers to, and a manifest
 * that hashes both. It is self-contained, so the owner can copy it off the
 * Sprite with any tool. Restore verifies every byte before it writes anything
 * and only ever restores into an empty data directory, so it can never roll
 * back later work in a live instance.
 */

export const BACKUP_FORMAT = "nightcut-backup/1";
const SNAPSHOT = "nightcut.sqlite";
const MANIFEST = "manifest.json";
const SHA256_HEX = /^[a-f0-9]{64}$/;

export type BackupManifest = {
  format: typeof BACKUP_FORMAT;
  createdAt: string;
  snapshot: { file: string; sha256: string; bytes: number };
  blobs: { sha256: string; bytes: number }[];
  counts: { projects: number; jobs: number; deliveries: number };
};

export type RestoreReport = {
  restoredAt: string;
  manifestHash: string;
  blobsVerified: number;
  deliveriesVerified: number;
  sessionsRevoked: number;
};

export class BackupError extends Error {}

const hashFile = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

const blobPath = (root: string, hash: string): string => join(root, hash.slice(0, 2), hash);

const isEmptyOrMissing = async (dir: string): Promise<boolean> => !existsSync(dir) || (await readdir(dir)).length === 0;

const count = (db: DatabaseSync, table: string): number =>
  Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

/** Writes a self-contained backup of the workspace in `dataDir` into `targetDir`, which must be empty. */
export const createBackup = async (dataDir: string, targetDir: string): Promise<{ manifest: BackupManifest; manifestHash: string }> => {
  if (!(await isEmptyOrMissing(targetDir))) throw new BackupError(`${targetDir} is not empty. Choose a new directory for the backup.`);
  const dirs = directories(dataDir);
  if (!existsSync(dirs.dbFile)) throw new BackupError(`No Nightcut database at ${dirs.dbFile}.`);
  await mkdir(join(targetDir, "blobs"), { recursive: true });

  const snapshotPath = join(targetDir, SNAPSHOT);
  const live = new DatabaseSync(dirs.dbFile, { timeout: 5000 });
  try {
    live.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  } finally {
    live.close();
  }

  // The blob list comes from the snapshot, so it matches the copied state exactly.
  // Blobs are immutable and registered only after they are written, so every
  // referenced file already exists.
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  let referenced: { sha256: string; bytes: number }[];
  let counts: BackupManifest["counts"];
  try {
    referenced = snapshot.prepare("SELECT DISTINCT sha256, bytes FROM blobs ORDER BY sha256").all() as { sha256: string; bytes: number }[];
    counts = { projects: count(snapshot, "projects"), jobs: count(snapshot, "jobs"), deliveries: count(snapshot, "deliveries") };
  } finally {
    snapshot.close();
  }

  for (const blob of referenced) {
    const source = blobPath(dirs.blobs, blob.sha256);
    const target = blobPath(join(targetDir, "blobs"), blob.sha256);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    const digest = await hashFile(target);
    if (digest !== blob.sha256) throw new BackupError(`Blob ${blob.sha256} is corrupt on disk (hashes to ${digest}).`);
  }

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    createdAt: nowIso(),
    snapshot: { file: SNAPSHOT, sha256: await hashFile(snapshotPath), bytes: (await stat(snapshotPath)).size },
    blobs: referenced,
    counts,
  };
  const manifestText = JSON.stringify(manifest, null, 2);
  await writeFile(join(targetDir, MANIFEST), manifestText, "utf8");
  return { manifest, manifestHash: sha256(manifestText) };
};

/** Checks a backup end to end without writing anything. */
export const verifyBackup = async (backupDir: string): Promise<{ manifest: BackupManifest; manifestHash: string }> => {
  const manifestFile = join(backupDir, MANIFEST);
  if (!existsSync(manifestFile)) throw new BackupError(`No ${MANIFEST} in ${backupDir}.`);
  const manifestText = await readFile(manifestFile, "utf8");
  const manifest = JSON.parse(manifestText) as BackupManifest;
  if (manifest.format !== BACKUP_FORMAT) throw new BackupError(`Unsupported backup format ${String(manifest.format)}.`);
  // Names come from a file anyone could edit; only the shapes we write are accepted.
  if (manifest.snapshot?.file !== SNAPSHOT || !Array.isArray(manifest.blobs) || !manifest.blobs.every((blob) => SHA256_HEX.test(blob.sha256))) {
    throw new BackupError("The backup manifest is malformed.");
  }

  const snapshotPath = join(backupDir, manifest.snapshot.file);
  if ((await hashFile(snapshotPath)) !== manifest.snapshot.sha256) throw new BackupError("The database snapshot does not match the manifest.");
  for (const blob of manifest.blobs) {
    const file = blobPath(join(backupDir, "blobs"), blob.sha256);
    if (!existsSync(file)) throw new BackupError(`Blob ${blob.sha256} is missing from the backup.`);
    if ((await stat(file)).size !== blob.bytes || (await hashFile(file)) !== blob.sha256) {
      throw new BackupError(`Blob ${blob.sha256} is corrupt in the backup.`);
    }
  }
  return { manifest, manifestHash: sha256(manifestText) };
};

/**
 * Restores a verified backup into `dataDir`, which must not hold a database.
 * Sessions are revoked, so the restored instance needs a fresh sign-in.
 */
export const restoreBackup = async (backupDir: string, dataDir: string): Promise<RestoreReport> => {
  const { manifest, manifestHash } = await verifyBackup(backupDir);
  const dirs = directories(dataDir);
  // Both must start empty: the failure cleanup below removes them whole.
  if (!(await isEmptyOrMissing(dirs.db)) || !(await isEmptyOrMissing(dirs.blobs))) {
    throw new BackupError(`${dataDir} already holds Nightcut data. Restore only into an empty data directory, so later work is never overwritten.`);
  }

  await mkdir(dirs.db, { recursive: true });
  try {
    await copyFile(join(backupDir, manifest.snapshot.file), dirs.dbFile);
    for (const blob of manifest.blobs) {
      const target = blobPath(dirs.blobs, blob.sha256);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(blobPath(join(backupDir, "blobs"), blob.sha256), target);
    }

    const db = openDb(dataDir);
    try {
      const store = new BlobStore(dirs.blobs);
      const deliveries = db
        .prepare("SELECT id, final_blob_sha256, report_blob_sha256, srt_blob_sha256, vtt_blob_sha256 FROM deliveries")
        .all() as Record<string, string | null>[];
      for (const delivery of deliveries) {
        for (const hash of [delivery.final_blob_sha256, delivery.report_blob_sha256, delivery.srt_blob_sha256, delivery.vtt_blob_sha256]) {
          if (hash && !(await store.exists(hash))) throw new BackupError(`Delivery ${delivery.id} refers to a blob that was not restored.`);
        }
      }
      const revoked = Number(db.prepare("DELETE FROM sessions").run().changes);
      appendEvent(db, {
        jobId: null,
        type: "backup.restored",
        payload: { manifestHash, createdAt: manifest.createdAt, blobs: manifest.blobs.length, restoreId: newId("rst") },
        actor: "OWNER",
      });
      return {
        restoredAt: nowIso(),
        manifestHash,
        blobsVerified: manifest.blobs.length,
        deliveriesVerified: deliveries.length,
        sessionsRevoked: revoked,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    // A half-restored directory must not be mistaken for a working instance.
    await rm(dirs.db, { recursive: true, force: true });
    await rm(dirs.blobs, { recursive: true, force: true });
    throw error;
  }
};
