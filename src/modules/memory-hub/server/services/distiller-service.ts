import {
  distillerEvaluateCandidateInputSchema,
  distillerGetOverviewInputSchema,
  distillerRecordEventInputSchema,
  distillerRunCycleInputSchema,
  distillerVerifyIdentityManifestInputSchema,
  type CandidateStatus,
  type DistillerEvaluateCandidateCallInput,
  type DistillerEvaluateCandidateInput,
  type DistillerEvaluateCandidateOutput,
  type DistillerGetOverviewCallInput,
  type DistillerGetOverviewOutput,
  type DistillerRecordEventCallInput,
  type DistillerRecordEventInput,
  type DistillerRecordEventOutput,
  type DistillerRunCycleCallInput,
  type DistillerRunCycleOutput,
  type DistillerStopReason,
  type DistillerVerifyIdentityManifestCallInput,
  type DistillerVerifyIdentityManifestOutput,
  type EvolveBlockPruneResult,
  type IdentityManifestCheckResult,
  type PlateauOverPromotionGuard,
  type SkillEvolutionCandidateRecord,
  type WriteEvolveBlockSkillHostOutput,
} from "@/src/contracts/distiller-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  classifyFailureRegime,
  computeSixHourDedupeKey,
  evaluateNamsGroundingGate,
  evaluatePlateauPromotionGate,
  pruneEvolveBlockClaims,
  selectNextOptimizableRegime,
  tightenPlateauGuardOverride,
  verifyIdentityManifestPin,
} from "@/src/modules/memory-hub";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { redactForOutside, redactValueForOutside } from "@/src/shared/redaction";
import type { DistillerHostCaller } from "../repositories/distiller-host-client-repo";
import type { DistillerSqliteRepo } from "../repositories/distiller-sqlite-repo";

