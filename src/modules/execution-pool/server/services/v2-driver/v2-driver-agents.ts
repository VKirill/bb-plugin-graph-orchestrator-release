/**
 * The agents of a run: opening a chat or writing into the warm one of an author, asking again after a restart, and
 * reading how a chat ended. Every stage is stored before BB is asked, so no chat is ever without its stage.
 * Everything here runs inside the queue of the run.
 */
import { createHash } from "node:crypto";
import type { InspectThreadCompletionParams, ThreadCompletionSnapshot } from "@/src/modules/core-bridge/server";
import { mergeModelIdentity } from "@/src/shared/model-maker";
import { redactForOutside } from "@/src/shared/redaction";
import type { V2AgentRole, V2RunRecord, V2StageRecord } from "@/src/contracts/v2-schemas";
import {
  dependentV2Review, type V2AgentStageKind, type V2AgentStart, V2_WRITER_STAGES, v2PromptOfStart, v2ResultOfStage, type V2RunPatch,
} from "@/src/modules/execution-pool";
import { type DriverContext, errorText, isOpen, stored, type TokenUsage } from "./v2-driver-context";
import { v2ContinueSpecSchema, type V2SpawnSpec, v2SpawnSpecSchema } from "./v2-driver.dto";

const fingerprint = (text: string): string => createHash("sha256").update(text.trim()).digest("hex");

function hasWarmReply(stage: V2StageRecord, chat: ThreadCompletionSnapshot, output = chat.output): boolean {
  // A submitted form belongs to this stage, even when it must be sent back for correction.
  if (stage.result !== null || stage.formRefusals > 0) return true;
  if (chat.outputConfirmed !== undefined) return chat.outputConfirmed;
  if (typeof chat.lastActivityAt === "number" && chat.lastActivityAt < stage.createdAt) return false;
  // Without turn events only a change from a known pre-send answer is evidence. Activity is not a reply.
  const before = stage.data.outputBefore;
  return before !== undefined && !!output?.trim() && fingerprint(output) !== before;
}

const MINUTE = 60_000;
/** A chat that was written into and shows no sign of its new turn. */
const NOT_BEGUN_AFTER = 5 * MINUTE;
const STALLED_AFTER = 25 * MINUTE;
/** Without the events of a chat only its start is known, so a long turn gets much more time. */
const STALLED_WITHOUT_SIGNAL_AFTER = 120 * MINUTE;
/** An idle chat with nothing to read right after its start has most likely not begun. */
const SILENT_IDLE_GRACE = 30_000;

/** Codex brings a computer-use tool of its own, which BB cannot take away, and people work on these machines. */
const NO_DESKTOP_RULE =
  "Never operate desktop apps, windows or the screen with a computer-use tool, not even to read a file: people work on this machine.";

const PLACE_OF_ROLE: Readonly<Record<V2AgentRole, { role: V2SpawnSpec["role"]; access: V2SpawnSpec["access"]; word: string }>> = {
  planner: { role: "research-readonly", access: "explore", word: "Plan" },
  coder: { role: "code-worker", access: "change", word: "Coder" },
  critic: { role: "critic", access: "review", word: "Review" },
  "fixer-strong": { role: "code-worker", access: "change", word: "Strong fix" },
};

export interface CheckChatOptions {
  lastAssistantText?: string | null | undefined;
}

export interface AgentStages {
  /** A readiness probe can invalidate the planned step by correcting a writer or reader identity. */
  readiness(runId: string, step: V2AgentStart): Promise<"ready" | "wait" | "replan">;
  /** False while a warm chat or a new spawn is unconfirmed. */
  start(runId: string, step: V2AgentStart, patch: V2RunPatch | undefined): Promise<boolean>;
  /** Asks BB for a stage that is stored and not answered for. `isReplay`: the hub may have asked before it stopped. False while the outcome is unknown. */
  launch(runId: string, stageKey: string, isReplay: boolean): Promise<boolean>;
  /** Ends the stage when its chat has ended. True when it did. */
  check(runId: string, stageKey: string, options?: CheckChatOptions): Promise<boolean>;
  fail(runId: string, stageKey: string, reason: string): Promise<void>;
  /** Stops the chats that work for the run and marks their stages cancelled; one BB does not confirm stays as it is. */
  stopAll(runId: string): Promise<void>;
  /** Recheck provisional identities before selecting a reader or acting on a verdict. */
  backfillModels(runId: string): Promise<void>;
}

