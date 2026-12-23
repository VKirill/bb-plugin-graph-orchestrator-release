/** A run in words for somebody who does not know its stages: where it is, who is at work and what is done of it. */
import type { HandoffPipelineRecord, HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { planOfRun, type TaskState } from "./run-plan";
import { placeOfRun, stagesOfRun } from "./run-stages";

type StageRecords = readonly HandoffStageThreadRecord[];
type Kind = Pick<HandoffPipelineRecord, "routeKind" | "workType">;

const PHASES = ["plan", "work", "tests", "review", "done"] as const;
type PhaseId = (typeof PHASES)[number];

/** Repairs are work again: tests and review come once more after them. */
const PHASE_OF: Record<HandoffStage, PhaseId | null> = {
  research_fanout: "plan", spec_architect: "plan", plan_critic: "plan",
  tdd_lock: "work", wave_exec: "work", fixer: "work", recovery_architect: "work", content_draft: "work", content_revise: "work",
  stage0_verify: "tests",
  review_fanout: "review", merge_judge: "review", content_voice_review: "review", content_ai_detect: "review",
  done: "done", failed: null,
};

/** What the work of this run is. Not every run writes code. */
function workWords({ routeKind, workType }: Kind): { phase: string; doing: string } {
  if (workType === "content-post" || workType === "marketing-ads") return { phase: "Текст", doing: "Пишет текст" };
  if (routeKind === "research") return { phase: "Отчёт", doing: "Готовит отчёт" };
  return routeKind === "docs" || workType === "research-docs" ? { phase: "Документы", doing: "Пишет документы" } : { phase: "Код", doing: "Пишет код" };
}

function phaseWord(phase: PhaseId, run: Kind): string {
  switch (phase) {
    case "plan": return run.routeKind === "research" ? "Исследование" : "План";
    case "work": return workWords(run).phase;
    case "tests": return "Тесты";
    case "review": return "Проверка";
    case "done": return "Готово";
  }
}

export interface RunPhase { id: PhaseId; label: string; state: "done" | "now" | "ahead" }

/** Only what this run really goes through: a small repair has no plan. Empty when nobody knows where it is. */
export function phasesOfRun(run: HandoffPipelineRecord, stageThreads: StageRecords): RunPhase[] {
  const now = PHASE_OF[run.status === "completed" ? "done" : placeOfRun(run)];
  if (now === null) return [];
  const passed = new Set<PhaseId | null>([...stagesOfRun(run, stageThreads).map(({ stage }) => PHASE_OF[stage]), now, "done"]);
  return PHASES.filter((id) => passed.has(id)).map((id) => ({
    id, label: phaseWord(id, run),
    state: run.status === "completed" || PHASES.indexOf(id) < PHASES.indexOf(now) ? "done" : id === now ? "now" : "ahead",
  }));
}

/** The one word a line has room for. */
export const phaseOfRun = (run: HandoffPipelineRecord): string => {
  const now = PHASE_OF[placeOfRun(run)];
  return now === null ? "Ошибка" : phaseWord(now, run);
};

const DOING: Partial<Record<HandoffStage, string>> = {
  research_fanout: "Изучает проект", spec_architect: "Составляет план", plan_critic: "Проверяет план", tdd_lock: "Пишет тест", stage0_verify: "Идут тесты",
  review_fanout: "Проверяет", fixer: "Исправляет замечания", recovery_architect: "Разбирает трудное место", merge_judge: "Решает, можно ли сдавать",
  content_draft: "Пишет текст", content_voice_review: "Проверяет текст", content_ai_detect: "Проверяет текст", content_revise: "Правит текст",
};

/** Whether BB has a chat behind this record. The program's own checks have none. */
export const isStageChat = ({ role, threadId }: Pick<HandoffStageThreadRecord, "role" | "threadId">): boolean =>
  role !== "host" && !/^(?:host-stage0|content-ai-detect|synthetic):/.test(threadId);

export interface Worker { record: HandoffStageThreadRecord; doing: string }

export const workersOf = (run: Kind, stageThreads: StageRecords): Worker[] => stageThreads.filter(({ status }) => status === "running")
  .map((record) => ({ record, doing: DOING[record.stage] ?? workWords(run).doing }));

/** A line of what a plan or a run consists of. */
export interface Step { key: string; title: string; state: "done" | "now" | "ahead"; note?: string }

const STEP_OF_TASK: Record<TaskState, Pick<Step, "state" | "note">> = {
  waiting: { state: "ahead" },
  running: { state: "now" },
  repaired: { state: "now", note: "исправляют замечания" },
  done: { state: "done" },
  open_findings: { state: "ahead", note: "есть замечания" },
  broken: { state: "ahead", note: "прервана" },
  set_aside: { state: "ahead", note: "отложена, в сдачу не войдёт" },
};

/** The tasks of a run. One alone would only repeat the title. */
export function stepsOfRun(run: HandoffPipelineRecord, stageThreads: StageRecords): Step[] {
  const tasks = planOfRun(run, stageThreads);
  return tasks.length < 2 ? [] : tasks.map(({ task, state }) => ({ key: task.nodeId, title: task.title, ...STEP_OF_TASK[state] }));
}
