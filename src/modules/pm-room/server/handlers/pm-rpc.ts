import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type {
  PmGetProjectPassportInput,
  PmGetProjectPassportOutput,
  PmOnboardProjectInput,
  PmOnboardProjectOutput,
  PmSaveIdeaOrMilestoneInput,
  PmSaveIdeaOrMilestoneOutput,
} from "@/src/contracts/pm-schemas";
import type { RpcContract } from "@/src/contracts/rpc";
import { extractVkCaller, requireOperator } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createPassportForScreens } from "../services/passport-for-screens";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ModelChoiceService } from "../services/model-choice-service";
import type { PmRoomService } from "../services/pm-room-service";
import type { SettingsService } from "../services/settings-service";

type FullRpcHandlers = ExperimentalPluginRpcHandlersWithContext<RpcContract>;

type ExistingPmRpcHandlers = Pick<
  FullRpcHandlers,
  | "pmGetWorldModel"
  | "pmGroundProject"
  | "pmSaveDiscoveryDraft"
  | "pmRequestAbcChoice"
  | "pmApproveDiscoveryBrief"
  | "pmListConnectedSections"
  | "pmListDiscoveryBriefs"
  | "pmGetComposerPrefs"
  | "pmSetComposerPrefs"
  | "settingsGet"
  | "settingsUpdate"
  | "pmChangeProjectCard"
  | "pmPutSetupStepAside"
  | "modelsInUse"
  | "projectSettingsGet"
  | "projectSettingsUpdate"
>;

export interface PmOnboardingRpcHandlers {
  pmGetProjectPassport(
    input: PmGetProjectPassportInput,
    ctx: ExperimentalPluginRpcHandlerContext,
  ): Promise<PmGetProjectPassportOutput>;
  pmOnboardProject(
    input: PmOnboardProjectInput,
    ctx: ExperimentalPluginRpcHandlerContext,
  ): Promise<PmOnboardProjectOutput>;
  pmSaveIdeaOrMilestone(
    input: PmSaveIdeaOrMilestoneInput,
    ctx: ExperimentalPluginRpcHandlerContext,
  ): Promise<PmSaveIdeaOrMilestoneOutput>;
}

export type PmRpcHandlers = ExistingPmRpcHandlers & PmOnboardingRpcHandlers;

export interface PmRpcHandlerOptions {
  pmRoomService: PmRoomService;
  settingsService: SettingsService;
  modelChoiceService: ModelChoiceService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
  includeOnboardingHandlers?: boolean;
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
  const modelChoiceService = options.modelChoiceService;
  const coreBridgeService = options.coreBridgeService;
  const passportForScreens = createPassportForScreens({
    read: (input, signal) => pmRoomService.getProjectPassport({ ...input, ...(signal === undefined ? {} : { signal }) }),
    tellScreens: (event) => coreBridgeService.publishRealtime("graph-orchestrator", event), nowFn: () => Date.now(),
  });
  coreBridgeService.onPublished((payload) => passportForScreens.hear(payload));

  const handlers: PmRpcHandlers = {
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

    async pmGetProjectPassport(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmGetProjectPassport");
      try {
        logger.debug("rpc", "RPC pmGetProjectPassport called", {
          caller,
          projectId: input.projectId,
        });
        return await passportForScreens.get(input, operationSignal(ctx));
      } catch (error) {
        logger.error("rpc", "RPC pmGetProjectPassport failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmOnboardProject(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmOnboardProject");
      try {
        logger.debug("rpc", "RPC pmOnboardProject called", {
          caller,
          projectId: input.projectId,
          importAiFactory: input.importAiFactory,
        });
        return await pmRoomService.onboardProject({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmOnboardProject failed", {
          caller,
          projectId: input.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    async pmSaveIdeaOrMilestone(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:pmSaveIdeaOrMilestone");
      try {
        logger.debug("rpc", "RPC pmSaveIdeaOrMilestone called", {
          caller,
          projectId: input.projectId,
          kind: input.kind,
        });
        return await pmRoomService.saveIdeaOrMilestone({ ...input, signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC pmSaveIdeaOrMilestone failed", {
          caller,
          projectId: input.projectId,
          kind: input.kind,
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
        requireOperator(ctx);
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

    async pmListConnectedSections({ projectId }, ctx) {
      return pmRoomService.listConnectedSections({ projectId, signal: operationSignal(ctx) });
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

    async pmChangeProjectCard(input, ctx) {
      requireOperator(ctx);
      return pmRoomService.changeProjectCard({ ...input, signal: operationSignal(ctx) });
    },

    async pmPutSetupStepAside(input, ctx) {
      requireOperator(ctx);
      return pmRoomService.putSetupStepAside({ ...input, signal: operationSignal(ctx) });
    },

    async modelsInUse({ hostId, roleModels }) {
      return modelChoiceService.fillOpenRoles(roleModels, hostId);
    },

    async projectSettingsGet(input, ctx) {
      const section = await pmRoomService.findSection({ ...input, signal: operationSignal(ctx) });
      return {
        ...await settingsService.getProjectSettings(section), settings: await settingsService.getSettings(section),
        section: section.folder === null ? null : section,
      };
    },

    async projectSettingsUpdate(input) {
      return settingsService.updateProjectSettings(input);
    },

    async settingsUpdate({ shownIn, ...changes }, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:pm:settingsUpdate");
      try {
        logger.debug("rpc", "RPC settingsUpdate called", { caller });
        return shownIn === undefined ? await settingsService.updateSettings(changes)
          : await settingsService.updateSettingsShownIn(shownIn, changes) ?? { ok: false, reasonCode: "own_settings_hold" };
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

  if (options.includeOnboardingHandlers !== true) {
    for (const methodName of ["pmGetProjectPassport", "pmOnboardProject", "pmChangeProjectCard", "pmPutSetupStepAside", "pmSaveIdeaOrMilestone"] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(handlers, methodName);
      if (descriptor !== undefined) {
        Object.defineProperty(handlers, methodName, { ...descriptor, enumerable: false });
      }
    }
  }

  return handlers;
}
