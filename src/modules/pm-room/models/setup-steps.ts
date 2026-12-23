/**
 * How far a project is set up, step by step. Pure, and only over what the program sees in the project itself: a step that
 * somebody would have to tick by hand is none. The browser loads this file, so it knows no other module.
 */
import type { PmGetProjectPassportOutput, SetupStepId } from "@/src/contracts/pm-schemas";

/** What the finished steps are enough for. Each degree needs the ones before it as well. */
export type SetupDegree = "start" | "reliable" | "complete";

export interface SetupStep {
  id: SetupStepId;
  degree: SetupDegree;
  /** aside: the owner said that this project does not need it. */
  state: "done" | "missing" | "aside";
}

export interface SetupProgress {
  /** In the order in which they make sense. What could not be looked at is not in it. */
  steps: SetupStep[];
  done: number;
  /** Without those put aside. */
  of: number;
  /** The highest one reached; null as long as something is missing that a start needs. */
  reached: SetupDegree | null;
}

type Passport = Pick<
  PmGetProjectPassportOutput,
  "forOwner" | "productSummary" | "readiness" | "structure" | "hasLayoutRules" | "carefulPaths" | "carefulAbove" | "hasAgentsFile" | "setupAside"
>;

/** Null: nobody has looked, so it is neither there nor missing. */
const STEPS: readonly { id: SetupStepId; degree: SetupDegree; isDone(passport: Passport): boolean | null }[] = [
  { id: "known", degree: "start", isDone: ({ forOwner, productSummary }) => (forOwner?.goal ?? productSummary) !== "" },
  { id: "saved", degree: "start", isDone: ({ readiness }) => readiness && readiness.isUnderGit && readiness.hasCommits },
  { id: "layout", degree: "start", isDone: ({ structure }) => structure !== null },
  { id: "checks", degree: "reliable", isDone: ({ readiness }) => readiness && readiness.checks.length > 0 },
  { id: "rules", degree: "reliable", isDone: ({ hasLayoutRules }) => hasLayoutRules },
  { id: "careful", degree: "reliable", isDone: ({ carefulPaths, carefulAbove }) => carefulPaths.length > 0 || carefulAbove !== null },
  { id: "map", degree: "complete", isDone: ({ hasAgentsFile }) => hasAgentsFile },
  { id: "server", degree: "complete", isDone: ({ readiness }) => readiness && readiness.isMainBranchOnServer },
];
const DEGREES: readonly SetupDegree[] = ["start", "reliable", "complete"];

export function setupProgressOf(passport: Passport): SetupProgress {
  const steps = STEPS.flatMap(({ id, degree, isDone }): SetupStep[] => {
    const done = isDone(passport);
    return done === null ? [] : [{ id, degree, state: done ? "done" : passport.setupAside.includes(id) ? "aside" : "missing" }];
  });
  const counted = steps.filter(({ state }) => state !== "aside");
  const firstMissing = counted.find(({ state }) => state === "missing");
  return {
    steps, done: counted.filter(({ state }) => state === "done").length, of: counted.length,
    reached: firstMissing === undefined ? "complete" : DEGREES[DEGREES.indexOf(firstMissing.degree) - 1] ?? null,
  };
}
