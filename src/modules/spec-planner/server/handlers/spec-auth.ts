import { ROLE_POLICY_PROFILES, type OrchestratorRole } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { SpecPlannerService } from "../services/spec-planner-service";

export type SpecPlannerOperation = "council" | "generate_doc" | "fork_dag" | "critic" | "tdd_lock" | "get_artifacts";

export interface AuthorizeSpecOperationParams {
  caller: unknown;
  threadId?: string;
  projectId?: string;
  operation: SpecPlannerOperation;
  runId: string;
  coreBridgeService: CoreBridgeService;
  specPlannerService: SpecPlannerService;
  channel: "rpc" | "tool";
}

const ORCHESTRATOR_ROLES = new Set<OrchestratorRole>([
  "pm-readonly",
  "research-readonly",
  "docs-writer",
  "code-worker",
  "critic",
]);

function isOrchestratorRole(value: string): value is OrchestratorRole {
  return ORCHESTRATOR_ROLES.has(value as OrchestratorRole);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function roleValue(value: unknown): string | undefined {
  return stringValue(value)?.toLowerCase();
}

function roleFromCallerBag(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return roleValue(value["role"]) ?? roleValue(value["roleName"]) ?? roleValue(value["agentRole"]);
}

function kindFromCallerBag(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return roleValue(value);
  }
  return roleValue(value["kind"]);
}

interface CallerBagEntry {
  value: unknown;
  source: "vk" | "stock" | "caller" | "extracted";
}

function callerBagEntries(caller: unknown): CallerBagEntry[] {
  if (!isRecord(caller)) {
    return [{ value: caller, source: "caller" }];
  }
  const vkCaller = caller["experimental_vkCaller"] ?? caller["vkCaller"];
  const stockCaller = caller["experimental_caller"] ?? caller["stockCaller"];
  const extractedCaller = caller["extractedCaller"];
  const entries: CallerBagEntry[] = [];
  if (vkCaller !== undefined && vkCaller !== null) {
    entries.push({ value: vkCaller, source: "vk" });
  }
  if (stockCaller !== undefined && stockCaller !== null) {
    entries.push({ value: stockCaller, source: "stock" });
  }
  entries.push({ value: caller, source: "caller" });
  if (extractedCaller !== undefined && extractedCaller !== null) {
    entries.push({ value: extractedCaller, source: "extracted" });
  }
  return entries;
}

function fieldFromCallerBags(entries: readonly CallerBagEntry[], field: string): string | undefined {
  for (const entry of entries) {
    if (!isRecord(entry.value)) {
      continue;
    }
    const value = stringValue(entry.value[field]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function resolveCallerRole(
  entries: readonly CallerBagEntry[],
  threadId: string | undefined,
  coreBridgeService: CoreBridgeService,
): OrchestratorRole | null {
  for (const entry of entries) {
    const explicitRole = roleFromCallerBag(entry.value);
    if (explicitRole !== undefined) {
      return isOrchestratorRole(explicitRole) ? explicitRole : null;
    }
  }
  for (const entry of entries) {
    const kindRole = kindFromCallerBag(entry.value);
    if (kindRole !== undefined) {
      if (isOrchestratorRole(kindRole)) {
        return kindRole;
      }
      break;
    }
  }
  if (threadId !== undefined) {
    return coreBridgeService.getThreadRoleByThreadId(threadId);
  }
  return null;
}

function assertProjectScope(
  projectId: string | undefined,
  specPlannerService: SpecPlannerService,
  runId: string,
): void {
  if (projectId !== undefined && projectId !== "") {
    const runProjectId = specPlannerService.getRunProjectId(runId);
    if (runProjectId !== projectId) {
      throw new Error("authorization_denied: project_scope_mismatch");
    }
  }
}

export function authorizeSpecOperation(params: AuthorizeSpecOperationParams): void {
  const entries = callerBagEntries(params.caller);
  const threadId = params.threadId ?? fieldFromCallerBags(entries, "threadId");
  const projectId = params.projectId ?? fieldFromCallerBags(entries, "projectId");
  const role = resolveCallerRole(entries, threadId, params.coreBridgeService);

  if (params.operation === "get_artifacts") {
    assertProjectScope(projectId, params.specPlannerService, params.runId);
    return;
  }

  const vkKind = kindFromCallerBag(entries.find(entry => entry.source === "vk")?.value);
  const stockKind = kindFromCallerBag(entries.find(entry => entry.source === "stock")?.value);
  const callerKind = kindFromCallerBag(entries.find(entry => entry.source === "caller")?.value) ??
    kindFromCallerBag(entries.find(entry => entry.source === "extracted")?.value);
  const effectiveStockKind = stockKind ?? callerKind;
  const isOperatorKind = (kind: string | undefined): boolean =>
    kind === "client" || kind === "owner" || kind === "owner-ui" || kind === "unverified-owner";
  const hasExplicitRole = entries.some(entry => roleFromCallerBag(entry.value) !== undefined);
  const hasAgentIdentity = (vkKind !== undefined && !isOperatorKind(vkKind)) ||
    hasExplicitRole ||
    role !== null;
  const operatorClient = params.channel === "rpc" &&
    (isOperatorKind(vkKind) || isOperatorKind(effectiveStockKind)) &&
    !hasAgentIdentity;

  if (!operatorClient) {
    if (role === null) {
      throw new Error("authorization_denied: caller thread lacks an authorized writer role");
    }
    const profile = ROLE_POLICY_PROFILES[role];
    const writeAllowed = !profile.readOnly && (profile.allowRepoWrites || profile.allowCodeEdits);
    if (role === "critic" && params.operation !== "critic") {
      throw new Error("authorization_denied: role critic is read-only for spec/code mutations");
    }
    if (!writeAllowed && !(role === "critic" && params.operation === "critic")) {
      throw new Error("authorization_denied: read-only role cannot invoke mutating spec operation");
    }
  }

  assertProjectScope(projectId, params.specPlannerService, params.runId);

  if (!operatorClient) {
    if (params.operation === "critic" && role !== "critic") {
      throw new Error("authorization_denied: only critic role can submit critic verdict");
    }
    if (params.operation === "tdd_lock" && role === "docs-writer") {
      throw new Error("authorization_denied: docs-writer cannot invoke tdd_lock");
    }
  }
}
