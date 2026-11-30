# Nightcut

> **Demo status:** the deployment shown for Hacksgiving runs in
> [simulated provider mode](#provider-modes): no speech recognition or model runs, so narration is
> not verified. Rendering, recovery, media checks and delivery are real. What has and has not been
> verified is listed in the [acceptance ledger](docs/acceptance.md).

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
  `Nightcut`) and token-level alignment. A pass needs an exact normalised match; a difference the
  provider itself doubts is `UNCERTAIN` and needs the owner.
- Ollama-backed repair decisions with strict JSON validation and an allowlist; model failure
  (HTTP 402 today) is surfaced as `MODEL_UNAVAILABLE`, never disguised as a decision.
- One FFmpeg assembly (concat filter, single H.264 encode, single AAC encode) that produces
  exactly the declared frame count, plus MP4/SRT/VTT/JSON artefacts.
- Owner authentication (scrypt), CSRF on mutations, SSE progress replay and range-served
  artefacts.
- A single ZIP per delivery with the MP4, captions, JSON and HTML reports and the checksum list.
- Portable workspace backup (SQLite snapshot plus every referenced blob, all hashed) and a
  restore that verifies every byte and only writes into an empty data directory.
- A new-production screen: revision, replacement-take allowlist, render budget, provider consent,
  a preflight that counts scenes, chunks, frames, transcription audio and disk, a render-time
  estimate measured from earlier renders, and a confirmation showing the frozen brief hash.
- Retention: the worker deletes finished productions once the retention days frozen into their
  brief have passed. Projects can be deleted with their finished productions.
- Production UI: landing, sign in, overview, projects (search, sort), new production,
  productions (state, project and date filters, cursor pagination), review, deliveries
  (filters, retention date), settings, docs, status, privacy and demo.

## Requirements

- Node.js 24 (the Sprite ships it at `/.sprite/bin/node`).
- `ffmpeg` and `ffprobe` on `PATH`, with `libx264` and `libmp3lame`.
- About 600 MB of disk for the renderer packages and the headless Chrome that the first render
  downloads.
- A Sprite with a public URL and the `assemblyai` connector or a direct AssemblyAI key.

## Configuration

Copy `.env.example` to `.env` and fill it in. `.env` is gitignored and must stay that way. The web
and worker processes read it from the app root; variables already set in the environment win.

| Variable | Purpose |
| --- | --- |
| `NIGHTCUT_OWNER_LOGIN` / `NIGHTCUT_OWNER_PASSWORD` | The single owner credential, written once into an empty database. Changing it later has no effect. |
| `ASSEMBLYAI_API_KEY` | Direct AssemblyAI transport, used when no connector is authorised. |
| `NIGHTCUT_PUBLIC_ORIGIN` | Origin used for CSRF and absolute links. |
| `NIGHTCUT_PROVIDER_MODE` | `live` (default) or `simulated`. See below. |
| `NIGHTCUT_PORT` | Loopback port the app listens on (the Sprite proxies `/` to it). |
| `NIGHTCUT_WORKER_ENABLED` | Set to `0` to keep the worker idle while the API keeps serving. |

## Provider modes

**`live`** transcribes real rendered audio with AssemblyAI and asks the Ollama connector for repair
decisions.

**`simulated`** exists to show the workflow without paid services. It calls neither provider. The
"transcript" comes from [simulated-transcripts.json](examples/sample-project/simulated-transcripts.json),
which records the lines each bundled sample take was scripted to say, so **narration is not
verified**. Rendering, media checks, assembly, review, delivery and downloads are real. The mode is
frozen into each brief; the screens, delivery manifest, report and captions say so; a narration
result is `SIMULATED`, never `PASS`. It works only with the bundled sample takes.

## Commands

