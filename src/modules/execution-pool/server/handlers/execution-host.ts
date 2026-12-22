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
} from "@/src/contracts/run-workspace-schemas";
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
} from "../repositories/run-workspace-host-repo";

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
  };
}
