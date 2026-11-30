# Nightcut — acceptance ledger

Updated 2026-11-30. A row says only what was observed, and where.

## Read this first

The deployed system runs in **simulated provider mode**: no speech recognition and no model runs, so
**narration is not verified**. Rendering, media checks, review, recovery and delivery are real.

## Evidence sources

- **Sprite** — observed on the `nightcut` Sprite on 2026-11-29 after deploying this repository
  (deployed code: commit `812eee7`; the smoke, acceptance-script and worker-kill runs were made one
  commit earlier, `2099a82`, which differs only in the sign-in response and smoke output labels).
- **Local** — tests on Windows (Node 24.13.1) and in GitHub Actions on Ubuntu: real HTTP, SQLite and
  FFmpeg with a stand-in renderer and scripted providers.
- **Earlier code** — Sprite observations made before the 2026-11-29 review (end of this file).
- **Local macOS** — the completion pass of 2026-11-29 evening (macOS, Node 24.19.0, FFmpeg from
  Homebrew, Chrome). This code was deployed to the Sprite on 2026-11-30 and passed the smoke run
  listed below. Rows that cite only this source still are not Sprite evidence for the new features.

Legend: **COMPLETE** = implemented and acceptance met · **PARTIAL** = implemented, acceptance not
fully met · **NOT_MET** · **NOT_BUILT** · **BLOCKED_EXTERNAL** = needs an account, credit or owner
action.

## Runs

| Run | Observed |
|---|---|
| Install | Source digest on the Sprite equals the committed files; `npm ci --omit=dev` from the lockfile after removing the old `renderer/node_modules`; both services running; readiness all true. Checkpoint `v9` and an archive of the old deployment taken first |
| CI | GitHub Actions on `812eee7`: type checks and 67/67 tests, 0 skipped |
| Local | 67/67 with FFmpeg; clean-copy `npm ci`, type checks and tests on the first pushed code; `npm audit` 0 |
| Smoke | `job_mx1yqauze3n7s2`, `--fix`: `DELIVERED` in 89 s, delivery `dlv_mx1ys59id2rir4`, 470,854 bytes, SHA-256 `76e41467…d51f6`. First production after deploy rendered every chunk (27.8 s, 15.3 s, 14.4 s, then 15.0 s for the replaced take; 0 reused) |
| Keep-awake | Worker log `hold_status` `active` then `released`. During `job_mx1ywahydgvpgv` the Sprite task list showed `nightcut-job-mx1ywahydgvpgv` with a five-minute expiry; the list was empty before and after |
| Worker kill | `job_mx1ywahydgvpgv`: `SIGKILL` mid-render, the service manager started a new worker, stopped for review 89 s later; committed chunk kept hash and attempt count, one attempt `INTERRUPTED`, `worker.recovered`, then `DELIVERED` |
| Controls | `job_mx1ysntb9ilv7f`: `CONTROLS_OK` |
| Budget | `job_mx1ytnhy9mkpxy`: `BUDGET_OK`, stopped after 42 s against a 30 s cap, no delivery |
| Profile | `job_mx1yumx9zjefh8`: `PROFILE_OK`, brief unchanged across a worker restart, delivered |
| Browser | Headless Chrome on the Sprite against the deployed app, `job_mx23b83qfoel6w`: 19/19 checks — sign-in, banner, start, review, live delivery, player, five downloads matching their hashes, HTML report, 17 routes at 360 px, deletion. The only console error was the expected 404 for the deleted delivery |
| Earlier deliveries | All 3 MP4, SRT, VTT, JSON and HTML files made by the earlier code download from the new deployment (they returned 404 before) |
| Providers | Between deployment and 17:16 UTC: 30 provider calls, all `simulated`; 0 model calls |
| Recording | 104.6 s, 1280×720, from `job_mx23k2jn6wlryo` including a real worker kill; not yet uploaded |
| Secrets | A scan of all files and history for this machine's `.env` secrets, session key and common token formats found no matches. Local macOS: gitleaks 8 over the full history (5 commits) and every changed file: no leaks |
| Local macOS tests | `npm ci` from a clean copy, both type checks and 81/81 tests (67 earlier plus 14 new: backup, restore, preflight, filters, project deletion, retention, render estimate, aborted bundle download), 0 skipped; `npm audit` 0 |
| Local macOS smoke | Server and worker on a fresh data directory in simulated mode with real Remotion: `job_mx27p7np8vlm9z` `DELIVERED` after an owner-approved take swap, 468,041 bytes |
| Local macOS bundle | The delivery ZIP passed `unzip -t`, and `shasum -c checksums.sha256` matched the MP4, SRT, VTT and JSON |
| Local macOS restore | `npm run backup`, `backup:verify` and `restore` into a separate data directory (9 blobs, 1 delivery); a second server on the restored directory served a bundle byte-identical to the original |
| Local macOS browser | Headless Chrome: sign-in, project search, new-production preflight and confirmation, a production started from that screen, production and delivery filters, bundle download, no sideways scroll at 360 px on four screens, no console errors |

