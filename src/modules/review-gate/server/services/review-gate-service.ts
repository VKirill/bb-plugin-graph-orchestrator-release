import {
  reviewComputeVerdictInputSchema,
  reviewGetRunCyclesInputSchema,
  reviewPlanModelInversionInputSchema,
  reviewRunStage0InputSchema,
  reviewSubmitFindingsInputSchema,
  reviewSubmitHumanDecisionInputSchema,
  reviewVerifyFindingsInputSchema,
  type ReviewComputeVerdictCallInput,
  type ReviewComputeVerdictOutput,
  type ReviewCycleRecord,
  type ReviewGetRunCyclesCallInput,
  type ReviewGetRunCyclesOutput,
  type ReviewPlanModelInversionCallInput,
  type ReviewPlanModelInversionOutput,
  type ReviewRunStage0CallInput,
  type ReviewRunStage0Output,
  type ReviewSubmitFindingsCallInput,
  type ReviewSubmitFindingsOutput,
  type ReviewSubmitHumanDecisionCallInput,
  type ReviewSubmitHumanDecisionOutput,
  type ReviewVerifyFindingsCallInput,
  type ReviewVerifyFindingsOutput,
  type RunStage0ScratchMergeHostCallInput,
  type Stage0ScratchMergeReceipt,
} from "@/src/contracts/review-schemas";
import { isTrustedOperatorCaller, type VkCallerInfo } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  buildModelInversionPlan,
  compileMergeJudgeVerdict,
  computeAcceptanceKey,
  evaluateStage0Receipt,
  evaluateTrunkCarry,
  inferReviewModelFamily,
  verifyFinderFindings,
} from "@/src/modules/review-gate";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ReviewHostCaller } from "../repositories/review-host-client-repo";
import type { ReviewGateSqliteRepo } from "../repositories/review-gate-sqlite-repo";

