import type { ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import type { ExecRpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ExecutionPoolService } from "../services/execution-pool-service";

type FullExecutionRpcHandlers = ExperimentalPluginRpcHandlersWithContext<ExecRpcContract>;

export type ExecutionRpcHandlers = Pick<
  FullExecutionRpcHandlers,
  | "execDispatchNode"
  | "execHeartbeat"
  | "execWatchdogTick"
  | "execReportArtifactConsumption"
  | "execTaintContainment"
  | "execSubmitSpecDelta"
  | "execResolveSpecDelta"
  | "execGetPoolStatus"
  | "execSpawnRoleThread"
>;

export interface ExecutionRpcHandlersDeps {
  executionPoolService: ExecutionPoolService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function createExecutionRpcHandlers(deps: ExecutionRpcHandlersDeps): ExecutionRpcHandlers {
  const logger = deps.logger ?? createLogger("ExecutionRpcHandlers");
  const executionPoolService = deps.executionPoolService;
  const coreBridgeService = deps.coreBridgeService;

  return {
    execDispatchNode(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execDispatchNode");
      try {
        logger.debug("rpc", "RPC execDispatchNode called", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
        });
        return executionPoolService.dispatchNode(input);
      } catch (error) {
        logger.error("rpc", "RPC execDispatchNode failed", {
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

    execHeartbeat(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execHeartbeat");
      try {
        logger.debug("rpc", "RPC execHeartbeat called", {
          caller,
          attemptId: input.attemptId,
          nextStatus: input.nextStatus ?? null,
        });
        return executionPoolService.heartbeatOrComplete(input);
      } catch (error) {
        logger.error("rpc", "RPC execHeartbeat failed", {
          caller,
          attemptId: input.attemptId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    execWatchdogTick(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execWatchdogTick");
      try {
        logger.debug("rpc", "RPC execWatchdogTick called", {
          caller,
          runId: input.runId,
        });
        return executionPoolService.runWatchdogTick(input);
      } catch (error) {
        logger.error("rpc", "RPC execWatchdogTick failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    execReportArtifactConsumption(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execReportArtifactConsumption");
      try {
        logger.debug("rpc", "RPC execReportArtifactConsumption called", {
          caller,
          runId: input.runId,
          consumerNodeId: input.consumerNodeId,
          producerNodeId: input.producerNodeId,
        });
        return executionPoolService.reportArtifactConsumption(input);
      } catch (error) {
        logger.error("rpc", "RPC execReportArtifactConsumption failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    execTaintContainment(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execTaintContainment");
      try {
        logger.debug("rpc", "RPC execTaintContainment called", {
          caller,
          runId: input.runId,
          alertNodeId: input.alertNodeId,
        });
        return executionPoolService.runAirlockTaintContainment(input);
      } catch (error) {
        logger.error("rpc", "RPC execTaintContainment failed", {
          caller,
          runId: input.runId,
          alertNodeId: input.alertNodeId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    execSubmitSpecDelta(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execSubmitSpecDelta");
      try {
        logger.debug("rpc", "RPC execSubmitSpecDelta called", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
          deltaKind: input.deltaKind,
        });
        return executionPoolService.submitSpecDelta(input);
      } catch (error) {
        logger.error("rpc", "RPC execSubmitSpecDelta failed", {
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

    execResolveSpecDelta(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execResolveSpecDelta");
      try {
        logger.debug("rpc", "RPC execResolveSpecDelta called", {
          caller,
          proposalId: input.proposalId,
          resolverRole: input.resolverRole,
        });
        return executionPoolService.resolveSpecDelta(input, { caller });
      } catch (error) {
        logger.error("rpc", "RPC execResolveSpecDelta failed", {
          caller,
          proposalId: input.proposalId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    execGetPoolStatus(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execGetPoolStatus");
      try {
        logger.debug("rpc", "RPC execGetPoolStatus called", {
          caller,
          runId: input.runId,
        });
        return executionPoolService.getPoolStatus(input);
      } catch (error) {
        logger.error("rpc", "RPC execGetPoolStatus failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async execSpawnRoleThread(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.execSpawnRoleThread");
      try {
        logger.debug("rpc", "RPC execSpawnRoleThread called", {
          caller,
          role: input.role,
          threadKey: input.threadKey,
          projectId: input.projectId,
        });
        return await executionPoolService.spawnRoleThread(input);
      } catch (error) {
        logger.error("rpc", "RPC execSpawnRoleThread failed", {
          caller,
          role: input.role,
          threadKey: input.threadKey,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
