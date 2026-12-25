/**
 * The lessons of v2 in the table v2_lessons of the hub: at most one per run. The table is made by the statements of
 * src/shared/earlier-tables.ts, which the composition root migrates.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import {
  LESSONS_FOR_CODERS, MOST_LESSONS_LISTED, v2LessonRecordSchema, type V2LessonRecord,
} from "@/src/contracts/v2-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { lessonLine } from "../../models/lesson-line";

export interface NewV2Lesson {
  runId: string;
  projectId: string;
  /** "" for a run about a whole project of BB. */
  sectionKey?: string;
  lesson: string;
}

export interface V2LessonsFilter {
  projectId: string;
  /** Left out: every part of the project. */
  sectionKey?: string;
  limit?: number;
}

export interface V2LessonsSqliteRepo {
  /**
   * Stores the lesson as one redacted line. A run that has one already keeps it: `created` is false and `record` is the
   * stored one.
   */
  addLesson(lesson: NewV2Lesson): { record: V2LessonRecord; created: boolean };
  getLesson(runId: string): V2LessonRecord | null;
  /** Newest first, at most MOST_LESSONS_LISTED: for the screens and the command line. */
  listLessons(filter: V2LessonsFilter): V2LessonRecord[];
  /** The newest LESSONS_FOR_CODERS of one part, oldest first: for the prompt of a coder. */
  listForCoders(projectId: string, sectionKey: string): V2LessonRecord[];
}

export interface V2LessonsSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

const SELECT = "SELECT run_id AS runId, project_id AS projectId, section_key AS sectionKey, lesson, created_at AS createdAt FROM v2_lessons";

export function createV2LessonsSqliteRepo(
  bb: Pick<BbPluginApi, "storage">,
  options: V2LessonsSqliteRepoOptions = {},
): V2LessonsSqliteRepo {
  const logger = options.logger ?? createLogger("V2LessonsRepo");
  const nowFn = options.nowFn ?? (() => Date.now());

  function guarded<T>(operation: string, context: Record<string, unknown>, work: (db: Database.Database) => T): T {
    try {
      return work(options.db ?? bb.storage.database());
    } catch (error) {
      logger.error(operation, "The database call failed", { ...context, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  function recordFrom(row: unknown): V2LessonRecord | null {
    if (row === undefined) return null;
    const result = v2LessonRecordSchema.safeParse(row);
    if (result.success) return result.data;
    logger.warn("readRow", "Skipped a stored lesson that cannot be read", {
      runId: (row as { runId?: unknown }).runId, fields: result.error.issues.map((issue) => issue.path.join(".")),
    });
    return null;
  }

  const readLesson = (db: Database.Database, runId: string): V2LessonRecord | null =>
    recordFrom(db.prepare(SELECT + " WHERE run_id = ?").get(runId));

  function newest(db: Database.Database, filter: V2LessonsFilter, limit: number): V2LessonRecord[] {
    const section = filter.sectionKey === undefined ? [] : [filter.sectionKey];
    return db.prepare(SELECT + " WHERE project_id = ?" + (section.length === 0 ? "" : " AND section_key = ?") +
      " ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(filter.projectId, ...section, limit)
      .map(recordFrom)
      .filter((record): record is V2LessonRecord => record !== null);
  }

  return {
    addLesson(lesson) {
      return guarded("addLesson", { runId: lesson.runId }, (db) => {
        const record = v2LessonRecordSchema.parse({
          ...lesson, lesson: lessonLine(lesson.lesson), createdAt: nowFn(),
        });
        const created = db.prepare(
          "INSERT INTO v2_lessons (run_id, project_id, section_key, lesson, created_at) " +
            "VALUES (@runId, @projectId, @sectionKey, @lesson, @createdAt) ON CONFLICT(run_id) DO NOTHING",
        ).run(record).changes === 1;
        logger.debug("addLesson", created ? "Inserted a lesson" : "Skipped: this run has its lesson already", {
          runId: record.runId, projectId: record.projectId, chars: record.lesson.length,
        });
        return { record: created ? record : readLesson(db, record.runId) ?? record, created };
      });
    },

    getLesson(runId) {
      return guarded("getLesson", { runId }, (db) => readLesson(db, runId));
    },

    listLessons(filter) {
      return guarded("listLessons", { projectId: filter.projectId }, (db) =>
        newest(db, filter, Math.max(1, Math.min(filter.limit ?? MOST_LESSONS_LISTED, MOST_LESSONS_LISTED))));
    },

    listForCoders(projectId, sectionKey) {
      return guarded("listForCoders", { projectId }, (db) =>
        newest(db, { projectId, sectionKey }, LESSONS_FOR_CODERS).reverse());
    },
  };
}
