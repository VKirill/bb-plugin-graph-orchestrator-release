import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { comparableFolder } from "@/src/shared/sections";

/** What a caller names of the place it wants. Any part may be missing. */
export interface NamedPlace {
  projectId?: string;
  threadId?: string | null;
  environmentId?: string;
  sectionFolderId?: string;
  workspaceRoot?: string | null;
  hostId?: string | null;
  signal?: AbortSignal;
}

export interface FoundPlace {
  found: true;
  workspaceRoot: string;
  hostId: string;
}

/** Folder and machine come from one source, or there is no place and a sentence that says why. */
export type ProjectPlace = FoundPlace | { found: false; problem: string };

interface KnownPlace {
  workspaceRoot: string;
  hostId: string;
}

function text(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function holds(outer: string, inner: string): boolean {
  return comparableFolder(inner) === comparableFolder(outer) || comparableFolder(inner).startsWith(comparableFolder(outer) + "/");
}

function missing(problem: string): ProjectPlace {
  return { found: false, problem };
}

/**
 * Finds where a project lives. A source either gives the whole place or nothing: the folder of one source is never joined
 * with the machine of another. What the caller names itself is a condition. A guess is allowed only where nothing was named.
 */
export async function resolveProjectPlace(coreBridgeService: CoreBridgeService, input: NamedPlace): Promise<ProjectPlace> {
  const folder = text(input.workspaceRoot);
  const hostId = text(input.hostId);
  const environmentId = text(input.environmentId);
  const sectionFolderId = text(input.sectionFolderId);
  const threadId = text(input.threadId);
  const { projectId, signal } = input;

  const known = (source: { workspacePath?: string | null; hostId?: string | null } | null | undefined): KnownPlace | null => {
    const workspaceRoot = text(source?.workspacePath);
    const host = text(source?.hostId);
    return workspaceRoot === null || host === null ? null : { workspaceRoot, hostId: host };
  };
  const fits = (place: KnownPlace): boolean =>
    (hostId === null || hostId === place.hostId) && (folder === null || holds(place.workspaceRoot, folder));
  const taken = (place: KnownPlace): ProjectPlace => ({ found: true, workspaceRoot: folder ?? place.workspaceRoot, hostId: place.hostId });
  const ofOtherProject = (owner: string | null | undefined): boolean =>
    projectId !== undefined && typeof owner === "string" && owner !== projectId;

  if (environmentId !== null) {
    const environment = await coreBridgeService.resolveEnvironmentWorkspace?.({ environmentId, signal }).catch(() => null);
    const place = known(environment);
    if (place === null) {
      return missing("BB does not know environment " + environmentId + " or its folder. Name another environment, or only the project.");
    }
    if (ofOtherProject(environment?.projectId)) {
      return missing("Environment " + environmentId + " belongs to project " + String(environment?.projectId) + ", not to " + String(projectId) + ".");
    }
    if (!fits(place)) {
      return missing("Environment " + environmentId + " is " + place.workspaceRoot + " on machine " + place.hostId + ", but " +
        [folder, hostId].filter((part) => part !== null).join(" on machine ") + " was named with it. Name only one of them.");
    }
    return taken(place);
  }

  if (folder !== null && hostId !== null) {
    return taken({ workspaceRoot: folder, hostId });
  }

  if (sectionFolderId !== null && projectId !== undefined) {
    const place = known(await coreBridgeService.resolveProjectWorkspace?.({
      projectId, sectionFolderId, ...(hostId === null ? {} : { hostId }), signal,
    }).catch(() => null));
    // The folder of another section would be the wrong one, so there is no fallback.
    return place === null || !fits(place)
      ? missing("The folder of section " + sectionFolderId + " could not be found" + (hostId === null ? "." : " on machine " + hostId + "."))
      : taken(place);
  }

  if (threadId !== null) {
    const chat = await coreBridgeService.resolveThreadWorkspace({ threadId, signal });
    if (chat.isUnanswered === true) {
      return missing("BB did not say in which folder chat " + threadId + " works, and no other one was taken instead. Try again, or name the folder and its machine.");
    }
    if (!ofOtherProject(chat.projectId)) {
      const place = known(chat);
      if (place === null && text(chat.environmentId) !== null && folder === null) {
        return missing("The folder of this chat (environment " + String(chat.environmentId) +
          ") cannot be found. Name the folder and its machine, or work from a chat whose folder exists.");
      }
      if (place !== null && fits(place)) {
        return taken(place);
      }
    }
  }

  if (projectId !== undefined) {
    const remembered = await coreBridgeService
      .kvGet<{ workspaceRoot?: string; hostId?: string }>("pm_onboarded_workspace:" + projectId)
      .catch(() => undefined);
    const onboarded = known({ workspacePath: remembered?.workspaceRoot, hostId: remembered?.hostId });
    if (onboarded !== null && fits(onboarded)) {
      return taken(onboarded);
    }
    const located = folder === null
      ? await coreBridgeService.resolveProjectWorkspace?.({ projectId, ...(hostId === null ? {} : { hostId }), signal }).catch(() => null)
      : await coreBridgeService.locateProjectFolder?.({ projectId, folder, hostId }).catch(() => null);
    const place = known(located);
    if (place !== null && fits(place)) {
      return taken(place);
    }
  }

  // Outside of tests the host client refuses this machine and says that one has to be named.
  return folder === null
    ? missing("No folder is bound to the project or the chat" + (hostId === null ? "." : " on machine " + hostId + "."))
    : { found: true, workspaceRoot: folder, hostId: "local" };
}
