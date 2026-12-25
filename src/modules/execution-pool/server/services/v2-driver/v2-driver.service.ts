/**
 * The driver of a v2 run: it carries out what `planV2Next` says, one step at a time and from stored records only, so
 * that an event, a press of the owner and a restart all go the same way.
 */
import {
  type V2ControlSource, type V2RunActionOutput, type V2RunRecord, type V2StageRecord, v2ControlRunInputSchema,
} from "@/src/contracts/v2-schemas";
import {
  decideV2Control, decideV2Release, deliveryConsentText, isOverOnGitHub, parseV2StageResult, planV2Next, recordSpentOwnerGrant,
  V2_STAGE_RESULT_TOOL_NAME, type V2AgentStageKind, type V2PlannerAction, type V2RunPatch, v2StageResultParameters,
} from "@/src/modules/execution-pool";
import { redactForOutside } from "@/src/shared/redaction";
import { createAgentStages } from "./v2-driver-agents";
import { AGENT_STAGES, createDriverContext, errorText, isOpen, settingsOfRun, stageKeyInFlight, stored } from "./v2-driver-context";
import { createProgramStages } from "./v2-driver-programs";
import { createStartRun, ownerMessageAt, readLatestOwnerMessageAt } from "./v2-driver-start";
import { type V2Driver, type V2DriverDeps, v2RunTargetOf, type V2StageTool } from "./v2-driver.dto";

/** A run takes one step per wait; this many in a row without one would be a loop. */
const MOST_STEPS_AT_ONCE = 12;
const OPEN_RUNS = ["running", "paused", "awaiting_human"] as const;

