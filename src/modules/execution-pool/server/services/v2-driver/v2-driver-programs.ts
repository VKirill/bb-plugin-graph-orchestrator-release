/**
 * The two steps no agent does: the checks of the program and the delivery. Both take minutes, so they run beside the
 * queue of the run and write their result back inside it.
 */
import type { V2Delivery, V2RunRecord, V2StageRecord } from "@/src/contracts/v2-schemas";
import {
  type CommittedCheck, classifyDeliveryFailure, type GitDeliveryReceipt, isDelivered, isDeliveryConfirmed,
  shouldAutoCleanupWorktreeAfterDelivery, v2DeliveryApproved, type V2RunPatch, verdictOnCommit, WORKING_COPY_FAULT_MARKER,
} from "@/src/modules/execution-pool";
import type { RunPullRequest } from "@/src/contracts/run-workspace-schemas";
import { type DriverContext, errorText, settingsOfRun, stageKeyInFlight, stageViews, stored } from "./v2-driver-context";
import { v2RunTargetOf } from "./v2-driver.dto";

/** A machine that is away, for example right after a restart of the hub, is waited for this long. */
const MACHINE_AWAY_AFTER = 30 * 60_000;

export interface ProgramStages {
  startChecks(runId: string, stage: { stageKey: string; sliceId: string | null; round: number; previousTree: string | null }, patch: V2RunPatch | undefined): void;
  startDelivery(runId: string, stageKey: string, patch: V2RunPatch | undefined): void;
  /** Runs a stored program stage, also again after a restart. `then` runs in the queue once its result is stored. */
  run(runId: string, stage: V2StageRecord): void;
}

