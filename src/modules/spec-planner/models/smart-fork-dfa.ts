import { createHash } from "node:crypto";
import type {
  AgentproofDfaPhase,
  AgentproofDfaResult,
  AgentproofDfaViolation,
  ForkDiffSummary,
  SmartDagMutationOp,
  SmartDagNodeDraft,
  SpecPolicyGate,
} from "@/src/contracts/spec-schemas";

export type {
  AgentproofDfaPhase,
  AgentproofDfaResult,
  AgentproofDfaViolation,
  ForkDiffSummary,
  SmartDagMutationOp,
  SmartDagNodeDraft,
};

export type SmartDagMutationResult =
  | { ok: true; nodes: SmartDagNodeDraft[]; contractSha: string }
  | { ok: false; error: string };

export interface VerifyDagPolicyDfaParams {
  routeKind: "feature" | "fix" | "docs" | "research";
  nodes: readonly SmartDagNodeDraft[];
  tddLockStatus: "pending" | "red_confirmed" | "green_violation" | "error";
  criticVerdict: "pending" | "approved" | "rejected";
  phase?: AgentproofDfaPhase;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    const text = value as string;
    return JSON.stringify(text) ?? '""';
  }
  if (kind === "number" || kind === "boolean") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    const items = (value as readonly unknown[]).map(item => canonicalJsonStringify(item));
    return "[" + items.join(",") + "]";
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined && typeof record[key] !== "function")
      .sort();
    const parts = keys.map(key => {
      const encodedKey = JSON.stringify(key) ?? '"' + key + '"';
      return encodedKey + ":" + canonicalJsonStringify(record[key]);
    });
    return "{" + parts.join(",") + "}";
  }
  return "null";
}

function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value), "utf8").digest("hex");
}

function uniqueInOrder<T>(values: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function duplicateStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    } else {
      seen.add(value);
    }
  }
  return [...duplicates];
}

function specPromiseIdsPatch(
  specPromiseIds: readonly string[] | undefined,
): { specPromiseIds?: string[] } {
  return specPromiseIds === undefined ? {} : { specPromiseIds: [...specPromiseIds] };
}

function cloneNode(node: SmartDagNodeDraft): SmartDagNodeDraft {
  return {
    nodeId: node.nodeId,
    title: node.title,
    dependsOn: [...node.dependsOn],
    ownsPaths: [...node.ownsPaths],
    tracer: node.tracer,
    riskTags: [...node.riskTags],
    requiredGates: [...node.requiredGates],
    ...specPromiseIdsPatch(node.specPromiseIds),
  };
}

function cloneNodes(nodes: readonly SmartDagNodeDraft[]): SmartDagNodeDraft[] {
  return nodes.map(node => cloneNode(node));
}

function kahnResidue(nodes: readonly SmartDagNodeDraft[]): string[] {
  const ids = new Set(nodes.map(node => node.nodeId));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.nodeId, 0);
    dependents.set(node.nodeId, []);
  }
  for (const node of nodes) {
    const knownDeps = uniqueInOrder(node.dependsOn.filter(dep => ids.has(dep)));
    indegree.set(node.nodeId, knownDeps.length);
    for (const dep of knownDeps) {
      const list = dependents.get(dep);
      if (list) {
        list.push(node.nodeId);
      }
    }
  }

  const queue: string[] = [];
  for (const [nodeId, degree] of indegree) {
    if (degree === 0) {
      queue.push(nodeId);
    }
  }
  queue.sort();

  let visitedCount = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    visitedCount += 1;
    const nextIds = [...(dependents.get(current) ?? [])].sort();
    for (const childId of nextIds) {
      const remaining = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, remaining);
      if (remaining === 0) {
        queue.push(childId);
      }
    }
    queue.sort();
  }

  if (visitedCount === nodes.length) {
    return [];
  }
  return nodes
    .map(node => node.nodeId)
    .filter(nodeId => (indegree.get(nodeId) ?? 0) > 0)
    .sort();
}

