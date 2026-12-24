/** Starts agents, and starts those again whose start was lost. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import {
  type HandoffPlannerAction,
  measureStagePromptSections,
  readsPlanFile,
  stableHandoffThreadKey,
  stageAgentAccess,
} from "@/src/modules/execution-pool";
import { STAGE_FORM_VERSION } from "@/src/contracts/stage-result-schemas";
import { independentReader, JUDGING_ROLES, makerOfModel, type RoleModel } from "@/src/shared/model-maker";
import { authorsUnderReview, READERS_OF_CODE } from "../../../models/independent-review";
import { sectionOfRun } from "../../../models/project-notes";
import { findAuthorChat, OWN_WORK_NOTE } from "../../../models/repair-in-own-chat";
import { hasFilesToTakeOut } from "../../../models/set-aside";
import type { DriverParts } from "./parts";
import { boundedPrompt, boundedTitle, normalizeError } from "./shared";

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
  /** Stops agents whose work is no longer wanted. True once BB has confirmed that none of them still works. */
  stopAgents: (records: readonly HandoffStageThreadRecord[]) => Promise<boolean>;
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

  /**
   * Agents that only read a finished change get a folder of their own. Whoever has to start the product, as the visual
   * reviewer does, needs the run's copy with its dependencies. The planner knows only that one, so the task is told the
   * other place here.
   */
  async function placesOfAgents(
    pipelineId: string,
    action: Extract<HandoffPlannerAction, { type: "spawn_threads" }>,
  ): Promise<(modelRole: string) => { environmentId: string | null; told: (prompt: string) => string }> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    const root = pipeline?.workspaceRoot ?? null;
    const onlyReads = (modelRole: string): boolean => pipeline !== null && stageAgentAccess(action.stage, modelRole, pipeline) === "review";
    const copy = pipeline !== null && root !== null && action.threads.some(({ modelRole }) => onlyReads(modelRole))
      ? await deps.openReadingCopy?.(pipeline) ?? null : null;
    return (modelRole) => copy === null || !onlyReads(modelRole)
      ? { environmentId: pipeline?.environmentId ?? null, told: (prompt) => prompt }
      : { environmentId: copy.environmentId, told: (prompt) => prompt.replaceAll(root!, copy.workspacePath) };
  }

  /** Gives a repair to the chat that wrote the card. False when it needs an agent of its own. */
  async function repairInOwnChat(pipelineId: string, thread: PendingSpawnPlan): Promise<boolean> {
    const records = handoffRepo.listStageThreads(pipelineId);
    if (run.coreBridgeService.continueThread === undefined || records.some(({ stageKey }) => stageKey === thread.stageKey)) return false;
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    const wanted = pipeline === null ? null : await deps.resolveRoleModel?.(thread.modelRole, sectionOfRun(pipeline)) ?? null;
    const found = findAuthorChat(thread, records, wanted);
    const context = { pipelineId, stageKey: thread.stageKey, modelRole: thread.modelRole };
    logger.debug("warmRepair", "Looked for the chat of the author", {
      ...context, threadId: found.chat?.threadId ?? null, skipReason: found.skipped, wanted,
    });
    const author = found.chat;
    if (author === null) {
      if (thread.modelRole === "fixer-strong") {
        logger.info("warmRepair", "A cold chat of the stronger model takes the repair", { ...context, skipReason: found.skipped });
      }
      return false;
    }
    // Written down first: a server that stops in between must not send the task a second time. A chat that never got it
    // is replaced by the sweep.
    const { createdAt } = handoffRepo.handChatOver(author.threadId, {
      pipelineId, stage: "fixer", stageKey: thread.stageKey, threadId: author.threadId, role: thread.role, modelRole: thread.modelRole,
      providerId: author.providerId, model: author.model, waveIndex: thread.waveIndex, nodeId: thread.nodeId,
    });
    const warmPrompt = boundedPrompt(OWN_WORK_NOTE + "\n\n" + thread.prompt);
    logger.debug("promptBudget", "[FIX] [HandoffPrompts.build] Warm repair prompt sizes", {
      pipelineId, stage: "fixer", stageKey: thread.stageKey, ...measureStagePromptSections(warmPrompt),
    });
    const taken = await run.coreBridgeService.continueThread({
      threadId: author.threadId, text: warmPrompt, metadata: { stage: "fixer" },
    });
    if (!taken) {
      // Only the chat itself can tell whether the task or just the answer to it was lost.
      const chat = await run.coreBridgeService.inspectThreadCompletion?.({ threadId: author.threadId }).catch(() => undefined);
      const hasNotBegun = chat !== undefined && (chat.state === "archived" || chat.state === "failed" ||
        (chat.state === "idle" && (chat.lastActivityAt ?? 0) < createdAt));
      if (hasNotBegun) {
        handoffRepo.takeChatBack(author.threadId, thread.stageKey);
        logger.debug("warmRepair", "The author's chat did not take the repair", { ...context, threadId: author.threadId, skipReason: "continue_failed" });
        return false;
      }
    }
    handoffRepo.clearPendingSpawn(pipelineId, thread.stageKey);
    run.publishPipelineUpdated(pipelineId);
    logger.info("warmRepair", "The author repairs in the warm chat", { ...context, threadId: author.threadId, providerId: author.providerId, model: author.model });
    return true;
  }

  async function stopAgents(records: readonly HandoffStageThreadRecord[]): Promise<boolean> {
    const working = records.filter(({ status, role }) => status === "running" && role !== "host");
    const ended = await Promise.all(working.map(async ({ pipelineId, stageKey, threadId }) => {
      try {
        const answer = await run.coreBridgeService.inspectThreadCompletion?.({ threadId, stopIfActive: true });
        if (answer !== undefined && ["idle", "failed", "archived"].includes(answer.state)) return true;
        logger.warn("stopAgents", "BB did not confirm that an agent stopped", { pipelineId, stageKey, threadId, state: answer?.state ?? "unknown" });
      } catch (error) {
        logger.warn("stopAgents", "An agent could not be stopped", { pipelineId, stageKey, threadId, error: normalizeError(error) });
      }
      return false;
    }));
    return ended.every(Boolean);
  }

  /** Another model for a reader of code whose own maker wrote the change, or null to keep the owner's choice. */
  async function independentReaderFor(pipelineId: string, modelRole: string): Promise<RoleModel | null> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (!READERS_OF_CODE.has(modelRole) || deps.resolveRoleModel === undefined || pipeline === null) return null;
    const section = sectionOfRun(pipeline);
    const own = await deps.resolveRoleModel(modelRole, section);
    if (own === null) return null;
    const authors = authorsUnderReview(pipeline, handoffRepo.listStageThreads(pipelineId));
    const judges = await Promise.all(JUDGING_ROLES.map((role) => deps.resolveRoleModel!(role, section)));
    const reader = independentReader(own, judges.flatMap((judge) => judge ?? []), authors);
    if (reader === null) {
      logger.warn("independentReader", "Every judge in the settings is trained by the maker of the coder", { pipelineId, modelRole, authors });
    }
    logReaderFlip(pipeline, modelRole, reader ?? own, authors);
    return reader === own ? null : reader;
  }

  /** Says when a later round is read by another company than the round before, as after the stronger repair. */
  function logReaderFlip(pipeline: HandoffPipelineRecord, modelRole: string, reader: RoleModel, authors: readonly string[]): void {
    const round = "r" + String(pipeline.fixRound);
    const before = handoffRepo.listStageThreads(pipeline.pipelineId)
      .filter(record => record.stage === "review_fanout" && record.modelRole === modelRole && record.stageKey.split(":")[1] !== round)
      .at(-1);
    if (before === undefined) return;
    const from = makerOfModel(before.providerId, before.model);
    const to = makerOfModel(reader.providerId, reader.model);
    if (from === null || from === to) return;
    logger.info("independentReader", "[ModelChoice.resolve] Another company reads this round than the one before", {
      pipelineId: pipeline.pipelineId, modelRole, round: pipeline.fixRound, from, to, providerId: reader.providerId, model: reader.model, authors,
    });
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
    // The form a chat began with is known only by the start that may have made it. An older version wrote none down.
    const saved = new Map(handoffRepo.listPendingSpawns(pipeline.pipelineId).map(({ stageKey, spec }) => [stageKey, formVersionIn(spec)]));
    const formVersionOf = (stageKey: string): number | null => saved.has(stageKey) ? saved.get(stageKey)! : STAGE_FORM_VERSION;
    // Journal every intent first: if a spawn throws, the not-yet-recorded threads of this
    // action are replayed exactly (same threadKey, same prompt) by the next sweep.
    for (const thread of action.threads) {
      handoffRepo.recordPendingSpawn({
        pipelineId: pipeline.pipelineId,
        stage: action.stage,
        stageKey: thread.stageKey,
        spec: {
          stage: action.stage,
          formVersion: formVersionOf(thread.stageKey),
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
    const placeOf = await placesOfAgents(pipeline.pipelineId, action);
    const chatAbove = pipeline.parentThreadId ?? deps.chatOfPlan?.(pipeline) ?? null;
    for (const thread of action.threads) {
      // A start that was saved may have reached BB under its key, so it is asked for under that key again.
      if (action.stage === "fixer" && !savedBefore && await repairInOwnChat(pipeline.pipelineId, thread)) continue;
      const place = placeOf(thread.modelRole);
      const reader = action.stage === "review_fanout" ? await independentReaderFor(pipeline.pipelineId, thread.modelRole) : null;
      const prompt = boundedPrompt(place.told(thread.prompt));
      logger.debug("promptBudget", "[FIX] [HandoffPrompts.build] Stage prompt sizes", {
        pipelineId: pipeline.pipelineId, stage: action.stage, stageKey: thread.stageKey, ...measureStagePromptSections(prompt),
      });
      const outcome = await executionPoolService.spawnRoleThread({
        ...(reader === null ? {} : {
          providerId: reader.providerId, model: reader.model,
          ...(reader.reasoningLevel === undefined ? {} : { reasoningLevel: reader.reasoningLevel }),
          ...(reader.serviceTier === undefined ? {} : { serviceTier: reader.serviceTier }),
        }),
        section: sectionOfRun(pipeline),
        ...(place.environmentId === null ? {} : { environmentId: place.environmentId }),
        ...(chatAbove === null ? {} : { parentThreadId: chatAbove }),
        role: thread.role,
        modelRole: thread.modelRole,
        threadKey: thread.threadKey,
        title: boundedTitle(thread.title),
        prompt,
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
        // Its chat was there already: a start whose confirmation was lost, maybe before an update.
        ...(outcome.reused ? { formVersion: formVersionOf(thread.stageKey) } : {}),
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

  function formVersionIn(spec: unknown): number | null {
    const version = (spec as { formVersion?: unknown } | null)?.formVersion;
    return typeof version === "number" ? version : null;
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
    stopAgents,
  };
}