export interface ReviewGateServiceDeps {
  sqliteRepo: ReviewGateSqliteRepo;
  hostCaller: ReviewHostCaller;
  coreBridgeService: CoreBridgeService;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface ReviewCallerOptions {
  caller?: VkCallerInfo;
}

export interface ReviewGateService {
  runStage0(
    input: ReviewRunStage0CallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ReviewRunStage0Output>;
  planModelInversion(input: ReviewPlanModelInversionCallInput): ReviewPlanModelInversionOutput;
  submitFindings(input: ReviewSubmitFindingsCallInput): ReviewSubmitFindingsOutput;
  verifyFindings(
    input: ReviewVerifyFindingsCallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ReviewVerifyFindingsOutput>;
  computeVerdict(input: ReviewComputeVerdictCallInput): ReviewComputeVerdictOutput;
  submitHumanDecision(
    input: ReviewSubmitHumanDecisionCallInput,
    options?: ReviewCallerOptions,
  ): ReviewSubmitHumanDecisionOutput;
  getRunCycles(input: ReviewGetRunCyclesCallInput): ReviewGetRunCyclesOutput;
}

function stage0Failure(reasonCode: string): ReviewRunStage0Output {
  return {
    ok: false,
    reasonCode,
    stage0Passed: false,
    blockingReasons: [reasonCode],
    cycle: null,
    receipt: null,
  };
}

function findingsFailure(reasonCode: string, rejectedReasons: readonly string[]): ReviewSubmitFindingsOutput {
  return {
    ok: false,
    reasonCode,
    findings: [],
    rejectedReasons: [...rejectedReasons],
  };
}

function verifyFailure(reasonCode: string): ReviewVerifyFindingsOutput {
  return {
    ok: false,
    reasonCode,
    findings: [],
    confirmedBlockersCount: 0,
    confirmedMajorsCount: 0,
    suppressedNoiseCount: 0,
    unverifiableCount: 0,
    noiseSuppressionRatio: 0,
  };
}

function verdictFailure(reasonCode: string): ReviewComputeVerdictOutput {
  return {
    ok: false,
    reasonCode,
    verdict: null,
    cycle: null,
  };
}

function humanDecisionFailure(
  reasonCode: string,
  cycle: ReviewCycleRecord | null,
): ReviewSubmitHumanDecisionOutput {
  return {
    ok: false,
    reasonCode,
    cycle,
  };
}

function trustedHumanDecisionCaller(caller: VkCallerInfo): boolean {
  return isTrustedOperatorCaller(caller) || caller.role === "human" || caller.role === "pm_room";
}

export function createReviewGateService(deps: ReviewGateServiceDeps): ReviewGateService {
  const logger = deps.logger ?? createLogger("ReviewGateService");
  const sqliteRepo = deps.sqliteRepo;
  const hostCaller = deps.hostCaller;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());

  async function runStage0(
    input: ReviewRunStage0CallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ReviewRunStage0Output> {
    const parsed = reviewRunStage0InputSchema.parse(input);
    const runInfo = sqliteRepo.getRunContractInfo(parsed.runId);
    if (!runInfo.exists) {
      logger.warn("runStage0", "Stage-0 rejected because the DAG run does not exist", {
        runId: parsed.runId,
        nodeId: parsed.nodeId,
        attemptId: parsed.attemptId,
      });
      return stage0Failure("run_not_found");
    }
    if (!sqliteRepo.verifyAttemptBinding(parsed.runId, parsed.nodeId, parsed.attemptId)) {
      logger.warn("runStage0", "Stage-0 rejected because the attempt binding does not match", {
        runId: parsed.runId,
        nodeId: parsed.nodeId,
        attemptId: parsed.attemptId,
      });
      return stage0Failure("attempt_binding_mismatch");
    }

    const hostInput: RunStage0ScratchMergeHostCallInput = {
      workspaceRoot: parsed.workspaceRoot,
      trunkRef: parsed.trunkRef,
      candidateRef: parsed.candidateRef,
      ownsPaths: parsed.ownsPaths,
      ...(parsed.buildArgv === undefined ? {} : { buildArgv: parsed.buildArgv }),
      ...(parsed.testArgv === undefined ? {} : { testArgv: parsed.testArgv }),
      ...(parsed.lintArgv === undefined ? {} : { lintArgv: parsed.lintArgv }),
      ...(parsed.gitleaksArgv === undefined ? {} : { gitleaksArgv: parsed.gitleaksArgv }),
      ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
    };
    const endOp = coreBridgeService.beginOperation("review.stage0");
    let receipt: Stage0ScratchMergeReceipt;
    try {
      receipt = await hostCaller.runStage0ScratchMerge(hostInput, {
        hostId: parsed.hostId,
        signal: callOptions?.signal,
      });
    } finally {
      endOp();
    }

    const evalResult = evaluateStage0Receipt(receipt);
    const authorModelFamily = inferReviewModelFamily(parsed.authorModel, parsed.authorProviderGroup);
    const contractVersion = runInfo.contractSha !== null
      ? runInfo.contractVersion
      : (parsed.contractVersion ?? runInfo.contractVersion);
    const contractSha = runInfo.contractSha ?? parsed.contractSha ?? "uncompiled";
    const candidateTreeSha = receipt.mergedTreeSha || receipt.candidateSha;
    let mergeLane: ReviewCycleRecord["mergeLane"] = "pending";
    let acceptanceKey = computeAcceptanceKey({
      contractVersion,
      contractSha,
      trunkSha: receipt.trunkSha,
      candidateTreeSha,
      verdictSha: "stage0:" + (evalResult.passed ? "pass" : "fail"),
    });
    if (!evalResult.passed) {
      const initialVerdict = compileMergeJudgeVerdict({
        reviewId: "pending",
        contractVersion,
        contractSha,
        trunkSha: receipt.trunkSha,
        candidateTreeSha,
        stage0Passed: false,
        stage0BlockingReasons: evalResult.blockingReasons,
        fixLoopIndex: parsed.fixLoopIndex,
        riskLevel: "standard",
        verifiedFindings: [],
        trunkCarry: {
          eligible: false,
          reason: "stage0_failed",
        },
      });
      mergeLane = initialVerdict.lane;
      acceptanceKey = initialVerdict.acceptanceKey;
    }

    const cycle = sqliteRepo.insertReviewCycle({
      runId: parsed.runId,
      nodeId: parsed.nodeId,
      attemptId: parsed.attemptId,
      fixLoopIndex: parsed.fixLoopIndex,
      contractVersion,
      contractSha,
      trunkSha: receipt.trunkSha,
      candidateTreeSha,
      stage0Passed: evalResult.passed,
      stage0Receipt: receipt,
      authorModelFamily,
      mergeLane,
      acceptanceKey,
      nowMs: nowFn(),
    });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "review.stage0.completed",
      runId: parsed.runId,
      reviewId: cycle.reviewId,
      nodeId: parsed.nodeId,
      stage0Passed: evalResult.passed,
    });
    logger.info("runStage0", "Stage-0 review cycle completed", {
      runId: parsed.runId,
      reviewId: cycle.reviewId,
      nodeId: parsed.nodeId,
      stage0Passed: evalResult.passed,
      blockingReasons: evalResult.blockingReasons,
    });
    return {
      ok: true,
      reasonCode: evalResult.passed ? "stage0_passed" : "stage0_failed",
      stage0Passed: evalResult.passed,
      blockingReasons: evalResult.blockingReasons,
      cycle,
      receipt,
    };
  }

  function planModelInversion(input: ReviewPlanModelInversionCallInput): ReviewPlanModelInversionOutput {
    const parsed = reviewPlanModelInversionInputSchema.parse(input);
    try {
      const plan = buildModelInversionPlan({
        authorModel: parsed.authorModel,
        ...(parsed.authorProviderGroup === undefined ? {} : { authorProviderGroup: parsed.authorProviderGroup }),
        touchedPaths: parsed.touchedPaths,
        ...(parsed.availableCritics === undefined ? {} : { availableCritics: parsed.availableCritics }),
      });
      return { ok: true, reasonCode: "planned", plan };
    } catch (error) {
      logger.warn("planModelInversion", "Model-Inversion planning failed closed", {
        authorModel: parsed.authorModel,
        code: error instanceof Error ? error.name : "unknown",
      });
      return { ok: false, reasonCode: "no_inverted_critic_available", plan: null };
    }
  }

  function submitFindings(input: ReviewSubmitFindingsCallInput): ReviewSubmitFindingsOutput {
    const parsed = reviewSubmitFindingsInputSchema.parse(input);
    const cycle = sqliteRepo.getReviewCycle(parsed.reviewId);
    if (cycle === null) {
      return findingsFailure("review_not_found", ["review_not_found"]);
    }

    const rejectedReasons: string[] = [];
    for (const finding of parsed.findings) {
      const finderFamily = inferReviewModelFamily(finding.finderModel, finding.finderProviderGroup);
      if (finderFamily === cycle.authorModelFamily) {
        rejectedReasons.push(
          "model_inversion_violation:" + finding.finderModel + ":" + finderFamily,
        );
      }
    }
    if (rejectedReasons.length > 0) {
      logger.warn("submitFindings", "Review findings rejected by Model-Inversion", {
        reviewId: parsed.reviewId,
        authorModelFamily: cycle.authorModelFamily,
        rejectedCount: rejectedReasons.length,
      });
      return findingsFailure("model_inversion_violation", rejectedReasons);
    }

    const findings = sqliteRepo.insertReviewFindings(parsed.reviewId, parsed.findings, nowFn());
    logger.info("submitFindings", "Review findings submitted", {
      reviewId: parsed.reviewId,
      findingCount: findings.length,
    });
    return {
      ok: true,
      reasonCode: "findings_submitted",
      findings,
      rejectedReasons: [],
    };
  }

  async function verifyFindings(
    input: ReviewVerifyFindingsCallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ReviewVerifyFindingsOutput> {
    const parsed = reviewVerifyFindingsInputSchema.parse(input);
    const bundle = sqliteRepo.getReviewCycleWithFindings(parsed.reviewId);
    if (bundle === null) {
      return verifyFailure("review_not_found");
    }
    const verifierFamily = inferReviewModelFamily(parsed.verifierModel, parsed.verifierProviderGroup);
    if (verifierFamily === bundle.cycle.authorModelFamily) {
      logger.warn("verifyFindings", "Review verifier rejected by Model-Inversion", {
        reviewId: parsed.reviewId,
        verifierModel: parsed.verifierModel,
        verifierFamily,
        authorModelFamily: bundle.cycle.authorModelFamily,
      });
      return verifyFailure("model_inversion_violation");
    }

    const endOp = coreBridgeService.beginOperation("review.verify_findings");
    let hostOutput: Awaited<ReturnType<ReviewHostCaller["verifyFindingEvidence"]>>;
    try {
      hostOutput = await hostCaller.verifyFindingEvidence({
        workspaceRoot: parsed.workspaceRoot,
        findings: bundle.findings.map(finding => ({
          findingId: finding.findingId,
          filePath: finding.filePath,
          lineStart: finding.lineStart,
          lineEnd: finding.lineEnd,
          evidenceQuote: finding.evidenceQuote,
        })),
      }, {
        hostId: parsed.hostId,
        signal: callOptions?.signal,
      });
    } finally {
      endOp();
    }

    const verification = verifyFinderFindings({
      findings: bundle.findings,
      hostEvidence: hostOutput.results,
      verifierModel: parsed.verifierModel,
      verifierFamily,
    });
    const updated = sqliteRepo.updateFindingVerifications(
      parsed.reviewId,
      verification.verifiedFindings.map(finding => ({
        findingId: finding.findingId,
        verifierStatus: finding.verifierStatus,
        verifierModel: finding.verifierModel ?? parsed.verifierModel,
        verifierReason: finding.verifierReason ?? "verification_unspecified",
      })),
    );
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "review.findings.verified",
      runId: bundle.cycle.runId,
      reviewId: parsed.reviewId,
      nodeId: bundle.cycle.nodeId,
      confirmedBlockersCount: verification.confirmedBlockers.length,
      confirmedMajorsCount: verification.confirmedMajors.length,
      suppressedNoiseCount: verification.suppressedNoiseCount,
      unverifiableCount: verification.unverifiableCount,
    });
    logger.info("verifyFindings", "Review findings verified", {
      reviewId: parsed.reviewId,
      findingCount: updated.length,
      confirmedBlockersCount: verification.confirmedBlockers.length,
      confirmedMajorsCount: verification.confirmedMajors.length,
      noiseSuppressionRatio: verification.noiseSuppressionRatio,
    });
    return {
      ok: true,
      reasonCode: "findings_verified",
      findings: updated,
      confirmedBlockersCount: verification.confirmedBlockers.length,
      confirmedMajorsCount: verification.confirmedMajors.length,
      suppressedNoiseCount: verification.suppressedNoiseCount,
      unverifiableCount: verification.unverifiableCount,
      noiseSuppressionRatio: verification.noiseSuppressionRatio,
    };
  }

