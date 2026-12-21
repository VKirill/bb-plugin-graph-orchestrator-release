import {
  handoffWaveTaskSchema,
  type HandoffMergeLane,
  type HandoffPipelineRecord,
  type HandoffPipelineStatus,
  type HandoffRouteKind,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffVerdictStatus,
  type HandoffWaveTask,
  type HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import {
  WORK_TYPE_PROFILES,
  buildHierarchicalStagePrompt,
  resolveCriticModelRolesForPipeline,
  resolveWorkerModelRoleForWorkType,
} from "./handoff-prompts";
import {
  classifyStage0Failure,
  filterAcceptedFindings,
} from "./autonomy-and-feedback";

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
  | {
      type: "content_ai_detect.completed";
      stageKey: string;
      score: number;
      threshold: number;
      passed: boolean;
      flags: string[];
      draftText: string;
    }
  | { type: "manual.resume" }
  | { type: "manual.advance" }
  | { type: "manual.retry" };

export interface HandoffSpawnThreadPlan {
  stageKey: string;
  threadKey: string;
  role: "pm-readonly" | "research-readonly" | "docs-writer" | "code-worker" | "critic";
  modelRole: string;
  title: string;
  prompt: string;
  waveIndex: number | null;
  nodeId: string | null;
  promptContext?: HandoffPromptContext;
  promptPipeline?: HandoffPipelineRecord;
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
      type: "run_content_ai_detect";
      stageKey: string;
      draftText: string;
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
  researchRay?: string;
  planRevisionRound?: number;
  blockers?: readonly string[];
  error?: string;
  stage0Summary?: string;
  upstreamStageThreads?: readonly HandoffStageThreadRecord[];
  projectContextSummary?: string;
}

export const MAX_PLAN_REVISION_ROUNDS = 2;

const MISSING_STATUS_BLOCKER = "missing_structured_handoff_status";

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(value => value !== ""))];
}

const HANDOFF_MARKER_LINE_RE =
  /^(?:[#>*`_\-\s]*)(HANDOFF_[A-Z_]+)(?:[*`]*)\s*(?::\s*(.*)|$)/i;

function stripMarkdownFence(value: string): string {
  const trimmed = value.trim();
  const exactFence = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i);
  if (exactFence?.[1] !== undefined) {
    return exactFence[1].trim();
  }
  const embeddedFence = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/i);
  if (embeddedFence?.[1] !== undefined) {
    return embeddedFence[1].trim();
  }
  return trimmed;
}

