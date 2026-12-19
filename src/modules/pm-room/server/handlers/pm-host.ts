import type {
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
} from "@/src/contracts/pm-schemas";
import {
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "../repositories/repo-grounding-host-repo";

export interface PmHostHandlers {
  inspectRepoGrounding(input: InspectRepoGroundingHostInput): Promise<InspectRepoGroundingHostOutput>;
  writePmPlanningArtifacts(
    input: WritePmPlanningArtifactsHostInput,
  ): Promise<WritePmPlanningArtifactsHostOutput>;
}

export function createPmHostHandlers(): PmHostHandlers {
  return {
    async inspectRepoGrounding(input) {
      return inspectRepoGroundingOnHost(input);
    },
    async writePmPlanningArtifacts(input) {
      return writePmPlanningArtifactsOnHost(input);
    },
  };
}
