import {
  delayedKpiRecordInputSchema,
  goalContractInputSchema,
  harnessGeneRegisterInputSchema,
  killGateCheckInputSchema,
  m8OverviewInputSchema,
  portfolioEvaluateInputSchema,
  proctorJudgeInputSchema,
  type DelayedKpiRecordCallInput,
  type GoalContractCallInput,
  type GoalContractRecord,
  type HarnessGeneRecord,
  type HarnessGeneRegisterCallInput,
  type ImpatientBanditEvaluation,
  type KillGateCheckInput,
  type KillGateEvaluation,
  type M8OverviewCallInput,
  type M8OverviewOutput,
  type PortfolioEvaluateCallInput,
  type PortfolioEvaluateOutput,
  type ProctorJudgeCallInput,
  type ProctorJudgeOutput,
} from "@/src/contracts/m8-portfolio-schemas";
import {
  evaluateKillGates,
  evaluatePortfolioDiversityAndQdRec,
} from "../../models/goal-contract-and-diversity";
import { evaluateImpatientBandits } from "../../models/impatient-bandits";
import {
  evaluatePairedTwoSigmaGate,
  evaluateProctorAndDecisionModel,
} from "../../models/proctor-judge-and-genes";
import type { PortfolioSqliteRepo } from "../repositories/portfolio-sqlite-repo";

export interface CreativePortfolioService {
  createGoalContract(input: GoalContractCallInput): GoalContractRecord;
  checkKillGates(contractId: string, actuals: KillGateCheckInput): KillGateEvaluation;
  evaluatePortfolio(input: PortfolioEvaluateCallInput): PortfolioEvaluateOutput;
  runProctorAndJudge(input: ProctorJudgeCallInput): ProctorJudgeOutput;
  registerHarnessGene(input: HarnessGeneRegisterCallInput): HarnessGeneRecord;
  recordDelayedKpi(input: DelayedKpiRecordCallInput): ImpatientBanditEvaluation;
  getOverview(input?: M8OverviewCallInput): M8OverviewOutput;
}

export function createCreativePortfolioService(deps: {
  repo: PortfolioSqliteRepo;
}): CreativePortfolioService {
  return {
    createGoalContract(input) {
      const parsed = goalContractInputSchema.parse(input);
      return deps.repo.createContract(parsed);
    },

    checkKillGates(contractId, actuals) {
      const parsed = killGateCheckInputSchema.parse(actuals);
      const contract = deps.repo.getContract(contractId);
      if (contract === null) {
        throw new Error("Goal contract not found: " + contractId);
      }
      const evaluation = evaluateKillGates(contract, parsed);
      if (evaluation.verdict === "kill" && contract.status === "active") {
        deps.repo.updateContractStatus(contractId, "killed", evaluation.reasons.join(" "));
      }
      return evaluation;
    },

    evaluatePortfolio(input) {
      const parsed = portfolioEvaluateInputSchema.parse(input);
      const contract = deps.repo.getContract(parsed.contractId);
      if (contract === null) {
        throw new Error("Goal contract not found: " + parsed.contractId);
      }
      const result = evaluatePortfolioDiversityAndQdRec({
        variants: parsed.variants,
        cloneCosineThreshold: parsed.cloneCosineThreshold,
        objectiveWeights: parsed.objectiveWeights,
      });
      deps.repo.savePortfolioEvaluations(parsed.contractId, result.vendiScore, result.evaluations);
      return {
        contractId: parsed.contractId,
        vendiScore: result.vendiScore,
        keptCount: result.keptCount,
        rejectedCloneCount: result.rejectedCloneCount,
        winnerVariantId: result.winnerVariantId,
        variants: result.evaluations,
      };
    },

    runProctorAndJudge(input) {
      const parsed = proctorJudgeInputSchema.parse(input);
      const contract = deps.repo.getContract(parsed.contractId);
      if (contract === null) {
        throw new Error("Goal contract not found: " + parsed.contractId);
      }
      return evaluateProctorAndDecisionModel(contract, parsed);
    },

    registerHarnessGene(input) {
      const parsed = harnessGeneRegisterInputSchema.parse(input);
      const gate = evaluatePairedTwoSigmaGate(parsed.pairedDeltas);
      return deps.repo.insertGene({
        component: parsed.component,
        pathology: parsed.pathology,
        activationBeacon: parsed.activationBeacon,
        patchSummary: parsed.patchSummary,
        sampleCount: gate.sampleCount,
        meanDelta: gate.meanDelta,
        zScore: gate.zScore,
        promoted: gate.promoted,
      });
    },

    recordDelayedKpi(input) {
      const parsed = delayedKpiRecordInputSchema.parse(input);
      const contract = deps.repo.getContract(parsed.contractId);
      if (contract === null) {
        throw new Error("Goal contract not found: " + parsed.contractId);
      }
      deps.repo.recordKpiObservation({
        contractId: parsed.contractId,
        armId: parsed.armId,
        window: parsed.window,
        impressions: parsed.impressions,
        conversions: parsed.conversions,
        surrogateScore: parsed.surrogateScore,
        revenueUsd: parsed.revenueUsd,
      });
      const aggregates = deps.repo.aggregateKpiArms(parsed.contractId, parsed.window);
      return evaluateImpatientBandits(parsed.contractId, parsed.window, aggregates);
    },

    getOverview(input) {
      const parsed = m8OverviewInputSchema.parse(input ?? {});
      const totals = deps.repo.getTotals();
      return {
        contracts: deps.repo.listContracts(parsed.projectId),
        promotedGenes: deps.repo.listPromotedGenes(),
        totalVariants: totals.totalVariants,
        totalKpiObservations: totals.totalKpiObservations,
      };
    },
  };
}
