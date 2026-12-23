/**
 * What a stage is told about how the code of a project is laid out. The description is the one AI Factory writes; an
 * agent that has only its name puts new code where it likes. Pure: no I/O.
 */

/** Room of its own: the rules of the project and its No-Gos cannot push it out. */
export const PROJECT_STRUCTURE_CHAR_LIMIT = 4000;
/** Kept free of the rules, so that a long list of them still leaves the folders. */
const LEAST_FOR_FOLDERS = 1500;
const MOST_FOR_POLICY = 700;

export interface ProjectStructureText {
  markdown: string;
  /** Where the whole text can be opened by the agent. */
  file: string;
}

interface Section {
  title: string;
  lines: string[];
}

/** The best heading first: an overview of the target says less than the rules themselves. */
const RULES = [/dependenc|зависимост/i, /isolation|invariant|инвариант|границ/i, /target architecture/i];
const FOLDERS = /structure|layout|структур|layers|modules|организаци/i;
/** How it is today, beside a target that new code follows. */
const TODAY = /baseline|legacy|current|текущ/i;
const POLICY = /(?:code|migration|compatibility|organization) policy|organization note|политика .*(?:код|миграц)|стар(?:ый|ого) .*нов|нов(?:ый|ого) .*стар/i;
const SHORTENED = "Shortened here. ";
const FENCE = /^\s*(?:```|~~~)/;

/** Headings inside a code block belong to the block. */
function sectionsOf(markdown: string): Section[] {
  const body = markdown.replace(/\r\n/g, "\n").replace(/^\uFEFF?---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "").replace(/<!--[\s\S]*?-->/g, "");
  const sections: Section[] = [{ title: "", lines: [] }];
  let isInFence = false;
  for (const line of body.split("\n")) {
    if (FENCE.test(line)) isInFence = !isInFence;
    const heading = isInFence ? null : /^##\s+(.+?)\s*#*$/.exec(line);
    if (heading === null) sections.at(-1)!.lines.push(line);
    else sections.push({ title: heading[1]!, lines: [] });
  }
  return sections;
}

/** A drawn tree loses its deepest level first: every folder of the upper levels says more than all files of the first one. */
function withoutDeepLevels(text: string, limit: number): string {
  let lines = text.split("\n");
  const depthOf = (line: string): number => line.search(/[^\s│├└─|`+-]/);
  const isDrawn = (line: string): boolean => /^[\s│|]*[├└|`+]/.test(line);
  while (lines.join("\n").length > limit) {
    const depths = lines.filter(isDrawn).map(depthOf);
    const deepest = Math.max(-1, ...depths);
    if (new Set(depths).size < 2) break;
    lines = lines.filter((line) => !isDrawn(line) || depthOf(line) < deepest);
  }
  return lines.filter((line) => !/^[\s│|]*[│|]\s*$/.test(line)).join("\n");
}

/** Whole lines only. A code block that is cut gets its end. */
function cutAtLine(text: string, limit: number): { text: string; isCut: boolean } {
  if (text.length <= limit) return { text, isCut: false };
  const kept: string[] = [];
  let length = 0;
  for (const line of text.split("\n")) {
    if (length + line.length + 1 > limit - 4) break;
    kept.push(line);
    length += line.length + 1;
  }
  if (kept.filter((line) => FENCE.test(line)).length % 2 === 1) kept.push("```");
  return { text: kept.join("\n").trimEnd(), isCut: true };
}

const textOf = ({ title, lines }: Section): string => ("### " + title + "\n" + lines.join("\n").replace(/\n{2,}/g, "\n").trim()).trim();

/**
 * A short description whole; of a long one the dependency rules, the folders and the policy for old code, in that order
 * of need. A long one without these sections is shown from its beginning. Null when there is nothing to show.
 */
export function structureForAgents(source: ProjectStructureText | null, limit: number = PROJECT_STRUCTURE_CHAR_LIMIT): string | null {
  if (source === null) return null;
  const sections = sectionsOf(source.markdown);
  const named = sections.slice(1);
  const rules = RULES.flatMap((wanted) => named.find(({ title }) => wanted.test(title)) ?? [])[0];
  const folders = named.filter((section) => section !== rules && FOLDERS.test(section.title));
  const tree = folders.find(({ title }) => !TODAY.test(title)) ?? folders[0];
  const policy = named.find((section) => section !== rules && section !== tree && POLICY.test(section.title));
  const pointer = "Whole description: " + source.file + ".";
  const room = limit - SHORTENED.length - pointer.length - 2;
  const whole = [sections[0]!.lines.join("\n"), ...named.map(textOf)].join("\n").replace(/\n{2,}/g, "\n").trim();
  if (whole === "") return null;
  let parts: { text: string; isCut: boolean }[];
  if (whole.length <= room || (rules === undefined && tree === undefined)) {
    parts = [cutAtLine(whole, room)];
  } else {
    const forPolicy = policy === undefined ? null : cutAtLine(textOf(policy), MOST_FOR_POLICY);
    const forRules = rules === undefined ? null
      : cutAtLine(textOf(rules), room - (tree === undefined ? 0 : LEAST_FOR_FOLDERS) - (forPolicy?.text.length ?? 0) - 2);
    const left = room - (forRules?.text.length ?? 0) - (forPolicy?.text.length ?? 0) - 2;
    const wholeTree = tree === undefined ? null : textOf(tree);
    const forTree = wholeTree === null ? null : cutAtLine(withoutDeepLevels(wholeTree, left), left);
    if (forTree !== null) forTree.isCut ||= forTree.text !== wholeTree;
    parts = [forRules, forTree, forPolicy].filter((part) => part !== null);
  }
  const isCut = parts.some((part) => part.isCut);
  return parts.map(({ text }) => text).join("\n") + "\n" + (isCut ? SHORTENED : "") + pointer;
}
