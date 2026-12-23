import type { HandoffPipelineRecord, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { cardsOfRepair } from "@/src/contracts/stage-keys";
import { finishedTaskIds, lastWorkOnTask } from "@/src/contracts/task-progress";
import { plural } from "./run-words";

export type TaskState = "waiting" | "running" | "repaired" | "done" | "open_findings" | "broken" | "set_aside";

const TASK_STATE_WORDS: Record<TaskState, string> = {
  waiting: "не начата",
  running: "в работе",
  repaired: "исправляют замечания",
  done: "сделана",
  open_findings: "закончена с замечаниями",
  broken: "прервана",
  set_aside: "отложена, в сдачу не войдёт",
};

export interface PlannedTask {
  task: HandoffWaveTask;
  state: TaskState;
  /** The tasks it needs that are not finished yet. Only for one nobody has begun. */
  waitsFor: readonly HandoffWaveTask[];
}

type Run = Pick<HandoffPipelineRecord, "waveTasks" | "setAside" | "closingHistory">;
type StageRecords = readonly Pick<HandoffStageThreadRecord, "stage" | "stageKey" | "nodeId" | "status" | "verdict" | "blockers">[];

export function planOfRun(pipeline: Run, stageThreads: StageRecords): PlannedTask[] {
  const finished = new Set(finishedTaskIds(pipeline, stageThreads));
  const stateOf = ({ nodeId }: HandoffWaveTask): TaskState => {
    const last = lastWorkOnTask(pipeline, stageThreads, nodeId);
    const isRepaired = (last?.status === "running" && last.stage !== "wave_exec") || stageThreads.some(({ stage, stageKey, status }) =>
      stage === "fixer" && status === "running" && cardsOfRepair(stageKey)?.nodeIds.includes(nodeId) === true);
    if (isRepaired) return "repaired";
    if (last === undefined) return "waiting";
    if (last.status === "running") return "running";
    if (finished.has(nodeId)) return "done";
    return last.status === "completed" ? "open_findings" : "broken";
  };
  const known = new Map(pipeline.waveTasks.map((task) => [task.nodeId, task]));
  const planned = [...pipeline.waveTasks].sort((one, other) => one.waveIndex - other.waveIndex).map((task): PlannedTask => {
    const state = stateOf(task);
    return {
      task, state, waitsFor: state !== "waiting" ? [] : task.dependsOn.flatMap((nodeId) => {
        const needed = known.get(nodeId);
        return needed === undefined || finished.has(nodeId) ? [] : [needed];
      }),
    };
  });
  const left = (pipeline.setAside ?? []).flatMap(({ tasks }) => tasks).map((task): PlannedTask => ({ task, state: "set_aside", waitsFor: [] }));
  return [...planned, ...left];
}

/** The program adds the number in front and who checks at the end, in English: see `cardPoints` in task-cards.ts. */
export function wordsOfPoint(point: string, nodeId: string, index: number): string {
  const number = nodeId + "." + String(index + 1) + " ";
  const text = point.startsWith(number) ? point.slice(number.length) : point;
  const [, says, check] = /^([\s\S]*?) \[(?:check: ([\s\S]+)|a reviewer checks it)\]$/.exec(text) ?? [];
  return says === undefined ? text : says + (check === undefined ? " (посмотрит проверяющий)" : " (проверка: " + check + ")");
}

/** The whole plan, folded. Give it the stages only when they are known: without them every task would look untouched. */
export function RunPlan({ pipeline, stageThreads }: { pipeline: Run; stageThreads: StageRecords }): React.JSX.Element | null {
  const plan = planOfRun(pipeline, stageThreads);
  if (plan.length === 0) return null;
  const done = plan.filter(({ state }) => state === "done").length;
  return (
    <details className="go-run-stop-remarks go-run-plan">
      <summary>План: {plural(plan.length, "задача", "задачи", "задач")}, сделано {done}</summary>
      <ol>
        {plan.map(({ task: { nodeId, title, doneWhen = [] }, state, waitsFor }) => (
          <li key={nodeId}>
            <strong>{nodeId}. {title}</strong>
            <span className={"go-run-plan-state go-run-plan-" + state}>{TASK_STATE_WORDS[state]}</span>
            {waitsFor.length === 0 ? null : <p>Ждёт: {waitsFor.map((needed) => needed.nodeId + " «" + needed.title + "»").join(", ")}.</p>}
            {doneWhen.length === 0 ? <p>Как убедиться, что готово, в плане не сказано.</p> : (
              <>
                <p>Готово, когда:</p>
                <ul>{doneWhen.map((point, index) => <li key={point}>{wordsOfPoint(point, nodeId, index)}</li>)}</ul>
              </>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}
