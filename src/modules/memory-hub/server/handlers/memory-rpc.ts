import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { M4RpcContract, RpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { MemoryHubService } from "../services/memory-hub-service";

type FullRpcHandlers = ExperimentalPluginRpcHandlersWithContext<RpcContract>;
type FullM4RpcHandlers = ExperimentalPluginRpcHandlersWithContext<M4RpcContract>;

export type MemoryRpcHandlers = Pick<
  FullRpcHandlers,
  | "memorySyncWiki"
  | "memoryListWiki"
  | "memoryRecordEpisode"
  | "memorySearch"
  | "memoryCompileContextPack"
> & Pick<FullM4RpcHandlers, "memoryListDeadEnds">;

export interface MemoryRpcHandlerOptions {
  memoryHubService: MemoryHubService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

export function createMemoryRpcHandlers(options: MemoryRpcHandlerOptions): MemoryRpcHandlers {
  const logger = options.logger ?? createLogger("MemoryRpcHandlers");
  const service = options.memoryHubService;
  const coreBridgeService = options.coreBridgeService;

  return {
    async memorySyncWiki(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:memory:memorySyncWiki");
      try {
        logger.debug("rpc", "RPC memorySyncWiki called", {
          caller,
          projectId: input.projectId,
          hostId: input.hostId,
        });
        return await service.syncProjectWiki({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC memorySyncWiki failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    memoryListWiki(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:memory:memoryListWiki");
      try {
        logger.debug("rpc", "RPC memoryListWiki called", {
          caller,
          projectId: input.projectId,
          freshOnly: input.freshOnly,
        });
        return service.listProjectWiki(input);
      } catch (error) {
        logger.error("rpc", "RPC memoryListWiki failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    memoryRecordEpisode(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:memory:memoryRecordEpisode");
      try {
        logger.debug("rpc", "RPC memoryRecordEpisode called", {
          caller,
          projectId: input.projectId,
          runId: input.runId,
        });
        return service.recordEpisode(input);
      } catch (error) {
        logger.error("rpc", "RPC memoryRecordEpisode failed", {
          caller,
          projectId: input.projectId,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    memorySearch(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:memory:memorySearch");
      try {
        logger.debug("rpc", "RPC memorySearch called", {
          caller,
          projectId: input.projectId,
          includeStaleWiki: input.includeStaleWiki,
        });
        return service.searchMemory(input);
      } catch (error) {
        logger.error("rpc", "RPC memorySearch failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    memoryListDeadEnds(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.memoryListDeadEnds");
      try {
        logger.debug("rpc", "RPC memoryListDeadEnds called", {
          caller,
          projectId: input.projectId,
          includeExpired: input.includeExpired,
        });
        return service.listDeadEnds(input);
      } catch (error) {
        logger.error("rpc", "RPC memoryListDeadEnds failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    memoryCompileContextPack(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:memory:memoryCompileContextPack");
      try {
        logger.debug("rpc", "RPC memoryCompileContextPack called", {
          caller,
          projectId: input.projectId,
          taskArchetype: input.taskArchetype,
        });
        return service.compileNodeContextPack(input);
      } catch (error) {
        logger.error("rpc", "RPC memoryCompileContextPack failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
