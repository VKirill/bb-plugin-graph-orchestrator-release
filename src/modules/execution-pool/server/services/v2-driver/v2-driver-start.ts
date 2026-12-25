/**
 * A new run: the owner gate, the one place it works in, the settings of its section and its own copy of the project.
 * A run that cannot be placed for certain is refused; no other folder or machine is taken instead.
 */
import {
  type V2ControlSource, type V2RunActionOutput, type V2StartRunInput, v2StartRunInputSchema,
} from "@/src/contracts/v2-schemas";
import { decideV2Start, recordSpentOwnerGrant } from "@/src/modules/execution-pool";
import { comparableFolder, keyOfSection } from "@/src/shared/sections";
import { type DriverContext, errorText } from "./v2-driver-context";

type PlaceOfRun =
  | { found: true; environmentId: string | null; workspaceRoot: string; hostId: string }
  | { found: false; problem: string };

const NO_PROJECT_FOLDER =
  "The folder of the project and its machine are not known. Start from a chat of that folder, or name workspaceRoot and hostId.";

function nonEmpty(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function holds(outer: string, inner: string): boolean {
  const out = comparableFolder(outer);
  const inn = comparableFolder(inner);
  return inn === out || inn.startsWith(out + "/");
}

const isHumanSource = (source: V2ControlSource): boolean =>
  source === "ui_owner_click" || source === "cli_owner_confirmed";

/** Best-effort timestamp of the latest owner message in a chat, regardless of caller source. */
export async function readLatestOwnerMessageAt(
  context: DriverContext,
  threadId: string | null,
  requiredText?: string,
): Promise<number | null> {
  if (threadId === null || typeof context.deps.bridge.readOwnerWords !== "function") return null;
  const words = await context.deps.bridge.readOwnerWords({ threadId }).catch((error: unknown) => {
    context.logger.warn("ownerGate", "The messages of the owner could not be read", { threadId, error: errorText(error) });
    return null;
  });
  const latest = requiredText === undefined ? words?.find((word) => word.at !== null) : words?.[0];
  // Only the owner's own chat message counts, not a quoted answer supplied by an agent.
  if (requiredText !== undefined && (latest?.asked !== undefined || latest?.text.trim() !== requiredText)) return null;
  const at = latest?.at ?? null;
  context.logger.debug("ownerGate", "The latest message of the owner", { threadId, ownerMessageAt: at });
  return at;
}

/** When the owner last wrote in a chat; null when there is no such message or this BB cannot say. */
export async function ownerMessageAt(context: DriverContext, source: V2ControlSource, threadId: string | null): Promise<number | null> {
  // A press of the owner counts by itself, so nothing has to be read for it.
  if (threadId === null || isHumanSource(source)) return null;
  return readLatestOwnerMessageAt(context, threadId);
}

/** Machine, folder and environment name one place, so they are taken together from one source. */
async function placeOfRun(context: DriverContext, input: V2StartRunInput): Promise<PlaceOfRun> {
  const { bridge } = context.deps;
  const folder = nonEmpty(input.workspaceRoot);
  const hostId = nonEmpty(input.hostId);
  const environmentId = nonEmpty(input.environmentId);
  const threadId = nonEmpty(input.threadId);

  context.logger.debug("placeOfRun", "[FIX:verify-v2-workspace-identity] Resolving run workspace place", {
    projectId: input.projectId, environmentId, threadId, workspaceRoot: folder, hostId,
  });

  const fits = (place: { workspaceRoot: string; hostId: string }): boolean =>
    (hostId === null || hostId === place.hostId) && (folder === null || holds(place.workspaceRoot, folder));
  const ofOtherProject = (owner: string | null | undefined): boolean =>
    typeof owner === "string" && owner.trim() !== "" && owner !== input.projectId;
  const ask = async <T>(what: string, question: () => Promise<T>): Promise<T | null> => {
    try {
      return await question() ?? null;
    } catch (error) {
      context.logger.warn("placeOfRun", what + " could not be asked for its place", { projectId: input.projectId, error: errorText(error) });
      return null;
    }
  };
  const found = (source: string, place: { environmentId: string | null; workspaceRoot: string; hostId: string }): PlaceOfRun => {
    context.logger.debug("placeOfRun", "[FIX:verify-v2-workspace-identity] Resolved run workspace place", {
      projectId: input.projectId, source, ...place,
    });
    return { found: true, ...place };
  };
  const missing = (reason: string, problem: string): PlaceOfRun => {
    context.logger.warn("placeOfRun", "[FIX:verify-v2-workspace-identity] Refused run workspace place", {
      projectId: input.projectId, reason, environmentId, threadId, workspaceRoot: folder, hostId, problem,
    });
    return { found: false, problem };
  };

  if (environmentId !== null) {
    const target = await ask("The environment", () => bridge.resolveEnvironmentWorkspace({ environmentId }));
    const targetFolder = nonEmpty(target?.workspacePath);
    const targetHost = nonEmpty(target?.hostId);
    if (target === null || targetFolder === null || targetHost === null) {
      return missing(
        "environment_not_found",
        "BB does not know environment " + environmentId + " or its folder. Name another environment, or only the project.",
      );
    }
    if (ofOtherProject(target.projectId)) {
      return missing(
        "environment_foreign_project",
        "Environment " + environmentId + " belongs to project " + String(target.projectId) + ", not to " + input.projectId + ".",
      );
    }
    if (!fits({ workspaceRoot: targetFolder, hostId: targetHost })) {
      return missing(
        "environment_mismatch",
        "Environment " + environmentId + " is " + targetFolder + " on machine " + targetHost + ", but " +
          [folder, hostId].filter((part) => part !== null).join(" on machine ") + " was named with it. Name only one of them.",
      );
    }
    return found("environment", { environmentId, workspaceRoot: folder ?? targetFolder, hostId: targetHost });
  }

  if (threadId !== null) {
    const chat = await ask("The chat", () => bridge.resolveThreadWorkspace({ threadId }));
    if (chat === null || chat.isUnanswered === true) {
      if (folder !== null && hostId !== null) {
        return found("explicit_over_unanswered_chat", { environmentId: null, workspaceRoot: folder, hostId });
      }
      return missing(
        "chat_unanswered",
        "BB did not say in which folder chat " + threadId + " works, and no other one was taken instead. Try again, or name the folder and its machine.",
      );
    }
    if (!ofOtherProject(chat.projectId)) {
      const chatFolder = nonEmpty(chat.workspacePath);
      const chatHost = nonEmpty(chat.hostId);
      const chatEnvId = nonEmpty(chat.environmentId);
      if (chatFolder === null || chatHost === null) {
        if (chatEnvId !== null && folder === null) {
          return missing(
            "chat_environment_unavailable",
            "The folder of this chat (environment " + chatEnvId + ") cannot be found. Name the folder and its machine, or work from a chat whose folder exists.",
          );
        }
      } else if (fits({ workspaceRoot: chatFolder, hostId: chatHost })) {
        return found("chat", { environmentId: chatEnvId, workspaceRoot: folder ?? chatFolder, hostId: chatHost });
      }
    }
  }

  if (folder !== null && hostId !== null) {
    return found("explicit", { environmentId: null, workspaceRoot: folder, hostId });
  }

  const known = await ask("The project", () => bridge.locateProjectFolder({
    projectId: input.projectId, folder, hostId, environmentId: null,
  }));
  const knownFolder = nonEmpty(known?.workspacePath);
  const knownHost = nonEmpty(known?.hostId);
  if (
    known === null ||
    knownFolder === null ||
    knownHost === null ||
    ofOtherProject(known.projectId) ||
    !fits({ workspaceRoot: knownFolder, hostId: knownHost })
  ) {
    return missing("project_folder_unknown", NO_PROJECT_FOLDER);
  }
  const chosenFolder = folder ?? knownFolder;
  const knownEnvId = nonEmpty(known.environmentId);
  return found("project", {
    environmentId: comparableFolder(chosenFolder) === comparableFolder(knownFolder) ? knownEnvId : null,
    workspaceRoot: chosenFolder,
    hostId: knownHost,
  });
}

const refused = (reasonCode: string, message: string): V2RunActionOutput => ({ ok: false, reasonCode, message, run: null });

export function createStartRun(context: DriverContext, advance: (runId: string) => Promise<void>) {
  const { deps, logger, runs } = context;
  const newRunId = deps.newRunId ?? (() => "v2-" + context.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8));

  // Starts are visible here before the first await and in SQLite once the copy is ready.
  const starting = new Map<string, { threadId: string | null; deleted: boolean }>();
  const deleted = () => refused("parent_deleted", "Чат владельца удалён. Работа не началась.");

  async function create(runId: string, input: V2StartRunInput, source: V2ControlSource): Promise<V2RunActionOutput> {
    const existing = runs.getRun(runId);
    if (existing !== null) return { ok: true, reasonCode: "already_started", run: existing };

    const chat = input.threadId ?? null;
    // Without a chat nobody can show a word of the owner, so any stopped run of the project holds the start. The same
    // for "cli": such a caller names the chat itself, and a chat without a stop would open the way.
    const isOfChat = chat !== null && source !== "cli";
    const scope = isOfChat ? { threadId: chat } : { projectId: input.projectId };
    // Query SQLite directly without a 200-run window so an older stop or spent grant is never missed.
    const latestStopped = runs.latestStoppedRun(scope);
    const latestSpent = runs.latestSpentOwnerGrant(scope);
    const needsProof = latestStopped !== null || latestSpent !== null;
    const resolveOrigin = (
      stopped: { stoppedAt: number; parentThreadId: string | null } | null,
      spent: { spentOwnerMessageAt: number; threadId: string | null } | null,
    ): string | null =>
      stopped !== null && (spent === null || stopped.stoppedAt >= spent.spentOwnerMessageAt)
        ? (stopped.parentThreadId ?? spent?.threadId ?? null)
        : (spent?.threadId ?? stopped?.parentThreadId ?? null);
    // Without a trusted chat, use only the recorded stop or grant's origin chat, never a caller-supplied thread.
    const originThreadId = resolveOrigin(latestStopped, latestSpent);
    let gateChat = isOfChat ? chat : originThreadId;
    let ownerMsgAt = needsProof ? await readLatestOwnerMessageAt(context, gateChat) : null;
    const checkStart = (
      spentAt: number | null,
      stopped: { runId: string; stoppedAt: number } | null,
      msgAt: number | null,
      checkedChat: string | null,
    ) => {
      const stoppedRuns = stopped === null ? [] : [stopped];
      const gate = decideV2Start({ source, ownerMessageAt: msgAt, spentOwnerMessageAt: spentAt, stoppedRuns });
      for (const { level, event, data } of gate.traces) {
        logger[level](event, "[FIX:verify-v2-owner-grant-reuse-after-continue] Start permission", {
          ...data, ownerMessageAt: msgAt, spentOwnerMessageAt: spentAt, gateChat: checkedChat,
        });
      }
      return gate;
    };
    const gate = checkStart(latestSpent?.spentOwnerMessageAt ?? null, latestStopped, ownerMsgAt, gateChat);
    if (!gate.ok) return refused(gate.reasonCode, gate.message ?? gate.reasonCode);

    const place = await placeOfRun(context, input);
    if (!place.found) {
      return refused("no_project_folder", place.problem);
    }
    let prepared: Awaited<ReturnType<typeof deps.workspace.prepare>>;
    let section: Awaited<ReturnType<typeof deps.sections.findSection>>;
    let settings: Awaited<ReturnType<typeof deps.settings.getSettings>>;
    try {
      section = await deps.sections.findSection({ projectId: input.projectId, workspaceRoot: place.workspaceRoot, hostId: place.hostId });
      settings = await deps.settings.getSettings(section);
      if (starting.get(runId)?.deleted) return deleted();
      prepared = await deps.workspace.prepare({
        runId, section, routeKind: "feature", title: input.title, taskText: input.goal,
        sourcePath: place.workspaceRoot, hostId: place.hostId,
        uncommittedChanges: input.uncommittedChanges, startRef: input.startRef,
      });
    } catch (error) {
      logger.error("startRun", "The run could not be prepared", { runId, error: errorText(error) });
      return refused("machine_unavailable", "The machine with " + place.workspaceRoot + " did not answer: " + errorText(error) +
        ". Nothing was started; repeat the same call when the machine is online.");
    }
    if (prepared.kind === "refused") {
      const files = prepared.uncommittedFiles?.length ? " Files: " + prepared.uncommittedFiles.join(", ") : "";
      return refused(prepared.reasonCode, prepared.message + files);
    }
    const own = prepared.own;
    if (own === undefined || prepared.runWorkspace.mode !== "own") {
      const reason = prepared.runWorkspace.sharedReason ? " (" + prepared.runWorkspace.sharedReason + ")" : "";
      logger.warn("startRun", "Refused starting without an isolated working copy", {
        runId, projectId: input.projectId, mode: prepared.runWorkspace.mode, reason: prepared.runWorkspace.sharedReason ?? null,
      });
      return refused(
        "own_copy_required",
        "This run needs its own isolated working copy and will not edit the source project folder" + reason +
          ". Enable managed worktrees in settings and make sure the folder is a git repository with at least one commit.",
      );
    }
    // Re-check single-use owner message right before persisting so concurrent starts cannot spend the same answer twice.
    let freshStopped = runs.latestStoppedRun(scope);
    let freshSpent = runs.latestSpentOwnerGrant(scope);
    const freshGateChat = isOfChat ? chat : resolveOrigin(freshStopped, freshSpent);
    if ((freshStopped !== null || freshSpent !== null) && (freshGateChat !== gateChat || !needsProof)) {
      gateChat = freshGateChat;
      ownerMsgAt = await readLatestOwnerMessageAt(context, gateChat);
      // Another run can spend the answer while BB reads the chat. No await from here to createRun on success.
      freshStopped = runs.latestStoppedRun(scope);
      freshSpent = runs.latestSpentOwnerGrant(scope);
      const currentOrigin = isOfChat ? chat : resolveOrigin(freshStopped, freshSpent);
      if (currentOrigin !== gateChat) {
        ownerMsgAt = null;
        gateChat = currentOrigin;
      }
      logger.debug("ownerGate", "Rechecked the origin and spent grants after reading the owner reply", {
        runId, gateChat, spentAt: freshSpent?.spentOwnerMessageAt ?? null, stoppedAt: freshStopped?.stoppedAt ?? null,
      });
    }
    const recheck = isHumanSource(source) ? null
      : checkStart(freshSpent?.spentOwnerMessageAt ?? null, freshStopped, ownerMsgAt, gateChat);
    const refusal = starting.get(runId)?.deleted ? deleted()
      : recheck && !recheck.ok ? refused(recheck.reasonCode, recheck.message ?? recheck.reasonCode) : null;
    if (refusal) {
      logger.info("startRun", "Releasing the copy of a refused start", { runId, reasonCode: refusal.reasonCode });
      await deps.workspace.release({
        pipelineId: runId, runId, projectId: input.projectId, title: input.title,
        hostId: own.hostId, environmentId: own.environmentId, workspaceRoot: own.workspacePath,
        runWorkspace: prepared.runWorkspace, reviewChange: null,
      }).catch((error: unknown) => {
        logger.warn("startRun", "Could not release working copy of refused start", { runId, error: errorText(error) });
      });
      return refusal;
    }
    const spentGrant = needsProof || freshStopped !== null || freshSpent !== null
      ? (() => {
          const spentAt = isHumanSource(source)
            ? Math.max(context.now(), freshStopped?.stoppedAt ?? 0, freshSpent?.spentOwnerMessageAt ?? 0, ownerMsgAt ?? 0)
            : ownerMsgAt!;
          const spentThreadId = gateChat ?? freshStopped?.parentThreadId ?? freshSpent?.threadId ?? chat;
          return recordSpentOwnerGrant(undefined, spentThreadId, spentAt);
        })()
      : {};
    const { buildFixAttempts, reviewFixAttempts, strongFixAttempts } = settings;
    runs.createRun({
      runId, projectId: input.projectId,
      sectionKey: section.folder === null ? "" : keyOfSection(section),
      sectionFolder: section.folder,
      parentThreadId: chat,
      environmentId: own.environmentId,
      hostId: own.hostId,
      workspaceRoot: own.workspacePath,
      runWorkspace: prepared.runWorkspace,
      title: input.title, goal: input.goal, status: "running", stage: "plan_slices",
      data: {
        budgets: { buildFixAttempts, reviewFixAttempts, strongFixAttempts },
        allowGreenAutoAdvance: settings.allowGreenAutoAdvance,
        ...(input.ownerWords === undefined ? {} : { ownerWords: input.ownerWords }),
        ...spentGrant,
      },
    });
    logger.info("startRun", "A run began", { runId, projectId: input.projectId, source, ownCopy: true });
    await advance(runId);
    return { ok: true, reasonCode: "ok", ...(prepared.message === undefined ? {} : { message: prepared.message }), run: runs.getRun(runId) };
  }

  async function startRun(raw: unknown, source: V2ControlSource): Promise<V2RunActionOutput> {
    const input = v2StartRunInputSchema.parse(raw);
    const runId = input.runId ?? newRunId();
    // Making the copy takes seconds; a repeated call must not build the same copy twice.
    if (starting.has(runId)) return refused("start_in_progress", "An earlier call is still starting this run. Read its status.");
    starting.set(runId, { threadId: input.threadId ?? null, deleted: false });
    try {
      return await context.enqueue(runId, () => create(runId, input, source));
    } finally {
      starting.delete(runId);
    }
  }

  function cancelPendingStarts(threadId: string): boolean {
    let found = false;
    for (const pending of starting.values()) {
      if (pending.threadId !== threadId) continue;
      pending.deleted = true;
      found = true;
    }
    return found;
  }

  return { startRun, cancelPendingStarts };
}
