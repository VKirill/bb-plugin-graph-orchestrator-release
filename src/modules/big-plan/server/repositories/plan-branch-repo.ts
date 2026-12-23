/** The branch a big plan is built on. It lies beside the main one, so nothing of the owner changes until the end. */
import { chooseBaseBranch } from "@/src/modules/execution-pool";
import type { InspectRunSourceHostInput, InspectRunSourceHostOutput } from "@/src/contracts/run-workspace-schemas";

export interface PlanBranchHost {
  inspectRunSource(input: InspectRunSourceHostInput, call: { hostId: string; timeoutMs: number }): Promise<InspectRunSourceHostOutput>;
  runCommand(command: { workspaceRoot: string; argv: string[]; timeoutMs: number }, call: { hostId: string; timeoutMs: number }):
    Promise<{ exitCode: number | null; stdoutSnippet: string; stderrSnippet: string }>;
}

const NOTES_OF_AGENTS = /^(?:\.orchestrator|\.ai-factory|\.graph-orchestrator|\.agents|\.claude)\//;
const INSPECT_MS = 60_000;
const GIT_MS = 30_000;

/** What the settings of the project say about its main branch. */
export interface NamedBranches { ofProject: string | null; common: string }

export async function openPlanBranch(
  host: PlanBranchHost, place: { workspaceRoot: string; hostId: string }, branch: string, leavesUncommitted: boolean, named: NamedBranches,
): Promise<{ problem: string } | { baseBranch: string; startCommit: string }> {
  const { workspaceRoot, hostId } = place;
  const asked = [...new Set([branch, named.common, ...(named.ofProject === null ? [] : [named.ofProject])])];
  const source = await host.inspectRunSource({ sourcePath: workspaceRoot, branches: asked }, { hostId, timeoutMs: INSPECT_MS });
  if (source.kind === "missing") return { problem: "The folder " + workspaceRoot + " does not exist on this machine." };
  if (source.kind !== "repository") {
    return {
      problem: workspaceRoot + (source.kind === "no-commits" ? " has no commit yet" : " is no git repository yet") +
        ", and every part builds on what the earlier ones have committed. " +
        "Prepare it yourself: git init -b main when needed, a .gitignore that keeps keys out, a first commit. Then call again. Nothing was started.",
    };
  }
  const exists = (name: string): boolean => source.existingBranches.includes(name);
  const git = (...args: string[]) => host.runCommand({ workspaceRoot, argv: ["git", ...args], timeoutMs: GIT_MS }, { hostId, timeoutMs: GIT_MS + 5_000 });
  const base = chooseBaseBranch({ ...named, defaultBranch: source.defaultBranch, startBranch: null, exists });
  if ("problem" in base) return base;
  let baseBranch = base.branch;
  if (!base.isNamed && source.defaultBranch === null && (!exists(baseBranch) || !source.isDefaultBranchCertain)) {
    // The branch that is open, and one that only has the usual name, may hold unfinished work of the owner. At the end the
    // whole plan would carry it into the main one.
    const branches = await git("for-each-ref", "--count=2", "--format=%(refname)", "refs/heads/");
    if (!source.isDefaultBranchCertain || source.branch === null || branches.exitCode !== 0 || branches.stdoutSnippet.trim().split("\n").length !== 1) {
      return { problem: "Nobody could say which branch is the main one of this project" + (source.isDefaultBranchCertain ? "" : ": its server did not answer") +
        ". Nothing was started. Name it as the main branch in the settings of the project, or call again when the server can be reached." };
    }
    baseBranch = source.branch;
  }
  if (baseBranch === branch) {
    return { problem: "The main branch of this project is called " + branch + " itself, and the parts would be merged straight into it. Nothing was started. Call again with another planId." };
  }
  const own = source.changedFiles.filter((file) => !NOTES_OF_AGENTS.test(file));
  // The machine names only the first ones, and there may be more behind them.
  const isCut = source.changedFileCount > source.changedFiles.length;
  if (!leavesUncommitted && (own.length > 0 || isCut)) {
    return {
      problem: "The folder has files that no commit holds, and the plan would not see them: " + (own.length > 0 ? own : source.changedFiles).slice(0, 10).join(", ") +
        (own.length > 10 || isCut ? " and more" : "") +
        ". Nothing was started. Commit what the plan builds on; when they are other work, call again with uncommittedChanges \"leave\" and tell the owner.",
    };
  }
  const starts = ["refs/heads/" + baseBranch, "refs/remotes/origin/" + baseBranch];
  let refusal = "";
  for (const from of starts) {
    // Left by a start that broke off, it holds nothing of its own yet, and the main branch may have moved on since. Anything
    // else is somebody's work.
    if (exists(branch) && (await git("merge-base", "--is-ancestor", "refs/heads/" + branch, from)).exitCode !== 0) continue;
    const made = await git("branch", "--no-track", ...(exists(branch) ? ["--force"] : []), branch, from);
    if (made.exitCode === 0) {
      const tip = await git("rev-parse", "--verify", "refs/heads/" + branch + "^{commit}");
      if (tip.exitCode === 0) return { baseBranch, startCommit: tip.stdoutSnippet.trim() };
      return { problem: "git made the branch " + branch + " and could not read it: " + tip.stderrSnippet.trim() + ". Nothing was started; call again." };
    }
    refusal = made.stderrSnippet.trim().split("\n")[0] ?? "";
  }
  return {
    problem: exists(branch) && refusal === "" ? "The branch " + branch + " exists already and holds other work. Nothing was started. Call again with another planId."
      : "git could not make the branch " + branch + ": " + (refusal || "it did not finish") + ". Nothing was started.",
  };
}
