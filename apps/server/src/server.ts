import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { directories, ensureDirectories, loadConfig, loadEnvFile } from "./config.ts";
import { openDb } from "./db.ts";
import { BlobStore } from "./media.ts";
import { resolveConnectors, type ConnectorSet } from "./connectors.ts";
import { createApi, ensureOwner, workerHeartbeat } from "./api.ts";
import { NightcutError } from "./errors.ts";

/**
 * Single-origin web process: the API, the durable event stream and the built UI
 * are served from one port on loopback. The Sprite's public URL fronts this
 * process; there is no second web server to misconfigure.
 */

loadEnvFile();
const config = loadConfig();
ensureDirectories(config.dataDir);
const db = openDb(config.dataDir);
const blobs = new BlobStore(directories(config.dataDir).blobs);

if (process.env.NIGHTCUT_OWNER_LOGIN && process.env.NIGHTCUT_OWNER_PASSWORD) {
  const created = ensureOwner(db, process.env.NIGHTCUT_OWNER_LOGIN, process.env.NIGHTCUT_OWNER_PASSWORD);
  if (created) {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), message: "owner_created" })}\n`);
  }
}

let connectors: ConnectorSet = {
  discovery: { ok: false, connections: 0, error: "not discovered yet" },
  ollama: {
    client: null,
    status: { provider: "ollama", transport: "none", connectionId: null, baseUrl: null, detail: "Connector discovery has not run yet." },
  },
  assemblyai: {
    client: null,
    status: { provider: "assemblyai", transport: "none", connectionId: null, baseUrl: null, detail: "Connector discovery has not run yet." },
  },
};

const refreshConnectors = async (): Promise<ConnectorSet> => {
  connectors = await resolveConnectors(config);
  return connectors;
};

const PUBLIC_DIR = resolve(config.appRoot, "apps", "server", "public");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
  ".srt": "application/x-subrip; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
};

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

const api = createApi({
  db,
  config,
  blobs,
  getConnectors: () => connectors,
  refreshConnectors,
});

const serveStatic = async (pathname: string, res: import("node:http").ServerResponse): Promise<void> => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end("bad path");
    return;
  }
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  if (relative.includes("..")) {
    res.writeHead(400).end("bad path");
    return;
  }
  let file = join(PUBLIC_DIR, relative === "" ? "index.html" : relative);
  try {
    const info = await stat(file);
    if (info.isDirectory()) file = join(file, "index.html");
  } catch {
    if (extname(relative) !== "") {
      res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    file = join(PUBLIC_DIR, "index.html");
  }
  const body = await readFile(file);
  const type = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
  // Asset filenames are not content-hashed, so they must revalidate: a stale app.js
  // would keep showing old state after a deploy.
  const cache = file.endsWith("index.html") ? "no-store" : "no-cache";
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": type, "cache-control": cache, "content-length": String(body.length) });
  res.end(body);
};

const server = createServer((req, res) => {
  void (async () => {
    try {
      for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);
      const handled = await api(req, res);
      if (handled) return;
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (req.method !== "GET" && req.method !== "HEAD") {
        throw new NightcutError("NOT_FOUND", { status: 404 });
      }
      await serveStatic(url.pathname, res);
    } catch (error) {
      if (!res.headersSent) {
        const known = error instanceof NightcutError ? error : null;
        if (!known) {
          process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", component: "web", detail: error instanceof Error ? error.stack : String(error) })}\n`);
        }
        res.writeHead(known?.status ?? 500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: known?.code ?? "INTERNAL", message: known?.message ?? "Something went wrong. Try again." } }));
      } else {
        res.end();
      }
    }
  })();
});

await refreshConnectors().catch(() => connectors);
setInterval(() => void refreshConnectors().catch(() => undefined), 120_000);

server.listen(config.port, "127.0.0.1", () => {
  process.stdout.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      message: "listening",
      port: config.port,
      env: config.env,
      mode: config.mode,
      dataDir: config.dataDir,
      worker: workerHeartbeat(config),
      connectors: {
        discovery: connectors.discovery.ok,
        ollama: connectors.ollama.status.transport,
        assemblyai: connectors.assemblyai.status.transport,
      },
    })}\n`,
  );
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  // Event streams never end on their own and would hold the process open.
  server.closeAllConnections();
});
