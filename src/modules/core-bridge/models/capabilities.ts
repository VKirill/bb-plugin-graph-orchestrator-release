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

export function summarizeCapabilityProbe(flags: VkCapabilityFlags): CapabilityProbeSummary {
  const detectedFlags: string[] = [];
  const missingFlags: string[] = [];
  for (const key of CAPABILITY_FLAG_KEYS) {
    if (flags[key]) {
      detectedFlags.push(key);
    } else {
      missingFlags.push(key);
    }
  }
  return {
    detectedFlags,
    missingFlags,
    runtimeMode: resolveRuntimeMode(flags),
  };
}

export interface VkCallerInfo {
  kind: string;
  role?: string;
  threadId?: string;
  userId?: string;
  pluginId?: string;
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
  return info;
}

const TRUSTED_OPERATOR_CALLER_KINDS = new Set([
  "client",
  "owner",
  "owner-ui",
  "unverified-owner",
]);

export function isTrustedOperatorCaller(caller: VkCallerInfo): boolean {
  return TRUSTED_OPERATOR_CALLER_KINDS.has(caller.kind.trim().toLowerCase());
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

export function extractVkLastTurn(eventOrThread: unknown): VkLastTurnInfo | null {
  if (!isRecord(eventOrThread)) {
    return null;
  }
  const lastTurn = eventOrThread["experimental_vkLastTurn"];
  if (lastTurn === undefined || lastTurn === null) {
    return null;
  }
  if (typeof lastTurn === "string") {
    return lastTurn.length > 0 ? { text: lastTurn, source: "vk" } : { source: "vk" };
  }
  if (!isRecord(lastTurn)) {
    return null;
  }
  const info: VkLastTurnInfo = { source: "vk" };
  const turnId = toOptionalString(lastTurn["turnId"]);
  const status = toOptionalString(lastTurn["status"]);
  const finishReason = toOptionalString(lastTurn["finishReason"]);
  const text = toOptionalString(lastTurn["text"]);
  if (turnId !== undefined) {
    info.turnId = turnId;
  }
  if (status !== undefined) {
    info.status = status;
  }
  if (finishReason !== undefined) {
    info.finishReason = finishReason;
  }
  if (text !== undefined) {
    info.text = text;
  }
  return info;
}
