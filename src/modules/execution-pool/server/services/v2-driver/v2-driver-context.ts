/**
 * What every part of the driver shares: one queue per run, the way a run and a stage are written, the one line of
 * timing per finished stage, and the notices to the chat of the owner.
 */
import type { V2RunRecord, V2StageRecord } from "@/src/contracts/v2-schemas";
import { reviewedTreeToKeep, reviewRoundOf, sectionOfRun, type V2RunPatch } from "@/src/modules/execution-pool";
import type { DeliveryStageView } from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { redactForProject } from "@/src/shared/redaction";
import type { V2RunsSqliteRepo, V2RunPatch as V2StoredRunPatch, V2StagePatch } from "../../repositories/v2-runs-sqlite-repo";
import { type V2DriverDeps, v2RunTargetOf } from "./v2-driver.dto";

export const AGENT_STAGES: ReadonlySet<V2StageRecord["stage"]> = new Set(["plan", "code", "build_fix", "review", "review_fix", "strong_fix"]);
export const isOpen = (stage: V2StageRecord): boolean => stage.status === "running" || stage.status === "pending_spawn";
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Text of an agent, a machine or BB, as it may be stored and shown. */
export const stored = (text: string, most = 4000): string => redactForProject(text).slice(0, most);

export interface TokenUsage {
  totalTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  underReportedLikely: boolean;
}

export interface StageEnd {
  status: "completed" | "failed" | "cancelled";
  verdict?: V2StageRecord["verdict"];
  summary?: string | null;
  result?: V2StageRecord["result"];
  usage?: TokenUsage | undefined;
  blockers?: string[];
  providerId?: string | null;
  model?: string | null;
}

export interface DriverContext {
  deps: V2DriverDeps;
  logger: StructuredLogger;
  now(): number;
  runs: V2RunsSqliteRepo;
  /** One thing at a time for one run. Do not call it from inside work that already runs in the queue of that run. */
  enqueue<T>(runId: string, work: () => Promise<T>): Promise<T>;
  /** Work of the program that takes minutes runs beside the queue, so that the run can still be paused and read. */
  background(key: string, work: () => Promise<void>): void;
  isInFlight(key: string): boolean;
  /** What waits in the queues now; work of the program beside them is not waited for. */
  queued(): Promise<void>;
  settled(): Promise<void>;
  /** A patch of the planner as it is stored: its `data` is merged field by field. */
  storedPatch(run: V2RunRecord, patch: V2RunPatch): V2StoredRunPatch;
  updateStage(runId: string, stageKey: string, patch: V2StagePatch): V2StageRecord | null;
  /** Null when the stage had ended before: then nothing is written and no timing is told. */
  endStage(runId: string, stageKey: string, end: StageEnd): V2StageRecord | null;
  publish(runId: string): void;
  notify(run: V2RunRecord, notice: { title: string; body: string; shown: string; level: "info" | "warn" | "error" }): Promise<void>;
  /** Takes out of the run's own copy what was changed after the last checks, such as edits of a reader. Throws. */
  restoreReviewed(runId: string, requiredTree?: string): Promise<void>;
}

export const settingsOfRun = (deps: V2DriverDeps, run: V2RunRecord) =>
  deps.settings.getSettings(sectionOfRun({
    ...run, section: run.sectionFolder === null ? null : { folder: run.sectionFolder, top: null },
  }));

export const stageKeyInFlight = (runId: string, stageKey: string): string => runId + ":" + stageKey;

/** A v2 stage in the words delivery and the reviewed-tree rule know. Delivery itself edits nothing, so it is left out. */
export function stageViews(stages: readonly V2StageRecord[]): DeliveryStageView[] {
  return stages.filter(({ stage }) => stage !== "delivery").map((stage) => ({
    stage: stage.stage === "stage0" ? "stage0_verify" : stage.stage === "review" ? "review_fanout" : "wave_exec",
    stageKey: stage.stage === "stage0" ? "stage0_verify:" + reviewRoundOf(stage.stageKey) : stage.stageKey,
    role: stage.role,
    providerId: stage.providerId,
    model: stage.model,
    status: stage.status,
    verdict: stage.verdict,
    summary: stage.summary,
    createdAt: stage.createdAt,
    completedAt: stage.completedAt,
  }));
}

