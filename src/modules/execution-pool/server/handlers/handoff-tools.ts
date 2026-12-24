import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  handoffGetStatusInputSchema,
  handoffStartPipelineInputSchema,
} from "@/src/contracts/handoff-schemas";
import { STAGE_RESULT_TOOL_NAME, stageResultInputSchema } from "@/src/contracts/stage-result-schemas";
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
    description:
      "Start an autonomous server-side BB handoff pipeline for a feature, fix, docs, or research goal. " +
      "Write goal as one short task (up to 2500 characters): Result in one sentence; Files, the known source files with paths; Do not. What must be true at the end goes into doneWhen. " +
      "Name places as path:line instead of pasting code, and leave the discussion out. " +
      "Copy the owner's own sentences into ownerWords unchanged: the plan and the result are measured by them. " +
      "When the files are known and the request holds several results, keep the whole request in goal and add cards, one per result: they start at once and in parallel unless dependsOn says otherwise. " +
      "When files or cause are unknown, leave cards out: the run finds them first. " +
      "ok:false means nothing was started; message says what to correct before the same call is repeated.",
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

  // Not part of HANDOFF_TOOL_NAMES: BB shows it only to the agents of a run.
  bb.agents.registerTool({
    name: STAGE_RESULT_TOOL_NAME,
    description: "Hand in the result of your stage of the run. Answers at once: taken, or what to correct. The last form counts.",
    // Not the zod schema: BB would refuse a misshapen form on its own, and an earlier form would stay valid.
    parameters: z.toJSONSchema(stageResultInputSchema, { io: "input" }) as Record<string, unknown>,
    async execute(params: unknown, ctx) {
      const endOp = coreBridgeService.beginOperation("tool:" + STAGE_RESULT_TOOL_NAME);
      try {
        const threadId = typeof ctx?.threadId === "string" ? ctx.threadId.trim() : "";
        const answer = await handoffDriverService.submitStageResultAsync(threadId, params);
        logger.debug("tool", "Stage result handed in", { threadId, ok: answer.ok, stage: answer.stage });
        return JSON.stringify(answer);
      } finally {
        endOp();
      }
    },
  });
}
