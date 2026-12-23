/** What the owner's yes to a finished run may do. Pure: GitHub was asked before, and its answer is read here and nowhere else. */
import { z } from "zod";

/** What `gh pr view --json` is asked for. The field names are GitHub's. */
export const pullRequestStateSchema = z.object({
  state: z.string(),
  isDraft: z.boolean(),
  headRefOid: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable(),
});
export type PullRequestState = z.infer<typeof pullRequestStateSchema>;
export const PULL_REQUEST_FIELDS = Object.keys(pullRequestStateSchema.shape).join(",");

export const pullRequestChecksSchema = z.array(z.object({ name: z.string(), bucket: z.string() }));
export type PullRequestChecks = z.infer<typeof pullRequestChecksSchema>;

export type ReleaseRefusal =
  | "release_closed" | "release_elsewhere" | "release_changed" | "release_other_branch" | "release_conflict" | "release_behind" | "release_checks_failed"
  | "release_checks_running" | "release_blocked" | "release_unclear";

/** Somebody has settled it on GitHub in another way. The button can never release it, so nothing waits any more. */
export const isOverOnGitHub = (reasonCode: string): boolean => reasonCode === "release_closed" || reasonCode === "release_elsewhere";

export type ReleaseVerdict =
  | { kind: "merge" }
  | { kind: "released" }
  /** It was opened as a draft, and the owner's yes ends that. */
  | { kind: "end_draft" }
  /** GitHub works out only when it is asked whether something can be merged. */
  | { kind: "ask_again" }
  /** Something about the checks holds it, and only their list says what. */
  | { kind: "read_checks" }
  | { kind: "refused"; reasonCode: ReleaseRefusal; details: string };

const refused = (reasonCode: ReleaseRefusal, details: string): ReleaseVerdict => ({ kind: "refused", reasonCode, details });

/** The owner agreed to what was checked: this commit, into the main branch. Everything else is refused with its reason. */
export function verdictOnRelease(
  wanted: { commit: string; mainBranch: string }, seen: PullRequestState, checks: PullRequestChecks | null,
): ReleaseVerdict {
  const isForMain = seen.baseRefName === wanted.mainBranch;
  if (seen.state === "MERGED") {
    return isForMain ? { kind: "released" } : refused("release_elsewhere", "it was merged into " + seen.baseRefName + " and not into " + wanted.mainBranch);
  }
  if (seen.state !== "OPEN") return refused("release_closed", "the pull request is " + seen.state.toLowerCase());
  if (seen.headRefOid !== wanted.commit) {
    return refused("release_changed", "checked was " + wanted.commit.slice(0, 9) + ", the pull request now holds " + seen.headRefOid.slice(0, 9));
  }
  if (!isForMain) return refused("release_other_branch", "it goes to " + seen.baseRefName + " and not to " + wanted.mainBranch);
  if (seen.mergeable === "CONFLICTING" || seen.mergeStateStatus === "DIRTY") return refused("release_conflict", "it conflicts with " + seen.baseRefName);
  if (seen.isDraft) return { kind: "end_draft" };
  switch (seen.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
      return { kind: "merge" };
    case "BEHIND":
      return refused("release_behind", seen.baseRefName + " has moved on, and the project asks for its state first");
    case "UNSTABLE":
    case "BLOCKED": {
      if (checks === null) return { kind: "read_checks" };
      const named = (...buckets: string[]): string => checks.filter(({ bucket }) => buckets.includes(bucket)).map(({ name }) => name).slice(0, 10).join(", ");
      const failed = named("fail", "cancel");
      if (failed !== "") return refused("release_checks_failed", failed);
      const running = named("pending");
      if (running !== "") return refused("release_checks_running", running);
      return seen.mergeStateStatus === "UNSTABLE" ? { kind: "merge" } : refused("release_blocked", "the rules of the repository do not let it in");
    }
    default:
      return { kind: "ask_again" };
  }
}

/** What `gh repo view --json` is asked for. */
export const repositoryRulesSchema = z.object({
  /** A pull request that names no branch goes there. */
  defaultBranchRef: z.object({ name: z.string().min(1) }),
  mergeCommitAllowed: z.boolean(), squashMergeAllowed: z.boolean(), rebaseMergeAllowed: z.boolean(),
});
export type RepositoryRules = z.infer<typeof repositoryRulesSchema>;
export const REPOSITORY_FIELDS = Object.keys(repositoryRulesSchema.shape).join(",");

/** A merge keeps one commit per card. The others are for projects that do not allow it. */
export function mergeMethodOf(allowed: Omit<RepositoryRules, "defaultBranchRef">): "--merge" | "--squash" | "--rebase" {
  return allowed.mergeCommitAllowed ? "--merge" : allowed.squashMergeAllowed ? "--squash" : "--rebase";
}

/** `https://github.com/owner/project/pull/12` belongs to `https://github.com/owner/project`. */
export const repositoryOfPullRequest = (url: string): string => url.replace(/\/pull\/\d+.*$/, "");
