import type {
  InspectProjectRulesHostInput,
  InspectProjectRulesHostOutput,
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
} from "@/src/contracts/pm-schemas";
import { inspectProjectRulesOnHost } from "../repositories/project-rules-host-repo";
import {
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "../repositories/repo-grounding-host-repo";

export interface PmHostHandlers {
  inspectRepoGrounding(input: InspectRepoGroundingHostInput): Promise<InspectRepoGroundingHostOutput>;
  inspectProjectRules(input: InspectProjectRulesHostInput, context?: { signal?: AbortSignal }): Promise<InspectProjectRulesHostOutput>;
  writePmPlanningArtifacts(
    input: WritePmPlanningArtifactsHostInput,
  ): Promise<WritePmPlanningArtifactsHostOutput>;
}

export function createPmHostHandlers(): PmHostHandlers {
  return {
    async inspectRepoGrounding(input) {
      return inspectRepoGroundingOnHost(input);
    },
    async inspectProjectRules(input, context) {
      return inspectProjectRulesOnHost(input, { signal: context?.signal });
    },
    async writePmPlanningArtifacts(input) {
      return writePmPlanningArtifactsOnHost(input);
    },
  };
}
