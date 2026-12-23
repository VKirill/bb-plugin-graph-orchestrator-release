import { useCallback, useId, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  CandidateStatus,
  DistillerFailureRegime,
  DistillerRegimeHistogram,
  DistillerSourceKind,
  DistillerTrainingEventRecord,
  SkillEvolutionCandidateRecord,
} from "@/src/contracts/distiller-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { NightLessonsCard } from "@/src/modules/night-reviewer/ui";
import { ROUTE_WORDS, useTargetData } from "@/src/modules/pm-room/ui";

export interface SleepDistillerTabProps {
  onRefreshRuns?: () => void;
}

type RouteFilter = "all" | keyof typeof ROUTE_WORDS;

const CAUSE_WORDS: Record<DistillerFailureRegime, string> = {
  skill_gap: "Агент не знал, как это делать",
  prompt_ambiguity: "Задача была сказана неясно",
  context_crowding: "Агенту дали слишком много лишнего",
  judge_wrong: "Проверяющий ошибся",
  rubric_wrong: "Правила проверки были неверны",
  env_wall: "Помешал компьютер, доступ или чужой сервис",
};
const CAUSES = Object.keys(CAUSE_WORDS) as DistillerFailureRegime[];

const SOURCE_WORDS: Record<DistillerSourceKind, string> = {
  owner_pushback: "Вы поправили",
  editorial_correction: "Правка текста",
  run_pass: "Работа удалась",
  run_fail: "Работа не удалась",
  review_return: "Вернули с проверки",
};

const CHANGE_WORDS: Record<CandidateStatus, string> = {
  draft: "готовится",
  static_rejected: "не принята",
  withheld_split_required: "отложена: слишком общая",
  discarded: "не принята: не помогла",
  confirm_rejected: "не принята: польза не подтвердилась",
  promoted: "принята",
  retired_saturated: "больше не нужна",
};

const when = (timestamp: number): string =>
  new Date(timestamp).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function Causes({ counts }: { counts: DistillerRegimeHistogram }): React.JSX.Element {
  const met = CAUSES.filter((cause) => counts[cause] > 0).sort((left, right) => counts[right] - counts[left]);
  return (
    <section className="go-card go-distiller-section" aria-label="Из-за чего ошибались агенты">
      <h3 className="go-section-title">Из-за чего ошибались агенты</h3>
      {met.length === 0 ? <p className="go-empty">Ошибок пока не записано.</p> : (
        <ul className="go-list">
          {met.map((cause) => <li key={cause} className="go-list-item">{CAUSE_WORDS[cause]}: <strong>{counts[cause]}</strong></li>)}
        </ul>
      )}
    </section>
  );
}

function LearnedCase({ event }: { event: DistillerTrainingEventRecord }): React.JSX.Element {
  const example = [["Было", event.badExample], ["Почему плохо", event.whyExplanation], ["Стало", event.goodExample]] as const;
  return (
    <article className="go-distiller-event">
      <div className="go-distiller-event-head">
        <span className={"go-badge go-distiller-source-" + event.sourceKind}>{SOURCE_WORDS[event.sourceKind]}</span>
        <time dateTime={new Date(event.createdAt).toISOString()}>{when(event.createdAt)}</time>
      </div>
      <p>{event.summary ?? "Что именно случилось, тогда ещё не записывалось."}</p>
      {event.sourceKind === "run_pass" ? null : <p className="go-muted">Причина: {CAUSE_WORDS[event.failureRegime].toLowerCase()}.</p>}
      {example.every(([, text]) => text === null) ? null : (
        <dl className="go-provenance-grid">
          {example.map(([label, text]) => (text === null ? null : <div key={label}><dt>{label}</dt><dd>{text}</dd></div>))}
        </dl>
      )}
    </article>
  );
}

