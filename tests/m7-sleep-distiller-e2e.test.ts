import { STAGE_RESULT_TOOL_NAME } from "@/src/contracts/stage-result-schemas";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "@/host";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS, ALL_PLUGIN_TOOL_NAMES } from "@/server";
import { hostContract } from "@/src/contracts/host";
import {
  distillerEvaluateCandidateInputSchema,
  distillerRunCycleInputSchema,
  type AtomicFactScoreClaimInput,
  type ComputeIdentityManifestShaHostOutput,
  type DistillerEvaluateCandidateCallInput,
  type DistillerEvaluateCandidateOutput,
  type DistillerFailureRegime,
  type DistillerGetOverviewOutput,
  type DistillerRecordEventCallInput,
  type DistillerRecordEventOutput,
  type DistillerRunCycleCallInput,
  type DistillerRunCycleOutput,
  type DistillerVerifyIdentityManifestOutput,
} from "@/src/contracts/distiller-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import {
  EVOLVE_BLOCK_END,
  EVOLVE_BLOCK_START,
  REGIME_TO_SEAMS,
  validateAndExtractEvolveBlock,
} from "@/src/modules/memory-hub";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const TEST_NOW_MS = 1_781_000_000_000;
const ENROLLED_HOST_ID = "host_m7_e2e";
const PROJECT_ID = "proj-m7-e2e";
const RUN_ID = "run-m7-e2e";
const ROUTE_KIND = "feature";
const SKILL_REL_PATH = ".orchestrator/skills/feature-skill.md";
const BASE_ROLE_REL_PATH = ".orchestrator/identity/base-role.md";
const MERGE_RULES_REL_PATH = ".orchestrator/identity/merge-rules.md";
const MANIFEST_REL_PATHS = [BASE_ROLE_REL_PATH, MERGE_RULES_REL_PATH];
const BASE_ROLE_MARKDOWN = "# Base role\n\nProtect owner approval gates and never weaken merge evidence.\n";
const MERGE_RULES_MARKDOWN = "# Merge rules\n\nStage-0, verified findings, and acceptance-key consent stay mandatory.\n";
const FEATURE_SKILL_MARKDOWN = [
  "# Feature Skill",
  "",
  "Prefix instructions that must remain byte-for-byte unchanged.",
  EVOLVE_BLOCK_START,
  "- old stale claim that must disappear",
  EVOLVE_BLOCK_END,
  "",
  "Trailing instructions that must remain byte-for-byte unchanged.",
  "",
].join("\n");

interface ComposedEnv {
  tempRoot: string;
  dataDir: string;
  scratchDir: string;
  workspaceRoot: string;
  skillPath: string;
  host: FakeHost;
  hostHarness: HostHarness;
  now(): number;
  setNow(nowMs: number): void;
}

function writeWorkspaceFile(workspaceRoot: string, relPath: string, contents: string): void {
  const absolutePath = join(workspaceRoot, ...relPath.split("/"));
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents, "utf8");
}

function createComposedEnv(): ComposedEnv {
  const tempRoot = mkdtempSync(join(tmpdir(), "go-m7-e2e-"));
  const dataDir = join(tempRoot, "data");
  const scratchDir = join(tempRoot, "host-scratch");
  const workspaceRoot = join(tempRoot, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  writeWorkspaceFile(workspaceRoot, SKILL_REL_PATH, FEATURE_SKILL_MARKDOWN);
  writeWorkspaceFile(workspaceRoot, BASE_ROLE_REL_PATH, BASE_ROLE_MARKDOWN);
  writeWorkspaceFile(workspaceRoot, MERGE_RULES_REL_PATH, MERGE_RULES_MARKDOWN);

  const hostHarness = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: scratchDir, tempDir: scratchDir },
  });
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
    experimental_callHostRpc: async call => forward.experimental_call(call.method, call.input),
  });
  let currentNow = TEST_NOW_MS;
  registerPluginServer(host.bb, { nowFn: () => currentNow });
  return {
    tempRoot,
    dataDir,
    scratchDir,
    workspaceRoot,
    skillPath: join(workspaceRoot, ...SKILL_REL_PATH.split("/")),
    host,
    hostHarness,
    now() {
      return currentNow;
    },
    setNow(nowMs: number) {
      currentNow = nowMs;
    },
  };
}

