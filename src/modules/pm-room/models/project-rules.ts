/** Rules about AGENTS.md of a project: its size limit and the moment it no longer fits the project. */
import type { InspectProjectRulesHostOutput, PmAgentsFileState } from "@/src/contracts/pm-schemas";

/**
 * Every chat reads the file at its start, so it has a limit. Codex stops reading at 32 KB.
 * 30 of the owner's 33 files in this form fit; the three longer ones had collected histories.
 */
export const PROJECT_RULES_LIMITS = { lines: 150, bytes: 12 * 1024 } as const;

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
  /** Folders that are newer than the text, at the top or in a level the text lists, and that it does not mention. */
  newFolders: string[];
}

/** A map lists folders, not files: this deep, like the tree in the file. */
export const MAPPED_FOLDER_DEPTH = 3;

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

const parentOf = (folder: string) => folder.slice(0, Math.max(folder.lastIndexOf("/"), 0));
const lastPart = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** A folder in a tree or a table stands there without the path to it: "├── jobs/" or "| `jobs` |". */
function listsName(text: string, folder: string): boolean {
  const name = lastPart(folder);
  return names(text, `${name}/`) || text.includes("`" + name + "`");
}

/**
 * Git says what is gone and what is new, the text is only searched for those names.
 * The other way round, guessing which words of a text are paths, reported 79 false or doubtful
 * paths in the owner's own projects and no real one.
 */
