import type {
  ProbeWorkerProcessHostCallInput,
  ProbeWorkerProcessHostOutput,
  RunZeroLeakWorkerHostCallInput,
  RunZeroLeakWorkerHostOutput,
} from "@/src/contracts/execution-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import {
  probeWorkerProcessOnHost,
  runZeroLeakWorkerOnHost,
} from "../repositories/execution-host-repo";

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
  };
}
