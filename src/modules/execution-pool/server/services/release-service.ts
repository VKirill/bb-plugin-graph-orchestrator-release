/** Releases finished work that waits as a pull request. What may be released is decided in models/release.ts. */
import type { RunPullRequest, RunWorkspaceInput } from "@/src/contracts/run-workspace-schemas";
import {
  mergeMethodOf, PULL_REQUEST_FIELDS, type PullRequestChecks, pullRequestChecksSchema, type PullRequestState,
  pullRequestStateSchema, type ReleaseRefusal, REPOSITORY_FIELDS, repositoryOfPullRequest, repositoryRulesSchema, verdictOnRelease,
} from "@/src/modules/execution-pool";
import type { ExecutionHostCaller } from "../repositories/execution-host-client-repo";
import type { GitDeliveryService } from "./git-delivery-service";

export type ReleaseOutcome =
  /** `behind`: why the project's folder on this machine could not follow. The work is released all the same. */
  | { ok: true; behind: string | null }
  | { ok: false; reasonCode: ReleaseRefusal | "release_queued" | "release_failed" | "release_unavailable"; details: string };

export interface ReleaseServiceDeps {
  hostCaller: Pick<ExecutionHostCaller, "runZeroLeakWorker">;
  git: Pick<GitDeliveryService, "settleRelease">;
  waitFn?: (ms: number) => Promise<void>;
}

/** What a release reads of a finished run. */
export interface ReleasedRun {
  runWorkspace?: RunWorkspaceInput | null | undefined;
  workspaceRoot: string | null;
  hostId: string | null;
}

export interface ReleaseService {
  release(run: ReleasedRun, pullRequest: RunPullRequest): Promise<ReleaseOutcome>;
}

const ASK_AGAIN_MS = 2000;
const MOST_LOOKS = 6;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createReleaseService({ hostCaller, git, waitFn }: ReleaseServiceDeps): ReleaseService {
  const wait = waitFn ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));

  async function releaseFrom(root: string, hostId: string, run: ReleasedRun, pullRequest: RunPullRequest): Promise<ReleaseOutcome> {
    const { url, commit } = pullRequest;
    const gh = async (args: readonly string[]) => {
      const answer = await hostCaller.runZeroLeakWorker({ workspaceRoot: root, argv: ["gh", ...args], timeoutMs: 60_000 }, { hostId, timeoutMs: 65_000 });
      return { isDone: !answer.timedOut && answer.exitCode === 0, stdout: answer.stdoutSnippet.trim(), stderr: answer.stderrSnippet.trim() };
    };
    const ask = async (args: readonly string[]): Promise<unknown> => {
      const { isDone, stdout, stderr } = await gh(args);
      if (!isDone) throw new Error("gh " + args.slice(0, 2).join(" ") + " did not answer: " + (stderr || stdout).slice(0, 300));
      return JSON.parse(stdout) as unknown;
    };
    const look = async (): Promise<PullRequestState> => pullRequestStateSchema.parse(await ask(["pr", "view", url, "--json", PULL_REQUEST_FIELDS]));
    const readChecks = async (): Promise<PullRequestChecks> => {
      // Only what is no success, so that a long list is not cut off on its way.
      const { stdout, stderr } = await gh(["pr", "checks", url, "--json", "name,bucket", "--jq", "[.[] | select(.bucket != \"pass\" and .bucket != \"skipping\")]"]);
      if (stdout !== "") return pullRequestChecksSchema.parse(JSON.parse(stdout));
      if (/no checks reported/i.test(stderr)) return [];
      throw new Error("the checks on GitHub could not be read: " + stderr.slice(0, 300));
    };

    const repository = repositoryRulesSchema.parse(await ask(["repo", "view", repositoryOfPullRequest(url), "--json", REPOSITORY_FIELDS]));
    // Where nobody could name the main branch at the delivery, the pull request was opened for the one GitHub calls so.
    const wanted = { commit, mainBranch: pullRequest.baseBranch ?? repository.defaultBranchRef.name };
    let seen = await look();
    for (let looks = 1; ; looks += 1) {
      let verdict = verdictOnRelease(wanted, seen, null);
      if (verdict.kind === "read_checks") verdict = verdictOnRelease(wanted, seen, await readChecks());
      if (verdict.kind === "released") break;
      if (verdict.kind === "refused") return { ok: false, reasonCode: verdict.reasonCode, details: verdict.details };
      if (verdict.kind === "merge") {
        // GitHub itself refuses when anything was added since the look.
        const merged = await gh(["pr", "merge", url, mergeMethodOf(repository), "--match-head-commit", commit]);
        // Whether it is in is said by the pull request alone: a call that was cut off may have gone through, and a queue takes its time.
        seen = await look();
        if (seen.state !== "MERGED" && merged.isDone) {
          await wait(ASK_AGAIN_MS);
          seen = await look();
        }
        // Where it went is asked once more: only what was added can be ruled out in the call itself.
        if (seen.state === "MERGED") continue;
        return merged.isDone ? { ok: false, reasonCode: "release_queued", details: "GitHub merges it later" }
          : { ok: false, reasonCode: "release_failed", details: (merged.stderr || merged.stdout || "gh pr merge did not finish").slice(0, 400) };
      }
      if (looks >= MOST_LOOKS) return { ok: false, reasonCode: "release_unclear", details: "GitHub does not say yet whether it can be merged" };
      if (verdict.kind === "end_draft") await gh(["pr", "ready", url]);
      else await wait(ASK_AGAIN_MS);
      seen = await look();
    }

    // Only a branch the run made itself is taken away. One of the owner goes on.
    const { branchName, delivery } = run.runWorkspace ?? {};
    const isDone = branchName === seen.headRefName && delivery?.settings.deleteBranchAfterMerge === true;
    const behind = await git.settleRelease({
      root, hostId, mainBranch: wanted.mainBranch, merge: seen.mergeCommit?.oid ?? null, runBranch: isDone ? { name: branchName, commit } : null,
    }).catch(errorText);
    return { ok: true, behind };
  }

  return {
    async release(run, pullRequest) {
      // The copy of the run is gone by now, so this happens in the folder it came from.
      const root = run.runWorkspace?.sourcePath ?? run.workspaceRoot;
      if (!root || run.hostId === null) return { ok: false, reasonCode: "release_unavailable", details: "the folder of the project is unknown" };
      return releaseFrom(root, run.hostId, run, pullRequest)
        .catch((error: unknown) => ({ ok: false, reasonCode: "release_unavailable", details: errorText(error).slice(0, 400) }));
    },
  };
}
