import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { ReviewRpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ReviewGateService } from "../services/review-gate-service";

type FullReviewRpcHandlers = ExperimentalPluginRpcHandlersWithContext<ReviewRpcContract>;

export type ReviewRpcHandlers = Pick<
  FullReviewRpcHandlers,
  | "reviewRunStage0"
  | "reviewPlanModelInversion"
  | "reviewSubmitFindings"
  | "reviewVerifyFindings"
  | "reviewComputeVerdict"
  | "reviewSubmitHumanDecision"
  | "reviewGetRunCycles"
>;

export interface ReviewRpcHandlersDeps {
  reviewGateService: ReviewGateService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

export function createReviewRpcHandlers(deps: ReviewRpcHandlersDeps): ReviewRpcHandlers {
  const logger = deps.logger ?? createLogger("ReviewRpcHandlers");
  const reviewGateService = deps.reviewGateService;
  const coreBridgeService = deps.coreBridgeService;

  return {
    async reviewRunStage0(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewRunStage0");
      try {
        logger.debug("rpc", "RPC reviewRunStage0 called", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
          attemptId: input.attemptId,
        });
        return await reviewGateService.runStage0(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC reviewRunStage0 failed", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    reviewPlanModelInversion(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewPlanModelInversion");
      try {
        logger.debug("rpc", "RPC reviewPlanModelInversion called", {
          caller,
          authorModel: input.authorModel,
        });
        return reviewGateService.planModelInversion(input);
      } catch (error) {
        logger.error("rpc", "RPC reviewPlanModelInversion failed", {
          caller,
          authorModel: input.authorModel,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    reviewSubmitFindings(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewSubmitFindings");
      try {
        logger.debug("rpc", "RPC reviewSubmitFindings called", {
          caller,
          reviewId: input.reviewId,
          findingCount: input.findings.length,
        });
        return reviewGateService.submitFindings(input);
      } catch (error) {
        logger.error("rpc", "RPC reviewSubmitFindings failed", {
          caller,
          reviewId: input.reviewId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async reviewVerifyFindings(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewVerifyFindings");
      try {
        logger.debug("rpc", "RPC reviewVerifyFindings called", {
          caller,
          reviewId: input.reviewId,
          verifierModel: input.verifierModel,
        });
        return await reviewGateService.verifyFindings(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC reviewVerifyFindings failed", {
          caller,
          reviewId: input.reviewId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    reviewComputeVerdict(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewComputeVerdict");
      try {
        logger.debug("rpc", "RPC reviewComputeVerdict called", {
          caller,
          reviewId: input.reviewId,
          riskLevel: input.riskLevel,
        });
        return reviewGateService.computeVerdict(input);
      } catch (error) {
        logger.error("rpc", "RPC reviewComputeVerdict failed", {
          caller,
          reviewId: input.reviewId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    reviewSubmitHumanDecision(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewSubmitHumanDecision");
      try {
        logger.debug("rpc", "RPC reviewSubmitHumanDecision called", {
          caller,
          reviewId: input.reviewId,
          decision: input.decision,
        });
        return reviewGateService.submitHumanDecision(input, { caller });
      } catch (error) {
        logger.error("rpc", "RPC reviewSubmitHumanDecision failed", {
          caller,
          reviewId: input.reviewId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    reviewGetRunCycles(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.reviewGetRunCycles");
      try {
        logger.debug("rpc", "RPC reviewGetRunCycles called", {
          caller,
          runId: input.runId,
        });
        return reviewGateService.getRunCycles(input);
      } catch (error) {
        logger.error("rpc", "RPC reviewGetRunCycles failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
