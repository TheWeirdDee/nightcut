import type { NightcutConfig } from "./config.ts";

/**
 * Project manifest v1 (PRD 8.1).
 *
 * JSON Schema is the published contract; this is the semantic validator the
 * schema cannot express: frame coverage, dependency graph, approved-take
 * membership and asset reference integrity. It returns every problem at once so
 * the UI can list what is wrong instead of failing one item per attempt.
 */

export type ManifestAsset = {
  id: string;
  path: string;
  kind: "video" | "image" | "audio" | "narration" | "font" | "subtitle";
  sha256: string;
  bytes: number;
};

export type ManifestNarration = {
  expectedText: string;
  expectedSpeechRanges: [number, number][];
  activeAssetId: string;
  approvedAssetIds: string[];
  bindingKey: string;
};

export type ManifestScene = {
  id: string;
  label: string;
  body: string;
  startFrame: number;
  endFrame: number;
  dependencyAssetIds: string[];
  dependsOnSceneIds?: string[];
  narration: ManifestNarration | null;
  intentionalBlackRanges?: [number, number][];
  intentionalSilenceRanges?: [number, number][];
};

export type ProjectManifest = {
  schemaVersion: 1;
  name: string;
  registeredSourceId: string;
  compositionId: string;
  fps: number;
  width: number;
  height: number;
  durationFrames: number;
  language: "en";
  baseProps?: { title?: string };
  assets: ManifestAsset[];
  scenes: ManifestScene[];
};

export type ManifestIssue = { path: string; message: string };

const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const SHA = /^[a-f0-9]{64}$/;
const RELATIVE_PATH = /^(?!\/)(?!.*\.\.)(?!.*\\)[A-Za-z0-9._/-]+$/;
const KINDS = ["video", "image", "audio", "narration", "font", "subtitle"] as const;
const SIZES: [number, number][] = [
  [1280, 720],
  [1920, 1080],
  [720, 1280],
  [1080, 1920],
];

const isInt = (value: unknown, min = 0): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFrameRange = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 2 && isInt(value[0]) && isInt(value[1]) && value[1] > value[0];

const unknownKeys = (value: Record<string, unknown>, allowed: string[]): string[] =>
  Object.keys(value).filter((key) => !allowed.includes(key));