function validateGraphShape(nodes: readonly SmartDagNodeDraft[]): string | null {
  const duplicateIds = duplicateStrings(nodes.map(node => node.nodeId));
  if (duplicateIds.length > 0) {
    return "Duplicate nodeId values are not allowed: " + duplicateIds.sort().join(", ");
  }

  for (const node of nodes) {
    if (node.nodeId.length === 0) {
      return "Node IDs must be non-empty.";
    }
    if (node.ownsPaths.length === 0) {
      return "Node " + node.nodeId + " must own at least one path.";
    }
  }

  const ids = new Set(nodes.map(node => node.nodeId));
  const unknownRefs: string[] = [];
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!ids.has(dep)) {
        unknownRefs.push(node.nodeId + "->" + dep);
      }
    }
  }
  if (unknownRefs.length > 0) {
    return "Unknown dependsOn references: " + unknownRefs.sort().join(", ");
  }

  const cycleNodes = kahnResidue(nodes);
  if (cycleNodes.length > 0) {
    return "Dependency cycle detected among nodes: " + cycleNodes.join(", ");
  }
  return null;
}

function validateInputGraph(nodes: readonly SmartDagNodeDraft[]): string | null {
  if (nodes.length === 0) {
    return null;
  }
  return validateGraphShape(nodes);
}

function validateFinalGraph(nodes: readonly SmartDagNodeDraft[]): string | null {
  if (nodes.length === 0) {
    return "Mutated DAG must contain at least one node.";
  }
  const shapeError = validateGraphShape(nodes);
  if (shapeError !== null) {
    return shapeError;
  }
  const hasTracerRoot = nodes.some(node => node.tracer === true && node.dependsOn.length === 0);
  if (!hasTracerRoot) {
    return "Mutated DAG requires at least one tracer root node with no dependencies.";
  }
  return null;
}

function finishMutation(nodes: SmartDagNodeDraft[]): SmartDagMutationResult {
  const error = validateFinalGraph(nodes);
  if (error !== null) {
    return { ok: false, error };
  }
  return {
    ok: true,
    nodes,
    contractSha: computeSmartDagContractSha(nodes),
  };
}

function failMutation(error: string): SmartDagMutationResult {
  return { ok: false, error };
}

function applySplitMutation(
  nodes: readonly SmartDagNodeDraft[],
  op: Extract<SmartDagMutationOp, { op: "split" }>,
): SmartDagMutationResult {
  const target = nodes.find(node => node.nodeId === op.targetNodeId);
  if (!target) {
    return failMutation("Unknown split target nodeId: " + op.targetNodeId);
  }
  if (op.intoNodes.length < 2) {
    return failMutation("Split mutation requires at least two replacement nodes.");
  }

  const intoIds = op.intoNodes.map(node => node.nodeId);
  const duplicateIntoIds = duplicateStrings(intoIds);
  if (duplicateIntoIds.length > 0) {
    return failMutation("Split mutation contains duplicate replacement nodeId values: " + duplicateIntoIds.sort().join(", "));
  }

  const survivingIds = new Set(
    nodes.filter(node => node.nodeId !== op.targetNodeId).map(node => node.nodeId),
  );
  const collidingIds = intoIds.filter(nodeId => survivingIds.has(nodeId));
  if (collidingIds.length > 0) {
    return failMutation("Split replacement nodeId collides with an existing node: " + collidingIds.sort().join(", "));
  }

  const emptyOwnsNode = op.intoNodes.find(node => node.ownsPaths.length === 0);
  if (emptyOwnsNode) {
    return failMutation("Split replacement node " + emptyOwnsNode.nodeId + " must own at least one path.");
  }

  const replacements = op.intoNodes.map(node => ({
    nodeId: node.nodeId,
    title: node.title,
    dependsOn: [...target.dependsOn],
    ownsPaths: [...node.ownsPaths],
    tracer: node.tracer ?? target.tracer,
    riskTags: node.riskTags !== undefined ? [...node.riskTags] : [...target.riskTags],
    requiredGates: node.requiredGates !== undefined ? [...node.requiredGates] : [...target.requiredGates],
    ...specPromiseIdsPatch(
      node.specPromiseIds !== undefined ? node.specPromiseIds : target.specPromiseIds,
    ),
  }));
  const replacementIds = replacements.map(node => node.nodeId);

  const nextNodes: SmartDagNodeDraft[] = [];
  for (const node of nodes) {
    if (node.nodeId === op.targetNodeId) {
      nextNodes.push(...replacements.map(replacement => cloneNode(replacement)));
      continue;
    }
    const cloned = cloneNode(node);
    cloned.dependsOn = uniqueInOrder(
      cloned.dependsOn.flatMap(dep => (dep === op.targetNodeId ? replacementIds : [dep])),
    );
    nextNodes.push(cloned);
  }
  return finishMutation(nextNodes);
}

