import {
  handoffWaveTaskSchema,
  type HandoffMergeLane,
  type HandoffPipelineRecord,
  type HandoffPipelineStatus,
  type HandoffQualityLoopMode,
  type HandoffRouteKind,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffVerdictStatus,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";

export interface StructuredHandoffVerdict {
  status: HandoffVerdictStatus;
  blockers: string[];
  summary: string | null;
  waveTasks: HandoffWaveTask[];
  mergeLane: HandoffMergeLane | null;
}

export interface SelectNextWaveTasksToDispatchParams {
  tasks: readonly HandoffWaveTask[];
  waveIndex: number;
  completedNodeIds: readonly string[];
  runningNodeIds?: readonly string[];
  maxParallelWorkers: number;
  pilotFirstRequired: boolean;
}

export type HandoffPlannerEvent =
  | { type: "pipeline.started" }
  | { type: "thread.idle"; threadId: string; lastAssistantText: string | null }
  | { type: "thread.failed"; threadId: string; error: string | null }
  | { type: "thread.archived"; threadId: string }
  | {
      type: "stage0.completed";
      ok: boolean;
      summary?: string;
      blockers?: string[];
      error?: string;
    }
  | { type: "manual.resume" }
  | { type: "manual.advance" };

export interface HandoffSpawnThreadPlan {
  stageKey: string;
  threadKey: string;
  role: "pm-readonly" | "research-readonly" | "docs-writer" | "code-worker" | "critic";
  modelRole: string;
  title: string;
  prompt: string;
  waveIndex: number | null;
  nodeId: string | null;
}

export type HandoffPlannerAction =
  | {
      type: "spawn_threads";
      stage: HandoffStage;
      threads: HandoffSpawnThreadPlan[];
    }
  | {
      type: "run_host_stage0";
      stageKey: string;
      waveIndex: number;
      round: number;
    }
  | {
      type: "notify_parent";
      level: "info" | "warn" | "error";
      title: string;
      body: string;
    }
  | {
      type: "mark_status";
      stage?: HandoffStage;
      status?: HandoffPipelineStatus;
      fixRound?: number;
      currentWaveIndex?: number;
      waveTasks?: HandoffWaveTask[];
      error?: string | null;
    };

export interface HandoffPromptContext {
  task?: HandoffWaveTask;
  criticKind?: string;
  blockers?: readonly string[];
  error?: string;
  stage0Summary?: string;
}

const MISSING_STATUS_BLOCKER = "missing_structured_handoff_status";

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(value => value !== ""))];
}

function stripMarkdownFence(value: string): string {
  const trimmed = value.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i);
  return fenceMatch?.[1]?.trim() ?? trimmed;
}

function collectMarkerPayload(text: string, marker: string): string {
  const lines = text.split(/\r?\n/);
  const collected: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (!inside && line.trimStart().toUpperCase().startsWith(marker)) {
      inside = true;
      collected.push(line.trimStart().slice(marker.length).trim());
      continue;
    }
    if (inside && /^HANDOFF_[A-Z_]+\s*:/i.test(line.trimStart())) {
      break;
    }
    if (inside) {
      collected.push(line.trimEnd());
    }
  }
  return collected.join("\n").trim();
}

function parseJsonValue(raw: string): unknown | null {
  const candidate = stripMarkdownFence(raw);
  if (candidate === "") {
    return null;
  }
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return null;
  }
}

function parseStringArray(raw: string): string[] | null {
  const parsed = parseJsonValue(raw);
  if (!Array.isArray(parsed)) {
    return null;
  }
  const values: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") {
      return null;
    }
    values.push(item);
  }
  return uniqueStrings(values);
}

function parseBlockers(text: string): string[] {
  const raw = collectMarkerPayload(text, "HANDOFF_BLOCKERS:");
  if (raw === "" || /^none\.?$/i.test(raw) || raw === "[]") {
    return [];
  }
  const jsonArray = parseStringArray(raw);
  if (jsonArray !== null) {
    return jsonArray;
  }
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("```"));
  if (lines.length > 1) {
    return uniqueStrings(lines.map(line => line.replace(/^[-*]\s+/, "")));
  }
  return uniqueStrings([raw.replace(/^[-*]\s+/, "")]);
}

