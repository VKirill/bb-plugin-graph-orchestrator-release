/**
 * What a v2 run does next: plan, code part by part with the checks after each, one review with at most two repair
 * rounds, delivery. Everything is read from the run and its stage records, so the same records give the same answer
 * after a restart. One step at a time: an answer never starts a second agent while one works in the working copy.
 */
import {
  MOST_REVIEW_ROUNDS,
  type V2AgentRole, type V2Blocker, type V2Budgets, type V2RunData, type V2RunRecord, type V2RunStage, type V2Slice,
  type V2StageRecord, type V2StopReason,
} from "@/src/contracts/v2-schemas";
import { independentReader, makerOfModel, type RoleModel } from "@/src/shared/model-maker";
import { isMachineFaultBlocker } from "../stage0-checks";
import { cutAtSentence } from "../text-cut";
import { defectsOfRun, lessonOfRun, V2_WRITER_STAGES, type V2AgentStageKind } from "./v2-result-form";
import { validateV2Slices } from "./v2-slices";
import { v2Trace, type V2Trace } from "./v2-trace";

export const V2_DEFAULT_BUDGETS: V2Budgets = { buildFixAttempts: 2, reviewFixAttempts: 1, strongFixAttempts: 1 };
/** The first plan and one correction of it. */
const MOST_PLAN_ATTEMPTS = 2;

export type V2RoleModels = Partial<Record<V2AgentRole, RoleModel | null>>;

/** `correct`: the last answer could not be used. `owner_answer`: the step goes on after the owner was asked. */
export type V2StartPurpose = "work" | "correct" | "owner_answer";

export interface V2AgentStart {
  stageKey: string;
  kind: V2AgentStageKind;
  role: V2AgentRole;
  sliceId: string | null;
  /** 0 while the parts are built, afterwards the review round. Stored in the data of the stage. */
  round: number;
  /** `continue` writes into the chat `threadId`, `spawn` opens a new one. */
  way: "spawn" | "continue";
  threadId: string | null;
  /** Null: BB chooses (or continuing an existing chat without a complete provider/model pair). */
  model: RoleModel | null;
  /** Actual providerId/model already running in `threadId` when `way === "continue"`, even if one side is null. */
  chatModel?: { providerId: string | null; model: string | null } | null;
  purpose: V2StartPurpose;
  /** What a repair has to repair, and what a re-review has to verify. */
  blockers: V2Blocker[];
  /** What the checks of the program printed, for a build repair. */
  checkFailures: string[];
  /** What was wrong with the last answer, with `correct`. */
  problems: string[];
  ownerAnswer: string | null;
  /** The files a review is about to read. Stored in the data of the stage. */
  tree: string | null;
}

export type V2RunPatch = Partial<Pick<V2RunRecord,
  "status" | "stage" | "slices" | "currentSliceIndex" | "planAttempts" | "buildFixCount" | "reviewRound" | "reviewFixCount" |
  "strongFixCount" | "stoppedAt" | "stopReason" | "error" | "completedAt">> & {
    /** Field by field: what is left out stays. */
    data?: Partial<V2RunData>;
  };

export type V2PlannerAction =
  | { type: "update_run"; patch: V2RunPatch }
  | { type: "start_agent"; step: V2AgentStart }
  /** `previousTree`: what the last review read; with it the change file holds only what changed since. */
  | { type: "run_checks"; stageKey: string; sliceId: string | null; round: number; previousTree: string | null }
  | { type: "deliver"; stageKey: string }
  /** A review that cannot count: stored as a completed stage of the program with the verdict `unavailable`. */
  | { type: "record_unavailable_review"; stageKey: string; round: number; summary: string }
  /** A verdict that cannot count is replaced, so it is never read as a pass. */
  | { type: "set_stage_verdict"; stageKey: string; verdict: "unavailable"; summary: string }
  | { type: "record_lesson"; lesson: string }
  | { type: "notify_owner"; kind: "stopped" | "delivered" | "completed_local"; reason: V2StopReason | null; message: string };

export interface V2Plan {
  /** To be carried out in this order. Empty: there is nothing to do now. */
  actions: V2PlannerAction[];
  traces: V2Trace[];
}

