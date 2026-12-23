import { type Section, sectionSchema, type WholeProject } from "@/src/contracts/section-schemas";

/** A section as its machine would name it. */
export const sectionAt = (folder: string, projectId = "P", hostId = "host", top: string | null = null): Section => sectionSchema.parse({ projectId, hostId, folder, top });
export const wholeProject = (projectId = "P"): WholeProject => ({ projectId, hostId: null, folder: null });
