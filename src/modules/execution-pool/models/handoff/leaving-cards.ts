/** Cards that nobody could finish leave the run. */
import type {
  HandoffPipelineRecord,
  HandoffSetAside,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { setAsideCheck, setTasksAside } from "../set-aside";
import { notifyAction } from "./actions";
import { activeClosingRound, startClosingRound } from "./closing-rounds";
import { numberClosingItems } from "./findings";
import { runStage0Actions } from "./judge-start";
import type { HandoffPlannerAction } from "./types";

/** The parent chat learns it at once: the task can be reworked while the rest of the run is still checked. */
export function setAsideNotice(pipeline: HandoffPipelineRecord, entry: HandoffSetAside): HandoffPlannerAction {
  const ids = entry.tasks.map(task => task.nodeId).join(", ");
  return notifyAction(
    pipeline, "warn", "The run goes on without " + ids,
    ids + " still had open findings after the repairs, so the rest is finished without it. Findings and the local branch " +
      "with the work so far: setAside in graph_orchestrator_handoff_status. Correct the card and start it as a run of its own " +
      "once this one is delivered.",
  );
}

/** Lets the accepted tasks go on without those that still have findings after the repairs. */
export function reviewSetAsideActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  stuck: readonly string[],
  findings: readonly string[],
): HandoffPlannerAction[] | null {
  const without = setTasksAside(pipeline, stuck, findings);
  if (without === null) return null;
  // The accepted tasks were read in full already; what is left to look at is how they do alone. This round repairs
  // nothing, so it may also follow the last repair: every such round makes the plan smaller.
  const closing = startClosingRound(
    without.pipeline, numberClosingItems(pipeline, stageThreads, [setAsideCheck(without.entry)]), { stage: "review_fanout" },
  );
  return [
    {
      type: "mark_status",
      stage: "stage0_verify",
      closingRound: activeClosingRound(closing),
      closingHistory: closing.closingHistory ?? [],
      waveTasks: closing.waveTasks,
      setAside: closing.setAside ?? [],
      error: null,
    },
    setAsideNotice(pipeline, without.entry),
    ...runStage0Actions(closing),
  ];
}