export function createDriverContext(deps: V2DriverDeps): DriverContext {
  const logger = deps.logger ?? createLogger("V2Driver");
  const now = deps.nowFn ?? (() => Date.now());
  const { runs, bridge } = deps;
  const queues = new Map<string, Promise<unknown>>();
  const inFlight = new Map<string, Promise<void>>();

  function enqueue<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const result = (queues.get(runId) ?? Promise.resolve()).then(async () => {
      const end = bridge.beginOperation("v2-driver:" + runId);
      try {
        return await work();
      } finally {
        end();
      }
    });
    const tail = result.catch((error: unknown) => {
      logger.error("queue", "A step of the run failed", { runId, error: errorText(error) });
    }).then(() => {
      if (queues.get(runId) === tail) queues.delete(runId);
    });
    queues.set(runId, tail);
    return result;
  }

  function storedPatch(run: V2RunRecord, patch: V2RunPatch): V2StoredRunPatch {
    const { data, ...fields } = patch;
    return data === undefined ? fields : { ...fields, data: { ...run.data, ...data } };
  }

  function publish(runId: string): void {
    const run = runs.getRun(runId);
    if (run === null) return;
    const payload = {
      type: "v2.run.updated", runId, projectId: run.projectId, stage: run.stage, status: run.status,
    };
    logger.debug("publish", "[FIX:verify-v2-realtime-event-mismatch] Published v2 realtime update", payload);
    bridge.publishRealtime("graph-orchestrator", payload);
  }

  const context: DriverContext = {
    deps,
    logger,
    now,
    runs,
    enqueue,
    storedPatch,
    publish,
    background(key, work) {
      // Track background Stage-0 checks and Git delivery in BB drain accounting until they actually settle.
      const end = bridge.beginOperation("v2-background:" + key);
      const promise = Promise.resolve()
        .then(work)
        .catch((error: unknown) => {
          logger.error("background", "Work of the program failed", { key, error: errorText(error) });
        })
        .finally(() => {
          inFlight.delete(key);
          end();
        });
      inFlight.set(key, promise);
    },
    isInFlight: (key) => inFlight.has(key),
    async queued() {
      await Promise.all([...queues.values()]);
    },
    async settled() {
      while (queues.size > 0 || inFlight.size > 0) await Promise.all([...queues.values(), ...inFlight.values()]);
    },
    updateStage: (runId, stageKey, patch) => runs.updateStage(runId, stageKey, patch),
    endStage(runId, stageKey, { status, verdict = null, summary, result, usage, blockers, providerId, model }) {
      const stage = runs.getStage(runId, stageKey);
      if (stage === null || !isOpen(stage)) return null;
      const at = now();
      const isAgent = AGENT_STAGES.has(stage.stage);
      // A warm chat has used tokens before this stage; without that number the share of this stage is unknown, not 0.
      const before = stage.data.tokensBefore;
      const delta = (after: number | undefined, earlier: number | undefined): number | null => {
        if (after === undefined) return null;
        if (before === undefined) return after;
        return earlier === undefined ? null : Math.max(0, after - earlier);
      };
      const spent = {
        tokensTotal: isAgent ? delta(usage?.totalTokens, before?.total) : null,
        cacheReadTokens: isAgent ? delta(usage?.cacheReadTokens, before?.cacheRead) : null,
        outputTokens: isAgent ? delta(usage?.outputTokens, before?.output) : null,
        underReportedLikely: isAgent ? usage?.underReportedLikely ?? null : null,
      };
      if (isAgent) {
        logger.debug("tokenDelta", "Tokens of the stage", {
          runId, stageKey, isWarm: before !== undefined, hasUsage: usage !== undefined,
          after: usage?.totalTokens ?? null, before: before?.total ?? null, ...spent,
        });
      }
      const wallMs = Math.max(0, at - stage.createdAt);
      const effectiveProvider = providerId === undefined ? stage.providerId : providerId;
      const effectiveModel = model === undefined ? stage.model : model;
      const ended = runs.updateStage(runId, stageKey, {
        status, verdict, completedAt: at, wallMs, pendingSpawn: null, ...spent,
        ...(providerId === undefined ? {} : { providerId }),
        ...(model === undefined ? {} : { model }),
        ...(summary === undefined ? {} : { summary }),
        ...(result === undefined ? {} : { result }),
        ...(blockers === undefined ? {} : { data: { ...stage.data, blockers } }),
      });
      logger.info("stageTiming", "A stage ended", {
        runId, stage: stage.stage, stageKey, model: effectiveModel === null ? null : String(effectiveProvider ?? "") + "/" + effectiveModel,
        status, verdict, wallMs, tokensTotal: spent.tokensTotal, cacheRead: spent.cacheReadTokens,
        outputTokens: spent.outputTokens, underReportedLikely: spent.underReportedLikely,
      });
      return ended;
    },
    async notify(run, notice) {
      if (run.parentThreadId === null) return;
      try {
        await bridge.notifyThread({ threadId: run.parentThreadId, ...notice });
      } catch (error) {
        logger.warn("notify", "The chat of the owner was not told", { runId: run.runId, error: errorText(error) });
      }
    },
    async restoreReviewed(runId, requiredTree) {
      const run = runs.getRun(runId);
      if (run === null) return;
      const tree = reviewedTreeToKeep(run, stageViews(runs.listStages(runId)));
      if (requiredTree !== undefined && tree !== requiredTree) throw new Error("The checked tree is no longer available.");
      if (tree === null) return;
      const { files, savedAs } = await deps.workspace.restoreReviewedFiles(v2RunTargetOf(run), tree);
      if (files.length === 0) return;
      logger.warn("restoreReviewed", "Edits made after the checks were taken out", { runId, files: files.length, savedAs });
      const list = files.slice(0, 5).join(", ") + (files.length > 5 ? " и ещё " + String(files.length - 5) : "");
      await context.notify(run, {
        level: "warn",
        title: "Непроверенные правки убраны из копии проекта",
        shown: "Непроверенные правки не войдут в доставку",
        body: "После проверок в копии проекта изменились файлы: " + list + ". Они сохранены в " + String(savedAs) +
          " и не войдут в доставку.",
      });
    },
  };
  return context;
}
