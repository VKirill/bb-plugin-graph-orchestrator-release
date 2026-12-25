/** The plan of a v2 run: one to three coarse parts, built one after another in the single working copy of the run. */
import { MOST_SLICES, v2SlicePlanSchema, type V2Slice } from "@/src/contracts/v2-schemas";
import { RUN_FILES_DIR } from "@/src/contracts/run-workspace-schemas";
import { repoPathKey } from "@/src/shared/risk-zones";
import { isPathPattern, leavesProject } from "../owned-paths";
import { v2Trace, type V2Trace } from "./v2-trace";

export type V2SliceValidation =
  /** `slices` stand in the order in which they are built. */
  | { ok: true; slices: V2Slice[]; traces: V2Trace[] }
  | { ok: false; problems: string[]; traces: V2Trace[] };

/** Folders no coder may own: git's own and the one for the files of the orchestrator. */
const CLOSED_FOLDERS: ReadonlySet<string> = new Set([".git", RUN_FILES_DIR]);

function pathProblem(path: string): string | null {
  if (leavesProject(path)) return "leaves the project: write it relative to the project folder, without \"..\"";
  if (isPathPattern(path)) return "is a pattern: name files and folders";
  const key = repoPathKey(path);
  if (key === "" || key === ".") return "is empty or names the whole project: name files and folders";
  if (CLOSED_FOLDERS.has(key.split("/")[0]!)) return "belongs to git or to the orchestrator";
  return null;
}

/** Each part after those it depends on; of the parts that are ready the one the planner named first. Null with a cycle. */
function inBuildOrder(slices: readonly V2Slice[]): V2Slice[] | null {
  const done = new Set<string>();
  const ordered: V2Slice[] = [];
  while (ordered.length < slices.length) {
    const next = slices.find((slice) => !done.has(slice.id) && slice.dependsOn.every((id) => done.has(id)));
    if (next === undefined) return null;
    done.add(next.id);
    ordered.push(next);
  }
  return ordered;
}

export function validateV2Slices(input: unknown): V2SliceValidation {
  const refuse = (problems: string[]): V2SliceValidation => ({
    ok: false, problems, traces: [v2Trace("warn", "sliceRejected", { problems })],
  });
  const parsed = v2SlicePlanSchema.safeParse({ slices: input });
  if (!parsed.success) {
    return refuse(parsed.error.issues.slice(0, 20).map((issue) =>
      (issue.path.join(".") || "slices") + ": " + issue.message +
        (issue.code === "too_big" && issue.path.length === 1 ? ` (at most ${String(MOST_SLICES)} parts: join the small ones)` : "")));
  }
  const { slices } = parsed.data;
  const ids = slices.map(({ id }) => id);
  const problems: string[] = [];
  for (const [index, slice] of slices.entries()) {
    if (ids.indexOf(slice.id) !== index) problems.push(`slices.${String(index)}.id: ${slice.id} is used twice`);
    for (const dependency of slice.dependsOn) {
      if (dependency === slice.id || !ids.includes(dependency)) {
        problems.push(`slices.${String(index)}.dependsOn: ${dependency} is not another part of this plan`);
      }
    }
    for (const path of slice.ownsPaths) {
      const problem = pathProblem(path);
      if (problem !== null) problems.push(`slices.${String(index)}.ownsPaths: "${path}" ${problem}`);
    }
  }
  if (problems.length > 0) return refuse(problems);
  const ordered = inBuildOrder(slices);
  if (ordered === null) return refuse(["slices: the dependsOn entries form a circle"]);
  return { ok: true, slices: ordered, traces: [v2Trace("debug", "slicesAccepted", { order: ordered.map(({ id }) => id) })] };
}
