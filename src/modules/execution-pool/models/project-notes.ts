import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { sectionFrom } from "@/src/shared/sections";

/**
 * The folder that holds what is written about a project. Most projects keep these notes out of git, so the copy a run
 * works in does not have them; the folder it was made from does.
 */
export function notesFolderOf({ runWorkspace, workspaceRoot }: Pick<HandoffPipelineRecord, "runWorkspace" | "workspaceRoot">): string | null {
  return runWorkspace?.mode === "own" ? runWorkspace.sourcePath ?? workspaceRoot : workspaceRoot;
}

type RunWithPlace = Pick<HandoffPipelineRecord, "projectId" | "hostId" | "section" | "runWorkspace" | "workspaceRoot">;

/** Whose settings and memory a run follows. One from before v1.22.0 follows those of the folder it was started in. */
export function sectionOfRun(run: RunWithPlace): SectionOrProject {
  const folder = notesFolderOf(run);
  return sectionFrom(run.projectId, run.hostId, run.section ?? (folder === null ? null : { folder, top: null }));
}

/** What one section has to know about the other runs of its project of BB. */
export interface RunsBySection {
  /** Runs of other sections. One that nobody could trace to a folder is none of them. */
  elsewhere: string[];
  /** When the first run of this section came to its end. Null when none has. */
  firstEndedHereAt: number | null;
}
