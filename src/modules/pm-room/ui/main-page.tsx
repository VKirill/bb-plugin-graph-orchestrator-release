import { useEffect, useId, useRef, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { bigPlanOfRun, PlansOnPage, useEveryBigPlan } from "@/src/modules/big-plan/ui";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import { SleepDistillerTab, WikiGraphTab } from "@/src/modules/memory-hub/ui";
import { type MainPagePlace, MAIN_PAGE, placeInMainPage, subPathOf } from "./main-page-links";
import { PmWorldModelTab } from "./pm-world-model-tab";
import { type KnownProject, projectName, useKnownProjects } from "./projects";
import { STAGE_WORDS, stateWordsOf } from "./run-words";
import { waitsForRelease } from "./run-controls";
import { isForgotten, useEveryRun } from "./runs";
import { type Tab, TabBar } from "./tab-bar";

const TABS: readonly Tab<MainPagePlace["tab"]>[] = [
  { id: "runs", label: "Работы" },
  { id: "project", label: "Проект и предложения" },
  { id: "memory", label: "Память" },
  { id: "night", label: "Ночной разбор" },
];
const FINISHED_SHOWN = 20;

const when = (timestamp: number): string =>
  new Date(timestamp).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function RunRows(props: {
  /** Without one the rows stand under a heading of their own already. */
  title: string | null;
  runs: readonly HandoffPipelineRecord[];
  projects: readonly KnownProject[];
  chosen: string | null;
  onChoose(runId: string): void;
}): React.JSX.Element | null {
  if (props.runs.length === 0) return null;
  return (
    <section className="go-runs-group" aria-label={props.title ?? undefined}>
      {props.title === null ? null : <h2 className="go-section-title">{props.title}</h2>}
      <ul>
        {props.runs.map((run) => (
          <li key={run.runId}>
            <button
              type="button" className="go-runs-row" aria-current={run.runId === props.chosen ? "true" : undefined}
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

function RunsTab({ chosen, onOpen }: { chosen: string | null; onOpen(place: MainPagePlace): void }): React.JSX.Element {
  const reading = useEveryRun();
  const everyPlan = useEveryBigPlan();
  const projects = useKnownProjects();
  const [showsAll, setShowsAll] = useState(false);
  // Until the plans are known nobody can say which runs are theirs, and a run that jumps to another place is hard to follow.
  const isLoading = (reading.data === null && reading.loading) || (everyPlan.data === null && everyPlan.loading);
  const plans = everyPlan.data ?? [];
  const every = isLoading || reading.data === null ? { open: [], finished: [], isCut: false } : reading.data;
  const isLoose = (run: HandoffPipelineRecord): boolean => bigPlanOfRun(run, plans) === null;
  const { isCut } = every;
  const unfinished = every.open.filter(isLoose);
  const now = Date.now();
  const open = unfinished.filter((run) => !isForgotten(run, now));
  const forgotten = unfinished.filter((run) => isForgotten(run, now));
  // The last run of a plan too: what a plan has finished must not wait out of sight, inside something that has ended.
  const toRelease = every.finished.filter((run) => waitsForRelease(run) && !isForgotten(run, now));
  const isEnded = (run: HandoffPipelineRecord): boolean => !toRelease.includes(run);
  const ended = every.finished.filter((run) => isLoose(run) && isEnded(run));
  const shown = showsAll ? ended : ended.slice(0, FINISHED_SHOWN);
  const group = { projects, chosen, onChoose: (runId: string) => onOpen({ tab: "runs", runId }) };
  const isEmpty = !isLoading && reading.data !== null && plans.length + unfinished.length + every.finished.length === 0;
  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // List and run scroll together, so a run chosen far down the list would open with its beginning out of sight.
    const shownRun = chosen === null ? null : detail.current;
    const page = shownRun?.closest(".go-root");
    if (shownRun && page && shownRun.getBoundingClientRect().top < page.getBoundingClientRect().top) shownRun.scrollIntoView({ block: "start" });
  }, [chosen]);
  return (
    <div className={chosen === null ? "go-runs" : "go-runs go-runs-chosen"}>
      <div className="go-runs-list">
        {[everyPlan, reading].filter(({ error }) => error !== "").map(({ error, loading, refresh }) => (
          <div key={error} className="go-error" role="alert">
            {error}{" "}
            <button type="button" className="go-btn" disabled={loading} onClick={() => void refresh()}>Загрузить ещё раз</button>
          </div>
        ))}
        {isLoading ? <p className="go-loading">Загружаем работы…</p> : null}
        {isEmpty ? (
          <div className="go-card">
            <h2 className="go-section-title">Работ пока нет</h2>
            <p className="go-muted">
              Напишите в чате проекта, что нужно сделать. Граф-оркестратор разберёт задачу и начнёт работу, а здесь будет видно, как она идёт.
              Если он уже предложил варианты, одобрите один из них.
            </p>
            <button type="button" className="go-btn go-btn-primary" onClick={() => onOpen({ tab: "project" })}>Посмотреть предложения</button>
          </div>
        ) : null}
        {isLoading ? null : (
          <PlansOnPage
            plans={plans} refresh={everyPlan.refresh} nameOfProject={(projectId) => projectName(projects, projectId)}
            runsOf={(plan) => {
              const runs = [...every.open, ...every.finished.filter(isEnded)].filter((run) => bigPlanOfRun(run, plans) === plan);
              return { count: runs.length, holdsChosen: runs.some(({ runId }) => runId === chosen), rows: <RunRows {...group} title={null} runs={runs} /> };
            }}
          />
        )}
        <RunRows {...group} title="Ждут вас" runs={open.filter(({ status }) => status === "awaiting_human")} />
        <RunRows {...group} title="Осталось выложить" runs={toRelease.map((run) => ({ ...run, title: bigPlanOfRun(run, plans)?.title ?? run.title }))} />
        <RunRows {...group} title="Идут сейчас" runs={open.filter(({ status }) => status !== "awaiting_human")} />
        {forgotten.length === 0 ? null : (
          <details className="go-runs-forgotten" open={forgotten.some(({ runId }) => runId === chosen)}>
            <summary>Давно без движения: {forgotten.length}</summary>
            <RunRows {...group} title="Давно без движения" runs={forgotten} />
          </details>
        )}
        <RunRows {...group} title="Законченные" runs={shown} />
        {shown.length < ended.length ? (
          <button type="button" className="go-btn" onClick={() => setShowsAll(true)}>Показать ещё {ended.length - shown.length}</button>
        ) : isCut ? <p className="go-muted">Более старые работы здесь не показаны.</p> : null}
      </div>
      <div className="go-runs-detail" ref={detail}>
        {chosen === null ? (isEmpty ? null : <p className="go-muted">Выберите работу, чтобы увидеть её этапы и вопросы к вам.</p>) : (
          <>
            <button type="button" className="go-btn go-runs-back" onClick={() => onOpen({ tab: "runs" })}>← Все работы</button>
            <HandoffPipelinePanel key={chosen} runId={chosen} />
          </>
        )}
      </div>
    </div>
  );
}

/** The page of the plugin. Tab and run stand in its address, so links, a reload and "back" lead to the same place. */
export function MainPage({ subPath }: PluginNavPanelProps): React.JSX.Element {
  const navigate = useBbNavigate();
  const idBase = useId();
  const place = placeInMainPage(subPath);
  const open = (next: MainPagePlace): void => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf(next) });
  return (
    <div className="go-root">
      <header className="go-header">
        <div>
          <h1 className="go-title">Граф-оркестратор</h1>
          <p className="go-subtitle">Работы, предложения и память всех ваших проектов.</p>
        </div>
      </header>
      <TabBar<MainPagePlace["tab"]>
        label="Разделы граф-оркестратора" tabs={TABS} active={place.tab} idBase={idBase} panelId={idBase + "-panel"}
        onSelect={(tab) => open({ tab })} className="go-orchestrator-tabs" tabClass="go-seg" activeTabClass="go-seg-selected"
      />
      <div role="tabpanel" id={idBase + "-panel"} aria-labelledby={idBase + "-tab-" + place.tab}>
        {place.tab === "runs" ? <RunsTab chosen={place.runId ?? null} onOpen={open} /> : null}
        {place.tab === "project" ? <PmWorldModelTab /> : null}
        {place.tab === "memory" ? <WikiGraphTab /> : null}
        {place.tab === "night" ? <SleepDistillerTab /> : null}
      </div>
    </div>
  );
}