  function computeVerdict(input: ReviewComputeVerdictCallInput): ReviewComputeVerdictOutput {
    const parsed = reviewComputeVerdictInputSchema.parse(input);
    const bundle = sqliteRepo.getReviewCycleWithFindings(parsed.reviewId);
    if (bundle === null) {
      return verdictFailure("review_not_found");
    }
    if (bundle.findings.some(finding => finding.verifierStatus === "pending")) {
      logger.warn("computeVerdict", "Review merge verdict refused because findings remain pending", {
        reviewId: bundle.cycle.reviewId,
        pendingCount: bundle.findings.filter(finding => finding.verifierStatus === "pending").length,
      });
      return {
        ok: false,
        reasonCode: "pending_findings_unverified",
        verdict: null,
        cycle: bundle.cycle,
      };
    }
    const stage0Eval = evaluateStage0Receipt(bundle.cycle.stage0Receipt);
    const trunkCarry = evaluateTrunkCarry({
      interveningTrunkChangedPaths: parsed.interveningTrunkChangedPaths,
      ownsPaths: parsed.ownsPaths,
      checkPaths: parsed.checkPaths,
      hadHumanDecision: bundle.cycle.humanDecision !== null,
    });
    const verdict = compileMergeJudgeVerdict({
      reviewId: bundle.cycle.reviewId,
      contractVersion: bundle.cycle.contractVersion,
      contractSha: bundle.cycle.contractSha,
      trunkSha: bundle.cycle.trunkSha,
      candidateTreeSha: bundle.cycle.candidateTreeSha,
      stage0Passed: bundle.cycle.stage0Passed && stage0Eval.passed,
      stage0BlockingReasons: stage0Eval.blockingReasons,
      fixLoopIndex: bundle.cycle.fixLoopIndex,
      riskLevel: parsed.riskLevel,
      verifiedFindings: bundle.findings,
      trunkCarry,
    });
    const updatedCycle = sqliteRepo.updateCycleVerdict({
      reviewId: bundle.cycle.reviewId,
      mergeLane: verdict.lane,
      acceptanceKey: verdict.acceptanceKey,
      trunkCarryEligible: verdict.trunkCarryEligible,
      trunkCarryReason: verdict.trunkCarryReason,
    });
    if (updatedCycle === null) {
      return verdictFailure("review_not_found");
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "review.verdict.computed",
      runId: bundle.cycle.runId,
      reviewId: bundle.cycle.reviewId,
      nodeId: bundle.cycle.nodeId,
      mergeLane: verdict.lane,
      acceptanceKey: verdict.acceptanceKey,
    });
    logger.info("computeVerdict", "Review merge verdict computed", {
      reviewId: bundle.cycle.reviewId,
      mergeLane: verdict.lane,
      trunkCarryEligible: verdict.trunkCarryEligible,
      escalationReasons: verdict.escalationReasons,
    });
    return {
      ok: true,
      reasonCode: "verdict_computed",
      verdict,
      cycle: updatedCycle,
    };
  }

  function submitHumanDecision(
    input: ReviewSubmitHumanDecisionCallInput,
    options?: ReviewCallerOptions,
  ): ReviewSubmitHumanDecisionOutput {
    const parsed = reviewSubmitHumanDecisionInputSchema.parse(input);
    if (options?.caller !== undefined && !trustedHumanDecisionCaller(options.caller)) {
      logger.warn("submitHumanDecision", "Human merge decision rejected for an untrusted caller", {
        reviewId: parsed.reviewId,
        caller: options.caller,
      });
      return humanDecisionFailure("human_decision_caller_forbidden", null);
    }

    const result = sqliteRepo.recordHumanDecisionCas({
      reviewId: parsed.reviewId,
      expectedAcceptanceKey: parsed.expectedAcceptanceKey,
      decision: parsed.decision,
      decidedAt: nowFn(),
    });
    if (!result.ok) {
      return humanDecisionFailure(result.reason, result.cycle);
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "review.human_decision.recorded",
      runId: result.cycle.runId,
      reviewId: result.cycle.reviewId,
      nodeId: result.cycle.nodeId,
      decision: result.cycle.humanDecision,
    });
    logger.info("submitHumanDecision", "Human merge decision recorded", {
      reviewId: result.cycle.reviewId,
      decision: result.cycle.humanDecision,
    });
    return {
      ok: true,
      reasonCode: "decision_recorded",
      cycle: result.cycle,
    };
  }

  function getRunCycles(input: ReviewGetRunCyclesCallInput): ReviewGetRunCyclesOutput {
    const parsed = reviewGetRunCyclesInputSchema.parse(input);
    return {
      runId: parsed.runId,
      cycles: sqliteRepo.listRunReviewCycles(parsed.runId),
    };
  }

  return {
    runStage0,
    planModelInversion,
    submitFindings,
    verifyFindings,
    computeVerdict,
    submitHumanDecision,
    getRunCycles,
  };
}
