/** Which branch finished work goes to, and which one it stays away from. Pure: git was asked before. */
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";

/** The value the settings come with. It says nothing about a project. */
export const UNSET_BASE_BRANCH = "main";

/** The main branch of a project as far as it is known at this moment. */
export interface MainBranch {
  name: string | null;
  /** The server has just said so, or there is no server. A note in the clone may be older than the last rename. */
  isCertain: boolean;
}

export interface BaseBranchFacts {
  /** The owner named it for this very project. */
  ofProject: string | null;
  /** The one in the common settings, meant for projects about which nothing else is known. */
  common: string;
  /** What the server of the project calls its default branch, or the only usual one of a project without a server. */
  defaultBranch: string | null;
  startBranch: string | null;
  exists(branch: string): boolean;
}

/**
 * A wrong name is found here, before an agent costs money. Delivered to a branch that does not exist, the work went into
 * the branch the run had started from, which was the main one, and from there to the server.
 * `isNamed` says that somebody chose the branch. Everything else is what could be found out now, and delivery asks again.
 */
export function chooseBaseBranch(facts: BaseBranchFacts): { branch: string; isNamed: boolean } | { problem: string } {
  const { ofProject, common, defaultBranch, startBranch, exists } = facts;
  if (ofProject !== null) {
    return exists(ofProject) ? { branch: ofProject, isNamed: true } : {
      problem: "The settings of this project send finished work to the branch " + ofProject + ", which the repository does not have." +
        (defaultBranch === null ? "" : " Its main branch is " + defaultBranch + ".") +
        " Nothing was started. Correct the main branch in the settings of the project.",
    };
  }
  // Somebody who changed the common setting meant something by it. The value it comes with means nothing.
  if (common !== UNSET_BASE_BRANCH && exists(common)) return { branch: common, isNamed: true };
  return { branch: defaultBranch ?? (exists(common) ? common : startBranch ?? common), isNamed: false };
}

export interface DeliveryFacts {
  target: GitDeliverySettings["deliveryTarget"];
  /** The branch the work lies on. */
  branch: string;
  /** Where a run with a copy of its own began. Null in the shared folder. */
  startBranch: string | null;
  baseBranch: string;
  isBaseNamed: boolean;
  main: MainBranch;
  /** The branch the big plan was made from that this work brings to its end. */
  planBeganAt?: string | null;
}

export interface DeliveryPlan {
  target: GitDeliverySettings["deliveryTarget"];
  baseBranch: string;
  /** False when nobody could say which branch is the main one: then nothing may name it as a target. */
  isBaseKnown: boolean;
  /** The branch of the owner that takes the work. Null: it stays on its own. */
  joinInto: string | null;
  note: string | null;
}

/**
 * A branch the owner works on takes the work of a run that began there. The main branch never does without a merge the
 * owner asked for, and what might be the main branch counts as such: a guess from the start of a run once sent work to it.
 */
export function planDelivery(facts: DeliveryFacts): DeliveryPlan {
  const { branch, startBranch, isBaseNamed, main } = facts;
  // Without a server and without a usual name the branch the run found at its start is all there is.
  const mainName = main.name ?? (main.isCertain ? facts.baseBranch : null);
  const baseBranch = isBaseNamed ? facts.baseBranch : mainName ?? facts.baseBranch;
  // What only stays here may go by the note of the clone. What is sent may not.
  const isMainKnown = mainName !== null && (main.isCertain || facts.target === "commit-only");
  const isBaseKnown = isBaseNamed || isMainKnown;
  const isMerge = facts.target === "merge-to-main-and-push";
  const plan = { target: facts.target, baseBranch, isBaseKnown, joinInto: null, note: null };
  const instead = isMerge ? "push-branch" as const : facts.target;
  const planBeganAt = facts.planBeganAt ?? null;
  if (planBeganAt !== null && facts.target !== "commit-only") {
    // It goes where it came from, and that is named: with the name left open, GitHub would have put it into its new main branch.
    if (planBeganAt === baseBranch || !isBaseKnown) return { ...plan, baseBranch: planBeganAt, isBaseKnown: true };
    // Also no pull request: its button would do the same.
    return { ...plan, target: "push-branch", note: "kept on its own branch " + branch + ": the plan was made from " + planBeganAt + ", and the main branch is " + baseBranch + " now, which would get what only " + planBeganAt + " holds" };
  }

  if (startBranch !== null && startBranch !== branch && startBranch !== mainName && !(isBaseKnown && startBranch === baseBranch)) {
    if (!isMainKnown) {
      return { ...plan, target: instead, note: "kept on its own branch " + branch + ": nobody could say whether " + startBranch + " is the main branch of the project" };
    }
    // That branch may hold unfinished work of the owner, and the base branch must not get it this way.
    return { ...plan, target: instead, joinInto: startBranch, note: isMerge ? "not merged into " + baseBranch + ", because the run started from " + startBranch : null };
  }
  if (isMerge && !isBaseKnown && branch !== baseBranch) {
    return { ...plan, target: instead, note: "not merged: nobody could say which branch is the main one of the project" };
  }
  return plan;
}

/** In the owner's own folder: may the work stay on the branch that is open there, or does it need one of its own? */
export function needsBranchOfItsOwn(facts: Omit<DeliveryFacts, "startBranch"> & { strategy: GitDeliverySettings["branchStrategy"] }): boolean {
  const { baseBranch } = planDelivery({ ...facts, startBranch: null });
  if (facts.branch !== baseBranch && facts.branch !== facts.main.name) return false;
  // A commit may stay on the open branch when the owner chose that. Sent, it would change the main branch on the server.
  return facts.strategy === "feature-branch" || facts.target === "push-branch" || facts.target === "open-pr";
}
