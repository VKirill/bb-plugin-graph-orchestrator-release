import type {
  AirlockContainmentResult,
  AirlockTaintedEdge,
  SpecDeltaKind,
} from "@/src/contracts/execution-schemas";

export interface SpecDeltaValidationResult {
  valid: boolean;
  errors: string[];
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function compareTaintedEdges(left: AirlockTaintedEdge, right: AirlockTaintedEdge): number {
  const producerOrder = compareText(left.producerNodeId, right.producerNodeId);
  if (producerOrder !== 0) {
    return producerOrder;
  }
  const consumerOrder = compareText(left.consumerNodeId, right.consumerNodeId);
  if (consumerOrder !== 0) {
    return consumerOrder;
  }
  return compareText(left.artifactSha, right.artifactSha);
}

function taintedEdgeKey(edge: AirlockTaintedEdge): string {
  return edge.producerNodeId + "\0" + edge.consumerNodeId + "\0" + edge.artifactSha;
}

export function computeAirlockSelectiveContainment(params: {
  alertNodeId: string;
  waveNodeIds: readonly string[];
  edges: readonly AirlockTaintedEdge[];
}): AirlockContainmentResult {
  const adjacency = new Map<string, AirlockTaintedEdge[]>();
  for (const edge of params.edges) {
    const outgoing = adjacency.get(edge.producerNodeId);
    if (outgoing === undefined) {
      adjacency.set(edge.producerNodeId, [edge]);
    } else {
      outgoing.push(edge);
    }
  }
  for (const outgoing of adjacency.values()) {
    outgoing.sort(compareTaintedEdges);
  }

  const visitedNodeIds = new Set<string>([params.alertNodeId]);
  const queue: string[] = [params.alertNodeId];
  const taintedEdgeByKey = new Map<string, AirlockTaintedEdge>();

  for (let queueIndex = 0; queueIndex < queue.length; queueIndex += 1) {
    const producerNodeId = queue[queueIndex];
    for (const edge of adjacency.get(producerNodeId) ?? []) {
      taintedEdgeByKey.set(taintedEdgeKey(edge), edge);
      if (!visitedNodeIds.has(edge.consumerNodeId)) {
        visitedNodeIds.add(edge.consumerNodeId);
        queue.push(edge.consumerNodeId);
      }
    }
  }

  const quarantinedNodeIds = [...visitedNodeIds].sort(compareText);
  const quarantinedNodeIdSet = new Set(quarantinedNodeIds);
  const preservedHealthyNodeIds = [...new Set(
    params.waveNodeIds.filter(nodeId => !quarantinedNodeIdSet.has(nodeId)),
  )].sort(compareText);
  const taintedEdges = [...taintedEdgeByKey.values()].sort(compareTaintedEdges);

  return {
    alertNodeId: params.alertNodeId,
    quarantinedNodeIds,
    preservedHealthyNodeIds,
    taintedEdges,
    summary: "Airlock quarantined " + String(quarantinedNodeIds.length) +
      " node(s) from alert " + params.alertNodeId + " and preserved " +
      String(preservedHealthyNodeIds.length) + " healthy slice(s).",
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function isSafeRelativeAddedPath(value: unknown): value is string {
  if (!isNonEmptyString(value)) {
    return false;
  }
  if (value.includes("\0") || value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value)) {
    return false;
  }
  const segments = value.split(/[\\/]/);
  return !segments.some(segment => segment === ".." || segment === ".git");
}

function validatePathExpansionPatch(patch: Record<string, unknown>, errors: string[]): void {
  const addedPaths = patch.addedPaths;
  if (!Array.isArray(addedPaths) || addedPaths.length === 0 || !addedPaths.every(entry => typeof entry === "string")) {
    errors.push("path_expansion requires patch.addedPaths to be a non-empty array of strings.");
    return;
  }
  if (!addedPaths.every(isSafeRelativeAddedPath)) {
    errors.push(
      "path_expansion patch.addedPaths entries must be non-empty relative paths without traversal segments, absolute prefixes, Windows drive prefixes, NUL characters, or .git segments.",
    );
  }
}

function validateMootEvidencePatch(patch: Record<string, unknown>, errors: string[]): void {
  const checkCommand = patch.checkCommand;
  const validCheckCommand = isNonEmptyString(checkCommand) || isNonEmptyStringArray(checkCommand);
  if (!validCheckCommand) {
    errors.push("moot_evidence requires patch.checkCommand to be a non-empty string or a non-empty array of non-empty strings.");
  }
  if (patch.verifiedExitCode !== 0) {
    errors.push("moot_evidence requires patch.verifiedExitCode to be 0.");
  }
}

function validateNonEmptyStringArrayPatchField(
  patch: Record<string, unknown>,
  fieldName: "updatedPromises" | "addedDependencies",
  deltaKind: "promise_clarification" | "dependency_discovered",
  errors: string[],
): void {
  if (!isNonEmptyStringArray(patch[fieldName])) {
    errors.push(deltaKind + " requires patch." + fieldName + " to be a non-empty array of non-empty strings.");
  }
}

export function validateSpecDeltaProposal(input: {
  deltaKind: SpecDeltaKind;
  rationale: string;
  patch: Record<string, unknown>;
}): SpecDeltaValidationResult {
  const errors: string[] = [];
  if (input.rationale.replace(/\s+/g, "").length < 10) {
    errors.push("Rationale must be at least 10 non-whitespace characters.");
  }

  switch (input.deltaKind) {
    case "path_expansion":
      validatePathExpansionPatch(input.patch, errors);
      break;
    case "moot_evidence":
      validateMootEvidencePatch(input.patch, errors);
      break;
    case "promise_clarification":
      validateNonEmptyStringArrayPatchField(input.patch, "updatedPromises", input.deltaKind, errors);
      break;
    case "dependency_discovered":
      validateNonEmptyStringArrayPatchField(input.patch, "addedDependencies", input.deltaKind, errors);
      break;
    default:
      errors.push("Unknown SPEC_DELTA_PROPOSAL deltaKind.");
      break;
  }

  return { valid: errors.length === 0, errors };
}

export function canResolveSpecDelta(resolverRole: string): boolean {
  return resolverRole === "pm_room" || resolverRole === "human";
}
