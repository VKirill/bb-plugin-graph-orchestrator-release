/** Reads the imports of a project out of git and compares them with its architecture. On the project's machine. */
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import {
  ARCHITECTURE_RULES_FILE, type ArchitectureRules, architectureRulesSchema, checkArchitectureHostInputSchema,
  type CheckArchitectureHostInput, type CheckArchitectureHostOutput,
} from "@/src/contracts/architecture-schemas";
import { CHECKED_ENDINGS, type CodeState, findBreaches, IMPORT_LINE, type ImportLine, newBreaches } from "../../models/architecture-check";
import { errorText, git, type GitCallOptions, gitCommitOrNull, runGit, splitNul } from "./git-commands";

const LISTED_BREACHES = 40;
const LOOK_MS = 60_000;
const MANIFESTS = /(?:^|\/)(?:package|tsconfig(?:\.[\w-]+)?|jsconfig)\.json$/;
const MOST_MANIFESTS = 200;
const LEVELS_OF_SETTINGS = 4;
/** What Nuxt, Vue and Next projects mean by these signs when no settings file says it. */
const USUAL_ALIASES = ["@/", "~/"] as const;

const manifestSchema = z.object({
  name: z.string().optional().catch(undefined),
  extends: z.union([z.string().transform((one) => [one]), z.array(z.string())]).optional().catch(undefined),
  compilerOptions: z.object({
    baseUrl: z.string().optional().catch(undefined),
    paths: z.record(z.string(), z.array(z.string())).optional().catch(undefined),
  }).optional().catch(undefined),
});

type Manifest = z.infer<typeof manifestSchema>;

/** These files may hold comments and trailing commas, which YAML readers take as well once the comments are gone. */
function readManifest(text: string): Manifest | null {
  try {
    return manifestSchema.parse(JSON.parse(text));
  } catch {
    try {
      return manifestSchema.parse(parse(text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (found) => (found.startsWith('"') ? found : ""))));
    } catch {
      return null;
    }
  }
}

const inFolder = (folder: string, name: string): string => path.posix.normalize(folder === "" ? name : folder + "/" + name).replace(/^\.\/|\/$/g, "").replace(/^\.$/, "");

