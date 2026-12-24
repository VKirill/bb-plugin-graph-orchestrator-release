import {
  BIG_PLAN_MIGRATION_STATEMENTS, BIG_PLAN_TOOL_NAMES, createBigPlanRpcHandlers, createBigPlanService, createBigPlanSqliteRepo, createWorkService, openPlanBranch, registerBigPlanTools,
} from "@/src/modules/big-plan/server";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import {
  buildOrchestratorStatus,
  CORE_BRIDGE_MIGRATION_STATEMENTS,
  createCoreBridgeService,
  listRecentChats,
  type LifecycleDrainOptions,
  type LifecycleHandler,
  type RegisterSessionPoliciesOptions,
} from "@/src/modules/core-bridge/server";
import {
  folderOfCommand,
  leftOutOfRun,
  liveRunFiles,
  GREEN_APPROVAL_NEED,
  onlyDeliveryIsLeft,
  readinessOf,
  resolveStage0EnvironmentWorkspace,
  reviewRoundOf,
  runStage0DeterministicChecks,
  type Stage0WorkspaceSource,
  stageToolsFor,
  verdictOnArchitecture,
} from "@/src/modules/execution-pool";
import {
  type ConnectedHandoffDriverDeps,
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  HANDOFF_TOOL_NAMES,
  LEDGER_BY_SECTION_MIGRATION_STATEMENTS,
  createAutonomyLedgerSqliteRepo,
  createGeminiDecisionsRepo,
  createShadowDecisionsService,
  createShadowDecisionsSqliteRepo,
  SHADOW_DECISIONS_MIGRATION_STATEMENTS,
  createExecutionHostClientRepo,
  createExecutionPoolService,
  createFastCoderSelfCheck,
  createGitDeliveryService,
  createReleaseService,
  createRunWorkspaceService,
  createHandoffDriverService,
  createHandoffRpcHandlers,
  createHandoffSqliteRepo,
  createLearningLoopService,
  createProjectContextService,
  registerHandoffCli,
  registerHandoffTools,
  sectionOfRun,
} from "@/src/modules/execution-pool/server";
import {
  NIGHT_REVIEWER_MIGRATION_STATEMENTS,
  createNightLessonsSqliteRepo,
  createNightModelClientRepo,
  createCardFromChatsService,
  createNightReviewerService,
  runNightJob,
} from "@/src/modules/night-reviewer/server";
import { createNightReviewerRpcHandlers } from "@/src/modules/night-reviewer/server/handlers";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  DISTILLER_SUMMARY_MIGRATION_STATEMENTS,
  DISTILLER_TOOL_NAMES,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
  MEMORY_TOOL_NAMES,
  PLAYBOOK_DREAMER_AUTHOR_MIGRATION_STATEMENTS,
  PLAYBOOK_DREAMER_MIGRATION_STATEMENTS,
  PLAYBOOK_DREAMER_TOOL_NAMES,
  createDistillerHostClientRepo,
  createDistillerRpcHandlers,
  createDistillerService,
  createDistillerSqliteRepo,
  createMemoryHostClientRepo,
  createMemoryHubService,
  createMemoryRpcHandlers,
  createMemorySqliteRepo,
  createPlaybookDreamerRpcHandlers,
  createPlaybookDreamerService,
  createPlaybookDreamerSqliteRepo,
  registerDistillerTools,
  registerMemoryTools,
  registerPlaybookDreamerTools,
} from "@/src/modules/memory-hub/server";
import { sessionHears } from "@/src/modules/core-bridge";
import { asksForOrchestrator, SETUP_SKILL, SKILL_BY_COMMAND_RULE, SWITCHED_OFF_LATER_RULE, switchedOffRule, buildDialogModeInstructions, buildOnDemandInstructions, DEFAULT_GIT_DELIVERY, docsLanguageOfRun, isShelfOfProjects, modelOfRole, projectRulesNotice } from "@/src/modules/pm-room";
import {
  PM_ONBOARDING_TOOL_NAMES,
  PM_ROOM_MIGRATION_STATEMENTS,
  PM_TOOL_NAMES,
  PROJECT_CARD_MIGRATION_STATEMENTS,
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmRpcHandlers,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createModelChoiceService,
  createProjectCardService,
  createProjectCardSqliteRepo,
  createProviderCatalogRepo,
  createSettingsService,
  registerPmTools,
} from "@/src/modules/pm-room/server";
import { createLogger } from "@/src/shared/logger";
import { sectionFrom, sectionsAround } from "@/src/shared/sections";
import type { RoleModel } from "@/src/shared/model-maker";
import {
  DAG_SQLITE_MIGRATION_STATEMENTS,
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  M8_PORTFOLIO_MIGRATION_STATEMENTS,
  M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  REVIEW_GATE_MIGRATION_STATEMENTS,
  SPEC_PLANNER_MIGRATION_STATEMENTS,
} from "@/src/shared/earlier-tables";

type BbPluginApi = Parameters<typeof createCoreBridgeService>[0];

interface BbHostStatusProbeArea {
  get?: (args: { hostId: string; includeRemoved?: boolean; signal?: AbortSignal }) => Promise<{ status?: unknown }>;
  list?: (args?: { includeCreating?: boolean; signal?: AbortSignal }) => Promise<Array<{ id?: unknown; status?: unknown }>>;
}

function featureDetectedHostsArea(bb: BbPluginApi): BbHostStatusProbeArea | null {
  try {
    const hosts = (bb.sdk as unknown as { hosts?: unknown }).hosts;
    if (typeof hosts !== "object" || hosts === null) {
      return null;
    }
    const candidate = hosts as {
      get?: unknown;
      list?: unknown;
    };
    if (typeof candidate.get !== "function" && typeof candidate.list !== "function") {
      return null;
    }
    return candidate as BbHostStatusProbeArea;
  } catch {
    return null;
  }
}

