import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RuntimeMode, VkCapabilityFlags } from "../../models/capabilities";
import type { AgentAccess } from "../../models/agent-access";
import {
  buildRoleSessionPolicy,
  buildRoleSpawnOptions,
  type OrchestratorRole,
  type PolicyEnforcementMode,
} from "../../models/session-policy";
import { createLogger, type StructuredLogger } from "../../../../shared/logger";
import {
  createBbRuntimeRepo,
  type BbRuntimeRepo,
  type ConnectWorkingCopyParams,
  type ConnectWorkingCopyResult,
  type DisconnectWorkingCopyParams,
  type DisconnectWorkingCopyResult,
  type EnvCatalogKeyStatus,
  type InspectThreadCompletionParams,
  type ListSectionsParams,
  type LocateProjectFolderParams,
  type SectionOfBb,
  type ProbeEnvCatalogKeysParams,
  type RegisterIsolatedScheduleResult,
  type RegisterSessionPoliciesOptions,
  type RequestUserInputOptions,
  type RequestUserInputResult,
  type ResolveEnvironmentWorkspaceParams,
  type ResolveProjectWorkspaceParams,
  type ResolveThreadWorkspaceParams,
  type ResolvedEnvironmentWorkspace,
  type ResolvedProjectWorkspace,
  type ResolvedThreadWorkspace,
  type SendSystemNoticeResult,
  type SpawnKeyedThreadResult,
  type ThreadCompletionSnapshot,
  type ContinueThreadParams,
  type UpdateThreadPluginMetadataParams,
} from "../repositories/bb-runtime-repo";
import { askAgainAboutMessages, type MessageOnItsWay, onMessageOnItsWay, releaseSession } from "../repositories/chat-session-repo";
import { type OwnerWords, readOwnerWords } from "../repositories/owner-words-repo";
import { createSessionRenewal } from "./session-renewal";

export const ORCHESTRATOR_ROLES: readonly OrchestratorRole[] = [
  "pm-readonly",
  "research-readonly",
  "docs-writer",
  "code-worker",
  "critic",
];

export interface CoreBridgeServiceOptions {
  logger?: StructuredLogger;
  drainTimeoutMs?: number;
}

export interface DrainActiveOperationsResult {
  drained: boolean;
  remaining: number;
  timedOut: boolean;
}

export interface LifecycleDrainOptions {
  timeoutMs?: number;
}

export interface LifecycleHandler {
  drain: (opts?: LifecycleDrainOptions) => Promise<DrainActiveOperationsResult>;
  onDrain: (opts?: LifecycleDrainOptions) => Promise<DrainActiveOperationsResult>;
}

export interface SpawnRoleThreadParams {
  threadKey: string;
  role: OrchestratorRole;
  title: string;
  prompt: string;
  projectId?: string;
  environmentId?: string;
  parentThreadId?: string;
  parentNotifications?: "auto" | "off" | "stuck";
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  /** Limits BB applies to the agent; without it the role gets its usual tools. */
  access?: AgentAccess;
  extraMetadata?: Record<string, unknown>;
}

export interface NotifyThreadParams {
  threadId: string;
  title: string;
  body: string;
  level?: "info" | "warn" | "error";
  /** The one line the owner reads in the chat. Title and body are written for the agent. */
  shown?: string | undefined;
}

export interface ScheduleIsolatedJobParams {
  name: string;
  cron: string;
  timeoutMs?: number;
  run: (signal: AbortSignal) => void | Promise<void>;
}

