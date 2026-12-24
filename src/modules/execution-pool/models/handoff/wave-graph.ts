/** Which tasks may start now, and whether a plan can be carried out at all. */
import type { HandoffPipelineRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { readsAsAttempt } from "@/src/contracts/stage-keys";
import { handoffOwnsPathsOverlap, leavesProject } from "../route-plan";
import { isCodeRun } from "./stage-keys";
import type { SelectNextWaveTasksToDispatchParams } from "./types";
import { uniqueStrings } from "./verdict-text";

/**
 * Later tasks that need not wait for the rest of the wave before them: they name what they need, it is done, and
 * no unfinished task of an earlier wave writes the same files. One that names nothing keeps the order of the plan,
 * and where pilots go first, so do the others of a wave whose pilot is not done.
 */
function laterTasksReady(params: SelectNextWaveTasksToDispatchParams, completed: ReadonlySet<string>): HandoffWaveTask[] {
  const waitsForPilot = (task: HandoffWaveTask): boolean => params.pilotFirstRequired === true && task.isPilot !== true &&
    params.tasks.some(other => other.waveIndex === task.waveIndex && other.isPilot === true && !completed.has(other.nodeId));
  return params.tasks
    .filter(task => !waitsForPilot(task))
    .filter(task => task.waveIndex > params.waveIndex && task.dependsOn.length > 0 && task.dependsOn.every(nodeId => completed.has(nodeId)))
    .filter(task => !params.tasks.some(other =>
      other.waveIndex < task.waveIndex && !completed.has(other.nodeId) && handoffOwnsPathsOverlap(task.ownsPaths, other.ownsPaths)))
    .sort((left, right) => left.waveIndex - right.waveIndex);
}

export function selectNextWaveTasksToDispatch(
  params: SelectNextWaveTasksToDispatchParams,
): HandoffWaveTask[] {
  const waveTasks = params.tasks.filter(task => task.waveIndex === params.waveIndex);
  if (waveTasks.length === 0) {
    return [];
  }
  const completed = new Set(params.completedNodeIds);
  const running = new Set(params.runningNodeIds ?? []);
  const capacity = Math.max(0, params.maxParallelWorkers - running.size);
  if (capacity === 0) {
    return [];
  }
  const dependenciesCompleted = (task: HandoffWaveTask): boolean =>
    task.dependsOn.every(nodeId => completed.has(nodeId));
  const firstWaveIndex = params.tasks.reduce(
    (min, task) => (task.waveIndex < min ? task.waveIndex : min),
    params.tasks[0]?.waveIndex ?? params.waveIndex,
  );
  const explicitPilot = waveTasks.find(task => task.isPilot === true);
  const barrierPilot = explicitPilot ??
    (params.pilotFirstRequired && params.waveIndex === firstWaveIndex ? waveTasks[0] : undefined);
  // Until the pilot is done, only the tasks it waits for may run beside it; otherwise it could never start.
  const beforePilot = new Set<string>();
  if (params.pilotFirstRequired && barrierPilot !== undefined && !completed.has(barrierPilot.nodeId)) {
    const open = [barrierPilot.nodeId];
    while (open.length > 0) {
      const nodeId = open.pop()!;
      if (beforePilot.has(nodeId)) continue;
      beforePilot.add(nodeId);
      open.push(...(params.tasks.find(task => task.nodeId === nodeId)?.dependsOn ?? []));
    }
  }

  const selected: HandoffWaveTask[] = [];
  const runningTasks = params.tasks.filter(task => running.has(task.nodeId));
  for (const task of [...waveTasks, ...laterTasksReady(params, completed)]) {
    if (selected.length >= capacity) {
      break;
    }
    if (completed.has(task.nodeId) || running.has(task.nodeId) || !dependenciesCompleted(task)) {
      continue;
    }
    if (beforePilot.size > 0 && !beforePilot.has(task.nodeId)) {
      continue;
    }
    const collides = [...runningTasks, ...selected].some(other =>
      handoffOwnsPathsOverlap(task.ownsPaths, other.ownsPaths));
    if (collides) {
      continue;
    }
    selected.push(task);
  }
  return selected;
}

/** The id of the task that is the request itself. A card may be called so too, and is a part of the request all the same. */
export const WHOLE_REQUEST = "main";

/** The point of a request that came without any, so that somebody has to answer for it. */
export const WHOLE_REQUEST_POINT = "What the goal asks for is there, with every point the goal names";

export function takesTheWholeRequest(pipeline: HandoffPipelineRecord): boolean {
  if (pipeline.routePlan?.fromCards === true) return false;
  const tasks = effectiveWaveTasks(pipeline);
  // A feature has an architect between the words and the coder, unless it went to the coder directly.
  return (pipeline.routeKind !== "feature" || pipeline.routePlan?.direct === true) && tasks.length === 1 && tasks[0]!.nodeId === WHOLE_REQUEST;
}

/** The whole request as one task. Without points of its own it has one, so that somebody has to answer for it. */
function defaultWaveTask(pipeline: HandoffPipelineRecord): HandoffWaveTask {
  return {
    ...(isCodeRun(pipeline) ? { doneWhen: [WHOLE_REQUEST_POINT] } : {}),
    nodeId: WHOLE_REQUEST,
    title: pipeline.title,
    prompt: pipeline.goal,
    waveIndex: 0,
    ownsPaths: [],
    dependsOn: [],
    isPilot: true,
  };
}

export function effectiveWaveTasks(pipeline: HandoffPipelineRecord): HandoffWaveTask[] {
  if (pipeline.waveTasks.length > 0) {
    return pipeline.waveTasks;
  }
  return pipeline.routeKind === "feature" ? [] : [defaultWaveTask(pipeline)];
}

export function validateHandoffWaveTaskGraph(tasks: readonly HandoffWaveTask[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.nodeId)) {
      errors.push("duplicate wave task nodeId: " + task.nodeId);
    }
    ids.add(task.nodeId);
    if (readsAsAttempt(task.nodeId)) {
      errors.push("wave task " + task.nodeId + ": give it an id that does not end like the number of an attempt");
    }
  }
  for (const task of tasks) {
    for (const path of task.ownsPaths) {
      if (leavesProject(path)) {
        errors.push("wave task " + task.nodeId + " names " + path + "; paths start at the project folder, so write this path without \"..\"");
      }
    }
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        errors.push("unknown dependency " + dependency + " for wave task " + task.nodeId);
      }
      const later = tasks.find(other => other.nodeId === dependency && other.waveIndex > task.waveIndex);
      if (later !== undefined) {
        errors.push("wave task " + task.nodeId + " in wave " + String(task.waveIndex) + " depends on " + dependency +
          ", which runs only in wave " + String(later.waveIndex));
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(tasks.map(task => [task.nodeId, task]));
  const visit = (task: HandoffWaveTask): void => {
    if (visited.has(task.nodeId)) {
      return;
    }
    if (visiting.has(task.nodeId)) {
      errors.push("dependency cycle reaches wave task " + task.nodeId);
      return;
    }
    visiting.add(task.nodeId);
    for (const dependency of task.dependsOn) {
      const dependencyTask = byId.get(dependency);
      if (dependencyTask !== undefined) {
        visit(dependencyTask);
      }
    }
    visiting.delete(task.nodeId);
    visited.add(task.nodeId);
  };
  for (const task of tasks) {
    visit(task);
  }
  return uniqueStrings(errors);
}
