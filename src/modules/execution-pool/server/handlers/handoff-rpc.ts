import { defineRpcContract, type ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import {
  handoffGetStatusInputSchema,
  handoffGetStatusOutputSchema,
  handoffListPipelinesInputSchema,
  handoffListPipelinesOutputSchema,
  handoffPauseOrResumeInputSchema,
  handoffPauseOrResumeOutputSchema,
  handoffReleaseInputSchema,
  handoffSidebarThreadStatusesInputSchema,
  handoffSidebarThreadStatusesOutputSchema,
  handoffStartPipelineInputSchema,
  handoffStartPipelineOutputSchema,
} from "@/src/contracts/handoff-schemas";
import { extractVkCaller, isTrustedOperatorCaller, type VkCallerInfo } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { runForScreen, stagesForScreen } from "../../models/for-screens";
import type { HandoffDriverService } from "../services/handoff-driver-service";

export const handoffRpcEndpoints = {
  handoffStartPipeline: {
    input: handoffStartPipelineInputSchema,
    output: handoffStartPipelineOutputSchema,
  },
  handoffGetStatus: {
    input: handoffGetStatusInputSchema,
    output: handoffGetStatusOutputSchema,
  },
  handoffListPipelines: {
    input: handoffListPipelinesInputSchema,
    output: handoffListPipelinesOutputSchema,
  },
  handoffPauseOrResume: {
    input: handoffPauseOrResumeInputSchema,
    output: handoffPauseOrResumeOutputSchema,
  },
  handoffRelease: {
    input: handoffReleaseInputSchema,
    output: handoffPauseOrResumeOutputSchema,
  },
  handoffSidebarThreadStatuses: {
    input: handoffSidebarThreadStatusesInputSchema,
    output: handoffSidebarThreadStatusesOutputSchema,
  },
} as const;

export const handoffRpcContract = defineRpcContract(handoffRpcEndpoints);
export type HandoffRpcContract = typeof handoffRpcContract;

type FullHandoffRpcHandlers = ExperimentalPluginRpcHandlersWithContext<HandoffRpcContract>;

export type HandoffRpcHandlers = Pick<
  FullHandoffRpcHandlers,
  "handoffStartPipeline" | "handoffGetStatus" | "handoffListPipelines" | "handoffPauseOrResume" | "handoffRelease" | "handoffSidebarThreadStatuses"
>;

export interface HandoffRpcHandlersDeps {
  handoffDriverService: HandoffDriverService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operatorAllowed(caller: VkCallerInfo): boolean {
  return isTrustedOperatorCaller(caller);
}

export function createHandoffRpcHandlers(deps: HandoffRpcHandlersDeps): HandoffRpcHandlers {
  const logger = deps.logger ?? createLogger("HandoffRpcHandlers");
  const handoffDriverService = deps.handoffDriverService;
  const coreBridgeService = deps.coreBridgeService;

  return {
    async handoffStartPipeline(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.handoffStartPipeline");
      try {
        logger.debug("rpc", "RPC handoffStartPipeline called", {
          caller,
          runId: input.runId,
          routeKind: input.routeKind,
        });
        if (!operatorAllowed(caller)) {
          logger.warn("rpc", "RPC handoffStartPipeline rejected for an untrusted caller", {
            caller,
            runId: input.runId,
          });
          return { ok: false, reasonCode: "operator_caller_forbidden", pipeline: null };
        }
        return await handoffDriverService.startPipeline(input);
      } catch (error) {
        logger.error("rpc", "RPC handoffStartPipeline failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    handoffGetStatus(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.handoffGetStatus");
      try {
        logger.debug("rpc", "RPC handoffGetStatus called", {
          caller,
          runId: input.runId,
        });
        const { pipeline, stageThreads } = handoffDriverService.getStatus(input);
        return { pipeline: pipeline === null ? null : runForScreen(pipeline), stageThreads: stagesForScreen(stageThreads) };
      } catch (error) {
        logger.error("rpc", "RPC handoffGetStatus failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    handoffListPipelines(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.handoffListPipelines");
      try {
        logger.debug("rpc", "RPC handoffListPipelines called", {
          caller,
          projectId: input.projectId ?? null,
          status: input.status ?? null,
        });
        return handoffDriverService.listPipelines(input);
      } catch (error) {
        logger.error("rpc", "RPC handoffListPipelines failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async handoffPauseOrResume(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.handoffPauseOrResume");
      try {
        logger.debug("rpc", "RPC handoffPauseOrResume called", {
          caller,
          runId: input.runId,
          action: input.action,
        });
        if (!operatorAllowed(caller)) {
          logger.warn("rpc", "RPC handoffPauseOrResume rejected for an untrusted caller", {
            caller,
            runId: input.runId,
            action: input.action,
          });
          return { ok: false, reasonCode: "operator_caller_forbidden", pipeline: null };
        }
        return await handoffDriverService.pauseOrResume(input);
      } catch (error) {
        logger.error("rpc", "RPC handoffPauseOrResume failed", {
          caller,
          runId: input.runId,
          action: input.action,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async handoffRelease(input, ctx) {
      const caller = extractVkCaller(ctx);
      if (!operatorAllowed(caller)) {
        logger.warn("rpc", "RPC handoffRelease rejected for an untrusted caller", { caller, runId: input.runId });
        return { ok: false, reasonCode: "operator_caller_forbidden", pipeline: null };
      }
      const endOp = coreBridgeService.beginOperation("rpc.handoffRelease");
      try {
        return await handoffDriverService.releaseRun(input);
      } finally {
        endOp();
      }
    },

    handoffSidebarThreadStatuses(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.handoffSidebarThreadStatuses");
      try {
        logger.debug("rpc", "RPC handoffSidebarThreadStatuses called", {
          caller,
          keyCount: input.keys.length,
        });
        return handoffDriverService.getSidebarThreadStatuses(input);
      } catch (error) {
        logger.error("rpc", "RPC handoffSidebarThreadStatuses failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