function parseWaveTasks(text: string): HandoffWaveTask[] {
  const raw = collectMarkerPayload(text, "HANDOFF_WAVE_TASKS:");
  if (raw === "") {
    return [];
  }
  const parsed = parseJsonValue(raw);
  const candidateArray = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { waveTasks?: unknown }).waveTasks)
      ? (parsed as { waveTasks: unknown[] }).waveTasks
      : null;
  if (candidateArray === null) {
    return [];
  }
  const tasks: HandoffWaveTask[] = [];
  for (const candidate of candidateArray) {
    const parsedTask = handoffWaveTaskSchema.safeParse(candidate);
    if (parsedTask.success) {
      tasks.push(parsedTask.data);
    }
  }
  return tasks;
}

export function extractStructuredHandoffVerdict(assistantText: string | null): StructuredHandoffVerdict {
  if (assistantText === null || assistantText.trim() === "") {
    return {
      status: "blocked",
      blockers: [MISSING_STATUS_BLOCKER],
      summary: null,
      waveTasks: [],
      mergeLane: null,
    };
  }
  const statusMatch = assistantText.match(/^HANDOFF_STATUS:\s*(pass|fail|blocked)\s*$/im);
  const summaryMatch = assistantText.match(/^HANDOFF_SUMMARY:\s*(.+?)\s*$/im);
  const laneMatch = assistantText.match(/^HANDOFF_LANE:\s*(green|yellow|red)\s*$/im);
  const explicitStatus = statusMatch?.[1]?.toLowerCase() as HandoffVerdictStatus | undefined;
  const blockers = parseBlockers(assistantText);
  const missingStatus = explicitStatus === undefined;
  return {
    status: explicitStatus ?? "blocked",
    blockers: missingStatus ? uniqueStrings([...blockers, MISSING_STATUS_BLOCKER]) : blockers,
    summary: summaryMatch?.[1]?.trim() ?? null,
    waveTasks: parseWaveTasks(assistantText),
    mergeLane: (laneMatch?.[1]?.toLowerCase() as HandoffMergeLane | undefined) ?? null,
  };
}

function normalizeOwnedPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

