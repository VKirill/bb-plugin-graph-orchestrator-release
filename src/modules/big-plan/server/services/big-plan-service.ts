/** Carries a big plan out. What comes next is decided in models/conductor.ts; here it is done, one step after another for each plan. */
import {
  type BigPlan, type BigPlanAnswer, type BigPlanChangeCallInput, type BigPlanChangeInput, bigPlanScreenChangeInputSchema, type BigPlanStartCallInput, bigPlanStartInputSchema,
  type PlanPart, WHOLE_PRODUCT,
} from "@/src/contracts/big-plan-schemas";
import {
  type HandoffPauseOrResumeCallInput, type HandoffPauseOrResumeOutput, type HandoffPipelineRecord, type HandoffStartPipelineCallInput,
  type HandoffStartPipelineOutput, hasEnded,
} from "@/src/contracts/handoff-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import { redactForProject } from "@/src/shared/redaction";
import { heldByPaths, isSettled, nextSteps, type PartChange, type PlanStep, questionOf, type RunState, stuckWith } from "../../models/conductor";
import { PART_NOTES } from "../../models/part-notes";
import {
  goalOfPart, messageForOwner, messageOfEnd, messageToAgent, partsOfNewPlan, type PlanMessage, type RunOutcome, problemOfParts, runIdOf, withMoreParts, withWholeAhead,
} from "../../models/plan-parts";
import { belongsToPlan } from "../../models/runs-of-plan";
import type { BigPlanSqliteRepo } from "../repositories/big-plan-sqlite-repo";

export interface PlanPlace { workspaceRoot: string; hostId: string }
export interface OfPlan { branch: string; isWhole: boolean; baseBranch: string; startCommit: string }

export interface BigPlanServiceDeps {
  repo: BigPlanSqliteRepo;
  startRun(input: HandoffStartPipelineCallInput, ofPlan: OfPlan): Promise<HandoffStartPipelineOutput>;
  readRun(runId: string): HandoffPipelineRecord | null;
  changeRun(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput>;
  /** The folder of the chat, or a sentence that says why there is none. */
  findPlace(input: { projectId: string; threadId?: string | undefined; workspaceRoot?: string | undefined; hostId?: string | undefined }): Promise<PlanPlace | { problem: string }>;
  /** The work is finished and checked, and by the settings only the yes of the owner is missing. */
  needsYes(run: HandoffPipelineRecord): boolean;
  /** The work is finished and checked, only delivering it is left. Repairing it again would lead nowhere. */
  onlyDeliveryIsLeft(run: HandoffPipelineRecord): boolean;
  /** The cards a finished run could not bring along, in words. Null when it has all of them. */
  leftOutOf(run: HandoffPipelineRecord): string | null;
  /** Makes the branch of the plan from the main one, and says which that is. A second call with the same branch changes nothing. */
  openBranch(place: PlanPlace & { projectId: string }, branch: string, leavesUncommitted: boolean): Promise<{ problem: string } | { baseBranch: string; startCommit: string }>;
  /** Wakes the agent of the chat. False when BB did not take it. */
  tellChat(message: PlanMessage & { threadId: string }): Promise<boolean>;
  publish(planId: string): void;
  logger: StructuredLogger;
  nowFn: () => number;
}

export interface BigPlanService {
  start(input: BigPlanStartCallInput): Promise<BigPlanAnswer>;
  /** `from`: the project of the chat that asks. The screens of the owner name none, they show every plan. */
  change(input: BigPlanChangeCallInput, from?: { projectId: string }): Promise<BigPlanAnswer>;
  get(planId: string): BigPlan | null;
  list(of?: { projectId?: string | undefined; isOpen?: boolean | undefined }): BigPlan[];
  /** The chat a run of a plan stands under, also after the plan has ended: its result is released later. */
  chatOf(run: HandoffPipelineRecord): string | null;
  /** Whether the plan of a run is paused: nothing may be delivered then, whatever the run is in the middle of. */
  isPausedFor(run: HandoffPipelineRecord): boolean;
  /** Its plans go on without it, and what an agent would have been asked is asked on the screens. */
  onChatDeleted(threadId: string): Promise<void>;
  /** A run has changed. Most belong to no plan. */
  onRunChanged(runId: string): void;
  /** Once a minute: whatever was missed is made up for. */
  sweep(): Promise<void>;
}

/** The queue of all starts. No plan can be called like this. */
const STARTS = "";
/** Steps follow from each other, such as an end, the next start, a refusal. More at once would be a circle. */
const MOST_ROUNDS = 10;

/** Starts that may succeed by themselves a little later. */
const PASSES_BY_ITSELF: ReadonlySet<string> = new Set(["machine_unavailable", "working_copy_failed", "working_copy_not_connected", "start_failed"]);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const planDirective = (planId: string): string => `::graph-plan{id="${planId}"}`;

export function createBigPlanService(deps: BigPlanServiceDeps): BigPlanService {
  const { repo, logger, nowFn } = deps;
  const queues = new Map<string, Promise<unknown>>();

  function inTurn<T>(planId: string, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(planId) ?? Promise.resolve()).catch(() => undefined).then(work);
    queues.set(planId, next);
    void next.catch(() => undefined).finally(() => { if (queues.get(planId) === next) queues.delete(planId); });
    return next;
  }

