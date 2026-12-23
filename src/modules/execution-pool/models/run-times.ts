import { type HandoffPipelineStatus, hasEnded } from "@/src/contracts/handoff-schemas";

/** Times of a run and its stages as `inspect` shows them. All inputs are epoch milliseconds. */

export interface TimedStage {
  stageKey: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface TimedRun {
  status: HandoffPipelineStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface RunTimes {
  /** One `+<start>m <length>m` per stage, in input order; a trailing `+` marks a running stage. */
  stageTimes: string[];
  totalLine: string;
}

function minutes(ms: number): string {
  return (Math.max(0, ms) / 60_000).toFixed(1) + "m";
}

export function describeRunTimes(run: TimedRun, stages: readonly TimedStage[], now: number): RunTimes {
  let sum = 0;
  let longest: { stageKey: string; length: number; label: string } | null = null;
  const stageTimes = stages.map((stage) => {
    const running = stage.status === "running";
    const end = running ? now : (stage.completedAt ?? stage.updatedAt);
    const length = Math.max(0, end - stage.createdAt);
    const label = minutes(length) + (running ? "+" : "");
    sum += length;
    if (longest === null || length > longest.length) {
      longest = { stageKey: stage.stageKey, length, label };
    }
    return "+" + minutes(stage.createdAt - run.createdAt) + " " + label;
  });
  // A paused or waiting run has not ended, and a continued run may still carry an old completion time.
  const ended = hasEnded(run.status);
  const runEnd = ended ? (run.completedAt ?? run.updatedAt) : now;
  const top = longest as { stageKey: string; label: string } | null;
  return {
    stageTimes,
    totalLine: "time: run " + minutes(runEnd - run.createdAt) + (ended ? "" : "+") +
      " | stages " + minutes(sum) +
      " | longest " + (top === null ? "none" : top.stageKey + " " + top.label),
  };
}
