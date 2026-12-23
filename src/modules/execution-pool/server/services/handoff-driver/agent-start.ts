/** Starts agents, and starts those again whose start was lost. */
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import {
  type HandoffPlannerAction,
  readsPlanFile,
  stableHandoffThreadKey,
  stageAgentAccess,
} from "@/src/modules/execution-pool";
import { hasFilesToTakeOut } from "../../../models/set-aside";
import type { DriverParts } from "./parts";
import { boundedPrompt, boundedTitle } from "./shared";

type PendingSpawnPlan = Extract<HandoffPlannerAction, { type: "spawn_threads" }>["threads"][number];

/** What the other parts and the service use of this one. */
export interface AgentStartPart {
  takeOutSetAside: (pipelineId: string) => Promise<void>;
  executeSpawnThreads: (
    pipeline: HandoffPipelineRecord,
    planned: Extract<HandoffPlannerAction, { type: "spawn_threads" }>,
  ) => Promise<void>;
  replayablePendingSpawns: (
    pipeline: HandoffPipelineRecord,
  ) => Array<{ stage: HandoffPipelineRecord["stage"]; plan: PendingSpawnPlan }>;
  replayPendingSpawns: (pipeline: HandoffPipelineRecord) => Promise<number>;
}

export function createAgentStart(run: DriverParts): AgentStartPart {
  const { handoffRepo, deps, logger, executionPoolService } = run;

  /**
   * Nothing may be checked, written or delivered while files of tasks that left the run are still in its copy.
   * The stored branch says that they are out, so a repeated call does only what is still owed.
   */
  async function takeOutSetAside(pipelineId: string): Promise<void> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null || !hasFilesToTakeOut(pipeline)) return;
    if (deps.takeOutTaskFiles === undefined) throw new Error("taking files out of a working copy is not configured");
    const setAside = [...(pipeline.setAside ?? [])];
    for (const [index, entry] of setAside.entries()) {
      if (entry.branchName !== null) continue;
      const { branchName, files } = await deps.takeOutTaskFiles(pipeline, entry);
      setAside[index] = { ...entry, branchName, files: files.slice(0, 1000) };
      handoffRepo.updatePipelineState({ pipelineId, setAside: [...setAside] });
      logger.info("takeOutSetAside", "Files of tasks that left the run are out of its copy", {
        pipelineId, runId: pipeline.runId, tasks: entry.tasks.map(task => task.nodeId), branchName, fileCount: files.length,
      });
    }
    run.publishPipelineUpdated(pipelineId);
  }

  async function executeSpawnThreads(
    pipeline: HandoffPipelineRecord,
    planned: Extract<HandoffPlannerAction, { type: "spawn_threads" }>,
    savedBefore = false,
  ): Promise<void> {
    // A reviewer belongs to the files it reads. Its chat may exist although its start was never confirmed here. A start
    // that was saved keeps its key: an older version saved it without the files, and another key would start it twice.
    const tree = planned.stage === "review_fanout" && !savedBefore
      ? handoffRepo.getPipelineById(pipeline.pipelineId)?.reviewChange?.tree : undefined;
    // The same key would bring back the ended chat, whose old answer is then read as the new one.
    const endedChats = new Map([
      ...handoffRepo.listDroppedChats(pipeline.pipelineId),
      ...handoffRepo.listStageThreads(pipeline.pipelineId)
        .filter(record => record.status !== "running").map(record => [record.stageKey, record.threadId] as const),
    ]);
    const action = {
      ...planned,
      threads: planned.threads.map(thread => {
        if (thread.threadKey !== stableHandoffThreadKey(pipeline.pipelineId, thread.stageKey)) return thread;
        const ended = endedChats.get(thread.stageKey);
        const key = thread.stageKey + (tree === undefined ? "" : ":" + tree) + (ended === undefined ? "" : ":after:" + ended);
        return { ...thread, threadKey: stableHandoffThreadKey(pipeline.pipelineId, key) };
      }),
    };
    // Journal every intent first: if a spawn throws, the not-yet-recorded threads of this
    // action are replayed exactly (same threadKey, same prompt) by the next sweep.
    for (const thread of action.threads) {
      handoffRepo.recordPendingSpawn({
        pipelineId: pipeline.pipelineId,
        stage: action.stage,
        stageKey: thread.stageKey,
        spec: {
          stage: action.stage,
          thread: {
            stageKey: thread.stageKey,
            threadKey: thread.threadKey,
            role: thread.role,
            modelRole: thread.modelRole,
            title: thread.title,
            prompt: thread.prompt,
            waveIndex: thread.waveIndex,
            nodeId: thread.nodeId,
          },
        },
      });
    }
    await takeOutSetAside(pipeline.pipelineId);
    if (readsPlanFile(action.stage, pipeline)) await deps.writePlan?.(pipeline);
    for (const thread of action.threads) {
      const outcome = await executionPoolService.spawnRoleThread({
        projectId: pipeline.projectId,
        ...(pipeline.environmentId === null ? {} : { environmentId: pipeline.environmentId }),
        ...(pipeline.parentThreadId === null ? {} : { parentThreadId: pipeline.parentThreadId }),
        role: thread.role,
        modelRole: thread.modelRole,
        threadKey: thread.threadKey,
        title: boundedTitle(thread.title),
        prompt: boundedPrompt(thread.prompt),
        access: stageAgentAccess(action.stage, thread.modelRole, pipeline),
        stage: action.stage,
        runId: pipeline.runId,
        ...(thread.nodeId === null ? {} : { nodeId: thread.nodeId }),
      });
      const stageThreadInput = {
        pipelineId: pipeline.pipelineId,
        stage: action.stage,
        stageKey: thread.stageKey,
        threadId: outcome.threadId,
        role: thread.role,
        modelRole: thread.modelRole,
        providerId: outcome.providerId ?? null,
        model: outcome.model ?? null,
        waveIndex: thread.waveIndex,
        nodeId: thread.nodeId,
      };
      const existingSameStageKey = handoffRepo
        .listStageThreads(pipeline.pipelineId)
        .find((record) => record.stageKey === thread.stageKey);
      if (existingSameStageKey === undefined) {
        handoffRepo.insertStageThreadSync(stageThreadInput);
      } else {
        handoffRepo.restartStageThreadAttempt(stageThreadInput);
      }
      handoffRepo.clearPendingSpawn(pipeline.pipelineId, thread.stageKey);
      run.publishPipelineUpdated(pipeline.pipelineId);
      logger.info("spawnStageThread", "Handoff stage thread spawned", {
        pipelineId: pipeline.pipelineId,
        runId: pipeline.runId,
        stage: action.stage,
        stageKey: thread.stageKey,
        threadId: outcome.threadId,
        reused: outcome.reused,
      });
    }
  }

  function pendingSpawnPlanFrom(spec: unknown): PendingSpawnPlan | null {
    if (spec === null || typeof spec !== "object") {
      return null;
    }
    const thread = (spec as { thread?: unknown }).thread;
    if (thread === null || typeof thread !== "object") {
      return null;
    }
    const candidate = thread as Record<string, unknown>;
    const roles: readonly string[] = ["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"];
    if (
      typeof candidate.stageKey !== "string" ||
      typeof candidate.threadKey !== "string" ||
      typeof candidate.role !== "string" ||
      !roles.includes(candidate.role) ||
      typeof candidate.modelRole !== "string" ||
      typeof candidate.title !== "string" ||
      typeof candidate.prompt !== "string"
    ) {
      return null;
    }
    return {
      stageKey: candidate.stageKey,
      threadKey: candidate.threadKey,
      role: candidate.role as PendingSpawnPlan["role"],
      modelRole: candidate.modelRole,
      title: candidate.title,
      prompt: candidate.prompt,
      waveIndex: typeof candidate.waveIndex === "number" ? candidate.waveIndex : null,
      nodeId: typeof candidate.nodeId === "string" ? candidate.nodeId : null,
    };
  }

  /**
   * Spawn intents journaled by executeSpawnThreads whose stage record was never written
   * (spawnRoleThread threw, or the process died in between). Stale intents of another stage,
   * or intents whose stage key already ran again, are dropped. Intents for a stage key in an
   * infrastructure wait stay with the wait: the wait check restarts that key itself.
   */
  function replayablePendingSpawns(
    pipeline: HandoffPipelineRecord,
  ): Array<{ stage: HandoffPipelineRecord["stage"]; plan: PendingSpawnPlan }> {
    const pending = handoffRepo.listPendingSpawns(pipeline.pipelineId);
    if (pending.length === 0) {
      return [];
    }
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const waits = pipeline.infrastructureWaits ?? {};
    const replayable: Array<{ stage: HandoffPipelineRecord["stage"]; plan: PendingSpawnPlan }> = [];
    for (const entry of pending) {
      const plan = pendingSpawnPlanFrom(entry.spec);
      const record = stageThreads.find((candidate) => candidate.stageKey === entry.stageKey);
      const superseded =
        plan === null ||
        entry.stage !== pipeline.stage ||
        (record !== undefined && (record.status === "running" || record.updatedAt > entry.createdAt));
      if (superseded) {
        handoffRepo.clearPendingSpawn(pipeline.pipelineId, entry.stageKey);
        continue;
      }
      if (waits[baseStageKeyOf(entry.stageKey)] !== undefined || waits[entry.stageKey] !== undefined) {
        continue;
      }
      replayable.push({ stage: entry.stage, plan });
    }
    return replayable;
  }

  /** Replays journaled spawn intents. Returns the number of threads started; throws on spawn failure. */
  async function replayPendingSpawns(pipeline: HandoffPipelineRecord): Promise<number> {
    if (pipeline.status !== "running") {
      return 0;
    }
    const replayable = replayablePendingSpawns(pipeline);
    if (replayable.length === 0) {
      return 0;
    }
    logger.warn("spawnRecovery", "Replaying journaled spawn intents whose stage record was never written", {
      pipelineId: pipeline.pipelineId,
      stage: pipeline.stage,
      stageKeys: replayable.map((entry) => entry.plan.stageKey),
    });
    await executeSpawnThreads(pipeline, {
      type: "spawn_threads",
      stage: pipeline.stage,
      threads: replayable.map((entry) => entry.plan),
    }, true);
    return replayable.length;
  }

  return {
    takeOutSetAside,
    executeSpawnThreads,
    replayablePendingSpawns,
    replayPendingSpawns,
  };
}
