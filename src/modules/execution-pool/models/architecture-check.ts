/** Which imports break the architecture of a project. Pure: git was asked before. */
import {
  ARCHITECTURE_RULES_FILE, type ArchitectureBreach, type ArchitectureRules, type CheckArchitectureHostOutput,
} from "@/src/contracts/architecture-schemas";
import { formatNotCheckedLine } from "./stage0-checks";

const SCRIPT_ENDINGS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"] as const;
export const CHECKED_ENDINGS: readonly string[] = [...SCRIPT_ENDINGS, ".py"];

/** What `git grep -E` has to find. A list of names over several lines ends with a line that holds `from "…"`. */
export const IMPORT_LINE = "(from|import|require\\()[[:space:]]*\\(?[[:space:]]*[\"'][^\"']+[\"']|" +
  "^[[:space:]]*(from[[:space:]]+[.A-Za-z0-9_]+[[:space:]]+import[[:space:]]|import[[:space:]]+[A-Za-z0-9_.]+)";

export interface ImportLine {
  file: string;
  line: number;
  text: string;
}

/** The files of one state of the project, and what its settings say about names of imports. */
export interface CodeState {
  files: ReadonlySet<string>;
  imports: readonly ImportLine[];
  /** "@/" or "~/" to the folders it stands for, for the files below `scope`. Two apps of one repository mean different folders by it. */
  aliases: readonly { scope: string; prefix: string; folders: readonly string[]; isGuess?: boolean }[];
  /** Packages that lie in this very repository, with their folder. */
  ownPackages: ReadonlyMap<string, string>;
}

