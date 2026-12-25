import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { RpcContract } from "@/src/contracts/rpc";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ModelChoiceService } from "../services/model-choice-service";
import type { SectionService } from "../services/section-service";
import type { SettingsService } from "../services/settings-service";

export type PmRpcHandlers = Pick<
  ExperimentalPluginRpcHandlersWithContext<RpcContract>,
  | "pmGetComposerPrefs"
  | "pmSetComposerPrefs"
  | "settingsGet"
  | "settingsUpdate"
  | "modelsInUse"
  | "projectSettingsGet"
  | "projectSettingsUpdate"
>;

export interface PmRpcHandlerOptions {
  settingsService: SettingsService;
  sectionService: SectionService;
  modelChoiceService: ModelChoiceService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

export function createPmRpcHandlers(options: PmRpcHandlerOptions): PmRpcHandlers {
  const logger = options.logger ?? createLogger("PmRpcHandlers");
  const { settingsService, sectionService, modelChoiceService, coreBridgeService } = options;

  /** Every call is logged, and counts as work in flight until it answers. */
  async function answer<T>(method: string, ctx: ExperimentalPluginRpcHandlerContext, details: Record<string, unknown>, work: () => Promise<T>): Promise<T> {
    const caller = extractVkCaller(ctx);
    const endOp = coreBridgeService.beginOperation("rpc:pm:" + method);
    const startedAt = Date.now();
    try {
      logger.debug("rpc", "RPC " + method + " called", { caller, ...details });
      const result = await work();
      logger.debug("rpc", "RPC " + method + " answered", { caller, durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      logger.error("rpc", "RPC " + method + " failed", { caller, ...details, code: error instanceof Error ? error.name : "unknown" });
      throw error;
    } finally {
      endOp();
    }
  }

  return {
    pmGetComposerPrefs: (input, ctx) => answer("pmGetComposerPrefs", ctx, { threadScoped: input.threadId !== null },
      () => settingsService.getComposerPrefs(input.threadId)),

    pmSetComposerPrefs: (input, ctx) => answer("pmSetComposerPrefs", ctx, { threadScoped: input.threadId !== null },
      () => settingsService.setComposerPrefs(input.threadId, input.prefs, ctx.experimental_signal)),

    settingsGet: (_input, ctx) => answer("settingsGet", ctx, {}, () => settingsService.getCommonSettings()),

    settingsUpdate: ({ shownIn, ...changes }, ctx) => answer("settingsUpdate", ctx, {}, async () =>
      shownIn === undefined ? settingsService.updateSettings(changes)
        : await settingsService.updateSettingsShownIn(shownIn, changes) ?? { ok: false as const, reasonCode: "own_settings_hold" as const }),

    modelsInUse: ({ hostId, roleModels }, ctx) => answer("modelsInUse", ctx, { hostId },
      () => modelChoiceService.fillOpenRoles(roleModels, hostId)),

    projectSettingsGet: (input, ctx) => answer("projectSettingsGet", ctx, { projectId: input.projectId }, async () => {
      const section = await sectionService.findSection({ ...input, signal: ctx.experimental_signal });
      return {
        ...await settingsService.getProjectSettings(section), settings: await settingsService.getSettings(section),
        section: section.folder === null ? null : section,
      };
    }),

    projectSettingsUpdate: (input, ctx) => answer("projectSettingsUpdate", ctx, { projectId: input.section.projectId },
      () => settingsService.updateProjectSettings(input)),
  };
}