export function createAgentStages(context: DriverContext): AgentStages {
  const { logger, runs, deps, now } = context;
  const { bridge, lessons } = deps;

  function stageOfThread(runId: string, threadId: string) {
    const stage = runs.findStageByThreadId(threadId);
    return stage?.runId === runId ? stage : null;
  }

  // Every snapshot counts, including readiness, silent idle, unconfirmed stops and warm replay.
  async function inspect(runId: string, threadId: string, options: Omit<InspectThreadCompletionParams, "threadId"> = {}) {
    const chat = await bridge.inspectThreadCompletion({ threadId, ...options });
    const stage = stageOfThread(runId, threadId);
    const patch = actualModelPatch(stage, chat);
    if (stage !== null && Object.keys(patch).length > 0) context.updateStage(runId, stage.stageKey, patch);
    return { ...chat, identityChanged: patch.providerId !== undefined || patch.model !== undefined };
  }

  const isBusy = (state: string): boolean => state === "running" || state === "stopping";
  const isQuietState = (state: string): boolean => state === "idle" || state === "failed" || state === "archived";

  async function readiness(runId: string, step: V2AgentStart): Promise<"ready" | "wait" | "replan"> {
    // A stage that was given up on may have left a chat that still writes.
    const left = new Set(runs.listStages(runId)
      .filter((stage) => stage.status === "failed" || stage.status === "cancelled")
      .flatMap(({ threadId }) => threadId ?? []));
    for (const threadId of left) {
      const chat = await inspect(runId, threadId, { stopIfActive: true });
      if (!isQuietState(chat.state) && chat.stopConfirmed !== true) {
        logger.warn("isQuiet", "[FIX:verify-v2-unknown-writer-state] An earlier chat of the run is not confirmed quiet; the next step waits", {
          runId, threadId, stageKey: step.stageKey, state: chat.state, stopConfirmed: chat.stopConfirmed ?? null,
        });
        return "wait";
      }
      if (chat.identityChanged) return "replan";
    }
    if (step.way === "continue" && step.threadId !== null) {
      const warm = await inspect(runId, step.threadId);
      if (!isQuietState(warm.state)) {
        logger.warn("isQuiet", "[FIX:verify-v2-unknown-writer-state] The warm chat is not confirmed quiet; the next step waits", {
          runId, threadId: step.threadId, stageKey: step.stageKey, state: warm.state,
        });
        return "wait";
      }
      if (warm.identityChanged) return "replan";
    }
    return "ready";
  }

  function spawnSpec(run: V2RunRecord, step: V2AgentStart, prompt: string): V2SpawnSpec {
    const place = PLACE_OF_ROLE[step.role];
    const model = step.model;
    return v2SpawnSpecSchema.parse({
      threadKey: "go2:" + run.runId + ":" + step.stageKey,
      role: place.role,
      title: place.word + ": " + run.title.slice(0, 80) + (step.sliceId === null ? "" : " [" + step.sliceId + "]"),
      prompt: model?.providerId.toLowerCase().includes("codex") === true ? NO_DESKTOP_RULE + "\n" + prompt : prompt,
      projectId: run.projectId,
      ...(run.environmentId === null ? {} : { environmentId: run.environmentId }),
      ...(run.parentThreadId === null ? {} : { parentThreadId: run.parentThreadId }),
      ...(model === null ? {} : {
        providerId: model.providerId, model: model.model,
        ...(model.reasoningLevel === undefined ? {} : { reasoningLevel: model.reasoningLevel }),
        ...(model.serviceTier === undefined ? {} : { serviceTier: model.serviceTier }),
      }),
      // A reader without the change in a file needs a shell to see it.
      access: place.access === "review" && run.reviewChange === null ? "explore" : place.access,
      extraMetadata: { v2RunId: run.runId, v2StageKey: step.stageKey, v2Stage: step.kind },
    });
  }

  async function start(runId: string, step: V2AgentStart, patch: V2RunPatch | undefined): Promise<boolean> {
    const current = runs.getRun(runId);
    if (current === null) return false;
    const storedPatch = patch === undefined ? undefined : context.storedPatch(current, patch);
    const run = { ...current, ...storedPatch } as V2RunRecord;
    const known = lessons.listForCoders(run.projectId, run.sectionKey);

    let way = step.way;
    let outputBefore: string | undefined;
    let tokensBefore: { total: number; cacheRead: number; output: number } | null = null;
    if (way === "continue" && step.threadId !== null) {
      const chat = await inspect(runId, step.threadId);
      if (!isQuietState(chat.state)) {
        logger.warn("warmWait", "[FIX:verify-v2-unknown-writer-state] The warm chat is not confirmed quiet; refusing to open a second writer", {
          runId, stageKey: step.stageKey, threadId: step.threadId, state: chat.state,
        });
        return false;
      }
      // The final pre-send read is also evidence. Let advance plan again without journalling or spending the round.
      if (chat.identityChanged) return true;
      if (chat.state !== "idle") {
        logger.warn("warmFallback", "The warm chat cannot take more work; a new chat is opened", {
          runId, stageKey: step.stageKey, threadId: step.threadId, state: chat.state,
        });
        way = "spawn";
      } else if (chat.output?.trim()) {
        outputBefore = fingerprint(chat.output);
      }
      if (chat.tokenUsage !== undefined) {
        const { totalTokens, cacheReadTokens, outputTokens } = chat.tokenUsage;
        tokensBefore = { total: totalTokens, cacheRead: cacheReadTokens, output: outputTokens };
      }
    }
    const fresh: V2AgentStart = way === step.way ? step
      : { ...step, way: "spawn", threadId: null, purpose: step.purpose === "correct" ? "work" : step.purpose };
    const spawn = spawnSpec(run, fresh, v2PromptOfStart(run, { ...fresh, way: "spawn", threadId: null }, known));
    const spec = way === "spawn" ? spawn : v2ContinueSpecSchema.parse({
      threadId: step.threadId, text: v2PromptOfStart(run, step, known), metadata: spawn.extraMetadata, spawn,
    });
    const data = {
      round: step.round,
      ...(step.tree === null ? {} : { tree: step.tree }),
      ...(step.kind === "review" ? { incrementalFromTree: run.reviewChange?.incrementalFromTree ?? null } : {}),
      ...(way === "continue" ? { tokensBefore, outputBefore } : {}),
    };
    // The readiness polls may have corrected the planner's snapshot, including clearing a stale model.
    const warm = way === "continue" && step.threadId !== null ? stageOfThread(runId, step.threadId) : null;
    const initialIdentity = warm ?? (way === "continue" ? step.chatModel : null)
      ?? { providerId: spawn.providerId ?? null, model: spawn.model ?? null };
    runs.journalStage({
      runId, stageKey: step.stageKey, stage: step.kind, sliceId: step.sliceId, role: step.role,
      threadId: way === "continue" ? step.threadId : null,
      providerId: initialIdentity.providerId, model: initialIdentity.model,
      status: "pending_spawn", pendingSpawn: { way, spec, requestedAt: now() }, data,
    }, storedPatch);
    logger.debug("agentStart", way === "continue" ? "Warm chat is reused" : "A fresh chat is opened", {
      runId, stageKey: step.stageKey, way, role: step.role, sliceId: step.sliceId, round: step.round,
      buildFixCount: run.buildFixCount, buildFixAttempts: run.data.budgets?.buildFixAttempts, reviewRound: run.reviewRound + "/2",
      model: initialIdentity.providerId === null && initialIdentity.model === null
        ? null
        : String(initialIdentity.providerId ?? "") + "/" + String(initialIdentity.model ?? ""),
    });
    return launch(runId, step.stageKey, false);
  }

  const actualModelPatch = (
    stage: V2StageRecord | null,
    actual?: { providerId?: string | null | undefined; model?: string | null | undefined },
  ): Partial<Pick<V2StageRecord, "providerId" | "model" | "data">> => {
    if (stage === null || actual === undefined) return {};
    const { patch, clearedStaleModel, clearedStaleProvider } = mergeModelIdentity(stage, actual);
    const modelObserved = !!actual.model?.trim() || (!clearedStaleModel && stage.data.modelObserved === true);
    const observationChanged = modelObserved !== (stage.data.modelObserved === true);
    if (observationChanged || patch.providerId !== undefined || patch.model !== undefined) {
      const changed = (patch.providerId !== undefined && stage.providerId !== null) ||
        (patch.model !== undefined && stage.model !== null);
      logger[changed ? "warn" : "debug"]("actualModel", "[FIX:verify-v2-actual-model-independence] Using the model reported by BB", {
        runId: stage.runId,
        stageKey: stage.stageKey,
        previousProviderId: stage.providerId,
        previousModel: stage.model,
        clearedStaleModel,
        clearedStaleProvider,
        modelObserved,
        ...patch,
      });
    }
    return observationChanged ? { ...patch, data: { ...stage.data, modelObserved } } : patch;
  };

  const markRunning = (
    runId: string,
    stageKey: string,
    threadId: string | null,
    actual?: { providerId?: string | null | undefined; model?: string | null | undefined },
  ): void => {
    const patch = actualModelPatch(runs.getStage(runId, stageKey), actual);
    context.updateStage(runId, stageKey, { status: "running", threadId, pendingSpawn: null, ...patch });
  };

  const spawnTag = "[FIX:verify-v2-spawn-ack-loss-concurrent-writers]";

  /** Only null proves absence. An inconclusive lookup must leave the journal open. */
  async function recoverSpawn(stage: V2StageRecord, spec: V2SpawnSpec): Promise<string | null | undefined> {
    const { runId, stageKey } = stage;
    logger.debug("recoverSpawn", spawnTag + " Looking up the journalled chat", { runId, stageKey, threadKey: spec.threadKey });
    try {
      if (!bridge.recoverRoleThread) throw new Error("Chat lookup unavailable");
      const threadId = await bridge.recoverRoleThread(spec);
      if (threadId !== null) markRunning(runId, stageKey, threadId);
      logger.debug("recoverSpawn", spawnTag + " Chat lookup complete", { runId, stageKey, threadId });
      return threadId;
    } catch (error) {
      logger.warn("recoverSpawn", spawnTag + " Cannot confirm the chat; keeping its key for retry", {
        runId, stageKey, error: errorText(error),
      });
      return undefined;
    }
  }

  /** Replayed or refused sends bypass planning. Only reconsider a turn known not to have started. */
  async function repairRevoked(stage: V2StageRecord): Promise<boolean> {
    if (stage.stage !== "review_fix" && stage.stage !== "strong_fix") return false;
    const { runId, stageKey } = stage;
    // readWarm has already attributed the pending chat's snapshot to its preceding turn.
    await backfillModels(runId, stage.threadId);
    const run = runs.getRun(runId);
    if (run && !dependentV2Review(runs.listStages(runId), run.reviewChange)) return false;
    logger.warn("repairRevoked", "Late author evidence invalidated the repair before dispatch", { runId, stageKey });
    context.updateStage(runId, stageKey, { threadId: null, providerId: null, model: null });
    context.endStage(runId, stageKey, { status: "cancelled", summary: "The review is no longer independent." });
    return true;
  }

  async function spawn(stage: V2StageRecord, spec: V2SpawnSpec): Promise<boolean> {
    const { runId, stageKey } = stage;
    let failure = "";
    for (let tries = 1; tries <= 2; tries += 1) {
      let answer;
      try {
        answer = await bridge.spawnRoleThread(spec);
      } catch (error) {
        failure = errorText(error);
        logger.warn("spawn", spawnTag + " BB did not confirm the spawn", {
          runId, stageKey, tries, error: failure,
        });
        // A lost reply can hide a live writer. Check before both a same-key retry and a new stage.
        const recovered = await recoverSpawn(stage, spec);
        if (recovered !== null) return recovered !== undefined;
        if (await repairRevoked(stage)) return true;
        continue;
      }
      markRunning(runId, stageKey, answer.threadId, { providerId: answer.providerId, model: answer.model });
      logger.debug("spawned", "The chat of the stage is open", {
        runId, stageKey, threadId: answer.threadId, reused: answer.reused,
        providerId: answer.providerId ?? null, model: answer.model ?? null,
      });
      return true;
    }
    context.endStage(runId, stageKey, { status: "failed", summary: stored("The agent could not be started: " + failure) });
    return true;
  }

  async function launch(runId: string, stageKey: string, isReplay: boolean): Promise<boolean> {
    const stage = runs.getStage(runId, stageKey);
    const pending = stage?.pendingSpawn;
    if (stage === null || stage === undefined || pending === null || pending === undefined) return false;
    if (pending.way === "spawn") {
      const spec = v2SpawnSpecSchema.parse(pending.spec);
      if (isReplay) {
        const recovered = await recoverSpawn(stage, spec);
        if (recovered !== null) return recovered !== undefined;
        if (await repairRevoked(stage)) return true;
      }
      return spawn(stage, spec);
    }
    const spec = v2ContinueSpecSchema.parse(pending.spec);
    const readWarm = async (): Promise<"begun" | "unknown" | "not_begun"> => {
      const chat = await inspect(runId, spec.threadId);
      // Activity can prevent a duplicate send, but only check() can accept a completed reply.
      if (isBusy(chat.state) || (chat.state === "idle" && (
        (chat.lastActivityAt ?? 0) >= stage.createdAt || hasWarmReply(stage, chat)
      ))) return "begun";
      if (!isQuietState(chat.state)) return "unknown";
      // The pending row owns the thread lookup, but BB has not begun that turn. Its snapshot belongs
      // to the preceding turn, including partial observations made while the outcome was unknown.
      const stages = runs.listStages(runId);
      const previous = stages.filter(s => s.threadId === spec.threadId && s.stageKey !== stageKey).at(-1);
      const observed = stages.find(s => s.stageKey === stageKey);
      if (previous && observed) {
        const patch = actualModelPatch(previous, {
          providerId: observed.providerId, model: observed.data.modelObserved ? observed.model : null,
        });
        if (Object.keys(patch).length > 0) context.updateStage(runId, previous.stageKey, patch);
      }
      return "not_begun";
    };
    let warm = isReplay ? await readWarm() : "not_begun";
    if (isReplay && warm === "not_begun" && await repairRevoked(stage)) return true;
    if (warm === "unknown") {
      logger.warn("warmWait", "[FIX:verify-v2-unknown-writer-state] Warm chat state is unknown on replay; waiting before spawning a replacement", {
        runId, stageKey, threadId: spec.threadId,
      });
      return false;
    }
    if (warm === "not_begun") {
      const sent = await bridge.continueThread({ threadId: spec.threadId, text: spec.text, metadata: spec.metadata }).catch((error: unknown) => {
        logger.warn("warmContinue", "The message to the warm chat failed", { runId, stageKey, error: errorText(error) });
        return false;
      });
      // A call that failed may have arrived all the same, and then a second writer must not be opened.
      warm = sent ? "begun" : await readWarm();
    }
    if (warm === "begun") {
      markRunning(runId, stageKey, spec.threadId);
      return true;
    }
    if (warm === "unknown") {
      logger.warn("warmWait", "[FIX:verify-v2-unknown-writer-state] Warm chat state is unknown after continue failed; refusing fallback spawn", {
        runId, stageKey, threadId: spec.threadId,
      });
      return false;
    }
    if (await repairRevoked(stage)) return true;
    logger.warn("warmFallback", "The warm chat did not take the message; a new chat is opened", { runId, stageKey, threadId: spec.threadId });
    const { tokensBefore: _ofTheOldChat, outputBefore: _oldOutput, modelObserved: _oldModel, ...data } = stage.data;
    const fallbackStage = context.updateStage(runId, stageKey, {
      threadId: null,
      providerId: spec.spawn.providerId ?? null,
      model: spec.spawn.model ?? null,
      data,
      pendingSpawn: { way: "spawn", spec: spec.spawn, requestedAt: now() },
    }) ?? stage;
    return spawn(fallbackStage, spec.spawn);
  }

  // A correction has its own stage key and refusal count. Include the unresolved attempts even after a restart.
  function needsCorrectedForm(stage: V2StageRecord): boolean {
    if (stage.formRefusals > 0) return true;
    const history = runs.listStages(stage.runId);
    for (let i = history.findIndex(s => s.stageKey === stage.stageKey) - 1; i >= 0; i--) {
      const prior = history[i]!;
      if (prior.stage !== stage.stage || prior.sliceId !== stage.sliceId ||
          (prior.data.round ?? 0) !== (stage.data.round ?? 0) || prior.verdict !== null) break;
      if (prior.formRefusals > 0) return true;
    }
    return false;
  }

  function finish(
    run: V2RunRecord,
    stage: V2StageRecord,
    output: string | null,
    usage: TokenUsage | undefined,
  ): void {
    const kind = stage.stage as V2AgentStageKind;
    const awaitingForm = stage.result === null && needsCorrectedForm(stage);
    const { result, from } = v2ResultOfStage({
      kind, sliceIds: run.slices.map(({ id }) => id), form: stage.result, finalText: awaitingForm ? null : output,
    });
    logger.debug("agentResult", "[FIX:verify-v2-unredacted-agent-context] Checked the agent reply for storage", {
      runId: run.runId, stageKey: stage.stageKey, from, awaitingForm, verdict: result?.status ?? null,
    });
    context.endStage(run.runId, stage.stageKey, {
      status: "completed",
      verdict: result?.status ?? null,
      summary: stored(result?.summary ?? (awaitingForm || output === null ? "The agent ended without a result." : redactForOutside(output).slice(-1500))),
      result: result === null ? null : {
        ...result,
        summary: stored(result.summary),
        ...(result.ownerNeed === undefined ? {} : { ownerNeed: stored(result.ownerNeed, 1000) }),
      },
      usage,
    });
  }

  function endFailed(runId: string, stageKey: string, reason: string): void {
    context.endStage(runId, stageKey, { status: "failed", summary: stored(reason) });
  }

  async function fail(runId: string, stageKey: string, reason: string): Promise<void> {
    const stage = runs.getStage(runId, stageKey);
    if (stage?.threadId) await inspect(runId, stage.threadId).catch((error: unknown) => {
      logger.debug("failedChat", "No model snapshot for the failed chat yet", { runId, stageKey, error: errorText(error) });
    });
    endFailed(runId, stageKey, reason);
  }

  async function check(runId: string, stageKey: string, options: CheckChatOptions = {}): Promise<boolean> {
    const run = runs.getRun(runId);
    const stage = runs.getStage(runId, stageKey);
    if (run === null || stage === null || stage.status !== "running" || stage.threadId === null) return false;
    const isWarm = stage.data.tokensBefore !== undefined;
    const chat = await inspect(runId, stage.threadId, stage.result === null ? {
      replyAfterMs: stage.createdAt, lastAssistantText: options.lastAssistantText ?? null,
    } : {});
    const age = now() - stage.createdAt;
    const lastActivityAt = chat.lastActivityAt ?? null;
    if (chat.state === "failed" || chat.state === "archived") {
      endFailed(runId, stageKey, chat.error ?? "The chat of the agent was " + chat.state + ".");
      return true;
    }
    if (chat.state === "idle") {
      // Even a new chat can expose partial text after interruption, including in the idle event.
      const output = chat.outputConfirmed === undefined
        ? chat.output ?? options.lastAssistantText ?? null
        : chat.outputConfirmed ? chat.output : null;
      if (!isWarm && chat.outputConfirmed === false) {
        logger.debug("freshReply", "Ignoring unconfirmed text from the first turn", {
          runId, stageKey, age, activitySignal: chat.activitySignal,
        });
      }
      if (isWarm) {
        const fresh = hasWarmReply(stage, chat, output);
        const tag = "[FIX:verify-v2-stale-warm-result]";
        logger.debug("warmReply", tag + " Checked the reply against the new turn", {
          runId, stageKey, createdAt: stage.createdAt, lastActivityAt, outputConfirmed: chat.outputConfirmed, fresh,
        });
        if (!fresh) {
          if (age <= NOT_BEGUN_AFTER) return false;
          logger.warn("warmReply", tag + " No confirmed reply before timeout", { runId, stageKey, age });
          await inspect(runId, stage.threadId, { stopIfActive: true });
          endFailed(runId, stageKey, "The warm chat did not confirm a reply to the new step.");
          return true;
        }
      }
      if (output === null && stage.result === null && age < SILENT_IDLE_GRACE) return false;
      finish(run, stage, output, chat.tokenUsage);
      return true;
    }
    if (chat.state !== "running") return false;
    const since = Math.max(lastActivityAt ?? stage.createdAt, stage.createdAt);
    const limit = chat.activitySignal === "thread-events" ? STALLED_AFTER : STALLED_WITHOUT_SIGNAL_AFTER;
    if (now() - since <= limit) return false;
    const stopped = await inspect(runId, stage.threadId, {
      stopIfActive: true, ...(lastActivityAt === null ? {} : { stopIfLastActivityAtOrBeforeMs: lastActivityAt }),
    });
    logger.warn("stalled", "A silent chat was asked to stop", {
      runId, stageKey, threadId: stage.threadId, silentMs: now() - since, stopConfirmed: stopped.stopConfirmed === true,
    });
    if (stopped.stopConfirmed !== true) return false;
    endFailed(runId, stageKey, "The agent was silent for " + String(Math.round((now() - since) / MINUTE)) + " minutes and was stopped.");
    return true;
  }

  async function stopAll(runId: string): Promise<void> {
    for (const stage of runs.listStages(runId)) {
      if (!isOpen(stage) || stage.stage === "stage0" || stage.stage === "delivery") continue;
      let threadId = stage.threadId;
      if (threadId === null && stage.status === "pending_spawn") {
        if (stage.pendingSpawn?.way !== "spawn") continue;
        const recovered = await recoverSpawn(stage, v2SpawnSpecSchema.parse(stage.pendingSpawn.spec));
        if (recovered === undefined) continue;
        threadId = recovered;
      }
      if (threadId !== null) {
        const chat = await inspect(runId, threadId, { stopIfActive: true });
        // A chat that had finished on its own keeps its result.
        if (chat.state === "idle" && chat.stopAttempted !== true && await check(runId, stage.stageKey)) continue;
        if (!isQuietState(chat.state) && chat.stopConfirmed !== true) {
          logger.warn("stopAll", "[FIX:verify-v2-unknown-writer-state] BB did not confirm the stop; the stage stays open", {
            runId, stageKey: stage.stageKey, state: chat.state, stopConfirmed: chat.stopConfirmed ?? null,
          });
          continue;
        }
      }
      context.endStage(runId, stage.stageKey, { status: "cancelled", summary: "Stopped by the owner." });
    }
  }

  async function backfillModels(runId: string, alreadyRead: string | null = null): Promise<void> {
    const stages = runs.listStages(runId);
    const last = stages.at(-1);
    // Even the first verdict can arrive after BB corrected a previously confirmed author on another slice.
    const revalidate = last?.stage === "review" || last?.stage === "delivery" || (last?.data.round ?? 0) > 0;
    logger.debug("backfillModels", "Checking identities before the next decision", { runId, stageKey: last?.stageKey, revalidate });
    const seen = new Set<string>();
    if (alreadyRead !== null) seen.add(alreadyRead);
    for (const stage of stages.reverse()) {
      // A reused chat now describes its latest turn, not its earlier authors.
      if (stage.threadId === null || seen.has(stage.threadId)) continue;
      seen.add(stage.threadId);
      const decidingReview = stage.stage === "review" && (stage.verdict === "pass" || stage.verdict === "fail");
      if (!V2_WRITER_STAGES.has(stage.stage) && !decidingReview) continue;
      if (!revalidate && stage.data.modelObserved && stage.model !== null && stage.providerId !== null) continue;
      await inspect(runId, stage.threadId).catch((error: unknown) => {
        logger.debug("backfillModels", "No new model snapshot", { runId, stageKey: stage.stageKey, error: errorText(error) });
      });
    }
  }

  return { readiness, start, launch, check, fail, stopAll, backfillModels };
}