export function handoffOwnsPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const leftPath of left) {
    for (const rightPath of right) {
      const normalizedLeft = normalizeOwnedPath(leftPath);
      const normalizedRight = normalizeOwnedPath(rightPath);
      if (normalizedLeft === "" || normalizedRight === "") {
        continue;
      }
      if (
        normalizedLeft === normalizedRight ||
        normalizedLeft.startsWith(normalizedRight + "/") ||
        normalizedRight.startsWith(normalizedLeft + "/")
      ) {
        return true;
      }
    }
  }
  return false;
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
  const explicitPilot = waveTasks.find(task => task.isPilot === true);
  const barrierPilot = explicitPilot ?? (params.pilotFirstRequired ? waveTasks[0] : undefined);
  if (
    params.pilotFirstRequired &&
    barrierPilot !== undefined &&
    !completed.has(barrierPilot.nodeId)
  ) {
    if (running.has(barrierPilot.nodeId) || !dependenciesCompleted(barrierPilot)) {
      return [];
    }
    return [barrierPilot];
  }

  const selected: HandoffWaveTask[] = [];
  const runningTasks = waveTasks.filter(task => running.has(task.nodeId));
  for (const task of waveTasks) {
    if (selected.length >= capacity) {
      break;
    }
    if (completed.has(task.nodeId) || running.has(task.nodeId) || !dependenciesCompleted(task)) {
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

export function initialHandoffStageForRoute(routeKind: HandoffRouteKind): HandoffStage {
  return routeKind === "feature" ? "spec_architect" : "wave_exec";
}

export function handoffReviewCriticKindsForRoute(routeKind: HandoffRouteKind): string[] {
  if (routeKind === "feature") {
    return ["spec-critic", "code-critic", "security-critic"];
  }
  if (routeKind === "fix") {
    return ["code-critic", "spec-critic"];
  }
  if (routeKind === "docs") {
    return ["spec-critic"];
  }
  return [];
}

function hashText(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function stableHandoffThreadKey(pipelineId: string, stageKey: string): string {
  const material = pipelineId + ":" + stageKey;
  return "handoff-" + hashText(material, 2166136261) + hashText(material, 3762331603);
}

function defaultWaveTask(pipeline: HandoffPipelineRecord): HandoffWaveTask {
  return {
    nodeId: "main",
    title: pipeline.title,
    prompt: pipeline.goal,
    waveIndex: 0,
    ownsPaths: [],
    dependsOn: [],
    isPilot: true,
  };
}

function effectiveWaveTasks(pipeline: HandoffPipelineRecord): HandoffWaveTask[] {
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
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        errors.push("unknown dependency " + dependency + " for wave task " + task.nodeId);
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

function singletonStageKey(stage: HandoffStage, round = 0): string {
  if (stage === "stage0_verify" || stage === "review_fanout" || stage === "fixer" || stage === "merge_judge") {
    return stage + ":r" + String(round);
  }
  return stage;
}

function waveStageKey(task: HandoffWaveTask): string {
  return "wave_exec:w" + String(task.waveIndex) + ":" + task.nodeId;
}

function reviewStageKey(criticKind: string, round: number): string {
  return "review_fanout:r" + String(round) + ":" + criticKind;
}

function findStageThread(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): HandoffStageThreadRecord | null {
  return stageThreads.find(record => record.stageKey === stageKey) ?? null;
}

function overlayEventOutcome(
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffStageThreadRecord[] {
  if (
    event.type !== "thread.idle" &&
    event.type !== "thread.failed" &&
    event.type !== "thread.archived"
  ) {
    return [...stageThreads];
  }
  return stageThreads.map(record => {
    if (record.threadId !== event.threadId || record.status !== "running") {
      return record;
    }
    if (event.type === "thread.idle") {
      const verdict = extractStructuredHandoffVerdict(event.lastAssistantText);
      return {
        ...record,
        status: "completed" as const,
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: verdict.summary,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        error: null,
      };
    }
    return {
      ...record,
      status: event.type === "thread.failed" ? "failed" as const : "archived" as const,
      error: event.type === "thread.failed" ? event.error : "thread archived while running",
    };
  });
}

function makeSpawnAction(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  plans: Array<Omit<HandoffSpawnThreadPlan, "threadKey" | "prompt"> & { promptContext?: HandoffPromptContext }>,
): HandoffPlannerAction {
  return {
    type: "spawn_threads",
    stage,
    threads: plans.map(plan => ({
      ...plan,
      threadKey: stableHandoffThreadKey(pipeline.pipelineId, plan.stageKey),
      prompt: buildStagePrompt(stage, pipeline, plan.promptContext ?? {}),
    })),
  };
}

function spawnSingletonActions(
  pipeline: HandoffPipelineRecord,
  stage: HandoffStage,
  role: HandoffSpawnThreadPlan["role"],
  modelRole: string,
  round = 0,
  promptContext: HandoffPromptContext = {},
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey(stage, round);
  return [makeSpawnAction(stage, pipeline, [{
    stageKey,
    role,
    modelRole,
    title: pipeline.title + " — " + stage,
    waveIndex: null,
    nodeId: null,
    promptContext,
  }])];
}

function notifyAction(
  pipeline: HandoffPipelineRecord,
  level: "info" | "warn" | "error",
  title: string,
  body: string,
): HandoffPlannerAction {
  return {
    type: "notify_parent",
    level,
    title,
    body: "Run " + pipeline.runId + " — " + body,
  };
}

function failPipelineActions(
  pipeline: HandoffPipelineRecord,
  error: string,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "failed",
      status: "failed",
      error,
    },
    notifyAction(pipeline, "error", "Autonomous handoff failed", error),
  ];
}

function completePipelineActions(
  pipeline: HandoffPipelineRecord,
  summary: string,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "done",
      status: "completed",
      error: null,
    },
    notifyAction(pipeline, "info", "Autonomous handoff completed", summary),
  ];
}

function recordFailureReason(record: HandoffStageThreadRecord): string {
  return record.error ?? record.summary ?? "stage thread ended without a passing handoff verdict";
}

function waveWorkerRole(routeKind: HandoffRouteKind): HandoffSpawnThreadPlan["role"] {
  if (routeKind === "docs") {
    return "docs-writer";
  }
  if (routeKind === "research") {
    return "research-readonly";
  }
  return "code-worker";
}

function waveWorkerModelRole(routeKind: HandoffRouteKind): string {
  if (routeKind === "research") {
    return "pm-readonly";
  }
  return "code-worker";
}

function spawnWaveTasksAction(
  pipeline: HandoffPipelineRecord,
  tasks: readonly HandoffWaveTask[],
): HandoffPlannerAction {
  return makeSpawnAction("wave_exec", pipeline, tasks.map(task => ({
    stageKey: waveStageKey(task),
    role: waveWorkerRole(pipeline.routeKind),
    modelRole: waveWorkerModelRole(pipeline.routeKind),
    title: pipeline.title + " — " + task.title,
    waveIndex: task.waveIndex,
    nodeId: task.nodeId,
    promptContext: { task },
  })));
}

function spawnReviewFanoutActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[] = [],
): HandoffPlannerAction[] {
  const criticKinds = handoffReviewCriticKindsForRoute(pipeline.routeKind);
  return [
    { type: "mark_status", stage: "review_fanout" },
    makeSpawnAction("review_fanout", pipeline, criticKinds.map(criticKind => ({
      stageKey: reviewStageKey(criticKind, pipeline.fixRound),
      role: "critic" as const,
      modelRole: criticKind,
      title: pipeline.title + " — " + criticKind,
      waveIndex: null,
      nodeId: null,
      promptContext: { criticKind, blockers },
    }))),
  ];
}

