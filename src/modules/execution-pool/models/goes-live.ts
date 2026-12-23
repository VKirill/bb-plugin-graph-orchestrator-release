/** Whether a push to a branch puts the project online by itself, as its own workflow files say. Pure: the texts were read before. */
import { parse } from "yaml";

export const WORKFLOW_FOLDER = ".github/workflows";
export const isWorkflowFile = (name: string): boolean => /\.ya?ml$/i.test(name);

const DEPLOYS = /deploy|деплой|выклад/i;

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** GitHub's patterns: `*` stays within one part of a name, `**` does not. */
function matches(branch: string, pattern: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*|\*|\?/g, (sign) => (sign === "**" ? ".*" : sign === "*" ? "[^/]*" : "[^/]"));
  return new RegExp("^" + source + "$").test(branch);
}

function runsOnPush(on: unknown, branch: string): boolean {
  if (typeof on === "string" || Array.isArray(on)) return listOf(on).includes("push");
  const events = fieldsOf(on);
  if (!("push" in events)) return false;
  const push = fieldsOf(events["push"]);
  const named = (key: string): string[] => listOf(push[key]).map(String);
  if ("branches" in push) {
    // The last pattern that fits decides, and one with "!" takes the branch out again.
    return named("branches").reduce((isIn, pattern) =>
      (pattern.startsWith("!") ? isIn && !matches(branch, pattern.slice(1)) : isIn || matches(branch, pattern)), false);
  }
  if ("branches-ignore" in push) return !named("branches-ignore").some((pattern) => matches(branch, pattern));
  // Only tags are named: a push to a branch does not start it.
  return !("tags" in push || "tags-ignore" in push);
}

/** What a workflow is called, and its jobs and steps. Their commands are not read: a comment there may speak of anything. */
function namesIn(file: string, workflow: Fields): string[] {
  const jobs = Object.entries(fieldsOf(workflow["jobs"]));
  return [file, String(workflow["name"] ?? ""), ...jobs.flatMap(([id, job]) => {
    const { name, uses, steps } = fieldsOf(job);
    return [id, String(name ?? ""), String(uses ?? ""), ...listOf(steps).map(fieldsOf).flatMap((step) => [String(step["name"] ?? ""), String(step["uses"] ?? "")])];
  })];
}

export function goesLiveOnPush(file: string, text: string, branch: string): boolean {
  let workflow: Fields;
  try {
    workflow = fieldsOf(parse(text));
  } catch {
    return false;
  }
  return runsOnPush(workflow["on"], branch) && namesIn(file, workflow).some((name) => DEPLOYS.test(name));
}
