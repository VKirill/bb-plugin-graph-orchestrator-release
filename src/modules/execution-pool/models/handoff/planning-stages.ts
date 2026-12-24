/** Research, plan and the review of the plan. */
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { createLogger } from "@/src/shared/logger";
import { riskTagsOfPaths } from "../route-plan";
import {
  failPipelineActions,
  humanStopActions,
  makeSpawnAction,
  mayStartAnotherAgent,
  notifyAction,
  recordFailureReason,
  spawnSingletonActions,
} from "./actions";
import { lastDeliveredPlan, planProblems, tasksLostWithoutAWord } from "./findings";
import { spawnBoundedStageRetryActions } from "./infrastructure";
import { ownerOnlyStopActions } from "./owner-stops";
import { planRevisionNoProgressStreak } from "./repairs";
import { answerIsMissing, NO_VERDICT_RETRY_TEXT } from "./reviewers";
import {
  findStageThread,
  latestPlanRevisionRound,
  type ResearchFanoutRay,
  researchRaysForPipeline,
  researchStageKey,
  singletonStageKey,
} from "./stage-keys";
import {
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  MAX_CLOSING_ROUNDS,
  MAX_PLAN_REVISION_ROUNDS,
  MAX_TRANSIENT_RETRIES_PER_STAGE,
  MISSING_STATUS_BLOCKER,
} from "./types";
import { effectiveWaveTasks, validateHandoffWaveTaskGraph } from "./wave-graph";
import { startWaveExecutionActions } from "./wave-stage";

const log = createLogger("HandoffStateMachine");

const RESEARCH_RAY_TITLES: Readonly<Record<ResearchFanoutRay, string>> = {
  "research-arch": "research · architecture & modules",
  "research-patterns": "research · patterns & conventions",
  "research-deps": "research · dependencies & risks",
};

function spawnResearchFanoutActions(
  pipeline: HandoffPipelineRecord,
  rays: readonly ResearchFanoutRay[],
): HandoffPlannerAction[] {
  return [
    makeSpawnAction("research_fanout", pipeline, rays.map((ray) => ({
      stageKey: researchStageKey(ray),
      role: "research-readonly" as const,
      modelRole: ray,
      title: pipeline.title + " — " + RESEARCH_RAY_TITLES[ray],
      waveIndex: null,
      nodeId: null,
      promptContext: { researchRay: ray },
    }))),
  ];
}

export function progressResearchFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const plannedRays = researchRaysForPipeline(pipeline);
  const missingRays = plannedRays.filter(
    (ray) => findStageThread(stageThreads, researchStageKey(ray)) === null,
  );
  const records = plannedRays
    .map((ray) => findStageThread(stageThreads, researchStageKey(ray)))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const researchOwnerStop = ownerOnlyStopActions(
    pipeline,
    records,
    "research_fanout",
    "Research",
  );
  if (researchOwnerStop !== null) {
    return researchOwnerStop;
  }
  if (missingRays.length > 0) {
    return spawnResearchFanoutActions(pipeline, missingRays);
  }
  if (records.some((record) => record.status === "running")) {
    return [];
  }
  const passingCount = records.filter(
    (record) => record.status === "completed" && record.verdict === "pass",
  ).length;
  if (passingCount === 0) {
    const reasons = records.map((record) => record.modelRole + ": " + recordFailureReason(record));
    return failPipelineActions(
      pipeline,
      (records.length === 1 ? "the research pass failed: " : "all " + String(records.length) + " parallel research rays failed: ") +
        reasons.join("; "),
    );
  }
  if (pipeline.routeKind === "feature") {
    return [
      { type: "mark_status", stage: "spec_architect" },
      ...spawnSingletonActions(pipeline, "spec_architect", "pm-readonly", "spec-architect"),
    ];
  }
  const synthesisTask: HandoffWaveTask = {
    nodeId: "research-synthesis",
    title: "Synthesize 3-ray research",
    prompt:
      "Synthesize the 3 independent research reports (research-arch, research-patterns, research-deps) from <handoff_context> into one concise, de-duplicated, evidence-backed report answering the Goal. Clearly state: (1) Verified findings with file/source citations, (2) Contradictions or remaining unknowns, and (3) Concrete recommended next step.",
    waveIndex: 0,
    ownsPaths: [],
    dependsOn: [],
    isPilot: true,
    workType: "research-docs",
  };
  return startWaveExecutionActions(pipeline, [synthesisTask]);
}

/** Waves count from 0, so this is the third one. */
const FIRST_WAVE_THAT_NEEDS_A_CRITIC = 2;

