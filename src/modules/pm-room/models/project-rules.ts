/** Rules about AGENTS.md of a project: its size limit and the moment it no longer fits the project. */
import type { InspectProjectRulesHostOutput, PmAgentsFileState } from "@/src/contracts/pm-schemas";

/** Every chat reads the file at its start, so it has a limit. Codex stops reading at 32 KB. */
export const PROJECT_RULES_LIMITS = { lines: 100, bytes: 8 * 1024 } as const;

const VERIFIED_MARK = /^<!-- Verified \d{4}-\d{2}-\d{2} against ([0-9a-f]{7,40})\. -->$/m;

/** The first line of the file: the commit its text was last compared with. */
export function verifiedMark(date: string, commit: string): string {
  return `<!-- Verified ${date} against ${commit}. -->`;
}

export function verifiedCommitOf(text: string): string | null {
  return VERIFIED_MARK.exec(text)?.[1] ?? null;
}

export function measureProjectRules(text: string): { lineCount: number; byteCount: number; overLimit: boolean } {
  const lineCount = text === "" ? 0 : text.replace(/\r?\n$/, "").split("\n").length;
  const byteCount = new TextEncoder().encode(text).length;
  return {
    lineCount,
    byteCount,
    overLimit: lineCount > PROJECT_RULES_LIMITS.lines || byteCount > PROJECT_RULES_LIMITS.bytes,
  };
}

export interface ProjectRulesDrift {
  /** Files and folders the text names although git says they are gone. */
  goneButNamed: string[];
  /** Top folders that are newer than the text and that it does not mention. */
  newFolders: string[];
}

const PATH_CHARACTER = /[\w./-]/;

/** True when the text names exactly this path, not a longer one that contains it. */
function names(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    // "./scripts/run.sh" names the file too.
    const start = text.startsWith("./", at - 2) ? at - 2 : at;
    const before = text[start - 1] ?? " ";
    const after = text[at + path.length] ?? " ";
    // "src/old.ts." at the end of a sentence still names the file.
    const next = text[at + path.length + 1] ?? " ";
    const ends = !PATH_CHARACTER.test(after) || after === "/" || (after === "." && !PATH_CHARACTER.test(next));
    if (!PATH_CHARACTER.test(before) && ends) return true;
  }
  return false;
}

/**
 * Git says what is gone and what is new, the text is only searched for those names.
 * The other way round, guessing which words of a text are paths, reported 79 false or doubtful
 * paths in the owner's own projects and no real one.
 */
export function findProjectRulesDrift(input: {
  text: string;
  gonePaths: readonly string[];
  topFoldersThen: readonly string[];
  topFoldersNow: readonly string[];
}): ProjectRulesDrift {
  const then = new Set(input.topFoldersThen);
  // A single word such as "client" is also an ordinary word; only a path or a file name is proof.
  const isPath = (path: string) => path.includes("/") || path.includes(".");
  return {
    goneButNamed: input.gonePaths.filter((path) => isPath(path) && names(input.text, path)),
    newFolders: input.topFoldersNow.filter((folder) =>
      !folder.startsWith(".") && !then.has(folder) && !names(input.text, folder)),
  };
}

function listed(paths: readonly string[], shown: number): string {
  const rest = paths.length - shown;
  return paths.slice(0, shown).map((path) => "`" + path + "`").join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/** One message after a run, only about what this run removed or added; null when the file still fits. */
export function projectRulesNotice(rules: InspectProjectRulesHostOutput): string | null {
  if (!rules.ok || !rules.exists) return null;
  const facts = [
    ...(rules.goneButNamed.length === 0 ? [] : [`it names ${listed(rules.goneButNamed, 2)}, now gone`]),
    ...(rules.newFolders.length === 0 ? [] : [`it does not know the new ${listed(rules.newFolders, 2)}`]),
  ];
  return facts.length === 0 ? null
    : `Offer the owner a correction of AGENTS.md and change it only after a yes: ${facts.join("; ")}.`;
}

const RULES_DRAFT_STEP = [
  "AGENTS.md is missing. Draft it, show it to the owner in plain words, and write the file only after a yes.",
  "Sections: what this is and its stack; map of the top folders; where a change goes; habits of this code that differ from the usual; never; checks; commits; where to look for reasons.",
  "Write only what you have seen in the code and in the commands the project declares. Keep a line only if an agent goes wrong without it; what a test or the linter can hold belongs there.",
  "Link documents that exist (such as .ai-factory/ or docs/) instead of repeating them. No history and no plans.",
  `At most ${PROJECT_RULES_LIMITS.lines} lines and ${PROJECT_RULES_LIMITS.bytes / 1024} KB. First line: <!-- Verified YYYY-MM-DD against COMMIT. --> with today's date and the current commit.`,
].join(" ");

/** What the agent that sets a project up is told about AGENTS.md. The setup never writes the file itself. */
export function describeAgentsFile(rules: InspectProjectRulesHostOutput | null): PmAgentsFileState {
  const { lineCount, overLimit, goneButNamed, newFolders } = rules ??
    { lineCount: 0, overLimit: false, goneButNamed: [], newFolders: [] };
  const facts = { lineCount, overLimit, goneButNamed: goneButNamed.slice(0, 20), newFolders: newFolders.slice(0, 20) };
  if (rules === null || (!rules.ok && !rules.exists)) {
    return { state: "unknown", ...facts, nextStep: "AGENTS.md could not be read. Look at it yourself before you say anything about it, and do not write it." };
  }
  if (!rules.exists) return { state: "missing", ...facts, nextStep: RULES_DRAFT_STEP };
  const found = [
    ...(overLimit ? [`It has ${lineCount} lines and ${Math.ceil(rules.byteCount / 1024)} KB; every chat reads it at its start, so aim at ${PROJECT_RULES_LIMITS.lines} lines and ${PROJECT_RULES_LIMITS.bytes / 1024} KB.`] : []),
    ...(goneButNamed.length === 0 ? [] : [`It names what is gone: ${listed(goneButNamed, 5)}.`]),
    ...(newFolders.length === 0 ? [] : [`It does not mention newer top folders: ${listed(newFolders, 5)}.`]),
    ...(rules.ok ? [] : ["It could not be compared with git."]),
  ];
  return {
    state: "present", ...facts,
    nextStep: [
      "AGENTS.md belongs to the owner: do not rewrite it and do not add a section about this plugin.",
      ...found,
      "Check its commands and rules against the code. Offer corrections as a list (rewrite, move, replace by a test, delete), each with its reason, and change the file only after a yes.",
    ].join(" "),
  };
}