function collectMarkerPayload(text: string, marker: string): string {
  const targetKey = marker.replace(/:$/, "").trim().toUpperCase();
  const lines = text.split(/\r?\n/);
  const collected: string[] = [];
  let inside = false;
  for (const line of lines) {
    const markerMatch = line.trimStart().match(HANDOFF_MARKER_LINE_RE);
    const matchedKey = markerMatch?.[1]?.toUpperCase() ?? null;
    if (!inside && matchedKey === targetKey) {
      inside = true;
      const inlineRemainder = (markerMatch?.[2] ?? "").trim();
      if (inlineRemainder !== "") {
        collected.push(inlineRemainder);
      }
      continue;
    }
    if (inside && matchedKey !== null && matchedKey !== targetKey) {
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
  const firstWaveIndex = params.tasks.reduce(
    (min, task) => (task.waveIndex < min ? task.waveIndex : min),
    params.tasks[0]?.waveIndex ?? params.waveIndex,
  );
  const explicitPilot = waveTasks.find(task => task.isPilot === true);
  const barrierPilot = explicitPilot ??
    (params.pilotFirstRequired && params.waveIndex === firstWaveIndex ? waveTasks[0] : undefined);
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

function effectivePipelineWorkType(pipeline: HandoffPipelineRecord): HandoffWorkType {
  return pipeline.workType ?? "backend";
}

export const RESEARCH_FANOUT_RAYS = [
  "research-arch",
  "research-patterns",
  "research-deps",
] as const;

export type ResearchFanoutRay = (typeof RESEARCH_FANOUT_RAYS)[number];

export function initialHandoffStageForRoute(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType = "backend",
  parallelResearchEnabled = false,
): HandoffStage {
  if (workType === "content-post") {
    return "content_draft";
  }
  if (parallelResearchEnabled && (routeKind === "research" || routeKind === "feature")) {
    return "research_fanout";
  }
  return routeKind === "feature" ? "spec_architect" : "wave_exec";
}

export function handoffReviewCriticKindsForRoute(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType = "backend",
): string[] {
  return resolveCriticModelRolesForPipeline(routeKind, workType);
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
  if (
    stage === "stage0_verify" ||
    stage === "review_fanout" ||
    stage === "fixer" ||
    stage === "recovery_architect" ||
    stage === "merge_judge"
  ) {
    return stage + ":r" + String(round);
  }
  if ((stage === "spec_architect" || stage === "plan_critic") && round > 0) {
    return stage + ":r" + String(round);
  }
  return stage;
}

function parsePlanStageRound(stageKey: string, stage: "spec_architect" | "plan_critic"): number | null {
  if (stageKey === stage) {
    return 0;
  }
  const match = stageKey.match(new RegExp("^" + stage + ":r(\\d+)$"));
  if (match?.[1] === undefined) {
    return null;
  }
  return Number.parseInt(match[1], 10);
}

function latestPlanRevisionRound(stageThreads: readonly HandoffStageThreadRecord[]): number {
  let maxRound = 0;
  for (const record of stageThreads) {
    if (record.stage !== "spec_architect" && record.stage !== "plan_critic") {
      continue;
    }
    const parsed = parsePlanStageRound(record.stageKey, record.stage);
    if (parsed !== null && parsed > maxRound) {
      maxRound = parsed;
    }
  }
  return maxRound;
}

function waveStageKey(task: HandoffWaveTask): string {
  return "wave_exec:w" + String(task.waveIndex) + ":" + task.nodeId;
}

function reviewStageKey(criticKind: string, round: number): string {
  return "review_fanout:r" + String(round) + ":" + criticKind;
}

function researchStageKey(ray: string): string {
  return "research_fanout:" + ray;
}

function baseStageKeyOf(stageKey: string): string {
  return stageKey.replace(/:retry\d+$/, "");
}

function findStageThread(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): HandoffStageThreadRecord | null {
  const base = baseStageKeyOf(stageKey);
  let matched: HandoffStageThreadRecord | null = null;
  for (const record of stageThreads) {
    if (record.stageKey === base || record.stageKey.startsWith(base + ":retry")) {
      matched = record;
    }
  }
  return matched;
}

export type BlockerSeverityKind =
  | "actionable_blocker"
  | "advisory"
  | "missing_evidence"
  | "scope_decision";

const ADVISORY_BLOCKER_RE =
  /^\s*\[(?:advisory|nit|info|non-blocking|style)\]|(?:\b(?:non[- ]?blocking|advisory only|style only|cosmetic only|naming nit|minor nit|optional suggestion|minor formatting)\b)/i;

const MISSING_EVIDENCE_BLOCKER_RE =
  /\b(?:missing\s+(?:viewport|responsive|test|runtime|verification|browser)\s+evidence|not\s+(?:independently\s+)?(?:verified|re-?run)|no\s+(?:visual|screenshot|test)\s+receipt)\b/i;

const SCOPE_DECISION_BLOCKER_RE =
  /\b(?:outside\s+(?:every\s+task'?s\s+)?ownspaths|unrequested\s+scope\s+expansion|owner\s+must\s+approve|explicit\s+owner\s+approval)\b/i;

export function classifyBlockerSeverity(blocker: string): BlockerSeverityKind {
  const trimmed = blocker.trim();
  if (ADVISORY_BLOCKER_RE.test(trimmed)) {
    return "advisory";
  }
  if (SCOPE_DECISION_BLOCKER_RE.test(trimmed)) {
    return "scope_decision";
  }
  if (MISSING_EVIDENCE_BLOCKER_RE.test(trimmed)) {
    return "missing_evidence";
  }
  return "actionable_blocker";
}

const TRANSIENT_EXECUTION_ERROR_RE =
  /\b(?:429|502|503|504)\b|rate[- ]?limit|too many requests|overloaded|timed?\s*out|econnreset|etimedout|socket hang up|service unavailable|capacity/i;

export function isTransientExecutionError(error: string | null | undefined): boolean {
  if (error === null || error === undefined || error.trim() === "") {
    return false;
  }
  return TRANSIENT_EXECUTION_ERROR_RE.test(error);
}

const MAX_TRANSIENT_RETRIES_PER_STAGE = 2;

export function countLlmStageSpawns(
  stageThreads: readonly HandoffStageThreadRecord[],
): number {
  let count = 0;
  for (const record of stageThreads) {
    if (record.role !== "host") {
      count += 1;
    }
  }
  return count;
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
      const draftText =
        record.stage === "content_draft" ||
        record.stage === "content_revise" ||
        record.stage === "research_fanout"
          ? contentDraftTextBeforeStatus(event.lastAssistantText)
          : null;
      const boundedSummary =
        draftText !== null && draftText !== ""
          ? record.stage === "research_fanout"
            ? draftText.slice(0, 2800)
            : draftText
          : verdict.summary;
      return {
        ...record,
        status: "completed" as const,
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: boundedSummary,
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
      promptPipeline: pipeline,
    })),
  };
}

export interface HandoffTransitionRuntimeContext {
  projectContextSummary?: string;
  acceptedFindingIds?: ReadonlySet<string>;
  directQuickLoopDelivery?: boolean;
}

function stripInternalPromptMetadata(
  thread: HandoffSpawnThreadPlan,
): HandoffSpawnThreadPlan {
  const {
    promptContext: _promptContext,
    promptPipeline: _promptPipeline,
    ...publicThread
  } = thread;
  void _promptContext;
  void _promptPipeline;
  return publicThread;
}

function enrichSpawnActionsWithUpstreamContext(
  actions: readonly HandoffPlannerAction[],
  fallbackPipeline: HandoffPipelineRecord,
  upstreamStageThreads: readonly HandoffStageThreadRecord[],
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  return actions.map(action => {
    if (action.type !== "spawn_threads") {
      return action;
    }
    return {
      ...action,
      threads: action.threads.map(thread => {
        const promptPipeline = thread.promptPipeline ?? fallbackPipeline;
        const promptContext: HandoffPromptContext = {
          ...(thread.promptContext ?? {}),
          upstreamStageThreads,
          ...(runtimeContext.projectContextSummary === undefined
            ? {}
            : { projectContextSummary: runtimeContext.projectContextSummary }),
        };
        return {
          ...stripInternalPromptMetadata(thread),
          prompt: buildStagePrompt(action.stage, promptPipeline, promptContext),
        };
      }),
    };
  });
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
  const titleSuffix =
    (stage === "spec_architect" || stage === "plan_critic") && round > 0
      ? stage + " (rev " + String(round) + ")"
      : stage;
  return [makeSpawnAction(stage, pipeline, [{
    stageKey,
    role,
    modelRole,
    title: pipeline.title + " — " + titleSuffix,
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

function waveWorkerModelRole(routeKind: HandoffRouteKind, workType: HandoffWorkType): string {
  if (routeKind === "research") {
    return "pm-readonly";
  }
  return resolveWorkerModelRoleForWorkType(workType);
}

function spawnWaveTasksAction(
  pipeline: HandoffPipelineRecord,
  tasks: readonly HandoffWaveTask[],
): HandoffPlannerAction {
  return makeSpawnAction("wave_exec", pipeline, tasks.map(task => ({
    stageKey: waveStageKey(task),
    role: waveWorkerRole(pipeline.routeKind),
    modelRole: waveWorkerModelRole(pipeline.routeKind, task.workType ?? effectivePipelineWorkType(pipeline)),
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
  const criticKinds = effectiveReviewCriticKinds(pipeline);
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

export interface FixTierBudget {
  twoTier: boolean;
  coderAttempts: number;
  fixerAttempts: number;
  totalBudget: number;
}

export function resolveFixTierBudget(pipeline: HandoffPipelineRecord): FixTierBudget {
  if (pipeline.coderFixAttempts !== undefined || pipeline.fixerEscalationAttempts !== undefined) {
    const coderAttempts = Math.max(0, pipeline.coderFixAttempts ?? 0);
    const fixerAttempts = Math.max(0, pipeline.fixerEscalationAttempts ?? 0);
    return {
      twoTier: true,
      coderAttempts,
      fixerAttempts,
      totalBudget: coderAttempts + fixerAttempts,
    };
  }
  return {
    twoTier: false,
    coderAttempts: 0,
    fixerAttempts: pipeline.maxFixRounds,
    totalBudget: pipeline.maxFixRounds,
  };
}

function fixerModelRole(pipeline: HandoffPipelineRecord, round: number): string {
  const budget = resolveFixTierBudget(pipeline);
  if (budget.twoTier) {
    if (round <= budget.coderAttempts) {
      return waveWorkerModelRole(pipeline.routeKind, effectivePipelineWorkType(pipeline));
    }
    return "fixer";
  }
  return round >= pipeline.autoEscalateFailures ? "fixer-strong" : "fixer";
}

function fixerStageTitle(pipeline: HandoffPipelineRecord, round: number, forceStrong: boolean): string {
  const budget = resolveFixTierBudget(pipeline);
  if (budget.twoTier && !forceStrong) {
    if (round <= budget.coderAttempts) {
      return pipeline.title + " — coder fix " + String(round) + "/" + String(budget.coderAttempts);
    }
    const escalatedRound = round - budget.coderAttempts;
    return (
      pipeline.title +
      " — fixer escalation " +
      String(escalatedRound) +
      "/" +
      String(Math.max(1, budget.fixerAttempts))
    );
  }
  return pipeline.title + " — fixer round " + String(round);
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
      title: fixerStageTitle(pipeline, round, forceStrong),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

function spawnRecoveryArchitectActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[],
  error?: string,
): HandoffPlannerAction[] {
  const recoveryRound = pipeline.fixRound + 1;
  return [
    {
      type: "mark_status",
      stage: "recovery_architect",
      fixRound: recoveryRound,
      error: null,
    },
    makeSpawnAction("recovery_architect", { ...pipeline, fixRound: recoveryRound }, [{
      stageKey: singletonStageKey("recovery_architect", recoveryRound),
      role: "code-worker",
      modelRole: "spec-architect",
      title: pipeline.title + " — recovery architect",
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
    notifyAction(
      pipeline,
      "info",
      "Loop detected — Recovery Architect stepped in",
      "Repeated blockers detected (" + blockers.slice(0, 2).join("; ") + "). Spawning fresh-context Recovery Architect to break the loop.",
    ),
  ];
}

function normalizeBlockerFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b\d+\b/g, "#")
    .replace(/[^a-zа-яё0-9]+/giu, " ")
    .trim()
    .slice(0, 90);
}

function blockerContentTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-zа-яё0-9._/-]+/giu, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !/^\d+$/.test(token));
  return new Set(words);
}

function extractBlockerFileRefs(text: string): Set<string> {
  const matches = text.match(/[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|py|json|md|sql|yaml|yml)\b/gi) ?? [];
  return new Set(matches.map((m) => m.toLowerCase()));
}

function blockersMatchSemantically(a: string, b: string): boolean {
  const fpA = normalizeBlockerFingerprint(a);
  const fpB = normalizeBlockerFingerprint(b);
  if (fpA.length >= 8 && fpA === fpB) {
    return true;
  }
  const tokensA = blockerContentTokens(a);
  const tokensB = blockerContentTokens(b);
  if (tokensA.size < 2 || tokensB.size < 2) {
    return false;
  }
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      shared += 1;
    }
  }
  const union = tokensA.size + tokensB.size - shared;
  if (union > 0 && shared / union >= 0.5) {
    return true;
  }
  const filesA = extractBlockerFileRefs(a);
  const filesB = extractBlockerFileRefs(b);
  if (filesA.size > 0 && filesB.size > 0) {
    for (const file of filesA) {
      if (filesB.has(file) && shared >= 3) {
        return true;
      }
    }
  }
  return false;
}

export function detectRepeatedBlockerLoop(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentBlockers: readonly string[],
  currentRound: number,
): boolean {
  if (currentRound < 1 || currentBlockers.length === 0) {
    return false;
  }
  const candidates = currentBlockers.filter((b) => normalizeBlockerFingerprint(b).length >= 8);
  if (candidates.length === 0) {
    return false;
  }
  for (const record of stageThreads) {
    if (
      record.stage !== "review_fanout" &&
      record.stage !== "stage0_verify" &&
      record.stage !== "fixer"
    ) {
      continue;
    }
    const roundMatch = record.stageKey.match(/:r(\d+)/);
    const recordRound = roundMatch?.[1] === undefined ? 0 : Number.parseInt(roundMatch[1], 10);
    if (recordRound >= currentRound) {
      continue;
    }
    for (const priorBlocker of record.blockers) {
      if (normalizeBlockerFingerprint(priorBlocker).length < 8) {
        continue;
      }
      if (candidates.some((current) => blockersMatchSemantically(current, priorBlocker))) {
        return true;
      }
    }
  }
  return false;
}

const MAX_TOTAL_STAGE_SPAWNS = 48;

function canSpawnRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[],
  currentRound: number,
): boolean {
  if (countLlmStageSpawns(stageThreads) >= MAX_TOTAL_STAGE_SPAWNS) {
    return false;
  }
  if (stageThreads.some((record) => record.stage === "recovery_architect")) {
    return false;
  }
  const budget = resolveFixTierBudget(pipeline);
  if (budget.twoTier && budget.fixerAttempts > 0 && currentRound <= budget.coderAttempts) {
    return false;
  }
  return detectRepeatedBlockerLoop(stageThreads, blockers, currentRound);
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

const RESEARCH_RAY_TITLES: Readonly<Record<ResearchFanoutRay, string>> = {
  "research-arch": "research · architecture & modules",
  "research-patterns": "research · patterns & conventions",
  "research-deps": "research · dependencies & risks",
};

function spawnResearchFanoutActions(
  pipeline: HandoffPipelineRecord,
  rays: readonly ResearchFanoutRay[],
): HandoffPlannerAction[] {
  return [
    makeSpawnAction("research_fanout", pipeline, rays.map((ray) => ({
      stageKey: researchStageKey(ray),
      role: "research-readonly" as const,
      modelRole: ray,
      title: pipeline.title + " — " + RESEARCH_RAY_TITLES[ray],
      waveIndex: null,
      nodeId: null,
      promptContext: { researchRay: ray },
    }))),
  ];
}

function progressResearchFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const missingRays = RESEARCH_FANOUT_RAYS.filter(
    (ray) => findStageThread(stageThreads, researchStageKey(ray)) === null,
  );
  if (missingRays.length > 0) {
    return spawnResearchFanoutActions(pipeline, missingRays);
  }
  const records = RESEARCH_FANOUT_RAYS
    .map((ray) => findStageThread(stageThreads, researchStageKey(ray)))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  if (records.some((record) => record.status === "running")) {
    return [];
  }
  const passingCount = records.filter(
    (record) => record.status === "completed" && record.verdict === "pass",
  ).length;
  if (passingCount === 0) {
    const reasons = records.map((record) => record.modelRole + ": " + recordFailureReason(record));
    return failPipelineActions(
      pipeline,
      "all 3 parallel research rays failed: " + reasons.join("; "),
    );
  }
  if (pipeline.routeKind === "feature") {
    return [
      { type: "mark_status", stage: "spec_architect" },
      ...spawnSingletonActions(pipeline, "spec_architect", "pm-readonly", "spec-architect"),
    ];
  }
  const synthesisTask: HandoffWaveTask = {
    nodeId: "research-synthesis",
    title: "Synthesize 3-ray research",
    prompt:
      "Synthesize the 3 independent research reports (research-arch, research-patterns, research-deps) from <handoff_context> into one concise, de-duplicated, evidence-backed report answering the Goal. Clearly state: (1) Verified findings with file/source citations, (2) Contradictions or remaining unknowns, and (3) Concrete recommended next step.",
    waveIndex: 0,
    ownsPaths: [],
    dependsOn: [],
    isPilot: true,
    workType: "research-docs",
  };
  return startWaveExecutionActions(pipeline, [synthesisTask]);
}

function progressSpecArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const round = latestPlanRevisionRound(stageThreads);
  const record = findStageThread(stageThreads, singletonStageKey("spec_architect", round));
  if (record === null) {
    const prevCritic = round > 0
      ? findStageThread(stageThreads, singletonStageKey("plan_critic", round - 1))
      : null;
    return spawnSingletonActions(
      pipeline,
      "spec_architect",
      "pm-readonly",
      "spec-architect",
      round,
      {
        ...(round > 0 ? { planRevisionRound: round } : {}),
        ...(prevCritic !== null && prevCritic.blockers.length > 0 ? { blockers: prevCritic.blockers } : {}),
      },
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "blocked") {
    const blockers = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
    return [
      {
        type: "mark_status",
        stage: "spec_architect",
        status: "awaiting_human",
        error: null,
      },
      notifyAction(
        pipeline,
        "warn",
        "Spec architect needs a human decision",
        "Spec architect paused with blockers: " + blockers.slice(0, 4).join("; ") + ". Reply or click Retry/Advance.",
      ),
    ];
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
  const prevCritic = round > 0
    ? findStageThread(stageThreads, singletonStageKey("plan_critic", round - 1))
    : null;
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
      round,
      {
        ...(round > 0 ? { planRevisionRound: round } : {}),
        ...(prevCritic !== null && prevCritic.blockers.length > 0 ? { blockers: prevCritic.blockers } : {}),
      },
    ),
  ];
}

function progressPlanCritic(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const round = latestPlanRevisionRound(stageThreads);
  const record = findStageThread(stageThreads, singletonStageKey("plan_critic", round));
  if (record === null) {
    const prevCritic = round > 0
      ? findStageThread(stageThreads, singletonStageKey("plan_critic", round - 1))
      : null;
    return spawnSingletonActions(
      pipeline,
      "plan_critic",
      "critic",
      "plan-critic",
      round,
      {
        ...(round > 0 ? { planRevisionRound: round } : {}),
        ...(prevCritic !== null && prevCritic.blockers.length > 0 ? { blockers: prevCritic.blockers } : {}),
      },
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass") {
    return startWaveExecutionActions(pipeline, effectiveWaveTasks(pipeline));
  }
  const currentBlockers =
    record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  const prevCritic = round > 0
    ? findStageThread(stageThreads, singletonStageKey("plan_critic", round - 1))
    : null;
  const prevCount = prevCritic !== null
    ? Math.max(1, prevCritic.blockers.length)
    : Number.POSITIVE_INFINITY;
  const stalled = round > 0 && currentBlockers.length >= prevCount;
  if (round < MAX_PLAN_REVISION_ROUNDS && !stalled) {
    const nextRound = round + 1;
    return [
      {
        type: "mark_status",
        stage: "spec_architect",
        error: null,
      },
      ...spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          blockers: currentBlockers,
        },
      ),
    ];
  }
  const stallNote = stalled
    ? "Plan revision loop stalled (blocker count did not decrease: " +
      String(prevCount) + " -> " + String(currentBlockers.length) + "). "
    : "Plan revision cap (" + String(MAX_PLAN_REVISION_ROUNDS) + ") reached. ";
  return [
    {
      type: "mark_status",
      stage: "plan_critic",
      status: "awaiting_human",
      error: null,
    },
    notifyAction(
      pipeline,
      "warn",
      "Plan needs a quick human decision (proceed or adjust)",
      stallNote +
        "Remaining plan critic notes: " +
        currentBlockers.slice(0, 4).join("; ") +
        ". Click Advance / Продолжить to execute the current plan as-is, or adjust the scope.",
    ),
  ];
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
  if (
    pipeline.routeKind === "docs" ||
    !WORK_TYPE_PROFILES[effectivePipelineWorkType(pipeline)].requiresStage0Build
  ) {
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
  // Keep only the latest attempt per nodeId so transient retries supersede earlier failed runs.
  const latestWaveRecordByNode = new Map<string, HandoffStageThreadRecord>();
  for (const record of waveRecords) {
    const key = record.nodeId ?? baseStageKeyOf(record.stageKey);
    latestWaveRecordByNode.set(key, record);
  }
  const latestWaveRecords = [...latestWaveRecordByNode.values()];
  const runningNodeIds = runningWaveNodeIds(stageThreads, currentWaveIndex);
  const archivedRecord = latestWaveRecords.find(record => record.status === "archived");
  if (archivedRecord !== undefined) {
    return failPipelineActions(
      pipeline,
      "wave worker " + (archivedRecord.nodeId ?? archivedRecord.stageKey) + " did not pass: " + recordFailureReason(archivedRecord),
    );
  }
  const blockedRecord = latestWaveRecords.find(record =>
    record.status === "completed" && record.verdict === "blocked");
  if (blockedRecord !== undefined) {
    if (runningNodeIds.length > 0) {
      return [];
    }
    const blockers = blockedRecord.blockers.length > 0
      ? blockedRecord.blockers
      : [recordFailureReason(blockedRecord)];
    // Auto-recover once when a worker finished cleanly but forgot the structured HANDOFF_STATUS footer.
    const onlyMissingStatus =
      blockers.length === 1 && blockers[0] === MISSING_STATUS_BLOCKER;
    const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
    if (
      onlyMissingStatus &&
      pipeline.fixRound === 0 &&
      pipeline.fixRound < fixBudget &&
      countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS
    ) {
      return spawnFixerActions(
        pipeline,
        pipeline.fixRound + 1,
        ["Worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " completed without emitting the required HANDOFF_STATUS footer; verify its workspace diff and report structured verification evidence."],
        MISSING_STATUS_BLOCKER,
      );
    }
    return [
      {
        type: "mark_status",
        stage: "wave_exec",
        status: "awaiting_human",
        error: null,
      },
      notifyAction(
        pipeline,
        "warn",
        "Wave task needs a human decision before continuing",
        "Wave worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) +
          " reported blocked: " + blockers.slice(0, 3).join("; ") +
          ". Click Advance / Продолжить к проверке to send the work to Stage-0 & cold review.",
      ),
    ];
  }
  const failedWaveRecord = latestWaveRecords.find(record =>
    record.status === "failed" ||
    (record.status === "completed" && record.verdict === "fail"));
  if (failedWaveRecord !== undefined) {
    if (runningNodeIds.length > 0) {
      return [];
    }
    const blockers = uniqueStrings([
      ...failedWaveRecord.blockers,
      ...(failedWaveRecord.blockers.length === 0
        ? ["wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " failed: " + recordFailureReason(failedWaveRecord)]
        : []),
    ]);
    const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
    if (
      failedWaveRecord.status === "completed" &&
      pipeline.fixRound < fixBudget &&
      countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS
    ) {
      return spawnFixerActions(pipeline, pipeline.fixRound + 1, blockers, recordFailureReason(failedWaveRecord));
    }
    return failPipelineActions(
      pipeline,
      "wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " did not pass: " + recordFailureReason(failedWaveRecord),
    );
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

function effectiveReviewCriticKinds(pipeline: HandoffPipelineRecord): string[] {
  const workType = effectivePipelineWorkType(pipeline);
  // Two-Way Door Quick-Loop (ADR-006): low-risk small reversible fixes run a single focused critic
  // instead of a multi-critic fan-out while preserving Stage-0 and Merge Judge safety checks.
  if (pipeline.quickLoopEligible === true && pipeline.routeKind === "fix") {
    return workType === "frontend-design" ? ["visual-critic"] : ["code-critic"];
  }
  return handoffReviewCriticKindsForRoute(pipeline.routeKind, workType);
}

function collectReviewEvidence(
  stageThreads: readonly HandoffStageThreadRecord[],
  pipeline: HandoffPipelineRecord,
  acceptedFindingIds?: ReadonlySet<string>,
): { records: HandoffStageThreadRecord[]; blockers: string[]; advisories: string[]; suppressed: string[]; clean: boolean } {
  const criticKinds = effectiveReviewCriticKinds(pipeline);
  const records = criticKinds
    .map(criticKind => findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound)))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const blockers: string[] = [];
  const advisories: string[] = [];
  const suppressed: string[] = [];
  let clean = true;
  for (const record of records) {
    const filtered = filterAcceptedFindings(record.blockers, acceptedFindingIds);
    suppressed.push(...filtered.suppressed);
    const actionableForRecord: string[] = [];
    for (const item of filtered.remaining) {
      if (record.verdict === "pass" && classifyBlockerSeverity(item) === "advisory") {
        advisories.push(item);
      } else {
        actionableForRecord.push(item);
        blockers.push(item);
      }
    }
    const onlySuppressedFailures =
      record.verdict !== "pass" &&
      record.blockers.length > 0 &&
      filtered.remaining.length === 0 &&
      filtered.suppressed.length > 0;
    if (!onlySuppressedFailures && (record.verdict !== "pass" || actionableForRecord.length > 0)) {
      clean = false;
      if (actionableForRecord.length === 0) {
        blockers.push(record.modelRole + " did not return a passing verdict");
      }
    }
  }
  return {
    records,
    blockers: uniqueStrings(blockers),
    advisories: uniqueStrings(advisories),
    suppressed: uniqueStrings(suppressed),
    clean,
  };
}

function progressReviewFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffPlannerAction[] {
  const criticKinds = effectiveReviewCriticKinds(pipeline);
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
  const { records, blockers, clean } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  if (records.some(record => record.status === "running")) {
    return [];
  }
  const failedRecords = records.filter(record => record.status === "failed" || record.status === "archived");
  if (failedRecords.length > 0 && failedRecords.length === records.length) {
    const firstFailed = failedRecords[0]!;
    return failPipelineActions(pipeline, "review critic " + firstFailed.modelRole + " ended abnormally: " + recordFailureReason(firstFailed));
  }
  if (failedRecords.length > 0) {
    const degradedBlockers = uniqueStrings([
      ...blockers,
      ...failedRecords.map(r => r.modelRole + " review unavailable: " + recordFailureReason(r)),
    ]);
    return spawnMergeJudgeActions(pipeline, degradedBlockers);
  }
  if (pipeline.routeKind === "docs") {
    return spawnMergeJudgeActions(pipeline, blockers);
  }
  if (clean) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, pipeline.fixRound)) {
    return spawnRecoveryArchitectActions(pipeline, blockers);
  }
  const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
  if (pipeline.fixRound < fixBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, blockers);
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}

function progressStage0Verify(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  directQuickLoopDelivery = false,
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
    if (
      directQuickLoopDelivery &&
      pipeline.quickLoopEligible === true &&
      pipeline.routeKind === "fix" &&
      pipeline.allowGreenAutoAdvance
    ) {
      return completePipelineActions(
        pipeline,
        "Earned two-way-door quick-loop passed Stage-0 cleanly; delivered without redundant review ceremony.",
      );
    }
    return spawnReviewFanoutActions(pipeline);
  }
  const effectiveBlockers = uniqueStrings([
    ...blockers,
    ...(error === undefined ? [] : [error]),
    ...(blockers.length === 0 && error === undefined ? ["Stage-0 verification did not pass"] : []),
  ]);
  // CI Failure Classifier (ADR-006 / Sonar Gitar): auto-retry flaky Stage-0 once before waking a fixer.
  const failureKind = classifyStage0Failure(effectiveBlockers, error);
  const retryKey = stageKey + ":retry1";
  const alreadyRetriedStage0 = stageThreads.some((r) => r.stageKey === retryKey);
  if (failureKind === "flaky_test" && !alreadyRetriedStage0) {
    return [{
      type: "run_host_stage0",
      stageKey: retryKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, effectiveBlockers, pipeline.fixRound)) {
    return spawnRecoveryArchitectActions(pipeline, effectiveBlockers, error);
  }
  const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
  if (pipeline.fixRound < fixBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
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
  const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
  if (record.status === "failed" || record.status === "archived") {
    if (pipeline.fixRound < fixBudget) {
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
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, pipeline.fixRound)) {
    return spawnRecoveryArchitectActions(pipeline, blockers, recordFailureReason(record));
  }
  if (pipeline.fixRound < fixBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, blockers, recordFailureReason(record));
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}

function progressRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("recovery_architect", pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    return spawnRecoveryArchitectActions(pipeline, []);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass" && record.blockers.length === 0) {
    return runStage0Actions(pipeline);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["recovery architect could not resolve automatically: " + recordFailureReason(record)]),
  ]);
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
  acceptedFindingIds?: ReadonlySet<string>,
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
  const currentRoundReview = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const hasUnresolvedCriticBlockers =
    currentRoundReview.records.length > 0 && !currentRoundReview.clean;
  if (
    lane === "green" &&
    record.verdict === "pass" &&
    record.blockers.length === 0 &&
    !hasUnresolvedCriticBlockers &&
    pipeline.allowGreenAutoAdvance
  ) {
    return completePipelineActions(pipeline, record.summary ?? "green merge verdict auto-advanced safely");
  }
  const laneSummary = hasUnresolvedCriticBlockers && lane === "green"
    ? "judge returned green, but same-round review critics still have unresolved blockers: " +
      currentRoundReview.blockers.slice(0, 3).join("; ")
    : (record.summary ?? "merge judge requires a human decision");
  return [
    {
      type: "mark_status",
      status: "awaiting_human",
    },
    notifyAction(
      pipeline,
      lane === "red" || hasUnresolvedCriticBlockers ? "error" : "warn",
      "Autonomous handoff needs a human decision",
      (hasUnresolvedCriticBlockers && lane === "green" ? "yellow (safety override)" : lane) +
        " merge verdict: " + laneSummary,
    ),
  ];
}

function contentVoiceReviewStageKey(round: number): string {
  return "content_voice_review:r" + String(round);
}

function contentReviseStageKey(round: number): string {
  return "content_revise:r" + String(round);
}

function contentAiDetectStageKey(round: number): string {
  return "content_ai_detect:r" + String(round);
}

function contentDraftTextBeforeStatus(text: string | null): string {
  if (text === null) {
    return "";
  }
  const statusMatch = text.match(/^HANDOFF_STATUS:\s*(pass|fail|blocked)\s*$/im);
  const endIndex = statusMatch?.index ?? text.length;
  return text.slice(0, endIndex).trim();
}

function latestContentDraftText(
  stageThreads: readonly HandoffStageThreadRecord[],
  event?: HandoffPlannerEvent,
): string {
  if (event !== undefined && event.type === "thread.idle") {
    const eventRecord = stageThreads.find(record => record.threadId === event.threadId) ?? null;
    if (
      eventRecord !== null &&
      (eventRecord.stage === "content_draft" || eventRecord.stage === "content_revise")
    ) {
      const eventDraft = contentDraftTextBeforeStatus(event.lastAssistantText);
      if (eventDraft !== "") {
        return eventDraft;
      }
    }
  }
  let latest: HandoffStageThreadRecord | null = null;
  for (const record of stageThreads) {
    if (
      (record.stage === "content_draft" || record.stage === "content_revise") &&
      record.status === "completed" &&
      record.summary !== null &&
      record.summary.trim() !== "" &&
      (latest === null || (record.completedAt ?? record.createdAt) >= (latest.completedAt ?? latest.createdAt))
    ) {
      latest = record;
    }
  }
  return latest?.summary?.trim() ?? "";
}

function singleLinePreview(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) {
    return compact;
  }
  return compact.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function spawnContentVoiceReviewActions(
  pipeline: HandoffPipelineRecord,
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "content_voice_review" },
    makeSpawnAction("content_voice_review", pipeline, [{
      stageKey: contentVoiceReviewStageKey(pipeline.fixRound),
      role: "critic",
      modelRole: "content-editor",
      title: pipeline.title + " — content voice review",
      waveIndex: null,
      nodeId: null,
    }]),
  ];
}

function spawnContentReviseActions(
  pipeline: HandoffPipelineRecord,
  round: number,
  blockers: readonly string[],
): HandoffPlannerAction[] {
  const roundedPipeline = { ...pipeline, fixRound: round };
  return [
    {
      type: "mark_status",
      stage: "content_revise",
      fixRound: round,
      error: null,
    },
    makeSpawnAction("content_revise", roundedPipeline, [{
      stageKey: contentReviseStageKey(round),
      role: "docs-writer",
      modelRole: "content-writer",
      title: pipeline.title + " — content revise round " + String(round),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers },
    }]),
  ];
}

function runContentAiDetectActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "content_ai_detect" },
    {
      type: "run_content_ai_detect",
      stageKey: contentAiDetectStageKey(pipeline.fixRound),
      draftText: latestContentDraftText(stageThreads),
    },
  ];
}

