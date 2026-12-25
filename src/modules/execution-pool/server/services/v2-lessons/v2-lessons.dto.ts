import type { V2ListLessonsInput, V2ListLessonsOutput } from "@/src/contracts/v2-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import type { V2LessonMirrorPort, V2LessonsPort } from "../../_shared/v2-ports";
import type { V2LessonsSqliteRepo } from "../../repositories/v2-lessons-sqlite-repo";

export interface V2LessonsServiceDeps {
  lessons: Pick<V2LessonsSqliteRepo, "addLesson" | "listForCoders" | "listLessons">;
  /** The machine of the project, which holds `.orchestrator/lessons.md`. */
  mirror: V2LessonMirrorPort;
  logger?: StructuredLogger;
}

export interface V2LessonsService extends V2LessonsPort {
  /** Newest first, for the screens, the command line and the chat of the owner. */
  list(filter: V2ListLessonsInput): V2ListLessonsOutput;
}
