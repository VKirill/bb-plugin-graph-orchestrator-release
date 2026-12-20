import type {
  DelayedKpiRecordCallInput,
  GoalContractCallInput,
  HarnessGeneRegisterCallInput,
  M8OverviewCallInput,
  PortfolioEvaluateCallInput,
  ProctorJudgeCallInput,
} from "@/src/contracts/m8-portfolio-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { CreativePortfolioService } from "../services/creative-portfolio-service";

export interface PortfolioRpcDeps {
  service: CreativePortfolioService;
  coreBridgeService: CoreBridgeService;
}

export function createPortfolioRpcHandlers(deps: PortfolioRpcDeps) {
  return {
    m8CreateGoalContract(input: GoalContractCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8CreateGoalContract");
      try {
        return deps.service.createGoalContract(input);
      } finally {
        endOp();
      }
    },

    m8EvaluatePortfolio(input: PortfolioEvaluateCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8EvaluatePortfolio");
      try {
        return deps.service.evaluatePortfolio(input);
      } finally {
        endOp();
      }
    },

    m8RunProctorAndJudge(input: ProctorJudgeCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8RunProctorAndJudge");
      try {
        return deps.service.runProctorAndJudge(input);
      } finally {
        endOp();
      }
    },

    m8RegisterHarnessGene(input: HarnessGeneRegisterCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8RegisterHarnessGene");
      try {
        return deps.service.registerHarnessGene(input);
      } finally {
        endOp();
      }
    },

    m8RecordDelayedKpi(input: DelayedKpiRecordCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8RecordDelayedKpi");
      try {
        return deps.service.recordDelayedKpi(input);
      } finally {
        endOp();
      }
    },

    m8GetOverview(input: M8OverviewCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m8GetOverview");
      try {
        return deps.service.getOverview(input);
      } finally {
        endOp();
      }
    },
  };
}
