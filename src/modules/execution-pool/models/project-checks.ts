/**
 * Which checks a project declares, in every language, from its own files. The setup and the checks of a run use this one
 * list. Pure: the texts were read before, and nothing of the project is run to find out.
 */
import type { ProjectReadiness } from "@/src/contracts/pm-schemas";
import {
  type InspectProjectChecksHostOutput, OWN_CHECKS_FILE, ownChecksFileSchema, type ProjectCheck, type ProjectCheckKind, type UncheckedPart,
} from "@/src/contracts/project-checks-schemas";

const MANIFEST_NAMES = new Set([
  "package.json", "composer.json", "Makefile", "makefile", "GNUmakefile", "Cargo.toml", "go.mod", "Package.swift",
  "pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "mypy.ini", ".mypy.ini", "ruff.toml", ".ruff.toml",
]);
const PYTHON_MANIFESTS = ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "mypy.ini", ".mypy.ini", "ruff.toml", ".ruff.toml"] as const;
const PYTHON_TEST_FILE = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;
/** Code that is not the project's own, or that only shows how something is used. */
const FOREIGN_FOLDER = /^(?:\..*|node_modules|vendor|third[_-]?party|reference|dist|build|coverage|target|venv|__pycache__|(?:__)?fixtures?(?:__)?|testdata|templates?|examples?)$/i;
/** Such tests open windows, start programs or call real services. */
const WHOLE_PRODUCT = /(?:^|[\/_-])(?:e2e|integration|real|smoke)(?:$|[\/_-])/i;
const DEEPEST_MANIFEST = 5;
/** Where a check leaves what it has built, by its name. */
export const BUILDS_INTO: Readonly<Record<string, string>> = { "cargo-test": "target/", "swift-test": ".build/", "swift-build": ".build/" };

const lastPart = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
export const folderOfFile = (file: string): string => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
const inFolder = (folder: string, name: string): string => folder === "." ? name : folder + "/" + name;
export const liesIn = (file: string, folder: string): boolean => folder === "." || file.startsWith(folder + "/");
/** The folder itself and everything above it, the nearest first. */
function upwards(folder: string): string[] {
  const found = [folder];
  while (found.at(-1) !== ".") found.push(folderOfFile(found.at(-1)!));
  return found;
}

const isOwnFolder = (file: string): boolean => {
  const folders = file.split("/").slice(0, -1);
  return folders.length <= DEEPEST_MANIFEST && !folders.some((name) => FOREIGN_FOLDER.test(name));
};

/** Whether the text of this file says something about checks. */
export function declaresChecks(file: string): boolean {
  return file === OWN_CHECKS_FILE || (MANIFEST_NAMES.has(lastPart(file)) && isOwnFolder(file));
}

/** Files of tests in Python: only their text says which program runs them. */
export const isPythonTest = (file: string): boolean => PYTHON_TEST_FILE.test(file) && isOwnFolder(file);

/** Folders of tests belong to the folder around them, which their imports start from; other tests lie beside their code. */
export function folderAroundTests(folder: string): string {
  return /^(?:tests?|unit)$/i.test(lastPart(folder)) ? folderAroundTests(folderOfFile(folder)) : folder;
}

type PythonTest = "unittest" | "pytest" | "none";

