import type { SceneProp } from "./NightcutVideo";

/**
 * The closed set of approved narration assets.
 *
 * These are imported through the Bundler, so the renderer can only ever play an
 * asset that exists at build time. The manifest may reference these IDs; it can
 * never introduce a new path. This is the enforcement point for "approved assets
 * only" in the adapter contract (PRD 8.1).
 */
import takeAOpening from "../public/audio/take_a_opening.wav";
import takeARepair from "../public/audio/take_a_repair.wav";
import takeBRepair from "../public/audio/take_b_repair.wav";
import takeADelivery from "../public/audio/take_a_delivery.wav";

export const NARRATION_ASSETS: Record<string, string> = {
  take_a_opening: takeAOpening,
  take_a_repair: takeARepair,
  take_b_repair: takeBRepair,
  take_a_delivery: takeADelivery,
};

export const SAMPLE_BASE_PROPS = {
  title: "Nightcut / Hacksgiving sample",
} as const;

export const SAMPLE_SCENES: SceneProp[] = [
  {
    id: "opening",
    label: "Handoff",
    body: "Hand over the project. Walk away.",
    startFrame: 0,
    endFrame: 150,
    narrationAssetId: "take_a_opening",
  },
  {
    id: "repair",
    label: "Narration check",
    body: "Every spoken line is checked against your approved script.",
    startFrame: 150,
    endFrame: 300,
    narrationAssetId: "take_b_repair",
  },
  {
    id: "delivery",
    label: "Delivery",
    body: "Then the checked export, captions and report arrive.",
    startFrame: 300,
    endFrame: 450,
    narrationAssetId: "take_a_delivery",
  },
];