| Completion pass, local | 2026-11-30, Windows, Node 24.13.1: `npm ci` (0 vulnerabilities), both type checks, 81/81 tests, 0 skipped |
| Completion pass, Sprite | 2026-11-30: checkpoint `v13` taken first; 71 deployed files match the local files by SHA-256; `npm ci --omit=dev`; both services restarted, readiness all true. Smoke `--fix` `job_mx2ororxpkgtug`: `DELIVERED` in simulated mode, delivery `dlv_mx2osojyyt05yj`, 470,854 bytes, SHA-256 `76e41467…d51f6`. The new screens, ZIP bundle and restore were not exercised on the Sprite |

## Connector status

| Connector | Status | Evidence |
|---|---|---|
| Ollama, model listing | VERIFIED | 2026-11-29 14:57:04 UTC, `GET /api/tags` through the Sprites gateway returned HTTP 200 with 25 models. Made by the app's connection test, not by a production |
| Ollama, inference | UNAVAILABLE | HTTP 402 at 08:29:40 UTC (earlier code). Ollama's pricing page bills every cloud model request, so no further call was made |
| AssemblyAI connector | UNAVAILABLE | Not authorized for the Sprite. A direct owner key remains in the Sprite `.env`; it is not a connector and simulated mode does not use it |
| AssemblyAI transcription through a connector | NOT TESTED | — |

## Competition requirements

Official wording (fly.io/hacksgiving, read 2026-11-29): "an agent that runs on Fly.io Sprites using
at least one connector". It does not define "using".

| ID | Requirement | Status | Evidence | Remaining |
|---|---|---|---|---|
| H01/H02 | Built during Hacksgiving week | COMPLETE | Commits dated 2026-11-29 | — |
| H03 | Agent on Fly.io Sprites | COMPLETE | Runs above | — |
| H04 | At least one Sprites connector | PARTIAL | One successful real call is recorded, but it is a model listing. Whether judges count that is unknown. Our own specification (both connectors, real inference and transcription) is **not met** | Authorize the AssemblyAI connector on free credit and verify a live production |
| Code link | Public repository | COMPLETE | https://github.com/TheWeirdDee/nightcut | — |
| H07/H11 | Demo link, tagged social post, form | BLOCKED_EXTERNAL | Video recorded; nothing uploaded, posted or submitted | Owner |

## Product requirements

