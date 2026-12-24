/**
 * The project context every stage prompt gets: the standing rules, the goal with the No-Gos, then the other sections.
 * Pure: no I/O.
 */
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { comparableWords } from "@/src/shared/comparable-words";
import { ONLY_WITH_YES, wordingsOfRule } from "@/src/shared/owner-rules";
import { shorten } from "@/src/shared/redaction";
import { cutAtSentence } from "./text-cut";

export const PROJECT_CONTEXT_CHAR_LIMIT = 2400;
/** Room of their own beside the limit: long rules must not push out what the project is for and what it never does. */
export const PROJECT_AIM_CHAR_LIMIT = 900;
/** Everything together with the line about what was left out. A prompt keeps this much free. */
export const LONGEST_PROJECT_CONTEXT = PROJECT_CONTEXT_CHAR_LIMIT + PROJECT_AIM_CHAR_LIMIT + 200;

export interface RulesText {
  /** Where people keep it. */
  file: string;
  markdown: string;
}

export interface ProjectContextInput {
  /** The rules of the project as they are on disk, the most important file first. */
  rules: readonly RulesText[];
  /** One file with all of them that the agent can open. Without it each text is found where people keep it. */
  wholeRules?: string | null;
  /** The goal and the No-Gos. */
  aim?: string | null;
  /** The other sections, the most important first. */
  sections: ReadonlyArray<{ title: string; text: string | null }>;
}

/** Frontmatter and HTML comments are for the people who edit the file, so they take up no room. */
function visibleRulesText(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF?---\n(?:[\s\S]*?\n)??---[ \t]*(?:\n|$)/, "")
    // Each comment ends at its own mark; a line that held nothing else goes as a whole.
    .replace(/<!--[\s\S]*?-->/g, "\0")
    .replace(/^[ \t]*\0[ \t\0]*(?:\n|$)/gm, "")
    .replaceAll("\0", "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Whole lines only. */
function linesThatFit(text: string, limit: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of text.split("\n")) {
    if (length + line.length + 1 > limit) break;
    kept.push(line);
    length += line.length + 1;
  }
  return kept.join("\n").trimEnd();
}

/** The rules under the names of their files. What does not fit is named, so that nobody takes the shown part for all. */
function rulesSection({ rules, wholeRules }: ProjectContextInput, limit: number): string | null {
  const texts = rules.map(({ file, markdown }) => ({ file, text: visibleRulesText(markdown) })).filter(({ text }) => text !== "");
  if (texts.length === 0) return null;
  const headingOf = (file: string): string => `Project Standing Rules (${file}):`;
  const whole = texts.map(({ file, text }) => headingOf(file) + "\n" + text).join("\n\n");
  if (whole.length <= limit) return whole;
  const restIn = (files: readonly string[]): string => `(The rest of the rules is in ${wholeRules ?? files.join(" and ")}.)`;
  const room = limit - restIn(texts.map(({ file }) => file)).length - 1;
  let shown = "";
  const cut: string[] = [];
  for (const { file, text } of texts) {
    const before = (shown === "" ? "" : shown + "\n\n") + headingOf(file);
    const kept = cut.length > 0 ? "" : linesThatFit(text, room - before.length - 1);
    if (kept !== text) cut.push(file);
    // The first heading stays even without a line, so that the note below it says whose rest it names.
    if (kept !== "") shown = before + "\n" + kept;
    else if (shown === "") shown = before;
  }
  return shown + "\n" + restIn(cut);
}

/** A section that does not fit is left out as a whole and named; a shorter one after it may still get in. */
export function composeProjectContext(input: ProjectContextInput, limit: number = PROJECT_CONTEXT_CHAR_LIMIT): string | null {
  const rules = rulesSection(input, limit);
  const parts = rules === null ? [] : [rules];
  const lengthOf = (texts: readonly string[]): number => texts.join("\n\n").length;
  const others: string[] = [];
  const leftOut: string[] = [];
  for (const { title, text } of input.sections) {
    const section = text?.trim() ?? "";
    if (section === "") continue;
    if (lengthOf([...parts, ...others, section]) <= limit) others.push(section);
    else leftOut.push(title);
  }
  const aim = input.aim?.trim() ?? "";
  const context = [...parts, ...(aim === "" ? [] : [aim]), ...others, ...(leftOut.length === 0 ? [] : ["Not shown for lack of room: " + leftOut.join(", ") + "."])];
  return context.length === 0 ? null : context.join("\n\n");
}

