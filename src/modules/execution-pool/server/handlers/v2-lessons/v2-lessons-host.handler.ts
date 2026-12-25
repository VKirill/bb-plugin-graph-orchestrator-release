/** The host calls `appendProjectLesson` and `readProjectLessons`. `host.ts` spreads them into its handlers. */
import type {
  AppendProjectLessonHostInput, AppendProjectLessonHostOutput, ReadProjectLessonsHostInput, ReadProjectLessonsHostOutput,
} from "@/src/contracts/v2-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import { createV2LessonsHostService } from "../../services/v2-lessons/v2-lessons-host.service";

export interface V2LessonsHostHandlers {
  appendProjectLesson(input: AppendProjectLessonHostInput): Promise<AppendProjectLessonHostOutput>;
  readProjectLessons(input: ReadProjectLessonsHostInput): Promise<ReadProjectLessonsHostOutput>;
}

export function createV2LessonsHostHandlers(options: { logger?: StructuredLogger } = {}): V2LessonsHostHandlers {
  const service = createV2LessonsHostService(options);
  return {
    appendProjectLesson: (input) => service.append(input),
    readProjectLessons: (input) => service.read(input),
  };
}
