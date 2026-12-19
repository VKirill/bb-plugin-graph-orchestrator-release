import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { DistillerRpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { DistillerService } from "../services/distiller-service";

type FullDistillerRpcHandlers = ExperimentalPluginRpcHandlersWithContext<DistillerRpcContract>;

export type DistillerRpcHandlers = Pick<
  FullDistillerRpcHandlers,
  | "distillerRecordEvent"
  | "distillerEvaluateCandidate"
  | "distillerRunCycle"
  | "distillerVerifyIdentityManifest"
  | "distillerGetOverview"
>;

export interface DistillerRpcHandlersDeps {
  distillerService: DistillerService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

export function createDistillerRpcHandlers(deps: DistillerRpcHandlersDeps): DistillerRpcHandlers {
  const logger = deps.logger ?? createLogger("DistillerRpcHandlers");
  const distillerService = deps.distillerService;
  const coreBridgeService = deps.coreBridgeService;

  return {
    distillerRecordEvent(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.distillerRecordEvent");
      try {
        logger.debug("rpc", "RPC distillerRecordEvent called", {
          caller,
          projectId: input.projectId,
          routeKind: input.routeKind,
          sourceKind: input.sourceKind,
        });
        return distillerService.recordEvent(input);
      } catch (error) {
        logger.error("rpc", "RPC distillerRecordEvent failed", {
          caller,
          projectId: input.projectId,
          routeKind: input.routeKind,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async distillerEvaluateCandidate(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.distillerEvaluateCandidate");
      try {
        logger.debug("rpc", "RPC distillerEvaluateCandidate called", {
          caller,
          routeKind: input.routeKind,
          targetSkillPath: input.targetSkillPath,
          targetRegime: input.targetRegime,
          claimCount: input.claims.length,
        });
        return await distillerService.evaluateAndPromoteCandidate(input, {
          signal: operationSignal(ctx),
        });
      } catch (error) {
        logger.error("rpc", "RPC distillerEvaluateCandidate failed", {
          caller,
          routeKind: input.routeKind,
          targetSkillPath: input.targetSkillPath,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    distillerRunCycle(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.distillerRunCycle");
      try {
        logger.debug("rpc", "RPC distillerRunCycle called", {
          caller,
          projectId: input.projectId ?? null,
          routeKind: input.routeKind,
          baselineScore: input.baselineScore,
        });
        return distillerService.runRegimeDistillCycle(input);
      } catch (error) {
        logger.error("rpc", "RPC distillerRunCycle failed", {
          caller,
          projectId: input.projectId ?? null,
          routeKind: input.routeKind,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async distillerVerifyIdentityManifest(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.distillerVerifyIdentityManifest");
      try {
        logger.debug("rpc", "RPC distillerVerifyIdentityManifest called", {
          caller,
          workspaceRoot: input.workspaceRoot,
          hostId: input.hostId,
          manifestPathCount: input.manifestRelPaths.length,
        });
        return await distillerService.verifyIdentityManifest(input, {
          signal: operationSignal(ctx),
        });
      } catch (error) {
        logger.error("rpc", "RPC distillerVerifyIdentityManifest failed", {
          caller,
          workspaceRoot: input.workspaceRoot,
          hostId: input.hostId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    distillerGetOverview(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.distillerGetOverview");
      try {
        logger.debug("rpc", "RPC distillerGetOverview called", {
          caller,
          projectId: input.projectId ?? null,
          routeKind: input.routeKind ?? null,
          limit: input.limit,
        });
        return distillerService.getOverview(input);
      } catch (error) {
        logger.error("rpc", "RPC distillerGetOverview failed", {
          caller,
          projectId: input.projectId ?? null,
          routeKind: input.routeKind ?? null,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
