/** Takes what an agent handed in, and notices when its chat ended or broke off. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { MISSING_STATUS_BLOCKER } from "@/src/contracts/stage-keys";
import { type StageResult, stageResultInputSchema, type StageResultOutput } from "@/src/contracts/stage-result-schemas";
import type { ThreadTokenUsageSummary } from "@/src/modules/core-bridge/server";
import {
  classifyInfrastructureInterruption,
  extractHandoffFrictionEntries,
  extractStructuredHandoffVerdict,
  type HandoffPlannerEvent,
  outcomeOfAnswer,
  ownerStopOfVerdict,
  pointsAskedOf,
  stageResultAccepted,
  stageResultProblems,
  stageResultShapeProblems,
  verdictOfStageResult,
  withAskedPoints,
} from "@/src/modules/execution-pool";
import type { ThreadEnd } from "./contract";
import { sectionOfRun } from "../../../models/project-notes";
import { normalizeStageResultInput, withSynthesizedMissingPointFindings } from "../../../models/stage-result";
import type { DriverParts } from "./parts";
import { hasLaterRetryThread, normalizeError } from "./shared";

/** How long a form that is still on its way is waited for, before the agent is asked for it once more. */
const MISSING_STATUS_GRACE_MS = 5_000;
const TEXT_FALLBACK_LINES =
  "HANDOFF_STATUS: pass|fail|blocked\nHANDOFF_SUMMARY: <one sentence>\nHANDOFF_BLOCKERS: []";
const MISSING_STATUS_NUDGE = "Your previous message ended without calling graph_orchestrator_submit_result. " +
  "Do not redo your work — call graph_orchestrator_submit_result now with your verdict and evidence. " +
  "Only if your provider does not expose that tool, end your reply with:\n" + TEXT_FALLBACK_LINES;

/** What the other parts and the service use of this one. */
export interface AgentResultsPart {
  submitStageResult: (threadId: string, form: unknown) => StageResultOutput;
  submitStageResultAsync: (threadId: string, form: unknown) => Promise<StageResultOutput>;
  handleThreadIdle: (input: ThreadEnd & { lastAssistantText: string | null; tokenUsage?: ThreadTokenUsageSummary }) => Promise<void>;
  handleThreadFailed: (input: ThreadEnd & { error: string | null }) => Promise<void>;
  handleThreadArchived: (input: ThreadEnd) => Promise<void>;
  handleParentThreadDeleted: (input: { threadId: string }) => Promise<{ cleanedPipelines: number }>;
}

