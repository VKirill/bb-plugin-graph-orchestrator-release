/** What a screen gets of a run and of a plan. The texts for agents are most of their weight, and nobody sees them there. */
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";

const withoutPrompt = (task: HandoffWaveTask): HandoffWaveTask => ({ ...task, prompt: task.title, ownsPaths: [] });

const withTasks = (run: HandoffPipelineRecord, keep: (task: HandoffWaveTask) => HandoffWaveTask): HandoffPipelineRecord => ({
  ...run, waveTasks: run.waveTasks.map(keep), setAside: (run.setAside ?? []).map((entry) => ({ ...entry, tasks: entry.tasks.map(keep), files: [] })), reviewChange: null,
});

/** One run in full, as its own page shows it. */
export const runForScreen = (run: HandoffPipelineRecord): HandoffPipelineRecord => withTasks(run, withoutPrompt);

/** A run as a line of a list. Whoever opens it asks for the run itself. */
export function runForList(run: HandoffPipelineRecord): HandoffPipelineRecord {
  const isOver = run.completedAt !== null;
  const { mode = "shared", startBranch = null, delivery = null } = run.runWorkspace ?? {};
  const line = withTasks(run, ({ nodeId, title, waveIndex, dependsOn }) => ({ nodeId, title, prompt: title, waveIndex, dependsOn, ownsPaths: [] }));
  return {
    ...line, goal: run.title, ownerWords: null,
    // Which plan a run belongs to and what its release would do stand in its delivery.
    runWorkspace: run.runWorkspace ? { mode, sourcePath: null, startBranch, delivery } : null,
    ...(isOver ? { waveTasks: [], setAside: [], closingHistory: [], ownerAnswers: [], liveChecks: [], outcome: null, routePlan: null } : {}),
  };
}

/** Only the checks of the program are read in their own words, and only the latest ones. */
export function stagesForScreen(records: readonly HandoffStageThreadRecord[]): HandoffStageThreadRecord[] {
  const checks = records.filter(({ stage, summary }) => stage === "stage0_verify" && (summary ?? "").trim() !== "").at(-1);
  return records.map((record) => ({ ...record, waveTasks: [], summary: record === checks ? record.summary : null }));
}

/** The owner may be asked to do every part that is not built by a run: what an agent does not answer for goes to them. */
export function planForList(plan: BigPlan): BigPlan {
  return { ...plan, ownerWords: plan.title, parts: plan.parts.map((part) => ({ ...part, doneWhen: [], ...(part.kind === "build" ? { task: part.title } : {}) })) };
}
