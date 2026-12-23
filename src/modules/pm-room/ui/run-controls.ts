/**
 * What the owner can do with a run, in words that say what follows. Chat card, side panel and full panel take their
 * buttons from here. The planner decides what really happens; `tests/v1180-run-controls.test.ts` compares the two.
 */
import type {
  HandoffHumanStopReason,
  HandoffPauseOrResumeCallInput,
  HandoffPauseOrResumeOutput,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  baseStageKeyOf,
  MISSING_STATUS_BLOCKER,
  REPEATED_AFTER_A_STOP,
  STAGES_THAT_CHANGE_FILES,
  STARTED_AGAIN_ON_THE_MACHINE,
  textHasOnlyRemarksLeft,
} from "@/src/contracts/stage-keys";
import { refusalWords } from "./run-words";
import type { ActionResult } from "./target-data";

/** finish: the run ends with what is there. go_on: the next step. check: checks first. again: the same stage once more. */
export type ControlEffect = "pause" | "resume" | "finish" | "go_on" | "check" | "again" | "improve" | "skip_checks" | "close";

export interface RunControl {
  action: HandoffPauseOrResumeCallInput["action"];
  effect: ControlEffect;
  label: string;
  /** What follows, in one or two sentences. */
  says: string;
  /** Shown once the server has done it. */
  done: string;
  /** Asked before it is sent, because it cannot be taken back. */
  asks?: string;
}

export interface OwnerDecision {
  heading: string;
  /** The whole question. Never shortened: the owner decides on it. */
  question: string | null;
  /** What a button takes as it is or sends back to be repaired. */
  remarks: readonly string[];
}

export interface RunControls {
  /** Null while the run does not wait for the owner. */
  decision: OwnerDecision | null;
  /** The first one is the main button. */
  controls: readonly RunControl[];
}

type StageRecords = readonly HandoffStageThreadRecord[];

/** The same text as ENVIRONMENT_BLOCKER_PREFIX of the execution pool, whose barrel cannot be loaded in a browser. */
export const MACHINE_BLOCKER_PREFIX = "[environment] ";

const HEADINGS: Record<Exclude<HandoffHumanStopReason, "none">, string> = {
  owner_input: "Нужен ваш ответ",
  no_go: "Работа дошла до запрета и без вас его не перейдёт",
  no_progress: "Исправления больше не помогают, решите сами",
  infrastructure_offline: "Работа остановилась из-за компьютера",
};

const improve = (label: string, says: string): RunControl =>
  ({ action: "continue", effect: "improve", label, says, done: "Работа отправлена на доработку." });
const advance = (effect: ControlEffect, label: string, says: string, done = "Работа продолжается."): RunControl =>
  ({ action: "advance", effect, label, says, done });

const IMPROVE = improve("Доработать и проверить", "Агент займётся тем, что осталось, потом снова пройдут проверки.");
const IMPROVE_PLAN = improve("Доработать план", "Агент исправит замечания к плану, потом план проверят снова.");
const REPEAT_STAGE: RunControl = {
  action: "continue", effect: "again", label: "Повторить этот этап",
  says: "Этап начнётся снова, потому что его результата ещё нет.", done: "Этап начинается снова.",
};
const PAUSE: RunControl = {
  action: "pause", effect: "pause", label: "Пауза", says: "Начатое агенты закончат, а новое не начнётся.", done: "Работа поставлена на паузу.",
};
const RESUME: RunControl = {
  action: "resume", effect: "resume", label: "Продолжить", says: "Работа пойдёт с того места, где остановилась.", done: "Работа продолжена.",
};
const RETRY: RunControl = {
  action: "retry", effect: "again", label: "Повторить этап", says: "Работа начнёт снова с этапа, на котором сломалась.", done: "Этап начинается снова.",
};

/** Always the last one: most often a run is needed. */
const CLOSE: RunControl = {
  action: "close", effect: "close", label: "Закрыть, больше не нужно",
  says: "Работа остановится насовсем и ни о чём больше не спросит. Сделанные файлы останутся на месте.",
  done: "Работа закрыта.", asks: "Закрыть насовсем? Продолжить её потом будет нельзя, только начать новую.",
};

