/** What the screens show about work, in one answer. Asked again without news it costs neither the database nor the network anything. */
import { createHash } from "node:crypto";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import { ENDED_STATUSES, type HandoffPipelineRecord, type HandoffPipelineStatus } from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord } from "@/src/contracts/pm-schemas";
import type { Work, WorkGetInput, WorkGetOutput } from "@/src/contracts/work-schemas";
import { planForList, runForList } from "@/src/modules/execution-pool";
import type { StructuredLogger } from "@/src/shared/logger";

/** What an owner may still act on, the waiting runs first. */
const OPEN_STATUSES: readonly HandoffPipelineStatus[] = ["awaiting_human", "running", "paused"];
const MOST_OPEN = 200;
const MOST_FINISHED = 50;
/** Projects whose last answer is kept. */
const MOST_ANSWERS = 30;

export interface WorkService {
  get(input: WorkGetInput): WorkGetOutput;
}

export function createWorkService(deps: {
  listRuns(of: { projectId?: string; status?: HandoffPipelineStatus; waitsForRelease?: true; limit: number }): HandoffPipelineRecord[];
  listPlans(of: { projectId?: string }): BigPlan[];
  listProposals(of: { projectId?: string }): DiscoveryBriefRecord[];
  /** Another value whenever something in the database has been written, whatever it was. */
  stateOfStore(): string;
  logger: Pick<StructuredLogger, "warn">;
}): WorkService {
  const answers = new Map<string, { state: string; version: string; work: Work }>();

  function readRuns(of: { projectId?: string }): Pick<Work, "open" | "finished" | "isCut"> {
    // Asked by status: a list cut to the newest runs would lose an older one that still waits.
    const open = OPEN_STATUSES.flatMap((status) => deps.listRuns({ ...of, status, limit: MOST_OPEN }));
    const ended = ENDED_STATUSES.map((status) => deps.listRuns({ ...of, status, limit: MOST_FINISHED }));
    // One that waits for its release may be older than the latest ones.
    const finished = new Map([...deps.listRuns({ ...of, waitsForRelease: true, limit: MOST_OPEN }), ...ended.flat()].map((run) => [run.runId, run]));
    return {
      open: open.map(runForList),
      finished: [...finished.values()].sort((left, right) => (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt)).map(runForList),
      isCut: ended.some((list) => list.length === MOST_FINISHED),
    };
  }

  /** One list that cannot be read hides no other, and is not taken for an empty one. */
  function read(projectId: string | null): Work {
    const of = projectId === null ? {} : { projectId };
    const unread: Work["unread"] = [];
    const part = <T>(what: Work["unread"][number]["what"], readIt: () => T, none: T): T => {
      try {
        return readIt();
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        deps.logger.warn("read", "A list for the screens cannot be read", { what, error: why });
        unread.push({ what, why });
        return none;
      }
    };
    return {
      ...part("runs", () => readRuns(of), { open: [], finished: [], isCut: false }),
      plans: part("plans", () => deps.listPlans(of).map(planForList), []), proposals: part("proposals", () => deps.listProposals(of), []), unread,
    };
  }

  return {
    get({ projectId, known }) {
      const key = projectId ?? "";
      const state = deps.stateOfStore();
      let answer = answers.get(key);
      if (answer === undefined || answer.state !== state) {
        const work = read(projectId);
        answer = { state, work, version: createHash("sha256").update(JSON.stringify(work)).digest("hex").slice(0, 32) };
        answers.delete(key);
        // Read again next time, whatever was written meanwhile.
        if (work.unread.length === 0) answers.set(key, answer);
        const [oldest] = answers.keys();
        if (answers.size > MOST_ANSWERS && oldest !== undefined) answers.delete(oldest);
      }
      return { version: answer.version, work: answer.version === known ? null : answer.work };
    },
  };
}