/** The project may be a folder of its repository. Everything is named relative to the project. */
async function stateOf(workspacePath: string, tree: string, prefix: string, call: GitCallOptions): Promise<CodeState> {
  const listed = splitNul(await git(workspacePath, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", tree, ...(prefix === "" ? [] : ["--", prefix])], call));
  const files = new Set(listed.map((file) => file.slice(prefix.length)));
  // Whole patterns are matched from the top of the repository, whatever folder the command runs in.
  const found = await runGit(workspacePath, [
    "grep", "--no-color", "--full-name", "-I", "-n", "-z", "-E", "-e", IMPORT_LINE, tree, "--", ...CHECKED_ENDINGS.map((ending) => ":(top,glob)" + prefix + "**/*" + ending),
  ], call);
  // 1 stands for "nothing found".
  if (found.code !== 0 && found.code !== 1) throw new Error("git grep: " + found.stderr.trim().slice(0, 300));
  const imports: ImportLine[] = [];
  for (const entry of found.stdout.split("\n")) {
    const [place, line, ...text] = entry.split("\0");
    if (line === undefined) continue;
    imports.push({ file: place!.slice(tree.length + 1 + prefix.length), line: Number(line), text: text.join("\0") });
  }
  // One order for both states, or the same import could lead to two places.
  const names = [...files].filter((file) => MANIFESTS.test(file) && !file.includes("node_modules/")).sort().slice(0, MOST_MANIFESTS);
  const manifests = new Map<string, Manifest>();
  const readAll = async (wanted: readonly string[]): Promise<void> => {
    const read = await Promise.all(wanted.map(async (file) => {
      const { code, stdout } = await runGit(workspacePath, ["cat-file", "blob", tree + ":" + prefix + file], call);
      return [file, code === 0 ? readManifest(stdout) : null] as const;
    }));
    for (const [file, manifest] of read) if (manifest !== null) manifests.set(file, manifest);
  };
  await readAll(names);
  const packages = [...manifests].filter(([file]) => file.endsWith("package.json")).map(([file, { name }]) => ({ folder: folderOf(file), name }));
  const ownPackages = new Map(packages.flatMap(({ folder, name }) => (name === undefined || folder === "" ? [] : [[name, folder] as const])));
  const settings = names.filter((file) => manifests.has(file) && !file.endsWith("package.json"));
  // A shared settings file may have any name.
  for (let level = 0; level < LEVELS_OF_SETTINGS; level += 1) {
    const missing = [...new Set([...manifests].flatMap(([file, manifest]) => extendedBy(file, manifest, ownPackages).flatMap((places) => places.find((place) => files.has(place)) ?? [])))]
      .filter((file) => !manifests.has(file));
    if (missing.length === 0) break;
    await readAll(missing);
  }
  const aliases: CodeState["aliases"][number][] = settings.flatMap((file) => {
    const { base, paths } = pathsOf(file, manifests, ownPackages);
    return Object.entries(paths).map(([name, targets]) => ({
      scope: folderOf(file), prefix: name.replace(/\*$/, ""), folders: targets.map((target) => inFolder(base, target.replace(/\*$/, ""))),
    }));
  });
  for (const folder of new Set(["", ...packages.map((entry) => entry.folder)])) {
    for (const sign of USUAL_ALIASES) aliases.push({ scope: folder, prefix: sign, folders: ["src", "app", ""].map((name) => inFolder(folder, name)), isGuess: true });
  }
  return { files, imports, aliases, ownPackages };
}

const folderOf = (file: string): string => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");

/** Where the files may lie that a settings file extends, one list for each. */
function extendedBy(file: string, manifest: Manifest | undefined, ownPackages: ReadonlyMap<string, string>): string[][] {
  return (manifest?.extends ?? []).flatMap((name) => {
    const own = [...ownPackages].find(([known]) => name.startsWith(known + "/"));
    const wanted = name.startsWith(".") ? inFolder(folderOf(file), name) : own === undefined ? null : inFolder(own[1], name.slice(own[0].length + 1));
    return wanted === null ? [] : [[wanted, wanted + ".json", wanted + "/tsconfig.json"]];
  });
}

/** The names a settings file gives to folders, its own or those of the file it extends. */
export function pathsOf(file: string, manifests: ReadonlyMap<string, Manifest>, ownPackages: ReadonlyMap<string, string>, depth = 0): { base: string; paths: Record<string, string[]> } {
  const manifest = manifests.get(file);
  const { baseUrl, paths } = manifest?.compilerOptions ?? {};
  if (paths !== undefined || depth > LEVELS_OF_SETTINGS) return { base: inFolder(folderOf(file), baseUrl ?? "."), paths: paths ?? {} };
  // The last one named wins.
  for (const places of extendedBy(file, manifest, ownPackages).reverse()) {
    const found = places.find((place) => manifests.has(place));
    const inherited = found === undefined ? null : pathsOf(found, manifests, ownPackages, depth + 1);
    if (inherited !== null && Object.keys(inherited.paths).length > 0) return baseUrl === undefined ? inherited : { ...inherited, base: inFolder(folderOf(file), baseUrl) };
  }
  return { base: "", paths: {} };
}

type RulesOfProject = { state: "none" } | { state: "unreadable"; problem: string } | { state: "found"; rules: ArchitectureRules };

/** The rules of the project, or those at the top of its repository, whose patterns begin there. */
async function rulesThatHold(workspacePath: string, sourcePath: string | null, commit: string, prefix: string, call: GitCallOptions): Promise<RulesOfProject & { scope: string }> {
  const own = await rulesOf(workspacePath, sourcePath, commit, prefix, call);
  if (own.state !== "none" || prefix === "") return { ...own, scope: prefix };
  const top = path.resolve(await realpath(sourcePath ?? workspacePath), ...prefix.split("/").filter((part) => part !== "").map(() => ".."));
  return { ...await rulesOf(workspacePath, top, commit, "", call), scope: "" };
}

/** The commit a run started from says which rules hold, so a run cannot loosen them for itself. */
async function rulesOf(workspacePath: string, sourcePath: string | null, commit: string, prefix: string, call: GitCallOptions): Promise<RulesOfProject> {
  const committed = await runGit(workspacePath, ["cat-file", "blob", commit + ":" + prefix + ARCHITECTURE_RULES_FILE], call);
  let text = committed.stdout;
  if (committed.code !== 0) {
    try {
      text = await readFile(path.join(sourcePath ?? workspacePath, ARCHITECTURE_RULES_FILE), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { state: "none" };
      return { state: "unreadable", problem: ARCHITECTURE_RULES_FILE + ": " + errorText(error) };
    }
  }
  try {
    const parsed = architectureRulesSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: "found", rules: parsed.data }
      : { state: "unreadable", problem: ARCHITECTURE_RULES_FILE + ": " + parsed.error.issues.slice(0, 3).map(({ path: place, message }) => place.join(".") + " " + message).join("; ") };
  } catch (error) {
    return { state: "unreadable", problem: ARCHITECTURE_RULES_FILE + " is no valid JSON: " + errorText(error) };
  }
}

export async function checkArchitectureOnHost(input: CheckArchitectureHostInput, options: { signal?: AbortSignal } = {}): Promise<CheckArchitectureHostOutput> {
  const { workspacePath, sourcePath, baseCommit, tree, rules: given } = checkArchitectureHostInputSchema.parse(input);
  const call: GitCallOptions = { signal: options.signal, timeoutMs: LOOK_MS };
  const nothing = { count: 0, countBefore: null, added: [], addedCount: 0, emptyAreas: [], uncoveredFiles: 0 };
  const now = tree ?? await gitCommitOrNull(await realpath(workspacePath), "HEAD", call);
  // An empty folder is set up before its first commit. There is no code yet that could break a rule.
  if (now === null) return { state: "none", problem: "the project has no commit yet, so there is no code to compare with the rules", ...nothing };
  const prefix = (await git(workspacePath, ["rev-parse", "--show-prefix"], call)).replace(/\r?\n$/, "");
  const own = given === null ? await rulesThatHold(workspacePath, sourcePath, baseCommit ?? now, prefix, call) : { state: "found" as const, rules: given, scope: prefix };
  const { scope } = own;
  if (own.state === "none") return { state: "none", problem: null, ...nothing };
  if (own.state === "unreadable") return { state: "unreadable", problem: own.problem, ...nothing };

  const after = findBreaches(own.rules, await stateOf(workspacePath, now, scope, call));
  /** Agents work in the folder of the project, so its files are named from there also when the rules begin above it. */
  const fromProject = (file: string): string => path.posix.relative("/" + prefix, "/" + scope + file);
  const listed = (breaches: typeof after.breaches) => ({
    added: breaches.slice(0, LISTED_BREACHES).map(({ file, line, imports, isFile, rule }) =>
      ({ file: fromProject(file), line, imports: isFile ? fromProject(imports) : imports, rule })),
    addedCount: breaches.length,
  });
  const facts = { state: "checked", problem: null, count: after.breaches.length, emptyAreas: after.emptyAreas, uncoveredFiles: after.uncoveredFiles } as const;
  if (baseCommit === null) return { ...facts, countBefore: null, ...listed(after.breaches) };
  const before = findBreaches(own.rules, await stateOf(workspacePath, baseCommit, scope, call));
  const moves = splitNul(await git(workspacePath, ["diff", "--name-status", "--find-renames", "--diff-filter=R", "-z", baseCommit, now], call));
  const renamed = new Map<string, string>();
  for (let index = 0; index + 2 < moves.length; index += 3) renamed.set(moves[index + 2]!.slice(scope.length), moves[index + 1]!.slice(scope.length));
  return { ...facts, countBefore: before.breaches.length, ...listed(newBreaches(before.breaches, after.breaches, renamed)) };
}
