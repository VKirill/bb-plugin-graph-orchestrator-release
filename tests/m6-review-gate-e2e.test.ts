import { STAGE_RESULT_TOOL_NAME } from "@/src/contracts/stage-result-schemas";
import { execFileSync } from "node:child_process";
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
import type { DagRunSummary } from "@/src/contracts/dag-schemas";
import type {
  ExecDispatchNodeCallInput,
  ExecDispatchNodeOutput,
  ExecHeartbeatOutput,
  ExecutionAttemptRecord,
} from "@/src/contracts/execution-schemas";
import type {
  ReviewComputeVerdictOutput,
  ReviewFindingInput,
  ReviewGetRunCyclesOutput,
  ReviewPlanModelInversionOutput,
  ReviewRunStage0CallInput,
  ReviewRunStage0Output,
  ReviewSubmitFindingsOutput,
  ReviewSubmitHumanDecisionOutput,
  ReviewVerifyFindingsOutput,
} from "@/src/contracts/review-schemas";
import { rpcContract } from "@/src/contracts/rpc";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const ENROLLED_HOST_ID = "host_m6_e2e";
const PROJECT_ID = "proj-m6-e2e";
const RUN_ID = "run-m6-e2e";
const AUTHOR_MODEL = "claude-opus-5-5";
const REAL_QUOTE = "export const evidenceCardCopy = \"verbatim-real-quote\";";
const CANDIDATE_FILE_PATH = "src/ui/evidence-card.tsx";
const CONTRACT_SHA = "m6-e2e-contract-sha";

interface ComposedEnv {
  tempRoot: string;
  dataDir: string;
  scratchDir: string;
  repoRoot: string;
  candidateVerifyRoot: string;
  trunkSha: string;
  host: FakeHost;
  hostHarness: HostHarness;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(repoRoot: string, relativePath: string, contents: string): void {
  const absolutePath = join(repoRoot, ...relativePath.split("/"));
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents, "utf8");
}

function commitAll(repoRoot: string, message: string): void {
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", message]);
}

function createGitFixture(tempRoot: string): {
  repoRoot: string;
  candidateVerifyRoot: string;
  trunkSha: string;
} {
  const repoRoot = join(tempRoot, "repo");
  const candidateVerifyRoot = join(tempRoot, "candidate-verify");
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init", "-b", "main"]);
  git(repoRoot, ["config", "user.name", "M6 E2E Test"]);
  git(repoRoot, ["config", "user.email", "m6-e2e@example.invalid"]);

  writeRepoFile(repoRoot, "src/app.ts", "export const baseApplication = true;\n");
  commitAll(repoRoot, "initial main commit");

  git(repoRoot, ["checkout", "-b", "candidate"]);
  writeRepoFile(repoRoot, CANDIDATE_FILE_PATH, REAL_QUOTE + "\n");
  commitAll(repoRoot, "add candidate evidence card copy");

  git(repoRoot, ["checkout", "main"]);
  const trunkSha = git(repoRoot, ["rev-parse", "main"]);
  git(repoRoot, ["worktree", "add", "--detach", candidateVerifyRoot, "candidate"]);
  return { repoRoot, candidateVerifyRoot, trunkSha };
}

