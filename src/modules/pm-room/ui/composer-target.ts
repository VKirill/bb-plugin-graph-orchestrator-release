import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput, PmWorkspaceTarget } from "@/src/contracts/pm-schemas";

export interface ExtractedComposerWorkspaceTarget {
  projectId: string | null;
  threadId: string | null;
  environmentId: string | null;
  sectionFolderId: string | null;
  workspaceRoot: string | null;
  hostId: string | null;
}

function cleanString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Extracts project, thread, environment, section folder, and host/path hints
 * from BB's active composer scope + selection (including project-folders sections
 * selected on the New Thread screen before any thread exists).
 */
export function extractComposerWorkspaceTarget(params: {
  composer: Pick<PluginComposerApi, "scope" | "selection"> | null | undefined;
  projectId?: string | null;
  threadId?: string | null;
}): ExtractedComposerWorkspaceTarget {
  const scope = params.composer?.scope;
  const selection = params.composer?.selection ?? null;
  const projectId =
    cleanString(selection?.projectId) ??
    cleanString(scope?.projectId) ??
    cleanString(params.projectId);
  const threadId = cleanString(params.threadId);

  let environmentId: string | null =
    scope !== undefined && "environmentId" in scope ? cleanString(scope.environmentId) : null;
  let sectionFolderId: string | null = null;
  let workspaceRoot: string | null = null;
  let hostId: string | null = null;

  const env = selection?.environment;
  if (env !== undefined && env !== null) {
    if (env.type === "reuse") {
      environmentId = environmentId ?? cleanString(env.environmentId);
    } else if (env.type === "host") {
      hostId = cleanString(env.hostId);
      if (env.workspace.type === "unmanaged") {
        workspaceRoot = cleanString(env.workspace.path);
      }
    } else if (env.type === "provider") {
      if (env.machine?.type === "existing") {
        hostId = cleanString(env.machine.hostId);
      }
      const inputs = asObject(env.inputs);
      if (inputs !== null) {
        workspaceRoot = cleanString(inputs["path"]) ?? cleanString(inputs["workspacePath"]);
        sectionFolderId = cleanString(inputs["folderId"]) ?? cleanString(inputs["sectionId"]);
      }
    }
  }

  return {
    projectId,
    threadId,
    environmentId,
    sectionFolderId,
    workspaceRoot,
    hostId,
  };
}

/** Project, chat, environment and machine that belong together. A screen has one of these or none. */
export type ScreenTarget = Readonly<ExtractedComposerWorkspaceTarget> & { readonly projectId: string };

type ComposerPlace = Pick<PluginComposerApi, "scope" | "selection">;
interface ScreenIdentity { projectId: string | null; threadId: string | null }

/** Whether this message field is the one of the chat or the new-chat page that a screen is about. */
export function composerBelongsTo(screen: ScreenIdentity, composer: ComposerPlace | null | undefined): boolean {
  if (composer === null || composer === undefined) return false;
  const { scope } = composer;
  if (screen.threadId !== null) return scope.kind === "thread" && scope.threadId === screen.threadId;
  if (scope.kind !== "new-thread") return false;
  return screen.projectId === null || (composer.selection?.projectId ?? scope.projectId) === screen.projectId;
}

/** What a message field knows about environment and machine counts only when the field belongs to the screen. */
export function targetOfScreen(screen: ScreenIdentity, composer: ComposerPlace | null | undefined): ScreenTarget | null {
  const known = extractComposerWorkspaceTarget({ composer: composerBelongsTo(screen, composer) ? composer : null });
  const projectId = cleanString(screen.projectId) ?? known.projectId;
  return projectId === null ? null : { ...known, projectId, threadId: cleanString(screen.threadId) };
}

/** The target of a surface inside a message field: the field alone says which chat it is. */
export function targetOfComposer(composer: ComposerPlace, projectOfPage: string | null): ScreenTarget | null {
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const { projectId, ...known } = extractComposerWorkspaceTarget({ composer, projectId: projectOfPage, threadId });
  return projectId === null ? null : { ...known, projectId };
}

export function keyOfTarget(target: ScreenTarget | null): string | null {
  return target === null ? null : JSON.stringify([
    target.projectId, target.threadId, target.environmentId, target.sectionFolderId, target.workspaceRoot, target.hostId,
  ]);
}

/** How a target goes into a call. Folder and machine found by the passport of the same target complete it. */
export function placeOfTarget(
  target: ScreenTarget,
  passport?: Pick<PmGetProjectPassportOutput, "workspaceRoot" | "hostId"> | null,
): PmWorkspaceTarget {
  const workspaceRoot = cleanString(passport?.workspaceRoot) ?? target.workspaceRoot;
  const hostId = cleanString(passport?.hostId) ?? target.hostId;
  return {
    projectId: target.projectId,
    ...(target.threadId === null ? {} : { threadId: target.threadId }),
    ...(target.environmentId === null ? {} : { environmentId: target.environmentId }),
    ...(target.sectionFolderId === null ? {} : { sectionFolderId: target.sectionFolderId }),
    ...(workspaceRoot === null ? {} : { workspaceRoot }),
    ...(hostId === null ? {} : { hostId }),
  };
}
