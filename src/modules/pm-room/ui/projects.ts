import { experimental_useSidebarThreads } from "@get-bb/plugin-sdk/app";

export interface KnownProject {
  id: string;
  name: string;
}

/** The projects of BB by name. Empty where this BB does not hand them over; the ID then has to do. */
export function useKnownProjects(): readonly KnownProject[] {
  try {
    // Only the projects are of use here, so BB need not collect every chat.
    return experimental_useSidebarThreads({ experimental_paginateActive: true, limit: 1 }).projects;
  } catch {
    return [];
  }
}

export function projectName(projects: readonly KnownProject[], projectId: string): string {
  return projects.find(({ id }) => id === projectId)?.name ?? projectId;
}
