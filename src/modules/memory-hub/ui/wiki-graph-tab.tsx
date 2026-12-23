import { useCallback, useId, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { MemoryEpisodeRecord, MemorySearchOutput, WikiNodeRecord } from "@/src/contracts/memory-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import {
  type KnownProject,
  plural,
  ProjectChoice,
  projectName,
  type ScreenTarget,
  useAction,
  useChosenProject,
  useKnownProjects,
  useProjectPassport,
  useTargetData,
} from "@/src/modules/pm-room/ui";

const NOTE_STATE_WORDS: Record<WikiNodeRecord["driftStatus"], string> = {
  fresh: "свежая",
  stale_sha: "устарела: файлы проекта изменились",
  stale_ttl: "устарела: давно не проверяли",
  superseded: "заменена новой",
  missing_grounding: "не на что опереться: файлов больше нет",
  retracted: "отозвана",
};
const NOTE_KIND_WORDS: Record<WikiNodeRecord["entityType"], string> = {
  project: "о проекте",
  module: "о части проекта",
  decision: "решение",
  adr: "решение",
  skill: "навык",
  pitfall: "чего избегать",
  metric: "показатель",
};
const AUTHOR_WORDS: Record<WikiNodeRecord["provenance"]["authorKind"], string> = {
  pm: "ИИ-менеджер",
  worker: "агент, который делал работу",
  distiller: "ночной разбор",
  human: "человек",
  scout: "агент, который изучал проект",
  synthesizer: "агент, который сводил отчёты",
};
const OUTCOME_WORDS: Record<MemoryEpisodeRecord["outcome"], string> = {
  pass: "получилось",
  fail: "не получилось",
  rework: "пришлось переделывать",
  aborted: "остановлено",
};
const SNIPPET_CHARS = 240;

const day = (timestamp: number): string => new Date(timestamp).toLocaleDateString("ru-RU");

/** The part of a note around the words that were looked for. The whole note can be opened above. */
function snippetOf(markdown: string, query: string): string {
  const text = markdown.replace(/\s+/g, " ").trim();
  if (text.length <= SNIPPET_CHARS) return text;
  const found = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()));
  const start = Math.max(0, found - 80);
  return (start > 0 ? "…" : "") + text.slice(start, start + SNIPPET_CHARS) + (start + SNIPPET_CHARS < text.length ? "…" : "");
}

function Note({ note }: { note: WikiNodeRecord }): React.JSX.Element {
  const { provenance } = note;
  return (
    <li className="go-wiki-node">
      <div className="go-node-head">
        <strong>{note.title}</strong>
        <span className={"go-badge go-drift-badge-" + note.driftStatus}>{NOTE_STATE_WORDS[note.driftStatus]}</span>
      </div>
      <details className="go-wiki-body-drawer">
        <summary>Прочитать</summary>
        <pre className="go-mono go-wiki-body">{note.bodyMarkdown}</pre>
      </details>
      <details className="go-provenance-drawer">
        <summary>Подробности</summary>
        <p className="go-kv">Файл: <code className="go-mono">{note.relPath}</code></p>
        <p className="go-kv">О чём: {NOTE_KIND_WORDS[note.entityType]}{note.scopePaths.length === 0 ? "" : ", " + note.scopePaths.join(", ")}</p>
        <p className="go-kv">Автор: {AUTHOR_WORDS[provenance.authorKind]}, {day(provenance.fetchedAt)}</p>
      </details>
    </li>
  );
}