function fixerModelRole(pipeline: HandoffPipelineRecord, round: number): string {
  return round >= pipeline.autoEscalateFailures ? "fixer-strong" : "fixer";
}

function spawnFixerActions(
  pipeline: HandoffPipelineRecord,
  round: number,
  blockers: readonly string[],
  error?: string,
  forceStrong = false,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "fixer",
      fixRound: round,
      error: null,
    },
    makeSpawnAction("fixer", { ...pipeline, fixRound: round }, [{
      stageKey: singletonStageKey("fixer", round),
      role: "code-worker",
      modelRole: forceStrong ? "fixer-strong" : fixerModelRole(pipeline, round),
      title: pipeline.title + " — fixer round " + String(round),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

function spawnMergeJudgeActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[] = [],
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "merge_judge" },
    makeSpawnAction("merge_judge", pipeline, [{
      stageKey: singletonStageKey("merge_judge", pipeline.fixRound),
      role: "critic",
      modelRole: "merge-judge",
      title: pipeline.title + " — merge judge",
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers },
    }]),
  ];
}

function runStage0Actions(pipeline: HandoffPipelineRecord): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "stage0_verify" },
    {
      type: "run_host_stage0",
      stageKey: singletonStageKey("stage0_verify", pipeline.fixRound),
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    },
  ];
}

function startWaveExecutionActions(
  pipeline: HandoffPipelineRecord,
  tasks: readonly HandoffWaveTask[],
): HandoffPlannerAction[] {
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid wave task graph: " + validationErrors.join("; "));
  }
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "no executable wave tasks were produced");
  }
  const firstWave = Math.min(...tasks.map(task => task.waveIndex));
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex: firstWave,
    completedNodeIds: [],
    runningNodeIds: [],
    maxParallelWorkers: pipeline.maxParallelWorkers,
    pilotFirstRequired: pipeline.pilotFirstRequired,
  });
  if (selected.length === 0) {
    return failPipelineActions(pipeline, "wave scheduler could not select an initial task");
  }
  return [
    {
      type: "mark_status",
      stage: "wave_exec",
      currentWaveIndex: firstWave,
      waveTasks: [...tasks],
    },
    spawnWaveTasksAction({ ...pipeline, currentWaveIndex: firstWave, waveTasks: [...tasks] }, selected),
  ];
}

function progressSpecArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, singletonStageKey("spec_architect"));
  if (record === null) {
    return spawnSingletonActions(pipeline, "spec_architect", "pm-readonly", "spec-architect");
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed" || record.verdict !== "pass") {
    return failPipelineActions(pipeline, "spec architect did not pass: " + recordFailureReason(record));
  }
  const tasks = record.waveTasks.length > 0 ? record.waveTasks : pipeline.waveTasks;
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "spec architect passed without emitting wave tasks");
  }
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid spec architect wave task graph: " + validationErrors.join("; "));
  }
  return [
    {
      type: "mark_status",
      stage: "plan_critic",
      waveTasks: [...tasks],
    },
    ...spawnSingletonActions(
      { ...pipeline, waveTasks: [...tasks] },
      "plan_critic",
      "critic",
      "plan-critic",
    ),
  ];
}

