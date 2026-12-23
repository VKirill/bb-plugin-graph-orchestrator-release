import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { NightReviewerRpcContract } from "@/src/contracts/rpc";
import type { NightLessonRecord } from "@/src/contracts/night-reviewer-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { NightReviewerService } from "../services/night-review-service";

type FullNightReviewerRpcHandlers = ExperimentalPluginRpcHandlersWithContext<NightReviewerRpcContract>;

export type NightReviewerRpcHandlers = Pick<
  FullNightReviewerRpcHandlers,
  | "nightReviewerListLessons"
  | "nightReviewerGetLastNight"
  | "nightReviewerHideLesson"
  | "nightReviewerTakeLesson"
  | "nightReviewerRunNight"
>;

export interface NightReviewerRpcHandlersDeps {
  nightReviewerService: NightReviewerService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function operationSignal(ctx: ExperimentalPluginRpcHandlerContext): AbortSignal {
  return ctx.experimental_signal;
}

function relatedGroupKey(lesson: NightLessonRecord, byId: ReadonlyMap<string, NightLessonRecord>): string {
  let current = lesson;
  const seen = new Set<string>([current.lessonId]);
  for (let depth = 0; depth < 20 && current.relatedTo !== null; depth += 1) {
    if (seen.has(current.relatedTo)) {
      return current.relatedTo;
    }
    seen.add(current.relatedTo);
    const next = byId.get(current.relatedTo);
    if (next === undefined) {
      return current.relatedTo;
    }
    current = next;
  }
  return current.lessonId;
}

export function orderNightLessonsForOwner(
  lessons: readonly NightLessonRecord[],
  latestNightId: string | null,
): NightLessonRecord[] {
  const byId = new Map(lessons.map((lesson) => [lesson.lessonId, lesson]));
  const groups = new Map<string, NightLessonRecord[]>();
  for (const lesson of lessons) {
    const key = relatedGroupKey(lesson, byId);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [lesson]);
    } else {
      group.push(lesson);
    }
  }
  const orderedGroups = [...groups.entries()].map(([key, group]) => {
    const newest = group.reduce((max, lesson) => Math.max(max, lesson.createdAt), 0);
    const hasLatestNight = latestNightId !== null && group.some((lesson) => lesson.nightId === latestNightId);
    return { key, group, newest, hasLatestNight };
  });
  orderedGroups.sort((left, right) => {
    if (left.hasLatestNight !== right.hasLatestNight) {
      return left.hasLatestNight ? -1 : 1;
    }
    if (left.newest !== right.newest) {
      return right.newest - left.newest;
    }
    return left.key.localeCompare(right.key);
  });
  return orderedGroups.flatMap((entry) =>
    [...entry.group].sort((left, right) => right.createdAt - left.createdAt || left.lessonId.localeCompare(right.lessonId)),
  );
}

export function createNightReviewerRpcHandlers(deps: NightReviewerRpcHandlersDeps): NightReviewerRpcHandlers {
  const logger = deps.logger ?? createLogger("NightReviewerRpcHandlers");
  const service = deps.nightReviewerService;
  const coreBridgeService = deps.coreBridgeService;

  return {
    nightReviewerListLessons(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.nightReviewerListLessons");
      try {
        logger.debug("rpc", "RPC nightReviewerListLessons called", {
          caller,
          target: input.target ?? null,
          includeHidden: input.includeHidden,
        });
        const output = service.listLessons(input);
        return {
          ...output,
          lessons: orderNightLessonsForOwner(output.lessons, output.latestNight?.nightId ?? null),
        };
      } catch (error) {
        logger.error("rpc", "RPC nightReviewerListLessons failed", { caller, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },

    nightReviewerGetLastNight(_input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.nightReviewerGetLastNight");
      try {
        logger.debug("rpc", "RPC nightReviewerGetLastNight called", { caller });
        return { night: service.listLessons({ limit: 1 }).latestNight };
      } catch (error) {
        logger.error("rpc", "RPC nightReviewerGetLastNight failed", { caller, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },

    nightReviewerHideLesson(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.nightReviewerHideLesson");
      try {
        logger.debug("rpc", "RPC nightReviewerHideLesson called", {
          caller,
          lessonId: input.lessonId,
        });
        return service.hideLesson(input);
      } catch (error) {
        logger.error("rpc", "RPC nightReviewerHideLesson failed", {
          caller,
          lessonId: input.lessonId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },

    nightReviewerTakeLesson(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.nightReviewerTakeLesson");
      try {
        logger.debug("rpc", "RPC nightReviewerTakeLesson called", { caller, lessonId: input.lessonId });
        return service.takeLesson(input);
      } catch (error) {
        logger.error("rpc", "RPC nightReviewerTakeLesson failed", { caller, lessonId: input.lessonId, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },

    async nightReviewerRunNight(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.nightReviewerRunNight");
      try {
        logger.debug("rpc", "RPC nightReviewerRunNight called", {
          caller,
          runId: input.runId ?? null,
          backfill: input.backfill,
          dryRun: input.dryRun,
        });
        return await service.runNight(input, { signal: operationSignal(ctx) });
      } catch (error) {
        logger.error("rpc", "RPC nightReviewerRunNight failed", {
          caller,
          runId: input.runId ?? null,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}
