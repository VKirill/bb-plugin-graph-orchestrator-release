import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  distillerRecordEventInputSchema,
  distillerRunCycleInputSchema,
} from "@/src/contracts/distiller-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { DistillerService } from "../services/distiller-service";

export const DISTILLER_TOOL_NAMES = [
  "graph_orchestrator_distiller_record_event",
  "graph_orchestrator_distiller_run_cycle",
] as const;

export type DistillerToolName = (typeof DISTILLER_TOOL_NAMES)[number];

export interface DistillerToolsDeps {
  distillerService: DistillerService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerDistillerTools(bb: BbPluginApi, deps: DistillerToolsDeps): void {
  const logger = deps.logger ?? createLogger("DistillerTools");
  const distillerService = deps.distillerService;
  const coreBridgeService = deps.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_distiller_record_event",
    description: "Record a Pass/Fail, owner-pushback, or bad/why/good distiller training event with six-hour deduplication.",
    parameters: distillerRecordEventInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_distiller_record_event");
      try {
        logger.debug("tool", "Tool graph_orchestrator_distiller_record_event called", {
          caller,
          projectId: params.projectId,
          routeKind: params.routeKind,
          sourceKind: params.sourceKind,
        });
        const output = distillerService.recordEvent(params);
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_distiller_record_event failed", {
          caller,
          projectId: params.projectId,
          routeKind: params.routeKind,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_distiller_run_cycle",
    description: "Aggregate failure regimes for a route, select the next optimizable repair seam, and persist a distill-cycle run summary.",
    parameters: distillerRunCycleInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_distiller_run_cycle");
      try {
        logger.debug("tool", "Tool graph_orchestrator_distiller_run_cycle called", {
          caller,
          projectId: params.projectId ?? null,
          routeKind: params.routeKind,
          baselineScore: params.baselineScore,
        });
        const output = distillerService.runRegimeDistillCycle(params);
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_distiller_run_cycle failed", {
          caller,
          projectId: params.projectId ?? null,
          routeKind: params.routeKind,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
