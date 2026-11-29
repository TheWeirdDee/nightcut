import assert from "node:assert/strict";
import { test } from "node:test";
import { proposeRepair, validateDecision, type DecisionContext, type RepairEvidence } from "../src/repair.ts";
import type { OllamaClient } from "../../../packages/gateway/src/ollama.ts";

/**
 * Decision validation tests. The model replies in `proposeRepair` tests are
 * clearly labelled local fixtures shaped like an Ollama /api/chat response. No
 * test here is evidence of a real model call; the live call is blocked on
 * account credits and is reported separately.
 */

const context: DecisionContext = {
  jobId: "job_1",
  generation: 2,
  failureId: "fnd_1",
  sceneId: "repair",
  bindingKey: "repair",
  approvedAssetIds: ["take_b_repair", "take_a_repair"],
  activeAssetId: "take_b_repair",
  chunkIds: ["job_1:repair:0"],
  currentConcurrency: 1,
  remainingAttempts: 2,
  allowedActions: ["USE_APPROVED_TAKE", "REQUEST_INPUT", "STOP_FAILED", "RETRY_CHUNK"],
};

const decision = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  action: "USE_APPROVED_TAKE",
  jobId: "job_1",
  generation: 2,
  failureId: "fnd_1",
  targetId: "repair",
  args: { bindingKey: "repair", assetId: "take_a_repair" },
  evidenceIds: ["fnd_1"],
  summary: "The rendered take differs from the approved narration; use the other approved take.",
  ...overrides,
});

test("a well-formed approved-take decision is accepted", () => {
  const result = validateDecision(decision(), context);
  assert.equal(result.ok, true);
});

test("a take outside the approved list is rejected", () => {
  const result = validateDecision(decision({ args: { bindingKey: "repair", assetId: "take_c_ghost" } }), context);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("approved takes")));
});

test("the active take cannot be selected again", () => {
  const result = validateDecision(decision({ args: { bindingKey: "repair", assetId: "take_b_repair" } }), context);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("already the active take")));
});

test("unknown fields and unknown actions are rejected", () => {
  const withField = validateDecision(decision({ command: "rm -rf /" }), context);
  assert.equal(withField.ok, false);
  assert.ok(withField.errors.some((error) => error.includes('Unknown field "command"')));

  const withAction = validateDecision(decision({ action: "RUN_SHELL" }), context);
  assert.equal(withAction.ok, false);
  assert.ok(withAction.errors.some((error) => error.includes("allowed catalogue")));
});

test("a stale generation or a different job is rejected", () => {
  const stale = validateDecision(decision({ generation: 1 }), context);
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.some((error) => error.includes("generation")));

  const wrongJob = validateDecision(decision({ jobId: "job_2" }), context);
  assert.equal(wrongJob.ok, false);
});

test("an action outside the permitted set for this failure is rejected", () => {
  const result = validateDecision(decision({ action: "REGENERATE_CAPTIONS", targetId: null, args: {} }), context);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("not permitted for this failure")));
});

test("oversized decisions are rejected", () => {
  const result = validateDecision(decision({ summary: "x".repeat(9000) }), context);
  assert.equal(result.ok, false);
});

const fixtureClient = (replies: string[]): OllamaClient => {
  let index = 0;
  return {
    listModels: async () => [],
    chat: async () => ({
      model: "fixture-model",
      content: replies[Math.min(index++, replies.length - 1)]!,
      done: true,
      doneReason: "stop",
      totalDurationMs: 10,
      evalCount: 20,
      raw: {},
    }),
    chatJson: async () => {
      throw new Error("not used");
    },
  } as unknown as OllamaClient;
};

const evidence: RepairEvidence = {
  jobId: "job_1",
  generation: 2,
  failureId: "fnd_1",
  failureCode: "NARRATION_MISMATCH",
  sceneId: "repair",
  sceneLabel: "Narration check",
  bindingKey: "repair",
  activeAssetId: "take_b_repair",
  approvedAssetIds: ["take_b_repair", "take_a_repair"],
  expectedText: "Nightcut checks every spoken line against your approved script.",
  heardText: "AssemblyAI ignores the narration and delivers the file anyway.",
  wer: 0.9,
  substitutions: 8,
  missingTerms: [],
  chunkIds: [],
  remainingAttempts: 0,
  currentConcurrency: 1,
  logExcerpt: ["expected: …", "heard: …"],
  allowedActions: ["USE_APPROVED_TAKE", "REQUEST_INPUT", "STOP_FAILED"],
};

test("a fenced JSON reply from the labelled fixture is extracted and validated", async () => {
  const reply = "```json\n" + JSON.stringify(decision()) + "\n```";
  const outcome = await proposeRepair(fixtureClient([reply]), "fixture-model", evidence, context);
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.proposal.decision.action, "USE_APPROVED_TAKE");
});

test("an invalid first reply gets exactly one corrective reprompt", async () => {
  const outcome = await proposeRepair(
    fixtureClient(["I would retry the chunk.", JSON.stringify(decision())]),
    "fixture-model",
    evidence,
    context,
  );
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.proposal.attempts, 2);
});

test("two invalid replies stop as INVALID_OUTPUT instead of looping", async () => {
  const outcome = await proposeRepair(fixtureClient(["not json", "still not json"]), "fixture-model", evidence, context);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.reason, "INVALID_OUTPUT");
});

test("a payment-required gateway failure is reported as MODEL_UNAVAILABLE", async () => {
  const failing = {
    listModels: async () => [],
    chat: async () => {
      const error = new Error("ollama gateway returned HTTP 402 for POST /api/chat") as Error & { status: number; bodyText: string };
      error.status = 402;
      error.bodyText = '{"error":"Add usage credits or subscribe"}';
      throw error;
    },
    chatJson: async () => {
      throw new Error("not used");
    },
  } as unknown as OllamaClient;
  const outcome = await proposeRepair(failing, "fixture-model", evidence, context);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.reason, "MODEL_UNAVAILABLE");
    assert.equal(outcome.status, 402);
  }
});
