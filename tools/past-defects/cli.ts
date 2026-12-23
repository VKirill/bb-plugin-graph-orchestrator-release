import { mkdir, mkdtemp, realpath, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { ReviewFinding } from "@/src/contracts/stage-result-schemas";
import { changesOf, git, gitProblems, loadCases, type Change } from "./cases";
import { answerSchema, askModel, commandFor, type Answer } from "./model";
import { prepareReview, removeReview } from "./review-task";
import { LINE_TOLERANCE, scoreChange, type ChangeScore } from "./score";

const USAGE = `node tools/past-defects/run.mjs <what> [options]

  --check             compare cases.json with git; asks no model
  --list              the cases by kind; asks no model
  --cases <ids>       review the changes of these cases (ids or commits, with commas), or: all

  --model <name>      default claude-sonnet-5-6
  --effort <level>    for the default command
  --command <json>    another command, as a JSON array; {model}, {schema} and {schema-file} are filled in
  --jobs <n>          reviews at the same time, default 3
  --timeout <min>     minutes for one review, default 15
  --out <folder>      where the result goes, outside the repository; default a new temporary folder
  --dry-run           write the texts the reviewers would get; asks no model`;

interface Reviewed {
  change: Change;
  answer: Answer;
  score: ChangeScore;
  seconds: number;
}

function positive(value: string, name: string): number {
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name} needs a number above zero`);
  return number;
}

function choose(changes: readonly Change[], wanted: string): Change[] {
  if (wanted === "all") return [...changes];
  const chosen = wanted.split(",").map((name) => {
    const change = changes.find(({ commit, cleanId, defects }) =>
      cleanId === name || defects.some(({ id }) => id === name) || (name.length >= 7 && commit.startsWith(name)));
    if (change === undefined) throw new Error(`no case or commit "${name}"; --list shows them`);
    return change;
  });
  return [...new Set(chosen)];
}

async function outputFolder(root: string, wanted: string | undefined): Promise<string> {
  const folder = wanted === undefined ? await mkdtemp(path.join(tmpdir(), "past-defects-")) : path.resolve(wanted);
  const inside = path.relative(root, folder);
  if (!inside.startsWith("..") && !path.isAbsolute(inside)) throw new Error("--out must lie outside the repository");
  await mkdir(folder, { recursive: true });
  return folder;
}

function table(rows: readonly string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}

function listCases(changes: readonly Change[]): string {
  return table([
    ["KIND", "CASE", "COMMIT"],
    ...changes.flatMap(({ commit, defects }) => defects.map(({ id, kind }) => [kind, id, commit.slice(0, 8)]))
      .sort((left, right) => left[0]!.localeCompare(right[0]!)),
    ...changes.flatMap(({ commit, cleanId }) => (cleanId === null ? [] : [["(clean)", cleanId, commit.slice(0, 8)]])),
  ]);
}

function totalsOf(reviewed: readonly Reviewed[]) {
  const outcomes = reviewed.flatMap(({ score }) => score.defects.map(({ outcome }) => outcome));
  const count = (outcome: string): number => outcomes.filter((candidate) => candidate === outcome).length;
  const clean = reviewed.filter(({ change }) => change.cleanId !== null);
  const costs = reviewed.map(({ answer }) => answer.costUsd);
  return {
    defects: outcomes.length, found: count("found"), missed: count("missed"), noAnswer: count("no answer"),
    cleanChanges: clean.length, cleanWithoutAnswer: clean.filter(({ answer }) => answer.result === null).length,
    falseAlarms: clean.reduce((sum, { score }) => sum + score.others.length, 0),
    otherFindings: reviewed.reduce((sum, { change, score }) => sum + (change.cleanId === null ? score.others.length : 0), 0),
    costUsd: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0), reviewsWithoutCost: costs.filter((cost) => cost === null).length,
  };
}

const lineOf = ({ effect, problem }: ReviewFinding): string => `  [${effect}] ${problem.replace(/\s+/g, " ").slice(0, 200)}`;

function report(reviewed: readonly Reviewed[]): string {
  const totals = totalsOf(reviewed);
  const rows = reviewed.flatMap(({ change, answer, score, seconds }) => {
    const results = change.cleanId === null
      ? score.defects.map(({ id, outcome, noted }) => [id, outcome + (outcome === "missed" && noted.length > 0 ? " (seen, called harmless)" : "")])
      : [[change.cleanId, answer.result === null ? "no answer" : `clean, false alarms: ${String(score.others.length)}`]];
    // One review looks for all defects of a change, so time and price stand once.
    return results.map(([id, outcome], index) => [
      change.commit.slice(0, 8), id!, outcome!, index > 0 ? "" : String(change.cleanId === null ? score.others.length : ""),
      index > 0 ? "" : (seconds / 60).toFixed(1), index > 0 ? "" : answer.costUsd?.toFixed(2) ?? "?",
    ]);
  });
  const toRead = reviewed.flatMap(({ change, answer, score }) => [
    // The rule knows places, not meanings, so whoever reads the table compares the two.
    ...score.defects.flatMap(({ id, findings }) => (findings.length === 0 ? [] : [
      `${change.commit.slice(0, 8)} counted as found, is it "${change.defects.find((defect) => defect.id === id)!.wrong}"?`, ...findings.map(lineOf),
    ])),
    ...(answer.problem === null ? [] : [`${change.commit.slice(0, 8)} no answer: ${answer.problem.replace(/\s+/g, " ")}`]),
    ...(score.others.length === 0 ? [] : [`${change.commit.slice(0, 8)} ${change.cleanId === null ? "other findings" : "false alarms"}:`, ...score.others.map(lineOf)]),
  ]);
  return [
    table([["COMMIT", "CASE", "RESULT", "OTHER", "MIN", "USD"], ...rows]),
    "",
    `Found ${String(totals.found)} of ${String(totals.defects - totals.noAnswer)} defects` +
      (totals.noAnswer > 0 ? `; ${String(totals.noAnswer)} more without an answer` : "") + ".",
    `False alarms: ${String(totals.falseAlarms)} in ${String(totals.cleanChanges - totals.cleanWithoutAnswer)} clean changes.`,
    `Cost: ${totals.costUsd.toFixed(2)} USD` + (totals.reviewsWithoutCost > 0 ? `, unknown for ${String(totals.reviewsWithoutCost)} reviews` : "") + ".",
    ...(toRead.length === 0 ? [] : ["", "For a person to read:", ...toRead]),
  ].join("\n");
}

export async function main(root: string, argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      check: { type: "boolean" }, list: { type: "boolean" }, cases: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
      model: { type: "string", default: "claude-sonnet-5-6" }, effort: { type: "string" }, command: { type: "string" },
      jobs: { type: "string", default: "3" }, timeout: { type: "string", default: "15" }, out: { type: "string" },
    },
  });
  const changes = changesOf(await loadCases(root));
  if (values.list === true) {
    console.log(listCases(changes));
    return 0;
  }
  if (values.check === true) {
    const problems = await gitProblems(root, changes);
    const defects = changes.reduce((sum, change) => sum + change.defects.length, 0);
    console.log(problems.length === 0
      ? `${String(defects)} defects in ${String(changes.filter(({ cleanId }) => cleanId === null).length)} changes and ` +
        `${String(changes.filter(({ cleanId }) => cleanId !== null).length)} clean changes fit git.`
      : problems.join("\n"));
    return problems.length === 0 ? 0 : 1;
  }
  if (values.help === true || values.cases === undefined) {
    console.log(USAGE);
    return values.help === true ? 0 : 1;
  }

  const chosen = choose(changes, values.cases);
  const problems = await gitProblems(root, chosen);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const jobs = Math.floor(positive(values.jobs, "jobs"));
  const timeoutMs = positive(values.timeout, "timeout") * 60_000;
  const out = await outputFolder(root, values.out);
  const schemaFile = path.join(out, "answer-schema.json");
  await writeFile(schemaFile, answerSchema());
  const command = commandFor({ model: values.model, effort: values.effort, command: values.command, schemaFile });
  const about = {
    startedAt: new Date().toISOString(), model: values.model, effort: values.effort ?? null, command: values.command ?? "default",
    instructionsFrom: { commit: (await git(root, ["rev-parse", "HEAD"])).trim(), uncommitted: (await git(root, ["status", "--porcelain", "--", "src"])) !== "" },
    lineTolerance: LINE_TOLERANCE,
  };

  // The real path: the reviewer may only read inside its folder, and on macOS the temporary folder is a link.
  const copies = await realpath(await mkdtemp(path.join(tmpdir(), "review-")));
  const interruption = new AbortController();
  const interrupt = (): void => interruption.abort();
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  const reviewed: Reviewed[] = [];
  const failures: string[] = [];
  const save = (): Promise<void> => writeFile(path.join(out, "result.json"), JSON.stringify({
    ...about, totals: totalsOf(reviewed), reviews: reviewed.map(({ change, answer, score, seconds }) => ({
      commit: change.commit, cleanId: change.cleanId, seconds: Math.round(seconds), costUsd: answer.costUsd, models: answer.models,
      problem: answer.problem, summary: answer.result?.summary ?? null, ...score,
    })),
  }, null, 2) + "\n");

  const reviewOne = async (change: Change): Promise<void> => {
    const short = change.commit.slice(0, 8);
    const folder = path.join(copies, short);
    try {
      const task = await prepareReview(root, change.commit, folder);
      await writeFile(path.join(out, short + ".task.txt"), task);
      if (values["dry-run"] === true) {
        console.log(`${short}  ${String(task.length)} characters`);
        return;
      }
      const startedAt = Date.now();
      const { output, ...answer } = await askModel({ command, task, folder, timeoutMs, signal: interruption.signal });
      await writeFile(path.join(out, short + ".answer.txt"), output);
      reviewed.push({ change, answer, score: scoreChange(change.defects, answer.result), seconds: (Date.now() - startedAt) / 1000 });
      // After every review: an interrupted trial keeps what was paid for.
      await save();
      console.error(`${short} done (${String(reviewed.length)} of ${String(chosen.length)})`);
    } catch (error) {
      // The other reviews go on; this one was not paid for.
      failures.push(`${short} was not reviewed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await removeReview(root, folder).catch((error: unknown) => console.error(`${folder} is left over: ${String(error)}`));
    }
  };
  const queue = [...chosen];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined && !interruption.signal.aborted; next = queue.shift()) await reviewOne(next);
  };
  await Promise.all(Array.from({ length: Math.min(jobs, chosen.length) }, worker));
  // Only when it is empty: a copy that could not be removed is named above and stays registered in git.
  await rmdir(copies).catch(() => undefined);
  if (reviewed.length > 0) {
    reviewed.sort((left, right) => chosen.indexOf(left.change) - chosen.indexOf(right.change));
    await save();
    console.log("\n" + report(reviewed) + "\n");
  }
  for (const failure of failures) console.error(failure);
  console.log("Written to " + out);
  return interruption.signal.aborted ? 130 : failures.length > 0 ? 1 : 0;
}
