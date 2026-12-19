import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { RpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { PmRoomService } from "../services/pm-room-service";
import type { SettingsService } from "../services/settings-service";

type FullRpcHandlers = ExperimentalPluginRpcHandlersWithContext<RpcContract>;

export type PmRpcHandlers = Pick<
  FullRpcHandlers,
  | "pmGetWorldModel"
  | "pmGroundProject"
  | "pmSaveDiscoveryDraft"
  | "pmRequestAbcChoice"
  | "pmApproveDiscoveryBrief"
  | "pmListDiscoveryBriefs"
  | "pmGetComposerPrefs"
  | "pmSetComposerPrefs"
  | "settingsGet"
  | "settingsUpdate"
>;

export interface PmRpcHandlerOptions {
  pmRoomService: PmRoomService;
  settingsService: SettingsService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

export function createPmRpcHandlers(options: PmRpcHandlerOptions): PmRpcHandlers {
  const logger = options.logger ?? createLogger("PmRpcHandlers");
  const pmRoomService = options.pmRoomService;
  const settingsService = options.settingsService;
  const coreBridgeService = options.coreBridgeService;

  return {
    async pmGetWorldModel(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmGetWorldModel");
      try {
        logger.debug("rpc", "RPC pmGetWorldModel called", {
          caller,
          projectId: input.projectId,
        });
        return await pmRoomService.getWorldModel({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmGetWorldModel failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmGroundProject(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmGroundProject");
      try {
        logger.debug("rpc", "RPC pmGroundProject called", {
          caller,
          projectId: input.projectId,
          seedWorldModel: input.seedWorldModel,
        });
        return await pmRoomService.groundProject({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmGroundProject failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmSaveDiscoveryDraft(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmSaveDiscoveryDraft");
      try {
        logger.debug("rpc", "RPC pmSaveDiscoveryDraft called", {
          caller,
          projectId: input.projectId,
          touchesUi: input.touchesUi,
        });
        return await pmRoomService.saveDiscoveryDraft(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmSaveDiscoveryDraft failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmRequestAbcChoice(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC pmRequestAbcChoice called", {
          caller,
          threadId: input.threadId,
          briefId: input.briefId,
        });
        return await pmRoomService.requestAbcChoice({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmRequestAbcChoice failed", {
          caller,
          threadId: input.threadId,
          briefId: input.briefId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    async pmApproveDiscoveryBrief(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmApproveDiscoveryBrief");
      try {
        logger.debug("rpc", "RPC pmApproveDiscoveryBrief called", {
          caller,
          briefId: input.briefId,
        });
        return await pmRoomService.approveDiscoveryBrief({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmApproveDiscoveryBrief failed", {
          caller,
          briefId: input.briefId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    pmListDiscoveryBriefs(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmListDiscoveryBriefs");
      try {
        logger.debug("rpc", "RPC pmListDiscoveryBriefs called", {
          caller,
          projectId: input?.projectId,
          status: input?.status,
        });
        return pmRoomService.listDiscoveryBriefs(input ?? undefined);
      } catch (error) {
        logger.error("rpc", "RPC pmListDiscoveryBriefs failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmGetComposerPrefs(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmGetComposerPrefs");
      try {
        logger.debug("rpc", "RPC pmGetComposerPrefs called", {
          caller,
          threadScoped: input.threadId !== null,
        });
        return await settingsService.getComposerPrefs(input.threadId);
      } catch (error) {
        logger.error("rpc", "RPC pmGetComposerPrefs failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmSetComposerPrefs(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmSetComposerPrefs");
      try {
        logger.debug("rpc", "RPC pmSetComposerPrefs called", {
          caller,
          threadScoped: input.threadId !== null,
        });
        return await settingsService.setComposerPrefs(input.threadId, input.prefs, operationSignal(ctx));
      } catch (error) {
        logger.error("rpc", "RPC pmSetComposerPrefs failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async settingsGet(_input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:settingsGet");
      try {
        logger.debug("rpc", "RPC settingsGet called", { caller });
        return await settingsService.getSettingsWithEnvStatus(operationSignal(ctx));
      } catch (error) {
        logger.error("rpc", "RPC settingsGet failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async settingsUpdate(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:settingsUpdate");
      try {
        logger.debug("rpc", "RPC settingsUpdate called", { caller });
        return await settingsService.updateSettings(input);
      } catch (error) {
        logger.error("rpc", "RPC settingsUpdate failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
