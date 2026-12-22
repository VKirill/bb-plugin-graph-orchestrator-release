import {
  handoffWaveTaskSchema,
  type HandoffClosingHistoryEntry,
  type HandoffHumanStopReason,
  type HandoffInfrastructureInterruptionKind,
  type HandoffInfrastructureWait,
  type HandoffMergeLane,
  type HandoffOwnerStop,
  type HandoffPipelineRecord,
  type HandoffPipelineStatus,
  type HandoffRouteKind,
  type HandoffSetAside,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffVerdictStatus,
  type HandoffWaveTask,
  type HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import {
  RESEARCH_REPORT_STORED_CHARS,
  boundResearchReport,
  buildHierarchicalStagePrompt,
  highestLabel,
  numberFindings,
  type HandoffFinding,
} from "./handoff-prompts";
import { WORK_TYPE_PROFILES, resolveCriticModelRolesForPipeline, resolveWorkerModelRoleForWorkType } from "./work-types";
import {
  classifyStage0Failure,
  isMachineFaultBlocker,
  ENVIRONMENT_BLOCKER_PREFIX,
  filterAcceptedFindings,
  splitFindingLabel,
  stripFindingLabel,
} from "./autonomy-and-feedback";
import { changeStayedTiny, classifyRepoPath, normalizeRepoPath, handoffOwnsPathsOverlap, reviewersForRoutePlan, riskTagsOfPaths, riskTierOfRun } from "./route-plan";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { idsOfSetAside, SET_ASIDE_AFTER_REPAIRS, setAsideCheck, setTasksAside, tasksWithOpenFindings } from "./set-aside";
import { namesUncheckedParts } from "./stage0-checks";
import { taskSizeProblems } from "./task-cards";

export interface StructuredHandoffVerdict {
  status: HandoffVerdictStatus;
  blockers: string[];
  summary: string | null;
  waveTasks: HandoffWaveTask[];
  mergeLane: HandoffMergeLane | null;
  stopReason: HandoffHumanStopReason | null;
  ownerNeed: string | null;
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
  /** `verdict` comes from the form the agent handed in; without one its text is read. */
  | { type: "thread.idle"; threadId: string; lastAssistantText: string | null; verdict?: StructuredHandoffVerdict | null }
  | { type: "thread.failed"; threadId: string; error: string | null }
  | { type: "thread.archived"; threadId: string }
  | {
      type: "thread.infrastructure_interrupted";
      threadId: string;
      error: string | null;
      kind: HandoffInfrastructureInterruptionKind;
      hostConnected: boolean;
      now: number;
    }
  | {
      type: "infrastructure.wait_check";
      hostConnected: boolean;
      now: number;
    }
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
      closingRound?: number;
      closingHistory?: HandoffClosingHistoryEntry[];
      infrastructureWaits?: Record<string, HandoffInfrastructureWait>;
      infrastructureInterruptionCounts?: Record<string, number>;
      humanStopReason?: HandoffHumanStopReason | null;
      ownerNeed?: string | null;
      waveTasks?: HandoffWaveTask[];
      setAside?: HandoffSetAside[];
      error?: string | null;
    };

export interface HandoffInfrastructureRetryContext {
  predecessorThreadId: string;
  predecessorStageKey: string;
  kind: HandoffInfrastructureInterruptionKind;
  error: string | null;
  partialEditsInTree: true;
}

export interface HandoffPromptContext {
  role?: HandoffSpawnThreadPlan["role"];
  task?: HandoffWaveTask;
  criticKind?: string;
  researchRay?: string;
  planRevisionRound?: number;
  blockers?: readonly string[];
  previousFindings?: readonly HandoffFinding[];
  notedFindings?: readonly string[];
  closedFindings?: readonly HandoffFinding[];
  unconfirmedFindings?: readonly HandoffFinding[];
  error?: string;
  stage0Summary?: string;
  upstreamStageThreads?: readonly HandoffStageThreadRecord[];
  projectContextSummary?: string;
  infrastructureRetry?: HandoffInfrastructureRetryContext;
}

export const MAX_PLAN_REVISION_ROUNDS = 2;
export const MAX_CLOSING_ROUNDS = 4;
const MAX_TRANSIENT_RETRIES_PER_STAGE = 2;
const MAX_TOTAL_STAGE_SPAWNS = 48;

const MISSING_STATUS_BLOCKER = "missing_structured_handoff_status";

function maxHistoricalClosingRound(pipeline: HandoffPipelineRecord): number {
  return (pipeline.closingHistory ?? []).reduce(
    (max, entry) => Math.max(max, entry.round),
    0,
  );
}

export function startClosingRound(
  pipeline: HandoffPipelineRecord,
  openItems: readonly string[],
  origin?: { stage: HandoffStage; nodeId?: string | null },
): HandoffPipelineRecord {
  const nextRound = Math.max(pipeline.closingRound ?? 0, maxHistoricalClosingRound(pipeline)) + 1;
  const normalizedItems = uniqueStrings(openItems);
  const priorHistory = (pipeline.closingHistory ?? []).filter((entry) => entry.round !== nextRound);
  const historyEntry: HandoffClosingHistoryEntry = {
    round: nextRound,
    openItems: normalizedItems,
    ...(origin === undefined ? {} : { originStage: origin.stage }),
    ...(origin?.nodeId !== undefined && origin.nodeId !== null ? { originNodeId: origin.nodeId } : {}),
  };
  return {
    ...pipeline,
    closingRound: nextRound,
    closingHistory: [...priorHistory, historyEntry],
    humanStopReason: null,
    ownerNeed: null,
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(value => value !== ""))];
}

const HANDOFF_MARKER_LINE_RE =
  /^(?:[#>*`_\-\s]*)(HANDOFF_[A-Z_]+)(?:[*`]*)\s*(?::\s*(.*)|$)/i;

/**
 * One of the required lines in its plain spelling, null for any other line. Models also write
 * `**HANDOFF_STATUS:** pass`, `**HANDOFF_BLOCKERS: []**` or put a line in backticks.
 */
function plainMarkerLine(line: string): string | null {
  const match = line.trim().match(HANDOFF_MARKER_LINE_RE);
  if (match === null) return null;
  const name = match[1]!;
  const start = line.toUpperCase().indexOf(name.toUpperCase());
  const isOpened = /[*_`]/.test(line.slice(0, start));
  const isClosedAtName = /^[*_`]+\s*:/.test(line.slice(start + name.replace(/_+$/, "").length));
  const written = (match[2] ?? "").trim();
  const value = written.replace(/^[*_`]+(?=\s|$)/, "").trim();
  return name.replace(/_+$/, "").toUpperCase() + ": " +
    (isOpened && !isClosedAtName && value === written ? value.replace(/[*_`]+$/, "").trim() : value);
}

function plainMarkerLines(text: string): string {
  return text.split(/\r?\n/).map(line => plainMarkerLine(line) ?? line).join("\n");
}

/** What an agent wrote before its required lines, for example the text of a post. */
export function textBeforeHandoffStatus(text: string | null): string {
  if (text === null) return "";
  const lines = text.split("\n");
  const end = lines.findIndex(line => /^HANDOFF_STATUS:\s*[*_`]*(?:pass|fail|blocked)[*_`.\s]*$/i.test(plainMarkerLine(line) ?? ""));
  if (end < 0) return text.trim();
  const kept = lines.slice(0, end).join("\n").trimEnd().split("\n");
  // A fence that was opened for the required lines belongs to them.
  const isFence = (line: string): boolean => line.trimStart().startsWith("```");
  if (isFence(kept[kept.length - 1]!) && kept.filter(isFence).length % 2 === 1) kept.pop();
  return kept.join("\n").trim();
}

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

/** The array at the start of a text; whatever a model adds behind it is no finding. */
function leadingStringArray(text: string): string[] | null {
  if (!text.startsWith("[")) return null;
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === "\"") inString = false;
    } else if (char === "\"") {
      inString = true;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]" && (depth -= 1) === 0) {
      const parsed = parseJsonValue(text.slice(0, index + 1));
      return Array.isArray(parsed) && parsed.every(item => typeof item === "string") ? parsed : null;
    }
  }
  return null;
}

const NO_BLOCKERS_RE =
  /^\(?(?:\[\s*\]|none|nothing|n\/a|no (?:open |new )?(?:blockers?|findings?|defects?|issues?)(?: found)?)\)?\.?$/i;

