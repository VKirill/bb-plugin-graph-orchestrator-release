import { type Section, type SectionOrProject, type SectionPlace, sectionSchema } from "@/src/contracts/section-schemas";

/** One spelling for one folder. Only on Windows do slashes and the case of letters say nothing: elsewhere `a\b` is one name. */
export function comparableFolder(folder: string): string {
  const isOfWindows = /^(?:[a-z]:|\\\\)/i.test(folder);
  return (isOfWindows ? folder.replace(/\\/g, "/").toLowerCase() : folder).replace(/\/+$/, "");
}

/** `place` is what the machine answered when it was asked which section a folder belongs to. */
export function sectionFrom(projectId: string, hostId: string | null, place: SectionPlace | null): SectionOrProject {
  return hostId === null || place === null ? { projectId, hostId: null, folder: null } : sectionSchema.parse({ projectId, hostId, ...place });
}

/** The section at the top of the repository around this one, and the way from there: "apps/bot". Null when there is none above. */
export function topAbove(section: SectionOrProject): { top: Section; way: string } | null {
  if (section.folder === null || section.top === null) return null;
  return {
    top: sectionSchema.parse({ ...section, folder: section.top, top: null }),
    way: comparableFolder(section.folder).slice(comparableFolder(section.top).length + 1),
  };
}

/** The section and the one at the top of the repository around it, whose rules hold here too. None for a whole project of BB. */
export function sectionsAround(section: SectionOrProject): Section[] {
  const above = topAbove(section);
  return section.folder === null ? [] : [section, ...(above === null ? [] : [above.top])];
}

/** The same folder on the same machine, whichever project of BB it was opened from. */
export const keyOfSection = ({ hostId, folder }: Pick<Section, "hostId" | "folder">): string => hostId + ":" + comparableFolder(folder);

/** A project of BB may hold several repositories, so a ready text for a chat names the one it is about. The owner sees it before it is sent. */
export const inFolder = (prompt: string, folder: string | null): string => folder === null ? prompt : prompt + "\n\nПапка проекта: " + folder;
