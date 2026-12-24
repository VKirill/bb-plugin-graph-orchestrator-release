/**
 * What a big plan does next. Pure: the service reads plan and runs, asks here and carries out what comes back, after every
 * end of a run, after every report and once a minute. So a restart loses nothing, and asking twice changes nothing.
 *
 * Who has to be told is read from the plan as well: a part that waits for somebody and was not told yet is told, however it
 * came to that. A message that BB did not take, or a hub that stopped before sending it, is made up for by the next look.
 */
import type { BigPlan, PlanPart } from "@/src/contracts/big-plan-schemas";
import { type HandoffHumanStopReason, type HandoffPipelineStatus, hasEnded, OWNER_NEED_MAX_CHARS } from "@/src/contracts/handoff-schemas";
import { PART_NOTES } from "./part-notes";

/** What the conductor has to know of a run. */
export interface RunState {
  status: HandoffPipelineStatus;
  humanStopReason: HandoffHumanStopReason | null;
  ownerNeed: string | null;
  /** Everything is checked, and by the settings only the yes of the owner is missing. */
  needsYes: boolean;
  updatedAt: number;
  /** Whether a round of repairs after the usual ones may still help. */
  canContinue: boolean;
  /** Cards that did not come along with the result, in words. */
  leftOut: string | null;
}

export type PartChange = Partial<Pick<PlanPart, "status" | "waitsFor" | "note" | "startedAt" | "endedAt" | "toldAt" | "timesTold" | "unheardSince">>;

export type PlanStep =
  | { type: "part"; partId: string; change: PartChange }
  | { type: "start_run"; partId: string; attempt: number }
  | { type: "continue_run"; partId: string; runId: string }
  /** An earlier attempt somebody set going again. Two runs would build the same part. */
  | { type: "close_run"; runId: string }
  /** The plan is paused and this run is not, for example because the hub stopped in between. */
  | { type: "pause_run"; runId: string }
  | { type: "tell_agent"; partId: string; why: "do" | "question" | "stuck"; isAgain: boolean }
  | { type: "ask_owner"; partIds: string[] }
  | { type: "finish" }
  | { type: "tell_end" };

/** Parts that write code at the same time, each in its own copy. One that needs the result of another says so in dependsOn. */
export const MOST_AT_WORK = 3;
const MOST_ATTEMPTS = 2;
/** A start that was lost on its way, or refused by a machine that is away, is made again under the same number. */
const ASK_FOR_A_START_AGAIN_AFTER_MS = 2 * 60_000;
export const MACHINE_IS_AWAY_FOR_MS = 60 * 60_000;
/** An agent that was told may have been cut off. It is told again, and then the owner hears of it. */
export const TELL_AGAIN_AFTER_MS = 60 * 60_000;
export const MOST_TIMES_TOLD = 3;
/** The message for the owner goes through the same agent, so one may be lost with it. More would be nagging. */
export const ASK_OWNER_AGAIN_AFTER_MS = 6 * 60 * 60_000;
export const MOST_TIMES_ASKED = 4;
const TELL_THE_END_FOR_MS = 48 * 60 * 60_000;

export const isSettled = ({ status }: Pick<PlanPart, "status">): boolean => status === "done" || status === "dropped";

export const isReady = (part: PlanPart, plan: Pick<BigPlan, "parts">): boolean =>
  part.status === "waiting" && part.dependsOn.every((id) => plan.parts.some((other) => other.partId === id && isSettled(other)));

/** The folders and the file a path names, up to the first pattern. Nothing left means everything. */
function segmentsOf(path: string): string[] {
  const segments = path.replaceAll("\\", "/").split("/").filter((segment) => segment !== "" && segment !== ".");
  const pattern = segments.findIndex((segment) => /[*?]/.test(segment));
  return (pattern < 0 ? segments : segments.slice(0, pattern)).map((segment) => segment.toLowerCase());
}

const holds = (outer: readonly string[], inner: readonly string[]): boolean => outer.every((segment, index) => inner[index] === segment);

/** Whether two parts may write into the same files. A part that names none is ordered by dependsOn alone. */
function mayWriteTheSame(one: PlanPart, other: PlanPart): boolean {
  const others = (other.ownsPaths ?? []).map(segmentsOf);
  return (one.ownsPaths ?? []).map(segmentsOf).some((path) => others.some((taken) => holds(path, taken) || holds(taken, path)));
}

const isAtWork = ({ kind, status }: PlanPart): boolean => kind === "build" && status === "working";

/** Ready parts that wait only because a part at work names the same files. For the log. */
export function heldByPaths(plan: Pick<BigPlan, "parts">): { partId: string; behind: string }[] {
  const atWork = plan.parts.filter(isAtWork);
  return plan.parts.filter((part) => part.kind === "build" && isReady(part, plan)).flatMap((part) => {
    const behind = atWork.find((other) => mayWriteTheSame(part, other));
    return behind === undefined ? [] : [{ partId: part.partId, behind: behind.partId }];
  });
}