function applySelectMutation(
  nodes: readonly SmartDagNodeDraft[],
  op: Extract<SmartDagMutationOp, { op: "select" }>,
): SmartDagMutationResult {
  const duplicateKeepIds = duplicateStrings(op.keepNodeIds);
  if (duplicateKeepIds.length > 0) {
    return failMutation("Select mutation contains duplicate keepNodeIds: " + duplicateKeepIds.sort().join(", "));
  }
  const duplicateDropIds = duplicateStrings(op.dropNodeIds);
  if (duplicateDropIds.length > 0) {
    return failMutation("Select mutation contains duplicate dropNodeIds: " + duplicateDropIds.sort().join(", "));
  }

  const keepSet = new Set(op.keepNodeIds);
  const dropSet = new Set(op.dropNodeIds);
  const overlapping = op.keepNodeIds.filter(nodeId => dropSet.has(nodeId));
  if (overlapping.length > 0) {
    return failMutation("Select mutation cannot keep and drop the same nodeId values: " + overlapping.sort().join(", "));
  }

  const existingIds = new Set(nodes.map(node => node.nodeId));
  const unknownIds = [...keepSet, ...dropSet].filter(nodeId => !existingIds.has(nodeId));
  if (unknownIds.length > 0) {
    return failMutation("Select mutation references unknown nodeId values: " + uniqueInOrder(unknownIds).sort().join(", "));
  }

  const nextNodes = nodes.filter(node => !dropSet.has(node.nodeId)).map(node => cloneNode(node));
  if (nextNodes.length === 0) {
    return failMutation("Select mutation leaves an empty graph.");
  }

  const blockedNodes = nextNodes
    .filter(node => node.dependsOn.some(dep => dropSet.has(dep)))
    .map(node => node.nodeId);
  if (blockedNodes.length > 0) {
    return failMutation("Select mutation keeps nodes that depend on dropped nodes: " + blockedNodes.sort().join(", "));
  }

  if (!nextNodes.some(node => keepSet.has(node.nodeId))) {
    return failMutation("Select mutation leaves none of the requested keepNodeIds in the graph.");
  }
  return finishMutation(nextNodes);
}

