/** Delivers the reviewed files and repairs a delivery that failed. */
import type {
  HandoffPauseOrResumeOutput,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  classifyStage0Failure,
  type GitDeliveryReceipt,
  MAX_CLOSING_ROUNDS,
  renderRunPassport,
  reviewedTreeToKeep,
  runPassportPath,
  verdictOnCommit,
} from "@/src/modules/execution-pool";
import {
  classifyDeliveryFailure,
  evaluateDeliveryClosingProgress,
  isDelivered,
  WORKING_COPY_FAULT_MARKER,
} from "../../../models/delivery-recovery";
import type { CommittedCheck } from "../git-delivery-service";
import type { HandoffStage0CheckResult } from "./contract";
import type { DriverParts } from "./parts";
import { normalizeError } from "./shared";

/** What the other parts and the service use of this one. */
export interface DeliveryPart {
  refuseUncheckedEdits: (pipeline: HandoffPipelineRecord) => Promise<HandoffPauseOrResumeOutput | null>;
  putReviewedFilesBackAfter: (record: HandoffStageThreadRecord) => Promise<void>;
  executeGitDeliveryWithRecovery: (
    pipeline: HandoffPipelineRecord,
  ) => Promise<{ pipeline: HandoffPipelineRecord; receipt: GitDeliveryReceipt | null; canComplete: boolean }>;
}

