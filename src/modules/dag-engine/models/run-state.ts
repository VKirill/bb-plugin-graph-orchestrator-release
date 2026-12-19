export type DagNodeStatus =
  | "prepared"
  | "authorized"
  | "landed"
  | "file_closed"
  | "rework_required"
  | "blocked";

export type DagWaveStatus = "pending" | "active" | "completed" | "blocked";

export type DagRunStatus = "active" | "completed" | "failed" | "cancelled";

export interface DagNodeStateSnapshot {
  nodeId: string;
  waveIndex: number;
  status: DagNodeStatus;
  dependsOn: readonly string[];
  attemptCount: number;
  closedContractSha: string | null;
}

export interface DagWaveStateSnapshot {
  waveIndex: number;
  status: DagWaveStatus;
  pilotNodeId: string;
  fanoutHeld: boolean;
  nodeIds: string[];
}

export interface DagRunStateSnapshot {
  runStatus: DagRunStatus;
  contractRef: { version: number; sha: string };
  waves: DagWaveStateSnapshot[];
  nodes: DagNodeStateSnapshot[];
}

export type AuthorizeReasonCode =
  | "allowed"
  | "run_not_active"
  | "node_not_found"
  | "contract_sha_mismatch"
  | "invalid_node_status"
  | "prior_wave_incomplete"
  | "upstream_dependency_incomplete"
  | "pilot_fanout_held";

export interface AuthorizeDecision {
  allowed: boolean;
  reasonCode: AuthorizeReasonCode;
  blockingNodeIds: string[];
  fanoutHeld: boolean;
}

function findNode(runState: DagRunStateSnapshot, nodeId: string): DagNodeStateSnapshot | null {
  for (const node of runState.nodes) {
    if (node.nodeId === nodeId) {
      return node;
    }
  }
  return null;
}

function findWave(runState: DagRunStateSnapshot, waveIndex: number): DagWaveStateSnapshot | null {
  for (const wave of runState.waves) {
    if (wave.waveIndex === waveIndex) {
      return wave;
    }
  }
  return null;
}

function nodeByIdMap(runState: DagRunStateSnapshot): Map<string, DagNodeStateSnapshot> {
  const map = new Map<string, DagNodeStateSnapshot>();
  for (const node of runState.nodes) {
    map.set(node.nodeId, node);
  }
  return map;
}

export function canAuthorizeNode(
  runState: DagRunStateSnapshot,
  nodeId: string,
  activeContractSha: string
): AuthorizeDecision {
  const node = findNode(runState, nodeId);
  const waveForFanout = node ? findWave(runState, node.waveIndex) : null;
  const fanoutHeld = waveForFanout ? waveForFanout.fanoutHeld : false;
  if (runState.runStatus !== "active") {
    return { allowed: false, reasonCode: "run_not_active", blockingNodeIds: [], fanoutHeld };
  }
  if (node === null) {
    return { allowed: false, reasonCode: "node_not_found", blockingNodeIds: [], fanoutHeld };
  }
  if (runState.contractRef.sha !== activeContractSha) {
    return { allowed: false, reasonCode: "contract_sha_mismatch", blockingNodeIds: [], fanoutHeld };
  }
  if (node.status !== "prepared" && node.status !== "rework_required") {
    const wave = findWave(runState, node.waveIndex);
    return {
      allowed: false,
      reasonCode: "invalid_node_status",
      blockingNodeIds: [],
      fanoutHeld: wave ? wave.fanoutHeld : false,
    };
  }
  const wave = findWave(runState, node.waveIndex);
  if (wave === null) {
    return {
      allowed: false,
      reasonCode: "node_not_found",
      blockingNodeIds: [],
      fanoutHeld: false,
    };
  }
  const lookup = nodeByIdMap(runState);
  const priorBlocking: string[] = [];
  for (const other of runState.nodes) {
    if (other.waveIndex < node.waveIndex) {
      if (other.status !== "file_closed" || other.closedContractSha !== activeContractSha) {
        priorBlocking.push(other.nodeId);
      }
    }
  }
  priorBlocking.sort();
  if (priorBlocking.length > 0) {
    return {
      allowed: false,
      reasonCode: "prior_wave_incomplete",
      blockingNodeIds: priorBlocking,
      fanoutHeld: wave.fanoutHeld,
    };
  }
  const upstreamBlocking: string[] = [];
  for (const depId of node.dependsOn) {
    const dep = lookup.get(depId);
    if (!dep || dep.status !== "file_closed" || dep.closedContractSha !== activeContractSha) {
      upstreamBlocking.push(depId);
    }
  }
  upstreamBlocking.sort();
  if (upstreamBlocking.length > 0) {
    return {
      allowed: false,
      reasonCode: "upstream_dependency_incomplete",
      blockingNodeIds: upstreamBlocking,
      fanoutHeld: wave.fanoutHeld,
    };
  }
  if (wave.fanoutHeld === true && nodeId !== wave.pilotNodeId) {
    return {
      allowed: false,
      reasonCode: "pilot_fanout_held",
      blockingNodeIds: [wave.pilotNodeId],
      fanoutHeld: wave.fanoutHeld,
    };
  }
  return { allowed: true, reasonCode: "allowed", blockingNodeIds: [], fanoutHeld: wave.fanoutHeld };
}

export type DagTransitionTarget =
  | "authorized"
  | "landed"
  | "file_closed"
  | "rework_required"
  | "blocked";