/** The last attempt of every role at the current stage; of reviewers only those of this round. */
function lastAttempts(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): HandoffStageThreadRecord[] {
  const round = (pipeline.closingRound ?? 0) > 0 ? "c" + String(pipeline.closingRound) : "r" + String(pipeline.fixRound);
  const records = stageThreads.filter(({ stage, stageKey, modelRole }) => stage === pipeline.stage &&
    (stage !== "review_fanout" || baseStageKeyOf(stageKey) === "review_fanout:" + round + ":" + modelRole));
  return [...new Map(records.map((record) => [stageWorkOf(record), record])).values()];
}

const stageWorkOf = ({ stage, modelRole, nodeId }: HandoffStageThreadRecord): string =>
  stage === "wave_exec" ? String(nodeId) : modelRole;

const saidNothing = ({ status, blockers }: HandoffStageThreadRecord): boolean =>
  status === "failed" || status === "archived" || (status === "completed" && blockers.length === 1 && blockers[0] === MISSING_STATUS_BLOCKER);

const lastOf = (stageThreads: StageRecords, isMeant: (stage: HandoffStage) => boolean): number =>
  stageThreads.reduce((last, { stage }, index) => (isMeant(stage) ? index : last), -1);

function isCheckedSinceLastEdit(stageThreads: StageRecords): boolean {
  // A route without checks has only its judge.
  const hasChecks = stageThreads.some(({ stage }) => stage === "stage0_verify");
  return lastOf(stageThreads, (stage) => STAGES_THAT_CHANGE_FILES.has(stage)) <= lastOf(stageThreads, (stage) =>
    stage === "stage0_verify" || stage === "review_fanout" || (stage === "merge_judge" && !hasChecks));
}

