import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  execDispatchNodeToolInputSchema,
  execSpawnRoleThreadRequestSchema,
  execWatchdogTickToolInputSchema,
} from "@/src/contracts/execution-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ExecutionPoolService } from "../services/execution-pool-service";

export const EXECUTION_POOL_TOOL_NAMES = [
  "graph_orchestrator_exec_dispatch",
  "graph_orchestrator_exec_watchdog",
  "graph_orchestrator_spawn_role",
] as const;

export type ExecutionPoolToolName = (typeof EXECUTION_POOL_TOOL_NAMES)[number];

export interface ExecutionToolsDeps {
  executionPoolService: ExecutionPoolService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerExecutionTools(bb: BbPluginApi, deps: ExecutionToolsDeps): void {
  const logger = deps.logger ?? createLogger("ExecutionTools");
  const executionPoolService = deps.executionPoolService;
  const coreBridgeService = deps.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_exec_dispatch",
    description: "Dispatch one wave DAG node into the execution pool with Pilot-First gating, fencing-token issuance, and provider selection.",
    parameters: execDispatchNodeToolInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_exec_dispatch");
      try {
        logger.debug("tool", "Tool graph_orchestrator_exec_dispatch called", {
          caller,
          runId: params.runId,
          nodeId: params.nodeId,
        });
        return JSON.stringify(executionPoolService.dispatchNode(params));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_exec_dispatch failed", {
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
    name: "graph_orchestrator_exec_watchdog",
    description: "Run one 24/7 execution watchdog tick for stalled or quota-failed workers and provider quarantine failover.",
    parameters: execWatchdogTickToolInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_exec_watchdog");
      try {
        logger.debug("tool", "Tool graph_orchestrator_exec_watchdog called", {
          caller,
          runId: params.runId,
        });
        return JSON.stringify(executionPoolService.runWatchdogTick(params));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_exec_watchdog failed", {
          caller,
          runId: params.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_spawn_role",
    description: "Spawn or reuse an isolated role-scoped BB worker thread (pm-readonly, research-readonly, docs-writer, code-worker, or critic) bound to a project and optional run/node.",
    parameters: execSpawnRoleThreadRequestSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_spawn_role");
      try {
        logger.debug("tool", "Tool graph_orchestrator_spawn_role called", {
          caller,
          role: params.role,
          threadKey: params.threadKey,
          projectId: params.projectId,
        });
        return JSON.stringify(await executionPoolService.spawnRoleThread(params));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_spawn_role failed", {
          caller,
          role: params.role,
          threadKey: params.threadKey,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
