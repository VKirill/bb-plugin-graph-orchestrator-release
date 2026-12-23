import { USUAL_AI_FACTORY_PATHS } from "@/src/contracts/ai-factory-config";
import { RUN_RULES_FILE, RUN_STRUCTURE_FILE } from "@/src/contracts/run-workspace-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { notesFolderOf, sectionOfRun } from "../../models/project-notes";
import type { ProjectStructureText } from "../../models/project-structure";
import type { DistillerSourceKind } from "@/src/contracts/distiller-schemas";
import type { StageResult } from "@/src/contracts/stage-result-schemas";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { PAGES_CHANGED, PAGE_WRITE_ATTEMPTS, type ProjectNotes } from "@/src/contracts/pm-schemas";
import {
  buildPostmortemPatchArtifact,
  collectResolvedFixEpisodes,
  cutLesson,
  updateInFlightWikiAfterDelivery,
  type GitDeliveryReceipt,
  type RulesText,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { layoutThatHolds, rulesThatHold } from "@/src/shared/notes-that-hold";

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
  listDeadEnds(input: { section: SectionOrProject; limit?: number }): Array<{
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
    sourceKind: DistillerSourceKind;
    routeKind?: "feature" | "fix" | "docs" | "research";
    summary: string;
    defectCategory?: string;
  }): unknown;
}

type NotesForAgents = Pick<ProjectNotes, "rulesMarkdown" | "aiFactoryRules" | "architectureMarkdown" | "aiFactoryArchitectureMarkdown" | "aiFactoryConfig">;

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
    inFlightMarkdown?: string | null;
  } & NotesForAgents & { above: { way: string; notes: NotesForAgents } | null }>;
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
  /** The forms the agents handed in, by chat. */
  forms?: ReadonlyMap<string, StageResult>;
}

export interface RecordRunLearningResult {
  patchesWritten: string[];
  episodesRecorded: number;
  wikiUpdatedFiles: string[];
}

export interface ProjectWarmup {
  /** As they are on disk; composeProjectContext decides how much of them fits. */
  rules: RulesText[];
  /** All of them in one file, when the agents work in a copy. */
  wholeRules: string | null;
  deadEnds: string | null;
  /** How the project describes the layout of its code. */
  structure: ProjectStructureText | null;
}

export interface LearningLoopService {
  readProjectWarmup(pipeline: HandoffPipelineRecord): Promise<ProjectWarmup>;
  recordRunLearningAndSyncWiki(input: RecordRunLearningInput): Promise<RecordRunLearningResult>;
}

export function createLearningLoopService(deps: LearningLoopServiceDeps): LearningLoopService {
  const logger = deps.logger ?? createLogger("LearningLoopService");
  const nowFn = deps.nowFn ?? (() => Date.now());

  async function recordRunLearningAndSyncWiki(
    input: RecordRunLearningInput,
  ): Promise<RecordRunLearningResult> {
    const { pipeline, stageThreads, deliveryReceipt } = input;
    const nowMs = nowFn();
    const resolvedFixes = collectResolvedFixEpisodes(stageThreads, input.forms);
    const patchesWritten: string[] = [];
    const wikiUpdatedFiles: string[] = [];
    let episodesRecorded = 0;

    const patchFiles: Array<{ relPath: string; content: string }> = [];

    for (const fix of resolvedFixes) {
      const patch = buildPostmortemPatchArtifact({
        pipeline,
        blockers: fix.blockers,
        resolutionSummary: fix.resolutionSummary,
        resolvedByModel: fix.resolvedByModel,
        stageName: fix.stageName,
        prevention: fix.prevention,
        nowMs,
      });
      patchFiles.push({ relPath: patch.relPath, content: patch.content });
      patchesWritten.push(patch.relPath);

      try {
        deps.memoryHub.recordEpisode({
          projectId: pipeline.projectId,
          runId: pipeline.runId,
          role: fix.stageName,
          taskArchetype: pipeline.workType ?? "backend",
          summary: `${pipeline.title}: ${cutLesson(fix.resolutionSummary, 260)}`,
          outcome: "pass",
          stackTags: [pipeline.routeKind, pipeline.workType ?? "backend"],
          deadEnd: fix.blockers.length > 0
            ? {
                symptom: cutLesson(fix.blockers[0]!, 220),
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
          sourceKind: "review_return",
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
        sourceKind: outcome === "pass" ? "run_pass" : "run_fail",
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
      wikiUpdatedFiles.push(...pages.map((page) => page.relPath));
      return null;
    };

    // Update IN-FLIGHT.md and write patch files inside bound workspace.
    // RULES.md goes to every agent, so a lesson enters it only after the owner's yes, never from here.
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
      wikiUpdatedFiles,
    };
  }

  async function readProjectWarmup(pipeline: HandoffPipelineRecord): Promise<ProjectWarmup> {
    const warmup: ProjectWarmup = { rules: [], wholeRules: null, deadEnds: null, structure: null };

    // 1. Recent Dead-Ends from episodic memory-hub
    try {
      const deadEnds = deps.memoryHub.listDeadEnds({ section: sectionOfRun(pipeline), limit: 5 });
      if (deadEnds.length > 0) {
        warmup.deadEnds =
          "Known Project Dead-Ends (DO NOT REPEAT):\n" +
          deadEnds
            .map((de) => `- Symptom: ${cutLesson(de.symptom, 160)} -> Rule: ${cutLesson(de.avoidanceRule, 300)}`)
            .join("\n");
      }
    } catch {
      // Best-effort dead-end recall.
    }

    // 2. The standing rules and the layout of the code
    const folder = notesFolderOf(pipeline);
    if (folder !== null && pipeline.hostId !== null) {
      try {
        const grounding = await deps.pmHost.inspectRepoGrounding(
          {
            workspaceRoot: folder,
            maxFiles: 120,
            disableAstGrep: true,
          },
          { hostId: pipeline.hostId, timeoutMs: 12000 },
        );
        const isOwnCopy = pipeline.runWorkspace?.mode === "own";
        warmup.rules = rulesThatHold(grounding, grounding.above);
        warmup.wholeRules = isOwnCopy ? RUN_RULES_FILE : null;
        const { notes: layout, way } = layoutThatHolds<NotesForAgents>(grounding, grounding.above);
        const described = layout.aiFactoryArchitectureMarkdown;
        const ownPage = layout.architectureMarkdown;
        // A run with a copy of its own finds the text there, also when git does not know it.
        if (described !== null) {
          const file = isOwnCopy ? RUN_STRUCTURE_FILE
            : way + (layout.aiFactoryConfig?.paths ?? USUAL_AI_FACTORY_PATHS).architecture;
          warmup.structure = { markdown: described, file };
        } else if (ownPage !== null) {
          warmup.structure = { markdown: ownPage, file: way + ".orchestrator/wiki/ARCHITECTURE.md" };
        }
      } catch {
        // Best-effort workspace warmup.
      }
    }

    return warmup;
  }

  return {
    readProjectWarmup,
    recordRunLearningAndSyncWiki,
  };
}
