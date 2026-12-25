import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { sessionHears } from "@/src/modules/core-bridge";
import {
  buildOrchestratorStatus,
  createCoreBridgeService,
  type LifecycleDrainOptions,
  type LifecycleHandler,
  type RegisterSessionPoliciesOptions,
} from "@/src/modules/core-bridge/server";
import {
  createExecutionHostClientRepo,
  createGitDeliveryService,
  createReleaseService,
  createRunStage0Service,
  createRunWorkspaceService,
  createV2DriverService,
  createV2LessonsService,
  createV2LessonsSqliteRepo,
  createV2RpcHandlers,
  createV2RunsSqliteRepo,
  registerV2Cli,
  registerV2Tools,
  V2_PM_TOOL_NAMES,
  v2RunCopies,
} from "@/src/modules/execution-pool/server";
import { languagePolicy } from "@/src/modules/pm-room";
import {
  createModelChoiceService,
  createPmHostClientRepo,
  createPmRpcHandlers,
  createProviderCatalogRepo,
  createSectionService,
  createSettingsKvRepo,
  createSettingsService,
  DEFAULT_GIT_DELIVERY_SETTINGS,
} from "@/src/modules/pm-room/server";
import { ALL_MIGRATION_STATEMENTS, verifyEarlierTables } from "@/src/shared/earlier-tables";
import { createLogger } from "@/src/shared/logger";

type BbPluginApi = Parameters<typeof createCoreBridgeService>[0];

export const ALL_PLUGIN_TOOL_NAMES = [...V2_PM_TOOL_NAMES] as const;
export { ALL_MIGRATION_STATEMENTS };

const logger = createLogger("GraphOrchestratorServer");
let activeLifecycleHandler: LifecycleHandler | null = null;

async function drainActiveLifecycle(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }> {
  if (activeLifecycleHandler === null) {
    return { drained: true, remaining: 0, timedOut: false };
  }
  return activeLifecycleHandler.drain(opts);
}

export interface VkLifecycleContext {
  pluginId?: string;
  action?: "enable" | "disable" | "remove" | "reload" | "shutdown" | (string & {});
  deadline?: number;
  instanceId?: string;
  signal?: AbortSignal;
}

export interface VkLifecycleExport {
  (ctx?: VkLifecycleContext): Promise<void>;
  drain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }>;
  onDrain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }>;
}

async function handleVkLifecycle(ctx?: VkLifecycleContext): Promise<void> {
  const action = ctx?.action;
  if (action === "reload" || action === "shutdown" || action === "disable" || action === "remove") {
    const remainingMs = ctx?.deadline === undefined ? undefined : Math.max(0, ctx.deadline - Date.now());
    await drainActiveLifecycle(remainingMs === undefined ? undefined : { timeoutMs: remainingMs });
  }
}

export const experimental_vkLifecycle: VkLifecycleExport = Object.assign(handleVkLifecycle, {
  drain: drainActiveLifecycle,
  onDrain: drainActiveLifecycle,
});

export interface RegisterPluginServerOptions {
  nowFn?: () => number;
}

const SWITCHED_OFF_RULE =
  "Graph Orchestrator is switched off for this chat. Work directly as an ordinary chat assistant and do not call graph_orchestrator_* tools.";

const V2_PM_WORKFLOW_RULE = [
  "Graph Orchestrator v2 workflow (strict 4-step coding pipeline):",
  "1. Clarify the programming task in plain language with the owner and confirm a short, concrete goal.",
  "2. Call graph_orchestrator_run_start with projectId, title, goal, and the owner's own sentences unchanged in ownerWords.",
  "3. Output ::graph-orch{run=\"<runId>\"} so the owner sees live progress.",
  "4. If the run stops with awaiting_human, explain the exact question or blocker to the owner and WAIT. Never call continue or start a replacement run on your own.",
  "5. When a delivered run reports a 1-line lesson and hindsight_retain is available, call hindsight_retain once with that lesson.",
].join("\n");