export async function probeBbHostConnected(
  bb: BbPluginApi,
  input: { hostId: string | null; signal?: AbortSignal },
): Promise<boolean | null> {
  const hosts = featureDetectedHostsArea(bb);
  if (hosts === null) {
    return null;
  }
  if (input.hostId === null) {
    // Without the run's own host id, another connected host proves nothing about the host the
    // interrupted agent ran on. The driver resolves the host from the environment first.
    return null;
  }
  if (hosts.get !== undefined) {
    try {
      const host = await hosts.get({
        hostId: input.hostId,
        includeRemoved: true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      return host.status === "connected";
    } catch (error) {
      logger.debug("host-status", "bb.sdk.hosts.get probe failed; trying hosts.list fallback", {
        hostId: input.hostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (hosts.list === undefined) {
    return null;
  }
  try {
    const listed = await hosts.list({
      includeCreating: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    const host = listed.find((candidate) => candidate.id === input.hostId);
    return host === undefined ? false : host.status === "connected";
  } catch {
    return null;
  }
}

export const ALL_PLUGIN_TOOL_NAMES = [
  ...MEMORY_TOOL_NAMES,
  ...PM_TOOL_NAMES,
  ...PM_ONBOARDING_TOOL_NAMES,
  ...HANDOFF_TOOL_NAMES,
  ...BIG_PLAN_TOOL_NAMES,
  ...DISTILLER_TOOL_NAMES,
  ...PLAYBOOK_DREAMER_TOOL_NAMES,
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
  ...HANDOFF_MIGRATION_STATEMENTS,
  ...PLAYBOOK_DREAMER_MIGRATION_STATEMENTS,
  ...M8_PORTFOLIO_MIGRATION_STATEMENTS,
  ...M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  ...HANDOFF_V160_MIGRATION_STATEMENTS,
  ...NIGHT_REVIEWER_MIGRATION_STATEMENTS,
  ...SHADOW_DECISIONS_MIGRATION_STATEMENTS,
  ...DISTILLER_SUMMARY_MIGRATION_STATEMENTS,
  ...PLAYBOOK_DREAMER_AUTHOR_MIGRATION_STATEMENTS,
  ...BIG_PLAN_MIGRATION_STATEMENTS,
  ...LEDGER_BY_SECTION_MIGRATION_STATEMENTS,
  ...PROJECT_CARD_MIGRATION_STATEMENTS,
] as const;
const logger = createLogger("GraphOrchestratorServer");
let activeLifecycleHandler: LifecycleHandler | null = null;

function stage0InfrastructureWaitResult(detail: string): {
  ok: false;
  error: string;
  summary: string;
} {
  return {
    ok: false,
    error: "stage0_infrastructure_wait: " + detail,
    summary:
      "STAGE0 cwd=unknown commit=unknown source=infrastructure-wait\n" +
      "Stage-0 infrastructure wait: " + detail,
  };
}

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

export function registerPluginServer(bb: BbPluginApi, options?: RegisterPluginServerOptions): void {
  const db = bb.storage.database();
  db.pragma("foreign_keys = ON");
  bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);

  const nowFn = options?.nowFn ?? (() => Date.now());
  const coreBridgeService = createCoreBridgeService(bb);
  const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
  const settingsService = createSettingsService({ settingsKvRepo, coreBridgeService });
  // Hydrate settings and default composer prefs eagerly on boot so Turn 1 of fresh threads
  // after a server restart or plugin update uses persisted owner preferences immediately.
  void settingsService.getCommonSettings().catch(() => undefined);
  void settingsService.getComposerPrefs(null).catch(() => undefined);
  coreBridgeService.watchMessages(({ threadId, text, skills, providerId, isOfOwner, isFirst, isRoot, isForLater }) => {
    if (isRoot) settingsService.keepAsBegun(threadId);
    const canHear = isFirst || sessionHears(providerId) !== "nothing";
    if (isOfOwner && !isForLater && canHear && (skills.includes(SETUP_SKILL) || asksForOrchestrator(text))) settingsService.switchOn(threadId);
  });
  const executionHostClientRepo = createExecutionHostClientRepo(bb);
  const modelChoiceService = createModelChoiceService({ catalog: createProviderCatalogRepo(bb), nowFn });
  const resolveRoleModel = async (roleKey: string, section: SectionOrProject): Promise<RoleModel | null> =>
    modelOfRole(roleKey, await modelChoiceService.fillOpenRoles((await settingsService.getSettings(section)).roleModels, section.hostId));
  const executionPoolService = createExecutionPoolService({
    coreBridgeService,
    resolveRoleModelBinding: resolveRoleModel,
  });
  const handoffSqliteRepo = createHandoffSqliteRepo(bb, { nowFn });
  const nightLessonsRepo = createNightLessonsSqliteRepo(bb, { nowFn });
  const nightModelClientRepo = createNightModelClientRepo(bb);
  const listModelHostIds = async (signal: AbortSignal | undefined): Promise<string[]> => {
    try {
      const hosts = await bb.sdk.hosts.list({ type: "persistent", ...(signal === undefined ? {} : { signal }) });
      return hosts
        .filter((host) => host.status === "connected")
        .map((host) => host.id);
    } catch (error) {
      logger.warn("night-reviewer", "Could not list enrolled BB hosts for the Claude CLI probe", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };
  const nightReviewerService = createNightReviewerService({
    nightLessonsRepo,
    handoffRepo: handoffSqliteRepo,
    modelCaller: nightModelClientRepo,
    listModelHostIds,
    getModelName: async () => {
      const settings = await settingsService.getCommonSettings();
      return settings.nightReviewerModel;
    },
    nowFn,
  });
  const getGitDeliverySettings = async (section: SectionOrProject): Promise<GitDeliverySettings> =>
    (await settingsService.getSettings(section)).gitDelivery ?? DEFAULT_GIT_DELIVERY;
  const baseBranchOfProject = async (section: SectionOrProject): Promise<string | null> => {
    const { isOwn, changes } = await settingsService.getProjectSettings(section);
    return isOwn ? changes.gitDelivery?.baseBranch ?? null : null;
  };
  const runWorkspaceService = createRunWorkspaceService({
    coreBridgeService,
    hostCaller: executionHostClientRepo,
    getGitDeliverySettings,
    baseBranchOfProject,
    listRunsWithCopy: (projectId) => handoffSqliteRepo.listRunsWithCopy(projectId),
    markRunWorkspaceRemoved: (pipelineId) => handoffSqliteRepo.markRunWorkspaceRemoved(pipelineId),
    storeReadingCopy: (pipelineId, copy) => handoffSqliteRepo.storeReadingCopy(pipelineId, copy),
  });
  const gitDeliveryService = createGitDeliveryService({
    coreBridgeService,
    hostCaller: executionHostClientRepo,
    getGitDeliverySettings,
    releaseRunWorkspace: (pipeline) => runWorkspaceService.release(pipeline),
  });
  const releaseService = createReleaseService({ hostCaller: executionHostClientRepo, git: gitDeliveryService });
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
  const playbookDreamerSqliteRepo = createPlaybookDreamerSqliteRepo(bb, { nowFn });
  playbookDreamerSqliteRepo.ensureSeeded();
  const playbookDreamerService = createPlaybookDreamerService({
    bb,
    repo: playbookDreamerSqliteRepo,
    coreBridgeService,
    distillerService,
    nowFn,
  });
  const pmSqliteRepo = createPmSqliteRepo(bb);
  const codeIntelRepo = createCodeIntelRepo();
  const pmHostClientRepo = createPmHostClientRepo(bb);
  const projectCardService = createProjectCardService({
    repo: createProjectCardSqliteRepo(bb), readOwnerWords: (threadId, signal) => coreBridgeService.readOwnerWords({ threadId, signal }), nowFn,
  });
  const pmRoomService = createPmRoomService({
    pmSqliteRepo,
    settingsService,
    codeIntelRepo,
    memoryHubService,
    coreBridgeService,
    projectCardService,
    callHost: pmHostClientRepo,
    checkArchitecture: (input, options) => executionHostClientRepo.checkArchitecture(input, options),
    inspectCarefulPaths: (input, options) => executionHostClientRepo.inspectCarefulPaths(input, options),
    readReadiness: async ({ workspaceRoot, hostId, signal }) => readinessOf(await executionHostClientRepo.inspectProjectChecks(
      { workspacePath: workspaceRoot }, { hostId, timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) })),
    listLiveRunFiles: (section) => {
      const elsewhere = new Set(handoffSqliteRepo.runsBySection(section).elsewhere);
      return liveRunFiles(handoffSqliteRepo.listUnfinishedRuns({ projectId: section.projectId }).filter(({ runId }) => !elsewhere.has(runId)), nowFn());
    },
    isAutonomousRun: (runId) => handoffSqliteRepo.getPipelineByRunId(runId) !== null,
    isRunStarting: (runId) => handoffDriverService.isStarting(runId),
  });
  const learningLoopService = createLearningLoopService({
    memoryHub: {
      recordEpisode: (ep) =>
        memoryHubService.recordEpisode({
          projectId: ep.projectId,
          runId: ep.runId ?? "run_unknown",
          routeKind: ep.stackTags?.includes("feature")
            ? "feature"
            : ep.stackTags?.includes("docs")
              ? "docs"
              : ep.stackTags?.includes("research")
                ? "research"
                : "fix",
          outcome: ep.outcome === "pass" ? "pass" : ep.outcome === "escalated" ? "rework" : "fail",
          stackTags: ep.stackTags !== undefined && ep.stackTags.length > 0 ? ep.stackTags : [ep.taskArchetype],
          taskArchetype: ep.taskArchetype,
          failureSignature: ep.deadEnd?.symptom ?? null,
          summary: ep.summary,
          deadEnds: ep.deadEnd !== undefined ? [ep.deadEnd.avoidanceRule] : [],
          rawTracePtr: "handoff://" + (ep.runId ?? "unknown") + "/" + ep.role,
        }),
      listDeadEnds: ({ section, limit }) =>
        memoryHubService
          .listDeadEnds({ projectId: section.projectId, notFromRuns: handoffSqliteRepo.runsBySection(section).elsewhere, limit: limit ?? 5 })
          .map((item) => ({
            symptom: item.failureSignature ?? item.taskArchetype,
            failedApproach: item.failureEvidencePtr,
            avoidanceRule: item.hypothesis,
          })),
    },
    distiller: {
      recordEvent: (ev) =>
        distillerService.recordEvent({
          projectId: ev.projectId,
          runId: ev.runId,
          routeKind: ev.routeKind ?? "fix",
          sourceKind: ev.sourceKind,
          summary: ev.summary,
          ...(ev.defectCategory !== undefined ? { defectCategory: ev.defectCategory } : {}),
        }),
    },
    pmHost: {
      inspectRepoGrounding: (input, options) =>
        pmHostClientRepo.inspectRepoGrounding(
          {
            workspaceRoot: input.workspaceRoot,
            maxFiles: input.maxFiles ?? 120,
            astGrepCandidates: input.astGrepCandidates ?? [],
            disableAstGrep: input.disableAstGrep ?? false,
          },
          options,
        ),
      writePmPlanningArtifacts: (input, options) =>
        pmHostClientRepo.writePmPlanningArtifacts(input, options),
    },
    nowFn,
  });
  const projectContextService = createProjectContextService({
    readOwnerRules: (pipeline) => projectCardService.rulesKept(sectionsAround(sectionOfRun(pipeline))),
    readPassport: (place) => pmRoomService.getProjectPassport(place),
    readWarmup: (pipeline) => learningLoopService.readProjectWarmup(pipeline),
    readDocsLanguage: async (pipeline) => docsLanguageOfRun(await settingsService.getSettings(sectionOfRun(pipeline))),
    matchPlaybook: (goal, domain) => playbookDreamerService.matchPlaybook(goal, domain),
    listTaste: (query) => playbookDreamerService.listTasteExemplars(query),
  });
  const autonomyLedgerRepo = createAutonomyLedgerSqliteRepo(bb, { nowFn, runsBySection: (section) => handoffSqliteRepo.runsBySection(section) });
  const shadowDecisionsService = createShadowDecisionsService({
    repo: createShadowDecisionsSqliteRepo(bb),
    model: createGeminiDecisionsRepo({ getKey: (signal) => coreBridgeService.getEnvCatalogSecret("GEMINI_API_KEY", signal) }),
    isOn: async () => (await settingsService.getCommonSettings()).shadowDecisionsEnabled,
    nowFn,
  });
  const handoffDriverService = createHandoffDriverService({
    handoffRepo: handoffSqliteRepo,
    executionPoolService,
    coreBridgeService,
    resolveRoleModel,
    isHostConnected: (input) => probeBbHostConnected(bb, input),
    probeHost: async (hostId, signal) => {
      await executionHostClientRepo.probeWorkerProcess({ pid: 1 }, { hostId, signal, timeoutMs: 5000 });
    },
    locateSections: async (hostId, folders) => (await pmHostClientRepo.locateSections({ folders: [...folders] }, { hostId })).sections,
    getSettings: async (section) => {
      const settings = await settingsService.getSettings(section);
      return {
        maxParallelWorkers: settings.maxParallelWorkers,
        defaultQualityLoopMode: settings.defaultQualityLoopMode,
        autoEscalateFailures: settings.autoEscalateFailures,
        coderFixAttempts: settings.coderFixAttempts ?? 1,
        fixerEscalationAttempts: settings.fixerEscalationAttempts ?? 1,
        parentChatNotifications: settings.parentChatNotifications ?? "errors-and-human",
        parallelResearchEnabled: settings.parallelResearchEnabled ?? true,
        slopFreeZones: settings.slopFreeZones,
        allowGreenAutoAdvance: settings.allowGreenAutoAdvance,
      };
    },
    runStage0Check: async ({ pipeline, stageKey, round, committed, onChangeReady }) => {
      let workspaceRoot: string | null = null;
      let hostId = pipeline.hostId;
      let workspaceSource: Stage0WorkspaceSource = "pipeline-workspace-fallback";
      let environmentWorkspaceUnresolved = false;
      if (pipeline.environmentId !== null) {
        const environmentWorkspace = await coreBridgeService.resolveEnvironmentWorkspace({
          environmentId: pipeline.environmentId,
        }).catch(() => null);
        const decision = resolveStage0EnvironmentWorkspace(pipeline, environmentWorkspace);
        if (decision === null) {
          environmentWorkspaceUnresolved = true;
        } else {
          hostId = decision.hostId;
          workspaceRoot = decision.workspaceRoot;
          workspaceSource = "environment-worktree";
        }
      }
      if (pipeline.environmentId === null && workspaceRoot === null) {
        workspaceRoot = pipeline.workspaceRoot;
      }
      if (environmentWorkspaceUnresolved) {
        return stage0InfrastructureWaitResult(
          "workspace for environment " + pipeline.environmentId +
            " could not be resolved; Stage-0 will retry the infrastructure lookup instead of using the shared checkout",
        );
      }
      if (pipeline.environmentId === null && workspaceRoot !== null && hostId === null) {
        const passport = await pmRoomService.getProjectPassport({
          projectId: pipeline.projectId,
          ...(pipeline.parentThreadId !== null ? { threadId: pipeline.parentThreadId } : {}),
          workspaceRoot,
        }).catch(() => null);
        if (passport !== null) {
          hostId = passport.hostId;
        }
      }

      const resolvedWorkspaceRoot = workspaceRoot;
      const resolvedHostId = hostId;
      const resolvedWorkspaceSource = workspaceSource;
      if (resolvedWorkspaceRoot === null || resolvedHostId === null) {
        if (pipeline.routeKind === "research") {
          return {
            ok: true,
            summary:
              "STAGE0 cwd=unknown commit=unknown source=no-bound-workspace\n" +
              "Stage-0 deterministic check skipped: repository-free research route has no bound workspace/host.",
          };
        }
        if (pipeline.environmentId !== null) {
          return stage0InfrastructureWaitResult(
            (resolvedWorkspaceRoot === null ? "workspace" : "execution host") +
              " for environment " + pipeline.environmentId + " is unavailable",
          );
        }
        return {
          ok: false,
          error: "stage0_workspace_unavailable: repository-changing route has no bound workspace/host",
          summary:
            "STAGE0 cwd=unknown commit=unknown source=no-bound-workspace\n" +
            "Stage-0 cannot pass: repository-changing route has no bound workspace/host.",
        };
      }

      const ownBase = (pipeline.runWorkspace?.mode === "own" ? pipeline.runWorkspace.baseCommit : null) ?? null;
      // From the first repair on a reviewer reads what changed since the last review. Nobody reads the patch of a commit.
      const previousTree = committed !== true && pipeline.fixRound >= 1 ? pipeline.reviewChange?.tree : undefined;
      const writeChange = (baseCommit: string) => executionHostClientRepo.writeReviewChange(
        { workspacePath: resolvedWorkspaceRoot, baseCommit, round: reviewRoundOf(stageKey), ...(previousTree === undefined ? {} : { previousTree }) },
        { hostId: resolvedHostId, timeoutMs: 120000 },
      );
      const lookAtArchitecture = (change: { baseCommit: string; tree: string }) => executionHostClientRepo.checkArchitecture(
        { workspacePath: resolvedWorkspaceRoot, sourcePath: pipeline.runWorkspace?.sourcePath ?? null, baseCommit: change.baseCommit, tree: change.tree },
        { hostId: resolvedHostId, timeoutMs: 130000 },
      ).catch((error: unknown) => ({
        // The other checks have their results. A look that failed is said to have failed, and a reviewer reads the change.
        state: "unreadable" as const, problem: error instanceof Error ? error.message : String(error),
        count: 0, countBefore: null, added: [], addedCount: 0, emptyAreas: [], uncoveredFiles: 0,
      }));
      // Only a part of a big plan is followed by a run of everything, so only there may a repair round test less.
      const testsOnlyTheChange = committed !== true && round <= 1 && ownBase !== null && pipeline.runWorkspace?.delivery?.ofPlan === "part";
      const startingCode = runWorkspaceService.openStartingCode(pipeline);
      try {
        let early: Awaited<ReturnType<typeof writeChange>>["change"] = null;
        if (onChangeReady !== undefined && ownBase !== null && pipeline.routeKind !== "research") {
          early = (await writeChange(ownBase)).change;
          if (early !== null) onChangeReady(early);
        }
        // The files are known already, so the structure is looked at beside the checks.
        const earlyArchitecture = early === null ? null : lookAtArchitecture(early);
        const startedAt = nowFn();
        const result = await runStage0DeterministicChecks({
          routeKind: pipeline.routeKind,
          workspaceRoot: resolvedWorkspaceRoot,
          hostId: resolvedHostId,
          workspaceSource: resolvedWorkspaceSource,
          baseBranch: pipeline.runWorkspace?.delivery?.settings.baseBranch ?? null,
          startCommit: ownBase,
          runCommand: async (command) => executionHostClientRepo.runZeroLeakWorker(
            {
              workspaceRoot: folderOfCommand(resolvedWorkspaceRoot, command),
              argv: [...command.argv],
              timeoutMs: command.timeoutMs,
            },
            { hostId: resolvedHostId, timeoutMs: command.timeoutMs + 5000 },
          ),
          scanSecrets: async (scanInput) => executionHostClientRepo.scanAddedSecrets(
            {
              workspaceRoot: resolvedWorkspaceRoot,
              target: scanInput.target,
              hasHead: scanInput.hasHead,
              ...(scanInput.commitRange === undefined ? {} : { commitRange: scanInput.commitRange }),
              timeoutMs: 60000,
            },
            { hostId: resolvedHostId, timeoutMs: 65000 },
          ),
          findChecks: () => executionHostClientRepo.inspectProjectChecks(
            {
              workspacePath: resolvedWorkspaceRoot,
              sourcePath: pipeline.runWorkspace?.mode === "own" ? pipeline.runWorkspace.sourcePath : null,
              startCommit: startingCode.commit ?? "HEAD",
              everyFolder: pipeline.runWorkspace?.delivery?.ofPlan === "whole",
              ...(testsOnlyTheChange ? { changedBaseCommit: ownBase } : {}),
            },
            { hostId: resolvedHostId, timeoutMs: 65000 },
          ),
          runOnStartingCode: (command) => startingCode.run(command),
          onParallelRun: ({ waited, covered, checks }) => {
            logger.debug("stage0Parallel", "[Stage0.parallel] Checks that took turns or ran inside another one", { pipelineId: pipeline.pipelineId, stageKey, waited, covered });
            logger.info("stage0Parallel", "[Stage0.parallel] Project checks ran side by side", {
              pipelineId: pipeline.pipelineId, stageKey, durationMs: nowFn() - startedAt, checks, coveredCount: covered.length,
            });
          },
        });
        const baseCommit = ownBase ?? result.changeBase ?? null;
        if (pipeline.routeKind === "research" || baseCommit === null || baseCommit.length < 7) return result;
        // The checks may have written files. Where they have not, the patch written before them is still the whole truth.
        const untouched = early !== null && await executionHostClientRepo.restoreReviewedFiles(
          { workspacePath: resolvedWorkspaceRoot, tree: early.tree, checkOnly: true },
          { hostId: resolvedHostId, timeoutMs: 120000 },
        ).then(({ ok, files }) => ok && files.length === 0, () => false);
        const written = untouched ? { change: early, error: null } : await writeChange(baseCommit).catch((error: unknown) => {
          // The machine did not answer, so the whole check waits for it.
          if (ownBase !== null) throw error;
          return { change: null, error: null };
        });
        // Without its own copy a run may work in a folder where no such file can be made, as before.
        if (written.change === null && ownBase !== null) {
          // The machine answered: git cannot read what the run made, for example an empty repository inside it.
          return {
            ...result,
            ok: false,
            reviewChange: null,
            blockers: [
              ...(result.blockers ?? []),
              "Stage-0 could not collect the changed files, so nobody can review or deliver them: " + (written.error ?? "unknown error"),
            ],
          };
        }
        if (written.change === null) return { ...result, reviewChange: null };
        const architecture = verdictOnArchitecture(await (
          earlyArchitecture !== null && written.change.tree === early?.tree ? earlyArchitecture : lookAtArchitecture(written.change)));
        return {
          ...result,
          reviewChange: written.change,
          ...(architecture.line === null ? {} : { summary: result.summary + "\n" + architecture.line }),
          ...(architecture.blockers.length === 0 ? {} : { ok: false, blockers: [...(result.blockers ?? []), ...architecture.blockers] }),
        };
      } catch (error) {
        // The checks did not run or did not reach their end. That is no defect a fixer could repair.
        return stage0InfrastructureWaitResult(
          "stage0_host_error: " + (error instanceof Error ? error.message : String(error)),
        );
      } finally {
        await startingCode.close();
      }
    },
    runFastCoderSelfCheck: createFastCoderSelfCheck({
      listStageThreads: (pipelineId) => handoffSqliteRepo.listStageThreads(pipelineId),
      openStartingCode: (pipeline) => runWorkspaceService.openStartingCode(pipeline),
      inspectProjectChecks: (input, call) => executionHostClientRepo.inspectProjectChecks(input, call),
      runZeroLeakWorker: (input, call) => executionHostClientRepo.runZeroLeakWorker(input, call),
      writeReviewChange: (input, call) => executionHostClientRepo.writeReviewChange(input, call),
      restoreReviewedFiles: (input, call) => executionHostClientRepo.restoreReviewedFiles(input, call),
      logger,
    }),
    resolveProjectContext: (pipeline) => projectContextService.read(pipeline),
    prepareRunWorkspace: (input) => runWorkspaceService.prepare(input),
    onRunChanged: (runId) => bigPlanService.onRunChanged(runId),
    chatOfPlan: (pipeline) => bigPlanService.chatOf(pipeline),
    isPlanPaused: (pipeline) => bigPlanService.isPausedFor(pipeline),
    deliverAndCleanup: (input) => gitDeliveryService.deliverAndCleanup(input),
    releaseRunWorkspace: (pipeline) => runWorkspaceService.release(pipeline),
    releasePullRequest: (pipeline, pullRequest) => releaseService.release(pipeline, pullRequest),
    writePlan: (pipeline) => runWorkspaceService.writePlan(pipeline),
    takeOutTaskFiles: (pipeline, entry) => runWorkspaceService.takeOutTaskFiles(pipeline, entry),
    openReadingCopy: (pipeline) => runWorkspaceService.openReadingCopy(pipeline),
    restoreReviewedFiles: (pipeline, tree) => runWorkspaceService.restoreReviewedFiles(pipeline, tree),
    findUncheckedFiles: (pipeline, tree) => runWorkspaceService.findUncheckedFiles(pipeline, tree),
    checkProjectRules: async (pipeline, commit) => {
      const { mode, sourcePath, baseCommit } = pipeline.runWorkspace ?? { mode: "shared", sourcePath: null, baseCommit: null };
      if (mode !== "own" || sourcePath === null || baseCommit === null || pipeline.hostId === null) return null;
      return projectRulesNotice(await pmHostClientRepo.inspectProjectRules(
        { workspaceRoot: sourcePath, since: baseCommit, commit }, { hostId: pipeline.hostId, timeoutMs: 40_000 }));
    },
    autonomyLedgerRepo,
    shadowDecisions: shadowDecisionsService,
    readLivePage: (page, hostId) => executionHostClientRepo.readLivePage(page, { hostId, timeoutMs: 25_000 }),
    findRevertedRuns: async ({ workspacePath, hostId }) => {
      const { ok, error, runs } = await executionHostClientRepo.findRevertedRuns({ workspacePath }, { hostId, timeoutMs: 30_000 });
      if (!ok) throw new Error(error ?? "git did not answer");
      return runs;
    },
    onPipelineSettled: (input) => learningLoopService.recordRunLearningAndSyncWiki(input),
    nowFn,
  } satisfies ConnectedHandoffDriverDeps);
  const bigPlanRepo = createBigPlanSqliteRepo(bb);
  const workService = createWorkService({
    listRuns: (of) => handoffDriverService.listPipelines(of), listPlans: (of) => bigPlanRepo.list(of), stateOfStore: () => bigPlanRepo.stateOfStore(),
    listProposals: (of) => pmRoomService.listDiscoveryBriefs({ ...of, status: "awaiting_approval" }), logger: createLogger("WorkService"),
  });
  const bigPlanService = createBigPlanService({
    repo: bigPlanRepo,
    startRun: (input, ofPlan) => handoffDriverService.startPipeline(input, ofPlan),
    readRun: (runId) => handoffSqliteRepo.getPipelineByRunId(runId),
    changeRun: (input) => handoffDriverService.pauseOrResume(input),
    needsYes: ({ ownerNeed }) => ownerNeed === GREEN_APPROVAL_NEED,
    onlyDeliveryIsLeft,
    leftOutOf: (run) => leftOutOfRun(run).map(({ tasks, branchName }) =>
      tasks.map(({ nodeId, title }) => nodeId + " " + title).join(", ") + (branchName === null ? "" : " (its work so far is on the local branch " + branchName + ")")).join("; ") || null,
    findPlace: async (input) => {
      const { workspaceRoot, hostId, projectsInside, problem } = await pmRoomService.getProjectPassport(input);
      if (workspaceRoot === null || hostId === null) return { problem: problem ?? "The folder of this project could not be found." };
      return !isShelfOfProjects(projectsInside) ? { workspaceRoot, hostId } : {
        problem: workspaceRoot + " is no project: it holds several repositories (" + projectsInside.join(", ") + "). Start the plan from a chat of the section meant.",
      };
    },
    openBranch: async ({ projectId, ...place }, branch, leavesUncommitted) => {
      const { sections } = await pmHostClientRepo.locateSections({ folders: [place.workspaceRoot] }, { hostId: place.hostId });
      const section = sectionFrom(projectId, place.hostId, sections[0] ?? null);
      return openPlanBranch({
        inspectRunSource: (input, call) => executionHostClientRepo.inspectRunSource(input, call),
        runCommand: (command, call) => executionHostClientRepo.runZeroLeakWorker(command, call),
      }, place, branch, leavesUncommitted, { ofProject: await baseBranchOfProject(section), common: (await getGitDeliverySettings(section)).baseBranch });
    },
    tellChat: async (message) => (await coreBridgeService.notifyThread({ ...message, level: "info" })).delivered !== false,
    publish: (planId) => coreBridgeService.publishRealtime("graph-orchestrator", { type: "big-plan.updated", planId }),
    logger: createLogger("BigPlanService"),
    nowFn,
  });

  activeLifecycleHandler = coreBridgeService.createLifecycleHandler();
  /** What the agent of a chat gets by the switches of its icon. Null when nothing is known about the chat. */
  const agentOfChat: NonNullable<RegisterSessionPoliciesOptions["resolveComposerConfig"]> = (threadId, ctx) => {
    const prefs = settingsService.resolveComposerPrefs({
      threadId, metadataPrefs: ctx?.metadataComposerPrefs, allowDefault: ctx?.allowDefaultFallback === true,
    });
    if (prefs === null) {
      return null;
    }
    const hears = sessionHears(ctx?.providerId ?? null);
    if (prefs.participationMode === "plain-chat") {
      return { tools: [], instructions: switchedOffRule(hears) };
    }
    if (prefs.participationMode === "on-demand") {
      return {
        tools: [...ALL_PLUGIN_TOOL_NAMES],
        skills: [SETUP_SKILL],
        instructions: buildOnDemandInstructions(prefs),
      };
    }
    const { languages, isCertain } = settingsService.languagesOfChat({ projectId: ctx?.projectId ?? null, hostId: ctx?.hostId ?? null, folder: ctx?.workspacePath ?? null });
    const contextBits = [
      // An agent that keeps its first instructions takes them along into a fork, and every tool knows its own chat.
      ...(threadId !== "" && hears !== "tools" ? [`parentThreadId=${threadId}`] : []),
      ...(ctx?.projectId ? [`projectId=${ctx.projectId}`] : []),
      ...(ctx?.environmentId ? [`environmentId=${ctx.environmentId}`] : []),
      ...(ctx?.workspacePath ? [`workspaceRoot=${ctx.workspacePath}`] : []),
    ];
    return {
      tools: [...ALL_PLUGIN_TOOL_NAMES],
        skills: [SETUP_SKILL],
      instructions: [
        buildDialogModeInstructions(prefs, languages, isCertain),
        ...(contextBits.length > 0 ? [`Active thread context for the graph_orchestrator_* tools (each takes only the fields it has; parentThreadId is for starting a run or a plan): ${contextBits.join(", ")}.`] : []),
        "Core workflow: (1) inspect passport/grounding via graph_orchestrator_pm_passport or graph_orchestrator_pm_ground and check memory via graph_orchestrator_memory_search; (2) if the project is not onboarded yet, offer the owner to connect it and then follow the skill graph-project-setup; (3) check graph_orchestrator_playbook_list for a matching domain playbook and graph_orchestrator_dreamer_digest for learned taste rules; (4) for feature work, propose 3 concrete A/B/C options with appetite and No-Gos via graph_orchestrator_pm_propose_brief (never self-approve G1); (5) after G1 approval or for standalone content/fix/research/marketing work, launch graph_orchestrator_handoff_start with matching routeKind and workType; copy the sentences in which the owner asked for it unchanged into ownerWords, here and in a brief; (6) emit ::graph-orch{run=\"<runId>\" brief=\"<briefId>\"} on milestones and record lessons via graph_orchestrator_distiller_record_event.",
        ...(hears === "tools" ? [SWITCHED_OFF_LATER_RULE] : []),
      ].join("\n"),
    };
  };
  coreBridgeService.registerRolePolicies({
    pluginToolNames: ALL_PLUGIN_TOOL_NAMES,
    stageToolsFor: ({ threadId, metadata }) =>
      stageToolsFor(threadId === "" ? null : handoffSqliteRepo.findStageThreadByThreadId(threadId)?.stage ?? null, metadata),
    resolveComposerConfig: agentOfChat,
  });
  const bbEvents = (bb as unknown as { events?: { on?: (event: string, handler: (payload: unknown) => void | Promise<void>) => void } }).events;
  if (typeof bbEvents?.on === "function") {
    bbEvents.on("thread.idle", async (payload) => {
      const rec = payload as { thread?: { id?: string }; lastAssistantText?: string | null } | null;
      const threadId = rec?.thread?.id;
      if (typeof threadId !== "string" || threadId === "") {
        return;
      }
      const endOp = coreBridgeService.beginOperation("event.thread.idle");
      try {
        await handoffDriverService.handleThreadIdle({
          threadId,
          lastAssistantText: rec?.lastAssistantText ?? null,
        });
      } catch (error) {
        logger.error("events", "Autonomous handoff thread.idle handler failed", {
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
      if (typeof threadId !== "string" || threadId === "") {
        return;
      }
      const endOp = coreBridgeService.beginOperation("event.thread.failed");
      try {
        await handoffDriverService.handleThreadFailed({
          threadId,
          error: rec?.error ?? null,
        });
      } catch (error) {
        logger.error("events", "Autonomous handoff thread.failed handler failed", {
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
      if (typeof threadId !== "string" || threadId === "") {
        return;
      }
      const endOp = coreBridgeService.beginOperation("event.thread.archived");
      try {
        await handoffDriverService.handleThreadArchived({ threadId });
      } catch (error) {
        logger.error("events", "Autonomous handoff thread.archived handler failed", {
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
      if (typeof threadId !== "string" || threadId === "") {
        return;
      }
      const endOp = coreBridgeService.beginOperation("event.thread.deleted");
      try {
        await handoffDriverService.handleThreadArchived({ threadId });
        await handoffDriverService.handleParentThreadDeleted({ threadId });
        await bigPlanService.onChatDeleted(threadId);
        await settingsService.forgetChat(threadId);
      } catch (error) {
        logger.error("events", "Autonomous handoff thread.deleted handler failed", {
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
          await handoffDriverService.handleParentThreadDeleted({ threadId });
        } catch (error) {
          logger.warn("hooks", "Best-effort worktree cleanup during thread.delete_finalize failed", {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { action: "proceed" };
    });
  }
  const getStatus = (signal: AbortSignal) => buildOrchestratorStatus(bb, signal, {
    coreBridgeService,
    countUnfinishedRuns: () => handoffSqliteRepo.listUnfinishedRuns().length,
    countPendingDecisions: () => pmRoomService.countPendingDecisions(),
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
    ...createMemoryRpcHandlers({ memoryHubService, coreBridgeService }),
    ...createPmRpcHandlers({ pmRoomService, settingsService, modelChoiceService, coreBridgeService, includeOnboardingHandlers: true }),
    ...createHandoffRpcHandlers({ handoffDriverService, coreBridgeService }),
    ...createBigPlanRpcHandlers(bigPlanService, workService),
    ...createDistillerRpcHandlers({ distillerService, coreBridgeService }),
    ...createPlaybookDreamerRpcHandlers({ service: playbookDreamerService, coreBridgeService }),
    ...createNightReviewerRpcHandlers({ nightReviewerService, coreBridgeService }),
  });
  registerMemoryTools(bb, {
    memoryHubService, coreBridgeService,
    runsElsewhere: async (chat) => handoffSqliteRepo.runsBySection(await pmRoomService.findSection(chat)).elsewhere,
  });
  registerPmTools(bb, {
    pmRoomService, coreBridgeService, includeOnboardingTools: true,
    howToWork: (threadId, place) => {
      const { instructions, skills = [] } = agentOfChat(threadId, { ...place, allowDefaultFallback: true }) ?? {};
      return instructions === undefined ? null : [instructions, ...(skills.length > 0 ? [SKILL_BY_COMMAND_RULE] : [])].join("\n");
    },
  });
  registerHandoffTools(bb, { handoffDriverService, coreBridgeService });
  registerBigPlanTools(bb, bigPlanService);
  registerHandoffCli(bb, {
    handoffDriverService,
    listOpenPlans: (projectId) => bigPlanService.list({ projectId, isOpen: true }),
    autonomyLedgerRepo,
    coreBridgeService,
    getStatusSnapshot: getStatus,
    getConfiguredModelCount: async () => {
      const settings = await settingsService.getCommonSettings();
      return Object.values(settings.roleModels).filter((binding) => binding !== null).length;
    },
    playbookDreamer: playbookDreamerService,
    nightReviewer: nightReviewerService,
    shadowDecisions: shadowDecisionsService,
    runWorkspaces: runWorkspaceService,
  });
  registerDistillerTools(bb, { distillerService, coreBridgeService });
  registerPlaybookDreamerTools(bb, { service: playbookDreamerService, coreBridgeService });
  coreBridgeService.scheduleIsolatedJob({
    name: "watchdog-24x7",
    cron: "*/1 * * * *",
    timeoutMs: 30000,
    run: async (signal) => {
      // First the plans: one that is paused holds its runs before anything they have missed is made up for.
      await bigPlanService.sweep();
      try {
        const reconciled = await handoffDriverService.reconcileRunningPipelines(signal);
        if (reconciled.reconciledThreads > 0) {
          logger.info("schedule", "Watchdog reconciled missed handoff completions", reconciled);
        }
      } catch (error) {
        logger.warn("schedule", "Handoff reconciliation sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  const startupReconcileTimer = setTimeout(() => {
    void bigPlanService.sweep().then(() => handoffDriverService.reconcileRunningPipelines()).then(
      (reconciled) => {
        if (reconciled.reconciledThreads > 0) {
          logger.info("startup", "Startup sweep reconciled missed handoff completions", reconciled);
        }
      },
      (error) => {
        logger.debug("startup", "Startup handoff reconciliation skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }, 3000);
  startupReconcileTimer.unref();
  bb.onDispose(() => clearTimeout(startupReconcileTimer));
  coreBridgeService.scheduleIsolatedJob({
    name: "sleep-distiller-nightly",
    cron: "0 3 * * *",
    timeoutMs: 60000,
    run: async () => {
      const settings = await settingsService.getCommonSettings();
      if (!settings.nightlyDistillerEnabled) {
        return;
      }
      await playbookDreamerService.runNocturnalDream({
        trigger: "nightly_cron",
        lookbackHours: 24,
        maxThreads: 30,
      });
      // Synthesize recurring 24h friction_log entries into distiller rule candidates.
      try {
        const recentFriction = autonomyLedgerRepo.listRecentFrictionAcrossProjects(
          nowFn() - 24 * 60 * 60_000,
          150,
        );
        const grouped = new Map<string, { projectId: string; runId: string; summary: string; count: number }>();
        for (const item of recentFriction) {
          const normKey = item.projectId + "::" + item.summary.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 120);
          const existing = grouped.get(normKey);
          if (existing !== undefined) {
            existing.count += 1;
          } else {
            grouped.set(normKey, {
              projectId: item.projectId,
              runId: item.runId,
              summary: item.summary,
              count: 1,
            });
          }
        }
        for (const [normKey, entry] of grouped.entries()) {
          if (entry.count >= 2) {
            distillerService.recordEvent({
              projectId: entry.projectId,
              runId: entry.runId,
              routeKind: handoffSqliteRepo.getPipelineByRunId(entry.runId)?.routeKind ?? "fix",
              sourceKind: "review_return",
              summary: `[friction-log ×${String(entry.count)}] ${entry.summary}`,
              failureSignature: "friction:" + normKey.slice(-60),
            });
          }
        }
      } catch (error) {
        logger.warn("schedule", "Nightly friction_log distillation skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  coreBridgeService.scheduleIsolatedJob({
    name: "night-reviewer-nightly",
    cron: "30 3 * * *",
    timeoutMs: 600000,
    run: (signal) => runNightJob({
      service: nightReviewerService, logger, isEnabled: async () => (await settingsService.getCommonSettings()).nightlyDistillerEnabled,
    }, signal),
  });
  const cardFromChatsService = createCardFromChatsService({
    listChats: async () => (await listRecentChats(bb, { sinceMs: nowFn() - 24 * 60 * 60_000, most: 60, nowMs: nowFn() })).chats,
    readOwnerWords: (threadId, signal) => coreBridgeService.readOwnerWords({ threadId, signal }),
    cardOfChat: (chat) => pmRoomService.cardOfChat(chat),
    propose: (input) => pmRoomService.proposeForCard(input),
    modelCaller: nightModelClientRepo,
    modelName: async () => (await settingsService.getCommonSettings()).nightReviewerModel,
    listModelHostIds,
    nowFn,
    logger: createLogger("CardFromChats"),
  });
  coreBridgeService.scheduleIsolatedJob({
    name: "project-cards-nightly",
    cron: "45 3 * * *",
    timeoutMs: 600000,
    run: async (signal) => {
      if ((await settingsService.getCommonSettings()).nightlyDistillerEnabled) await cardFromChatsService.runNight(signal);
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