export function createAgentResults(run: DriverParts): AgentResultsPart {
  const { handoffRepo, pendingLateResultThreadIds, deps, logger, nowFn } = run;
  const graceMs = deps.missingStatusGraceMs ?? MISSING_STATUS_GRACE_MS;
  /** Stages whose agent was asked once for the missing result. A restarted server may ask once more. */
  const nudgedMissingStatusKeys = new Set<string>();

  interface TakenForm {
    record: HandoffStageThreadRecord;
    pipeline: HandoffPipelineRecord;
    result: StageResult;
  }

  /** Looks a form over. One that is not taken is answered here, and takes the place of an earlier one. */
  function judgeForm(threadId: string, handedIn: unknown): TakenForm | { answer: StageResultOutput } {
    const record = handoffRepo.findStageThreadByThreadId(threadId);
    const pipeline = record === null ? null : handoffRepo.getPipelineById(record.pipelineId);
    if (record === null || pipeline === null) {
      logger.debug("validate", "[FIX] Returned explicit text fallback for unknown stage thread", { threadId });
      return { answer: {
        ok: false,
        message: "This chat is not known as a stage yet. Call again once; if this answer stays, end your message with:\n" + TEXT_FALLBACK_LINES,
      } };
    }
    if (!handoffRepo.takesStageResult(threadId)) return { answer: closedAnswer(record) };
    const { form, truncatedFields } = normalizeStageResultInput(handedIn);
    if (truncatedFields.length > 0) logger.info("validate", "[StageResult.validate] Texts cut to their limits at the end of a sentence", { threadId, truncatedFields });
    const parsed = stageResultInputSchema.safeParse(form);
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const problems = parsed.success
      ? stageResultProblems(
          record.stage, parsed.data, pipeline, handoffRepo.readStageResult(threadId).refusals,
          new Set(deps.autonomyLedgerRepo?.listAcceptedFindings(sectionOfRun(pipeline)).map(({ number }) => number)),
          { record, stageThreads },
        )
      : stageResultShapeProblems(parsed.error);
    if (!parsed.success || problems.length > 0) {
      handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: null, misshapen: !parsed.success });
      return { answer: {
        ok: false,
        stage: record.stage,
        message: "Not taken. Correct this and call again:\n" + problems.map((problem) => "- " + problem).join("\n"),
      } };
    }
    const asked = withAskedPoints(parsed.data, pointsAskedOf(pipeline, record, stageThreads));
    const result = withSynthesizedMissingPointFindings(record.stage, asked, pipeline);
    const synthesized = (result.findings?.length ?? 0) - (asked.findings?.length ?? 0);
    if (synthesized > 0) logger.info("validate", "[StageResult.validate] Findings made from points answered as missing", { threadId, synthesized });
    return { record, pipeline, result };
  }

  const closedAnswer = ({ stage }: HandoffStageThreadRecord): StageResultOutput =>
    ({ ok: false, stage, message: "This stage is already closed or was given to another agent. Nothing more to do: end here." });

  function keepForm(threadId: string, { record, pipeline, result }: TakenForm): StageResultOutput {
    handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result });
    if (record.stage === "review_fanout") deps.shadowDecisions?.findings(pipeline, threadId, result.findings ?? []);
    return { ok: true, stage: record.stage, message: stageResultAccepted(record.stage) };
  }

  function submitStageResult(threadId: string, form: unknown): StageResultOutput {
    const judged = judgeForm(threadId, form);
    return "answer" in judged ? judged.answer : keepForm(threadId, judged);
  }

  /** Chats whose form waits for the quick checks. A second form meanwhile would be overtaken by the first. */
  const selfChecking = new Set<string>();

  /** As `submitStageResult`, and a coder that says it has finished is first told what the quick checks find. */
  async function submitStageResultAsync(threadId: string, form: unknown): Promise<StageResultOutput> {
    if (selfChecking.has(threadId)) {
      return { ok: false, message: "Your earlier form is still being checked, so this one was not taken. Wait for its answer." };
    }
    const judged = judgeForm(threadId, form);
    if ("answer" in judged) return judged.answer;
    const { record, pipeline, result } = judged;
    const { runFastCoderSelfCheck } = deps;
    if (runFastCoderSelfCheck === undefined || (record.stage !== "wave_exec" && record.stage !== "fixer") || result.status !== "pass") {
      return keepForm(threadId, judged);
    }
    const context = { pipelineId: record.pipelineId, stageKey: record.stageKey, threadId };
    selfChecking.add(threadId);
    try {
      const startedAt = nowFn();
      // Quick checks that could not be run decide nothing: the checks of the run come anyway.
      const check = await runFastCoderSelfCheck({ pipeline, record }).catch((error: unknown) => {
        logger.warn("selfCheck", "[AgentResults.selfCheck] The quick checks could not run", { ...context, error: normalizeError(error) });
        return null;
      });
      const current = handoffRepo.findStageThreadByThreadId(threadId);
      if (current?.stageKey !== record.stageKey || !handoffRepo.takesStageResult(threadId)) return closedAnswer(record);
      if (check !== null && check.tree !== null && check.afterTree !== undefined && check.afterTree !== check.tree) {
        handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: null, misshapen: false });
        logger.warn("selfCheck", "[FIX] [AgentResults.selfCheck] The form is not taken: workspace files changed during fast self-check", {
          ...context, durationMs: nowFn() - startedAt, beforeTree: check.tree, afterTree: check.afterTree,
        });
        return {
          ok: false,
          stage: record.stage,
          message: "Workspace files changed while fast self-check ran. Re-verify your changes and call graph_orchestrator_submit_result again.",
        };
      }
      if (check !== null && !check.ok) {
        handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: null, misshapen: false });
        logger.warn("selfCheck", "[AgentResults.selfCheck] The form is not taken: a quick check fails", {
          ...context, durationMs: nowFn() - startedAt, blockerCount: check.blockers.length,
        });
        return {
          ok: false,
          stage: record.stage,
          message: "Fast self-check failed before closing this stage. Fix and call again:\n" + check.blockers.map((blocker) => "- " + blocker).join("\n"),
        };
      }
      if (check !== null) {
        logger.info("selfCheck", "[AgentResults.selfCheck] Quick checks passed", { ...context, durationMs: nowFn() - startedAt, summary: check.summary ?? null });
      }
      // The run may have moved while the checks ran, so the form is looked over once more.
      return submitStageResult(threadId, form);
    } finally {
      selfChecking.delete(threadId);
    }
  }

  /** The work this end belongs to. Null when the chat was given other work since its end was looked at. */
  function workOf({ threadId, stageKey }: ThreadEnd): HandoffStageThreadRecord | null {
    const record = handoffRepo.findStageThreadByThreadId(threadId);
    return stageKey === undefined || record?.stageKey === stageKey ? record : null;
  }

  /**
   * An agent that ended without its result is asked for it in its own chat, once: a stage closed as blocked would cost
   * a new agent. True when this end of the chat is not to be taken as the end of the stage.
   */
  async function keepsStageOpenForStatus(input: ThreadEnd, record: HandoffStageThreadRecord): Promise<boolean> {
    const isWanted = (): boolean => workOf(input)?.status === "running" &&
      handoffRepo.getPipelineById(record.pipelineId)?.status === "running" &&
      handoffRepo.readStageResult(input.threadId).result === null;
    if (run.coreBridgeService.continueThread === undefined || !isWanted()) return false;
    const key = input.threadId + ":" + record.stageKey;
    const context = { pipelineId: record.pipelineId, stageKey: record.stageKey, threadId: input.threadId };
    if (nudgedMissingStatusKeys.has(key)) {
      // A look at the chat from before the nudge may arrive only now, while the agent answers it.
      const chat = await run.coreBridgeService.inspectThreadCompletion?.({ threadId: input.threadId }).catch(() => undefined);
      if (chat?.state === "running") {
        logger.debug("statusNudge", "[HandoffDriver.statusNudge] An old end of a chat that is at work again is left alone", context);
        return true;
      }
      logger.warn("statusNudge", "[HandoffDriver.statusNudge] The chat ended again without a result", context);
      return false;
    }
    if (graceMs > 0) {
      logger.debug("statusNudge", "[HandoffDriver.statusNudge] Waiting for a late result", { ...context, graceMs });
      await new Promise((resolve) => setTimeout(resolve, graceMs));
      if (!isWanted()) {
        logger.info("statusNudge", "[HandoffDriver.statusNudge] No nudge: a result arrived or the stage moved on", context);
        // A stage that was closed or given away meanwhile is sorted out by the caller's next look.
        return workOf(input)?.status !== "running";
      }
    }
    nudgedMissingStatusKeys.add(key);
    let taken = false;
    try {
      taken = await run.coreBridgeService.continueThread({
        threadId: input.threadId, text: MISSING_STATUS_NUDGE, metadata: { stage: record.stage },
      });
    } catch (error) {
      logger.warn("statusNudge", "[HandoffDriver.statusNudge] The nudge failed", { ...context, error: normalizeError(error) });
    }
    if (taken) logger.info("statusNudge", "[FIX] [HandoffDriver.statusNudge] Asked the agent once for its result (with text fallback)", context);
    else logger.warn("statusNudge", "[FIX] [HandoffDriver.statusNudge] The chat did not take the nudge", context);
    return taken;
  }

  async function handleThreadIdle(input: ThreadEnd & { lastAssistantText: string | null; tokenUsage?: ThreadTokenUsageSummary }): Promise<void> {
    const existing = workOf(input);
    if (existing === null || (existing.status !== "running" && existing.status !== "failed")) {
      return;
    }
    pendingLateResultThreadIds.add(input.threadId);
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      try {
      const current = workOf(input);
      if (current === null) {
        return;
      }
      if (
        current.status !== "running" &&
        (
          current.status !== "failed" ||
          hasLaterRetryThread(handoffRepo.listStageThreads(current.pipelineId), current.stageKey)
        )
      ) {
        return;
      }
      let submitted = handoffRepo.readStageResult(input.threadId).result;
      const judged = () => outcomeOfAnswer(current.stage, input.lastAssistantText, submitted === null
        ? extractStructuredHandoffVerdict(input.lastAssistantText, current.stage)
        : verdictOfStageResult(current.stage, submitted));
      let verdict = judged();
      if (submitted === null && verdict.blockers.length === 1 && verdict.blockers[0] === MISSING_STATUS_BLOCKER) {
        if (await keepsStageOpenForStatus(input, current)) return;
        // The form may have been handed in during the wait.
        submitted = handoffRepo.readStageResult(input.threadId).result;
        if (submitted !== null) verdict = judged();
      }
      if (submitted === null && nudgedMissingStatusKeys.has(input.threadId + ":" + current.stageKey)) {
        logger.debug("statusNudge", "[FIX] Accepted text fallback verdict after status nudge", {
          pipelineId: existing.pipelineId, stageKey: current.stageKey, threadId: input.threadId, verdict: verdict.status,
        });
      }
      const stored = handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "completed",
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: verdict.summary,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        ownerStop: ownerStopOfVerdict(verdict),
        error: null,
      });
      // The run has moved on without this answer.
      if (stored?.status !== "completed") return;
      logger.info("stageTiming", "Stage completed", {
        pipelineId: existing.pipelineId,
        stage: current.stage,
        stageKey: current.stageKey,
        model: current.model,
        wallMs: Math.max(0, nowFn() - current.createdAt),
        ...(input.tokenUsage === undefined
          ? { verdict: verdict.status }
          : {
              tokensTotal: input.tokenUsage.totalTokens,
              cacheRead: input.tokenUsage.cacheReadTokens,
              outputTokens: input.tokenUsage.outputTokens,
              underReportedLikely: input.tokenUsage.underReportedLikely,
            }),
      });
      if (current.stage === "merge_judge" && verdict.stopReason !== null) {
        handoffRepo.updatePipelineState({
          pipelineId: existing.pipelineId,
          humanStopReason: verdict.stopReason,
          ownerNeed: verdict.ownerNeed,
        });
      }
      if (deps.autonomyLedgerRepo !== undefined) {
        const frictionEntries = submitted === null
          ? extractHandoffFrictionEntries(input.lastAssistantText)
          : submitted.friction ?? [];
        if (frictionEntries.length > 0) {
          const owningPipeline = handoffRepo.getPipelineById(existing.pipelineId);
          if (owningPipeline !== null) {
            try {
              deps.autonomyLedgerRepo.recordFrictionEntries({
                projectId: owningPipeline.projectId,
                runId: owningPipeline.runId,
                stageKey: current.stageKey,
                entries: frictionEntries,
              });
            } catch (error) {
              logger.warn("frictionLog", "Failed to persist HANDOFF_FRICTION entries", {
                pipelineId: existing.pipelineId,
                error: normalizeError(error),
              });
            }
          }
        }
      }
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      await run.planAndExecute(existing.pipelineId, {
        type: "thread.idle",
        threadId: input.threadId,
        lastAssistantText: input.lastAssistantText,
        ...(submitted === null ? {} : { verdict }),
      });
      } finally {
        pendingLateResultThreadIds.delete(input.threadId);
      }
    });
  }

  async function handleThreadFailed(input: ThreadEnd & { error: string | null }): Promise<void> {
    const existing = workOf(input);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      const current = workOf(input);
      if (current === null || current.status !== "running") {
        return;
      }
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Deferred failure handling because a late thread result is already queued", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "failed",
        error: input.error,
      });
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      const pipeline = handoffRepo.getPipelineById(existing.pipelineId);
      const infrastructureKind = classifyInfrastructureInterruption(input.error);
      if (pipeline === null) {
        return;
      }
      const event: HandoffPlannerEvent = infrastructureKind === null
        ? {
            type: "thread.failed",
            threadId: input.threadId,
            error: input.error,
          }
        : {
            type: "thread.infrastructure_interrupted",
            threadId: input.threadId,
            error: input.error,
            kind: infrastructureKind,
            hostConnected: pipeline.status !== "paused" && await run.resolveHostConnected(pipeline, infrastructureKind),
            now: nowFn(),
          };
      const work = await run.planOwedWork(pipeline.pipelineId, event);
      if (work === null) return;
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Suppressed retry spawn because a late thread result arrived before the retry started", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      try {
        await run.executeActions(work.pipeline, work.actions);
      } catch (error) {
        if (infrastructureKind === null) {
          throw error;
        }
        await run.preserveInfrastructureWaitAfterStartFailure(work.pipeline, current, infrastructureKind, error);
      }
    });
  }

  async function handleThreadArchived(input: ThreadEnd): Promise<void> {
    const existing = workOf(input);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      const current = workOf(input);
      if (current === null || current.status !== "running") {
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "archived",
        error: "thread archived while running",
      });
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      await run.planAndExecute(existing.pipelineId, {
        type: "thread.archived",
        threadId: input.threadId,
      });
    });
  }

  async function handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }> {
    const candidates = handoffRepo.listUnfinishedRuns({ parentThreadId: input.threadId });
    let cleanedPipelines = 0;
    for (const pipeline of candidates) {
      await run.enqueuePipelineOp(pipeline.pipelineId, async () => {
        const latest = handoffRepo.getPipelineById(pipeline.pipelineId);
        if (latest === null || latest.status === "completed" || latest.status === "failed") {
          return;
        }
        handoffRepo.updatePipelineState({
          pipelineId: latest.pipelineId,
          stage: "failed",
          status: "failed",
          error: "Parent thread was deleted; pipeline stopped.",
        });
        run.publishPipelineUpdated(latest.pipelineId);
        // An agent that still works would write into a folder that is being taken away. The copy goes with the next cleanup then.
        const stopped = await run.stopAgents(handoffRepo.listStageThreads(latest.pipelineId));
        if (deps.releaseRunWorkspace !== undefined && stopped) {
          try {
            await deps.releaseRunWorkspace(latest);
          } catch (error) {
            logger.warn("handleParentThreadDeleted", "Working copy was not removed after parent thread deletion", {
              pipelineId: latest.pipelineId,
              error: normalizeError(error),
            });
          }
        }
        cleanedPipelines += 1;
      });
    }
    return { cleanedPipelines };
  }

  return {
    submitStageResult,
    submitStageResultAsync,
    handleThreadIdle,
    handleThreadFailed,
    handleThreadArchived,
    handleParentThreadDeleted,
  };
}