/** What "go on" does at a result somebody was to look at. */
function goOnFromReview(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunControl {
  const isReview = pipeline.stage === "review_fanout";
  const readers = isReview ? lastAttempts(pipeline, stageThreads) : [];
  if (readers.some(({ status }) => status === "running")) {
    return advance("go_on", "Продолжить", "Остальные проверяющие ещё читают. Работа пойдёт дальше, когда они ответят.");
  }
  if (readers.some(saidNothing)) {
    return advance("again", "Спросить проверяющих ещё раз", "Не все проверяющие ответили. Их спросят снова.");
  }
  const isRead = !isReview || (readers.length > 0 &&
    (pipeline.routePlan?.reviewers ?? []).every((kind) => readers.some(({ modelRole }) => modelRole === kind)));
  if (!isRead || !isCheckedSinceLastEdit(stageThreads)) {
    return advance("check", "Проверить ещё раз", "Последние правки ещё никто не проверил, поэтому сначала пройдут проверки.");
  }
  // Findings of a reviewer that asked nothing are not covered by the answer to a question; the planner has them repaired.
  const others = isReview && (pipeline.humanStopReason === "owner_input" || pipeline.humanStopReason === "no_go")
    ? " Замечания, о которых вас не спросили, сначала исправят." : "";
  return advance(
    "finish", "Принять и завершить",
    "Результат сдаётся как есть. Замечания, которые вам показали, останутся, и следующие работы их не тронут." + others,
    "Результат принят, работа завершается.",
  );
}

function goOnFromTasks(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunControl {
  const isLast = pipeline.waveTasks.every(({ nodeId }) =>
    stageThreads.some((record) => record.stage === "wave_exec" && record.nodeId === nodeId && record.status === "completed"));
  return pipeline.routeKind === "research" && isLast
    ? advance("finish", "Принять и завершить", "Исследование закончится с тем, что уже есть.", "Результат принят, работа завершается.")
    : advance("go_on", "Принять эту часть и идти дальше", "Сделанное останется как есть. Дальше пойдут остальные задачи и проверка.");
}

function controlsOfMachineStop(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunControl[] {
  if (pipeline.stage === "stage0_verify") {
    const blockers = stageThreads.filter(({ stage }) => stage === "stage0_verify").at(-1)?.blockers ?? [];
    const repeat: RunControl = {
      ...REPEAT_STAGE, label: "Повторить проверки", says: "Сначала почините то, что названо выше. Потом все проверки пройдут снова.",
      done: "Проверки начинаются снова.",
    };
    return blockers.length > 0 && blockers.every((item) => item.startsWith(MACHINE_BLOCKER_PREFIX))
      ? [repeat, advance("skip_checks", "Продолжить без этих проверок",
        "Эти проверки не пройдут. В отчёте будет записано, что вы на это согласились.", "Работа продолжается без этих проверок.")]
      : [repeat];
  }
  return STARTED_AGAIN_ON_THE_MACHINE.has(pipeline.stage)
    ? [{ ...REPEAT_STAGE, says: "Проверьте, что компьютер снова на связи. Прерванный этап начнётся снова." }]
    : [improve("Доделать и проверить", "Агент посмотрит, что осталось недоделанным, закончит, и потом пройдут проверки.")];
}

function controlsOfStop(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunControl[] {
  if (pipeline.humanStopReason === "infrastructure_offline") return controlsOfMachineStop(pipeline, stageThreads);
  if (textHasOnlyRemarksLeft(pipeline, stageThreads)) {
    return [
      advance("finish", "Принять текст как есть", "Оставшиеся замечания исправлять не будут.", "Текст принят, работа завершается."),
      improve("Доработать текст", "Начнётся ещё один круг правок по замечаниям."),
    ];
  }
  if (REPEATED_AFTER_A_STOP.has(pipeline.stage)) return [REPEAT_STAGE];
  switch (pipeline.stage) {
    case "plan_critic":
      return [advance("go_on", "Запустить план как есть", "Замечания к плану останутся, и начнётся выполнение."), IMPROVE_PLAN];
    case "spec_architect":
      return [advance("again", "Составить план заново", "Архитектор начнёт план снова."), IMPROVE_PLAN];
    case "wave_exec":
      return [goOnFromTasks(pipeline, stageThreads), IMPROVE];
    case "review_fanout":
    case "merge_judge":
      return [goOnFromReview(pipeline, stageThreads), IMPROVE];
    default:
      return [advance("check", "Проверить как есть", "Файлы останутся такими, какие они сейчас, и пройдут проверки."), IMPROVE];
  }
}

/** Who does not program cannot weigh remarks about code. While repairing still helps, taking the result as it is comes second. */
function advisedFirst(controls: RunControl[], hasRepairableRemarks: boolean): RunControl[] {
  const repair = controls.find(({ effect }) => effect === "improve");
  if (!hasRepairableRemarks || repair === undefined || controls[0]?.effect !== "finish") return controls;
  return [{ ...repair, says: repair.says + " Советуем это." }, ...controls.filter((control) => control !== repair)];
}

export function controlsOf(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunControls {
  switch (pipeline.status) {
    case "running": return { decision: null, controls: [PAUSE, CLOSE] };
    case "paused": return { decision: null, controls: [RESUME, CLOSE] };
    case "failed": return { decision: null, controls: [RETRY] };
    case "completed":
    case "closed": return { decision: null, controls: [] };
    case "awaiting_human": break;
  }
  const reason = pipeline.humanStopReason ?? "none";
  const question = pipeline.ownerNeed ?? null;
  const remarks = lastAttempts(pipeline, stageThreads).flatMap(({ blockers }) => blockers)
    .filter((item) => item !== MISSING_STATUS_BLOCKER)
    .map((item) => (item.startsWith(MACHINE_BLOCKER_PREFIX) ? item.slice(MACHINE_BLOCKER_PREFIX.length) : item))
    .filter((item) => !(question ?? "").includes(item));
  return {
    decision: { heading: reason === "none" ? "Работа ждёт вашего решения" : HEADINGS[reason], question, remarks: [...new Set(remarks)] },
    controls: [...advisedFirst(controlsOfStop(pipeline, stageThreads), remarks.length > 0 && reason !== "no_progress"), CLOSE],
  };
}

/** The server may do what was asked and the run may stop again at once, for example when the delivery needs something. */
export function resultOfControl(control: RunControl, answer: HandoffPauseOrResumeOutput): ActionResult {
  if (!answer.ok) return { ok: false, error: refusalWords(answer) };
  if (answer.pipeline?.status === "awaiting_human") return { ok: false, error: "Работа остановилась снова. Прочитайте, что теперь нужно." };
  if (answer.pipeline?.status === "failed") return { ok: false, error: "Работа остановилась с ошибкой. Причина показана на её карточке." };
  return { ok: true, notice: answer.pipeline?.status === "completed" ? "Работа завершена." : control.done };
}