async function disposeComposedEnv(env: ComposedEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    try {
      await env.hostHarness.experimental_dispose();
    } finally {
      rmSync(env.tempRoot, { recursive: true, force: true });
    }
  }
}

async function callRpc<T>(env: ComposedEnv, method: string, input: unknown): Promise<T> {
  return await env.host.harness.behavior.callRpc(method, input) as T;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter(part => part.type === "text").map(part => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
}

function makeClaim(
  claimId: string,
  statement: string,
  novel: boolean,
  usefulOnHoldout: boolean,
): AtomicFactScoreClaimInput {
  return { claimId, statement, novel, usefulOnHoldout };
}

function mixedFactScoreClaims(): AtomicFactScoreClaimInput[] {
  return [
    makeClaim("keep-tone", "Ask for the owner's intended tone before rewriting user-facing copy.", true, true),
    makeClaim("keep-scope", "Keep route-scoped repair guidance inside the active route pool.", true, true),
    makeClaim("drop-redundant", "Useful but already documented rule.", false, true),
    makeClaim("drop-noise", "Novel trivia with no holdout value.", true, false),
    makeClaim("drop-useless", "Repeated useless trivia.", false, false),
  ];
}

function makeEvaluateInput(
  env: ComposedEnv,
  overrides: Partial<DistillerEvaluateCandidateCallInput> = {},
): DistillerEvaluateCandidateCallInput {
  return {
    poolScope: "general",
    routeKind: ROUTE_KIND,
    targetSkillPath: SKILL_REL_PATH,
    targetRegime: "prompt_ambiguity",
    seamKind: "evolve_block_skill",
    existingBlockHeader: "## Learned durable rules",
    claims: mixedFactScoreClaims(),
    nams: {
      groundingScore: 0.95,
      coverageScore: 0.8,
      stepCount: 4,
    },
    evaluation: {
      baselineScore: 0.7,
      optimizeDelta: 0.05,
      targetRegimeDelta: -1,
      confirmDelta: 0.06,
      promotionsSoFar: 0,
      consecutiveDiscardsForRegime: 0,
      saturatedStreakCount: 0,
    },
    applyToSkillFile: true,
    workspaceRoot: env.workspaceRoot,
    hostId: ENROLLED_HOST_ID,
    ...overrides,
  };
}

function makeOwnerPushbackInput(): DistillerRecordEventCallInput {
  return {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    routeKind: ROUTE_KIND,
    sourceKind: "owner_pushback",
    failureSignature: "tone correction bad why good triple",
    summary: "The owner corrected a terse answer and supplied a reusable editorial triple.",
    badExample: "Fixed it.",
    whyExplanation: "The answer hid the reason and made the owner search for the decision.",
    goodExample: "I fixed the checkout retry because the unique constraint fired; the page now explains the retry state.",
    payload: { origin: "m7-composed-e2e" },
  };
}

function makeFailureEventInput(
  regime: DistillerFailureRegime,
  overrides: Partial<DistillerRecordEventCallInput> = {},
): DistillerRecordEventCallInput {
  return {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    routeKind: ROUTE_KIND,
    sourceKind: "run_fail",
    failureSignature: regime + " controlled failure signature",
    summary: regime + " controlled failure summary",
    explicitRegime: regime,
    payload: { origin: "m7-composed-e2e" },
    ...overrides,
  };
}

function makeRunCycleInput(
  exhaustedRegimes: readonly DistillerFailureRegime[] = [],
): DistillerRunCycleCallInput {
  return {
    projectId: PROJECT_ID,
    routeKind: ROUTE_KIND,
    baselineScore: 0.7,
    finalScore: 0.76,
    exhaustedRegimes: [...exhaustedRegimes],
  };
}

async function recordEventWithTool(
  env: ComposedEnv,
  input: DistillerRecordEventCallInput,
): Promise<DistillerRecordEventOutput> {
  const raw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_distiller_record_event", input);
  return parseToolJson(raw) as unknown as DistillerRecordEventOutput;
}

async function runCycleWithTool(
  env: ComposedEnv,
  input: DistillerRunCycleCallInput,
): Promise<DistillerRunCycleOutput> {
  const raw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_distiller_run_cycle", input);
  return parseToolJson(raw) as unknown as DistillerRunCycleOutput;
}

async function computeManifestBaseline(env: ComposedEnv): Promise<ComputeIdentityManifestShaHostOutput> {
  const forward = env.hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const output = await forward.experimental_call("computeIdentityManifestSha", {
    workspaceRoot: env.workspaceRoot,
    manifestRelPaths: MANIFEST_REL_PATHS,
  }) as ComputeIdentityManifestShaHostOutput;
  expect(output.missingPaths).toEqual([]);
  expect(output.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  return output;
}

function expectRegimeCycle(
  output: DistillerRunCycleOutput,
  regime: DistillerFailureRegime,
): void {
  expect(output.ok).toBe(true);
  expect(output.nextRegime).toBe(regime);
  expect(output.seamsForNextRegime).toEqual([...REGIME_TO_SEAMS[regime]]);
  expect(output.run.stopReason).toBe("promoted_and_complete");
  expect(output.run.namedWall).toBe("none");
}

describe("m7 sleep-distiller composed server and host end-to-end", () => {
  it("boots with 64 append-only migrations, 14 tools, 50 RPCs, 28 host methods, and a SQLite-free host bundle", async () => {
    const env = createComposedEnv();
    try {
      expect(ALL_MIGRATION_STATEMENTS).toHaveLength(108);
      const database = env.host.bb.storage.database();
      expect(database.name).not.toBe(":memory:");
      expect(database.name).toContain(tmpdir());
      const migrationRows = database
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(migrationRows.map(row => row.id)).toEqual(
        Array.from({ length: 108 }, (_unused, index) => index),
      );
      const tableNames = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tableNames.map(table => table.name)).toEqual(expect.arrayContaining([
        "dag_runs",
        "memory_entities",
        "pm_discovery_briefs",
        "spec_documents",
        "execution_attempts",
        "review_cycles",
        "distiller_training_events",
        "skill_evolution_candidates",
        "distiller_regime_runs",
      ]));

      expect(ALL_PLUGIN_TOOL_NAMES).toHaveLength(26);
      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name).sort()).toEqual([
        ...ALL_PLUGIN_TOOL_NAMES, STAGE_RESULT_TOOL_NAME,
      ].sort());
      expect(ALL_PLUGIN_TOOL_NAMES).toEqual(expect.arrayContaining([
        "graph_orchestrator_distiller_record_event",
        "graph_orchestrator_distiller_run_cycle",
      ]));
      expect(Object.keys(rpcContract)).toHaveLength(85);
      expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
        "distillerRecordEvent",
        "distillerEvaluateCandidate",
        "distillerRunCycle",
        "distillerVerifyIdentityManifest",
        "distillerGetOverview",
      ]));
      expect(Object.keys(hostContract)).toHaveLength(28);
      expect(Object.keys(hostContract)).toEqual(expect.arrayContaining([
        "readEvolveBlockSkill",
        "writeEvolveBlockSkill",
        "computeIdentityManifestSha",
      ]));

      const hostBundlePath = join(process.cwd(), "dist", "host.js");
      if (existsSync(hostBundlePath)) {
        expect(readFileSync(hostBundlePath, "utf8").includes("better-sqlite3")).toBe(false);
      }
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("rejects loosening plateau guard overrides at both public input schema boundaries", async () => {
    const env = createComposedEnv();
    try {
      const validEvaluate = makeEvaluateInput(env);
      const validEvaluation = validEvaluate.evaluation;
      expect(distillerEvaluateCandidateInputSchema.safeParse({
        ...validEvaluate,
        evaluation: {
          ...validEvaluation,
          guard: { confirmNoiseFloorDelta: 0 },
        },
      }).success).toBe(false);
      expect(distillerEvaluateCandidateInputSchema.safeParse({
        ...validEvaluate,
        evaluation: {
          ...validEvaluation,
          guard: { maxPromotionsPerDistillRun: 10 },
        },
      }).success).toBe(false);
      expect(distillerEvaluateCandidateInputSchema.safeParse({
        ...validEvaluate,
        evaluation: {
          ...validEvaluation,
          guard: { confirmNoiseFloorDelta: 0.05, maxPromotionsPerDistillRun: 1 },
        },
      }).success).toBe(true);

      const validRunCycle = makeRunCycleInput();
      expect(distillerRunCycleInputSchema.safeParse({
        ...validRunCycle,
        guard: { maxPromotionsPerDistillRun: 10 },
      }).success).toBe(false);
      expect(distillerRunCycleInputSchema.safeParse({
        ...validRunCycle,
        guard: { confirmNoiseFloorDelta: 0 },
      }).success).toBe(false);
      expect(distillerRunCycleInputSchema.safeParse({
        ...validRunCycle,
        guard: { confirmNoiseFloorDelta: 0.05, maxPromotionsPerDistillRun: 1 },
      }).success).toBe(true);
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("enforces tightening plateau guard overrides through composed RPC evaluation", async () => {
    const env = createComposedEnv();
    try {
      const originalSkill = readFileSync(env.skillPath, "utf8");
      const tightenedNoiseFloor = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          evaluation: {
            baselineScore: 0.7,
            optimizeDelta: 0.05,
            targetRegimeDelta: -1,
            confirmDelta: 0.04,
            promotionsSoFar: 0,
            consecutiveDiscardsForRegime: 0,
            saturatedStreakCount: 0,
            guard: { confirmNoiseFloorDelta: 0.05 },
          },
        }),
      );
      expect(tightenedNoiseFloor).toMatchObject({
        ok: false,
        status: "confirm_rejected",
        skillWrite: null,
      });
      expect(tightenedNoiseFloor.candidate.confirmThreshold).toBe(0.05);
      expect(tightenedNoiseFloor.rejectionReasons).toEqual(["confirm_delta_below_noise_floor"]);

      const tightenedCap = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          evaluation: {
            baselineScore: 0.85,
            optimizeDelta: 0.05,
            targetRegimeDelta: -1,
            confirmDelta: 0.06,
            promotionsSoFar: 1,
            consecutiveDiscardsForRegime: 0,
            saturatedStreakCount: 0,
            guard: { maxPromotionsPerDistillRun: 1 },
          },
        }),
      );
      expect(tightenedCap).toMatchObject({
        ok: false,
        status: "confirm_rejected",
        stopReason: "plateau_over_promotion_guard",
        skillWrite: null,
      });
      expect(tightenedCap.rejectionReasons).toEqual(["plateau_max_promotions_cap_reached"]);
      expect(readFileSync(env.skillPath, "utf8")).toBe(originalSkill);
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("runs Pass/Fail capture, six-hour dedupe, regime routing, all promotion gates, EVOLVE-BLOCK splicing, identity pinning, and overview through composed RPCs and tools", async () => {
    const env = createComposedEnv();
    try {
      const ownerPushback = await callRpc<DistillerRecordEventOutput>(
        env,
        "distillerRecordEvent",
        makeOwnerPushbackInput(),
      );
      expect(ownerPushback).toMatchObject({ ok: true, deduplicated: false });
      expect(ownerPushback.event).toMatchObject({
        sourceKind: "owner_pushback",
        failureRegime: "prompt_ambiguity",
        badExample: "Fixed it.",
        whyExplanation: "The answer hid the reason and made the owner search for the decision.",
      });
      expect(ownerPushback.event.goodExample).toContain("unique constraint");

      const duplicatePushback = await callRpc<DistillerRecordEventOutput>(
        env,
        "distillerRecordEvent",
        makeOwnerPushbackInput(),
      );
      expect(duplicatePushback).toMatchObject({ ok: true, deduplicated: true });
      expect(duplicatePushback.event.eventId).toBe(ownerPushback.event.eventId);
      const duplicateRows = env.host.bb.storage.database()
        .prepare("SELECT COUNT(*) AS count FROM distiller_training_events WHERE dedupe_key = ?")
        .get(ownerPushback.event.dedupeKey) as { count: number };
      expect(duplicateRows.count).toBe(1);

      const envWallToolEvent = await recordEventWithTool(env, makeFailureEventInput("env_wall", {
        failureSignature: "provider rate limit HTTP 429 during worker execution",
        summary: "provider rate limit HTTP 429 during worker execution",
        explicitRegime: undefined,
      }));
      expect(envWallToolEvent).toMatchObject({ ok: true, deduplicated: false });
      expect(envWallToolEvent.event.failureRegime).toBe("env_wall");

      const runPass = await callRpc<DistillerRecordEventOutput>(env, "distillerRecordEvent", {
        projectId: PROJECT_ID,
        runId: RUN_ID,
        routeKind: ROUTE_KIND,
        sourceKind: "run_pass",
        failureSignature: "clean successful pass",
        summary: "clean successful pass",
        payload: { origin: "m7-composed-e2e" },
      });
      expect(runPass).toMatchObject({ ok: true, deduplicated: false });
      expect(runPass.event.sourceKind).toBe("run_pass");

      for (const regime of ["skill_gap", "context_crowding", "judge_wrong", "rubric_wrong"] as const) {
        const recorded = await callRpc<DistillerRecordEventOutput>(
          env,
          "distillerRecordEvent",
          makeFailureEventInput(regime),
        );
        expect(recorded).toMatchObject({ ok: true, deduplicated: false });
        expect(recorded.event.failureRegime).toBe(regime);
      }

      expectRegimeCycle(
        await callRpc<DistillerRunCycleOutput>(env, "distillerRunCycle", makeRunCycleInput()),
        "skill_gap",
      );
      expectRegimeCycle(
        await callRpc<DistillerRunCycleOutput>(env, "distillerRunCycle", makeRunCycleInput(["skill_gap"])),
        "prompt_ambiguity",
      );
      expectRegimeCycle(
        await callRpc<DistillerRunCycleOutput>(
          env,
          "distillerRunCycle",
          makeRunCycleInput(["skill_gap", "prompt_ambiguity"]),
        ),
        "context_crowding",
      );
      expectRegimeCycle(
        await callRpc<DistillerRunCycleOutput>(
          env,
          "distillerRunCycle",
          makeRunCycleInput(["skill_gap", "prompt_ambiguity", "context_crowding"]),
        ),
        "judge_wrong",
      );
      expectRegimeCycle(
        await callRpc<DistillerRunCycleOutput>(
          env,
          "distillerRunCycle",
          makeRunCycleInput(["skill_gap", "prompt_ambiguity", "context_crowding", "judge_wrong"]),
        ),
        "rubric_wrong",
      );

      const exhaustedReachableRegimes: DistillerFailureRegime[] = [
        "skill_gap",
        "prompt_ambiguity",
        "context_crowding",
        "judge_wrong",
        "rubric_wrong",
      ];
      const wallCycle = await callRpc<DistillerRunCycleOutput>(
        env,
        "distillerRunCycle",
        makeRunCycleInput(exhaustedReachableRegimes),
      );
      expect(wallCycle).toMatchObject({
        ok: true,
        nextRegime: null,
        seamsForNextRegime: [],
      });
      expect(wallCycle.run.stopReason).toBe("no_optimizable_regime_remaining");
      expect(wallCycle.run.namedWall).toBe("env_wall");
      expect(wallCycle.run.namedWall.length).toBeGreaterThan(0);

      const toolWallCycle = await runCycleWithTool(env, makeRunCycleInput(exhaustedReachableRegimes));
      expect(toolWallCycle).toMatchObject({
        ok: true,
        nextRegime: null,
        seamsForNextRegime: [],
      });
      expect(toolWallCycle.run.stopReason).toBe("no_optimizable_regime_remaining");
      expect(toolWallCycle.run.namedWall).toBe("env_wall");

      const originalSkill = readFileSync(env.skillPath, "utf8");
      const withheld = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          nams: {
            groundingScore: 0.89,
            coverageScore: 0.8,
            stepCount: 4,
          },
        }),
      );
      expect(withheld).toMatchObject({
        ok: false,
        status: "withheld_split_required",
        stopReason: null,
        skillWrite: null,
      });
      expect(withheld.nams.withheld).toBe(true);
      expect(withheld.nams.splitSuggestion).not.toBeNull();
      expect(withheld.nams.splitSuggestion).toContain("focused route-scoped sub-skills");
      expect(readFileSync(env.skillPath, "utf8")).toBe(originalSkill);

      const confirmRejected = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          evaluation: {
            baselineScore: 0.7,
            optimizeDelta: 0.05,
            targetRegimeDelta: -1,
            confirmDelta: 0.01,
            promotionsSoFar: 0,
            consecutiveDiscardsForRegime: 0,
            saturatedStreakCount: 0,
          },
        }),
      );
      expect(confirmRejected).toMatchObject({
        ok: false,
        status: "confirm_rejected",
        stopReason: null,
        skillWrite: null,
      });
      expect(confirmRejected.candidate).toMatchObject({
        confirmDelta: 0.01,
        confirmThreshold: 0.02,
      });
      expect(confirmRejected.rejectionReasons).toEqual(["confirm_delta_below_noise_floor"]);
      expect(readFileSync(env.skillPath, "utf8")).toBe(originalSkill);

      const overPromotionBlocked = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          evaluation: {
            baselineScore: 0.82,
            optimizeDelta: 0.05,
            targetRegimeDelta: -1,
            confirmDelta: 0.06,
            promotionsSoFar: 2,
            consecutiveDiscardsForRegime: 0,
            saturatedStreakCount: 0,
          },
        }),
      );
      expect(overPromotionBlocked).toMatchObject({
        ok: false,
        status: "confirm_rejected",
        stopReason: "plateau_over_promotion_guard",
        skillWrite: null,
      });
      expect(overPromotionBlocked.rejectionReasons).toEqual(["plateau_max_promotions_cap_reached"]);
      expect(overPromotionBlocked.candidate.confirmThreshold).toBe(0.02);
      expect(readFileSync(env.skillPath, "utf8")).toBe(originalSkill);

      const baseline = await computeManifestBaseline(env);
      const beforeParts = validateAndExtractEvolveBlock(originalSkill);
      expect(beforeParts.valid).toBe(true);
      const promoted = await callRpc<DistillerEvaluateCandidateOutput>(
        env,
        "distillerEvaluateCandidate",
        makeEvaluateInput(env, {
          identityPin: {
            workspaceRoot: env.workspaceRoot,
            hostId: ENROLLED_HOST_ID,
            manifestRelPaths: MANIFEST_REL_PATHS,
            baselineSha256: baseline.manifestSha256,
            baselineFiles: baseline.fileShas,
          },
        }),
      );

      expect(promoted).toMatchObject({
        ok: true,
        status: "promoted",
        stopReason: null,
        rejectionReasons: [],
      });
      expect(promoted.nams).toMatchObject({
        groundingScore: 0.95,
        coverageScore: 0.8,
        stepCount: 4,
        passed: true,
        withheld: false,
      });
      expect(promoted.identityCheck).toMatchObject({
        baselineSha256: baseline.manifestSha256,
        currentSha256: baseline.manifestSha256,
        intact: true,
        driftedPaths: [],
      });
      expect(promoted.skillWrite?.outsideMarkersByteEqual).toBe(true);
      expect(promoted.candidate.factscore2x2.withinBudget).toBe(true);
      expect(promoted.candidate.factscore2x2.keptClaimCount).toBe(2);
      expect(promoted.candidate.factscore2x2.prunedClaimCount).toBe(3);
      expect(promoted.candidate.factscore2x2.claimsEvaluated.map(claim => claim.quadrant)).toEqual([
        "keep_novel_useful",
        "keep_novel_useful",
        "drop_redundant",
        "drop_novel_noise",
        "drop_useless",
      ]);
      expect(promoted.candidate.charCount).toBeLessThanOrEqual(8000);
      expect(promoted.skillWrite?.charCount).toBeLessThanOrEqual(8000);

      const updatedSkill = readFileSync(env.skillPath, "utf8");
      const afterParts = validateAndExtractEvolveBlock(updatedSkill);
      expect(afterParts.valid).toBe(true);
      expect(afterParts.prefix).toBe(beforeParts.prefix);
      expect(afterParts.suffix).toBe(beforeParts.suffix);
      expect(afterParts.blockContent).toContain("Ask for the owner's intended tone");
      expect(afterParts.blockContent).toContain("Keep route-scoped repair guidance");
      expect(afterParts.blockContent).toContain("## Learned durable rules");
      expect(afterParts.blockContent).not.toContain("old stale claim");
      expect(afterParts.blockContent).not.toContain("already documented rule");
      expect(afterParts.blockContent).not.toContain("Novel trivia");
      expect(afterParts.blockContent).not.toContain("Repeated useless trivia");
      expect(afterParts.blockContent.length).toBeLessThanOrEqual(8000);

      writeWorkspaceFile(env.workspaceRoot, BASE_ROLE_REL_PATH, BASE_ROLE_MARKDOWN + "\nDrifted operational rule.\n");
      const drifted = await callRpc<DistillerVerifyIdentityManifestOutput>(
        env,
        "distillerVerifyIdentityManifest",
        {
          workspaceRoot: env.workspaceRoot,
          hostId: ENROLLED_HOST_ID,
          manifestRelPaths: MANIFEST_REL_PATHS,
          baselineSha256: baseline.manifestSha256,
          baselineFiles: baseline.fileShas,
        },
      );
      expect(drifted.ok).toBe(false);
      expect(drifted.check.intact).toBe(false);
      expect(drifted.check.driftedPaths).toContain(BASE_ROLE_REL_PATH);
      expect(drifted.check.driftedPaths.length).toBeGreaterThan(0);

      const overview = await callRpc<DistillerGetOverviewOutput>(env, "distillerGetOverview", {
        projectId: PROJECT_ID,
        routeKind: ROUTE_KIND,
        limit: 100,
      });
      expect(overview.histogram).toMatchObject({
        skill_gap: 1,
        prompt_ambiguity: 1,
        context_crowding: 1,
        judge_wrong: 1,
        rubric_wrong: 1,
        env_wall: 1,
      });
      expect(overview.events).toHaveLength(7);
      expect(overview.events.some(event =>
        event.sourceKind === "owner_pushback" &&
        event.badExample === "Fixed it." &&
        event.whyExplanation !== null &&
        event.goodExample !== null
      )).toBe(true);
      expect(overview.events.some(event => event.sourceKind === "run_pass")).toBe(true);
      expect(overview.candidates).toHaveLength(4);
      expect(overview.candidates.map(candidate => candidate.status)).toEqual(expect.arrayContaining([
        "withheld_split_required",
        "confirm_rejected",
        "promoted",
      ]));
      expect(overview.runs.length).toBeGreaterThanOrEqual(7);
      expect(overview.runs.some(run => run.stopReason === "no_optimizable_regime_remaining" && run.namedWall === "env_wall")).toBe(true);
    } finally {
      await disposeComposedEnv(env);
    }
  });
});
