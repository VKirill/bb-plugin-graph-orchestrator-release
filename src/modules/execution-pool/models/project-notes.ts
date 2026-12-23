import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";

/**
 * The folder that holds what is written about a project. Most projects keep these notes out of git, so the copy a run
 * works in does not have them; the folder it was made from does.
 */
export function notesFolderOf({ runWorkspace, workspaceRoot }: Pick<HandoffPipelineRecord, "runWorkspace" | "workspaceRoot">): string | null {
  return runWorkspace?.mode === "own" ? runWorkspace.sourcePath ?? workspaceRoot : workspaceRoot;
}