function progressPlanCritic(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, singletonStageKey("plan_critic"));
  if (record === null) {
    return spawnSingletonActions(pipeline, "plan_critic", "critic", "plan-critic");
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed" || record.verdict !== "pass") {
    return failPipelineActions(pipeline, "plan critic rejected the execution plan: " + recordFailureReason(record));
  }
  return startWaveExecutionActions(pipeline, effectiveWaveTasks(pipeline));
}

function completedPassNodeIds(
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  return stageThreads
    .filter(record =>
      record.stage === "wave_exec" &&
      record.status === "completed" &&
      record.verdict === "pass" &&
      record.nodeId !== null)
    .map(record => record.nodeId as string);
}

function runningWaveNodeIds(
  stageThreads: readonly HandoffStageThreadRecord[],
  waveIndex: number,
): string[] {
  return stageThreads
    .filter(record =>
      record.stage === "wave_exec" &&
      record.status === "running" &&
      record.waveIndex === waveIndex &&
      record.nodeId !== null)
    .map(record => record.nodeId as string);
}

function progressAfterWaveExecution(
  pipeline: HandoffPipelineRecord,
): HandoffPlannerAction[] {
  if (pipeline.routeKind === "research") {
    return completePipelineActions(pipeline, "research completed and reported to the parent thread");
  }
  if (pipeline.routeKind === "docs") {
    return spawnReviewFanoutActions(pipeline);
  }
  return runStage0Actions(pipeline);
}

function progressWaveExecution(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const tasks = effectiveWaveTasks(pipeline);
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid wave task graph: " + validationErrors.join("; "));
  }
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "no executable wave tasks are available");
  }
  const waveIndexes = [...new Set(tasks.map(task => task.waveIndex))].sort((left, right) => left - right);
  const currentWaveIndex = waveIndexes.includes(pipeline.currentWaveIndex)
    ? pipeline.currentWaveIndex
    : waveIndexes[0]!;
  const waveRecords = stageThreads.filter(record => record.stage === "wave_exec");
  const unsuccessful = waveRecords.find(record =>
    record.status === "failed" ||
    record.status === "archived" ||
    (record.status === "completed" && record.verdict !== "pass"));
  if (unsuccessful !== undefined) {
    return failPipelineActions(pipeline, "wave worker " + (unsuccessful.nodeId ?? unsuccessful.stageKey) + " did not pass: " + recordFailureReason(unsuccessful));
  }

  const completedNodeIds = completedPassNodeIds(stageThreads);
  const currentWaveTasks = tasks.filter(task => task.waveIndex === currentWaveIndex);
  const currentWaveComplete = currentWaveTasks.every(task => completedNodeIds.includes(task.nodeId));
  if (currentWaveComplete) {
    const nextWaveIndex = waveIndexes.find(waveIndex => waveIndex > currentWaveIndex);
    if (nextWaveIndex !== undefined) {
      const selectedNext = selectNextWaveTasksToDispatch({
        tasks,
        waveIndex: nextWaveIndex,
        completedNodeIds,
        runningNodeIds: [],
        maxParallelWorkers: pipeline.maxParallelWorkers,
        pilotFirstRequired: pipeline.pilotFirstRequired,
      });
      if (selectedNext.length === 0) {
        return failPipelineActions(pipeline, "wave scheduler could not start wave " + String(nextWaveIndex));
      }
      return [
        { type: "mark_status", currentWaveIndex: nextWaveIndex },
        spawnWaveTasksAction({ ...pipeline, currentWaveIndex: nextWaveIndex }, selectedNext),
      ];
    }
    return progressAfterWaveExecution(pipeline);
  }

  const runningNodeIds = runningWaveNodeIds(stageThreads, currentWaveIndex);
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex: currentWaveIndex,
    completedNodeIds,
    runningNodeIds,
    maxParallelWorkers: pipeline.maxParallelWorkers,
    pilotFirstRequired: pipeline.pilotFirstRequired,
  });
  if (selected.length > 0) {
    return [spawnWaveTasksAction(pipeline, selected)];
  }
  if (runningNodeIds.length > 0) {
    return [];
  }
  return failPipelineActions(pipeline, "wave scheduler made no progress in wave " + String(currentWaveIndex));
}

