/** Work without a model: the automatic checks, with the reviewers beside them, and the text check. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import {
  type AiSlopAnalysisResult,
  analyzeAiSlopRisk,
  EARLY_REVIEW_DROPPED_LINE,
  faultsNotShown,
  formatNotCheckedLine,
  type HandoffPlannerAction,
  reviewersOfCurrentRound,
  reviewRoundOf,
  stableHandoffThreadKey,
} from "@/src/modules/execution-pool";
import { reviewedChangeBefore } from "../../../models/handoff/reviewers";
import type { HandoffDriverServiceDeps, HandoffStage0CheckInput, HandoffStage0CheckResult } from "./contract";
import type { DriverParts } from "./parts";
import { normalizeError, STAGE0_INFRASTRUCTURE_WAIT_PREFIX } from "./shared";

/** What the other parts and the service use of this one. */
export interface HostChecksPart {
  executeRunHostStage0: (
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_host_stage0" }>,
    preservedInfrastructureWaitStartedAt?: number,
  ) => Promise<void>;
  executeRunContentAiDetect: (
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_content_ai_detect" }>,
  ) => Promise<void>;
  isSyntheticHostThreadId: (threadId: string) => boolean;
  rerunOrphanedSyntheticHostWork: (
    pipeline: HandoffPipelineRecord,
    stageThreads: readonly HandoffStageThreadRecord[],
  ) => Promise<boolean>;
}