function SkillChange({ change }: { change: SkillEvolutionCandidateRecord }): React.JSX.Element {
  return (
    <article className="go-distiller-candidate">
      <div className="go-distiller-event-head">
        <span className={"go-badge go-distiller-status-" + change.status}>{CHANGE_WORDS[change.status]}</span>
        <time dateTime={new Date(change.createdAt).toISOString()}>{when(change.createdAt)}</time>
      </div>
      <p>Из-за чего: {CAUSE_WORDS[change.targetRegime].toLowerCase()}.</p>
      <details className="go-provenance-drawer">
        <summary>Подробности</summary>
        <p className="go-kv">Файл навыка: <code className="go-mono">{change.targetSkillPath}</code></p>
        {change.rejectionReasons.length === 0 ? null : <p className="go-kv">Почему не принята: {change.rejectionReasons.join("; ")}</p>}
        <pre className="go-mono go-wiki-body">{change.evolveBlockMarkdown}</pre>
      </details>
    </article>
  );
}

const newestFirst = <T extends { createdAt: number }>(items: readonly T[]): T[] =>
  [...items].sort((left, right) => right.createdAt - left.createdAt);

export function SleepDistillerTab({ onRefreshRuns }: SleepDistillerTabProps): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const [route, setRoute] = useState<RouteFilter>("all");
  const [lessonsRefresh, setLessonsRefresh] = useState(0);
  const reading = useTargetData(
    "night", route, () => rpc.call("distillerGetOverview", { limit: 50, ...(route === "all" ? {} : { routeKind: route }) }), "Не удалось загрузить разбор",
  );
  const { refresh, data } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { type, kind } = (payload ?? {}) as { type?: unknown; kind?: unknown };
    if ([type, kind].some((name) => typeof name === "string" && name.startsWith("distiller."))) void refresh();
  }, [refresh]));
  const cases = newestFirst(data?.events ?? []);
  const changes = newestFirst(data?.candidates ?? []);

  return (
    <section className="go-distiller" aria-labelledby={id + "-title"}>
      <header className="go-distiller-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={id + "-title"} className="go-card-title">Ночной разбор</h2>
            <p className="go-muted">Ночью оркестратор перечитывает законченные работы и ищет, чему из них научиться. Уроки сами ничего не меняют: решаете вы.</p>
          </div>
          <button
            type="button" className="go-btn" disabled={reading.loading}
            onClick={() => {
              setLessonsRefresh((value) => value + 1);
              void refresh();
              onRefreshRuns?.();
            }}
          >
            {reading.loading ? "Обновляем…" : "Обновить"}
          </button>
        </div>
      </header>

      <NightLessonsCard refreshKey={lessonsRefresh} />

      <div className="go-field">
        <label htmlFor={id + "-route"}>Какие работы показать ниже</label>
        <select id={id + "-route"} value={route} onChange={(event) => setRoute(event.target.value as RouteFilter)}>
          <option value="all">Все</option>
          {Object.entries(ROUTE_WORDS).map(([kind, words]) => <option key={kind} value={kind}>{words}</option>)}
        </select>
      </div>
      {reading.error === "" ? null : <div className="go-error" role="alert">{reading.error}</div>}
      {data === null && reading.loading ? <p className="go-loading">Загружаем разбор…</p> : null}
      {data === null ? null : (
        <>
          <Causes counts={data.histogram} />
          <section className="go-card go-distiller-section" aria-label="На чём учится оркестратор">
            <h3 className="go-section-title">На чём учится оркестратор</h3>
            <p className="go-muted">Ваши поправки, удачные и неудачные работы. Сначала новые.</p>
            {cases.length === 0 ? <p className="go-empty">Пока ничего не записано. Записи появятся после первых работ.</p>
              : <div className="go-distiller-event-list">{cases.map((event) => <LearnedCase key={event.eventId} event={event} />)}</div>}
          </section>
          <section className="go-card go-distiller-section" aria-label="Поправки к навыкам агентов">
            <h3 className="go-section-title">Поправки к навыкам агентов</h3>
            {changes.length === 0 ? <p className="go-empty">Поправок пока нет.</p>
              : <div className="go-distiller-candidate-list">{changes.map((change) => <SkillChange key={change.candidateId} change={change} />)}</div>}
          </section>
        </>
      )}
    </section>
  );
}