function patternToRegExp(pattern: string): RegExp {
  const body = pattern.replace(/\/+$/, "/**").split(/(\*\*\/|\*\*|\*|\{[^{}]*\})/).map((part) =>
    part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*"
      : /^\{.*\}$/.test(part) ? "(?:" + part.slice(1, -1).split(",").map(escaped).join("|") + ")" : escaped(part)).join("");
  return new RegExp("^" + body + "$");
}
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "src/a" + "../b" → "src/b". Null when it leaves the project. */
function joined(folder: string, relative: string): string | null {
  const parts = folder === "" ? [] : folder.split("/");
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

const folderOf = (file: string): string => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";

/** The file an import leads to; the bare path when nothing lies there, because its folder already says enough. */
function fileAt(path: string, files: ReadonlySet<string>): { path: string; exists: boolean } {
  if (files.has(path)) return { path, exists: true };
  const stem = path.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
  for (const base of new Set([path, stem])) {
    for (const ending of SCRIPT_ENDINGS) {
      if (files.has(base + ending)) return { path: base + ending, exists: true };
      if (files.has(base + "/index" + ending)) return { path: base + "/index" + ending, exists: true };
    }
  }
  return { path, exists: false };
}

type Target = { kind: "file"; path: string } | { kind: "package"; name: string };

function scriptTarget(from: string, name: string, state: CodeState): Target | null {
  if (name.startsWith(".")) {
    const path = joined(folderOf(from), name);
    return path === null ? null : { kind: "file", path: fileAt(path, state.files).path };
  }
  const meant = state.aliases
    .filter(({ scope, prefix }) => (scope === "" || from.startsWith(scope + "/")) && (name === prefix || (prefix.endsWith("/") && name.startsWith(prefix))))
    .sort((left, right) => Number(left.isGuess ?? false) - Number(right.isGuess ?? false) || right.scope.length - left.scope.length || right.prefix.length - left.prefix.length)
    .flatMap(({ prefix, folders }) => folders.map((folder) => fileAt(joined(folder, name.slice(prefix.length)) ?? "", state.files)));
  const best = meant.find(({ exists }) => exists) ?? meant[0];
  if (best !== undefined) return { kind: "file", path: best.path };
  const own = [...state.ownPackages].filter(([known]) => name === known || name.startsWith(known + "/")).sort(([left], [right]) => right.length - left.length)[0];
  if (own !== undefined) {
    const [known, folder] = own;
    const inside = name.slice(known.length + 1);
    const candidates = inside === "" ? [folder + "/src/index", folder + "/index"] : [folder + "/" + inside, folder + "/src/" + inside];
    return { kind: "file", path: candidates.map((path) => fileAt(path, state.files)).find(({ exists }) => exists)?.path ?? candidates[0]! };
  }
  return { kind: "package", name };
}

function pythonTargets(from: string, line: string, { files, imports }: CodeState): Target[] {
  const text = line.replace(/#.*$/, "");
  const at = (path: string): string | null => [path + ".py", path + "/__init__.py"].find((file) => files.has(file)) ?? null;
  const names = (list: string): string[] => list.split(",").map((part) => part.replace(/[()\\]/g, " ").trim().split(/\s+/)[0]!).filter((name) => /^[\w.]+$/.test(name));
  /** Whether the package itself hands something out of this file: under one name Python gives what the package says. */
  const isHandedOut = (base: string, name: string): boolean =>
    imports.some(({ file, text: own }) => file === base + "/__init__.py" && new RegExp("^\\s*from\\s+(?:\\.|[\\w.]+\\.)" + escaped(name) + "\\s+import\\b").test(own));
  /** `from shop import storage` means the module storage when there is one, else something in shop itself. */
  const inside = (base: string, whole: Target, imported: string): Target[] => {
    const modules = names(imported).map((name) => (isHandedOut(base, name) ? null : at((base === "" ? "" : base + "/") + name)));
    return [...(modules.length === 0 || modules.includes(null) ? [whole] : []), ...modules.flatMap((path) => (path === null ? [] : [{ kind: "file" as const, path }]))];
  };
  const relative = /^\s*from\s+(\.+)([\w.]*)\s+import\b(.*)$/.exec(text);
  if (relative !== null) {
    const base = joined(folderOf(from), "../".repeat(relative[1]!.length - 1) + relative[2]!.replaceAll(".", "/"));
    return base === null ? [] : inside(base, { kind: "file", path: at(base) ?? base }, relative[3]!);
  }
  const absolute = (name: string, imported: string | null): Target[] => {
    const path = name.replaceAll(".", "/");
    const root = ["", "src/"].find((folder) => at(folder + path) !== null || [...names(imported ?? "")].some((entry) => at(folder + path + "/" + entry) !== null));
    if (root === undefined) return [{ kind: "package", name: name.split(".")[0]! }];
    const whole: Target = { kind: "file", path: at(root + path) ?? root + path };
    return imported === null ? [whole] : inside(root + path, whole, imported);
  };
  const [, module, imported] = /^\s*from\s+([\w.]+)\s+import\b(.*)$/.exec(text) ?? [];
  if (module !== undefined) return absolute(module, imported!);
  return names(/^\s*import\s+(.*)$/.exec(text)?.[1] ?? "").flatMap((name) => absolute(name, null));
}

/** What stands behind a line is no import. Quotes keep an address with "//" whole. */
const withoutComments = (text: string): string =>
  text.replace(/(["'`])(?:\\.|(?!\1).)*\1|\/\/.*$|\/\*.*?(?:\*\/|$)/g, (found) => (/^["'`]/.test(found) ? found : " "));

function targetsOf({ file, text }: ImportLine, state: CodeState): Target[] {
  if (file.endsWith(".py")) return pythonTargets(file, text, state);
  if (/^\s*(?:\/\/|\*|\/\*)/.test(text)) return [];
  return [...withoutComments(text).matchAll(/\b(?:from|import|require\()\s*\(?\s*["']([^"']+)["']/g)].flatMap(([, name]) => scriptTarget(file, name!, state) ?? []);
}

export interface FoundBreach extends ArchitectureBreach {
  /** Whether `imports` names a file of the project and not a package. */
  isFile: boolean;
  /** Stays the same when lines move. */
  key: string;
  /** Which rule it is. The sentence names modules, and a renamed one would read like another rule. */
  ruleKey: string;
}

export interface ArchitectureFindings {
  breaches: FoundBreach[];
  emptyAreas: string[];
  uncoveredFiles: number;
}

export function findBreaches(rules: ArchitectureRules, state: CodeState): ArchitectureFindings {
  const areas = rules.areas.map((area) => ({ ...area, patterns: area.files.map(patternToRegExp) }));
  const modules = rules.modules.map(({ folder, entries }) => {
    const [before, after] = folder.split("*") as [string, string];
    return { inside: new RegExp("^" + escaped(before) + "([^/]+)" + escaped(after) + "/(.+)$"), entries: entries.map(patternToRegExp), names: entries };
  });
  const areaOf = (file: string) => areas.find(({ patterns }) => patterns.some((pattern) => pattern.test(file)));
  const known = new Map<string, ReturnType<typeof areaOf>>();
  for (const file of state.files) if (CHECKED_ENDINGS.some((ending) => file.endsWith(ending))) known.set(file, areaOf(file));

  const breaches = new Map<string, FoundBreach>();
  for (const line of state.imports) {
    const area = known.get(line.file);
    for (const target of targetsOf(line, state)) {
      const imports = target.kind === "file" ? target.path : target.name;
      const add = (rule: string, ruleKey = rule): void => {
        const key = [line.file, imports, ruleKey].join("\0");
        if (!breaches.has(key)) breaches.set(key, { key, ruleKey, isFile: target.kind === "file", file: line.file, line: line.line, imports, rule });
      };
      if (target.kind === "package") {
        const forbidden = area?.mustNotUse.find((name) => name.endsWith("*") ? target.name.startsWith(name.slice(0, -1)) : target.name === name || target.name.startsWith(name + "/"));
        if (forbidden !== undefined) add(area!.name + " must not use " + forbidden);
        continue;
      }
      // An import may name a folder. What lies in it says whose it is.
      const other = known.get(target.path) ?? areaOf(target.path) ?? areaOf(target.path + "/any");
      if (area !== undefined && other !== undefined && other !== area && !area.mayImport.includes(other.name)) {
        add(area.name + " must not import " + other.name + (area.mayImport.length === 0 ? "; it may import no other area" : "; it may import " + area.mayImport.join(", ")));
      }
      for (const [index, { inside, entries, names }] of modules.entries()) {
        const [, own] = inside.exec(line.file) ?? [];
        const [, module, rest] = inside.exec(target.path) ?? [];
        if (module === undefined || module === own || entries.some((entry) => entry.test(rest!))) continue;
        add("the module " + module + " is entered only through " + (names.length === 0 ? "nothing: others must not import it" : names.join(" or ")), "module " + String(index));
      }
    }
  }
  const owners = new Set([...known.values()].map((area) => area?.name));
  return {
    breaches: [...breaches.values()],
    emptyAreas: areas.map(({ name }) => name).filter((name) => !owners.has(name)),
    uncoveredFiles: [...known.values()].filter((area) => area === undefined).length,
  };
}

/** Breaches the change brought. A file that only moved keeps its old ones: `renamed` leads from the new name to the old. */
export function newBreaches(before: readonly FoundBreach[], after: readonly FoundBreach[], renamed: ReadonlyMap<string, string>): FoundBreach[] {
  const old = new Set(before.map(({ key }) => key));
  const nameBefore = (file: string): string => renamed.get(file) ?? file;
  return after.filter(({ key, file, imports, ruleKey }) => !old.has(key) && !old.has([nameBefore(file), nameBefore(imports), ruleKey].join("\0")));
}

const NAMED_BREACHES = 12;

/** What the check says about a change: what holds the run, and a line for the summary that reviewers read. */
export function verdictOnArchitecture(found: CheckArchitectureHostOutput): { blockers: string[]; line: string | null } {
  if (found.state === "none") return { blockers: [], line: null };
  if (found.state === "unreadable") return { blockers: [], line: formatNotCheckedLine("architecture", found.problem ?? "its rules cannot be read") };
  const line = "architecture: " + (found.addedCount === 0 ? "pass" : "fail") + ", " + String(found.count) + " places break a rule of " +
    ARCHITECTURE_RULES_FILE + (found.countBefore === null ? "" : ", " + String(found.countBefore) + " before the change");
  return {
    line,
    blockers: found.added.slice(0, NAMED_BREACHES).map(({ file, line: place, imports, rule }) =>
      "architecture: " + file + ":" + String(place) + " imports " + imports + ", but " + rule +
      ". Move the code to where it belongs or hand the value in; neither the rules nor working code may go for it.").concat(
      found.addedCount > NAMED_BREACHES ? ["architecture: " + String(found.addedCount - NAMED_BREACHES) + " more new imports break the rules of " + ARCHITECTURE_RULES_FILE] : []),
  };
}
