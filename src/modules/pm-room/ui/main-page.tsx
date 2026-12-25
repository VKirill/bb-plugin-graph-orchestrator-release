import { useEffect, useRef, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { V2RunRecord } from "@/src/contracts/v2-schemas";
import { V2RunCardView } from "./graph-orch-directive-card";
import { MAIN_PAGE, type MainPagePlace, placeInMainPage, subPathOf } from "./main-page-links";
import { type KnownProject, projectName, useKnownProjects } from "./projects";
import { STAGE_WORDS, stateWordsOf, waitsForRelease } from "./run-words";
import { useV2Runs } from "./runs";

const FINISHED_SHOWN = 20;

const when = (timestamp: number): string =>
  new Date(timestamp).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function RunRows(props: {
  title: string;
  runs: readonly V2RunRecord[];
  projects: readonly KnownProject[];
  chosen: string | null;
  onChoose(runId: string): void;
}): React.JSX.Element | null {
  if (props.runs.length === 0) return null;
  return (
    <section className="go-runs-group" aria-label={props.title}>
      <h2 className="go-section-title">{props.title}</h2>
      <ul>
        {props.runs.map((run) => (
          <li key={run.runId}>
            <button
              type="button"
              className="go-runs-row"
              aria-current={run.runId === props.chosen ? "true" : undefined}
              onClick={() => props.onChoose(run.runId)}
            >
              <strong>{run.title}</strong>
              <span className={"go-runs-status go-runs-status-" + run.status}>{stateWordsOf(run)}</span>
              <span className="go-runs-facts">
                {projectName(props.projects, run.projectId)}
                {run.completedAt === null ? " · " + STAGE_WORDS[run.stage] : ""} · {when(run.completedAt ?? run.updatedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function MainPage({ subPath }: PluginNavPanelProps): React.JSX.Element {
  const navigate = useBbNavigate();
  const place = placeInMainPage(subPath);
  const chosen = place.runId ?? null;
  const open = (next: MainPagePlace): void => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf(next) });
  const { data, error, loading, refresh } = useV2Runs(null);
  const projects = useKnownProjects();
  const [showsAll, setShowsAll] = useState(false);
  const detail = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const shownRun = chosen === null ? null : detail.current;
    const page = shownRun?.closest(".go-root");
    if (shownRun && page && shownRun.getBoundingClientRect().top < page.getBoundingClientRect().top) {
      shownRun.scrollIntoView({ block: "start" });
    }
  }, [chosen]);

  const runs = data ?? [];
  const waiting = runs.filter((run) => run.status === "awaiting_human");
  const toRelease = runs.filter((run) => waitsForRelease(run));
  const active = runs.filter((run) => run.status === "running" || run.status === "paused");
  const ended = runs.filter((run) => (run.status === "completed" && !waitsForRelease(run)) || run.status === "failed" || run.status === "closed");
  const shownEnded = showsAll ? ended : ended.slice(0, FINISHED_SHOWN);
  const isLoading = data === null && loading;
  const isEmpty = data !== null && runs.length === 0;
  const group = { projects, chosen, onChoose: (runId: string) => open({ tab: "runs", runId }) };

  return (
    <div className="go-root">
      <header className="go-header">
        <div>
          <h1 className="go-title">Граф-оркестратор</h1>
          <p className="go-subtitle">4-шаговая разработка: план → код и тесты → проверка → доставка.</p>
        </div>
      </header>
      <div className={chosen === null ? "go-runs" : "go-runs go-runs-chosen"}>
        <div className="go-runs-list">
          {error === "" ? null : (
            <div className="go-error" role="alert">
              {error}{" "}
              <button type="button" className="go-btn" disabled={loading} onClick={() => void refresh()}>Загрузить ещё раз</button>
            </div>
          )}
          {isLoading ? <p className="go-loading">Загружаем работы…</p> : null}
          {isEmpty ? (
            <div className="go-card">
              <h2 className="go-section-title">Работ пока нет</h2>
              <p className="go-muted">Напишите в чате проекта, что нужно сделать, и агент запустит 4-шаговую разработку.</p>
            </div>
          ) : null}
          <RunRows {...group} title="Ждут вас" runs={waiting} />
          <RunRows {...group} title="Осталось выложить" runs={toRelease} />
          <RunRows {...group} title="Идут сейчас" runs={active} />
          <RunRows {...group} title="Законченные" runs={shownEnded} />
          {shownEnded.length < ended.length ? (
            <button type="button" className="go-btn" onClick={() => setShowsAll(true)}>Показать ещё {ended.length - shownEnded.length}</button>
          ) : null}
        </div>
        <div className="go-runs-detail" ref={detail}>
          {chosen === null ? (isEmpty ? null : <p className="go-muted">Выберите работу, чтобы увидеть этапы и управление.</p>) : (
            <>
              <button type="button" className="go-btn go-runs-back" onClick={() => open({ tab: "runs" })}>← Все работы</button>
              <V2RunCardView key={chosen} runId={chosen} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
