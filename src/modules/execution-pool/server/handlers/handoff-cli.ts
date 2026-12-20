import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { HandoffDriverService } from "../services/handoff-driver-service";

export interface HandoffCliDeps {
  handoffDriverService: HandoffDriverService;
  coreBridgeService: CoreBridgeService;
  getStatusSnapshot: (signal: AbortSignal) => Promise<{
    pluginVersion: string;
    runtimeMode: string;
    connectedHosts: number;
  }>;
  getConfiguredModelCount: () => Promise<number>;
  playbookDreamer?: {
    listPlaybooks(): readonly { slug: string; title: string; domain: string; routeKind: string; baseWorkType: string; status: string }[];
    runNocturnalDream(input?: { trigger?: "nightly_cron" | "manual"; lookbackHours?: number }): Promise<{
      run: { dreamRunId: string; scannedThreadCount: number; pushbackCount: number; goldenCount: number; proposalsCreated: number; summary: string };
      newProposals: readonly { proposalId: string; kind: string; title: string; summary: string }[];
    }>;
    getMorningDigest(input?: { limit?: number }): {
      latestRun: { dreamRunId: string; summary: string; completedAt: number } | null;
      pendingCount: number;
      proposals: readonly { proposalId: string; kind: string; status: string; title: string; summary: string }[];
      tasteCounts: { approved: number; rejected: number };
    };
  };
  creativePortfolio?: {
    getOverview(input?: { projectId?: string }): {
      contracts: readonly { contractId: string; domain: string; title: string; status: string }[];
      promotedGenes: readonly { geneId: string; component: string; pathology: string; zScore: number }[];
      totalVariants: number;
      totalKpiObservations: number;
    };
  };
  growthPacks?: {
    getOverview(input?: { projectId?: string }): {
      forgeArtifacts: readonly { artifactId: string; kind: string; slug: string; status: string; title: string }[];
      openUnblockCards: readonly { cardId: string; kind: string; platform: string; title: string }[];
      totalEvaluations: number;
      recentSocialTopicsCount: number;
    };
  };
  gitDelivery?: {
    cleanupStaleWorktrees(options?: {
      projectId?: string;
      hostId?: string;
      dryRun?: boolean;
    }): Promise<{
      scanned: number;
      cleaned: number;
      keptActive: number;
      cleanedEnvironmentIds: string[];
      errors: string[];
    }>;
  };
}

function formatStageLine(stage: {
  stageKey: string;
  role: string;
  providerId: string | null;
  model: string | null;
  status: string;
  verdict: string | null;
  blockers: readonly string[];
}): string {
  const modelText = [stage.providerId, stage.model].filter((part): part is string => part !== null && part !== "").join("/") || "default";
  const verdictText = stage.verdict === null ? "" : " verdict=" + stage.verdict;
  const blockerText = stage.blockers.length > 0 ? " blockers=" + String(stage.blockers.length) : "";
  return "  - " + stage.stageKey + " [" + stage.role + " · " + modelText + "] " + stage.status + verdictText + blockerText;
}

