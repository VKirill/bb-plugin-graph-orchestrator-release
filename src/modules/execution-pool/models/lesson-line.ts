/**
 * A lesson as it is stored, mirrored into the project and shown to coders: one line, without secrets, mail addresses
 * or names of home folders, and never able to begin or end an HTML comment, which the mirror uses to mark its entries.
 */
import { MOST_LESSON_CHARS } from "@/src/contracts/v2-schemas";
import { redactForProject } from "@/src/shared/redaction";
import { cutAtSentence } from "./text-cut";

export function lessonLine(text: string): string {
  // Redacted before the lines are joined and before the cut: a secret ends with its line, half a key is not recognised.
  const line = redactForProject(text).replace(/\s+/g, " ").replaceAll("<!--", "<! --").replaceAll("-->", "-- >").trim();
  return cutAtSentence(line, MOST_LESSON_CHARS);
}
