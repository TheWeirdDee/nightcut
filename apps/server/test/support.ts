/**
 * Shared harness for the API and pipeline tests: a real HTTP server, a real
 * SQLite database and real FFmpeg in a temporary directory.
 *
 * Two things are test doubles, and no test here is evidence about them: the
 * speech and model providers are scripted in process, and the renderer is a
 * small FFmpeg script instead of Remotion and Chromium.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { createApi, ensureOwner } from "../src/api.ts";
import { directories, ensureDirectories, loadConfig, type NightcutConfig } from "../src/config.ts";
import type { ConnectorSet } from "../src/connectors.ts";
import { openDb, type Db } from "../src/db.ts";
import { BlobStore } from "../src/media.ts";
import { runJob, type Lease } from "../src/pipeline.ts";
import type { AssemblyAiClient } from "../../../packages/gateway/src/assemblyai.ts";
import type { OllamaClient } from "../../../packages/gateway/src/ollama.ts";

/** Reads a stored ZIP through its central directory and checks every CRC. */
export const readZip = (archive: Buffer): Map<string, Buffer> => {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("No end of central directory record.");
  const count = archive.readUInt16LE(end + 10);
  let cursor = archive.readUInt32LE(end + 16);
  const members = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error(`Bad central record ${index}.`);
    const method = archive.readUInt16LE(cursor + 10);
    const crc = archive.readUInt32LE(cursor + 16);
    const size = archive.readUInt32LE(cursor + 20);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const local = archive.readUInt32LE(cursor + 42);
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    if (method !== 0) throw new Error(`${name} is not stored.`);
    if (archive.readUInt32LE(local) !== 0x04034b50) throw new Error(`Bad local header for ${name}.`);
    const dataStart = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(dataStart, dataStart + size);
    if (crc32(data) !== crc) throw new Error(`CRC mismatch for ${name}.`);
    members.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return members;
};

export const OWNER = { login: "owner@example.test", password: "correct-horse-battery" };

const ffmpegBinary = process.env.NIGHTCUT_FFMPEG ?? "ffmpeg";
export const hasFfmpeg =
  spawnSync(ffmpegBinary, ["-version"]).status === 0 &&
  spawnSync(process.env.NIGHTCUT_FFPROBE ?? "ffprobe", ["-version"]).status === 0;

/** The lines each sample take speaks. `take_b_repair` is deliberately wrong. */
export const LINES = {
  opening: "Nightcut keeps every finished scene when a render is interrupted.",
  repairWrong: "Our weekend sale ends on Friday so order your tickets today.",
  repairRight: "Nightcut checks every spoken line against your approved script.",
  delivery: "Then the checked export, captions and verification report arrive.",
};

const FAKE_RENDERER = `
import { spawnSync } from "node:child_process";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const frames = request.endFrame - request.startFrame;
const emit = (event, payload = {}) => process.stdout.write(JSON.stringify({ event, ...payload }) + "\\n");
emit("started", { totalFrames: frames });
const delay = Number(process.env.FAKE_RENDER_DELAY_MS ?? 0);
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
const run = spawnSync(process.env.NIGHTCUT_FFMPEG ?? "ffmpeg", [
  "-v", "error", "-y",
  "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-frames:v", String(frames), "-t", String(frames / 30),
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
  request.outputPath,
], { encoding: "utf8" });
if (run.status !== 0) {
  emit("failed", { classification: "RENDER_FAILED", details: run.stderr });
  process.exit(1);
}
emit("progress", { renderedFrames: frames, totalFrames: frames });
emit("completed", { outputPath: request.outputPath });
`;

export type Heard = { text: string; confidence?: number };

const toWords = (lines: Heard[], windowMs: number) =>
  lines.flatMap((line, index) => {
    const tokens = line.text.split(" ").filter((token) => token !== "");
    const step = (windowMs - 600) / Math.max(1, tokens.length);
    return tokens.map((token, position) => ({
      text: token,
      start: Math.round(index * windowMs + 300 + position * step),
      end: Math.round(index * windowMs + 300 + (position + 1) * step - 20),
      confidence: line.confidence ?? 0.98,
    }));
  });

/**
 * Replies in call order. A string is one scene's line, an array is the final
 * mix (one line per five-second scene) and an Error fails that call.
 */
export const speechDouble = (replies: (Heard | Heard[] | Error)[]) => {
  const deleted: string[] = [];
  let calls = 0;
  const client = {
    uploadAudio: async () => ({ uploadUrl: "memory://audio", raw: {} }),
    createTranscript: async () => ({ id: `trn_${calls}`, status: "queued", text: null, audioDurationSeconds: null, error: null, raw: {} }),
    waitForTranscript: async (id: string) => {
      const reply = replies[calls];
      calls += 1;
      if (reply === undefined) throw new Error(`unscripted transcription call ${calls}`);
      if (reply instanceof Error) throw reply;
      const words = toWords(Array.isArray(reply) ? reply : [reply], 5_000);
      return {
        id,
        status: "completed",
        text: words.map((word) => word.text).join(" "),
        audioDurationSeconds: 5,
        error: null,
        raw: { words },
      };
    },
    getTranscript: async () => {
      throw new Error("not scripted");
    },
    deleteTranscript: async (id: string) => {
      deleted.push(id);
    },
  } as unknown as AssemblyAiClient;
  return { client, deleted, calls: () => calls };
};