```bash
npm ci                      # server and renderer dependencies (npm workspace)
npm run typecheck           # server and renderer
npm test                    # API and pipeline tests; media ones are skipped without ffmpeg
npm start                   # API + UI on 127.0.0.1:8080
npm run worker              # durable job worker (second terminal)
npm run smoke               # real end-to-end production against a running server
npm run backup -- <new-dir>                 # snapshot ./data into a new directory
npm run backup:verify -- <backup-dir>       # check every hash, write nothing
npm run restore -- <backup-dir> <empty-dir> # restore into a fresh data directory
node --env-file=.env scripts/acceptance-controls.mjs --mode controls  # pause/resume/cancel
node --env-file=.env scripts/acceptance-controls.mjs --mode budget    # render cap stops the job
node --env-file=.env scripts/acceptance-controls.mjs --mode profile   # brief survives a worker restart
```

`make` targets wrap the same commands; `make help` lists them. On Windows, where `make` is usually
absent, the `npm run` scripts above do the same work.

### Backup and restore

`npm run backup -- /path/to/new-dir` writes a consistent SQLite snapshot (`VACUUM INTO`), a copy of
every blob the snapshot refers to and a `manifest.json` that hashes both. The directory is
self-contained: copy it off the Sprite with `sprite exec ... tar` or any file tool. To restore,
point `NIGHTCUT_DATA_DIR` at an empty directory, run `npm run restore -- <backup-dir> <that-dir>`,
then start the services. Restore checks every hash first, refuses a directory that already has a
database, revokes all sessions and records a `backup.restored` event. The owner password is the one
stored in the backup.

## Deploying to a Sprite

```bash
sprite exec -o <org> -s <sprite> -- bash -lc 'mkdir -p /home/sprite/nightcut'
tar -czf /tmp/app.tgz --exclude=node_modules apps packages renderer scripts examples \
  package.json package-lock.json tsconfig.json .env
cat /tmp/app.tgz | sprite exec -o <org> -s <sprite> --stdin -- \
  bash -c 'cd /home/sprite/nightcut && tar -xzf - && chmod 600 .env'
# A deployment made before the npm workspace has its own renderer/node_modules; remove it.
sprite exec -o <org> -s <sprite> -- bash -lc \
  'cd /home/sprite/nightcut && rm -rf renderer/node_modules && npm ci --omit=dev'
sprite-env services create nightcut-web  --cmd /.sprite/bin/node --args apps/server/src/server.ts --dir /home/sprite/nightcut --http-port 8080
sprite-env services create nightcut-worker --cmd /.sprite/bin/node --args apps/server/src/worker.ts --dir /home/sprite/nightcut
sprite-env services start nightcut-web
sprite-env services start nightcut-worker
```

`/api/v1/health/ready` reports `worker: true` while the worker heartbeat is under 30 seconds old.
When updating an existing Sprite, restart both services instead of creating them again.

While it owns a job the worker holds a Sprite active task through `/.sprite/api.sock`, so the host
is not suspended mid-render. The worker log records `hold_status`, and the task appears in
`GET /v1/tasks` on that socket until the job stops.

## Honest limitations

- The Ollama account behind the Sprite connector has no usage credits, and Ollama bills every cloud
  model request, so `/api/chat` returned HTTP 402. Listing models through the connector works.
  Model-selected repair has not been demonstrated live; the owner review path is the working path.
- No AssemblyAI connector is authorized for the Sprite. Live mode can fall back to a direct owner
  key, which is not a Sprites connector.
- Delivery backups made by the worker are `LOCAL_ONLY` because no object-storage credentials
  exist. `npm run backup` makes a portable copy, but moving it off the Sprite is a manual step.
- Only the bundled reviewed project can be imported: same composition, frame rate and size, using its
  bundled takes. There is no asset upload.
- Retention runs every ten minutes in the worker. It covers finished productions only; a
  production waiting for review is never expired.
- The creator profile is recorded in each brief. Its glossary changes verification and its
  retention days decide when a finished production is deleted; the other preferences are recorded.
- There is no separate public demo Sprite, so the demo screens describe the contract rather
  than serving a second environment.

## Layout

```
apps/server/src      API, worker, pipeline, media, alignment, narration, connectors,
                     backup/restore, preflight, retention, delivery bundles
apps/server/public   single-page production UI
apps/server/test     unit, HTTP and pipeline tests (providers and renderer are test doubles)
packages/gateway     Sprite connector + AssemblyAI/Ollama clients
renderer             reviewed Remotion adapter and composition
examples             sample project and approved narration
scripts              smoke driver and utilities
```