| ID | Requirement | Status | Evidence | Remaining |
|---|---|---|---|---|
| R01-F | Owner access and isolated demo | PARTIAL | Auth tests; Sprite sign-in | No public demo environment |
| R02-F | Persistent creator profile | PARTIAL | Sprite `PROFILE_OK`; glossary enforced | Other preferences are recorded, not applied |
| R03-F | Trusted project import | PARTIAL | Only the reviewed source accepted | No upload, import screen or preview |
| R04-F | Immutable production brief | COMPLETE | Frozen hash, idempotent start, policy and provider mode read from the brief | — |
| R05-F | Real render on Sprite | PARTIAL | Smoke and acceptance runs; 450 exact frames | Only 1280×720@30 |
| R06-F | Durable unattended execution | COMPLETE | Worker kill, task hold and script-driven runs on the Sprite | — |
| R07-F | Failure recovery | PARTIAL | Interrupted work recovered on the Sprite; retry paths tested locally | Live Chromium kill |
| R08-F | Model-directed repair | BLOCKED_EXTERNAL | Scripted model locally | Paid inference |
| R09-F | Checkpoint and independent recovery | PARTIAL | A native checkpoint was created before deploying; database snapshot per delivery. Local macOS: portable backup with every blob hashed, verified restore into a separate data directory that served identical files | Automatic off-Sprite target; restore into a second Sprite |
| R10-F | Media QC | PARTIAL | Frame count, format, decode, duration PASS; silence and loudness WARN | Speech-silence is advisory; no reference comparison |
| R11-F | Narration QC | BLOCKED_EXTERNAL | Deployment is simulated. Exact-match rule tested locally | Real transcription through a connector |
| R12-F | Delivery | PARTIAL | Downloads and hashes verified on the Sprite. Local macOS: one ZIP per delivery, checked with `unzip -t` and the bundled checksum list | Off-site backup; bundle not yet run on the Sprite |
| R13-F | Production controls | PARTIAL | Pause, resume, cancel, review, delete verified. Local: project deletion with its finished productions, refused while one is active | Revise in place |
| R14-F | Resource and privacy controls | PARTIAL | Render budget on the Sprite; other limits tested locally. Local: scheduled expiry from the retention days frozen in each brief; preflight reports billable quantities (audio seconds, model call cap, disk) | Prices in currency (no plan to price against); demo quota |
| R15-F | Real-time progress | COMPLETE | Live page updates on the Sprite, durable replay. Local: render estimate measured from the production's own finished chunks, labelled estimated | — |
| R16-F | Complete UX | PARTIAL | Browser run at desktop and 360 px. Local: new-production screen with preflight and confirmation; project search and sort; production filters with cursor pagination; delivery filters | Asset upload; full accessibility audit |
| R17-F | Operational health | PARTIAL | Readiness and status on the Sprite | Cold wake, metrics, runbooks |
| R18-F | Safety boundary | PARTIAL | Allowlisted actions, redaction. CI now has `npm audit --audit-level=high` and a gitleaks job; both pass locally | First run in GitHub Actions |
| R19-F | Judge evidence | PARTIAL | Recording made | Upload; no real-provider evidence |
| R20-F | Repository and shipping | COMPLETE | Public, MIT, lockfile, CI passing | — |

## Acceptance tests

| ID | Test | Status | Evidence |
|---|---|---|---|
| T01 | Auth | COMPLETE | Tests; Sprite sign-in |
| T02 | Profile persistence | COMPLETE | Sprite `PROFILE_OK` |
| T03 | Import validation | PARTIAL | Tests; no upload path |
| T04 | Idempotent start | PARTIAL | Replay and conflict tested; not under concurrency |
| T05 | Render | PARTIAL | 720p30 only |
| T06 | Unattended | COMPLETE | Sprite runs with the task hold |
| T07 | Worker kill | COMPLETE | Sprite run |
| T08 | Lease race | PARTIAL | Local test |
| T09 | Renderer failure | PARTIAL | Local classification and retry |
| T10 | Wrong take | PARTIAL | Simulated on the Sprite; real transcripts only on earlier code |
| T11 | Uncertain / no take | PARTIAL | Scripted locally |
| T12 | Backup / restore | PARTIAL | Local tests: identical bytes after restore, refusal of a non-empty target, corrupted blob and path-traversal manifest rejected; real CLI restore on macOS. Not run on a Sprite |
| T13 | Technical QC | PARTIAL | Real exports pass; corrupted-media matrix not run |
| T14 | Connector behaviour | PARTIAL | Model listing only |
| T15 | Assembly and delivery | PARTIAL | Hashes verified; seams not auditioned |
| T16 | Controls | COMPLETE | Sprite `CONTROLS_OK`; review and delete in browser |
| T17 | Budgets | PARTIAL | Sprite render budget; no demo quota |
| T18 | Event stream | PARTIAL | Replay tested; recovery shown live |
| T19 | Upload / SSRF / model injection | PARTIAL | No upload feature; model output validated |
| T20 | Demo isolation | NOT_BUILT | — |
| T21 | UX audit | PARTIAL | Browser checks; no accessibility audit |
| T22 | Operations | PARTIAL | Deploy, restart and automatic service restart; cold wake and rollback not tested |
| T23 | Secrets and dependencies | PARTIAL | Local gitleaks and audit; CI jobs added, not yet run |
| T24 | Evidence | PARTIAL | Recording made, not published |
| T25 | Repository | COMPLETE | Pushed; CI passing; clean-copy install |