/** What a stage that does not plan gets of the project context. */
export const COMPACT_PROJECT_CONTEXT_CHARS = 800;
const COMPACT_NOTE = "(Shortened. The project's own rule files hold the rest.)";

/**
 * The beginning of the project context in whole lines. The No-Gos stay whole wherever they stand, also when they alone
 * are longer than the limit: an agent must not miss what it may never do.
 */
export function compactProjectContext(context: string, limit: number = COMPACT_PROJECT_CONTEXT_CHARS): string {
  if (context.length <= limit) return context;
  const lines = context.split("\n");
  const noGos = lines.filter((line) => line.startsWith("No-Gos:"));
  const room = limit - COMPACT_NOTE.length - noGos.join("\n").length - 2;
  const rest = lines.filter((line) => !line.startsWith("No-Gos:")).join("\n");
  // A text of one long paragraph has no whole line that fits, and is cut at a sentence instead.
  const conventions = room <= 0 ? "" : linesThatFit(rest, room) || cutAtSentence(rest, room);
  return [...(conventions === "" ? [] : [conventions]), ...noGos, COMPACT_NOTE].join("\n");
}

/** The goal and as many No-Gos as fit, each whole. */
export function projectAim(product: string, noGos: readonly string[], file: string): string | null {
  const goal = product.trim() === "" ? [] : ["Product: " + product.trim()];
  if (noGos.length === 0) return goal[0] ?? null;
  const shown: string[] = [];
  const text = (): string => [...goal, "No-Gos: " + shown.join("; ") + (shown.length < noGos.length ? " (" + String(noGos.length - shown.length) + " more in " + file + ")" : "")].join("\n");
  for (const noGo of noGos) {
    shown.push(noGo);
    if (text().length > PROJECT_AIM_CHAR_LIMIT) {
      shown.pop();
      break;
    }
  }
  return text();
}

const TAKEN_BACK_CHAR_LIMIT = 1500;

/** What the hub keeps of the rules, as every agent of a run is told it: whole, whatever else has to be cut. */
export function ownerRulesText({ rules, takenBack }: Pick<ProjectCard, "rules" | "takenBack">): string | null {
  const held = rules.filter(({ state }) => state === "holds");
  // Agents meet these in files, so the wording for agents is the one to know them by.
  const gone = [...takenBack].reverse().map(({ text, detail }) => "- " + shorten(detail ?? text, 300));
  const named = gone.filter((_, index) => gone.slice(0, index + 1).join("\n").length <= TAKEN_BACK_CHAR_LIMIT);
  const parts = [
    ...(held.length === 0 ? [] : [[
      "Rules of the owner. They hold for every step, and where a file of the project says one of them differently this list counts:",
      ...held.map(({ kind, text, detail }) => (kind === "never" ? "- Never: " : "- " + ONLY_WITH_YES) + text + (detail === null ? "" : " [" + detail + "]")),
      ...(held.some(({ kind }) => kind === "ask_first") ? ["Without that yes in the request or in an answer leave it out and say so in your result."] : []),
    ].join("\n")]),
    ...(named.length === 0 ? [] : [[
      "The owner took these back. They bind nobody, also where a file of the project still says them, in these or in other words and in any language:",
      ...named, ...(named.length === gone.length ? [] : ["- and " + String(gone.length - named.length) + " older ones"]),
    ].join("\n")]),
  ];
  return parts.length === 0 ? null : parts.join("\n\n");
}

/** The No-Gos of the page that the card says nothing about. A rule it knows holds by the card or not at all. */
export function noGosBesideCard({ rules, takenBack }: Pick<ProjectCard, "rules" | "takenBack">, noGosOfPage: readonly string[]): string[] {
  const known = new Set([...rules, ...takenBack].flatMap(wordingsOfRule));
  return noGosOfPage.filter((noGo) => !known.has(comparableWords(noGo)));
}