export interface DagTransitionInput {
  nodeId: string;
  nextStatus: DagTransitionTarget;
  contractSha: string;
}

export interface DagTransitionTelemetry {
  previousState: DagNodeStatus;
  nextState: DagTransitionTarget;
  waveIndex: number;
  attemptCount: number;
  fanoutHeld: boolean;
  waveStatus: DagWaveStatus;
  runStatus: DagRunStatus;
  eligibleNodeIds: string[];
}

export type DagTransitionReasonCode =
  | "node_not_found"
  | "run_not_active"
  | "illegal_transition";

export type DagTransitionResult =
  | { ok: true; runState: DagRunStateSnapshot; telemetry: DagTransitionTelemetry }
  | { ok: false; reasonCode: DagTransitionReasonCode; message: string; blockingNodeIds: string[] };

const LEGAL_TRANSITIONS: Record<DagNodeStatus, readonly DagTransitionTarget[]> = {
  prepared: ["authorized"],
  rework_required: ["authorized"],
  authorized: ["landed", "file_closed", "rework_required", "blocked"],
  landed: ["file_closed", "rework_required", "blocked"],
  blocked: ["rework_required"],
  file_closed: [],
};

function cloneRunState(runState: DagRunStateSnapshot): DagRunStateSnapshot {
  return {
    runStatus: runState.runStatus,
    contractRef: { version: runState.contractRef.version, sha: runState.contractRef.sha },
    waves: runState.waves.map(wave => ({
      waveIndex: wave.waveIndex,
      status: wave.status,
      pilotNodeId: wave.pilotNodeId,
      fanoutHeld: wave.fanoutHeld,
      nodeIds: [...wave.nodeIds],
    })),
    nodes: runState.nodes.map(node => ({
      nodeId: node.nodeId,
      waveIndex: node.waveIndex,
      status: node.status,
      dependsOn: [...node.dependsOn],
      attemptCount: node.attemptCount,
      closedContractSha: node.closedContractSha,
    })),
  };
}

function deriveWaveStatus(
  wave: DagWaveStateSnapshot,
  nodesInWave: DagNodeStateSnapshot[],
  activeSha: string
): DagWaveStatus {
  const allClosed =
    nodesInWave.length > 0 &&
    nodesInWave.every(node => node.status === "file_closed" && node.closedContractSha === activeSha);
  if (allClosed) {
    return "completed";
  }
  if (nodesInWave.some(node => node.status === "blocked")) {
    return "blocked";
  }
  if (nodesInWave.some(node => node.status !== "prepared")) {
    return "active";
  }
  return "pending";
}

export function computeNodeAndWaveTransition(
  runState: DagRunStateSnapshot,
  input: DagTransitionInput
): DagTransitionResult {
  const node = findNode(runState, input.nodeId);
  if (node === null) {
    return {
      ok: false,
      reasonCode: "node_not_found",
      message: "Unknown node: " + input.nodeId,
      blockingNodeIds: [],
    };
  }
  if (runState.runStatus !== "active") {
    return {
      ok: false,
      reasonCode: "run_not_active",
      message: "Run is not active; transitions are closed.",
      blockingNodeIds: [],
    };
  }
  const allowedTargets = LEGAL_TRANSITIONS[node.status];
  if (!allowedTargets.includes(input.nextStatus)) {
    return {
      ok: false,
      reasonCode: "illegal_transition",
      message: "Illegal transition from " + node.status + " to " + input.nextStatus + ".",
      blockingNodeIds: [],
    };
  }
  const next = cloneRunState(runState);
  const target = next.nodes.find(entry => entry.nodeId === input.nodeId) as DagNodeStateSnapshot;
  const previousState = target.status;
  const originalWaveIndex = target.waveIndex;
  target.status = input.nextStatus;
  if (input.nextStatus === "rework_required") {
    target.attemptCount += 1;
    target.waveIndex = originalWaveIndex;
  }
  if (input.nextStatus === "file_closed") {
    target.closedContractSha = input.contractSha;
  }
  const wave = next.waves.find(entry => entry.waveIndex === originalWaveIndex);
  if (wave) {
    if (input.nodeId === wave.pilotNodeId && input.nextStatus === "file_closed") {
      wave.fanoutHeld = false;
    }
    const nodesInWave = next.nodes.filter(entry => entry.waveIndex === originalWaveIndex);
    wave.status = deriveWaveStatus(wave, nodesInWave, input.contractSha);
  }
  const allWavesCompleted =
    next.waves.length > 0 && next.waves.every(entry => entry.status === "completed");
  if (allWavesCompleted) {
    next.runStatus = "completed";
  }
  const eligibleNodeIds: string[] = [];
  for (const candidate of next.nodes) {
    const decision = canAuthorizeNode(next, candidate.nodeId, input.contractSha);
    if (decision.allowed) {
      eligibleNodeIds.push(candidate.nodeId);
    }
  }
  eligibleNodeIds.sort();
  const finalWave = next.waves.find(entry => entry.waveIndex === originalWaveIndex);
  const telemetry: DagTransitionTelemetry = {
    previousState,
    nextState: input.nextStatus,
    waveIndex: originalWaveIndex,
    attemptCount: target.attemptCount,
    fanoutHeld: finalWave ? finalWave.fanoutHeld : false,
    waveStatus: finalWave ? finalWave.status : "pending",
    runStatus: next.runStatus,
    eligibleNodeIds,
  };
  return { ok: true, runState: next, telemetry };
}
