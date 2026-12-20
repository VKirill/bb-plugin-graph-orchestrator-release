import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  delayedKpiRecordInputSchema,
  portfolioEvaluateInputSchema,
} from "@/src/contracts/m8-portfolio-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { CreativePortfolioService } from "../services/creative-portfolio-service";

export const M8_PORTFOLIO_TOOL_NAMES = [
  "graph_orchestrator_m8_portfolio",
  "graph_orchestrator_m8_kpi",
] as const;

export type M8PortfolioToolName = (typeof M8_PORTFOLIO_TOOL_NAMES)[number];

export interface PortfolioToolsDeps {
  service: CreativePortfolioService;
  coreBridgeService: CoreBridgeService;
}

export function registerPortfolioTools(bb: BbPluginApi, deps: PortfolioToolsDeps): void {
  bb.agents.registerTool({
    name: "graph_orchestrator_m8_portfolio",
    description: "Evaluate parallel NGT creative variants with Vendi Score, cosine > 0.95 clone rejection, Novelty-First k-NN, and Chebyshev MOEA/D QD-Rec ranking.",
    parameters: portfolioEvaluateInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_m8_portfolio");
      try {
        return JSON.stringify(deps.service.evaluatePortfolio(params));
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_m8_kpi",
    description: "Record delayed KPI attribution (6h/24h/72h/30d) for a creative arm and run Impatient Bandits + P1 Spearman surrogate guard.",
    parameters: delayedKpiRecordInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_m8_kpi");
      try {
        return JSON.stringify(deps.service.recordDelayedKpi(params));
      } finally {
        endOp();
      }
    },
  });
}