export interface V2PlanInput {
  run: V2RunRecord;
  /** Every stage of the run, oldest first. */
  stages: readonly V2StageRecord[];
  models: V2RoleModels;
  now: number;
}

/** How many repair rounds the settings leave: never more than two, and at most one of the stronger fixer. */
export function v2ReviewRounds({ reviewFixAttempts, strongFixAttempts }: V2Budgets): { warm: number; strong: number } {
  const warm = Math.min(reviewFixAttempts, strongFixAttempts > 0 ? 1 : MOST_REVIEW_ROUNDS);
  return { warm, strong: Math.min(strongFixAttempts, 1, MOST_REVIEW_ROUNDS - warm) };
}

const roundOf = (stage: V2StageRecord): number => stage.data.round ?? 0;

/** A silent or interrupted attempt gives no verdict. A revoked verdict must not expose an older base. */
function lastDecision(stages: readonly V2StageRecord[]): V2StageRecord | undefined {
  return stages.filter(s => s.stage === "review" && s.status === "completed" &&
    (s.verdict === "pass" || s.verdict === "fail" || s.verdict === "unavailable")).at(-1);
}

function reviewScope(stages: readonly V2StageRecord[], fromTree: string | null | undefined) {
  const prior = fromTree ? lastDecision(stages) : undefined;
  const base = prior?.verdict === "fail" && prior.data.tree === fromTree ? prior : null;
  const wrote = (s: V2StageRecord): boolean => V2_WRITER_STAGES.has(s.stage) && (s.threadId !== null || s.model !== null);
  const recent = base ? stages.slice(stages.indexOf(base) + 1).filter(wrote) : [];
  return { base, writers: recent.length ? recent : stages.filter(wrote) };
}

/** Independence is proven only when the company of the reader and of every writer is known and they differ. */
export function v2ReaderIsIndependent(
  reader: { providerId: string | null; model: string | null },
  writers: ReadonlyArray<{ providerId: string | null; model: string | null }>,
): boolean {
  const maker = makerOfModel(reader.providerId, reader.model);
  if (maker === null) return false;
  return writers.every((writer) => {
    const other = makerOfModel(writer.providerId, writer.model);
    return other !== null && other !== maker;
  });
}

/** Follow only the verdicts the patch relies on, stopping at a whole-run review. Each reader
 * must still be independent of the writers at its own turn, not of later repairers. */
export function dependentV2Review(stages: readonly V2StageRecord[], change: V2RunRecord["reviewChange"]): V2StageRecord | null {
  let review = lastDecision(stages);
  let dependent: V2StageRecord | null = null;
  while (review && review.verdict !== "unavailable") {
    const index = stages.indexOf(review);
    // Older rows lack the patch scope. Only the current patch can describe the most recent review.
    const from = review.data.incrementalFromTree !== undefined ? review.data.incrementalFromTree
      : stages.slice(index + 1).some(s => s.stage === "stage0") ? undefined : change?.incrementalFromTree;
    const { base, writers } = reviewScope(stages.slice(0, index), from);
    if ((from && !base) || !v2ReaderIsIndependent(review, writers)) dependent = review;
    review = base ?? undefined;
  }
  return dependent;
}

export function v2DeliveryApproved(stages: readonly V2StageRecord[], change: V2RunRecord["reviewChange"]): boolean {
  return lastDecision(stages)?.verdict === "pass" && dependentV2Review(stages, change) === null;
}

/** The blockers of a warm round, part by part in build order. What names no single part goes to the last one. */
function blockersBySlice(slices: readonly V2Slice[], blockers: readonly V2Blocker[]): Array<{ sliceId: string; blockers: V2Blocker[] }> {
  const last = slices.at(-1)!.id;
  return slices.flatMap(({ id }) => {
    const own = blockers.filter(({ sliceId }) => (slices.some((slice) => slice.id === sliceId) ? sliceId : last) === id);
    return own.length === 0 ? [] : [{ sliceId: id, blockers: own }];
  });
}

/** The defects of the failed review that opened this round. */
function reviewBlockers(stages: readonly V2StageRecord[], round: number): V2Blocker[] {
  const review = stages.filter((stage) => stage.stage === "review" && stage.verdict === "fail" && roundOf(stage) === round - 1).at(-1);
  const result = review?.result ?? null;
  if (result !== null && result.blockers.length > 0) return result.blockers;
  return [{ problem: cutAtSentence(result?.summary ?? review?.summary ?? "The review did not pass.", 1000) }];
}

