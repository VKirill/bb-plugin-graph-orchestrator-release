/** Looks at the running product after delivery. The run is over by then, so nothing here holds it. */
import type { HandoffLiveCheck, HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { LivePageAnswer } from "@/src/contracts/run-workspace-schemas";
import { afterLook, type GitDeliveryReceipt, liveCheckNotice, newLiveChecks, trustAfterLooking } from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import { normalizeError } from "./shared";

/** All pages of a sweep are opened side by side; the rest has its turn a minute later. */
const RUNS_PER_SWEEP = 20;

/** What the other parts and the service use of this one. */
export interface LiveChecksPart {
  /** What the pages of the cards show right before delivery. */
  readLivePagesOf: (pipeline: HandoffPipelineRecord) => Promise<Map<string, LivePageAnswer>>;
  /** Stores what has to be looked at now that the run is done. */
  startLiveChecks: (
    pipeline: HandoffPipelineRecord, receipt: GitDeliveryReceipt | null, before: ReadonlyMap<string, LivePageAnswer>,
  ) => HandoffLiveCheck[];
  /** Tells the owner what only a person can look at, and what should be there but is not. */
  tellLiveChecks: (pipeline: HandoffPipelineRecord, checks: readonly HandoffLiveCheck[]) => Promise<void>;
  sweepLiveChecks: (signal?: AbortSignal) => Promise<void>;
}

export function createLiveChecks(run: DriverParts): LiveChecksPart {
  const { deps, handoffRepo, logger, nowFn } = run;
  let sweeping = false;
  /** When each waiting run had its last turn, so that many of them share the sweeps. */
  const lastTurn = new Map<string, number>();

  async function look(pipeline: HandoffPipelineRecord, page: { url: string; expect: string }): Promise<LivePageAnswer> {
    if (deps.readLivePage === undefined || pipeline.hostId === null) {
      return { result: "unknown", status: null, detail: "The machine of the project cannot open pages." };
    }
    return deps.readLivePage(page, pipeline.hostId)
      .catch((error: unknown) => ({ result: "unknown" as const, status: null, detail: normalizeError(error).slice(0, 300) }));
  }

  async function readLivePagesOf(pipeline: HandoffPipelineRecord): Promise<Map<string, LivePageAnswer>> {
    const answers = await Promise.all(pipeline.waveTasks.map(async ({ nodeId, live }) =>
      live?.page === undefined ? [] : [[nodeId, await look(pipeline, live.page)] as const]));
    return new Map(answers.flat());
  }

  async function tellLiveChecks(pipeline: HandoffPipelineRecord, checks: readonly HandoffLiveCheck[]): Promise<void> {
    for (const check of checks) {
      const notice = liveCheckNotice(check);
      if (notice === null) continue;
      // With a key of its own the notice is kept and sent again when the chat cannot be reached now.
      await run.executeNotifyParent(pipeline, { type: "notify_parent", level: "warn", eventKey: "live:" + check.nodeId, ...notice })
        .catch((error: unknown) => {
          logger.warn("liveChecks", "The owner was not told about a live check", {
            pipelineId: pipeline.pipelineId, nodeId: check.nodeId, error: normalizeError(error),
          });
        });
    }
  }

  function startLiveChecks(
    pipeline: HandoffPipelineRecord,
    receipt: GitDeliveryReceipt | null,
    before: ReadonlyMap<string, LivePageAnswer>,
  ): HandoffLiveCheck[] {
    // A part of a plan goes online with the whole, hours later. Until then every page would count as not seen.
    if (pipeline.runWorkspace?.delivery?.ofPlan === "part") return [];
    const checks = newLiveChecks(pipeline, receipt?.mergedToBase === true, before);
    if (checks.length > 0) {
      handoffRepo.saveLiveChecks(pipeline.pipelineId, checks);
      run.publishPipelineUpdated(pipeline.pipelineId);
    }
    return checks;
  }

  async function lookAgain(pipeline: HandoffPipelineRecord): Promise<void> {
    const releasedAt = pipeline.pullRequest?.releasedAt ?? null;
    const waitedMs = nowFn() - (releasedAt ?? pipeline.completedAt ?? pipeline.updatedAt);
    const before = pipeline.liveChecks ?? [];
    const after = await Promise.all(before.map(async (check) =>
      check.state !== "waiting" || check.page === undefined ? check : afterLook(check, await look(pipeline, check.page), waitedMs)));
    const ended = after.filter(({ state }, index) => state !== before[index]!.state);
    // Told first and saved after it: when the server stops in between, the next sweep tells it again instead of never.
    await tellLiveChecks(pipeline, ended);
    handoffRepo.saveLiveChecks(pipeline.pipelineId, after);
    if (ended.length === 0) return;
    run.publishPipelineUpdated(pipeline.pipelineId);
    // Until now nobody knew whether the work had reached anybody, so it had not counted for trust. Only merged work is waited for.
    const trust = trustAfterLooking(after, true);
    // Work that waited as a pull request was counted when it was finished. Only that it does not show up is news.
    if (trust !== null && (releasedAt === null || trust === "failed")) run.recordTrust(pipeline, trust);
  }

  /** One at a time: the sweep after a restart may meet the one of the clock, and both would tell the owner. */
  async function sweepLiveChecks(signal?: AbortSignal): Promise<void> {
    if (sweeping || signal?.aborted === true) return;
    sweeping = true;
    try {
      const waiting = handoffRepo.listRunsWaitingForLiveChecks();
      const ids = new Set(waiting.map(({ pipelineId }) => pipelineId));
      for (const id of lastTurn.keys()) if (!ids.has(id)) lastTurn.delete(id);
      const turnOf = ({ pipelineId }: HandoffPipelineRecord): number => lastTurn.get(pipelineId) ?? 0;
      const next = [...waiting].sort((a, b) => turnOf(a) - turnOf(b)).slice(0, RUNS_PER_SWEEP);
      for (const { pipelineId } of next) lastTurn.set(pipelineId, nowFn());
      await Promise.all(next.map(lookAgain));
    } finally {
      sweeping = false;
    }
  }

  return { readLivePagesOf, startLiveChecks, tellLiveChecks, sweepLiveChecks };
}