/** Answers every repair request by choosing the other approved take. */
export const modelDouble = () => {
  let calls = 0;
  const client = {
    listModels: async () => [],
    chat: async (input: { messages: { content: string }[] }) => {
      calls += 1;
      const evidence = JSON.parse(/<untrusted_evidence>\n([\s\S]*?)\n<\/untrusted_evidence>/.exec(input.messages[1]!.content)![1]!) as {
        jobId: string;
        generation: number;
        failureId: string;
        sceneId: string;
        bindingKey: string;
        activeAssetId: string;
        approvedAssetIds: string[];
      };
      const content = JSON.stringify({
        schemaVersion: 1,
        action: "USE_APPROVED_TAKE",
        jobId: evidence.jobId,
        generation: evidence.generation,
        failureId: evidence.failureId,
        targetId: evidence.sceneId,
        args: { bindingKey: evidence.bindingKey, assetId: evidence.approvedAssetIds.find((id) => id !== evidence.activeAssetId) },
        evidenceIds: [evidence.failureId],
        summary: "Use the other approved take.",
      });
      return { model: "double", content, done: true, doneReason: null, totalDurationMs: 1, evalCount: 1, raw: {} };
    },
  } as unknown as OllamaClient;
  return { client, calls: () => calls };
};

export const connectorsWith = (clients: { speech?: AssemblyAiClient | null; model?: OllamaClient | null } = {}): ConnectorSet => {
  const status = (provider: "ollama" | "assemblyai", present: boolean) => ({
    provider,
    transport: present ? ("gateway" as const) : ("none" as const),
    connectionId: null,
    baseUrl: null,
    detail: present ? "test double" : "not configured in this test",
  });
  return {
    discovery: { ok: true, connections: 0, error: null },
    ollama: { client: clients.model ?? null, status: status("ollama", Boolean(clients.model)) },
    assemblyai: { client: clients.speech ?? null, status: status("assemblyai", Boolean(clients.speech)) },
  };
};

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export const createHarness = async (overrides: Partial<NightcutConfig> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "nightcut-test-"));
  const rendererDir = join(root, "renderer");
  for (const part of ["scripts", "src", "public"]) mkdirSync(join(rendererDir, part), { recursive: true });
  writeFileSync(join(rendererDir, "scripts", "render-range.mjs"), FAKE_RENDERER);

  process.env.NIGHTCUT_DATA_DIR = join(root, "data");
  delete process.env.NIGHTCUT_PROVIDER_MODE;
  const config: NightcutConfig = { ...loadConfig(), rendererDir, ...overrides };
  ensureDirectories(config.dataDir);
  const db: Db = openDb(config.dataDir);
  const blobs = new BlobStore(directories(config.dataDir).blobs);
  ensureOwner(db, OWNER.login, OWNER.password);

  let connectors = connectorsWith();
  const api = createApi({
    db,
    config,
    blobs,
    getConnectors: () => connectors,
    refreshConnectors: async () => connectors,
  });
  const server = createServer((req, res) => void api(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${config.port}`;

  let cookie = "";
  let csrf = "";
  const request = async (path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const method = options.method ?? "GET";
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        cookie,
        ...(method === "GET" ? {} : { "x-csrf-token": csrf }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }),
    });
    for (const entry of response.headers.getSetCookie()) cookie = entry.split(";")[0]!;
    const bytes = Buffer.from(await response.arrayBuffer());
    const isJson = response.headers.get("content-type")?.includes("application/json") ?? false;
    const parsed = isJson && bytes.length > 0 ? (JSON.parse(bytes.toString("utf8")) as { data?: any; error?: any }) : null;
    return { status: response.status, headers: response.headers, bytes, data: parsed?.data, error: parsed?.error };
  };

  const login = async () => {
    const result = await request("/api/v1/auth/login", { method: "POST", body: OWNER });
    csrf = result.data.csrfToken;
    return result;
  };

  const startJob = async (briefOptions: Record<string, unknown> = {}) => {
    const project = await request("/api/v1/projects/sample", { method: "POST" });
    const brief = await request(`/api/v1/projects/${project.data.projectId}/briefs`, {
      method: "POST",
      body: { versionId: project.data.versionId, consent: true, allowApprovedTakeSwap: true, ...briefOptions },
    });
    const job = await request("/api/v1/jobs", {
      method: "POST",
      body: { briefId: brief.data.briefId, briefHash: brief.data.hash, consentConfirmed: true },
    });
    return { projectId: project.data.projectId as string, brief: brief.data, jobId: job.data.jobId as string };
  };

  /** What the worker's claim does, for one named job. */
  const claim = (jobId: string, workerId = "wrk_test"): Lease => {
    const epoch = (db.prepare("SELECT lease_epoch FROM jobs WHERE id = ?").get(jobId) as { lease_epoch: number }).lease_epoch + 1;
    db.prepare("UPDATE jobs SET worker_id = ?, lease_epoch = ?, lease_until = ? WHERE id = ?").run(
      workerId,
      epoch,
      new Date(Date.now() + 60_000).toISOString(),
      jobId,
    );
    return { jobId, workerId, leaseEpoch: epoch };
  };

  const work = async (jobId: string, set: ConnectorSet) => {
    const lease = claim(jobId);
    await runJob({ db, config, connectors: set, blobs, log: () => {} }, lease);
    db.prepare("UPDATE jobs SET worker_id = NULL, lease_until = NULL WHERE id = ? AND lease_epoch = ?").run(jobId, lease.leaseEpoch);
    return (await request(`/api/v1/jobs/${jobId}`)).data;
  };

  return {
    root,
    config,
    db,
    blobs,
    base,
    request,
    login,
    startJob,
    claim,
    work,
    useConnectors: (set: ConnectorSet) => {
      connectors = set;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
};