function progressContentDraft(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, singletonStageKey("content_draft"));
  if (record === null) {
    return spawnSingletonActions(pipeline, "content_draft", "docs-writer", "content-writer");
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed" || record.verdict !== "pass") {
    return failPipelineActions(pipeline, "content draft did not pass: " + recordFailureReason(record));
  }
  return spawnContentVoiceReviewActions(pipeline);
}

function contentVoiceBlockers(record: HandoffStageThreadRecord): string[] {
  if (record.blockers.length > 0) {
    return record.blockers;
  }
  if (record.verdict !== "pass") {
    return ["content voice review did not return a passing verdict"];
  }
  return [];
}

function progressContentVoiceReview(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, contentVoiceReviewStageKey(pipeline.fixRound));
  if (record === null) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed") {
    return failPipelineActions(pipeline, "content voice review ended abnormally: " + recordFailureReason(record));
  }
  const blockers = contentVoiceBlockers(record);
  if (blockers.length > 0 && pipeline.fixRound < pipeline.maxFixRounds) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, blockers);
  }
  return runContentAiDetectActions(pipeline, stageThreads);
}

function latestContentFeedbackBlockers(
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  for (let index = stageThreads.length - 1; index >= 0; index -= 1) {
    const record = stageThreads[index]!;
    if (
      (record.stage === "content_voice_review" || record.stage === "content_ai_detect") &&
      record.blockers.length > 0
    ) {
      return record.blockers;
    }
  }
  return [];
}

