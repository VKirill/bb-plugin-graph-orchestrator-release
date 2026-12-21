import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";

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
