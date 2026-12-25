export interface VkCapabilityFlags {
  sessionPolicy: boolean;
  requiredSessionPolicy: boolean;
  contextContributions: boolean;
  keyedThreadSpawn: boolean;
  findByKey: boolean;
  findByPluginMetadata: boolean;
  systemNotice: boolean;
  detachedToolCall: boolean;
  isolatedSchedules: boolean;
  pluginLifecycle: boolean;
  threadInstructions: boolean;
}

export type RuntimeMode = "stock-bb-0.52" | "vk-fork-0.52";

export interface RuntimeProbeShape {
  agents?: Record<string, unknown>;
  background?: Record<string, unknown>;
  server?: Record<string, unknown>;
  sdk?: {
    threads?: Record<string, unknown>;
  };
}

const CAPABILITY_FLAG_KEYS: ReadonlyArray<keyof VkCapabilityFlags> = [
  "sessionPolicy",
  "requiredSessionPolicy",
  "contextContributions",
  "keyedThreadSpawn",
  "findByKey",
  "findByPluginMetadata",
  "systemNotice",
  "detachedToolCall",
  "isolatedSchedules",
  "pluginLifecycle",
  "threadInstructions",
];

function hasFn(bag: Record<string, unknown> | undefined, key: string): boolean {
  return Boolean(bag && typeof bag[key] === "function");
}

function hasLifecycleFlag(server: Record<string, unknown> | undefined): boolean {
  if (!server) {
    return false;
  }
  const value = server["experimental_vkPluginLifecycle"];
  return value === true || typeof value === "function";
}

export function detectVkCapabilities(runtime: RuntimeProbeShape): VkCapabilityFlags {
  const agents = runtime.agents;
  const threads = runtime.sdk?.threads;
  const background = runtime.background;
  const server = runtime.server;

  return {
    sessionPolicy: hasFn(agents, "experimental_vkSessionPolicy"),
    requiredSessionPolicy: hasFn(agents, "experimental_vkRequiredSessionPolicy"),
    contextContributions: hasFn(agents, "experimental_vkContextContributions"),
    keyedThreadSpawn: hasFn(threads, "experimental_vkSpawnKeyed"),
    findByKey: hasFn(threads, "experimental_vkFindByKey"),
    findByPluginMetadata: hasFn(threads, "experimental_vkFindByPluginMetadata"),
    systemNotice: hasFn(threads, "experimental_vkSystemNotice"),
    detachedToolCall: hasFn(agents, "experimental_vkDetachToolCall"),
    isolatedSchedules: hasFn(background, "experimental_vkSchedule"),
    pluginLifecycle: hasLifecycleFlag(server),
    threadInstructions: hasFn(agents, "experimental_vkThreadInstructions"),
  };
}

export function resolveRuntimeMode(flags: VkCapabilityFlags): RuntimeMode {
  return Object.values(flags).some(Boolean) ? "vk-fork-0.52" : "stock-bb-0.52";
}

export interface CapabilityProbeSummary {
  detectedFlags: string[];
  missingFlags: string[];
  runtimeMode: RuntimeMode;
}

export interface VkCallerInfo {
  kind: string;
  role?: string;
  threadId?: string;
  userId?: string;
  pluginId?: string;
  /** How the VK build of BB knows the kind: a proof it verified, or only what the request claimed. */
  evidence?: string;
  source: "vk" | "stock" | "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function callerInfoFromRecord(caller: Record<string, unknown>, source: "vk" | "stock"): VkCallerInfo {
  const kind = toOptionalString(caller["kind"]) ?? "unknown";
  const info: VkCallerInfo = { kind, source };
  const role = toOptionalString(caller["role"]);
  const threadId = toOptionalString(caller["threadId"]);
  const userId = toOptionalString(caller["userId"]);
  const pluginId = toOptionalString(caller["pluginId"]);
  if (role !== undefined) {
    info.role = role;
  }
  if (threadId !== undefined) {
    info.threadId = threadId;
  }
  if (userId !== undefined) {
    info.userId = userId;
  }
  if (pluginId !== undefined) {
    info.pluginId = pluginId;
  }
  const evidence = toOptionalString(caller["evidence"]);
  if (evidence !== undefined) {
    info.evidence = evidence;
  }
  return info;
}

const TRUSTED_OPERATOR_CALLER_KINDS = new Set([
  "client",
  "owner",
  "owner-ui",
  "owner-cli",
  "unverified-owner",
]);

export function isTrustedOperatorCaller(caller: VkCallerInfo): boolean {
  return TRUSTED_OPERATOR_CALLER_KINDS.has(caller.kind.trim().toLowerCase());
}

/**
 * Before every decision that belongs to the owner. Stock BB names agents, the app and the command line alike "client", so
 * there it only keeps other plugins out; the VK build also tells an agent from the owner.
 */
export function requireOperator(ctx: unknown): void {
  if (!isTrustedOperatorCaller(extractVkCaller(ctx))) throw new Error("operator_caller_forbidden");
}

/**
 * How surely a plugin call is the owner's own act. `unproven`: nothing tells, which is every client on stock BB, and on
 * the VK build a command line outside an agent session or a request without marks.
 */
export type CallerStanding = "owner-app" | "owner-cli" | "agent" | "other-plugin" | "unproven";

export function standingOfCaller(caller: VkCallerInfo): CallerStanding {
  const kind = caller.kind.trim().toLowerCase();
  if (kind === "plugin") return "other-plugin";
  if (caller.source !== "vk") return "unproven";
  if (kind === "owner-ui") return "owner-app";
  if (kind === "owner-cli") return "owner-cli";
  return kind === "agent-thread" ? "agent" : "unproven";
}

export function extractVkCaller(ctx: unknown): VkCallerInfo {
  if (!isRecord(ctx)) {
    return { kind: "unknown", source: "unknown" };
  }
  const vkCaller = ctx["experimental_vkCaller"];
  if (isRecord(vkCaller)) {
    return callerInfoFromRecord(vkCaller, "vk");
  }
  if (typeof vkCaller === "string" && vkCaller.length > 0) {
    return { kind: vkCaller, source: "vk" };
  }
  const stockCaller = ctx["experimental_caller"];
  if (isRecord(stockCaller)) {
    return callerInfoFromRecord(stockCaller, "stock");
  }
  if (typeof stockCaller === "string" && stockCaller.length > 0) {
    return { kind: stockCaller, source: "stock" };
  }
  return { kind: "unknown", source: "unknown" };
}

export interface VkLastTurnInfo {
  turnId?: string;
  status?: string;
  finishReason?: string;
  text?: string;
  source: "vk" | "none";
}