export const validateManifest = (input: unknown): { issues: ManifestIssue[]; manifest: ProjectManifest | null } => {
  const issues: ManifestIssue[] = [];
  const fail = (path: string, message: string) => issues.push({ path, message });

  if (!isRecord(input)) {
    return { issues: [{ path: "", message: "Manifest must be a JSON object." }], manifest: null };
  }

  for (const key of unknownKeys(input, [
    "schemaVersion",
    "name",
    "registeredSourceId",
    "compositionId",
    "fps",
    "width",
    "height",
    "durationFrames",
    "language",
    "baseProps",
    "assets",
    "scenes",
  ])) {
    fail(key, `Unknown top-level property "${key}".`);
  }

  if (input.schemaVersion !== 1) fail("schemaVersion", "schemaVersion must be 1.");
  if (typeof input.name !== "string" || input.name.length === 0 || input.name.length > 120) {
    fail("name", "name must be 1-120 characters.");
  }
  if (typeof input.registeredSourceId !== "string" || !ID.test(input.registeredSourceId)) {
    fail("registeredSourceId", "registeredSourceId must match [a-zA-Z0-9_-]{1,64}.");
  }
  if (typeof input.compositionId !== "string" || input.compositionId.length === 0) {
    fail("compositionId", "compositionId is required.");
  }
  if (![24, 25, 30, 60].includes(input.fps as number)) fail("fps", "fps must be 24, 25, 30 or 60.");
  if (!SIZES.some(([w, h]) => w === input.width && h === input.height)) {
    fail("width/height", "Resolution must be 1280x720, 1920x1080, 720x1280 or 1080x1920.");
  }
  if (!isInt(input.durationFrames, 1)) fail("durationFrames", "durationFrames must be a positive integer.");
  if (input.language !== "en") fail("language", "The supported locale is \"en\".");
  if (
    input.baseProps !== undefined &&
    (!isRecord(input.baseProps) || (input.baseProps.title !== undefined && typeof input.baseProps.title !== "string"))
  ) {
    fail("baseProps", "baseProps must be an object whose title, when present, is text.");
  }

  const assets = Array.isArray(input.assets) ? input.assets : null;
  if (!assets) fail("assets", "assets must be an array.");
  const assetIds = new Set<string>();
  const assetById = new Map<string, ManifestAsset>();
  if (assets) {
    if (assets.length > 200) fail("assets", "At most 200 assets are supported.");
    assets.forEach((asset, index) => {
      const path = `assets[${index}]`;
      if (!isRecord(asset)) return fail(path, "Asset must be an object.");
      for (const key of unknownKeys(asset, ["id", "path", "kind", "sha256", "bytes"])) {
        fail(`${path}.${key}`, `Unknown property "${key}".`);
      }
      if (typeof asset.id !== "string" || !ID.test(asset.id)) fail(`${path}.id`, "Asset id must match [a-zA-Z0-9_-]{1,64}.");
      else if (assetIds.has(asset.id)) fail(`${path}.id`, `Duplicate asset id "${asset.id}".`);
      else assetIds.add(asset.id);
      if (typeof asset.path !== "string" || !RELATIVE_PATH.test(asset.path)) {
        fail(`${path}.path`, "Asset path must be a normalized relative POSIX path.");
      }
      if (!KINDS.includes(asset.kind as (typeof KINDS)[number])) fail(`${path}.kind`, "Unsupported asset kind.");
      if (typeof asset.sha256 !== "string" || !SHA.test(asset.sha256)) fail(`${path}.sha256`, "sha256 must be 64 lowercase hex characters.");
      if (!isInt(asset.bytes, 1) || (asset.bytes as number) > 1_073_741_824) fail(`${path}.bytes`, "bytes must be 1..1 GiB.");
      if (issues.length === 0 || !issues.some((issue) => issue.path.startsWith(path))) {
        assetById.set(asset.id as string, asset as unknown as ManifestAsset);
      }
    });
  }

  const scenes = Array.isArray(input.scenes) ? input.scenes : null;
  if (!scenes) fail("scenes", "scenes must be an array.");
  const sceneIds = new Set<string>();
  const sceneList: ManifestScene[] = [];
  const bindingKeys = new Set<string>();
  if (scenes) {
    if (scenes.length === 0 || scenes.length > 100) fail("scenes", "1-100 scenes are supported.");
    scenes.forEach((scene, index) => {
      const path = `scenes[${index}]`;
      if (!isRecord(scene)) return fail(path, "Scene must be an object.");
      for (const key of unknownKeys(scene, [
        "id",
        "label",
        "body",
        "startFrame",
        "endFrame",
        "dependencyAssetIds",
        "dependsOnSceneIds",
        "narration",
        "intentionalBlackRanges",
        "intentionalSilenceRanges",
      ])) {
        fail(`${path}.${key}`, `Unknown property "${key}".`);
      }
      if (typeof scene.id !== "string" || !ID.test(scene.id)) fail(`${path}.id`, "Scene id must match [a-zA-Z0-9_-]{1,64}.");
      else if (sceneIds.has(scene.id)) fail(`${path}.id`, `Duplicate scene id "${scene.id}".`);
      else sceneIds.add(scene.id);
      if (typeof scene.label !== "string" || scene.label.length === 0) fail(`${path}.label`, "Scene label is required.");
      if (typeof scene.body !== "string" || scene.body.length === 0 || scene.body.length > 400) {
        fail(`${path}.body`, "Scene body must be 1-400 characters of on-screen copy.");
      }
      if (!isInt(scene.startFrame) || !isInt(scene.endFrame)) fail(`${path}.frames`, "Scene frames must be non-negative integers.");
      else if ((scene.endFrame as number) <= (scene.startFrame as number)) fail(`${path}.frames`, "Scene must end after it starts.");

      const deps = Array.isArray(scene.dependencyAssetIds) ? scene.dependencyAssetIds : null;
      if (!deps) fail(`${path}.dependencyAssetIds`, "dependencyAssetIds must be an array.");
      for (const dep of deps ?? []) {
        if (typeof dep !== "string" || !assetIds.has(dep)) {
          fail(`${path}.dependencyAssetIds`, `Unknown asset reference "${String(dep)}".`);
        }
      }

      if (scene.narration !== null && scene.narration !== undefined) {
        const narration = scene.narration;
        const nPath = `${path}.narration`;
        if (!isRecord(narration)) {
          fail(nPath, "narration must be an object or null.");
        } else {
          for (const key of unknownKeys(narration, [
            "expectedText",
            "expectedSpeechRanges",
            "activeAssetId",
            "approvedAssetIds",
            "bindingKey",
          ])) {
            fail(`${nPath}.${key}`, `Unknown property "${key}".`);
          }
          if (typeof narration.expectedText !== "string" || narration.expectedText.trim() === "") {
            fail(`${nPath}.expectedText`, "Approved script text is required.");
          }
          if (typeof narration.bindingKey !== "string" || !ID.test(narration.bindingKey)) {
            fail(`${nPath}.bindingKey`, "bindingKey must match [a-zA-Z0-9_-]{1,64}.");
          } else if (bindingKeys.has(narration.bindingKey)) {
            // One binding selects one take, so two scenes cannot share a key.
            fail(`${nPath}.bindingKey`, `Duplicate bindingKey "${narration.bindingKey}".`);
          } else bindingKeys.add(narration.bindingKey);
          const approved = Array.isArray(narration.approvedAssetIds) ? narration.approvedAssetIds : null;
          if (!approved || approved.length === 0 || approved.length > 3) {
            fail(`${nPath}.approvedAssetIds`, "1-3 approved takes are supported.");
          }
          for (const id of approved ?? []) {
            if (typeof id !== "string" || !assetById.has(id)) fail(`${nPath}.approvedAssetIds`, `Unknown take "${String(id)}".`);
            if (deps && !deps.includes(id)) {
              fail(`${nPath}.approvedAssetIds`, `Approved take "${String(id)}" must also be in dependencyAssetIds.`);
            }
          }
          if (typeof narration.activeAssetId !== "string" || !(approved ?? []).includes(narration.activeAssetId)) {
            fail(`${nPath}.activeAssetId`, "activeAssetId must be one of approvedAssetIds.");
          }
          if (!Array.isArray(narration.expectedSpeechRanges) || narration.expectedSpeechRanges.length === 0) {
            fail(`${nPath}.expectedSpeechRanges`, "At least one expected speech range is required.");
          } else if (!narration.expectedSpeechRanges.every(isFrameRange)) {
            fail(`${nPath}.expectedSpeechRanges`, "Each range must be [startFrame, endFrame] with end after start.");
          }
        }
      }
      for (const field of ["intentionalBlackRanges", "intentionalSilenceRanges"] as const) {
        const ranges = scene[field];
        if (ranges !== undefined && (!Array.isArray(ranges) || !ranges.every(isFrameRange))) {
          fail(`${path}.${field}`, "Each range must be [startFrame, endFrame] with end after start.");
        }
      }
      if (scene.dependsOnSceneIds !== undefined && !Array.isArray(scene.dependsOnSceneIds)) {
        fail(`${path}.dependsOnSceneIds`, "dependsOnSceneIds must be an array.");
      }
      sceneList.push(scene as unknown as ManifestScene);
    });

    sceneList.forEach((scene, index) => {
      if (!Array.isArray(scene.dependsOnSceneIds)) return;
      for (const dependency of scene.dependsOnSceneIds) {
        if (!sceneIds.has(dependency) || dependency === scene.id) {
          fail(`scenes[${index}].dependsOnSceneIds`, `Unknown scene reference "${String(dependency)}".`);
        }
      }
    });

    const ordered = [...sceneList]
      .filter((scene) => isInt(scene.startFrame) && isInt(scene.endFrame))
      .sort((a, b) => a.startFrame - b.startFrame);
    let cursor = 0;
    for (const scene of ordered) {
      if (scene.startFrame !== cursor) {
        fail(
          "scenes",
          `Frame coverage gap or overlap at frame ${Math.min(cursor, scene.startFrame)} (scene "${scene.id}" starts at ${scene.startFrame}).`,
        );
        break;
      }
      cursor = scene.endFrame;
    }
    if (ordered.length > 0 && isInt(input.durationFrames) && cursor !== input.durationFrames) {
      fail("durationFrames", `Scenes cover ${cursor} frames but durationFrames is ${String(input.durationFrames)}.`);
    }
  }

  const manifest = issues.length === 0 ? (input as unknown as ProjectManifest) : null;
  return { issues, manifest };
};

/** Deterministic JSON: sorted keys, no whitespace. RFC 8785-style for plain JSON data. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
};

export const durationLimits = (manifest: ProjectManifest, config: NightcutConfig) => {
  const seconds = manifest.durationFrames / manifest.fps;
  return {
    seconds,
    withinSupported: seconds >= 5 && seconds <= 20 * 60,
    withinJobBudget: seconds <= config.limits.maxJobMinutes * 60,
  };
};
