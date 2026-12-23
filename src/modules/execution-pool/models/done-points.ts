/** One answer per numbered point: which numbers an agent answers for, and what its answers leave open. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { PointAnswer, StageResult } from "@/src/contracts/stage-result-schemas";
import { effectiveWaveTasks } from "./handoff/wave-graph";
import { answersForTheGoal } from "./stage-instructions";
import { numbersOfPoints } from "./task-cards";

const NUMBERS_LISTED = 40;

const listed = (numbers: readonly string[]): string =>
  numbers.slice(0, NUMBERS_LISTED).join(", ") + (numbers.length > NUMBERS_LISTED ? " and " + String(numbers.length - NUMBERS_LISTED) + " more" : "");

/** Whether this reviewer answers point by point. A closing round judges its open items, and points may speak of a task that left. */
export function reviewerAnswersPoints(
  pipeline: HandoffPipelineRecord,
  criticKind: string,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): boolean {
  return (pipeline.closingRound ?? 0) === 0 && (pipeline.setAside ?? []).length === 0 && answersForTheGoal(pipeline, criticKind, stageThreads);
}

/** The numbers the form of this chat has to answer; empty when nobody asked it for any. */
export function pointsAskedOf(
  pipeline: HandoffPipelineRecord,
  { stage, nodeId, modelRole }: Pick<HandoffStageThreadRecord, "stage" | "nodeId" | "modelRole">,
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  const tasks = effectiveWaveTasks(pipeline);
  if (stage === "wave_exec") return tasks.filter((task) => task.nodeId === nodeId).flatMap(numbersOfPoints);
  return stage === "review_fanout" && reviewerAnswersPoints(pipeline, modelRole, stageThreads) ? tasks.flatMap(numbersOfPoints) : [];
}

/**
 * The form without answers nobody asked for: every reviewer has the field. Decided when it is handed in, because later
 * the change may have other files, and another reviewer answers for the goal then.
 */
export function withAskedPoints(form: StageResult, asked: readonly string[]): StageResult {
  const { points: _unasked, ...rest } = form;
  return asked.length === 0 ? rest : form;
}

/** Which numbers of a passing form have no answer, two of them, or one that nobody asked for. */
export function unansweredPoints(asked: readonly string[], answers: readonly PointAnswer[]): string[] {
  const given = answers.map(({ number }) => number);
  const missing = asked.filter((number) => !given.includes(number));
  const unknown = [...new Set(given.filter((number) => !asked.includes(number)))];
  const twice = [...new Set(given.filter((number, index) => given.indexOf(number) !== index))];
  return [
    ...(missing.length === 0 ? [] : ["points has no answer for " + listed(missing) + ": one entry per number, met, missing or not_shown, with its proof"]),
    ...(unknown.length === 0 ? [] : ["points answers " + listed(unknown) + ", but the numbers are " + listed(asked)]),
    ...(twice.length === 0 ? [] : ["points answers " + listed(twice) + " more than once: keep one entry"]),
  ];
}

/** The text names this very number: K1.1 is not K1.10. */
export function namesPoint(text: string, number: string): boolean {
  return new RegExp("(?<![\\w.-])" + number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?!\\d|\\.\\d)").test(text);
}

/** For whoever reads the result after this agent. */
export function pointLines(answers: readonly PointAnswer[] | undefined): string[] {
  return (answers ?? []).map(({ number, answer, proof }) => number + " " + (answer === "not_shown" ? "not shown" : answer) + ": " + proof);
}

/**
 * Points that nobody could show in the end. They hold nothing, so the message of the delivery has to say them. The last
 * reviewer who answered for the goal counts; without one, each coder for its own task.
 */
export function pointsNotShown(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, StageResult>,
): PointAnswer[] {
  const asked = new Set(effectiveWaveTasks(pipeline).flatMap(numbersOfPoints));
  const answered = (stage: HandoffStageThreadRecord["stage"]): Array<[HandoffStageThreadRecord, PointAnswer[]]> =>
    stageThreads.filter((record) => record.stage === stage).flatMap((record) => {
      const points = forms.get(record.threadId)?.points ?? [];
      return points.length === 0 ? [] : [[record, points]];
    });
  const last = answered("review_fanout").at(-1);
  const answers = last !== undefined ? last[1]
    : [...new Map(answered("wave_exec").map(([{ nodeId }, points]) => [nodeId, points])).values()].flat();
  return answers.filter(({ number, answer }) => answer === "not_shown" && asked.has(number));
}
