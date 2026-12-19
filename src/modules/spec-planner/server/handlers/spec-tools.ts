import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  specForkDagInputSchema,
  specGenerateDocInputSchema,
  specGetRunArtifactsInputSchema,
  specRunCouncilInputSchema,
  specSubmitCriticInputSchema,
  specVerifyTddLockInputSchema,
} from "@/src/contracts/spec-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { SpecPlannerService } from "../services/spec-planner-service";
import { authorizeSpecOperation, type SpecPlannerOperation } from "./spec-auth";

export const SPEC_PLANNER_TOOL_NAMES = [
  "graph_orchestrator_spec_council",
  "graph_orchestrator_spec_verify",
] as const;

export type SpecPlannerToolName = (typeof SPEC_PLANNER_TOOL_NAMES)[number];

export interface SpecToolsOptions {
  specPlannerService: SpecPlannerService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

export const specCouncilToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("council"),
    input: specRunCouncilInputSchema,
  }),
  z.strictObject({
    operation: z.literal("generate_doc"),
    input: specGenerateDocInputSchema,
  }),
]);

export const specVerifyToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("fork_dag"),
    input: specForkDagInputSchema,
  }),
  z.strictObject({
    operation: z.literal("critic"),
    input: specSubmitCriticInputSchema,
  }),
  z.strictObject({
    operation: z.literal("tdd_lock"),
    input: specVerifyTddLockInputSchema,
  }),
  z.strictObject({
    operation: z.literal("get_artifacts"),
    input: specGetRunArtifactsInputSchema,
  }),
]);

export type SpecCouncilToolInput = z.infer<typeof specCouncilToolInputSchema>;
export type SpecVerifyToolInput = z.infer<typeof specVerifyToolInputSchema>;

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function contextField(ctx: unknown, field: "threadId" | "projectId"): string | undefined {
  if (typeof ctx !== "object" || ctx === null) {
    return undefined;
  }
  const value = (ctx as Record<string, unknown>)[field];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function authorizeToolSpecOperation(
  ctx: unknown,
  coreBridgeService: CoreBridgeService,
  specPlannerService: SpecPlannerService,
  runId: string,
  operation: SpecPlannerOperation,
): void {
  authorizeSpecOperation({
    caller: ctx,
    threadId: contextField(ctx, "threadId"),
    projectId: contextField(ctx, "projectId"),
    operation,
    runId,
    coreBridgeService,
    specPlannerService,
    channel: "tool",
  });
}

export function registerSpecTools(bb: BbPluginApi, options: SpecToolsOptions): void {
  const logger = options.logger ?? createLogger("SpecTools");
  const specPlannerService = options.specPlannerService;
  const coreBridgeService = options.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_spec_council",
    description: "Run or persist a stratified product council, or generate the G2 executable spec and ADR artifacts.",
    parameters: specCouncilToolInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_spec_council");
      try {
        logger.debug("tool", "Tool graph_orchestrator_spec_council called", {
          caller,
          operation: params.operation,
          runId: params.input.runId,
        });
        authorizeToolSpecOperation(
          ctx,
          coreBridgeService,
          specPlannerService,
          params.input.runId,
          params.operation,
        );
        if (params.operation === "council") {
          return JSON.stringify(specPlannerService.runProductCouncil(params.input));
        }
        const output = await specPlannerService.generateSpecAndAdr(params.input, { signal: ctx.signal });
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_spec_council failed", {
          caller,
          operation: params.operation,
          runId: params.input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_spec_verify",
    description: "Fork a SMART wave DAG, submit the G4 plan critic, verify the TDD fail-first lock, or inspect run artifacts.",
    parameters: specVerifyToolInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_spec_verify");
      try {
        logger.debug("tool", "Tool graph_orchestrator_spec_verify called", {
          caller,
          operation: params.operation,
          runId: params.input.runId,
        });
        if (params.operation !== "get_artifacts") {
          authorizeToolSpecOperation(
            ctx,
            coreBridgeService,
            specPlannerService,
            params.input.runId,
            params.operation,
          );
        } else {
          authorizeToolSpecOperation(
            ctx,
            coreBridgeService,
            specPlannerService,
            params.input.runId,
            "get_artifacts",
          );
        }
        if (params.operation === "fork_dag") {
          const output = await specPlannerService.forkDagWithSmartOp(params.input, { signal: ctx.signal });
          return JSON.stringify(output);
        }
        if (params.operation === "critic") {
          return JSON.stringify(specPlannerService.submitPlanCritic(params.input));
        }
        if (params.operation === "tdd_lock") {
          const output = await specPlannerService.verifyTddFailFirst(params.input, { signal: ctx.signal });
          return JSON.stringify(output);
        }
        return JSON.stringify(specPlannerService.getRunArtifacts(params.input.runId, {
          ...(params.input.limit === undefined ? {} : { limit: params.input.limit }),
          ...(params.input.offset === undefined ? {} : { offset: params.input.offset }),
        }));
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_spec_verify failed", {
          caller,
          operation: params.operation,
          runId: params.input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}
