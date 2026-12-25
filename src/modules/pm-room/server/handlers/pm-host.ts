import type { LocateSectionsHostInput, LocateSectionsHostOutput } from "@/src/contracts/section-schemas";
import { sectionPlaceOf } from "@/src/shared/repository-around";

export interface PmHostHandlers {
  locateSections(input: LocateSectionsHostInput): Promise<LocateSectionsHostOutput>;
}

export function createPmHostHandlers(): PmHostHandlers {
  return {
    async locateSections({ folders }) {
      return { sections: folders.map(sectionPlaceOf) };
    },
  };
}
