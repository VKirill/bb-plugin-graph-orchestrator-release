import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  handoffGetStatusInputSchema,
  handoffStartPipelineInputSchema,
} from "@/src/contracts/handoff-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { HandoffDriverService } from "../services/handoff-driver-service";

export const HANDOFF_TOOL_NAMES = [
  "graph_orchestrator_handoff_start",
  "graph_orchestrator_handoff_status",
] as const;

export type HandoffToolName = (typeof HANDOFF_TOOL_NAMES)[number];

export interface HandoffToolsDeps {
  handoffDriverService: HandoffDriverService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerHandoffTools(bb: BbPluginApi, deps: HandoffToolsDeps): void {
  const logger = deps.logger ?? createLogger("HandoffTools");
  const handoffDriverService = deps.handoffDriverService;
  const coreBridgeService = deps.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_handoff_start",
    description: "Start an autonomous server-side BB handoff pipeline for a feature, fix, docs, or research goal.",
    parameters: handoffStartPipelineInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_handoff_start");
      try {
        logger.debug("tool", "Tool graph_orchestrator_handoff_start called", {
          caller,
          runId: params.runId,
          routeKind: params.routeKind,
        });
        const ctxThreadId = typeof ctx?.threadId === "string" && ctx.threadId.trim() !== ""
          ? ctx.threadId.trim()
          : undefined;
        const resolvedParams = {
          ...params,
          ...(params.parentThreadId === undefined && ctxThreadId !== undefined
            ? { parentThreadId: ctxThreadId }
            : {}),
        };
        return JSON.stringify(await handoffDriverService.startPipeline(resolvedParams));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_handoff_start failed", {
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
    name: "graph_orchestrator_handoff_status",
    description: "Inspect the live state, stage threads, and quality-loop progress of an autonomous handoff pipeline.",
    parameters: handoffGetStatusInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_handoff_status");
      try {
        logger.debug("tool", "Tool graph_orchestrator_handoff_status called", {
          caller,
          runId: params.runId,
        });
        return JSON.stringify(handoffDriverService.getStatus(params));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_handoff_status failed", {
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
}
