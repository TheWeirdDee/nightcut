import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJson, validateManifest } from "../src/manifest.ts";
import { chunkCacheKey } from "../src/cache.ts";

const sample = JSON.parse(
  readFileSync(join(process.cwd(), "examples", "sample-project", "manifest.json"), "utf8"),
) as Record<string, unknown>;

const clone = () => JSON.parse(JSON.stringify(sample)) as Record<string, unknown>;

test("the bundled sample manifest is valid", () => {
  const { issues, manifest } = validateManifest(sample);
  assert.deepEqual(issues, []);
  assert.ok(manifest);
  assert.equal(manifest?.durationFrames, 450);
  assert.equal(manifest?.scenes.length, 3);
});

test("scenes must cover every frame exactly once", () => {
  const broken = clone();
  const scenes = broken.scenes as Record<string, unknown>[];
  scenes[1]!.startFrame = 160;
  const { issues } = validateManifest(broken);
  assert.ok(issues.some((issue) => issue.message.includes("Frame coverage")));
});

test("duplicate scene ids are rejected", () => {
  const broken = clone();
  const scenes = broken.scenes as Record<string, unknown>[];
  scenes[2]!.id = scenes[0]!.id;
  const { issues } = validateManifest(broken);
  assert.ok(issues.some((issue) => issue.message.includes("Duplicate scene id")));
});

test("asset paths cannot traverse", () => {
  const broken = clone();
  const assets = broken.assets as Record<string, unknown>[];
  assets[0]!.path = "../secrets/key";
  const { issues } = validateManifest(broken);
  assert.ok(issues.some((issue) => issue.message.includes("relative POSIX path")));
});

test("the active take must be one of the approved takes", () => {
  const broken = clone();
  const scenes = broken.scenes as Record<string, unknown>[];
  (scenes[1]!.narration as Record<string, unknown>).activeAssetId = "take_c_ghost";
  const { issues } = validateManifest(broken);
  assert.ok(issues.some((issue) => issue.message.includes("activeAssetId must be one of approvedAssetIds")));
});

test("an unknown property is rejected rather than ignored", () => {
  const broken = clone();
  broken.arbitraryCommand = "curl http://example.com";
  const { issues } = validateManifest(broken);
  assert.ok(issues.some((issue) => issue.message.includes("Unknown top-level property")));
});

test("canonical JSON is stable and key-ordered", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
});

test("chunk keys change with the active take and stay stable otherwise", () => {
  const base = {
    rendererDigest: "r".repeat(64),
    sourceDigest: "a".repeat(64),
    compositionId: "Nightcut",
    startFrame: 150,
    endFrame: 300,
    baseProps: { title: "Sample" },
    activeAssetId: "take_b_repair",
    dependencyDigest: "b".repeat(64),
    fps: 30,
    width: 1280,
    height: 720,
  };
  const first = chunkCacheKey(base);
  const again = chunkCacheKey({ ...base });
  const swapped = chunkCacheKey({ ...base, activeAssetId: "take_a_repair" });
  assert.equal(first, again);
  assert.notEqual(first, swapped);
  assert.match(first, /^[a-f0-9]{64}$/);
});