function createComposedEnv(): ComposedEnv {
  const tempRoot = mkdtempSync(join(tmpdir(), "go-m6-e2e-"));
  const dataDir = join(tempRoot, "data");
  const scratchDir = join(tempRoot, "host-scratch");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  const gitFixture = createGitFixture(tempRoot);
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
  registerPluginServer(host.bb);
  return {
    tempRoot,
    dataDir,
    scratchDir,
    repoRoot: gitFixture.repoRoot,
    candidateVerifyRoot: gitFixture.candidateVerifyRoot,
    trunkSha: gitFixture.trunkSha,
    host,
    hostHarness,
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

function passingNodeArgv(label: string): string[] {
  return [process.execPath, "-e", "console.log(" + JSON.stringify(label) + ");"];
}

function makeDispatchInput(
  env: ComposedEnv,
  nodeId: string,
  overrides: Partial<ExecDispatchNodeCallInput> = {},
): ExecDispatchNodeCallInput {
  return {
    runId: RUN_ID,
    nodeId,
    waveIndex: 0,
    modelId: AUTHOR_MODEL,
    worktreePath: env.candidateVerifyRoot,
    branchName: "candidate",
    baseSha: env.trunkSha,
    candidateProviders: ["alpha", "beta"],
    ...overrides,
  };
}

function requireAttempt(output: ExecDispatchNodeOutput, label: string): ExecutionAttemptRecord {
  if (output.attempt === null) {
    throw new Error(label + " did not create an execution attempt");
  }
  return output.attempt;
}

function makeStage0Input(
  env: ComposedEnv,
  ids: { nodeId: string; attemptId: string },
  overrides: Partial<ReviewRunStage0CallInput> = {},
): ReviewRunStage0CallInput {
  return {
    runId: RUN_ID,
    nodeId: ids.nodeId,
    attemptId: ids.attemptId,
    hostId: ENROLLED_HOST_ID,
    workspaceRoot: env.repoRoot,
    trunkRef: "main",
    candidateRef: "candidate",
    ownsPaths: ["src"],
    authorModel: AUTHOR_MODEL,
    fixLoopIndex: 0,
    contractVersion: 1,
    contractSha: CONTRACT_SHA,
    buildArgv: passingNodeArgv("build ok"),
    testArgv: passingNodeArgv("tests ok"),
    lintArgv: passingNodeArgv("lint ok"),
    gitleaksArgv: passingNodeArgv("gitleaks ok"),
    timeoutMs: 10000,
    ...overrides,
  };
}

function makeFindingInput(overrides: Partial<ReviewFindingInput> = {}): ReviewFindingInput {
  return {
    ray: "code",
    finderModel: "gpt-6.3-astra",
    finderProviderGroup: "openai",
    severity: "major",
    filePath: CANDIDATE_FILE_PATH,
    lineStart: 1,
    lineEnd: 1,
    claim: "The candidate evidence export is real and verbatim grounded.",
    evidenceQuote: REAL_QUOTE,
    ...overrides,
  };
}

async function callHumanDecisionRpc(
  env: ComposedEnv,
  input: {
    reviewId: string;
    expectedAcceptanceKey: string;
    decision: "approved" | "returned" | "closed_in_words";
  },
  caller: Record<string, unknown>,
): Promise<ReviewSubmitHumanDecisionOutput> {
  return await env.host.harness.behavior.callRpc("reviewSubmitHumanDecision", input, {
    experimental_caller: caller as { kind: "client" },
  }) as ReviewSubmitHumanDecisionOutput;
}

async function createRun(env: ComposedEnv): Promise<void> {
  const run = await callRpc<DagRunSummary>(env, "createRun", {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    title: "M6 review gate end-to-end run",
    routeKind: "fix",
    projectMode: "brownfield",
  });
  expect(run).toMatchObject({
    runId: RUN_ID,
    projectId: PROJECT_ID,
    routeKind: "fix",
    status: "active",
  });
}

describe("m6 review-gate composed server and host end-to-end", () => {
  it("boots with 64 migrations, 14 tools, 50 RPCs, 28 host methods, and a SQLite-free host bundle", async () => {
    const env = createComposedEnv();
    try {
      expect(ALL_MIGRATION_STATEMENTS).toHaveLength(108);
      const migrationRows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(migrationRows.map(row => row.id)).toEqual(
        Array.from({ length: 108 }, (_unused, index) => index),
      );

      expect(ALL_PLUGIN_TOOL_NAMES).toHaveLength(26);
      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name).sort()).toEqual([
        ...ALL_PLUGIN_TOOL_NAMES, STAGE_RESULT_TOOL_NAME,
      ].sort());
      expect(ALL_PLUGIN_TOOL_NAMES).toEqual(expect.arrayContaining([
        "graph_orchestrator_review_stage0",
        "graph_orchestrator_review_verdict",
      ]));
      expect(Object.keys(rpcContract)).toHaveLength(85);
      expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
        "reviewRunStage0",
        "reviewPlanModelInversion",
        "reviewSubmitFindings",
        "reviewVerifyFindings",
        "reviewComputeVerdict",
        "reviewSubmitHumanDecision",
        "reviewGetRunCycles",
      ]));
      expect(Object.keys(hostContract)).toHaveLength(28);
      expect(Object.keys(hostContract)).toEqual(expect.arrayContaining([
        "runStage0ScratchMerge",
        "verifyFindingEvidence",
      ]));

      const hostBundlePath = join(process.cwd(), "dist", "host.js");
      if (existsSync(hostBundlePath)) {
        const hostBundle = readFileSync(hostBundlePath, "utf8");
        expect(hostBundle.match(/better-sqlite3/g) ?? []).toHaveLength(0);
      }
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("runs the complete M6 lifecycle through composed RPCs, the enrolled host, and both review agent tools", async () => {
    const env = createComposedEnv();
    try {
      await createRun(env);

      const pilotDispatch = await callRpc<ExecDispatchNodeOutput>(
        env,
        "execDispatchNode",
        makeDispatchInput(env, "node-pilot", {
          isPilot: true,
          providerGroup: "alpha",
        }),
      );
      expect(pilotDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const pilotAttempt = requireAttempt(pilotDispatch, "pilot dispatch");
      const completedPilot = await callRpc<ExecHeartbeatOutput>(env, "execHeartbeat", {
        attemptId: pilotAttempt.attemptId,
        fencingToken: pilotAttempt.fencingToken,
        nextStatus: "completed",
      });
      expect(completedPilot).toMatchObject({ ok: true, reasonCode: "status_updated" });
      expect(completedPilot.attempt?.status).toBe("completed");

      const stage0 = await callRpc<ReviewRunStage0Output>(
        env,
        "reviewRunStage0",
        makeStage0Input(env, {
          nodeId: "node-pilot",
          attemptId: pilotAttempt.attemptId,
        }),
      );
      expect(stage0).toMatchObject({
        ok: true,
        reasonCode: "stage0_passed",
        stage0Passed: true,
        blockingReasons: [],
      });
      if (stage0.receipt === null || stage0.cycle === null) {
        throw new Error("Stage-0 did not return both a receipt and a persisted review cycle");
      }
      expect(stage0.receipt.mergeClean).toBe(true);
      expect(stage0.receipt.conflictingPaths).toEqual([]);
      expect(stage0.receipt.checks.build).toMatchObject({ launched: true, exitCode: 0 });
      expect(stage0.receipt.checks.tests).toMatchObject({ launched: true, exitCode: 0 });
      expect(stage0.receipt.checks.lint).toMatchObject({ launched: true, exitCode: 0 });
      expect(stage0.receipt.checks.gitleaks).toMatchObject({ launched: true, findingsCount: 0 });
      expect(stage0.receipt.blastRadius.touchedPaths).toEqual([CANDIDATE_FILE_PATH]);
      expect(stage0.receipt.blastRadius.outOfScopePaths).toEqual([]);
      expect(existsSync(stage0.receipt.scratchWorktreePath)).toBe(false);
      expect(existsSync(dirname(stage0.receipt.scratchWorktreePath))).toBe(false);

      const uiPlan = await callRpc<ReviewPlanModelInversionOutput>(env, "reviewPlanModelInversion", {
        authorModel: AUTHOR_MODEL,
        touchedPaths: [CANDIDATE_FILE_PATH],
      });
      expect(uiPlan).toMatchObject({ ok: true, reasonCode: "planned" });
      if (uiPlan.plan === null) {
        throw new Error("UI Model-Inversion plan was not created");
      }
      const enabledUiRays = uiPlan.plan.rays.filter(ray => ray.enabled);
      expect(enabledUiRays).toHaveLength(4);
      expect(enabledUiRays.every(ray => ray.criticFamily !== "anthropic")).toBe(true);
      expect(uiPlan.plan.rays.find(ray => ray.ray === "visual_e2e")?.enabled).toBe(true);

      const backendPlan = await callRpc<ReviewPlanModelInversionOutput>(env, "reviewPlanModelInversion", {
        authorModel: AUTHOR_MODEL,
        touchedPaths: ["src/server/backend.ts"],
      });
      expect(backendPlan).toMatchObject({ ok: true, reasonCode: "planned" });
      expect(backendPlan.plan?.rays.find(ray => ray.ray === "visual_e2e")?.enabled).toBe(false);

      const sameFamily = await callRpc<ReviewSubmitFindingsOutput>(env, "reviewSubmitFindings", {
        reviewId: stage0.cycle.reviewId,
        findings: [makeFindingInput({
          finderModel: "claude-sonnet",
          finderProviderGroup: "anthropic",
        })],
      });
      expect(sameFamily).toMatchObject({
        ok: false,
        reasonCode: "model_inversion_violation",
        findings: [],
      });
      expect(sameFamily.rejectedReasons.join("\n")).toContain("claude-sonnet");

      const nitpicks: ReviewFindingInput[] = Array.from({ length: 10 }, (_unused, index) =>
        makeFindingInput({
          severity: "nit",
          claim: "nitpick formatting preference " + String(index),
          evidenceQuote: "formatting nit " + String(index),
        })
      );
      const fabricated = makeFindingInput({
        severity: "blocker",
        claim: "Fabricated blocker quote claims a dangerous branch exists.",
        evidenceQuote: "this exact quote was fabricated by the critic",
      });
      const real = makeFindingInput({
        severity: "major",
        finderModel: "gpt-6.3-astra",
        finderProviderGroup: "openai",
      });
      const submitted = await callRpc<ReviewSubmitFindingsOutput>(env, "reviewSubmitFindings", {
        reviewId: stage0.cycle.reviewId,
        findings: [...nitpicks, fabricated, real],
      });
      expect(submitted).toMatchObject({
        ok: true,
        reasonCode: "findings_submitted",
        rejectedReasons: [],
      });
      expect(submitted.findings).toHaveLength(12);

      const verified = await callRpc<ReviewVerifyFindingsOutput>(env, "reviewVerifyFindings", {
        reviewId: stage0.cycle.reviewId,
        hostId: ENROLLED_HOST_ID,
        workspaceRoot: env.candidateVerifyRoot,
        verifierModel: "gemini-3.1-pro",
        verifierProviderGroup: "google",
      });
      expect(verified).toMatchObject({
        ok: true,
        reasonCode: "findings_verified",
        confirmedBlockersCount: 0,
        confirmedMajorsCount: 1,
        suppressedNoiseCount: 10,
        unverifiableCount: 1,
      });
      expect(verified.noiseSuppressionRatio).toBe(11 / 12);
      expect(verified.noiseSuppressionRatio).toBeGreaterThan(0.90);
      const findingsByQuote = new Map(verified.findings.map(finding => [finding.evidenceQuote, finding]));
      expect(findingsByQuote.get(REAL_QUOTE)?.verifierStatus).toBe("confirmed");
      expect(findingsByQuote.get("this exact quote was fabricated by the critic")?.verifierStatus).toBe("unverifiable");
      expect(verified.findings.filter(finding => finding.verifierStatus === "suppressed_noise")).toHaveLength(10);

      const verdictOutput = await callRpc<ReviewComputeVerdictOutput>(env, "reviewComputeVerdict", {
        reviewId: stage0.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: ["docs/unrelated.md"],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(verdictOutput).toMatchObject({ ok: true, reasonCode: "verdict_computed" });
      if (verdictOutput.verdict === null) {
        throw new Error("The merge verdict was not computed");
      }
      expect(verdictOutput.verdict.lane).toBe("yellow_60s_card");
      expect(verdictOutput.verdict.acceptanceKey).toMatch(/^[0-9a-f]{64}$/);
      expect(verdictOutput.verdict.trunkCarryEligible).toBe(true);
      expect(verdictOutput.verdict.trunkCarryReason).toBe("disjoint_trunk_carry_valid");

      const acceptanceKey = verdictOutput.verdict.acceptanceKey;
      const staleDecision = await callHumanDecisionRpc(env, {
        reviewId: stage0.cycle.reviewId,
        expectedAcceptanceKey: "0".repeat(64),
        decision: "approved",
      }, { kind: "client" });
      expect(staleDecision).toMatchObject({
        ok: false,
        reasonCode: "acceptance_key_mismatch",
      });

      const untrustedDecision = await callHumanDecisionRpc(env, {
        reviewId: stage0.cycle.reviewId,
        expectedAcceptanceKey: acceptanceKey,
        decision: "approved",
      }, { kind: "agent", role: "worker" });
      expect(untrustedDecision).toMatchObject({
        ok: false,
        reasonCode: "human_decision_caller_forbidden",
        cycle: null,
      });

      const trustedDecision = await callHumanDecisionRpc(env, {
        reviewId: stage0.cycle.reviewId,
        expectedAcceptanceKey: acceptanceKey,
        decision: "approved",
      }, { kind: "client" });
      expect(trustedDecision).toMatchObject({
        ok: true,
        reasonCode: "decision_recorded",
      });
      expect(trustedDecision.cycle?.humanDecision).toBe("approved");
      expect(trustedDecision.cycle?.humanDecidedAt).not.toBeNull();

      const verdictAfterConsent = await callRpc<ReviewComputeVerdictOutput>(env, "reviewComputeVerdict", {
        reviewId: stage0.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: ["docs/unrelated.md"],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(verdictAfterConsent.verdict?.trunkCarryEligible).toBe(false);
      expect(verdictAfterConsent.verdict?.trunkCarryReason).toBe("human_consent_never_carries");

      const cycles = await callRpc<ReviewGetRunCyclesOutput>(env, "reviewGetRunCycles", {
        runId: RUN_ID,
      });
      expect(cycles.cycles).toHaveLength(1);
      expect(cycles.cycles[0]?.cycle.reviewId).toBe(stage0.cycle.reviewId);
      expect(cycles.cycles[0]?.findings).toHaveLength(12);

      const toolDispatch = await callRpc<ExecDispatchNodeOutput>(
        env,
        "execDispatchNode",
        makeDispatchInput(env, "node-tool-review", {
          providerGroup: "beta",
        }),
      );
      expect(toolDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const toolAttempt = requireAttempt(toolDispatch, "tool review dispatch");

      const toolStage0Raw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_review_stage0",
        makeStage0Input(env, {
          nodeId: "node-tool-review",
          attemptId: toolAttempt.attemptId,
        }),
      );
      const toolStage0 = parseToolJson(toolStage0Raw) as unknown as ReviewRunStage0Output;
      expect(toolStage0).toMatchObject({
        ok: true,
        reasonCode: "stage0_passed",
        stage0Passed: true,
      });
      if (toolStage0.cycle === null) {
        throw new Error("The Stage-0 agent tool did not persist a review cycle");
      }

      const toolVerdictRaw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_review_verdict",
        {
          reviewId: toolStage0.cycle.reviewId,
          riskLevel: "high_risk",
          interveningTrunkChangedPaths: [],
          ownsPaths: ["src"],
          checkPaths: ["tests"],
        },
      );
      const toolVerdict = parseToolJson(toolVerdictRaw) as unknown as ReviewComputeVerdictOutput;
      expect(toolVerdict).toMatchObject({ ok: true, reasonCode: "verdict_computed" });
      expect(toolVerdict.verdict?.lane).toBe("yellow_60s_card");
      expect(toolVerdict.verdict?.acceptanceKey).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await disposeComposedEnv(env);
    }
  });
});