function applyMergeMutation(
  nodes: readonly SmartDagNodeDraft[],
  op: Extract<SmartDagMutationOp, { op: "merge" }>,
): SmartDagMutationResult {
  if (op.sourceNodeIds.length < 2) {
    return failMutation("Merge mutation requires at least two source nodes.");
  }
  const duplicateSourceIds = duplicateStrings(op.sourceNodeIds);
  if (duplicateSourceIds.length > 0) {
    return failMutation("Merge mutation contains duplicate sourceNodeIds: " + duplicateSourceIds.sort().join(", "));
  }

  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const unknownSourceIds = op.sourceNodeIds.filter(nodeId => !byId.has(nodeId));
  if (unknownSourceIds.length > 0) {
    return failMutation("Merge mutation references unknown sourceNodeIds: " + unknownSourceIds.sort().join(", "));
  }

  const sourceSet = new Set(op.sourceNodeIds);
  const mergedIdCollision = nodes.some(node => node.nodeId === op.mergedNodeId && !sourceSet.has(node.nodeId));
  if (mergedIdCollision) {
    return failMutation("Merged nodeId collides with a non-merged node: " + op.mergedNodeId);
  }

  const sourceNodes = nodes.filter(node => sourceSet.has(node.nodeId));
  const mergedSpecPromiseIds = uniqueInOrder([
    ...sourceNodes.flatMap(node => node.specPromiseIds ?? []),
    ...(op.specPromiseIds ?? []),
  ]).sort();
  const mergedNode: SmartDagNodeDraft = {
    nodeId: op.mergedNodeId,
    title: op.mergedTitle,
    dependsOn: uniqueInOrder(
      sourceNodes.flatMap(node => node.dependsOn.filter(dep => !sourceSet.has(dep))),
    ),
    ownsPaths: uniqueInOrder(sourceNodes.flatMap(node => node.ownsPaths)),
    tracer: sourceNodes.some(node => node.tracer),
    riskTags: uniqueInOrder(sourceNodes.flatMap(node => node.riskTags)),
    requiredGates: uniqueInOrder(sourceNodes.flatMap(node => node.requiredGates)),
    ...specPromiseIdsPatch(mergedSpecPromiseIds.length === 0 ? undefined : mergedSpecPromiseIds),
  };

  const nextNodes: SmartDagNodeDraft[] = [];
  let mergedInserted = false;
  for (const node of nodes) {
    if (sourceSet.has(node.nodeId)) {
      if (!mergedInserted) {
        nextNodes.push(cloneNode(mergedNode));
        mergedInserted = true;
      }
      continue;
    }
    const cloned = cloneNode(node);
    cloned.dependsOn = uniqueInOrder(
      cloned.dependsOn.map(dep => (sourceSet.has(dep) ? op.mergedNodeId : dep)),
    );
    nextNodes.push(cloned);
  }
  return finishMutation(nextNodes);
}

function applyAddMutation(
  nodes: readonly SmartDagNodeDraft[],
  op: Extract<SmartDagMutationOp, { op: "add" }>,
): SmartDagMutationResult {
  if (nodes.some(node => node.nodeId === op.nodeId)) {
    return failMutation("Add mutation nodeId already exists: " + op.nodeId);
  }
  if (op.ownsPaths.length === 0) {
    return failMutation("Add mutation node " + op.nodeId + " must own at least one path.");
  }
  const existingIds = new Set(nodes.map(node => node.nodeId));
  const unknownDeps = op.dependsOn.filter(dep => !existingIds.has(dep));
  if (unknownDeps.length > 0) {
    return failMutation("Add mutation references unknown dependsOn nodeId values: " + uniqueInOrder(unknownDeps).sort().join(", "));
  }

  const addedNode: SmartDagNodeDraft = {
    nodeId: op.nodeId,
    title: op.title,
    dependsOn: [...op.dependsOn],
    ownsPaths: [...op.ownsPaths],
    tracer: op.tracer ?? false,
    riskTags: op.riskTags !== undefined ? [...op.riskTags] : [],
    requiredGates: op.requiredGates !== undefined ? [...op.requiredGates] : [],
    ...specPromiseIdsPatch(op.specPromiseIds),
  };
  return finishMutation([...cloneNodes(nodes), addedNode]);
}

export function computeSmartDagContractSha(nodes: readonly SmartDagNodeDraft[]): string {
  return sha256Canonical(nodes);
}

export function computePromptHash(params: {
  modelId: string;
  role: string;
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
}): string {
  return sha256Canonical(params);
}

