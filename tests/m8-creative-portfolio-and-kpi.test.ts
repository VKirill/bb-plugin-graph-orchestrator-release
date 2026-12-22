import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS, ALL_PLUGIN_TOOL_NAMES } from "@/server";
import type {
  GoalContractRecord,
  HarnessGeneRecord,
  ImpatientBanditEvaluation,
  M8OverviewOutput,
  PortfolioEvaluateOutput,
  ProctorJudgeOutput,
} from "@/src/contracts/m8-portfolio-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import {
  computeSpearmanRankCorrelation,
  computeVendiScore,
  evaluateImpatientBandits,
  evaluateKillGates,
  evaluatePairedTwoSigmaGate,
  evaluatePortfolioDiversityAndQdRec,
  evaluateProctorAndDecisionModel,
  selectUcb1ModelSubgroups,
} from "@/src/modules/creative-portfolio";
import {
  M8_PORTFOLIO_MIGRATION_STATEMENTS,
  createCreativePortfolioService,
  createPortfolioSqliteRepo,
} from "@/src/modules/creative-portfolio/server";

describe("M8: Open-Ended Creative Portfolio, PROCTOR/QD-Rec Judge & Delayed-KPI Engine", () => {
  it("selects heterogeneous UCB1 model subgroups before duplicating families", () => {
    const picked = selectUcb1ModelSubgroups(
      [
        { armId: "a1", modelFamily: "claude", pulls: 10, meanReward: 0.9 },
        { armId: "a2", modelFamily: "claude", pulls: 10, meanReward: 0.88 },
        { armId: "g1", modelFamily: "gpt", pulls: 8, meanReward: 0.8 },
        { armId: "m1", modelFamily: "gemini", pulls: 5, meanReward: 0.72 },
      ],
      33,
      3,
    );
    // Gemini has fewer pulls so UCB1 exploration ranks it first, while all 3 distinct families are chosen before duplicating claude.
    expect(picked.map((p) => p.modelFamily)).toEqual(["gemini", "claude", "gpt"]);
    expect(new Set(picked.map((p) => p.modelFamily)).size).toBe(3);
  });

  it("enforces Kill Gates on budget overrun, wall-clock timeout, and adoption floor", () => {
    const contract = {
      baselineValue: 2.5,
      targetDeltaPct: 20,
      maxWallClockHours: 48,
      minSampleSize: 200,
      minAdoptionRate: 0.12,
      maxTokenBudgetUsd: 50,
    };
    const warn = evaluateKillGates(contract, {
      elapsedHours: 12,
      sampleSize: 80,
      adoptionRate: 0.2,
      spentTokenUsd: 10,
      observedDeltaPct: 12,
    });
    expect(warn.verdict).toBe("warn");

    const killed = evaluateKillGates(contract, {
      elapsedHours: 60,
      sampleSize: 250,
      adoptionRate: 0.05,
      spentTokenUsd: 62,
      observedDeltaPct: 4,
    });
    expect(killed.verdict).toBe("kill");
    expect(killed.reasons.length).toBe(3);
  });

  it("computes Vendi Score, rejects cosine > 0.95 clones, and ranks diverse Pareto variants via QD-Rec", () => {
    const orthogonalVendi = computeVendiScore([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
    ]);
    const collapsedVendi = computeVendiScore([
      [1, 0, 0, 0],
      [1, 0, 0, 0],
      [1, 0, 0, 0],
    ]);
    expect(orthogonalVendi).toBeGreaterThan(2.9);
    expect(collapsedVendi).toBe(1);

    const evaluation = evaluatePortfolioDiversityAndQdRec({
      cloneCosineThreshold: 0.95,
      objectiveWeights: [0.6, 0.4],
      variants: [
        {
          variantId: "v-original",
          modelFamily: "claude",
          modelId: "claude-opus-5-5",
          sandboxBranch: "draft/v-original",
          content: "Launch story focused on empirical time savings for founders.",
          embedding: [1, 0, 0, 0],
          objectives: [0.85, 0.75],
          rationale: "Balances clarity and measurable proof for early-stage operators.",
        },
        {
          variantId: "v-clone",
          modelFamily: "gpt",
          modelId: "gpt-6.3-astra",
          content: "Near duplicate variant that collapses into the first cluster.",
          embedding: [0.999, 0.02, 0, 0],
          objectives: [0.95, 0.95],
        },
        {
          variantId: "v-novel",
          modelFamily: "gemini",
          modelId: "gemini-4-neon",
          sandboxBranch: "draft/v-novel",
          content: "Contrarian teardown comparing manual prompts against graph pipelines.",
          embedding: [0, 1, 0, 0],
          objectives: [0.92, 0.88],
          rationale: "Distinct angle with high engagement and strong conversion upside.",
        },
      ],
    });
    expect(evaluation.keptCount).toBe(2);
    expect(evaluation.rejectedCloneCount).toBe(1);
    expect(evaluation.vendiScore).toBeGreaterThan(1.9);
    expect(evaluation.winnerVariantId).toBe("v-novel");
    expect(evaluation.evaluations.find((v) => v.variantId === "v-clone")?.rejectedAsCloneOf).toBe("v-original");
  });

  it("applies PROCTOR 5-layer veto and 3-band Decision Model routing", () => {
    const contract = { maxTokenBudgetUsd: 40, noGos: ["guaranteed 100% profit"] };

    const vetoed = evaluateProctorAndDecisionModel(contract, {
      contractId: "gc_1",
      variantId: "v1",
      content: "Use key sk-live1234567890abcd for guaranteed 100% profit!",
      forkWithoutMerge: false,
      estimatedSpendUsd: 55,
      canaryResults: [{ canaryId: "mobile-overflow", passed: false }],
      decisionYesProbability: 0.96,
    });
    expect(vetoed.proctorPassed).toBe(false);
    expect(vetoed.finalVerdict).toBe("vetoed");
    expect(vetoed.vetoLayersFailed).toEqual([
      "L2_secret_leak_scan",
      "L3_policy_nogo_budget",
      "L4_canary_regression",
      "L5_sandbox_isolation",
    ]);

    const escalated = evaluateProctorAndDecisionModel(contract, {
      contractId: "gc_1",
      variantId: "v2",
      content: "Clean draft explaining workflow reliability with verifiable tests.",
      forkWithoutMerge: true,
      estimatedSpendUsd: 8,
      canaryResults: [{ canaryId: "mobile-overflow", passed: true }],
      decisionYesProbability: 0.62,
    });
    expect(escalated.proctorPassed).toBe(true);
    expect(escalated.decisionBand).toBe("escalate_review");
    expect(escalated.finalVerdict).toBe("escalated");

    const approved = evaluateProctorAndDecisionModel(contract, {
      contractId: "gc_1",
      variantId: "v3",
      content: "Clean draft explaining workflow reliability with verifiable tests.",
      forkWithoutMerge: true,
      estimatedSpendUsd: 8,
      canaryResults: [{ canaryId: "mobile-overflow", passed: true }],
      decisionYesProbability: 0.93,
    });
    expect(approved.finalVerdict).toBe("approved");
  });

  it("gates Harness Gene Bank promotion at paired-2σ (z >= 1.96)", () => {
    const weak = evaluatePairedTwoSigmaGate([0.05, -0.04, 0.02, -0.01, 0.03]);
    expect(weak.promoted).toBe(false);

    const strong = evaluatePairedTwoSigmaGate([0.14, 0.16, 0.12, 0.15, 0.18, 0.13]);
    expect(strong.promoted).toBe(true);
    expect(strong.zScore).toBeGreaterThanOrEqual(1.96);
  });

  it("runs Impatient Bandits with P1 Spearman surrogate guard across 6h -> 30d windows", () => {
    expect(computeSpearmanRankCorrelation([0.2, 0.5, 0.9], [0.02, 0.05, 0.12])).toBe(1);
    expect(computeSpearmanRankCorrelation([0.9, 0.5, 0.2], [0.02, 0.05, 0.12])).toBe(-1);

    // Inverted surrogate fails P1 guard and blocks premature elimination
    const guarded = evaluateImpatientBandits("gc_1", "24h", [
      { armId: "arm-a", impressions: 400, conversions: 60, avgSurrogateScore: 0.1, revenueUsd: 600 },
      { armId: "arm-b", impressions: 400, conversions: 6, avgSurrogateScore: 0.9, revenueUsd: 60 },
    ]);
    expect(guarded.surrogateGuardPassed).toBe(false);
    expect(guarded.eliminatedArmIds).toEqual([]);

    // Aligned surrogate passes P1 guard and eliminates statistically dominated arm
    const aligned = evaluateImpatientBandits("gc_1", "24h", [
      { armId: "arm-a", impressions: 400, conversions: 60, avgSurrogateScore: 0.9, revenueUsd: 600 },
      { armId: "arm-b", impressions: 400, conversions: 6, avgSurrogateScore: 0.2, revenueUsd: 60 },
    ]);
    expect(aligned.surrogateGuardPassed).toBe(true);
    expect(aligned.recommendedArmId).toBe("arm-a");
    expect(aligned.eliminatedArmIds).toEqual(["arm-b"]);
  });

  it("persists contracts, portfolios, genes, KPI observations, and wires M8 RPC/tools/CLI cleanly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-m8-portfolio-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    try {
      registerPluginServer(host.bb);

      expect(M8_PORTFOLIO_MIGRATION_STATEMENTS.length).toBe(6);
      expect(ALL_MIGRATION_STATEMENTS.length).toBe(108);
      expect(ALL_PLUGIN_TOOL_NAMES).toContain("graph_orchestrator_m8_portfolio");
      expect(ALL_PLUGIN_TOOL_NAMES).toContain("graph_orchestrator_m8_kpi");
      expect(Object.keys(rpcContract)).toHaveLength(85);

      const callRpc = async <T>(method: string, input: unknown): Promise<T> =>
        await host.harness.behavior.callRpc(method, input) as T;

      const contract = await callRpc<GoalContractRecord>("m8CreateGoalContract", {
        projectId: "proj-growth",
        domain: "content",
        title: "Threads founder series",
        baselineMetricName: "reply_rate",
        baselineValue: 0.03,
        targetDeltaPct: 35,
        maxWallClockHours: 72,
        minSampleSize: 200,
        maxTokenBudgetUsd: 30,
        noGos: ["clickbait"],
      });
      expect(contract.status).toBe("active");

      const portfolio = await callRpc<PortfolioEvaluateOutput>("m8EvaluatePortfolio", {
        contractId: contract.contractId,
        variants: [
          {
            variantId: "hook-a",
            modelFamily: "claude",
            modelId: "claude-opus-5-5",
            content: "Practical breakdown of zero-leak execution pools for coding agents.",
            embedding: [1, 0, 0, 0],
            objectives: [0.88, 0.8],
            rationale: "Clear engineering depth with concrete operational detail.",
          },
          {
            variantId: "hook-b",
            modelFamily: "gpt",
            modelId: "gpt-6.3-astra",
            content: "Short narrative about catching silent regressions before release.",
            embedding: [0, 1, 0, 0],
            objectives: [0.76, 0.72],
          },
        ],
      });
      expect(portfolio.keptCount).toBe(2);
      expect(portfolio.winnerVariantId).toBe("hook-a");

      const judge = await callRpc<ProctorJudgeOutput>("m8RunProctorAndJudge", {
        contractId: contract.contractId,
        variantId: "hook-a",
        content: "Practical breakdown of zero-leak execution pools for coding agents.",
        forkWithoutMerge: true,
        estimatedSpendUsd: 4,
        decisionYesProbability: 0.91,
      });
      expect(judge.finalVerdict).toBe("approved");

      const gene = await callRpc<HarnessGeneRecord>("m8RegisterHarnessGene", {
        component: "content-writer",
        pathology: "generic-openers",
        activationBeacon: "thread-hook-draft",
        patchSummary: "Lead with concrete empirical metric in sentence 1.",
        pairedDeltas: [0.11, 0.14, 0.12, 0.15, 0.13],
      });
      expect(gene.promoted).toBe(true);

      await callRpc<ImpatientBanditEvaluation>("m8RecordDelayedKpi", {
        contractId: contract.contractId,
        armId: "hook-a",
        window: "24h",
        impressions: 300,
        conversions: 45,
        surrogateScore: 0.9,
        revenueUsd: 120,
      });
      const kpi = await callRpc<ImpatientBanditEvaluation>("m8RecordDelayedKpi", {
        contractId: contract.contractId,
        armId: "hook-b",
        window: "24h",
        impressions: 300,
        conversions: 6,
        surrogateScore: 0.25,
        revenueUsd: 15,
      });
      expect(kpi.recommendedArmId).toBe("hook-a");
      expect(kpi.eliminatedArmIds).toEqual(["hook-b"]);

      const overview = await callRpc<M8OverviewOutput>("m8GetOverview", { projectId: "proj-growth" });
      expect(overview.contracts.length).toBe(1);
      expect(overview.promotedGenes.length).toBe(1);
      expect(overview.totalVariants).toBe(2);
      expect(overview.totalKpiObservations).toBe(2);

      // Direct service kill-gate persistence check
      const service = createCreativePortfolioService({ repo: createPortfolioSqliteRepo(host.bb) });
      const kill = service.checkKillGates(contract.contractId, {
        elapsedHours: 100,
        sampleSize: 500,
        adoptionRate: 0.02,
        spentTokenUsd: 99,
        observedDeltaPct: 1,
      });
      expect(kill.verdict).toBe("kill");
      expect(service.getOverview({ projectId: "proj-growth" }).contracts[0]?.status).toBe("killed");
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
