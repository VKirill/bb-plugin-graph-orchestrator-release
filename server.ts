import type { PoolSchedulerLimits } from "@/src/contracts/execution-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import { CORE_BRIDGE_MIGRATION_STATEMENTS, createCoreBridgeService, type LifecycleDrainOptions, type LifecycleHandler } from "@/src/modules/core-bridge/server";
import {
  M8_PORTFOLIO_MIGRATION_STATEMENTS,
  M8_PORTFOLIO_TOOL_NAMES,
  createCreativePortfolioService,
  createPortfolioRpcHandlers,
  createPortfolioSqliteRepo,
  registerPortfolioTools,
} from "@/src/modules/creative-portfolio/server";
import {
  M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  M9_GROWTH_PACKS_TOOL_NAMES,
  createGrowthPacksRpcHandlers,
  createGrowthPacksService,
  createGrowthPacksSqliteRepo,
  registerGrowthPacksTools,
} from "@/src/modules/growth-packs/server";
import {
  DAG_SQLITE_MIGRATION_STATEMENTS,
  DAG_TOOL_NAMES,
  buildOrchestratorStatus,
  createDagRpcHandlers,
  createDagRunService,
  createDagSqliteRepo,
  createHostClientRepo,
  registerDagTools,
} from "@/src/modules/dag-engine/server";
import {
  detectStage0ProjectChecks,
  formatStage0ChangeManifest,
  formatStage0ChecksReceipt,
  scanAddedLinesForSecretLeaks,
  type Stage0CheckExecutionSummary,
} from "@/src/modules/execution-pool";
import {
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  EXECUTION_POOL_TOOL_NAMES,
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  HANDOFF_TOOL_NAMES,
  createAutonomyLedgerSqliteRepo,
  createExecutionHostClientRepo,
  createExecutionPoolService,
  createExecutionPoolSqliteRepo,
  createExecutionRpcHandlers,
  createGitDeliveryService,
  createHandoffDriverService,
  createHandoffRpcHandlers,
  createHandoffSqliteRepo,
  createLearningLoopService,
  registerExecutionTools,
  registerHandoffCli,
  registerHandoffTools,
} from "@/src/modules/execution-pool/server";
import {
  NIGHT_REVIEWER_MIGRATION_STATEMENTS,
  createNightLessonsSqliteRepo,
  createNightModelClientRepo,
  createNightReviewerService,
} from "@/src/modules/night-reviewer/server";
import { createNightReviewerRpcHandlers } from "@/src/modules/night-reviewer/server/handlers";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  DISTILLER_TOOL_NAMES,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
  MEMORY_TOOL_NAMES,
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
import { buildDialogModeInstructions } from "@/src/modules/pm-room";
import {
  PM_ONBOARDING_TOOL_NAMES,
  PM_ROOM_MIGRATION_STATEMENTS,
  PM_TOOL_NAMES,
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmRpcHandlers,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
  parseResilientComposerPrefs,
  registerPmTools,
} from "@/src/modules/pm-room/server";
import { REVIEW_GATE_MIGRATION_STATEMENTS, REVIEW_GATE_TOOL_NAMES, createReviewGateService, createReviewGateSqliteRepo, createReviewHostClientRepo, createReviewRpcHandlers, registerReviewTools } from "@/src/modules/review-gate/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS, SPEC_PLANNER_TOOL_NAMES, createSpecHostClientRepo, createSpecPlannerService, createSpecPlannerSqliteRepo, createSpecRpcHandlers, registerSpecTools } from "@/src/modules/spec-planner/server";
import { createLogger } from "@/src/shared/logger";

type BbPluginApi = Parameters<typeof createCoreBridgeService>[0];