function ProjectNotes({ target }: { target: ScreenTarget }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const { projectId } = target;
  const passport = useProjectPassport(target);
  const reading = useTargetData("notes", projectId, () => rpc.call("memoryListWiki", { projectId, freshOnly: false }), "Не удалось загрузить заметки");
  const { refresh, write } = reading;
  const action = useAction(projectId, "Не удалось перечитать заметки");
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { kind?: unknown } | null)?.kind === "project-onboarded") void refresh();
  }, [refresh]));

  const workspaceRoot = passport.data?.workspaceRoot ?? null;
  const hostId = passport.data?.hostId ?? null;
  const isPlaced = workspaceRoot !== null && hostId !== null;
  const notes = reading.data ?? [];

  const readAgain = (): void => {
    void action.run("sync", async () => {
      if (!isPlaced) return { ok: false, error: "Папка проекта не найдена, поэтому перечитать заметки нельзя." };
      const result = await write(() => rpc.call("memorySyncWiki", { projectId, workspaceRoot, hostId }), ({ wikiNodes }) => wikiNodes);
      const unread = result.parseErrors.map(({ relPath, message }) => relPath + " (" + message + ")");
      return unread.length === 0
        ? { ok: true, notice: "Прочитано: " + plural(result.totalPages, "заметка", "заметки", "заметок") + "." }
        : { ok: false, error: "Часть файлов прочитать не удалось: " + unread.join("; ") };
    });
  };

  return (
    <section className="go-card" aria-label="Заметки проекта">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Заметки проекта</h3>
          <p className="go-muted">Их читают агенты перед работой. Они лежат в папке проекта, в .orchestrator/wiki/.</p>
        </div>
        <button type="button" className="go-btn" disabled={!isPlaced || action.busy !== null} onClick={readAgain}>
          {action.busy !== null ? "Читаем…" : "Перечитать из папки"}
        </button>
      </div>
      {[reading.error, passport.error, action.error].filter((text) => text !== "").map((text) => (
        <div key={text} className="go-error" role="alert">{text}</div>
      ))}
      {action.notice === "" ? null : <p className="go-save-notice" role="status">{action.notice}</p>}
      {passport.data !== null && !isPlaced ? (
        <p className="go-muted">Папку проекта сейчас не найти. Здесь то, что прочитали раньше.</p>
      ) : null}
      {reading.data === null && reading.loading ? <p className="go-loading">Загружаем заметки…</p> : null}
      {reading.data !== null && notes.length === 0 ? (
        <p className="go-empty">
          Заметок пока нет. Они появятся, когда вы подключите проект на вкладке «Проект и предложения».
        </p>
      ) : null}
      {notes.length === 0 ? null : <ul className="go-wiki-list">{notes.map((note) => <Note key={note.canonicalId} note={note} />)}</ul>}
    </section>
  );
}