export function applySmartDagMutation(
  nodes: readonly SmartDagNodeDraft[],
  op: SmartDagMutationOp,
): SmartDagMutationResult {
  const inputError = validateInputGraph(nodes);
  if (inputError !== null) {
    return failMutation("Invalid parent DAG: " + inputError);
  }

  switch (op.op) {
    case "split":
      return applySplitMutation(nodes, op);
    case "select":
      return applySelectMutation(nodes, op);
    case "merge":
      return applyMergeMutation(nodes, op);
    case "add":
      return applyAddMutation(nodes, op);
    default:
      return failMutation("Unsupported SMART DAG mutation op.");
  }
}

function canonicalNodeHash(node: SmartDagNodeDraft): string {
  return sha256Canonical(node);
}

export function computeForkDiff(
  parentNodes: readonly SmartDagNodeDraft[],
  childNodes: readonly SmartDagNodeDraft[],
): ForkDiffSummary {
  const parentHashes = new Map<string, string>();
  for (const node of parentNodes) {
    if (!parentHashes.has(node.nodeId)) {
      parentHashes.set(node.nodeId, canonicalNodeHash(node));
    }
  }

  const childIds = new Set(childNodes.map(node => node.nodeId));
  const sharedNodeIds: string[] = [];
  const addedNodeIds: string[] = [];
  const modifiedNodeIds: string[] = [];
  const seenChildIds = new Set<string>();

  for (const node of childNodes) {
    if (seenChildIds.has(node.nodeId)) {
      continue;
    }
    seenChildIds.add(node.nodeId);
    const parentHash = parentHashes.get(node.nodeId);
    if (parentHash === undefined) {
      addedNodeIds.push(node.nodeId);
    } else if (parentHash === canonicalNodeHash(node)) {
      sharedNodeIds.push(node.nodeId);
    } else {
      modifiedNodeIds.push(node.nodeId);
    }
  }

  const removedNodeIds: string[] = [];
  const seenParentIds = new Set<string>();
  for (const node of parentNodes) {
    if (seenParentIds.has(node.nodeId)) {
      continue;
    }
    seenParentIds.add(node.nodeId);
    if (!childIds.has(node.nodeId)) {
      removedNodeIds.push(node.nodeId);
    }
  }

  const rawRatio = childNodes.length === 0 ? 1 : Number((sharedNodeIds.length / childNodes.length).toFixed(4));
  const reusablePrefixRatio = Math.max(0, Math.min(1, rawRatio));
  return {
    sharedNodeIds,
    addedNodeIds,
    removedNodeIds,
    modifiedNodeIds,
    reusablePrefixRatio,
  };
}

const HIGH_RISK_TAGS = new Set(["high_risk", "auth", "billing", "schema"]);
const HIGH_RISK_BASE_GATES: readonly SpecPolicyGate[] = [
  "G4_critic",
  "Stage0_checks",
  "Review_gate",
  "Merge_judge",
];

function firstOccurrenceNodes(nodes: readonly SmartDagNodeDraft[]): SmartDagNodeDraft[] {
  const seen = new Set<string>();
  const out: SmartDagNodeDraft[] = [];
  for (const node of nodes) {
    if (!seen.has(node.nodeId)) {
      seen.add(node.nodeId);
      out.push(node);
    }
  }
  return out;
}

