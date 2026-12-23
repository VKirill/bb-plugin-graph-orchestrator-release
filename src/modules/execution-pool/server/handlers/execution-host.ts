import type { CheckArchitectureHostInput, CheckArchitectureHostOutput } from "@/src/contracts/architecture-schemas";
import { checkArchitectureOnHost } from "../repositories/architecture-host-repo";
import type {
  ProbeWorkerProcessHostCallInput,
  ProbeWorkerProcessHostOutput,
  RunZeroLeakWorkerHostCallInput,
  RunZeroLeakWorkerHostOutput,
} from "@/src/contracts/execution-schemas";
import type {
  CreateRunWorkspaceHostInput,
  CreateRunWorkspaceHostOutput,
  InspectRunSourceHostInput,
  InspectRunSourceHostOutput,
  RemoveRunWorkspaceHostInput,
  RemoveRunWorkspaceHostOutput,
  RestoreReviewedFilesHostInput,
  RestoreReviewedFilesHostOutput,
  WriteReviewChangeHostInput,
  WriteReviewChangeHostOutput,
  AddRunPassportHostInput,
  AddRunPassportHostOutput,
  FindRevertedRunsHostInput,
  FindRevertedRunsHostOutput,
  LivePageAnswer,
  ReadLivePageHostInput,
  SplitCommitByCardsHostInput,
  SplitCommitByCardsHostOutput,
  TakeOutTaskFilesHostInput,
  TakeOutTaskFilesHostOutput,
  OpenReadingCopyHostInput,
  OpenReadingCopyHostOutput,
  WriteRunPlanHostInput,
  WriteRunPlanHostOutput,
} from "@/src/contracts/run-workspace-schemas";
import type { InspectCarefulPathsHostInput, InspectCarefulPathsHostOutput } from "@/src/contracts/careful-places-schemas";
import type { InspectProjectChecksHostInput, InspectProjectChecksHostOutput } from "@/src/contracts/project-checks-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import {
  probeWorkerProcessOnHost,
  runZeroLeakWorkerOnHost,
} from "../repositories/execution-host-repo";
import {
  createRunWorkspaceOnHost,
  inspectRunSourceOnHost,
  removeRunWorkspaceOnHost,
  restoreReviewedFilesOnHost,
  writeReviewChangeOnHost,
  addRunPassportOnHost,
  splitCommitByCardsOnHost,
  takeOutTaskFilesOnHost,
  openReadingCopyOnHost,
  writeRunPlanOnHost,
} from "../repositories/run-workspace-host-repo";
import { inspectCarefulPathsOnHost, inspectProjectChecksOnHost } from "../repositories/project-checks-host-repo";
import { findRevertedRunsOnHost } from "../repositories/run-reverts-host-repo";
import { readLivePageOnHost } from "../repositories/live-page-host-repo";

export interface ExecutionHostHandlerOptions {
  logger?: StructuredLogger;
}

export interface ExecutionHostHandlerContext {
  signal?: AbortSignal;
}

export interface ExecutionHostHandlers {
  runZeroLeakWorker(
    input: RunZeroLeakWorkerHostCallInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<RunZeroLeakWorkerHostOutput>;
  probeWorkerProcess(
    input: ProbeWorkerProcessHostCallInput,
  ): Promise<ProbeWorkerProcessHostOutput>;
  inspectRunSource(
    input: InspectRunSourceHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<InspectRunSourceHostOutput>;
  createRunWorkspace(
    input: CreateRunWorkspaceHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<CreateRunWorkspaceHostOutput>;
  removeRunWorkspace(
    input: RemoveRunWorkspaceHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<RemoveRunWorkspaceHostOutput>;
  restoreReviewedFiles(
    input: RestoreReviewedFilesHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<RestoreReviewedFilesHostOutput>;
  writeReviewChange(
    input: WriteReviewChangeHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<WriteReviewChangeHostOutput>;
  checkArchitecture(input: CheckArchitectureHostInput, context?: ExecutionHostHandlerContext): Promise<CheckArchitectureHostOutput>;
  inspectProjectChecks(input: InspectProjectChecksHostInput, context?: ExecutionHostHandlerContext): Promise<InspectProjectChecksHostOutput>;
  inspectCarefulPaths(input: InspectCarefulPathsHostInput, context?: ExecutionHostHandlerContext): Promise<InspectCarefulPathsHostOutput>;
  openReadingCopy(
    input: OpenReadingCopyHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<OpenReadingCopyHostOutput>;
  writeRunPlan(
    input: WriteRunPlanHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<WriteRunPlanHostOutput>;
  addRunPassport(
    input: AddRunPassportHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<AddRunPassportHostOutput>;
  findRevertedRuns(
    input: FindRevertedRunsHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<FindRevertedRunsHostOutput>;
  readLivePage(
    input: ReadLivePageHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<LivePageAnswer>;
  splitCommitByCards(
    input: SplitCommitByCardsHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<SplitCommitByCardsHostOutput>;
  takeOutTaskFiles(
    input: TakeOutTaskFilesHostInput,
    context?: ExecutionHostHandlerContext,
  ): Promise<TakeOutTaskFilesHostOutput>;
}

export function createExecutionHostHandlers(
  options?: ExecutionHostHandlerOptions,
): ExecutionHostHandlers {
  return {
    async runZeroLeakWorker(input, context) {
      return runZeroLeakWorkerOnHost(input, {
        logger: options?.logger,
        signal: context?.signal,
      });
    },
    async probeWorkerProcess(input) {
      return probeWorkerProcessOnHost(input, { logger: options?.logger });
    },
    async inspectRunSource(input, context) {
      return inspectRunSourceOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async createRunWorkspace(input, context) {
      return createRunWorkspaceOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async removeRunWorkspace(input, context) {
      return removeRunWorkspaceOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async restoreReviewedFiles(input, context) {
      return restoreReviewedFilesOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async writeReviewChange(input, context) {
      return writeReviewChangeOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async checkArchitecture(input, context) {
      return checkArchitectureOnHost(input, { signal: context?.signal });
    },
    async inspectProjectChecks(input, context) {
      return inspectProjectChecksOnHost(input, { signal: context?.signal });
    },
    async inspectCarefulPaths(input, context) {
      return inspectCarefulPathsOnHost(input, { signal: context?.signal });
    },
    async openReadingCopy(input, context) {
      return openReadingCopyOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async writeRunPlan(input, context) {
      return writeRunPlanOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async addRunPassport(input, context) {
      return addRunPassportOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async findRevertedRuns(input, context) {
      return findRevertedRunsOnHost(input, { signal: context?.signal });
    },
    async readLivePage(input, context) {
      return readLivePageOnHost(input, { signal: context?.signal });
    },
    async splitCommitByCards(input, context) {
      return splitCommitByCardsOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
    async takeOutTaskFiles(input, context) {
      return takeOutTaskFilesOnHost(input, { logger: options?.logger, signal: context?.signal });
    },
  };
}
