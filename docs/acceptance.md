# Nightcut — acceptance ledger

Updated 2026-11-29. A row says only what was observed, and where.

**Evidence sources**

- **Local** — the current code on a Windows workstation (Node 24.13.1, FFmpeg, SQLite). The
  automated tests use real HTTP, SQLite and FFmpeg with a stand-in renderer and scripted providers.
  Separate manual runs used the real Remotion renderer and headless Chrome. **No local run called
  AssemblyAI or Ollama.**
- **Sprite (earlier code)** — observed on `https://nightcut-b65hf.sprites.app` *before* the
  2026-11-29 review. That code is no longer current, so these observations need repeating after a
  redeploy.

Legend: **COMPLETE** = implemented and acceptance met on current code · **PARTIAL** = implemented,
acceptance not fully met (usually: not yet repeated on the Sprite) · **NOT_MET** · **NOT_BUILT** ·
**BLOCKED_EXTERNAL** = needs an account, credit or permission.

## Redeploy checklist

1. Deploy as described in the README, including `package-lock.json`; remove the old
   `renderer/node_modules` first.
2. Restart both services. Expect `hold_status: active` in the worker log while a job runs.
3. `scripts/smoke.mjs --fix` → `DELIVERED`. The narration rule is now an exact normalized match, so
   this is the first check of real transcripts against it.
4. `scripts/acceptance-controls.mjs --mode controls`, `--mode budget`, `--mode profile`.
5. Open a delivery and download every file in the browser.

## Environment facts (Sprite, earlier code)

| Fact | Value |
|---|---|
| Sprite | name `nightcut` |
| URL auth | `sprite` (org members / token), **not public**; judges cannot open it |
| Node | v24.22.1 at `/.sprite/bin/node` |
| Services | `nightcut-web` (http-port 8080), `nightcut-worker` |
| App root | `/home/sprite/nightcut` |

## Competition requirements

| ID | Requirement | Status | Evidence | Remaining |
|---|---|---|---|---|
| H03 | Personal agent on Fly.io Sprites | PARTIAL | Sprite (earlier code): web and worker services, renders, transcripts, delivery | Redeploy and repeat |
| H04 | At least one Sprites connector (our specification asks for both, with no direct provider bypass) | NOT_MET | No successful connector call is recorded: Ollama returned HTTP 402, and AssemblyAI ran over the **direct** transport with an owner key | Fund Ollama; authorize the AssemblyAI connector; remove the key from `.env` |
| H07/H08/H11 | Public repository, tagged social post, demo, form | BLOCKED_EXTERNAL | No git remote configured; nothing published | Owner |

## Product requirements