/** The ready parts that may begin beside those at work and beside each other. */
function partsThatMayBegin(ready: readonly PlanPart[], atWork: readonly PlanPart[]): PlanPart[] {
  const begun: PlanPart[] = [];
  for (const part of ready) {
    // An answered run and those begun meanwhile may all be at work; no further one joins them.
    if (atWork.length + begun.length >= MOST_AT_WORK) break;
    if (![...atWork, ...begun].some((other) => mayWriteTheSame(part, other))) begun.push(part);
  }
  return begun;
}

const cut = (text: string): string => (text.length <= OWNER_NEED_MAX_CHARS ? text : text.slice(0, OWNER_NEED_MAX_CHARS - 1) + "…");

/** Whoever is waited for has not heard of it yet. */
const waitFor = (waitsFor: "agent" | "owner"): PartChange => ({ waitsFor, toldAt: null, timesTold: 0, unheardSince: null });
/** The agent decides what it can. A yes that the settings ask of the owner is not among it. */
export const stuckWith = (note: string): PartChange => ({ status: "stuck", note: cut(note), ...waitFor(note === PART_NOTES.needs_yes ? "owner" : "agent") });
const DONE = (now: number): PartChange => ({ status: "done", waitsFor: null, note: null, endedAt: now });

/** What a run asks. A machine that is away asks nothing: it is waited for. */
export const questionOf = (run: Pick<RunState, "status" | "humanStopReason" | "ownerNeed" | "needsYes"> | undefined): string | null =>
  run?.status !== "awaiting_human" || run.humanStopReason === "infrastructure_offline" || run.ownerNeed === null ? null
    : run.needsYes ? PART_NOTES.needs_yes : cut(run.ownerNeed);

/** The run of a part was asked for and is not there. */
function stepsWithoutRun(part: PlanPart, now: number): PlanStep[] {
  if (now - (part.askedAt ?? 0) < ASK_FOR_A_START_AGAIN_AFTER_MS) return [];
  // A note stands here only when the start was refused. A hub that slept for hours has not tried yet.
  if (part.note !== null && now - (part.startedAt ?? now) >= MACHINE_IS_AWAY_FOR_MS) return [{ type: "part", partId: part.partId, change: stuckWith(part.note) }];
  return [{ type: "start_run", partId: part.partId, attempt: part.attempts }];
}

/** What became of the run of a part at work. */
function stepsOfRun(part: PlanPart, run: RunState | undefined, now: number): PlanStep[] {
  const { partId, runId } = part;
  if (run === undefined || runId === null) return stepsWithoutRun(part, now);
  const change = (to: PartChange): PlanStep[] => [{ type: "part", partId, change: to }];
  switch (run.status) {
    case "running":
    case "paused":
      return [];
    case "completed":
      // Only a run of an earlier version leaves cards out.
      return change(run.leftOut === null ? DONE(now) : stuckWith(PART_NOTES.cards_left_out + run.leftOut));
    case "closed":
      return change(stuckWith(PART_NOTES.closed));
    case "failed":
      return part.attempts < MOST_ATTEMPTS ? [{ type: "start_run", partId, attempt: part.attempts + 1 }] : change(stuckWith(PART_NOTES.failed));
    case "awaiting_human": {
      // The agent of the chat knows what was agreed on, so it hears a question before the owner does.
      const question = questionOf(run);
      if (question !== null) return change(stuckWith(question));
      if (run.humanStopReason === "infrastructure_offline") {
        return now - run.updatedAt < MACHINE_IS_AWAY_FOR_MS ? [] : change(stuckWith(run.ownerNeed ?? PART_NOTES.machine_away));
      }
      return run.canContinue ? [{ type: "continue_run", partId, runId }] : change(stuckWith(PART_NOTES.no_progress));
    }
  }
}

/** A part that waits for somebody follows its run when that went on or ended by itself, or asks something else by now. */
function stepsOfStuck(part: PlanPart, run: RunState | undefined, now: number): PlanStep[] {
  if (run === undefined || run.status === "paused") return [];
  if (run.status === "running") return [{ type: "part", partId: part.partId, change: { status: "working", waitsFor: null, note: null } }];
  const question = questionOf(run);
  const steps = hasEnded(run.status) ? stepsOfRun(part, run, now) : question === null ? [] : [{ type: "part" as const, partId: part.partId, change: stuckWith(question) }];
  return steps.filter((step) => step.type !== "part" || step.change.status !== "stuck" || step.change.note !== part.note);
}

