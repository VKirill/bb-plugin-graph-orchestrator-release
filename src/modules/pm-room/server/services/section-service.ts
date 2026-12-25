import type { LocateSectionsHostInput, LocateSectionsHostOutput, SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { sectionFrom } from "@/src/shared/sections";
import { type NamedPlace, resolveProjectPlace } from "./project-place";

export interface SectionService {
  /** The section a chat, an environment or a folder belongs to. Throws while its machine is silent: nobody else knows. */
  findSection(input: NamedPlace & { projectId: string }): Promise<SectionOrProject>;
}

export function createSectionService(options: {
  coreBridgeService: CoreBridgeService;
  /** `locateSections` of `PmHostClientRepo`. */
  locateSections(input: LocateSectionsHostInput, call: { hostId: string; signal?: AbortSignal }): Promise<LocateSectionsHostOutput>;
  logger?: StructuredLogger;
}): SectionService {
  const { coreBridgeService, locateSections, logger = createLogger("SectionService") } = options;

  return {
    async findSection({ projectId, ...named }) {
      const place = await resolveProjectPlace(coreBridgeService, { projectId, ...named });
      if (!place.found) {
        logger.debug("findSection", "No folder, so only what holds for the whole project", { projectId, problem: place.problem });
        return sectionFrom(projectId, null, null);
      }
      const { sections } = await locateSections(
        { folders: [place.workspaceRoot] }, { hostId: place.hostId, ...(named.signal === undefined ? {} : { signal: named.signal }) });
      return sectionFrom(projectId, place.hostId, sections[0] ?? null);
    },
  };
}