export const ALL_PLUGIN_TOOL_NAMES = [
  ...DAG_TOOL_NAMES,
  ...MEMORY_TOOL_NAMES,
  ...PM_TOOL_NAMES,
  ...PM_ONBOARDING_TOOL_NAMES,
  ...SPEC_PLANNER_TOOL_NAMES,
  ...EXECUTION_POOL_TOOL_NAMES,
  ...HANDOFF_TOOL_NAMES,
  ...REVIEW_GATE_TOOL_NAMES,
  ...DISTILLER_TOOL_NAMES,
  ...PLAYBOOK_DREAMER_TOOL_NAMES,
  ...M8_PORTFOLIO_TOOL_NAMES,
  ...M9_GROWTH_PACKS_TOOL_NAMES,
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
  // Hydrate settings and default composer prefs eagerly on boot so Turn 1 of fresh threads
  // after a server restart or plugin update uses persisted owner preferences immediately.
  void settingsService.getSettings().catch(() => undefined);
  void settingsService.getComposerPrefs(null).catch(() => undefined);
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
      const direct = settings.roleModels[roleKey];
      if (direct !== undefined && direct !== null) {
        return direct;
      }
      const fallbackMap: Record<string, readonly string[]> = {
        "merge-judge": ["spec-critic"],
        "frontend-worker": ["code-critic", "code-worker"],
        "content-writer": ["spec-architect", "pm-readonly"],
        "content-editor": ["code-critic", "spec-critic"],
        "marketing-strategist": ["pm-readonly", "spec-architect"],
        "research-arch": ["pm-readonly"],
        "research-patterns": ["code-critic", "pm-readonly"],
        "research-deps": ["spec-architect", "spec-critic", "pm-readonly"],
      };
      for (const candidate of fallbackMap[roleKey] ?? []) {
        const fallback = settings.roleModels[candidate];
        if (fallback !== undefined && fallback !== null) {
          return fallback;
        }
      }
      return null;
    },
    ...(options?.nowFn === undefined ? {} : { nowFn: options.nowFn }),
    ...(options?.defaultLimits === undefined ? {} : { defaultLimits: options.defaultLimits }),
  });
  const handoffSqliteRepo = createHandoffSqliteRepo(bb, { nowFn });
  const nightLessonsRepo = createNightLessonsSqliteRepo(bb, { nowFn });
  const nightModelClientRepo = createNightModelClientRepo(bb);
  const nightReviewerService = createNightReviewerService({
    nightLessonsRepo,
    handoffRepo: handoffSqliteRepo,
    modelCaller: nightModelClientRepo,
    listModelHostIds: async (signal) => {
      try {
        const hosts = await bb.sdk.hosts.list({ type: "persistent", signal });
        return hosts
          .filter((host) => host.status === "connected")
          .map((host) => host.id);
      } catch (error) {
        logger.warn("night-reviewer", "Could not list enrolled BB hosts for the Claude CLI probe", {
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    },
    getModelName: async () => {
      const settings = await settingsService.getSettings();
      return settings.nightReviewerModel;
    },
    nowFn,
  });
  const gitDeliveryService = createGitDeliveryService({
    coreBridgeService,
    hostCaller: executionHostClientRepo,
    getGitDeliverySettings: async () => {
      const s = await settingsService.getSettings();
      return s.gitDelivery ?? {
        worktreeIsolation: "managed-worktree",
        branchStrategy: "feature-branch",
        branchPrefix: "feat/",
        baseBranch: "main",
        autoCommit: true,
        deliveryTarget: "open-pr",
        prAutoComment: true,
        prDraft: false,
        autoCleanupWorktree: true,
        deleteBranchAfterMerge: true,
      };
    },
    listActiveManagedEnvironmentIds: () => {
      const active = handoffSqliteRepo.listPipelines({ limit: 200 }).filter(
        (p) => p.status === "running" || p.status === "awaiting_human" || p.status === "paused",
      );
      return new Set(active.map((p) => p.environmentId).filter((id): id is string => id !== null));
    },
    nowFn,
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
  const playbookDreamerSqliteRepo = createPlaybookDreamerSqliteRepo(bb, { nowFn });
  playbookDreamerSqliteRepo.ensureSeeded();
  const playbookDreamerService = createPlaybookDreamerService({
    bb,
    repo: playbookDreamerSqliteRepo,
    coreBridgeService,
    distillerService,
    nowFn,
  });
  const portfolioSqliteRepo = createPortfolioSqliteRepo(bb, { nowFn });
  const creativePortfolioService = createCreativePortfolioService({
    repo: portfolioSqliteRepo,
  });
  const growthPacksSqliteRepo = createGrowthPacksSqliteRepo(bb, { nowFn });
  const growthPacksService = createGrowthPacksService({
    repo: growthPacksSqliteRepo,
    publishRealtime: (payload) => coreBridgeService.publishRealtime("graph-orchestrator", payload),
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
      listDeadEnds: ({ projectId, limit }) =>
        memoryHubService
          .listDeadEnds({ projectId, limit: limit ?? 5 })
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
          sourceKind: ev.outcome === "fail" ? "review_return" : "run_pass",
          summary: ev.summary,
          ...(ev.defectCategory !== undefined ? { failureSignature: ev.defectCategory } : {}),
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
  const autonomyLedgerRepo = createAutonomyLedgerSqliteRepo(bb, { nowFn });
  const handoffDriverService = createHandoffDriverService({
    handoffRepo: handoffSqliteRepo,
    executionPoolService,
    coreBridgeService,
    getSettings: async () => {
      const settings = await settingsService.getSettings();
      return {
        maxParallelWorkers: settings.maxParallelWorkers,
        autoEscalateFailures: settings.autoEscalateFailures,
        coderFixAttempts: settings.coderFixAttempts ?? 2,
        fixerEscalationAttempts: settings.fixerEscalationAttempts ?? 2,
        parentChatNotifications: settings.parentChatNotifications ?? "errors-and-human",
        parallelResearchEnabled: settings.parallelResearchEnabled ?? true,
        slopFreeZones: settings.slopFreeZones,
        maxFixRoundsBlockers: settings.maxFixRoundsBlockers,
        maxFixRoundsZeroBug: settings.maxFixRoundsZeroBug,
        allowGreenAutoAdvance: settings.allowGreenAutoAdvance,
      };
    },
    runStage0Check: async ({ pipeline }) => {
      let workspaceRoot = pipeline.workspaceRoot;
      let hostId = pipeline.hostId;
      if (workspaceRoot === null || hostId === null) {
        try {
          const passport = await pmRoomService.getProjectPassport({
            projectId: pipeline.projectId,
            ...(pipeline.parentThreadId !== null ? { threadId: pipeline.parentThreadId } : {}),
            ...(workspaceRoot !== null ? { workspaceRoot } : {}),
            ...(hostId !== null ? { hostId } : {}),
          });
          workspaceRoot = workspaceRoot ?? passport.workspaceRoot;
          hostId = hostId ?? passport.hostId;
        } catch {
          // Fall through to workspace check below.
        }
      }
      if (workspaceRoot === null || hostId === null) {
        return {
          ok: true,
          summary: "Stage-0 deterministic check skipped: no bound repository workspace/host on pipeline.",
        };
      }
      try {
        const diffCheck = await executionHostClientRepo.runZeroLeakWorker(
          {
            workspaceRoot,
            argv: ["git", "diff", "--check"],
            timeoutMs: 30000,
          },
          { hostId, timeoutMs: 35000 },
        );
        if (diffCheck.timedOut) {
          return {
            ok: false,
            blockers: ["Stage-0 git diff --check timed out on host " + hostId],
            summary: "Stage-0 host check timed out.",
          };
        }
        if (diffCheck.exitCode === 0) {
          // 1. Scan added diff lines internally for accidental secret leaks (never dumped into prompts).
          try {
            const addedDiff = await executionHostClientRepo.runZeroLeakWorker(
              { workspaceRoot, argv: ["git", "diff", "--unified=0", "--no-color", "HEAD"], timeoutMs: 15000 },
              { hostId, timeoutMs: 20000 },
            );
            const secretLeaks = scanAddedLinesForSecretLeaks(addedDiff.stdoutSnippet);
            if (secretLeaks.length > 0) {
              return {
                ok: false,
                blockers: secretLeaks,
                summary: "Stage-0 blocked: potential secret detected in added diff lines.",
              };
            }
          } catch {
            // Secret scan is best-effort on unborn repos.
          }

          // 2. Run real detected project checks (typecheck, lint, test) before spending tokens on review critics.
          const checkSummaries: Stage0CheckExecutionSummary[] = [];
          const checkBlockers: string[] = [];
          try {
            const grounding = await pmHostClientRepo.inspectRepoGrounding(
              { workspaceRoot, maxFiles: 60, astGrepCandidates: [], disableAstGrep: true },
              { hostId, timeoutMs: 12000 },
            );
            const checks = detectStage0ProjectChecks(grounding.packageJsonRaw);
            for (const check of checks) {
              const res = await executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: check.argv, timeoutMs: check.timeoutMs },
                { hostId, timeoutMs: check.timeoutMs + 5000 },
              );
              const passed = !res.timedOut && res.exitCode === 0;
              const tail = (res.stderrSnippet + "\n" + res.stdoutSnippet).trim().slice(-420);
              checkSummaries.push({
                id: check.id,
                label: check.label,
                passed,
                exitCode: res.exitCode,
                timedOut: res.timedOut,
                ...(passed ? {} : { errorSnippet: tail }),
              });
              if (!passed) {
                checkBlockers.push(
                  `Stage-0 ${check.label} failed (${res.timedOut ? "timed out" : "exit " + String(res.exitCode)}): ${tail || "non-zero exit"}`,
                );
              }
            }
          } catch {
            // Best-effort check discovery when host grounding is mocked or unavailable.
          }
          if (checkBlockers.length > 0) {
            return {
              ok: false,
              blockers: checkBlockers,
              summary: "Stage-0 deterministic project checks failed. " + formatStage0ChecksReceipt(checkSummaries),
            };
          }

          // 3. Emit bounded changed-files manifest pointer (zero raw diff lines).
          // When wave workers committed cleanly to a feature branch, automatically fall back to merge-base..HEAD!
          let headSha: string | null = null;
          let branchName: string | null = null;
          let commitRange: string | null = null;
          let numstatStdout = "";
          let untrackedStdout = "";
          try {
            const [headRes, branchRes, numstatHeadRes, untrackedRes] = await Promise.all([
              executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: ["git", "rev-parse", "--short", "HEAD"], timeoutMs: 10000 },
                { hostId, timeoutMs: 15000 },
              ),
              executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: ["git", "rev-parse", "--abbrev-ref", "HEAD"], timeoutMs: 10000 },
                { hostId, timeoutMs: 15000 },
              ),
              executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: ["git", "diff", "--numstat", "HEAD"], timeoutMs: 15000 },
                { hostId, timeoutMs: 20000 },
              ),
              executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: ["git", "ls-files", "--others", "--exclude-standard"], timeoutMs: 10000 },
                { hostId, timeoutMs: 15000 },
              ),
            ]);
            if (headRes.exitCode === 0) {
              headSha = headRes.stdoutSnippet.trim();
            }
            if (branchRes.exitCode === 0) {
              const b = branchRes.stdoutSnippet.trim();
              if (b !== "" && b !== "HEAD") {
                branchName = b;
              }
            }
            if (numstatHeadRes.exitCode === 0) {
              numstatStdout = numstatHeadRes.stdoutSnippet;
            } else {
              const fallbackNumstat = await executionHostClientRepo.runZeroLeakWorker(
                { workspaceRoot, argv: ["git", "diff", "--numstat"], timeoutMs: 15000 },
                { hostId, timeoutMs: 20000 },
              );
              if (fallbackNumstat.exitCode === 0) {
                numstatStdout = fallbackNumstat.stdoutSnippet;
              }
            }
            if (untrackedRes.exitCode === 0) {
              untrackedStdout = untrackedRes.stdoutSnippet;
            }
            if (numstatStdout.trim() === "" && untrackedStdout.trim() === "" && headSha !== null) {
              // Working tree is clean — inspect committed changes on the feature branch vs main/master/HEAD~1.
              let baseShort: string | null = null;
              for (const baseRef of ["main", "master", "origin/main", "origin/master"]) {
                if (branchName === baseRef) {
                  continue;
                }
                const mb = await executionHostClientRepo.runZeroLeakWorker(
                  { workspaceRoot, argv: ["git", "merge-base", "HEAD", baseRef], timeoutMs: 10000 },
                  { hostId, timeoutMs: 15000 },
                );
                if (mb.exitCode === 0) {
                  const sha = mb.stdoutSnippet.trim().slice(0, 12);
                  if (sha !== "" && !sha.startsWith(headSha) && !headSha.startsWith(sha)) {
                    baseShort = sha;
                    break;
                  }
                }
              }
              if (baseShort === null) {
                const parentRes = await executionHostClientRepo.runZeroLeakWorker(
                  { workspaceRoot, argv: ["git", "rev-parse", "--short", "HEAD~1"], timeoutMs: 10000 },
                  { hostId, timeoutMs: 15000 },
                );
                if (parentRes.exitCode === 0) {
                  const pSha = parentRes.stdoutSnippet.trim();
                  if (pSha !== "" && pSha !== headSha) {
                    baseShort = pSha;
                  }
                }
              }
              if (baseShort !== null) {
                const range = baseShort + ".." + headSha;
                const [branchNumstat, branchAddedDiff] = await Promise.all([
                  executionHostClientRepo.runZeroLeakWorker(
                    { workspaceRoot, argv: ["git", "diff", "--numstat", range], timeoutMs: 15000 },
                    { hostId, timeoutMs: 20000 },
                  ),
                  executionHostClientRepo.runZeroLeakWorker(
                    { workspaceRoot, argv: ["git", "diff", "--unified=0", "--no-color", range], timeoutMs: 15000 },
                    { hostId, timeoutMs: 20000 },
                  ),
                ]);
                if (branchNumstat.exitCode === 0 && branchNumstat.stdoutSnippet.trim() !== "") {
                  numstatStdout = branchNumstat.stdoutSnippet;
                  commitRange = range;
                }
                if (branchAddedDiff.exitCode === 0 && branchAddedDiff.stdoutSnippet.trim() !== "") {
                  const branchLeaks = scanAddedLinesForSecretLeaks(branchAddedDiff.stdoutSnippet);
                  if (branchLeaks.length > 0) {
                    return {
                      ok: false,
                      blockers: branchLeaks,
                      summary: "Stage-0 blocked: potential secret detected in committed branch diff (" + range + ").",
                    };
                  }
                }
              }
            }
          } catch {
            // Manifest stats are best-effort; Stage-0 passes even if git metadata lookup fails.
          }
          const manifest = formatStage0ChangeManifest({
            hostId,
            workspaceRoot,
            headSha,
            branchName,
            commitRange,
            numstatStdout,
            untrackedStdout,
          });
          const checksLine = checkSummaries.length > 0 ? "\n" + formatStage0ChecksReceipt(checkSummaries) : "";
          return {
            ok: true,
            summary: manifest + checksLine,
          };
        }
        const combined = (diffCheck.stdoutSnippet + "\n" + diffCheck.stderrSnippet).trim();
        if (/not a git repository/i.test(combined)) {
          return {
            ok: true,
            summary: "Stage-0 passed: bound workspace is not a git repository.",
          };
        }
        return {
          ok: false,
          blockers: [
            "Stage-0 git diff --check failed (exit " + String(diffCheck.exitCode) + "): " +
              (combined.slice(0, 600) || "conflict markers or whitespace error detected"),
          ],
          summary: "Stage-0 detected repository diff or conflict-marker defects.",
        };
      } catch (error) {
        return {
          ok: false,
          error: "stage0_host_error: " + (error instanceof Error ? error.message : String(error)),
        };
      }
    },
    resolveProjectContext: async (pipeline) => {
      const sections: string[] = [];
      const activeWorkType = pipeline.workType ?? "backend";
      const domainMap: Record<string, string> = {
        backend: "engineering",
        "frontend-design": "design-ui",
        "content-post": "organic-social",
        "marketing-ads": "paid-ads",
        "research-docs": "research",
      };
      const workDomain = domainMap[activeWorkType] ?? "engineering";
      const geneComponentsByWorkType: Record<string, readonly string[]> = {
        backend: ["code-worker", "backend", "fixer", "code-critic", "spec-architect", "all"],
        "frontend-design": ["frontend-worker", "frontend-design", "visual-critic", "fixer", "all"],
        "content-post": ["content-writer", "content-editor", "content-post", "all"],
        "marketing-ads": ["marketing-strategist", "content-editor", "marketing-ads", "all"],
        "research-docs": ["pm-readonly", "research", "spec-critic", "all"],
      };
      const allowedGeneComponents = new Set(
        (geneComponentsByWorkType[activeWorkType] ?? ["code-worker", "all"]).map((c) => c.toLowerCase()),
      );

      try {
        const passport = await pmRoomService.getProjectPassport({
          projectId: pipeline.projectId,
          ...(pipeline.parentThreadId !== null ? { threadId: pipeline.parentThreadId } : {}),
          ...(pipeline.workspaceRoot !== null ? { workspaceRoot: pipeline.workspaceRoot } : {}),
          ...(pipeline.hostId !== null ? { hostId: pipeline.hostId } : {}),
        });
        if (passport.connected) {
          const compactProduct = passport.productSummary.trim().slice(0, 220);
          const compactArch = passport.architectureSummary.trim().slice(0, 220);
          sections.push([
            `Project mode: ${passport.mode}`,
            ...(passport.detectedStacks.length > 0 ? [`Stacks: ${passport.detectedStacks.join(", ")}`] : []),
            ...(passport.targetArchitecture !== null ? [`Target architecture: ${passport.targetArchitecture}`] : []),
            ...(compactProduct !== "" ? [`Product: ${compactProduct}`] : []),
            ...(compactArch !== "" ? [`Architecture: ${compactArch}`] : []),
            ...(passport.noGos.length > 0 ? [`No-Gos: ${passport.noGos.join("; ")}`] : []),
            "Wiki pointers: .orchestrator/wiki/PRODUCT-MAP.md, .orchestrator/wiki/ARCHITECTURE.md, .orchestrator/wiki/RULES.md",
          ].join("\n"));
        }
      } catch {
        // Passport lookup is best-effort.
      }
      try {
        const matchedPlaybook = playbookDreamerService.matchPlaybook(pipeline.goal, workDomain);
        if (matchedPlaybook !== null && matchedPlaybook.domain.toLowerCase() === workDomain) {
          const stageHints = matchedPlaybook.stages.map((s) => s.label).join(" -> ");
          sections.push(
            `Matched playbook: ${matchedPlaybook.title} (${matchedPlaybook.slug}, domain=${matchedPlaybook.domain})` +
              (stageHints !== "" ? `\nPlaybook stages: ${stageHints}` : ""),
          );
        }
        const isPersonalVoiceDomain = workDomain === "organic-social" || workDomain === "paid-ads";
        const rawTaste = playbookDreamerService.listTasteExemplars({
          domain: workDomain,
          ...(isPersonalVoiceDomain ? {} : { projectId: pipeline.projectId }),
        });
        const cleanTaste = rawTaste.filter(
          (item) =>
            !/repo pulse\s*—\s*pr review stage/i.test(item.reason ?? "") &&
            !/^repo pulse pr:/i.test(item.excerpt.trim()),
        );
        const approved = cleanTaste.filter((item) => item.polarity === "approved").slice(0, 2);
        const rejected = cleanTaste.filter((item) => item.polarity === "rejected").slice(0, 2);
        if (approved.length > 0 || rejected.length > 0) {
          const tasteLines: string[] = ["Learned owner taste exemplars (15/15 window):"];
          for (const item of approved) {
            tasteLines.push("- [LIKE] " + item.excerpt.slice(0, 180));
          }
          for (const item of rejected) {
            tasteLines.push("- [AVOID] " + item.excerpt.slice(0, 180) + (item.reason ? " (reason: " + item.reason.slice(0, 120) + ")" : ""));
          }
          sections.push(tasteLines.join("\n"));
        }
      } catch {
        // Playbook/taste context is best-effort.
      }
      try {
        const m8 = creativePortfolioService.getOverview();
        const topGenes = m8.promotedGenes
          .filter((g) => allowedGeneComponents.has(g.component.trim().toLowerCase()))
          .slice(0, 3);
        if (topGenes.length > 0) {
          sections.push(
            "Promoted Harness Genes (paired-2σ verified):\n" +
              topGenes.map((g) => `- [${g.component} / ${g.pathology} · z=${g.zScore}] ${g.patchSummary}`).join("\n"),
          );
        }
      } catch {
        // M8 gene bank lookup is best-effort.
      }
      try {
        const warmup = await learningLoopService.buildProjectWarmupContext(pipeline);
        if (warmup !== null) {
          sections.push(warmup);
        }
      } catch {
        // Warmup context is best-effort.
      }
      const joined = sections.join("\n\n").trim();
      return joined === "" ? null : joined.slice(0, 2400);
    },
    provisionWorktree: (input) => gitDeliveryService.provisionWorktree(input),
    deliverAndCleanup: (input) => gitDeliveryService.deliverAndCleanup(input),
    cleanupPipelineWorktree: async (pipelineId) => {
      const wt = await gitDeliveryService.getManagedWorktree(pipelineId);
      if (wt !== null) {
        await coreBridgeService.cleanupManagedWorktree({
          environmentId: wt.managedEnvironmentId,
        });
      }
    },
    autonomyLedgerRepo,
    onPipelineSettled: (input) => learningLoopService.recordRunLearningAndSyncWiki(input),
    nowFn,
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
    resolveComposerConfig: (threadId, ctx) => {
      const cached = threadId !== "" ? settingsService.getCachedThreadComposerPrefs(threadId) : null;
      const fromMetadata =
        cached === null && ctx?.metadataComposerPrefs !== undefined && ctx.metadataComposerPrefs !== null
          ? parseResilientComposerPrefs(ctx.metadataComposerPrefs)
          : null;
      const prefs = cached ?? fromMetadata ?? (ctx?.allowDefaultFallback === true ? settingsService.getCachedDefaultComposerPrefs() : null);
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
            "Use graph_orchestrator_* tools when the owner asks to ground a project, check playbooks/dreamer digest, draft a discovery brief, compile a DAG, evaluate M8 portfolios/KPIs, resolve M9 capabilities/unblock cards, or inspect runs/memory.",
          ].join("\n"),
        };
      }
      const cachedSettings = settingsService.getCachedSettings();
      const contextBits = [
        ...(threadId !== "" ? [`parentThreadId=${threadId}`] : []),
        ...(ctx?.projectId ? [`projectId=${ctx.projectId}`] : []),
        ...(ctx?.environmentId ? [`environmentId=${ctx.environmentId}`] : []),
        ...(ctx?.workspacePath ? [`workspaceRoot=${ctx.workspacePath}`] : []),
      ];
      return {
        tools: [...ALL_PLUGIN_TOOL_NAMES],
        instructions: [
          buildDialogModeInstructions(prefs, {
            docsLanguage: cachedSettings.docsLanguage ?? "en",
            chatLanguage: cachedSettings.chatLanguage ?? "ru",
          }),
          ...(contextBits.length > 0 ? [`Active thread context (pass to graph_orchestrator_* tools): ${contextBits.join(", ")}.`] : []),
          "Core workflow: (1) inspect passport/grounding via graph_orchestrator_pm_passport or graph_orchestrator_pm_ground and check memory via graph_orchestrator_memory_search; (2) if the project is not onboarded yet, guide onboarding via graph_orchestrator_pm_onboard; (3) check graph_orchestrator_playbook_list for a matching domain playbook and graph_orchestrator_dreamer_digest for learned taste rules; (4) for feature work, propose 3 concrete A/B/C options with appetite and No-Gos via graph_orchestrator_pm_propose_brief (never self-approve G1); (5) after G1 approval or for standalone content/fix/research/marketing work, launch graph_orchestrator_handoff_start with matching routeKind and workType (backend | frontend-design | content-post | marketing-ads | research-docs); (6) for creative/marketing divergence or delayed metrics use graph_orchestrator_m8_portfolio and graph_orchestrator_m8_kpi, and for missing tools or login/CAPTCHA/spend blockers use graph_orchestrator_m9_resolve_capability and graph_orchestrator_m9_unblock_card; (7) emit ::graph-orch{run=\"<runId>\" brief=\"<briefId>\"} on milestones and record lessons via graph_orchestrator_distiller_record_event.",
        ].join("\n"),
      };
    },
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
  bb.rpc.register(rpcContract, {
    ...createDagRpcHandlers({
      bb,
      coreBridgeService,
      dagRunService,
      getPendingDecisionCount: () => pmRoomService.countPendingDecisions(),
    }),
    ...createMemoryRpcHandlers({ memoryHubService, coreBridgeService }),
    ...createPmRpcHandlers({ pmRoomService, settingsService, coreBridgeService, includeOnboardingHandlers: true }),
    ...createSpecRpcHandlers({ specPlannerService, coreBridgeService }),
    ...createExecutionRpcHandlers({ executionPoolService, coreBridgeService }),
    ...createHandoffRpcHandlers({ handoffDriverService, coreBridgeService }),
    ...createReviewRpcHandlers({ reviewGateService, coreBridgeService }),
    ...createDistillerRpcHandlers({ distillerService, coreBridgeService }),
    ...createPlaybookDreamerRpcHandlers({ service: playbookDreamerService, coreBridgeService }),
    ...createNightReviewerRpcHandlers({ nightReviewerService, coreBridgeService }),
    ...createPortfolioRpcHandlers({ service: creativePortfolioService, coreBridgeService }),
    ...createGrowthPacksRpcHandlers({ service: growthPacksService, coreBridgeService }),
  });
  registerDagTools(bb, { coreBridgeService, dagRunService });
  registerMemoryTools(bb, { memoryHubService, coreBridgeService });
  registerPmTools(bb, { pmRoomService, coreBridgeService, includeOnboardingTools: true });
  registerSpecTools(bb, { specPlannerService, coreBridgeService });
  registerExecutionTools(bb, { executionPoolService, coreBridgeService });
  registerHandoffTools(bb, { handoffDriverService, coreBridgeService });
  registerHandoffCli(bb, {
    handoffDriverService,
    coreBridgeService,
    getStatusSnapshot: (signal) => buildOrchestratorStatus(bb, signal, { coreBridgeService, dagRunService }),
    getConfiguredModelCount: async () => {
      const settings = await settingsService.getSettings();
      return Object.values(settings.roleModels).filter((binding) => binding !== null).length;
    },
    playbookDreamer: playbookDreamerService,
    nightReviewer: nightReviewerService,
    creativePortfolio: creativePortfolioService,
    growthPacks: growthPacksService,
    gitDelivery: gitDeliveryService,
  });
  registerReviewTools(bb, { reviewGateService, coreBridgeService });
  registerDistillerTools(bb, { distillerService, coreBridgeService });
  registerPlaybookDreamerTools(bb, { service: playbookDreamerService, coreBridgeService });
  registerPortfolioTools(bb, { service: creativePortfolioService, coreBridgeService });
  registerGrowthPacksTools(bb, { service: growthPacksService, coreBridgeService });
  coreBridgeService.scheduleIsolatedJob({
    name: "watchdog-24x7",
    cron: "*/1 * * * *",
    timeoutMs: 30000,
    run: async (signal) => {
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
    void handoffDriverService.reconcileRunningPipelines().then(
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
  if (typeof startupReconcileTimer.unref === "function") {
    startupReconcileTimer.unref();
  }
  coreBridgeService.scheduleIsolatedJob({
    name: "sleep-distiller-nightly",
    cron: "0 3 * * *",
    timeoutMs: 60000,
    run: async () => {
      const settings = await settingsService.getSettings();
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
              routeKind: "fix",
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
  coreBridgeService.scheduleIsolatedJob({
    name: "night-reviewer-nightly",
    cron: "30 3 * * *",
    timeoutMs: 600000,
    run: async (signal) => {
      const settings = await settingsService.getSettings();
      if (!settings.nightlyDistillerEnabled) {
        return;
      }
      const result = await nightReviewerService.runNight({}, { signal });
      if (!result.ok) {
        logger.warn("schedule", "Night reviewer job did not complete", {
          reasonCode: result.reasonCode,
          error: result.night?.error ?? null,
        });
      } else if (result.night?.skipReason !== null && result.night?.skipReason !== undefined) {
        logger.warn("schedule", "Night reviewer job skipped model review", {
          reasonCode: result.reasonCode,
          skipReason: result.night.skipReason,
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
