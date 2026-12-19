import type {
  RunStage0ScratchMergeHostCallInput,
  RunStage0ScratchMergeHostOutput,
  VerifyFindingEvidenceHostCallInput,
  VerifyFindingEvidenceHostOutput,
} from "@/src/contracts/review-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import {
  runStage0ScratchMergeOnHost,
  verifyFindingEvidenceOnHost,
} from "../repositories/review-host-repo";

export interface ReviewHostHandlerOptions {
  logger?: StructuredLogger;
}

export interface ReviewHostHandlerContext {
  signal?: AbortSignal;
}

export interface ReviewHostHandlers {
  runStage0ScratchMerge(
    input: RunStage0ScratchMergeHostCallInput,
    context?: ReviewHostHandlerContext,
  ): Promise<RunStage0ScratchMergeHostOutput>;
  verifyFindingEvidence(
    input: VerifyFindingEvidenceHostCallInput,
  ): Promise<VerifyFindingEvidenceHostOutput>;
}

export function createReviewHostHandlers(
  options?: ReviewHostHandlerOptions,
): ReviewHostHandlers {
  return {
    async runStage0ScratchMerge(input, context) {
      return runStage0ScratchMergeOnHost(input, {
        logger: options?.logger,
        signal: context?.signal,
      });
    },
    async verifyFindingEvidence(input) {
      return verifyFindingEvidenceOnHost(input, { logger: options?.logger });
    },
  };
}
