/** The lessons of a project on the machine that holds it. No database there: the hub keeps its own record. */
import type {
  AppendProjectLessonHostInput, AppendProjectLessonHostOutput, ReadProjectLessonsHostInput, ReadProjectLessonsHostOutput,
} from "@/src/contracts/v2-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import { appendProjectLessonOnHost, readProjectLessonsOnHost } from "../../repositories/lessons-host-repo";

export interface V2LessonsHostService {
  append(input: AppendProjectLessonHostInput): Promise<AppendProjectLessonHostOutput>;
  read(input: ReadProjectLessonsHostInput): Promise<ReadProjectLessonsHostOutput>;
}

export function createV2LessonsHostService(options: { logger?: StructuredLogger } = {}): V2LessonsHostService {
  return {
    append: (input) => appendProjectLessonOnHost(input, options),
    read: (input) => readProjectLessonsOnHost(input, options),
  };
}
