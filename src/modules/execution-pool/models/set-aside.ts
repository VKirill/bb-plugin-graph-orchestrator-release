import type { HandoffPipelineRecord, HandoffSetAside, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { ownedPathRoot, handoffOwnsPathsOverlap } from "./route-plan";

/** After this many repairs a task with open findings no longer holds up the others. */
export const SET_ASIDE_AFTER_REPAIRS = 2;

/**
 * Splits the plan into the tasks that leave and those that stay. A task that needs a leaving one or shares a
 * file with it cannot stay. Null when nothing would stay or when a task does not say which files are its own.
 */
export function splitPlan(
  tasks: readonly HandoffWaveTask[],
  stuck: readonly string[],
): { leaving: HandoffWaveTask[]; staying: HandoffWaveTask[] } | null {
  const known = new Set(tasks.map(task => task.nodeId));
  if (stuck.length === 0 || stuck.some(nodeId => !known.has(nodeId))) return null;
  if (tasks.some(task => task.ownsPaths.every(path => ownedPathRoot(path) === ""))) return null;
  const leaving = tasks.filter(task => stuck.includes(task.nodeId));
  let staying = tasks.filter(task => !stuck.includes(task.nodeId));
  for (;;) {
    const along = staying.filter(task => leaving.some(other =>
      task.dependsOn.includes(other.nodeId) || handoffOwnsPathsOverlap(task.ownsPaths, other.ownsPaths)));
    if (along.length === 0) break;
    leaving.push(...along);
    staying = staying.filter(task => !along.includes(task));
  }
  return staying.length === 0 ? null : { leaving, staying };
}

/**
 * The tasks the reviewers of a round named for their open findings. Null when a finding belongs to the whole
 * change or its reviewer did not say to which task: then nobody knows what is accepted.
 */
export function tasksWithOpenFindings(
  reviews: ReadonlyArray<{ record: HandoffStageThreadRecord; openItems: readonly string[] }>,
  forms: ReadonlyMap<string, { tasksByFinding: ReadonlyMap<string, readonly string[]> }> | undefined,
): string[] | null {
  const stuck = new Set<string>();
  for (const { record, openItems } of reviews) {
    if (record.verdict === "pass" && openItems.length === 0) continue;
    // The owner accepted all this reviewer found.
    if (record.blockers.length > 0 && openItems.length === 0) continue;
    const tasksByFinding = forms?.get(record.threadId)?.tasksByFinding;
    const named = openItems.flatMap(item => tasksByFinding?.get(item) ?? [WHOLE_CHANGE]);
    if (named.length === 0 || named.includes(WHOLE_CHANGE)) return null;
    for (const nodeId of named) stuck.add(nodeId);
  }
  return stuck.size === 0 ? null : [...stuck];
}

/** The run without the stuck tasks, or null when it has to go on with all of them. */
export function setTasksAside(
  pipeline: HandoffPipelineRecord,
  stuck: readonly string[],
  findings: readonly string[],
): { pipeline: HandoffPipelineRecord; entry: HandoffSetAside } | null {
  // Only in a copy of its own can the files of a task go back to a known start.
  if (pipeline.runWorkspace?.mode !== "own" || !pipeline.runWorkspace.baseCommit) return null;
  const plan = splitPlan(pipeline.waveTasks, stuck);
  if (plan === null) return null;
  const entry: HandoffSetAside = {
    tasks: plan.leaving,
    stuck: [...stuck],
    findings: findings.slice(0, 100).map(finding => finding.slice(0, 4000)),
    branchName: null,
    files: [],
  };
  return { pipeline: { ...pipeline, waveTasks: plan.staying, setAside: [...(pipeline.setAside ?? []), entry] }, entry };
}

/** Files and folders of the tasks as the machine compares them. */
export function pathRootsOf(tasks: readonly HandoffWaveTask[]): string[] {
  return [...new Set(tasks.flatMap(task => task.ownsPaths.map(ownedPathRoot)).filter(root => root !== ""))];
}

export function idsOfSetAside(pipeline: HandoffPipelineRecord): string[] {
  return (pipeline.setAside ?? []).flatMap(entry => entry.tasks.map(task => task.nodeId));
}

export interface LeftOutEntry {
  tasks: { nodeId: string; title: string }[];
  stuck: string[];
  findingCount: number;
  /** Null while the work is still being taken out of the run's copy. */
  branchName: string | null;
}

/** What the run does not deliver, one entry per time tasks left it. */
export function leftOutOfRun(pipeline: Pick<HandoffPipelineRecord, "setAside">): LeftOutEntry[] {
  return (pipeline.setAside ?? []).map(entry => ({
    tasks: entry.tasks.map(({ nodeId, title }) => ({ nodeId, title })),
    stuck: [...entry.stuck],
    findingCount: entry.findings.length,
    branchName: entry.branchName,
  }));
}

export function hasFilesToTakeOut(pipeline: HandoffPipelineRecord): boolean {
  return (pipeline.setAside ?? []).some(entry => entry.branchName === null);
}

/** What the reviewers check once the tasks are gone. */
export function setAsideCheck(entry: HandoffSetAside): string {
  const ids = entry.tasks.map(task => task.nodeId).join(", ");
  return `${ids} left this run because findings stayed open, and the files of ${ids} are back to the start: ` +
    entry.tasks.flatMap(task => task.ownsPaths).slice(0, 20).join(", ") +
    ". Check that the rest of the change works without them and that nothing in it still refers to them";
}