export interface CoreBridgeService {
  inspectRuntime(): { runtimeMode: RuntimeMode; vkCapabilities: VkCapabilityFlags; sdkBound: boolean };
  registerRolePolicies(
    options?: RegisterSessionPoliciesOptions,
  ): { mode: PolicyEnforcementMode; registeredRoles: OrchestratorRole[] };
  spawnRoleThread(params: SpawnRoleThreadParams): Promise<SpawnKeyedThreadResult>;
  recoverRoleThread: BbRuntimeRepo["recoverRoleThread"];
  getThreadRoleByThreadId(threadId: string): OrchestratorRole | null;
  notifyThread(params: NotifyThreadParams): Promise<SendSystemNoticeResult>;
  detachToolCall(callId: string, reason?: string): { detached: boolean; via: "vk" | "stock-noop" };
  scheduleIsolatedJob(params: ScheduleIsolatedJobParams): RegisterIsolatedScheduleResult;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet<T>(key: string, value: T): Promise<void>;
  kvListKeys(prefix: string): Promise<string[]>;
  kvDelete(key: string): Promise<void>;
  kvList(prefix?: string): Promise<string[]>;
  publishRealtime(channel: string, payload: unknown): void;
  /** Hears on the hub what the screens hear. */
  onPublished(listener: (payload: unknown) => void): void;
  requestUserInput<TValue = unknown>(
    request: Parameters<BbPluginApi["ui"]["requestInput"]>[0],
    options?: RequestUserInputOptions,
  ): Promise<RequestUserInputResult<TValue>>;
  resolveThreadWorkspace(params: ResolveThreadWorkspaceParams): Promise<ResolvedThreadWorkspace>;
  /** What the owner wrote and pressed in a chat, the latest first. Null when this BB cannot say it. */
  readOwnerWords(params: { threadId: string; signal?: AbortSignal | undefined }): Promise<OwnerWords[] | null>;
  /** Told of every message in BB before an agent gets it. The listener may only use what is in memory. */
  watchMessages(listener: (message: MessageOnItsWay) => void): void;
  /** The agent of a chat hears of its new settings with the next message, in a session started anew. */
  chatSettingsChanged(threadId: string): void;
  /** True once after a switch that gave the agent of a chat new tools but no new instructions. */
  takeUnbriefed(threadId: string): boolean;
  /** Nothing of a deleted chat is kept. */
  chatForgotten(threadId: string): void;
  inspectThreadCompletion(params: InspectThreadCompletionParams): Promise<ThreadCompletionSnapshot>;
  resolveEnvironmentWorkspace(params: ResolveEnvironmentWorkspaceParams): Promise<ResolvedEnvironmentWorkspace>;
  resolveProjectWorkspace(params: ResolveProjectWorkspaceParams): Promise<ResolvedProjectWorkspace>;
  locateProjectFolder(params: LocateProjectFolderParams): Promise<ResolvedProjectWorkspace | null>;
  listSections(params: ListSectionsParams): Promise<SectionOfBb[]>;
  connectWorkingCopy(params: ConnectWorkingCopyParams): Promise<ConnectWorkingCopyResult>;
  disconnectWorkingCopy(params: DisconnectWorkingCopyParams): Promise<DisconnectWorkingCopyResult>;
  updateThreadPluginMetadata(params: UpdateThreadPluginMetadataParams): Promise<boolean>;
  continueThread(params: ContinueThreadParams): Promise<boolean>;
  probeEnvCatalogKeys(params: ProbeEnvCatalogKeysParams): Promise<Record<string, EnvCatalogKeyStatus>>;
  getEnvCatalogSecret(name: string, signal?: AbortSignal): Promise<string | null>;
  beginOperation(label: string): () => void;
  activeOperationCount(): number;
  drainActiveOperations(timeoutMs?: number): Promise<DrainActiveOperationsResult>;
  createLifecycleHandler(): LifecycleHandler;
}