/** Told, and no answer came for so long that it may have been lost; or the chat takes nothing at all, as when it is gone. */
function stepsOfSilence(part: PlanPart, now: number): PlanStep[] {
  const isLastWord = part.timesTold >= MOST_TIMES_TOLD && part.toldAt !== null && now - part.toldAt >= TELL_AGAIN_AFTER_MS;
  const isUnheard = part.unheardSince !== null && now - part.unheardSince >= TELL_AGAIN_AFTER_MS;
  return part.waitsFor === "agent" && (isLastWord || isUnheard) ? [{ type: "part", partId: part.partId, change: waitFor("owner") }] : [];
}

const isDue = ({ toldAt, timesTold }: PlanPart, againAfterMs: number, most: number, now: number): boolean =>
  toldAt === null || (timesTold < most && now - toldAt >= againAfterMs);

function withChanges(plan: BigPlan, steps: readonly PlanStep[]): BigPlan {
  const changes = steps.filter((step) => step.type === "part");
  return changes.length === 0 ? plan : {
    ...plan, parts: plan.parts.map((part) => changes.reduce((known, { partId, change }) => (partId === part.partId ? { ...known, ...change } : known), part)),
  };
}

/** Whom to tell, by what the plan looks like once every other step is done. */
function messagesOf(plan: BigPlan, runs: ReadonlyMap<string, RunState>, now: number): PlanStep[] {
  const steps: PlanStep[] = plan.parts.filter((part) => part.waitsFor === "agent" && isDue(part, TELL_AGAIN_AFTER_MS, MOST_TIMES_TOLD, now)).map((part) => ({
    type: "tell_agent", partId: part.partId, isAgain: part.toldAt !== null,
    why: part.status !== "stuck" ? "do" : questionOf(part.runId === null ? undefined : runs.get(part.runId)) === part.note ? "question" : "stuck",
  }));
  const forOwner = plan.parts.filter(({ waitsFor }) => waitsFor === "owner");
  // All in one message: whoever answers one thing sees the others too.
  return forOwner.some((part) => isDue(part, ASK_OWNER_AGAIN_AFTER_MS, MOST_TIMES_ASKED, now)) ? [...steps, { type: "ask_owner", partIds: forOwner.map(({ partId }) => partId) }] : steps;
}

/** `runs`: the run of every part and those of its earlier attempts, by id. */
export function nextSteps(plan: BigPlan, runs: ReadonlyMap<string, RunState>, now: number, earlierRuns: readonly string[] = []): PlanStep[] {
  if (plan.status === "completed") return plan.endToldAt === null && now - (plan.endedAt ?? now) < TELL_THE_END_FOR_MS ? [{ type: "tell_end" }] : [];
  if (plan.status === "paused") {
    return [...plan.parts.flatMap(({ runId }) => runId ?? []), ...earlierRuns].filter((runId) => runs.get(runId)?.status === "running").map((runId) => ({ type: "pause_run", runId }));
  }
  if (plan.status !== "running") return [];
  const seen: PlanStep[] = [
    ...earlierRuns.filter((runId) => runs.has(runId) && !hasEnded(runs.get(runId)!.status)).map((runId): PlanStep => ({ type: "close_run", runId })),
    ...plan.parts.flatMap((part): PlanStep[] => {
      const run = part.runId === null ? undefined : runs.get(part.runId);
      if (part.kind === "build" && part.status === "working") return stepsOfRun(part, run, now);
      const followed = part.kind === "build" && part.status === "stuck" ? stepsOfStuck(part, run, now) : [];
      return followed.length > 0 ? followed : stepsOfSilence(part, now);
    }),
  ];
  // What was just found out counts already: the next part begins in the same moment.
  const known = withChanges(plan, seen);
  if (known.parts.every(isSettled)) return [...seen, { type: "finish" }];
  const ready = known.parts.filter((part) => isReady(part, known));
  // The chat has one agent, so it gets one thing after another. What it could not do alone waits for the owner beside it.
  const isAgentBusy = known.parts.some(({ kind, status, waitsFor }) => kind === "outside" && status === "working" && waitsFor !== "owner");
  const begun: PlanStep[] = [
    ...partsThatMayBegin(ready.filter(({ kind }) => kind === "build"), known.parts.filter(isAtWork))
      .map(({ partId, attempts }): PlanStep => ({ type: "start_run", partId, attempt: attempts + 1 })),
    ...ready.filter(({ kind }) => kind === "outside").slice(0, isAgentBusy ? 0 : 1).map(({ partId }): PlanStep => ({ type: "part", partId, change: { status: "working", startedAt: now, ...waitFor("agent") } })),
    ...ready.filter(({ kind }) => kind === "owner").map(({ partId }): PlanStep => ({ type: "part", partId, change: { status: "working", startedAt: now, ...waitFor("owner") } })),
  ];
  return [...seen, ...begun, ...messagesOf(withChanges(known, begun), runs, now)];
}