export function createV2DriverService(deps: V2DriverDeps): V2Driver {
  const context = createDriverContext(deps);
  const { logger, runs, now, enqueue } = context;
  const agents = createAgentStages(context);
  const programs = createProgramStages(context, advance, agents.backfillModels);
  const { startRun, cancelPendingStarts } = createStartRun(context, advance);

  /** The models of the settings, with every role nobody chose filled, so that the maker of each writer is known. */
  async function modelsOf(run: V2RunRecord) {
    const { roleModels } = await settingsOfRun(deps, run);
    return deps.models.fillOpenRoles(roleModels, run.hostId);
  }

  /** False when the step has to wait. A stage and the change of the run it stands for are written together. */
  async function carryOut(runId: string, actions: readonly V2PlannerAction[]): Promise<boolean> {
    let held: V2RunPatch | undefined;
    let recordedLesson: string | null = null;
    const write = (): void => {
      const run = runs.getRun(runId);
      if (held !== undefined && run !== null) runs.updateRun(runId, context.storedPatch(run, held));
      held = undefined;
    };
    const take = (): V2RunPatch | undefined => {
      const patch = held;
      held = undefined;
      return patch;
    };
    for (const action of actions) {
      switch (action.type) {
        case "update_run":
          write();
          // Commit the storage result with completion, never the draft carried through Git delivery.
          held = action.patch.status === "completed"
            ? { ...action.patch, data: { ...action.patch.data, lesson: recordedLesson } }
            : action.patch;
          break;
        case "start_agent":
          if (!(await agents.start(runId, action.step, take()))) return false;
          break;
        case "run_checks":
          programs.startChecks(runId, action, take());
          break;
        case "deliver":
          programs.startDelivery(runId, action.stageKey, take());
          break;
        case "record_unavailable_review":
          runs.journalStage({
            runId, stageKey: action.stageKey, stage: "review", role: "program", status: "completed", verdict: "unavailable",
            summary: action.summary, data: { round: action.round }, completedAt: now(), wallMs: 0,
          });
          logger.info("stageTiming", "A stage ended", {
            runId, stage: "review", stageKey: action.stageKey, model: null, verdict: "unavailable", wallMs: 0,
            tokensTotal: null, cacheRead: null, outputTokens: null, underReportedLikely: null,
          });
          break;
        case "set_stage_verdict":
          context.updateStage(runId, action.stageKey, { verdict: action.verdict, summary: action.summary });
          break;
        case "record_lesson": {
          const run = runs.getRun(runId);
          if (run === null) return false;
          const tag = "[FIX:verify-v2-lesson-record-result-ignored]";
          logger.debug("recordLesson", tag + " Recording the delivery lesson", { runId });
          recordedLesson = await deps.lessons.record({ run, lesson: action.lesson });
          if (recordedLesson === null) {
            logger.warn("recordLesson", tag + " No lesson was stored; completing without one", { runId });
          } else {
            logger.debug("recordLesson", tag + " Using the stored lesson", { runId });
          }
          break;
        }
        case "notify_owner": {
          write();
          const run = runs.getRun(runId);
          if (run !== null) await context.notify(run, noticeOf(run, action));
          break;
        }
      }
    }
    write();
    return true;
  }

  function noticeOf(run: V2RunRecord, action: Extract<V2PlannerAction, { type: "notify_owner" }>) {
    const named = "Прогон " + run.runId + " — " + run.title;
    if (action.kind === "stopped") {
      return {
        level: "warn" as const,
        title: "Graph Orchestrator: прогон остановлен",
        shown: "Прогон остановлен и ждёт владельца: " + run.title,
        body: ["Остановлено — передайте владельцу и ждите ответа, не перезапускайте сами.", action.message, named].join("\n"),
      };
    }
    const local = action.kind === "completed_local";
    return {
      level: "info" as const,
      title: local ? "Graph Orchestrator: прогон завершён без доставки" : "Graph Orchestrator: прогон доставлен",
      shown: (local ? "Прогон завершён, изменения остались в локальной папке: " : "Прогон доставлен: ") + run.title,
      body: [
        named, action.message,
        ...(run.data.lesson === null ? [] : [
          "Урок прогона: " + run.data.lesson,
          "Если есть hindsight_retain, сохраните в него этот урок.",
        ]),
      ].join("\n"),
    };
  }

  /** The queue may not infer an empty history, a missing writer or an idle copy from an unreadable row. */
  async function historyOf(run: V2RunRecord): Promise<V2StageRecord[] | null> {
    const { runId } = run;
    const history = runs.readStageHistory(runId);
    if (history === null && (OPEN_RUNS as readonly string[]).includes(run.status)) {
      const message = "Не удалось прочитать все этапы запуска. Проверьте версию плагина и сохранённые данные.";
      logger.error("stageHistory", "Stopping a run with unreadable stage history", { runId });
      runs.updateRun(runId, { status: "failed", error: message, stoppedAt: now() });
      context.publish(runId);
      await context.notify(run, noticeOf(run, { type: "notify_owner", kind: "stopped", reason: null, message }));
    }
    return history;
  }

  /** Takes the steps a run is ready for. Called inside the queue of the run. */
  async function advance(runId: string): Promise<void> {
    const initial = runs.getRun(runId);
    if (initial?.status === "closed") {
      await releaseCopy(runId).catch((error: unknown) => {
        logger.warn("releaseCopy", "The copy of the run stays", { runId, error: errorText(error) });
      });
      context.publish(runId);
      return;
    }
    for (let steps = 0; steps < MOST_STEPS_AT_ONCE; steps += 1) {
      const run = runs.getRun(runId);
      if (run === null || run.status !== "running") break;
      const stages = await historyOf(run);
      if (stages === null) return;
      const last = stages.at(-1);
      // Stored and never asked for, for example paused right after a restart: nothing else would start it.
      if (last?.status === "pending_spawn") {
        if (!(await agents.launch(runId, last.stageKey, true))) break;
        continue;
      }
      // The completed review itself is the durable barrier. A restart or continue must restore before planning too.
      if (last?.stage === "review" && last.status !== "running") {
        try {
          await context.restoreReviewed(runId, run.stopReason === "workspace_failed" ? last.data.tree : undefined);
        } catch (error) {
          const message = "Не удалось восстановить проверенные файлы. Проверьте рабочую копию и нажмите «Продолжить».";
          logger.warn("restoreReviewed", "The checked files could not be restored; blocking all following steps", {
            runId, stageKey: last.stageKey, error: errorText(error),
          });
          await carryOut(runId, [
            { type: "update_run", patch: { status: "awaiting_human", stoppedAt: now(), stopReason: "workspace_failed",
              error: message, data: { ownerNeed: message, ownerAnswer: null } } },
            { type: "notify_owner", kind: "stopped", reason: "workspace_failed", message },
          ]);
          break;
        }
      }
      if (last?.status !== "running") await agents.backfillModels(runId);
      const freshStages = runs.listStages(runId);
      const models = last?.status === "running" ? {} : await modelsOf(run);
      const plan = planV2Next({ run, stages: freshStages, models, now: now() });
      for (const { level, event, data } of plan.traces) logger[level](event, "Planner", data);
      if (plan.actions.length === 0) break;
      const agentStart = plan.actions.find((action) => action.type === "start_agent");
      if (agentStart !== undefined) {
        const readiness = await agents.readiness(runId, agentStart.step);
        if (readiness === "wait") break;
        if (readiness === "replan") {
          logger.debug("advance", "Readiness changed a model; discard the proposed step", { runId, stageKey: agentStart.step.stageKey });
          continue;
        }
      }
      if (!(await carryOut(runId, plan.actions))) break;
    }
    context.publish(runId);
  }

  function answer(run: V2RunRecord | null, ok: boolean, reasonCode: string, message?: string): V2RunActionOutput {
    return { ok, reasonCode, ...(message === undefined ? {} : { message }), run };
  }

  async function releaseCopy(runId: string): Promise<void> {
    const run = runs.getRun(runId);
    if (run?.runWorkspace?.mode !== "own" || run.runWorkspace.removedAt !== null) return;
    const open = runs.listStages(runId).some(isOpen);
    if (open) {
      logger.debug("releaseCopy", "[FIX:verify-v2-close-active-workspace] Skipping workspace release while a stage is still open", { runId });
      return;
    }
    const { released, reason } = await deps.workspace.release(v2RunTargetOf(run));
    if (!released) logger.warn("releaseCopy", "The copy of the run stays", { runId, reason });
  }

  async function closeRun(runId: string): Promise<void> {
    await agents.stopAll(runId);
    for (const stage of runs.listStages(runId).filter(isOpen)) {
      if (AGENT_STAGES.has(stage.stage) || context.isInFlight(stageKeyInFlight(runId, stage.stageKey))) {
        logger.warn("closeRun", "[FIX:verify-v2-close-active-workspace] Keeping open stage and workspace until active work stops", {
          runId, stageKey: stage.stageKey, stage: stage.stage, threadId: stage.threadId,
        });
        continue;
      }
      context.endStage(runId, stage.stageKey, { status: "cancelled", summary: "The run was closed." });
    }
    await releaseCopy(runId).catch((error: unknown) => {
      logger.warn("releaseCopy", "The copy of the run stays", { runId, error: errorText(error) });
    });
  }

  function controlRun(raw: unknown, source: V2ControlSource): Promise<V2RunActionOutput> {
    const input = v2ControlRunInputSchema.parse(raw);
    return enqueue(input.runId, async () => {
      const run = runs.getRun(input.runId);
      if (run === null) return answer(null, false, "run_not_found", "No run of this version has this id.");
      const stages = await historyOf(run);
      if (stages === null) return answer(runs.getRun(run.runId), false, "unreadable_history", "Не удалось прочитать этапы запуска.");
      const delivering = stages.some((stage) => stage.stage === "delivery" && isOpen(stage) &&
        context.isInFlight(stageKeyInFlight(run.runId, stage.stageKey)));
      if (input.action === "close" && delivering) {
        return answer(run, false, "delivery_in_progress", "Delivery is under way. Close the run when it has ended.");
      }
      const ownerScope = run.parentThreadId !== null
        ? { threadId: run.parentThreadId }
        : { projectId: run.projectId };
      const continueOwnerMsgAt = input.action === "continue"
        ? await readLatestOwnerMessageAt(context, run.parentThreadId,
          run.stopReason === "delivery_approval" && (source === "agent" || source === "cli")
            ? deliveryConsentText(run.runId) : undefined)
        : null;
      const decision = decideV2Control({
        run, action: input.action, source, seenUpdatedAt: input.seenUpdatedAt, answer: input.answer, now: now(),
        ownerMessageAt: continueOwnerMsgAt,
        spentOwnerMessageAt: input.action === "continue" ? runs.latestSpentOwnerMessageAt(ownerScope) : null,
      });
      for (const { level, event, data } of decision.traces) logger[level](event, "Owner gate", data);
      if (!decision.ok) return answer(run, false, decision.reasonCode, decision.message);
      const { ownerGrants, ...patch } = decision.patch;
      runs.updateRun(run.runId, { ...context.storedPatch(run, patch), ...(ownerGrants === undefined ? {} : { ownerGrants }) });
      if (input.action === "pause") await agents.stopAll(run.runId);
      if (input.action === "close") await closeRun(run.runId);
      if (input.action === "resume" || input.action === "continue") await advance(run.runId);
      else context.publish(run.runId);
      return answer(runs.getRun(run.runId), true, "ok");
    });
  }

  function releaseRun(runId: string, source: V2ControlSource): Promise<V2RunActionOutput> {
    return enqueue(runId, async () => {
      const run = runs.getRun(runId);
      const delivery = run?.delivery ?? null;
      const pullRequest = delivery?.pullRequest ?? null;
      if (run === null || run.status !== "completed" || delivery === null || pullRequest === null) {
        return answer(run, false, "nothing_to_release", "Этому прогону нечего выпускать.");
      }
      if (pullRequest.releasedAt !== null && pullRequest.releasedAt !== undefined) {
        return answer(run, false, "already_released", "Уже выпущено.");
      }
      const ownerScope = run.parentThreadId !== null
        ? { threadId: run.parentThreadId }
        : { projectId: run.projectId };
      const ownerMsgAt = await ownerMessageAt(context, source, run.parentThreadId);
      // Check and bind the single-use owner message BEFORE calling GitHub so concurrent releases cannot share one reply.
      const spentOwnerMessageAt = runs.latestSpentOwnerMessageAt(ownerScope);
      const gate = decideV2Release({ run, source, ownerMessageAt: ownerMsgAt, spentOwnerMessageAt });
      for (const { level, event, data } of gate.traces) logger[level](event, "Owner gate", data);
      if (!gate.ok) return answer(run, false, gate.reasonCode, gate.message);
      if (source !== "ui_owner_click" && source !== "cli_owner_confirmed" && ownerMsgAt !== null) {
        const claimed = runs.updateRun(runId, {
          data: {
            ...run.data,
            ...recordSpentOwnerGrant(run.data, run.parentThreadId, ownerMsgAt),
          },
        });
        if (claimed === null) return answer(null, false, "run_not_found", "No run of this version has this id.");
        logger.debug("release", "Bound owner message grant to release before calling GitHub", {
          runId, ownerMessageAt: ownerMsgAt, threadId: run.parentThreadId,
        });
      }
      const outcome = await deps.release.release(run, pullRequest);
      if (!outcome.ok) {
        logger.warn("release", "The work was not released", { runId, reasonCode: outcome.reasonCode });
        if (isOverOnGitHub(outcome.reasonCode)) runs.updateRun(runId, { delivery: { ...delivery, pullRequest: null } });
        context.publish(runId);
        return answer(runs.getRun(runId), false, outcome.reasonCode, stored(outcome.details, 400));
      }
      runs.updateRun(runId, { delivery: { ...delivery, pullRequest: { ...pullRequest, releasedAt: now() } } });
      if (outcome.behind !== null) {
        await context.notify(run, {
          level: "warn",
          title: "Graph Orchestrator: выпущено, но папка проекта отстала",
          shown: "Выпущено, но папку проекта обновить не удалось",
          body: "Работа прогона " + run.title + " выпущена. Папку проекта обновить не удалось: " + stored(outcome.behind, 400),
        });
      }
      context.publish(runId);
      return answer(runs.getRun(runId), true, "ok");
    });
  }

  /** The chat may be quicker than the note of its opening, which is written in the queue of its run. */
  async function stageOfChat(threadId: string): Promise<V2StageRecord | null> {
    const found = runs.findStageByThreadId(threadId);
    if (found !== null) return found;
    await context.queued();
    return runs.findStageByThreadId(threadId);
  }

  /** A chat ended: its stage is read, and the run takes its next step. */
  async function onThread(threadId: string, read: (stage: V2StageRecord) => Promise<boolean>): Promise<void> {
    const found = await stageOfChat(threadId);
    if (found === null) return;
    await enqueue(found.runId, async () => {
      const stage = runs.getStage(found.runId, found.stageKey);
      if (stage === null || stage.status !== "running" || stage.threadId !== threadId) return;
      if (await read(stage)) await advance(stage.runId);
    });
  }

  const failStage = (reason: string) => async (stage: V2StageRecord): Promise<boolean> => {
    await agents.fail(stage.runId, stage.stageKey, reason);
    return true;
  };

  async function reconcileStage(run: V2RunRecord, stage: V2StageRecord): Promise<void> {
    if (stage.status === "pending_spawn") {
      if (run.status === "running") await agents.launch(run.runId, stage.stageKey, true);
    } else if (AGENT_STAGES.has(stage.stage)) {
      await agents.check(run.runId, stage.stageKey);
    } else if (run.status === "running" || stage.stage === "delivery") {
      programs.run(run.runId, stage);
    }
  }

  async function reconcileRunningRuns(): Promise<void> {
    const endOp = deps.bridge.beginOperation("v2-driver:reconcile");
    try {
      const open = OPEN_RUNS.flatMap((status) => runs.listRunsByStatus(status));
      const closing = runs.listRunsByStatus("closed").filter(({ runId }) => runs.readStageHistory(runId)?.some(isOpen));
      logger.debug("reconcile", "Looking at the open runs", { runs: open.length, closing: closing.length });
      await Promise.all([
        ...open.map(({ runId }) => enqueue(runId, async () => {
          const run = runs.getRun(runId);
          if (run === null) return;
          const history = await historyOf(run);
          if (history === null) return;
          if (run.status === "paused") await agents.stopAll(runId);
          for (const stage of history.filter(isOpen)) {
            if (run.status !== "paused" || !AGENT_STAGES.has(stage.stage)) await reconcileStage(run, stage);
          }
          await advance(runId);
        }).catch((error: unknown) => {
          logger.error("reconcile", "A run could not be looked at", { runId, error: errorText(error) });
        })),
        ...closing.map(({ runId }) => enqueue(runId, async () => {
          if (runs.getRun(runId)?.status !== "closed") return;
          await closeRun(runId);
          context.publish(runId);
        }).catch((error: unknown) => {
          logger.error("reconcile", "A closed run with active work could not be finished", { runId, error: errorText(error) });
        })),
      ]);
      await deps.workspace.releaseFinished({ automatic: true }).catch((error: unknown) => {
        logger.warn("reconcile", "Copies of ended runs could not be removed", { error: errorText(error) });
      });
    } finally {
      endOp();
    }
  }

  function stageToolsFor({ threadId, metadata }: { threadId: string; metadata: Readonly<Record<string, unknown>> }): V2StageTool[] | null {
    // BB may ask before the chat is noted on its stage, so the note of the chat itself counts too.
    const stage = (threadId === "" ? null : runs.findStageByThreadId(threadId)?.stage ?? null) ?? metadata["v2Stage"];
    if (typeof stage !== "string" || !AGENT_STAGES.has(stage as V2StageRecord["stage"])) return null;
    return [{ name: V2_STAGE_RESULT_TOOL_NAME, parameters: v2StageResultParameters(stage as V2AgentStageKind) }];
  }

  async function submitStageResult(threadId: string, raw: unknown): Promise<{ ok: boolean; message: string }> {
    const found = await stageOfChat(threadId);
    if (found === null) return { ok: false, message: "This chat is no stage of a run; nothing was stored." };
    const { runId, stageKey } = found;
    return enqueue(runId, async () => {
      const run = runs.getRun(runId);
      const stage = runs.getStage(runId, stageKey);
      if (run === null || stage === null || stage.status !== "running" || !AGENT_STAGES.has(stage.stage)) {
        return { ok: false, message: "This step is over; nothing was stored." };
      }
      const tag = "[FIX:verify-v2-unredacted-agent-context]";
      logger.debug("submitStageResult", tag + " Checking a stage form", { runId, stageKey });
      const form = parseV2StageResult(raw, { kind: stage.stage as V2AgentStageKind, sliceIds: run.slices.map(({ id }) => id) });
      if (!form.ok) {
        context.updateStage(runId, stageKey, { formRefusals: stage.formRefusals + 1, result: null, verdict: null });
        logger.debug("submitStageResult", tag + " A form was sent back", { runId, stageKey, problems: form.problems.length });
        const problems = form.problems.map((problem) => redactForOutside(problem));
        return { ok: false, message: "The form was not stored. Correct and call it again:\n- " + problems.join("\n- ") };
      }
      context.updateStage(runId, stageKey, { result: form.result });
      logger.debug("submitStageResult", tag + " Stored the masked form", { runId, stageKey });
      return { ok: true, message: "Stored. End your turn now." };
    });
  }

  return {
    startRun,
    controlRun,
    releaseRun,
    getRun(runId) {
      const run = runs.getRun(runId);
      return run === null ? { kind: "legacy_v1", runId } : { kind: "v2", run, stages: runs.readStageHistory(runId) ?? [] };
    },
    listRuns: (filter) => runs.listRuns(filter),
    handleThreadIdle: (threadId, lastAssistantText) =>
      onThread(threadId, (stage) => agents.check(stage.runId, stage.stageKey, { lastAssistantText })),
    handleThreadFailed: (threadId, error) =>
      onThread(threadId, failStage(error ?? "The chat of the agent failed.")),
    handleThreadArchived: (threadId) => onThread(threadId, failStage("The chat of the agent was archived.")),
    async handleThreadDeleted(threadId) {
      // Without the chat of the owner nobody can answer a stop or read the end of a run.
      const preparing = cancelPendingStarts(threadId);
      const open = OPEN_RUNS.flatMap(status => runs.listRunsByStatus(status, threadId));
      logger.debug("parentDeleted", "Closing work of the deleted chat", { threadId, preparing, runs: open.length });
      await Promise.all(open.map(({ runId }) => enqueue(runId, async () => {
        const run = runs.getRun(runId);
        if (!run || !(OPEN_RUNS as readonly string[]).includes(run.status) || await historyOf(run) === null) return;
        runs.updateRun(runId, { status: "closed", completedAt: now(), error: "Чат владельца удалён." });
        await closeRun(runId);
        context.publish(runId);
      })));
      // Do not wait on a preparation queue that may itself be waiting for this deletion event.
      if (preparing && !runs.findStageByThreadId(threadId)) return;
      await onThread(threadId, failStage("The chat of the agent was deleted."));
    },
    reconcileRunningRuns,
    stageToolsFor,
    submitStageResult,
    settled: () => context.settled(),
  };
}
