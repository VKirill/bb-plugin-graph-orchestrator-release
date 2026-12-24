import type { HandoffPipelineRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { ownedPathRoot, handoffOwnsPathsOverlap } from "./route-plan";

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
