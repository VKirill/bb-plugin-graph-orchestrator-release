import { randomUUID } from "node:crypto";
import { NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS } from "@/src/contracts/host";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  nightLessonProposalSchema,
  nightReviewerCheckResponseSchema,
  nightReviewerConfirmResponseSchema,
  nightReviewerExtractResponseSchema,
  nightReviewerHideLessonInputSchema,
  nightReviewerTakeLessonInputSchema,
  nightReviewerJudgeResponseSchema,
  nightReviewerListLessonsInputSchema,
  nightReviewerRunInputSchema,
  type NightLessonDraft,
  type NightLessonProposal,
  type NightLessonRecord,
  type NightLessonScope,
  type NightLessonTarget,
  type NightReviewNightSummary,
  type NightReviewSkippedRun,
  type NightReviewerCheckFix,
  type NightReviewerHideLessonCallInput,
  type NightReviewerTakeLessonCallInput,
  type NightReviewerTakeLessonOutput,
  type NightReviewerHideLessonOutput,
  type NightReviewerListLessonsCallInput,
  type NightReviewerListLessonsOutput,
  type NightReviewerProposedLesson,
  type NightReviewerRunCallInput,
  type NightReviewerRunOutput,
} from "@/src/contracts/night-reviewer-schemas";
import { sectionOfRun } from "@/src/modules/execution-pool";
import type { HandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import {
  NIGHT_REVIEWER_CHECK_PROMPT,
  NIGHT_REVIEWER_CONFIRM_PROMPT,
  NIGHT_REVIEWER_EXTRACT_PROMPT,
  NIGHT_REVIEWER_JUDGE_PROMPT,
  NIGHT_REVIEWER_MAX_PER_RUN,
  NIGHT_REVIEWER_REPEAT_POOL_SIZE,
  buildEvidence,
  formatCheckPromptInput,
  formatConfirmPromptInput,
  formatExtractPromptInput,
  formatJudgePromptInput,
  nearestLessons,
  normalizeJudgeQuote,
  reviewStillCounts,
  validateLesson,
  type NightReviewEvidence,
} from "@/src/modules/night-reviewer";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { NightModelCaller } from "../repositories/night-model-client-repo";
import { NightLeaseLostError, type NightLessonsSqliteRepo } from "../repositories/night-lessons-sqlite-repo";

const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_MAX_NEW_LESSONS_PER_NIGHT = 10;
const DEFAULT_SCAN_LIMIT = 10000;
const DEFAULT_STALE_RUNNING_MS = 15 * 60 * 1000;
const SCAN_PAGE_SIZE = 500;
const EXTRACT_SKIPPED_LOG_SAMPLE = 10;
const TERMINAL_PIPELINE_STATUSES = new Set(["completed", "failed", "awaiting_human"]);
const CHECK_CORRECTABLE_FIELDS = ["title", "cause", "rule", "ownerRu"] as const;

export interface NightReviewerServiceDeps {
  nightLessonsRepo: NightLessonsSqliteRepo;
  handoffRepo: Pick<HandoffSqliteRepo, "getPipelineByRunId" | "listPipelines" | "listStageThreads">;
  modelCaller: NightModelCaller;
  listModelHostIds?: (signal?: AbortSignal) => Promise<readonly string[]> | readonly string[];
  getModelName?: () => string | Promise<string>;
  nowFn?: () => number;
  logger?: StructuredLogger;
  maxConcurrentModelCalls?: number;
  maxNewLessonsPerNight?: number;
  pipelineScanLimit?: number;
  pipelineScanPageSize?: number;
  staleRunningMs?: number;
  modelTimeoutMs?: number;
  probeTimeoutMs?: number;
}

export interface NightReviewerRunOptions {
  signal?: AbortSignal;
}

export interface NightReviewerService {
  runNight(
    input?: NightReviewerRunCallInput,
    options?: NightReviewerRunOptions,
  ): Promise<NightReviewerRunOutput>;
  listLessons(input?: NightReviewerListLessonsCallInput): NightReviewerListLessonsOutput;
  hideLesson(input: NightReviewerHideLessonCallInput): NightReviewerHideLessonOutput;
  takeLesson(input: NightReviewerTakeLessonCallInput): NightReviewerTakeLessonOutput;
}

interface NightReviewWorkItem {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  evidence: NightReviewEvidence;
}

interface ScanResult {
  workItems: NightReviewWorkItem[];
  skippedRuns: NightReviewSkippedRun[];
  unchangedRuns: number;
  runNotFound: boolean;
  selectedRunWaiting: boolean;
}

interface ProposalState {
  id: string;
  lesson: NightLessonProposal;
  checked: boolean;
  correctionRequired: boolean;
  correctionCount: number;
  dropReason: string | null;
  lastValidationErrors: string[];
}

interface PoolLesson {
  lessonId: string;
  hidden: boolean;
  title: string;
  when: string;
  cause: string;
  rule: string;
  ownerRu: string;
  target: NightLessonTarget;
  scope: NightLessonScope;
  evidence: readonly string[];
  runIds: string[];
}

interface NewLessonDecision {
  kind: "new";
  proposal: NightLessonProposal;
  lessonId: string;
  relatedTo: string | null;
}

interface MergeLessonDecision {
  kind: "merge";
  proposal: NightLessonProposal;
  targetLessonId: string;
}

type LessonDecision = NewLessonDecision | MergeLessonDecision;

interface DedupeResult {
  decisions: LessonDecision[];
  nextPool: PoolLesson[];
}

interface NightStats {
  runsRead: number;
  newLessons: number;
  repeats: number;
  /** Runs somebody may want to know about, each with its reason. */
  skippedRuns: NightReviewSkippedRun[];
  /** Runs that were read on an earlier night. Only counted: a list of them in every night grows without end. */
  unchangedRuns: number;
}

function skippedCount({ skippedRuns, unchangedRuns }: NightStats): number {
  return skippedRuns.length + unchangedRuns;
}

class NightRunProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NightRunProcessingError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedMessage(error: unknown, maxChars = 240): string {
  return errorMessage(error).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function clonePoolLesson(lesson: PoolLesson): PoolLesson {
  return {
    ...lesson,
    evidence: [...lesson.evidence],
    runIds: [...lesson.runIds],
  };
}

function poolLessonFromRecord(record: NightLessonRecord): PoolLesson {
  return {
    lessonId: record.lessonId,
    hidden: record.hidden,
    title: record.title,
    when: record.when,
    cause: record.cause,
    rule: record.rule,
    ownerRu: record.ownerRu,
    target: record.target,
    scope: record.scope,
    evidence: [...record.evidence],
    runIds: [...record.runIds],
  };
}

function draftFromProposal(proposal: NightLessonProposal): NightLessonDraft {
  return {
    title: proposal.title,
    when: proposal.when,
    cause: proposal.cause,
    rule: proposal.rule,
    ownerRu: proposal.ownerRu,
    target: proposal.target,
    scope: proposal.scope,
    evidence: [...proposal.evidence],
    prevention: proposal.prevention ?? null,
  };
}

function proposalPoolLesson(
  proposal: NightLessonProposal,
  lessonId: string,
  runId: string,
): PoolLesson {
  return {
    lessonId,
    hidden: false,
    title: proposal.title,
    when: proposal.when,
    cause: proposal.cause,
    rule: proposal.rule,
    ownerRu: proposal.ownerRu,
    target: proposal.target,
    scope: proposal.scope,
    evidence: [...proposal.evidence],
    runIds: [runId],
  };
}

function quoteOccursInRule(quote: string, rule: string): boolean {
  const normalizedQuote = normalizeJudgeQuote(quote);
  return normalizedQuote.length > 8 && normalizeJudgeQuote(rule).includes(normalizedQuote);
}

async function waitForParallelResults<T>(promises: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  return settled.map((entry) => {
    if (entry.status === "rejected") {
      throw entry.reason;
    }
    return entry.value;
  });
}

function rewriteMergedAwayReferences(
  decisions: readonly LessonDecision[],
  mergedAwayIds: ReadonlyMap<string, string>,
): LessonDecision[] {
  if (mergedAwayIds.size === 0) {
    return [...decisions];
  }
  const resolveReference = (lessonId: string): string => {
    let current = lessonId;
    const seen = new Set<string>([lessonId]);
    for (;;) {
      const next = mergedAwayIds.get(current);
      if (next === undefined || next === current || seen.has(next)) {
        return current;
      }
      seen.add(next);
      current = next;
    }
  };
  return decisions.map((decision) => {
    if (decision.kind === "merge") {
      const targetLessonId = resolveReference(decision.targetLessonId);
      return targetLessonId === decision.targetLessonId ? decision : { ...decision, targetLessonId };
    }
    if (decision.relatedTo === null) {
      return decision;
    }
    const relatedTo = resolveReference(decision.relatedTo);
    return relatedTo === decision.relatedTo ? decision : { ...decision, relatedTo };
  });
}

function createModelCallLimiter(limit: number): {
  acquire(signal?: AbortSignal): Promise<() => void>;
} {
  let active = 0;
  const waiting: Array<() => void> = [];

  function pump(): void {
    while (active < limit && waiting.length > 0) {
      const next = waiting.shift();
      if (next !== undefined) {
        next();
      }
    }
  }

  return {
    acquire(signal?: AbortSignal): Promise<() => void> {
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        let settled = false;
        let released = false;
        const release = (): void => {
          if (released) {
            return;
          }
          released = true;
          active -= 1;
          pump();
        };
        const acquireNow = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          active += 1;
          resolve(release);
        };
        if (active < limit) {
          acquireNow();
          return;
        }
        const waiter = (): void => {
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted === true) {
            settled = true;
            reject(new DOMException("The night review model call was aborted.", "AbortError"));
            return;
          }
          acquireNow();
        };
        const onAbort = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          const index = waiting.indexOf(waiter);
          if (index >= 0) {
            waiting.splice(index, 1);
          }
          reject(new DOMException("The night review model call was aborted.", "AbortError"));
        };
        waiting.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

function isOneRunningNightConstraint(error: unknown): boolean {
  return /unique|idx_night_review_one_running|constraint/i.test(errorMessage(error));
}

function syntheticNightSummary(input: {
  nightId: string;
  status: "completed" | "failed";
  model: string;
  startedAt: number;
  completedAt: number;
  stats: NightStats;
  skipReason: string | null;
  error: string | null;
  dryRun: boolean;
}): NightReviewNightSummary {
  return {
    nightId: input.nightId,
    status: input.status,
    model: input.model,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    runsRead: input.stats.runsRead,
    newLessons: input.stats.newLessons,
    repeats: input.stats.repeats,
    skipped: skippedCount(input.stats),
    skippedRuns: [...input.stats.skippedRuns],
    skipReason: input.skipReason,
    error: input.error,
    dryRun: input.dryRun,
  };
}

export function createNightReviewerService(deps: NightReviewerServiceDeps): NightReviewerService {
  const logger = deps.logger ?? createLogger("NightReviewerService");
  const nowFn = deps.nowFn ?? (() => Date.now());
  const maxConcurrentModelCalls = Math.max(1, Math.min(6, deps.maxConcurrentModelCalls ?? 6));
  const maxNewLessonsPerNight = Math.max(1, deps.maxNewLessonsPerNight ?? DEFAULT_MAX_NEW_LESSONS_PER_NIGHT);
  const pipelineScanLimit = Math.max(1, deps.pipelineScanLimit ?? DEFAULT_SCAN_LIMIT);
  const pipelineScanPageSize = Math.max(1, deps.pipelineScanPageSize ?? SCAN_PAGE_SIZE);
  const staleRunningMs = Math.max(1, deps.staleRunningMs ?? DEFAULT_STALE_RUNNING_MS);
  const modelTimeoutMs = deps.modelTimeoutMs ?? 120000;
  const probeTimeoutMs = deps.probeTimeoutMs ?? 30000;
  const limiter = createModelCallLimiter(maxConcurrentModelCalls);
  let nightActive = false;
  /** The stored night that is running here. `lost` is aborted when another one has taken its place. */
  let activeNight: { nightId: string; lost: AbortController } | null = null;

  function touchActiveNightHeartbeat(): void {
    if (activeNight !== null && !deps.nightLessonsRepo.touchRunningNight(activeNight.nightId, nowFn())) {
      activeNight.lost.abort();
      throw new NightLeaseLostError(activeNight.nightId);
    }
  }

  function touchActiveNightHeartbeatQuietly(): void {
    try {
      touchActiveNightHeartbeat();
    } catch (error) {
      logger.warn("runNight", "Could not update the running-night heartbeat", {
        nightId: activeNight?.nightId ?? null,
        error: boundedMessage(error),
      });
    }
  }

  async function modelName(): Promise<string> {
    const configured = await deps.getModelName?.();
    return typeof configured === "string" && configured.trim().length > 0
      ? configured.trim()
      : DEFAULT_MODEL;
  }

  async function callModel(input: {
    systemPrompt: string;
    userText: string;
    model: string;
    hostId: string;
    signal?: AbortSignal;
  }) {
    const release = await limiter.acquire(input.signal);
    try {
      touchActiveNightHeartbeat();
      const result = await deps.modelCaller.runNightReviewModel({
        model: input.model,
        systemPrompt: input.systemPrompt,
        userText: input.userText,
        timeoutMs: modelTimeoutMs,
      }, {
        hostId: input.hostId,
        signal: input.signal,
        timeoutMs: modelTimeoutMs,
      });
      if (!result.ok) {
        throw new NightRunProcessingError(`model call failed (${result.code}): ${result.message}`);
      }
      return result;
    } catch (error) {
      if (error instanceof NightRunProcessingError) {
        throw error;
      }
      throw new NightRunProcessingError(`model call failed: ${boundedMessage(error)}`);
    } finally {
      touchActiveNightHeartbeatQuietly();
      release();
    }
  }

  async function probeModel(input: {
    model: string;
    hostId: string;
    signal?: AbortSignal;
  }) {
    const release = await limiter.acquire(input.signal);
    try {
      return await deps.modelCaller.probeNightReviewModel({
        model: input.model,
        timeoutMs: probeTimeoutMs,
      }, {
        hostId: input.hostId,
        signal: input.signal,
        timeoutMs: probeTimeoutMs,
      });
    } finally {
      release();
    }
  }

  function scanRuns(input: { runId?: string; backfill?: boolean }): ScanResult {
    const skippedRuns: NightReviewSkippedRun[] = [];
    const workItems: NightReviewWorkItem[] = [];
    let unchangedRuns = 0;
    const nightStarts = new Map<string, number>();
    const nightStart = (nightId: string): number => {
      const known = nightStarts.get(nightId) ?? deps.nightLessonsRepo.getNight(nightId)?.startedAt ?? 0;
      nightStarts.set(nightId, known);
      return known;
    };
    let runNotFound = false;
    let selectedRunWaiting = false;
    const scanCap = input.runId !== undefined || input.backfill === true
      ? Number.POSITIVE_INFINITY
      : pipelineScanLimit;

    const considerPipeline = (pipeline: HandoffPipelineRecord): boolean => {
      if (!TERMINAL_PIPELINE_STATUSES.has(pipeline.status)) {
        if (input.runId !== undefined) {
          selectedRunWaiting = true;
        }
        skippedRuns.push({
          runId: pipeline.runId,
          reason: `run is ${pipeline.status}; waiting for a terminal state`,
        });
        return false;
      }
      const stageThreads = deps.handoffRepo.listStageThreads(pipeline.pipelineId);
      const existingState = deps.nightLessonsRepo.getRunReviewState(pipeline.runId);
      if (existingState !== null && reviewStillCounts({ pipeline, stageThreads }, nightStart(existingState.nightId))) {
        unchangedRuns += 1;
        return false;
      }
      const evidence = buildEvidence({ pipeline, stageThreads });
      if (existingState?.evidenceHash === evidence.hash) {
        unchangedRuns += 1;
        return false;
      }
      workItems.push({ pipeline, stageThreads, evidence });
      return workItems.length >= scanCap;
    };

    if (input.runId !== undefined) {
      const selected = deps.handoffRepo.getPipelineByRunId(input.runId);
      if (selected === null) {
        runNotFound = true;
      } else {
        considerPipeline(selected);
      }
    } else {
      let offset = 0;
      while (workItems.length < scanCap) {
        const page = deps.handoffRepo.listPipelines({ limit: pipelineScanPageSize, offset });
        if (page.length === 0) {
          break;
        }
        for (const pipeline of page) {
          if (considerPipeline(pipeline)) {
            break;
          }
        }
        offset += pipelineScanPageSize;
        // A shorter page may only lack a run that cannot be read.
        if (page.length === 0) {
          break;
        }
      }
    }

    return { workItems, skippedRuns, unchangedRuns, runNotFound, selectedRunWaiting };
  }

  function parseExtractedProposals(
    workItem: NightReviewWorkItem,
    json: Record<string, unknown>,
  ): ProposalState[] {
    const parsed = nightReviewerExtractResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new NightRunProcessingError("extract answer did not match the required lesson shape");
    }
    const proposals: ProposalState[] = [];
    const extracted = parsed.data.lessons.slice(0, NIGHT_REVIEWER_MAX_PER_RUN);
    if (parsed.data.lessons.length > NIGHT_REVIEWER_MAX_PER_RUN) {
      logger.warn("extract", "Ignoring extracted lessons above the per-run limit", {
        runId: workItem.pipeline.runId,
        extractedCount: parsed.data.lessons.length,
        limit: NIGHT_REVIEWER_MAX_PER_RUN,
      });
    }
    if (parsed.data.skipped.length > 0) {
      logger.debug("extract", "The extractor skipped pieces of evidence", {
        runId: workItem.pipeline.runId,
        skippedCount: parsed.data.skipped.length,
        sample: parsed.data.skipped.slice(0, EXTRACT_SKIPPED_LOG_SAMPLE).map((skipped) => ({
          evidence: skipped.evidence,
          reason: skipped.reason,
        })),
      });
    }
    extracted.forEach((proposal, index) => {
      const validationErrors = validateLesson(proposal, workItem.evidence.ids);
      if (validationErrors.length > 0) {
        logger.warn("extract", "Dropping an invalid extracted lesson", {
          runId: workItem.pipeline.runId,
          title: proposal.title,
          errors: validationErrors,
        });
        return;
      }
      proposals.push({
        id: `P${index + 1}`,
        lesson: proposal,
        checked: false,
        correctionRequired: false,
        correctionCount: 0,
        dropReason: null,
        lastValidationErrors: [],
      });
    });
    return proposals;
  }

  function applyCheckFix(
    lesson: NightLessonProposal,
    fix: NightReviewerCheckFix,
  ): { lesson: NightLessonProposal; changedFields: string[] } {
    const corrected: NightLessonProposal = { ...lesson };
    const changedFields: string[] = [];
    for (const field of CHECK_CORRECTABLE_FIELDS) {
      const value = fix[field];
      if (typeof value !== "string") {
        continue;
      }
      const trimmed = value.trim();
      if (trimmed.length > 0 && trimmed !== corrected[field]) {
        corrected[field] = trimmed;
        changedFields.push(field);
      }
    }
    // The checker changed the advice and wrote down no usable prevention for it, or none at all: the old one may contradict it now.
    if (!fix.prevention && changedFields.includes("rule")) corrected.prevention = null;
    if (fix.prevention && JSON.stringify(fix.prevention) !== JSON.stringify(corrected.prevention)) {
      corrected.prevention = fix.prevention;
      changedFields.push("prevention");
    }
    return { lesson: corrected, changedFields };
  }

  function validateCorrectedProposal(
    lesson: NightLessonProposal,
    evidenceIds: ReadonlyMap<string, string>,
  ): string[] {
    const errors = validateLesson(lesson, evidenceIds);
    const schemaCheck = nightLessonProposalSchema.safeParse(lesson);
    if (!schemaCheck.success) {
      for (const issue of schemaCheck.error.issues) {
        const field = issue.path.length > 0 ? issue.path.join(".") : "lesson";
        errors.push(`schema ${field}: ${issue.message}`);
      }
    }
    return errors;
  }

  async function checkProposals(
    workItem: NightReviewWorkItem,
    initialStates: readonly ProposalState[],
    model: string,
    hostId: string,
    signal?: AbortSignal,
  ): Promise<ProposalState[]> {
    const states = initialStates.map((state) => ({ ...state, lesson: { ...state.lesson } }));
    let unchecked = states.filter((state) => state.dropReason === null && !state.checked);
    for (let round = 1; round <= 2 && unchecked.length > 0; round += 1) {
      const response = await callModel({
        systemPrompt: NIGHT_REVIEWER_CHECK_PROMPT,
        userText: formatCheckPromptInput(
          workItem.evidence.text,
          unchecked.map((state) => ({
            id: state.id,
            title: state.lesson.title,
            cause: state.lesson.cause,
            rule: state.lesson.rule,
            evidence: state.lesson.evidence,
            ownerRu: state.lesson.ownerRu,
            prevention: state.lesson.prevention ?? null,
          })),
          NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS,
        ),
        model,
        hostId,
        signal,
      });
      const parsed = nightReviewerCheckResponseSchema.safeParse(response.json);
      if (!parsed.success) {
        throw new NightRunProcessingError("check answer did not match the required correction shape");
      }
      const expectedIds = new Set(unchecked.map((state) => state.id));
      const seenIds = new Set<string>();
      for (const result of parsed.data.results) {
        if (!expectedIds.has(result.id) || seenIds.has(result.id)) {
          throw new NightRunProcessingError("check answer contained an unknown or duplicate lesson id");
        }
        seenIds.add(result.id);
      }
      if (seenIds.size !== expectedIds.size) {
        throw new NightRunProcessingError("check answer omitted one or more lessons");
      }

      const nextUnchecked: ProposalState[] = [];
      for (const state of unchecked) {
        const result = parsed.data.results.find((entry) => entry.id === state.id);
        if (result === undefined) {
          throw new NightRunProcessingError("check answer omitted one or more lessons");
        }
        if (result.drop) {
          state.dropReason = result.wrong.trim().length > 0 ? result.wrong : "checker asked to drop the lesson";
          logger.warn("check", "Dropping a lesson at the checker's request", {
            runId: workItem.pipeline.runId,
            title: state.lesson.title,
            reason: state.dropReason,
          });
          continue;
        }
        const correction = applyCheckFix(state.lesson, result.fix);
        if (correction.changedFields.length === 0 && result.ok && !state.correctionRequired) {
          state.checked = true;
          continue;
        }

        if (correction.changedFields.length > 0) {
          state.correctionRequired = true;
        }
        const validationErrors = correction.changedFields.length === 0
          ? ["checker returned no usable correction"]
          : validateCorrectedProposal(correction.lesson, workItem.evidence.ids);
        if (correction.changedFields.length > 0 && validationErrors.length === 0) {
          state.lesson = correction.lesson;
          state.checked = true;
          state.correctionCount += 1;
          logger.info("check", "Applied a checked lesson correction", {
            runId: workItem.pipeline.runId,
            title: state.lesson.title,
            changedFields: correction.changedFields,
          });
          continue;
        }
        state.lastValidationErrors = validationErrors;
        if (round < 2) {
          nextUnchecked.push(state);
          continue;
        }
        state.dropReason = `checker correction remained invalid: ${validationErrors.join("; ")}`;
        logger.warn("check", "Dropping a lesson because its correction remained invalid", {
          runId: workItem.pipeline.runId,
          title: state.lesson.title,
          errors: validationErrors,
          wrong: result.wrong,
        });
      }
      unchecked = nextUnchecked.filter((state) => state.dropReason === null && !state.checked);
    }
    return states.filter((state) => state.dropReason === null && state.checked);
  }

  async function extractAndCheck(
    workItem: NightReviewWorkItem,
    knownLessons: readonly PoolLesson[],
    model: string,
    hostId: string,
    signal?: AbortSignal,
  ): Promise<ProposalState[]> {
    const extractResponse = await callModel({
      systemPrompt: NIGHT_REVIEWER_EXTRACT_PROMPT,
      userText: formatExtractPromptInput(
        workItem.evidence.text,
        knownLessons.filter((lesson) => !lesson.hidden),
        NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS,
      ),
      model,
      hostId,
      signal,
    });
    const proposals = parseExtractedProposals(workItem, extractResponse.json);
    if (proposals.length === 0) {
      return [];
    }
    return checkProposals(workItem, proposals, model, hostId, signal);
  }

  function candidateLessonsFor(
    proposal: NightLessonProposal,
    poolLessons: readonly PoolLesson[],
  ): PoolLesson[] {
    const sameTarget = poolLessons.filter((lesson) => lesson.target === proposal.target);
    const nearest = nearestLessons(proposal, sameTarget, NIGHT_REVIEWER_REPEAT_POOL_SIZE)
      .map((entry) => entry.lesson);
    if (proposal.sameAs !== null) {
      const hinted = sameTarget.find((lesson) => lesson.lessonId === proposal.sameAs);
      if (hinted !== undefined && !nearest.includes(hinted)) {
        nearest.unshift(hinted);
      }
    }
    return nearest;
  }

  async function judgeOneDirection(input: {
    newLesson: NightLessonProposal | PoolLesson;
    candidates: readonly PoolLesson[];
    model: string;
    hostId: string;
    signal?: AbortSignal;
  }): Promise<{
    closest: PoolLesson | null;
    coveredWithGroundedQuote: boolean;
    ungrounded: boolean;
  }> {
    if (input.candidates.length === 0) {
      return { closest: null, coveredWithGroundedQuote: false, ungrounded: false };
    }
    const response = await callModel({
      systemPrompt: NIGHT_REVIEWER_JUDGE_PROMPT,
      userText: formatJudgePromptInput(input.newLesson, input.candidates),
      model: input.model,
      hostId: input.hostId,
      signal: input.signal,
    });
    const parsed = nightReviewerJudgeResponseSchema.safeParse(response.json);
    if (!parsed.success) {
      throw new NightRunProcessingError("judge answer did not match the required repeat-check shape");
    }
    const closest = input.candidates.find((candidate) => candidate.lessonId === parsed.data.closest) ?? null;
    if (closest === null) {
      throw new NightRunProcessingError("judge answer named a closest lesson that was not offered");
    }
    const grounded = quoteOccursInRule(parsed.data.quote, closest.rule);
    return {
      closest,
      coveredWithGroundedQuote: parsed.data.covered && grounded,
      ungrounded: parsed.data.covered && !grounded,
    };
  }

  interface JudgeForwardOutcome {
    closest: PoolLesson | null;
    coveredWithGroundedQuote: boolean;
    ungrounded: boolean;
  }

  async function judgeProposal(input: {
    proposal: NightLessonProposal;
    candidates: readonly PoolLesson[];
    model: string;
    hostId: string;
    signal?: AbortSignal;
    precomputedForward?: JudgeForwardOutcome;
  }): Promise<
    | { kind: "merge"; target: PoolLesson }
    | { kind: "related"; target: PoolLesson }
    | { kind: "new" }
  > {
    if (input.candidates.length === 0) {
      return { kind: "new" };
    }
    const forward = input.precomputedForward ?? await judgeOneDirection({
      newLesson: input.proposal,
      candidates: input.candidates,
      model: input.model,
      hostId: input.hostId,
      signal: input.signal,
    });
    if (forward.ungrounded) {
      logger.warn("judge", "Ignoring an ungrounded repeat-quote", {
        closest: forward.closest?.lessonId ?? null,
        title: input.proposal.title,
      });
    }
    let target: PoolLesson | null = forward.coveredWithGroundedQuote ? forward.closest : null;
    if (target === null && forward.closest !== null) {
      const proposalAsExisting = proposalPoolLesson(input.proposal, "N", "reverse-check");
      const reverse = await judgeOneDirection({
        newLesson: forward.closest,
        candidates: [proposalAsExisting],
        model: input.model,
        hostId: input.hostId,
        signal: input.signal,
      });
      if (reverse.ungrounded) {
        logger.warn("judge", "Ignoring an ungrounded reverse repeat-quote", {
          closest: forward.closest.lessonId,
          title: input.proposal.title,
        });
      }
      if (reverse.coveredWithGroundedQuote) {
        target = forward.closest;
      }
    }
    if (target === null) {
      return { kind: "new" };
    }

    const confirmation = await callModel({
      systemPrompt: NIGHT_REVIEWER_CONFIRM_PROMPT,
      userText: formatConfirmPromptInput(target, input.proposal),
      model: input.model,
      hostId: input.hostId,
      signal: input.signal,
    });
    const parsedConfirmation = nightReviewerConfirmResponseSchema.safeParse(confirmation.json);
    if (!parsedConfirmation.success) {
      throw new NightRunProcessingError("confirm answer did not match the required merge-confirmation shape");
    }
    if (parsedConfirmation.data.same) {
      return { kind: "merge", target };
    }
    logger.info("judge", "A judged repeat was kept separate after confirmation", {
      target: target.lessonId,
      title: input.proposal.title,
      stepInA: parsedConfirmation.data.stepInA,
      stepInB: parsedConfirmation.data.stepInB,
    });
    return { kind: "related", target };
  }

  async function dedupeProposals(input: {
    workItem: NightReviewWorkItem;
    proposals: readonly ProposalState[];
    repeatPool: readonly PoolLesson[];
    model: string;
    hostId: string;
    signal?: AbortSignal;
  }): Promise<DedupeResult> {
    const workingPool = input.repeatPool.map(clonePoolLesson);
    const decisions: LessonDecision[] = [];
    const candidatesKey = (candidates: readonly PoolLesson[]): string =>
      candidates.map((lesson) => lesson.lessonId).join(" ");
    // Forward judges against the starting pool do not depend on the order of the
    // proposals, so they are fanned out in parallel before the ordered pass.
    const initialCandidates = input.proposals.map((state) => candidateLessonsFor(state.lesson, workingPool));
    const precomputedForwards = await waitForParallelResults(
      input.proposals.map(async (state, index) => {
        const candidates = initialCandidates[index] ?? [];
        if (candidates.length === 0) {
          return null;
        }
        const forward = await judgeOneDirection({
          newLesson: state.lesson,
          candidates,
          model: input.model,
          hostId: input.hostId,
          signal: input.signal,
        });
        return { key: candidatesKey(candidates), forward };
      }),
    );
    for (const [index, state] of input.proposals.entries()) {
      const candidates = candidateLessonsFor(state.lesson, workingPool);
      const precomputed = precomputedForwards[index];
      const precomputedForward = precomputed !== null && precomputed !== undefined
        && precomputed.key === candidatesKey(candidates)
        ? precomputed.forward
        : undefined;
      const judged = await judgeProposal({
        proposal: state.lesson,
        candidates,
        model: input.model,
        hostId: input.hostId,
        signal: input.signal,
        precomputedForward,
      });
      if (judged.kind === "merge") {
        decisions.push({
          kind: "merge",
          proposal: state.lesson,
          targetLessonId: judged.target.lessonId,
        });
        const targetInPool = workingPool.find((lesson) => lesson.lessonId === judged.target.lessonId);
        if (targetInPool !== undefined && !targetInPool.runIds.includes(input.workItem.pipeline.runId)) {
          targetInPool.runIds.push(input.workItem.pipeline.runId);
        }
        continue;
      }
      const lessonId = "nls_" + randomUUID();
      decisions.push({
        kind: "new",
        proposal: state.lesson,
        lessonId,
        relatedTo: judged.kind === "related" ? judged.target.lessonId : null,
      });
      workingPool.push(proposalPoolLesson(state.lesson, lessonId, input.workItem.pipeline.runId));
    }
    return { decisions, nextPool: workingPool };
  }

  function commitDecisions(input: {
    nightId: string;
    workItem: NightReviewWorkItem;
    decisions: readonly LessonDecision[];
    dryRun: boolean;
  }): void {
    if (input.dryRun) {
      return;
    }
    const newLessons = input.decisions
      .filter((decision): decision is NewLessonDecision => decision.kind === "new")
      .map((decision) => ({
        ...draftFromProposal(decision.proposal),
        lessonId: decision.lessonId,
        relatedTo: decision.relatedTo,
      }));
    const merges = input.decisions
      .filter((decision): decision is MergeLessonDecision => decision.kind === "merge")
      .map((decision) => ({
        lessonId: decision.targetLessonId,
        variant: draftFromProposal(decision.proposal),
      }));
    deps.nightLessonsRepo.commitRunReview({
      nightId: input.nightId,
      runId: input.workItem.pipeline.runId,
      evidenceHash: input.workItem.evidence.hash,
      newLessons,
      merges,
      nowMs: nowFn(),
    });
  }

  function proposedLessonForDecision(
    workItem: NightReviewWorkItem,
    decision: LessonDecision,
  ): NightReviewerProposedLesson {
    const base = draftFromProposal(decision.proposal);
    if (decision.kind === "merge") {
      return {
        ...base,
        runId: workItem.pipeline.runId,
        decision: "repeat",
        repeatOf: decision.targetLessonId,
        relatedTo: null,
      };
    }
    return {
      ...base,
      runId: workItem.pipeline.runId,
      decision: "new",
      repeatOf: null,
      relatedTo: decision.relatedTo,
    };
  }

  interface RunAnalysis {
    workItem: NightReviewWorkItem;
    decisions: LessonDecision[];
  }

  async function analyzeWorkItem(input: {
    workItem: NightReviewWorkItem;
    repeatPool: readonly PoolLesson[];
    model: string;
    hostId: string | null;
    signal?: AbortSignal;
  }): Promise<RunAnalysis> {
    const proposals = input.workItem.evidence.needsReview
      ? await extractAndCheck(
        input.workItem,
        input.repeatPool,
        input.model,
        input.hostId ?? "local",
        input.signal,
      )
      : [];
    const deduped = await dedupeProposals({
      workItem: input.workItem,
      proposals,
      repeatPool: input.repeatPool,
      model: input.model,
      hostId: input.hostId ?? "local",
      signal: input.signal,
    });
    return { workItem: input.workItem, decisions: deduped.decisions };
  }

  function applyDecisionsToPool(
    pool: readonly PoolLesson[],
    decisions: readonly LessonDecision[],
    runId: string,
  ): PoolLesson[] {
    const next = pool.map(clonePoolLesson);
    for (const decision of decisions) {
      if (decision.kind === "merge") {
        const target = next.find((lesson) => lesson.lessonId === decision.targetLessonId);
        if (target !== undefined && !target.runIds.includes(runId)) {
          target.runIds.push(runId);
        }
        continue;
      }
      next.push(proposalPoolLesson(decision.proposal, decision.lessonId, runId));
    }
    return next;
  }

  // Runs are analysed in parallel against the night-start pool snapshot, so a
  // lesson stored by another run since then is invisible to the first judge pass.
  // Inside the serialized commit step every still-new decision is judged again
  // against exactly those additions, which keeps the repeat decision correct and
  // folds the same mistake found by two parallel runs into one shared lesson.
  async function recheckDecisionsAgainstCommittedPool(input: {
    decisions: readonly LessonDecision[];
    committedPool: readonly PoolLesson[];
    snapshotIds: ReadonlySet<string>;
    model: string;
    hostId: string | null;
    signal?: AbortSignal;
  }): Promise<LessonDecision[]> {
    const delta = input.committedPool.filter((lesson) => !input.snapshotIds.has(lesson.lessonId));
    if (delta.length === 0) {
      return [...input.decisions];
    }
    const recheckItems = input.decisions.flatMap((decision, index) => {
      if (decision.kind !== "new") {
        return [];
      }
      const candidates = candidateLessonsFor(decision.proposal, delta);
      return candidates.length === 0 ? [] : [{ index, decision, candidates }];
    });
    const judgedResults = await waitForParallelResults(
      recheckItems.map((item) => judgeProposal({
        proposal: item.decision.proposal,
        candidates: item.candidates,
        model: input.model,
        hostId: input.hostId ?? "local",
        signal: input.signal,
      })),
    );

    const rechecked: LessonDecision[] = [...input.decisions];
    const mergedAwayIds = new Map<string, string>();
    recheckItems.forEach((item, itemIndex) => {
      const judged = judgedResults[itemIndex];
      if (judged === undefined) {
        return;
      }
      if (judged.kind === "merge") {
        mergedAwayIds.set(item.decision.lessonId, judged.target.lessonId);
        rechecked[item.index] = {
          kind: "merge",
          proposal: item.decision.proposal,
          targetLessonId: judged.target.lessonId,
        };
        return;
      }
      if (judged.kind === "related" && item.decision.relatedTo === null) {
        rechecked[item.index] = { ...item.decision, relatedTo: judged.target.lessonId };
      }
    });
    return rewriteMergedAwayReferences(rechecked, mergedAwayIds);
  }

  async function resolveModelHost(model: string, signal?: AbortSignal): Promise<{
    hostId: string | null;
    reason: string | null;
  }> {
    const listHostIds = deps.listModelHostIds ?? (() => ["local"]);
    const hostIds = [...new Set((await listHostIds(signal)).filter((hostId) => hostId.trim().length > 0))];
    if (hostIds.length === 0) {
      return { hostId: null, reason: "no enrolled host is available for the Claude CLI probe" };
    }
    const failures: string[] = [];
    for (const hostId of hostIds) {
      signal?.throwIfAborted();
      try {
        const probe = await probeModel({ model, hostId, signal });
        if (probe.ok) {
          return { hostId, reason: null };
        }
        failures.push(`${hostId}: ${probe.code}`);
      } catch (error) {
        failures.push(`${hostId}: ${boundedMessage(error, 120)}`);
      }
    }
    return {
      hostId: null,
      reason: `no host has a working Claude CLI login (${failures.join("; ")})`,
    };
  }

  function finishStoredNight(input: {
    nightId: string;
    status: "completed" | "failed";
    stats: NightStats;
    skipReason: string | null;
    error: string | null;
  }): NightReviewNightSummary | null {
    return deps.nightLessonsRepo.finishNight({
      nightId: input.nightId,
      status: input.status,
      completedAt: nowFn(),
      runsRead: input.stats.runsRead,
      newLessons: input.stats.newLessons,
      repeats: input.stats.repeats,
      skipped: skippedCount(input.stats),
      skippedRuns: input.stats.skippedRuns,
      skipReason: input.skipReason,
      error: input.error,
    });
  }

  function beginNight(model: string, dryRun: boolean, startedAt: number): NightReviewNightSummary {
    return deps.nightLessonsRepo.beginNight({
      model,
      startedAt,
      dryRun,
    });
  }

  async function executeNight(
    rawInput: NightReviewerRunCallInput | undefined,
    options: NightReviewerRunOptions | undefined,
  ): Promise<NightReviewerRunOutput> {
    const input = nightReviewerRunInputSchema.parse(rawInput ?? {});
    const callerSignal = options?.signal;
    const lost = new AbortController();
    const signal = callerSignal === undefined ? lost.signal : AbortSignal.any([callerSignal, lost.signal]);
    const leaseLost = (nightId: string): NightReviewerRunOutput =>
      ({ ok: false, reasonCode: "lease_lost", night: deps.nightLessonsRepo.getNight(nightId) });
    const model = await modelName();
    // Before the scan, so a run that changes from now on counts as changed after this review.
    const startedAt = nowFn();

    const scan = scanRuns(input);
    if (scan.runNotFound) {
      return { ok: false, reasonCode: "run_not_found", night: null };
    }
    if (scan.workItems.length === 0) {
      return {
        ok: true,
        reasonCode: scan.selectedRunWaiting ? "run_not_terminal" : "nothing_to_review",
        night: null,
      };
    }

    const needsModel = scan.workItems.some((workItem) => workItem.evidence.needsReview);
    let selectedHost: string | null = null;
    if (needsModel) {
      try {
        const resolved = await resolveModelHost(model, signal);
        selectedHost = resolved.hostId;
        if (selectedHost === null) {
          const stats: NightStats = {
            runsRead: 0,
            newLessons: 0,
            repeats: 0,
            skippedRuns: [
              ...scan.skippedRuns,
              ...scan.workItems.map((workItem) => ({
                runId: workItem.pipeline.runId,
                reason: "night skipped because no host has a working Claude CLI login",
              })),
            ],
            unchangedRuns: scan.unchangedRuns,
          };
          if (input.dryRun) {
            return {
              ok: true,
              reasonCode: "no_working_model_host",
              night: syntheticNightSummary({
                nightId: "night_dry_" + randomUUID(),
                status: "completed",
                model,
                startedAt,
                completedAt: nowFn(),
                stats,
                skipReason: resolved.reason,
                error: null,
                dryRun: true,
              }),
              proposedLessons: [],
            };
          }
          let night: NightReviewNightSummary;
          try {
            night = beginNight(model, false, startedAt);
          } catch (error) {
            if (isOneRunningNightConstraint(error)) {
              return { ok: false, reasonCode: "already_running", night: null };
            }
            throw error;
          }
          const finished = finishStoredNight({
            nightId: night.nightId,
            status: "completed",
            stats,
            skipReason: resolved.reason,
            error: null,
          });
          return finished === null ? leaseLost(night.nightId) : { ok: true, reasonCode: "no_working_model_host", night: finished };
        }
      } catch (error) {
        if (signal.aborted) {
          return { ok: false, reasonCode: "aborted", night: null };
        }
        throw error;
      }
    }

    let night: NightReviewNightSummary;
    if (input.dryRun) {
      night = syntheticNightSummary({
        nightId: "night_dry_" + randomUUID(),
        status: "completed",
        model,
        startedAt,
        completedAt: startedAt,
        stats: { runsRead: 0, newLessons: 0, repeats: 0, skippedRuns: [], unchangedRuns: 0 },
        skipReason: null,
        error: null,
        dryRun: true,
      });
    } else {
      try {
        night = beginNight(model, false, startedAt);
      } catch (error) {
        if (isOneRunningNightConstraint(error)) {
          return { ok: false, reasonCode: "already_running", night: null };
        }
        throw error;
      }
    }

    const stats: NightStats = {
      runsRead: 0,
      newLessons: 0,
      repeats: 0,
      skippedRuns: [...scan.skippedRuns],
      unchangedRuns: scan.unchangedRuns,
    };
    let repeatPool = deps.nightLessonsRepo.listRepeatPoolLessons().map(poolLessonFromRecord);
    const proposedLessons: NightReviewerProposedLesson[] = [];
    let fatalError: unknown = null;
    let capReached = false;
    activeNight = input.dryRun ? null : { nightId: night.nightId, lost };

    const snapshotPool = repeatPool.map(clonePoolLesson);
    const snapshotIds = new Set(snapshotPool.map((lesson) => lesson.lessonId));
    const runWindow = Math.max(1, maxConcurrentModelCalls);
    const inFlight = new Set<Promise<void>>();
    let commitChain: Promise<void> = Promise.resolve();

    // The repeat decision against lessons stored earlier the same night and the
    // atomic commit run as one serialized step. The step always sees the latest
    // committed pool, and the pool plus stats move only after a successful commit.
    async function commitAnalysis(analysis: RunAnalysis): Promise<void> {
      const finalDecisions = await recheckDecisionsAgainstCommittedPool({
        decisions: analysis.decisions,
        committedPool: repeatPool,
        snapshotIds,
        model,
        hostId: selectedHost,
        signal,
      });
      try {
        commitDecisions({
          nightId: night.nightId,
          workItem: analysis.workItem,
          decisions: finalDecisions,
          dryRun: input.dryRun,
        });
      } catch (error) {
        if (error instanceof NightLeaseLostError) lost.abort();
        throw new NightRunProcessingError(`could not commit the reviewed run atomically: ${boundedMessage(error)}`);
      }
      repeatPool = applyDecisionsToPool(repeatPool, finalDecisions, analysis.workItem.pipeline.runId);
      if (input.dryRun) {
        proposedLessons.push(...finalDecisions.map((decision) => proposedLessonForDecision(analysis.workItem, decision)));
      }
      stats.runsRead += 1;
      stats.newLessons += finalDecisions.filter((decision) => decision.kind === "new").length;
      stats.repeats += finalDecisions.filter((decision) => decision.kind === "merge").length;
    }

    function enqueueCommitStep(step: () => Promise<void>): Promise<void> {
      const turn = commitChain.then(() => step());
      commitChain = turn.then(() => undefined, () => undefined);
      return turn;
    }

    async function processRun(workItem: NightReviewWorkItem): Promise<void> {
      try {
        const analysis = await analyzeWorkItem({
          workItem,
          repeatPool: snapshotPool,
          model,
          hostId: selectedHost,
          signal,
        });
        await enqueueCommitStep(() => commitAnalysis(analysis));
      } catch (error) {
        stats.runsRead += 1;
        const reason = boundedMessage(error);
        stats.skippedRuns.push({
          runId: workItem.pipeline.runId,
          reason: `review failed; run left unreviewed: ${reason}`,
        });
        logger.error("runNight", "A run was left unreviewed", {
          runId: workItem.pipeline.runId,
          error: reason,
        });
      }
    }

    try {
      let index = 0;
      while (index < scan.workItems.length) {
        touchActiveNightHeartbeatQuietly();
        if (signal.aborted) {
          for (const remaining of scan.workItems.slice(index)) {
            stats.skippedRuns.push({
              runId: remaining.pipeline.runId,
              reason: "night review was aborted before this run started",
            });
          }
          break;
        }
        if (!input.backfill && stats.newLessons >= maxNewLessonsPerNight) {
          capReached = true;
          for (const remaining of scan.workItems.slice(index)) {
            stats.skippedRuns.push({
              runId: remaining.pipeline.runId,
              reason: "new-lesson limit reached; left for the next night",
            });
          }
          break;
        }
        // Runs already in progress always finish and store their lessons. A new
        // run starts only when a worker slot is free and the stored plus
        // in-progress count still leaves room under the new-lesson cap, so no
        // run starts once the cap is stored and the cap is never overshot by
        // runs that had not started yet.
        const capReserved = !input.backfill && stats.newLessons + inFlight.size >= maxNewLessonsPerNight;
        if (inFlight.size >= runWindow || (capReserved && inFlight.size > 0)) {
          await Promise.race(inFlight);
          continue;
        }
        const workItem = scan.workItems[index];
        index += 1;
        if (workItem === undefined) {
          continue;
        }
        const tracked = processRun(workItem).finally(() => {
          inFlight.delete(tracked);
        });
        inFlight.add(tracked);
      }
      await Promise.all([...inFlight]);
    } catch (error) {
      fatalError = error;
    } finally {
      activeNight = null;
    }
    if (lost.signal.aborted) return leaseLost(night.nightId);

    if (input.dryRun) {
      const scanOrder = new Map(scan.workItems.map((workItem, order) => [workItem.pipeline.runId, order]));
      proposedLessons.sort((first, second) =>
        (scanOrder.get(first.runId) ?? 0) - (scanOrder.get(second.runId) ?? 0));
    }

    const aborted = signal.aborted;
    const status = fatalError === null ? "completed" : "failed";
    const skipReason = aborted
      ? "night review was aborted before all candidate runs started"
      : null;
    const error = fatalError === null ? null : boundedMessage(fatalError, 500);
    let finished: NightReviewNightSummary | null;
    if (input.dryRun) {
      finished = syntheticNightSummary({
        nightId: night.nightId,
        status,
        model,
        startedAt,
        completedAt: nowFn(),
        stats,
        skipReason,
        error,
        dryRun: true,
      });
    } else {
      finished = finishStoredNight({
        nightId: night.nightId,
        status,
        stats,
        skipReason,
        error,
      });
    }

    if (finished === null) return leaseLost(night.nightId);
    const dryRunResult = input.dryRun ? { proposedLessons } : {};
    if (fatalError !== null) {
      return { ok: false, reasonCode: "night_failed", night: finished, ...dryRunResult };
    }
    if (aborted) {
      return { ok: false, reasonCode: "aborted", night: finished, ...dryRunResult };
    }
    if (capReached) {
      return { ok: true, reasonCode: "lesson_cap_reached", night: finished, ...dryRunResult };
    }
    return {
      ok: true,
      reasonCode: input.dryRun ? "dry_run_completed" : "completed",
      night: finished,
      ...dryRunResult,
    };
  }

  function reclaimStaleRunningNight(): void {
    const running = deps.nightLessonsRepo.getRunningNight();
    if (running === null) {
      return;
    }
    const staleBefore = nowFn() - staleRunningMs;
    if (running.startedAt >= staleBefore) {
      return;
    }
    const reclaimed = deps.nightLessonsRepo.reclaimStaleRunningNight({
      staleBefore,
      completedAt: nowFn(),
    });
    if (reclaimed !== null) {
      logger.warn("runNight", "Reclaimed a stale running night left by a crash or process restart", {
        nightId: reclaimed.nightId,
        startedAt: reclaimed.startedAt,
      });
    }
  }

  return {
    async runNight(
      rawInput?: NightReviewerRunCallInput,
      options?: NightReviewerRunOptions,
    ): Promise<NightReviewerRunOutput> {
      const dryRun = rawInput?.dryRun === true;
      if (!dryRun && !nightActive) {
        reclaimStaleRunningNight();
      }
      const runningNight = deps.nightLessonsRepo.getRunningNight();
      const runningNightBlocksStart = runningNight !== null && (
        !dryRun || !deps.nightLessonsRepo.isRunningNightStale(nowFn() - staleRunningMs)
      );
      if (nightActive || runningNightBlocksStart) {
        return { ok: false, reasonCode: "already_running", night: null };
      }
      nightActive = true;
      try {
        return await executeNight(rawInput, options);
      } finally {
        nightActive = false;
      }
    },

    listLessons(rawInput?: NightReviewerListLessonsCallInput): NightReviewerListLessonsOutput {
      const input = nightReviewerListLessonsInputSchema.parse(rawInput ?? {});
      const lessons = deps.nightLessonsRepo.listLessons(input);
      return {
        lessons,
        variants: deps.nightLessonsRepo.listVariants(lessons.map((lesson) => lesson.lessonId)),
        latestNight: deps.nightLessonsRepo.getLatestNight(),
      };
    },

    hideLesson(rawInput: NightReviewerHideLessonCallInput): NightReviewerHideLessonOutput {
      const input = nightReviewerHideLessonInputSchema.parse(rawInput);
      const lesson = deps.nightLessonsRepo.hideLesson(input.lessonId);
      return { ok: lesson !== null, lesson };
    },

    takeLesson(rawInput: NightReviewerTakeLessonCallInput): NightReviewerTakeLessonOutput {
      const { lessonId } = nightReviewerTakeLessonInputSchema.parse(rawInput);
      const lesson = deps.nightLessonsRepo.takeLesson(lessonId);
      // Its text tells what happened there and what to build there; repeats may be from other projects.
      const from = lesson?.runIds[0];
      const run = from === undefined ? null : deps.handoffRepo.getPipelineByRunId(from);
      return { ok: lesson !== null, lesson, section: run === null ? null : sectionOfRun(run) };
    },
  };
}