## Defects found and fixed

Found by running on the Sprite:

1. Chunk deadline multiplied twice, giving a 7.2e9 ms watchdog.
2. A renderer "stop" result was not propagated to the runner loop.
3. Node type stripping rejects parameter properties.
4. Alignment compared un-normalized heard tokens, so "Night Cut" never matched "Nightcut".
5. The report hash was computed over different bytes from those stored.
6. The concat demuxer produced 452 frames for a declared 450.
7. Stale attempts were reconciled only at worker start.
8. Status claimed "reachable" without a test; `app.js` was cached for 300 s.
9. Scene counts stayed stale after verification.
10. Profile and render budget were display-only.
11. Later chunks of long scenes had no audio stream.
12. Pause and cancel could be skipped between phases.
13. The owner password hash was out of step with a rotated `.env` password.

Found by the 2026-11-29 review (earlier entries in this file also cited an `http.test.ts` and
adapter tests that did not exist; they exist now):

14. Delivery MP4, captions and reports were never registered, so every artifact download was 404.
15. The production page reloaded itself continuously by replaying its own event history.
16. Caption, report and export links were captured by the single-page router.
17. One confident wrong word, including an added "not", passed narration verification.
18. Finished renders were committed without checking the lease.
19. The brief's take-swap permission was ignored; model-call, repair and disk limits were not enforced.
20. A transcription outage was treated as a wrong take and could trigger a swap.
21. Provider transcripts were never deleted, although the UI said they were.
22. Review decisions worked on any state; "confirm" and "reject" only re-queued the job.
23. "Delete" turned a delivered production into a cancelled one.
24. The worker heartbeat went stale during any long job, and readiness ignored staleness.
25. No Sprite task hold, so a Sprite could suspend mid-render.
26. A cold first render was killed while headless Chrome downloaded.
27. Renderer dependencies were absent from the lockfile and the documented install.
28. Renderer bundles were left in the temporary directory after every chunk.
29. The chunk cache ignored renderer source and media changes.
30. Exports over about 3.9 minutes exceeded the speech upload cap.
31. Neighbouring scenes' words leaked into each other's final narration check.
32. The chosen corrupt-chunk rebuild was never executed, and a replaced take inherited spent retries.
33. The login name, the running job ID and internal error text were exposed; one shared login
    throttle behind the proxy could lock the owner out.
34. Phone-width public pages scrolled sideways; light-theme preview text was unreadable.

Found while deploying and recording:

35. The sign-in response omitted the provider mode, so the simulated-mode banner was missing right
    after sign-in. The smoke script also printed simulated narration as passed and heard.

Found in the completion pass:

36. On a new data directory, the web and worker processes starting together crashed the web process
    with `database is locked`: SQLite does not call the busy handler while another connection
    switches the file to WAL. The schema is now applied with a bounded retry.
37. `npm start` was documented but not defined, so it failed, and Windows has no `make`.

## Earlier code: Sprite observations kept for the record

Made before the review, with real AssemblyAI transcripts over the **direct** transport.

| Run | Observed |
|---|---|
| `dlv_mx1i7ava58jp2n` | 450 frames, sha256 `76e41467…d51f6`, MP4, SRT, VTT, report; file pulled to the workstation and hashed identically |
| `job_mx1jved9m57p00` | Paused at 4/150 frames, resumed, cancelled |
| `job_mx1kedgpl8rpsi` | 0.5-minute budget, stopped after 41 s |
| `job_mx1kti37zp9yqf` | Profile frozen in the brief across a worker restart |