function progressContentRevise(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, contentReviseStageKey(pipeline.fixRound));
  if (record === null) {
    return spawnContentReviseActions(
      pipeline,
      pipeline.fixRound,
      latestContentFeedbackBlockers(stageThreads),
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed") {
    return failPipelineActions(pipeline, "content revise ended abnormally: " + recordFailureReason(record));
  }
  return spawnContentVoiceReviewActions(pipeline);
}

interface ContentAiDetectOutcome {
  score: number;
  threshold: number;
  passed: boolean;
  flags: string[];
  draftText: string;
}

function parseAiDetectScore(summary: string | null): { score: number; threshold: number } {
  const match = summary?.match(/AI-slop score (\d+)\/100 \(threshold (\d+)\)/);
  return {
    score: match?.[1] === undefined ? 100 : Number.parseInt(match[1], 10),
    threshold: match?.[2] === undefined ? 35 : Number.parseInt(match[2], 10),
  };
}

function contentAiDetectOutcome(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): { outcome: ContentAiDetectOutcome | null; record: HandoffStageThreadRecord | null } {
  const stageKey = contentAiDetectStageKey(pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (event.type === "content_ai_detect.completed" && event.stageKey === stageKey) {
    return {
      outcome: {
        score: event.score,
        threshold: event.threshold,
        passed: event.passed,
        flags: event.flags,
        draftText: event.draftText,
      },
      record,
    };
  }
  if (record === null || record.status !== "completed") {
    return { outcome: null, record };
  }
  const parsed = parseAiDetectScore(record.summary);
  return {
    outcome: {
      score: parsed.score,
      threshold: parsed.threshold,
      passed: record.verdict === "pass",
      flags: record.blockers,
      draftText: latestContentDraftText(stageThreads),
    },
    record,
  };
}

function progressContentAiDetect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffPlannerAction[] {
  const stageKey = contentAiDetectStageKey(pipeline.fixRound);
  const { outcome, record } = contentAiDetectOutcome(pipeline, stageThreads, event);
  if (outcome === null) {
    if (record !== null && record.status === "running") {
      return [];
    }
    return [{
      type: "run_content_ai_detect",
      stageKey,
      draftText: latestContentDraftText(stageThreads),
    }];
  }
  const scoreText = "AI-slop score " + String(outcome.score) + "/100 (threshold " + String(outcome.threshold) + ")";
  if (outcome.passed) {
    const voiceRecord = findStageThread(stageThreads, contentVoiceReviewStageKey(pipeline.fixRound));
    const unresolvedVoiceBlockers = voiceRecord === null ? [] : contentVoiceBlockers(voiceRecord);
    if (unresolvedVoiceBlockers.length > 0) {
      return [
        {
          type: "mark_status",
          status: "awaiting_human",
        },
        notifyAction(
          pipeline,
          "warn",
          "Content post passed AI-Detect, but editorial review still has unresolved notes",
          scoreText + "; remaining voice-review blockers after max revision rounds: " + unresolvedVoiceBlockers.join("; "),
        ),
      ];
    }
    const draftPreview = singleLinePreview(outcome.draftText, 500);
    return completePipelineActions(
      pipeline,
      "content post is ready to publish; " + scoreText +
        (draftPreview === "" ? "" : ". Ready draft: " + draftPreview),
    );
  }
  if (pipeline.fixRound < pipeline.maxFixRounds) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, outcome.flags);
  }
  const flagText = outcome.flags.length > 0 ? outcome.flags.join("; ") : "risk score exceeded the configured threshold";
  return [
    {
      type: "mark_status",
      status: "awaiting_human",
    },
    notifyAction(
      pipeline,
      "warn",
      "Content post needs a human editorial decision",
      scoreText + "; AI-detection flags: " + flagText,
    ),
  ];
}

function progressPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const acceptedFindingIds = runtimeContext.acceptedFindingIds;
  switch (pipeline.stage) {
    case "research_fanout":
      return progressResearchFanout(pipeline, stageThreads);
    case "spec_architect":
      return progressSpecArchitect(pipeline, stageThreads);
    case "plan_critic":
      return progressPlanCritic(pipeline, stageThreads);
    case "wave_exec":
      return progressWaveExecution(pipeline, stageThreads);
    case "stage0_verify":
      return progressStage0Verify(pipeline, stageThreads, event, runtimeContext.directQuickLoopDelivery === true);
    case "review_fanout":
      return progressReviewFanout(pipeline, stageThreads, acceptedFindingIds);
    case "fixer":
      return progressFixer(pipeline, stageThreads);
    case "recovery_architect":
      return progressRecoveryArchitect(pipeline, stageThreads);
    case "merge_judge":
      return progressMergeJudge(pipeline, stageThreads, acceptedFindingIds);
    case "content_draft":
      return progressContentDraft(pipeline, stageThreads);
    case "content_voice_review":
      return progressContentVoiceReview(pipeline, stageThreads);
    case "content_ai_detect":
      return progressContentAiDetect(pipeline, stageThreads, event);
    case "content_revise":
      return progressContentRevise(pipeline, stageThreads);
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
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const finish = (actions: readonly HandoffPlannerAction[]): HandoffPlannerAction[] =>
    enrichSpawnActionsWithUpstreamContext(actions, pipeline, overlayEventOutcome(stageThreads, event), runtimeContext);

  if (pipeline.status === "completed") {
    return [];
  }
  if (pipeline.status === "failed") {
    if (event.type !== "manual.retry") {
      return [];
    }
    const resumed: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
    const lastThread = stageThreads.length > 0 ? stageThreads[stageThreads.length - 1]! : null;
    if (lastThread === null) {
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...progressPipeline(resumed, stageThreads, { type: "pipeline.started" }),
      ]);
    }
    if (lastThread.stage === "wave_exec") {
      const tasks = effectiveWaveTasks(resumed);
      const acceptedIds = stageThreads
        .filter(r => r.stage === "wave_exec" && r.status === "completed" && (r.verdict === "pass" || r.verdict === "blocked") && r.nodeId !== null)
        .map(r => r.nodeId as string);
      const waveIndexes = [...new Set(tasks.map(t => t.waveIndex))].sort((a, b) => a - b);
      const nextWaveIndex = waveIndexes.find(idx =>
        tasks.filter(t => t.waveIndex === idx).some(t => !acceptedIds.includes(t.nodeId)),
      );
      if (lastThread.verdict === "blocked" && nextWaveIndex === undefined) {
        return finish([
          { type: "mark_status", status: "running", error: null },
          ...progressAfterWaveExecution(resumed),
        ]);
      }
      if (lastThread.verdict === "blocked" && nextWaveIndex !== undefined) {
        const selectedNext = selectNextWaveTasksToDispatch({
          tasks,
          waveIndex: nextWaveIndex,
          completedNodeIds: acceptedIds,
          runningNodeIds: [],
          maxParallelWorkers: resumed.maxParallelWorkers,
          pilotFirstRequired: resumed.pilotFirstRequired,
        });
        if (selectedNext.length > 0) {
          return finish([
            { type: "mark_status", stage: "wave_exec", status: "running", currentWaveIndex: nextWaveIndex, error: null },
            spawnWaveTasksAction({ ...resumed, currentWaveIndex: nextWaveIndex }, selectedNext),
          ]);
        }
      }
      const nextFixRound = resumed.fixRound + 1;
      const blockers = lastThread.blockers.length > 0 ? lastThread.blockers : [recordFailureReason(lastThread)];
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...spawnFixerActions(resumed, nextFixRound, blockers, recordFailureReason(lastThread)),
      ]);
    }
    if (lastThread.stage === "spec_architect" || lastThread.stage === "plan_critic") {
      const nextRound = latestPlanRevisionRound(stageThreads) + 1;
      return finish([
        { type: "mark_status", stage: "spec_architect", status: "running", error: null },
        ...spawnSingletonActions(resumed, "spec_architect", "pm-readonly", "spec-architect", nextRound, {
          planRevisionRound: nextRound,
          ...(lastThread.blockers.length > 0 ? { blockers: lastThread.blockers } : {}),
        }),
      ]);
    }
    if (lastThread.stage === "review_fanout" || lastThread.stage === "merge_judge" || lastThread.stage === "stage0_verify") {
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...runStage0Actions(resumed),
      ]);
    }
    const nextFixRound = resumed.fixRound + 1;
    const blockers = lastThread.blockers.length > 0 ? lastThread.blockers : [recordFailureReason(lastThread)];
    return finish([
      { type: "mark_status", status: "running", error: null },
      ...spawnFixerActions(resumed, nextFixRound, blockers, recordFailureReason(lastThread)),
    ]);
  }
  if (event.type === "manual.advance") {
    if (pipeline.status !== "awaiting_human") {
      return [];
    }
    if (pipeline.stage === "plan_critic" && effectiveWaveTasks(pipeline).length > 0) {
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...startWaveExecutionActions({ ...pipeline, status: "running" }, effectiveWaveTasks(pipeline)),
      ]);
    }
    if (pipeline.stage === "spec_architect") {
      const nextRound = latestPlanRevisionRound(stageThreads) + 1;
      const resumed: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
      return finish([
        { type: "mark_status", stage: "spec_architect", status: "running", error: null },
        ...spawnSingletonActions(resumed, "spec_architect", "pm-readonly", "spec-architect", nextRound, {
          planRevisionRound: nextRound,
        }),
      ]);
    }
    if (pipeline.stage === "wave_exec") {
      const resumed: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
      const tasks = effectiveWaveTasks(resumed);
      const acceptedIds = stageThreads
        .filter(r => r.stage === "wave_exec" && r.status === "completed" && (r.verdict === "pass" || r.verdict === "blocked") && r.nodeId !== null)
        .map(r => r.nodeId as string);
      const waveIndexes = [...new Set(tasks.map(t => t.waveIndex))].sort((a, b) => a - b);
      const nextWaveIndex = waveIndexes.find(idx =>
        tasks.filter(t => t.waveIndex === idx).some(t => !acceptedIds.includes(t.nodeId)),
      );
      if (nextWaveIndex !== undefined) {
        const selectedNext = selectNextWaveTasksToDispatch({
          tasks,
          waveIndex: nextWaveIndex,
          completedNodeIds: acceptedIds,
          runningNodeIds: [],
          maxParallelWorkers: resumed.maxParallelWorkers,
          pilotFirstRequired: resumed.pilotFirstRequired,
        });
        if (selectedNext.length > 0) {
          return finish([
            { type: "mark_status", stage: "wave_exec", status: "running", currentWaveIndex: nextWaveIndex, error: null },
            spawnWaveTasksAction({ ...resumed, currentWaveIndex: nextWaveIndex }, selectedNext),
          ]);
        }
      }
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...progressAfterWaveExecution(resumed),
      ]);
    }
    return finish(completePipelineActions(pipeline, "human operator advanced the merge decision"));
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
    if (
      record.stage === "research_fanout" ||
      (record.stage === "review_fanout" && event.type === "thread.failed")
    ) {
      return finish(progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext));
    }
    if (
      event.type === "thread.failed" &&
      isTransientExecutionError(event.error) &&
      countLlmStageSpawns(overlaidThreads) < MAX_TOTAL_STAGE_SPAWNS &&
      (
        record.stage === "spec_architect" ||
        record.stage === "plan_critic" ||
        record.stage === "wave_exec" ||
        record.stage === "merge_judge"
      )
    ) {
      const baseKey = baseStageKeyOf(record.stageKey);
      const retryCount = overlaidThreads.filter((r) => r.stageKey.startsWith(baseKey + ":retry")).length;
      if (retryCount < MAX_TRANSIENT_RETRIES_PER_STAGE) {
        const nextStageKey = baseKey + ":retry" + String(retryCount + 1);
        const task = record.nodeId !== null
          ? effectiveWaveTasks(pipeline).find((t) => t.nodeId === record.nodeId)
          : undefined;
        const promptContext: HandoffPromptContext = {
          ...(task !== undefined ? { task } : {}),
          error: "Transient failure on previous attempt (" + (event.error ?? "rate limit/timeout") + "); retrying cleanly.",
        };
        const retryRole: HandoffSpawnThreadPlan["role"] =
          record.role === "pm-readonly" ||
          record.role === "research-readonly" ||
          record.role === "docs-writer" ||
          record.role === "code-worker" ||
          record.role === "critic"
            ? record.role
            : "code-worker";
        return finish([
          makeSpawnAction(record.stage, pipeline, [{
            stageKey: nextStageKey,
            role: retryRole,
            modelRole: record.modelRole,
            title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) + " (retry " + String(retryCount + 1) + ")",
            waveIndex: record.waveIndex,
            nodeId: record.nodeId,
            promptContext,
          }]),
        ]);
      }
    }
    const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
    if (record.stage === "fixer" && pipeline.fixRound < fixBudget) {
      const error = event.type === "thread.failed"
        ? event.error ?? "fixer thread failed"
        : "fixer thread archived while running";
      return finish(spawnFixerActions(pipeline, pipeline.fixRound + 1, record.blockers, error, true));
    }
    const error = event.type === "thread.failed"
      ? event.error ?? "stage thread failed"
      : "stage thread archived while running";
    return finish(failPipelineActions(pipeline, error));
  }

  return finish(progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext));
}

export function buildHandoffPreviewDirective(runId: string): string {
  const safeRunId = runId.replaceAll("\"", "");
  return "::graph-orch{run=\"" + safeRunId + "\"}";
}

export function buildStagePrompt(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  context: HandoffPromptContext = {},
): string {
  return buildHierarchicalStagePrompt(stage, pipeline, context);
}
