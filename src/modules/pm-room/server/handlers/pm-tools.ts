import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  discoveryBriefDraftInputSchema,
  pmGroundProjectInputSchema,
} from "@/src/contracts/pm-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { PmRoomService } from "../services/pm-room-service";

export const PM_TOOL_NAMES = [
  "graph_orchestrator_pm_ground",
  "graph_orchestrator_pm_propose_brief",
] as const;

export type PmToolName = (typeof PM_TOOL_NAMES)[number];

export interface PmToolsOptions {
  pmRoomService: PmRoomService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

const pmProposeBriefToolInputSchema = discoveryBriefDraftInputSchema
  .extend({ promptOwner: z.boolean().optional() })
  .passthrough();

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerPmTools(bb: BbPluginApi, options: PmToolsOptions): void {
  const logger = options.logger ?? createLogger("PmTools");
  const pmRoomService = options.pmRoomService;
  const coreBridgeService = options.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_pm_ground",
    description: "Ground a project repository through RepoWise/GitNexus, ast-grep, or the deterministic filesystem fallback.",
    parameters: pmGroundProjectInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_ground");
      try {
        logger.debug("tool", "Tool graph_orchestrator_pm_ground called", {
          caller,
          projectId: params.projectId,
          seedWorldModel: params.seedWorldModel,
        });
        const report = await pmRoomService.groundProject({ ...params, signal: ctx.signal });
        return JSON.stringify(report);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_pm_ground failed", {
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
    name: "graph_orchestrator_pm_propose_brief",
    description: "Create or update a discovery brief draft for owner G1 review; never self-approve the gate.",
    parameters: pmProposeBriefToolInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_propose_brief");
      try {
        logger.debug("tool", "Tool graph_orchestrator_pm_propose_brief called", {
          caller,
          projectId: params.projectId,
          promptOwner: params.promptOwner === true,
        });
        const { promptOwner, ...draftInput } = params;
        const draft = await pmRoomService.saveDiscoveryDraft(
          draftInput as Record<string, unknown>,
          { signal: ctx.signal },
        );
        if (promptOwner === true && draft.threadId !== null) {
          void pmRoomService.requestAbcChoice({
            threadId: draft.threadId,
            briefId: draft.briefId,
          }).catch((error: unknown) => {
            logger.error("tool", "Background A/B/C owner prompt failed", {
              briefId: draft.briefId,
              code: errorCode(error),
            });
          });
        }
        return JSON.stringify(draft);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_pm_propose_brief failed", {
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