export function createDelivery(run: DriverParts): DeliveryPart {
  const { handoffRepo, deps, logger, nowFn } = run;

  async function markDeliveryOwnerStop(
    pipeline: HandoffPipelineRecord,
    message: string,
    ownerNeed: string,
  ): Promise<HandoffPipelineRecord> {
    const updated = await run.executeMarkStatus(pipeline, {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: "owner_input",
      ownerNeed,
      error: message,
    });
    await run.executeNotifyParent(updated, {
      type: "notify_parent",
      level: "error",
      title: "Git delivery needs owner input",
      body: ownerNeed,
      whole: true,
    });
    return updated;
  }

  async function markDeliveryProgressStop(
    pipeline: HandoffPipelineRecord,
    message: string,
    stopReason: "cap_reached" | "no_progress",
  ): Promise<HandoffPipelineRecord> {
    const reasonText = stopReason === "cap_reached"
      ? "Delivery recovery stopped because the repair rounds of this run are used up and the failure is still open: " + message
      : "Delivery recovery stopped because the same failure remained open for two consecutive repair rounds: " + message;
    const updated = await run.executeMarkStatus(pipeline, {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: "no_progress",
      ownerNeed: null,
      error: message,
    });
    await run.executeNotifyParent(updated, {
      type: "notify_parent",
      level: "error",
      title: "Delivery recovery stopped with the failure open",
      body: reasonText,
    });
    return updated;
  }

  async function recoverDeliveryFailure(
    pipeline: HandoffPipelineRecord,
    message: string,
  ): Promise<HandoffPipelineRecord> {
    const classification = classifyDeliveryFailure(message);
    if (classification.kind === "owner-only") {
      return markDeliveryOwnerStop(
        pipeline,
        message,
        classification.ownerNeed ?? "Owner action is required for delivery: " + message,
      );
    }
    const progress = evaluateDeliveryClosingProgress(pipeline, classification.openItem, MAX_CLOSING_ROUNDS);
    logger.info("deliveryRecovery", progress.canStart ? "A delivery failure goes to a repair" : "A delivery failure waits for the owner", {
      pipelineId: pipeline.pipelineId, runId: pipeline.runId, kind: classification.kind, round: pipeline.fixRound,
      stopReason: progress.stopReason, repeatedRoundCount: progress.repeatedRoundCount,
    });
    if (!progress.canStart && progress.stopReason !== null) {
      return markDeliveryProgressStop(pipeline, message, progress.stopReason);
    }
    const updated = await run.startClosingRoundAndSpawnFixer(pipeline, [classification.openItem]);
    await run.executeNotifyParent(updated, {
      type: "notify_parent",
      level: "warn",
      title: "Git delivery failed; repair started",
      body: classification.openItem,
    });
    return updated;
  }

  /** What is delivered is what was checked: edits a reviewer made on the way are taken out again. */
  async function putReviewedFilesBack(pipelineId: string): Promise<void> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null || deps.restoreReviewedFiles === undefined) return;
    const tree = reviewedTreeToKeep(pipeline, handoffRepo.listStageThreads(pipelineId));
    if (tree === null) return;
    const { files, savedAs } = await deps.restoreReviewedFiles(pipeline, tree);
    if (files.length === 0) return;
    await run.executeNotifyParent(pipeline, {
      type: "notify_parent",
      level: "warn",
      title: "Unchecked edits were left out",
      body: "Kept in " + String(savedAs) + ". Files: " + files.slice(0, 5).join(", ") +
        (files.length > 5 ? " and " + String(files.length - 5) + " more" : ""),
    }).catch((error: unknown) => {
      logger.warn("putReviewedFilesBack", "The owner was not told where the unchecked edits are", {
        pipelineId, savedAs, error: normalizeError(error),
      });
    });
  }

  /**
   * While a run waits for its owner no agent works, so edits in its copy are the owner's. Delivery would
   * take them out as unchecked; the owner has to know that before the run is let through.
   */
  async function refuseUncheckedEdits(pipeline: HandoffPipelineRecord): Promise<HandoffPauseOrResumeOutput | null> {
    if (deps.findUncheckedFiles === undefined) return null;
    const tree = reviewedTreeToKeep(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId));
    if (tree === null) return null;
    let files: string[];
    try {
      files = await deps.findUncheckedFiles(pipeline, tree);
    } catch (error) {
      return {
        ok: false, reasonCode: "working_copy_unavailable", pipeline,
        message: "The run's working copy could not be read: " + normalizeError(error).slice(0, 300) + ". Nothing was delivered.",
      };
    }
    if (files.length === 0) return null;
    return {
      ok: false, reasonCode: "unchecked_edits", pipeline,
      message: "The working copy has edits made after the last checks: " + files.slice(0, 5).join(", ") +
        (files.length > 5 ? " and " + String(files.length - 5) + " more" : "") +
        ". Continue the run to have them checked, or undo them and try again.",
    };
  }

  /** A fixer must not start on top of a reviewer's edits either. Delivery tries again if this fails. */
  async function putReviewedFilesBackAfter(record: HandoffStageThreadRecord): Promise<void> {
    if (record.stage !== "review_fanout" && record.stage !== "merge_judge") return;
    await putReviewedFilesBack(record.pipelineId).catch((error: unknown) => {
      logger.warn("putReviewedFilesBack", "The copy may still hold edits of a reviewer", {
        pipelineId: record.pipelineId, error: normalizeError(error),
      });
    });
  }

  function passportOf(
    pipeline: HandoffPipelineRecord,
    stageThreads: readonly HandoffStageThreadRecord[],
  ): { path: string; text: string } | null {
    if (pipeline.runWorkspace?.mode !== "own") return null;
    try {
      const text = renderRunPassport({ pipeline, stageThreads, forms: run.formsOf(stageThreads), nowMs: nowFn() });
      return { path: runPassportPath(pipeline.runId), text };
    } catch (error) {
      logger.warn("runPassport", "The work is delivered without its passport", {
        pipelineId: pipeline.pipelineId, error: normalizeError(error),
      });
      return null;
    }
  }

  /** The checks of the run on what delivery has committed. A fault of the machine is no verdict about the content. */
  async function checkCommitted(pipeline: HandoffPipelineRecord): Promise<CommittedCheck> {
    const { runStage0Check } = deps;
    if (runStage0Check === undefined) return { kind: "unknown", reason: "no checks are configured" };
    const last = handoffRepo.listStageThreads(pipeline.pipelineId).filter(({ stage }) => stage === "stage0_verify").at(-1);
    const check = (): Promise<HandoffStage0CheckResult> => Promise.resolve(runStage0Check({
      pipeline, stageKey: last?.stageKey ?? "stage0_verify:r0", waveIndex: pipeline.currentWaveIndex, round: pipeline.fixRound, committed: true,
    }));
    try {
      // A hook may have changed the commit and not the folder in which the checks run.
      await putReviewedFilesBack(pipeline.pipelineId);
      let result = await check();
      if (!result.ok && result.error === undefined && classifyStage0Failure(result.blockers ?? []) === "flaky_test") result = await check();
      return verdictOnCommit(result, last?.summary);
    } catch (error) {
      return { kind: "unknown", reason: normalizeError(error) };
    }
  }

  async function executeGitDeliveryWithRecovery(
    pipeline: HandoffPipelineRecord,
  ): Promise<{ pipeline: HandoffPipelineRecord; receipt: GitDeliveryReceipt | null; canComplete: boolean }> {
    if (deps.deliverAndCleanup === undefined) {
      return { pipeline, receipt: null, canComplete: true };
    }
    const stored = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
    if (isDelivered(stored)) {
      // The hub stopped while the copy was taken away. That is brought to its end, and nothing is delivered a second time.
      await deps.releaseRunWorkspace?.(stored).catch((error: unknown) => {
        logger.warn("gitDelivery", "The copy of a delivered run stays", { runId: pipeline.runId, error: normalizeError(error) });
      });
      return { pipeline, receipt: null, canComplete: true };
    }
    const invokeDelivery = async (): Promise<{ receipt: GitDeliveryReceipt | null; error: string | null }> => {
      try {
        await run.takeOutSetAside(pipeline.pipelineId);
        await putReviewedFilesBack(pipeline.pipelineId);
      } catch (error) {
        return { receipt: null, error: WORKING_COPY_FAULT_MARKER + ": " + normalizeError(error) };
      }
      try {
        const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
        return {
          receipt: await deps.deliverAndCleanup!({
            pipeline, stageThreads, passport: passportOf(pipeline, stageThreads), checkCommitted: () => checkCommitted(pipeline),
            onPullRequest: (pullRequest) => handoffRepo.savePullRequest(pipeline.pipelineId, pullRequest),
            onDelivered: () => handoffRepo.noteDelivered(pipeline.pipelineId),
          }),
          error: null,
        };
      } catch (error) {
        return { receipt: null, error: "Git delivery exception: " + normalizeError(error) };
      }
    };
    let attempt = await invokeDelivery();
    let message = attempt.error ?? attempt.receipt?.error ?? attempt.receipt?.summary ?? "Git delivery failed";
    let classification = classifyDeliveryFailure(message);
    if (attempt.receipt?.ok !== true && classification.retryOnce) {
      logger.warn("gitDelivery", "Transient git delivery failure; retrying once before recovery", {
        pipelineId: pipeline.pipelineId,
        error: message,
      });
      attempt = await invokeDelivery();
      message = attempt.error ?? attempt.receipt?.error ?? attempt.receipt?.summary ?? message;
      classification = classifyDeliveryFailure(message);
    }
    if (attempt.receipt?.ok === true) {
      return { pipeline, receipt: attempt.receipt, canComplete: true };
    }
    const recovered = await recoverDeliveryFailure(pipeline, message);
    return { pipeline: recovered, receipt: attempt.receipt, canComplete: false };
  }

  return {
    refuseUncheckedEdits,
    putReviewedFilesBackAfter,
    executeGitDeliveryWithRecovery,
  };
}