function addStructuralViolations(
  nodes: readonly SmartDagNodeDraft[],
  violations: AgentproofDfaViolation[],
): void {
  if (nodes.length === 0) {
    violations.push({
      code: "structural_dead_end",
      nodeId: "",
      detail: "DAG is empty; no executable root node exists.",
    });
    return;
  }

  const duplicateIds = duplicateStrings(nodes.map(node => node.nodeId)).sort();
  for (const nodeId of duplicateIds) {
    violations.push({
      code: "structural_dead_end",
      nodeId,
      detail: "Duplicate nodeId values make the DAG topology ambiguous.",
    });
  }

  const uniqueNodes = firstOccurrenceNodes(nodes);
  const ids = new Set(uniqueNodes.map(node => node.nodeId));
  for (const node of uniqueNodes) {
    if (node.ownsPaths.length === 0) {
      violations.push({
        code: "structural_dead_end",
        nodeId: node.nodeId,
        detail: "Node owns no paths and cannot produce an executable artifact.",
      });
    }
    const unknownDeps = uniqueInOrder(node.dependsOn.filter(dep => !ids.has(dep)));
    for (const dep of unknownDeps) {
      violations.push({
        code: "structural_dead_end",
        nodeId: node.nodeId,
        detail: "Node depends on unknown target " + dep + ".",
      });
    }
  }

  const cycleNodes = kahnResidue(uniqueNodes);
  if (cycleNodes.length > 0) {
    violations.push({
      code: "structural_dead_end",
      nodeId: cycleNodes[0] ?? "",
      detail: "Dependency cycle or cycle-blocked suffix detected among nodes: " + cycleNodes.join(", ") + ".",
    });
    return;
  }

  const dependents = new Map<string, string[]>();
  for (const node of uniqueNodes) {
    dependents.set(node.nodeId, []);
  }
  for (const node of uniqueNodes) {
    for (const dep of uniqueInOrder(node.dependsOn)) {
      if (ids.has(dep)) {
        const list = dependents.get(dep);
        if (list) {
          list.push(node.nodeId);
        }
      }
    }
  }

  const rootIds = uniqueNodes
    .filter(node => node.dependsOn.length === 0)
    .map(node => node.nodeId)
    .sort();
  const reachable = new Set<string>();
  const stack = [...rootIds];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || reachable.has(current)) {
      continue;
    }
    reachable.add(current);
    for (const childId of dependents.get(current) ?? []) {
      if (!reachable.has(childId)) {
        stack.push(childId);
      }
    }
  }

  for (const node of uniqueNodes) {
    if (!reachable.has(node.nodeId)) {
      violations.push({
        code: "structural_dead_end",
        nodeId: node.nodeId,
        detail: "Node is unreachable from every root node.",
      });
    }
  }
}

export function verifyDagPolicyDfa(params: VerifyDagPolicyDfaParams): AgentproofDfaResult {
  const phase = params.phase ?? "planning";
  const violations: AgentproofDfaViolation[] = [];
  addStructuralViolations(params.nodes, violations);

  const codeModifyingRoute = params.routeKind !== "research";
  for (const node of params.nodes) {
    const highRisk = node.riskTags.some(tag => HIGH_RISK_TAGS.has(tag));
    if (highRisk) {
      const requiredGates = [...HIGH_RISK_BASE_GATES];
      if (params.routeKind === "feature") {
        requiredGates.push("TDD_fail_first");
      }
      const missingGates = requiredGates.filter(gate => !node.requiredGates.includes(gate));
      if (missingGates.length > 0) {
        violations.push({
          code: "unguarded_high_risk_node",
          nodeId: node.nodeId,
          detail: "High-risk node is missing required gate(s): " + missingGates.join(", ") + ".",
        });
      }
    }
    if (codeModifyingRoute && !node.requiredGates.includes("Review_gate")) {
      violations.push({
        code: "missing_review_gate",
        nodeId: node.nodeId,
        detail: "Non-research code-modifying routes require Review_gate on every executable node.",
      });
    }
  }

  if (phase === "dispatch" && params.routeKind === "feature") {
    if (params.criticVerdict !== "approved") {
      violations.push({
        code: "missing_g4_critic",
        nodeId: "",
        detail: "Feature dispatch requires an approved G4 critic verdict; current status is " + params.criticVerdict + ".",
      });
    }
    if (params.tddLockStatus !== "red_confirmed") {
      violations.push({
        code: "missing_tdd_lock",
        nodeId: "",
        detail: "Feature dispatch requires TDD fail-first status red_confirmed; current status is " + params.tddLockStatus + ".",
      });
    }
  }

  return {
    passed: violations.length === 0,
    checkedNodeCount: params.nodes.length,
    violations,
  };
}