  function save(plan: BigPlan): BigPlan {
    const saved = { ...plan, updatedAt: Math.max(nowFn(), plan.updatedAt + 1) };
    repo.save(saved);
    deps.publish(plan.planId);
    return saved;
  }

  function changePart(planId: string, partId: string, change: Partial<PlanPart>): void {
    const plan = repo.get(planId);
    if (plan === null) return;
    save({ ...plan, parts: plan.parts.map((part) => (part.partId === partId ? { ...part, ...change } : part)) });
  }

  /** Only a run of this very plan. Another one may have the same name, and nobody here may answer or close it. */
  function runOf(plan: Pick<BigPlan, "branch">, runId: string | null): HandoffPipelineRecord | null {
    const run = runId === null ? null : deps.readRun(runId);
    return run !== null && belongsToPlan(plan, run) ? run : null;
  }

  const stateOf = (run: HandoffPipelineRecord): RunState => ({
    status: run.status, humanStopReason: run.humanStopReason ?? null, ownerNeed: run.ownerNeed ?? null, needsYes: deps.needsYes(run), updatedAt: run.updatedAt,
    // Going on is one more round of repairs, so the rounds bound how often it is done without a person.
    canContinue: run.humanStopReason !== "no_progress" && run.fixRound < Math.max(2, run.maxFixRounds), leftOut: deps.leftOutOf(run),
  });

  const earlierRunsOf = ({ planId, parts }: Pick<BigPlan, "planId" | "parts">): string[] =>
    parts.flatMap(({ partId, attempts, runId }) => Array.from({ length: attempts }, (_, index) => runIdOf(planId, partId, index + 1)).filter((id) => id !== runId));

  const planOf = (run: HandoffPipelineRecord): BigPlan | undefined => repo.list({ projectId: run.projectId }).find((plan) => belongsToPlan(plan, run));

  const outcomesOf = (plan: BigPlan): Map<string, RunOutcome> => new Map(plan.parts.flatMap(({ partId, runId }): [string, RunOutcome][] => {
    const outcome = runOf(plan, runId)?.outcome ?? null;
    return outcome === null || runId === null ? [] : [[partId, { runId, says: outcome }]];
  }));

  /** False when it has to be told again later. Without a chat the screens show it, and nobody else could be told. */
  async function tell(plan: BigPlan, message: PlanMessage): Promise<boolean> {
    if (plan.parentThreadId === null) return true;
    return deps.tellChat({ threadId: plan.parentThreadId, ...message }).catch((error: unknown) => {
      logger.warn("tell", "The chat of a plan could not be told", { planId: plan.planId, error: errorText(error) });
      return false;
    });
  }

