import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  reviewComputeVerdictInputSchema,
  reviewRunStage0InputSchema,
} from "@/src/contracts/review-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ReviewGateService } from "../services/review-gate-service";

export const REVIEW_GATE_TOOL_NAMES = [
  "graph_orchestrator_review_stage0",
  "graph_orchestrator_review_verdict",
] as const;

export type ReviewGateToolName = (typeof REVIEW_GATE_TOOL_NAMES)[number];

export interface ReviewToolsDeps {
  reviewGateService: ReviewGateService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerReviewTools(bb: BbPluginApi, deps: ReviewToolsDeps): void {
  const logger = deps.logger ?? createLogger("ReviewTools");
  const reviewGateService = deps.reviewGateService;
  const coreBridgeService = deps.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_review_stage0",
    description: "Run zero-LLM Stage-0 scratch-merge verification for one executed wave DAG node and persist its review cycle.",
    parameters: reviewRunStage0InputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_review_stage0");
      try {
        logger.debug("tool", "Tool graph_orchestrator_review_stage0 called", {
          caller,
          runId: params.runId,
          nodeId: params.nodeId,
          attemptId: params.attemptId,
        });
        const output = await reviewGateService.runStage0(params, { signal: ctx.signal });
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_review_stage0 failed", {
          caller,
          runId: params.runId,
          nodeId: params.nodeId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_review_verdict",
    description: "Compile the 3-Lane Merge Judge verdict and cryptographic acceptance key for a persisted review cycle.",
    parameters: reviewComputeVerdictInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_review_verdict");
      try {
        logger.debug("tool", "Tool graph_orchestrator_review_verdict called", {
          caller,
          reviewId: params.reviewId,
          riskLevel: params.riskLevel,
        });
        const output = reviewGateService.computeVerdict(params);
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_review_verdict failed", {
          caller,
          reviewId: params.reviewId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
