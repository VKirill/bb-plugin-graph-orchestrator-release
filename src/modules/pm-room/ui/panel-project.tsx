import { useId, useState } from "react";
import { experimental_FileLink as FileLink } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import { inFolder } from "@/src/shared/sections";
import type { ScreenTarget } from "./composer-target";
import { Fold, PanelGroup } from "./panel-parts";
import { usePlanItem } from "./plan-item";
import { AboutProject } from "./project-card";
import { ProjectFacts, SetupSteps, SeveralProjects } from "./project-facts";
import { CONNECTION_WORDS, type ProjectPassport, setupOf } from "./project-passport";
import { NEXT_STEP_PROMPT } from "../models/ready-requests";
import { projectName, useKnownProjects } from "./projects";
import { toDoOf } from "./to-do";
import { ToDoList } from "./to-do-list";

interface Writes {
  promptAvailable: boolean;
  onPrompt(text: string, options?: { autoSubmit?: boolean }): void;
}

function joinHostFile(workspaceRoot: string, relPath: string): string {
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  // Notes of a folder inside a repository may lie at the top of it: "../../.orchestrator/wiki/ROADMAP.md".
  const parts = relPath.split(/[\\/]+/).filter((part) => part !== "");
  const levelsUp = parts.filter((part) => part === "..").length;
  const folder = root.split(separator);
  return [...folder.slice(0, folder.length - levelsUp), ...parts.slice(levelsUp)].join(separator);
}

/** The notes themselves, for whoever wants to read them. */
function ProjectFiles({ connected, hostId, workspaceRoot, wikiPaths }: PmGetProjectPassportOutput): React.JSX.Element | null {
  if (!connected || hostId === null || workspaceRoot === null) return null;
  const files = [["Карта проекта", wikiPaths.productMap], ["Устройство кода", wikiPaths.architecture], ["План", wikiPaths.roadmap], ["Идеи", wikiPaths.ideas]] as const;
  return (
    <div className="go-sidebar-file-chips" role="group" aria-label="Файлы проекта">
      {files.map(([label, relPath]) => (
        <FileLink key={label} target={{ kind: "host", hostId, path: joinHostFile(workspaceRoot, relPath) }} className="go-sidebar-file-chip">{label}</FileLink>
      ))}
    </div>
  );
}

const OtherFacts = ({ passport }: { passport: PmGetProjectPassportOutput }): React.JSX.Element => (
  <><ProjectFacts passport={passport} structureAction={null} /><ProjectFiles {...passport} /></>
);

function NewToDo({ target, passport, refresh }: { target: ScreenTarget; passport: PmGetProjectPassportOutput | null; refresh(): Promise<void> }): React.JSX.Element {
  const id = useId();
  const { draft, isOpen, change, save } = usePlanItem(target, passport, refresh);
  return (
    <div className="go-sidebar-form">
      {draft.notice !== "" ? <p className="go-sidebar-notice" role="status">{draft.notice}</p> : null}
      {draft.error !== "" ? <div className="go-sidebar-error" role="alert">{draft.error}</div> : null}
      <label htmlFor={id + "-title"}>Название</label>
      <input
        id={id + "-title"} type="text" value={draft.title} disabled={!isOpen} autoComplete="off" placeholder="Коротко и по делу"
        onChange={(event) => change({ title: event.target.value })}
      />
      <label htmlFor={id + "-summary"}>Суть</label>
      <textarea
        id={id + "-summary"} rows={2} value={draft.summary} disabled={!isOpen} placeholder="Зачем это нужно и что должно получиться"
        onChange={(event) => change({ summary: event.target.value })}
      />
      <label htmlFor={id + "-kind"}>Что это</label>
      <select id={id + "-kind"} value={draft.kind} disabled={!isOpen} onChange={(event) => change({ kind: event.target.value as "idea" | "milestone" })}>
        <option value="idea">Идея</option>
        <option value="milestone">Этап плана</option>
      </select>
      <button type="button" className="go-sidebar-primary-btn" disabled={!isOpen || draft.isSaving} onClick={save}>
        {draft.isSaving ? "Сохраняем…" : draft.kind === "idea" ? "Сохранить идею" : "Сохранить этап"}
      </button>
    </div>
  );
}

