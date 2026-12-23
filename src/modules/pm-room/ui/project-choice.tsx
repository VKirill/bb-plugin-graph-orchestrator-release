import { useCallback, useId, useMemo, useState } from "react";
import { useBbContext, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import type { ConnectedSection } from "@/src/contracts/section-schemas";
import { keyOfSection } from "@/src/shared/sections";
import type { ScreenTarget } from "./composer-target";
import { type KnownProject, useKnownProjects } from "./projects";
import { useTargetData } from "./target-data";

export interface ChosenProject {
  target: ScreenTarget | null;
  offered: readonly KnownProject[];
  choose(projectId: string | null): void;
}

/** The project a page is about: the one of BB's page until another one is chosen. BB finds its folder and machine. */
export function useChosenProject(): ChosenProject {
  const page = useBbContext();
  const projects = useKnownProjects();
  const [chosen, choose] = useState<string | null | undefined>(undefined);
  const projectId = chosen === undefined ? page.projectId : chosen;
  // The chat of the page says something about its own project only.
  const threadId = projectId === page.projectId ? page.threadId : null;
  const target = useMemo<ScreenTarget | null>(() => (projectId === null ? null : {
    projectId, threadId, environmentId: null, sectionFolderId: null, workspaceRoot: null, hostId: null,
  }), [projectId, threadId]);
  // The project of the page is offered also when BB does not name it.
  const offered = page.projectId === null || projects.some(({ id }) => id === page.projectId)
    ? projects : [...projects, { id: page.projectId, name: page.projectId }];
  return { target, offered, choose };
}

export function ProjectChoice({ project, everyProject }: {
  project: ChosenProject;
  /** What choosing no project means. Without it a project has to be chosen. */
  everyProject?: string;
}): React.JSX.Element | null {
  const id = useId();
  const { target, offered, choose } = project;
  if (offered.length === 0) return null;
  return (
    <div className="go-field">
      <label htmlFor={id}>Проект</label>
      <select id={id} value={target?.projectId ?? ""} onChange={(event) => choose(event.target.value || null)}>
        {everyProject !== undefined ? <option value="">{everyProject}</option>
          : target === null ? <option value="" disabled>Выберите проект</option> : null}
        {offered.map(({ id: projectId, name }) => <option key={projectId} value={projectId}>{name}</option>)}
      </select>
    </div>
  );
}

export interface ChosenSection {
  /** The project, or the section of it that was chosen. */
  target: ScreenTarget | null;
  offered: readonly ConnectedSection[];
  choose(section: ConnectedSection): void;
}

/** One project of BB may hold many sections that are set up. Until one is chosen, BB says which one the page is about. */
export function useChosenSection(project: ScreenTarget | null): ChosenSection {
  const rpc = useRpc<typeof rpcContract>();
  const projectId = project?.projectId ?? null;
  // Without the list the page works as in a project with one section, so a failed reading needs no words.
  const { data, refresh } = useTargetData("sections", projectId, () => rpc.call("pmListConnectedSections", { projectId: projectId! }), "Не удалось загрузить разделы проекта");
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { kind?: unknown } | null)?.kind === "project-onboarded") void refresh();
  }, [refresh]));
  const [chosen, setChosen] = useState<{ projectId: string; section: ConnectedSection } | null>(null);
  const section = chosen !== null && chosen.projectId === projectId ? chosen.section : null;
  const target = useMemo<ScreenTarget | null>(() => (project === null || section === null ? project : {
    projectId: project.projectId, threadId: null, environmentId: null, sectionFolderId: null, workspaceRoot: section.folder, hostId: section.hostId,
  }), [project, section]);
  return { target, offered: data ?? [], choose: (next) => { if (projectId !== null) setChosen({ projectId, section: next }); } };
}

export function SectionChoice({ section, passport }: { section: ChosenSection; passport: PmGetProjectPassportOutput | null }): React.JSX.Element | null {
  const id = useId();
  const { target, offered, choose } = section;
  const folder = target?.workspaceRoot ?? passport?.workspaceRoot ?? null;
  const hostId = target?.hostId ?? passport?.hostId ?? null;
  const shown = folder === null || hostId === null ? "" : keyOfSection({ hostId, folder });
  const isShownOffered = offered.some((entry) => keyOfSection(entry) === shown);
  if (offered.length === 0 || (offered.length === 1 && isShownOffered)) return null;
  return (
    <div className="go-field">
      <label htmlFor={id}>Раздел</label>
      <select
        id={id} value={isShownOffered ? shown : ""}
        onChange={(event) => { const next = offered.find((entry) => keyOfSection(entry) === event.target.value); if (next !== undefined) choose(next); }}
      >
        {isShownOffered ? null : <option value="" disabled>Выберите раздел</option>}
        {offered.map((entry) => <option key={keyOfSection(entry)} value={keyOfSection(entry)}>{entry.name}</option>)}
      </select>
    </div>
  );
}
