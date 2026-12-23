import { describe, expect, it } from "vitest";
import {
  chooseBaseBranch, type DeliveryFacts, type MainBranch, needsBranchOfItsOwn, planDelivery,
} from "@/src/modules/execution-pool";

const SURE = (name: string | null): MainBranch => ({ name, isCertain: true });
const NOTED = (name: string | null): MainBranch => ({ name, isCertain: false });
const TARGETS = ["commit-only", "push-branch", "open-pr", "merge-to-main-and-push"] as const;
const MERGE = "merge-to-main-and-push";

const plan = (facts: Partial<DeliveryFacts>) => planDelivery({
  target: "push-branch", branch: "feat/run", startBranch: "main", baseBranch: "main", isBaseNamed: false, main: SURE("main"), ...facts,
});

describe("where the work of a run goes", () => {
  it.each([
    ["began on the main branch: stays on its own", {}, { target: "push-branch", baseBranch: "main", joinInto: null }],
    ["began on a branch of the owner: goes in there", { startBranch: "topic" }, { joinInto: "topic", target: "push-branch" }],
    ["a merge that began on a branch of the owner takes no unfinished work along", { startBranch: "topic", target: MERGE }, { joinInto: "topic", target: "push-branch" }],
    ["a merge that began on the main branch", { target: MERGE }, { joinInto: null, target: MERGE, baseBranch: "main" }],
    // The clone still noted master when the run started without the server; by now the server says main.
    ["the server has another name than the start knew", { baseBranch: "master" }, { joinInto: null, baseBranch: "main" }],
    // Nobody knew the main branch at the start, so the open branch was taken for it.
    ["a merge goes to the main branch of today, not to a guess", { baseBranch: "feature", startBranch: "master", main: SURE("master"), target: MERGE }, { target: MERGE, baseBranch: "master" }],
    // An old main lies beside the real main branch, and the setting was never touched.
    ["an untouched setting names no branch", { startBranch: "trunk", main: SURE("trunk"), target: MERGE }, { target: MERGE, baseBranch: "trunk" }],
    ["a branch the owner named stays the target", { baseBranch: "develop", isBaseNamed: true, target: MERGE }, { target: MERGE, baseBranch: "develop", joinInto: null }],
    ["it is no branch that takes work without a merge either", { baseBranch: "develop", isBaseNamed: true, startBranch: "develop" }, { joinInto: null }],
    ["the server is silent: nothing is sent into a branch that may be the main one", { startBranch: "topic", main: NOTED("main") }, { joinInto: null, target: "push-branch" }],
    ["what stays on this machine may go by the note", { startBranch: "topic", main: NOTED("main"), target: "commit-only" }, { joinInto: "topic" }],
    ["nobody ever heard a name", { startBranch: "trunk", main: NOTED(null), target: "commit-only" }, { joinInto: null }],
    ["a merge without a known main branch only sends its own branch", { main: NOTED(null), target: MERGE }, { target: "push-branch", isBaseKnown: false }],
    ["a merge does not follow a mere note", { main: NOTED("main"), target: MERGE }, { target: "push-branch", isBaseKnown: false }],
    ["a project without a server and with an unusual name", { baseBranch: "trunk", startBranch: "trunk", main: SURE(null), target: MERGE }, { target: MERGE, baseBranch: "trunk" }],
    ["an old run in such a project", { startBranch: "trunk", main: SURE(null) }, { joinInto: "trunk" }],
  ] as [string, Partial<DeliveryFacts>, object][])("%s", (_case, facts, expected) => {
    expect(plan(facts)).toMatchObject(expected);
  });

  it("changes the main branch in no case without a merge that was asked for", () => {
    const names = ["main", "master", "topic"];
    let cases = 0;
    for (const target of TARGETS) for (const startBranch of [...names, null]) for (const baseBranch of names) for (const isBaseNamed of [true, false]) {
      for (const real of ["main", "master"]) for (const main of [SURE(real), NOTED("main"), NOTED("master"), NOTED(null)]) {
        cases += 1;
        const made = plan({ target, startBranch, baseBranch, isBaseNamed, main });
        // Whatever the clone notes: only the server knows. What is sent must not change its main branch.
        if (made.target !== "commit-only") expect(made.joinInto, JSON.stringify({ target, startBranch, baseBranch, isBaseNamed, main, real })).not.toBe(real);
        if (made.target === MERGE) expect([target, isBaseNamed ? baseBranch : real]).toEqual([MERGE, made.baseBranch]);
      }
    }
    expect(cases).toBe(4 * 4 * 3 * 2 * 2 * 4);
  });
});

describe("the folder of the owner", () => {
  const needs = (facts: Partial<Parameters<typeof needsBranchOfItsOwn>[0]>) => needsBranchOfItsOwn({
    strategy: "feature-branch", target: "push-branch", branch: "main", baseBranch: "main", isBaseNamed: false, main: SURE("main"), ...facts,
  });
  it.each([
    [true, "the main branch is open", {}],
    [true, "the main branch has an unusual name", { branch: "trunk", main: SURE("trunk") }],
    [true, "another branch is the target, and still the main one is open", { baseBranch: "develop", isBaseNamed: true }],
    [false, "a branch of the owner is open", { branch: "topic" }],
    // A pull request from a branch to itself changed the main branch on the server before anybody could look.
    [true, "the open branch was chosen, but it is the main one and gets sent", { strategy: "current-branch", target: "open-pr" }],
    [false, "the open branch was chosen and nothing is sent", { strategy: "current-branch", target: "commit-only" }],
    [false, "the open branch was chosen for a merge into it", { strategy: "current-branch", target: MERGE }],
  ] as [boolean, string, Parameters<typeof needs>[0]][])("needs a branch for the work: %s, when %s", (expected, _case, facts) => {
    expect(needs(facts)).toBe(expected);
  });
});

it("says whether somebody named the branch or it was only found", () => {
  const choose = (facts: Partial<Parameters<typeof chooseBaseBranch>[0]>) => chooseBaseBranch({
    ofProject: null, common: "main", defaultBranch: "trunk", startBranch: "topic", exists: () => true, ...facts,
  });
  expect(choose({ ofProject: "develop" })).toEqual({ branch: "develop", isNamed: true });
  expect(choose({ common: "develop" })).toEqual({ branch: "develop", isNamed: true });
  expect(choose({})).toEqual({ branch: "trunk", isNamed: false });
  expect(choose({ defaultBranch: null, exists: () => false })).toEqual({ branch: "topic", isNamed: false });
});
