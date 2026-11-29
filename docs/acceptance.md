# Nightcut — acceptance ledger

Written 2026-11-29. Every "verified" row lists an observation that was actually produced by
running the deployed Sprite or the local test suite. Rows without that evidence are marked
partial or blocked, whatever the state of the code.

Legend: **COMPLETE** = implemented and acceptance-tested · **PARTIAL** = implemented, acceptance
not fully met · **BLOCKED_EXTERNAL** = needs an account, credit or permission · **NOT_STARTED**.

## Environment facts

| Fact | Value |
|---|---|
| Sprite | org `divine-159`, name `nightcut`, `https://nightcut-b65hf.sprites.app` |
| URL auth | `sprite` (org members / token), not public |
| Node | v24.22.1 at `/.sprite/bin/node` |
| ffmpeg / ffprobe | `/usr/bin`, present |
| Services | `nightcut-web` (http-port 8080), `nightcut-worker` |
| App root | `/home/sprite/nightcut` |
| Owner auth | scrypt hash in `owner_credentials`, session cookie, CSRF on mutations |

## Hard requirements

| ID | Requirement | Status | Evidence | Remaining |
|---|---|---|---|---|
| H03 | Personal agent on Fly.io Sprites | COMPLETE | Web + worker services run on the Sprite; real renders, transcripts and delivery on it | — |
| H04 | Use at least one Sprites connector | PARTIAL | Ollama connector authorised and called for real (`/api/chat` → HTTP 402); AssemblyAI only reachable through the direct transport because the connector is absent from the dashboard | Add AssemblyAI connector (owner action) |
| H07/H08/H11 | Social post, video, submission form | BLOCKED_EXTERNAL | None published | Owner must post, record, submit |

## Product requirements

| ID | Requirement | Status | Evidence | Remaining |
|---|---|---|---|---|
| R01-F | Owner access and isolated demo | PARTIAL | Unauthenticated `/app` → `/sign-in`; owner login → real workspace; logout, session expiry and CSRF are covered by `apps/server/test/http.test.ts` (28/28 pass). No separate demo environment exists | Demo Sprite + session isolation |
| R02-F | Persistent creator profile | PARTIAL | `profile`/`settings` routes and table exist and persist; a restart-inheritance test was not run | Acceptance test T02 |
| R03-F | Trusted project import | PARTIAL | `POST /projects/sample` registers the bundled reviewed project; manifest v1 validated, unknown bindings/undeclared takes rejected (adapter tests). No browser asset-upload flow | Upload ingest + T03 |
| R04-F | Immutable production brief | COMPLETE | Brief frozen with hash; duplicate start replayed by idempotency key; mismatch rejected (`http.test.ts`, smoke run) | — |
| R05-F | Real render on Sprite | COMPLETE | 3 scenes × 150 frames rendered by the runner in ~13.5 s each; `ffprobe` frame counts exact. Only 1280×720@30 exercised | Other profiles (T05) |
| R06-F | Durable unattended execution | COMPLETE | Worker service runs detached; `SIGKILL` mid-render, restart reclaimed the lease, only the missing chunk re-rendered | — |
| R07-F | Failure recovery | COMPLETE | Attempt 1 `INTERRUPTED`, attempt 2 `SUCCEEDED`; committed chunk kept its hash and `attempt_count`; `worker.recovered` event recorded | — |
| R08-F | Model-directed source repair | BLOCKED_EXTERNAL | Real Ollama call returns HTTP 402 (`ADD_CREDITS`); the 402 is surfaced as `MODEL_UNAVAILABLE` → `NEEDS_INPUT` with an actionable message, never as a decision. Validator and decision fixtures pass (`repair.test.ts`) | Ollama credits |
| R09-F | Checkpoint and independent recovery | PARTIAL | `sprite-env checkpoints` available; delivery backup is `LOCAL_ONLY`; no second Sprite and no object storage | S3/Tigris credentials, second Sprite (T12) |
| R10-F | Media QC | COMPLETE | Per-chunk `ffprobe` + full decode + frame count; final `FINAL_FRAME_COUNT/FORMAT/DECODE/DURATION` all PASS, `SILENCE`/`LOUDNESS` WARN, `BLACK_FRAMES`/`FREEZE` PASS, thresholds in the report | Reference-comparison optional path |
| R11-F | Narration QC | COMPLETE | Real AssemblyAI transcripts (direct transport) persisted with transcript IDs; `take_b_repair` produced WER 1.0 and blocked delivery until the approved take was applied | — |
| R12-F | Delivery | COMPLETE | `dlv_mx1i7ava58jp2n`: 450 frames, 470,854 bytes, sha256 `76e41467…d51f6`, MP4 + SRT (3 cues) + VTT + JSON report; file pulled to the workstation and hashed identically; artifacts range-served | — |
| R13-F | Production controls | PARTIAL | Pause/resume/cancel/retry/review/download routes and UI exist; approve-take path exercised live; pause-during-render not yet acceptance-tested | T16 |
| R14-F | Resource and privacy controls | PARTIAL | Budget and usage ledger tables + `/budgets` route; provider calls recorded; no live cap-exceeded test | T17 |
| R15-F | Real-time progress | COMPLETE | Persisted SSE with cursor replay; smoke watched `QUEUED → VERIFYING → NEEDS_INPUT → DELIVERED` from actual events | — |
| R16-F | Complete UX | PARTIAL | Landing, sign-in, overview, project, productions, deliveries, settings, docs, status, privacy render from real data; empty and worker-down states truthful; a button-driven project registration was exercised in the browser. Mobile, keyboard-only and contrast checks not run | T21 |
| R17-F | Operational health | PARTIAL | `/health/live`, `/health/ready` (worker heartbeat), status page with honest "not configured"/"no test yet"; diagnostic export route exists | Cold-wake and runbook tests (T22) |
| R18-F | Safety boundary | COMPLETE | No shell from the model: decisions are validated against an allowlist and can only swap a declared, approved take; the adapter rejects undeclared/unapproved/absent assets before a browser starts | Hostile-upload test blocked by no upload feature |
| R19-F | Judge evidence | PARTIAL | Real artefacts and event traces exist; the ≤120 s demo video is not recorded | Recording (owner) |
| R20-F | Repository and shipping | PARTIAL | README, Makefile, CI workflow, MIT licence and clean ignores written; repo initialised with this commit | Public remote, clean-clone check |

