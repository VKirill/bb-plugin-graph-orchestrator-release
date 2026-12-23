import { useId, useMemo, useState } from "react";
import { useBbContext } from "@get-bb/plugin-sdk/app";
import type { ScreenTarget } from "./composer-target";
import { type KnownProject, useKnownProjects } from "./projects";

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