| ID | Requirement | Status | Evidence (local unless stated) | Remaining |
|---|---|---|---|---|
| R01-F | Owner access and isolated demo | PARTIAL | `http.test.ts`: anonymous refusal, wrong password, CSRF, origin, logout, expiry, throttling | No demo environment or `/demo/*` API |
| R02-F | Persistent creator profile | PARTIAL | Type-checked, frozen into the brief; glossary terms are enforced. Resolution, fps, captions, loudness and retention are recorded only. Sprite (earlier code): brief survived a worker restart | Apply the other preferences |
| R03-F | Trusted project import | PARTIAL | Only the reviewed source is accepted; asset IDs and hashes must match the renderer build | No upload, import screen or preview |
| R04-F | Immutable production brief | COMPLETE | Hash frozen; duplicate start replayed, mismatch rejected; swap permission, attempt and repair limits, glossary and models are read from the brief | — |
| R05-F | Real render | PARTIAL | Real Remotion run: 450 exact frames, delivered; also from an empty browser cache. 1280×720@30 only | Sprite repeat; other profiles |
| R06-F | Durable unattended execution | PARTIAL | Real worker killed mid-render and restarted: committed chunk kept, one attempt `INTERRUPTED`, `worker.recovered`. Sprite task hold implemented and tested against a stand-in | Verify the task hold on the Sprite |
| R07-F | Failure recovery | PARTIAL | Bounded retries per generation; corrupt chunk rebuilt without a model; provider outage never treated as a wrong take | Live Chromium kill |
| R08-F | Model-directed repair | BLOCKED_EXTERNAL | Scripted model: validated swap, brief permission and call limits honoured. Sprite (earlier code): real call returned 402 | Ollama credits |
| R09-F | Checkpoint and independent recovery | NOT_BUILT | Local database snapshot and manifest only; no blobs copied, no restore command | Object storage, restore, second Sprite |
| R10-F | Media QC | PARTIAL | Real export: frame count, format, decode, duration PASS; silence and loudness WARN; true peak −3.3 dBFS | Silence inside speech is advisory, the spec wants blocking; no reference comparison |
| R11-F | Narration QC | PARTIAL | Exact normalized match required; doubtful words are `UNCERTAIN`; transcripts deleted at the provider after storing | Real-provider run with this rule |
| R12-F | Delivery | PARTIAL | MP4, SRT, VTT, JSON, HTML and checksums download with matching hashes; byte ranges tested. **The earlier code returned 404 for delivery downloads** | Sprite repeat; ZIP bundle; off-site backup |
| R13-F | Production controls | PARTIAL | Pause, resume, cancel (kills the render), retry, approve, confirm uncertain, reject, delete; illegal transitions refused. `acceptance-controls.mjs --mode controls` passed locally | Revise-in-place; Sprite repeat |
| R14-F | Resource and privacy controls | PARTIAL | Render-minute, attempt, repair, model-call and disk limits enforced; `--mode budget` passed locally; deletion removes rows and files | Scheduled retention; cost estimates |
| R15-F | Real-time progress | COMPLETE | Persisted SSE with cursor replay; browser run updated live without reload loops; heartbeat stayed fresh through a long job | ETA is not estimated |
| R16-F | Complete UX | PARTIAL | Browser run: sign-in, review, live update, downloads, delete; 16 routes at 360 px and 1440 px without sideways scroll or script errors | New-brief screen, search and filters, keyboard and contrast audit |
| R17-F | Operational health | PARTIAL | Liveness; readiness requires a fresh heartbeat; status shows degraded without a worker | Metrics, runbooks, cold wake |
| R18-F | Safety boundary | PARTIAL | Allowlisted model actions; adapter rejects unapproved takes; diagnostics redacted | Dependency and secret scanning in CI; model replies may be fenced (spec wants bare JSON) |
| R19-F | Judge evidence | BLOCKED_EXTERNAL | No video; no public demo | Owner |
| R20-F | Repository and shipping | PARTIAL | Clean copy: `npm ci` and type checks pass; lockfile includes Linux binaries; `npm audit --omit=dev` found 0 | Commit, push, confirm CI |

## Acceptance tests

| ID | Test | Status | Evidence (local unless stated) |
|---|---|---|---|
| T01 | Auth | COMPLETE | `http.test.ts`; browser sign-in |
| T02 | Profile persistence | PARTIAL | `http.test.ts`; Sprite (earlier code) restart run |
| T03 | Import validation | PARTIAL | `manifest.test.ts`, `http.test.ts`; no upload path |
| T04 | Idempotent start | PARTIAL | Replay and conflict tested; not under concurrency |
| T05 | Render | PARTIAL | 720p30 only |
| T06 | Unattended while disconnected | PARTIAL | Sprite (earlier code); task hold unverified |
| T07 | Worker kill | PARTIAL | Real local kill and restart |
| T08 | Lease race | PARTIAL | `pipeline.test.ts`: a worker that lost its lease commits nothing |
| T09 | Renderer failure | PARTIAL | Classification and retry paths; no live Chromium kill |
| T10 | Wrong take | PARTIAL | Scripted providers end to end; Sprite (earlier code) with real transcripts and owner approval |
| T11 | Uncertain / no take | PARTIAL | Scripted: uncertain, confirmed by owner, exhausted takes |
| T12 | Backup / restore | NOT_BUILT | — |
| T13 | Technical QC | PARTIAL | Real exports pass; corrupted-media matrix not run |
| T14 | Connector behaviour | PARTIAL | Polling retry tested; Sprite (earlier code) real AssemblyAI calls. Unknown-outcome POSTs are not reconciled |
| T15 | Assembly and delivery | PARTIAL | Downloads and hashes verified; seams not auditioned |
| T16 | Controls | PARTIAL | Tests and local script run |
| T17 | Budgets | PARTIAL | Disk, model and render limits tested; no demo quota |
| T18 | Event stream | PARTIAL | Cursor replay tested; worker-crash convergence seen manually |
| T19 | Upload / SSRF / model injection | PARTIAL | No upload feature; model output validated |
| T20 | Demo isolation | NOT_BUILT | — |
| T21 | UX audit | PARTIAL | Scripted browser pass run during review; no axe, not in the repository |
| T22 | Operations | PARTIAL | Sprite (earlier code) service create and restart |
| T23 | Secrets and dependencies | PARTIAL | `.env` ignored; one dependency audit; no scanner |
| T24 | Evidence | BLOCKED_EXTERNAL | Video missing |
| T25 | Repository | PARTIAL | Clean-copy install; remote pending |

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
