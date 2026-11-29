#!/usr/bin/env node
/**
 * Bounded scene-range runner (PRD 7.2).
 *
 * Reads one JSON request from stdin, renders exactly one inclusive frame range
 * with the real Remotion renderer, and writes JSONL events to stdout only.
 * stderr carries diagnostics and is never parsed for state.
 *
 * Before a browser is started the reviewed adapter runs over the request's
 * manifest plan, so a take that is not approved for its binding (or a plan the
 * manifest could not have produced) is rejected instead of rendered.
 *
 * Request:
 * {
 *   "schemaVersion": 1,
 *   "entryPoint": "src/index.ts",
 *   "compositionId": "Nightcut",
 *   "plan": {                       // required; raw inputProps would bypass validation
 *     "baseProps": { "title": "..." },
 *     "scenePlan": [{ "id", "label", "body", "startFrame", "endFrame",
 *                     "bindingKey", "approvedAssetIds" }],
 *     "narrationBindings": { "opening": "take_a_opening" },
 *     "declaredAssetIds": ["take_a_opening", "..."]
 *   },
 *   "startFrame": 150,
 *   "endFrame": 300,               // exclusive, converted to inclusive below
 *   "outputPath": "/abs/attempt/out.mp4",
 *   "concurrency": 1
 * }
 *
 * Events: validated | started | browser | bundling | progress | completed | failed
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { bundle } from "@remotion/bundler";
import { ensureBrowser, renderMedia, selectComposition } from "@remotion/renderer";
import { buildProps, PropsRejectedError } from "../src/adapter.ts";

const emit = (event, payload = {}) => {
  process.stdout.write(`${JSON.stringify({ event, ...payload })}\n`);
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

const safeCode = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|libnss3|libgbm|libasound|Missing X server|chrome-headless-shell/i.test(message)) {
    return "BROWSER_UNAVAILABLE";
  }
  if (/ENOSPC/.test(message)) return "DISK_LOW";
  if (/timeout|Timeout/i.test(message)) return "RENDER_TIMEOUT";
  return "RENDER_FAILED";
};

const main = async () => {
  const request = JSON.parse(await readStdin());

  if (request.schemaVersion !== 1) {
    emit("failed", { classification: "BAD_REQUEST", details: "unsupported schemaVersion" });
    process.exit(2);
  }
  const { entryPoint, compositionId, plan, startFrame, endFrame, outputPath } = request;
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || endFrame <= startFrame) {
    emit("failed", { classification: "BAD_RANGE", details: "endFrame must exceed startFrame" });
    process.exit(2);
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    emit("failed", {
      classification: "BAD_REQUEST",
      details: "plan is required: raw inputProps would bypass approved-take validation",
    });
    process.exit(2);
  }

  let inputProps;
  try {
    inputProps = buildProps(plan);
  } catch (error) {
    if (error instanceof PropsRejectedError) {
      emit("failed", {
        classification: "PROPS_REJECTED",
        code: error.code,
        sceneId: error.sceneId,
        details: error.message,
      });
      process.exit(3);
    }
    throw error;
  }

  emit("validated", {
    scenes: inputProps.scenes.map((scene) => ({
      id: scene.id,
      startFrame: scene.startFrame,
      endFrame: scene.endFrame,
      narrationAssetId: scene.narrationAssetId,
    })),
  });

  const totalFrames = endFrame - startFrame;
  const startedAt = Date.now();
  emit("started", { startFrame, endFrame, totalFrames, compositionId, pid: process.pid });

  let serveUrl = null;
  let exitCode = 0;
  try {
    await mkdir(dirname(outputPath), { recursive: true });

    // A fresh machine downloads headless Chrome first. Without these events the
    // download looks like a stall and the watchdog kills the render.
    await ensureBrowser({
      onBrowserDownload: () => ({
        version: null,
        onProgress: ({ percent }) => emit("browser", { percent: Math.round(percent * 100) }),
      }),
    });

    // Approved takes are webpack imports, so the bundle carries exactly the
    // assets that were present at build time. No publicDir is served.
    // Bundling can take minutes on a cold machine, so it reports progress to
    // keep the worker's no-progress watchdog honest.
    serveUrl = await bundle({
      entryPoint,
      onProgress: (percent) => emit("bundling", { percent }),
    });

    const composition = await selectComposition({ serveUrl, id: compositionId, inputProps });

    let lastEmitted = -1;
    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      audioCodec: "aac",
      outputLocation: outputPath,
      inputProps,
      // Remotion's frameRange is inclusive; the manifest contract is [start, end).
      frameRange: [startFrame, endFrame - 1],
      concurrency: request.concurrency ?? 1,
      chromiumOptions: { gl: "angle" },
      onProgress: ({ renderedFrames }) => {
        if (renderedFrames === lastEmitted) return;
        lastEmitted = renderedFrames;
        emit("progress", {
          renderedFrames,
          totalFrames,
          percent: Math.round((renderedFrames / totalFrames) * 100),
        });
      },
    });

    emit("completed", { outputPath, elapsedMs: Date.now() - startedAt, totalFrames });
  } catch (error) {
    emit("failed", {
      classification: safeCode(error),
      details: error instanceof Error ? error.message.slice(0, 2000) : "unknown",
    });
    exitCode = 1;
  } finally {
    // Every bundle is a fresh temporary directory; leaving them fills the disk.
    if (serveUrl) await rm(serveUrl, { recursive: true, force: true }).catch(() => {});
  }
  if (exitCode !== 0) process.exit(exitCode);
};

main().catch((error) => {
  emit("failed", { classification: "RUNNER_CRASH", details: String(error).slice(0, 2000) });
  process.exit(1);
});
