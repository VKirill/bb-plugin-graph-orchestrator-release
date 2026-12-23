import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  compileContextPackInputSchema,
  memorySearchInputSchema,
} from "@/src/contracts/memory-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { MemoryHubService } from "../services/memory-hub-service";

export const MEMORY_TOOL_NAMES = [
  "graph_orchestrator_memory_context",
  "graph_orchestrator_memory_search",
] as const;

export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];

export interface MemoryToolsOptions {
  memoryHubService: MemoryHubService;
  /** Runs of the other sections of the project a chat belongs to. */
  runsElsewhere?: (chat: { projectId: string; threadId: string; signal: AbortSignal }) => Promise<readonly string[]>;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerMemoryTools(bb: BbPluginApi, options: MemoryToolsOptions): void {
  const logger = options.logger ?? createLogger("MemoryTools");
  const service = options.memoryHubService;
  const coreBridgeService = options.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_memory_context",
    description: "Compile a bounded, injection-fenced project memory context pack for an orchestrator node.",
    parameters: compileContextPackInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_memory_context");
      try {
        logger.debug("tool", "Tool graph_orchestrator_memory_context called", {
          caller,
          projectId: params.projectId,
          taskArchetype: params.taskArchetype,
        });
        return JSON.stringify(service.compileNodeContextPack(params));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_memory_context failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_memory_search",
    description: "Search federated memory episodes, project wiki pages, and canonical entities with read-time injection fencing. For the project of this chat it leaves out runs of its other sections.",
    parameters: memorySearchInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_memory_search");
      try {
        logger.debug("tool", "Tool graph_orchestrator_memory_search called", {
          caller,
          projectId: params.projectId,
          includeStaleWiki: params.includeStaleWiki,
        });
        const { projectId, threadId, signal } = ctx;
        // Another project is asked about as a whole. So is this one while nobody can say which section the chat is in.
        const notFromRuns = params.projectId !== projectId ? [] : await options.runsElsewhere?.({ projectId, threadId, signal }).catch((error: unknown) => {
          logger.warn("tool", "The section of a chat is not known; its whole project is searched", { threadId, code: errorCode(error) });
          return [];
        }) ?? [];
        return JSON.stringify(service.searchMemory({ ...params, notFromRuns }));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_memory_search failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
