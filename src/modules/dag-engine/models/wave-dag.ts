import { createHash } from "node:crypto";
import { classifyMechanicalPath } from "./mechanical-paths";
import type { MechanicalMergeStrategy } from "./mechanical-paths";

export type ProjectMode = "brownfield" | "greenfield";

export interface ContractRef {
  version: number;
  sha: string;
}

export interface WaveNodeDraft {
  nodeId: string;
  title: string;
  dependsOn: readonly string[];
  ownsPaths: readonly string[];
  ownsCollisionKeys?: readonly string[];
  relatedPaths?: readonly string[];
  relatedCollisionKeys?: readonly string[];
  waveIndex?: number;
  tracer?: boolean;
  specPromiseIds?: readonly string[];
}

export interface WaveDagDraft {
  routeKind: "feature" | "fix" | "docs" | "research";
  projectMode: ProjectMode;
  contractVersion?: number;
  specPromises?: readonly string[];
  nodes: readonly WaveNodeDraft[];
}

export type WaveDagErrorCode =
  | "empty_dag"
  | "duplicate_node_id"
  | "unknown_dependency"
  | "dependency_cycle"
  | "invalid_wave_dependency"
  | "missing_wave_tracer"
  | "intra_wave_related_conflict"
  | "intra_wave_path_overlap"
  | "uncovered_spec_promise";

export interface WaveDagIssue {
  code: WaveDagErrorCode;
  message: string;
  nodeIds?: string[];
  paths?: string[];
  promiseIds?: string[];
}

export interface ExemptedOverlap {
  waveIndex: number;
  nodeIdA: string;
  nodeIdB: string;
  pathA: string;
  pathB: string;
  strategyA: MechanicalMergeStrategy;
  strategyB: MechanicalMergeStrategy;
}

export interface CompiledWave {
  waveIndex: number;
  nodeIds: string[];
  pilotNodeId: string;
  fanoutHeld: boolean;
}

export interface CompiledWaveNode {
  nodeId: string;
  title: string;
  waveIndex: number;
  tracer: boolean;
  dependsOn: string[];
  ownsPaths: string[];
  relatedPaths: string[];
  specPromiseIds: string[];
}

export interface WaveDagTelemetry {
  waveCount: number;
  nodeCount: number;
  pilotNodeIds: string[];
  exemptedOverlaps: ExemptedOverlap[];
  contractSha: string;
  rejectionCodes: WaveDagErrorCode[];
}

export type WaveDagCompileResult =
  | {
      ok: true;
      issues: [];
      contractRef: ContractRef;
      waves: CompiledWave[];
      nodes: CompiledWaveNode[];
      telemetry: WaveDagTelemetry;
    }
  | {
      ok: false;
      issues: WaveDagIssue[];
      contractRef: null;
      waves: [];
      nodes: [];
      telemetry: WaveDagTelemetry;
    };

export function canonicalJsonStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    const text = value as string;
    return JSON.stringify(text) ?? '""';
  }
  if (kind === "number" || kind === "boolean") {
    const rendered = JSON.stringify(value);
    return rendered ?? "null";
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

export function computeContractSha(payload: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(payload), "utf8").digest("hex");
}

function normalizeCollisionKey(key: string): string {
  let out = key;
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  if (out.startsWith("/")) {
    out = out.slice(1);
  }
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out.toLowerCase();
}

export function pathsCollideOnSegments(keyA: string, keyB: string): boolean {
  const a = normalizeCollisionKey(keyA);
  const b = normalizeCollisionKey(keyB);
  if (a === b) {
    return true;
  }
  if (a === "" || b === "") {
    return false;
  }
  return a.startsWith(b + "/") || b.startsWith(a + "/");
}

function uniqueCodes(issues: WaveDagIssue[]): WaveDagErrorCode[] {
  const seen = new Set<WaveDagErrorCode>();
  for (const issue of issues) {
    seen.add(issue.code);
  }
  return [...seen].sort();
}

function sortedNodeIds(ids: Iterable<string>): string[] {
  return [...ids].sort();
}

