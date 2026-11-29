import type { NightcutVideoProps, SceneProp } from "./NightcutVideo";

/**
 * Adapter contract (PRD 8.1).
 *
 * A reviewed, deterministic function that turns an approved manifest plan into
 * composition props. It may only resolve identifiers that the manifest already
 * declared; it never invents assets, paths or text, and it performs no I/O.
 *
 * It is pure ESM with no runtime imports so the bounded runner can execute it in
 * plain Node (type stripping) before a browser is started. That is what makes
 * approved-take validation part of the render path instead of an optional step.
 *
 * `narrationBindings` maps a scene's bindingKey to the approved asset ID that is
 * currently selected for that binding. Repair changes this map only, which is why
 * a take swap invalidates just the dependent ranges.
 */
export type NarrationBindings = Record<string, string>;

export type ScenePlanEntry = {
  id: string;
  label: string;
  body: string;
  startFrame: number;
  endFrame: number;
  bindingKey: string | null;
  approvedAssetIds: string[];
};

export type PropPlan = {
  baseProps: { title: string };
  scenePlan: ScenePlanEntry[];
  narrationBindings: NarrationBindings;
  /** Asset IDs the approved manifest declares. */
  declaredAssetIds: readonly string[];
};

export type PropRejectionCode =
  | "PLAN_INVALID"
  | "TAKE_UNBOUND"
  | "TAKE_NOT_APPROVED"
  | "TAKE_NOT_DECLARED"
  | "BINDING_UNKNOWN";

/**
 * A plan the approved manifest cannot produce. The runner turns this into a
 * `failed` event with classification `PROPS_REJECTED`, before any render work.
 */
export class PropsRejectedError extends Error {
  readonly code: PropRejectionCode;
  readonly sceneId: string | null;

  constructor(code: PropRejectionCode, message: string, sceneId: string | null = null) {
    super(message);
    this.name = "PropsRejectedError";
    this.code = code;
    this.sceneId = sceneId;
  }
}

const rejectPlan = (message: string): never => {
  throw new PropsRejectedError("PLAN_INVALID", message);
};

const assertPlanShape = (plan: PropPlan): void => {
  if (typeof plan !== "object" || plan === null) rejectPlan("plan must be an object");
  if (typeof plan.baseProps?.title !== "string" || plan.baseProps.title.trim() === "") {
    rejectPlan("plan.baseProps.title must be a non-empty string");
  }
  if (!Array.isArray(plan.scenePlan) || plan.scenePlan.length === 0) {
    rejectPlan("plan.scenePlan must be a non-empty array");
  }
  if (typeof plan.narrationBindings !== "object" || plan.narrationBindings === null) {
    rejectPlan("plan.narrationBindings must be an object");
  }
  if (!Array.isArray(plan.declaredAssetIds)) {
    rejectPlan("plan.declaredAssetIds must be an array");
  }

  const seen = new Set<string>();
  for (const scene of plan.scenePlan) {
    if (typeof scene?.id !== "string" || scene.id === "") rejectPlan("every scene needs a non-empty id");
    if (seen.has(scene.id)) rejectPlan(`duplicate scene id "${scene.id}"`);
    seen.add(scene.id);
    if (typeof scene.label !== "string" || scene.label === "") {
      rejectPlan(`scene "${scene.id}" needs a non-empty label`);
    }
    if (typeof scene.body !== "string") rejectPlan(`scene "${scene.id}" needs a body string`);
    if (!Number.isInteger(scene.startFrame) || !Number.isInteger(scene.endFrame)) {
      rejectPlan(`scene "${scene.id}" frames must be integers`);
    }
    if (scene.endFrame <= scene.startFrame) {
      rejectPlan(`scene "${scene.id}" must end after it starts`);
    }
    if (scene.bindingKey !== null && (typeof scene.bindingKey !== "string" || scene.bindingKey === "")) {
      rejectPlan(`scene "${scene.id}" bindingKey must be a non-empty string or null`);
    }
    if (!Array.isArray(scene.approvedAssetIds)) {
      rejectPlan(`scene "${scene.id}" approvedAssetIds must be an array`);
    }
    if (scene.bindingKey !== null && scene.approvedAssetIds.length === 0) {
      rejectPlan(`scene "${scene.id}" has a bindingKey but no approved takes`);
    }
  }
};

export function buildProps(plan: PropPlan): NightcutVideoProps {
  assertPlanShape(plan);

  const bindingKeys = new Set(
    plan.scenePlan
      .map((scene) => scene.bindingKey)
      .filter((key): key is string => key !== null),
  );

  for (const key of Object.keys(plan.narrationBindings)) {
    if (!bindingKeys.has(key)) {
      throw new PropsRejectedError(
        "BINDING_UNKNOWN",
        `Binding "${key}" is selected but no scene declares that bindingKey.`,
      );
    }
  }

  const declared = new Set(plan.declaredAssetIds);
  const usedBindings = new Set<string>();

  const scenes: SceneProp[] = plan.scenePlan.map((scene) => {
    let narrationAssetId: string | null = null;

    if (scene.bindingKey !== null) {
      const activeAssetId = plan.narrationBindings[scene.bindingKey];
      if (!activeAssetId) {
        throw new PropsRejectedError(
          "TAKE_UNBOUND",
          `No approved take selected for binding "${scene.bindingKey}" (scene "${scene.id}").`,
          scene.id,
        );
      }
      if (!scene.approvedAssetIds.includes(activeAssetId)) {
        throw new PropsRejectedError(
          "TAKE_NOT_APPROVED",
          `Take "${activeAssetId}" is not approved for binding "${scene.bindingKey}" (scene "${scene.id}").`,
          scene.id,
        );
      }
      if (!declared.has(activeAssetId)) {
        throw new PropsRejectedError(
          "TAKE_NOT_DECLARED",
          `Take "${activeAssetId}" is selected for binding "${scene.bindingKey}" but the manifest does not declare it.`,
          scene.id,
        );
      }
      usedBindings.add(scene.bindingKey);
      narrationAssetId = activeAssetId;
    }

    return {
      id: scene.id,
      label: scene.label,
      body: scene.body,
      startFrame: scene.startFrame,
      endFrame: scene.endFrame,
      narrationAssetId,
    };
  });

  return { title: plan.baseProps.title, scenes };
}