function parseBlockers(text: string): string[] {
  const lines = collectMarkerPayload(text, "HANDOFF_BLOCKERS:")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("```"));
  if (lines.length === 0) return [];
  const isBullet = (line: string): boolean => /^[-*]\s+/.test(line);
  const withoutBullet = (line: string): string => line.replace(/^[-*]\s+/, "");
  const withoutEmphasis = (line: string): string => line.replace(/^([*_`]+)(.+?)\1$/, "$2").trim();
  const saysNothing = (line: string): boolean => NO_BLOCKERS_RE.test(withoutEmphasis(withoutBullet(line)));
  const array = leadingStringArray([withoutEmphasis(lines[0]!), ...lines.slice(1)].join("\n"));
  if (array !== null) return uniqueStrings(array.filter(item => !saysNothing(item)));
  // "none" and then a remark is an empty list; only a list that follows after all is taken seriously.
  const items = saysNothing(lines[0]!) ? lines.slice(1).filter(isBullet) : lines;
  return uniqueStrings(items.filter(item => !saysNothing(item)).map(withoutBullet));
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
    // Leaving one task out would lose its part of the goal without a word, so half a plan is no plan.
    if (!parsedTask.success) return [];
    tasks.push(parsedTask.data);
  }
  return tasks;
}

function parseOwnerNeed(text: string): string | null {
  const match = text.match(/^HANDOFF_OWNER_NEED:\s*(.+?)\s*$/im);
  const value = match?.[1]?.trim() ?? "";
  if (value === "" || /^none\.?$/i.test(value)) {
    return null;
  }
  return value;
}

/** The word after a marker; models also write `**HANDOFF_LANE:** green`. An echoed list of choices is no answer. */
function markerWord<T extends string>(text: string, marker: string, words: readonly T[]): T | undefined {
  const plain = new RegExp("^" + marker + ":\\s*(" + words.join("|") + ")\\s*$", "im").exec(text)?.[1];
  const written = plain ?? (collectMarkerPayload(text, marker).split("\n")[0] ?? "").replace(/[*_`\s.]+$|^[*_`\s]+/g, "");
  return words.find(word => word === written.toLowerCase());
}

/**
 * Reviewers and judges decide about the work of others, so half an answer from them is none: a bare
 * `HANDOFF_STATUS: pass` may be the end of a text that was cut off.
 */
function decisionIsCut(text: string, stage: HandoffStage | undefined, verdict: {
  status: HandoffVerdictStatus | undefined; blockers: readonly string[]; summary: string | null; lane: string | undefined;
  stopReason: string | undefined;
}): boolean {
  if (verdict.blockers.length > 0 || verdict.stopReason === "owner_input" || verdict.stopReason === "no_go") return false;
  if (stage === "merge_judge" && verdict.lane === undefined) return true;
  if (stage !== "merge_judge" && stage !== "review_fanout" && stage !== "plan_critic") return false;
  return verdict.status === "pass"
    ? !/^HANDOFF_BLOCKERS:/m.test(text)
    : verdict.summary === null;
}

/** `stage` is the stage that wrote the text; a decision is held to more than a report. */
export function extractStructuredHandoffVerdict(assistantText: string | null, stage?: HandoffStage): StructuredHandoffVerdict {
  if (assistantText === null || assistantText.trim() === "") {
    return {
      status: "blocked",
      blockers: [MISSING_STATUS_BLOCKER],
      summary: null,
      waveTasks: [],
      mergeLane: null,
      stopReason: null,
      ownerNeed: null,
    };
  }
  const text = plainMarkerLines(assistantText);
  const statusValue = markerWord(text, "HANDOFF_STATUS", ["pass", "fail", "blocked"] as const);
  const summaryMatch = text.match(/^HANDOFF_SUMMARY:\s*(.+?)\s*$/im);
  const lane = markerWord(text, "HANDOFF_LANE", ["green", "yellow", "red"] as const) ??
    markerWord(text, "HANDOFF_MERGE_LANE", ["green", "yellow", "red"] as const);
  const stopReasonMatch = text.match(/^HANDOFF_STOP_REASON:\s*(none|no_progress|owner_input|no_go)\s*$/im);
  const explicitStatus: HandoffVerdictStatus | undefined = statusValue;
  const summary = summaryMatch?.[1]?.trim() ?? null;
  const listed = parseBlockers(text);
  const missingStatus = explicitStatus === undefined ||
    decisionIsCut(text, stage, {
      status: explicitStatus, blockers: listed, summary, lane, stopReason: stopReasonMatch?.[1]?.toLowerCase(),
    });
  // A reviewer that refuses without a list says why in its summary; that sentence is its finding.
  const blockers = listed.length === 0 && !missingStatus && explicitStatus !== "pass" && summary !== null &&
      (stage === "review_fanout" || stage === "plan_critic")
    ? [summary]
    : listed;
  const parsedStopReason = stopReasonMatch?.[1]?.toLowerCase() as HandoffHumanStopReason | undefined;
  const ownerNeed = parseOwnerNeed(text);
  return {
    status: missingStatus ? "blocked" : explicitStatus,
    // Listed items are an answer even without the status line; the marker is nothing anyone could repair.
    blockers: missingStatus && blockers.length === 0 ? [MISSING_STATUS_BLOCKER] : blockers,
    summary,
    waveTasks: parseWaveTasks(text),
    mergeLane: lane ?? null,
    stopReason: parsedStopReason ?? null,
    ownerNeed,
  };
}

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

function effectivePipelineWorkType(pipeline: HandoffPipelineRecord): HandoffWorkType {
  return pipeline.workType ?? "backend";
}

function activeClosingRound(pipeline: HandoffPipelineRecord): number {
  return Math.max(0, pipeline.closingRound ?? 0);
}

/**
 * Closing rounds already spent by this pipeline. `closingRound` returns to 0 after a repaired wave node,
 * but the ledger keeps every round, so the four-round cap must be measured against the ledger as well.
 */
export function closingRoundsUsed(pipeline: HandoffPipelineRecord): number {
  return Math.max(activeClosingRound(pipeline), maxHistoricalClosingRound(pipeline));
}

export const RESEARCH_FANOUT_RAYS = [
  "research-arch",
  "research-patterns",
  "research-deps",
] as const;

export type ResearchFanoutRay = (typeof RESEARCH_FANOUT_RAYS)[number];

/** Finds the places and the cause; the other two passes answer questions a code task rarely has. */
export const DEFAULT_RESEARCH_RAY: ResearchFanoutRay = "research-arch";

/** One pass by default for code tasks; runs without a route plan keep all three. */
export function researchRaysForPipeline(pipeline: HandoffPipelineRecord): ResearchFanoutRay[] {
  const planned = pipeline.routePlan?.researchRays ?? [];
  const rays = RESEARCH_FANOUT_RAYS.filter((ray) => planned.includes(ray));
  return rays.length > 0 ? rays : [...RESEARCH_FANOUT_RAYS];
}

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
    for (const path of task.ownsPaths) {
      // Two spellings of one file would let two coders write it at the same time.
      if (/[^/]\/\.\.(?:\/|$)/.test(normalizeRepoPath(path))) {
        errors.push("wave task " + task.nodeId + " names " + path + "; write this path without \"..\"");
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

function singletonStageKey(stage: HandoffStage, round = 0, closingRound = 0): string {
  if (
    stage === "stage0_verify" ||
    stage === "review_fanout" ||
    stage === "fixer" ||
    stage === "recovery_architect" ||
    stage === "merge_judge"
  ) {
    return stage + ":" + (closingRound > 0 ? "c" + String(closingRound) : "r" + String(round));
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

function reviewStageKey(criticKind: string, round: number, closingRound = 0): string {
  return "review_fanout:" + (closingRound > 0 ? "c" + String(closingRound) : "r" + String(round)) + ":" + criticKind;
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

export const INFRASTRUCTURE_WAIT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY = 3;

/**
 * Classifies thread failures that say nothing about the quality of the work itself.
 * The driver supplies host connectivity and time separately; this pure classifier only
 * recognizes the infrastructure wording so stock-BB fallback behavior stays deterministic.
 */
export function classifyInfrastructureInterruption(
  error: string | null | undefined,
): HandoffInfrastructureInterruptionKind | null {
  if (error === null || error === undefined || error.trim() === "") {
    return null;
  }
  if (/\b(?:host\s+)?daemon\s+disconnected\b|\bhost\s+(?:daemon\s+)?(?:disconnected|disconnects?)\b/i.test(error)) {
    return "host_daemon_disconnected";
  }
  if (/\b(?:execution\s+)?host\s+(?:is\s+|became\s+|went\s+)?offline\b|\bhost\s+(?:unreachable|unavailable)\b/i.test(error)) {
    return "host_offline";
  }
  if (/\bbb\s+server\s+(?:was\s+|has\s+)?(?:restart|restarted|rebooted|reboot)\b|\bserver\s+restart(?:ed)?\s+(?:interrupted|during|while)\b/i.test(error)) {
    return "bb_server_restart";
  }
  return null;
}

function infrastructureWaitsByKey(
  pipeline: HandoffPipelineRecord,
): Record<string, HandoffInfrastructureWait> {
  return { ...(pipeline.infrastructureWaits ?? {}) };
}

function infrastructureCountsByKey(
  pipeline: HandoffPipelineRecord,
): Record<string, number> {
  return { ...(pipeline.infrastructureInterruptionCounts ?? {}) };
}

function retrySequenceForStageKey(stageKey: string, baseStageKey: string): number | null {
  if (stageKey === baseStageKey) {
    return 0;
  }
  const prefix = baseStageKey + ":retry";
  if (!stageKey.startsWith(prefix)) {
    return null;
  }
  const suffix = stageKey.slice(prefix.length);
  return /^\d+$/.test(suffix) ? Number.parseInt(suffix, 10) : null;
}

function nextRetryStageKey(
  stageThreads: readonly HandoffStageThreadRecord[],
  logicalStageKey: string,
): { stageKey: string; retryNumber: number } {
  let maxRetry = 0;
  for (const record of stageThreads) {
    const sequence = retrySequenceForStageKey(record.stageKey, logicalStageKey);
    if (sequence !== null && sequence > maxRetry) {
      maxRetry = sequence;
    }
  }
  const retryNumber = maxRetry + 1;
  return {
    stageKey: logicalStageKey + ":retry" + String(retryNumber),
    retryNumber,
  };
}

function spawnRoleForExistingRecord(record: HandoffStageThreadRecord): HandoffSpawnThreadPlan["role"] {
  return record.role === "pm-readonly" ||
    record.role === "research-readonly" ||
    record.role === "docs-writer" ||
    record.role === "code-worker" ||
    record.role === "critic"
    ? record.role
    : "code-worker";
}

function spawnBoundedStageRetryActions(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
  error: string,
  blockers: readonly string[] = [],
): HandoffPlannerAction[] | null {
  if (countLlmStageSpawns(overlaidThreads) >= MAX_TOTAL_STAGE_SPAWNS) {
    return null;
  }
  const baseKey = baseStageKeyOf(record.stageKey);
  const retryCount = overlaidThreads.filter((candidate) =>
    candidate.stageKey.startsWith(baseKey + ":retry")
  ).length;
  if (retryCount >= MAX_TRANSIENT_RETRIES_PER_STAGE) {
    return null;
  }
  const retryNumber = retryCount + 1;
  const task = record.nodeId !== null
    ? effectiveWaveTasks(pipeline).find((candidate) => candidate.nodeId === record.nodeId)
    : undefined;
  const planRound = record.stage === "spec_architect" || record.stage === "plan_critic"
    ? parsePlanStageRound(baseKey, record.stage)
    : null;
  return [
    makeSpawnAction(record.stage, pipeline, [{
      stageKey: baseKey + ":retry" + String(retryNumber),
      role: spawnRoleForExistingRecord(record),
      modelRole: record.modelRole,
      title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) + " (retry " + String(retryNumber) + ")",
      waveIndex: record.waveIndex,
      nodeId: record.nodeId,
      promptContext: {
        ...(task !== undefined ? { task } : {}),
        ...(record.stage === "review_fanout" ? { criticKind: record.modelRole } : {}),
        ...(record.stage === "research_fanout" ? { researchRay: record.modelRole } : {}),
        ...(planRound !== null ? { planRevisionRound: planRound } : {}),
        ...(blockers.length > 0 ? { blockers } : {}),
        error,
      },
    }]),
  ];
}

function infrastructureRetryErrorMessage(
  kind: HandoffInfrastructureInterruptionKind,
  error: string | null,
): string {
  const detail = error !== null && error.trim() !== "" ? error.trim() : kind.replaceAll("_", " ");
  return "Infrastructure interruption on the predecessor attempt (" + detail + "). " +
    "The predecessor was cut off rather than judged; its partial edits are in the workspace tree. " +
    "Inspect the current tree and continue from it instead of starting over.";
}

/**
 * The items an interrupted repair agent was asked to close. A replacement must receive the
 * same items: the fixer's upstream evidence omits merge_judge and the original wave worker,
 * so without this a replacement closing fixer would be told to close items it never sees.
 */
function infrastructureReplacementBlockers(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
): string[] {
  if (record.stage !== "fixer" && record.stage !== "recovery_architect") {
    return [];
  }
  if (activeClosingRound(pipeline) > 0) {
    const closingItems = closingRoundOpenItems(pipeline);
    if (closingItems.length > 0) {
      return closingItems;
    }
  }
  if (record.nodeId !== null) {
    const worker = latestWaveRecordsByNode(pipeline, stageThreads).find((candidate) => candidate.nodeId === record.nodeId);
    if (worker !== undefined) {
      return uniqueStrings(worker.blockers.length > 0 ? worker.blockers : [recordFailureReason(worker)]);
    }
  }
  return [];
}

function spawnInfrastructureReplacementActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
  kind: HandoffInfrastructureInterruptionKind,
  error: string | null,
): HandoffPlannerAction[] {
  const logicalStageKey = baseStageKeyOf(record.stageKey);
  const retry = nextRetryStageKey(stageThreads, logicalStageKey);
  if (record.role === "host" && record.stage === "stage0_verify") {
    return [{
      type: "run_host_stage0",
      stageKey: logicalStageKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }
  if (record.role === "host" && record.stage === "content_ai_detect") {
    return [{
      type: "run_content_ai_detect",
      stageKey: logicalStageKey,
      draftText: latestContentDraftText(stageThreads),
    }];
  }
  if (record.role === "host") {
    return [];
  }
  const task = record.nodeId !== null
    ? effectiveWaveTasks(pipeline).find((candidate) => candidate.nodeId === record.nodeId)
    : undefined;
  const planRound = record.stage === "spec_architect" || record.stage === "plan_critic"
    ? parsePlanStageRound(logicalStageKey, record.stage)
    : null;
  const replacementBlockers = infrastructureReplacementBlockers(pipeline, stageThreads, record);
  const promptContext: HandoffPromptContext = {
    ...(task !== undefined ? { task } : {}),
    ...(record.stage === "review_fanout" ? { criticKind: record.modelRole } : {}),
    ...(record.stage === "research_fanout" ? { researchRay: record.modelRole } : {}),
    ...(planRound !== null ? { planRevisionRound: planRound } : {}),
    ...(replacementBlockers.length > 0 ? { blockers: replacementBlockers } : {}),
    error: infrastructureRetryErrorMessage(kind, error),
    infrastructureRetry: {
      predecessorThreadId: record.threadId,
      predecessorStageKey: record.stageKey,
      kind,
      error,
      partialEditsInTree: true,
    },
  };
  return [
    makeSpawnAction(record.stage, pipeline, [{
      stageKey: logicalStageKey,
      threadKey: stableHandoffThreadKey(
        pipeline.pipelineId,
        logicalStageKey + ":infrastructure-retry:" + record.threadId,
      ),
      role: spawnRoleForExistingRecord(record),
      modelRole: record.modelRole,
      title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) +
        " (infrastructure retry " + String(retry.retryNumber) + ")",
      waveIndex: record.waveIndex,
      nodeId: record.nodeId,
      promptContext,
    }]),
  ];
}

function infrastructureTimeoutActions(
  pipeline: HandoffPipelineRecord,
  wait: HandoffInfrastructureWait,
): HandoffPlannerAction[] {
  const ownerNeed = "Restore the disconnected execution host or reassign the run to a connected host; " +
    "the infrastructure wait for " + wait.stageKey + " exceeded 24 hours without starting another agent.";
  return humanStopActions(
    pipeline,
    "infrastructure_offline",
    ownerNeed,
    "Execution host stayed offline for 24 hours",
    ownerNeed,
    "error",
  );
}

function progressInfrastructureWaitCheck(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "infrastructure.wait_check" }>,
): HandoffPlannerAction[] {
  const waits = infrastructureWaitsByKey(pipeline);
  const entries = Object.entries(waits).sort((left, right) =>
    left[1].startedAt - right[1].startedAt || left[0].localeCompare(right[0])
  );
  if (entries.length === 0) {
    return [];
  }
  const expired = entries.find(([, wait]) =>
    event.now >= wait.startedAt + INFRASTRUCTURE_WAIT_TIMEOUT_MS
  );
  if (expired !== undefined) {
    return infrastructureTimeoutActions(pipeline, expired[1]);
  }
  if (!event.hostConnected) {
    return [];
  }

  const remainingWaits = { ...waits };
  const restartActions: HandoffPlannerAction[] = [];
  for (const [logicalStageKey, wait] of entries) {
    const record = findStageThread(stageThreads, logicalStageKey);
    if (record === null || record.stage !== wait.stage || record.status === "running") {
      continue;
    }
    const replacement = spawnInfrastructureReplacementActions(
      pipeline,
      stageThreads,
      record,
      wait.kind,
      record.error,
    );
    if (replacement.length === 0) {
      continue;
    }
    delete remainingWaits[logicalStageKey];
    restartActions.push(...replacement);
  }
  if (restartActions.length === 0) {
    return [];
  }
  return [
    {
      type: "mark_status",
      infrastructureWaits: remainingWaits,
      error: null,
    },
    ...restartActions,
  ];
}

function infrastructureInterruptionActions(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "thread.infrastructure_interrupted" }>,
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  const record = overlaidThreads.find(candidate =>
    candidate.pipelineId === pipeline.pipelineId && candidate.threadId === event.threadId
  ) ?? null;
  if (record === null || record.stage !== pipeline.stage) {
    return [];
  }
  const logicalStageKey = baseStageKeyOf(record.stageKey);
  const waits = infrastructureWaitsByKey(pipeline);
  if (!event.hostConnected) {
    const existing = waits[logicalStageKey];
    return [{
      type: "mark_status",
      infrastructureWaits: {
        ...waits,
        [logicalStageKey]: existing ?? {
          stageKey: logicalStageKey,
          stage: record.stage,
          kind: event.kind,
          startedAt: event.now,
        },
      },
      error: null,
    }];
  }

  const counts = infrastructureCountsByKey(pipeline);
  const nextCount = (counts[logicalStageKey] ?? 0) + 1;
  counts[logicalStageKey] = nextCount;
  delete waits[logicalStageKey];
  const replacement = nextCount <= MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY
    ? spawnInfrastructureReplacementActions(pipeline, overlaidThreads, record, event.kind, event.error)
    : [];
  if (replacement.length > 0) {
    return [
      {
        type: "mark_status",
        infrastructureWaits: waits,
        infrastructureInterruptionCounts: counts,
        error: null,
      },
      ...replacement,
    ];
  }

  // Another agent of this stage still waits for the host, so the group is not finished.
  if (Object.values(waits).some(wait => wait.stage === pipeline.stage)) {
    return [{ type: "mark_status", infrastructureWaits: waits, infrastructureInterruptionCounts: counts }];
  }

  const ordinary = actionsForOrdinaryThreadEnd(
    { ...pipeline, infrastructureInterruptionCounts: counts, infrastructureWaits: waits },
    overlaidThreads,
    { type: "thread.failed", threadId: event.threadId, error: event.error },
    runtimeContext,
  );
  if (ordinary.length === 0) {
    return [];
  }
  return [
    {
      type: "mark_status",
      infrastructureWaits: waits,
      infrastructureInterruptionCounts: counts,
    },
    ...ordinary,
  ];
}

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

function evidencePreservingReportSummary(reportText: string, verdictSummary: string | null): string | null {
  const evidence = reportText.trim();
  if (evidence === "") {
    return verdictSummary;
  }
  if (verdictSummary === null || verdictSummary.trim() === "") {
    return evidence;
  }
  return evidence.includes(verdictSummary)
    ? evidence
    : evidence + "\nStructured summary: " + verdictSummary;
}

export function ownerStopOfVerdict(verdict: StructuredHandoffVerdict): HandoffOwnerStop | null {
  return verdict.stopReason === null ? null : { reason: verdict.stopReason, need: verdict.ownerNeed };
}

function overlayEventOutcome(
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffStageThreadRecord[] {
  if (
    event.type !== "thread.idle" &&
    event.type !== "thread.failed" &&
    event.type !== "thread.archived" &&
    event.type !== "thread.infrastructure_interrupted"
  ) {
    return [...stageThreads];
  }
  return stageThreads.map(record => {
    if (record.threadId !== event.threadId || record.status !== "running") {
      return record;
    }
    if (event.type === "thread.idle") {
      const verdict = event.verdict ?? extractStructuredHandoffVerdict(event.lastAssistantText, record.stage);
      const draftText =
        record.stage === "content_draft" ||
        record.stage === "content_revise" ||
        record.stage === "research_fanout"
          ? textBeforeHandoffStatus(event.lastAssistantText)
          : null;
      const preservesReportEvidence =
        record.stage === "wave_exec" ||
        record.stage === "fixer" ||
        record.stage === "recovery_architect";
      const boundedSummary =
        draftText !== null && draftText !== ""
          ? record.stage === "research_fanout"
            ? boundResearchReport(draftText, RESEARCH_REPORT_STORED_CHARS)
            : draftText
          : preservesReportEvidence
            ? evidencePreservingReportSummary(event.lastAssistantText ?? "", verdict.summary)
            : verdict.summary;
      return {
        ...record,
        status: "completed" as const,
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: boundedSummary,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        ownerStop: ownerStopOfVerdict(verdict),
        error: null,
      };
    }
    return {
      ...record,
      status: event.type === "thread.archived" ? "archived" as const : "failed" as const,
      error: event.type === "thread.failed"
        ? event.error
        : event.type === "thread.archived"
          ? "thread archived while running"
          : event.error ?? "infrastructure interruption: " + event.kind,
    };
  });
}

function makeSpawnAction(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  plans: Array<Omit<HandoffSpawnThreadPlan, "threadKey" | "prompt"> & {
    promptContext?: HandoffPromptContext;
    threadKey?: string;
  }>,
): HandoffPlannerAction {
  return {
    type: "spawn_threads",
    stage,
    threads: plans.map(plan => ({
      ...plan,
      threadKey: plan.threadKey ?? stableHandoffThreadKey(pipeline.pipelineId, plan.stageKey),
      prompt: buildStagePrompt(stage, pipeline, { ...plan.promptContext, role: plan.role }),
      promptPipeline: pipeline,
    })),
  };
}

export interface HandoffReviewForm {
  /** The tasks of every finding that holds the run, by its stored text. */
  tasksByFinding: ReadonlyMap<string, readonly string[]>;
  /** Findings that hold nothing. */
  noted: readonly string[];
  /** The numbers of those that were found before and held the run then. */
  notedNumbers?: readonly string[];
}

export interface HandoffTransitionRuntimeContext {
  projectContextSummary?: string;
  acceptedFindingIds?: ReadonlySet<string>;
  directQuickLoopDelivery?: boolean;
  /** What the reviewers handed in, by chat. */
  reviews?: ReadonlyMap<string, HandoffReviewForm>;
  /** The architect handed in this plan as a form, so its size was already dealt with while the agent worked. */
  planCheckedByForm?: boolean;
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
        const given = thread.promptContext?.blockers ?? [];
        const accepted = runtimeContext.acceptedFindingIds;
        const owed = action.stage === "merge_judge"
          ? judgeOpenItems(promptPipeline, upstreamStageThreads, accepted, given)
          : action.stage === "review_fanout" && activeClosingRound(promptPipeline) > 0
          ? closingItemsAndChecks(promptPipeline, upstreamStageThreads, given)
          : given.length > 0 || thread.nodeId !== null
            ? given
            : owedBlockers(action.stage, promptPipeline, upstreamStageThreads, accepted, thread.promptContext?.planRevisionRound);
        const earlier = action.stage === "fixer" || action.stage === "recovery_architect"
          ? earlierFindingsOf(promptPipeline, upstreamStageThreads, owed, accepted, runtimeContext.reviews)
          : null;
        const promptContext: HandoffPromptContext = {
          ...(thread.promptContext ?? {}),
          ...(owed.length > 0 ? { blockers: owed } : {}),
          role: thread.role,
          upstreamStageThreads,
          // Added here, because a reviewer starts in many ways: planned, asked again, or after a lost connection.
          ...(action.stage === "review_fanout" && thread.promptContext?.criticKind !== undefined
            ? {
                previousFindings: previousFindingsOf(
                  thread.promptContext.criticKind, promptPipeline, upstreamStageThreads, runtimeContext.acceptedFindingIds,
                ),
              }
            : {}),
          notedFindings: notedFindingsFor(action.stage, thread.modelRole, promptPipeline, upstreamStageThreads, runtimeContext.reviews),
          ...(earlier === null ? {} : { closedFindings: earlier.closed, unconfirmedFindings: earlier.unconfirmed }),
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
    notifyAction(
      pipeline, "info", "Autonomous handoff completed",
      ((pipeline.setAside ?? []).length === 0 ? "" : "Without " + idsOfSetAside(pipeline).join(", ") + ", which left the run. ") + summary,
    ),
  ];
}

function humanStopActions(
  pipeline: HandoffPipelineRecord,
  reason: Exclude<HandoffHumanStopReason, "none">,
  ownerNeed: string | null,
  title: string,
  body: string,
  level: "warn" | "error" = "warn",
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: reason,
      infrastructureWaits: {},
      ownerNeed,
      error: null,
    },
    notifyAction(pipeline, level, title, body),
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

/** Whoever broke off or ended without a verdict said nothing about the code. */
function answerIsMissing(record: HandoffStageThreadRecord): boolean {
  return record.status === "failed" || record.status === "archived" ||
    (record.status === "completed" && record.blockers.length === 1 && record.blockers[0] === MISSING_STATUS_BLOCKER);
}

const NO_VERDICT_RETRY_TEXT = "The previous attempt ended without all of the required structured lines, so it has no result. " +
  "Do the review and end with exactly those lines.";

/** Joins an item with what someone else said about it later. */
const STILL_OPEN = " | still open: ";

type RunFinding = HandoffFinding & { reviewers: string[] };

/**
 * What the reviewers of a round found. Numbers run through the whole run: an open finding keeps its number,
 * a new one gets the next free one, so the fixer and the reviewer always mean the same finding. Worked out from
 * the stored reviews, which no longer change once the run has moved on (`completeStageThread`).
 */
function replayFindings(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  wantedRound: number,
): { findings: RunFinding[]; highest: number } {
  let highest = 0;
  let findings: RunFinding[] = [];
  const toldTo = new Map<number, Set<string>>();
  for (let round = 0; round <= wantedRound; round += 1) {
    const { records, blockers } = collectReviewEvidence(stageThreads, { ...pipeline, fixRound: round, closingRound: 0 });
    const reviewersOf = blockers.map(blocker => records
      .filter(record => !answerIsMissing(record) && record.blockers.some(item => item.trim() === blocker))
      .map(record => record.modelRole));
    findings = numberFindings(blockers, highest, (index, number) =>
      reviewersOf[index]!.some(reviewer => toldTo.get(number)?.has(reviewer) === true))
      .map((finding, index) => ({ ...finding, reviewers: reviewersOf[index]! }));
    for (const finding of findings) {
      const number = Number(finding.id.slice(1));
      highest = Math.max(highest, number);
      toldTo.set(number, new Set([...(toldTo.get(number) ?? []), ...finding.reviewers]));
    }
  }
  return { findings, highest };
}

function findingsOfRound(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  wantedRound: number,
  acceptedFindingIds?: ReadonlySet<string>,
): RunFinding[] {
  // Left out only now, so that accepting a finding does not renumber the others.
  return replayFindings(pipeline, stageThreads, wantedRound).findings
    .filter(finding => filterAcceptedFindings([finding.text], acceptedFindingIds).remaining.length > 0);
}

/** Every finding of the run once, with its number, as it was first written down and the last round that names it. */
export function findingsOfRun(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): Array<RunFinding & { lastRound: number }> {
  const all = new Map<string, RunFinding & { lastRound: number }>();
  for (let round = 0; round <= pipeline.fixRound; round += 1) {
    for (const finding of replayFindings(pipeline, stageThreads, round).findings) {
      all.set(finding.id, { ...(all.get(finding.id) ?? finding), lastRound: round });
    }
  }
  return [...all.values()];
}

/** The findings of a round as the fixer gets them. */
function numberedBlockersOfRound(...args: Parameters<typeof findingsOfRound>): string[] {
  return findingsOfRound(...args).map(finding => finding.id + " " + finding.text);
}

/**
 * What a reviewer found the last time it gave a verdict. The checks in between may have failed as well;
 * those failures are closed by the checks that pass now, the findings are not.
 */
function previousFindingsOf(
  criticKind: string,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffFinding[] {
  if (activeClosingRound(pipeline) > 0) return [];
  for (let round = pipeline.fixRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, reviewStageKey(criticKind, round));
    if (record === null || answerIsMissing(record)) continue;
    return findingsOfRound(pipeline, stageThreads, round, acceptedFindingIds)
      .filter(finding => finding.reviewers.includes(criticKind))
      .map(({ id, text }) => ({ id, text }));
  }
  return [];
}

/** What a finding was called through the run, and who named it the last time. */
interface FindingTrace {
  id: string;
  wordings: string[];
  lastLook: number;
  reviewers: string[];
  tasks: string[];
}

/**
 * What became of the findings that are not on the list of this repair. Closed is only what a later review by those who
 * found it no longer names: a repair that broke off, or whose checks failed, closed nothing. Without the closed ones a
 * repair cannot see that it meets the same cause again; without the unconfirmed ones it believes they are done.
 */
function earlierFindingsOf(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openNow: readonly string[],
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: ReadonlyMap<string, HandoffReviewForm> | undefined,
): { closed: HandoffFinding[]; unconfirmed: HandoffFinding[] } {
  const history = pipeline.closingHistory ?? [];
  const lookAt = (at: { fixRound: number; closingRound: number }): HandoffStageThreadRecord[] =>
    collectReviewEvidence(stageThreads, { ...pipeline, ...at }).records;
  const regular = Array.from({ length: pipeline.fixRound + 1 }, (_, round) => lookAt({ fixRound: round, closingRound: 0 }));
  const looks = [...regular, ...Array.from(
    { length: Math.max(0, ...history.map(({ round }) => round)) },
    (_, index) => lookAt({ fixRound: pipeline.fixRound, closingRound: index + 1 }),
  )];

  const traces = new Map<string, FindingTrace>();
  const name = (look: number, id: string, text: string): void => {
    const namedBy = (looks[look] ?? []).flatMap(record => record.blockers
      .filter(item => splitFindingLabel(item.trim()).text === stripFindingLabel(text))
      .map(item => ({ record, tasks: reviews?.get(record.threadId)?.tasksByFinding.get(item) ?? [WHOLE_CHANGE] })));
    const before = traces.get(id);
    traces.set(id, {
      id,
      wordings: uniqueStrings([...(before?.wordings ?? []), text]),
      lastLook: look,
      reviewers: uniqueStrings(namedBy.map(({ record }) => record.modelRole)),
      tasks: uniqueStrings([...(before?.tasks ?? []), ...namedBy.flatMap(({ tasks }) => tasks)]),
    });
  };
  regular.forEach((_, round) => {
    for (const { id, text } of replayFindings(pipeline, stageThreads, round).findings) name(round, id, text);
  });
  for (const { round, openItems } of history) {
    for (const item of openItems) {
      const { label, text } = splitFindingLabel(item);
      // A closing round starts with what the review before it left open.
      if (label?.startsWith("F") === true) name(regular.length + round - 2, label, text);
    }
  }

  const confirmedSince = ({ lastLook, reviewers }: FindingTrace): boolean => looks.slice(lastLook + 1).some(records => {
    const answered = records.filter(record => record.status === "completed" && !answerIsMissing(record) && record.verdict !== "blocked");
    return reviewers.length > 0
      ? reviewers.every(reviewer => answered.some(({ modelRole }) => modelRole === reviewer))
      : records.length > 0 && answered.length === records.length;
  });
  const notedSince = ({ id, wordings, lastLook }: FindingTrace): boolean => looks.slice(lastLook).flat().some(({ threadId }) => {
    const form = reviews?.get(threadId);
    return form?.notedNumbers?.includes(id) === true || form?.noted.some(text => wordings.includes(text)) === true;
  });
  const left = idsOfSetAside(pipeline);
  const open = openNow.map(splitFindingLabel);
  const relevant = [...traces.values()].filter(trace =>
    !open.some(({ label, text }) => label === trace.id || trace.wordings.includes(text)) &&
    filterAcceptedFindings(trace.wordings, acceptedFindingIds).suppressed.length === 0 &&
    !notedSince(trace) &&
    // The code of a task that left the run is back to its start, so nothing of it was closed.
    (left.length === 0 || (trace.tasks.length > 0 && !trace.tasks.some(task => task === WHOLE_CHANGE || left.includes(task)))));
  const unconfirmed = relevant.filter(trace => !confirmedSince(trace));
  const closed = relevant.filter(trace => confirmedSince(trace) &&
    !unconfirmed.some(({ wordings }) => wordings.some(text => trace.wordings.includes(text))));
  const asFinding = ({ id, wordings }: FindingTrace): HandoffFinding => ({ id, text: wordings.at(-1)! });
  return { closed: closed.map(asFinding), unconfirmed: unconfirmed.map(asFinding) };
}

/**
 * Findings that hold nothing. The fixer gets those of the review it answers to; a reviewer gets all of its own, so
 * that a rare case does not become a blocker only because it is read a second time.
 */
function notedFindingsFor(
  stage: HandoffStage,
  modelRole: string,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  reviews: ReadonlyMap<string, HandoffReviewForm> | undefined,
): string[] {
  if (reviews === undefined || (stage !== "fixer" && stage !== "review_fanout")) return [];
  // A closing fixer answers only for the items of the judge.
  if (stage === "fixer" && (activeClosingRound(pipeline) > 0 || pipeline.fixRound === 0)) return [];
  return uniqueStrings(stageThreads
    .filter(record => record.stage === "review_fanout" && (stage === "review_fanout"
      ? record.modelRole === modelRole
      : baseStageKeyOf(record.stageKey) === reviewStageKey(record.modelRole, pipeline.fixRound - 1)))
    .flatMap(record => reviews.get(record.threadId)?.noted ?? []));
}

/**
 * What a closing round was given and what its checks found, each with one number for the reviewers and the judge.
 * New numbers count on from all closing rounds, because a closed item keeps its own.
 */
function closingItemsAndChecks(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  extra: readonly string[] = [],
): string[] {
  let next = highestLabel((pipeline.closingHistory ?? []).flatMap(entry => entry.openItems), "C");
  const texts = new Set<string>();
  return [...closingRoundOpenItems(pipeline), ...failedChecksOf(pipeline, stageThreads), ...extra].flatMap(item => {
    const { label, text } = splitFindingLabel(item.trim());
    if (text === "" || texts.has(text)) return [];
    texts.add(text);
    return [(label ?? "C" + String(next += 1)) + " " + text];
  });
}

/**
 * Everything the judge of this round has to settle. Each item has one number that the reviewers, the judge and
 * the fixer of the next round share: F for a finding, C for a failed check or unfinished work.
 */
function judgeOpenItems(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  extra: readonly string[] = [],
): string[] {
  const closing = activeClosingRound(pipeline) > 0;
  const { findings, highest } = replayFindings(pipeline, stageThreads, pipeline.fixRound);
  const { records, blockers } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const isOpen = (text: string): boolean => filterAcceptedFindings([text], acceptedFindingIds).remaining.length > 0;
  const ledger = (pipeline.closingHistory ?? []).flatMap(entry => entry.openItems);
  const next = { F: Math.max(highest, highestLabel(ledger, "F")), C: highestLabel(ledger, "C") };
  const items = new Map<string, string>();
  const texts = new Set<string>();
  const add = (raw: string, kind: "F" | "C"): void => {
    const { label, text } = splitFindingLabel(raw.trim());
    if (text === "" || texts.has(text)) return;
    texts.add(text);
    const known = label === null ? undefined : items.get(label);
    // Reviewers of a closing round answer by the number of the item; their words belong to that item.
    if (label !== null && known !== undefined) items.set(label, known + STILL_OPEN + text);
    else items.set(kind + String(next[kind] += 1), text);
  };
  const keep = (label: string, text: string): void => {
    items.set(label, text);
    texts.add(text);
  };
  if (closing) {
    for (const item of closingItemsAndChecks(pipeline, stageThreads)) {
      const { label, text } = splitFindingLabel(item);
      if (items.has(label!)) add(text, "C");
      else keep(label!, text);
      next.C = Math.max(next.C, highestLabel([item], "C"));
    }
  } else {
    for (const finding of findings) if (isOpen(finding.text)) keep(finding.id, finding.text);
    // Nobody confirmed the repair of what a missing reviewer had found, so the judge has to.
    for (const record of records.filter(answerIsMissing)) {
      for (const { id, text } of previousFindingsOf(record.modelRole, pipeline, stageThreads, acceptedFindingIds)) {
        if (!items.has(id)) keep(id, text + " [found by " + record.modelRole + " in an earlier round; check that the repair closed it]");
      }
    }
  }
  for (const item of failedChecksOf(pipeline, stageThreads)) add(item, "C");
  if (closing) for (const blocker of blockers) add(blocker, "F");
  for (const item of extra) add(item, "C");
  for (const line of missingReviewLines(records)) add(line, "C");
  return [...items].map(([label, text]) => label + " " + text);
}

/**
 * Gives the items of a new closing round their numbers before they are stored. An item the judge was shown keeps
 * its number, a new finding gets the next F, and everything a program or a worker reports the next C.
 */
export function numberClosingItems(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openItems: readonly string[],
  isFinding: (item: string) => boolean = () => false,
): string[] {
  const shown = judgeOpenItems(pipeline, stageThreads);
  const ledger = [
    ...shown, ...(pipeline.closingHistory ?? []).flatMap(entry => entry.openItems),
    ...numberedBlockersOfRound(pipeline, stageThreads, pipeline.fixRound),
  ];
  const known = new Set(ledger.map(item => splitFindingLabel(item).label));
  const labelOfText = new Map([...ledger].reverse().flatMap(item => {
    const { label, text } = splitFindingLabel(item);
    // The words of a reviewer stand behind the item it answered for.
    return text.split(STILL_OPEN).map(part => [part, label] as const);
  }));
  const next = {
    F: Math.max(replayFindings(pipeline, stageThreads, pipeline.fixRound).highest, highestLabel(ledger, "F")),
    C: highestLabel(ledger, "C"),
  };
  const items = new Map<string, string>();
  const texts = new Set<string>();
  for (const raw of openItems) {
    const written = splitFindingLabel(raw.trim());
    if (written.text === "" || texts.has(written.text)) continue;
    texts.add(written.text);
    const label = labelOfText.get(raw.trim()) ?? labelOfText.get(written.text) ?? written.label;
    if (label !== null && known.has(label)) {
      // The judge and the reviewers answer for the same item, each in its own words.
      const before = items.get(label);
      items.set(label, before === undefined ? written.text : before + STILL_OPEN + written.text);
    } else {
      const kind = isFinding(raw) ? "F" : "C";
      items.set(kind + String(next[kind] += 1), written.text);
    }
  }
  return [...items].map(([label, text]) => label + " " + text);
}

/** The last review of the plan that ended with a verdict, before this round. */
function lastPlanReview(stageThreads: readonly HandoffStageThreadRecord[], beforeRound: number): HandoffStageThreadRecord | null {
  for (let round = beforeRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, singletonStageKey("plan_critic", round));
    if (record !== null && record.status === "completed" && !answerIsMissing(record)) return record;
  }
  return null;
}

/** The last architect before this round that delivered a plan. */
function lastDeliveredPlan(stageThreads: readonly HandoffStageThreadRecord[], beforeRound: number): HandoffStageThreadRecord | null {
  for (let round = beforeRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, singletonStageKey("spec_architect", round));
    if (record !== null && record.verdict === "pass" && record.waveTasks.length > 0) return record;
  }
  return null;
}

export function planProblems(pipeline: HandoffPipelineRecord, tasks: readonly HandoffWaveTask[]): string[] {
  return [...validateHandoffWaveTaskGraph(tasks), ...(isCodeRun(pipeline) ? tasks.flatMap(taskSizeProblems) : [])].slice(0, 40);
}

/** What the plan of this round has to settle: the last review of the plan, or what a program found in it. */
function owedPlanBlockers(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
): string[] {
  const review = lastPlanReview(stageThreads, round);
  if (stage === "plan_critic") return review?.blockers ?? [];
  const plan = lastDeliveredPlan(stageThreads, round);
  const roundOf = (record: HandoffStageThreadRecord): number =>
    parsePlanStageRound(baseStageKeyOf(record.stageKey), record.stage as "spec_architect" | "plan_critic") ?? 0;
  // A plan that came after the last review was sent back by the program, which still knows why.
  return plan !== null && (review === null || roundOf(plan) > roundOf(review))
    ? planProblems(pipeline, plan.waveTasks)
    : review?.blockers ?? [];
}

function failedChecksOf(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  const record = findStageThread(
    stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)),
  );
  if (record === null || record.status === "running" || record.verdict === "pass") return [];
  return uniqueStrings([...record.blockers, ...(record.error === null ? [] : [record.error])]);
}

function missingReviewLines(records: readonly HandoffStageThreadRecord[]): string[] {
  return records.filter(answerIsMissing).map(record => record.modelRole + " review unavailable: " +
    (record.status === "completed" ? "it ended without a verdict every time" : recordFailureReason(record)));
}

/**
 * What a stage has to deal with when whoever starts it did not say so. An agent that is asked again or
 * replaced after a lost connection must know the same as the first one.
 */
function owedBlockers(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  planRound = 0,
): string[] {
  const closing = activeClosingRound(pipeline) > 0;
  if (stage === "spec_architect" || stage === "plan_critic") {
    return owedPlanBlockers(stage, pipeline, stageThreads, planRound);
  }
  if ((stage === "fixer" || stage === "recovery_architect") && !closing && pipeline.fixRound > 0) {
    const before = { ...pipeline, fixRound: pipeline.fixRound - 1 };
    const findings = numberedBlockersOfRound(pipeline, stageThreads, before.fixRound, acceptedFindingIds);
    if (findings.length > 0) return findings;
    const checks = failedChecksOf(before, stageThreads).filter(item => !isMachineFaultBlocker(item));
    if (checks.length > 0) return checks;
    const reported = findStageThread(stageThreads, singletonStageKey("fixer", before.fixRound))?.blockers ?? [];
    if (reported.length > 0) return reported;
    // The repair before this one broke off without a word, so what it was started for is still to be done.
    for (let round = before.fixRound - 1; round >= 0; round -= 1) {
      const earlier = numberedBlockersOfRound(pipeline, stageThreads, round, acceptedFindingIds);
      if (earlier.length > 0) return earlier;
    }
    return [];
  }
  return [];
}

function spawnReviewFanoutActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[] = [],
): HandoffPlannerAction[] {
  const criticKinds = effectiveReviewCriticKinds(pipeline, stageThreads);
  return [
    { type: "mark_status", stage: "review_fanout" },
    makeSpawnAction("review_fanout", pipeline, criticKinds.map(criticKind => ({
      stageKey: reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline)),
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
    // The coder already failed on these items; another model of the same strength would repeat that.
    return "fixer-strong";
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
  origin?: { nodeId?: string | null; waveIndex?: number | null },
  closingRound = 0,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "fixer",
      fixRound: round,
      error: null,
    },
    makeSpawnAction("fixer", { ...pipeline, fixRound: round, closingRound }, [{
      stageKey: singletonStageKey("fixer", round, closingRound),
      role: "code-worker",
      modelRole: forceStrong ? "fixer-strong" : fixerModelRole(pipeline, round),
      title: closingRound > 0
        ? pipeline.title + " — closing round c" + String(closingRound) + "/" + String(MAX_CLOSING_ROUNDS)
        : fixerStageTitle(pipeline, round, forceStrong),
      waveIndex: origin?.waveIndex ?? null,
      nodeId: origin?.nodeId ?? null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

function spawnClosingFixerActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openItems: readonly string[],
  error?: string,
  origin?: { stage: HandoffStage; nodeId?: string | null },
  isFinding?: (item: string) => boolean,
): HandoffPlannerAction[] {
  const closingPipeline = startClosingRound(
    pipeline, numberClosingItems(pipeline, stageThreads, openItems, isFinding), origin,
  );
  const round = activeClosingRound(closingPipeline);
  const items = closingRoundOpenItems(closingPipeline, round);
  return [
    {
      type: "mark_status",
      stage: "fixer",
      closingRound: round,
      closingHistory: closingPipeline.closingHistory ?? [],
      humanStopReason: null,
      ownerNeed: null,
      error: null,
    },
    makeSpawnAction("fixer", closingPipeline, [{
      stageKey: singletonStageKey("fixer", closingPipeline.fixRound, round),
      role: "code-worker",
      modelRole: "fixer-strong",
      title: pipeline.title + " — closing round c" + String(round) + "/" + String(MAX_CLOSING_ROUNDS),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers: items, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

function waveClosingRecoveryActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[],
  error: string,
  originNodeId: string | null,
): HandoffPlannerAction[] {
  const round = activeClosingRound(pipeline);
  const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
    ? "cap_reached" as const
    : round > 0 && closingNoProgressStreak(pipeline, blockers) >= 2
      ? "no_progress" as const
      : null;
  if (originNodeId !== null && repairsOfOneTask(pipeline, stageThreads, originNodeId) >= SET_ASIDE_AFTER_REPAIRS) {
    const goOn = waveSetAsideActions(pipeline, stageThreads, originNodeId, blockers);
    if (goOn !== null) return goOn;
  }
  if (stopReason !== null) {
    const reasonText = stopReason === "cap_reached"
      ? "Wave recovery stopped because the four-round closing cap was reached with open items remaining: " +
        blockers.slice(0, 4).join("; ")
      : "Wave recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
        blockers.slice(0, 4).join("; ");
    // Remaining human stop: measured wave-recovery progress really stopped after autonomous closing rounds.
    return humanStopActions(
      pipeline,
      "no_progress",
      null,
      "Autonomous closing rounds stopped without progress",
      reasonText,
      "error",
    ).map((action) =>
      action.type === "mark_status" ? { ...action, stage: "wave_exec" as const } : action
    );
  }
  return spawnClosingFixerActions(
    pipeline,
    stageThreads,
    blockers,
    error,
    { stage: "wave_exec", nodeId: originNodeId },
  );
}

function spawnRecoveryArchitectActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[],
  error?: string,
  origin?: { nodeId?: string | null; waveIndex?: number | null },
): HandoffPlannerAction[] {
  // A missing stage row means the transition already reserved the recovery round.
  const recoveryRound = pipeline.stage === "recovery_architect" ? pipeline.fixRound : pipeline.fixRound + 1;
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
      waveIndex: origin?.waveIndex ?? null,
      nodeId: origin?.nodeId ?? null,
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
  return stripFindingLabel(text)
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
  if (fpA !== "" && fpA === fpB) {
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

function closingItemsProgress(
  previousItems: readonly string[],
  currentItems: readonly string[],
): boolean {
  if (currentItems.length === 0) {
    return true;
  }
  if (previousItems.length === 0) {
    return false;
  }
  if (currentItems.length < previousItems.length) {
    return true;
  }
  return currentItems.some((item) =>
    !previousItems.some((previous) => blockersMatchSemantically(item, previous))
  );
}

function closingRoundOpenItems(
  pipeline: HandoffPipelineRecord,
  round = activeClosingRound(pipeline),
): string[] {
  return (pipeline.closingHistory ?? []).find((entry) => entry.round === round)?.openItems ?? [];
}

function closingNoProgressStreak(
  pipeline: HandoffPipelineRecord,
  currentItems: readonly string[],
): number {
  const round = activeClosingRound(pipeline);
  if (round <= 0) {
    return 0;
  }
  const history = pipeline.closingHistory ?? [];
  const entryFor = (r: number): HandoffClosingHistoryEntry | undefined =>
    history.find((entry) => entry.round === r);
  const currentEntry = entryFor(round);
  let streak = closingItemsProgress(currentEntry?.openItems ?? [], currentItems) ? 0 : 1;
  if (streak === 0) {
    return 0;
  }
  for (let index = round; index > 1; index -= 1) {
    const entry = entryFor(index);
    const previousEntry = entryFor(index - 1);
    if (
      entry === undefined ||
      previousEntry === undefined ||
      entry.openItems.length === 0 ||
      previousEntry.openItems.length === 0 ||
      entry.originStage !== previousEntry.originStage ||
      entry.originNodeId !== previousEntry.originNodeId
    ) {
      break;
    }
    if (closingItemsProgress(previousEntry.openItems, entry.openItems)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

function planRevisionNoProgressStreak(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
  round: number,
  stage: "plan_critic" | "spec_architect" = "plan_critic",
): number {
  const blockedItems = (index: number): string[] => {
    const record = findStageThread(stageThreads, singletonStageKey(stage, index));
    if (record === null || (stage === "spec_architect" && record.verdict !== "blocked")) {
      return [];
    }
    return record.blockers;
  };
  let streak = 0;
  for (let index = round; index > 0; index -= 1) {
    const current = index === round ? currentItems : blockedItems(index);
    const previous = blockedItems(index - 1);
    if (current.length === 0 || previous.length === 0 || closingItemsProgress(previous, current)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

const OWNER_INPUT_BLOCKER_RE =
  /\b(?:captcha|login\s+(?:required|needed|wall|credentials?)|(?:requires?|needs?|needed|missing|without|supply|provide|enter)\s+(?:a\s+|an\s+|the\s+|valid\s+|live\s+|real\s+)*(?:login|log\s*in|sign\s*in|credentials?|password|secret|api\s+key|access\s+(?:token|key|permission)|oauth|2fa|otp)|permission\s+denied|paid\s+spend|spend\s+(?:cap|approval)|owner\s+(?:must|needs?\s+to|approval|decision|input)|human\s+(?:decision|input|approval)|product\s+decision|explicit\s+owner\s+approval)\b/i;

const NO_GO_BLOCKER_RE =
  /\b(?:no[- ]?go|data\s+loss|secret\s+(?:leak|exposure)|leak(?:s|ed)?\s+secrets?|breaks?\s+the\s+approved\s+goal)\b/i;

function inferStopReasonFromItems(items: readonly string[]): HandoffHumanStopReason | null {
  if (items.some((item) => NO_GO_BLOCKER_RE.test(item))) {
    return "no_go";
  }
  if (items.some((item) => OWNER_INPUT_BLOCKER_RE.test(item))) {
    return "owner_input";
  }
  return null;
}

/**
 * Returns the immediate human stop for owner-only input or a No-Go item, or null when agents can continue.
 * Checked before any retry or fixer so a CAPTCHA/login/No-Go item never burns an agent round.
 *
 * The agent decides by its own field. A finding that merely mentions a login or data loss is a defect to
 * repair, so words are searched only in the items of an agent that left the field out.
 */
function ownerOnlyStopActions(
  pipeline: HandoffPipelineRecord,
  records: readonly HandoffStageThreadRecord[],
  stage: HandoffStage,
  subject: string,
  itemsOf: (record: HandoffStageThreadRecord) => readonly string[] = record => record.blockers,
): HandoffPlannerAction[] | null {
  const said = (["no_go", "owner_input"] as const)
    .map(reason => records.find(record => record.ownerStop?.reason === reason)?.ownerStop)
    .find(stop => stop !== undefined);
  const unsaid = records.filter(record => (record.ownerStop ?? null) === null).flatMap(itemsOf);
  const reason = said?.reason ?? inferStopReasonFromItems(unsaid);
  if (reason !== "owner_input" && reason !== "no_go") {
    return null;
  }
  const ownerNeed = said?.need ?? firstOwnerNeed(unsaid, null) ?? records.flatMap(itemsOf).slice(0, 3).join("; ");
  return humanStopActions(
    pipeline,
    reason,
    ownerNeed,
    reason === "no_go" ? subject + " crosses a No-Go boundary" : subject + " needs owner input",
    ownerNeed,
    reason === "no_go" ? "error" : "warn",
  ).map((action) => action.type === "mark_status" ? { ...action, stage } : action);
}

function firstOwnerNeed(items: readonly string[], fallback: string | null): string | null {
  const explicit = items.find((item) => OWNER_INPUT_BLOCKER_RE.test(item) || NO_GO_BLOCKER_RE.test(item));
  if (explicit !== undefined) {
    return explicit.replace(/\s+/g, " ").trim();
  }
  return fallback;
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

function canSpawnRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[],
  currentRound: number,
  isLastAttempt = false,
): boolean {
  if (countLlmStageSpawns(stageThreads) >= MAX_TOTAL_STAGE_SPAWNS) {
    return false;
  }
  if (stageThreads.some((record) => record.stage === "recovery_architect")) {
    return false;
  }
  const budget = resolveFixTierBudget(pipeline);
  if (!isLastAttempt && budget.twoTier && budget.fixerAttempts > 0 && currentRound <= budget.coderAttempts) {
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
      stageKey: singletonStageKey("merge_judge", pipeline.fixRound, activeClosingRound(pipeline)),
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
      stageKey: singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)),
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
  const plannedRays = researchRaysForPipeline(pipeline);
  const missingRays = plannedRays.filter(
    (ray) => findStageThread(stageThreads, researchStageKey(ray)) === null,
  );
  const records = plannedRays
    .map((ray) => findStageThread(stageThreads, researchStageKey(ray)))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const researchOwnerStop = ownerOnlyStopActions(
    pipeline,
    records,
    "research_fanout",
    "Research",
  );
  if (researchOwnerStop !== null) {
    return researchOwnerStop;
  }
  if (missingRays.length > 0) {
    return spawnResearchFanoutActions(pipeline, missingRays);
  }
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
      (records.length === 1 ? "the research pass failed: " : "all " + String(records.length) + " parallel research rays failed: ") +
        reasons.join("; "),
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

/**
 * One small, harmless task has nothing a plan review could compare: no split, no order, no overlap.
 * The reviewer of the change still checks it against the goal.
 */
function isCodeRun(pipeline: HandoffPipelineRecord): boolean {
  return (pipeline.routePlan ?? null) !== null;
}

function planNeedsNoCritic(pipeline: HandoffPipelineRecord, tasks: readonly HandoffWaveTask[]): boolean {
  const plan = pipeline.routePlan ?? null;
  if (plan === null || plan.size !== "normal" || tasks.length !== 1) {
    return false;
  }
  const paths = tasks[0]!.ownsPaths;
  return paths.length > 0 && !paths.some((path) => path.includes("*")) && !plan.reviewers.includes("security-critic") &&
    riskTagsOfPaths(paths, plan.riskZones).length === 0;
}

function progressSpecArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent = { type: "manual.resume" },
  planCheckedByForm = false,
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
      round > 0 ? { planRevisionRound: round } : {},
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict !== "pass") {
    const blockers = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
    const onlyMissingStatus = blockers.length === 1 && blockers[0] === MISSING_STATUS_BLOCKER;
    const hardRevisionCap = MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS;
    if (onlyMissingStatus && round < hardRevisionCap && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
      const nextRound = round + 1;
      return spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          error: "The previous architect ended without handing in a result; write the plan again and hand it in as your instructions say.",
        },
      );
    }
    const specOwnerStop = ownerOnlyStopActions(pipeline, [record], "spec_architect", "Spec", () => blockers);
    if (specOwnerStop !== null) {
      // Remaining human stop: the architect reported input only the owner can supply, or a No-Go boundary.
      return specOwnerStop;
    }
    // Agent-fixable planning items (for example an invalid dependency graph) get another architect
    // revision under the same progress rule as plan critic revisions.
    const noProgressStreak = planRevisionNoProgressStreak(stageThreads, blockers, round, "spec_architect");
    if (
      round < hardRevisionCap &&
      noProgressStreak < 2 &&
      countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS
    ) {
      const nextRound = round + 1;
      return spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          blockers,
          error: "Previous spec architect round ended blocked on items agents can resolve; resolve them and emit a valid plan. " +
            "Use stopReason owner_input only for input that only the owner can supply.",
        },
      );
    }
    const specReasonText = noProgressStreak >= 2
      ? "Spec revision stopped because the architect's open items did not shrink or change for two consecutive rounds: " +
        blockers.slice(0, 4).join("; ")
      : "Spec revision stopped after the extended revision budget; open items remain: " + blockers.slice(0, 4).join("; ");
    // Remaining human stop: measured spec progress really stopped after the extended revision budget.
    return humanStopActions(
      pipeline,
      "no_progress",
      null,
      "Spec revision stopped without progress",
      specReasonText,
      "warn",
    ).map((action) =>
      action.type === "mark_status" ? { ...action, stage: "spec_architect" as const } : action
    );
  }
  if (record.status !== "completed" || record.verdict !== "pass") {
    return failPipelineActions(pipeline, "spec architect did not pass: " + recordFailureReason(record));
  }
  const mayAskAgain = round < MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS &&
    countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS;
  const earlierPlan = lastDeliveredPlan(stageThreads, round);
  if (record.waveTasks.length === 0 && (pipeline.waveTasks.length === 0 || earlierPlan !== null) && mayAskAgain) {
    const answersWithoutPlan = stageThreads.filter(other =>
      other.stage === "spec_architect" && other.verdict === "pass" && other.waveTasks.length === 0).length;
    if (answersWithoutPlan <= MAX_TRANSIENT_RETRIES_PER_STAGE) {
      return spawnSingletonActions(pipeline, "spec_architect", "pm-readonly", "spec-architect", round + 1, {
        planRevisionRound: round + 1,
        error: "The previous answer held no plan that can be read: the tasks were missing, or one of them lacked a required field. " +
          "Hand in the whole plan, unchanged tasks included.",
      });
    }
  }
  const tasks = record.waveTasks.length > 0 ? record.waveTasks : pipeline.waveTasks;
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "spec architect passed without emitting wave tasks");
  }
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  // Only once: a plan that is still large afterwards goes on, because a slow run is better than none.
  // An earlier answer without a plan was no plan, so it does not use up this chance.
  const firstPlan = earlierPlan === null;
  const problems = !firstPlan ? [] : planCheckedByForm ? validationErrors : planProblems(pipeline, tasks);
  if (problems.length > 0 && mayAskAgain) {
    return [
      // The next architect is a new agent: without the stored plan it could not keep the good tasks.
      { type: "mark_status", stage: "spec_architect", waveTasks: [...tasks] },
      ...spawnSingletonActions({ ...pipeline, waveTasks: [...tasks] }, "spec_architect", "pm-readonly", "spec-architect", round + 1, {
        planRevisionRound: round + 1,
        blockers: problems,
        error: "A program checked the plan before any reviewer saw it and sent it back. Correct the listed tasks and emit the whole plan again.",
      }),
    ];
  }
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid spec architect wave task graph: " + validationErrors.join("; "));
  }
  if (firstPlan && planNeedsNoCritic(pipeline, tasks)) {
    return startWaveExecutionActions({ ...pipeline, waveTasks: [...tasks] }, tasks);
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
      round,
      round > 0 ? { planRevisionRound: round } : {},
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
    return spawnSingletonActions(
      pipeline,
      "plan_critic",
      "critic",
      "plan-critic",
      round,
      round > 0 ? { planRevisionRound: round } : {},
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass") {
    return startWaveExecutionActions(pipeline, effectiveWaveTasks(pipeline));
  }
  if (record.status === "completed" && answerIsMissing(record)) {
    // The plan has no fault that an architect could correct: its reviewer did not answer.
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, NO_VERDICT_RETRY_TEXT) ??
      failPipelineActions(pipeline, "the plan reviewer ended without a verdict every time");
  }
  const currentBlockers =
    record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  // Remaining human stop: planning requires owner-only input or crosses a No-Go boundary.
  const planOwnerStop = ownerOnlyStopActions(pipeline, [record], "plan_critic", "Plan", () => currentBlockers);
  if (planOwnerStop !== null) return planOwnerStop;
  const noProgressStreak = planRevisionNoProgressStreak(stageThreads, currentBlockers, round);
  const hardRevisionCap = MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS;
  if (round < hardRevisionCap && noProgressStreak < 2) {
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
  const reasonText = noProgressStreak >= 2
    ? "Plan revision stopped because the critic's open items did not shrink or change for two consecutive rounds."
    : "Plan revision stopped after four closing revision rounds beyond the normal cap; open items remain: " +
      currentBlockers.slice(0, 4).join("; ");
  // Remaining human stop: measured planning progress really stopped after the extended revision budget.
  return humanStopActions(
    pipeline,
    "no_progress",
    null,
    "Plan revision stopped without progress",
    reasonText,
    "warn",
  );
}

function latestWaveRecordsByNode(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord[] {
  const latestWaveRecordByNode = new Map<string, HandoffStageThreadRecord>();
  const left = new Set(idsOfSetAside(pipeline));
  for (const record of stageThreads) {
    if (record.stage !== "wave_exec" || (record.nodeId !== null && left.has(record.nodeId))) {
      continue;
    }
    latestWaveRecordByNode.set(record.nodeId ?? baseStageKeyOf(record.stageKey), record);
  }
  return [...latestWaveRecordByNode.values()];
}

export function repairedWaveNodeIds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  const fixed: string[] = [];
  for (const entry of pipeline.closingHistory ?? []) {
    if (entry.originStage !== "wave_exec" || entry.originNodeId === undefined) {
      continue;
    }
    const fixer = findStageThread(stageThreads, singletonStageKey("fixer", 0, entry.round));
    if (
      fixer !== null &&
      fixer.status === "completed" &&
      fixer.verdict === "pass" &&
      fixer.blockers.length === 0
    ) {
      fixed.push(entry.originNodeId);
    }
  }
  for (const record of stageThreads) {
    if (
      (record.stage === "fixer" || record.stage === "recovery_architect") &&
      record.status === "completed" &&
      record.verdict === "pass" &&
      record.blockers.length === 0 &&
      record.nodeId !== null
    ) {
      fixed.push(record.nodeId);
    }
  }
  return uniqueStrings(fixed);
}

function completedPassNodeIds(
  stageThreads: readonly HandoffStageThreadRecord[],
  additionalCompletedNodeIds: readonly string[] = [],
): string[] {
  return uniqueStrings([
    ...stageThreads
      .filter(record =>
        record.stage === "wave_exec" &&
        record.status === "completed" &&
        record.verdict === "pass" &&
        record.nodeId !== null)
      .map(record => record.nodeId as string),
    ...additionalCompletedNodeIds,
  ]);
}

/** Of every wave: a task whose needs are met starts beside the wave before it. */
function runningWaveNodeIds(stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  return stageThreads
    .filter(record =>
      record.stage === "wave_exec" &&
      record.status === "running" &&
      record.nodeId !== null)
    .map(record => record.nodeId as string);
}

function progressAfterWaveExecution(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  if (pipeline.routeKind === "research") {
    return completePipelineActions(pipeline, "research completed and reported to the parent thread");
  }
  return requiresStage0Verification(pipeline)
    ? runStage0Actions(pipeline)
    : spawnReviewFanoutActions(pipeline, stageThreads);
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
  // Keep only the latest attempt per nodeId so transient retries supersede earlier failed runs.
  const latestWaveRecords = latestWaveRecordsByNode(pipeline, stageThreads);
  const closingFixed = new Set(repairedWaveNodeIds(pipeline, stageThreads));
  const wasClosingFixed = (record: HandoffStageThreadRecord): boolean =>
    record.nodeId !== null && closingFixed.has(record.nodeId);
  const runningNodeIds = runningWaveNodeIds(stageThreads);
  const ownerStop = ownerOnlyStopActions(
    pipeline,
    latestWaveRecords.filter(record =>
      !wasClosingFixed(record) && record.status !== "running" && record.verdict !== "pass"
    ),
    "wave_exec",
    "Wave work",
  );
  if (ownerStop !== null) return ownerStop;
  const blockedRecord = latestWaveRecords.find(record =>
    record.status === "completed" && record.verdict === "blocked" && !wasClosingFixed(record));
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
        ["Worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " ended without handing in a result; verify its workspace diff and report the evidence."],
        MISSING_STATUS_BLOCKER,
        false,
        { nodeId: blockedRecord.nodeId, waveIndex: blockedRecord.waveIndex },
      );
    }
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "Wave worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " reported blocked",
      blockedRecord.nodeId,
    );
  }
  const failedWaveRecord = latestWaveRecords.find(record =>
    !wasClosingFixed(record) &&
    (record.status === "failed" ||
      record.status === "archived" ||
      (record.status === "completed" && record.verdict === "fail")));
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
    const failedOwnerStop = ownerOnlyStopActions(pipeline, [failedWaveRecord], "wave_exec", "Wave work", () => blockers);
    if (failedOwnerStop !== null) {
      // Remaining human stop: the failed wave needs owner-only input or hit a No-Go boundary.
      return failedOwnerStop;
    }
    const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
    if (
      failedWaveRecord.status === "completed" &&
      pipeline.fixRound < fixBudget &&
      countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS
    ) {
      return spawnFixerActions(
        pipeline,
        pipeline.fixRound + 1,
        blockers,
        recordFailureReason(failedWaveRecord),
        false,
        { nodeId: failedWaveRecord.nodeId, waveIndex: failedWaveRecord.waveIndex },
      );
    }
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " did not pass: " + recordFailureReason(failedWaveRecord),
      failedWaveRecord.nodeId,
    );
  }

  const completedNodeIds = completedPassNodeIds(stageThreads, [...closingFixed]);
  // The first wave that is not finished; tasks of later ones may already be done or at work.
  const waveIndex = waveIndexes.find(index => index >= currentWaveIndex &&
    tasks.some(task => task.waveIndex === index && !completedNodeIds.includes(task.nodeId)));
  if (waveIndex === undefined) {
    return progressAfterWaveExecution(pipeline, stageThreads);
  }
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex,
    completedNodeIds,
    runningNodeIds,
    maxParallelWorkers: pipeline.maxParallelWorkers,
    pilotFirstRequired: pipeline.pilotFirstRequired,
  });
  if (selected.length === 0 && runningNodeIds.length === 0) {
    return failPipelineActions(pipeline, "wave scheduler made no progress in wave " + String(waveIndex));
  }
  return [
    ...(waveIndex === pipeline.currentWaveIndex ? [] : [{ type: "mark_status" as const, currentWaveIndex: waveIndex }]),
    ...(selected.length === 0 ? [] : [spawnWaveTasksAction({ ...pipeline, currentWaveIndex: waveIndex }, selected)]),
  ];
}

/** Reviewers of the current round. The real change may add some to the route plan; who once reviewed the run stays. */
export function effectiveReviewCriticKinds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): string[] {
  const workType = effectivePipelineWorkType(pipeline);
  if (pipeline.routePlan !== null && pipeline.routePlan !== undefined) {
    return reviewersForRoutePlan(
      pipeline.routePlan, pipeline.reviewChange,
      stageThreads.filter(record => record.stage === "review_fanout").map(record => record.modelRole),
    );
  }
  // Two-Way Door Quick-Loop (ADR-006): low-risk small reversible fixes run a single focused critic
  // instead of a multi-critic fan-out while preserving Stage-0 and Merge Judge safety checks.
  if (pipeline.quickLoopEligible === true && pipeline.routeKind === "fix") {
    return workType === "frontend-design" ? ["visual-critic"] : ["code-critic"];
  }
  const kinds = handoffReviewCriticKindsForRoute(pipeline.routeKind, workType);
  if (!requiresStage0Verification(pipeline) || kinds.includes("code-critic") || kinds.includes("visual-critic")) return kinds;
  const files = [
    ...pipeline.waveTasks.flatMap(task => task.ownsPaths),
    ...(pipeline.reviewChange?.files ?? []).map(file => file.path), ...(pipeline.reviewChange?.otherPaths ?? []),
  ];
  return [...kinds, "code-critic", ...(riskTagsOfPaths(files).length > 0 ? ["security-critic"] : [])];
}

function collectReviewEvidence(
  stageThreads: readonly HandoffStageThreadRecord[],
  pipeline: HandoffPipelineRecord,
  acceptedFindingIds?: ReadonlySet<string>,
): { records: HandoffStageThreadRecord[]; blockers: string[]; advisories: string[]; suppressed: string[]; clean: boolean } {
  const criticKinds = effectiveReviewCriticKinds(pipeline, stageThreads);
  const records = criticKinds
    .map(criticKind => findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline))))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const blockers: string[] = [];
  const advisories: string[] = [];
  const suppressed: string[] = [];
  let clean = true;
  // A missing review is no finding: it is asked for again, and in the end the judge does it.
  for (const record of records.filter(candidate => !answerIsMissing(candidate))) {
    // Runs stored before v1.11 may hold the marker beside real findings.
    const filtered = filterAcceptedFindings(
      record.blockers.filter(item => item !== MISSING_STATUS_BLOCKER), acceptedFindingIds,
    );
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

/** The parent chat learns it at once: the task can be reworked while the rest of the run is still checked. */
function setAsideNotice(pipeline: HandoffPipelineRecord, entry: HandoffSetAside): HandoffPlannerAction {
  const ids = entry.tasks.map(task => task.nodeId).join(", ");
  return notifyAction(
    pipeline, "warn", "The run goes on without " + ids,
    ids + " still had open findings after the repairs, so the rest is finished without it. Findings and the local branch " +
      "with the work so far: setAside in graph_orchestrator_handoff_status. Correct the card and start it as a run of its own " +
      "once this one is delivered.",
  );
}

/** Lets the other coders' tasks go on without one that nobody could finish. */
function waveSetAsideActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string,
  blockers: readonly string[],
): HandoffPlannerAction[] | null {
  const without = setTasksAside(pipeline, [nodeId], blockers);
  if (without === null) return null;
  // Waves run one after another: when this one is empty now, all before it are done.
  const waves = without.pipeline.waveTasks.map(task => task.waveIndex);
  const later = waves.filter(waveIndex => waveIndex >= pipeline.currentWaveIndex);
  const currentWaveIndex = later.length > 0 ? Math.min(...later) : Math.max(...waves);
  const resumed: HandoffPipelineRecord = { ...without.pipeline, stage: "wave_exec", closingRound: 0, currentWaveIndex };
  return [
    {
      type: "mark_status",
      stage: "wave_exec",
      closingRound: 0,
      currentWaveIndex,
      waveTasks: resumed.waveTasks,
      setAside: resumed.setAside ?? [],
      error: null,
    },
    setAsideNotice(pipeline, without.entry),
    ...progressWaveExecution(resumed, stageThreads),
  ];
}

function repairsOfOneTask(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string,
): number {
  return stageThreads.filter(({ stage, nodeId: own }) => own === nodeId && (stage === "fixer" || stage === "recovery_architect")).length +
    (pipeline.closingHistory ?? []).filter(({ originStage, originNodeId }) => originStage === "wave_exec" && originNodeId === nodeId).length;
}

/**
 * Repairs after checks or reviews, counted anew once a task left: what is open after that was not open before.
 * Those of a single coder's task came before anybody had read the change.
 */
function repairsOfTheWhole(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): number {
  const history = pipeline.closingHistory ?? [];
  const lastLeft = Math.max(0, ...history.filter(({ originStage }) => originStage === "review_fanout").map(({ round }) => round));
  const closing = history.filter(({ round, originStage }) => round > lastLeft && originStage === undefined &&
    findStageThread(stageThreads, singletonStageKey("fixer", 0, round)) !== null).length;
  if (lastLeft > 0) return closing;
  let repairs = closing;
  for (let round = 1; round <= pipeline.fixRound; round += 1) {
    const record = findStageThread(stageThreads, singletonStageKey("fixer", round)) ??
      findStageThread(stageThreads, singletonStageKey("recovery_architect", round));
    if (record !== null && record.nodeId === null) repairs += 1;
  }
  return repairs;
}

/** Lets the accepted tasks go on without those that still have findings after the repairs. */
function reviewSetAsideActions(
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

/**
 * True when a judge could only repeat what the checks and the reviewers said. Text without checks, a check that gave
 * no answer, a reviewer who answered without the form and a change to payments, access, data or deployment still get
 * a second look at the whole.
 */
function nothingLeftToWeigh(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  reviewers: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, HandoffReviewForm> | undefined,
): boolean {
  if (!requiresStage0Verification(pipeline) || riskTierOfRun(pipeline) === "high") return false;
  // A pass read out of free text may be half an answer; only the form says for sure that nothing was found.
  if (!reviewers.every(({ threadId }) => forms?.has(threadId) === true)) return false;
  const checks = findStageThread(stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)));
  return checks !== null && checks.status === "completed" && checks.verdict === "pass" && checks.blockers.length === 0 &&
    checks.error === null && !namesUncheckedParts(checks.summary);
}

/** The run is done, unless this installation wants the owner to say so. */
function finishGreenActions(pipeline: HandoffPipelineRecord, summary: string): HandoffPlannerAction[] {
  if (pipeline.allowGreenAutoAdvance) return completePipelineActions(pipeline, summary);
  const approvalNeed = "Owner approval is required because green auto-advance is disabled for this installation.";
  // Remaining human stop: explicit owner configuration disables autonomous green advancement.
  return humanStopActions(
    pipeline, "owner_input", approvalNeed, "Owner approval is required before delivery", approvalNeed, "warn",
  );
}

function progressReviewFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  reviews?: ReadonlyMap<string, HandoffReviewForm>,
): HandoffPlannerAction[] {
  const criticKinds = effectiveReviewCriticKinds(pipeline, stageThreads);
  if (criticKinds.length === 0) {
    return completePipelineActions(pipeline, "route completed without a review fanout");
  }
  const { records, blockers, suppressed, clean } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const openItemsOf = (record: HandoffStageThreadRecord): string[] =>
    record.blockers.filter(item => blockers.includes(item));
  const reviewOwnerStop = ownerOnlyStopActions(
    pipeline,
    // Findings the owner accepted earlier stop nothing.
    records
      .filter(record => record.blockers.length === 0 || openItemsOf(record).length > 0)
      // The field belongs to the whole answer. With an accepted finding in it nobody can tell what it was about.
      .map(record => (record.ownerStop ?? null) !== null && record.blockers.some(item => suppressed.includes(item))
        ? { ...record, ownerStop: { reason: "none" as const, need: null } }
        : record),
    "review_fanout",
    "Review",
    openItemsOf,
  );
  if (reviewOwnerStop !== null) {
    return reviewOwnerStop;
  }
  const missingKinds = criticKinds.filter(criticKind =>
    findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline))) === null);
  if (missingKinds.length > 0) {
    return [makeSpawnAction("review_fanout", pipeline, missingKinds.map(criticKind => ({
      stageKey: reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline)),
      role: "critic" as const,
      modelRole: criticKind,
      title: pipeline.title + " — " + criticKind,
      waveIndex: null,
      nodeId: null,
      promptContext: { criticKind },
    })))];
  }
  // A reviewer that ended without a verdict is asked again, there is nothing to repair.
  const missing = records.filter(answerIsMissing);
  const silent = missing.filter(record => record.status === "completed");
  const askedAgain = silent.flatMap(record => spawnBoundedStageRetryActions(
    pipeline, stageThreads, record,
    NO_VERDICT_RETRY_TEXT,
  ) ?? []);
  if (askedAgain.length > 0) {
    return askedAgain;
  }
  if (records.some(record => record.status === "running")) {
    return [];
  }
  // When every reviewer broke off, something else is wrong. Reviewers that only stay silent leave it to the judge.
  if (missing.length > 0 && missing.length === records.length && silent.length === 0) {
    const firstFailed = missing[0]!;
    return failPipelineActions(pipeline, "review critic " + firstFailed.modelRole + " ended abnormally: " + recordFailureReason(firstFailed));
  }
  // A defect that another reviewer found is repaired first; every reviewer looks again after that.
  const canRepair = activeClosingRound(pipeline) === 0 && pipeline.routeKind !== "docs" &&
    pipeline.fixRound < resolveFixTierBudget(pipeline).totalBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS;
  const numbered = numberedBlockersOfRound(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds);
  if (missing.length > 0 && blockers.length > 0 && canRepair) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, numbered);
  }
  if (missing.length > 0) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (pipeline.routeKind === "docs" || clean) {
    return nothingLeftToWeigh(pipeline, stageThreads, records, reviews)
      ? finishGreenActions(pipeline, "The checks and all reviewers passed: " + criticKinds.join(", ") + ".")
      : spawnMergeJudgeActions(pipeline);
  }
  if (repairsOfTheWhole(pipeline, stageThreads) >= SET_ASIDE_AFTER_REPAIRS) {
    const stuck = tasksWithOpenFindings(records.map(record => ({ record, openItems: openItemsOf(record) })), reviews);
    // The numbers of the regular rounds say nothing about what a closing round found.
    const why = activeClosingRound(pipeline) > 0 ? blockers : numbered;
    const goOn = stuck === null ? null : reviewSetAsideActions(pipeline, stageThreads, stuck, why);
    if (goOn !== null) return goOn;
  }
  if (activeClosingRound(pipeline) > 0) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, pipeline.fixRound)) {
    return spawnRecoveryArchitectActions(pipeline, numbered);
  }
  return canRepair
    ? spawnFixerActions(pipeline, pipeline.fixRound + 1, numbered)
    : spawnMergeJudgeActions(pipeline);
}

function progressStage0Verify(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  directQuickLoopDelivery = false,
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline));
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
    const summary = event.type === "stage0.completed" ? event.summary : record?.summary;
    if (
      activeClosingRound(pipeline) === 0 &&
      directQuickLoopDelivery &&
      // Nobody has looked at how the rest does without a task that left.
      (pipeline.setAside ?? []).length === 0 &&
      // Once a reviewer looked at the run, its findings need an answer.
      !stageThreads.some(candidate => candidate.stage === "review_fanout") &&
      !namesUncheckedParts(summary) &&
      (pipeline.routePlan === null || pipeline.routePlan === undefined ||
        changeStayedTiny(pipeline.routePlan, pipeline.reviewChange)) &&
      pipeline.quickLoopEligible === true &&
      pipeline.routeKind === "fix" &&
      pipeline.allowGreenAutoAdvance
    ) {
      return completePipelineActions(
        pipeline,
        "Earned two-way-door quick-loop passed Stage-0 cleanly; delivered without redundant review ceremony.",
      );
    }
    return spawnReviewFanoutActions(
      pipeline,
      stageThreads,
      activeClosingRound(pipeline) > 0 ? closingRoundOpenItems(pipeline) : [],
    );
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
  const comparedWithStartingCode = effectiveBlockers.some((item) => item.startsWith(ENVIRONMENT_BLOCKER_PREFIX));
  if ((failureKind === "flaky_test" || (failureKind === "infra_ci" && !comparedWithStartingCode)) && !alreadyRetriedStage0) {
    return [{
      type: "run_host_stage0",
      stageKey: retryKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }
  if (failureKind === "infra_ci") {
    // No agent can repair the machine, so none is started; `continue` runs the same checks again.
    const need = "The checks cannot run on this machine. Repair that" +
      (pipeline.workspaceRoot === null ? "" : " in " + pipeline.workspaceRoot) +
      " and continue the run: it repeats the checks. " +
      effectiveBlockers.map((item) => item.replace(ENVIRONMENT_BLOCKER_PREFIX, "")).join(" | ");
    const bounded = need.length <= 1000 ? need : need.slice(0, 997) + "...";
    return humanStopActions(
      pipeline, "infrastructure_offline", bounded, "The checks cannot run on this machine", bounded, "error",
    );
  }
  // Faults of the machine stay in the evidence, but a fixer gets only what it can repair.
  const codeBlockers = effectiveBlockers.filter((item) => !isMachineFaultBlocker(item));
  if (activeClosingRound(pipeline) > 0) {
    return spawnReviewFanoutActions(
      pipeline,
      stageThreads,
      uniqueStrings([...closingRoundOpenItems(pipeline), ...effectiveBlockers]),
    );
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, codeBlockers, pipeline.fixRound)) {
    return spawnRecoveryArchitectActions(pipeline, codeBlockers, error);
  }
  const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
  if (pipeline.fixRound < fixBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
    return spawnFixerActions(pipeline, pipeline.fixRound + 1, codeBlockers, error);
  }
  return spawnMergeJudgeActions(pipeline, effectiveBlockers);
}

function closingFixerOpenItems(record: HandoffStageThreadRecord): string[] {
  return uniqueStrings([
    ...record.blockers,
    ...(record.status === "failed" || record.status === "archived"
      ? ["closing fixer ended abnormally: " + recordFailureReason(record)]
      : record.blockers.length === 0
        ? [recordFailureReason(record)]
        : []),
  ]);
}

function pendingWaveRepair(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord | undefined {
  const repaired = new Set([...repairedWaveNodeIds(pipeline, stageThreads), ...idsOfSetAside(pipeline)]);
  const pending = (record: HandoffStageThreadRecord): boolean =>
    record.nodeId !== null && !repaired.has(record.nodeId) &&
    record.status !== "running" && record.verdict !== "pass";
  const previous = findStageThread(stageThreads, singletonStageKey("fixer", pipeline.fixRound - 1));
  if (previous !== null && pending(previous)) {
    return previous;
  }
  const workers = latestWaveRecordsByNode(pipeline, stageThreads).filter(pending);
  return workers.find(worker => worker.verdict === "blocked") ?? workers[0];
}

function progressFixer(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("fixer", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    if (activeClosingRound(pipeline) > 0) {
      return spawnFixerActions(
        pipeline,
        pipeline.fixRound,
        closingRoundOpenItems(pipeline),
        undefined,
        true,
        undefined,
        activeClosingRound(pipeline),
      );
    }
    const origin = pendingWaveRepair(pipeline, stageThreads);
    return spawnFixerActions(
      pipeline, pipeline.fixRound, origin?.blockers ?? [],
      origin && recordFailureReason(origin),
      origin?.stage === "fixer" && (origin.status === "failed" || origin.status === "archived"),
      origin,
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (activeClosingRound(pipeline) > 0) {
    const closingEntry = (pipeline.closingHistory ?? []).find((entry) => entry.round === activeClosingRound(pipeline));
    const closingPassed =
      record.status === "completed" &&
      record.verdict === "pass" &&
      record.blockers.length === 0;
    if (closingEntry?.originStage === "wave_exec") {
      if (closingPassed) {
        const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec", closingRound: 0 };
        return [
          { type: "mark_status", stage: "wave_exec", closingRound: 0 },
          ...progressWaveExecution(resumedPipeline, stageThreads),
        ];
      }
      // The closing fixer's own report is the newest evidence for this node: its new items or owner-only
      // needs must drive the next step instead of the original worker's stale blockers.
      const fixerItems = closingFixerOpenItems(record);
      const waveOwnerStop = ownerOnlyStopActions(pipeline, [record], "wave_exec", "Wave work", () => fixerItems);
      if (waveOwnerStop !== null) {
        // Remaining human stop: the wave closing fixer needs owner-only input or hit a No-Go boundary.
        return waveOwnerStop;
      }
      return waveClosingRecoveryActions(
        pipeline,
        stageThreads,
        fixerItems,
        "Closing fixer for wave node " + (closingEntry.originNodeId ?? "unknown") + " did not pass: " +
          recordFailureReason(record),
        closingEntry.originNodeId ?? null,
      );
    }
    if (closingEntry?.originStage === "spec_architect" || closingEntry?.originStage === "plan_critic") {
      if (closingPassed) {
        const nextPlanRound = latestPlanRevisionRound(stageThreads) + 1;
        const resumedPipeline: HandoffPipelineRecord = {
          ...pipeline,
          stage: "spec_architect",
          closingRound: 0,
        };
        return [
          {
            type: "mark_status",
            stage: "spec_architect",
            closingRound: 0,
            error: null,
          },
          ...spawnSingletonActions(
            resumedPipeline,
            "spec_architect",
            "pm-readonly",
            "spec-architect",
            nextPlanRound,
            {
              planRevisionRound: nextPlanRound,
              ...(closingEntry.openItems.length > 0 ? { blockers: closingEntry.openItems } : {}),
            },
          ),
        ];
      }
      const blockers = closingFixerOpenItems(record);
      const planOwnerStop = ownerOnlyStopActions(pipeline, [record], closingEntry.originStage, "Plan", () => blockers);
      if (planOwnerStop !== null) return planOwnerStop;
      const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
        ? "cap_reached" as const
        : closingNoProgressStreak(pipeline, blockers) >= 2
          ? "no_progress" as const
          : null;
      if (stopReason !== null) {
        const reasonText = stopReason === "cap_reached"
          ? "Plan closing recovery stopped because the four-round closing cap was reached with open items remaining: " +
            blockers.slice(0, 4).join("; ")
          : "Plan closing recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
            blockers.slice(0, 4).join("; ");
        return humanStopActions(
          pipeline,
          "no_progress",
          null,
          "Plan revision stopped without progress",
          reasonText,
          "warn",
        ).map((action) =>
          action.type === "mark_status" ? { ...action, stage: closingEntry.originStage! } : action
        );
      }
      return spawnClosingFixerActions(
        pipeline,
        stageThreads,
        blockers,
        recordFailureReason(record),
        { stage: closingEntry.originStage },
      );
    }
    if (record.status === "failed" || record.status === "archived") {
      return spawnMergeJudgeActions(
        pipeline,
        uniqueStrings([
          ...closingRoundOpenItems(pipeline),
          ...record.blockers,
          "closing fixer ended abnormally: " + recordFailureReason(record),
        ]),
      );
    }
    if (record.status === "completed" && !closingPassed) {
      const blockers = closingFixerOpenItems(record);
      const ownerStop = ownerOnlyStopActions(pipeline, [record], "merge_judge", "Closing work", () => blockers);
      if (ownerStop !== null) {
        return ownerStop;
      }
      const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
        ? "cap_reached" as const
        : closingNoProgressStreak(pipeline, blockers) >= 2
          ? "no_progress" as const
          : null;
      if (stopReason !== null) {
        const reasonText = stopReason === "cap_reached"
          ? "Closing recovery stopped because the four-round closing cap was reached with open items remaining: " +
            blockers.slice(0, 4).join("; ")
          : "Closing recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
            blockers.slice(0, 4).join("; ");
        return humanStopActions(
          pipeline,
          "no_progress",
          null,
          "Autonomous closing rounds stopped without progress",
          reasonText,
          "error",
        ).map((action) =>
          action.type === "mark_status" ? { ...action, stage: "merge_judge" as const } : action
        );
      }
      return spawnClosingFixerActions(
        pipeline,
        stageThreads,
        blockers,
        recordFailureReason(record),
      );
    }
    return runStage0Actions(pipeline);
  }
  const fixBudget = resolveFixTierBudget(pipeline).totalBudget;
  const waveOrigin = record.nodeId === null ? undefined : { nodeId: record.nodeId, waveIndex: record.waveIndex };
  if (record.status === "failed" || record.status === "archived") {
    if (pipeline.fixRound < fixBudget) {
      return spawnFixerActions(
        pipeline,
        pipeline.fixRound + 1,
        record.blockers,
        recordFailureReason(record),
        true,
        { nodeId: record.nodeId, waveIndex: record.waveIndex },
      );
    }
    if (record.nodeId !== null) {
      // Wave work agents can continue: hand the node to a closing round instead of failing the run.
      return waveClosingRecoveryActions(
        pipeline,
        stageThreads,
        uniqueStrings([...record.blockers, "fixer for wave node " + record.nodeId + " ended abnormally: " + recordFailureReason(record)]),
        "fixer thread failed at the hard round cap: " + recordFailureReason(record),
        record.nodeId,
      );
    }
    return spawnMergeJudgeActions(
      pipeline,
      uniqueStrings([
        ...record.blockers,
        "fixer thread ended abnormally at the hard round cap: " + recordFailureReason(record),
      ]),
    );
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    if (record.nodeId !== null) {
      const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec" };
      return [
        { type: "mark_status", stage: "wave_exec" },
        ...progressWaveExecution(resumedPipeline, stageThreads),
      ];
    }
    return runStage0Actions(pipeline);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["fixer did not return a passing verdict"]),
  ]);
  const fixerOwnerStop = ownerOnlyStopActions(
    pipeline,
    [record],
    record.nodeId === null ? "fixer" : "wave_exec",
    record.nodeId === null ? "Fix" : "Wave work",
    () => blockers,
  );
  if (fixerOwnerStop !== null) {
    // Remaining human stop: the fixer reported owner-only input or a No-Go boundary.
    return fixerOwnerStop;
  }
  const goOnWithout = record.nodeId !== null && repairsOfOneTask(pipeline, stageThreads, record.nodeId) >= SET_ASIDE_AFTER_REPAIRS
    ? waveSetAsideActions(pipeline, stageThreads, record.nodeId, blockers)
    : null;
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, pipeline.fixRound, goOnWithout !== null)) {
    return spawnRecoveryArchitectActions(pipeline, blockers, recordFailureReason(record), waveOrigin);
  }
  if (goOnWithout !== null) return goOnWithout;
  if (pipeline.fixRound < fixBudget && countLlmStageSpawns(stageThreads) < MAX_TOTAL_STAGE_SPAWNS) {
    return spawnFixerActions(
      pipeline,
      pipeline.fixRound + 1,
      blockers,
      recordFailureReason(record),
      false,
      { nodeId: record.nodeId, waveIndex: record.waveIndex },
    );
  }
  if (record.nodeId !== null) {
    // The regular fixer budget is spent but the node is still wave work: keep its origin in a closing round
    // so the repaired node returns to wave execution and dependent tasks still run.
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "fixer budget for wave node " + record.nodeId + " exhausted: " + recordFailureReason(record),
      record.nodeId,
    );
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}

function progressRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("recovery_architect", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    const origin = pendingWaveRepair(pipeline, stageThreads);
    return spawnRecoveryArchitectActions(pipeline, origin?.blockers ?? [], origin && recordFailureReason(origin), origin);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass" && record.blockers.length === 0) {
    if (record.nodeId !== null) {
      // Wave-origin recovery repaired its node; resume unfinished waves before Stage-0.
      const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec" };
      return [
        { type: "mark_status", stage: "wave_exec" },
        ...progressWaveExecution(resumedPipeline, stageThreads),
      ];
    }
    return runStage0Actions(pipeline);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["recovery architect could not resolve automatically: " + recordFailureReason(record)]),
  ]);
  const recoveryOwnerStop = ownerOnlyStopActions(
    pipeline,
    [record],
    record.nodeId === null ? "recovery_architect" : "wave_exec",
    record.nodeId === null ? "Recovery" : "Wave work",
    () => blockers,
  );
  if (recoveryOwnerStop !== null) {
    // Remaining human stop: recovery needs owner-only input or hit a No-Go boundary.
    return recoveryOwnerStop;
  }
  if (record.nodeId !== null) {
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "recovery architect for wave node " + record.nodeId + " did not pass: " + recordFailureReason(record),
      record.nodeId,
    );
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

function requiresStage0Verification(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.routeKind !== "research" &&
    pipeline.routeKind !== "docs" &&
    (WORK_TYPE_PROFILES[effectivePipelineWorkType(pipeline)].requiresStage0Build || planOwnsCode(pipeline));
}

/** A plan made under the rules for texts may still change source files; those are checked and reviewed like any code. */
function planOwnsCode(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.waveTasks.some(task => task.ownsPaths.some(path => classifyRepoPath(path) === "code"));
}

function progressMergeJudge(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("merge_judge", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed") {
    if (event.type === "manual.resume") {
      // The retry may have failed to spawn before its row was inserted.
      const retry = spawnBoundedStageRetryActions(pipeline, stageThreads, record, recordFailureReason(record));
      if (retry !== null) return retry;
    }
    return failPipelineActions(pipeline, "merge judge ended abnormally: " + recordFailureReason(record));
  }
  if (answerIsMissing(record)) {
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, NO_VERDICT_RETRY_TEXT) ??
      failPipelineActions(pipeline, "the merge judge ended without a verdict every time");
  }
  const lane = derivedMergeLane(record);
  const currentRoundReview = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const hasUnresolvedCriticBlockers =
    currentRoundReview.records.length > 0 && !currentRoundReview.clean;
  const laneSummary = hasUnresolvedCriticBlockers && lane === "green"
    ? "judge returned green, but same-round review critics still have unresolved blockers: " +
      currentRoundReview.blockers.slice(0, 3).join("; ")
    : (record.summary ?? "merge verdict is not green");
  const stage0Required = requiresStage0Verification(pipeline);
  const currentRoundStage0 = stage0Required
    ? findStageThread(stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)))
    : null;
  const stage0VerificationPassed = !stage0Required ||
    (currentRoundStage0 !== null &&
      currentRoundStage0.status === "completed" &&
      currentRoundStage0.verdict === "pass" &&
      currentRoundStage0.blockers.length === 0 &&
      currentRoundStage0.error === null);
  const stage0OpenItems = stage0VerificationPassed
    ? []
    : ["Current-round Stage-0 verification has not passed; rerun it in the pipeline workspace and record its exit-code evidence before acceptance."];
  const openItemsFromEvidence = uniqueStrings([
    ...stage0OpenItems,
    ...record.blockers,
    ...(hasUnresolvedCriticBlockers ? currentRoundReview.blockers : []),
  ]);
  const openItems = openItemsFromEvidence.length > 0
    ? openItemsFromEvidence
    : [
        "Resolve " + lane + " merge verdict: " +
          (record.summary !== null && record.summary.trim() !== ""
            ? record.summary.replace(/\s+/g, " ").trim()
            : "rerun the missing verification checks and record their evidence"),
      ];
  const stopReason = record.ownerStop?.reason ?? pipeline.humanStopReason ?? inferStopReasonFromItems(openItems);
  const ownerNeed = record.ownerStop?.need ?? pipeline.ownerNeed ?? firstOwnerNeed(openItems, null) ?? laneSummary;

  if (stopReason === "owner_input" || stopReason === "no_go") {
    // Remaining human stop: the judge identified owner-only input or a No-Go boundary.
    return humanStopActions(
      pipeline,
      stopReason,
      ownerNeed,
      stopReason === "no_go" ? "No-Go boundary needs the owner" : "Owner input is needed to continue",
      ownerNeed,
      stopReason === "no_go" || lane === "red" ? "error" : "warn",
    );
  }

  if (
    lane === "green" &&
    record.verdict === "pass" &&
    record.blockers.length === 0 &&
    !hasUnresolvedCriticBlockers &&
    stage0VerificationPassed
  ) {
    return finishGreenActions(pipeline, record.summary ?? "green merge verdict auto-advanced safely");
  }

  const closingRound = activeClosingRound(pipeline);
  const usedClosingRounds = closingRoundsUsed(pipeline);
  const fromProgram = new Set([...stage0OpenItems, ...(openItemsFromEvidence.length > 0 ? [] : openItems)]);
  const isFinding = (item: string): boolean => !fromProgram.has(item);
  // Compared in the form in which the round before stored them, or the same item said twice would look like a change.
  const noProgressStreak = closingRound > 0
    ? closingNoProgressStreak(pipeline, numberClosingItems(pipeline, stageThreads, openItems, isFinding))
    : 0;
  const capReached = usedClosingRounds >= MAX_CLOSING_ROUNDS;
  if (capReached || noProgressStreak >= 2) {
    const reasonText = capReached
      ? "Closing rounds stopped after round c" + String(usedClosingRounds) + " because the four-round cap was reached with open items remaining."
      : "Closing rounds stopped because the judge's open items did not shrink or change for two consecutive rounds.";
    // Remaining human stop: measured progress really stopped after autonomous closing rounds.
    return humanStopActions(
      pipeline,
      "no_progress",
      null,
      "Autonomous closing rounds stopped without progress",
      reasonText,
      "error",
    );
  }

  return spawnClosingFixerActions(pipeline, stageThreads, openItems, undefined, undefined, isFinding);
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
      const eventDraft = textBeforeHandoffStatus(event.lastAssistantText);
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
  const draftPassed =
    record.status === "completed" &&
    record.verdict === "pass" &&
    record.blockers.length === 0;
  if (draftPassed) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  const items = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  const draftOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_draft", "Content draft", () => items);
  if (draftOwnerStop !== null) {
    return draftOwnerStop;
  }
  const retry = spawnBoundedStageRetryActions(
    pipeline,
    stageThreads,
    record,
    "Previous content draft did not produce a passing publishable draft; write a corrected draft without expanding scope.",
    items,
  );
  if (retry !== null) {
    return retry;
  }
  return contentHumanStopActions(
    pipeline,
    "Content draft could not produce a passing publishable draft after bounded retries: " + items.slice(0, 3).join("; "),
  );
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
  if (blockers.length > 0) {
    const voiceOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_voice_review", "Content review", () => blockers);
    if (voiceOwnerStop !== null) {
      return voiceOwnerStop;
    }
    if (canContinueContentRevision(pipeline, stageThreads, blockers)) {
      return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, blockers);
    }
    return contentHumanStopActions(pipeline, "Remaining editorial items: " + blockers.slice(0, 3).join("; "));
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

function contentRoundFeedbackItems(
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
): string[] {
  const detect = findStageThread(stageThreads, contentAiDetectStageKey(round));
  if (detect !== null && detect.blockers.length > 0) {
    return detect.blockers;
  }
  const voice = findStageThread(stageThreads, contentVoiceReviewStageKey(round));
  return voice?.blockers ?? [];
}

function contentRevisionNoProgressStreak(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
  round: number,
): number {
  let streak = 0;
  for (let index = round; index > 0; index -= 1) {
    const current = index === round ? currentItems : contentRoundFeedbackItems(stageThreads, index);
    const previous = contentRoundFeedbackItems(stageThreads, index - 1);
    if (current.length === 0 || previous.length === 0 || closingItemsProgress(previous, current)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

function canContinueContentRevision(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
): boolean {
  const hardRevisionCap = pipeline.maxFixRounds + MAX_CLOSING_ROUNDS;
  return pipeline.fixRound < hardRevisionCap &&
    contentRevisionNoProgressStreak(stageThreads, currentItems, pipeline.fixRound) < 2;
}

function contentHumanStopActions(pipeline: HandoffPipelineRecord, fallback: string): HandoffPlannerAction[] {
  // Remaining human stop: measured content revision progress really stopped after extended closing rounds.
  return humanStopActions(
    pipeline,
    "no_progress",
    null,
    "Content revision stopped without progress",
    "Content revision stopped because the editorial or AI-detection open items did not shrink or change for two consecutive rounds, or the extended four-round closing budget was exhausted. " + fallback,
    "warn",
  );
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
  const revisePassed =
    record.status === "completed" &&
    record.verdict === "pass" &&
    record.blockers.length === 0;
  if (revisePassed) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  const items = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  const reviseOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_revise", "Content revision", () => items);
  if (reviseOwnerStop !== null) {
    return reviseOwnerStop;
  }
  if (canContinueContentRevision(pipeline, stageThreads, items)) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, items);
  }
  return contentHumanStopActions(
    pipeline,
    "Content revision did not produce a passing draft: " + items.slice(0, 3).join("; "),
  );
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
      if (canContinueContentRevision(pipeline, stageThreads, unresolvedVoiceBlockers)) {
        return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, unresolvedVoiceBlockers);
      }
      return contentHumanStopActions(
        pipeline,
        scoreText + "; remaining voice-review items: " + unresolvedVoiceBlockers.join("; "),
      );
    }
    const draftPreview = singleLinePreview(outcome.draftText, 500);
    return completePipelineActions(
      pipeline,
      "content post is ready to publish; " + scoreText +
        (draftPreview === "" ? "" : ". Ready draft: " + draftPreview),
    );
  }
  const revisionItems = outcome.flags.length > 0
    ? outcome.flags
    : ["reduce the AI-slop risk score below the configured threshold"];
  if (canContinueContentRevision(pipeline, stageThreads, revisionItems)) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, revisionItems);
  }
  const flagText = outcome.flags.length > 0 ? outcome.flags.join("; ") : "risk score exceeded the configured threshold";
  return contentHumanStopActions(
    pipeline,
    scoreText + "; AI-detection flags: " + flagText,
  );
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
      return progressSpecArchitect(pipeline, stageThreads, event, runtimeContext.planCheckedByForm === true);
    case "plan_critic":
      return progressPlanCritic(pipeline, stageThreads);
    case "wave_exec":
      return progressWaveExecution(pipeline, stageThreads);
    case "stage0_verify":
      return progressStage0Verify(pipeline, stageThreads, event, runtimeContext.directQuickLoopDelivery === true);
    case "review_fanout":
      return progressReviewFanout(pipeline, stageThreads, acceptedFindingIds, runtimeContext.reviews);
    case "fixer":
      return progressFixer(pipeline, stageThreads);
    case "recovery_architect":
      return progressRecoveryArchitect(pipeline, stageThreads);
    case "merge_judge":
      return progressMergeJudge(pipeline, stageThreads, event, acceptedFindingIds);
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

function actionsForOrdinaryThreadEnd(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "thread.failed" | "thread.archived" }>,
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  const record = overlaidThreads.find(candidate =>
    candidate.pipelineId === pipeline.pipelineId && candidate.threadId === event.threadId) ?? null;
  if (record === null || record.stage !== pipeline.stage) {
    return [];
  }
  if (
    record.stage === "spec_architect" ||
    record.stage === "plan_critic" ||
    record.stage === "merge_judge" ||
    record.stage === "content_draft" ||
    record.stage === "content_voice_review" ||
    record.stage === "content_revise"
  ) {
    const retry = spawnBoundedStageRetryActions(
      pipeline,
      overlaidThreads,
      record,
      (event.type === "thread.failed"
        ? event.error ?? "stage thread failed before producing a verdict"
        : "stage thread archived before producing a verdict") +
        "; retrying cleanly because no structured verdict was produced.",
    );
    if (retry !== null) {
      return retry;
    }
  }
  if (
    record.stage === "research_fanout" ||
    record.stage === "review_fanout"
  ) {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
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
      return [
        makeSpawnAction(record.stage, pipeline, [{
          stageKey: nextStageKey,
          role: spawnRoleForExistingRecord(record),
          modelRole: record.modelRole,
          title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) + " (retry " + String(retryCount + 1) + ")",
          waveIndex: record.waveIndex,
          nodeId: record.nodeId,
          promptContext,
        }]),
      ];
    }
  }
  if (record.stage === "wave_exec") {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
  }
  if (record.stage === "fixer" || record.stage === "recovery_architect") {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
  }
  const error = event.type === "thread.failed"
    ? event.error ?? "stage thread failed"
    : "stage thread archived while running";
  return failPipelineActions(pipeline, error);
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
      // No agent ever started: restart the stage the run stopped at. Rows stored before
      // failedStage existed can only have stopped on the route's first stage.
      const stage = pipeline.stage !== "failed"
        ? pipeline.stage
        : pipeline.failedStage ?? initialHandoffStageForRoute(
          pipeline.routeKind,
          effectivePipelineWorkType(pipeline),
          pipeline.parallelResearchEnabled === true,
        );
      return finish([
        { type: "mark_status", stage, status: "running", error: null },
        ...progressPipeline({ ...resumed, stage }, stageThreads, { type: "pipeline.started" }),
      ]);
    }
    if (lastThread.nodeId !== null && idsOfSetAside(resumed).includes(lastThread.nodeId)) {
      // The last agent worked on a task that left since; the others go on where they were.
      const others: HandoffPipelineRecord = { ...resumed, stage: "wave_exec" };
      return finish([
        { type: "mark_status", stage: "wave_exec", status: "running", error: null },
        ...progressWaveExecution(others, stageThreads),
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
          ...progressAfterWaveExecution(resumed, stageThreads),
        ]);
      }
      if (lastThread.verdict === "blocked" && nextWaveIndex !== undefined) {
        const selectedNext = selectNextWaveTasksToDispatch({
          tasks,
          waveIndex: nextWaveIndex,
          completedNodeIds: acceptedIds,
          runningNodeIds: runningWaveNodeIds(stageThreads),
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
        ...spawnFixerActions(
          resumed,
          nextFixRound,
          blockers,
          recordFailureReason(lastThread),
          false,
          { nodeId: lastThread.nodeId, waveIndex: lastThread.waveIndex },
        ),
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
      ...spawnFixerActions(
        resumed,
        nextFixRound,
        blockers,
        recordFailureReason(lastThread),
        false,
        { nodeId: lastThread.nodeId, waveIndex: lastThread.waveIndex },
      ),
    ]);
  }
  if (event.type === "manual.advance") {
    if (pipeline.status !== "awaiting_human" || pipeline.humanStopReason === "infrastructure_offline") {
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
          runningNodeIds: runningWaveNodeIds(stageThreads),
          maxParallelWorkers: resumed.maxParallelWorkers,
          pilotFirstRequired: resumed.pilotFirstRequired,
        });
        if (selectedNext.length > 0) {
          return finish([
            { type: "mark_status", stage: "wave_exec", status: "running", currentWaveIndex: nextWaveIndex, error: null },
            spawnWaveTasksAction({ ...resumed, currentWaveIndex: nextWaveIndex }, selectedNext),
          ]);
        }
        // The others are still at work; their results take the run on.
        if (runningWaveNodeIds(stageThreads).length > 0) {
          return finish([{ type: "mark_status", status: "running", currentWaveIndex: nextWaveIndex, error: null }]);
        }
      }
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...progressAfterWaveExecution(resumed, stageThreads),
      ]);
    }
    return finish(completePipelineActions(pipeline, "human operator advanced the merge decision"));
  }
  if (pipeline.status === "awaiting_human" || pipeline.status === "paused") {
    if (pipeline.status === "paused" && event.type === "thread.infrastructure_interrupted") {
      return finish(infrastructureInterruptionActions(
        pipeline, overlayEventOutcome(stageThreads, event), { ...event, hostConnected: false }, runtimeContext,
      ));
    }
    if (event.type !== "manual.resume" || pipeline.status !== "paused") {
      return [];
    }
  }

  const overlaidThreads = overlayEventOutcome(stageThreads, event);
  if (event.type === "thread.infrastructure_interrupted") {
    return finish(infrastructureInterruptionActions(pipeline, overlaidThreads, event, runtimeContext));
  }
  if (event.type === "infrastructure.wait_check") {
    return finish(progressInfrastructureWaitCheck(pipeline, overlaidThreads, event));
  }
  // A failed row with a pending host wait is not a verdict. A sibling may still
  // report an owner boundary, but must not advance the wave or fanout.
  if (Object.keys(pipeline.infrastructureWaits ?? {}).length > 0) {
    if (event.type === "thread.idle") {
      const peer = overlaidThreads.find(record => record.threadId === event.threadId && record.stage === pipeline.stage);
      if (peer !== undefined && peer.verdict !== "pass") {
        return ownerOnlyStopActions(pipeline, [peer], pipeline.stage, "Parallel work") ?? [];
      }
    }
    return [];
  }
  if (event.type === "thread.failed" || event.type === "thread.archived") {
    return finish(actionsForOrdinaryThreadEnd(pipeline, overlaidThreads, event, runtimeContext));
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
