/** Fast host self-check for a coder submitting a passing stage result, with pre/post workspace tree verification. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { STAGES_THAT_CHANGE_FILES } from "@/src/contracts/stage-keys";
import { folderOfCommand, runFastSelfCheck } from "@/src/modules/execution-pool";
import type { StructuredLogger } from "@/src/shared/logger";
import type { createExecutionHostClientRepo } from "../repositories/execution-host-client-repo";
import type { RunWorkspaceService } from "./run-workspace-service";
import type { FastCoderSelfCheckResult } from "./handoff-driver/contract";

type ExecutionHostClientRepo = ReturnType<typeof createExecutionHostClientRepo>;

export interface FastCoderSelfCheckDeps {
  listStageThreads: (pipelineId: string) => readonly HandoffStageThreadRecord[];
  openStartingCode: RunWorkspaceService["openStartingCode"];
  inspectProjectChecks: ExecutionHostClientRepo["inspectProjectChecks"];
  runZeroLeakWorker: ExecutionHostClientRepo["runZeroLeakWorker"];
  writeReviewChange: ExecutionHostClientRepo["writeReviewChange"];
  restoreReviewedFiles: ExecutionHostClientRepo["restoreReviewedFiles"];
  logger?: StructuredLogger;
}

export function createFastCoderSelfCheck(deps: FastCoderSelfCheckDeps) {
  return async function runFastCoderSelfCheck({
    pipeline,
    record,
  }: {
    pipeline: HandoffPipelineRecord;
    record: HandoffStageThreadRecord;
  }): Promise<FastCoderSelfCheckResult> {
    const nothing: FastCoderSelfCheckResult = { ok: true, tree: null, blockers: [], summary: "not run" };
    const { hostId, workspaceRoot, runWorkspace } = pipeline;
    // Only the run's own copy holds nothing but the run's work.
    if (runWorkspace?.mode !== "own" || hostId === null || workspaceRoot === null) return nothing;
    // Another coder at work in the same copy would be blamed on this one.
    const isShared = deps.listStageThreads(pipeline.pipelineId).some((other) =>
      other.threadId !== record.threadId && other.status === "running" && STAGES_THAT_CHANGE_FILES.has(other.stage));
    if (isShared) return nothing;
    const startingCode = deps.openStartingCode(pipeline);
    try {
      const { checks, problem } = await deps.inspectProjectChecks(
        { workspacePath: workspaceRoot, sourcePath: runWorkspace.sourcePath, startCommit: startingCode.commit ?? "HEAD" },
        { hostId, timeoutMs: 65000 },
      );
      if (problem !== null) return nothing;
      const baseCommit = runWorkspace.baseCommit ?? startingCode.commit ?? null;
      const beforeTree = baseCommit === null
        ? null
        : await deps.writeReviewChange(
            { workspacePath: workspaceRoot, baseCommit, round: "r" + String(pipeline.fixRound) },
            { hostId, timeoutMs: 120000 },
          ).then(({ change }) => change?.tree ?? null, () => null);
      const outcome = await runFastSelfCheck({
        checks,
        runCommand: (command) => deps.runZeroLeakWorker(
          { workspaceRoot: folderOfCommand(workspaceRoot, command), argv: [...command.argv], timeoutMs: command.timeoutMs },
          { hostId, timeoutMs: command.timeoutMs + 5000 },
        ),
        runOnStartingCode: (command) => startingCode.run(command),
      });
      if (beforeTree === null || !outcome.ok) {
        return { tree: beforeTree, ...outcome };
      }
      const checked = await deps.restoreReviewedFiles(
        { workspacePath: workspaceRoot, tree: beforeTree, checkOnly: true },
        { hostId, timeoutMs: 120000 },
      ).catch(() => null);
      const changed = checked !== null && checked.ok && checked.files.length > 0;
      const afterTree = changed ? "changed:" + checked.files.slice(0, 3).join(",") : beforeTree;
      if (changed) {
        deps.logger?.warn("selfCheck", "[FIX] [FastCoderSelfCheck] Workspace mutated while fast self-check ran", {
          pipelineId: pipeline.pipelineId, stageKey: record.stageKey, beforeTree, changedFiles: checked.files.slice(0, 10),
        });
      }
      return { tree: beforeTree, afterTree, ...outcome };
    } finally {
      await startingCode.close();
    }
  };
}
