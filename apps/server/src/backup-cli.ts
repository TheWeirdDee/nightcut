import { join, resolve } from "node:path";
import { loadEnvFile } from "./config.ts";
import { BackupError, createBackup, restoreBackup, verifyBackup } from "./backup.ts";

const USAGE = `Usage:
  npm run backup -- <new-backup-dir>              snapshot this instance's data directory
  npm run backup:verify -- <backup-dir>           check every hash without writing anything
  npm run restore -- <backup-dir> <empty-data-dir>  restore into a fresh data directory`;

loadEnvFile();
const [command, first, second] = process.argv.slice(2);
const dataDir = resolve(process.env.NIGHTCUT_DATA_DIR ?? join(process.env.NIGHTCUT_APP_ROOT ?? process.cwd(), "data"));

const run = async (): Promise<unknown> => {
  if (command === "create" && first) {
    const { manifest, manifestHash } = await createBackup(dataDir, resolve(first));
    return { created: resolve(first), ...manifest.counts, blobs: manifest.blobs.length, manifestHash };
  }
  if (command === "verify" && first) {
    const { manifest, manifestHash } = await verifyBackup(resolve(first));
    return { verified: true, ...manifest.counts, blobs: manifest.blobs.length, manifestHash };
  }
  if (command === "restore" && first && second) return restoreBackup(resolve(first), resolve(second));
  process.stderr.write(`${USAGE}\n`);
  process.exit(64);
};

run()
  .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof BackupError ? error.message : error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });
