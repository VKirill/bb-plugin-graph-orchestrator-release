import { createHash } from "node:crypto";
import {
  isValidGitCommitSha,
  specForkDagInputSchema,
  specGenerateDocInputSchema,
  specGetRunArtifactsInputSchema,
  specRunCouncilInputSchema,
  specSubmitCriticInputSchema,
  specVerifyTddLockInputSchema,
  type CouncilLayerComponent,
  type PlanCriticVerdict,
  type SmartDagNodeDraft,
  type SpecDocumentRecord,
  type SpecForkDagCallInput,
  type SpecForkDagInput,
  type SpecForkDagOutput,
  type SpecGenerateDocCallInput,
  type SpecGenerateDocInput,
  type SpecGetRunArtifactsOutput,
  type SpecRunCouncilCallInput,
  type SpecRunCouncilOutput,
  type SpecSubmitCriticCallInput,
  type SpecVerifyTddLockCallInput,
  type SpecVerifyTddLockOutput,
  type TddCommandSpec,
  type TddFailFirstHostOutput,
  type TddLockStatus,
} from "@/src/contracts/spec-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { DagRunService } from "@/src/modules/dag-engine/server";
import {
  aggregateBlindRankings,
  anonymizeCouncilProposals,
  applySmartDagMutation,
  assertValidationContractMatches,
  canUnlockFeatureExecution,
  computeCanonicalSpecSha256,
  computeForkDiff,
  computePromptHash,
  computeSmartDagContractSha,
  evaluatePlanCriticG4,
  renderAdrMarkdown,
  renderSpecMarkdown,
  selectWeaverTopK,
  synthesizeChairmanContract,
  validateApprovedTddCommand,
  validateCouncilParticipants,
  validatePromiseChecksAgainstContract,
  validateSpecGateG2,
  validateStratifiedCouncilConfig,
  verifyDagPolicyDfa,
} from "@/src/modules/spec-planner";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  findInlineSecretInUnknown,
  verifyTddReceiptEvidence,
} from "../../models/tdd-fail-first";
import type { SpecHostCaller } from "../repositories/spec-host-client-repo";
import {
  evaluateFeatureGateFromSqlite,
  normalizeWorkspacePathForBinding,
  type CouncilEntryInput,
  type DagRunMeta,
  type FeatureExecutionGateEvaluation,
  type PutPrefixCacheParams,
  type SpecPlannerSqliteRepo,
} from "../repositories/spec-planner-sqlite-repo";

export interface SpecPlannerServiceOptions {
  sqliteRepo: SpecPlannerSqliteRepo;
  hostCaller: SpecHostCaller;
  coreBridgeService: CoreBridgeService;
  dagRunService?: DagRunService;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface SpecPlannerServiceCallOptions {
  signal?: AbortSignal;
}

export interface SpecPlannerService {
  runProductCouncil(input: SpecRunCouncilCallInput): SpecRunCouncilOutput;
  generateSpecAndAdr(
    input: SpecGenerateDocCallInput,
    options?: SpecPlannerServiceCallOptions,
  ): Promise<SpecDocumentRecord>;
  forkDagWithSmartOp(
    input: SpecForkDagCallInput,
    options?: SpecPlannerServiceCallOptions,
  ): Promise<SpecForkDagOutput>;
  submitPlanCritic(input: SpecSubmitCriticCallInput): PlanCriticVerdict;
  verifyTddFailFirst(
    input: SpecVerifyTddLockCallInput,
    options?: SpecPlannerServiceCallOptions,
  ): Promise<SpecVerifyTddLockOutput>;
  getRunArtifacts(
    runId: string,
    options?: { limit?: number; offset?: number },
  ): SpecGetRunArtifactsOutput;
  getRunProjectId(runId: string): string | null;
  evaluateFeatureExecutionGate(runId: string): FeatureExecutionGateEvaluation;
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
    if (!Number.isFinite(value as number)) {
      return "null";
    }
    return JSON.stringify(value) ?? "null";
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
    return "{" + keys.map(key => {
      const encodedKey = JSON.stringify(key) ?? '"' + key + '"';
      return encodedKey + ":" + canonicalJsonStringify(record[key]);
    }).join(",") + "}";
  }
  return "null";
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function parseCachedPayload(responseJson: string, fallback: unknown): unknown {
  try {
    return JSON.parse(responseJson) as unknown;
  } catch {
    return fallback;
  }
}

function sanitizeAdrFilename(adrId: string): string {
  const trimmed = adrId.trim();
  const withoutPrefix = trimmed.replace(/^ADR[\s_-]+/i, "");
  const sanitized = withoutPrefix
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return "ADR-" + (sanitized === "" ? "untitled" : sanitized) + ".md";
}

function formatErrors(prefix: string, errors: readonly string[]): Error {
  return new Error(prefix + ": " + errors.join(", "));
}

function isConfirmedPreWriteSpecRejection(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  if (name === "SpecHostScopeViolationError" || name === "SpecHostRolledBackError") {
    return true;
  }
  const reasonCode = typeof error === "object" && error !== null && "reasonCode" in error
    ? (error as { reasonCode?: unknown }).reasonCode
    : undefined;
  return reasonCode === "scope_violation" || reasonCode === "rolled_back";
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function explicitHostId(rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null) {
    return undefined;
  }
  const value = (rawInput as { hostId?: unknown }).hostId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length &&
    rightSet.size === right.length &&
    left.every(value => rightSet.has(value));
}

function optionalSpecPromiseIds(node: SmartDagNodeDraft): string[] | undefined {
  const candidate = (node as SmartDagNodeDraft & { specPromiseIds?: unknown }).specPromiseIds;
  if (!Array.isArray(candidate)) {
    return undefined;
  }
  const promiseIds = candidate.filter((value): value is string => typeof value === "string" && value.length > 0);
  return promiseIds.length === 0 ? undefined : promiseIds;
}

interface TrustedRunBinding {
  runMeta: DagRunMeta;
  hostId: string;
  workspaceRoot?: string;
}

export function createSpecPlannerService(options: SpecPlannerServiceOptions): SpecPlannerService {
  const logger = options.logger ?? createLogger("SpecPlannerService");
  const sqliteRepo = options.sqliteRepo;
  const hostCaller = options.hostCaller;
  const coreBridgeService = options.coreBridgeService;
  const nowFn = options.nowFn ?? (() => Date.now());
  const specGenerationLocks = new Map<string, Promise<unknown>>();

  async function withSpecGenerationLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = specGenerationLocks.get(runId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    specGenerationLocks.set(runId, current);
    try {
      return await current;
    } finally {
      if (specGenerationLocks.get(runId) === current) {
        specGenerationLocks.delete(runId);
      }
    }
  }

  function requireRunMeta(runId: string): DagRunMeta {
    const runMeta = sqliteRepo.getRunMeta(runId);
    if (runMeta === null) {
      throw new Error("run_not_found: " + runId);
    }
    return runMeta;
  }

  function resolveTrustedRunBinding(params: {
    runId: string;
    workspaceRoot?: string;
    parsedHostId?: string;
    suppliedHostId?: string;
  }): TrustedRunBinding {
    const runMeta = requireRunMeta(params.runId);
    const requestedHostId = params.suppliedHostId ?? params.parsedHostId;
    if (
      runMeta.hostId !== null &&
      requestedHostId !== undefined &&
      requestedHostId !== runMeta.hostId
    ) {
      throw new Error("host_binding_mismatch");
    }
    const hostId = requestedHostId ?? runMeta.hostId ?? "local";
    if (
      runMeta.canonicalWorkspaceRoot !== null &&
      params.workspaceRoot !== undefined &&
      normalizeWorkspacePathForBinding(runMeta.canonicalWorkspaceRoot, hostId) !==
        normalizeWorkspacePathForBinding(params.workspaceRoot, hostId) &&
      options.dagRunService?.hostObservedWorkspaceRootsEquivalent(
        hostId,
        runMeta.canonicalWorkspaceRoot,
        params.workspaceRoot,
      ) !== true
    ) {
      throw new Error("workspace_binding_mismatch");
    }
    const binding: TrustedRunBinding = { runMeta, hostId };
    if (params.workspaceRoot !== undefined) {
      binding.workspaceRoot = runMeta.canonicalWorkspaceRoot === null
        ? normalizeWorkspacePathForBinding(params.workspaceRoot, hostId)
        : normalizeWorkspacePathForBinding(runMeta.canonicalWorkspaceRoot, hostId);
    }
    return binding;
  }

  function runProductCouncil(rawInput: SpecRunCouncilCallInput): SpecRunCouncilOutput {
    const parsed = specRunCouncilInputSchema.parse(rawInput);
    const secretReason = findInlineSecretInUnknown({
      config: parsed.config,
      promptContext: parsed.promptContext,
      proposals: parsed.proposals,
      critiques: parsed.critiques,
      chairmanSynthesis: parsed.chairmanSynthesis,
    });
    if (secretReason !== null) {
      throw new Error("council_inline_secret_forbidden: " + secretReason);
    }
    const configValidation = validateStratifiedCouncilConfig(parsed.config);
    if (!configValidation.valid) {
      throw formatErrors("invalid stratified council config", configValidation.errors);
    }
    if (parsed.proposals.length < 5 || parsed.proposals.length > parsed.config.proposerCount) {
      throw new Error(
        "council proposal count mismatch: expected between 5 and " + String(parsed.config.proposerCount) +
          " configured proposals, got " + String(parsed.proposals.length),
      );
    }

    const anonymized = anonymizeCouncilProposals(parsed.proposals);
    const participantValidation = validateCouncilParticipants({
      config: parsed.config,
      proposals: parsed.proposals,
      critiques: parsed.critiques,
      labelMap: anonymized.labelMap,
    });
    if (!participantValidation.valid) {
      throw formatErrors("invalid council participants", participantValidation.errors);
    }

    const blindedPromptSummary = canonicalJsonStringify(anonymized.blindedProposals);
    const entries: CouncilEntryInput[] = [];
    const prefixCacheWrites: PutPrefixCacheParams[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;

    function addCachedEntry(params: {
      layerIndex: number;
      role: "proposer" | "blind_critic";
      component: CouncilLayerComponent;
      componentIndex: number;
      sampleIndex: number;
      anonLabel?: string | null;
      userPrompt: string;
      payload: unknown;
      parsedRanking?: readonly string[] | null;
    }): void {
      const systemPrompt = "gateStage:" + parsed.gateStage +
        "|provider:" + params.component.providerGroup +
        "|comp:" + String(params.componentIndex) +
        "|sample:" + String(params.sampleIndex);
      const promptHash = computePromptHash({
        modelId: params.component.model,
        role: params.role,
        systemPrompt,
        userPrompt: params.userPrompt,
        temperature: params.component.temperature,
      });
      const inputTokens = estimateTokens(systemPrompt + "\n" + params.userPrompt);
      const fallbackPayloadJson = canonicalJsonStringify(params.payload);
      const fallbackOutputTokens = estimateTokens(fallbackPayloadJson);
      const cached = sqliteRepo.getPrefixCache(promptHash);
      const cacheHit = cached !== null && cached.responseJson === fallbackPayloadJson;
      let payload = params.payload;
      let outputTokens = fallbackOutputTokens;
      let cacheInputTokens = inputTokens;
      if (cacheHit && cached !== null) {
        cacheHits += 1;
        payload = parseCachedPayload(cached.responseJson, params.payload);
        outputTokens = cached.outputTokens;
        cacheInputTokens = cached.inputTokens;
      } else {
        cacheMisses += 1;
        prefixCacheWrites.push({
          promptHash,
          modelId: params.component.model,
          responseJson: fallbackPayloadJson,
          inputTokens,
          outputTokens: fallbackOutputTokens,
          originRunId: parsed.runId,
        });
      }
      entries.push({
        layerIndex: params.layerIndex,
        role: params.role,
        anonLabel: params.anonLabel ?? null,
        modelId: params.component.model,
        promptHash,
        payload,
        parsedRanking: params.parsedRanking ?? null,
        tokenUsage: {
          estimated: true,
          inputTokens: cacheInputTokens,
          outputTokens,
        },
        cacheHit,
      });
    }

    parsed.proposals.forEach((proposal, proposalIndex) => {
      const matched = participantValidation.matchedProposers[proposalIndex];
      const blinded = anonymized.blindedProposals[proposalIndex];
      if (matched === undefined || blinded === undefined) {
        throw new Error("council proposer output missing at index " + String(proposalIndex));
      }
      addCachedEntry({
        layerIndex: matched.layerIndex,
        role: "proposer",
        component: matched.component,
        componentIndex: matched.componentIndex,
        sampleIndex: matched.sampleIndex,
        anonLabel: blinded.anonLabel,
        userPrompt: parsed.promptContext,
        payload: {
          kind: "proposer",
          anonLabel: blinded.anonLabel,
          proposal,
        },
      });
    });

    const criticSampleUsage = new Map<string, number>();
    participantValidation.matchedCritics.forEach(matched => {
      const componentKey = String(matched.layerIndex) + ":" + matched.component.providerGroup + "/" + matched.component.model;
      const sampleIndex = criticSampleUsage.get(componentKey) ?? 0;
      criticSampleUsage.set(componentKey, sampleIndex + 1);
      addCachedEntry({
        layerIndex: matched.layerIndex,
        role: "blind_critic",
        component: matched.component,
        componentIndex: matched.componentIndex,
        sampleIndex,
        userPrompt: canonicalJsonStringify({
          promptContext: parsed.promptContext,
          blindedPromptSummary,
        }),
        payload: {
          kind: "blind_critic",
          critique: matched.critique,
        },
        parsedRanking: matched.critique.ranking,
      });
    });

    const aggregateRanks = aggregateBlindRankings({
      labelMap: anonymized.labelMap,
      critiques: parsed.critiques,
    });
    const weaverTop = selectWeaverTopK(aggregateRanks, parsed.config.weaverTopK);
    const topProposals = weaverTop.map(entry => {
      const proposalIndex = parsed.proposals.findIndex((_proposal, index) =>
        anonymized.blindedProposals[index]?.anonLabel === entry.anonLabel,
      );
      const proposal = proposalIndex >= 0 ? parsed.proposals[proposalIndex] : undefined;
      if (proposal === undefined) {
        throw new Error("weaver selected an unknown anonymous proposal label: " + entry.anonLabel);
      }
      return { anonLabel: entry.anonLabel, proposal };
    });
    const synthesis = synthesizeChairmanContract({
      topProposals,
      override: parsed.chairmanSynthesis,
    });

    const session = sqliteRepo.saveCouncilSessionWithEntries({
      runId: parsed.runId,
      gateStage: parsed.gateStage,
      pipelineConfig: parsed.config,
      chairmanModel: parsed.config.chairmanModel,
      status: "completed",
      labelMap: anonymized.labelMap,
      aggregateRanks,
      synthesis,
      entries,
      prefixCacheWrites,
    });

    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.council.completed",
      runId: parsed.runId,
      sessionId: session.sessionId,
      gateStage: parsed.gateStage,
    });
    logger.info("runProductCouncil", "Product council session completed", {
      runId: parsed.runId,
      sessionId: session.sessionId,
      gateStage: parsed.gateStage,
      entryCount: entries.length,
      cacheHits,
      cacheMisses,
    });

    return {
      sessionId: session.sessionId,
      labelMap: anonymized.labelMap,
      aggregateRanks,
      weaverTopLabels: weaverTop.map(entry => entry.anonLabel),
      synthesis,
      cacheHits,
      cacheMisses,
    };
  }

