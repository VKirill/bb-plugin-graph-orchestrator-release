import type {
  AuthorizeDagNodeInput,
  AuthorizeDagNodeOutput,
  CompileWaveDagInput,
  CompiledWaveDagOutput,
  CreateDagRunInput,
  DagRunDetail,
  DagRunSummary,
  RerouteDagRunInput,
  SubmitArtifactReceiptInput,
  SubmitArtifactReceiptOutput,
} from "@/src/contracts/dag-schemas";
import { createDagRunInputSchema } from "@/src/contracts/dag-schemas";
import type { RerouteRunOutput } from "@/src/contracts/rpc";
import {
  canAuthorizeNode,
  compileStaticWaveDag,
  computeNodeAndWaveTransition,
  evaluateArtifactReceipt,
  evaluateClaimLedger,
  evaluateReroute,
  stripReceiptAuthorityFields,
  type DagNodeStatus,
  type DagRunStateSnapshot,
  type DagWaveStatus,
  type WaveNodeDraft,
} from "@/src/modules/dag-engine/index";
import type { DagSqliteRepo } from "../repositories/dag-sqlite-repo";
import type { HostClientRepo } from "../repositories/host-client-repo";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export interface FeatureExecutionGateDecision {
  allowed: boolean;
  reasonCode: string;
  blockingReasons?: readonly string[];
}

export interface DagRunServiceOptions {
  sqliteRepo: DagSqliteRepo;
  hostClientRepo: HostClientRepo;
  featureExecutionGate?: (runId: string) => FeatureExecutionGateDecision;
  logger?: StructuredLogger;
}

export type DagRunServiceDeps = DagRunServiceOptions;

export interface DagRunServiceCallOptions {
  signal?: AbortSignal;
}

export interface DagRunService {
  createRun(input: CreateDagRunInput): DagRunSummary;
  listRuns(filter?: { projectId?: string; status?: DagRunSummary["status"] }): DagRunSummary[];
  getRun(runId: string): DagRunDetail | null;
  countActiveRuns(projectId?: string): number;
  rerouteRun(input: RerouteDagRunInput): RerouteRunOutput;
  compileWaveDag(input: CompileWaveDagInput, opts?: DagRunServiceCallOptions): Promise<CompiledWaveDagOutput>;
  rememberHostWorkspaceCanonicalization(hostId: string, workspaceRoot: string, canonicalWorkspaceRoot: string): void;
  hostObservedWorkspaceRootsEquivalent(hostId: string, canonicalWorkspaceRoot: string, candidateWorkspaceRoot: string): boolean;
  authorizeNode(input: AuthorizeDagNodeInput): AuthorizeDagNodeOutput;
  submitArtifactReceipt(
    rawInput: SubmitArtifactReceiptInput,
    opts?: DagRunServiceCallOptions,
  ): Promise<SubmitArtifactReceiptOutput>;
}

function toRunStateSnapshot(detail: DagRunDetail): DagRunStateSnapshot {
  return {
    runStatus: detail.summary.status,
    contractRef: {
      version: detail.summary.contractVersion,
      sha: detail.summary.contractSha ?? "",
    },
    waves: detail.waves.map((wave) => ({
      waveIndex: wave.waveIndex,
      status: wave.status,
      pilotNodeId: wave.pilotNodeId,
      fanoutHeld: wave.fanoutHeld,
      nodeIds: [...wave.nodeIds],
    })),
    nodes: detail.nodes.map((node) => ({
      nodeId: node.nodeId,
      waveIndex: node.waveIndex,
      status: node.status,
      dependsOn: [...node.dependsOn],
      attemptCount: node.attemptCount,
      closedContractSha: node.closedContractSha,
    })),
  };
}

