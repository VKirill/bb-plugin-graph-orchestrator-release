import { createHash } from "node:crypto";
import { isRunWorkspacePath } from "@/src/contracts/run-workspace-schemas";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { AGENT_ACCESS_KINDS, agentAccessPolicy, readingAgentSource, type AgentAccess, type AgentAccessPolicy } from "../../models/agent-access";
import {
  detectVkCapabilities,
  resolveRuntimeMode,
  type RuntimeMode,
  type RuntimeProbeShape,
  type VkCapabilityFlags,
} from "../../models/capabilities";
import {
  ROLE_POLICY_PROFILES,
  type OrchestratorRole,
  type PolicyEnforcementMode,
  type RoleSessionPolicy,
  type RoleSpawnResult,
} from "../../models/session-policy";
import { createLogger, type StructuredLogger } from "../../../../shared/logger";
import { mergeModelIdentity } from "../../../../shared/model-maker";
import { comparableFolder } from "../../../../shared/sections";

/**
 * Append-only SQLite migration for the keyed-thread registry.
 *
 * Index 0 in the shared plugin data.db _bb_migrations table. Exported so the
 * DAG SQLite repo (Task 9) can prepend it at index 0 and both modules compose
 * safely on the same database in any initialization order. Never reorder or
 * edit shipped statements.
 */
export const CORE_BRIDGE_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS core_bridge_thread_keys (
    thread_key TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    policy_enforcement TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];
export interface RuntimeProbeResult {
  sdkBound: boolean;
  runtimeMode: RuntimeMode;
  vkCapabilities: VkCapabilityFlags;
}

export interface ThreadKeyRecord {
  threadKey: string;
  threadId: string;
  role: OrchestratorRole;
  policyEnforcement: PolicyEnforcementMode;
  createdAt: number;
}

export interface SaveThreadKeyParams {
  threadKey: string;
  threadId: string;
  role: OrchestratorRole;
  policyEnforcement: PolicyEnforcementMode;
  createdAt: number;
}

export interface ResolvedComposerAgentConfig {
  tools: readonly string[];
  /** Skills of this plugin the agent is offered. BB hides those nobody names here. */
  skills?: readonly string[];
  instructions?: string;
}

export interface ResolveComposerConfigContext {
  metadataComposerPrefs?: unknown;
  allowDefaultFallback?: boolean;
  isChildThread?: boolean;
  projectId?: string | null;
  environmentId?: string | null;
  workspacePath?: string | null;
  hostId?: string | null;
  providerId?: string | null;
}

/** A tool of this plugin, with the parameters one chat may use when they are fewer than the tool takes. */
export type ShownTool = string | { name: string; parameters: Record<string, unknown> };

export interface RegisterSessionPoliciesOptions {
  pluginToolNames?: readonly string[];
  /** The only tools an agent of a run gets; null for every other chat. */
  stageToolsFor?: (chat: { threadId: string; metadata: Readonly<Record<string, unknown>> }) => readonly ShownTool[] | null;
  resolveComposerConfig?: (
    threadId: string,
    context?: ResolveComposerConfigContext,
  ) => ResolvedComposerAgentConfig | null;
}

export interface RegisterSessionPoliciesResult {
  mode: PolicyEnforcementMode;
  registeredRoles: OrchestratorRole[];
}

export interface SpawnKeyedThreadParams {
  threadKey: string;
  role: OrchestratorRole;
  spawnResult: RoleSpawnResult;
  projectId?: string;
  environmentId?: string;
  parentThreadId?: string;
  parentNotifications?: "auto" | "off" | "stuck";
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  access?: AgentAccess;
}

export interface SpawnKeyedThreadResult {
  threadId: string;
  reused: boolean;
  policyEnforcement: PolicyEnforcementMode;
  via: "vk-spawn-keyed" | "stock-sqlite-key";
  providerId?: string | null;
  model?: string | null;
}

export interface FoundKeyedThread {
  threadKey: string;
  threadId: string;
  role?: OrchestratorRole;
  policyEnforcement?: PolicyEnforcementMode;
  thread: unknown;
  via: "vk-find-by-key" | "stock-sqlite-key";
}

export interface SendSystemNoticeParams {
  threadId: string;
  title: string;
  body: string;
  level?: "info" | "warn" | "error";
  /** The one line the owner reads in the chat. Title and body are written for the agent. */
  shown?: string | undefined;
}

export interface SendSystemNoticeResult {
  delivered: boolean;
  via: "vk-system-notice" | "stock-prefixed-send" | "stock-send-unavailable";
}

export interface DetachToolCallResult {
  detached: boolean;
  via: "vk" | "stock-noop";
}

export interface RegisterIsolatedScheduleParams {
  name: string;
  cron: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  run: (signal: AbortSignal) => void | Promise<void>;
}

export interface RegisterIsolatedScheduleResult {
  via: "vk-schedule" | "stock-schedule";
  triggerNow?: () => Promise<void>;
}

export const KV_PAYLOAD_MAX_BYTES = 262144;

