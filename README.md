# Nightcut

Nightcut is a personal video production agent that runs on a Fly.io Sprite. It renders a
project with Remotion, transcribes the narration with AssemblyAI, compares what was actually
spoken against the approved script, repairs the scenes that differ, assembles one export with
FFmpeg, verifies that export, and delivers the MP4 with captions and a verification report.

Everything here is driven by one owner. There is no multi-tenant mode, no billing and no
background SaaS: a single Node 24 process serves the API and the production UI, and a second
process runs the durable job worker.

## What is actually implemented

- Durable productions with a fenced lease (`lease_epoch`), attempts, generations and an
  append-only event log; a worker that dies mid-render is reclaimed and only the unfinished
  chunks are rendered again.
- Content-addressed scene chunks (`sha256` over inputs, renderer version and approved
  narration) so a re-run reuses every finished scene.
- Real Remotion rendering through the reviewed adapter (`renderer/scripts/render-range.mjs`).
- Real AssemblyAI transcription over either the Sprites connector gateway or a direct
  transport with the owner key.
- Deterministic narration comparison: normalisation, compound-word merging (`Night Cut` →
  `Nightcut`) and token-level Levenshtein WER.
- Ollama-backed repair decisions with strict JSON validation and an allowlist; model failure
  (HTTP 402 today) is surfaced as `MODEL_UNAVAILABLE`, never disguised as a decision.
- One FFmpeg assembly (concat filter, single H.264 encode, single AAC encode) that produces
  exactly the declared frame count, plus MP4/SRT/VTT/JSON artefacts.
- Owner authentication (scrypt), CSRF on mutations, SSE progress replay and range-served
  artefacts.
- Production UI: landing, sign in, overview, projects, productions, review, deliveries,
  settings, docs, status, privacy and demo.

## Requirements

- Node.js 24 (the Sprite ships it at `/.sprite/bin/node`).
- `ffmpeg` and `ffprobe` on `PATH`.
- A Sprite with a public URL and the `assemblyai` connector or a direct AssemblyAI key.

## Configuration

Copy `.env.example` to `.env` and fill it in. `.env` is gitignored and must stay that way.

| Variable | Purpose |
| --- | --- |
| `NIGHTCUT_OWNER_LOGIN` / `NIGHTCUT_OWNER_PASSWORD` | The single owner credential. Both are required. |
| `ASSEMBLYAI_API_KEY` | Direct AssemblyAI transport, used when no connector is authorised. |
| `NIGHTCUT_PUBLIC_ORIGIN` | Origin used for CSRF and absolute links. |
| `PORT` | Loopback port the app listens on (the Sprite proxies `/` to it). |
| `NIGHTCUT_WORKER_ENABLED` | Set to `0` to serve the API without claiming jobs. |

## Commands

```bash
npm install                 # dependencies
npm run typecheck           # tsc --noEmit
npm test                    # node --test apps/server/test
npm start                   # API + UI on 127.0.0.1:8080
npm run worker              # durable job worker
make smoke                  # real end-to-end production against a running server
```

`make` targets wrap the same commands; `make help` lists them.

## Deploying to a Sprite

```bash
sprite exec -o <org> -s <sprite> -- bash -lc 'mkdir -p /home/sprite/nightcut'
tar -czf /tmp/app.tgz apps packages renderer scripts examples package.json tsconfig.json .env
cat /tmp/app.tgz | sprite exec -o <org> -s <sprite> --stdin -- \
  bash -c 'cd /home/sprite/nightcut && tar -xzf - && chmod 600 .env'
sprite exec -o <org> -s <sprite> -- bash -lc 'cd /home/sprite/nightcut && npm ci --omit=dev'
sprite-env services create nightcut-web  --cmd /.sprite/bin/node --args apps/server/src/server.ts --dir /home/sprite/nightcut --http-port 8080
sprite-env services create nightcut-worker --cmd /.sprite/bin/node --args apps/server/src/worker.ts --dir /home/sprite/nightcut
sprite-env services start nightcut-web
sprite-env services start nightcut-worker
```

`/api/v1/health/ready` reports `worker: true` once a worker heartbeat is fresh.

## Honest limitations

- The Ollama account behind the Sprite connector has no credits, so every `/api/chat` call
  returns HTTP 402. Model-selected repair cannot be demonstrated live; the owner review path
  and its fixtures are the working path. See `OWNER_ACTIONS.md`.
- AssemblyAI is reachable only through the direct transport; the connector is not visible in
  the Sprites dashboard for this account.
- Backups are `LOCAL_ONLY` because no object-storage credentials exist.
- There is no separate public demo Sprite, so the demo screens describe the contract rather
  than serving a second environment.

## Layout

```
apps/server/src      API, worker, pipeline, media, alignment, narration, connectors
apps/server/public   single-page production UI
apps/server/test     unit, HTTP and fixture tests
packages/gateway     Sprite connector + AssemblyAI/Ollama clients
renderer             reviewed Remotion adapter and composition
examples             sample project and approved narration
scripts              smoke driver and utilities
```
