/**
 * The mirror of the lessons in the folder of the project, on the machine that holds it: `.orchestrator/lessons.md`.
 * Each lesson stands behind the marker of its run, so a run is never written twice. The file is the owner's to edit,
 * so what is read from it is redacted again. Nothing is followed through a link, and no shell is involved.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, type Stats } from "node:fs";
import path from "node:path";
import {
  appendProjectLessonHostInputSchema, lessonMarker, LESSONS_FILE, readProjectLessonsHostInputSchema,
  type AppendProjectLessonHostInput, type AppendProjectLessonHostOutput, type ReadProjectLessonsHostInput,
  type ReadProjectLessonsHostOutput,
} from "@/src/contracts/v2-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { replaceFile } from "@/src/shared/replace-file";
import { lessonLine } from "../../models/lesson-line";

export interface LessonsHostRepoOptions {
  logger?: StructuredLogger;
}

const HEADER = "# Lessons of this project\n\nOne line for each run that repaired a real defect. Later runs read the newest ones.\n";
const MARKER_LINE = /^<!-- run:([A-Za-z0-9][A-Za-z0-9_.-]{0,159}) -->$/;
const MOST_FILE_BYTES = 1_000_000;

/** What is wrong with the folder, in words that say what to do. */
class Refusal extends Error {}

/** Null when nothing stands there. A link is refused: it could lead out of the project. */
function entryAt(fullPath: string, name: string): Stats | null {
  let entry: Stats;
  try {
    entry = lstatSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (entry.isSymbolicLink()) throw new Refusal(name + " is a link; put a real folder or file there.");
  return entry;
}

/** The place of the file inside the project and its text, null while there is none. */
function openLessons(sourcePath: string): { folder: string; file: string; text: string | null } {
  const [folderName = "", fileName = ""] = LESSONS_FILE.split("/");
  let root: string;
  try {
    root = realpathSync(sourcePath);
  } catch {
    throw new Refusal("The project folder was not found on this machine; check that it still exists.");
  }
  const folder = path.join(root, folderName);
  const file = path.join(folder, fileName);
  const folderEntry = entryAt(folder, folderName);
  if (folderEntry === null) return { folder, file, text: null };
  if (!folderEntry.isDirectory()) throw new Refusal(folderName + " is not a folder; move it away.");
  const fileEntry = entryAt(file, LESSONS_FILE);
  if (fileEntry === null) return { folder, file, text: null };
  if (!fileEntry.isFile()) throw new Refusal(LESSONS_FILE + " is not a file; move it away.");
  if (fileEntry.size > MOST_FILE_BYTES) throw new Refusal(LESSONS_FILE + " has grown past 1 MB; remove old lessons from it.");
  return { folder, file, text: readFileSync(file, "utf8") };
}

/** The code of the error only: its message names folders of the machine. */
function failureWords(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
  return "The machine could not use " + LESSONS_FILE + " (" + code + "); check the rights on the project folder.";
}

export async function appendProjectLessonOnHost(
  input: AppendProjectLessonHostInput,
  options: LessonsHostRepoOptions = {},
): Promise<AppendProjectLessonHostOutput> {
  const logger = options.logger ?? createLogger("LessonsHostRepo");
  const { sourcePath, runId, lesson } = appendProjectLessonHostInputSchema.parse(input);
  const line = lessonLine(lesson);
  // Read and replace without a pause in between, so two runs of this machine cannot lose each other's lesson.
  try {
    const { folder, file, text } = openLessons(sourcePath);
    const marker = lessonMarker(runId);
    if (text !== null && text.split(/\r?\n/).some((existing) => existing.trim() === marker)) {
      logger.debug("append", "Skipped: the file holds the lesson of this run", { runId });
      return { ok: true, error: null, written: false };
    }
    const eol = text?.includes("\r\n") === true ? "\r\n" : "\n";
    const before = text === null || text.trim() === "" ? HEADER : text;
    const content = before.trimEnd() + eol + eol + marker + eol + "- " + line + eol;
    mkdirSync(folder, { recursive: true });
    const temp = path.join(folder, ".lessons-" + randomUUID() + ".tmp");
    try {
      writeFileSync(temp, content, { encoding: "utf8", flag: "wx" });
      replaceFile(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    logger.debug("append", "Mirrored a lesson into the project", { runId, chars: line.length });
    return { ok: true, error: null, written: true };
  } catch (error) {
    const words = failureWords(error);
    logger.warn("append", "The lesson was not mirrored into the project", { runId, error: words });
    return { ok: false, error: words, written: false };
  }
}

/** The lesson of a run is what follows its marker, up to the next marker, heading or empty line. */
function lessonsIn(text: string): { runId: string; lesson: string }[] {
  const found = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const marker = MARKER_LINE.exec(line);
    if (marker !== null) {
      current = [];
      found.set(marker[1]!, current);
    } else if (current !== null && (line === "" || line.startsWith("#"))) {
      if (current.length > 0 || line !== "") current = null;
    } else {
      current?.push(line);
    }
  }
  return [...found].flatMap(([runId, lines]) => {
    const lesson = lessonLine(lines.join("\n").replace(/^[-*]\s+/, ""));
    return lesson === "" ? [] : [{ runId, lesson }];
  });
}

export async function readProjectLessonsOnHost(
  input: ReadProjectLessonsHostInput,
  options: LessonsHostRepoOptions = {},
): Promise<ReadProjectLessonsHostOutput> {
  const logger = options.logger ?? createLogger("LessonsHostRepo");
  const { sourcePath, limit } = readProjectLessonsHostInputSchema.parse(input);
  try {
    const { text } = openLessons(sourcePath);
    const lessons = text === null ? [] : lessonsIn(text).slice(-limit);
    logger.debug("read", "Read the lessons of the project", { count: lessons.length });
    return { ok: true, error: null, lessons };
  } catch (error) {
    const words = failureWords(error);
    logger.warn("read", "The lessons of the project were not read", { error: words });
    return { ok: false, error: words, lessons: [] };
  }
}