/** The graph check of the program stands for the reviewer of the plan, except where a wrong plan costs much. */
function planNeedsNoCritic(pipeline: HandoffPipelineRecord, tasks: readonly HandoffWaveTask[]): boolean {
  const plan = pipeline.routePlan ?? null;
  // Without a route plan nothing is known about the run, so it keeps its reviewer.
  if (plan === null || pipeline.riskTier === "high" || plan.reviewers.includes("security-critic")) {
    return false;
  }
  return tasks.every((task) => task.waveIndex < FIRST_WAVE_THAT_NEEDS_A_CRITIC) &&
    riskTagsOfPaths(tasks.flatMap((task) => task.ownsPaths), plan.riskZones).length === 0;
}

export function progressSpecArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent = { type: "manual.resume" },
  planCheckedByForm = false,
): HandoffPlannerAction[] {
  const round = latestPlanRevisionRound(stageThreads);
  const record = findStageThread(stageThreads, singletonStageKey("spec_architect", round));
  if (record === null) {
    const prevCritic = round > 0
      ? findStageThread(stageThreads, singletonStageKey("plan_critic", round - 1))
      : null;
    return spawnSingletonActions(
      pipeline,
      "spec_architect",
      "pm-readonly",
      "spec-architect",
      round,
      round > 0 ? { planRevisionRound: round } : {},
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict !== "pass") {
    const blockers = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
    const onlyMissingStatus = blockers.length === 1 && blockers[0] === MISSING_STATUS_BLOCKER;
    const hardRevisionCap = MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS;
    if (onlyMissingStatus && round < hardRevisionCap && mayStartAnotherAgent(pipeline, stageThreads)) {
      const nextRound = round + 1;
      return spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          error: "The previous architect ended without handing in a result; write the plan again and hand it in as your instructions say.",
        },
      );
    }
    const specOwnerStop = ownerOnlyStopActions(pipeline, [record], "spec_architect", "Spec", () => blockers);
    if (specOwnerStop !== null) {
      // Remaining human stop: the architect reported input only the owner can supply, or a No-Go boundary.
      return specOwnerStop;
    }
    // Agent-fixable planning items (for example an invalid dependency graph) get another architect
    // revision under the same progress rule as plan critic revisions.
    const noProgressStreak = planRevisionNoProgressStreak(stageThreads, blockers, round, "spec_architect");
    if (
      round < hardRevisionCap &&
      noProgressStreak < 2 &&
      mayStartAnotherAgent(pipeline, stageThreads)
    ) {
      const nextRound = round + 1;
      return spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          blockers,
          error: "Previous spec architect round ended blocked on items agents can resolve; resolve them and emit a valid plan. " +
            "Use stopReason owner_input only for input that only the owner can supply.",
        },
      );
    }
    const specReasonText = noProgressStreak >= 2
      ? "Spec revision stopped because the architect's open items did not shrink or change for two consecutive rounds: " +
        blockers.slice(0, 4).join("; ")
      : "Spec revision stopped after the extended revision budget; open items remain: " + blockers.slice(0, 4).join("; ");
    // Remaining human stop: measured spec progress really stopped after the extended revision budget.
    return humanStopActions(
      pipeline,
      "no_progress",
      null,
      "Spec revision stopped without progress",
      specReasonText,
      "warn",
    ).map((action) =>
      action.type === "mark_status" ? { ...action, stage: "spec_architect" as const } : action
    );
  }
  if (record.status !== "completed" || record.verdict !== "pass") {
    return failPipelineActions(pipeline, "spec architect did not pass: " + recordFailureReason(record));
  }
  const mayAskAgain = round < MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS &&
    mayStartAnotherAgent(pipeline, stageThreads);
  const earlierPlan = lastDeliveredPlan(stageThreads, round);
  if (record.waveTasks.length === 0 && (pipeline.waveTasks.length === 0 || earlierPlan !== null) && mayAskAgain) {
    const answersWithoutPlan = stageThreads.filter(other =>
      other.stage === "spec_architect" && other.verdict === "pass" && other.waveTasks.length === 0).length;
    if (answersWithoutPlan <= MAX_TRANSIENT_RETRIES_PER_STAGE) {
      return spawnSingletonActions(pipeline, "spec_architect", "pm-readonly", "spec-architect", round + 1, {
        planRevisionRound: round + 1,
        error: "The previous answer held no plan that can be read: the tasks were missing, or one of them lacked a required field. " +
          "Hand in the whole plan, unchanged tasks included.",
      });
    }
  }
  const tasks = record.waveTasks.length > 0 ? record.waveTasks : pipeline.waveTasks;
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "spec architect passed without emitting wave tasks");
  }
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  // Only once: a plan that is still large afterwards goes on, because a slow run is better than none.
  // An earlier answer without a plan was no plan, so it does not use up this chance.
  const firstPlan = earlierPlan === null;
  const problems = !firstPlan ? [] : planCheckedByForm ? validationErrors : planProblems(pipeline, tasks);
  if (problems.length > 0 && mayAskAgain) {
    return [
      // The next architect is a new agent: without the stored plan it could not keep the good tasks.
      { type: "mark_status", stage: "spec_architect", waveTasks: [...tasks] },
      ...spawnSingletonActions({ ...pipeline, waveTasks: [...tasks] }, "spec_architect", "pm-readonly", "spec-architect", round + 1, {
        planRevisionRound: round + 1,
        blockers: problems,
        error: "A program checked the plan before any reviewer saw it and sent it back. Correct the listed tasks and emit the whole plan again.",
      }),
    ];
  }
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid spec architect wave task graph: " + validationErrors.join("; "));
  }
  const lost = tasksLostWithoutAWord(pipeline, stageThreads, record, { summary: record.summary, waveTasks: tasks });
  // An answer in words cannot be sent back, and a form only twice.
  const lostNotes = lost.length === 0 ? [] : [notifyAction(
    pipeline, "warn", "The corrected plan left something out",
    lost.map(({ nodeId, title }) => nodeId + " (" + title + ")").join(", ") + " is not in the plan any more as it was, and nobody said what became of it.",
  )];
  // A plan that its reviewer objected to goes back to that reviewer.
  const wasObjectedTo = stageThreads.some((other) => other.stage === "plan_critic");
  if (!wasObjectedTo && planNeedsNoCritic(pipeline, tasks)) {
    log.info("plan", "The checked plan goes to the coders without a plan reviewer", {
      runId: pipeline.runId, round, taskCount: tasks.length, skippedStage: "plan_critic",
    });
    return [...lostNotes, ...startWaveExecutionActions({ ...pipeline, waveTasks: [...tasks] }, tasks)];
  }
  return [
    ...lostNotes,
    {
      type: "mark_status",
      stage: "plan_critic",
      waveTasks: [...tasks],
    },
    ...spawnSingletonActions(
      { ...pipeline, waveTasks: [...tasks] },
      "plan_critic",
      "critic",
      "plan-critic",
      round,
      round > 0 ? { planRevisionRound: round } : {},
    ),
  ];
}