  async function startRun(plan: BigPlan, part: PlanPart, attempt: number): Promise<void> {
    const runId = runIdOf(plan.planId, part.partId, attempt);
    const isSameAttempt = part.status === "working" && part.attempts === attempt;
    // Written down first: when the hub stops in between, the same number is asked for again and nothing begins twice.
    changePart(plan.planId, part.partId, {
      status: "working", waitsFor: null, runId, attempts: attempt, askedAt: nowFn(), endedAt: null, ...(isSameAttempt ? {} : { startedAt: nowFn(), note: null }),
    });
    const isWhole = part.partId === WHOLE_PRODUCT;
    const answer = await deps.startRun({
      runId, projectId: plan.projectId, workspaceRoot: plan.workspaceRoot, hostId: plan.hostId, routeKind: part.routeKind, workType: part.workType,
      title: part.title, goal: goalOfPart(plan, part), doneWhen: part.doneWhen.map((text) => ({ text })), uncommittedChanges: "leave", ...(isWhole ? { ownerWords: plan.ownerWords } : {}),
    }, { branch: plan.branch, isWhole, baseBranch: plan.baseBranch, startCommit: plan.startCommit }).catch((error: unknown) => ({ ok: false, reasonCode: "start_failed", message: errorText(error) }));
    if (answer.ok || (answer.reasonCode === "pipeline_already_exists" && runOf(plan, runId) !== null)) return changePart(plan.planId, part.partId, { note: null });
    logger.warn("startRun", "The run of a part did not start", { planId: plan.planId, partId: part.partId, reasonCode: answer.reasonCode });
    const note = PART_NOTES.not_started + (answer.reasonCode === "pipeline_already_exists" ? "another run is called " + runId + " already" : answer.message ?? answer.reasonCode);
    changePart(plan.planId, part.partId, PASSES_BY_ITSELF.has(answer.reasonCode) ? { note } : stuckWith(note));
  }

  async function carryOut(planId: string, step: PlanStep): Promise<void> {
    const plan = repo.get(planId);
    if (plan === null) return;
    const partOf = (partId: string): PlanPart => plan.parts.find((part) => part.partId === partId)!;
    /** The chat may be gone for good. How long it has taken nothing decides when the owner hears of it on the screens. */
    const notTold = (partId: string): void => { if (partOf(partId).unheardSince === null) changePart(planId, partId, { unheardSince: nowFn() }); };
    /** Written down only once it was taken, so whatever got lost is told again. */
    const told = (partId: string): void => changePart(planId, partId, { toldAt: nowFn(), timesTold: partOf(partId).timesTold + 1, unheardSince: null });
    switch (step.type) {
      case "part":
        return changePart(planId, step.partId, step.change);
      case "start_run": {
        const part = partOf(step.partId);
        logger.info("startRun", "A part is launched", {
          planId, partId: part.partId, attempt: step.attempt, ownsPaths: part.ownsPaths ?? [],
          besides: plan.parts.filter(({ kind, status, partId }) => kind === "build" && status === "working" && partId !== part.partId).map(({ partId }) => partId),
        });
        return startRun(plan, part, step.attempt);
      }
      case "continue_run": {
        const answer = await deps.changeRun({ runId: step.runId, action: "continue" });
        if (!answer.ok) changePart(planId, step.partId, stuckWith(PART_NOTES.not_continued + (answer.message ?? answer.reasonCode)));
        return;
      }
      case "close_run":
      case "pause_run":
        await deps.changeRun({ runId: step.runId, action: step.type === "close_run" ? "close" : "pause" });
        return;
      case "tell_agent": {
        const part = partOf(step.partId);
        // Without a chat there is no agent either, so the screens ask the owner.
        if (plan.parentThreadId === null) return changePart(planId, step.partId, { waitsFor: "owner" });
        return await tell(plan, messageToAgent(plan, part, step.why, step.isAgain)) ? told(step.partId) : notTold(step.partId);
      }
      case "ask_owner": {
        const goesOn = plan.parts.some(({ status, waitsFor }) => status === "working" && waitsFor !== "owner");
        if (await tell(plan, messageForOwner(plan, step.partIds.map(partOf), goesOn))) step.partIds.forEach(told);
        return;
      }
      case "finish":
        save({ ...plan, status: "completed", endedAt: nowFn() });
        return;
      case "tell_end":
        if (await tell(plan, messageOfEnd(plan, outcomesOf(plan)))) save({ ...plan, endToldAt: nowFn() });
    }
  }