export function createLifecycleHandler(
  service: { drainActiveOperations: (timeoutMs?: number) => Promise<DrainActiveOperationsResult> },
  options?: { logger?: StructuredLogger },
): LifecycleHandler {
  const handlerLogger = options?.logger ?? createLogger("CoreBridgeService");
  const runDrain = async (opts?: LifecycleDrainOptions): Promise<DrainActiveOperationsResult> => {
    handlerLogger.info("lifecycle", "Lifecycle drain started", { timeoutMs: opts?.timeoutMs });
    const result = await service.drainActiveOperations(opts?.timeoutMs);
    if (result.timedOut) {
      handlerLogger.warn("lifecycle", "Lifecycle drain timed out", { remaining: result.remaining });
    } else {
      handlerLogger.info("lifecycle", "Lifecycle drain completed", { remaining: result.remaining });
    }
    return result;
  };
  return { drain: runDrain, onDrain: runDrain };
}

const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
const OUTDATED_SESSION = "session:outdated:";

export function createCoreBridgeService(
  bb: BbPluginApi,
  options?: CoreBridgeServiceOptions,
): CoreBridgeService {
  const logger = options?.logger ?? createLogger("CoreBridgeService");
  const drainTimeoutMs = options?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const repo: BbRuntimeRepo = createBbRuntimeRepo(bb, { logger });
  const disposeAbortController = new AbortController();
  const publishedListeners: ((payload: unknown) => void)[] = [];
  const sessionRenewal = createSessionRenewal({
    release: (chat) => releaseSession(bb, chat), askAgain: () => askAgainAboutMessages(bb),
    marks: {
      read: async () => (await repo.kvListKeys(OUTDATED_SESSION)).map((key) => key.slice(OUTDATED_SESSION.length)),
      add: (threadId) => repo.kvSet(OUTDATED_SESSION + threadId, true),
      remove: (threadId) => repo.kvDelete(OUTDATED_SESSION + threadId),
    },
    nowFn: () => Date.now(), logger,
  });

  let activeOperations = 0;

  function beginOperation(operationLabel: string): () => void {
    void operationLabel;
    activeOperations += 1;
    let ended = false;
    return () => {
      if (ended) {
        return;
      }
      ended = true;
      activeOperations = Math.max(0, activeOperations - 1);
    };
  }

  function activeOperationCount(): number {
    return activeOperations;
  }

  async function drainActiveOperations(timeoutMs?: number): Promise<DrainActiveOperationsResult> {
    const budget = timeoutMs ?? drainTimeoutMs;
    const deadline = Date.now() + budget;
    while (activeOperations > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    const remaining = activeOperations;
    const drained = remaining === 0;
    return { drained, remaining, timedOut: !drained };
  }

  async function runTrackedOperation<T>(operation: string, run: () => Promise<T>): Promise<T> {
    const endOperation = beginOperation("core-bridge:" + operation);
    try {
      return await run();
    } finally {
      endOperation();
    }
  }

  const service: CoreBridgeService = {
    inspectRuntime() {
      const probe = repo.probe();
      return {
        runtimeMode: probe.runtimeMode,
        vkCapabilities: probe.vkCapabilities,
        sdkBound: probe.sdkBound,
      };
    },

    registerRolePolicies(options?: RegisterSessionPoliciesOptions) {
      const probe = repo.probe();
      const policies = ORCHESTRATOR_ROLES.map((role) => buildRoleSessionPolicy(role, probe.vkCapabilities));
      const result = repo.registerSessionPolicies(policies, options);
      logger.info("registerRolePolicies", "Role session policies registered", {
        mode: result.mode,
        registeredRoles: result.registeredRoles,
        runtimeMode: probe.runtimeMode,
      });
      if (probe.runtimeMode === "stock-bb-0.52") {
        logger.debug("fallback", "Stock advisory session policies used", {
          mode: result.mode,
          runtimeMode: probe.runtimeMode,
        });
      }
      return result;
    },

    recoverRoleThread: (params) => runTrackedOperation("recoverRoleThread", () => repo.recoverRoleThread(params)),

    async spawnRoleThread(params: SpawnRoleThreadParams) {
      const probe = repo.probe();
      const spawnResult = buildRoleSpawnOptions({
        role: params.role,
        capabilities: probe.vkCapabilities,
        title: params.title,
        prompt: params.prompt,
        threadKey: params.threadKey,
        environmentId: params.environmentId,
        projectId: params.projectId,
        extraMetadata: params.extraMetadata,
      });
      const outcome = await repo.spawnKeyedThread({
        threadKey: params.threadKey,
        role: params.role,
        spawnResult,
        projectId: params.projectId,
        environmentId: params.environmentId,
        parentThreadId: params.parentThreadId,
        parentNotifications: params.parentNotifications,
        providerId: params.providerId,
        model: params.model,
        reasoningLevel: params.reasoningLevel,
        serviceTier: params.serviceTier,
        access: params.access,
      });
      logger.info("spawnRoleThread", "Role thread spawned", {
        threadKey: params.threadKey,
        role: params.role,
        threadId: outcome.threadId,
        reused: outcome.reused,
        runtimeMode: probe.runtimeMode,
        policyEnforcement: outcome.policyEnforcement,
      });
      if (probe.runtimeMode === "stock-bb-0.52") {
        logger.debug("fallback", "Stock SQLite keyed-thread fallback used", {
          threadKey: params.threadKey,
          via: outcome.via,
        });
      }
      return outcome;
    },

    getThreadRoleByThreadId(threadId: string): OrchestratorRole | null {
      return repo.getThreadRoleByThreadId(threadId);
    },

    async notifyThread(params: NotifyThreadParams) {
      const result = await repo.sendSystemNotice(params);
      if (result.via !== "vk-system-notice") {
        logger.debug("fallback", "Stock prefixed thread notice used", {
          threadId: params.threadId,
          via: result.via,
        });
      }
      return result;
    },

    detachToolCall(callId: string, reason?: string) {
      return repo.detachToolCall(callId, reason);
    },

    scheduleIsolatedJob(params: ScheduleIsolatedJobParams) {
      const wrapped = async (signal: AbortSignal): Promise<void> => {
        const end = beginOperation("schedule:" + params.name);
        try {
          await params.run(signal);
        } finally {
          end();
        }
      };
      const result = repo.registerIsolatedSchedule({
        name: params.name,
        cron: params.cron,
        timeoutMs: params.timeoutMs,
        run: wrapped,
      });
      if (result.via !== "vk-schedule") {
        logger.debug("fallback", "Stock background schedule used", {
          name: params.name,
          via: result.via,
        });
      }
      return result;
    },

    kvGet<T>(key: string): Promise<T | undefined> {
      return runTrackedOperation("kvGet", () => repo.kvGet<T>(key));
    },

    kvListKeys(prefix: string): Promise<string[]> {
      return runTrackedOperation("kvListKeys", () => repo.kvListKeys(prefix));
    },

    kvSet<T>(key: string, value: T): Promise<void> {
      return runTrackedOperation("kvSet", () => repo.kvSet(key, value));
    },

    kvDelete(key: string): Promise<void> {
      return runTrackedOperation("kvDelete", () => repo.kvDelete(key));
    },

    kvList(prefix?: string): Promise<string[]> {
      return runTrackedOperation("kvList", () => repo.kvList(prefix));
    },

    publishRealtime(channel: string, payload: unknown): void {
      // First the hub: a screen may ask as soon as it hears of it.
      for (const listener of publishedListeners) listener(payload);
      repo.publishRealtime(channel, payload);
    },

    onPublished: (listener) => { publishedListeners.push(listener); },

    requestUserInput<TValue = unknown>(
      request: Parameters<BbPluginApi["ui"]["requestInput"]>[0],
      options?: RequestUserInputOptions,
    ): Promise<RequestUserInputResult<TValue>> {
      const signals = options?.signal === undefined
        ? [disposeAbortController.signal]
        : [disposeAbortController.signal, options.signal];
      return repo.requestUserInput<TValue>(request, {
        ...(options ?? {}),
        signal: AbortSignal.any(signals),
      });
    },

    readOwnerWords(params) {
      return runTrackedOperation("readOwnerWords", () => readOwnerWords(bb, params));
    },

    watchMessages(listener) {
      const isWatching = onMessageOnItsWay(bb, (message) => {
        listener(message);
        return sessionRenewal.passageOf(message);
      }, (error) => logger.error("watchMessages", "A message was let through unseen", { error: error instanceof Error ? error.message : String(error) }));
      if (!isWatching) logger.warn("watchMessages", "This BB does not show messages on their way: a switch turned in a running chat counts from its next session");
    },

    chatSettingsChanged: (threadId) => sessionRenewal.settingsChanged(threadId),
    takeUnbriefed: (threadId) => sessionRenewal.takeUnbriefed(threadId),
    chatForgotten: (threadId) => sessionRenewal.forget(threadId),

    resolveThreadWorkspace(params: ResolveThreadWorkspaceParams): Promise<ResolvedThreadWorkspace> {
      return runTrackedOperation("resolveThreadWorkspace", () => repo.resolveThreadWorkspace(params));
    },

    inspectThreadCompletion(params: InspectThreadCompletionParams): Promise<ThreadCompletionSnapshot> {
      return runTrackedOperation("inspectThreadCompletion", () => repo.inspectThreadCompletion(params));
    },

    resolveEnvironmentWorkspace(params: ResolveEnvironmentWorkspaceParams): Promise<ResolvedEnvironmentWorkspace> {
      return runTrackedOperation("resolveEnvironmentWorkspace", () => repo.resolveEnvironmentWorkspace(params));
    },

    listSections(params: ListSectionsParams): Promise<SectionOfBb[]> {
      return runTrackedOperation("listSections", () => repo.listSections(params));
    },

    locateProjectFolder(params: LocateProjectFolderParams): Promise<ResolvedProjectWorkspace | null> {
      return runTrackedOperation("locateProjectFolder", () => repo.locateProjectFolder(params));
    },

    resolveProjectWorkspace(params: ResolveProjectWorkspaceParams): Promise<ResolvedProjectWorkspace> {
      return runTrackedOperation("resolveProjectWorkspace", () => repo.resolveProjectWorkspace(params));
    },

    connectWorkingCopy(params: ConnectWorkingCopyParams): Promise<ConnectWorkingCopyResult> {
      return runTrackedOperation("connectWorkingCopy", () => repo.connectWorkingCopy(params));
    },

    disconnectWorkingCopy(params: DisconnectWorkingCopyParams): Promise<DisconnectWorkingCopyResult> {
      return runTrackedOperation("disconnectWorkingCopy", () => repo.disconnectWorkingCopy(params));
    },

    continueThread(params: ContinueThreadParams): Promise<boolean> {
      return runTrackedOperation("continueThread", () => repo.continueThread(params));
    },
    updateThreadPluginMetadata(params: UpdateThreadPluginMetadataParams): Promise<boolean> {
      return runTrackedOperation("updateThreadPluginMetadata", () => repo.updateThreadPluginMetadata(params));
    },

    probeEnvCatalogKeys(params: ProbeEnvCatalogKeysParams): Promise<Record<string, EnvCatalogKeyStatus>> {
      return runTrackedOperation("probeEnvCatalogKeys", () => repo.probeEnvCatalogKeys(params));
    },

    getEnvCatalogSecret(name: string, signal?: AbortSignal): Promise<string | null> {
      return runTrackedOperation("getEnvCatalogSecret", () => repo.getEnvCatalogSecret(name, signal));
    },

    beginOperation,
    activeOperationCount,
    drainActiveOperations,

    createLifecycleHandler() {
      return createLifecycleHandler({ drainActiveOperations }, { logger });
    },
  };

  repo.registerDisposeHook(async () => {
    disposeAbortController.abort();
    await drainActiveOperations();
  });

  return service;
}