export function registerPluginServer(bb: BbPluginApi, options?: RegisterPluginServerOptions): void {
  const db = bb.storage.database();
  db.pragma("foreign_keys = ON");
  verifyEarlierTables(createLogger("EarlierTables"));
  bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);

  const nowFn = options?.nowFn ?? (() => Date.now());
  const coreBridgeService = createCoreBridgeService(bb);
  const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
  const settingsService = createSettingsService({ settingsKvRepo, coreBridgeService });
  void settingsService.getCommonSettings().catch(() => undefined);
  void settingsService.getComposerPrefs(null).catch(() => undefined);

  coreBridgeService.watchMessages(({ threadId, isRoot }) => {
    if (isRoot) settingsService.keepAsBegun(threadId);
  });

  const pmHostClientRepo = createPmHostClientRepo(bb);
  const sectionService = createSectionService({
    coreBridgeService,
    locateSections: (input, call) => pmHostClientRepo.locateSections(input, call),
  });
  const modelChoiceService = createModelChoiceService({ catalog: createProviderCatalogRepo(bb), nowFn });
  const executionHostClientRepo = createExecutionHostClientRepo(bb);
  const v2RunsRepo = createV2RunsSqliteRepo(bb, { nowFn });
  const v2LessonsRepo = createV2LessonsSqliteRepo(bb, { nowFn });

  const getGitDeliverySettings = async (section: SectionOrProject): Promise<GitDeliverySettings> =>
    (await settingsService.getSettings(section)).gitDelivery ?? DEFAULT_GIT_DELIVERY_SETTINGS;
  const baseBranchOfProject = async (section: SectionOrProject): Promise<string | null> => {
    const { isOwn, changes } = await settingsService.getProjectSettings(section);
    return isOwn ? changes.gitDelivery?.baseBranch ?? null : null;
  };

  const runWorkspaceService = createRunWorkspaceService({
    coreBridgeService,
    hostCaller: executionHostClientRepo,
    getGitDeliverySettings,
    baseBranchOfProject,
    ...v2RunCopies(v2RunsRepo),
  });
  const runStage0Service = createRunStage0Service({
    executionHost: executionHostClientRepo,
    openStartingCode: (run) => runWorkspaceService.openStartingCode(run),
    resolveEnvironmentWorkspace: (input) => coreBridgeService.resolveEnvironmentWorkspace(input),
    resolveHostOfFolder: async (input) => (await sectionService.findSection(input)).hostId,
    nowFn,
  });
  const gitDeliveryService = createGitDeliveryService({
    coreBridgeService,
    hostCaller: executionHostClientRepo,
    getGitDeliverySettings,
    releaseRunWorkspace: (run) => runWorkspaceService.release(run),
  });
  const releaseService = createReleaseService({ hostCaller: executionHostClientRepo, git: gitDeliveryService });
  const v2LessonsService = createV2LessonsService({
    lessons: v2LessonsRepo,
    mirror: {
      appendProjectLesson: (input, call) => executionHostClientRepo.appendProjectLesson(input, call),
    },
  });
  const v2Driver = createV2DriverService({
    runs: v2RunsRepo,
    bridge: coreBridgeService,
    checks: runStage0Service,
    delivery: gitDeliveryService,
    release: releaseService,
    workspace: runWorkspaceService,
    lessons: v2LessonsService,
    settings: settingsService,
    models: modelChoiceService,
    sections: sectionService,
    nowFn,
  });

  activeLifecycleHandler = coreBridgeService.createLifecycleHandler();

  const agentOfChat: NonNullable<RegisterSessionPoliciesOptions["resolveComposerConfig"]> = (threadId, ctx) => {
    const prefs = settingsService.resolveComposerPrefs({
      threadId,
      metadataPrefs: ctx?.metadataComposerPrefs,
      allowDefault: ctx?.allowDefaultFallback === true,
      requireOwn: ctx?.isChildThread === true,
    });
    if (prefs === null) {
      return null;
    }
    if (prefs.participationMode === "plain-chat") {
      return { tools: [], skills: [], instructions: SWITCHED_OFF_RULE };
    }
    const hears = sessionHears(ctx?.providerId ?? null);
    const { languages } = settingsService.languagesOfChat({
      projectId: ctx?.projectId ?? null,
      hostId: ctx?.hostId ?? null,
      folder: ctx?.workspacePath ?? null,
    });
    const contextBits = [
      ...(threadId !== "" && hears !== "tools" ? [`threadId=${threadId}`] : []),
      ...(ctx?.projectId ? [`projectId=${ctx.projectId}`] : []),
      ...(ctx?.environmentId ? [`environmentId=${ctx.environmentId}`] : []),
      ...(ctx?.workspacePath ? [`workspaceRoot=${ctx.workspacePath}`] : []),
    ];
    return {
      tools: [...ALL_PLUGIN_TOOL_NAMES],
      skills: [],
      instructions: [
        languagePolicy(languages),
        ...(contextBits.length > 0 ? [`Active chat context: ${contextBits.join(", ")}.`] : []),
        V2_PM_WORKFLOW_RULE,
      ].join("\n"),
    };
  };

  coreBridgeService.registerRolePolicies({
    pluginToolNames: ALL_PLUGIN_TOOL_NAMES,
    stageToolsFor: (chat) => v2Driver.stageToolsFor(chat),
    resolveComposerConfig: agentOfChat,
  });

  const bbEvents = (bb as unknown as {
    events?: { on?: (event: string, handler: (payload: unknown) => void | Promise<void>) => void };
  }).events;
  if (typeof bbEvents?.on === "function") {
    bbEvents.on("thread.idle", async (payload) => {
      const rec = payload as { thread?: { id?: string }; lastAssistantText?: string | null } | null;
      const threadId = rec?.thread?.id;
      if (typeof threadId !== "string" || threadId === "") return;
      const endOp = coreBridgeService.beginOperation("event.thread.idle");
      try {
        await v2Driver.handleThreadIdle(threadId, rec?.lastAssistantText ?? null);
      } catch (error) {
        logger.error("events", "v2 thread.idle handler failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        endOp();
      }
    });
    bbEvents.on("thread.failed", async (payload) => {
      const rec = payload as { thread?: { id?: string }; error?: string | null } | null;
      const threadId = rec?.thread?.id;
      if (typeof threadId !== "string" || threadId === "") return;
      const endOp = coreBridgeService.beginOperation("event.thread.failed");
      try {
        await v2Driver.handleThreadFailed(threadId, rec?.error ?? null);
      } catch (error) {
        logger.error("events", "v2 thread.failed handler failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        endOp();
      }
    });
    bbEvents.on("thread.archived", async (payload) => {
      const rec = payload as { thread?: { id?: string } } | null;
      const threadId = rec?.thread?.id;
      if (typeof threadId !== "string" || threadId === "") return;
      const endOp = coreBridgeService.beginOperation("event.thread.archived");
      try {
        await v2Driver.handleThreadArchived(threadId);
      } catch (error) {
        logger.error("events", "v2 thread.archived handler failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        endOp();
      }
    });
    bbEvents.on("thread.deleted", async (payload) => {
      const rec = payload as { thread?: { id?: string } } | null;
      const threadId = rec?.thread?.id;
      if (typeof threadId !== "string" || threadId === "") return;
      const endOp = coreBridgeService.beginOperation("event.thread.deleted");
      try {
        await v2Driver.handleThreadDeleted(threadId);
        await settingsService.forgetChat(threadId);
      } catch (error) {
        logger.error("events", "v2 thread.deleted handler failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        endOp();
      }
    });
  }

  const bbHooks = (bb as unknown as {
    experimental_hooks?: {
      on?: (
        hook: string,
        handler: (context: { threadId?: string; projectId?: string }) => Promise<{ action: "proceed" }> | { action: "proceed" },
      ) => void;
    };
  }).experimental_hooks;
  if (typeof bbHooks?.on === "function") {
    bbHooks.on("thread.delete_finalize", async (context) => {
      const threadId = context?.threadId;
      if (typeof threadId === "string" && threadId !== "") {
        try {
          await v2Driver.handleThreadDeleted(threadId);
        } catch (error) {
          logger.warn("hooks", "Best-effort cleanup during thread.delete_finalize failed", {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { action: "proceed" };
    });
  }

  const countUnfinishedRuns = (): number =>
    (["running", "paused", "awaiting_human"] as const).reduce(
      (sum, status) => sum + v2Driver.listRuns({ status, limit: 200 }).length,
      0,
    );
  const getStatus = (signal: AbortSignal) => buildOrchestratorStatus(bb, signal, {
    coreBridgeService,
    countUnfinishedRuns,
    countPendingDecisions: () => v2Driver.listRuns({ status: "awaiting_human", limit: 200 }).length,
  });

  bb.rpc.register(rpcContract, {
    status: async (_input, ctx) => {
      const endOp = coreBridgeService.beginOperation("rpc:status");
      try {
        return await getStatus(ctx.experimental_signal);
      } finally {
        endOp();
      }
    },
    ...createPmRpcHandlers({ settingsService, sectionService, modelChoiceService, coreBridgeService }),
    ...createV2RpcHandlers({ driver: v2Driver, lessons: v2LessonsService, coreBridgeService }),
  });

  registerV2Tools(bb, { driver: v2Driver, lessons: v2LessonsService, coreBridgeService });
  registerV2Cli(bb, {
    driver: v2Driver,
    lessons: v2LessonsService,
    coreBridgeService,
    getStatusSnapshot: getStatus,
    getConfiguredModelCount: async () => {
      const settings = await settingsService.getCommonSettings();
      return Object.values(settings.roleModels).filter((binding) => binding !== null).length;
    },
    runWorkspaces: runWorkspaceService,
  });

  coreBridgeService.scheduleIsolatedJob({
    name: "watchdog-24x7",
    cron: "*/1 * * * *",
    timeoutMs: 30000,
    run: async () => {
      try {
        await v2Driver.reconcileRunningRuns();
      } catch (error) {
        logger.warn("schedule", "v2 reconciliation sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });

  const startupReconcileTimer = setTimeout(() => {
    void v2Driver.reconcileRunningRuns().catch((error) => {
      logger.debug("startup", "Startup v2 reconciliation skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, 3000);
  startupReconcileTimer.unref();
  bb.onDispose(() => clearTimeout(startupReconcileTimer));

  logger.info("startup", "Graph Orchestrator v2 server composition registered", {
    migrationCount: ALL_MIGRATION_STATEMENTS.length,
    rpcEndpointCount: Object.keys(rpcContract).length,
    toolCount: ALL_PLUGIN_TOOL_NAMES.length,
    runtimeMode: coreBridgeService.inspectRuntime().runtimeMode,
  });
}

export default registerPluginServer;
