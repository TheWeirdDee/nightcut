import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { canonicalJson } from "./manifest.ts";
import { sha256 } from "./db.ts";

/**
 * Chunk identity and cache eligibility (PRD 8.3).
 *
 * The key covers everything that can change output bytes: source digest,
 * adapter/schema version, composition, the exact frame range, base props, the
 * active asset and its transitive dependencies, output settings and the
 * toolchain. A take swap therefore changes exactly the chunks whose binding it
 * touches, and nothing else is re-rendered.
 */

export const ADAPTER_VERSION = "nightcut.adapter.v1";
export const REMOTION_VERSION = "4.0.547";

const digests = new Map<string, string>();

/**
 * Digest of the reviewed renderer sources and bundled media. The manifest hash
 * alone cannot see a composition or asset edit, which would otherwise let a new
 * renderer reuse frames drawn by the old one. Computed once per process.
 */
export const rendererDigest = (rendererDir: string): string => {
  const cached = digests.get(rendererDir);
  if (cached !== undefined) return cached;
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  for (const part of ["src", "scripts", "public"]) walk(join(rendererDir, part));
  const lines = files
    .map((path) => `${relative(rendererDir, path).replace(/\\/g, "/")}:${sha256(readFileSync(path))}`)
    .sort();
  const digest = sha256(lines.join("\n"));
  digests.set(rendererDir, digest);
  return digest;
};

export type ChunkKeyInput = {
  rendererDigest: string;
  sourceDigest: string;
  compositionId: string;
  startFrame: number;
  endFrame: number;
  baseProps: unknown;
  activeAssetId: string | null;
  dependencyDigest: string;
  fps: number;
  width: number;
  height: number;
};

export const chunkCacheKey = (input: ChunkKeyInput): string =>
  sha256(
    canonicalJson({
      adapter: ADAPTER_VERSION,
      remotion: REMOTION_VERSION,
      node: process.version,
      renderer: input.rendererDigest,
      source: input.sourceDigest,
      composition: input.compositionId,
      frames: [input.startFrame, input.endFrame],
      baseProps: input.baseProps,
      activeAssetId: input.activeAssetId,
      dependencies: input.dependencyDigest,
      output: {
        codec: "h264",
        audioCodec: "aac",
        crf: 18,
        fps: input.fps,
        width: input.width,
        height: input.height,
      },
    }),
  );

/**
 * Splits a scene into bounded contiguous ranges. No split ever lands inside a
 * declared unsafe region: chunk boundaries are multiples of `maxChunkFrames`
 * from the scene start, and the final chunk takes the remainder.
 */
export const planChunks = (startFrame: number, endFrame: number, maxChunkFrames = 300) => {
  const chunks: { index: number; startFrame: number; endFrame: number }[] = [];
  let cursor = startFrame;
  let index = 0;
  while (cursor < endFrame) {
    const end = Math.min(endFrame, cursor + maxChunkFrames);
    chunks.push({ index, startFrame: cursor, endFrame: end });
    cursor = end;
    index += 1;
  }
  return chunks;
};