function ToDoGroup({ target, reading, promptAvailable, onPrompt }: Writes & { target: ScreenTarget; reading: ProjectPassport }): React.JSX.Element {
  const { data: passport, refresh } = reading;
  const [isAdding, setIsAdding] = useState(false);
  const { ahead, done } = passport === null ? { ahead: [], done: [] } : toDoOf(passport);
  return (
    <PanelGroup
      title="Список дел"
      side={<button type="button" aria-expanded={isAdding} onClick={() => setIsAdding(!isAdding)}>{isAdding ? "скрыть" : "+ добавить"}</button>}
    >
      <div className="go-panel-card">
        {isAdding ? <NewToDo target={target} passport={passport} refresh={refresh} /> : null}
        {passport === null ? (reading.error === "" ? <p className="go-sidebar-muted">Загружаем список…</p> : null)
          : ahead.length > 0 ? null : (
            <p className="go-sidebar-muted">{done.length > 0 ? "Всё из списка сделано." : "Список пока пуст. Добавьте первую идею или спросите агента."}</p>
          )}
        <ToDoList items={ahead} promptAvailable={promptAvailable} onPrompt={onPrompt} />
        {done.length === 0 ? null : (
          <details className="go-run-stop-remarks"><summary>Уже сделано: {done.length}</summary><ul>{done.map((title) => <li key={title}>{title}</li>)}</ul></details>
        )}
        <button type="button" className="go-sidebar-small-btn" disabled={!promptAvailable || reading.connection !== "connected"} onClick={() => onPrompt(inFolder(NEXT_STEP_PROMPT, passport?.workspaceRoot ?? null))}>
          Что лучше сделать дальше?
        </button>
      </div>
    </PanelGroup>
  );
}

/** What this project is, whether it is ready to be worked on, and what is still to be done. */
export function ProjectTab({ target, reading, promptAvailable, onPrompt }: Writes & { target: ScreenTarget; reading: ProjectPassport }): React.JSX.Element {
  const { data: passport, connection, error, problem, refresh } = reading;
  const name = projectName(useKnownProjects(), target.projectId);
  const folder = passport?.workspaceRoot?.split(/[\\/]/).filter((part) => part !== "").at(-1) ?? null;
  const isKnown = connection === "connected" || connection === "not-connected";
  const setup = setupOf(connection);
  return (
    <div className="go-panel-tab">
      <div className="go-panel-card">
        <header className="go-panel-title"><strong>{folder ?? name}</strong><small>{CONNECTION_WORDS[connection].toLowerCase()}</small></header>
        {folder === null || folder === name ? null : <p className="go-sidebar-muted">{name} / {folder}</p>}
        {[error, problem].filter((text) => text !== "").map((text) => <div key={text} className="go-sidebar-error" role="alert">{text}</div>)}
        {connection === "several-projects" && passport !== null ? <SeveralProjects names={passport.projectsInside} />
          : connection === "unknown" ? <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Проверить ещё раз</button> : (
            <button
              type="button" className={connection === "connected" ? "go-sidebar-small-btn" : "go-sidebar-primary-btn"} disabled={!promptAvailable || !isKnown}
              onClick={() => onPrompt(inFolder(setup.prompt, passport?.workspaceRoot ?? null), { autoSubmit: true })}
            >
              {isKnown ? setup.label : CONNECTION_WORDS[connection]}
            </button>
          )}
        {promptAvailable ? null : <p className="go-sidebar-muted">Откройте чат, к которому относится эта панель: кнопки пишут в его поле ввода.</p>}
      </div>
      {passport?.connected !== true || connection === "several-projects" ? null : (
        <>
          {connection !== "connected" ? <p className="go-sidebar-muted">Агент сам изучит проект и настроит всё нужное. От вас понадобятся два-три простых ответа.</p> : (
            <SetupSteps
              passport={passport} refresh={refresh} buttonClass="go-sidebar-small-btn"
              onAsk={promptAvailable ? (prompt) => onPrompt(inFolder(prompt, passport.workspaceRoot)) : null}
            />
          )}
          <AboutProject
            passport={passport} reading={reading} buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn"
            onAsk={promptAvailable ? (prompt, options) => onPrompt(inFolder(prompt, passport.workspaceRoot), options) : null}
          >
            {connection === "connected" ? <Fold title="Подробнее">{() => <OtherFacts passport={passport} />}</Fold>
              // Before the setup the folder has to be in sight: the button above is about it.
              : <OtherFacts passport={passport} />}
          </AboutProject>
        </>
      )}
      {connection === "several-projects" ? null : <ToDoGroup target={target} reading={reading} promptAvailable={promptAvailable} onPrompt={onPrompt} />}
    </div>
  );
}
