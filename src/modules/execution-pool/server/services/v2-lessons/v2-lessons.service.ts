/**
 * The one line a delivered run leaves for later coders: stored in the hub and mirrored into the folder of the project.
 * Nothing here undoes or repeats a delivery, whatever fails.
 */
import { createLogger } from "@/src/shared/logger";
import { redactForProject } from "@/src/shared/redaction";
import { notesFolderOf } from "../../../models/project-notes";
import type { V2LessonsService, V2LessonsServiceDeps } from "./v2-lessons.dto";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createV2LessonsService({ lessons, mirror, logger = createLogger("V2Lessons") }: V2LessonsServiceDeps): V2LessonsService {
  return {
    list: (filter) => lessons.listLessons(filter),

    async record({ run, lesson }) {
      // The planner asks only then too; a lesson of work that never arrived would teach something nobody has.
      if (run.delivery === null || !run.delivery.ok || run.delivery.skipped) {
        logger.debug("record", "No confirmed delivery, so no lesson", { runId: run.runId });
        return null;
      }
      let text: string;
      try {
        const stored = lessons.addLesson({
          runId: run.runId, projectId: run.projectId, sectionKey: run.sectionKey, lesson: redactForProject(lesson),
        });
        text = stored.record.lesson;
        logger.info("recorded", "A lesson of the run is stored", { runId: run.runId, projectId: run.projectId, isNew: stored.created });
      } catch (error) {
        logger.error("record", "The lesson could not be stored", { runId: run.runId, error: errorText(error) });
        return null;
      }
      const sourcePath = notesFolderOf(run);
      if (sourcePath === null || run.hostId === null) {
        logger.warn("mirror", "The folder of the project is unknown, so lessons.md is not written", { runId: run.runId });
        return text;
      }
      try {
        const answer = await mirror.appendProjectLesson({ sourcePath, runId: run.runId, lesson: text }, { hostId: run.hostId });
        if (!answer.ok) logger.warn("mirror", "lessons.md was not written", { runId: run.runId, error: answer.error });
      } catch (error) {
        logger.warn("mirror", "lessons.md was not written", { runId: run.runId, error: errorText(error) });
      }
      return text;
    },

    listForCoders(projectId, sectionKey) {
      try {
        return lessons.listForCoders(projectId, sectionKey).map(({ lesson }) => lesson);
      } catch (error) {
        logger.warn("listForCoders", "The agent starts without the lessons of the project", { projectId, error: errorText(error) });
        return [];
      }
    },
  };
}