export function progressPlanCritic(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const round = latestPlanRevisionRound(stageThreads);
  const record = findStageThread(stageThreads, singletonStageKey("plan_critic", round));
  if (record === null) {
    return spawnSingletonActions(
      pipeline,
      "plan_critic",
      "critic",
      "plan-critic",
      round,
      round > 0 ? { planRevisionRound: round } : {},
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass") {
    return startWaveExecutionActions(pipeline, effectiveWaveTasks(pipeline));
  }
  if (answerIsMissing(record)) {
    // The plan has no fault that an architect could correct: its reviewer broke off or did not answer.
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, NO_VERDICT_RETRY_TEXT) ??
      failPipelineActions(pipeline, "the plan reviewer ended without a verdict every time");
  }
  const currentBlockers =
    record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  // Remaining human stop: planning requires owner-only input or crosses a No-Go boundary.
  const planOwnerStop = ownerOnlyStopActions(pipeline, [record], "plan_critic", "Plan", () => currentBlockers);
  if (planOwnerStop !== null) return planOwnerStop;
  const noProgressStreak = planRevisionNoProgressStreak(stageThreads, currentBlockers, round);
  const hardRevisionCap = MAX_PLAN_REVISION_ROUNDS + MAX_CLOSING_ROUNDS;
  if (round < hardRevisionCap && noProgressStreak < 2) {
    const nextRound = round + 1;
    return [
      {
        type: "mark_status",
        stage: "spec_architect",
        error: null,
      },
      ...spawnSingletonActions(
        pipeline,
        "spec_architect",
        "pm-readonly",
        "spec-architect",
        nextRound,
        {
          planRevisionRound: nextRound,
          blockers: currentBlockers,
        },
      ),
    ];
  }
  const reasonText = noProgressStreak >= 2
    ? "Plan revision stopped because the critic's open items did not shrink or change for two consecutive rounds."
    : "Plan revision stopped after four closing revision rounds beyond the normal cap; open items remain: " +
      currentBlockers.slice(0, 4).join("; ");
  // Remaining human stop: measured planning progress really stopped after the extended revision budget.
  return humanStopActions(
    pipeline,
    "no_progress",
    null,
    "Plan revision stopped without progress",
    reasonText,
    "warn",
  );
}
