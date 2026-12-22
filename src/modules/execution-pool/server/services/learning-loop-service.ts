import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { PAGES_CHANGED, PAGE_WRITE_ATTEMPTS } from "@/src/contracts/pm-schemas";
import {
  buildPostmortemPatchArtifact,
  collectResolvedFixEpisodes,
  composeProjectContext,
  markRoadmapMilestoneDoneIfMatched,
  mergeDistilledRulesIntoMarkdown,
  updateInFlightWikiAfterDelivery,
  type GitDeliveryReceipt,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export interface LearningLoopMemoryPort {
  recordEpisode(input: {
    projectId: string;
    runId?: string | null;
    nodeId?: string | null;
    role: string;
    taskArchetype: string;
    summary: string;
    outcome: "pass" | "fail" | "escalated";
    stackTags?: string[];
    filePaths?: string[];
    deadEnd?: {
      symptom: string;
      failedApproach: string;
      avoidanceRule: string;
    };
  }): unknown;
  listDeadEnds(input: { projectId: string; limit?: number }): Array<{
    symptom: string;
    failedApproach: string;
    avoidanceRule: string;
  }>;
}

export interface LearningLoopDistillerPort {
  recordEvent(input: {
    projectId: string;
    runId: string;
    nodeId: string;
    role: string;
    outcome: "pass" | "fail";
    routeKind?: "feature" | "fix" | "docs" | "research";
    summary: string;
    defectCategory?: string;
  }): unknown;
}

export interface LearningLoopPmHostPort {
  inspectRepoGrounding(
    input: {
      workspaceRoot: string;
      maxFiles?: number;
      astGrepCandidates?: string[];
      disableAstGrep?: boolean;
    },
    options: { hostId: string; timeoutMs?: number },
  ): Promise<{
    rulesMarkdown?: string | null;
    inFlightMarkdown?: string | null;
    roadmapMarkdown?: string | null;
    projectLocalSkills?: string[];
    packageJsonRaw?: string | null;
  }>;
  writePmPlanningArtifacts(
    input: {
      workspaceRoot: string;
      files: Array<{ relPath: string; content: string; basedOn?: string | null }>;
    },
    options: { hostId: string; timeoutMs?: number },
  ): Promise<{ ok: boolean; reasonCode?: string | null; writtenFiles: Array<{ relPath: string }> }>;
}

export interface LearningLoopServiceDeps {
  memoryHub: LearningLoopMemoryPort;
  distiller: LearningLoopDistillerPort;
  pmHost: LearningLoopPmHostPort;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface RecordRunLearningInput {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  deliveryReceipt?: GitDeliveryReceipt | null;
}

export interface RecordRunLearningResult {
  patchesWritten: string[];
  episodesRecorded: number;
  rulesUpdated: boolean;
  wikiUpdatedFiles: string[];
}

export interface ProjectWarmup {
  /** RULES.md as it is on disk; composeProjectContext decides how much of it fits. */
  rulesMarkdown: string | null;
  deadEnds: string | null;
}

export interface LearningLoopService {
  readProjectWarmup(pipeline: HandoffPipelineRecord): Promise<ProjectWarmup>;
  recordRunLearningAndSyncWiki(input: RecordRunLearningInput): Promise<RecordRunLearningResult>;
  buildProjectWarmupContext(pipeline: HandoffPipelineRecord): Promise<string | null>;
}

export function createLearningLoopService(deps: LearningLoopServiceDeps): LearningLoopService {
  const logger = deps.logger ?? createLogger("LearningLoopService");
  const nowFn = deps.nowFn ?? (() => Date.now());

  async function recordRunLearningAndSyncWiki(
    input: RecordRunLearningInput,
  ): Promise<RecordRunLearningResult> {
    const { pipeline, stageThreads, deliveryReceipt } = input;
    const nowMs = nowFn();
    const resolvedFixes = collectResolvedFixEpisodes(stageThreads);
    const patchesWritten: string[] = [];
    const wikiUpdatedFiles: string[] = [];
    let episodesRecorded = 0;
    let rulesUpdated = false;

    const patchFiles: Array<{ relPath: string; content: string }> = [];
    const newPreventionRules: string[] = [];

    for (const fix of resolvedFixes) {
      const patch = buildPostmortemPatchArtifact({
        pipeline,
        blockers: fix.blockers,
        resolutionSummary: fix.resolutionSummary,
        resolvedByModel: fix.resolvedByModel,
        stageName: fix.stageName,
        nowMs,
      });
      patchFiles.push({ relPath: patch.relPath, content: patch.content });
      patchesWritten.push(patch.relPath);
      newPreventionRules.push(patch.preventionRule);

      try {
        deps.memoryHub.recordEpisode({
          projectId: pipeline.projectId,
          runId: pipeline.runId,
          role: fix.stageName,
          taskArchetype: pipeline.workType ?? "backend",
          summary: `${pipeline.title}: ${fix.resolutionSummary.slice(0, 260)}`,
          outcome: "pass",
          stackTags: [pipeline.routeKind, pipeline.workType ?? "backend"],
          deadEnd: fix.blockers.length > 0
            ? {
                symptom: fix.blockers[0]!.slice(0, 220),
                failedApproach: `Initial ${pipeline.routeKind} implementation before ${fix.stageName}`,
                avoidanceRule: patch.preventionRule,
              }
            : undefined,
        });
        episodesRecorded += 1;
      } catch (error) {
        logger.warn("recordEpisode", "Failed to record fix episode in memory-hub", {
          runId: pipeline.runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      try {
        deps.distiller.recordEvent({
          projectId: pipeline.projectId,
          runId: pipeline.runId,
          nodeId: fix.stageName,
          role: fix.stageName,
          outcome: "fail",
          routeKind: pipeline.routeKind,
          summary: patch.preventionRule,
          defectCategory: fix.stageName === "recovery_architect" ? "loop_recovery" : "review_blocker",
        });
      } catch {
        // Distiller recording is best-effort.
      }
    }

    // Record terminal run outcome episode (Pass or Fail)
    try {
      const outcome: "pass" | "fail" = pipeline.status === "completed" ? "pass" : "fail";
      deps.memoryHub.recordEpisode({
        projectId: pipeline.projectId,
        runId: pipeline.runId,
        role: "orchestrator",
        taskArchetype: pipeline.workType ?? "backend",
        summary: `${pipeline.title} (${pipeline.routeKind}/${pipeline.workType ?? "backend"}) finished with ${pipeline.status}.`,
        outcome,
        stackTags: [pipeline.routeKind, pipeline.workType ?? "backend"],
      });
      deps.distiller.recordEvent({
        projectId: pipeline.projectId,
        runId: pipeline.runId,
        nodeId: "terminal",
        role: "orchestrator",
        outcome,
        routeKind: pipeline.routeKind,
        summary: pipeline.error ?? `${pipeline.title} completed cleanly.`,
      });
      episodesRecorded += 1;
    } catch {
      // Best-effort episode capture.
    }

    /** Makes the pages from what is on disk now. A page that somebody changes in between is not replaced. */
    const writeRunPages = async (workspaceRoot: string, hostId: string): Promise<string | null> => {
      const grounding = await deps.pmHost.inspectRepoGrounding(
        { workspaceRoot, maxFiles: 120, disableAstGrep: true },
        { hostId, timeoutMs: 15000 },
      );
      const pages: Array<{ relPath: string; content: string; basedOn: string | null }> = [];
      if (newPreventionRules.length > 0) {
        const rules = grounding.rulesMarkdown ?? null;
        pages.push({
          relPath: ".orchestrator/wiki/RULES.md",
          content: mergeDistilledRulesIntoMarkdown(rules, newPreventionRules, pipeline.title),
          basedOn: rules,
        });
      }
      if (pipeline.status === "completed") {
        const inFlight = grounding.inFlightMarkdown ?? null;
        pages.push({
          relPath: ".orchestrator/wiki/IN-FLIGHT.md",
          content: updateInFlightWikiAfterDelivery(inFlight, {
            runId: pipeline.runId,
            title: pipeline.title,
            branchName: deliveryReceipt?.branchName ?? null,
            commitSha: deliveryReceipt?.commitSha ?? null,
            completedAtMs: nowMs,
          }),
          basedOn: inFlight,
        });
        const roadmap = grounding.roadmapMarkdown ?? null;
        const roadmapMatch = markRoadmapMilestoneDoneIfMatched(roadmap, pipeline.title);
        if (roadmapMatch.updated && roadmapMatch.content !== null) {
          pages.push({ relPath: ".orchestrator/wiki/ROADMAP.md", content: roadmapMatch.content, basedOn: roadmap });
        }
      }
      const files = [...patchFiles, ...pages];
      if (files.length === 0) return null;
      const result = await deps.pmHost.writePmPlanningArtifacts({ workspaceRoot, files }, { hostId, timeoutMs: 20000 });
      if (!result.ok) {
        logger.warn("syncWiki", "Pages of the run were not written", {
          runId: pipeline.runId,
          reasonCode: result.reasonCode ?? null,
        });
        return result.reasonCode ?? "unknown";
      }
      rulesUpdated = newPreventionRules.length > 0;
      wikiUpdatedFiles.push(...pages.map((page) => page.relPath));
      return null;
    };

    // Update RULES.md, IN-FLIGHT.md, ROADMAP.md and write patch files inside bound workspace.
    // Not for a run with its own copy: the copy is delivered or gone by now, and edits in the source
    // folder would be uncommitted changes in the way of the next run. Lessons stay in the database.
    if (pipeline.workspaceRoot !== null && pipeline.hostId !== null && pipeline.runWorkspace?.mode !== "own") {
      try {
        for (let attempt = 1; attempt <= PAGE_WRITE_ATTEMPTS; attempt += 1) {
          const problem = await writeRunPages(pipeline.workspaceRoot, pipeline.hostId);
          if (problem !== PAGES_CHANGED) break;
        }
      } catch (error) {
        logger.warn("syncWiki", "Post-run patch/wiki sync skipped gracefully", {
          runId: pipeline.runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      patchesWritten,
      episodesRecorded,
      rulesUpdated,
      wikiUpdatedFiles,
    };
  }

  async function readProjectWarmup(pipeline: HandoffPipelineRecord): Promise<ProjectWarmup> {
    const warmup: ProjectWarmup = { rulesMarkdown: null, deadEnds: null };

    // 1. Recent Dead-Ends from episodic memory-hub
    try {
      const deadEnds = deps.memoryHub.listDeadEnds({ projectId: pipeline.projectId, limit: 5 });
      if (deadEnds.length > 0) {
        warmup.deadEnds =
          "Known Project Dead-Ends (DO NOT REPEAT):\n" +
          deadEnds
            .map((de) => `- Symptom: ${de.symptom.slice(0, 120)} -> Rule: ${de.avoidanceRule.slice(0, 180)}`)
            .join("\n");
      }
    } catch {
      // Best-effort dead-end recall.
    }

    // 2. Standing RULES.md + project-local .agents/skills/ inventory
    if (pipeline.workspaceRoot !== null && pipeline.hostId !== null) {
      try {
        const grounding = await deps.pmHost.inspectRepoGrounding(
          {
            workspaceRoot: pipeline.workspaceRoot,
            maxFiles: 120,
            disableAstGrep: true,
          },
          { hostId: pipeline.hostId, timeoutMs: 12000 },
        );
        warmup.rulesMarkdown = grounding.rulesMarkdown ?? null;
      } catch {
        // Best-effort workspace warmup.
      }
    }

    return warmup;
  }

  async function buildProjectWarmupContext(pipeline: HandoffPipelineRecord): Promise<string | null> {
    const { rulesMarkdown, deadEnds } = await readProjectWarmup(pipeline);
    return composeProjectContext({ rulesMarkdown, sections: [deadEnds] }, Number.POSITIVE_INFINITY);
  }

  return {
    readProjectWarmup,
    recordRunLearningAndSyncWiki,
    buildProjectWarmupContext,
  };
}
