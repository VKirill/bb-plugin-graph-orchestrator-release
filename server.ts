import type { PoolSchedulerLimits } from "@/src/contracts/execution-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import { CORE_BRIDGE_MIGRATION_STATEMENTS, createCoreBridgeService, type LifecycleDrainOptions, type LifecycleHandler } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS, DAG_TOOL_NAMES, createDagRpcHandlers, createDagRunService, createDagSqliteRepo, createHostClientRepo, registerDagTools } from "@/src/modules/dag-engine/server";
import { EXECUTION_POOL_MIGRATION_STATEMENTS, EXECUTION_POOL_TOOL_NAMES, createExecutionHostClientRepo, createExecutionPoolService, createExecutionPoolSqliteRepo, createExecutionRpcHandlers, registerExecutionTools } from "@/src/modules/execution-pool/server";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  DISTILLER_TOOL_NAMES,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
  MEMORY_TOOL_NAMES,
  createDistillerHostClientRepo,
  createDistillerRpcHandlers,
  createDistillerService,
  createDistillerSqliteRepo,
  createMemoryHostClientRepo,
  createMemoryHubService,
  createMemoryRpcHandlers,
  createMemorySqliteRepo,
  registerDistillerTools,
  registerMemoryTools,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS, PM_TOOL_NAMES, createCodeIntelRepo, createPmHostClientRepo, createPmRoomService, createPmRpcHandlers, createPmSqliteRepo, createSettingsKvRepo, createSettingsService, registerPmTools } from "@/src/modules/pm-room/server";
import { REVIEW_GATE_MIGRATION_STATEMENTS, REVIEW_GATE_TOOL_NAMES, createReviewGateService, createReviewGateSqliteRepo, createReviewHostClientRepo, createReviewRpcHandlers, registerReviewTools } from "@/src/modules/review-gate/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS, SPEC_PLANNER_TOOL_NAMES, createSpecHostClientRepo, createSpecPlannerService, createSpecPlannerSqliteRepo, createSpecRpcHandlers, registerSpecTools } from "@/src/modules/spec-planner/server";
import { createLogger } from "@/src/shared/logger";

type BbPluginApi = Parameters<typeof createCoreBridgeService>[0];

export const ALL_PLUGIN_TOOL_NAMES = [
  ...DAG_TOOL_NAMES,
  ...MEMORY_TOOL_NAMES,
  ...PM_TOOL_NAMES,
  ...SPEC_PLANNER_TOOL_NAMES,
  ...EXECUTION_POOL_TOOL_NAMES,
  ...REVIEW_GATE_TOOL_NAMES,
  ...DISTILLER_TOOL_NAMES,
] as const;
export const ALL_MIGRATION_STATEMENTS = [
  ...CORE_BRIDGE_MIGRATION_STATEMENTS,
  ...DAG_SQLITE_MIGRATION_STATEMENTS,
  ...MEMORY_HUB_MIGRATION_STATEMENTS,
  ...PM_ROOM_MIGRATION_STATEMENTS,
  ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  ...SPEC_PLANNER_MIGRATION_STATEMENTS,
  ...EXECUTION_POOL_MIGRATION_STATEMENTS,
  ...REVIEW_GATE_MIGRATION_STATEMENTS,
  ...DISTILLER_MIGRATION_STATEMENTS,
] as const;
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
  defaultLimits?: Partial<PoolSchedulerLimits>;
}