## Acceptance tests

| ID | Test | Status | Evidence |
|---|---|---|---|
| T01 | Auth | COMPLETE | `http.test.ts`; live `/app` → `/sign-in`; real login |
| T02 | Profile persistence | NOT_STARTED | — |
| T03 | Import validation | PARTIAL | Manifest validation + adapter rejection tests; no upload path |
| T04 | Idempotent start | COMPLETE | `http.test.ts` replay/conflict cases |
| T05 | Render | PARTIAL | 720p30 only |
| T06 | Unattended while disconnected | COMPLETE | Job progressed with no browser attached; heartbeat file and `worker:true` on `/health/ready` |
| T07 | Worker kill | COMPLETE | `SIGKILL` at ≥1 committed chunk: opening kept `8b2f6dfd…` and attempt 1; repair attempt 1 `INTERRUPTED`, attempt 2 `SUCCEEDED`; `worker.recovered {interruptedAttempts:1}` |
| T08 | Lease race | PARTIAL | Fencing by `lease_epoch` implemented and unit-covered; two live workers not exercised |
| T09 | Renderer failure | PARTIAL | Classification sets and bounded retries unit-tested; live Chromium kill not run |
| T10 | Wrong take | COMPLETE | Real transcript mismatch → owner applied the approved take → only that scene re-rendered → final audio PASS |
| T11 | Uncertain / no take | PARTIAL | `UNCERTAIN` path and refusal covered by fixtures; not exercised with real speech |
| T12 | Backup / restore | BLOCKED_EXTERNAL | No storage credentials, no second Sprite |
| T13 | Technical QC | COMPLETE | Final export: exact frames, decode, PTS/duration; silence/loudness advisory with timestamps |
| T14 | Connector behaviour | COMPLETE | Upload/create/poll/SRT/delete against the real AssemblyAI API (transcript `d973b597…` created then deleted); 402 and rate-limit handling |
| T15 | Assembly/delivery | COMPLETE | One concat-filter assembly, 450 frames exactly, valid SRT/VTT, full decode, hashes match after download |
| T16 | Controls | PARTIAL | Review/approve/download live; pause/cancel live run outstanding |
| T17 | Budgets | NOT_STARTED | Ledger tables only |
| T18 | Event stream | COMPLETE | Cursor replay exercised by the smoke driver across state changes |
| T19 | Upload/SSRF/model injection | PARTIAL | No upload feature; model output validated and allowlisted |
| T20 | Demo isolation | BLOCKED_EXTERNAL | No demo environment |
| T21 | UX audit | PARTIAL | Desktop browser walk-through of landing, sign-in, overview, project, status; no Playwright/axe |
| T22 | Operations | PARTIAL | Service create/start/restart exercised; cold wake and rollback not |
| T23 | Secrets/dependencies | PARTIAL | `.env` gitignored and `chmod 600`; no secret in the UI/bundle; no automated scanner |
| T24 | Evidence | PARTIAL | Real artefact + trace; video missing |
| T25 | Repository | PARTIAL | Clean tree and docs; clean-clone and remote pending |

## Bugs found by running, and fixed

1. Chunk deadline multiplied twice (`Math.max(120000, seconds) * 60000`) → 7.2e9 ms watchdog.
2. `handleRenderFailure` "stop" result not propagated to the runner loop.
3. Node type-stripping rejects parameter properties (`BlobStore`, `TranscriptTooLargeError`).
4. Alignment compared un-normalised heard tokens, so "Night Cut" could never match "Nightcut".
5. Report hash computed over compact JSON but stored indented, so it never re-verified.
6. Assembly used the concat demuxer, which padded video to the AAC-padded container duration and produced **452** frames for a declared 450. Replaced with the concat filter + `-frames:v`, verified at exactly 450.
7. Stale leases only reconciled at worker start, so a reclaimed job could leave an attempt `RUNNING` forever. Now reconciled at claim, with a `worker.recovered` event.
8. Status page called a configured client "reachable" with no test run; and `app.js` was cached for 300 s, hiding deploys. Both corrected.
9. Scene counts in the UI stayed stale after verification; counts are now persisted as each scene is verified.
