#!/usr/bin/env node
/**
 * Builds examples/sample-project/manifest.json from the real files on disk.
 *
 * Hashes are computed from the actual bytes so the manifest can never claim a
 * digest that does not match its asset (PRD 8.1: validate real file signature,
 * path, size and hash).
 */
import { createHash } from "node:crypto";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = join(here, "..", "examples", "sample-project");

const asset = async (id, relativePath, kind) => {
  const bytes = await readFile(join(projectDir, relativePath));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const meta = await stat(join(projectDir, relativePath));
  return { id, path: relativePath, kind, sha256: digest, bytes: meta.size };
};

const assets = [
  await asset("take_a_opening", "audio/take_a_opening.wav", "narration"),
  await asset("take_b_repair", "audio/take_b_repair.wav", "narration"),
  await asset("take_a_repair", "audio/take_a_repair.wav", "narration"),
  await asset("take_a_delivery", "audio/take_a_delivery.wav", "narration"),
];

const manifest = {
  schemaVersion: 1,
  name: "Nightcut Hacksgiving sample",
  registeredSourceId: "nightcut_sample_v1",
  compositionId: "Nightcut",
  fps: 30,
  width: 1280,
  height: 720,
  durationFrames: 450,
  language: "en",
  baseProps: { title: "Nightcut / Hacksgiving sample" },
  assets,
  scenes: [
    {
      id: "opening",
      label: "Handoff",
      body: "Hand over the project. Walk away.",
      startFrame: 0,
      endFrame: 150,
      dependencyAssetIds: ["take_a_opening"],
      dependsOnSceneIds: [],
      narration: {
        expectedText: "Nightcut keeps every finished scene when a render is interrupted.",
        expectedSpeechRanges: [[0, 150]],
        activeAssetId: "take_a_opening",
        approvedAssetIds: ["take_a_opening"],
        bindingKey: "opening",
      },
      intentionalBlackRanges: [],
      intentionalSilenceRanges: [],
    },
    {
      id: "repair",
      label: "Narration check",
      body: "Every spoken line is checked against your approved script.",
      startFrame: 150,
      endFrame: 300,
      dependencyAssetIds: ["take_b_repair", "take_a_repair"],
      dependsOnSceneIds: ["opening"],
      narration: {
        // The approved line. The active take deliberately says something else,
        // so real transcription must detect the mismatch before delivery.
        expectedText: "Nightcut checks every spoken line against your approved script.",
        expectedSpeechRanges: [[150, 300]],
        activeAssetId: "take_b_repair",
        approvedAssetIds: ["take_b_repair", "take_a_repair"],
        bindingKey: "repair",
      },
      intentionalBlackRanges: [],
      intentionalSilenceRanges: [],
    },
    {
      id: "delivery",
      label: "Delivery",
      body: "Then the checked export, captions and report arrive.",
      startFrame: 300,
      endFrame: 450,
      dependencyAssetIds: ["take_a_delivery"],
      dependsOnSceneIds: [],
      narration: {
        expectedText: "Then the checked export, captions and verification report arrive.",
        expectedSpeechRanges: [[300, 450]],
        activeAssetId: "take_a_delivery",
        approvedAssetIds: ["take_a_delivery"],
        bindingKey: "delivery",
      },
      intentionalBlackRanges: [],
      intentionalSilenceRanges: [],
    },
  ],
};

const target = join(projectDir, "manifest.json");
await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`wrote ${target}`);
for (const a of assets) console.log(`  ${a.id.padEnd(20)} ${a.bytes.toString().padStart(8)} bytes  ${a.sha256.slice(0, 16)}...`);
