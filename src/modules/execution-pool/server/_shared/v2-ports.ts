/**
 * What the v2 driver asks of everything around it. The services of the other features fit these shapes; the driver
 * imports none of them, and the composition root hands them over.
 */
import type { RouteKind } from "@/src/contracts/common-schemas";
import type { OrchestratorSettings } from "@/src/contracts/pm-schemas";
import type { ReviewChange, RunPullRequest, RunWorkspace, RunWorkspaceInput, UncommittedChangesMode } from "@/src/contracts/run-workspace-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type {
  AppendProjectLessonHostInput, AppendProjectLessonHostOutput, V2RunRecord,
} from "@/src/contracts/v2-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { CommittedCheck, DeliveryRunView, DeliveryStageView, GitDeliveryReceipt } from "@/src/modules/execution-pool";

export type V2Bridge = Pick<CoreBridgeService,
  | "spawnRoleThread" | "continueThread" | "inspectThreadCompletion" | "notifyThread" | "readOwnerWords" | "publishRealtime"
  | "beginOperation" | "resolveThreadWorkspace" | "resolveEnvironmentWorkspace" | "locateProjectFolder">
  & Partial<Pick<CoreBridgeService, "recoverRoleThread">>;

/** What the services of the project's machine read of a run. */
export interface V2RunTarget {
  pipelineId: string;
  runId: string;
  projectId: string;
  title: string;
  hostId: string | null;
  environmentId: string | null;
  workspaceRoot: string | null;
  runWorkspace?: RunWorkspaceInput | null | undefined;
  reviewChange?: ReviewChange | null | undefined;
}

export interface V2ChecksPort {
  execute(input: {
    run: V2RunTarget & { routeKind: RouteKind; parentThreadId: string | null; fixRound: number };
    stageKey: string;
    committed?: boolean;
  }): Promise<{ ok: boolean; summary?: string; blockers?: string[]; error?: string; reviewChange?: ReviewChange | null }>;
}

export interface V2DeliveryPort {
  deliverAndCleanup(input: {
    pipeline: DeliveryRunView & V2RunTarget;
    stageThreads: DeliveryStageView[];
    requireActive: () => void;
    checkCommitted?: () => Promise<CommittedCheck>;
    onPullRequest?: (pullRequest: RunPullRequest) => void;
    onDelivered?: () => void;
  }): Promise<GitDeliveryReceipt>;
}

export interface V2ReleasePort {
  release(
    run: { runWorkspace?: RunWorkspaceInput | null | undefined; workspaceRoot: string | null; hostId: string | null },
    pullRequest: RunPullRequest,
  ): Promise<{ ok: true; behind: string | null } | { ok: false; reasonCode: string; details: string }>;
}

export interface V2WorkspacePort {
  prepare(input: {
    runId: string;
    section: SectionOrProject;
    routeKind: RouteKind;
    title: string;
    taskText: string;
    sourcePath: string | null;
    hostId: string | null;
    uncommittedChanges?: UncommittedChangesMode | undefined;
    startRef?: string | undefined;
  }): Promise<
    | { kind: "ready"; own?: { environmentId: string; workspacePath: string; hostId: string }; runWorkspace: RunWorkspace; message?: string }
    | { kind: "refused"; reasonCode: string; message: string; uncommittedFiles?: string[]; uncommittedFileCount?: number }
  >;
  restoreReviewedFiles(run: V2RunTarget, tree: string): Promise<{ files: string[]; savedAs: string | null }>;
  release(run: V2RunTarget): Promise<{ released: boolean; reason: string | null }>;
  releaseFinished(options?: { projectId?: string; dryRun?: boolean; automatic?: boolean }): Promise<unknown>;
}

export interface V2LessonsPort {
  /** Null when nothing was stored. Never throws: a lesson is not worth a delivered run. */
  record(input: { run: V2RunRecord; lesson: string }): Promise<string | null>;
  /** Oldest first. */
  listForCoders(projectId: string, sectionKey: string): string[];
}

export interface V2LessonMirrorPort {
  appendProjectLesson(input: AppendProjectLessonHostInput, options: { hostId: string }): Promise<AppendProjectLessonHostOutput>;
}

export interface V2SettingsPort {
  getSettings(section: SectionOrProject): Promise<OrchestratorSettings>;
}

export interface V2ModelChoicePort {
  fillOpenRoles(chosen: OrchestratorSettings["roleModels"], hostId: string | null): Promise<OrchestratorSettings["roleModels"]>;
}

export interface V2SectionsPort {
  findSection(input: { projectId: string; threadId?: string; workspaceRoot?: string; hostId?: string }): Promise<SectionOrProject>;
}