export function createProgramStages(
  context: DriverContext, then: (runId: string) => Promise<void>, backfillModels: (runId: string) => Promise<void>,
): ProgramStages {
  const { logger, runs, deps, now } = context;

  function journal(
    runId: string, stageKey: string, stage: "stage0" | "delivery", sliceId: string | null,
    data: { round?: number; tree?: string }, patch: V2RunPatch | undefined,
  ): void {
    const run = runs.getRun(runId);
    if (run === null) return;
    const { stage: record } = runs.journalStage(
      { runId, stageKey, stage, sliceId, role: "program", status: "running", data },
      patch === undefined ? undefined : context.storedPatch(run, patch),
    );
    runProgram(runId, record);
  }

  const checksOf = (run: V2RunRecord, stageKey: string, round: number, previousTree: string | null, committed: boolean) =>
    deps.checks.execute({
      run: {
        ...v2RunTargetOf(run),
        // A null base requests the entire change, even when a revoked review left a tree on the run.
        reviewChange: previousTree !== null && run.reviewChange !== null ? { ...run.reviewChange, tree: previousTree } : null,
        routeKind: "feature", parentThreadId: run.parentThreadId, fixRound: round,
      },
      stageKey,
      ...(committed ? { committed } : {}),
    });

  async function checks(runId: string, stage: V2StageRecord): Promise<void> {
    const run = runs.getRun(runId);
    if (run === null) return;
    const answer = await checksOf(run, stage.stageKey, stage.data.round ?? 0, stage.data.tree ?? null, false)
      .catch((error: unknown) => ({ ok: false, error: errorText(error) }) as Awaited<ReturnType<typeof checksOf>>);
    await context.enqueue(runId, async () => {
      if (runs.getStage(runId, stage.stageKey)?.status !== "running") return;
      const from = answer.reviewChange?.incrementalFromTree;
      if (from && from !== stage.data.tree) {
        logger.warn("checks", "The patch did not use the requested review base", { runId, stageKey: stage.stageKey });
        context.endStage(runId, stage.stageKey, { status: "failed", summary: "Unexpected incremental patch base." });
        await then(runId);
        return;
      }
      if (answer.reviewChange !== undefined || answer.ok) runs.updateRun(runId, { reviewChange: answer.reviewChange ?? null });
      if (answer.error !== undefined) {
        // No answer is no defect of the code. A short absence is waited out; the reconcile asks again.
        if (now() - stage.createdAt < MACHINE_AWAY_AFTER && answer.error.startsWith("stage0_infrastructure_wait")) {
          logger.warn("checks", "The checks have no answer yet and are asked again later", { runId, stageKey: stage.stageKey });
          return;
        }
        context.endStage(runId, stage.stageKey, { status: "failed", summary: stored(answer.error) });
      } else {
        const failures = answer.ok ? [] : answer.blockers?.length ? answer.blockers : ["The checks did not pass."];
        context.endStage(runId, stage.stageKey, {
          status: "completed",
          verdict: answer.ok ? "pass" : "fail",
          summary: stored(answer.summary ?? failures.join("\n"), 20_000),
          blockers: failures.slice(0, 30).map((line) => stored(line)),
        });
      }
      await then(runId);
    });
  }

  /** The checks on what delivery has committed, after a commit hook changed the reviewed files. */
  async function checkCommitted(runId: string): Promise<CommittedCheck> {
    try {
      const last = runs.listStages(runId).filter(({ stage }) => stage === "stage0").at(-1);
      // A hook may have changed the commit and not the folder in which the checks run.
      await context.restoreReviewed(runId);
      const run = runs.getRun(runId);
      if (run === null) return { kind: "unknown", reason: "the run is gone" };
      const result = await checksOf(run, last?.stageKey ?? "stage0:r0", run.reviewRound, null, true);
      return verdictOnCommit(result, last?.summary);
    } catch (error) {
      return { kind: "unknown", reason: errorText(error) };
    }
  }

  /** Cleanup starts only after delivery. A failed receipt belongs to an earlier attempt, not this confirmation. */
  function confirmedReceipt(run: V2RunRecord): V2Delivery {
    if (run.delivery?.ok && !run.delivery.skipped) return run.delivery;
    return {
      ok: true, skipped: false, branchName: run.runWorkspace?.branchName ?? null, baseBranch: null, commitSha: null, pushed: false,
      prUrl: null, prCommented: false, mergedToBase: false, branchDeleted: false, worktreeCleaned: false,
      summary: "Git delivery confirmed before cleanup.", pullRequest: null,
    };
  }

  async function attemptDelivery(runId: string, stageKey: string): Promise<{ receipt: GitDeliveryReceipt; pullRequest: RunPullRequest | null } | null> {
    // Recovery and the one automatic retry do not pass through the planner. Check again at the Git boundary.
    const approved = await context.enqueue(runId, async () => {
      if (runs.getRun(runId)?.status !== "running") return false;
      await backfillModels(runId);
      const run = runs.getRun(runId);
      // An older hub could journal delivery without checking the owner's veto. Recovery must not send it.
      if (run && run.data.approvedDeliveryKey !== stageKey &&
          (run.data.allowGreenAutoAdvance === false || (await settingsOfRun(deps, run)).allowGreenAutoAdvance === false)) {
        logger.info("deliveryConsent", "An unapproved delivery waits for the owner", { runId, stageKey });
        runs.updateRun(runId, { data: { ...run.data, allowGreenAutoAdvance: false } });
        context.endStage(runId, stageKey, { status: "cancelled", summary: "Delivery needs owner approval." });
        await then(runId);
        return false;
      }
      const stages = runs.readStageHistory(runId);
      const valid = run !== null && stages !== null && v2DeliveryApproved(stages, run.reviewChange);
      logger[valid ? "debug" : "warn"]("delivery", "Rechecked independent approval before delivery", { runId, stageKey, valid });
      if (!valid) {
        context.endStage(runId, stageKey, { status: "cancelled", summary: "Independent approval is no longer proven." });
        await then(runId);
      }
      return valid;
    });
    let pullRequest: RunPullRequest | null = null;
    const failed = (error: string): GitDeliveryReceipt => ({
      ok: false, skipped: false, branchName: null, baseBranch: null, commitSha: null, pushed: false, prUrl: null,
      prCommented: false, mergedToBase: false, branchDeleted: false, worktreeCleaned: false, summary: error, error,
    });
    if (approved) {
      try {
        await context.restoreReviewed(runId);
      } catch (error) {
        return { receipt: failed(WORKING_COPY_FAULT_MARKER + ": " + errorText(error)), pullRequest };
      }
    }
    // Restoration runs outside the queue. The parent chat may have disappeared while we waited.
    const run = runs.getRun(runId);
    const active = (current: V2RunRecord | null): boolean =>
      current?.status === "running" && runs.getStage(runId, stageKey)?.status === "running";
    if (!approved || run === null || !active(run)) {
      logger.debug("delivery", "Withheld delivery before sending", { runId, stageKey, approved, status: run?.status });
      if (run?.status === "closed") {
        await context.enqueue(runId, async () => {
          context.endStage(runId, stageKey, { status: "cancelled", summary: "The run was closed." });
          await then(runId);
        });
      }
      return null;
    }
    try {
      const receipt = await deps.delivery.deliverAndCleanup({
        pipeline: {
          ...v2RunTargetOf(run), routeKind: "feature", goal: run.goal,
          section: run.sectionFolder === null ? null : { folder: run.sectionFolder, top: null },
        },
        stageThreads: stageViews(runs.listStages(runId)),
        requireActive: () => {
          if (active(runs.getRun(runId))) return;
          logger.info("delivery", "Withheld a Git command after the run or its stage stopped", { runId, stageKey });
          throw new Error("Delivery stopped before publication.");
        },
        checkCommitted: () => checkCommitted(runId),
        onPullRequest: (opened) => {
          pullRequest = opened;
          const shortCommit = opened.commit ? opened.commit.slice(0, 9) : null;
          // Kept at once: after the PR is open on GitHub, a stop of the hub before cleanup must not deliver again.
          runs.updateRun(runId, {
            delivery: {
              ...failed("Git delivery: PR opened: " + opened.url),
              ok: true,
              error: undefined,
              branchName: run.runWorkspace?.branchName ?? null,
              baseBranch: opened.baseBranch,
              commitSha: shortCommit,
              runCommitSha: shortCommit,
              pushed: true,
              prUrl: opened.url,
              pullRequest: opened,
            },
          });
        },
        onDelivered: () => {
          const current = runs.getRun(runId);
          if (!current?.runWorkspace) return;
          runs.updateRun(runId, {
            runWorkspace: { ...current.runWorkspace, deliveredAt: now() },
            delivery: confirmedReceipt(current),
          });
          logger.debug("delivery", "Saved confirmation before cleanup", { runId, replacedFailure: current.delivery?.ok === false });
        },
      });
      return { receipt, pullRequest };
    } catch (error) {
      return { receipt: failed("Git delivery exception: " + errorText(error)), pullRequest };
    }
  }

  async function delivery(runId: string, stage: V2StageRecord): Promise<void> {
    const run = runs.getRun(runId);
    if (run === null) return;
    let outcome: V2Delivery;
    if (isDeliveryConfirmed(run)) {
      // The hub stopped after delivery reached git/GitHub (e.g. PR opened) or while the copy was taken away.
      // Finish releasing the copy if policy allows; never invoke deliverAndCleanup twice.
      const prior = confirmedReceipt(run);
      const autoCleanup = isDelivered(run) ||
        run.runWorkspace?.delivery === undefined ||
        run.runWorkspace.delivery === null ||
        shouldAutoCleanupWorktreeAfterDelivery(
          run.runWorkspace.delivery.settings,
          prior,
        );
      let worktreeCleaned = prior.worktreeCleaned;
      if (autoCleanup && run.runWorkspace?.mode === "own" && run.runWorkspace.removedAt === null) {
        if (run.runWorkspace.deliveredAt === null) {
          runs.updateRun(runId, { runWorkspace: { ...run.runWorkspace, deliveredAt: now() } });
        }
        const released = await deps.workspace.release(v2RunTargetOf(runs.getRun(runId) ?? run)).catch((error: unknown) => {
          logger.warn("delivery", "The copy of a delivered run stays", { runId, error: errorText(error) });
          return { released: false, reason: errorText(error) };
        });
        worktreeCleaned = worktreeCleaned || released.released;
      }
      outcome = {
        ...prior,
        worktreeCleaned,
        summary: prior.summary === "delivery is under way"
          ? (prior.prUrl !== null ? "Git delivery: PR opened: " + prior.prUrl : "The work had been delivered before the server stopped.")
          : prior.summary,
      };
    } else {
      let attempt = await attemptDelivery(runId, stage.stageKey);
      if (!attempt) return;
      const fault = attempt.receipt.error ?? attempt.receipt.summary;
      if (!attempt.receipt.ok && classifyDeliveryFailure(fault).retryOnce && !isDeliveryConfirmed(runs.getRun(runId) ?? run)) {
        logger.warn("delivery", "Delivery failed and is tried once more", { runId, error: stored(fault, 500) });
        attempt = await attemptDelivery(runId, stage.stageKey);
        if (!attempt) return;
      }
      const { receipt } = attempt;
      outcome = {
        ...receipt,
        summary: stored(receipt.summary),
        ...(receipt.error === undefined ? {} : { error: stored(receipt.error) }),
        pullRequest: attempt.pullRequest ?? runs.getRun(runId)?.delivery?.pullRequest ?? null,
      };
    }
    await context.enqueue(runId, async () => {
      if (runs.getStage(runId, stage.stageKey)?.status !== "running") return;
      const latestRun = runs.getRun(runId);
      // A later failure (e.g. posting the PR comment) cannot undo the remote delivery.
      if (!outcome.ok && latestRun !== null && isDeliveryConfirmed(latestRun)) {
        logger.warn("delivery", "[FIX:verify-v2-confirmed-pr-overwritten] Kept confirmed delivery after a later failure", {
          runId, stageKey: stage.stageKey, error: stored(outcome.error ?? outcome.summary, 500),
        });
        outcome = confirmedReceipt(latestRun);
      } else if (!outcome.ok && latestRun?.status === "closed") {
        context.endStage(runId, stage.stageKey, { status: "cancelled", summary: "The run was closed." });
        await then(runId);
        return;
      }
      const wasSaved = outcome.ok && (
        (latestRun !== null && isDeliveryConfirmed(latestRun)) ||
        (!outcome.skipped && (outcome.commitSha !== null || outcome.pushed || outcome.mergedToBase || outcome.prUrl !== null))
      );
      runs.updateRun(runId, { delivery: outcome });
      if (!outcome.ok) logger.error("delivery", "Nothing was delivered", { runId, error: outcome.error ?? outcome.summary });
      else if (!wasSaved) logger.info("delivery", "Delivery skipped or left changes in local folder", { runId, skipped: outcome.skipped, summary: outcome.summary });
      context.endStage(runId, stage.stageKey, {
        status: "completed",
        verdict: !outcome.ok ? "fail" : wasSaved ? "pass" : "unavailable",
        summary: outcome.error ?? outcome.summary,
      });
      await then(runId);
    });
  }

  function runProgram(runId: string, stage: V2StageRecord): void {
    const key = stageKeyInFlight(runId, stage.stageKey);
    if (context.isInFlight(key)) return;
    context.background(key, () => (stage.stage === "delivery" ? delivery(runId, stage) : checks(runId, stage)));
  }

  return {
    run: runProgram,
    startChecks(runId, { stageKey, sliceId, round, previousTree }, patch) {
      journal(runId, stageKey, "stage0", sliceId, { round, ...(previousTree === null ? {} : { tree: previousTree }) }, patch);
    },
    startDelivery(runId, stageKey, patch) {
      journal(runId, stageKey, "delivery", null, {}, patch);
    },
  };
}