export function registerPluginServer(bb: BbPluginApi, options?: RegisterPluginServerOptions): void {
  const db = bb.storage.database();
  db.pragma("foreign_keys = ON");
  bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);

  const nowFn = options?.nowFn ?? (() => Date.now());
  const coreBridgeService = createCoreBridgeService(bb);
  const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
  const settingsService = createSettingsService({ settingsKvRepo, coreBridgeService });
  const executionPoolSqliteRepo = createExecutionPoolSqliteRepo(bb, {
    ...(options?.nowFn === undefined ? {} : { nowFn: options.nowFn }),
  });
  const executionHostClientRepo = createExecutionHostClientRepo(bb);
  const executionPoolService = createExecutionPoolService({
    sqliteRepo: executionPoolSqliteRepo,
    hostCaller: executionHostClientRepo,
    coreBridgeService,
    resolveRoleModelBinding: async (roleKey) => {
      const settings = await settingsService.getSettings();
      return settings.roleModels[roleKey] ?? null;
    },
    ...(options?.nowFn === undefined ? {} : { nowFn: options.nowFn }),
    ...(options?.defaultLimits === undefined ? {} : { defaultLimits: options.defaultLimits }),
  });
  const reviewGateSqliteRepo = createReviewGateSqliteRepo(bb, { nowFn });
  const reviewHostClientRepo = createReviewHostClientRepo(bb);
  const reviewGateService = createReviewGateService({
    sqliteRepo: reviewGateSqliteRepo,
    hostCaller: reviewHostClientRepo,
    coreBridgeService,
    nowFn,
  });
  const specPlannerSqliteRepo = createSpecPlannerSqliteRepo(bb);
  const dagSqliteRepo = createDagSqliteRepo(bb);
  const hostClientRepo = createHostClientRepo(bb);
  const dagRunService = createDagRunService({
    sqliteRepo: dagSqliteRepo,
    hostClientRepo,
    featureExecutionGate: runId => specPlannerSqliteRepo.evaluateFeatureExecutionGate(runId),
  });
  const memorySqliteRepo = createMemorySqliteRepo(bb);
  const memoryHostClientRepo = createMemoryHostClientRepo(bb);
  const memoryHubService = createMemoryHubService({
    memorySqliteRepo,
    coreBridgeService,
    callHost: memoryHostClientRepo,
  });
  const distillerSqliteRepo = createDistillerSqliteRepo(bb, { nowFn });
  const distillerHostClientRepo = createDistillerHostClientRepo(bb);
  const distillerService = createDistillerService({
    distillerSqliteRepo,
    hostCaller: distillerHostClientRepo,
    coreBridgeService,
    nowFn,
  });
  const pmSqliteRepo = createPmSqliteRepo(bb);
  const codeIntelRepo = createCodeIntelRepo();
  const pmHostClientRepo = createPmHostClientRepo(bb);
  const pmRoomService = createPmRoomService({
    pmSqliteRepo,
    settingsService,
    codeIntelRepo,
    memoryHubService,
    dagRunService,
    coreBridgeService,
    callHost: pmHostClientRepo,
  });
  const specHostClientRepo = createSpecHostClientRepo(bb);
  const specPlannerService = createSpecPlannerService({
    sqliteRepo: specPlannerSqliteRepo,
    hostCaller: specHostClientRepo,
    coreBridgeService,
    dagRunService,
  });

  activeLifecycleHandler = coreBridgeService.createLifecycleHandler();
  coreBridgeService.registerRolePolicies({
    pluginToolNames: ALL_PLUGIN_TOOL_NAMES,
    resolveComposerConfig: (threadId) => {
      const prefs = settingsService.getCachedThreadComposerPrefs(threadId);
      if (prefs === null) {
        return null;
      }
      if (prefs.participationMode === "plain-chat") {
        return { tools: [] };
      }
      if (prefs.participationMode === "on-demand") {
        return {
          tools: [...ALL_PLUGIN_TOOL_NAMES],
          instructions: [
            "Graph Orchestrator is active in On-Demand mode for this thread.",
            `Active preferences: route=${prefs.routeOverride}, qualityLoop=${prefs.qualityLoopMode}, appetite=${prefs.appetitePreset}.`,
            "Use graph_orchestrator_* tools when the owner asks to ground a project, draft a discovery brief, compile a DAG, or inspect runs/memory.",
          ].join("\n"),
        };
      }
      return {
        tools: [...ALL_PLUGIN_TOOL_NAMES],
        instructions: [
          "Graph Orchestrator AI-PM & Pipeline mode is active for this thread.",
          `Active preferences: route=${prefs.routeOverride}, qualityLoop=${prefs.qualityLoopMode}, appetite=${prefs.appetitePreset}.`,
          "Follow the gated workflow: (1) ground the repo with graph_orchestrator_pm_ground and check memory via graph_orchestrator_memory_search; (2) for feature work, propose 3 concrete A/B/C options with appetite and No-Gos via graph_orchestrator_pm_propose_brief (never self-approve G1); (3) after G1 approval, spawn isolated role threads via graph_orchestrator_spawn_role with matching modelRole (spec-architect, plan-critic, code-worker, fixer, fixer-strong, spec-critic, code-critic, security-critic, visual-critic) so each stage runs on its configured provider/model; (4) emit ::graph-orch{run=\"<runId>\" brief=\"<briefId>\"} on milestones so BB renders the live status card; (5) respect route locks (docs blocks code edits, research is read-only) and record lessons via graph_orchestrator_distiller_record_event.",
        ].join("\n"),
      };
    },
  });
  bb.rpc.register(rpcContract, {
    ...createDagRpcHandlers({
      bb,
      coreBridgeService,
      dagRunService,
      getPendingDecisionCount: () => pmRoomService.countPendingDecisions(),
    }),
    ...createMemoryRpcHandlers({ memoryHubService, coreBridgeService }),
    ...createPmRpcHandlers({ pmRoomService, settingsService, coreBridgeService }),
    ...createSpecRpcHandlers({ specPlannerService, coreBridgeService }),
    ...createExecutionRpcHandlers({ executionPoolService, coreBridgeService }),
    ...createReviewRpcHandlers({ reviewGateService, coreBridgeService }),
    ...createDistillerRpcHandlers({ distillerService, coreBridgeService }),
  });
  registerDagTools(bb, { coreBridgeService, dagRunService });
  registerMemoryTools(bb, { memoryHubService, coreBridgeService });
  registerPmTools(bb, { pmRoomService, coreBridgeService });
  registerSpecTools(bb, { specPlannerService, coreBridgeService });
  registerExecutionTools(bb, { executionPoolService, coreBridgeService });
  registerReviewTools(bb, { reviewGateService, coreBridgeService });
  registerDistillerTools(bb, { distillerService, coreBridgeService });
  coreBridgeService.scheduleIsolatedJob({
    name: "watchdog-24x7",
    cron: "*/2 * * * *",
    timeoutMs: 30000,
    run: () => {
      const activeRuns = dagRunService.listRuns({ status: "active" });
      for (const run of activeRuns) {
        try {
          executionPoolService.runWatchdogTick({ runId: run.runId });
        } catch (error) {
          logger.warn("schedule", "Watchdog tick skipped for run", {
            runId: run.runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  });
  coreBridgeService.scheduleIsolatedJob({
    name: "sleep-distiller-nightly",
    cron: "0 3 * * *",
    timeoutMs: 60000,
    run: async () => {
      const settings = await settingsService.getSettings();
      if (!settings.nightlyDistillerEnabled) {
        return;
      }
      const activeRuns = dagRunService.listRuns();
      const projectIds = [...new Set(activeRuns.map((run) => run.projectId))];
      for (const projectId of projectIds) {
        const overview = distillerService.getOverview({ projectId });
        logger.debug("schedule", "Nightly distiller snapshot inspected", {
          projectId,
          eventCount: overview.events.length,
          candidateCount: overview.candidates.length,
        });
      }
    },
  });
  logger.info("startup", "Graph Orchestrator server composition registered", {
    migrationCount: ALL_MIGRATION_STATEMENTS.length,
    rpcEndpointCount: Object.keys(rpcContract).length,
    toolCount: ALL_PLUGIN_TOOL_NAMES.length,
    runtimeMode: coreBridgeService.inspectRuntime().runtimeMode,
  });
}

export default registerPluginServer;
