import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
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
      files: Array<{ relPath: string; content: string }>;
    },
    options: { hostId: string; timeoutMs?: number },
  ): Promise<{ ok: boolean; writtenFiles: Array<{ relPath: string }> }>;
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

    const filesToWrite: Array<{ relPath: string; content: string }> = [];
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
      filesToWrite.push({ relPath: patch.relPath, content: patch.content });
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

    // Update RULES.md, IN-FLIGHT.md, ROADMAP.md and write patch files inside bound workspace.
    // Not for a run with its own copy: the copy is delivered or gone by now, and edits in the source
    // folder would be uncommitted changes in the way of the next run. Lessons stay in the database.
    if (pipeline.workspaceRoot !== null && pipeline.hostId !== null && pipeline.runWorkspace?.mode !== "own") {
      try {
        const grounding = await deps.pmHost.inspectRepoGrounding(
          {
            workspaceRoot: pipeline.workspaceRoot,
            maxFiles: 120,
            disableAstGrep: true,
          },
          { hostId: pipeline.hostId, timeoutMs: 15000 },
        );

        if (newPreventionRules.length > 0) {
          const nextRules = mergeDistilledRulesIntoMarkdown(
            grounding.rulesMarkdown ?? null,
            newPreventionRules,
            pipeline.title,
          );
          filesToWrite.push({ relPath: ".orchestrator/wiki/RULES.md", content: nextRules });
          rulesUpdated = true;
          wikiUpdatedFiles.push(".orchestrator/wiki/RULES.md");
        }

        if (pipeline.status === "completed") {
          const nextInFlight = updateInFlightWikiAfterDelivery(grounding.inFlightMarkdown ?? null, {
            runId: pipeline.runId,
            title: pipeline.title,
            branchName: deliveryReceipt?.branchName ?? null,
            commitSha: deliveryReceipt?.commitSha ?? null,
            completedAtMs: nowMs,
          });
          filesToWrite.push({ relPath: ".orchestrator/wiki/IN-FLIGHT.md", content: nextInFlight });
          wikiUpdatedFiles.push(".orchestrator/wiki/IN-FLIGHT.md");

          const roadmapMatch = markRoadmapMilestoneDoneIfMatched(
            grounding.roadmapMarkdown ?? null,
            pipeline.title,
          );
          if (roadmapMatch.updated && roadmapMatch.content !== null) {
            filesToWrite.push({ relPath: ".orchestrator/wiki/ROADMAP.md", content: roadmapMatch.content });
            wikiUpdatedFiles.push(".orchestrator/wiki/ROADMAP.md");
          }
        }

        if (filesToWrite.length > 0) {
          await deps.pmHost.writePmPlanningArtifacts(
            { workspaceRoot: pipeline.workspaceRoot, files: filesToWrite },
            { hostId: pipeline.hostId, timeoutMs: 20000 },
          );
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
