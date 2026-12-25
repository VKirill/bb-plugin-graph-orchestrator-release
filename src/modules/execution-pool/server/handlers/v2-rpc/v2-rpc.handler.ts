import type { ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import type { RpcContract } from "@/src/contracts/rpc";
import type { V2ControlSource } from "@/src/contracts/v2-schemas";
import {
  extractVkCaller,
  isTrustedOperatorCaller,
  standingOfCaller,
  type CallerStanding,
  type VkCallerInfo,
} from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { V2Driver } from "../../services/v2-driver/v2-driver.dto";
import type { V2LessonsService } from "../../services/v2-lessons/v2-lessons.dto";

export type V2RpcHandlers = Pick<
  ExperimentalPluginRpcHandlersWithContext<RpcContract>,
  "v2StartRun" | "v2GetRun" | "v2ListRuns" | "v2ControlRun" | "v2ReleaseRun" | "v2ListLessons"
>;

export interface V2RpcHandlersDeps {
  driver: V2Driver;
  lessons: V2LessonsService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operatorAllowed(caller: VkCallerInfo): boolean {
  return isTrustedOperatorCaller(caller);
}

function controlSourceOf(caller: VkCallerInfo): { source: V2ControlSource; standing: CallerStanding } {
  const standing = standingOfCaller(caller);
  return {
    standing,
    source: standing === "owner-app" ? "ui_owner_click" : "cli",
  };
}

export function createV2RpcHandlers(deps: V2RpcHandlersDeps): V2RpcHandlers {
  const logger = deps.logger ?? createLogger("V2Rpc");
  const { driver, lessons, coreBridgeService } = deps;

  return {
    async v2StartRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2StartRun");
      try {
        logger.debug("v2StartRun", "RPC v2StartRun called", {
          caller,
          projectId: input.projectId,
          runId: input.runId ?? null,
        });
        if (!operatorAllowed(caller)) {
          logger.warn("v2StartRun", "RPC v2StartRun rejected for untrusted caller", {
            caller,
            projectId: input.projectId,
          });
          return {
            ok: false,
            reasonCode: "operator_caller_forbidden",
            message: "Only a trusted operator can start a run from the UI.",
            run: null,
          };
        }
        const { source, standing } = controlSourceOf(caller);
        if (source !== "ui_owner_click") {
          logger.debug("v2StartRun", "[FIX:verify-v2-stock-rpc-owner-proof] Unproven RPC caller cannot claim ui_owner_click", {
            caller,
            standing,
            source,
            projectId: input.projectId,
          });
        }
        const result = await driver.startRun(input, source);
        if (!result.ok) {
          logger.warn("v2StartRun", "RPC v2StartRun refused", {
            caller,
            reasonCode: result.reasonCode,
            durationMs: Date.now() - startedAt,
          });
        } else {
          logger.debug("v2StartRun", "RPC v2StartRun answered", {
            caller,
            runId: result.run?.runId ?? null,
            durationMs: Date.now() - startedAt,
          });
        }
        return result;
      } catch (error) {
        logger.error("v2StartRun", "RPC v2StartRun failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },

    v2GetRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2GetRun");
      try {
        const result = driver.getRun(input.runId);
        logger.debug("v2GetRun", "RPC v2GetRun answered", {
          caller,
          runId: input.runId,
          kind: result.kind,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        logger.error("v2GetRun", "RPC v2GetRun failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },

    v2ListRuns(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2ListRuns");
      try {
        const runs = driver.listRuns(input);
        logger.debug("v2ListRuns", "RPC v2ListRuns answered", {
          caller,
          projectId: input.projectId ?? null,
          status: input.status ?? null,
          count: runs.length,
          durationMs: Date.now() - startedAt,
        });
        return runs;
      } catch (error) {
        logger.error("v2ListRuns", "RPC v2ListRuns failed", {
          caller,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async v2ControlRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2ControlRun");
      try {
        logger.debug("v2ControlRun", "RPC v2ControlRun called", {
          caller,
          runId: input.runId,
          action: input.action,
        });
        if (!operatorAllowed(caller)) {
          logger.warn("v2ControlRun", "RPC v2ControlRun rejected for untrusted caller", {
            caller,
            runId: input.runId,
            action: input.action,
          });
          return {
            ok: false,
            reasonCode: "operator_caller_forbidden",
            message: "Only a trusted operator can control a run from the UI.",
            run: null,
          };
        }
        const { source, standing } = controlSourceOf(caller);
        if (source !== "ui_owner_click") {
          logger.debug("v2ControlRun", "[FIX:verify-v2-stock-rpc-owner-proof] Unproven RPC caller cannot claim ui_owner_click", {
            caller,
            standing,
            source,
            runId: input.runId,
            action: input.action,
          });
        }
        const result = await driver.controlRun(input, source);
        if (!result.ok) {
          logger.warn("v2ControlRun", "RPC v2ControlRun refused", {
            caller,
            runId: input.runId,
            action: input.action,
            reasonCode: result.reasonCode,
            durationMs: Date.now() - startedAt,
          });
        } else {
          logger.debug("v2ControlRun", "RPC v2ControlRun answered", {
            caller,
            runId: input.runId,
            action: input.action,
            reasonCode: result.reasonCode,
            durationMs: Date.now() - startedAt,
          });
        }
        return result;
      } catch (error) {
        logger.error("v2ControlRun", "RPC v2ControlRun failed", {
          caller,
          runId: input.runId,
          action: input.action,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async v2ReleaseRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2ReleaseRun");
      try {
        if (!operatorAllowed(caller)) {
          logger.warn("v2ReleaseRun", "RPC v2ReleaseRun rejected for untrusted caller", {
            caller,
            runId: input.runId,
          });
          return {
            ok: false,
            reasonCode: "operator_caller_forbidden",
            message: "Only a trusted operator can release a run from the UI.",
            run: null,
          };
        }
        const { source, standing } = controlSourceOf(caller);
        if (source !== "ui_owner_click") {
          logger.debug("v2ReleaseRun", "[FIX:verify-v2-stock-rpc-owner-proof] Unproven RPC caller cannot claim ui_owner_click", {
            caller,
            standing,
            source,
            runId: input.runId,
          });
        }
        const result = await driver.releaseRun(input.runId, source);
        if (!result.ok) {
          logger.warn("v2ReleaseRun", "RPC v2ReleaseRun refused", {
            caller,
            runId: input.runId,
            reasonCode: result.reasonCode,
            durationMs: Date.now() - startedAt,
          });
        } else {
          logger.debug("v2ReleaseRun", "RPC v2ReleaseRun answered", {
            caller,
            runId: input.runId,
            reasonCode: result.reasonCode,
            durationMs: Date.now() - startedAt,
          });
        }
        return result;
      } catch (error) {
        logger.error("v2ReleaseRun", "RPC v2ReleaseRun failed", {
          caller,
          runId: input.runId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },

    v2ListLessons(input, ctx) {
      const caller = extractVkCaller(ctx);
      const startedAt = Date.now();
      const endOp = coreBridgeService.beginOperation("rpc.v2ListLessons");
      try {
        const items = lessons.list(input);
        logger.debug("v2ListLessons", "RPC v2ListLessons answered", {
          caller,
          projectId: input.projectId,
          count: items.length,
          durationMs: Date.now() - startedAt,
        });
        return items;
      } catch (error) {
        logger.error("v2ListLessons", "RPC v2ListLessons failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
          durationMs: Date.now() - startedAt,
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