export function findProjectRulesDrift(input: {
  text: string;
  gonePaths: readonly string[];
  /** Folders with their paths, down to MAPPED_FOLDER_DEPTH. */
  foldersThen: readonly string[];
  foldersNow: readonly string[];
}): ProjectRulesDrift {
  const { text, gonePaths, foldersThen, foldersNow } = input;
  const then = new Set(foldersThen);
  const now = new Set(foldersNow);
  const namesNow = new Set(foldersNow.map(lastPart));
  const sameName = new Map<string, number>();
  for (const folder of foldersThen) sameName.set(lastPart(folder), (sameName.get(lastPart(folder)) ?? 0) + 1);
  // "cards/" may mean src/cards or tests/cards; a name that two folders share proves neither.
  const lists = (folder: string) =>
    names(text, folder) || (sameName.get(lastPart(folder)) === 1 && listsName(text, folder));
  const levels = new Map<string, string[]>();
  for (const folder of foldersThen) {
    if (folder.split("/").some((part) => part.startsWith("."))) continue;
    levels.set(parentOf(folder), [...(levels.get(parentOf(folder)) ?? []), folder]);
  }
  // One folder named in passing is no map; a level counts when the text lists most of it.
  const mapped = new Set([...levels].filter(([, folders]) =>
    folders.length > 1 && folders.filter(lists).length * 3 >= folders.length * 2)
    .map(([parent]) => parent));
  // A single word such as "client" is also an ordinary word; only a path or a file name is proof.
  const isPath = (path: string) => path.includes("/") || path.includes(".");
  return {
    goneButNamed: gonePaths.filter((path) =>
      (isPath(path) && names(text, path))
      || (then.has(path) && mapped.has(parentOf(path)) && !namesNow.has(lastPart(path))
        && (isPath(path) ? lists(path) : listsName(text, path)))),
    newFolders: foldersNow.filter((folder) => {
      if (then.has(folder) || folder.split("/").some((part) => part.startsWith("."))) return false;
      const parent = parentOf(folder);
      if (parent === "") return !names(text, folder);
      // What lies in a new folder is news of that folder, not of its own.
      return now.has(parent) && then.has(parent) && mapped.has(parent) && !names(text, folder) && !listsName(text, folder);
    }),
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

/** The form of AI Factory: a map first, rules last. */
const RULES_SECTIONS = [
  "Project Overview: what this is and for whom, two or three sentences.",
  "Tech Stack: language, framework, database, tests.",
  "Project Structure: a tree of folders, two or three levels deep, a few words for each. No list of single files, it is out of date within days.",
  "Key Entry Points: a table of file and purpose, at most 12 rows.",
  "Commands: how to run, test, check and build, as the project declares them.",
  "Documentation: a table of document, path and when to open it.",
  "AI Context Files: a table of the notes for agents that exist, such as .ai-factory/ or .orchestrator/. Leave it out when there are none.",
  "Agent Rules: borders between parts, habits of this code that differ from the usual, what never to touch, how to commit. Keep a rule only if an agent goes wrong without it; what a test or the linter can hold belongs there.",
] as const;

const RULES_DRAFT_STEP = [
  "AGENTS.md is missing. Draft it, show it to the owner in plain words, and write the file only after a yes.",
  "It is a map of the project for agents. Sections in this order, with these headings in the language of the project's documents:",
  ...RULES_SECTIONS.map((section, index) => `${index + 1}) ${section}`),
  "Write only what you have seen in the code and in the commands the project declares. Lead to documents instead of repeating them, and say so when one is out of date. No history and no plans.",
  `At most ${PROJECT_RULES_LIMITS.lines} lines and ${PROJECT_RULES_LIMITS.bytes / 1024} KB. First line: <!-- Verified YYYY-MM-DD against COMMIT. --> with today's date and the current commit.`,
].join(" ");

const RULES_PARTS = RULES_SECTIONS.map((section) => section.slice(0, section.indexOf(":"))).join(", ");

/** What the agent that sets a project up is told about AGENTS.md. The setup never writes the file itself. */
/** `above` is the top of the repository when the file lies there and not in the folder that is being set up. */
export function describeAgentsFile(rules: InspectProjectRulesHostOutput | null, above: string | null = null): PmAgentsFileState {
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
    ...(newFolders.length === 0 ? [] : [`It does not mention newer folders: ${listed(newFolders, 5)}.`]),
    ...(rules.ok ? [] : ["It could not be compared with git."]),
  ];
  return {
    state: "present", ...facts,
    nextStep: [
      ...(above === null ? [] : [`It lies in ${above} and holds here too, so write no second one.`]),
      "AGENTS.md belongs to the owner: do not rewrite it and do not add a section about this plugin.",
      ...found,
      `When one of these parts is missing and nothing else in the file does its work, offer it: ${RULES_PARTS}.`,
      "Check its commands and rules against the code. Offer corrections as a list (rewrite, move, replace by a test, delete), each with its reason, and change the file only after a yes.",
    ].join(" "),
  };
}

/** For a project that has no rules yet. The No-Gos of the setup are the only ones the owner gave. */
export function buildDefaultProjectRulesMarkdown(input: {
  productTitle: string;
  detectedStacks: readonly string[];
  noGos: readonly string[];
  targetArchitecture?: string | null;
}): string {
  const stackLine = input.detectedStacks.length > 0 ? input.detectedStacks.join(", ") : "unspecified";
  const archLine = input.targetArchitecture ?? "preserve existing module boundaries";
  const noGoLines = input.noGos.length > 0
    ? input.noGos.map((item) => `- NEVER: ${item}`)
    : ["- NEVER commit secrets, API keys, or unverified speculative changes."];

  return [
    `# Project Engineering Rules — ${input.productTitle}`,
    "",
    `> Standing project-local rules loaded automatically before every Graph Orchestrator stage.`,
    `> Detected stack: \`${stackLine}\` · Target architecture: \`${archLine}\`.`,
    "",
    "## Standing Boundaries",
    "",
    ...noGoLines,
    "- Keep all system docs (AGENTS.md, .orchestrator/wiki/*, .orchestrator/patches/*, .agents/skills/*, specs, ADRs) and code comments in concise English to minimize token spend; reply to the owner in their configured chat language.",
    "- Keep project-specific skills inside `.agents/skills/` of this repository, never in the global BB hub.",
    "",
  ].join("\n");
}