function normalizeWorkspacePathLexically(value: string): string {
  const slashNormalized = value.trim().replace(/\\/g, "/");
  if (slashNormalized === "") {
    return slashNormalized;
  }
  const drivePrefix = /^[A-Za-z]:\//.test(slashNormalized + "/") && /^[A-Za-z]:/.test(slashNormalized)
    ? (slashNormalized[0] as string).toLowerCase() + ":/"
    : "";
  const uncPrefix = drivePrefix === "" && slashNormalized.startsWith("//") ? "//" : "";
  const posixPrefix = drivePrefix === "" && uncPrefix === "" && slashNormalized.startsWith("/") ? "/" : "";
  const prefix = drivePrefix || uncPrefix || posixPrefix;
  const absolute = prefix !== "";
  const segments: string[] = [];
  for (const segment of slashNormalized.slice(prefix.length).split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  let normalized;
  if (absolute) {
    normalized = joined === "" ? prefix : prefix + joined;
  } else {
    normalized = joined === "" ? slashNormalized : joined;
  }
  while (
    normalized.endsWith("/") &&
    normalized !== "/" &&
    !/^[a-z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function workspaceAliasKey(hostId: string, workspaceRoot: string): string {
  return hostId + "\0" + normalizeWorkspacePathLexically(workspaceRoot);
}

export function createDagRunService(deps: DagRunServiceOptions): DagRunService {
  const logger = deps.logger ?? createLogger("DagRunService");
  const sqliteRepo = deps.sqliteRepo;
  const hostClientRepo = deps.hostClientRepo;
  const hostWorkspaceCanonicalizations = new Map<string, string>();

  function createRun(input: CreateDagRunInput): DagRunSummary {
    const parsed = createDagRunInputSchema.parse(input);
    const summary = sqliteRepo.createRun({
      runId: parsed.runId,
      projectId: parsed.projectId,
      title: parsed.title,
      routeKind: parsed.routeKind,
      projectMode: parsed.projectMode,
    });
    logger.info("createRun", "DAG run created", {
      runId: summary.runId,
      projectId: summary.projectId,
      routeKind: summary.routeKind,
      projectMode: summary.projectMode,
    });
    return summary;
  }

  function listRuns(filter?: { projectId?: string; status?: DagRunSummary["status"] }): DagRunSummary[] {
    return sqliteRepo.listRunSummaries(filter);
  }

  function getRun(runId: string): DagRunDetail | null {
    return sqliteRepo.getRunDetail(runId);
  }

  function countActiveRuns(projectId?: string): number {
    return sqliteRepo.countActiveRuns(projectId);
  }

  function rememberHostWorkspaceCanonicalization(
    hostId: string,
    workspaceRoot: string,
    canonicalWorkspaceRoot: string,
  ): void {
    const normalizedCanonicalRoot = normalizeWorkspacePathLexically(canonicalWorkspaceRoot);
    if (normalizedCanonicalRoot === "") {
      return;
    }
    hostWorkspaceCanonicalizations.set(
      workspaceAliasKey(hostId, workspaceRoot),
      normalizedCanonicalRoot,
    );
  }

  function hostObservedWorkspaceRootsEquivalent(
    hostId: string,
    canonicalWorkspaceRoot: string,
    candidateWorkspaceRoot: string,
  ): boolean {
    const normalizedCanonicalRoot = normalizeWorkspacePathLexically(canonicalWorkspaceRoot);
    const normalizedCandidateRoot = normalizeWorkspacePathLexically(candidateWorkspaceRoot);
    if (normalizedCanonicalRoot === normalizedCandidateRoot) {
      return true;
    }
    return hostWorkspaceCanonicalizations.get(workspaceAliasKey(hostId, candidateWorkspaceRoot)) === normalizedCanonicalRoot;
  }

  function rerouteRun(input: RerouteDagRunInput): RerouteRunOutput {
    const run = sqliteRepo.getRunDetail(input.runId);
    if (run === null) {
      return { ok: false, reasonCode: "run_not_found", event: null, summary: null };
    }
    const evalResult = evaluateReroute({
      from: run.summary.routeKind,
      to: input.toRoute,
      reason: input.reason,
      currentStatus: run.summary.status,
    });
    if (!evalResult.ok) {
      logger.warn("rerouteRun", "DAG reroute rejected", {
        runId: input.runId,
        from: evalResult.from,
        to: evalResult.to,
        reasonCode: evalResult.reasonCode,
      });
      return { ok: false, reasonCode: evalResult.reasonCode, event: null, summary: run.summary };
    }
    const recorded = sqliteRepo.recordReroute({
      runId: input.runId,
      fromRoute: evalResult.from,
      toRoute: evalResult.to,
      reason: evalResult.trimmedReason,
    });
    logger.info("rerouteRun", "DAG run rerouted", {
      runId: input.runId,
      fromRoute: recorded.event.fromRoute,
      toRoute: recorded.event.toRoute,
      eventId: recorded.event.eventId,
    });
    return { ok: true, reasonCode: "reroute_allowed", event: recorded.event, summary: recorded.summary };
  }

  async function compileWaveDag(
    input: CompileWaveDagInput,
    opts?: DagRunServiceCallOptions,
  ): Promise<CompiledWaveDagOutput> {
    const run = sqliteRepo.getRunDetail(input.runId);
    if (run === null) {
      throw new Error("Unknown DAG run: " + input.runId);
    }
    const existingBinding = sqliteRepo.getRunWorkspaceBinding(input.runId);
    const hostId = input.hostId ?? existingBinding?.hostId ?? "local";
    if (
      existingBinding !== null &&
      existingBinding.hostId !== null &&
      existingBinding.hostId !== hostId
    ) {
      logger.warn("compileWaveDag", "Wave DAG compilation rejected by host binding", {
        runId: input.runId,
        boundHostId: existingBinding.hostId,
        hostId,
      });
      return {
        ok: false,
        runId: input.runId,
        contractRef: null,
        waves: [],
        nodes: [],
        issues: [{
          code: "host_binding_mismatch",
          message: "The run is already bound to a different host.",
        }],
        exemptedOverlapsCount: 0,
        supersededReceipts: 0,
      };
    }
    const paths: string[] = [];
    for (const node of input.nodes) {
      for (const p of node.ownsPaths) {
        if (!paths.includes(p)) {
          paths.push(p);
        }
      }
      for (const p of node.relatedPaths ?? []) {
        if (!paths.includes(p)) {
          paths.push(p);
        }
      }
    }
    const canonical = await hostClientRepo.canonicalizePaths(
      hostId,
      { workspaceRoot: input.workspaceRoot, paths },
      { signal: opts?.signal },
    );
    const byRaw = new Map(canonical.entries.map((entry) => [entry.rawPath, entry] as const));
    const rejected = canonical.entries.filter((entry) => !entry.ok);
    if (rejected.length > 0) {
      logger.warn("compileWaveDag", "Path canonicalization failed", {
        runId: input.runId,
        rejectedCount: rejected.length,
      });
      return {
        ok: false,
        runId: input.runId,
        contractRef: null,
        waves: [],
        nodes: [],
        issues: rejected.map((entry) => ({
          code: entry.errorCode ?? "invalid_path",
          message: entry.message ?? "Path canonicalization failed",
          paths: [entry.rawPath],
        })),
        exemptedOverlapsCount: 0,
        supersededReceipts: 0,
      };
    }
    rememberHostWorkspaceCanonicalization(hostId, input.workspaceRoot, canonical.canonicalWorkspaceRoot);
    const canonicalNodes: WaveNodeDraft[] = input.nodes.map((node) => {
      const ownsPaths = node.ownsPaths.map((raw) => {
        const entry = byRaw.get(raw);
        return entry?.repoRelPosixPath ?? raw;
      });
      const ownsCollisionKeys = node.ownsPaths.map((raw) => {
        const entry = byRaw.get(raw);
        return entry?.collisionKey ?? raw.toLowerCase();
      });
      const relatedPaths = (node.relatedPaths ?? []).map((raw) => {
        const entry = byRaw.get(raw);
        return entry?.repoRelPosixPath ?? raw;
      });
      const relatedCollisionKeys = (node.relatedPaths ?? []).map((raw) => {
        const entry = byRaw.get(raw);
        return entry?.collisionKey ?? raw.toLowerCase();
      });
      return {
        nodeId: node.nodeId,
        title: node.title,
        dependsOn: [...node.dependsOn],
        ownsPaths,
        ownsCollisionKeys,
        relatedPaths,
        relatedCollisionKeys,
        waveIndex: node.waveIndex,
        tracer: node.tracer,
        specPromiseIds: node.specPromiseIds !== undefined ? [...node.specPromiseIds] : undefined,
      };
    });
    const compiled = compileStaticWaveDag({
      routeKind: run.summary.routeKind,
      projectMode: input.projectMode ?? run.summary.projectMode,
      contractVersion: run.summary.contractVersion + 1,
      specPromises: input.specPromises !== undefined ? [...input.specPromises] : undefined,
      nodes: canonicalNodes,
    });
    if (!compiled.ok) {
      logger.warn("compileWaveDag", "Wave DAG compilation failed", {
        runId: input.runId,
        rejectionCodes: compiled.telemetry.rejectionCodes,
      });
      return {
        ok: false,
        runId: input.runId,
        contractRef: null,
        waves: [],
        nodes: [],
        issues: compiled.issues,
        exemptedOverlapsCount: compiled.telemetry.exemptedOverlaps.length,
        supersededReceipts: 0,
      };
    }
    const normalizedCanonicalWorkspaceRoot = normalizeWorkspacePathLexically(canonical.canonicalWorkspaceRoot);
    const existingWorkspaceRoot = existingBinding?.workspaceRoot ?? null;
    const normalizedExistingWorkspaceRoot = existingWorkspaceRoot === null
      ? null
      : normalizeWorkspacePathLexically(existingWorkspaceRoot);
    const workspaceBindingDiffers = existingWorkspaceRoot !== null &&
      normalizedExistingWorkspaceRoot !== normalizedCanonicalWorkspaceRoot;
    const rawWorkspaceBindingDiffers = existingWorkspaceRoot !== null &&
      existingWorkspaceRoot !== normalizedCanonicalWorkspaceRoot;
    const upgradeWorkspaceBindingToCanonical = rawWorkspaceBindingDiffers &&
      existingWorkspaceRoot !== null &&
      hostObservedWorkspaceRootsEquivalent(
        hostId,
        canonical.canonicalWorkspaceRoot,
        existingWorkspaceRoot,
      );
    if (workspaceBindingDiffers && !upgradeWorkspaceBindingToCanonical) {
      logger.warn("compileWaveDag", "Wave DAG compilation rejected by workspace binding", {
        runId: input.runId,
        boundWorkspaceRoot: existingWorkspaceRoot,
        canonicalWorkspaceRoot: canonical.canonicalWorkspaceRoot,
      });
      return {
        ok: false,
        runId: input.runId,
        contractRef: null,
        waves: [],
        nodes: [],
        issues: [{
          code: "workspace_binding_mismatch",
          message: "The run is already bound to a different canonical workspace root.",
          paths: [input.workspaceRoot],
        }],
        exemptedOverlapsCount: compiled.telemetry.exemptedOverlaps.length,
        supersededReceipts: 0,
      };
    }
    const saved = sqliteRepo.saveCompiledWaveDag({
      runId: input.runId,
      contractSha: compiled.contractRef.sha,
      canonicalWorkspaceRoot: normalizedCanonicalWorkspaceRoot,
      hostId,
      upgradeWorkspaceBindingToCanonical,
      waves: compiled.waves,
      nodes: compiled.nodes,
    });
    logger.info("compileWaveDag", "Wave DAG compiled and bound to canonical workspace", {
      runId: input.runId,
      hostId,
      canonicalWorkspaceRoot: canonical.canonicalWorkspaceRoot,
      contractVersion: saved.contractRef.version,
      contractSha: saved.contractRef.sha,
      waveCount: saved.detail.waves.length,
      nodeCount: saved.detail.nodes.length,
      supersededReceipts: saved.supersededReceipts,
    });
    return {
      ok: true,
      runId: input.runId,
      contractRef: saved.contractRef,
      waves: saved.detail.waves,
      nodes: saved.detail.nodes,
      issues: [],
      exemptedOverlapsCount: compiled.telemetry.exemptedOverlaps.length,
      supersededReceipts: saved.supersededReceipts,
    };
  }

  function authorizeNode(input: AuthorizeDagNodeInput): AuthorizeDagNodeOutput {
    const detail = sqliteRepo.getRunDetail(input.runId);
    if (detail === null) {
      return {
        allowed: false,
        reasonCode: "run_not_found",
        blockingNodeIds: [],
        fanoutHeld: false,
        nodeStatus: null,
      };
    }
    if (detail.summary.contractSha === null || detail.summary.contractSha === undefined) {
      return {
        allowed: false,
        reasonCode: "contract_not_compiled",
        blockingNodeIds: [],
        fanoutHeld: false,
        nodeStatus: null,
      };
    }
    const snapshot = toRunStateSnapshot(detail);
    const decision = canAuthorizeNode(snapshot, input.nodeId, detail.summary.contractSha);
    const existingNode = detail.nodes.find((node) => node.nodeId === input.nodeId) ?? null;
    if (!decision.allowed) {
      logger.warn("authorizeNode", "Node authorization rejected", {
        runId: input.runId,
        nodeId: input.nodeId,
        reasonCode: decision.reasonCode,
        blockingNodeIds: decision.blockingNodeIds,
        fanoutHeld: decision.fanoutHeld,
      });
      return {
        allowed: false,
        reasonCode: decision.reasonCode,
        blockingNodeIds: [...decision.blockingNodeIds],
        fanoutHeld: decision.fanoutHeld,
        nodeStatus: existingNode?.status ?? null,
      };
    }
    if (detail.summary.routeKind === "feature" && deps.featureExecutionGate !== undefined) {
      const gate = deps.featureExecutionGate(input.runId);
      if (!gate.allowed) {
        logger.warn("authorizeNode", "Feature execution gate rejected node authorization", {
          runId: input.runId,
          nodeId: input.nodeId,
          reasonCode: gate.reasonCode,
          blockingReasons: gate.blockingReasons ?? [],
        });
        return {
          allowed: false,
          reasonCode: gate.reasonCode,
          blockingNodeIds: [],
          fanoutHeld: decision.fanoutHeld,
          nodeStatus: existingNode?.status ?? null,
        };
      }
    }
    const updated = sqliteRepo.updateNodeAuthorization({ runId: input.runId, nodeId: input.nodeId });
    logger.info("authorizeNode", "Node authorized", {
      runId: input.runId,
      nodeId: input.nodeId,
      nodeStatus: "authorized",
      fanoutHeld: decision.fanoutHeld,
    });
    return {
      allowed: true,
      reasonCode: "allowed",
      blockingNodeIds: [],
      fanoutHeld: decision.fanoutHeld,
      nodeStatus: updated.nodeStatus ?? "authorized",
    };
  }

  async function submitArtifactReceipt(
    rawInput: SubmitArtifactReceiptInput,
    opts?: DagRunServiceCallOptions,
  ): Promise<SubmitArtifactReceiptOutput> {
    const stripped = stripReceiptAuthorityFields(rawInput as unknown as Record<string, unknown>);
    const input = stripped.sanitized as unknown as SubmitArtifactReceiptInput;
    const strippedAuthorityKeys = [...stripped.strippedAuthorityKeys];
    const detail = sqliteRepo.getRunDetail(input.runId);
    if (detail === null) {
      throw new Error("Unknown DAG run: " + String(input.runId));
    }
    if (detail.summary.contractSha === null || detail.summary.contractSha === undefined) {
      throw new Error("Contract is not compiled for run: " + String(input.runId));
    }
    const node = detail.nodes.find((entry) => entry.nodeId === input.nodeId) ?? null;
    if (node === null) {
      throw new Error("Unknown DAG node: " + String(input.runId) + "/" + String(input.nodeId));
    }
    let workingSnapshot = toRunStateSnapshot(detail);
    const activeSha = detail.summary.contractSha;
    if (detail.summary.routeKind === "feature" && deps.featureExecutionGate !== undefined) {
      const gate = deps.featureExecutionGate(input.runId);
      if (!gate.allowed) {
        logger.warn("submitArtifactReceipt", "Feature execution gate rejected artifact receipt", {
          runId: input.runId,
          nodeId: input.nodeId,
          reasonCode: gate.reasonCode,
          blockingReasons: gate.blockingReasons ?? [],
        });
        throw new Error("Node is not authorized (" + gate.reasonCode + ")");
      }
    }
    const requiresImplicitAuthorization = node.status === "prepared" || node.status === "rework_required";
    if (requiresImplicitAuthorization) {
      const authDecision = canAuthorizeNode(workingSnapshot, input.nodeId, activeSha);
      if (!authDecision.allowed) {
        throw new Error("Node is not authorized (" + authDecision.reasonCode + ")");
      }
      const authTransition = computeNodeAndWaveTransition(workingSnapshot, {
        nodeId: input.nodeId,
        nextStatus: "authorized",
        contractSha: activeSha,
      });
      if (!authTransition.ok) {
        throw new Error("Node is not authorized (" + authTransition.reasonCode + ")");
      }
      const persistedAuth = sqliteRepo.updateNodeAuthorization({ runId: input.runId, nodeId: input.nodeId });
      if (!persistedAuth.updated) {
        throw new Error("Node is not authorized (authorization_not_persisted)");
      }
      workingSnapshot = authTransition.runState;
    }
    const hostId = input.hostId ?? "local";
    const workspaceBinding = sqliteRepo.getRunWorkspaceBinding(input.runId);
    const hostMismatch =
      workspaceBinding !== null &&
      workspaceBinding.hostId !== null &&
      workspaceBinding.hostId !== hostId;
    const hostOutput = hostMismatch
      ? {
          canonicalWorkspaceRoot: "",
          observedDiskFiles: [],
          canonicalModifiedPaths: [],
          rejectedModifiedPaths: [],
        }
      : await hostClientRepo.verifyArtifactReceipt(
          hostId,
          {
            workspaceRoot: input.workspaceRoot,
            declaredFiles: [...input.declaredFiles],
            modifiedPaths: [...input.modifiedPaths],
          },
          { signal: opts?.signal },
        );
    if (!hostMismatch && hostOutput.canonicalWorkspaceRoot !== "") {
      rememberHostWorkspaceCanonicalization(hostId, input.workspaceRoot, hostOutput.canonicalWorkspaceRoot);
    }
    const boundWorkspaceRoot = workspaceBinding?.workspaceRoot ?? null;
    const workspaceRootsDifferLexically = boundWorkspaceRoot !== null &&
      normalizeWorkspacePathLexically(hostOutput.canonicalWorkspaceRoot) !==
        normalizeWorkspacePathLexically(boundWorkspaceRoot);
    const workspaceMismatch =
      !hostMismatch &&
      boundWorkspaceRoot !== null &&
      workspaceRootsDifferLexically &&
      !hostObservedWorkspaceRootsEquivalent(
        hostId,
        hostOutput.canonicalWorkspaceRoot,
        boundWorkspaceRoot,
      );
    const bindingMismatch = hostMismatch || workspaceMismatch;
    const observedDiskFiles = bindingMismatch
      ? []
      : hostOutput.observedDiskFiles.map((entry) => ({
          path: entry.path,
          exists: entry.exists,
          sha256: entry.sha256,
          outsideWorkspace: entry.outsideWorkspace,
        }));
    const effectiveModifiedPaths = bindingMismatch
      ? []
      : [
          ...hostOutput.canonicalModifiedPaths,
          ...hostOutput.rejectedModifiedPaths.map((entry) => entry.rawPath),
        ];
    let receiptEvaluation = evaluateArtifactReceipt({
      route: detail.summary.routeKind,
      nodeOwnsPaths: [...node.ownsPaths],
      declaredFiles: [...input.declaredFiles],
      observedDiskFiles,
      modifiedRepoPaths: effectiveModifiedPaths,
      checks: [...input.checks],
      activeContractRef: {
        version: detail.summary.contractVersion,
        sha: detail.summary.contractSha,
      },
      receiptContractRef: { ...input.contractRef },
      strippedAuthorityKeys,
    });
    if (bindingMismatch) {
      const bindingReason = hostMismatch ? "workspace_host_mismatch" : "workspace_root_mismatch";
      logger.warn("submitArtifactReceipt", "Refused receipt due to workspace/host binding mismatch", {
        runId: input.runId,
        nodeId: input.nodeId,
        expectedHostId: workspaceBinding?.hostId ?? null,
        receivedHostId: hostId,
        expectedWorkspaceRoot: workspaceBinding?.workspaceRoot ?? null,
        receivedWorkspaceRoot: hostOutput.canonicalWorkspaceRoot || input.workspaceRoot,
        reason: bindingReason,
      });
      receiptEvaluation = {
        ...receiptEvaluation,
        receiptStatus: "scope_violation",
        canCloseFile: false,
        missingPaths: [],
        mismatchedPaths: [],
        blockingReasons: [bindingReason],
        scopeViolatingPaths: [input.workspaceRoot],
      };
    }
    const claimEvaluation = evaluateClaimLedger(input.claims ?? [], receiptEvaluation);
    let target: DagNodeStatus;
    if (claimEvaluation.canCloseFile === true) {
      target = "file_closed";
    } else if (receiptEvaluation.receiptStatus === "scope_violation") {
      target = "blocked";
    } else {
      target = "rework_required";
    }
    const finalTransition = computeNodeAndWaveTransition(workingSnapshot, {
      nodeId: input.nodeId,
      nextStatus: target,
      contractSha: activeSha,
    });
    if (!finalTransition.ok) {
      throw new Error("Illegal receipt transition: " + finalTransition.reasonCode);
    }
    const telemetry = finalTransition.telemetry;
    const nextAttemptCount = telemetry.attemptCount;
    const nextWaveStatus = telemetry.waveStatus as DagWaveStatus;
    const nextRunStatus = telemetry.runStatus;
    const closedContractSha = target === "file_closed" ? activeSha : (node.closedContractSha ?? null);
    const recorded = sqliteRepo.recordReceiptAndTransition({
      validateBeforeCommit: (freshRun, freshNode) => {
        if (freshRun.routeKind !== "feature") {
          return { allowed: true, reasonCode: "allowed" };
        }
        const freshGate = deps.featureExecutionGate?.(input.runId);
        if (freshGate !== undefined && !freshGate.allowed) {
          return { allowed: false, reasonCode: "m4_gate_locked" };
        }
        if (freshNode.status !== "authorized") {
          return { allowed: false, reasonCode: "node_not_authorized" };
        }
        return { allowed: true, reasonCode: "allowed" };
      },
      receiptId: input.receiptId,
      runId: input.runId,
      nodeId: input.nodeId,
      contractVersion: detail.summary.contractVersion,
      contractSha: activeSha,
      evaluation: receiptEvaluation,
      claimEvaluation,
      declaredFiles: [...input.declaredFiles],
      checks: [...input.checks],
      nextNodeStatus: target,
      nextWaveStatus,
      nextFanoutHeld: telemetry.fanoutHeld,
      nextAttemptCount,
      closedContractSha,
      nextRunStatus,
    });
    const blockingReasons = [...recorded.receipt.blockingReasons];
    if (target === "file_closed") {
      logger.info("submitArtifactReceipt", "Artifact receipt verified", {
        runId: input.runId,
        routeKind: detail.summary.routeKind,
        nodeId: input.nodeId,
        receiptStatus: recorded.receipt.status,
        fanoutHeld: recorded.fanoutHeld,
        blockingReasons,
      });
    } else {
      logger.warn("submitArtifactReceipt", "Artifact receipt requires rework", {
        runId: input.runId,
        routeKind: detail.summary.routeKind,
        nodeId: input.nodeId,
        receiptStatus: recorded.receipt.status,
        fanoutHeld: recorded.fanoutHeld,
        blockingReasons,
      });
    }
    return {
      receipt: recorded.receipt,
      nodeStatus: recorded.nodeStatus,
      waveStatus: recorded.waveStatus,
      fanoutHeld: recorded.fanoutHeld,
      runStatus: recorded.runStatus,
      eligibleNodeIds: [...recorded.eligibleNodeIds],
    };
  }

  return {
    createRun,
    listRuns,
    getRun,
    countActiveRuns,
    rerouteRun,
    compileWaveDag,
    rememberHostWorkspaceCanonicalization,
    hostObservedWorkspaceRootsEquivalent,
    authorizeNode,
    submitArtifactReceipt,
  };
}

export type { DagSqliteRepo, HostClientRepo };