export function registerHandoffCli(bb: BbPluginApi, deps: HandoffCliDeps): void {
  if (typeof bb.cli?.register !== "function") {
    return;
  }

  bb.cli.register(
    defineCli({
      name: "graph-orchestrator",
      summary: "Inspect and control Graph Orchestrator autonomous handoff pipelines",
      description: "Query live Graph Orchestrator runtime status, list pipelines, inspect stage threads, or pause/resume an active handoff.",
      commands: {
        status: cliCommand({
          summary: "Show plugin version, BB runtime mode, hosts, active pipelines, and configured models",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }, ctx) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.status");
            try {
              const signal = ctx.signal ?? new AbortController().signal;
              const [snapshot, configuredModels] = await Promise.all([
                deps.getStatusSnapshot(signal),
                deps.getConfiguredModelCount(),
              ]);
              const active = deps.handoffDriverService.listPipelines({ limit: 50 }).filter(
                (pipeline) => pipeline.status === "running" || pipeline.status === "awaiting_human" || pipeline.status === "paused",
              );
              const payload = {
                pluginVersion: snapshot.pluginVersion,
                runtimeMode: snapshot.runtimeMode,
                connectedHosts: snapshot.connectedHosts,
                configuredGlobalModels: configuredModels,
                activePipelines: active.length,
              };
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) + "\n" };
              }
              const lines = [
                "graph-orchestrator@" + snapshot.pluginVersion + " (" + snapshot.runtimeMode + ")",
                "hosts: " + String(snapshot.connectedHosts) +
                  " | global models: " + String(configuredModels) +
                  " | active pipelines: " + String(active.length),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        list: cliCommand({
          summary: "List recent autonomous handoff pipelines",
          options: {
            project: { type: "string", description: "Filter by BB project ID" },
            status: {
              type: "enum",
              values: ["running", "awaiting_human", "paused", "completed", "failed"] as const,
              description: "Filter by pipeline status",
            },
            limit: { type: "integer", min: 1, max: 200, default: 20, description: "Maximum number of pipelines to show (1-200)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.list");
            try {
              const limit = options.limit ?? 20;
              const pipelines = deps.handoffDriverService.listPipelines({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                ...(options.status === undefined ? {} : { status: options.status }),
                limit,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ pipelines }, null, 2) + "\n" };
              }
              if (pipelines.length === 0) {
                return { exitCode: 0, stdout: "No handoff pipelines found.\n" };
              }
              const lines = pipelines.map((pipeline) =>
                pipeline.runId + " | " + pipeline.status + " | " + pipeline.stage +
                " | " + pipeline.routeKind + "/" + (pipeline.workType ?? "backend") +
                " | " + pipeline.title,
              );
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        inspect: cliCommand({
          summary: "Inspect a single handoff pipeline and its stage threads",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          run({ options, positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.inspect");
            try {
              const runId = positionals.runId;
              const detail = deps.handoffDriverService.getStatus({ runId });
              if (detail.pipeline === null) {
                throw new PluginCliError("Pipeline not found: " + runId, {
                  code: "pipeline_not_found",
                  hint: "Run `bb graph-orchestrator list` to see available run IDs.",
                });
              }
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(detail, null, 2) + "\n" };
              }
              const pipeline = detail.pipeline;
              const lines = [
                pipeline.title + " (" + pipeline.runId + ")",
                "status=" + pipeline.status + " stage=" + pipeline.stage +
                  " route=" + pipeline.routeKind + "/" + (pipeline.workType ?? "backend") +
                  " fixRound=" + String(pipeline.fixRound) + "/" + String(pipeline.maxFixRounds),
                ...(detail.previewDirective === undefined ? [] : ["directive: " + detail.previewDirective]),
                ...detail.stageThreads.map(formatStageLine),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        pause: cliCommand({
          summary: "Pause a running handoff pipeline",
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          async run({ positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.pause");
            try {
              const runId = positionals.runId;
              const result = await deps.handoffDriverService.pauseOrResume({
                runId,
                action: "pause",
              });
              if (!result.ok) {
                throw new PluginCliError("Could not pause pipeline: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              return { exitCode: 0, stdout: "Paused " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        resume: cliCommand({
          summary: "Resume a paused handoff pipeline",
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          async run({ positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.resume");
            try {
              const runId = positionals.runId;
              const result = await deps.handoffDriverService.pauseOrResume({
                runId,
                action: "resume",
              });
              if (!result.ok) {
                throw new PluginCliError("Could not resume pipeline: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              return { exitCode: 0, stdout: "Resumed " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        playbooks: cliCommand({
          summary: "List active workflow playbooks",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.playbooks");
            try {
              const items = deps.playbookDreamer?.listPlaybooks() ?? [];
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ playbooks: items }, null, 2) + "\n" };
              }
              if (items.length === 0) {
                return { exitCode: 0, stdout: "No playbooks configured.\n" };
              }
              const lines = items.map((pb) =>
                pb.slug + " | " + pb.domain + " | " + pb.routeKind + "/" + pb.baseWorkType + " | " + pb.status + " | " + pb.title,
              );
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        dream: cliCommand({
          summary: "Run Nocturnal Dreamer scan over recent BB threads now",
          options: {
            hours: { type: "integer", min: 1, max: 168, default: 48, description: "Lookback window in hours (1-168)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.dream");
            try {
              if (deps.playbookDreamer === undefined) {
                throw new PluginCliError("Nocturnal Dreamer is unavailable.", { code: "dreamer_unavailable" });
              }
              const result = await deps.playbookDreamer.runNocturnalDream({
                trigger: "manual",
                lookbackHours: options.hours ?? 48,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = [
                result.run.summary,
                "new proposals: " + String(result.newProposals.length),
                ...result.newProposals.map((prop) => "  - [" + prop.kind + "] " + prop.title + " (" + prop.proposalId + ")"),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        digest: cliCommand({
          summary: "Show Nocturnal Dreamer morning digest and taste counts",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.digest");
            try {
              if (deps.playbookDreamer === undefined) {
                throw new PluginCliError("Nocturnal Dreamer is unavailable.", { code: "dreamer_unavailable" });
              }
              const digest = deps.playbookDreamer.getMorningDigest({ limit: 20 });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(digest, null, 2) + "\n" };
              }
              const lines = [
                "pending proposals: " + String(digest.pendingCount) +
                  " | taste window: +" + String(digest.tasteCounts.approved) + "/-" + String(digest.tasteCounts.rejected),
                ...(digest.latestRun === null ? ["no dream runs yet"] : ["latest run: " + digest.latestRun.summary]),
                ...digest.proposals.map((prop) => "  - [" + prop.status + " · " + prop.kind + "] " + prop.title + " (" + prop.proposalId + ")"),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        m8: cliCommand({
          summary: "Show M8 Creative Portfolio contracts, promoted harness genes, and delayed-KPI counts",
          options: {
            project: { type: "string", description: "Filter by project ID" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.m8");
            try {
              if (deps.creativePortfolio === undefined) {
                throw new PluginCliError("Creative Portfolio M8 engine is unavailable.", { code: "m8_unavailable" });
              }
              const overview = deps.creativePortfolio.getOverview(
                options.project === undefined ? {} : { projectId: options.project },
              );
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(overview, null, 2) + "\n" };
              }
              const lines = [
                "contracts: " + String(overview.contracts.length) +
                  " | variants: " + String(overview.totalVariants) +
                  " | promoted genes: " + String(overview.promotedGenes.length) +
                  " | kpi obs: " + String(overview.totalKpiObservations),
                ...overview.contracts.map((c) => "  - [" + c.status + " · " + c.domain + "] " + c.title + " (" + c.contractId + ")"),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        growth: cliCommand({
          summary: "Show M9 Skill/MCP Forge artifacts, open Human Unblock Cards, and Growth Pack counters",
          options: {
            project: { type: "string", description: "Filter by project ID" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.growth");
            try {
              if (deps.growthPacks === undefined) {
                throw new PluginCliError("M9 Growth Packs engine is unavailable.", { code: "m9_unavailable" });
              }
              const overview = deps.growthPacks.getOverview(
                options.project === undefined ? {} : { projectId: options.project },
              );
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(overview, null, 2) + "\n" };
              }
              const lines = [
                "forge artifacts: " + String(overview.forgeArtifacts.length) +
                  " | open unblock cards: " + String(overview.openUnblockCards.length) +
                  " | pack evals: " + String(overview.totalEvaluations) +
                  " | 14d social topics: " + String(overview.recentSocialTopicsCount),
                ...overview.openUnblockCards.map((c) => "  ! [UNBLOCK · " + c.platform + "/" + c.kind + "] " + c.title + " (" + c.cardId + ")"),
                ...overview.forgeArtifacts.slice(0, 10).map((f) => "  - [" + f.status + " · " + f.kind + "] " + f.slug + ": " + f.title),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        "cleanup-worktrees": cliCommand({
          summary: "Remove finished or orphaned Graph Orchestrator BB git-worktrees (keeps active runs intact)",
          options: {
            project: { type: "string", description: "Filter by project ID" },
            "dry-run": { type: "boolean", description: "Report stale worktrees without deleting them" },
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.cleanup-worktrees");
            try {
              if (deps.gitDelivery === undefined) {
                throw new PluginCliError("Git delivery worktree manager is unavailable.", { code: "git_delivery_unavailable" });
              }
              const result = await deps.gitDelivery.cleanupStaleWorktrees({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                dryRun: options["dry-run"] === true,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = [
                (options["dry-run"] ? "[dry-run] " : "") +
                  "scanned: " + String(result.scanned) +
                  " | cleaned: " + String(result.cleaned) +
                  " | kept active: " + String(result.keptActive),
                ...result.cleanedEnvironmentIds.map((id) => "  - cleaned " + id),
                ...result.errors.map((err) => "  ! error: " + err),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),
      },
    }),
  );
}
