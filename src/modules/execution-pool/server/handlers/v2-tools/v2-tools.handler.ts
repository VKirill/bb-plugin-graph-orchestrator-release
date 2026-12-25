import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  v2ControlRunInputSchema,
  v2GetRunInputSchema,
  v2ListLessonsInputSchema,
  v2StageResultSchema,
  v2StartRunInputSchema,
} from "@/src/contracts/v2-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { V2_STAGE_RESULT_TOOL_NAME } from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { V2Driver } from "../../services/v2-driver/v2-driver.dto";
import type { V2LessonsService } from "../../services/v2-lessons/v2-lessons.dto";

export const V2_PM_TOOL_NAMES = [
  "graph_orchestrator_run_start",
  "graph_orchestrator_run_status",
  "graph_orchestrator_run_control",
  "graph_orchestrator_lessons",
] as const;

export type V2PmToolName = (typeof V2_PM_TOOL_NAMES)[number];

export interface V2ToolsDeps {
  driver: V2Driver;
  lessons: V2LessonsService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerV2Tools(bb: BbPluginApi, deps: V2ToolsDeps): void {
  const logger = deps.logger ?? createLogger("V2Tools");
  const { driver, lessons, coreBridgeService } = deps;

  bb.agents.registerTool({
    name: "graph_orchestrator_run_start",
    description:
      "Start a 4-step coding run (1-3 slices -> sequential coder + Stage-0 -> 1 cross-model reviewer <= 2 rounds -> Git delivery + 1 short lesson). " +
      "Write goal as one concise specification with target files and acceptance criteria. Copy the owner's own words into ownerWords unchanged. " +
      "If ok is false, read message and resolve it before calling again.",
    parameters: v2StartRunInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_run_start");
      try {
        const ctxThreadId = typeof ctx?.threadId === "string" && ctx.threadId.trim() !== ""
          ? ctx.threadId.trim()
          : (typeof caller.threadId === "string" && caller.threadId.trim() !== "" ? caller.threadId.trim() : undefined);
        const { threadId: requestedThreadId, ...restParams } = params;
        if (requestedThreadId !== undefined && requestedThreadId !== ctxThreadId) {
          logger.warn("runStart", "[FIX:verify-v2-start-thread-binding] Ignored agent-supplied threadId; binding to caller chat", {
            caller,
            projectId: params.projectId,
            requestedThreadId,
            boundThreadId: ctxThreadId ?? null,
          });
        }
        const resolvedParams = {
          ...restParams,
          ...(ctxThreadId !== undefined ? { threadId: ctxThreadId } : {}),
        };
        logger.debug("runStart", "Tool graph_orchestrator_run_start called", {
          caller,
          projectId: resolvedParams.projectId,
          runId: resolvedParams.runId ?? null,
          hasThreadId: resolvedParams.threadId !== undefined,
          boundThreadId: resolvedParams.threadId ?? null,
        });
        const result = await driver.startRun(resolvedParams, "agent");
        const meta = {
          caller,
          ok: result.ok,
          reasonCode: result.reasonCode,
          runId: result.run?.runId ?? resolvedParams.runId ?? null,
          durationMs: Date.now() - startedAt,
        };
        if (!result.ok) {
          logger.warn("runStart", "Tool graph_orchestrator_run_start refused", meta);
        } else {
          logger.debug("runStart", "Tool graph_orchestrator_run_start finished", meta);
        }
        return JSON.stringify(result);
      } catch (error) {
        logger.error("runStart", "Tool graph_orchestrator_run_start failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_run_status",
    description: "Inspect the live state, slices, and stages of a v2 coding run.",
    parameters: v2GetRunInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_run_status");
      try {
        const result = driver.getRun(params.runId);
        logger.debug("runStatus", "Tool graph_orchestrator_run_status answered", {
          caller,
          runId: params.runId,
          kind: result.kind,
          durationMs: Date.now() - startedAt,
        });
        return JSON.stringify(result);
      } catch (error) {
        logger.error("runStatus", "Tool graph_orchestrator_run_status failed", {
          caller,
          runId: params.runId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_run_control",
    description:
      "Pause, resume, continue (only after the owner answered an awaiting_human stop), or close a v2 coding run.",
    parameters: v2ControlRunInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_run_control");
      try {
        logger.debug("runControl", "Tool graph_orchestrator_run_control called", {
          caller,
          runId: params.runId,
          action: params.action,
        });
        const result = await driver.controlRun(params, "agent");
        const meta = {
          caller,
          runId: params.runId,
          action: params.action,
          ok: result.ok,
          reasonCode: result.reasonCode,
          durationMs: Date.now() - startedAt,
        };
        if (!result.ok) {
          logger.warn("runControl", "Tool graph_orchestrator_run_control refused", meta);
        } else {
          logger.debug("runControl", "Tool graph_orchestrator_run_control finished", meta);
        }
        return JSON.stringify(result);
      } catch (error) {
        logger.error("runControl", "Tool graph_orchestrator_run_control failed", {
          caller,
          runId: params.runId,
          action: params.action,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_lessons",
    description: "List saved 1-line project lessons from past delivered v2 runs.",
    parameters: v2ListLessonsInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_lessons");
      try {
        const items = lessons.list(params);
        logger.debug("lessons", "Tool graph_orchestrator_lessons answered", {
          caller,
          projectId: params.projectId,
          count: items.length,
          durationMs: Date.now() - startedAt,
        });
        return JSON.stringify(items);
      } catch (error) {
        logger.error("lessons", "Tool graph_orchestrator_lessons failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  // Internal stage form tool: omitted from V2_PM_TOOL_NAMES and exposed only via stageToolsFor.
  bb.agents.registerTool({
    name: V2_STAGE_RESULT_TOOL_NAME,
    description: "Hand in the structured result of your stage. Returns immediately whether the form was accepted or what to fix.",
    // Raw JSON Schema so malformed agent calls reach submitStageResult and receive corrective guidance.
    parameters: z.toJSONSchema(v2StageResultSchema, { io: "input" }) as Record<string, unknown>,
    async execute(params: unknown, ctx) {
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("tool:" + V2_STAGE_RESULT_TOOL_NAME);
      const threadId = typeof ctx?.threadId === "string" ? ctx.threadId.trim() : "";
      try {
        const answer = await driver.submitStageResult(threadId, params);
        logger.debug("stageResult", "Stage result form submitted", {
          threadId,
          ok: answer.ok,
          durationMs: Date.now() - startedAt,
        });
        return JSON.stringify(answer);
      } catch (error) {
        logger.error("stageResult", "Stage result form submission failed", {
          threadId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
