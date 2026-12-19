import type {
  TddFailFirstHostInput,
  TddFailFirstHostOutput,
  WriteSpecArtifactsHostInput,
  WriteSpecArtifactsHostOutput,
} from "@/src/contracts/spec-schemas";
import type { StructuredLogger } from "@/src/shared/logger";
import {
  runTddFailFirstOnHost,
  writeSpecArtifactsOnHost,
} from "../repositories/spec-host-repo";

export interface SpecHostHandlerOptions {
  logger?: StructuredLogger;
}

export interface SpecHostHandlerContext {
  signal?: AbortSignal;
}

export interface SpecHostHandlers {
  writeSpecArtifacts(input: WriteSpecArtifactsHostInput): Promise<WriteSpecArtifactsHostOutput>;
  runTddFailFirst(
    input: TddFailFirstHostInput,
    context?: SpecHostHandlerContext,
  ): Promise<TddFailFirstHostOutput>;
}

export function createSpecHostHandlers(options?: SpecHostHandlerOptions): SpecHostHandlers {
  return {
    async writeSpecArtifacts(input) {
      return writeSpecArtifactsOnHost(input, { logger: options?.logger });
    },
    async runTddFailFirst(input, context) {
      return runTddFailFirstOnHost(input, {
        logger: options?.logger,
        signal: context?.signal,
      });
    },
  };
}