  async function goOn(planId: string): Promise<void> {
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const plan = repo.get(planId);
      if (plan === null) return;
      const earlier = earlierRunsOf(plan);
      const runs = new Map([...plan.parts.map(({ runId }) => runId), ...earlier].flatMap((runId): [string, RunState][] => {
        const run = runOf(plan, runId);
        return run === null ? [] : [[run.runId, stateOf(run)]];
      }));
      for (const step of nextSteps(plan, runs, nowFn(), earlier)) await carryOut(planId, step);
      const after = repo.get(planId);
      // Nothing came of it, for example because BB takes no message now. The next sweep tries again.
      if (after?.updatedAt === plan.updatedAt) {
        const held = after.status === "running" ? heldByPaths(after) : [];
        if (held.length > 0) logger.debug("goOn", "Parts wait for a part at work that names the same files", { planId, held });
        return;
      }
    }
    logger.warn("goOn", "A plan did not come to rest; the next sweep looks again", { planId });
  }

  const goOnLater = (planId: string): void => {
    void inTurn(planId, () => goOn(planId)).catch((error: unknown) => logger.warn("goOn", "A plan could not go on", { planId, error: errorText(error) }));
  };

  const refused = (reasonCode: string, message: string, plan: BigPlan | null = null): BigPlanAnswer => ({ ok: false, reasonCode, message, plan });

  /** One after another: between the look for an open plan in this folder and the first record another start could slip in. */
  const start = (input: BigPlanStartCallInput): Promise<BigPlanAnswer> => inTurn(STARTS, () => startInTurn(bigPlanStartInputSchema.parse(input)));

  async function startInTurn({ projectId, threadId, workspaceRoot, hostId, ...parsed }: ReturnType<typeof bigPlanStartInputSchema.parse>): Promise<BigPlanAnswer> {
    const known = repo.get(parsed.planId);
    if (known !== null) return refused("plan_exists", "There is a plan with this planId already. Look at it, or choose another planId.", known);
    const problem = problemOfParts(parsed.parts);
    if (problem !== null) return refused("parts_do_not_fit", problem + " Nothing was started.");
    const place = await deps.findPlace({ projectId, threadId, workspaceRoot, hostId });
    if ("problem" in place) return refused("place_unknown", place.problem);
    const other = repo.list({ projectId, isOpen: true }).find((plan) => plan.workspaceRoot === place.workspaceRoot && plan.hostId === place.hostId);
    if (other !== undefined) {
      return refused("another_plan_is_open", "The plan " + other.planId + " (" + other.title + ") is still open in this folder. Add parts to it, or close it first.", other);
    }
    const branch = "plan/" + parsed.planId;
    const opened = await deps.openBranch({ ...place, projectId }, branch, parsed.uncommittedChanges === "leave").catch((error: unknown) => ({ problem: errorText(error) }));
    if ("problem" in opened) return refused("branch_not_opened", opened.problem);
    const now = nowFn();
    const plan: BigPlan = {
      planId: parsed.planId, projectId, ...place, parentThreadId: threadId ?? null, title: parsed.title, ownerWords: redactForProject(parsed.ownerWords),
      status: "running", branch, baseBranch: opened.baseBranch, startCommit: opened.startCommit, parts: partsOfNewPlan(parsed.parts), createdAt: now, updatedAt: now, endedAt: null, endToldAt: null,
    };
    repo.add(plan);
    deps.publish(plan.planId);
    logger.info("start", "A big plan begins", { planId: plan.planId, parts: plan.parts.length });
    goOnLater(plan.planId);
    return { ok: true, reasonCode: "started", plan, previewDirective: planDirective(plan.planId) };
  }

  /**
   * Every attempt of a part: an earlier one may have been set going again by hand. True when one delivered its work while it
   * was being closed: that is in the code then, whatever was wanted of the part.
   */
  async function closeRunsOf(plan: BigPlan, part: PlanPart): Promise<boolean> {
    let hasDelivered = false;
    for (const runId of new Set([part.runId, ...earlierRunsOf({ planId: plan.planId, parts: [part] })])) {
      const run = runOf(plan, runId);
      if (run === null || hasEnded(run.status)) continue;
      await deps.changeRun({ runId: run.runId, action: "close" });
      hasDelivered ||= runOf(plan, runId)?.status === "completed";
    }
    return hasDelivered;
  }

  const finishedMeanwhile = (plan: BigPlan): BigPlanAnswer =>
    refused("part_is_done", "Its run has just finished, so its work is in the code. Add a new part for what should change.", repo.get(plan.planId));

  const ENDED = "The plan has ended. Start a new one for what is still wanted.";

  /** What the check of the whole has not seen may not go out with it, so it begins again. Null when it went out already. */
  async function beforeTheWhole(plan: BigPlan): Promise<BigPlan | null> {
    const whole = plan.parts.find(({ partId }) => partId === WHOLE_PRODUCT)!;
    await closeRunsOf(plan, whole);
    return runOf(plan, whole.runId)?.status === "completed" ? null : { ...plan, parts: withWholeAhead(plan) };
  }

  async function report(plan: BigPlan, part: PlanPart, note: string | undefined, { attempt, seenUpdatedAt }: Pick<BigPlanChangeInput, "attempt" | "seenUpdatedAt">): Promise<BigPlanAnswer> {
    const changed = (reasonCode: string, change: PartChange, message?: string): BigPlanAnswer => {
      changePart(plan.planId, part.partId, change);
      return { ok: true, reasonCode, ...(message === undefined ? {} : { message }), plan: repo.get(plan.planId) };
    };
    const done: PartChange = { status: "done", waitsFor: null, note: note ?? null, endedAt: nowFn() };
    if (isSettled(part)) return { ok: true, reasonCode: "already_settled", plan };
    // A screen says which plan it showed. An agent may have been at work on what was asked before, also in another chat.
    if (part.kind !== "build" && part.attempts > 0 && seenUpdatedAt === undefined && attempt !== part.attempts) {
      return refused("part_begins_again", "This part was begun again and may ask for something else now: " + part.task + " When that is done, report with attempt " + String(part.attempts) + ".", plan);
    }
    if (part.kind !== "build") return changed("reported", done);
    if (part.status !== "stuck") return refused("part_is_at_work", "A run works on this part, or its turn has not come. It reports by itself.", plan);
    const run = runOf(plan, part.runId);
    // Only a run that ended well puts code into the plan. Words cannot: the next parts would build on what is not there.
    if (run?.status === "completed") return changed("reported", done);
    if (run === null || hasEnded(run.status)) {
      return changed("begins_again", { status: "waiting", waitsFor: null, note: null }, "Nothing of this part is in the code yet, so it begins again. Use \"drop\" to leave it out.");
    }
    if (run.status !== "awaiting_human") return refused("part_is_at_work", "Its run is at work again.", plan);
    if (deps.needsYes(run)) {
      return refused("needs_yes", "Everything is checked. The owner gives the yes with the button on the card of the plan, and no report can stand for it. " +
        "What should be different is a new part: action \"add\".", plan);
    }
    if (plan.status === "paused") return refused("plan_is_paused", "The plan is paused, and an answer would set this run going. Resume the plan first, then report.", plan);
    const question = questionOf(stateOf(run));
    if (question !== null && question !== part.note) {
      // This refusal tells it, so no other message has to.
      changePart(plan.planId, part.partId, { ...stuckWith(question), toldAt: nowFn(), timesTold: 1 });
      return refused("question_changed", "Meanwhile its run asks: " + question + " Report again with an answer to all of it.", repo.get(plan.planId));
    }
    const answer = await deps.changeRun({ runId: run.runId, action: deps.onlyDeliveryIsLeft(run) ? "advance" : "continue", ...(note === undefined ? {} : { answer: note }) });
    if (!answer.ok) return refused(answer.reasonCode, answer.message ?? "Its run could not go on. Begin the part again, or divide it.", plan);
    return changed("answered", { status: "working", waitsFor: null, note: null });
  }

  /** The button of the owner. Words cannot press it: a "no" that was reported was once taken for the yes. */
  async function approve(plan: BigPlan, part: PlanPart): Promise<BigPlanAnswer> {
    const run = runOf(plan, part.runId);
    if (run === null || run.status !== "awaiting_human" || !deps.needsYes(run)) return refused("nothing_to_approve", "This part does not wait for a yes.", plan);
    if (plan.status === "paused") return refused("plan_is_paused", "The plan is paused. Resume it first.", plan);
    const answer = await deps.changeRun({ runId: run.runId, action: "advance" });
    if (!answer.ok) return refused(answer.reasonCode, answer.message ?? "Its run could not go on.", plan);
    changePart(plan.planId, part.partId, { status: "working", waitsFor: null, note: null });
    return { ok: true, reasonCode: "approved", plan: repo.get(plan.planId) };
  }

  async function changePlan(plan: BigPlan, action: "pause" | "resume" | "close"): Promise<BigPlanAnswer> {
    if (action === "close") {
      for (const part of plan.parts) await closeRunsOf(plan, part);
      return { ok: true, reasonCode: "closed", plan: save({ ...repo.get(plan.planId)!, status: "closed", endedAt: nowFn() }) };
    }
    const [from, to] = action === "pause" ? ["running", "paused"] as const : ["paused", "running"] as const;
    if (plan.status !== from) return refused("plan_not_" + from, "The plan is " + plan.status + ".", plan);
    if (action === "pause") {
      save({ ...plan, status: to });
      // It holds its runs itself, now and after a restart: a last run that went on beside a paused plan would deliver.
      await goOn(plan.planId);
      return { ok: true, reasonCode: to, plan: repo.get(plan.planId) };
    }
    // A hub that stops in between leaves a paused plan, and that can simply be resumed again.
    for (const { runId } of plan.parts) {
      if (runOf(plan, runId)?.status === from) await deps.changeRun({ runId: runId!, action });
    }
    return { ok: true, reasonCode: to, plan: save({ ...repo.get(plan.planId)!, status: to }) };
  }

  async function changeInTurn(input: BigPlanChangeInput, from: { projectId: string } | undefined): Promise<BigPlanAnswer> {
    const plan = repo.get(input.planId);
    if (plan === null) return refused("plan_not_found", "There is no plan " + input.planId + ".");
    // Any chat of the project may go on with it, the first one may be gone. A name guessed or copied elsewhere opens nothing.
    if (from !== undefined && from.projectId !== plan.projectId) return refused("plan_of_another_project", "The plan " + plan.planId + " belongs to another project. Only a chat of that project can work on it.");
    if (input.action === "look") return { ok: true, reasonCode: "found", plan };
    if (plan.status === "completed" || plan.status === "closed") return refused("plan_has_ended", ENDED, plan);
    if (input.seenUpdatedAt !== undefined && input.seenUpdatedAt !== plan.updatedAt && input.action !== "pause" && input.action !== "close") {
      return refused("plan_moved_on", "The plan has changed since these buttons were shown. Look at it again.", plan);
    }
    if (input.action === "pause" || input.action === "resume" || input.action === "close") return changePlan(plan, input.action);
    const note = input.note === undefined ? undefined : redactForProject(input.note);
    const part = input.partId === undefined ? undefined : plan.parts.find(({ partId }) => partId === input.partId);
    if (part === undefined && (input.action !== "add" || input.partId !== undefined)) return refused("part_not_found", "The plan has no part " + String(input.partId) + ".", plan);
    if (input.action === "add") {
      if (input.parts === undefined) return refused("parts_missing", "Name the new parts.", plan);
      if (part !== undefined && (part.partId === WHOLE_PRODUCT || isSettled(part))) return refused("part_is_done", "Only a part that is not finished can be replaced. Add the new ones without partId.", plan);
      // What its run has delivered stays, although cards were left out of it.
      const isDelivered = part !== undefined && runOf(plan, part.runId)?.status === "completed";
      const replaced = part === undefined ? undefined
        : { ...part, status: isDelivered ? "done" as const : "dropped" as const, waitsFor: null, note: "Divided into " + input.parts.map(({ partId }) => partId).join(", ") + ".", endedAt: nowFn() };
      const more = withMoreParts(plan, input.parts, replaced);
      if ("problem" in more) return refused("parts_do_not_fit", more.problem + " Nothing was changed.", plan);
      if (part !== undefined && await closeRunsOf(plan, part)) return finishedMeanwhile(plan);
      return await beforeTheWhole(plan) === null ? refused("plan_has_ended", ENDED, plan) : { ok: true, reasonCode: "added", plan: save({ ...plan, parts: more.parts }) };
    }
    if (input.action === "report") return report(plan, part!, note, input);
    if (input.action === "approve") return approve(plan, part!);
    if (part!.partId === WHOLE_PRODUCT && input.action === "drop") return refused("whole_stays", "The check of the whole product cannot be left out. Close the plan instead.", plan);
    if (part!.status === "done" && (part!.kind === "build" || input.action === "drop")) {
      return refused("part_is_done", "This part is done" + (part!.kind === "build" ? " and in the code" : "") + ". Add a new part for what should change.", plan);
    }
    // Whatever was settled may have been checked with the whole already.
    const before = isSettled(part!) ? await beforeTheWhole(plan) : plan;
    if (before === null) return refused("plan_has_ended", ENDED, plan);
    if (await closeRunsOf(plan, part!)) return finishedMeanwhile(plan);
    // What its run has delivered goes out with the plan, so it is not left out, only not finished any further.
    const isDelivered = part!.kind === "build" && runOf(plan, part!.runId)?.status === "completed";
    if (isDelivered && part!.partId === WHOLE_PRODUCT) {
      return refused("part_is_done", "The whole product went out already. Report this part to finish the plan, and start a new plan for what is still wanted.", plan);
    }
    const change: Partial<PlanPart> = input.action === "drop" ? { status: isDelivered ? "done" : "dropped", waitsFor: null, note: note ?? null, endedAt: nowFn() }
      : { status: "waiting", waitsFor: null, note: null, endedAt: null, ...(part!.kind === "build" ? {} : { attempts: part!.attempts + 1 }), ...(input.task === undefined ? {} : { task: input.task }) };
    return {
      ok: true, reasonCode: input.action === "drop" ? "dropped" : "again",
      plan: save({ ...before, parts: before.parts.map((other) => (other.partId === part!.partId ? { ...other, ...change } : other)) }),
    };
  }

  return {
    start,
    async change(input, from) {
      const parsed = bigPlanScreenChangeInputSchema.parse(input);
      const answer = await inTurn(parsed.planId, () => changeInTurn(parsed, from));
      if (answer.ok && parsed.action !== "look") goOnLater(parsed.planId);
      return answer.plan === null ? answer : { ...answer, ...(parsed.action === "look" ? { previewDirective: planDirective(parsed.planId) } : {}) };
    },
    get: (planId) => repo.get(planId),
    list: (of) => repo.list(of),
    chatOf: (run) => planOf(run)?.parentThreadId ?? null,
    isPausedFor: (run) => planOf(run)?.status === "paused",
    async onChatDeleted(threadId) {
      for (const { planId } of repo.listUnfinished().filter(({ parentThreadId }) => parentThreadId === threadId)) {
        await inTurn(planId, async () => { save({ ...repo.get(planId)!, parentThreadId: null }); });
        goOnLater(planId);
      }
    },
    onRunChanged(runId) {
      // Also an earlier attempt that somebody set going again.
      for (const plan of repo.list({ isOpen: true })) if (runId.startsWith(plan.planId + "-")) goOnLater(plan.planId);
    },
    async sweep() {
      for (const { planId } of repo.listUnfinished()) await inTurn(planId, () => goOn(planId)).catch((error: unknown) => logger.warn("sweep", "A plan could not go on", { planId, error: errorText(error) }));
    },
  };
}
