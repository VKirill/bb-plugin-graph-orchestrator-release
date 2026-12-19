import type {
  ChairmanScopeTiers,
  PlanCriticFinding,
  PlanCriticVerdict,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";

export const DEFAULT_MAX_LOC_PER_PROMISE = 250;

export interface EvaluatePlanCriticG4Input {
  chairmanModel: string;
  chairmanProviderGroup: string;
  criticModel: string;
  criticProviderGroup: string;
  synthesis: ChairmanScopeTiers;
  dagNodeIds: readonly string[];
  nodePromiseMap: Record<string, readonly string[]>;
  estimatedLocDelta: number;
  maxLocPerPromise?: number;
  criticNotes?: readonly PlanCriticFinding[];
}

export function inferModelFamily(modelId: string): string {
  const normalizedInput = modelId.trim().toLowerCase();
  const slashIndex = normalizedInput.lastIndexOf("/");
  const normalized = slashIndex === -1 ? normalizedInput : normalizedInput.slice(slashIndex + 1);
  if (/^(gpt-|chatgpt-|o1\b|o3\b|o4\b|codex)/.test(normalized)) {
    return "openai";
  }
  if (/^claude/.test(normalized)) {
    return "anthropic";
  }
  if (/^gemini/.test(normalized)) {
    return "google";
  }
  if (/^deepseek/.test(normalized)) {
    return "deepseek";
  }
  if (/^qwen/.test(normalized)) {
    return "qwen";
  }
  if (/^(llama|meta-llama)/.test(normalized)) {
    return "meta";
  }
  if (/^(mistral|mixtral|codestral)/.test(normalized)) {
    return "mistral";
  }
  if (/^(devin|swe-)/.test(normalized)) {
    return "cognition";
  }
  if (/^grok/.test(normalized)) {
    return "xai";
  }
  const fallback = /^[a-z0-9]+/.exec(normalized)?.[0];
  return fallback ?? normalized;
}

function addUniqueReason(blockingReasons: string[], reason: string): void {
  if (!blockingReasons.includes(reason)) {
    blockingReasons.push(reason);
  }
}

function hasAnyMappedPromise(
  promiseIds: readonly string[] | undefined,
  validationPromiseIds: ReadonlySet<string>,
): boolean {
  if (promiseIds === undefined || promiseIds.length === 0) {
    return false;
  }
  return promiseIds.some(promiseId => validationPromiseIds.has(promiseId));
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    return JSON.stringify(value) ?? '""';
  }
  if (kind === "number") {
    return Number.isFinite(value as number) ? JSON.stringify(value) ?? "null" : "null";
  }
  if (kind === "boolean") {
    return value === true ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(item => canonicalJsonStringify(item)).join(",") + "]";
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined && typeof record[key] !== "function")
      .sort();
    return "{" + keys.map(key =>
      (JSON.stringify(key) ?? '"' + key + '"') + ":" + canonicalJsonStringify(record[key])
    ).join(",") + "}";
  }
  return "null";
}

function canonicalValidationPromise(promise: ValidationPromise): Record<string, unknown> {
  const compatiblePromise = promise as ValidationPromise & {
    category?: unknown;
    statement?: unknown;
  };
  return {
    promiseId: promise.promiseId,
    category: compatiblePromise.category ?? promise.riskTag,
    statement: compatiblePromise.statement ?? promise.earsOrGwt,
    checkCommand: promise.checkCommand,
    checkArgv: [...promise.checkArgv],
    cwdRelative: promise.cwdRelative ?? null,
    mustFailBeforeWork: promise.mustFailBeforeWork,
  };
}

function canonicalValidationContract(contract: readonly ValidationPromise[]): string {
  const entries = contract
    .map(canonicalValidationPromise)
    .sort((left, right) => {
      const leftId = String(left.promiseId);
      const rightId = String(right.promiseId);
      if (leftId !== rightId) {
        return leftId < rightId ? -1 : 1;
      }
      const leftCanonical = canonicalJsonStringify(left);
      const rightCanonical = canonicalJsonStringify(right);
      if (leftCanonical === rightCanonical) {
        return 0;
      }
      return leftCanonical < rightCanonical ? -1 : 1;
    });
  return canonicalJsonStringify(entries);
}

export function assertValidationContractMatches(
  persistedContract: readonly ValidationPromise[],
  candidateContract: readonly ValidationPromise[],
): { ok: true } | { ok: false; reason: string } {
  if (canonicalValidationContract(persistedContract) !== canonicalValidationContract(candidateContract)) {
    return { ok: false, reason: "validation_contract_mismatch" };
  }
  return { ok: true };
}