export function createHostChecks(run: DriverParts): HostChecksPart {
  const { handoffRepo, coreBridgeService, logger, nowFn, deps, activeSyntheticHostThreadIds } = run;

const INFRA_CI_FAILURE_RE =
  /ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer length exceeded|ENOSPC|ENOMEM|ETIMEDOUT|ECONNRESET|spawn\s+\S+\s+ENOENT|command not found/i;

function annotateStage0Blockers(blockers: readonly string[]): string[] {
  return blockers.map((blocker) =>
    INFRA_CI_FAILURE_RE.test(blocker) && !/^\[(?:infra-ci|environment|caused-by-change)\]/.test(blocker)
      ? "[infra-ci] " + blocker
      : blocker,
  );
}

  /** Stops the reviewers that started with the checks of this round and forgets them; the round is reviewed anew. */
  async function dropEarlyReviewers(pipelineId: string, reason: string): Promise<void> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null) return;
    const early = reviewersOfCurrentRound(pipeline, handoffRepo.listStageThreads(pipelineId));
    if (early.length === 0) return;
    // Whoever does not stop at once writes into the folder of the reviewers, which the next round lays out anew.
    await run.stopAgents(early);
    for (const { threadId } of early) handoffRepo.dropStageThread(threadId);
    logger.info("dropEarlyReviewers", "Reviewers that started with the checks are not used", {
      pipelineId, runId: pipeline.runId, reason, stageKeys: early.map((record) => record.stageKey),
    });
    run.publishPipelineUpdated(pipelineId);
  }

  /** Starts the reviewers beside the checks. Whoever does not start now starts after the checks, as before. */
  async function startReviewersEarly(pipelineId: string, change: ReviewChange): Promise<void> {
    const before = handoffRepo.getPipelineById(pipelineId);
    if (before === null || before.status !== "running" || before.stage !== "stage0_verify") return;
    // After a restart of the server the checks run again. Reviewers from before it stay only with the same files.
    if (before.reviewChange?.tree !== change.tree || before.reviewChange.round !== change.round) {
      await dropEarlyReviewers(pipelineId, "the files changed since they started");
    }
    handoffRepo.setReviewChange(pipelineId, change);
    const pipeline = handoffRepo.getPipelineById(pipelineId) ?? before;
    let started = 0;
    for (const action of await run.planActionsForPipeline(pipeline, { type: "stage0.started" })) {
      if (action.type !== "spawn_threads") continue;
      await run.executeSpawnThreads(pipeline, action);
      started += action.threads.length;
    }
    logger.info("startReviewersEarly", "Reviewers beside the checks", {
      pipelineId, runId: pipeline.runId, round: change.round, started,
      incrementalFromTree: change.incrementalFromTree ?? null,
    });
  }

  /** Runs the checks and starts the reviewers beside them, where the files can be compared and put back. */
  async function runChecksBesideReviewers(
    pipeline: HandoffPipelineRecord,
    input: HandoffStage0CheckInput,
    runCheck: NonNullable<HandoffDriverServiceDeps["runStage0Check"]>,
  ): Promise<HandoffStage0CheckResult> {
    if (pipeline.runWorkspace?.mode !== "own" || deps.restoreReviewedFiles === undefined) return runCheck(input);
    let seen: ReviewChange | null = null;
    let starting: Promise<void> = Promise.resolve();
    let result: HandoffStage0CheckResult;
    try {
      result = await runCheck({
        ...input,
        onChangeReady: (change) => {
          seen = change;
          starting = startReviewersEarly(pipeline.pipelineId, change).catch((error: unknown) => {
            logger.warn("startReviewersEarly", "Reviewers did not start with the checks; they start after them", {
              pipelineId: pipeline.pipelineId, error: normalizeError(error),
            });
          });
        },
      });
    } catch (error) {
      await starting;
      await dropEarlyReviewers(pipeline.pipelineId, "the checks broke off");
      throw error;
    }
    await starting;
    const written = seen as ReviewChange | null;
    // Without a change file of these checks, reviewers can only be from before a restart: they read the stored one.
    const early = written ?? handoffRepo.getPipelineById(pipeline.pipelineId)?.reviewChange ?? null;
    const reviewers = reviewersOfCurrentRound(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId));
    if (early === null || reviewers.length === 0) return result;
    if (result.error?.startsWith(STAGE0_INFRASTRUCTURE_WAIT_PREFIX) === true) {
      // Checks that never saw the files say nothing about them; the next ones compare.
      if (written !== null) await dropEarlyReviewers(pipeline.pipelineId, "the checks could not reach the machine");
      return result;
    }
    if (result.reviewChange?.tree === early.tree) {
      if (!stage0Passed(result)) await dropEarlyReviewers(pipeline.pipelineId, "the checks did not pass");
      return result;
    }
    // A check or a reviewer wrote into the files, so neither saw what is there now. Once more, one after the other.
    await dropEarlyReviewers(pipeline.pipelineId, "the files changed while the checks ran");
    try {
      await deps.restoreReviewedFiles(pipeline, early.tree);
    } catch (error) {
      return {
        ok: false,
        error: STAGE0_INFRASTRUCTURE_WAIT_PREFIX + " the files could not be put back: " + normalizeError(error),
      };
    }
    const alone = await runCheck(input);
    return { ...alone, summary: [alone.summary ?? "", EARLY_REVIEW_DROPPED_LINE].join("\n").trim() };
  }

  function stage0Passed(result: HandoffStage0CheckResult): boolean {
    return result.ok && (result.blockers ?? []).length === 0 && result.error === undefined;
  }

  /** The line for a check that gave no answer keeps the reviewer, the judge and an honest record of trust. */
  function withFaultsNotShown(pipelineId: string, summary: string | undefined): string | undefined {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null) return summary;
    const stageThreads = handoffRepo.listStageThreads(pipelineId);
    const lines = faultsNotShown(pipeline, stageThreads, run.formsOf(stageThreads))
      .map(({ nodeId, reason }) => formatNotCheckedLine("fault-" + nodeId, reason));
    return lines.length === 0 ? summary : [summary ?? "", ...lines].join("\n").trim();
  }

  async function executeRunHostStage0(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_host_stage0" }>,
    preservedInfrastructureWaitStartedAt?: number,
  ): Promise<void> {
    const hostThreadId = "host-stage0:" + pipeline.pipelineId + ":" + action.stageKey;
    const stage0ThreadInput = {
      pipelineId: pipeline.pipelineId,
      stage: "stage0_verify" as const,
      stageKey: action.stageKey,
      threadId: hostThreadId,
      role: "host",
      modelRole: "stage0-zero-llm",
      providerId: null,
      model: null,
      waveIndex: action.waveIndex,
      nodeId: null,
    };
    const existingHostThread = handoffRepo.findStageThreadByThreadId(hostThreadId);
    if (existingHostThread === null) {
      handoffRepo.insertStageThreadSync(stage0ThreadInput);
      run.publishPipelineUpdated(pipeline.pipelineId);
    } else if (existingHostThread.status !== "running") {
      handoffRepo.restartStageThreadAttempt(stage0ThreadInput);
      run.publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: HandoffStage0CheckResult;
    if (deps.runStage0Check === undefined) {
      result = {
        ok: false,
        error: "stage0_unavailable: runStage0Check callback is not configured",
      };
    } else {
      activeSyntheticHostThreadIds.add(hostThreadId);
      let filesAreOut = false;
      try {
        // Only a run of an earlier version has tasks whose files still have to leave its copy.
        if (((handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline).setAside ?? []).length > 0) {
          await run.takeOutSetAside(pipeline.pipelineId);
        }
        filesAreOut = true;
        // The checks write the next change file from the files reviewed last. A copy: the caller's record stays as it is.
        const reviewChange = reviewedChangeBefore(
          pipeline, handoffRepo.listStageThreads(pipeline.pipelineId), reviewRoundOf(action.stageKey),
        );
        logger.debug("executeRunHostStage0", "Files the next patch starts from", {
          pipelineId: pipeline.pipelineId, stageKey: action.stageKey, previousRound: reviewChange?.round ?? null,
        });
        result = await runChecksBesideReviewers(pipeline, {
          pipeline: { ...pipeline, reviewChange },
          stageKey: action.stageKey,
          waveIndex: action.waveIndex,
          round: action.round,
        }, deps.runStage0Check);
      } catch (error) {
        // No agent can repair the first case; the checks are repeated until the machine manages it.
        result = {
          ok: false,
          error: (filesAreOut ? "stage0_check_exception: " : STAGE0_INFRASTRUCTURE_WAIT_PREFIX + " ") + normalizeError(error),
        };
      } finally {
        activeSyntheticHostThreadIds.delete(hostThreadId);
      }
    }
    const stage0InfrastructureWait = result.error?.startsWith(STAGE0_INFRASTRUCTURE_WAIT_PREFIX) === true;
    if (stage0InfrastructureWait) {
      handoffRepo.completeStageThread({
        threadId: hostThreadId,
        status: "completed",
        verdict: "fail",
        summary: result.summary ?? null,
        blockers: [],
        error: result.error ?? "stage0_infrastructure_wait",
      });
      const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
      const existingWait = latestPipeline.infrastructureWaits?.[action.stageKey];
      handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        infrastructureWaits: {
          ...(latestPipeline.infrastructureWaits ?? {}),
          [action.stageKey]: {
            stageKey: action.stageKey,
            stage: "stage0_verify",
            kind: "host_offline",
            startedAt: preservedInfrastructureWaitStartedAt ?? existingWait?.startedAt ?? nowFn(),
          },
        },
        error: null,
      });
      run.publishPipelineUpdated(pipeline.pipelineId);
      logger.info("stage0InfrastructureWait", "Stage-0 infrastructure lookup is waiting for a later reconcile sweep", {
        pipelineId: pipeline.pipelineId,
        stageKey: action.stageKey,
        error: result.error ?? null,
      });
      return;
    }
    handoffRepo.setReviewChange(pipeline.pipelineId, result.reviewChange ?? null);
    const blockers = annotateStage0Blockers(result.blockers ?? []);
    const passed = stage0Passed(result);
    // Known only here: whether the checks are enough says the evidence of the repairs, not the machine.
    const summary = passed ? withFaultsNotShown(pipeline.pipelineId, result.summary) : result.summary;
    handoffRepo.completeStageThread({
      threadId: hostThreadId,
      status: "completed",
      verdict: passed ? "pass" : result.ok ? "blocked" : "fail",
      summary: summary ?? null,
      blockers,
      error: result.error ?? null,
    });
    run.publishPipelineUpdated(pipeline.pipelineId);

    await run.planAndExecute(pipeline.pipelineId, {
      type: "stage0.completed",
      ok: result.ok,
      ...(summary === undefined ? {} : { summary }),
      blockers,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
  }

  async function executeRunContentAiDetect(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_content_ai_detect" }>,
  ): Promise<void> {
    const syntheticThreadId = "content-ai-detect:" + pipeline.pipelineId + ":" + action.stageKey;
    const contentDetectThreadInput = {
      pipelineId: pipeline.pipelineId,
      stage: "content_ai_detect" as const,
      stageKey: action.stageKey,
      threadId: syntheticThreadId,
      role: "host",
      modelRole: "deterministic-ai-slop",
      providerId: null,
      model: null,
      waveIndex: null,
      nodeId: null,
    };
    const existingContentThread = handoffRepo.findStageThreadByThreadId(syntheticThreadId);
    if (existingContentThread === null) {
      handoffRepo.insertStageThreadSync(contentDetectThreadInput);
      run.publishPipelineUpdated(pipeline.pipelineId);
    } else if (existingContentThread.status !== "running") {
      handoffRepo.restartStageThreadAttempt(contentDetectThreadInput);
      run.publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: AiSlopAnalysisResult;
    activeSyntheticHostThreadIds.add(syntheticThreadId);
    try {
      result = deps.runContentAiDetect === undefined
        ? analyzeAiSlopRisk(action.draftText)
        : await deps.runContentAiDetect(action.draftText);
    } catch (error) {
      result = {
        score: 100,
        threshold: 35,
        passed: false,
        flags: ["content_ai_detect_exception: " + normalizeError(error)],
      };
    } finally {
      activeSyntheticHostThreadIds.delete(syntheticThreadId);
    }
    const scoreSummary = "AI-slop score " + String(result.score) + "/100 (threshold " + String(result.threshold) + ")";
    const draftPreview = action.draftText.trim();
    handoffRepo.completeStageThread({
      threadId: syntheticThreadId,
      status: "completed",
      verdict: result.passed ? "pass" : "fail",
      summary: scoreSummary + (draftPreview === "" ? "" : "\nDraft preview:\n" + draftPreview.slice(0, 1600)),
      blockers: result.flags,
      error: null,
    });
    run.publishPipelineUpdated(pipeline.pipelineId);
    logger.info("contentAiDetect", "Deterministic content AI-slop detection completed", {
      pipelineId: pipeline.pipelineId,
      stageKey: action.stageKey,
      score: result.score,
      threshold: result.threshold,
      passed: result.passed,
      flagCount: result.flags.length,
    });

    await run.planAndExecute(pipeline.pipelineId, {
      type: "content_ai_detect.completed",
      stageKey: action.stageKey,
      score: result.score,
      threshold: result.threshold,
      passed: result.passed,
      flags: result.flags,
      draftText: action.draftText,
    });
  }

  function isSyntheticHostThreadId(threadId: string): boolean {
    return threadId.startsWith("host-stage0:") || threadId.startsWith("content-ai-detect:");
  }

  function latestContentDraftTextFromRecords(stageThreads: readonly HandoffStageThreadRecord[]): string {
    const draft = [...stageThreads].reverse().find((record) =>
      (record.stage === "content_draft" || record.stage === "content_revise") &&
      record.summary !== null &&
      record.summary.trim() !== ""
    );
    return draft?.summary ?? "";
  }

  async function rerunOrphanedSyntheticHostWork(
    pipeline: HandoffPipelineRecord,
    stageThreads: readonly HandoffStageThreadRecord[],
  ): Promise<boolean> {
    const orphaned = stageThreads.find((record) =>
      record.role === "host" &&
      record.status === "running" &&
      isSyntheticHostThreadId(record.threadId) &&
      !activeSyntheticHostThreadIds.has(record.threadId)
    );
    if (orphaned === undefined) {
      return false;
    }
    if (orphaned.stage === "stage0_verify") {
      logger.warn("reconcileRunningPipelines", "Rerunning orphaned Stage-0 host work interrupted before completion", {
        pipelineId: pipeline.pipelineId,
        stageKey: orphaned.stageKey,
      });
      await executeRunHostStage0(pipeline, {
        type: "run_host_stage0",
        stageKey: orphaned.stageKey,
        waveIndex: orphaned.waveIndex ?? pipeline.currentWaveIndex,
        round: pipeline.fixRound,
      });
      return true;
    }
    if (orphaned.stage === "content_ai_detect") {
      logger.warn("reconcileRunningPipelines", "Rerunning orphaned content AI-detection host work interrupted before completion", {
        pipelineId: pipeline.pipelineId,
        stageKey: orphaned.stageKey,
      });
      await executeRunContentAiDetect(pipeline, {
        type: "run_content_ai_detect",
        stageKey: orphaned.stageKey,
        draftText: latestContentDraftTextFromRecords(stageThreads),
      });
      return true;
    }
    return false;
  }

  return {
    executeRunHostStage0,
    executeRunContentAiDetect,
    isSyntheticHostThreadId,
    rerunOrphanedSyntheticHostWork,
  };
}
