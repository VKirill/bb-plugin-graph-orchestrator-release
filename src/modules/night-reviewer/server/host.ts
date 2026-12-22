import type {
  ProbeNightReviewModelHostCallInput,
  ProbeNightReviewModelHostOutput,
  RunNightReviewModelHostCallInput,
  RunNightReviewModelHostOutput,
} from "@/src/contracts/host";
import {
  probeNightReviewModelOnHost,
  runNightReviewModelOnHost,
  type NightModelHostRepoOptions,
} from "./repositories/night-model-host-repo";

export {
  probeNightReviewModelOnHost,
  projectNightReviewModelEnv,
  resolveNightReviewClaudeExecutable,
  runNightReviewModelOnHost,
  type NightModelExecutable,
  type NightModelHostRepoOptions,
} from "./repositories/night-model-host-repo";

export type NightReviewerHostHandlerOptions = NightModelHostRepoOptions;

export interface NightReviewerHostHandlerContext {
  signal?: AbortSignal;
}

export interface NightReviewerHostHandlers {
  runNightReviewModel(
    input: RunNightReviewModelHostCallInput,
    context?: NightReviewerHostHandlerContext,
  ): Promise<RunNightReviewModelHostOutput>;
  probeNightReviewModel(
    input: ProbeNightReviewModelHostCallInput,
    context?: NightReviewerHostHandlerContext,
  ): Promise<ProbeNightReviewModelHostOutput>;
}

function withContextSignal(
  options: NightReviewerHostHandlerOptions | undefined,
  context: NightReviewerHostHandlerContext | undefined,
): NightReviewerHostHandlerOptions | undefined {
  if (context?.signal === undefined) {
    return options;
  }
  return { ...options, signal: context.signal };
}

export function createNightReviewerHostHandlers(
  options?: NightReviewerHostHandlerOptions,
): NightReviewerHostHandlers {
  return {
    async runNightReviewModel(input, context) {
      return runNightReviewModelOnHost(input, withContextSignal(options, context));
    },
    async probeNightReviewModel(input, context) {
      return probeNightReviewModelOnHost(input, withContextSignal(options, context));
    },
  };
}
