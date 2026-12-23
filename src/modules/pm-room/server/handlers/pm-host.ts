import type {
  InspectProjectRulesHostInput,
  InspectProjectRulesHostOutput,
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
} from "@/src/contracts/pm-schemas";
import type { FindConnectedHostInput, FindConnectedHostOutput, LocateSectionsHostInput, LocateSectionsHostOutput } from "@/src/contracts/section-schemas";
import { sectionPlaceOf } from "@/src/shared/repository-around";
import { inspectProjectRulesOnHost } from "../repositories/project-rules-host-repo";
import {
  findConnectedOnHost,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "../repositories/repo-grounding-host-repo";

export interface PmHostHandlers {
  locateSections(input: LocateSectionsHostInput): Promise<LocateSectionsHostOutput>;
  findConnected(input: FindConnectedHostInput): Promise<FindConnectedHostOutput>;
  inspectRepoGrounding(input: InspectRepoGroundingHostInput): Promise<InspectRepoGroundingHostOutput>;
  inspectProjectRules(input: InspectProjectRulesHostInput, context?: { signal?: AbortSignal }): Promise<InspectProjectRulesHostOutput>;
  writePmPlanningArtifacts(
    input: WritePmPlanningArtifactsHostInput,
  ): Promise<WritePmPlanningArtifactsHostOutput>;
}

export function createPmHostHandlers(): PmHostHandlers {
  return {
    async locateSections({ folders }) {
      return { sections: folders.map(sectionPlaceOf) };
    },
    async findConnected(input) {
      return findConnectedOnHost(input);
    },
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