export function compileStaticWaveDag(draft: WaveDagDraft): WaveDagCompileResult {
  const issues: WaveDagIssue[] = [];
  const exemptedOverlaps: ExemptedOverlap[] = [];
  const nodes = draft.nodes ?? [];
  const contractVersion = draft.contractVersion ?? 1;

  const fail = (): WaveDagCompileResult => ({
    ok: false,
    issues,
    contractRef: null,
    waves: [],
    nodes: [],
    telemetry: {
      waveCount: 0,
      nodeCount: nodes.length,
      pilotNodeIds: [],
      exemptedOverlaps,
      contractSha: "",
      rejectionCodes: uniqueCodes(issues),
    },
  });

  if (nodes.length === 0) {
    issues.push({ code: "empty_dag", message: "Wave DAG must declare at least one node." });
    return fail();
  }

  const byId = new Map<string, WaveNodeDraft>();
  const duplicateIds = new Set<string>();
  for (const node of nodes) {
    if (byId.has(node.nodeId)) {
      duplicateIds.add(node.nodeId);
    } else {
      byId.set(node.nodeId, node);
    }
  }
  if (duplicateIds.size > 0) {
    const ids = sortedNodeIds(duplicateIds);
    issues.push({
      code: "duplicate_node_id",
      message: "Duplicate nodeId values are not allowed: " + ids.join(", "),
      nodeIds: ids,
    });
    return fail();
  }

  const unknownRefs: Array<{ nodeId: string; dep: string }> = [];
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        unknownRefs.push({ nodeId: node.nodeId, dep });
      }
    }
  }
  if (unknownRefs.length > 0) {
    const nodeIds = sortedNodeIds(new Set(unknownRefs.map(entry => entry.nodeId)));
    issues.push({
      code: "unknown_dependency",
      message:
        "Unknown dependsOn references: " +
        unknownRefs.map(entry => entry.nodeId + "->" + entry.dep).sort().join(", "),
      nodeIds,
    });
    return fail();
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.nodeId, 0);
    dependents.set(node.nodeId, []);
  }
  for (const node of nodes) {
    const uniqueDeps = [...new Set(node.dependsOn)];
    indegree.set(node.nodeId, uniqueDeps.length);
    for (const dep of uniqueDeps) {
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
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    topoOrder.push(current);
    const next = dependents.get(current) ?? [];
    const ordered = [...next].sort();
    for (const childId of ordered) {
      const remaining = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, remaining);
      if (remaining === 0) {
        queue.push(childId);
      }
    }
    queue.sort();
  }
  if (topoOrder.length !== nodes.length) {
    const stuck = nodes.map(node => node.nodeId).filter(id => !topoOrder.includes(id)).sort();
    issues.push({
      code: "dependency_cycle",
      message: "Dependency cycle detected among nodes: " + stuck.join(", "),
      nodeIds: stuck,
    });
    return fail();
  }

  const hasExplicitZero = nodes.some(node => node.waveIndex === 0);
  const allOmitWaves = nodes.every(node => node.waveIndex === undefined);
  const baseWave =
    draft.projectMode === "greenfield" &&
    (hasExplicitZero || (draft.routeKind === "feature" && allOmitWaves))
      ? 0
      : 1;

  const resolvedWaves = new Map<string, number>();
  for (const nodeId of topoOrder) {
    const node = byId.get(nodeId) as WaveNodeDraft;
    if (node.waveIndex !== undefined) {
      resolvedWaves.set(nodeId, node.waveIndex);
      continue;
    }
    if (node.dependsOn.length === 0) {
      resolvedWaves.set(nodeId, baseWave);
      continue;
    }
    let maxDep = baseWave;
    let first = true;
    for (const dep of node.dependsOn) {
      const depWave = resolvedWaves.get(dep);
      if (depWave === undefined) {
        continue;
      }
      if (first || depWave > maxDep) {
        maxDep = depWave;
        first = false;
      }
    }
    resolvedWaves.set(nodeId, first ? baseWave : maxDep + 1);
  }

  for (const node of nodes) {
    const nodeWave = resolvedWaves.get(node.nodeId) as number;
    for (const dep of node.dependsOn) {
      const depWave = resolvedWaves.get(dep) as number;
      if (!(depWave < nodeWave)) {
        issues.push({
          code: "invalid_wave_dependency",
          message:
            "Node " + node.nodeId + " (wave " + String(nodeWave) + ") must run after dependency " +
            dep + " (wave " + String(depWave) + ").",
          nodeIds: [node.nodeId, dep],
        });
      }
    }
  }
  if (issues.some(issue => issue.code === "invalid_wave_dependency")) {
    return fail();
  }

  if (draft.routeKind === "feature") {
    const waveSet = new Set(resolvedWaves.values());
    const greenfieldUsesZero = draft.projectMode === "greenfield" && waveSet.has(0);
    const tracerWave = greenfieldUsesZero ? 0 : 1;
    const tracerPresent = nodes.some(
      node => node.tracer === true && resolvedWaves.get(node.nodeId) === tracerWave
    );
    if (!tracerPresent) {
      const waveNodes = nodes
        .filter(node => resolvedWaves.get(node.nodeId) === tracerWave)
        .map(node => node.nodeId)
        .sort();
      issues.push({
        code: "missing_wave_tracer",
        message:
          "Feature route requires at least one tracer node in wave " +
          String(tracerWave) + " (" + draft.projectMode + ").",
        nodeIds: waveNodes,
      });
    }
  }

  const ownsKeysByNode = new Map<string, string[]>();
  const ownsPathsByNode = new Map<string, string[]>();
  const relatedKeysByNode = new Map<string, string[]>();
  const relatedPathsByNode = new Map<string, string[]>();
  for (const node of nodes) {
    const ownsPaths = [...node.ownsPaths];
    const ownsKeys =
      node.ownsCollisionKeys !== undefined
        ? [...node.ownsCollisionKeys]
        : ownsPaths.map(path => path.toLowerCase());
    const relatedPaths = node.relatedPaths !== undefined ? [...node.relatedPaths] : [];
    const relatedKeys =
      node.relatedCollisionKeys !== undefined
        ? [...node.relatedCollisionKeys]
        : relatedPaths.map(path => path.toLowerCase());
    ownsKeysByNode.set(node.nodeId, ownsKeys);
    ownsPathsByNode.set(node.nodeId, ownsPaths);
    relatedKeysByNode.set(node.nodeId, relatedKeys);
    relatedPathsByNode.set(node.nodeId, relatedPaths);
  }

  const waveGroups = new Map<number, WaveNodeDraft[]>();
  for (const node of nodes) {
    const wave = resolvedWaves.get(node.nodeId) as number;
    const group = waveGroups.get(wave) ?? [];
    group.push(node);
    waveGroups.set(wave, group);
  }

  const bothExempt = (pathA: string, pathB: string): boolean => {
    const a = classifyMechanicalPath(pathA);
    const b = classifyMechanicalPath(pathB);
    return a.exempt && b.exempt;
  };

  for (const [waveIndex, group] of waveGroups) {
    const ordered = [...group].sort((x, y) => (x.nodeId < y.nodeId ? -1 : x.nodeId > y.nodeId ? 1 : 0));
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const nodeA = ordered[i] as WaveNodeDraft;
        const nodeB = ordered[j] as WaveNodeDraft;
        const ownsA = ownsKeysByNode.get(nodeA.nodeId) ?? [];
        const ownsPathsA = ownsPathsByNode.get(nodeA.nodeId) ?? [];
        const ownsB = ownsKeysByNode.get(nodeB.nodeId) ?? [];
        const ownsPathsB = ownsPathsByNode.get(nodeB.nodeId) ?? [];
        for (let a = 0; a < ownsA.length; a++) {
          for (let b = 0; b < ownsB.length; b++) {
            const keyA = ownsA[a] as string;
            const keyB = ownsB[b] as string;
            if (!pathsCollideOnSegments(keyA, keyB)) {
              continue;
            }
            const pathA = ownsPathsA[a] as string;
            const pathB = ownsPathsB[b] as string;
            if (bothExempt(pathA, pathB)) {
              const left = classifyMechanicalPath(pathA);
              const right = classifyMechanicalPath(pathB);
              exemptedOverlaps.push({
                waveIndex,
                nodeIdA: nodeA.nodeId,
                nodeIdB: nodeB.nodeId,
                pathA,
                pathB,
                strategyA: left.exempt ? left.strategy : "union",
                strategyB: right.exempt ? right.strategy : "union",
              });
              continue;
            }
            issues.push({
              code: "intra_wave_path_overlap",
              message:
                "Nodes " + nodeA.nodeId + " and " + nodeB.nodeId + " collide in wave " +
                String(waveIndex) + " on paths " + pathA + " and " + pathB + ".",
              nodeIds: [nodeA.nodeId, nodeB.nodeId],
              paths: [pathA, pathB],
            });
          }
        }
        const relatedA = relatedKeysByNode.get(nodeA.nodeId) ?? [];
        const relatedPathsA = relatedPathsByNode.get(nodeA.nodeId) ?? [];
        const relatedB = relatedKeysByNode.get(nodeB.nodeId) ?? [];
        const relatedPathsB = relatedPathsByNode.get(nodeB.nodeId) ?? [];
        const checkRelated = (
          ownerId: string, ownerKeys: string[], ownerPaths: string[],
          readerId: string, readerKeys: string[], readerPaths: string[]
        ): void => {
          for (let o = 0; o < ownerKeys.length; o++) {
            for (let r = 0; r < readerKeys.length; r++) {
              const ownerKey = ownerKeys[o] as string;
              const readerKey = readerKeys[r] as string;
              if (!pathsCollideOnSegments(ownerKey, readerKey)) {
                continue;
              }
              const ownerPath = ownerPaths[o] as string;
              const readerPath = readerPaths[r] as string;
              if (bothExempt(ownerPath, readerPath)) {
                const left = classifyMechanicalPath(ownerPath);
                const right = classifyMechanicalPath(readerPath);
                exemptedOverlaps.push({
                  waveIndex,
                  nodeIdA: ownerId,
                  nodeIdB: readerId,
                  pathA: ownerPath,
                  pathB: readerPath,
                  strategyA: left.exempt ? left.strategy : "union",
                  strategyB: right.exempt ? right.strategy : "union",
                });
                continue;
              }
              issues.push({
                code: "intra_wave_related_conflict",
                message:
                  "Node " + ownerId + " owns a path read by " + readerId + " in wave " +
                  String(waveIndex) + " (" + ownerPath + " vs " + readerPath + ").",
                nodeIds: [ownerId, readerId],
                paths: [ownerPath, readerPath],
              });
            }
          }
        };
        checkRelated(nodeA.nodeId, ownsA, ownsPathsA, nodeB.nodeId, relatedB, relatedPathsB);
        checkRelated(nodeB.nodeId, ownsB, ownsPathsB, nodeA.nodeId, relatedA, relatedPathsA);
      }
    }
  }

  const specPromises = draft.specPromises !== undefined ? [...draft.specPromises] : [];
  if (specPromises.length > 0) {
    const covered = new Set<string>();
    for (const node of nodes) {
      for (const promiseId of node.specPromiseIds ?? []) {
        covered.add(promiseId);
      }
    }
    const uncovered = specPromises.filter(promiseId => !covered.has(promiseId)).sort();
    if (uncovered.length > 0) {
      issues.push({
        code: "uncovered_spec_promise",
        message: "Spec promises without an owning node: " + uncovered.join(", "),
        promiseIds: uncovered,
      });
    }
  }

  if (issues.length > 0) {
    return fail();
  }

  const sortedWaves = [...waveGroups.keys()].sort((x, y) => x - y);
  const waves: CompiledWave[] = [];
  const compiledNodes: CompiledWaveNode[] = [];
  for (const waveIndex of sortedWaves) {
    const group = (waveGroups.get(waveIndex) ?? []).slice();
    group.sort((x, y) => {
      const tx = x.tracer === true ? 0 : 1;
      const ty = y.tracer === true ? 0 : 1;
      if (tx !== ty) {
        return tx - ty;
      }
      return x.nodeId < y.nodeId ? -1 : x.nodeId > y.nodeId ? 1 : 0;
    });
    const nodeIds = group.map(node => node.nodeId);
    const pilot = group.find(node => node.tracer === true) ?? group[0];
    const pilotNode = pilot as WaveNodeDraft;
    waves.push({ waveIndex, nodeIds, pilotNodeId: pilotNode.nodeId, fanoutHeld: true });
    for (const node of group) {
      compiledNodes.push({
        nodeId: node.nodeId,
        title: node.title,
        waveIndex,
        tracer: node.tracer === true,
        dependsOn: [...node.dependsOn].sort(),
        ownsPaths: [...node.ownsPaths],
        relatedPaths: node.relatedPaths !== undefined ? [...node.relatedPaths] : [],
        specPromiseIds: node.specPromiseIds !== undefined ? [...node.specPromiseIds].sort() : [],
      });
    }
  }
  compiledNodes.sort((x, y) => (x.nodeId < y.nodeId ? -1 : x.nodeId > y.nodeId ? 1 : 0));

  const canonicalPayload = {
    contractVersion,
    projectMode: draft.projectMode,
    routeKind: draft.routeKind,
    specPromises: [...specPromises].sort(),
    nodes: compiledNodes.map(node => ({
      dependsOn: node.dependsOn,
      nodeId: node.nodeId,
      ownsPaths: node.ownsPaths,
      relatedPaths: node.relatedPaths,
      specPromiseIds: node.specPromiseIds,
      title: node.title,
      tracer: node.tracer,
      waveIndex: node.waveIndex,
    })),
    waves: waves.map(wave => ({
      fanoutHeld: wave.fanoutHeld,
      nodeIds: wave.nodeIds,
      pilotNodeId: wave.pilotNodeId,
      waveIndex: wave.waveIndex,
    })),
  };
  const sha = computeContractSha(canonicalPayload);
  const contractRef: ContractRef = { version: contractVersion, sha };
  const pilotNodeIds = waves.map(wave => wave.pilotNodeId);
  const telemetry: WaveDagTelemetry = {
    waveCount: waves.length,
    nodeCount: nodes.length,
    pilotNodeIds,
    exemptedOverlaps,
    contractSha: sha,
    rejectionCodes: [],
  };
  return { ok: true, issues: [], contractRef, waves, nodes: compiledNodes, telemetry };
}