function SearchResults(props: { found: MemorySearchOutput; query: string; projects: readonly KnownProject[]; namesProject: boolean }): React.JSX.Element {
  const { episodes, wikiNodes } = props.found;
  const projectOf = (projectId: string): string => (props.namesProject ? projectName(props.projects, projectId) + " · " : "");
  if (episodes.length === 0 && wikiNodes.length === 0) {
    // Works are found by whole words, names also by a part of them.
    const names = [...new Set(props.found.entities.map(({ canonicalName }) => canonicalName))].filter((name) => name.toLowerCase() !== props.query.toLowerCase());
    return (
      <p className="go-empty">
        {names.length === 0 ? "Ничего не нашлось." : "Работ и заметок не нашлось. Похожие названия в памяти: " + names.join(", ") + ". Поищите по полному названию."}
      </p>
    );
  }
  return (
    <div className="go-search-results" aria-live="polite">
      {episodes.length === 0 ? null : (
        <section aria-label="Прошлые работы">
          <h4 className="go-section-title">Прошлые работы</h4>
          <ul className="go-episode-list">
            {episodes.map((episode) => (
              <li key={episode.episodeId} className="go-episode">
                <div className="go-node-head">
                  <span className={"go-badge go-badge-outcome-" + episode.outcome}>{OUTCOME_WORDS[episode.outcome]}</span>
                  <span className="go-muted">{projectOf(episode.projectId)}{day(episode.createdAt)}</span>
                </div>
                <p>{episode.summary}</p>
                {episode.deadEnds.length === 0 ? null : <p className="go-muted">Не сработало: {episode.deadEnds.join("; ")}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {wikiNodes.length === 0 ? null : (
        <section aria-label="Найденные заметки">
          <h4 className="go-section-title">Заметки</h4>
          <ul className="go-wiki-list">
            {wikiNodes.map((note) => (
              <li key={note.projectId + " " + note.canonicalId} className="go-wiki-node">
                <div className="go-node-head">
                  <strong>{note.title}</strong>
                  <span className="go-muted">{projectOf(note.projectId)}{NOTE_STATE_WORDS[note.driftStatus]}</span>
                </div>
                <p>{snippetOf(note.bodyMarkdown, props.query)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function MemorySearch({ projectId, projects }: { projectId: string | null; projects: readonly KnownProject[] }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const [query, setQuery] = useState("");
  const [everywhere, setEverywhere] = useState(false);
  /** What was asked for. Typing alone asks nothing. */
  const [asked, setAsked] = useState<string | null>(null);
  const inProject = everywhere ? null : projectId;
  const reading = useTargetData(
    "found in memory", asked === null ? null : JSON.stringify([asked, inProject]),
    () => rpc.call("memorySearch", {
      query: asked ?? "", stackTags: [], includeStaleWiki: true, limit: 20, ...(inProject === null ? {} : { projectId: inProject }),
    }),
    "Не удалось поискать в памяти",
  );
  const { refresh } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { kind?: unknown } | null)?.kind === "memory-episode-recorded") void refresh();
  }, [refresh]));
  return (
    <section className="go-card" aria-label="Поиск по памяти">
      <h3 className="go-section-title">Поиск по памяти</h3>
      <p className="go-muted">Чем закончились прошлые работы, что в них не сработало и что об этом записано.</p>
      <form
        className="go-controls-form" role="search"
        onSubmit={(event) => {
          event.preventDefault();
          const next = query.trim();
          if (next === "") return;
          if (next === asked) void refresh();
          else setAsked(next);
        }}
      >
        <div className="go-field">
          <label htmlFor={id + "-query"}>Что найти</label>
          <input id={id + "-query"} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
        </div>
        {projectId === null ? null : (
          <div className="go-checkbox-row">
            <input id={id + "-everywhere"} type="checkbox" checked={everywhere} onChange={(event) => setEverywhere(event.target.checked)} />
            <label htmlFor={id + "-everywhere"}>Искать во всех проектах</label>
          </div>
        )}
        <div className="go-action-row">
          <button type="submit" className="go-btn go-btn-primary" disabled={query.trim() === ""}>Найти</button>
        </div>
      </form>
      {reading.error === "" ? null : <div className="go-error" role="alert">{reading.error}</div>}
      {reading.loading && reading.data === null ? <p className="go-loading">Ищем…</p> : null}
      {reading.data === null || asked === null ? null : (
        <SearchResults found={reading.data} query={asked} projects={projects} namesProject={inProject === null} />
      )}
    </section>
  );
}

/** What the orchestrator remembers. It works on the project of the page, or on the one that is chosen here. */
export function WikiGraphTab(): React.JSX.Element {
  const projects = useKnownProjects();
  const id = useId();
  const project = useChosenProject();
  const { target } = project;
  return (
    <section className="go-memory-hub" aria-labelledby={id + "-title"}>
      <header className="go-memory-header">
        <h2 id={id + "-title"} className="go-card-title">Память</h2>
        <p className="go-muted">Что оркестратор знает о проекте и чему научился на прошлых работах.</p>
        <ProjectChoice project={project} />
      </header>
      {target === null ? (
        <section className="go-card" aria-label="Заметки проекта">
          <h3 className="go-section-title">Заметки проекта</h3>
          <p className="go-empty">
            {project.offered.length === 0 ? "BB сейчас не называет проектов. Откройте любой чат проекта и вернитесь сюда." : "Выберите проект, чтобы увидеть его заметки."}
          </p>
        </section>
      ) : <ProjectNotes target={target} />}
      <MemorySearch projectId={target?.projectId ?? null} projects={projects} />
    </section>
  );
}
