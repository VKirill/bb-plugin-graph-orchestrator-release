import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { FINDING_EFFECTS } from "@/src/contracts/stage-result-schemas";

export const DEFECT_KINDS = [
  "lost work", "wrong folder or machine", "stuck run", "cut-off text", "git state", "no answer", "race", "platform", "leak", "wrong result",
] as const;

/** A larger change says more about the patience of a model than about its instructions. */
export const MAX_CHANGED_LINES = 1500;

const idSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);
const sentenceSchema = z.string().min(20).max(400);

const placeSchema = z.strictObject({
  file: z.string().regex(/^[^/\\][^\\]*$/),
  /** First and last line in the version the commit made. */
  lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).refine(([from, to]) => from <= to, "the first line comes first"),
});
export type Place = z.infer<typeof placeSchema>;

const defectSchema = z.strictObject({
  id: idSchema,
  kind: z.enum(DEFECT_KINDS),
  /** The change that brought the defect in. */
  commit: commitSchema,
  fix: commitSchema,
  /** Every place where a reviewer would rightly point at it: the cause, and the line where it shows. */
  places: z.array(placeSchema).min(1).max(6),
  wrong: sentenceSchema,
  hurts: sentenceSchema,
  effect: z.enum(FINDING_EFFECTS).exclude(["rare_case", "outside_change"]),
});
export type Defect = z.infer<typeof defectSchema>;

const cleanSchema = z.strictObject({ id: idSchema, commit: commitSchema, about: z.string().min(10).max(200) });

function overlap(one: Place, other: Place): boolean {
  return one.file === other.file && one.lines[0] <= other.lines[1] && other.lines[0] <= one.lines[1];
}

export const casesSchema = z.strictObject({
  defects: z.array(defectSchema).min(1),
  clean: z.array(cleanSchema).min(1),
}).superRefine(({ defects, clean }, context) => {
  const problem = (message: string): void => context.addIssue({ code: "custom", message });
  const ids = [...defects, ...clean].map(({ id }) => id);
  for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index))) problem(`the id ${id} is used twice`);
  const cleanCommits = clean.map(({ commit }) => commit);
  if (new Set(cleanCommits).size !== cleanCommits.length) problem("a clean change is listed twice");
  defects.forEach((defect, index) => {
    if (cleanCommits.includes(defect.commit)) problem(`${defect.id}: its change is also listed as clean`);
    for (const other of defects.slice(index + 1)) {
      // The score goes by lines alone, so two defects in the same lines could not be told apart.
      if (other.commit === defect.commit && defect.places.some((place) => other.places.some((theirs) => overlap(place, theirs)))) {
        problem(`${defect.id} and ${other.id} share lines of the same change`);
      }
    }
  });
});
export type Cases = z.infer<typeof casesSchema>;

/** One commit to review. Several defects can sit in it; they are looked for in one review, as in real life. */
export interface Change {
  commit: string;
  /** Null for a clean change. */
  cleanId: string | null;
  defects: Defect[];
}

export async function loadCases(root: string): Promise<Cases> {
  const parsed = casesSchema.safeParse(JSON.parse(await readFile(path.join(root, "tools/past-defects/cases.json"), "utf8")));
  if (!parsed.success) throw new Error("cases.json is not valid:\n" + z.prettifyError(parsed.error));
  return parsed.data;
}

export function changesOf({ defects, clean }: Cases): Change[] {
  const commits = [...new Set(defects.map(({ commit }) => commit))];
  return [
    ...commits.map((commit) => ({ commit, cleanId: null, defects: defects.filter((defect) => defect.commit === commit) })),
    ...clean.map(({ id, commit }) => ({ commit, cleanId: id, defects: [] })),
  ];
}

const execute = promisify(execFile);

export async function git(folder: string, args: readonly string[]): Promise<string> {
  // The hooks of this repository start indexers, and no pager or language setting may change the output.
  const { stdout } = await execute("git", ["-c", "core.hooksPath=/dev/null", "--no-pager", ...args], {
    cwd: folder, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

const succeeds = (folder: string, args: readonly string[]): Promise<boolean> => git(folder, args).then(() => true, () => false);

async function problemsOfChange(root: string, { commit, cleanId, defects }: Change): Promise<string[]> {
  const name = cleanId ?? defects.map(({ id }) => id).join(", ");
  const say = (text: string): string => `${name}: ${text}`;
  const short = commit.slice(0, 8);
  if (!await succeeds(root, ["cat-file", "-e", commit + "^{commit}"])) return [say(`the commit ${short} is not in this clone`)];
  const parents = (await git(root, ["rev-list", "--parents", "-n", "1", commit])).trim().split(" ").slice(1);
  if (parents.length !== 1) return [say(`the commit ${short} has ${String(parents.length)} parents, a change needs exactly one`)];

  const problems: string[] = [];
  const changed = (await git(root, ["diff", "--numstat", "--no-renames", parents[0]!, commit])).trim().split("\n").map((line) => line.split("\t"));
  const lines = changed.reduce((sum, [added, deleted]) => sum + (Number(added) || 0) + (Number(deleted) || 0), 0);
  if (lines > MAX_CHANGED_LINES) problems.push(say(`the change has ${String(lines)} lines, the limit is ${String(MAX_CHANGED_LINES)}`));
  const files = new Set(changed.map(([, , file]) => file!));

  for (const { id, fix, places } of defects) {
    let ownLines = 0;
    for (const { file, lines: [from, to] } of places) {
      if (!files.has(file)) {
        problems.push(`${id}: ${file} is not in the change ${short}`);
        continue;
      }
      const blame = await git(root, ["blame", "-s", "-l", "-L", `${String(from)},${String(to)}`, commit, "--", file]).catch(() => null);
      if (blame === null) problems.push(`${id}: ${file} has no lines ${String(from)}-${String(to)} at ${short}`);
      else ownLines += blame.split("\n").filter((line) => line.startsWith(commit)).length;
    }
    if (ownLines === 0) problems.push(`${id}: ${short} wrote none of the named lines, so it did not bring the defect in`);
    if (!await succeeds(root, ["merge-base", "--is-ancestor", commit, fix])) {
      problems.push(`${id}: the fix ${fix.slice(0, 8)} is not in this clone or does not follow ${short}`);
    } else {
      const repaired = (await git(root, ["diff", "--name-only", "--no-renames", fix + "^", fix])).split("\n");
      if (!places.some(({ file }) => repaired.includes(file))) problems.push(`${id}: the fix ${fix.slice(0, 8)} touches none of the named files`);
    }
  }
  return problems;
}

/** What cases.json claims and git does not confirm. Needs no model. */
export async function gitProblems(root: string, changes: readonly Change[]): Promise<string[]> {
  return (await Promise.all(changes.map((change) => problemsOfChange(root, change)))).flat();
}