/** A script that is only called like a test would run as soon as it is looked at, so it has to be told apart. */
function pythonTestKind(text: string): PythonTest {
  if (/^\s*(?:import\s+pytest|from\s+pytest)\b|^(?:async\s+)?def\s+test_/m.test(text)) return "pytest";
  return /^\s*(?:import\s[^\n#]*\bunittest\b|from\s+unittest\b)/m.test(text) && /\bTestCase\b/.test(text) ? "unittest" : "none";
}

/** How Python code of a folder is run on this machine without uv or poetry. */
export interface PythonEnvironment {
  /** The interpreter of the environment. */
  python: string;
  /** As people know it, for example ".venv". */
  shown: string;
  tools: readonly string[];
  /** Set when it must not be used. */
  problem: string | null;
}

export interface ProjectFiles {
  files: readonly string[];
  /** Texts of the files `declaresChecks` and `isPythonTest` name. */
  texts: ReadonlyMap<string, string>;
  environmentOf: (folder: string) => PythonEnvironment | null;
  /** What this machine calls Python. */
  systemPython?: string;
}

export interface DeclaredCheck extends ProjectCheck {
  /** What the project wrote down for it, with everything that calls. Null when only a tool is named. */
  definition: string | null;
  /** Its key in `definitions`. */
  script: string | null;
}

export interface DeclaredChecks {
  checks: DeclaredCheck[];
  notChecked: UncheckedPart[];
  /** Every script and target of the manifests. */
  definitions: ReadonlyMap<string, { folder: string; text: string }>;
  /** Keys of those that run: what a check stands for, all it calls, and what a check from above covers. */
  relied: ReadonlySet<string>;
  problem: string | null;
}

const WATCHES = /(?:^|\s)(?:--watch(?:All|-path)?(?:=(?!false\b)\S*)?|watch)(?=\s|$)/im;
/** What repairs files instead of only looking at them. */
const CHANGES_FILES = new RegExp([
  "(?:^|\\s)--(?:fix|write|apply|unsafe|update|update-?snapshots?)(?![\\w-]|=false)", "\\b(?:prettier|gofmt|goimports)\\b.*\\s-w(?:\\s|$)",
  "\\bphpcbf\\b", "php-cs-fixer\\s+fix(?!.*--dry-run)", "\\bpint\\b(?!.*--test)", "cargo\\s+fmt(?!.*--check)", "\\bgo\\s+fmt\\b",
  "ruff\\s+format(?!.*(?:--check|--diff))", "(?:^|\\s)black\\s(?!.*(?:--check|--diff))",
  // A script or a target that calls the one that formats.
  "(?:^|\\b(?:run|yarn|pnpm|make)\\s+)(?:format|fmt)(?=\\s|$)", "\\b(?:run|make)\\s+[\\w:-]*[:-](?:fix|write|format|fmt)(?=\\s|$)",
].join("|"), "i");

type Script = { state: "none" } | { state: "runs" } | { state: "skipped"; reason: string };

type Scripts = ReadonlyMap<string, string>;
const CALLS_SCRIPTS = { npm: /\b(?:npm|pnpm|yarn|bun)\s|\b(?:npm-run-all|run-s|run-p)\b/, composer: /@/, make: /\bmake\s|\$[({]MAKE[)}]/ } as const;

function calledBy(text: string, scripts: Scripts, runner: RegExp): string[] {
  return runner.test(text) ? text.split(/[\s;&|()"'@]+/).filter((word) => scripts.has(word)) : [];
}

/** A script with everything of the same file it leads to: what is written there counts for it as well. */
function reachedFrom(script: string, scripts: Scripts, runner: RegExp): string[] {
  const found = new Set([script]);
  for (const name of found) {
    // Only npm starts "pretest" by itself.
    const around = runner === CALLS_SCRIPTS.npm ? ["pre" + name, "post" + name].filter((other) => scripts.has(other)) : [];
    for (const next of [...around, ...calledBy(scripts.get(name)!, scripts, runner)]) found.add(next);
  }
  return [...found];
}

/**
 * Whether two checks must not run at the same time: they build into the same place of one folder, or one of them is a
 * build that writes what the tests or the linter of its folder read.
 */
export function checksWaitForEachOther(left: ProjectCheck, right: ProjectCheck): boolean {
  if (left.folder !== right.folder) return false;
  const output = BUILDS_INTO[left.name];
  if (output !== undefined && output === BUILDS_INTO[right.name]) return true;
  const readsBuilds = ({ kind }: ProjectCheck): boolean => kind !== "typecheck";
  return (left.kind === "build" && readsBuilds(right)) || (right.kind === "build" && readsBuilds(left));
}

/** After these a later command can run although an earlier one failed, or a failure is not the script's. */
const HIDES_A_FAILURE = /\|\||[;|`<>\n]|\$\(|(?<!&)&(?!&)/;
const CALL_OF_A_SCRIPT = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:(?:-s|--silent)\s+)?([\w:.-]+)(?:\s+(?:-s|--silent))?$/;
const stepsOf = (text: string): string[] => text.split("&&").map((step) => step.trim());

/** Whether this script cannot pass unless `target` was run and passed. In doubt it says no. */
function surelyRuns(script: string, target: string, scripts: Scripts, runsPre: boolean, seen = new Set<string>()): boolean {
  if (seen.has(script)) return false;
  seen.add(script);
  if (runsPre && scripts.has("pre" + script) && surelyRuns("pre" + script, target, scripts, runsPre, seen)) return true;
  const text = scripts.get(script)!;
  if (HIDES_A_FAILURE.test(text)) return false;
  const steps = stepsOf(text);
  // Another folder has its own scripts and files.
  if (steps.some((step) => /^cd\s/.test(step))) return false;
  const calls = steps.some((step) => {
    const [, runner, name] = CALL_OF_A_SCRIPT.exec(step) ?? [];
    // Only npm and bun start "pre" scripts by themselves.
    return name !== undefined && scripts.has(name) && (name === target || surelyRuns(name, target, scripts, runner === "npm" || runner === "bun", seen));
  });
  if (calls) return true;
  // The same commands written out. A "pre" or "post" script of the target would be left out that way.
  const wanted = scripts.get(target)!;
  return !HIDES_A_FAILURE.test(wanted) && !scripts.has("pre" + target) && !scripts.has("post" + target) &&
    stepsOf(wanted).every((step) => steps.includes(step));
}

/** `whole` null: the four scripts of the top folder ran before v1.20.0 whatever they call and repair, and still do. */
function judgeScript(own: string, whole: string | null): Script {
  const text = own.trim();
  if (text === "" || /no test specified/i.test(text)) return { state: "none" };
  // An interactive script would hang the checks.
  if (WATCHES.test(whole ?? text)) return { state: "skipped", reason: "it waits for changes and never ends (watch mode)" };
  if (whole !== null && CHANGES_FILES.test(whole)) return { state: "skipped", reason: "it changes files, and a check must only look" };
  return { state: "runs" };
}

function parseObject(text: string): Record<string, unknown> | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    return "could not parse it (" + (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200) + ")";
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : "it is not a JSON object";
}

const objectAt = (from: Record<string, unknown>, key: string): Record<string, unknown> => {
  const value = from[key];
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

const NODE_SCRIPTS: Record<ProjectCheckKind, readonly string[]> = {
  typecheck: ["typecheck", "type-check", "check-types", "types:check", "check:types", "lint:tsc", "tsc"],
  lint: ["lint", "lint:check", "lint:eslint", "eslint"],
  test: ["test", "test:unit", "test:run", "test:ci", "unit"],
  build: ["build"],
};
const COMPOSER_SCRIPTS: Partial<Record<ProjectCheckKind, readonly string[]>> = {
  typecheck: ["phpstan", "stan", "analyse", "analyze", "static-analysis", "psalm"],
  lint: ["lint", "lint:check", "cs-check", "check-style", "phpcs"],
  test: ["test", "test:unit", "tests", "phpunit"],
};
const KINDS: readonly ProjectCheckKind[] = ["typecheck", "lint", "test", "build"];
const LONGEST_LABEL_FOLDER = 40;
/**
 * Runs the named tests with their folder first among those Python imports from, as its own search does. The search would
 * also start every other file that is called like a test.
 */
const RUN_UNITTESTS = "import sys, unittest; sys.path.insert(0, sys.argv[1]); unittest.main(module=None, argv=['unittest', *sys.argv[2:]])";

const LOCK_FILES: readonly (readonly [string, string])[] = [
  ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"],
];

function packageManagerOf(folder: string, manifests: ReadonlyMap<string, Record<string, unknown>>, files: ReadonlySet<string>): string {
  for (const place of upwards(folder)) {
    const named = /^(npm|pnpm|yarn|bun)@/.exec(String(manifests.get(place)?.["packageManager"] ?? ""))?.[1];
    const locked = LOCK_FILES.find(([file]) => files.has(inFolder(place, file)))?.[1];
    if ((named ?? locked) !== undefined) return (named ?? locked)!;
  }
  return "npm";
}

/** The targets of a Makefile: what one needs first, written like a call, then its commands. */
function makeTargets(text: string): Map<string, string> {
  const targets = new Map<string, string>();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const head = /^([A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.-]+)*)[ \t]*::?(?!=)([^#\n]*)/.exec(lines[index]!);
    if (head === null || head[1]!.startsWith(".")) continue;
    const [needs, ...inline] = head[2]!.split(";");
    const recipe = [...needs!.split(/\s+/).filter((need) => need !== "").map((need) => "make " + need), inline.join(";").trim()];
    while (/^(?:\t|\s*$)/.test(lines[index + 1] ?? "x")) recipe.push(lines[++index]!.trim());
    for (const name of head[1]!.split(/[ \t]+/)) targets.set(name, recipe.filter((line) => line !== "").join("\n"));
  }
  return targets;
}

/** The lines of one table of a TOML or INI file, null when it has none of that name. */
function tableOf(text: string | undefined, name: string): string | null {
  if (text === undefined) return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim().replace(/\s*#.*$/, "") === "[" + name + "]");
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end).join("\n");
}

export function findProjectChecks({ files, texts, environmentOf, systemPython = "python3" }: ProjectFiles): DeclaredChecks {
  const known = new Set(files);
  const checks = new Map<string, DeclaredCheck>();
  const notChecked = new Map<string, UncheckedPart>();
  const definitions = new Map<string, { folder: string; text: string }>();
  const relied = new Set<string>();
  let problem: string | null = null;

  const idOf = (name: string, folder: string): string => name + (folder === "." ? "" : "@" + folder);
  const add = (check: Omit<DeclaredCheck, "id" | "mayFailBefore" | "script" | "startArgv"> & { mayFailBefore?: false; script?: string }): void => {
    const id = idOf(check.name, check.folder);
    notChecked.delete(id);
    checks.set(id, { mayFailBefore: true, script: null, ...check, id, startArgv: check.argv });
  };
  const skip = (name: string, folder: string, reason: string): void => {
    const id = idOf(name, folder);
    if (!checks.has(id)) notChecked.set(id, { id, folder, reason });
  };
  /** Notes the scripts of one manifest and tells what each comes to. */
  const readScripts = (folder: string, prefix: string, scripts: Scripts, runner: RegExp) => {
    const keyOf = (script: string): string => idOf(prefix + script, folder);
    for (const [script, text] of scripts) definitions.set(keyOf(script), { folder, text });
    return (script: string, isEstablished = false): { script: string; key: string; whole: string; judged: Script } => {
      const reached = reachedFrom(script, scripts, runner);
      const whole = reached.map((name) => scripts.get(name)!).join("\n");
      const judged = judgeScript(scripts.get(script)!, isEstablished ? null : whole);
      if (judged.state === "runs") for (const name of reached) relied.add(keyOf(name));
      return { script, key: keyOf(script), whole, judged };
    };
  };
  const manifests = [...texts.keys()].filter((file) => file !== OWN_CHECKS_FILE && declaresChecks(file))
    .sort((left, right) => left.split("/").length - right.split("/").length || (left < right ? -1 : 1));
  const foldersWith = (...names: readonly string[]): string[] => [...new Set(manifests.filter((file) => names.includes(lastPart(file))).map(folderOfFile))];
  const hasKind = (folder: string, kind: ProjectCheckKind, sources: RegExp): boolean =>
    [...checks.values()].some((check) => check.folder === folder && check.kind === kind && sources.test(check.source));

  // JavaScript. A script of a folder above covers the same kind below it: monorepos call their packages from the top.
  const packages = new Map<string, Record<string, unknown>>();
  for (const folder of foldersWith("package.json")) {
    const parsed = parseObject(texts.get(inFolder(folder, "package.json"))!);
    if (typeof parsed !== "string") packages.set(folder, parsed);
    else if (folder !== ".") skip("package.json", folder, inFolder(folder, "package.json") + " cannot be used: " + parsed);
    // An empty file declares nothing, as before.
    else if (texts.get("package.json")!.trim() !== "") problem = "found package.json but " + parsed;
  }
  for (const [folder, manifest] of packages) {
    const scripts = new Map(Object.entries(objectAt(manifest, "scripts")).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    const look = readScripts(folder, "", scripts, CALLS_SCRIPTS.npm);
    const manager = packageManagerOf(folder, packages, known);
    const source = inFolder(folder, "package.json");
    const addScript = (name: string, kind: ProjectCheckKind, { script, key, whole, judged }: ReturnType<typeof look>): void => {
      if (judged.state === "skipped") return skip(name, folder, "\"" + script + "\" of " + source + " does not run by itself: " + judged.reason);
      const isEstablished = folder === "." && script === kind;
      // The four scripts of the top were always run by npm, which runs them as well whatever installed the packages.
      const argv = isEstablished ? (kind === "test" ? ["npm", "test"] : ["npm", "run", kind]) : [manager, "run", script];
      add({ name, kind, folder, argv, command: argv.join(" "), source, script: key, definition: whole, ...(isEstablished ? { mayFailBefore: false } : {}) });
    };
    const covers = (kind: ProjectCheckKind): boolean => upwards(folder).slice(1).some((place) => checks.has(idOf(kind, place)));
    for (const kind of KINDS) {
      const declared = NODE_SCRIPTS[kind].filter((script) => scripts.has(script)).map((script) => look(script, folder === "." && script === kind))
        .filter(({ judged }) => judged.state !== "none");
      const shown = declared.find(({ judged }) => judged.state === "runs") ?? declared[0];
      if (shown !== undefined && !covers(kind)) addScript(kind, kind, shown);
    }
    // Nobody can say what "check" holds, so it stands for nothing else and hides nothing. Only what it plainly repeats is spared.
    const called = calledBy(scripts.get("check") ?? "", scripts, CALLS_SCRIPTS.npm);
    if ((scripts.get("check") ?? "") !== "" && !called.some((name) => KINDS.some((kind) => NODE_SCRIPTS[kind].includes(name)))) addScript("check", "lint", look("check"));
  }

  // PHP
  for (const folder of foldersWith("composer.json")) {
    const source = inFolder(folder, "composer.json");
    const parsed = parseObject(texts.get(source)!);
    if (typeof parsed === "string") {
      skip("composer.json", folder, source + " cannot be used: " + parsed);
      continue;
    }
    const scripts = new Map(Object.entries(objectAt(parsed, "scripts")).map(([name, lines]) => [name, [lines].flat().map(String).join("\n")]));
    const look = readScripts(folder, "composer-", scripts, CALLS_SCRIPTS.composer);
    for (const kind of KINDS) {
      const found = COMPOSER_SCRIPTS[kind]?.filter((script) => scripts.has(script)).map((script) => look(script)).find(({ judged }) => judged.state !== "none");
      if (found === undefined || upwards(folder).slice(1).some((place) => hasKind(place, kind, /composer\.json$/))) continue;
      const { script, key, whole, judged } = found;
      const name = "composer-" + kind;
      if (judged.state === "skipped") skip(name, folder, "\"" + script + "\" of " + source + " does not run by itself: " + judged.reason);
      else add({ name, kind, folder, argv: ["composer", "run-script", script], command: "composer run-script " + script, source, script: key, definition: whole });
    }
  }

  // A Makefile is the project's own word, so it stands above what a language usually does in the same folder.
  for (const folder of foldersWith("Makefile", "makefile", "GNUmakefile")) {
    const source = ["GNUmakefile", "makefile", "Makefile"].map((name) => inFolder(folder, name)).find((file) => texts.has(file))!;
    const targets = makeTargets(texts.get(source)!);
    const look = readScripts(folder, "make-", targets, CALLS_SCRIPTS.make);
    const addTarget = (target: string, kind: ProjectCheckKind): void => {
      const { key, whole, judged } = look(target);
      const name = "make-" + target;
      if (judged.state === "runs") add({ name, kind, folder, argv: ["make", target], command: "make " + target, source, script: key, definition: whole });
      else if (judged.state === "skipped") skip(name, folder, "\"make " + target + "\" of " + source + " does not run by itself: " + judged.reason);
    };
    const isFree = (kind: ProjectCheckKind): boolean => !hasKind(folder, kind, /(?:package|composer)\.json$/);
    // Looked at in any case: a target that a script covers by now may be one the start relied on.
    for (const target of ["lint", "test", "check"]) if (targets.has(target)) look(target);
    for (const kind of ["lint", "test"] as const) if (targets.has(kind) && isFree(kind)) addTarget(kind, kind);
    if (targets.has("check") && KINDS.every((kind) => kind === "build" || !hasKind(folder, kind, /./))) addTarget("check", "test");
  }
  const madeBy = (folder: string, kind: ProjectCheckKind): boolean => checks.has(idOf("make-" + kind, folder));

  // Rust, Swift and Go
  for (const folder of foldersWith("Cargo.toml")) {
    const source = inFolder(folder, "Cargo.toml");
    const isWorkspace = (place: string): boolean => tableOf(texts.get(inFolder(place, "Cargo.toml")), "workspace") !== null;
    if (madeBy(folder, "test") || upwards(folder).slice(1).some(isWorkspace)) continue;
    if (!known.has(inFolder(folder, "Cargo.lock"))) {
      skip("cargo-test", folder, "\"cargo test\" would write " + inFolder(folder, "Cargo.lock") + ", which is not in git; a check must not add files");
      continue;
    }
    const argv = ["cargo", "test", "--locked", ...(isWorkspace(folder) ? ["--workspace"] : [])];
    add({ name: "cargo-test", kind: "test", folder, argv, command: argv.join(" "), source, definition: null });
  }
  for (const folder of foldersWith("Package.swift")) {
    const source = inFolder(folder, "Package.swift");
    // A line that is switched off declares nothing. An address holds two strokes as well.
    const text = texts.get(source)!.replace(/^\s*\/\/.*$/gm, "");
    const hasTests = /\.testTarget\s*\(/.test(text);
    // The tests build everything first.
    const [name, kind] = hasTests ? ["swift-test", "test"] as const : ["swift-build", "build"] as const;
    if (madeBy(folder, kind)) continue;
    if (/\.(?:iOS|tvOS|watchOS|visionOS)\s*\(/.test(text) && !/\.macOS\s*\(/.test(text)) {
      skip(name, folder, source + " is written for phones and the like, which a Mac cannot run by itself");
      continue;
    }
    const isPinned = /\.package\s*\(\s*(?:name\s*:[^,]*,\s*)?(?:url|id)\s*:/.test(text);
    if (isPinned && !known.has(inFolder(folder, "Package.resolved"))) {
      skip(name, folder, "\"swift " + kind + "\" would write " + inFolder(folder, "Package.resolved") + ", which is not in git; a check must not add files");
      continue;
    }
    const argv = ["swift", kind, ...(isPinned ? ["--force-resolved-versions"] : [])];
    add({ name, kind, folder, argv, command: argv.join(" "), source, definition: null });
  }
  for (const folder of foldersWith("go.mod")) {
    const source = inFolder(folder, "go.mod");
    if (!madeBy(folder, "lint")) add({ name: "go-vet", kind: "lint", folder, argv: ["go", "vet", "./..."], command: "go vet ./...", source, definition: null });
    if (!madeBy(folder, "test")) add({ name: "go-test", kind: "test", folder, argv: ["go", "test", "./..."], command: "go test ./...", source, definition: null });
  }

  // Python
  const pythonManagerOf = (folder: string): "uv" | "poetry" | undefined =>
    (["uv", "poetry"] as const).find((name) => upwards(folder).some((place) => known.has(inFolder(place, name + ".lock"))));
  for (const folder of foldersWith(...PYTHON_MANIFESTS)) {
    const text = (name: string): string | undefined => texts.get(inFolder(folder, name));
    const at = (...places: readonly (readonly [string, string | null])[]): string | null => {
      const found = places.find(([file, table]) => table === null ? text(file) !== undefined : tableOf(text(file), table) !== null);
      return found === undefined ? null : inFolder(folder, found[0]);
    };
    // Quoted in a list, or the key of a line, as Poetry writes it.
    const needs = (tool: string): boolean => new RegExp("(?:[\"']|^)" + tool + "(?=[\"'\\s<>=!~;\\[])", "m").test(text("pyproject.toml") ?? "");
    const hasTests = files.some((file) => liesIn(file, folder) && PYTHON_TEST_FILE.test(file));
    const mypy = [tableOf(text("pyproject.toml"), "tool.mypy"), text("mypy.ini") ?? null, text(".mypy.ini") ?? null, tableOf(text("setup.cfg"), "mypy")].find((part) => part !== null);
    const wanted: { tool: "pytest" | "ruff" | "mypy"; kind: ProjectCheckKind; source: string | null; args: string[] }[] = [
      { tool: "pytest", kind: "test", args: ["-p", "no:cacheprovider"], source: !hasTests ? null
        : at(["pytest.ini", null], ["pyproject.toml", "tool.pytest.ini_options"], ["tox.ini", "pytest"], ["setup.cfg", "tool:pytest"]) ?? (needs("pytest") ? inFolder(folder, "pyproject.toml") : null) },
      { tool: "ruff", kind: "lint", args: ["check", "--no-fix", "--no-cache", "."],
        source: at(["ruff.toml", null], [".ruff.toml", null], ["pyproject.toml", "tool.ruff"], ["pyproject.toml", "tool.ruff.lint"]) },
      { tool: "mypy", kind: "typecheck", args: /^\s*(?:files|packages|modules)\s*=/m.test(mypy ?? "") ? [] : ["."],
        source: at(["mypy.ini", null], [".mypy.ini", null], ["pyproject.toml", "tool.mypy"], ["setup.cfg", "mypy"]) },
    ];
    for (const { tool, kind, source, args } of wanted) {
      // A second settings file further down belongs to the tool that already runs above it.
      const runsAbove = upwards(folder).slice(1).some((place) => checks.has(idOf(tool, place)) || notChecked.has(idOf(tool, place)));
      if (source === null || madeBy(folder, kind) || runsAbove) continue;
      const put = (before: readonly string[], shown: string): void =>
        add({ name: tool, kind, folder, argv: [...before, ...args], command: [shown, ...args].join(" "), source, definition: null });
      const manager = pythonManagerOf(folder);
      const environment = environmentOf(folder);
      // Without -B Python leaves compiled files beside the code, which would become part of the change.
      if (manager !== undefined && (tool !== "ruff" || needs(tool))) {
        put([manager, "run", ...(manager === "uv" ? ["--frozen"] : []), "python", "-B", "-m", tool], manager + " run " + tool);
      } else if (environment?.problem === null && environment.tools.includes(tool)) put([environment.python, "-B", "-m", tool], tool);
      // A linter only reads, so any installed one does.
      else if (tool === "ruff") put(["ruff"], "ruff");
      else if (environment === null) skip(tool, folder, tool + " is set up in " + source + ", but the project has no uv.lock, poetry.lock or .venv to run it with");
      else skip(tool, folder, environment.problem === null ? tool + " is set up in " + source + " and not installed in " + environment.shown
        : tool + " cannot run with " + environment.shown + ": " + environment.problem);
    }
  }

  const own = texts.get(OWN_CHECKS_FILE);
  if (own !== undefined) {
    const parsed = parseObject(own);
    const listed = typeof parsed === "string" ? null : ownChecksFileSchema.safeParse(parsed);
    if (listed?.success !== true) {
      const detail = typeof parsed === "string" ? parsed
        : listed!.error!.issues.slice(0, 3).map(({ path, message }) => path.join(".") + " " + message).join("; ");
      skip("checks.json", ".", OWN_CHECKS_FILE + " cannot be used: " + detail);
    } else {
      for (const { name, folder, command } of listed.data.checks) {
        add({
          name, kind: "test", argv: command, command: command.join(" "), source: OWN_CHECKS_FILE, definition: command.join(" "),
          folder: folder.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".",
        });
      }
    }
  }
  // Tests in Python that nothing above runs. `unittest` needs no settings; what is written for pytest needs somebody to say how.
  const runsPythonTests = (place: string): boolean => checks.has(idOf("pytest", place)) || notChecked.has(idOf("pytest", place)) ||
    [...checks.values()].some((check) => check.folder === place && /\b(?:pytest|unittest)\b/.test(check.definition ?? ""));
  const testFolders = new Map<string, string[]>();
  for (const file of files.filter(isPythonTest)) testFolders.set(folderOfFile(file), [...(testFolders.get(folderOfFile(file)) ?? []), file]);
  const forPytest = new Map<string, string[]>();
  for (const [tests, found] of [...testFolders].sort(([left], [right]) => left < right ? -1 : 1)) {
    if (upwards(tests).some(runsPythonTests)) continue;
    const kinds = new Map(found.map((file) => [file, pythonTestKind(texts.get(file) ?? "")]));
    const folder = folderAroundTests(tests);
    const written = found.filter((file) => kinds.get(file) === "pytest");
    if (written.length > 0) forPytest.set(folder, [...(forPytest.get(folder) ?? []), ...written]);
    const own = found.filter((file) => kinds.get(file) === "unittest");
    if (own.length === 0) continue;
    const place = folder === tests ? "" : tests.slice(folder === "." ? 0 : folder.length + 1);
    const name = place === "" ? "unittest" : "unittest-" + place;
    if (WHOLE_PRODUCT.test(tests)) {
      skip(name, folder, own.length === 1 ? own[0]! + " tries out the whole product, which needs its own surroundings" : "the tests in " + tests + " try out the whole product, which needs its own surroundings");
      continue;
    }
    const modules = own.map((file) => lastPart(file).replace(/\.py$/, ""));
    const manager = pythonManagerOf(folder);
    const environment = environmentOf(folder);
    const before = manager !== undefined ? [manager, "run", ...(manager === "uv" ? ["--frozen"] : []), "python"]
      : [environment?.problem === null ? environment.python : systemPython];
    add({
      name, kind: "test", folder, argv: [...before, "-B", "-c", RUN_UNITTESTS, place === "" ? "." : place, ...modules], source: own[0]!, definition: null,
      command: [...(place === "" ? [] : ["PYTHONPATH=" + place]), ...(manager === undefined ? ["python3"] : [manager, "run", "python"]), "-m", "unittest", ...modules].join(" "),
    });
  }
  for (const [folder, found] of forPytest) {
    skip("pytest", folder, found.slice(0, 3).join(", ") + (found.length > 3 ? " and " + String(found.length - 3) + " more" : "") +
      (found.length === 1 ? " is" : " are") + " written for pytest, and nothing in the project tells how to run " + (found.length === 1 ? "it" : "them"));
  }
  // A linter that the tests run first anyway does not have to run a second time beside them.
  for (const [folder, manifest] of packages) {
    const source = inFolder(folder, "package.json");
    const [test, lint] = [checks.get(idOf("test", folder)), checks.get(idOf("lint", folder))];
    if (test?.source !== source || lint?.source !== source) continue;
    const scripts = new Map(Object.entries(objectAt(manifest, "scripts")).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    const scriptOf = ({ script }: DeclaredCheck): string => script!.slice(0, script!.length - (folder === "." ? 0 : folder.length + 1));
    if (surelyRuns(scriptOf(test), scriptOf(lint), scripts, test.argv[0] === "npm" || test.argv[0] === "bun")) {
      checks.set(lint.id, { ...lint, coveredBy: test.id });
    }
  }
  return { checks: [...checks.values()], notChecked: [...notChecked.values()], definitions, relied, problem };
}

const quoted = (text: string): string => "\"" + (text.length <= 160 ? text : text.slice(0, 159) + "…").replace(/\s+/g, " ") + "\"";

/**
 * What a run has to pass: everything the start declares, and what the change adds. A check whose meaning the change
 * itself altered still runs, and somebody is told to look at it.
 */
export function checksOfARun(start: DeclaredChecks, now: DeclaredChecks): Pick<DeclaredChecks, "checks" | "notChecked"> {
  const checks = new Map(now.checks.filter(({ source }) => source !== OWN_CHECKS_FILE).map((check) => [check.id, check]));
  const notChecked = new Map(now.notChecked.filter(({ id }) => id !== "checks.json").map((part) => [part.id, part]));
  // What the start did not have cannot be compared with it, so it has to pass.
  for (const [id, check] of checks) checks.set(id, { ...check, startArgv: check.script !== null && start.relied.has(check.script) ? check.argv : null });
  const toWeigh = (id: string, folder: string, what: string): void => {
    notChecked.set(id, { id, folder, reason: "the change itself " + what });
  };
  for (const declared of start.checks) {
    // What the start says about who runs it says nothing about the scripts as they are now.
    const { coveredBy: _coveredBy, ...before } = declared;
    const { id, folder, script } = before;
    const after = checks.get(id);
    const why = notChecked.get(id)?.reason;
    const stillRuns = before.source === OWN_CHECKS_FILE || (script !== null && now.relied.has(script));
    if (after !== undefined) checks.set(id, { ...after, startArgv: before.argv });
    // A package that got its script covered from above keeps being checked by its own.
    else if (stillRuns) checks.set(id, before);
    else toWeigh(id, folder, "took \"" + before.command + "\" away" + (why === undefined ? "" : " (" + why + ")") + "; weigh whether the request asks for that");
    if (after === undefined || after.script === script) continue;
    if (stillRuns) checks.set(id + "-before", { ...before, id: id + "-before" });
    else toWeigh(id + "-replaced", folder, "put \"" + after.command + "\" in the place of \"" + before.command + "\"; weigh whether it still checks as much");
  }
  const named = new Set(start.checks.map(({ script }) => script));
  for (const key of start.relied) {
    const { folder, text } = start.definitions.get(key)!;
    const after = now.definitions.get(key)?.text;
    if (after === undefined && !named.has(key)) toWeigh(key, folder, "took \"" + key + "\" away, which a check relies on; weigh whether the request asks for that");
    else if (after !== undefined && after !== text) {
      toWeigh(key + "-rewritten", folder, "rewrote what \"" + key + "\" does, from " + quoted(text) + " to " + quoted(after) + "; weigh whether it still checks as much");
    }
  }
  for (const part of start.notChecked) if (!checks.has(part.id) && !notChecked.has(part.id)) notChecked.set(part.id, part);
  return { checks: [...checks.values()], notChecked: [...notChecked.values()] };
}

/** A single command of a test runner that names no commit yet, so the one to compare with can be put behind it. */
const TAKES_A_COMMIT = /^(?:vitest\s+(?:run|--run)\b.*\s--changed|jest\b.*\s--changedSince)$/;

/**
 * The checks with the whole tests of a package replaced by its "test:changed", compared with `baseCommit`. Only where
 * the start of the run declares that script in the same words, and where the commit can safely be added: otherwise the
 * tests run whole. For rounds that are followed by a run of everything.
 */
export function scopedToChange(
  checks: readonly DeclaredCheck[], start: Pick<DeclaredChecks, "definitions">, now: Pick<DeclaredChecks, "definitions">, baseCommit: string,
): DeclaredCheck[] {
  const scoped = new Set<string>();
  const result = checks.map((check): DeclaredCheck => {
    const { id, name, folder, argv, source, script, startArgv } = check;
    const suffix = folder === "." ? "" : "@" + folder;
    const text = now.definitions.get("test:changed" + suffix)?.text.trim();
    if (name !== "test" || script !== "test" + suffix || lastPart(source) !== "package.json" || text === undefined ||
      text !== start.definitions.get("test:changed" + suffix)?.text.trim() || HIDES_A_FAILURE.test(text) || /&/.test(text) || !TAKES_A_COMMIT.test(text)) return check;
    scoped.add(id);
    const manager = argv[0]!;
    return {
      ...check,
      // npm keeps what stands behind "--" for the script; the others would hand the two strokes on to it.
      argv: [manager, "run", "test:changed", ...(manager === "npm" ? ["--"] : []), baseCommit],
      command: manager + " run test:changed",
      // A failure is still compared with the whole tests of the start: nothing has changed there to pick tests by.
      startArgv: startArgv === null ? (check.mayFailBefore ? null : argv) : startArgv,
    };
  });
  // "pretest" does not run before "test:changed", so the linter runs by itself again.
  return result.map((check) => {
    if (check.coveredBy === undefined || !scoped.has(check.coveredBy)) return check;
    const { coveredBy: _coveredBy, ...alone } = check;
    return alone;
  });
}

/** The same list as the setup shows it. */
export function readinessOf({ isUnderGit, hasCommits, isMainBranchOnServer, checks, notChecked, problem }: InspectProjectChecksHostOutput): ProjectReadiness {
  return {
    isUnderGit, hasCommits, isMainBranchOnServer: isMainBranchOnServer === true,
    checks: checks.map(({ name, kind, folder, command, source }) => ({ name, kind, folder, command, source })),
    notChecked: [...(problem === null ? [] : ["no check can run: " + problem]), ...notChecked.map(({ id, reason }) => id + ": " + reason)],
  };
}

/** What a blocker calls the check. It has to stay short: the text around it is recognised by its length. */
export function labelOfCheck({ command, folder, name }: Pick<ProjectCheck, "command" | "folder" | "name">): string {
  const what = command.length <= 36 ? command : name;
  const where = folder.length <= LONGEST_LABEL_FOLDER ? folder : "…" + folder.slice(1 - LONGEST_LABEL_FOLDER);
  return folder === "." ? what : what + " in " + where;
}