function collectReviewEvidence(
  stageThreads: readonly HandoffStageThreadRecord[],
  pipeline: HandoffPipelineRecord,
): { records: HandoffStageThreadRecord[]; blockers: string[]; clean: boolean } {
  const criticKinds = handoffReviewCriticKindsForRoute(pipeline.routeKind);
  const records = criticKinds
    .map(criticKind => findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound)))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const blockers: string[] = [];
  let clean = true;
  for (const record of records) {
    blockers.push(...record.blockers);
    if (record.verdict !== "pass" || record.blockers.length > 0) {
      clean = false;
      if (record.blockers.length === 0) {
        blockers.push(record.modelRole + " did not return a passing verdict");
      }
    }
  }
  return { records, blockers: uniqueStrings(blockers), clean };
}

function progressReviewFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const criticKinds = handoffReviewCriticKindsForRoute(pipeline.routeKind);
  if (criticKinds.length === 0) {
    return completePipelineActions(pipeline, "route completed without a review fanout");
  }
  const missingKinds = criticKinds.filter(criticKind =>
    findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound)) === null);
  if (missingKinds.length > 0) {
    return [makeSpawnAction("review_fanout", pipeline, missingKinds.map(criticKind => ({
      stageKey: reviewStageKey(criticKind, pipeline.fixRound),
      role: "critic" as const,
      modelRole: criticKind,
      title: pipeline.title + " — " + criticKind,
      waveIndex: null,
      nodeId: null,
      promptContext: { criticKind },
    })))];
  }
  const { records, blockers, clean } = collectReviewEvidence(stageThreads, pipeline);
  const failedRecord = records.find(record => record.status === "failed" || record.status === "archived");
  if (failedRecord !== undefined) {
    return failPipelineActions(pipeline, "review critic " + failedRecord.modelRole + " ended abnormally: " + recordFailureReason(failedRecord));
  }
  if (records.some(record => record.status === "running")) {
    return [];
  }
  if (pipeline.routeKind === "docs") {
    return spawnMergeJudgeActions(pipeline, blockers);
  }
  if (clean) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (pipeline.fixRound < pipeline.maxFixRounds) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, blockers);
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}

function progressStage0Verify(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("stage0_verify", pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (record === null && event.type !== "stage0.completed") {
    return [{
      type: "run_host_stage0",
      stageKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }

  let ok = record?.status === "completed" && record.verdict === "pass" && record.blockers.length === 0;
  let blockers = record?.blockers ?? [];
  let error = record?.error ?? undefined;
  if (event.type === "stage0.completed") {
    ok = event.ok && (event.blockers ?? []).length === 0 && event.error === undefined;
    blockers = event.blockers ?? [];
    error = event.error;
  }
  if (error !== undefined && error.startsWith("stage0_unavailable")) {
    return failPipelineActions(pipeline, error);
  }
  if (ok) {
    return spawnReviewFanoutActions(pipeline);
  }
  const effectiveBlockers = uniqueStrings([
    ...blockers,
    ...(error === undefined ? [] : [error]),
    ...(blockers.length === 0 && error === undefined ? ["Stage-0 verification did not pass"] : []),
  ]);
  if (pipeline.fixRound < pipeline.maxFixRounds) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, effectiveBlockers, error);
  }
  return spawnMergeJudgeActions(pipeline, effectiveBlockers);
}

function progressFixer(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("fixer", pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    return spawnFixerActions(pipeline, pipeline.fixRound, []);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "failed" || record.status === "archived") {
    if (pipeline.fixRound < pipeline.maxFixRounds) {
      return spawnFixerActions(pipeline, pipeline.fixRound + 1, record.blockers, recordFailureReason(record), true);
    }
    return failPipelineActions(pipeline, "fixer thread failed at the hard round cap: " + recordFailureReason(record));
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    return runStage0Actions(pipeline);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["fixer did not return a passing verdict"]),
  ]);
  if (pipeline.fixRound < pipeline.maxFixRounds) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, blockers, recordFailureReason(record));
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}

function derivedMergeLane(record: HandoffStageThreadRecord): HandoffMergeLane {
  if (record.mergeLane !== null) {
    return record.mergeLane;
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    return "green";
  }
  if (record.verdict === "blocked") {
    return "yellow";
  }
  return "red";
}