  async function generateSpecAndAdrLocked(
    parsed: SpecGenerateDocInput,
    suppliedHostId: string | undefined,
    callOptions?: SpecPlannerServiceCallOptions,
  ): Promise<SpecDocumentRecord> {
    const binding = resolveTrustedRunBinding({
      runId: parsed.runId,
      workspaceRoot: parsed.workspaceRoot,
      parsedHostId: parsed.hostId,
      suppliedHostId,
    });
    const normalizedWorkspaceRoot = normalizeWorkspacePathForBinding(
      binding.workspaceRoot ?? parsed.workspaceRoot,
      binding.hostId,
    );

    const g2 = validateSpecGateG2({
      runId: parsed.runId,
      title: parsed.title,
      scopeTier: parsed.scopeTier,
      synthesis: parsed.synthesis,
    });
    if (!g2.passed) {
      throw formatErrors("G2 spec validation failed", g2.errors);
    }

    const generatedAtIso = new Date(nowFn()).toISOString();
    const specMarkdown = renderSpecMarkdown({
      runId: parsed.runId,
      title: parsed.title,
      scopeTier: parsed.scopeTier,
      synthesis: parsed.synthesis,
      generatedAtIso,
    });
    const adrs = parsed.synthesis.adrRefs.map(adr => ({
      adrId: adr.adrId,
      filename: sanitizeAdrFilename(adr.adrId),
      markdown: renderAdrMarkdown({ adr, runId: parsed.runId, generatedAtIso }),
    }));
    const seenFilenames = new Set<string>();
    for (const adr of adrs) {
      const filenameKey = adr.filename.toLowerCase();
      if (seenFilenames.has(filenameKey)) {
        throw new Error("duplicate_adr_filename_collision");
      }
      seenFilenames.add(filenameKey);
    }
    const specSha256 = computeCanonicalSpecSha256({
      specMarkdown,
      validationContract: parsed.synthesis.validationContract,
      adrRefs: parsed.synthesis.adrRefs,
    });
    const expectedHostSpecSha256 = createHash("sha256")
      .update(Buffer.from(specMarkdown, "utf8"))
      .digest("hex");

    const record = sqliteRepo.insertSpecDocument({
      runId: parsed.runId,
      specSha256,
      scopeTier: parsed.scopeTier,
      specMarkdownPath: ".orchestrator/specs/" + parsed.runId + "/02-spec.md",
      validationContract: parsed.synthesis.validationContract,
      adrIds: parsed.synthesis.adrRefs.map(adr => adr.adrId),
      published: false,
    });

    let hostOutput;
    try {
      const endOperation = coreBridgeService.beginOperation("spec.generateDoc");
      try {
        hostOutput = await hostCaller.writeSpecArtifacts({
          workspaceRoot: normalizedWorkspaceRoot,
          runId: parsed.runId,
          version: record.version,
          specMarkdown,
          adrs,
        }, {
          hostId: binding.hostId,
          signal: callOptions?.signal,
        });
      } finally {
        endOperation();
      }

      if (hostOutput.specSha256 !== expectedHostSpecSha256) {
        throw new Error("host_spec_sha256_mismatch");
      }

      const publishedWorkspaceRoot = hostOutput.canonicalWorkspaceRoot ?? normalizedWorkspaceRoot;
      if (hostOutput.canonicalWorkspaceRoot !== undefined) {
        options.dagRunService?.rememberHostWorkspaceCanonicalization(
          binding.hostId,
          normalizedWorkspaceRoot,
          publishedWorkspaceRoot,
        );
      }
      if (
        binding.runMeta.canonicalWorkspaceRoot !== null &&
        normalizeWorkspacePathForBinding(binding.runMeta.canonicalWorkspaceRoot, binding.hostId) !==
          normalizeWorkspacePathForBinding(publishedWorkspaceRoot, binding.hostId) &&
        options.dagRunService?.hostObservedWorkspaceRootsEquivalent(
          binding.hostId,
          publishedWorkspaceRoot,
          binding.runMeta.canonicalWorkspaceRoot,
        ) !== true
      ) {
        throw new Error("workspace_binding_mismatch");
      }
      sqliteRepo.bindRunWorkspaceIfUnset(parsed.runId, publishedWorkspaceRoot, binding.hostId);
      if (
        hostOutput.baseCommitSha !== undefined &&
        hostOutput.baseCommitSha !== "" &&
        hostOutput.baseCommitSha !== "no-git-head" &&
        !isValidGitCommitSha(hostOutput.baseCommitSha)
      ) {
        throw new Error("invalid_baseline_commit_sha");
      }
      const baselineCommitSha = isValidGitCommitSha(hostOutput.baseCommitSha)
        ? hostOutput.baseCommitSha.toLowerCase()
        : null;
      sqliteRepo.markSpecPublished(record.specId, parsed.runId, baselineCommitSha);
    } catch (error) {
      if (isConfirmedPreWriteSpecRejection(error)) {
        try {
          sqliteRepo.deleteSpecDocument(record.specId);
        } catch (rollbackError) {
          logger.error("generateSpecAndAdr", "Compensating spec document rollback failed", {
            runId: parsed.runId,
            specId: record.specId,
            rollbackError: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          });
        }
      } else {
        coreBridgeService.publishRealtime("graph-orchestrator", {
          kind: "spec.doc.failed",
          runId: parsed.runId,
          specId: record.specId,
          version: record.version,
        });
      }
      throw error;
    }

    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.doc.generated",
      runId: parsed.runId,
      specId: record.specId,
      version: record.version,
    });
    logger.info("generateSpecAndAdr", "Executable spec and ADR artifacts generated", {
      runId: parsed.runId,
      specId: record.specId,
      version: record.version,
      adrCount: hostOutput.writtenAdrPaths.length,
    });
    return record;
  }

  async function generateSpecAndAdr(
    rawInput: SpecGenerateDocCallInput,
    callOptions?: SpecPlannerServiceCallOptions,
  ): Promise<SpecDocumentRecord> {
    const suppliedHostId = explicitHostId(rawInput);
    const parsed = specGenerateDocInputSchema.parse(rawInput);
    return withSpecGenerationLock(parsed.runId, () =>
      generateSpecAndAdrLocked(parsed, suppliedHostId, callOptions),
    );
  }

  function validateParentForkIntegrity(parsed: SpecForkDagInput): void {
    if (parsed.parentForkId === null) {
      return;
    }
    const parent = sqliteRepo.getSpecFork(parsed.parentForkId);
    if (parent === null) {
      throw new Error("parent_fork_not_found");
    }
    if (parent.runId !== parsed.runId) {
      throw new Error("parent_fork_run_mismatch");
    }
    if (computeSmartDagContractSha(parsed.parentNodes) !== parent.resultingContractSha) {
      throw new Error("parent_dag_sha_mismatch");
    }
  }

  async function forkDagWithSmartOp(
    rawInput: SpecForkDagCallInput,
    callOptions?: SpecPlannerServiceCallOptions,
  ): Promise<SpecForkDagOutput> {
    const suppliedHostId = explicitHostId(rawInput);
    const parsed = specForkDagInputSchema.parse(rawInput);
    const binding = resolveTrustedRunBinding({
      runId: parsed.runId,
      workspaceRoot: parsed.workspaceRoot,
      parsedHostId: parsed.hostId,
      suppliedHostId,
    });
    validateParentForkIntegrity(parsed);

    const mutated = applySmartDagMutation(parsed.parentNodes, parsed.mutation);
    if (!mutated.ok) {
      throw new Error("SMART DAG mutation failed: " + mutated.error);
    }
    const latestSpec = sqliteRepo.getLatestSpecDocument(parsed.runId);
    const latestSpecPublication = latestSpec === null
      ? null
      : sqliteRepo.getSpecPublicationState(latestSpec.specId);
    const latestSpecPublished = latestSpec !== null && latestSpecPublication?.published === true;
    if (
      latestSpec !== null &&
      !latestSpecPublished &&
      (parsed.compileWave === true || parsed.phase === "dispatch")
    ) {
      throw new Error(
        "spec_publication_incomplete: cannot compile or dispatch against an unpublished spec document",
      );
    }
    const dfa = verifyDagPolicyDfa({
      routeKind: binding.runMeta.routeKind,
      nodes: mutated.nodes,
      tddLockStatus: latestSpecPublished ? latestSpec.tddLockStatus : "pending",
      criticVerdict: latestSpecPublished ? latestSpec.criticVerdict : "pending",
      phase: parsed.phase,
    });
    if (!dfa.passed) {
      const codes = uniqueStrings(dfa.violations.map(violation => violation.code));
      const details = dfa.violations.map(violation =>
        (violation.nodeId === "" ? "<dag>" : violation.nodeId) + ": " + violation.detail,
      );
      throw new Error(
        "Agentproof DFA failed (" + codes.join(", ") + "): " + details.join(" "),
      );
    }

    let compiled: SpecForkDagOutput["compiled"] = null;
    const rawCompileWorkspaceRoot = binding.workspaceRoot ??
      binding.runMeta.canonicalWorkspaceRoot ??
      parsed.workspaceRoot;
    const compileWorkspaceRoot = rawCompileWorkspaceRoot === undefined
      ? undefined
      : normalizeWorkspacePathForBinding(rawCompileWorkspaceRoot, binding.hostId);
    if (parsed.compileWave === true) {
      if (options.dagRunService === undefined) {
        throw new Error("compile_wave_requires_dag_run_service");
      }
      if (compileWorkspaceRoot === undefined) {
        throw new Error("compile_wave_requires_workspace_root");
      }
      const endOperation = coreBridgeService.beginOperation("spec.forkDag.compileWave");
      try {
        compiled = await options.dagRunService.compileWaveDag({
          runId: parsed.runId,
          workspaceRoot: compileWorkspaceRoot,
          hostId: binding.hostId,
          specPromises: latestSpec?.validationContract.map(promise => promise.promiseId),
          nodes: mutated.nodes.map(node => {
            const specPromiseIds = optionalSpecPromiseIds(node);
            return {
              nodeId: node.nodeId,
              title: node.title,
              dependsOn: [...node.dependsOn],
              ownsPaths: [...node.ownsPaths],
              tracer: node.tracer,
              ...(specPromiseIds === undefined ? {} : { specPromiseIds }),
            };
          }),
        }, { signal: callOptions?.signal });
      } finally {
        endOperation();
      }
      if (!compiled.ok) {
        const issueDetails = compiled.issues.length === 0
          ? "no detailed issue returned"
          : compiled.issues.map(issue => issue.code + ": " + issue.message).join("; ");
        throw new Error("compile_wave_failed: " + issueDetails);
      }
      if (compiled.contractRef === null) {
        throw new Error("compile_wave_failed: compiled contract reference missing");
      }
    }

    const diffSummary = {
      ...computeForkDiff(parsed.parentNodes, mutated.nodes),
      compiledContractSha: compiled?.contractRef?.sha ?? null,
      snapshotNodes: mutated.nodes,
    };
    const fork = sqliteRepo.insertSpecFork({
      runId: parsed.runId,
      parentForkId: parsed.parentForkId,
      parentNodes: parsed.parentNodes,
      mutationPayload: parsed.mutation,
      resultingContractSha: mutated.contractSha,
      diffSummary,
    });

    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.dag.forked",
      runId: parsed.runId,
      forkId: fork.forkId,
      mutationOp: parsed.mutation.op,
    });
    logger.info("forkDagWithSmartOp", "SMART DAG fork persisted", {
      runId: parsed.runId,
      forkId: fork.forkId,
      mutationOp: parsed.mutation.op,
      compiled: compiled !== null,
    });
    return {
      fork,
      nodes: mutated.nodes,
      diffSummary,
      dfa,
      compiled,
    };
  }

  function loadSpecForRun(runId: string, specId?: string): SpecDocumentRecord {
    const spec = specId !== undefined
      ? sqliteRepo.getSpecDocument(specId)
      : sqliteRepo.getLatestSpecDocument(runId);
    if (spec === null) {
      throw new Error("spec document not found for run " + runId + (specId === undefined ? "" : " and spec " + specId));
    }
    if (spec.runId !== runId) {
      throw new Error("spec document " + spec.specId + " belongs to run " + spec.runId + ", not " + runId);
    }
    return spec;
  }

  function submitPlanCritic(rawInput: SpecSubmitCriticCallInput) {
    const parsed = specSubmitCriticInputSchema.parse(rawInput);
    const spec = loadSpecForRun(parsed.runId, parsed.specId);
    const latestSpec = sqliteRepo.getLatestSpecDocument(parsed.runId);
    if (
      latestSpec === null ||
      latestSpec.specId !== spec.specId ||
      latestSpec.version !== spec.version
    ) {
      throw new Error("stale_spec_version");
    }
    const publicationState = sqliteRepo.getSpecPublicationState(spec.specId);
    if (!publicationState.published) {
      throw new Error("spec_publication_incomplete: cannot verify an unpublished spec document");
    }
    const contractMatch = assertValidationContractMatches(
      spec.validationContract,
      parsed.synthesis.validationContract,
    );
    if (!contractMatch.ok) {
      throw new Error("critic_contract_mismatch: " + contractMatch.reason);
    }

    const latestCouncilSession = sqliteRepo.getLatestCouncilSession(parsed.runId);
    if (latestCouncilSession !== null && latestCouncilSession.chairmanModel !== parsed.chairmanModel) {
      throw new Error("critic_chairman_mismatch");
    }

    const persistedNodes = sqliteRepo.listDagNodeSecurityStates(parsed.runId);
    const persistedNodeIds = persistedNodes.map(node => node.nodeId);
    const runMeta = requireRunMeta(parsed.runId);
    let dagNodeIds = parsed.dagNodeIds;
    let nodePromiseMap = parsed.nodePromiseMap;
    if (runMeta.contractSha !== null || persistedNodes.length > 0) {
      if (!sameStringSet(parsed.dagNodeIds, persistedNodeIds)) {
        throw new Error("critic_dag_nodes_mismatch");
      }
      dagNodeIds = persistedNodeIds;
      nodePromiseMap = Object.fromEntries(
        persistedNodes.map(node => [node.nodeId, [...node.specPromiseIds]]),
      );
    }

    const trustedSynthesis = {
      ...parsed.synthesis,
      validationContract: [...spec.validationContract],
    };
    const verdict = evaluatePlanCriticG4({
      chairmanModel: parsed.chairmanModel,
      chairmanProviderGroup: parsed.chairmanProviderGroup,
      criticModel: parsed.criticModel,
      criticProviderGroup: parsed.criticProviderGroup,
      synthesis: trustedSynthesis,
      dagNodeIds,
      nodePromiseMap,
      estimatedLocDelta: parsed.estimatedLocDelta,
      maxLocPerPromise: parsed.maxLocPerPromise,
      criticNotes: parsed.criticNotes,
    });
    const boundVerdict: PlanCriticVerdict = {
      ...verdict,
      boundContractSha: runMeta.contractSha,
      ...(runMeta.contractSha === null
        ? {}
        : {
          boundDagNodeIds: [...persistedNodeIds].sort(),
          boundSpecVersion: spec.version,
        }),
    };
    const updated = sqliteRepo.updateSpecCriticVerdict({
      specId: spec.specId,
      verdict: boundVerdict,
    });
    if (updated === null) {
      throw new Error("spec document disappeared while persisting critic verdict: " + spec.specId);
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.critic.submitted",
      runId: parsed.runId,
      specId: spec.specId,
      verdict: boundVerdict.verdict,
    });
    logger.info("submitPlanCritic", "Plan critic verdict persisted", {
      runId: parsed.runId,
      specId: spec.specId,
      verdict: boundVerdict.verdict,
      blockingReasons: boundVerdict.blockingReasons,
    });
    return boundVerdict;
  }

  async function verifyTddFailFirst(
    rawInput: SpecVerifyTddLockCallInput,
    callOptions?: SpecPlannerServiceCallOptions,
  ): Promise<SpecVerifyTddLockOutput> {
    const suppliedHostId = explicitHostId(rawInput);
    const parsed = specVerifyTddLockInputSchema.parse(rawInput);
    const binding = resolveTrustedRunBinding({
      runId: parsed.runId,
      workspaceRoot: parsed.workspaceRoot,
      parsedHostId: parsed.hostId,
      suppliedHostId,
    });
    const spec = loadSpecForRun(parsed.runId, parsed.specId);
    const latestSpec = sqliteRepo.getLatestSpecDocument(parsed.runId);
    if (
      latestSpec === null ||
      latestSpec.specId !== spec.specId ||
      latestSpec.version !== spec.version
    ) {
      throw new Error("stale_spec_version");
    }
    const publicationState = sqliteRepo.getSpecPublicationState(spec.specId);
    if (!publicationState.published) {
      throw new Error("spec_publication_incomplete: cannot verify an unpublished spec document");
    }
    const publicationBaselineCommitSha = publicationState.baselineCommitSha;
    const isFeatureRoute = binding.runMeta.routeKind === "feature";
    if (
      isFeatureRoute &&
      !isValidGitCommitSha(publicationBaselineCommitSha)
    ) {
      throw new Error(
        "spec_baseline_commit_missing: feature TDD verification requires a git baseline commit pinned during spec publication",
      );
    }
    const tddSecretReason = findInlineSecretInUnknown({
      promiseChecks: parsed.promiseChecks,
      regressionChecks: parsed.regressionChecks,
    });
    if (tddSecretReason !== null) {
      throw new Error("tdd_inline_secret_forbidden: " + tddSecretReason);
    }
    const contractChecks = validatePromiseChecksAgainstContract(spec.validationContract, parsed.promiseChecks);
    if (!contractChecks.ok) {
      throw new Error("tdd_contract_mismatch: " + contractChecks.reason);
    }
    const promiseChecks: TddCommandSpec[] = contractChecks.checks;
    if (promiseChecks.length === 0) {
      throw new Error("TDD fail-first validation requires at least one must-fail promise check");
    }
    for (const regressionCheck of parsed.regressionChecks) {
      const approved = validateApprovedTddCommand(regressionCheck.argv);
      if (!approved.ok) {
        throw new Error(
          "invalid_regression_tdd_command:" + regressionCheck.label + ":" + approved.reason,
        );
      }
    }

    const pinnedBaseline = publicationBaselineCommitSha;
    if (
      pinnedBaseline !== null &&
      parsed.expectedBaseCommitSha !== undefined &&
      parsed.expectedBaseCommitSha.toLowerCase() !== pinnedBaseline.toLowerCase()
    ) {
      throw new Error("baseline_commit_mismatch");
    }
    const expectedBaseCommitSha = pinnedBaseline ?? parsed.expectedBaseCommitSha;
    const boundWorkspaceRoot = normalizeWorkspacePathForBinding(
      binding.workspaceRoot ?? parsed.workspaceRoot,
      binding.hostId,
    );
    sqliteRepo.bindRunWorkspaceIfUnset(parsed.runId, boundWorkspaceRoot, binding.hostId);
    const specVersion = spec.version;
    const specSha256 = spec.specSha256;
    const startedAt = nowFn();
    const attempt = sqliteRepo.registerTddAttempt(spec.specId, parsed.runId, startedAt, parsed.regressionChecks);
    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.tdd.started",
      runId: parsed.runId,
      specId: spec.specId,
      status: "pending",
      attemptSeq: attempt.attemptSeq,
    });
    const endOperation = coreBridgeService.beginOperation("spec.verifyTddLock");
    let receipt;
    try {
      receipt = await hostCaller.runTddFailFirst({
        workspaceRoot: boundWorkspaceRoot,
        promiseChecks,
        regressionChecks: parsed.regressionChecks,
        expectedBaseCommitSha,
        requireCleanGit: true,
        totalTimeoutMs: parsed.totalTimeoutMs,
      }, {
        hostId: binding.hostId,
        signal: callOptions?.signal,
      });
    } catch (hostError) {
      const transportErrorReceipt: TddFailFirstHostOutput = {
        status: "runner_error",
        baseCommitSha: "no-git-head",
        promiseChecks: [],
        regressionChecks: [],
        summary: "host_transport_error",
        baseCommitVerified: false,
        workingTreeClean: false,
        postRunClean: false,
        failureReasons: ["host_transport_error"],
        attemptSeq: attempt.attemptSeq,
        startedAt,
        boundContractSha: binding.runMeta.contractSha,
        boundSpecSha256: specSha256,
        boundWorkspaceRoot,
        ...(pinnedBaseline === null ? {} : { pinnedBaselineCommitSha: pinnedBaseline }),
      };
      try {
        sqliteRepo.updateSpecTddLockIfCurrent({
          runId: parsed.runId,
          specId: spec.specId,
          expectedVersion: specVersion,
          expectedSpecSha256: specSha256,
          attemptSeq: attempt.attemptSeq,
          startedAt,
          status: "error",
          receipt: transportErrorReceipt,
          boundContractSha: binding.runMeta.contractSha,
          boundSpecSha256: specSha256,
          boundWorkspaceRoot,
          pinnedBaselineCommitSha: pinnedBaseline ?? undefined,
        });
        coreBridgeService.publishRealtime("graph-orchestrator", {
          kind: "spec.tdd.verified",
          runId: parsed.runId,
          specId: spec.specId,
          status: "error",
          attemptSeq: attempt.attemptSeq,
        });
      } catch (persistenceError) {
        if (!(persistenceError instanceof Error && persistenceError.message.includes("stale_tdd_attempt"))) {
          logger.error("verifyTddFailFirst", "Failed to persist TDD host transport error", {
            runId: parsed.runId,
            specId: spec.specId,
            persistenceError: persistenceError instanceof Error ? persistenceError.message : String(persistenceError),
          });
        }
      }
      throw hostError;
    } finally {
      endOperation();
    }

    const verified = verifyTddReceiptEvidence({
      receipt,
      expectedPromises: spec.validationContract,
      expectedRegressionChecks: parsed.regressionChecks,
      pinnedBaselineCommitSha: isFeatureRoute ? pinnedBaseline : (pinnedBaseline ?? undefined),
      requireCleanGit: isFeatureRoute,
    });
    const lockStatus: TddLockStatus = verified.status === "red_confirmed" && verified.validForRedUnlock
      ? "red_confirmed"
      : verified.status === "green_violation"
        ? "green_violation"
        : "error";
    const boundReceipt = {
      ...receipt,
      status: verified.status,
      ...(verified.failureReasons.length > 0 ? { failureReasons: verified.failureReasons } : {}),
      attemptSeq: attempt.attemptSeq,
      startedAt,
      boundContractSha: binding.runMeta.contractSha,
      boundSpecSha256: specSha256,
      boundWorkspaceRoot,
      ...(pinnedBaseline === null ? {} : { pinnedBaselineCommitSha: pinnedBaseline }),
    };
    const updatedSpec = sqliteRepo.updateSpecTddLockIfCurrent({
      runId: parsed.runId,
      specId: spec.specId,
      expectedVersion: specVersion,
      expectedSpecSha256: specSha256,
      attemptSeq: attempt.attemptSeq,
      startedAt,
      status: lockStatus,
      receipt: boundReceipt,
      boundContractSha: binding.runMeta.contractSha,
      boundSpecSha256: specSha256,
      boundWorkspaceRoot,
      pinnedBaselineCommitSha: pinnedBaseline ?? undefined,
    });
    if (updatedSpec === null) {
      throw new Error("spec document disappeared while persisting TDD lock: " + spec.specId);
    }

    const freshRunMeta = requireRunMeta(parsed.runId);
    const dfaPassed = sqliteRepo.hasPassingDfaEvidence(parsed.runId);
    const unlock = freshRunMeta.routeKind === "feature"
      ? (() => {
        const gate = sqliteRepo.evaluateFeatureExecutionGate(parsed.runId);
        const blockingReasons = gate.blockingReasons.map(reason => {
          if (reason === "dag_not_compiled" || reason === "g3_fork_contract_mismatch" || reason === "g3_dfa_not_passed") {
            return "agentproof_dfa_failed";
          }
          if (reason === "g4_critic_not_approved") {
            return "missing_g4_critic";
          }
          if (reason === "tdd_lock_not_confirmed") {
            return "missing_tdd_lock";
          }
          return reason;
        });
        return {
          unlocked: gate.allowed,
          blockingReasons: gate.allowed ? [] : uniqueStrings(blockingReasons),
        };
      })()
      : canUnlockFeatureExecution({
        routeKind: freshRunMeta.routeKind,
        criticVerdict: updatedSpec.criticVerdict,
        tddLockStatus: updatedSpec.tddLockStatus,
        dfaPassed,
      });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "spec.tdd.verified",
      runId: parsed.runId,
      specId: spec.specId,
      status: lockStatus,
    });
    logger.info("verifyTddFailFirst", "TDD fail-first lock persisted", {
      runId: parsed.runId,
      specId: spec.specId,
      status: lockStatus,
      attemptSeq: attempt.attemptSeq,
      unlocked: unlock.unlocked,
    });
    return {
      status: lockStatus,
      receipt: boundReceipt,
      canUnlockFeatureExecution: unlock,
    };
  }

  function getRunArtifacts(
    runId: string,
    artifactOptions?: { limit?: number; offset?: number },
  ): SpecGetRunArtifactsOutput {
    const parsed = specGetRunArtifactsInputSchema.parse({
      runId,
      ...(artifactOptions?.limit === undefined ? {} : { limit: artifactOptions.limit }),
      ...(artifactOptions?.offset === undefined ? {} : { offset: artifactOptions.offset }),
    });
    return sqliteRepo.getRunSpecArtifacts(parsed.runId, {
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
      ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
    });
  }

  function getRunProjectId(runId: string): string | null {
    return sqliteRepo.getRunMeta(runId)?.projectId ?? null;
  }

  function evaluateFeatureExecutionGate(runId: string): FeatureExecutionGateEvaluation {
    return evaluateFeatureGateFromSqlite(sqliteRepo, runId);
  }

  return {
    runProductCouncil,
    generateSpecAndAdr,
    forkDagWithSmartOp,
    submitPlanCritic,
    verifyTddFailFirst,
    getRunArtifacts,
    getRunProjectId,
    evaluateFeatureExecutionGate,
  };
}
