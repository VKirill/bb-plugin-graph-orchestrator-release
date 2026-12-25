import { z } from "zod";
import type {
  V2ControlSource, V2GetRunOutput, V2ListRunsInput, V2RunActionOutput, V2RunRecord,
} from "@/src/contracts/v2-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import type {
  V2Bridge, V2ChecksPort, V2DeliveryPort, V2LessonsPort, V2ModelChoicePort, V2ReleasePort, V2RunTarget, V2SectionsPort,
  V2SettingsPort, V2WorkspacePort,
} from "../../_shared/v2-ports";
import type { V2RunsSqliteRepo } from "../../repositories/v2-runs-sqlite-repo";

export interface V2DriverDeps {
  runs: V2RunsSqliteRepo;
  bridge: V2Bridge;
  checks: V2ChecksPort;
  delivery: V2DeliveryPort;
  release: V2ReleasePort;
  workspace: V2WorkspacePort;
  lessons: V2LessonsPort;
  settings: V2SettingsPort;
  models: V2ModelChoicePort;
  sections: V2SectionsPort;
  nowFn?: () => number;
  newRunId?: () => string;
  logger?: StructuredLogger;
}

/** The tool of one chat, as `stageToolsFor` of core-bridge wants it. */
export interface V2StageTool {
  name: string;
  parameters: Record<string, unknown>;
}

export interface V2Driver {
  /** `input` is checked here against `v2StartRunInputSchema`. */
  startRun(input: unknown, source: V2ControlSource): Promise<V2RunActionOutput>;
  /** `input` is checked here against `v2ControlRunInputSchema`. */
  controlRun(input: unknown, source: V2ControlSource): Promise<V2RunActionOutput>;
  /** Puts the pull request of a finished run live. Needs a press of the owner or their message since the run ended. */
  releaseRun(runId: string, source: V2ControlSource): Promise<V2RunActionOutput>;
  getRun(runId: string): V2GetRunOutput;
  listRuns(filter?: Partial<V2ListRunsInput>): V2RunRecord[];
  handleThreadIdle(threadId: string, lastAssistantText?: string | null): Promise<void>;
  handleThreadFailed(threadId: string, error?: string | null): Promise<void>;
  handleThreadArchived(threadId: string): Promise<void>;
  handleThreadDeleted(threadId: string): Promise<void>;
  /** At start and on a schedule: whatever no event told about. */
  reconcileRunningRuns(): Promise<void>;
  /** The form of the chat of a stage, or null for every other chat. */
  stageToolsFor(chat: { threadId: string; metadata: Readonly<Record<string, unknown>> }): V2StageTool[] | null;
  /** The call of the form tool. `message` is what the agent reads. */
  submitStageResult(threadId: string, raw: unknown): Promise<{ ok: boolean; message: string }>;
  /** Resolves when nothing is queued or running in the program, for tests and for a clean shutdown. */
  settled(): Promise<void>;
}

/** What BB is asked for a new chat, stored before it is asked so that a restart can ask again. */
export const v2SpawnSpecSchema = z.strictObject({
  /** The same key finds the chat BB already made. */
  threadKey: z.string().min(1),
  role: z.enum(["research-readonly", "code-worker", "critic"]),
  title: z.string(),
  prompt: z.string(),
  projectId: z.string(),
  environmentId: z.string().optional(),
  parentThreadId: z.string().optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  access: z.enum(["review", "change", "explore"]),
  extraMetadata: z.record(z.string(), z.string()),
});
export type V2SpawnSpec = z.infer<typeof v2SpawnSpecSchema>;

export const v2ContinueSpecSchema = z.strictObject({
  threadId: z.string().min(1),
  text: z.string(),
  metadata: z.record(z.string(), z.string()),
  /** What is asked instead when the chat does not take the message. */
  spawn: v2SpawnSpecSchema,
});
export type V2ContinueSpec = z.infer<typeof v2ContinueSpecSchema>;

export function v2RunTargetOf(run: V2RunRecord): V2RunTarget {
  return {
    pipelineId: run.runId, runId: run.runId, projectId: run.projectId, title: run.title, hostId: run.hostId,
    environmentId: run.environmentId, workspaceRoot: run.workspaceRoot, runWorkspace: run.runWorkspace,
    reviewChange: run.reviewChange,
  };
}

/** What `run-workspace-service` asks of the stored runs. */
export function v2RunCopies(runs: V2RunsSqliteRepo): {
  listRunsWithCopy(projectId?: string): (V2RunTarget & {
    status: string;
    sectionFolder?: string | null;
    delivery?: V2RunRecord["delivery"];
  })[];
  markRunWorkspaceRemoved(runId: string): void;
  storeReadingCopy(runId: string, readingCopy: NonNullable<V2RunRecord["runWorkspace"]>["readingCopy"]): void;
} {
  const change = (runId: string, patch: (copy: NonNullable<V2RunRecord["runWorkspace"]>) => object): void => {
    const copy = runs.getRun(runId)?.runWorkspace;
    if (copy) runs.updateRun(runId, { runWorkspace: { ...copy, ...patch(copy) } });
  };
  return {
    listRunsWithCopy(projectId) {
      return (["running", "paused", "awaiting_human", "completed", "failed", "closed"] as const)
        .flatMap((status) => runs.listRunsByStatus(status))
        .filter((run) =>
          run.runWorkspace !== null &&
          run.runWorkspace.mode === "own" &&
          (run.runWorkspace.removedAt ?? null) === null &&
          (projectId === undefined || run.projectId === projectId),
        )
        .map((run) => {
          // An unreadable row might still own a live chat. Keep its copy out of automatic cleanup.
          const hasOpenStage = runs.readStageHistory(run.runId)?.some(
            (stage) => stage.status === "running" || stage.status === "pending_spawn",
          ) ?? true;
          return {
            ...v2RunTargetOf(run),
            status: hasOpenStage ? "running" : run.status,
            sectionFolder: run.sectionFolder,
            delivery: run.delivery,
          };
        });
    },
    markRunWorkspaceRemoved(runId) {
      change(runId, () => ({ removedAt: Date.now() }));
    },
    storeReadingCopy(runId, readingCopy) {
      change(runId, () => ({ readingCopy }));
    },
  };
}
