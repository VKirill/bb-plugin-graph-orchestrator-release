/**
 * Stage-0: the program checks a run's work on the machine of the project. It finds the folder, writes the change for
 * the reviewers, runs what the project declares, looks for added secrets and at the structure.
 */
import {
  folderOfCommand,
  resolveStage0EnvironmentWorkspace,
  reviewRoundOf,
  runStage0DeterministicChecks,
  type Stage0CommandExecutionResult,
  type Stage0EnvironmentWorkspace,
  type Stage0RunCommandInput,
  type Stage0WorkspaceSource,
  verdictOnArchitecture,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { createExecutionHostClientRepo } from "../../repositories/execution-host-client-repo";
import type { RunWorkspaceService } from "../run-workspace-service";
import type { RunStage0Input, RunStage0Result } from "./run-stage0.dto";

type ExecutionHostClientRepo = ReturnType<typeof createExecutionHostClientRepo>;

export interface RunStage0ServiceDeps {
  executionHost: Pick<
    ExecutionHostClientRepo,
    | "runZeroLeakWorker"
    | "scanAddedSecrets"
    | "inspectProjectChecks"
    | "restoreReviewedFiles"
    | "writeReviewChange"
    | "checkArchitecture"
  >;
  openStartingCode: RunWorkspaceService["openStartingCode"];
  /** The folder and machine of a chat's environment, or null when they are not known. */
  resolveEnvironmentWorkspace: (input: { environmentId: string }) => Promise<Stage0EnvironmentWorkspace | null>;
  /** The machine that holds a folder of the project, or null when it is not known. */
  resolveHostOfFolder: (input: { projectId: string; threadId?: string; workspaceRoot: string }) => Promise<string | null>;
  logger?: StructuredLogger;
  nowFn?: () => number;
}

export interface RunStage0Service {
  execute(input: RunStage0Input): Promise<RunStage0Result>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The checks have no answer, so there is nothing a fixer could repair. */
function infrastructureWait(detail: string): RunStage0Result {
  return {
    ok: false,
    error: "stage0_infrastructure_wait: " + detail,
    summary:
      "STAGE0 cwd=unknown commit=unknown source=infrastructure-wait\n" +
      "Stage-0 infrastructure wait: " + detail,
  };
}

const METHOD = "execute";

export function createRunStage0Service(deps: RunStage0ServiceDeps): RunStage0Service {
  const logger = deps.logger ?? createLogger("RunStage0Service");
  const nowFn = deps.nowFn ?? Date.now;

  async function check({ run, stageKey, committed, onChangeReady }: RunStage0Input): Promise<RunStage0Result> {
    const about = { runId: run.runId, round: reviewRoundOf(stageKey) };

    /** A call to the project's machine that did not arrive is said here, where the call is still known. */
    async function answered<T>(call: string, work: Promise<T>): Promise<T> {
      try {
        return await work;
      } catch (error) {
        logger.error(METHOD, "The project's machine did not answer", { ...about, call, error: errorText(error) });
        throw error;
      }
    }

    let workspaceRoot: string | null = null;
    let hostId = run.hostId;
    let workspaceSource: Stage0WorkspaceSource = "pipeline-workspace-fallback";
    if (run.environmentId !== null) {
      const environmentWorkspace = await deps.resolveEnvironmentWorkspace({ environmentId: run.environmentId })
        .catch((error: unknown) => {
          logger.error(METHOD, "The environment of the run could not be looked up", { ...about, error: errorText(error) });
          return null;
        });
      const decision = resolveStage0EnvironmentWorkspace(run, environmentWorkspace);
      if (decision === null) {
        logger.warn(METHOD, "The folder of the run's environment is unknown; Stage-0 waits", {
          ...about, environmentId: run.environmentId,
        });
        return infrastructureWait(
          "workspace for environment " + run.environmentId +
            " could not be resolved; Stage-0 will retry the infrastructure lookup instead of using the shared checkout",
        );
      }
      hostId = decision.hostId;
      workspaceRoot = decision.workspaceRoot;
      workspaceSource = "environment-worktree";
    } else {
      workspaceRoot = run.workspaceRoot;
      if (workspaceRoot !== null && hostId === null) {
        hostId = await deps.resolveHostOfFolder({
          projectId: run.projectId,
          ...(run.parentThreadId !== null ? { threadId: run.parentThreadId } : {}),
          workspaceRoot,
        }).catch((error: unknown) => {
          logger.error(METHOD, "The machine of the folder could not be looked up", { ...about, error: errorText(error) });
          return null;
        });
      }
    }

    if (workspaceRoot === null || hostId === null) {
      if (run.routeKind === "research") {
        return {
          ok: true,
          summary:
            "STAGE0 cwd=unknown commit=unknown source=no-bound-workspace\n" +
            "Stage-0 deterministic check skipped: repository-free research route has no bound workspace/host.",
        };
      }
      logger.warn(METHOD, "The run has no folder or no machine", {
        ...about, hasFolder: workspaceRoot !== null, hasMachine: hostId !== null,
      });
      if (run.environmentId !== null) {
        return infrastructureWait(
          (workspaceRoot === null ? "workspace" : "execution host") +
            " for environment " + run.environmentId + " is unavailable",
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

    const root = workspaceRoot;
    const machine = hostId;
    const ownBase = (run.runWorkspace?.mode === "own" ? run.runWorkspace.baseCommit : null) ?? null;
    // From the first repair on a reviewer reads what changed since the last review. Nobody reads the patch of a commit.
    const previousTree = committed !== true && run.fixRound >= 1 ? run.reviewChange?.tree : undefined;
    const writeChange = (baseCommit: string) => answered("writeReviewChange", deps.executionHost.writeReviewChange(
      { workspacePath: root, baseCommit, round: about.round, ...(previousTree === undefined ? {} : { previousTree }) },
      { hostId: machine, timeoutMs: 120000 },
    ));
    const lookAtArchitecture = (change: { baseCommit: string; tree: string }) => deps.executionHost.checkArchitecture(
      { workspacePath: root, sourcePath: run.runWorkspace?.sourcePath ?? null, baseCommit: change.baseCommit, tree: change.tree },
      { hostId: machine, timeoutMs: 130000 },
    ).catch((error: unknown) => {
      // The other checks have their results. A look that failed is said to have failed, and a reviewer reads the change.
      logger.error(METHOD, "The structure could not be looked at", { ...about, error: errorText(error) });
      return {
        state: "unreadable" as const, problem: errorText(error),
        count: 0, countBefore: null, added: [], addedCount: 0, emptyAreas: [], uncoveredFiles: 0,
      };
    });

    async function runCommand(command: Stage0RunCommandInput): Promise<Stage0CommandExecutionResult> {
      const result = await answered("runZeroLeakWorker", deps.executionHost.runZeroLeakWorker(
        { workspaceRoot: folderOfCommand(root, command), argv: [...command.argv], timeoutMs: command.timeoutMs },
        { hostId: machine, timeoutMs: command.timeoutMs + 5000 },
      ));
      const ran = {
        ...about, command: command.argv.join(" "), folder: command.folder ?? ".",
        exitCode: result.exitCode, durationMs: result.durationMs,
      };
      if (result.timedOut) logger.warn(METHOD, "A check ran out of time", { ...ran, timeoutMs: command.timeoutMs });
      else logger.debug(METHOD, "A command ran", ran);
      return result;
    }

    const startingCode = deps.openStartingCode(run);
    try {
      let early: Awaited<ReturnType<typeof writeChange>>["change"] = null;
      if (onChangeReady !== undefined && ownBase !== null && run.routeKind !== "research") {
        early = (await writeChange(ownBase)).change;
        if (early !== null) onChangeReady(early);
      }
      // The files are known already, so the structure is looked at beside the checks.
      const earlyArchitecture = early === null ? null : lookAtArchitecture(early);
      const startedAt = nowFn();
      const result = await runStage0DeterministicChecks({
        routeKind: run.routeKind,
        workspaceRoot: root,
        hostId: machine,
        workspaceSource,
        baseBranch: run.runWorkspace?.delivery?.settings.baseBranch ?? null,
        startCommit: ownBase,
        runCommand,
        scanSecrets: (scanInput) => answered("scanAddedSecrets", deps.executionHost.scanAddedSecrets(
          {
            workspaceRoot: root,
            target: scanInput.target,
            hasHead: scanInput.hasHead,
            ...(scanInput.commitRange === undefined ? {} : { commitRange: scanInput.commitRange }),
            timeoutMs: 60000,
          },
          { hostId: machine, timeoutMs: 65000 },
        )),
        findChecks: async () => {
          const found = await answered("inspectProjectChecks", deps.executionHost.inspectProjectChecks(
            {
              workspacePath: root,
              sourcePath: run.runWorkspace?.mode === "own" ? run.runWorkspace.sourcePath : null,
              startCommit: startingCode.commit ?? "HEAD",
              everyFolder: false,
            },
            { hostId: machine, timeoutMs: 65000 },
          ));
          logger.debug(METHOD, "Checks of the project", { ...about, checks: found.checks.map(({ id }) => id) });
          if (found.problem !== null || found.notChecked.length > 0 || found.checks.length === 0) {
            logger.warn(METHOD, "Not everything of the project can be checked", {
              ...about, checkCount: found.checks.length, notChecked: found.notChecked.map(({ id }) => id), problem: found.problem,
            });
          }
          return found;
        },
        runOnStartingCode: (command) => startingCode.run(command),
        onParallelRun: ({ waited, covered, checks }) => {
          logger.debug(METHOD, "Checks that took turns or ran inside another one", { ...about, waited, covered });
          logger.debug(METHOD, "Project checks ran side by side", {
            ...about, durationMs: nowFn() - startedAt, checks, coveredCount: covered.length,
          });
        },
      });
      const baseCommit = ownBase ?? result.changeBase ?? null;
      if (run.routeKind === "research" || baseCommit === null || baseCommit.length < 7) return result;
      // The checks may have written files. Where they have not, the patch written before them is still the whole truth.
      const untouched = early !== null && await deps.executionHost.restoreReviewedFiles(
        { workspacePath: root, tree: early.tree, checkOnly: true },
        { hostId: machine, timeoutMs: 120000 },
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
      logger.error(METHOD, "Stage-0 did not reach its end", { ...about, error: errorText(error) });
      return infrastructureWait("stage0_host_error: " + errorText(error));
    } finally {
      await startingCode.close();
    }
  }

  return {
    async execute(input) {
      const startedAt = nowFn();
      const result = await check(input);
      logger.info(METHOD, result.ok ? "Stage-0 passed" : "Stage-0 did not pass", {
        runId: input.run.runId,
        round: reviewRoundOf(input.stageKey),
        ok: result.ok,
        blockerCount: result.blockers?.length ?? 0,
        changedFileCount: result.reviewChange?.fileCount ?? null,
        durationMs: nowFn() - startedAt,
        ...(result.error === undefined ? {} : { error: result.error }),
      });
      return result;
    },
  };
}
