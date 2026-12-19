import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { SpecRpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { SpecPlannerService } from "../services/spec-planner-service";
import { authorizeSpecOperation, type SpecPlannerOperation } from "./spec-auth";

type FullSpecRpcHandlers = ExperimentalPluginRpcHandlersWithContext<SpecRpcContract>;

export type SpecRpcHandlers = Pick<
  FullSpecRpcHandlers,
  | "specRunCouncil"
  | "specGenerateDoc"
  | "specForkDag"
  | "specSubmitCritic"
  | "specVerifyTddLock"
  | "specGetRunArtifacts"
>;

export interface SpecRpcHandlerOptions {
  specPlannerService: SpecPlannerService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function fieldFromCallerBags(ctx: ExperimentalPluginRpcHandlerContext, field: string): string | undefined {
  const contextRecord = ctx as unknown as Record<string, unknown>;
  const direct = stringValue(contextRecord[field]);
  if (direct !== undefined) {
    return direct;
  }
  for (const key of ["experimental_vkCaller", "experimental_caller"]) {
    const callerBag = contextRecord[key];
    if (isRecord(callerBag)) {
      const value = stringValue(callerBag[field]);
      if (value !== undefined) {
        return value;
      }
    }
  }
  return undefined;
}

function authorizeRpcSpecOperation(
  ctx: ExperimentalPluginRpcHandlerContext,
  coreBridgeService: CoreBridgeService,
  specPlannerService: SpecPlannerService,
  runId: string,
  operation: SpecPlannerOperation,
): void {
  authorizeSpecOperation({
    caller: ctx,
    threadId: fieldFromCallerBags(ctx, "threadId"),
    projectId: fieldFromCallerBags(ctx, "projectId"),
    operation,
    runId,
    coreBridgeService,
    specPlannerService,
    channel: "rpc",
  });
}

export function createSpecRpcHandlers(options: SpecRpcHandlerOptions): SpecRpcHandlers {
  const logger = options.logger ?? createLogger("SpecRpcHandlers");
  const specPlannerService = options.specPlannerService;
  const coreBridgeService = options.coreBridgeService;

  return {
    specRunCouncil(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specRunCouncil");
      try {
        logger.debug("rpc", "RPC specRunCouncil called", {
          caller,
          runId: input.runId,
          gateStage: input.gateStage,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "council");
        return specPlannerService.runProductCouncil(input);
      } catch (error) {
        logger.error("rpc", "RPC specRunCouncil failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async specGenerateDoc(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specGenerateDoc");
      try {
        logger.debug("rpc", "RPC specGenerateDoc called", {
          caller,
          runId: input.runId,
          scopeTier: input.scopeTier,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "generate_doc");
        return await specPlannerService.generateSpecAndAdr(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC specGenerateDoc failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async specForkDag(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specForkDag");
      try {
        logger.debug("rpc", "RPC specForkDag called", {
          caller,
          runId: input.runId,
          mutationOp: input.mutation.op,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "fork_dag");
        return await specPlannerService.forkDagWithSmartOp(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC specForkDag failed", {
          caller,
          runId: input.runId,
          mutationOp: input.mutation.op,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    specSubmitCritic(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specSubmitCritic");
      try {
        logger.debug("rpc", "RPC specSubmitCritic called", {
          caller,
          runId: input.runId,
          specId: input.specId ?? null,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "critic");
        return specPlannerService.submitPlanCritic(input);
      } catch (error) {
        logger.error("rpc", "RPC specSubmitCritic failed", {
          caller,
          runId: input.runId,
          specId: input.specId ?? null,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async specVerifyTddLock(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specVerifyTddLock");
      try {
        logger.debug("rpc", "RPC specVerifyTddLock called", {
          caller,
          runId: input.runId,
          specId: input.specId ?? null,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "tdd_lock");
        return await specPlannerService.verifyTddFailFirst(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC specVerifyTddLock failed", {
          caller,
          runId: input.runId,
          specId: input.specId ?? null,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    specGetRunArtifacts(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.specGetRunArtifacts");
      try {
        logger.debug("rpc", "RPC specGetRunArtifacts called", {
          caller,
          runId: input.runId,
        });
        authorizeRpcSpecOperation(ctx, coreBridgeService, specPlannerService, input.runId, "get_artifacts");
        return specPlannerService.getRunArtifacts(input.runId, {
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.offset === undefined ? {} : { offset: input.offset }),
        });
      } catch (error) {
        logger.error("rpc", "RPC specGetRunArtifacts failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