export interface DistillerServiceDeps {
  distillerSqliteRepo: DistillerSqliteRepo;
  hostCaller: DistillerHostCaller;
  coreBridgeService: CoreBridgeService;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface DistillerService {
  recordEvent(input: DistillerRecordEventCallInput): DistillerRecordEventOutput;
  evaluateAndPromoteCandidate(
    input: DistillerEvaluateCandidateCallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<DistillerEvaluateCandidateOutput>;
  runRegimeDistillCycle(input: DistillerRunCycleCallInput): DistillerRunCycleOutput;
  verifyIdentityManifest(
    input: DistillerVerifyIdentityManifestCallInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<DistillerVerifyIdentityManifestOutput>;
  getOverview(input: DistillerGetOverviewCallInput): DistillerGetOverviewOutput;
}

interface IdentityPinVerification {
  check: IdentityManifestCheckResult;
  missingPaths: string[];
}

interface Workspace {
  readonly workspaceRoot: string;
  readonly hostId: string;
}

/** The one place that is checked and written. The contract has refused an input that names two. */
function targetWorkspace(input: DistillerEvaluateCandidateInput): Workspace | null {
  if (input.identityPin !== undefined) {
    return { workspaceRoot: input.identityPin.workspaceRoot, hostId: input.identityPin.hostId };
  }
  return input.workspaceRoot === undefined ? null : { workspaceRoot: input.workspaceRoot, hostId: input.hostId ?? "local" };
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return value as Record<string, unknown>;
}

function tightenEvaluateCandidateInputGuard(
  input: DistillerEvaluateCandidateCallInput,
): DistillerEvaluateCandidateCallInput {
  const inputRecord = objectRecord(input);
  const evaluationRecord = objectRecord(inputRecord?.["evaluation"]);
  const guardRecord = objectRecord(evaluationRecord?.["guard"]);
  if (evaluationRecord === null || evaluationRecord["guard"] === undefined || guardRecord === null) {
    return input;
  }
  return {
    ...(inputRecord ?? {}),
    evaluation: {
      ...evaluationRecord,
      guard: {
        ...guardRecord,
        ...tightenPlateauGuardOverride(guardRecord as Partial<PlateauOverPromotionGuard>),
      },
    },
  } as DistillerEvaluateCandidateCallInput;
}

/** Nothing of an event is stored as it came: it quotes chats, logs and reviews. */
function cleanEvent(input: DistillerRecordEventInput): DistillerRecordEventInput {
  const clean = (text: string | null | undefined): string | null => (text === null || text === undefined ? null : redactForOutside(text));
  return {
    ...input,
    summary: redactForOutside(input.summary),
    badExample: clean(input.badExample),
    whyExplanation: clean(input.whyExplanation),
    goodExample: clean(input.goodExample),
    payload: redactValueForOutside(input.payload ?? {}) as Record<string, unknown>,
  };
}

function tightenRunCycleInputGuard(input: DistillerRunCycleCallInput): DistillerRunCycleCallInput {
  const inputRecord = objectRecord(input);
  const guardRecord = objectRecord(inputRecord?.["guard"]);
  if (inputRecord === null || inputRecord["guard"] === undefined || guardRecord === null) {
    return input;
  }
  return {
    ...inputRecord,
    guard: {
      ...guardRecord,
      ...tightenPlateauGuardOverride(guardRecord as Partial<PlateauOverPromotionGuard>),
    },
  } as DistillerRunCycleCallInput;
}

export function createDistillerService(deps: DistillerServiceDeps): DistillerService {
  const logger = deps.logger ?? createLogger("DistillerService");
  const distillerSqliteRepo = deps.distillerSqliteRepo;
  const hostCaller = deps.hostCaller;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());

  function insertCandidate(
    parsed: DistillerEvaluateCandidateInput,
    pruneResult: EvolveBlockPruneResult,
    params: {
      staticGatePassed: boolean;
      status: CandidateStatus;
      rejectionReasons: readonly string[];
      optimizeDelta?: number | null;
      targetRegimeDelta?: number | null;
      confirmDelta?: number | null;
      confirmThreshold?: number;
    },
  ): SkillEvolutionCandidateRecord {
    const candidate = distillerSqliteRepo.insertSkillCandidate({
      poolScope: parsed.poolScope,
      routeKind: parsed.routeKind,
      targetSkillPath: parsed.targetSkillPath,
      targetRegime: parsed.targetRegime,
      seamKind: parsed.seamKind,
      parentCandidateId: parsed.parentCandidateId ?? null,
      evolveBlockMarkdown: pruneResult.prunedBlockMarkdown,
      charCount: pruneResult.totalChars,
      factscore2x2: pruneResult,
      staticGatePassed: params.staticGatePassed,
      optimizeDelta: params.optimizeDelta ?? null,
      targetRegimeDelta: params.targetRegimeDelta ?? null,
      confirmDelta: params.confirmDelta ?? null,
      confirmThreshold: params.confirmThreshold ?? 0.02,
      status: params.status,
      rejectionReasons: params.rejectionReasons,
      nowMs: nowFn(),
    });
    logger.info("insertCandidate", "Skill evolution candidate persisted", {
      candidateId: candidate.candidateId,
      routeKind: candidate.routeKind,
      targetRegime: candidate.targetRegime,
      seamKind: candidate.seamKind,
      status: candidate.status,
      staticGatePassed: candidate.staticGatePassed,
      rejectionReasonCount: candidate.rejectionReasons.length,
    });
    return candidate;
  }

  function rejectedCandidateOutput(
    candidate: SkillEvolutionCandidateRecord,
    output: Pick<
      DistillerEvaluateCandidateOutput,
      "nams" | "stopReason" | "identityCheck" | "skillWrite" | "rejectionReasons"
    >,
  ): DistillerEvaluateCandidateOutput {
    return {
      ok: false,
      status: candidate.status,
      candidate,
      nams: output.nams,
      stopReason: output.stopReason,
      identityCheck: output.identityCheck,
      skillWrite: output.skillWrite,
      rejectionReasons: output.rejectionReasons,
    };
  }

  async function computeIdentityPinVerification(params: Workspace & {
    manifestRelPaths: readonly string[];
    baselineSha256: string;
    baselineFiles: Readonly<Record<string, string>>;
    signal?: AbortSignal;
  }): Promise<IdentityPinVerification> {
    const endOp = coreBridgeService.beginOperation("distiller.identity_manifest");
    try {
      logger.debug("computeIdentityPinVerification", "Computing identity manifest on host", {
        workspaceRoot: params.workspaceRoot,
        hostId: params.hostId,
        manifestPathCount: params.manifestRelPaths.length,
      });
      const hostManifest = await hostCaller.computeIdentityManifestSha(
        {
          workspaceRoot: params.workspaceRoot,
          manifestRelPaths: [...params.manifestRelPaths],
        },
        {
          hostId: params.hostId,
          signal: params.signal,
        },
      );
      const check = verifyIdentityManifestPin({
        baselineSha256: params.baselineSha256,
        currentSha256: hostManifest.manifestSha256,
        baselineFiles: params.baselineFiles,
        currentFiles: hostManifest.fileShas,
      });
      logger.debug("computeIdentityPinVerification", "Identity manifest verification completed", {
        hostId: params.hostId,
        intact: check.intact,
        driftedPathCount: check.driftedPaths.length,
        missingPathCount: hostManifest.missingPaths.length,
      });
      return {
        check,
        missingPaths: [...hostManifest.missingPaths],
      };
    } finally {
      endOp();
    }
  }

  return {
    recordEvent(input: DistillerRecordEventCallInput): DistillerRecordEventOutput {
      const parsed = cleanEvent(distillerRecordEventInputSchema.parse(input));
      try {
        const now = nowFn();
        const regime = classifyFailureRegime({
          sourceKind: parsed.sourceKind,
          failureSignature: parsed.failureSignature,
          defectCategory: parsed.defectCategory,
          summary: parsed.summary,
          explicitRegime: parsed.explicitRegime,
        });
        const dedupeKey = computeSixHourDedupeKey({
          projectId: parsed.projectId,
          routeKind: parsed.routeKind,
          regime,
          sourceKind: parsed.sourceKind,
          signature: parsed.failureSignature ?? parsed.summary,
          timestampMs: now,
        });
        logger.debug("recordEvent", "Recording distiller training event", {
          projectId: parsed.projectId,
          routeKind: parsed.routeKind,
          sourceKind: parsed.sourceKind,
          failureRegime: regime,
          dedupeKey,
        });
        const result = distillerSqliteRepo.recordTrainingEvent({
          projectId: parsed.projectId,
          runId: parsed.runId ?? null,
          routeKind: parsed.routeKind,
          sourceKind: parsed.sourceKind,
          dedupeKey,
          failureRegime: regime,
          summary: parsed.summary,
          badExample: parsed.badExample ?? null,
          whyExplanation: parsed.whyExplanation ?? null,
          goodExample: parsed.goodExample ?? null,
          payload: parsed.payload ?? {},
          nowMs: now,
        });
        if (!result.deduplicated) {
          coreBridgeService.publishRealtime("graph-orchestrator", {
            type: "distiller.event.recorded",
            projectId: parsed.projectId,
            routeKind: parsed.routeKind,
            eventId: result.event.eventId,
            failureRegime: result.event.failureRegime,
          });
        }
        logger.info("recordEvent", "Distiller training event processed", {
          projectId: parsed.projectId,
          routeKind: parsed.routeKind,
          eventId: result.event.eventId,
          failureRegime: result.event.failureRegime,
          deduplicated: result.deduplicated,
        });
        return {
          ok: true,
          deduplicated: result.deduplicated,
          event: result.event,
        };
      } catch (error) {
        logger.error("recordEvent", "Distiller training event recording failed", {
          projectId: parsed.projectId,
          routeKind: parsed.routeKind,
          sourceKind: parsed.sourceKind,
          code: errorCode(error),
        });
        throw error;
      }
    },

    async evaluateAndPromoteCandidate(
      input: DistillerEvaluateCandidateCallInput,
      callOptions?: { signal?: AbortSignal },
    ): Promise<DistillerEvaluateCandidateOutput> {
      const parsed = distillerEvaluateCandidateInputSchema.parse(tightenEvaluateCandidateInputGuard(input));
      const target = targetWorkspace(parsed);
      try {
        logger.debug("evaluateAndPromoteCandidate", "Evaluating skill evolution candidate", {
          poolScope: parsed.poolScope,
          routeKind: parsed.routeKind,
          targetSkillPath: parsed.targetSkillPath,
          targetRegime: parsed.targetRegime,
          seamKind: parsed.seamKind,
          claimCount: parsed.claims.length,
          applyToSkillFile: parsed.applyToSkillFile,
        });
        const pruneResult = pruneEvolveBlockClaims({
          claims: parsed.claims,
          existingBlockHeader: parsed.existingBlockHeader,
        });
        const namsResult = evaluateNamsGroundingGate({
          ...parsed.nams,
          targetSkillPath: parsed.targetSkillPath,
        });
        const staticGatePassed = pruneResult.markersValid
          && pruneResult.withinBudget
          && pruneResult.secretScanClean
          && pruneResult.keptClaimCount > 0;
        logger.debug("evaluateAndPromoteCandidate", "Static EVOLVE-BLOCK gate evaluated", {
          targetSkillPath: parsed.targetSkillPath,
          staticGatePassed,
          markersValid: pruneResult.markersValid,
          withinBudget: pruneResult.withinBudget,
          secretScanClean: pruneResult.secretScanClean,
          keptClaimCount: pruneResult.keptClaimCount,
          totalChars: pruneResult.totalChars,
        });

        if (!staticGatePassed) {
          const rejectionReasons = pruneResult.rejectionReasons.length > 0
            ? [...pruneResult.rejectionReasons]
            : ["no_novel_useful_claims_kept"];
          const candidate = insertCandidate(parsed, pruneResult, {
            staticGatePassed: false,
            status: "static_rejected",
            rejectionReasons,
          });
          logger.warn("evaluateAndPromoteCandidate", "Candidate rejected by the static EVOLVE-BLOCK gate", {
            candidateId: candidate.candidateId,
            targetSkillPath: parsed.targetSkillPath,
            rejectionReasons,
          });
          return rejectedCandidateOutput(candidate, {
            nams: namsResult,
            stopReason: null,
            identityCheck: null,
            skillWrite: null,
            rejectionReasons,
          });
        }

        if (!namsResult.passed || namsResult.withheld) {
          const rejectionReasons = [...namsResult.reasons];
          const candidate = insertCandidate(parsed, pruneResult, {
            staticGatePassed: true,
            status: "withheld_split_required",
            rejectionReasons,
          });
          logger.warn("evaluateAndPromoteCandidate", "Candidate withheld by the NAMS grounding split gate", {
            candidateId: candidate.candidateId,
            targetSkillPath: parsed.targetSkillPath,
            groundingScore: namsResult.groundingScore,
            coverageScore: namsResult.coverageScore,
            stepCount: namsResult.stepCount,
            splitSuggestion: namsResult.splitSuggestion,
          });
          return rejectedCandidateOutput(candidate, {
            nams: namsResult,
            stopReason: null,
            identityCheck: null,
            skillWrite: null,
            rejectionReasons,
          });
        }

        const tightenedEvaluationGuard = tightenPlateauGuardOverride(parsed.evaluation.guard);
        const plateau = evaluatePlateauPromotionGate({
          baselineScore: parsed.evaluation.baselineScore,
          optimizeDelta: parsed.evaluation.optimizeDelta,
          targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
          confirmDelta: parsed.evaluation.confirmDelta,
          promotionsSoFar: parsed.evaluation.promotionsSoFar,
          consecutiveDiscardsForRegime: parsed.evaluation.consecutiveDiscardsForRegime,
          saturatedStreakCount: parsed.evaluation.saturatedStreakCount,
          guard: tightenedEvaluationGuard,
        });
        logger.debug("evaluateAndPromoteCandidate", "Plateau over-promotion gate evaluated", {
          targetSkillPath: parsed.targetSkillPath,
          approved: plateau.approved,
          status: plateau.status,
          stopReason: plateau.stopReason,
          confirmThreshold: plateau.confirmThreshold,
          reasons: plateau.reasons,
        });
        if (!plateau.approved) {
          const rejectionReasons = [...plateau.reasons];
          const candidate = insertCandidate(parsed, pruneResult, {
            staticGatePassed: true,
            status: plateau.status,
            rejectionReasons,
            optimizeDelta: parsed.evaluation.optimizeDelta,
            targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
            confirmDelta: parsed.evaluation.confirmDelta,
            confirmThreshold: plateau.confirmThreshold,
          });
          logger.warn("evaluateAndPromoteCandidate", "Candidate rejected by the plateau promotion gate", {
            candidateId: candidate.candidateId,
            targetSkillPath: parsed.targetSkillPath,
            status: plateau.status,
            stopReason: plateau.stopReason,
            rejectionReasons,
          });
          return rejectedCandidateOutput(candidate, {
            nams: namsResult,
            stopReason: plateau.stopReason,
            identityCheck: null,
            skillWrite: null,
            rejectionReasons,
          });
        }

        let identityCheck: IdentityManifestCheckResult | null = null;
        if (parsed.identityPin !== undefined && target !== null) {
          const identityVerification = await computeIdentityPinVerification({
            ...target,
            manifestRelPaths: parsed.identityPin.manifestRelPaths,
            baselineSha256: parsed.identityPin.baselineSha256,
            baselineFiles: parsed.identityPin.baselineFiles,
            signal: callOptions?.signal,
          });
          identityCheck = identityVerification.check;
          if (!identityCheck.intact || identityVerification.missingPaths.length > 0) {
            const rejectionReasons = [
              "identity_manifest_drift",
              ...identityCheck.driftedPaths,
              ...identityVerification.missingPaths,
            ];
            const candidate = insertCandidate(parsed, pruneResult, {
              staticGatePassed: true,
              status: "static_rejected",
              rejectionReasons,
              optimizeDelta: parsed.evaluation.optimizeDelta,
              targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
              confirmDelta: parsed.evaluation.confirmDelta,
              confirmThreshold: plateau.confirmThreshold,
            });
            logger.warn("evaluateAndPromoteCandidate", "Candidate failed closed because the identity manifest drifted", {
              candidateId: candidate.candidateId,
              targetSkillPath: parsed.targetSkillPath,
              driftedPaths: identityCheck.driftedPaths,
              missingPaths: identityVerification.missingPaths,
            });
            return rejectedCandidateOutput(candidate, {
              nams: namsResult,
              stopReason: null,
              identityCheck,
              skillWrite: null,
              rejectionReasons,
            });
          }
        }

        let skillWrite: WriteEvolveBlockSkillHostOutput | null = null;
        if (parsed.applyToSkillFile === true) {
          if (target === null) {
            const rejectionReasons = ["workspace_root_required_for_skill_write"];
            const candidate = insertCandidate(parsed, pruneResult, {
              staticGatePassed: true,
              status: "static_rejected",
              rejectionReasons,
              optimizeDelta: parsed.evaluation.optimizeDelta,
              targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
              confirmDelta: parsed.evaluation.confirmDelta,
              confirmThreshold: plateau.confirmThreshold,
            });
            logger.warn("evaluateAndPromoteCandidate", "Candidate failed closed because no workspace root was supplied", {
              candidateId: candidate.candidateId,
              targetSkillPath: parsed.targetSkillPath,
            });
            return rejectedCandidateOutput(candidate, {
              nams: namsResult,
              stopReason: null,
              identityCheck,
              skillWrite: null,
              rejectionReasons,
            });
          }

          const endOp = coreBridgeService.beginOperation("distiller.write_skill");
          try {
            logger.debug("evaluateAndPromoteCandidate", "Writing pruned EVOLVE-BLOCK through the host", {
              targetSkillPath: parsed.targetSkillPath,
              ...target,
              blockChars: pruneResult.prunedBlockMarkdown.length,
            });
            skillWrite = await hostCaller.writeEvolveBlockSkill(
              {
                workspaceRoot: target.workspaceRoot,
                skillRelPath: parsed.targetSkillPath,
                newBlockBody: pruneResult.prunedBlockMarkdown,
              },
              {
                hostId: target.hostId,
                signal: callOptions?.signal,
              },
            );
          } finally {
            endOp();
          }

          if (skillWrite.outsideMarkersByteEqual !== true) {
            const rejectionReasons = ["outside_markers_not_byte_equal"];
            const candidate = insertCandidate(parsed, pruneResult, {
              staticGatePassed: true,
              status: "static_rejected",
              rejectionReasons,
              optimizeDelta: parsed.evaluation.optimizeDelta,
              targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
              confirmDelta: parsed.evaluation.confirmDelta,
              confirmThreshold: plateau.confirmThreshold,
            });
            logger.error("evaluateAndPromoteCandidate", "Candidate failed closed because outside-marker bytes differed", {
              candidateId: candidate.candidateId,
              targetSkillPath: parsed.targetSkillPath,
              skillPath: skillWrite.skillPath,
            });
            return rejectedCandidateOutput(candidate, {
              nams: namsResult,
              stopReason: null,
              identityCheck,
              skillWrite,
              rejectionReasons,
            });
          }
        }

        const candidate = insertCandidate(parsed, pruneResult, {
          staticGatePassed: true,
          status: "promoted",
          rejectionReasons: [],
          optimizeDelta: parsed.evaluation.optimizeDelta,
          targetRegimeDelta: parsed.evaluation.targetRegimeDelta,
          confirmDelta: parsed.evaluation.confirmDelta,
          confirmThreshold: plateau.confirmThreshold,
        });
        coreBridgeService.publishRealtime("graph-orchestrator", {
          type: "distiller.candidate.promoted",
          candidateId: candidate.candidateId,
          routeKind: candidate.routeKind,
          targetSkillPath: candidate.targetSkillPath,
          targetRegime: candidate.targetRegime,
          seamKind: candidate.seamKind,
          status: candidate.status,
        });
        logger.info("evaluateAndPromoteCandidate", "Skill evolution candidate promoted", {
          candidateId: candidate.candidateId,
          targetSkillPath: candidate.targetSkillPath,
          targetRegime: candidate.targetRegime,
          skillWritten: skillWrite !== null,
        });
        return {
          ok: true,
          status: "promoted",
          candidate,
          nams: namsResult,
          stopReason: null,
          identityCheck,
          skillWrite,
          rejectionReasons: [],
        };
      } catch (error) {
        logger.error("evaluateAndPromoteCandidate", "Skill evolution candidate evaluation failed", {
          poolScope: parsed.poolScope,
          routeKind: parsed.routeKind,
          targetSkillPath: parsed.targetSkillPath,
          targetRegime: parsed.targetRegime,
          code: errorCode(error),
        });
        throw error;
      }
    },

    runRegimeDistillCycle(input: DistillerRunCycleCallInput): DistillerRunCycleOutput {
      const parsed = distillerRunCycleInputSchema.parse(tightenRunCycleInputGuard(input));
      try {
        logger.debug("runRegimeDistillCycle", "Running regime distill cycle", {
          projectId: parsed.projectId ?? null,
          routeKind: parsed.routeKind,
          baselineScore: parsed.baselineScore,
          promotionsCount: parsed.promotionsCount,
          exhaustedRegimes: parsed.exhaustedRegimes,
        });
        const histogram = distillerSqliteRepo.computeRegimeHistogram({
          projectId: parsed.projectId,
          routeKind: parsed.routeKind,
        });
        const guard = tightenPlateauGuardOverride(parsed.guard);
        const selection = selectNextOptimizableRegime({
          histogram,
          exhaustedRegimes: parsed.exhaustedRegimes,
        });

        let stopReason: DistillerStopReason;
        let namedWall: string;
        if (parsed.baselineScore >= guard.saturatedEvalThreshold && parsed.saturatedStreakCount >= 3) {
          stopReason = "saturated_eval_retired";
          namedWall = "saturated_eval";
        } else if (
          parsed.baselineScore >= guard.highBaselineThreshold
          && parsed.promotionsCount >= guard.maxPromotionsPerDistillRun
        ) {
          stopReason = "plateau_over_promotion_guard";
          namedWall = "plateau_max_promotions_cap";
        } else if (parsed.consecutiveDiscardsForActiveRegime >= guard.maxConsecutiveDiscardsPerRegime) {
          stopReason = "max_consecutive_discards";
          namedWall = selection.nextRegime ?? selection.namedWall;
        } else if (selection.nextRegime === null) {
          stopReason = "no_optimizable_regime_remaining";
          namedWall = selection.namedWall;
        } else {
          stopReason = "promoted_and_complete";
          namedWall = "none";
        }

        const run = distillerSqliteRepo.insertRegimeRun({
          routeKind: parsed.routeKind,
          baselineScore: parsed.baselineScore,
          finalScore: parsed.finalScore ?? parsed.baselineScore,
          histogram,
          exhaustedRegimes: parsed.exhaustedRegimes,
          promotionsCount: parsed.promotionsCount,
          maxPromotionsCap: guard.maxPromotionsPerDistillRun,
          stopReason,
          namedWall,
          nowMs: nowFn(),
        });
        coreBridgeService.publishRealtime("graph-orchestrator", {
          type: "distiller.cycle.completed",
          projectId: parsed.projectId ?? null,
          routeKind: parsed.routeKind,
          distillRunId: run.distillRunId,
          nextRegime: selection.nextRegime,
          stopReason,
          namedWall,
        });
        logger.info("runRegimeDistillCycle", "Regime distill cycle completed", {
          distillRunId: run.distillRunId,
          routeKind: parsed.routeKind,
          nextRegime: selection.nextRegime,
          stopReason,
          namedWall,
          histogram,
        });
        return {
          ok: true,
          nextRegime: selection.nextRegime,
          seamsForNextRegime: [...selection.seams],
          run,
        };
      } catch (error) {
        logger.error("runRegimeDistillCycle", "Regime distill cycle failed", {
          projectId: parsed.projectId ?? null,
          routeKind: parsed.routeKind,
          code: errorCode(error),
        });
        throw error;
      }
    },

    async verifyIdentityManifest(
      input: DistillerVerifyIdentityManifestCallInput,
      callOptions?: { signal?: AbortSignal },
    ): Promise<DistillerVerifyIdentityManifestOutput> {
      const parsed = distillerVerifyIdentityManifestInputSchema.parse(input);
      try {
        const verification = await computeIdentityPinVerification({
          workspaceRoot: parsed.workspaceRoot,
          hostId: parsed.hostId,
          manifestRelPaths: parsed.manifestRelPaths,
          baselineSha256: parsed.baselineSha256,
          baselineFiles: parsed.baselineFiles,
          signal: callOptions?.signal,
        });
        logger.info("verifyIdentityManifest", "Identity manifest verification finished", {
          hostId: parsed.hostId,
          intact: verification.check.intact,
          missingPathCount: verification.missingPaths.length,
        });
        return {
          ok: verification.check.intact && verification.missingPaths.length === 0,
          check: verification.check,
          missingPaths: verification.missingPaths,
        };
      } catch (error) {
        logger.error("verifyIdentityManifest", "Identity manifest verification failed", {
          workspaceRoot: parsed.workspaceRoot,
          hostId: parsed.hostId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    getOverview(input: DistillerGetOverviewCallInput): DistillerGetOverviewOutput {
      const parsed = distillerGetOverviewInputSchema.parse(input);
      try {
        const overview = distillerSqliteRepo.getDistillerOverview(parsed);
        logger.debug("getOverview", "Distiller overview loaded", {
          projectId: parsed.projectId ?? null,
          routeKind: parsed.routeKind ?? null,
          eventCount: overview.events.length,
          candidateCount: overview.candidates.length,
          runCount: overview.runs.length,
        });
        return overview;
      } catch (error) {
        logger.error("getOverview", "Distiller overview loading failed", {
          projectId: parsed.projectId ?? null,
          routeKind: parsed.routeKind ?? null,
          code: errorCode(error),
        });
        throw error;
      }
    },
  };
}