export class KvPayloadTooLargeError extends Error {
  readonly key: string;
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(key: string, bytes: number, maxBytes: number = KV_PAYLOAD_MAX_BYTES) {
    super("KV payload for key '" + key + "' is " + bytes + " bytes, exceeding the " + maxBytes + "-byte limit");
    this.name = "KvPayloadTooLargeError";
    this.key = key;
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

export interface RequestUserInputOptions {
  signal?: AbortSignal;
}

export type RequestUserInputResult<TValue = unknown> =
  | { outcome: "submitted"; value: TValue }
  | { outcome: "cancelled"; reason: string };

export interface ResolvedThreadWorkspace {
  threadId: string;
  projectId: string | null;
  environmentId: string | null;
  workspacePath: string | null;
  hostId: string | null;
  isGitRepo: boolean;
  branchName: string | null;
  /** BB did not answer. That is not a chat without a folder, for which another one may be taken. */
  isUnanswered?: true;
}

export interface InspectThreadCompletionParams {
  threadId: string;
  signal?: AbortSignal;
  stopIfActive?: boolean;
  stopIfLastActivityAtOrBeforeMs?: number;
  /** Verify a text reply against a turn newer than this stage boundary. */
  replyAfterMs?: number;
  /** Candidate from thread.idle when threads.output has no text. Not proof of completion. */
  lastAssistantText?: string | null;
}

export interface ThreadCompletionSnapshot {
  threadId: string;
  state: "running" | "stopping" | "idle" | "failed" | "archived" | "unknown";
  output: string | null;
  error: string | null;
  providerId?: string | null;
  model?: string | null;
  lastActivityAt?: number | null;
  activitySignal?: "thread-events" | "unavailable" | "error";
  /** Absent when not requested or this BB has no event API. */
  outputConfirmed?: boolean;
  stopAttempted?: boolean;
  stopConfirmed?: boolean;
  stopError?: string | null;
  /** Read for an idle chat only; absent when BB holds no token events for it. */
  tokenUsage?: ThreadTokenUsageSummary;
}

export interface ThreadTokenUsageSummary {
  totalTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  tokenUsageEvents: number;
  contextWindowEvents: number;
  /** True when contextWindowEvents >> tokenUsageEvents (e.g. Pi multi-step loops where provider reports only turn-end totals). */
  underReportedLikely: boolean;
}

export interface ResolveThreadWorkspaceParams {
  threadId: string;
  signal?: AbortSignal;
}

export interface ResolveEnvironmentWorkspaceParams {
  environmentId: string;
  signal?: AbortSignal;
}

export interface ResolvedEnvironmentWorkspace {
  environmentId: string;
  projectId: string | null;
  workspacePath: string | null;
  hostId: string | null;
}

export interface ListSectionsParams {
  projectId: string;
  signal?: AbortSignal;
}

/** A folder of a project that BB shows under a name of its own. */
export interface SectionOfBb {
  /** With the names around it: "Сайты / Торты". */
  name: string;
  hostId: string;
  folder: string;
}

export interface ResolveProjectWorkspaceParams {
  projectId: string;
  sectionFolderId?: string;
  hostId?: string;
  signal?: AbortSignal;
}

export interface ContinueThreadParams {
  threadId: string;
  text: string;
  /** What the notes of the chat say from now on, for example its stage. */
  metadata: Record<string, string>;
}

export interface LocateProjectFolderParams {
  projectId: string;
  /** Null when the folder itself is what is looked for. */
  folder: string | null;
  hostId: string | null;
  /** The environment the caller named. No other one is taken for it. */
  environmentId?: string | null;
}

export interface ResolvedProjectWorkspace {
  projectId: string;
  environmentId: string | null;
  workspacePath: string | null;
  hostId: string | null;
}

export interface UpdateThreadPluginMetadataParams {
  threadId: string;
  patch: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface EnvCatalogKeyStatus {
  present: boolean;
  source: "env-catalog" | "unavailable";
}

export interface ProbeEnvCatalogKeysParams {
  keyNames: readonly string[];
  signal?: AbortSignal;
}

export interface ConnectWorkingCopyParams {
  projectId: string;
  hostId: string;
  path: string;
  name: string;
  signal?: AbortSignal;
}

export interface ConnectWorkingCopyResult {
  ok: boolean;
  environmentId: string | null;
  /** True when this BB cannot connect folders at all, so another attempt is useless. */
  unsupported: boolean;
  error?: string;
}

export interface DisconnectWorkingCopyParams {
  environmentId: string;
  signal?: AbortSignal;
}

export interface DisconnectWorkingCopyResult {
  ok: boolean;
  archivedThreads: number;
  error?: string;
}

export interface BbRuntimeRepoOptions {
  logger?: StructuredLogger;
}

export interface BbRuntimeRepo {
  probe(): RuntimeProbeResult;
  ensureThreadKeyTable(): Database.Database | null;
  lookupThreadKey(threadKey: string): ThreadKeyRecord | null;
  getThreadRoleByThreadId(threadId: string): OrchestratorRole | null;
  saveThreadKey(record: SaveThreadKeyParams): void;
  deleteThreadKey(threadKey: string): void;
  registerSessionPolicies(
    policies: readonly RoleSessionPolicy[],
    options?: RegisterSessionPoliciesOptions,
  ): RegisterSessionPoliciesResult;
  spawnKeyedThread(params: SpawnKeyedThreadParams): Promise<SpawnKeyedThreadResult>;
  findThreadByKey(threadKey: string): Promise<FoundKeyedThread | null>;
  /** Read-only recovery. Null means a complete search found no live chat; lookup failures reject. */
  recoverRoleThread(params: { threadKey: string; projectId: string; role: OrchestratorRole }): Promise<string | null>;
  sendSystemNotice(params: SendSystemNoticeParams): Promise<SendSystemNoticeResult>;
  detachToolCall(callId: string, reason?: string): DetachToolCallResult;
  registerIsolatedSchedule(params: RegisterIsolatedScheduleParams): RegisterIsolatedScheduleResult;
  registerDisposeHook(fn: () => void | Promise<void>): void;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet<T>(key: string, value: T): Promise<void>;
  kvListKeys(prefix: string): Promise<string[]>;
  kvDelete(key: string): Promise<void>;
  kvList(prefix?: string): Promise<string[]>;
  publishRealtime(channel: string, payload: unknown): void;
  requestUserInput<TValue = unknown>(
    request: Parameters<BbPluginApi["ui"]["requestInput"]>[0],
    options?: RequestUserInputOptions,
  ): Promise<RequestUserInputResult<TValue>>;
  resolveThreadWorkspace(params: ResolveThreadWorkspaceParams): Promise<ResolvedThreadWorkspace>;
  inspectThreadCompletion(params: InspectThreadCompletionParams): Promise<ThreadCompletionSnapshot>;
  resolveEnvironmentWorkspace(params: ResolveEnvironmentWorkspaceParams): Promise<ResolvedEnvironmentWorkspace>;
  resolveProjectWorkspace(params: ResolveProjectWorkspaceParams): Promise<ResolvedProjectWorkspace>;
  /** Where a project lives, and null as soon as that is not certain: a project may have many folders on many machines. */
  locateProjectFolder(params: LocateProjectFolderParams): Promise<ResolvedProjectWorkspace | null>;
  /** Empty where BB has no sections. */
  listSections(params: ListSectionsParams): Promise<SectionOfBb[]>;
  connectWorkingCopy(params: ConnectWorkingCopyParams): Promise<ConnectWorkingCopyResult>;
  disconnectWorkingCopy(params: DisconnectWorkingCopyParams): Promise<DisconnectWorkingCopyResult>;
  updateThreadPluginMetadata(params: UpdateThreadPluginMetadataParams): Promise<boolean>;
  /** Gives a chat that has ended its turn another task. False when BB did not take it. */
  continueThread(params: ContinueThreadParams): Promise<boolean>;
  probeEnvCatalogKeys(params: ProbeEnvCatalogKeysParams): Promise<Record<string, EnvCatalogKeyStatus>>;
  getEnvCatalogSecret(name: string, signal?: AbortSignal): Promise<string | null>;
}

function safeRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

type SdkThreadGetResult = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type SdkPluginMetadataPatch = NonNullable<
  Parameters<BbPluginApi["sdk"]["threads"]["updatePluginMetadata"]>[0]["set"]
>;

type VkHook = (...args: unknown[]) => unknown;

function asFn(value: unknown): VkHook | undefined {
  return typeof value === "function" ? (value as VkHook) : undefined;
}

const TOKEN_USAGE_EVENT = "thread/tokenUsage/updated";
const CONTEXT_WINDOW_EVENT = "thread/contextWindowUsage/updated";
/** BB gives at most 100 events a page. */
const EVENTS_PER_PAGE = 100;
/** A chat longer than this many pages is left without numbers rather than with too small ones. */
const MAX_USAGE_EVENT_PAGES = 200;

/**
 * The tokens a chat has used, from its stored events, oldest first. Each event carries the total of its session,
 * and a reload or a compaction starts a new session: a total that drops keeps what was counted before it.
 */
export function extractThreadTokenUsage(events: readonly unknown[]): ThreadTokenUsageSummary | undefined {
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  const earlier = { totalTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  let session = { totalTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  let tokenUsageEvents = 0;
  let contextWindowEvents = 0;
  for (const event of events) {
    const row = asRecord(event);
    if (row?.["type"] === CONTEXT_WINDOW_EVENT) {
      contextWindowEvents += 1;
      continue;
    }
    if (row?.["type"] !== TOKEN_USAGE_EVENT) continue;
    const total = asRecord(asRecord(asRecord(row["data"])?.["tokenUsage"])?.["total"]);
    if (typeof total?.["totalTokens"] !== "number") continue;
    const totalTokens = count(total["totalTokens"]);
    if (totalTokens < session.totalTokens) {
      earlier.totalTokens += session.totalTokens;
      earlier.cacheReadTokens += session.cacheReadTokens;
      earlier.outputTokens += session.outputTokens;
    }
    session = {
      totalTokens,
      cacheReadTokens: count(total["cacheReadInputTokens"] ?? total["cachedInputTokens"]),
      outputTokens: count(total["outputTokens"]),
    };
    tokenUsageEvents += 1;
  }
  if (tokenUsageEvents === 0) return undefined;
  return {
    totalTokens: earlier.totalTokens + session.totalTokens,
    cacheReadTokens: earlier.cacheReadTokens + session.cacheReadTokens,
    outputTokens: earlier.outputTokens + session.outputTokens,
    tokenUsageEvents,
    contextWindowEvents,
    underReportedLikely: contextWindowEvents >= 5 && contextWindowEvents >= tokenUsageEvents * 4,
  };
}

/**
 * Bind-safe runtime probe. bb.sdk is bind-gated and its getter throws when
 * read before SDK binding, so every bb.* access is wrapped in try/catch and
 * startup factory probing never throws.
 */
export function probeBbRuntime(bb: BbPluginApi): RuntimeProbeResult {
  const agents = asRecord(safeRead(() => bb.agents));
  const background = asRecord(safeRead(() => bb.background));
  const server = asRecord(safeRead(() => bb.server));
  const sdkValue: unknown = safeRead(() => bb.sdk);
  const sdkBound = sdkValue !== undefined && sdkValue !== null;
  const threads = sdkBound ? asRecord((sdkValue as { threads?: unknown }).threads) : undefined;

  const shape: RuntimeProbeShape = {};
  if (agents !== undefined) {
    shape.agents = agents;
  }
  if (background !== undefined) {
    shape.background = background;
  }
  if (server !== undefined) {
    shape.server = server;
  }
  if (sdkBound) {
    shape.sdk = threads !== undefined ? { threads } : {};
  }

  const vkCapabilities = detectVkCapabilities(shape);
  const runtimeMode = resolveRuntimeMode(vkCapabilities);
  const detectedFlags = Object.keys(vkCapabilities).filter(
    (key) => vkCapabilities[key as keyof VkCapabilityFlags],
  );
  createLogger("CoreBridgeRepo").debug("probe", "Runtime probe completed", {
    sdkBound,
    runtimeMode,
    detectedFlags,
  });
  return { sdkBound, runtimeMode, vkCapabilities };
}

function extractThreadId(value: unknown): { threadId: string; reused: boolean } | null {
  const record = asRecord(value);
  if (record === undefined) {
    return null;
  }
  const nestedThread = asRecord(record["thread"]);
  const candidates = [
    record["threadId"],
    record["id"],
    nestedThread?.["id"],
    nestedThread?.["threadId"],
  ];
  const threadId = candidates.find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "");
  if (threadId === undefined) {
    return null;
  }
  return { threadId, reused: record["reused"] === true };
}

function readThreadsArea(bb: BbPluginApi): Record<string, unknown> | undefined {
  const sdkValue: unknown = safeRead(() => bb.sdk);
  if (sdkValue === undefined || sdkValue === null) {
    return undefined;
  }
  return asRecord((sdkValue as { threads?: unknown }).threads);
}

function isLiveThread(thread: unknown): boolean {
  const record = asRecord(thread);
  if (record === undefined) {
    return false;
  }
  const deletedAt = record["deletedAt"];
  const archivedAt = record["archivedAt"];
  const deleted = deletedAt !== null && deletedAt !== undefined;
  const archived = archivedAt !== null && archivedAt !== undefined;
  return !deleted && !archived;
}

function normalizeToArray(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  const record = asRecord(value);
  if (record === undefined) {
    return [];
  }
  const keys = ["items", "threads", "rows", "results"];
  for (const key of keys) {
    if (Array.isArray(record[key])) {
      return record[key] as unknown[];
    }
  }
  return [];
}

const envCatalogListOutputSchema = z.object({
  variables: z.array(z.object({ name: z.string() })),
});

function utf8JsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return new TextEncoder().encode(serialized ?? "null").length;
}

function emptyResolvedThreadWorkspace(threadId: string): ResolvedThreadWorkspace {
  return {
    threadId,
    projectId: null,
    environmentId: null,
    workspacePath: null,
    hostId: null,
    isGitRepo: false,
    branchName: null,
  };
}

function unavailableEnvCatalogStatuses(keyNames: readonly string[]): Record<string, EnvCatalogKeyStatus> {
  const statuses: Record<string, EnvCatalogKeyStatus> = {};
  for (const keyName of keyNames) {
    statuses[keyName] = { present: false, source: "unavailable" };
  }
  return statuses;
}
const ENVIRONMENTS_PER_PAGE = 200;

export function createBbRuntimeRepo(bb: BbPluginApi, options?: BbRuntimeRepoOptions): BbRuntimeRepo {
  const logger = options?.logger ?? createLogger("CoreBridgeRepo");

  function ensureThreadKeyTable(): Database.Database | null {
    const storage = safeRead(() => bb.storage);
    if (storage === undefined || storage === null) {
      return null;
    }
    try {
      const db = storage.database();
      storage.migrate(db, [...CORE_BRIDGE_MIGRATION_STATEMENTS]);
      return db;
    } catch (error) {
      logger.debug("ensureThreadKeyTable", "Thread-key table unavailable", { error });
      return null;
    }
  }

  function lookupThreadKey(threadKey: string): ThreadKeyRecord | null {
    const db = ensureThreadKeyTable();
    if (db === null) {
      return null;
    }
    try {
      const row = db
        .prepare(
          "SELECT thread_key, thread_id, role, policy_enforcement, created_at FROM core_bridge_thread_keys WHERE thread_key = ?",
        )
        .get(threadKey) as
        | {
            thread_key: string;
            thread_id: string;
            role: OrchestratorRole;
            policy_enforcement: PolicyEnforcementMode;
            created_at: number;
          }
        | undefined;
      if (row === undefined) {
        return null;
      }
      return {
        threadKey: row.thread_key,
        threadId: row.thread_id,
        role: row.role,
        policyEnforcement: row.policy_enforcement,
        createdAt: row.created_at,
      };
    } catch {
      return null;
    }
  }

  function saveThreadKey(record: SaveThreadKeyParams): void {
    const db = ensureThreadKeyTable();
    if (db === null) {
      return;
    }
    db.prepare(
      "INSERT INTO core_bridge_thread_keys (thread_key, thread_id, role, policy_enforcement, created_at) " +
        "VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(thread_key) DO UPDATE SET " +
        "thread_id = excluded.thread_id, " +
        "role = excluded.role, " +
        "policy_enforcement = excluded.policy_enforcement, " +
        "created_at = excluded.created_at",
    ).run(record.threadKey, record.threadId, record.role, record.policyEnforcement, record.createdAt);
  }

  function deleteThreadKey(threadKey: string): void {
    const db = ensureThreadKeyTable();
    if (db === null) {
      return;
    }
    try {
      db.prepare("DELETE FROM core_bridge_thread_keys WHERE thread_key = ?").run(threadKey);
    } catch {
      // Best-effort cleanup; a missing table means there is nothing to delete.
    }
  }

  function lookupRoleByThreadId(threadId: string): OrchestratorRole | null {
    if (threadId.trim() === "") {
      return null;
    }
    const db = ensureThreadKeyTable();
    if (db === null) {
      return null;
    }
    try {
      const row = db
        .prepare("SELECT role FROM core_bridge_thread_keys WHERE thread_id = ? LIMIT 1")
        .get(threadId) as { role: string } | undefined;
      return row !== undefined && Object.prototype.hasOwnProperty.call(ROLE_POLICY_PROFILES, row.role)
        ? row.role as OrchestratorRole
        : null;
    } catch {
      return null;
    }
  }

  const pendingSpawnRolesByProject = new Map<string, OrchestratorRole[]>();

  function isValidRole(value: unknown, instructionsByRole: ReadonlyMap<OrchestratorRole, string>): value is OrchestratorRole {
    return typeof value === "string" && instructionsByRole.has(value as OrchestratorRole);
  }

  function resolveRoleFromConfigureContext(
    ctx: unknown,
    instructionsByRole: ReadonlyMap<OrchestratorRole, string>,
  ): OrchestratorRole | null {
    const rec = asRecord(ctx);
    const pluginMeta = asRecord(rec?.["pluginMetadata"]);
    if (isValidRole(pluginMeta?.["role"], instructionsByRole)) {
      return pluginMeta["role"];
    }
    const threadObj = asRecord(rec?.["thread"]);
    const threadId =
      typeof threadObj?.["id"] === "string"
        ? threadObj["id"]
        : typeof rec?.["threadId"] === "string"
          ? rec["threadId"]
          : "";
    if (threadId === "") {
      return null;
    }
    return lookupRoleByThreadId(threadId);
  }

  function registerSessionPolicies(
    policies: readonly RoleSessionPolicy[],
    options?: RegisterSessionPoliciesOptions,
  ): RegisterSessionPoliciesResult {
    const registeredRoles = policies.map((policy) => policy.role);
    const pluginToolNames = [...(options?.pluginToolNames ?? [])];
    const resolveComposerConfig = options?.resolveComposerConfig;
    const instructionsByRole = new Map<OrchestratorRole, string>(
      policies.map((policy) => [policy.role, policy.fallbackInstructions] as const),
    );
    const agents = asRecord(safeRead(() => bb.agents));
    const vkSessionPolicy = asFn(agents?.["experimental_vkSessionPolicy"]);
    const hasRequiredSessionPolicy = asFn(agents?.["experimental_vkRequiredSessionPolicy"]) !== undefined;
    let vkEnforcedRegistered = false;
    if (vkSessionPolicy !== undefined) {
      try {
        // Real BB 0.52-vk expects a single resolver function (context) => policy | null.
        // Returning null lets per-thread experimental_vkRequiredSessionPolicy and host defaults apply.
        vkSessionPolicy((_ctx: unknown) => null);
        vkEnforcedRegistered = hasRequiredSessionPolicy;
      } catch (error) {
        logger.warn("registerSessionPolicies", "VK session policy resolver registration failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const extractConfigureThreadId = (ctx: unknown): string => {
      const rec = asRecord(ctx);
      const thread = asRecord(rec?.["thread"]);
      if (typeof thread?.["id"] === "string" && thread["id"] !== "") {
        return thread["id"];
      }
      return typeof rec?.["threadId"] === "string" ? rec["threadId"] : "";
    };

    const extractConfigureParentThreadId = (ctx: unknown): string | null => {
      const rec = asRecord(ctx);
      const thread = asRecord(rec?.["thread"]);
      const raw = thread?.["parentThreadId"] ?? rec?.["parentThreadId"];
      return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
    };

    const extractConfigureProjectId = (ctx: unknown): string | null => {
      const rec = asRecord(ctx);
      const project = asRecord(rec?.["project"]);
      const raw = project?.["id"] ?? rec?.["projectId"];
      return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
    };

    const extractConfigureEnvironment = (ctx: unknown): { id: string | null; path: string | null } => {
      const rec = asRecord(ctx);
      const env = asRecord(rec?.["environment"]);
      const id = typeof env?.["id"] === "string" && env["id"].trim() !== "" ? env["id"].trim() : null;
      const path = typeof env?.["path"] === "string" && env["path"].trim() !== "" ? env["path"].trim() : null;
      return { id, path };
    };

    const extractConfigureHostId = (ctx: unknown): string | null => {
      const id = asRecord(asRecord(ctx)?.["host"])?.["id"];
      return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
    };

    const extractConfigureProviderId = (ctx: unknown): string | null => {
      const id = asRecord(asRecord(ctx)?.["provider"])?.["id"];
      return typeof id === "string" && id !== "" ? id : null;
    };

    const extractConfigureMetadataComposerPrefs = (ctx: unknown): unknown => {
      const rec = asRecord(ctx);
      const thread = asRecord(rec?.["thread"]);
      const pluginMeta = asRecord(thread?.["pluginMetadata"]) ?? asRecord(rec?.["pluginMetadata"]);
      const ownMeta = asRecord(pluginMeta?.["graph-orchestrator"]) ?? pluginMeta;
      return ownMeta?.["composerPrefs"];
    };

    const configure = asFn(agents?.["configure"]);
    if (configure !== undefined) {
      try {
        configure((ctx: unknown) => {
          const role = resolveRoleFromConfigureContext(ctx, instructionsByRole);
          const metadata = asRecord(asRecord(ctx)?.["pluginMetadata"]) ?? {};
          // Its limits reach stock BB in no other way. Outside a run such an agent hands in no form, so it gets no tool at all.
          const isLimited = AGENT_ACCESS_KINDS.some((access) => access === metadata["access"]);
          const stageTools = options?.stageToolsFor?.({ threadId: extractConfigureThreadId(ctx), metadata }) ?? (isLimited ? [] : null);
          if (role !== null || stageTools !== null) {
            const instructions = role === null ? undefined : instructionsByRole.get(role);
            logger.debug("registerSessionPolicies", "Resolved role-scoped agent configuration", {
              role,
              hasInstructions: instructions !== undefined,
              stageAgent: stageTools !== null,
            });
            const tools = [...(stageTools ?? pluginToolNames)];
            return instructions !== undefined ? { tools, skills: [], instructions } : { tools, skills: [] };
          }
          const threadId = extractConfigureThreadId(ctx);
          const isChildThread = extractConfigureParentThreadId(ctx) !== null;
          const projectId = extractConfigureProjectId(ctx);
          const env = extractConfigureEnvironment(ctx);
          if (resolveComposerConfig !== undefined) {
            const composerCfg = resolveComposerConfig(threadId, {
              metadataComposerPrefs: extractConfigureMetadataComposerPrefs(ctx),
              allowDefaultFallback: !isChildThread,
              isChildThread,
              projectId,
              environmentId: env.id,
              workspacePath: env.path,
              hostId: extractConfigureHostId(ctx),
              providerId: extractConfigureProviderId(ctx),
            });
            if (composerCfg !== null) {
              const { instructions } = composerCfg;
              return { tools: [...composerCfg.tools], skills: [...(composerCfg.skills ?? [])], ...(instructions === undefined ? {} : { instructions }) };
            }
          }
          // A helper that another chat or plugin started has no part in the orchestrator.
          if (isChildThread) {
            logger.debug("registerSessionPolicies", "Unrelated child thread gets no tools", { threadId, projectId, tools: [] });
            return { tools: [], skills: [] };
          }
          return { tools: [...pluginToolNames], skills: [] };
        });
      } catch (error) {
        logger.warn("registerSessionPolicies", "agents.configure registration skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return {
        mode: vkEnforcedRegistered ? "vk-enforced" : "stock-advisory",
        registeredRoles,
      };
    }

    if (vkEnforcedRegistered) {
      return { mode: "vk-enforced", registeredRoles };
    }

    const contributeInstructions = asFn(agents?.["contributeInstructions"]);
    if (contributeInstructions !== undefined) {
      try {
        contributeInstructions((ctx: unknown) => {
          const rec = asRecord(ctx);
          const threadId = typeof rec?.["threadId"] === "string" ? rec["threadId"] : "";
          const projectId = typeof rec?.["projectId"] === "string" ? rec["projectId"] : "";
          let role = lookupRoleByThreadId(threadId);
          if (role === null && projectId !== "") {
            const inflight = pendingSpawnRolesByProject.get(projectId);
            if (inflight !== undefined && inflight.length > 0) {
              role = inflight[inflight.length - 1] ?? null;
            }
          }
          if (role !== null) {
            const instructions = instructionsByRole.get(role) ?? null;
            logger.debug("registerSessionPolicies", "Resolved role-scoped stock instructions", {
              threadId,
              role,
              matched: instructions !== null,
            });
            return instructions;
          }
          if (threadId !== "" && resolveComposerConfig !== undefined) {
            const composerCfg = resolveComposerConfig(threadId);
            return composerCfg?.instructions ?? null;
          }
          return null;
        });
      } catch (error) {
        logger.warn("registerSessionPolicies", "contributeInstructions registration skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { mode: "stock-advisory", registeredRoles };
    }
    return { mode: "stock-advisory", registeredRoles };
  }
const VK_PM_ALLOWED_PLUGINS = [
  "graph-orchestrator",
  "bb-guide",
  "env-catalog",
  "git",
  "ai-workspace",
  "hindsight-memory",
] as const;

const VK_WORKER_ALLOWED_PLUGINS = [
  "graph-orchestrator",
  "bb-guide",
  "env-catalog",
  "git",
] as const;

interface VkWireRequiredSessionPolicy {
  version: 1;
  policy: Partial<AgentAccessPolicy>;
}

function toVkWireRequiredSessionPolicy(
  raw: unknown,
  access: AgentAccess | undefined,
  worksOnRunStage: boolean,
): VkWireRequiredSessionPolicy | undefined {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    return undefined;
  }
  if (access !== undefined) {
    return { version: 1, policy: agentAccessPolicy(access, worksOnRunStage) };
  }
  const rec = raw as Record<string, unknown>;
  if (rec["version"] === 1 && typeof rec["policy"] === "object" && rec["policy"] !== null) {
    return rec as unknown as VkWireRequiredSessionPolicy;
  }
  const role = typeof rec["role"] === "string" ? rec["role"] : "";
  const allowed = role === "pm-readonly" ? [...VK_PM_ALLOWED_PLUGINS] : [...VK_WORKER_ALLOWED_PLUGINS];
  return {
    version: 1,
    policy: {
      bbPlugins: {
        mode: "allow",
        names: allowed,
      },
    },
  };
}

/** BB refuses the profile unless the hash matches: SHA-256 over the JSON with sorted keys. */
function preparedReadingAgent(instructions: string): Record<string, unknown> {
  const source = readingAgentSource(instructions);
  return { ...source, sourceHash: createHash("sha256").update(JSON.stringify(source)).digest("hex") };
}

/** Providers whose threads BB can limit. For them a bare HTTP 500 is a real fault, not a refused limit. */
const PROVIDERS_WITH_LIMITS: ReadonlySet<string> = new Set([
  "claude-code", "codex", "acp-opencode", "acp-cursor", "devin", "zcode", "acp-antigravity", "opencode2",
]);

/** What a failed start says about the limits: `unclear` is worth asking once more with the same ones. */
function readLimitError(error: unknown, providerId: string | undefined): "refused" | "unclear" | "other" {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("vk_required_session_policy_unsupported") || message.includes("vk_compiled_main_agent_")) {
    return "refused";
  }
  // bb-app 0.52.0-vk hides "vk_required_session_policy_unsupported_provider" behind this text. Taking
  // every 500 for it would start an agent without its limits after any short fault of BB.
  if (!message.includes("HTTP 500: Internal server error")) return "other";
  const provider = providerId?.trim() ?? "";
  return provider === "" ? "unclear" : PROVIDERS_WITH_LIMITS.has(provider) ? "other" : "refused";
}

function buildModelExecutionFields(params: SpawnKeyedThreadParams): Record<string, unknown> {
  const providerId = params.providerId?.trim();
  const model = params.model?.trim();
  const reasoningLevel = params.reasoningLevel?.trim();
  const serviceTier = params.serviceTier?.trim();
  return {
    ...(providerId !== undefined && providerId !== "" ? { providerId } : {}),
    ...(model !== undefined && model !== "" && model !== "default" ? { model } : {}),
    ...(reasoningLevel !== undefined && reasoningLevel !== "" && reasoningLevel !== "default"
      ? { reasoningLevel }
      : {}),
    ...(serviceTier !== undefined && serviceTier !== "" && serviceTier !== "default" ? { serviceTier } : {}),
  };
}

  // Stock spawn is not atomic with the local key registry. Only an unresolved
  // request needs this lookup, which must distinguish an empty list from an outage.
  async function recoverStockThread(
    threads: Record<string, unknown>, projectId: string, { threadKey, role }: Pick<SpawnKeyedThreadParams, "threadKey" | "role">,
  ): Promise<string | null> {
    const isWanted = (metadata: Record<string, unknown> | undefined): boolean => {
      if (metadata?.["threadKey"] !== threadKey) return false;
      if (typeof metadata["role"] === "string" && metadata["role"] !== role) throw new Error("The thread key " + threadKey + " belongs to other work");
      return true;
    };
    const list = asFn(threads["list"]);
    const metadataList = asFn(threads["experimental_listPluginMetadata"]);
    const getMetadata = asFn(threads["getPluginMetadata"]);
    if (!list) throw new Error("Cannot verify the outcome of the pending stock spawn");
    const limit = 100;
    const seen = new Set<string>();
    for (let offset = 0; ; offset += limit) {
      const page = await list({ projectId, archived: false, includeHidden: true, limit, offset });
      if (!Array.isArray(page)) throw new Error("Stock thread listing unavailable during spawn recovery");
      const threadIds: string[] = [];
      for (const row of page) {
        const id = extractThreadId(row)?.threadId;
        if (!id || seen.has(id)) throw new Error("Incomplete stock thread listing during spawn recovery");
        seen.add(id);
        if (!isLiveThread(row)) continue;
        const inline = asRecord(asRecord(row)?.["pluginMetadata"]);
        if (isWanted(inline)) return id;
        threadIds.push(id);
      }
      if (threadIds.length > 0 && metadataList) {
        const result = asRecord(await metadataList({ threadIds }));
        const rows = result?.["threads"];
        if (!Array.isArray(rows)) throw new Error("Stock thread metadata unavailable during spawn recovery");
        for (const item of rows) {
          const row = asRecord(item);
          const id = row?.["threadId"];
          if (typeof id === "string" && threadIds.includes(id) && isWanted(asRecord(row?.["metadata"]))) return id;
        }
      } else {
        for (const threadId of threadIds) {
          if (!getMetadata) throw new Error("Cannot confirm absence of a pending stock thread");
          const metadata = asRecord(await getMetadata({ threadId }));
          if (isWanted(metadata)) return threadId;
        }
      }
      if (page.length < limit) return null;
    }
  }

  /** Starts that are on their way. Whoever asks for the same key meanwhile gets the same chat. */
  const startsByKey = new Map<string, { work: string; start: Promise<SpawnKeyedThreadResult> }>();

  async function spawnKeyedThread(params: SpawnKeyedThreadParams): Promise<SpawnKeyedThreadResult> {
    const options = asRecord(params.spawnResult.spawnOptions);
    const work = [params.projectId ?? options?.["projectId"], params.environmentId ?? options?.["environmentId"], params.role].map((part) => String(part ?? "").trim()).join(" ");
    const other = startsByKey.get(params.threadKey);
    if (other !== undefined) {
      if (other.work !== work) throw new Error("The thread key " + params.threadKey + " is in use for other work");
      return { ...await other.start, reused: true };
    }
    const start = startKeyedThread(params);
    startsByKey.set(params.threadKey, { work, start });
    try {
      return await start;
    } finally {
      startsByKey.delete(params.threadKey);
    }
  }

  async function startKeyedThread(params: SpawnKeyedThreadParams): Promise<SpawnKeyedThreadResult> {
    const threads = readThreadsArea(bb);
    if (threads === undefined) {
      throw new Error("BB SDK threads area is unavailable (SDK not bound)");
    }
    const modelExecutionFields = buildModelExecutionFields(params);
    const vkSpawnKeyed = asFn(threads["experimental_vkSpawnKeyed"]);
    if (vkSpawnKeyed !== undefined) {
      const spawnOptions = params.spawnResult.spawnOptions as unknown as Record<string, unknown>;
      const rawProjectId = params.projectId ?? spawnOptions["projectId"];
      const projectId = typeof rawProjectId === "string" ? rawProjectId.trim() : "";
      const rawEnvironmentId = params.environmentId ?? spawnOptions["environmentId"];
      const environment: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"] =
        typeof rawEnvironmentId === "string" && rawEnvironmentId.trim() !== ""
          ? { type: "reuse", environmentId: rawEnvironmentId.trim() }
          : { type: "project-default" };
      const metadata = asRecord(spawnOptions["metadata"]) ?? {};
      const title = typeof spawnOptions["title"] === "string" ? spawnOptions["title"] : undefined;
      const prompt = typeof spawnOptions["prompt"] === "string" ? spawnOptions["prompt"] : "";
      const vkWirePolicy = toVkWireRequiredSessionPolicy(
        spawnOptions["experimental_vkRequiredSessionPolicy"],
        params.access,
        metadata["stage"] !== undefined || metadata["v2Stage"] !== undefined,
      );
      // Only Claude Code takes a prepared agent, and only there can a shell be withheld.
      const readingAgent =
        vkWirePolicy !== undefined && params.access === "review" && params.providerId?.trim() === "claude-code" &&
          asFn(asRecord(safeRead(() => bb.agents))?.["experimental_vkCompiledMainAgent"]) !== undefined
          ? preparedReadingAgent(ROLE_POLICY_PROFILES[params.role].instructions)
          : undefined;
      const vkQuietChild = spawnOptions["experimental_vkQuietChild"];
      const parentThreadId =
        typeof params.parentThreadId === "string" && params.parentThreadId.trim() !== ""
          ? params.parentThreadId.trim()
          : undefined;
      const parentNotifications =
        params.parentNotifications ?? (parentThreadId !== undefined ? "off" : undefined);
      const buildVkPayload = (includePolicy: boolean, includeAgent: boolean): Record<string, unknown> => ({
        key: params.threadKey,
        ...(projectId !== "" ? { projectId } : {}),
        ...(parentThreadId !== undefined ? { parentThreadId } : {}),
        ...(parentNotifications !== undefined ? { parentNotifications } : {}),
        ...modelExecutionFields,
        environment,
        prompt,
        ...(title !== undefined ? { title } : {}),
        pluginMetadata: {
          ...metadata,
          threadKey: params.threadKey,
          role: params.role,
          ...(params.access === undefined ? {} : { access: params.access }),
          ...(parentThreadId !== undefined ? { parentThreadId } : {}),
          policyEnforcement: includePolicy && vkWirePolicy !== undefined ? "vk-enforced" : "stock-advisory",
          ...(vkQuietChild === true ? { experimental_vkQuietChild: true } : {}),
        },
        ...(includePolicy && vkWirePolicy !== undefined
          ? { experimental_vkRequiredSessionPolicy: vkWirePolicy }
          : {}),
        ...(includeAgent ? { experimental_vkCompiledMainAgent: readingAgent } : {}),
      });
      const inflightQueue = projectId !== "" ? (pendingSpawnRolesByProject.get(projectId) ?? []) : null;
      if (inflightQueue !== null) {
        inflightQueue.push(params.role);
        pendingSpawnRolesByProject.set(projectId, inflightQueue);
      }
      let effectivePolicyEnforcement: PolicyEnforcementMode =
        vkWirePolicy !== undefined ? params.spawnResult.policyEnforcement : "stock-advisory";
      let raw: unknown;
      try {
        // Each step gives up one limit the target BB may not know; the last one always works.
        const launches = [
          ...(readingAgent !== undefined ? [{ policy: true, agent: true }] : []),
          ...(vkWirePolicy !== undefined ? [{ policy: true, agent: false }] : []),
          { policy: false, agent: false },
        ];
        let askedAgain = false;
        for (let index = 0; ;) {
          const launch = launches[index]!;
          try {
            raw = await vkSpawnKeyed(buildVkPayload(launch.policy, launch.agent));
            if (!launch.policy) effectivePolicyEnforcement = "stock-advisory";
            break;
          } catch (error) {
            const answer = readLimitError(error, params.providerId);
            if (index === launches.length - 1 || answer === "other") throw error;
            if (answer === "unclear" && !askedAgain) {
              askedAgain = true;
              continue;
            }
            index += 1;
            logger.warn(
              "spawnKeyedThread",
              "BB did not start the agent with these limits; retrying with fewer",
              {
                threadKey: params.threadKey,
                role: params.role,
                projectId,
                refusedPreparedAgent: launch.agent,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
        }
      } finally {
        if (inflightQueue !== null) {
          const idx = inflightQueue.lastIndexOf(params.role);
          if (idx >= 0) {
            inflightQueue.splice(idx, 1);
          }
          if (inflightQueue.length === 0) {
            pendingSpawnRolesByProject.delete(projectId);
          }
        }
      }
      const extracted = extractThreadId(raw);
      if (extracted === null) {
        throw new Error("experimental_vkSpawnKeyed returned no thread id");
      }
      const actualModel = extractThreadModel(raw);
      try {
        saveThreadKey({
          threadKey: params.threadKey,
          threadId: extracted.threadId,
          role: params.role,
          policyEnforcement: effectivePolicyEnforcement,
          createdAt: Date.now(),
        });
      } catch {
        // Non-fatal: VK key registry already holds ownership.
      }
      return {
        threadId: extracted.threadId,
        reused: extracted.reused,
        policyEnforcement: effectivePolicyEnforcement,
        via: "vk-spawn-keyed",
        ...(actualModel.providerId === null ? {} : { providerId: actualModel.providerId }),
        ...(actualModel.model === null ? {} : { model: actualModel.model }),
      };
    }

    const existingRecord = lookupThreadKey(params.threadKey);
    if (existingRecord !== null) {
      const getThread = asFn(threads["get"]);
      if (getThread === undefined) {
        return {
          threadId: existingRecord.threadId,
          reused: true,
          policyEnforcement: existingRecord.policyEnforcement,
          via: "stock-sqlite-key",
        };
      }
      // An unreadable thread is not evidence that the first worker disappeared.
      const current = await getThread({ threadId: existingRecord.threadId });
      if (current === undefined) throw new Error("Stock thread lookup returned no result");
      const chat = asRecord(asRecord(current)?.["thread"] ?? current);
      if (isLiveThread(chat)) {
        const wanted = params.projectId ?? asRecord(params.spawnResult.spawnOptions)?.["projectId"];
        const isOtherProject = typeof wanted === "string" && typeof chat?.["projectId"] === "string" && chat["projectId"] !== wanted.trim();
        if (isOtherProject || existingRecord.role !== params.role) {
          throw new Error("The thread key " + params.threadKey + " belongs to other work, in chat " + existingRecord.threadId);
        }
        const actualModel = extractThreadModel(chat);
        return {
          threadId: existingRecord.threadId,
          reused: true,
          policyEnforcement: existingRecord.policyEnforcement,
          via: "stock-sqlite-key",
          ...(actualModel.providerId === null ? {} : { providerId: actualModel.providerId }),
          ...(actualModel.model === null ? {} : { model: actualModel.model }),
        };
      }
    }

    // Whatever was planned: this way of starting a chat carries no limits that BB would hold.
    const policyEnforcement: PolicyEnforcementMode = "stock-advisory";
    const spawnFn = asFn(threads["spawn"]);
    if (spawnFn === undefined) {
      throw new Error("BB SDK threads.spawn is unavailable (SDK not bound)");
    }
    // Stock BB 0.52.0: conform strictly to SDK CreateThreadRequest / ThreadSpawnArgs.
    // experimental_vk* keys are never forwarded, and environment uses the discriminated union.
    const spawnOptions = params.spawnResult.spawnOptions as unknown as Record<string, unknown>;
    const rawProjectId = params.projectId ?? spawnOptions["projectId"];
    if (typeof rawProjectId !== "string" || rawProjectId.trim() === "") {
      throw new Error("Stock BB threads.spawn requires a non-empty projectId");
    }
    const projectId = rawProjectId.trim();
    const rawEnvironmentId = params.environmentId ?? spawnOptions["environmentId"];
    const environment: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"] =
      typeof rawEnvironmentId === "string" && rawEnvironmentId.trim() !== ""
        ? { type: "reuse", environmentId: rawEnvironmentId.trim() }
        : { type: "project-default" };
    const metadata = asRecord(spawnOptions["metadata"]) ?? {};
    const title = typeof spawnOptions["title"] === "string" ? spawnOptions["title"] : undefined;
    const prompt = typeof spawnOptions["prompt"] === "string" ? spawnOptions["prompt"] : "";
    const parentThreadId =
      typeof params.parentThreadId === "string" && params.parentThreadId.trim() !== ""
        ? params.parentThreadId.trim()
        : undefined;
    const parentNotifications =
      params.parentNotifications ?? (parentThreadId !== undefined ? "off" : undefined);
    const cleanArgs: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] = {
      projectId,
      ...(parentThreadId !== undefined ? { parentThreadId } : {}),
      ...(parentNotifications !== undefined ? { parentNotifications } : {}),
      ...modelExecutionFields,
      environment,
      prompt,
      ...(title !== undefined ? { title } : {}),
      pluginMetadata: {
        ...(metadata as Record<string, never>),
        threadKey: params.threadKey,
        role: params.role,
        ...(params.access === undefined ? {} : { access: params.access }),
        ...(parentThreadId !== undefined ? { parentThreadId } : {}),
        policyEnforcement,
      },
    };
    const pendingKey = "stock-spawn:" + params.threadKey;
    const recordStockThread = async (threadId: string): Promise<void> => {
      saveThreadKey({
        threadKey: params.threadKey, threadId, role: params.role,
        policyEnforcement, createdAt: Date.now(),
      });
      if (lookupThreadKey(params.threadKey)?.threadId !== threadId) {
        throw new Error("Stock thread key could not be persisted");
      }
      await kvDelete(pendingKey);
    };
    if (await kvGet<boolean>(pendingKey)) {
      const threadId = await recoverStockThread(threads, projectId, params);
      if (threadId !== null) {
        await recordStockThread(threadId);
        logger.info("spawnKeyedThread", "[FIX:C7] Recovered stock spawn from plugin metadata", {
          threadKey: params.threadKey, threadId,
        });
        return { threadId, reused: true, policyEnforcement, via: "stock-sqlite-key" };
      }
    }
    await kvSet(pendingKey, true);
    const inflightQueue = pendingSpawnRolesByProject.get(projectId) ?? [];
    inflightQueue.push(params.role);
    pendingSpawnRolesByProject.set(projectId, inflightQueue);
    let spawned: unknown;
    try {
      logger.debug("spawnKeyedThread", "Spawning stock BB role thread", {
        threadKey: params.threadKey,
        role: params.role,
        projectId,
        environmentType: environment.type,
      });
      spawned = await spawnFn(cleanArgs);
    } finally {
      const idx = inflightQueue.lastIndexOf(params.role);
      if (idx >= 0) {
        inflightQueue.splice(idx, 1);
      }
      if (inflightQueue.length === 0) {
        pendingSpawnRolesByProject.delete(projectId);
      }
    }
    const extracted = extractThreadId(spawned);
    if (extracted === null) {
      throw new Error("threads.spawn returned no thread id");
    }
    const actualModel = extractThreadModel(spawned);
    await recordStockThread(extracted.threadId);
    return {
      threadId: extracted.threadId,
      reused: false,
      policyEnforcement,
      via: "stock-sqlite-key",
      ...(actualModel.providerId === null ? {} : { providerId: actualModel.providerId }),
      ...(actualModel.model === null ? {} : { model: actualModel.model }),
    };
  }

  async function findThreadByKey(threadKey: string): Promise<FoundKeyedThread | null> {
    const threads = readThreadsArea(bb);
    if (threads === undefined) {
      return null;
    }
    const vkFindByKey = asFn(threads["experimental_vkFindByKey"]);
    if (vkFindByKey !== undefined) {
      const attempts: unknown[] = [threadKey, { key: threadKey }];
      for (const attempt of attempts) {
        try {
          const found = await vkFindByKey(attempt);
          if (found === null || found === undefined) {
            continue;
          }
          const extracted = extractThreadId(found);
          if (extracted === null) {
            continue;
          }
          return { threadKey, threadId: extracted.threadId, thread: found, via: "vk-find-by-key" };
        } catch {
          // Try the next calling convention, then fall through to null.
        }
      }
      return null;
    }
    const existingRecord = lookupThreadKey(threadKey);
    if (existingRecord === null) {
      return null;
    }
    const getThread = asFn(threads["get"]);
    if (getThread === undefined) {
      return {
        threadKey,
        threadId: existingRecord.threadId,
        role: existingRecord.role,
        policyEnforcement: existingRecord.policyEnforcement,
        thread: null,
        via: "stock-sqlite-key",
      };
    }
    try {
      const current = await getThread({ threadId: existingRecord.threadId });
      if (!isLiveThread(current)) {
        return null;
      }
      return {
        threadKey,
        threadId: existingRecord.threadId,
        role: existingRecord.role,
        policyEnforcement: existingRecord.policyEnforcement,
        thread: current,
        via: "stock-sqlite-key",
      };
    } catch {
      return null;
    }
  }
  async function sendSystemNotice({ shown = "Оркестратор передал агенту сообщение.", ...params }: SendSystemNoticeParams): Promise<SendSystemNoticeResult> {
    const threads = readThreadsArea(bb);
    if (threads === undefined) {
      return { delivered: false, via: "stock-send-unavailable" };
    }
    const vkSystemNotice = asFn(threads["experimental_vkSystemNotice"]);
    if (vkSystemNotice !== undefined) {
      try {
        await vkSystemNotice(params);
        return { delivered: true, via: "vk-system-notice" };
      } catch {
        // Fall through to the stock prefixed send below.
      }
    }
    const send = asFn(threads["send"]);
    if (send === undefined) {
      return { delivered: false, via: "stock-send-unavailable" };
    }
    const text = "[Graph Orchestrator Notice · " + params.title + "] " + params.body;
    const attempts: unknown[][] = [
      // Over the hours of a big plan the owner's chat filled with English instructions that looked like their own words.
      [{ threadId: params.threadId, input: [{ type: "text", text: shown }, { type: "text", text, visibility: "agent-only" }], mode: "auto" }],
      [{ threadId: params.threadId, input: [{ type: "text", text }], mode: "auto" }],
      [params.threadId, { text }],
      [{ threadId: params.threadId, text }],
    ];
    for (const attempt of attempts) {
      try {
        await send(...attempt);
        return { delivered: true, via: "stock-prefixed-send" };
      } catch {
        // Try the next historical send signature.
      }
    }
    return { delivered: false, via: "stock-send-unavailable" };
  }

  async function continueThread({ threadId, text, metadata }: ContinueThreadParams): Promise<boolean> {
    const send = asFn(readThreadsArea(bb)?.["send"]);
    if (send === undefined) return false;
    try {
      await updateThreadPluginMetadata({ threadId, patch: metadata });
      await send({ threadId, input: [{ type: "text", text }], mode: "auto" });
      return true;
    } catch (error) {
      logger.warn("continueThread", "The chat did not take another task", { threadId, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  function detachToolCall(callId: string, reason?: string): DetachToolCallResult {
    const agents = asRecord(safeRead(() => bb.agents));
    const vkDetach = asFn(agents?.["experimental_vkDetachToolCall"]);
    if (vkDetach !== undefined) {
      try {
        vkDetach(callId, reason);
        return { detached: true, via: "vk" };
      } catch {
        // Fall through to the stock no-op below.
      }
    }
    return { detached: false, via: "stock-noop" };
  }

  function registerIsolatedSchedule(
    params: RegisterIsolatedScheduleParams,
  ): RegisterIsolatedScheduleResult {
    const background = asRecord(safeRead(() => bb.background));
    const vkSchedule = asFn(background?.["experimental_vkSchedule"]);
    if (vkSchedule !== undefined) {
      const vkRun = async (ctx?: { signal?: AbortSignal }): Promise<void> => {
        const signal = ctx?.signal ?? new AbortController().signal;
        await params.run(signal);
      };
      const vkOptions: { isolated: boolean; timeoutMs?: number } = {
        isolated: true,
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      };
      try {
        // Real BB 0.52-vk signature: experimental_vkSchedule(name, cron, fn, options).
        vkSchedule(params.name, params.cron, vkRun, vkOptions);
        return { via: "vk-schedule" };
      } catch {
        // Fall through to the stock schedule below.
      }
    }
    const schedule = asFn(background?.["schedule"]);
    if (schedule === undefined) {
      return {
        via: "stock-schedule",
        triggerNow: () => Promise.resolve(params.run(new AbortController().signal)).then(() => undefined),
      };
    }
    let running = false;
    let disposed = false;
    const invoke = async (): Promise<void> => {
      if (disposed || running) {
        return;
      }
      running = true;
      const controller = new AbortController();
      const onParentAbort = (): void => {
        controller.abort();
      };
      if (params.signal !== undefined) {
        if (params.signal.aborted) {
          controller.abort();
        } else {
          params.signal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const timer =
        params.timeoutMs !== undefined
          ? setTimeout(() => {
              controller.abort();
            }, params.timeoutMs)
          : undefined;
      try {
        await params.run(controller.signal);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        params.signal?.removeEventListener("abort", onParentAbort);
        running = false;
      }
    };
    try {
      // BB waits for the end, so that it neither starts the job twice nor calls a failed one done.
      schedule(params.name, params.cron, invoke);
    } catch (error) {
      logger.warn("registerIsolatedSchedule", "BB did not take the job; it runs only when somebody starts it", {
        name: params.name, error: error instanceof Error ? error.message : String(error),
      });
    }
    registerDisposeHook(() => {
      disposed = true;
    });
    return { via: "stock-schedule", triggerNow: invoke };
  }

  function requireKvStorage(): BbPluginApi["storage"]["kv"] {
    const storage = safeRead(() => bb.storage);
    if (storage === undefined || storage === null) {
      throw new Error("BB plugin KV storage is unavailable");
    }
    return storage.kv;
  }

  async function kvGet<T>(key: string): Promise<T | undefined> {
    const value = await requireKvStorage().get<T>(key);
    logger.debug("kvGet", "KV value read", {
      settingKey: key,
      bytes: value === undefined ? 0 : utf8JsonByteLength(value),
    });
    return value;
  }

  async function kvSet<T>(key: string, value: T): Promise<void> {
    const bytes = utf8JsonByteLength(value);
    if (bytes > KV_PAYLOAD_MAX_BYTES) {
      throw new KvPayloadTooLargeError(key, bytes);
    }
    await requireKvStorage().set(key, value);
    logger.debug("kvSet", "KV value written", { settingKey: key, bytes });
  }

  async function kvListKeys(prefix: string): Promise<string[]> {
    return requireKvStorage().list(prefix);
  }

  async function kvDelete(key: string): Promise<void> {
    await requireKvStorage().delete(key);
    logger.debug("kvDelete", "KV value deleted", { settingKey: key });
  }

  async function kvList(prefix?: string): Promise<string[]> {
    const keys = await requireKvStorage().list(prefix);
    logger.debug("kvList", "KV keys listed", {
      count: keys.length,
      hasPrefix: prefix !== undefined,
    });
    return keys;
  }

  function publishRealtime(channel: string, payload: unknown): void {
    const realtime = safeRead(() => bb.realtime);
    if (realtime === undefined || realtime === null || typeof realtime.publish !== "function") {
      logger.warn("publishRealtime", "Realtime publish is unavailable", { channel });
      return;
    }
    try {
      realtime.publish(channel, payload);
      logger.debug("publishRealtime", "Realtime signal published", { channel });
    } catch (error) {
      logger.warn("publishRealtime", "Realtime publish failed", {
        channel,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function requestUserInput<TValue = unknown>(
    request: Parameters<BbPluginApi["ui"]["requestInput"]>[0],
    options?: RequestUserInputOptions,
  ): Promise<RequestUserInputResult<TValue>> {
    const ui = safeRead(() => bb.ui);
    logger.debug("requestUserInput", "User input requested", { rendererId: request.rendererId });
    if (ui === undefined || ui === null || typeof ui.requestInput !== "function") {
      logger.warn("requestUserInput", "User input bridge is unavailable", { rendererId: request.rendererId });
      return { outcome: "cancelled", reason: "request-aborted" };
    }
    const result = (await ui.requestInput(request, options)) as RequestUserInputResult<TValue>;
    logger.debug("requestUserInput", "User input settled", {
      rendererId: request.rendererId,
      outcome: result.outcome,
    });
    return result;
  }

  async function resolveThreadWorkspace(
    params: ResolveThreadWorkspaceParams,
  ): Promise<ResolvedThreadWorkspace> {
    const empty = emptyResolvedThreadWorkspace(params.threadId);
    const sdk = safeRead(() => bb.sdk);
    if (sdk === undefined || sdk.threads === undefined || typeof sdk.threads.get !== "function") {
      logger.warn("resolveThreadWorkspace", "Thread lookup is unavailable", { threadId: params.threadId });
      return empty;
    }
    const threads = sdk.threads;

    let thread: SdkThreadGetResult;
    try {
      thread = await threads.get({ threadId: params.threadId, signal: params.signal });
    } catch (error) {
      logger.warn("resolveThreadWorkspace", "Thread lookup failed", {
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ...empty, isUnanswered: true };
    }

    const projectId = typeof thread.projectId === "string" ? thread.projectId : null;
    const environmentId = typeof thread.environmentId === "string" ? thread.environmentId : null;
    const resolved: ResolvedThreadWorkspace = { ...empty, projectId, environmentId };
    if (environmentId === null) {
      logger.debug("resolveThreadWorkspace", "Thread workspace resolved", {
        threadId: params.threadId,
        environmentId,
        hostId: null,
        hasPath: false,
      });
      return resolved;
    }

    const environments = sdk.environments;
    if (environments === undefined || typeof environments.get !== "function") {
      logger.warn("resolveThreadWorkspace", "Environment lookup is unavailable", {
        threadId: params.threadId,
        environmentId,
      });
      return resolved;
    }

    try {
      const environment = await environments.get({
        environmentId,
        signal: params.signal,
      });
      resolved.workspacePath = environment.path;
      resolved.hostId = environment.hostId;
      resolved.isGitRepo = environment.isGitRepo;
      resolved.branchName = environment.branchName;
    } catch (error) {
      logger.warn("resolveThreadWorkspace", "Environment lookup failed", {
        threadId: params.threadId,
        environmentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    logger.debug("resolveThreadWorkspace", "Thread workspace resolved", {
      threadId: params.threadId,
      environmentId,
      hostId: resolved.hostId,
      hasPath: resolved.workspacePath !== null,
    });
    return resolved;
  }

  function trimNonEmpty(value: unknown): string | null {
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  }

  function extractThreadModel(raw: unknown): { providerId: string | null; model: string | null } {
    const rec = asRecord(raw);
    const threadObj = asRecord(rec?.["thread"]) ?? rec;
    if (threadObj === undefined) return { providerId: null, model: null };
    const execOpts = asRecord(threadObj["executionOptions"]) ?? asRecord(threadObj["defaultExecutionOptions"]);
    const providerId = trimNonEmpty(threadObj["providerId"]) ?? trimNonEmpty(execOpts?.["providerId"]);
    const model = trimNonEmpty(threadObj["model"]) ?? trimNonEmpty(execOpts?.["model"]);
    return { providerId, model };
  }

  async function readThreadModelInfo(
    threads: Record<string, unknown>,
    threadId: string,
    signal: AbortSignal | undefined,
    threadObj: Record<string, unknown>,
  ): Promise<{ providerId: string | null; model: string | null }> {
    const direct = extractThreadModel(threadObj);
    if (direct.model !== null) return direct;
    const getOpts = asFn(threads["defaultExecutionOptions"]);
    if (getOpts === undefined) return direct;
    try {
      const opts = asRecord(await getOpts({
        threadId,
        ...(signal === undefined ? {} : { signal }),
      }));
      const model = trimNonEmpty(opts?.["model"]);
      const providerId = direct.providerId ?? trimNonEmpty(opts?.["providerId"]);
      return { providerId, model };
    } catch {
      return direct;
    }
  }

  function timestampOrNull(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  async function readLatestThreadActivity(
    threads: Record<string, unknown>,
    threadId: string,
    signal: AbortSignal | undefined,
    fallbackCreatedAt: unknown,
  ): Promise<{
    signalKind: "thread-events" | "unavailable" | "error";
    lastActivityAt: number | null;
  }> {
    const events = asRecord(threads["events"]);
    const listEvents = asFn(events?.["list"]);
    if (listEvents === undefined) {
      return { signalKind: "unavailable", lastActivityAt: null };
    }
    try {
      const rawEvents = await listEvents({
        threadId,
        order: "desc",
        limit: 1,
        ...(signal === undefined ? {} : { signal }),
      });
      const latest = asRecord(normalizeToArray(rawEvents)[0]);
      return {
        signalKind: "thread-events",
        lastActivityAt: timestampOrNull(latest?.["createdAt"]) ?? timestampOrNull(fallbackCreatedAt),
      };
    } catch {
      return { signalKind: "error", lastActivityAt: null };
    }
  }

  async function readThreadTokenUsage(
    threads: Record<string, unknown>,
    threadId: string,
    signal: AbortSignal | undefined,
  ): Promise<ThreadTokenUsageSummary | undefined> {
    const listEvents = asFn(asRecord(threads["events"])?.["list"]);
    if (listEvents === undefined) return undefined;
    try {
      const events: unknown[] = [];
      let afterSeq: number | undefined;
      for (let page = 0; page < MAX_USAGE_EVENT_PAGES; page += 1) {
        const rows = normalizeToArray(await listEvents({
          threadId,
          types: [TOKEN_USAGE_EVENT, CONTEXT_WINDOW_EVENT],
          order: "asc",
          limit: EVENTS_PER_PAGE,
          ...(afterSeq === undefined ? {} : { afterSeq }),
          ...(signal === undefined ? {} : { signal }),
        }));
        events.push(...rows);
        const lastSeq = asRecord(rows.at(-1))?.["seq"];
        if (rows.length < EVENTS_PER_PAGE || typeof lastSeq !== "number" || lastSeq <= (afterSeq ?? -1)) {
          const usage = extractThreadTokenUsage(events);
          if (usage !== undefined) {
            logger.debug("tokenDelta", "Token use of a finished chat", { threadId, ...usage });
          }
          return usage;
        }
        afterSeq = lastSeq;
      }
      logger.debug("tokenDelta", "Token use not counted: the chat has too many events", { threadId });
      return undefined;
    } catch (error) {
      logger.debug("tokenDelta", "Token events could not be read", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** Thread output can survive an interrupted turn. Match the last top-level answer to the successful turn itself. */
  async function completedReply(threadId: string, after: number, signal: AbortSignal | undefined): Promise<string | null> {
    try {
      const events = await bb.sdk.threads.events.list({
        threadId, order: "desc", limit: EVENTS_PER_PAGE,
        types: ["client/turn/requested", "turn/started", "turn/completed", "item/completed"],
        ...(signal === undefined ? {} : { signal }),
      });
      const [end, ...earlier] = events;
      if (end?.type !== "turn/completed" || end.data.status !== "completed" || end.scope.kind !== "turn") return null;
      for (const event of earlier) {
        if (event.type !== "item/completed" || event.scope.kind !== "turn" || event.scope.turnId !== end.scope.turnId) return null;
        const item = event.data.item;
        if (item.type === "agentMessage" && !item.parentToolCallId) {
          return event.createdAt > after && item.text.trim() ? item.text : null;
        }
      }
    } catch {
      logger.debug("warmReply", "Could not verify the last assistant message", { threadId });
    }
    return null;
  }

  async function readThreadCompletionSnapshot(
    threadId: string,
    signal: AbortSignal | undefined,
    replyAfterMs?: number,
    lastAssistantText?: string | null,
  ): Promise<ThreadCompletionSnapshot> {
    const unknown: ThreadCompletionSnapshot = {
      threadId,
      state: "unknown",
      output: null,
      error: null,
      lastActivityAt: null,
      activitySignal: "unavailable",
    };
    const threads = readThreadsArea(bb);
    const getThread = asFn(threads?.["get"]);
    if (threads === undefined || getThread === undefined) {
      return unknown;
    }
    try {
      const rawThread = await getThread({
        threadId,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = asRecord(rawThread);
      const threadObj = asRecord(rec?.["thread"]) ?? rec;
      if (threadObj === undefined) {
        return unknown;
      }
      const activity = await readLatestThreadActivity(
        threads,
        threadId,
        signal,
        threadObj["createdAt"],
      );
      const modelInfo = await readThreadModelInfo(threads, threadId, signal, threadObj);
      const activityFields = {
        lastActivityAt: activity.lastActivityAt,
        activitySignal: activity.signalKind,
        ...(modelInfo.providerId === null ? {} : { providerId: modelInfo.providerId }),
        ...(modelInfo.model === null ? {} : { model: modelInfo.model }),
      } as const;
      if (
        (threadObj["archivedAt"] !== null && threadObj["archivedAt"] !== undefined) ||
        (threadObj["deletedAt"] !== null && threadObj["deletedAt"] !== undefined)
      ) {
        return { threadId, state: "archived", output: null, error: null, ...activityFields };
      }
      const status = typeof threadObj["status"] === "string" ? threadObj["status"].toLowerCase() : "";
      const runtime = asRecord(threadObj["runtime"]);
      const displayStatus = typeof runtime?.["displayStatus"] === "string"
        ? runtime["displayStatus"].toLowerCase()
        : "";
      const failure = asRecord(runtime?.["failure"]) ?? asRecord(threadObj["failedTurn"]);
      if (status === "failed" || status === "error" || displayStatus === "failed" || failure !== undefined) {
        const errMsg =
          typeof failure?.["message"] === "string"
            ? failure["message"]
            : typeof failure?.["error"] === "string"
              ? failure["error"]
              : "thread failed";
        return { threadId, state: "failed", output: null, error: errMsg, ...activityFields };
      }
      if (status === "idle" || displayStatus === "idle") {
        let output: string | null = null;
        const outputFn = asFn(threads["output"]);
        if (outputFn !== undefined) {
          try {
            const outRes = await outputFn({
              threadId,
              ...(signal === undefined ? {} : { signal }),
            });
            const outRec = asRecord(outRes);
            output = typeof outRec?.["output"] === "string" ? outRec["output"] : null;
          } catch {
            output = null;
          }
        }
        const verify = replyAfterMs !== undefined && activity.signalKind !== "unavailable";
        let outputConfirmed = false;
        if (verify) {
          // A poll can see the completed turn before either threads.output or thread.idle has supplied text.
          const reply = await completedReply(threadId, replyAfterMs, signal);
          if (!output?.trim()) output = lastAssistantText?.trim() ? lastAssistantText : reply;
          outputConfirmed = reply !== null && reply.trim() === output?.trim();
          logger.debug("idleReply", "Checked the latest completed turn", { threadId, outputConfirmed });
        }
        const tokenUsage = await readThreadTokenUsage(threads, threadId, signal);
        return {
          threadId, state: "idle", output, error: null, ...activityFields,
          ...(verify ? { outputConfirmed } : {}),
          ...(tokenUsage === undefined ? {} : { tokenUsage }),
        };
      }
      if (
        status === "active" ||
        status === "running" ||
        status === "pending" ||
        status === "starting" ||
        displayStatus === "active" ||
        displayStatus === "running" ||
        displayStatus === "pending" ||
        displayStatus === "starting"
      ) {
        return { threadId, state: "running", output: null, error: null, ...activityFields };
      }
      if (status === "stopping" || displayStatus === "stopping") {
        return { threadId, state: "stopping", output: null, error: null, ...activityFields };
      }
      return { ...unknown, ...activityFields };
    } catch (error) {
      // A chat that was deleted for good is as gone as an archived one. Nobody would ever hear of it again otherwise.
      if (asRecord(error)?.["code"] === "thread_not_found") return { ...unknown, state: "archived" };
      logger.debug("inspectThreadCompletion", "Thread completion probe failed", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return unknown;
    }
  }

  async function stopActiveThreadAndInspect(
    threadId: string,
    signal: AbortSignal | undefined,
    stopIfLastActivityAtOrBeforeMs: number | undefined,
  ): Promise<ThreadCompletionSnapshot> {
    const beforeStop = await readThreadCompletionSnapshot(threadId, signal);
    if (
      beforeStop.state !== "running" &&
      beforeStop.state !== "stopping" &&
      beforeStop.state !== "unknown"
    ) {
      return beforeStop;
    }
    if (
      stopIfLastActivityAtOrBeforeMs !== undefined &&
      beforeStop.activitySignal === "thread-events" &&
      typeof beforeStop.lastActivityAt === "number" &&
      beforeStop.lastActivityAt > stopIfLastActivityAtOrBeforeMs
    ) {
      return {
        ...beforeStop,
        stopAttempted: false,
        stopConfirmed: false,
        stopError: null,
      };
    }
    const threads = readThreadsArea(bb);
    const stopThread = asFn(threads?.["stop"]);
    if (stopThread === undefined) {
      return {
        ...beforeStop,
        stopAttempted: false,
        stopConfirmed: false,
        stopError: "threads.stop unavailable",
      };
    }
    try {
      await stopThread({
        threadId,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      return {
        ...beforeStop,
        stopAttempted: true,
        stopConfirmed: false,
        stopError: error instanceof Error ? error.message : String(error),
      };
    }
    const afterStop = await readThreadCompletionSnapshot(threadId, signal);
    // BB may drop execution details on stop. Keep only the identity, never the pre-stop state or output.
    const before = extractThreadModel(beforeStop);
    const { patch } = mergeModelIdentity(before, afterStop);
    const confirmed =
      afterStop.state === "idle" ||
      afterStop.state === "failed" ||
      afterStop.state === "archived";
    logger.debug("stopActiveThreadAndInspect", "Reconciled the chat identity across stop", {
      threadId, confirmed, hadProvider: before.providerId !== null, hadModel: before.model !== null,
      reportedProvider: !!afterStop.providerId, reportedModel: !!afterStop.model,
    });
    return {
      ...before,
      ...afterStop,
      ...patch,
      stopAttempted: true,
      stopConfirmed: confirmed,
      stopError: confirmed ? null : "thread remains active after stop",
    };
  }

  async function inspectThreadCompletion(
    params: InspectThreadCompletionParams,
  ): Promise<ThreadCompletionSnapshot> {
    if (params.stopIfActive === true) {
      return stopActiveThreadAndInspect(
        params.threadId,
        params.signal,
        params.stopIfLastActivityAtOrBeforeMs,
      );
    }
    return readThreadCompletionSnapshot(params.threadId, params.signal, params.replyAfterMs, params.lastAssistantText);
  }

  async function resolveEnvironmentWorkspace(
    params: ResolveEnvironmentWorkspaceParams,
  ): Promise<ResolvedEnvironmentWorkspace> {
    const empty: ResolvedEnvironmentWorkspace = {
      environmentId: params.environmentId,
      projectId: null,
      workspacePath: null,
      hostId: null,
    };
    const sdk = safeRead(() => bb.sdk);
    const environments = sdk?.environments;
    if (environments === undefined || typeof environments.get !== "function") {
      return empty;
    }
    try {
      const env = await environments.get({
        environmentId: params.environmentId,
        ...(params.signal === undefined ? {} : { signal: params.signal }),
      });
      if (env === null || env === undefined) {
        return empty;
      }
      const pathVal = typeof env.path === "string" && env.path.trim() !== "" ? env.path.trim() : null;
      const hostVal = typeof env.hostId === "string" && env.hostId.trim() !== "" ? env.hostId.trim() : null;
      return {
        environmentId: params.environmentId,
        projectId: typeof env.projectId === "string" ? env.projectId : null,
        workspacePath: pathVal,
        hostId: hostVal,
      };
    } catch (error) {
      logger.warn("resolveEnvironmentWorkspace", "Environment lookup failed", {
        environmentId: params.environmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return empty;
    }
  }

  /** The sections of a project as the plugin that keeps them tells them. Null where BB has none or they cannot be read. */
  async function readSections(projectId: string, signal: AbortSignal | undefined): Promise<Record<string, unknown>[] | null> {
    const plugins = safeRead(() => bb.sdk)?.plugins;
    if (plugins === undefined || typeof plugins.callRpc !== "function") return null;
    try {
      const output = await plugins.callRpc({
        pluginId: "project-folders",
        method: "sections_list",
        input: { projectId },
        outputSchema: z.object({ sections: z.array(z.record(z.string(), z.unknown())) }).passthrough(),
        ...(signal === undefined ? {} : { signal }),
      });
      const sections = asRecord(output)?.["sections"];
      return Array.isArray(sections) ? sections.map((item) => asRecord(item)).filter((item) => item !== undefined) : null;
    } catch {
      return null;
    }
  }

  async function listSections({ projectId, signal }: ListSectionsParams): Promise<SectionOfBb[]> {
    const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
    const sections = await readSections(projectId, signal) ?? [];
    const byId = new Map(sections.map((section) => [text(section["id"]), section]));
    /** Two sections may have the same name in different places. */
    const nameOf = (section: Record<string, unknown>, below: readonly unknown[] = []): string => {
      const around = byId.get(text(section["parentId"]));
      const own = text(section["name"]) || text(section["path"]);
      return around === undefined || below.includes(around) ? own : nameOf(around, [...below, section]) + " / " + own;
    };
    return sections.flatMap((section) => {
      const [hostId, folder] = [text(section["hostId"]), text(section["path"])];
      return section["kind"] === "group" || hostId === "" || folder === "" ? [] : [{ name: nameOf(section), hostId, folder }];
    });
  }

  async function resolveSectionFromProjectFolders(params: {
    projectId: string;
    sectionFolderId: string;
    hostId?: string;
    signal?: AbortSignal;
  }): Promise<ResolvedProjectWorkspace | null> {
    const matched = (await readSections(params.projectId, params.signal))?.find((section) => section["id"] === params.sectionFolderId);
    if (matched === undefined) {
      return null;
    }
    const preferredHost = typeof params.hostId === "string" && params.hostId.trim() !== ""
      ? params.hostId.trim()
      : null;
    const rawPaths = matched["paths"];
    if (preferredHost !== null && Array.isArray(rawPaths)) {
      const hostEntry = rawPaths
        .map((item) => asRecord(item))
        .find((entry) =>
          entry !== undefined &&
          entry["hostId"] === preferredHost &&
          typeof entry["path"] === "string" &&
          entry["path"].trim() !== "",
        );
      if (hostEntry !== undefined) {
        return {
          projectId: params.projectId,
          environmentId: null,
          workspacePath: String(hostEntry["path"]).trim(),
          hostId: preferredHost,
        };
      }
    }
    const pathVal = typeof matched["path"] === "string" ? matched["path"].trim() : "";
    const hostVal = typeof matched["hostId"] === "string" ? matched["hostId"].trim() : "";
    if (pathVal === "" || hostVal === "" || (preferredHost !== null && hostVal !== preferredHost)) {
      return null;
    }
    return {
      projectId: params.projectId,
      environmentId: null,
      workspacePath: pathVal,
      hostId: hostVal,
    };
  }

  async function locateProjectFolder({ projectId, folder, hostId, environmentId: named = null }: LocateProjectFolderParams): Promise<ResolvedProjectWorkspace | null> {
    const listFn = asFn(asRecord(safeRead(() => bb.sdk)?.environments)?.["list"]);
    const rows: unknown[] = [];
    // A place is certain only when no other one is known, so all of them are read.
    for (let isLast = listFn === undefined; !isLast;) {
      const page = await listFn!({ projectId, limit: ENVIRONMENTS_PER_PAGE, offset: rows.length });
      const found = Array.isArray(page) ? page : [];
      rows.push(...found);
      isLast = found.length < ENVIRONMENTS_PER_PAGE;
    }
    const known = rows.flatMap((row) => {
      const { id, path, hostId: host, status, isWorktree, environmentProviderId, kind } = asRecord(row) ?? {};
      return typeof id === "string" && typeof path === "string" && typeof host === "string" && path.trim() !== "" && host.trim() !== "" &&
        (status === undefined || status === "ready") && (hostId === null || host.trim() === hostId) && (id === named ||
          (isWorktree !== true && environmentProviderId !== "git-worktree" && kind !== "git-worktree" && !isRunWorkspacePath(path)))
        ? [{ environmentId: id, workspacePath: path.trim(), hostId: host.trim(), key: comparableFolder(path) }] : [];
    });
    const chosen = known.find(({ environmentId }) => environmentId === named);
    if (chosen !== undefined) return { projectId, environmentId: chosen.environmentId, workspacePath: chosen.workspacePath, hostId: chosen.hostId };
    if (named !== null) return null;
    const wanted = folder === null ? null : comparableFolder(folder);
    const holding = wanted === null ? known : known.filter(({ key }) => wanted === key || wanted.startsWith(key + "/"));
    // The closest one says most: a home folder holds everything on every machine.
    const closest = wanted === null ? holding : holding.filter(({ key }) => key.length === Math.max(...holding.map((entry) => entry.key.length)));
    const places = new Set(closest.map((entry) => entry.hostId + " " + entry.key));
    if (places.size !== 1) return null;
    const { environmentId, workspacePath, hostId: host } = closest[0]!;
    return { projectId, environmentId, workspacePath, hostId: host };
  }

  async function ownFolderOf(projectId: string, hostId: string | null, signal: AbortSignal | undefined): Promise<{ path: string; hostId: string } | null> {
    try {
      const project = await safeRead(() => bb.sdk)?.projects?.get({ projectId, ...(signal === undefined ? {} : { signal }) });
      const folders = (project?.sources ?? []).filter((source) => source.path.trim() !== "" && (hostId === null || source.hostId === hostId));
      const chosen = folders.find(({ isDefault }) => isDefault) ?? (folders.length === 1 ? folders[0] : undefined);
      return chosen === undefined ? null : { path: chosen.path.trim(), hostId: chosen.hostId };
    } catch (error) {
      logger.warn("resolveProjectWorkspace", "BB did not name the folder of the project", { projectId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  async function resolveProjectWorkspace(
    params: ResolveProjectWorkspaceParams,
  ): Promise<ResolvedProjectWorkspace> {
    const empty: ResolvedProjectWorkspace = {
      projectId: params.projectId,
      environmentId: null,
      workspacePath: null,
      hostId: null,
    };
    const requestedSectionId = typeof params.sectionFolderId === "string" && params.sectionFolderId.trim() !== ""
      ? params.sectionFolderId.trim()
      : null;
    const requestedHostId = typeof params.hostId === "string" && params.hostId.trim() !== ""
      ? params.hostId.trim()
      : null;
    const sdk = safeRead(() => bb.sdk);
    const environments = sdk?.environments;
    const listFn = asFn(asRecord(environments)?.["list"]);
    let candidates: Record<string, unknown>[] = [];
    if (listFn !== undefined) {
      try {
        const rows = await listFn({
          projectId: params.projectId,
          limit: 50,
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        });
        if (Array.isArray(rows)) {
          candidates = rows
            .map((item) => asRecord(item))
            .filter((rec): rec is Record<string, unknown> => {
              if (rec === undefined) {
                return false;
              }
              const status = typeof rec["status"] === "string" ? rec["status"] : "ready";
              if (status === "destroyed" || status === "destroying" || status === "deleted") {
                return false;
              }
              const pathVal = typeof rec["path"] === "string" ? rec["path"].trim() : "";
              const hostVal = typeof rec["hostId"] === "string" ? rec["hostId"].trim() : "";
              return pathVal !== "" && hostVal !== "" && !isRunWorkspacePath(pathVal);
            });
        }
      } catch (error) {
        logger.warn("resolveProjectWorkspace", "Project environment lookup failed", {
          projectId: params.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const timestampOf = (rec: Record<string, unknown>): number => {
      const updated = rec["updatedAt"];
      if (typeof updated === "number" && Number.isFinite(updated)) {
        return updated;
      }
      const created = rec["createdAt"];
      return typeof created === "number" && Number.isFinite(created) ? created : 0;
    };
    candidates.sort((a, b) => timestampOf(b) - timestampOf(a));

    const isWorktree = (rec: Record<string, unknown>): boolean =>
      rec["isWorktree"] === true ||
      rec["environmentProviderId"] === "git-worktree" ||
      rec["kind"] === "git-worktree";
    const pickBest = (pool: readonly Record<string, unknown>[]): Record<string, unknown> | undefined => {
      if (pool.length === 0) {
        return undefined;
      }
      // A folder of another machine would be read and written on the one that was asked for.
      const effectivePool = requestedHostId === null ? pool : pool.filter((rec) => rec["hostId"] === requestedHostId);
      return (
        effectivePool.find((rec) => !isWorktree(rec) && rec["status"] === "ready") ??
        effectivePool.find((rec) => !isWorktree(rec)) ??
        effectivePool[0]
      );
    };

    if (requestedSectionId !== null) {
      const sectionMatches = candidates.filter((rec) => {
        const sel = asRecord(rec["environmentProviderSelection"]);
        const inputs = asRecord(sel?.["inputs"]);
        return inputs?.["folderId"] === requestedSectionId;
      });
      const matchedEnv = pickBest(sectionMatches);
      if (matchedEnv !== undefined) {
        return {
          projectId: params.projectId,
          environmentId: typeof matchedEnv["id"] === "string" ? matchedEnv["id"] : null,
          workspacePath: typeof matchedEnv["path"] === "string" ? matchedEnv["path"].trim() : null,
          hostId: typeof matchedEnv["hostId"] === "string" ? matchedEnv["hostId"].trim() : null,
        };
      }
      const fromPlugin = await resolveSectionFromProjectFolders({
        projectId: params.projectId,
        sectionFolderId: requestedSectionId,
        ...(requestedHostId === null ? {} : { hostId: requestedHostId }),
        ...(params.signal === undefined ? {} : { signal: params.signal }),
      });
      return fromPlugin ?? empty;
    }

    // The folder the owner named in BB. A chat may work anywhere, and a new project has no chat yet.
    const own = await ownFolderOf(params.projectId, requestedHostId, params.signal);
    if (own !== null) {
      const sameFolder = candidates.find((rec) => rec["path"] === own.path && rec["hostId"] === own.hostId)?.["id"];
      return { projectId: params.projectId, environmentId: typeof sameFolder === "string" ? sameFolder : null, workspacePath: own.path, hostId: own.hostId };
    }

    const preferred = pickBest(candidates);
    if (preferred === undefined) {
      return empty;
    }
    return {
      projectId: params.projectId,
      environmentId: typeof preferred["id"] === "string" ? preferred["id"] : null,
      workspacePath: typeof preferred["path"] === "string" ? preferred["path"].trim() : null,
      hostId: typeof preferred["hostId"] === "string" ? preferred["hostId"].trim() : null,
    };
  }

  async function updateThreadPluginMetadata(
    params: UpdateThreadPluginMetadataParams,
  ): Promise<boolean> {
    const sdk = safeRead(() => bb.sdk);
    const threads = sdk?.threads;
    if (threads === undefined || typeof threads.updatePluginMetadata !== "function") {
      logger.debug("updateThreadPluginMetadata", "Thread plugin metadata update is unavailable", {
        threadId: params.threadId,
      });
      return false;
    }
    try {
      await threads.updatePluginMetadata({
        threadId: params.threadId,
        set: params.patch as SdkPluginMetadataPatch,
        signal: params.signal,
      });
      logger.debug("updateThreadPluginMetadata", "Thread plugin metadata updated", {
        threadId: params.threadId,
        patchCount: Object.keys(params.patch).length,
      });
      return true;
    } catch (error) {
      logger.debug("updateThreadPluginMetadata", "Thread plugin metadata update unavailable", {
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function probeEnvCatalogKeys(
    params: ProbeEnvCatalogKeysParams,
  ): Promise<Record<string, EnvCatalogKeyStatus>> {
    if (params.keyNames.length === 0) {
      return {};
    }
    const unavailable = unavailableEnvCatalogStatuses(params.keyNames);
    const sdk = safeRead(() => bb.sdk);
    const plugins = sdk?.plugins;
    if (plugins === undefined || typeof plugins.callRpc !== "function") {
      logger.warn("probeEnvCatalogKeys", "Plugin RPC bridge is unavailable", {
        count: params.keyNames.length,
      });
      return unavailable;
    }
    try {
      const output = await plugins.callRpc({
        pluginId: "env-catalog",
        method: "env_list",
        input: {},
        outputSchema: envCatalogListOutputSchema,
        signal: params.signal,
      });
      const presentNames = new Set(output.variables.map((variable) => variable.name));
      const statuses: Record<string, EnvCatalogKeyStatus> = {};
      for (const keyName of params.keyNames) {
        statuses[keyName] = { present: presentNames.has(keyName), source: "env-catalog" };
      }
      logger.debug("probeEnvCatalogKeys", "Env catalog key presence probed", {
        count: params.keyNames.length,
        available: true,
      });
      return statuses;
    } catch (error) {
      logger.warn("probeEnvCatalogKeys", "env-catalog is unavailable", {
        count: params.keyNames.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return unavailable;
    }
  }

  const envCatalogSecretOutputSchema = z.object({
    value: z.string().nullable().optional(),
  });

  async function getEnvCatalogSecret(name: string, signal?: AbortSignal): Promise<string | null> {
    if (name.trim() === "") {
      return null;
    }
    const sdk = safeRead(() => bb.sdk);
    const plugins = sdk?.plugins;
    if (plugins === undefined || typeof plugins.callRpc !== "function") {
      return null;
    }
    try {
      const output = await plugins.callRpc({
        pluginId: "env-catalog",
        method: "env_get_value",
        input: { name },
        outputSchema: envCatalogSecretOutputSchema,
        signal,
      });
      return typeof output.value === "string" && output.value !== "" ? output.value : null;
    } catch {
      return null;
    }
  }

  /**
   * Makes an existing folder available to BB threads. BB's own git-worktree provider refuses
   * projects whose folder only contains the repository, so the orchestrator creates the working copy
   * and BB connects it as a plain checkout. BB never deletes such a folder.
   */
  async function connectWorkingCopy(params: ConnectWorkingCopyParams): Promise<ConnectWorkingCopyResult> {
    const environments = asRecord(safeRead(() => bb.sdk)?.environments);
    const createFn = asFn(environments?.["experimental_create"]);
    if (createFn === undefined) {
      return {
        ok: false, environmentId: null, unsupported: true,
        error: "this BB version cannot connect a folder (environments.experimental_create is missing)",
      };
    }
    const signal = params.signal === undefined ? {} : { signal: params.signal };
    try {
      const listFn = asFn(environments?.["list"]);
      const known: unknown = await listFn?.({
        projectId: params.projectId, hostId: params.hostId, limit: 200, ...signal,
      });
      // A start that was cut off after this call may have connected the folder already.
      const existing = (Array.isArray(known) ? known : []).map((item) => asRecord(item)).find((rec) =>
        rec?.["path"] === params.path && rec["hostId"] === params.hostId && rec["status"] === "ready");
      const created = existing ?? asRecord(await createFn({
        projectId: params.projectId,
        hostId: params.hostId,
        provider: { id: "project-checkout", inputs: { path: params.path } },
        name: params.name,
        hold: "user",
        wait: true,
        ...signal,
      }));
      const environmentId = created?.["id"];
      if (typeof environmentId !== "string" || environmentId.trim() === "") {
        return { ok: false, environmentId: null, unsupported: false, error: "BB returned no environment id" };
      }
      logger.info("connectWorkingCopy", "Working copy connected to BB", {
        projectId: params.projectId, environmentId, reused: existing !== undefined,
      });
      return { ok: true, environmentId, unsupported: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("connectWorkingCopy", "BB did not connect the working copy", {
        projectId: params.projectId, error: message,
      });
      return { ok: false, environmentId: null, unsupported: false, error: message };
    }
  }

  /** Archives the threads of a working copy and disconnects it from BB. The folder is not touched. */
  async function disconnectWorkingCopy(
    params: DisconnectWorkingCopyParams,
  ): Promise<DisconnectWorkingCopyResult> {
    const environments = asRecord(safeRead(() => bb.sdk)?.environments);
    let archivedThreads = 0;
    const archiveFn = asFn(environments?.["archiveThreads"]);
    if (archiveFn !== undefined) {
      try {
        const rec = asRecord(await archiveFn({ environmentId: params.environmentId }));
        if (typeof rec?.["archivedCount"] === "number") {
          archivedThreads = rec["archivedCount"];
        } else if (Array.isArray(rec?.["archivedThreadIds"])) {
          archivedThreads = rec["archivedThreadIds"].length;
        }
      } catch (error) {
        logger.debug("disconnectWorkingCopy", "Threads were not archived", {
          environmentId: params.environmentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const deleteFn = asFn(environments?.["delete"]);
    if (deleteFn === undefined) {
      return { ok: false, archivedThreads, error: "BB SDK environments.delete is unavailable" };
    }
    try {
      await deleteFn({ environmentId: params.environmentId });
      logger.info("disconnectWorkingCopy", "Working copy disconnected from BB", {
        environmentId: params.environmentId, archivedThreads,
      });
      return { ok: true, archivedThreads };
    } catch (error) {
      return { ok: false, archivedThreads, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function registerDisposeHook(fn: () => void | Promise<void>): void {
    const onDispose = safeRead(() => bb.onDispose);
    if (typeof onDispose !== "function") {
      return;
    }
    try {
      (onDispose as (hook: () => void | Promise<void>) => void).call(bb, fn);
    } catch {
      logger.warn("registerDisposeHook", "Failed to register dispose hook");
    }
  }

  return {
    probe: () => probeBbRuntime(bb),
    ensureThreadKeyTable,
    lookupThreadKey,
    getThreadRoleByThreadId: lookupRoleByThreadId,
    saveThreadKey,
    deleteThreadKey,
    registerSessionPolicies,
    spawnKeyedThread,
    findThreadByKey,
    async recoverRoleThread(params) {
      const threads = readThreadsArea(bb);
      if (!threads) throw new Error("Cannot look up a pending chat before BB is bound");
      const known = lookupThreadKey(params.threadKey);
      if (known) {
        if (known.role !== params.role) throw new Error("The pending chat belongs to another role");
        return known.threadId;
      }
      if (asFn(threads["experimental_vkFindByKey"])) {
        const match = await findThreadByKey(params.threadKey);
        if (match) return match.threadId;
      }
      // A crash between BB creating the chat and saving its key leaves only its plugin metadata.
      return recoverStockThread(threads, params.projectId, params);
    },
    sendSystemNotice,
    detachToolCall,
    registerIsolatedSchedule,
    registerDisposeHook,
    kvGet,
    kvSet,
    kvListKeys,
    kvDelete,
    kvList,
    publishRealtime,
    requestUserInput,
    resolveThreadWorkspace,
    inspectThreadCompletion,
    resolveEnvironmentWorkspace,
    resolveProjectWorkspace,
    locateProjectFolder,
    listSections,
    connectWorkingCopy,
    disconnectWorkingCopy,
    updateThreadPluginMetadata,
    continueThread,
    probeEnvCatalogKeys,
    getEnvCatalogSecret,
  };
}