const checkFailuresOf = (stages: readonly V2StageRecord[]): string[] =>
  stages.filter((stage) => stage.stage === "stage0").at(-1)?.data.blockers ?? [];

const STOP_WORDS: Readonly<Record<V2StopReason, string>> = {
  plan_invalid: "Планировщик дважды не дал годный план.",
  stage0_failed: "Автопроверка не проходит, попытки починки закончились.",
  review_limit: "Проверяющий всё ещё находит дефекты, круги исправлений закончились.",
  review_unavailable: "Независимая проверка невозможна: нужна модель проверяющего от другой компании, чем у авторов кода.",
  owner_needed: "Агенту нужно решение или доступ владельца.",
  agent_failed: "Агент не смог выполнить свой шаг.",
  workspace_failed: "Не удалось запустить проверки в копии проекта.",
  delivery_failed: "Доставка не прошла.",
  delivery_approval: "Автоматическая доставка отключена.",
};

export const deliveryConsentText = (runId: string): string => "Доставить " + runId;

/** What a person reads about a stop, also for one the driver makes itself. */
export function v2StopWords(reason: V2StopReason, detail?: string | null): string {
  return STOP_WORDS[reason] + (detail ? " " + cutAtSentence(detail, 800) : "");
}

export function planV2Next({ run, stages: unordered, models, now }: V2PlanInput): V2Plan {
  const stages = [...unordered].sort((a, b) => a.createdAt - b.createdAt);
  const actions: V2PlannerAction[] = [];
  const traces: V2Trace[] = [];
  const plan: V2Plan = { actions, traces };
  const trace = (level: V2Trace["level"], event: string, data: Record<string, unknown> = {}): void => {
    traces.push(v2Trace(level, event, { runId: run.runId, ...data }));
  };
  if (run.status !== "running") {
    trace("debug", "idle", { status: run.status });
    return plan;
  }
  const last = stages.at(-1);
  if (last !== undefined && (last.status === "running" || last.status === "pending_spawn")) {
    trace("debug", "waits", { stageKey: last.stageKey, stageStatus: last.status });
    return plan;
  }
  const budgets = run.data.budgets ?? V2_DEFAULT_BUDGETS;
  // The owner answered a stop and no step has been taken since: that one step may exceed its limit.
  // Permission to retry file restoration is not permission to exceed the repair budget.
  const granted = run.stopReason !== null && !(last?.stage === "review" && run.stopReason === "workspace_failed");

  const stop = (reason: V2StopReason, detail?: string | null, patch: V2RunPatch = {}, ownerNeed: string | null = null): V2Plan => {
    const message = v2StopWords(reason, detail);
    actions.push(
      { type: "update_run", patch: { ...patch, status: "awaiting_human", stoppedAt: now, stopReason: reason, error: message,
        data: { ...patch.data, ownerNeed: ownerNeed ?? message, ownerAnswer: null } } },
      { type: "notify_owner", kind: "stopped", reason, message },
    );
    trace("info", "stopped", { reason, stageKey: last?.stageKey });
    return plan;
  };

  /** Every step closes the grant of the owner. Their answer stays until an agent has been given it. */
  const step = (stage: V2RunStage, action: V2PlannerAction, patch: V2RunPatch = {}): void => {
    actions.push(
      { type: "update_run", patch: { ...patch, stage, stoppedAt: null, stopReason: null, error: null,
        data: { ...patch.data, ownerNeed: null, ...(action.type === "start_agent" ? { ownerAnswer: null } : {}) } } },
      action,
    );
  };

  const keyOf = (kind: string, unit: string): string => {
    const prefix = kind + ":" + unit + "-";
    return prefix + String(stages.filter(({ stageKey }) => stageKey.startsWith(prefix)).length + 1);
  };

  /** A chat that can take more work: finished, and of the model the settings name for the role. */
  const warmChat = (written: V2StageRecord | undefined): V2StageRecord | null => {
    if (written === undefined || written.threadId === null || written.status !== "completed") return null;
    const chosen = models[written.role as V2AgentRole] ?? null;
    if (chosen !== null && (chosen.providerId !== written.providerId || chosen.model !== written.model)) {
      trace("info", "warmChatSkipped", { stageKey: written.stageKey, reason: "the settings name another model" });
      return null;
    }
    return written;
  };

  interface StepOptions {
    sliceId?: string | null;
    round?: number;
    chat?: V2StageRecord | null;
    role?: V2AgentRole;
    purpose?: V2StartPurpose;
    blockers?: V2Blocker[];
    checkFailures?: string[];
    problems?: string[];
    model?: RoleModel | null;
  }

  const ROLE_OF_KIND: Readonly<Record<V2AgentStageKind, V2AgentRole>> = {
    plan: "planner", code: "coder", build_fix: "coder", review: "critic", review_fix: "coder", strong_fix: "fixer-strong",
  };

  const startAgent = (kind: V2AgentStageKind, stage: V2RunStage, options: StepOptions = {}, patch: V2RunPatch = {}): V2Plan => {
    const sliceId = options.sliceId ?? null;
    const round = options.round ?? 0;
    const chat = options.chat ?? null;
    const role = options.role ?? ROLE_OF_KIND[kind];
    const unit = kind === "plan" ? "p" : kind === "review" || kind === "strong_fix" ? "r" + String(round)
      : round === 0 ? "s-" + String(sliceId) : "r" + String(round) + (sliceId === null ? "" : "-" + sliceId);
    const start: V2AgentStart = {
      stageKey: keyOf(kind, unit), kind, role, sliceId, round,
      way: chat === null ? "spawn" : "continue", threadId: chat?.threadId ?? null,
      model: chat !== null
        ? (chat.providerId !== null && chat.model !== null ? { providerId: chat.providerId, model: chat.model } : null)
        : options.model !== undefined ? options.model : models[role] ?? null,
      chatModel: chat === null ? null : { providerId: chat.providerId, model: chat.model },
      purpose: options.purpose ?? (run.data.ownerAnswer === null ? "work" : "owner_answer"),
      // A warm retry may become a fresh chat. Its fallback must be as complete as the original review.
      blockers: kind === "review" && round > 0 ? reviewBlockers(stages, round) : options.blockers ?? [],
      checkFailures: options.checkFailures ?? [], problems: options.problems ?? [],
      ownerAnswer: run.data.ownerAnswer,
      tree: kind === "review" ? run.reviewChange?.tree ?? null : null,
    };
    step(stage, { type: "start_agent", step: start }, patch);
    trace("info", "transition", { to: kind, stageKey: start.stageKey, way: start.way, sliceId, round, role, granted });
    return plan;
  };

  const decision = lastDecision(stages);
  const runChecks = (sliceId: string | null, round: number, full = false): V2Plan => {
    const stageKey = keyOf("stage0", round === 0 ? "s-" + String(sliceId) : "r" + String(round));
    const previousTree = !full && decision?.verdict === "fail" && roundOf(decision) === round - 1
      ? decision.data.tree ?? null : null;
    step(round === 0 ? "stage0_verify" : "review_change", { type: "run_checks", stageKey, sliceId, round, previousTree });
    trace("info", "transition", { to: "stage0", stageKey, sliceId, round, incremental: previousTree !== null });
    return plan;
  };

  /** A review by a company that did not write the code, or a stop. */
  const startReview = (round: number, patch: V2RunPatch = {}): V2Plan => {
    const from = run.reviewChange?.incrementalFromTree;
    const { base, writers } = reviewScope(stages, from);
    if (from && !base) {
      trace("warn", "reviewScope", { round, reason: "missing or revoked base" });
      return runChecks(null, round, true);
    }
    const authors = writers.flatMap(({ providerId, model }) => makerOfModel(providerId, model) ?? []);
    const writersKnown = authors.length === writers.length;
    const chosen = [models.critic, models["fixer-strong"], models.coder, models.planner].flatMap((model) => model ?? []);
    const reader = chosen.length === 0 ? null : independentReader(chosen[0]!, chosen.slice(1), authors);
    const possible = writersKnown && (chosen.length === 0 || (reader !== null && makerOfModel(reader.providerId, reader.model) !== null));
    trace(possible ? "debug" : "warn", "modelIndependence", {
      round, authors, writersKnown, reader: reader === null ? null : reader.providerId + "/" + reader.model, possible,
      chosenByBb: chosen.length === 0, incrementalFromTree: run.reviewChange?.incrementalFromTree ?? null,
    });
    if (!possible) {
      const summary = "No model of another company than the writers of the code can be named (" +
        (writersKnown ? "writers: " + authors.join(", ") : "the model of a writer is unknown") + ").";
      actions.push({ type: "record_unavailable_review", stageKey: keyOf("review", "r" + String(round)), round, summary });
      return stop("review_unavailable", null, { ...patch, stage: "review_change" });
    }
    return startAgent("review", "review_change", { round, model: reader }, patch);
  };

  const sliceOf = (sliceId: string | null): V2Slice | undefined => run.slices.find(({ id }) => id === sliceId);

  const broken = (problem: string): V2Plan => {
    actions.push(
      { type: "update_run", patch: { status: "failed", stoppedAt: now, error: "Прогон повреждён и не может продолжаться." } },
      { type: "notify_owner", kind: "stopped", reason: null, message: "Прогон повреждён и не может продолжаться." },
    );
    trace("warn", "brokenRecords", { problem, stageKey: last?.stageKey });
    return plan;
  };

  const startWarmRound = (round: number, blockers: V2Blocker[], patch: V2RunPatch = {}): V2Plan => {
    const done = new Set(stages.filter((s) => s.stage === "review_fix" && roundOf(s) === round && s.status === "completed" &&
      s.verdict === "pass").map(({ sliceId }) => sliceId));
    const next = blockersBySlice(run.slices, blockers).find(({ sliceId }) => !done.has(sliceId));
    if (next === undefined) return runChecks(null, round);
    const author = stages.filter((s) => V2_WRITER_STAGES.has(s.stage) && s.sliceId === next.sliceId && s.role === "coder").at(-1);
    return startAgent("review_fix", "review_change",
      { sliceId: next.sliceId, round, chat: warmChat(author), blockers: next.blockers }, patch);
  };

  const deliver = (patch: V2RunPatch = {}): V2Plan => {
    const approved = run.stopReason === "delivery_approval";
    const stageKey = keyOf("delivery", "d");
    trace("debug", "deliveryConsent", { stageKey, automatic: run.data.allowGreenAutoAdvance !== false, approved });
    if (run.data.allowGreenAutoAdvance === false && !approved) {
      const retry = last?.stage === "delivery" && last.verdict === "fail" ? "Предыдущая доставка не удалась. " : "";
      return stop("delivery_approval",
        retry + "Чтобы доставить изменения, нажмите «Доставить» или напишите в чате: «" + deliveryConsentText(run.runId) + "».",
        { stage: "deliver_run", data: { blockers: [] } });
    }
    step("deliver_run", { type: "deliver", stageKey }, approved
      ? { ...patch, data: { ...patch.data, approvedDeliveryKey: stageKey } } : patch);
    trace("info", "transition", { to: "delivery", round: run.reviewRound });
    return plan;
  };

  /** The same step once more: after a failure, an interruption or an answer of the owner. */
  const again = (record: V2StageRecord, chat: V2StageRecord | null): V2Plan => {
    const round = roundOf(record);
    if (record.stage === "stage0") return runChecks(record.sliceId, round);
    if (record.stage === "delivery") return deliver();
    if (record.stage === "review" && (chat === null || record.role !== "critic")) return startReview(round);
    const kind: V2AgentStageKind = record.stage;
    const stage: V2RunStage = kind === "plan" ? "plan_slices" : round > 0 || kind === "review" ? "review_change" : "code_slices";
    const blockers = kind === "review_fix"
      ? blockersBySlice(run.slices, reviewBlockers(stages, round)).find(({ sliceId }) => sliceId === record.sliceId)?.blockers ?? []
      : kind === "strong_fix" && round > 0 ? reviewBlockers(stages, round) : [];
    return startAgent(kind, stage, {
      sliceId: record.sliceId, round, chat, blockers, purpose: granted ? "owner_answer" : "work",
      role: record.role === "program" ? ROLE_OF_KIND[kind] : record.role,
      checkFailures: kind === "build_fix" ? checkFailuresOf(stages) : [],
    });
  };

  if (last === undefined) return startAgent("plan", "plan_slices");

  const counted = (kind: "review_fix" | "strong_fix"): number =>
    new Set(stages.filter((s) => s.stage === kind && s.status !== "cancelled").map(roundOf)).size;
  const repairing = last.stage === "review_fix" || last.stage === "strong_fix";
  const retryDelivery = last.stage === "delivery" && last.verdict !== "pass" && last.verdict !== "unavailable";
  const rechecking = last.stage === "stage0" && roundOf(last) > 0;
  if (repairing || last.stage === "review" || rechecking || retryDelivery) {
    const dependent = dependentV2Review(stages, run.reviewChange);
    if (dependent !== null) {
      trace("warn", "modelIndependence", {
        fix: "[FIX:verify-review-independence-for-fail]", stageKey: dependent.stageKey, before: last.stageKey, independent: false,
      });
      // A later incremental verdict cannot replace the coverage that just disappeared.
      for (const stage of stages.slice(stages.indexOf(dependent))) {
        if (stage.stage !== "review" || (stage.verdict !== "pass" && stage.verdict !== "fail")) continue;
        actions.push({ type: "set_stage_verdict", stageKey: stage.stageKey, verdict: "unavailable",
          summary: "An independent review of the entire change is no longer proven." });
      }
      // A refused first send journalled a round but never dispatched a repair.
      const unsent = repairing && last.status === "cancelled" && last.threadId === null &&
        !stages.some(s => s.stage === last.stage && roundOf(s) === roundOf(last) && s.status !== "cancelled");
      return stop("review_unavailable", null, unsent ? {
        reviewRound: roundOf(last) - 1, reviewFixCount: counted("review_fix"), strongFixCount: counted("strong_fix"),
      } : {});
    }
    // A silent review normally continues in its chat. Never reuse that chat's partial patch after revocation.
    if (last.stage === "review" && decision?.verdict === "unavailable" && run.reviewChange?.incrementalFromTree) {
      return granted ? runChecks(null, roundOf(last), true) : stop("review_unavailable");
    }
    if (retryDelivery && decision?.verdict !== "pass") {
      return granted ? startReview(run.reviewRound) : stop("review_unavailable");
    }
    // A previous slice may already have changed the files. Never resume the invalidated list of defects.
    if (repairing && decision?.verdict === "unavailable") {
      if (!granted) return stop("review_unavailable");
      return run.reviewRound < roundOf(last) ? startReview(run.reviewRound) : runChecks(null, roundOf(last));
    }
  }

  if (last.status === "cancelled") {
    trace("info", "restart", { stageKey: last.stageKey, reason: "cancelled" });
    return again(last, null);
  }
  if (last.status === "failed") {
    let failures = 0;
    for (let index = stages.length - 1; index >= 0; index -= 1) {
      const stage = stages[index]!;
      if (stage.status !== "failed" || stage.stage !== last.stage || stage.sliceId !== last.sliceId || roundOf(stage) !== roundOf(last)) break;
      failures += 1;
    }
    trace("debug", "retryBudget", { stageKey: last.stageKey, failures, granted });
    if (failures < 2 || granted) return again(last, null);
    const reason = last.stage === "stage0" ? "workspace_failed" : last.stage === "delivery" ? "delivery_failed" : "agent_failed";
    return stop(reason, last.summary);
  }

  if (last.verdict === "needs_owner") {
    if (granted) return again(last, last.threadId === null ? null : last);
    const need = last.result?.ownerNeed ?? last.summary ?? "";
    return stop("owner_needed", need, {}, need === "" ? null : need);
  }

  const round = roundOf(last);
  switch (last.stage) {
    case "plan": {
      const checked = validateV2Slices(last.result?.slices ?? []);
      // A question to the owner is no attempt at a plan.
      const planAttempts = stages.filter((s) => s.stage === "plan" && s.status === "completed" && s.verdict !== "needs_owner").length;
      traces.push(...checked.traces);
      if (last.verdict === "pass" && checked.ok) {
        const first = checked.slices[0]!;
        return startAgent("code", "code_slices", { sliceId: first.id },
          { slices: checked.slices, currentSliceIndex: 0, buildFixCount: 0, planAttempts });
      }
      const problems = checked.ok ? ["The form did not say pass with a plan of one to three parts."] : checked.problems;
      trace("debug", "planBudget", { planAttempts, most: MOST_PLAN_ATTEMPTS, granted });
      if (planAttempts < MOST_PLAN_ATTEMPTS || granted) {
        return startAgent("plan", "plan_slices", { chat: warmChat(last), purpose: "correct", problems }, { planAttempts });
      }
      return stop("plan_invalid", problems.slice(0, 3).join("; "), { planAttempts });
    }
    case "code":
    case "build_fix":
    case "review_fix":
    case "strong_fix": {
      if (last.verdict === "fail") {
        if (granted) return again(last, warmChat(last));
        return stop("agent_failed", last.result?.summary ?? last.summary);
      }
      if (last.verdict === null) {
        const silent = stages.filter(
          (s) => s.stage === last.stage && s.sliceId === last.sliceId && roundOf(s) === round &&
            s.status === "completed" && s.verdict === null,
        ).length;
        trace("warn", "writerWithoutResult", {
          stageKey: last.stageKey, stage: last.stage, sliceId: last.sliceId, round, silent, granted,
        });
        if (silent < 2) {
          const blockers = last.stage === "review_fix"
            ? blockersBySlice(run.slices, reviewBlockers(stages, round)).find(({ sliceId }) => sliceId === last.sliceId)?.blockers ?? []
            : last.stage === "strong_fix" ? reviewBlockers(stages, round) : [];
          return startAgent(last.stage, round === 0 ? "code_slices" : "review_change", {
            sliceId: last.sliceId,
            round,
            chat: warmChat(last),
            role: last.role === "program" ? ROLE_OF_KIND[last.stage] : last.role,
            purpose: "correct",
            problems: ["You ended without a result. Hand in the result form."],
            checkFailures: last.stage === "build_fix" ? checkFailuresOf(stages) : [],
            blockers,
          });
        }
        if (granted) return again(last, warmChat(last));
        return stop("agent_failed", "Исполнитель дважды завершил шаг без результата.");
      }
      if (last.stage === "review_fix") return startWarmRound(round, reviewBlockers(stages, round));
      return runChecks(round === 0 ? last.sliceId : null, round);
    }
    case "stage0": {
      if (last.verdict === "pass") {
        if (round > 0) return startReview(round);
        const index = run.slices.findIndex(({ id }) => id === last.sliceId);
        if (index < 0) return broken("the checks belong to no part of the plan");
        const next = run.slices[index + 1];
        if (next !== undefined) {
          return startAgent("code", "code_slices", { sliceId: next.id }, { currentSliceIndex: index + 1, buildFixCount: 0 });
        }
        return startReview(0);
      }
      const failures = last.data.blockers ?? [];
      const onlyMachine = failures.length > 0 && failures.every(isMachineFaultBlocker);
      const used = stages.filter((s) => s.stage === "build_fix" && s.status === "completed" && s.verdict === "pass" &&
        roundOf(s) === round && (round > 0 || s.sliceId === last.sliceId)).length;
      const patch: V2RunPatch = {
        buildFixCount: used,
        data: { blockers: failures.slice(0, 30).map((problem) => ({ problem: cutAtSentence(problem, 1000) || "A check failed." })) },
      };
      trace("debug", "buildFixBudget", {
        used, buildFixAttempts: budgets.buildFixAttempts, sliceId: last.sliceId, round, onlyMachine, granted,
        reviewRound: run.reviewRound,
      });
      // No repair of the code helps with a fault of the machine; after an answer of the owner the checks run again.
      if (onlyMachine) return granted ? runChecks(last.sliceId, round) : stop("stage0_failed", failures[0], patch);
      if (used >= budgets.buildFixAttempts && !granted) return stop("stage0_failed", failures[0], patch);
      const author = stages.filter((s) => V2_WRITER_STAGES.has(s.stage) && (round > 0 || s.sliceId === last.sliceId)).at(-1);
      if (author === undefined || author.role === "program") return broken("checks without an author");
      return startAgent("build_fix", round === 0 ? "code_slices" : "review_change", {
        sliceId: round === 0 ? last.sliceId : null, round, chat: warmChat(author), role: author.role, checkFailures: failures,
      }, { ...patch, buildFixCount: used + 1 });
    }
    case "review": {
      if (last.verdict === "unavailable") {
        if (granted) return startReview(round);
        return stop("review_unavailable");
      }
      if (last.verdict === null) {
        const silent = stages.filter((s) => s.stage === "review" && roundOf(s) === round && s.status === "completed" && s.verdict === null).length;
        trace("warn", "reviewWithoutVerdict", { stageKey: last.stageKey, silent, granted });
        if (silent < 2) {
          if (last.threadId === null) return startReview(round);
          return startAgent("review", "review_change", {
            round, chat: last, purpose: "correct", problems: ["You ended without a verdict. Hand in the result form."],
          });
        }
        return granted ? startReview(round) : stop("review_unavailable", "Проверяющий дважды не дал вердикт.");
      }
      if (last.verdict === "pass") {
        const repairedDefects = defectsOfRun(stages);
        const lesson = lessonOfRun(stages, repairedDefects);
        trace(repairedDefects.length && !lesson ? "warn" : "debug", "lessonSelection", {
          fix: "[FIX:verify-v2-build-repair-lesson-missing]", round, defects: repairedDefects.length, hasLesson: lesson !== null,
        });
        return deliver({ data: { blockers: [], repairedDefects, lesson } });
      }
      if (run.slices.length === 0) return broken("a review without a plan");
      const next = round + 1;
      const rounds = v2ReviewRounds(budgets);
      const most = rounds.warm + rounds.strong;
      const blockers = reviewBlockers(stages, next);
      trace("debug", "reviewBudget", {
        reviewRound: round, most, warm: rounds.warm, strong: rounds.strong, buildFixCount: run.buildFixCount, granted,
      });
      if (next > most && !granted) return stop("review_limit", blockers[0]?.problem, { data: { blockers } });
      const isWarm = next <= rounds.warm || (next > most && budgets.strongFixAttempts === 0);
      const patch: V2RunPatch = {
        reviewRound: next, buildFixCount: 0, data: { blockers },
        reviewFixCount: counted("review_fix") + (isWarm ? 1 : 0), strongFixCount: counted("strong_fix") + (isWarm ? 0 : 1),
      };
      if (isWarm) return startWarmRound(next, blockers, patch);
      return startAgent("strong_fix", "review_change", { round: next, blockers }, patch);
    }
    case "delivery": {
      if (last.verdict !== "pass" && last.verdict !== "unavailable") {
        if (granted || run.data.allowGreenAutoAdvance === false) return deliver();
        return stop("delivery_failed", run.delivery?.error ?? last.summary);
      }
      const delivery = run.delivery;
      const deliveredBeforeCrash = run.runWorkspace?.deliveredAt !== null && run.runWorkspace?.deliveredAt !== undefined;
      const savedInGit = last.verdict === "pass" && (
        deliveredBeforeCrash ||
        (delivery !== null && delivery.ok && !delivery.skipped &&
          (delivery.commitSha !== null || delivery.pushed || delivery.mergedToBase || delivery.prUrl !== null))
      );
      const delivered = savedInGit && (
        deliveredBeforeCrash ||
        (delivery !== null && (delivery.pushed || delivery.mergedToBase || delivery.prUrl !== null))
      );
      const lesson = savedInGit ? run.data.lesson : null;
      // Before the run is closed: after a stop of the server it is written again, and a run has one lesson only.
      if (lesson !== null) actions.push({ type: "record_lesson", lesson });
      actions.push(
        {
          type: "update_run",
          patch: {
            status: "completed",
            completedAt: now,
            stoppedAt: null,
            stopReason: null,
            error: null,
            ...(lesson === null && run.data.lesson !== null ? { data: { lesson: null } } : {}),
          },
        },
        {
          type: "notify_owner",
          kind: delivered ? "delivered" : "completed_local",
          reason: null,
          message: run.delivery?.summary ?? (delivered ? "Прогон доставлен." : "Прогон завершён, изменения остались в локальной папке."),
        },
      );
      trace("info", "completed", { savedInGit, delivered, hasLessonCandidate: lesson !== null });
      return plan;
    }
  }
}