function progressMergeJudge(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("merge_judge", pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed") {
    return failPipelineActions(pipeline, "merge judge ended abnormally: " + recordFailureReason(record));
  }
  const lane = derivedMergeLane(record);
  if (lane === "green" && record.verdict === "pass" && record.blockers.length === 0 && pipeline.allowGreenAutoAdvance) {
    return completePipelineActions(pipeline, record.summary ?? "green merge verdict auto-advanced safely");
  }
  const laneSummary = record.summary ?? "merge judge requires a human decision";
  return [
    {
      type: "mark_status",
      status: "awaiting_human",
    },
    notifyAction(
      pipeline,
      lane === "red" ? "error" : "warn",
      "Autonomous handoff needs a human decision",
      lane + " merge verdict: " + laneSummary,
    ),
  ];
}

function progressPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffPlannerAction[] {
  switch (pipeline.stage) {
    case "spec_architect":
      return progressSpecArchitect(pipeline, stageThreads);
    case "plan_critic":
      return progressPlanCritic(pipeline, stageThreads);
    case "wave_exec":
      return progressWaveExecution(pipeline, stageThreads);
    case "stage0_verify":
      return progressStage0Verify(pipeline, stageThreads, event);
    case "review_fanout":
      return progressReviewFanout(pipeline, stageThreads);
    case "fixer":
      return progressFixer(pipeline, stageThreads);
    case "merge_judge":
      return progressMergeJudge(pipeline, stageThreads);
    case "tdd_lock":
      return failPipelineActions(pipeline, "tdd_lock is a contract stage but is not an autonomous handoff transition in v0.3.0");
    case "done":
    case "failed":
      return [];
  }
}

export function planNextHandoffTransition(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffPlannerAction[] {
  if (pipeline.status === "completed" || pipeline.status === "failed") {
    return [];
  }
  if (event.type === "manual.advance") {
    if (pipeline.status !== "awaiting_human") {
      return [];
    }
    return completePipelineActions(pipeline, "human operator advanced the merge decision");
  }
  if (pipeline.status === "awaiting_human" || pipeline.status === "paused") {
    if (event.type !== "manual.resume" || pipeline.status !== "paused") {
      return [];
    }
  }

  const overlaidThreads = overlayEventOutcome(stageThreads, event);
  if (event.type === "thread.failed" || event.type === "thread.archived") {
    const record = overlaidThreads.find(candidate =>
      candidate.pipelineId === pipeline.pipelineId && candidate.threadId === event.threadId) ?? null;
    if (record === null || record.stage !== pipeline.stage) {
      return [];
    }
    if (record.stage === "fixer" && pipeline.fixRound < pipeline.maxFixRounds) {
      const error = event.type === "thread.failed"
        ? event.error ?? "fixer thread failed"
        : "fixer thread archived while running";
      return spawnFixerActions(pipeline, pipeline.fixRound + 1, record.blockers, error, true);
    }
    const error = event.type === "thread.failed"
      ? event.error ?? "stage thread failed"
      : "stage thread archived while running";
    return failPipelineActions(pipeline, error);
  }

  return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event);
}

function blockerLines(blockers: readonly string[] | undefined): string[] {
  return blockers !== undefined && blockers.length > 0
    ? ["Known blockers:", ...blockers.map(blocker => "- " + blocker)]
    : [];
}