export function evaluatePlanCriticG4(input: EvaluatePlanCriticG4Input): PlanCriticVerdict {
  const blockingReasons: string[] = [];
  const antiBloatFindings: PlanCriticFinding[] = [];
  const chairmanFamily = inferModelFamily(input.chairmanModel);
  const criticFamily = inferModelFamily(input.criticModel);
  const sameModelId = input.chairmanModel.trim().toLowerCase() === input.criticModel.trim().toLowerCase();
  const sameProviderGroup = input.chairmanProviderGroup.trim().toLowerCase() ===
    input.criticProviderGroup.trim().toLowerCase();
  const sameInferredFamily = chairmanFamily === criticFamily;
  const modelFamilyInverted = !sameModelId && !sameProviderGroup && !sameInferredFamily;

  if (!modelFamilyInverted) {
    antiBloatFindings.push({
      code: "model_family_collision",
      detail: `Critic model family "${criticFamily}" must differ from chairman model family "${chairmanFamily}".`,
    });
    addUniqueReason(blockingReasons, "model_family_collision");
  }

  if (input.dagNodeIds.length === 0) {
    antiBloatFindings.push({
      code: "unmapped_node",
      detail: "The plan DAG is empty, so no validation promise can be assigned to executable work.",
    });
    addUniqueReason(blockingReasons, "empty_dag");
  }

  const validationPromiseIds = new Set(
    input.synthesis.validationContract.map(promise => promise.promiseId),
  );
  const dagNodeIdSet = new Set(input.dagNodeIds);
  for (const nodeId of input.dagNodeIds) {
    const promiseIds = Object.prototype.hasOwnProperty.call(input.nodePromiseMap, nodeId)
      ? input.nodePromiseMap[nodeId]
      : undefined;
    if (!hasAnyMappedPromise(promiseIds, validationPromiseIds)) {
      const detail = promiseIds !== undefined && promiseIds.length > 0
        ? `DAG node "${nodeId}" references only promise IDs outside the validation contract.`
        : `DAG node "${nodeId}" has no mapped validation promises.`;
      antiBloatFindings.push({ code: "unmapped_node", detail });
      addUniqueReason(blockingReasons, "unmapped_node");
    }
  }

  const unknownMapNodeIds = Object.keys(input.nodePromiseMap)
    .filter(nodeId => !dagNodeIdSet.has(nodeId))
    .sort();
  if (unknownMapNodeIds.length > 0) {
    antiBloatFindings.push({
      code: "unmapped_node",
      detail: "nodePromiseMap references unknown DAG node(s): " + unknownMapNodeIds.join(", ") + ".",
    });
    addUniqueReason(blockingReasons, "unknown_dag_nodes: " + unknownMapNodeIds.join(", "));
  }

  const mappedValidationPromiseIds = new Set<string>();
  for (const [nodeId, promiseIds] of Object.entries(input.nodePromiseMap)) {
    if (!dagNodeIdSet.has(nodeId)) {
      continue;
    }
    for (const promiseId of promiseIds) {
      if (validationPromiseIds.has(promiseId)) {
        mappedValidationPromiseIds.add(promiseId);
      }
    }
  }
  const unmappedSpecPromiseIds = input.synthesis.validationContract
    .map(promise => promise.promiseId)
    .filter(promiseId => !mappedValidationPromiseIds.has(promiseId))
    .sort();
  if (unmappedSpecPromiseIds.length > 0) {
    antiBloatFindings.push({
      code: "unmapped_node",
      detail: "Validation contract promise(s) lack a DAG owner: " + unmappedSpecPromiseIds.join(", ") + ".",
    });
    addUniqueReason(blockingReasons, "unmapped_spec_promises: " + unmappedSpecPromiseIds.join(", "));
  }

  for (const criticNote of input.criticNotes ?? []) {
    antiBloatFindings.push({
      code: criticNote.code,
      detail: criticNote.detail,
    });
    addUniqueReason(blockingReasons, criticNote.code);
  }

  const promiseCount = input.synthesis.validationContract.length;
  const maxLocPerPromise = input.maxLocPerPromise ?? DEFAULT_MAX_LOC_PER_PROMISE;
  const locPerPromise = promiseCount > 0
    ? Number((input.estimatedLocDelta / promiseCount).toFixed(2))
    : input.estimatedLocDelta;
  const simplificationSuggestions: string[] = [];
  let simplicityPass = true;

  if (promiseCount === 0) {
    simplicityPass = false;
    simplificationSuggestions.push(
      "Define at least one executable validation promise before approving the implementation plan.",
    );
    addUniqueReason(blockingReasons, "simplicity_missing_validation_contract");
  }
  if (locPerPromise > maxLocPerPromise) {
    simplicityPass = false;
    simplificationSuggestions.push(
      `Split broad DAG nodes so each validation promise stays within ${maxLocPerPromise} estimated lines changed.`,
      "Move nonessential behavior out of S1 MVP into a later scope tier or remove gold-plated scope.",
    );
    addUniqueReason(blockingReasons, "simplicity_loc_budget_exceeded");
  }

  return {
    verdict: blockingReasons.length === 0 && modelFamilyInverted && simplicityPass ? "approved" : "rejected",
    criticModel: input.criticModel,
    criticProviderGroup: input.criticProviderGroup,
    chairmanModel: input.chairmanModel,
    chairmanProviderGroup: input.chairmanProviderGroup,
    modelFamilyInverted,
    antiBloatFindings,
    simplicityAssessment: {
      estimatedLocDelta: input.estimatedLocDelta,
      promiseCount,
      locPerPromise,
      simplicityPass,
      simplificationSuggestions,
    },
    blockingReasons,
  };
}