export function buildStagePrompt(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  context: HandoffPromptContext = {},
): string {
  const common = [
    "You are one isolated stage in an autonomous BB handoff pipeline.",
    "Pipeline title: " + pipeline.title,
    "Run ID: " + pipeline.runId,
    "Route: " + pipeline.routeKind,
    "Goal:",
    pipeline.goal,
    "Stay inside your assigned role and report evidence honestly. Do not claim unchecked work.",
    "End your final message with exactly these structured lines:",
    "HANDOFF_STATUS: pass|fail|blocked",
    "HANDOFF_SUMMARY: <one concise evidence-based sentence>",
    "HANDOFF_BLOCKERS: []",
    "If there are blockers, replace [] with a JSON array of concise blocker strings.",
  ];
  const qualityLoop: HandoffQualityLoopMode = pipeline.qualityLoopMode;
  const qualityLine = "Quality loop: " + qualityLoop + "; fix round cap: " + String(pipeline.maxFixRounds) + ".";

  if (stage === "spec_architect") {
    return [
      ...common,
      qualityLine,
      "Stage: spec architect. Read the goal and produce a minimal executable wave plan.",
      "Use disjoint ownsPaths for parallelizable coding tasks. Put integration or shared-path work in later waves.",
      "Mark exactly one first-wave task as isPilot when pilot-first execution is useful.",
      "After the three required lines, also emit:",
      "HANDOFF_WAVE_TASKS: [{\"nodeId\":\"task-1\",\"title\":\"...\",\"prompt\":\"...\",\"waveIndex\":0,\"ownsPaths\":[\"src/example\"],\"dependsOn\":[],\"isPilot\":true}]",
      "Every waveTasks item must include nodeId, title, prompt, waveIndex, ownsPaths, and dependsOn.",
    ].join("\n");
  }
  if (stage === "plan_critic") {
    return [
      ...common,
      qualityLine,
      "Stage: plan critic. Review the wave plan coldly before execution.",
      "Reject missing acceptance evidence, dependency cycles, overlapping parallel ownership, and unnecessary scope.",
      "Pass only when the plan is executable, right-sized, and testable.",
      "Planned wave tasks:",
      JSON.stringify(pipeline.waveTasks, null, 2),
    ].join("\n");
  }
  if (stage === "wave_exec") {
    const taskLines = context.task === undefined
      ? []
      : [
          "Assigned node: " + context.task.nodeId,
          "Assigned title: " + context.task.title,
          "Wave index: " + String(context.task.waveIndex),
          "Owned paths: " + (context.task.ownsPaths.length > 0 ? context.task.ownsPaths.join(", ") : "none declared"),
          "Dependencies: " + (context.task.dependsOn.length > 0 ? context.task.dependsOn.join(", ") : "none"),
          "Task instructions:",
          context.task.prompt,
        ];
    return [
      ...common,
      qualityLine,
      "Stage: wave execution worker. Complete only the assigned slice.",
      ...taskLines,
      pipeline.routeKind === "research"
        ? "This is read-only research: do not edit files or run mutating commands."
        : "Implement or write only inside the assigned ownership boundary and verify your slice as far as the environment allows.",
    ].join("\n");
  }
  if (stage === "stage0_verify") {
    return [
      ...common,
      qualityLine,
      "Stage: Stage-0 verification. Run the deterministic zero-LLM scratch-merge checks and report only observed results.",
    ].join("\n");
  }
  if (stage === "review_fanout") {
    return [
      ...common,
      qualityLine,
      "Stage: cold review critic (" + (context.criticKind ?? "unknown") + ").",
      "Verify the implementation against the goal, owned paths, tests, security invariants, and evidence. Do not edit files.",
      "Report blockers only when they are material and evidence-backed; use blocked when evidence is missing.",
      ...blockerLines(context.blockers),
    ].join("\n");
  }
  if (stage === "fixer") {
    return [
      ...common,
      qualityLine,
      "Stage: fixer round " + String(pipeline.fixRound) + ". Repair the smallest blocker-causing surface.",
      "Do not broaden scope, rewrite unaffected slices, or weaken tests to make the gate pass.",
      ...blockerLines(context.blockers),
      ...(context.error === undefined ? [] : ["Previous failure: " + context.error]),
    ].join("\n");
  }
  if (stage === "merge_judge") {
    return [
      ...common,
      qualityLine,
      "Stage: merge judge. Decide whether the accumulated evidence is safe to merge.",
      "Green means clean and safe for auto-advance; yellow means usable but needing human review; red means unsafe.",
      "Emit one additional structured line before HANDOFF_STATUS:",
      "HANDOFF_LANE: green|yellow|red",
      ...blockerLines(context.blockers),
    ].join("\n");
  }
  if (stage === "tdd_lock") {
    return [
      ...common,
      qualityLine,
      "Stage: TDD lock. Confirm that fail-first tests are red for the intended reason before implementation.",
    ].join("\n");
  }
  return [
    ...common,
    qualityLine,
    "Stage: terminal bookkeeping. Summarize the final pipeline state without inventing evidence.",
  ].join("\n");
}
