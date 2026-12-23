import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { RpcContract } from "@/src/contracts/rpc";
import type { NightLessonRecord, NightReviewerListLessonsOutput } from "@/src/contracts/night-reviewer-schemas";
import { inFolder } from "@/src/shared/sections";
import { lessonRequest } from "../models/lesson-request";
import { NightResult } from "./night-result";
import { RunLink } from "./run-link";

function groupLessons(book: NightReviewerListLessonsOutput, hidden: ReadonlySet<string>) {
  const latestId = book.latestNight?.nightId;
  const repeats = new Map(book.variants.filter((v) => v.nightId === latestId).map((v) => [v.lessonId, v.runId]));
  const recent = (lesson: NightLessonRecord) => lesson.nightId === latestId || repeats.has(lesson.lessonId);
  const byId = new Map(book.lessons.map((lesson) => [lesson.lessonId, lesson]));
  const groups = new Map<string, NightLessonRecord[]>();
  // Preserve RPC order, including relations through an optimistically hidden row.
  for (const lesson of book.lessons) {
    if (lesson.hidden || hidden.has(lesson.lessonId)) continue;
    let key = lesson.lessonId;
    const visited = new Set<string>();
    while (!visited.has(key)) {
      visited.add(key);
      const parent = byId.get(key)?.relatedTo;
      if (!parent) break;
      key = parent;
    }
    const group = groups.get(key) ?? [];
    group.push(lesson);
    groups.set(key, group);
  }
  const current: NightLessonRecord[][] = [];
  const previous: NightLessonRecord[][] = [];
  for (const group of groups.values()) {
    if (group.some(recent)) {
      current.push(group.sort((a, b) => Number(recent(b)) - Number(recent(a))));
    } else {
      previous.push(group);
    }
  }
  return { current, previous, repeats };
}

const plurals = new Intl.PluralRules("ru");

function occurrences(count: number): string {
  const few = plurals.select(count) === "few";
  return "встречалось " + count + (few ? " раза" : " раз");
}

export function NightLessonsCard({ refreshKey }: { refreshKey: number }): React.JSX.Element {
  const rpc = useRpc<RpcContract>();
  const navigate = useBbNavigate();
  const [book, setBook] = useState<NightReviewerListLessonsOutput | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [hidden, setHidden] = useState(new Set<string>());
  const [error, setError] = useState("");
  const [openedFor, setOpenedFor] = useState("");

  useEffect(() => {
    let cancelled = false;
    setError("");
    void Promise.all([
      rpc.call("settingsGet", null),
      rpc.call("nightReviewerListLessons", { includeHidden: false, limit: 500 }),
    ]).then(([settings, result]) => {
      if (cancelled) return;
      setEnabled(settings.nightlyDistillerEnabled);
      setBook(result);
    }).catch(() => {
      if (!cancelled) setError("Не удалось загрузить ночной разбор. Обновите вкладку.");
    });
    return () => { cancelled = true; };
  }, [rpc, refreshKey]);

  async function reject(lessonId: string): Promise<void> {
    setError("");
    setHidden((ids) => new Set(ids).add(lessonId));
    try {
      const result = await rpc.call("nightReviewerHideLesson", { lessonId });
      if (!result.ok) throw new Error("Lesson was not hidden");
    } catch {
      setHidden((ids) => {
        const restored = new Set(ids);
        restored.delete(lessonId);
        return restored;
      });
      setError("Не удалось скрыть урок. Попробуйте ещё раз.");
    }
  }

  /** Opens a new chat with the request; the owner reads it there and decides whether to send it. */
  async function take(lesson: NightLessonRecord, prompt: string): Promise<void> {
    setError("");
    try {
      const { ok, lesson: taken, section } = await rpc.call("nightReviewerTakeLesson", { lessonId: lesson.lessonId });
      if (!ok || taken === null) throw new Error("Lesson is gone");
      setBook((current) => current && {
        ...current, lessons: current.lessons.map((entry) => entry.lessonId === taken.lessonId ? taken : entry),
      });
      const place = lesson.target === "orchestrator" ? null : section;
      navigate.toCompose({
        initialPrompt: inFolder(prompt, place?.folder ?? null), focusPrompt: true, split: true,
        ...(place === null ? {} : { projectId: place.projectId }), ...(place === null || place.hostId === null ? {} : { hostId: place.hostId }),
      });
      setOpenedFor(lesson.lessonId);
    } catch {
      setError("Не удалось открыть запрос. Попробуйте ещё раз.");
    }
  }

  const groups = book && groupLessons(book, hidden);
  function renderGroup(group: NightLessonRecord[]): React.JSX.Element {
    return (
      <div key={group[0].lessonId} className="go-sidebar-work-card" role="group"
        aria-label={group.length > 1 ? "Связанные уроки" : "Урок"}>
        {group.map((lesson) => {
          const runId = groups?.repeats.get(lesson.lessonId) ?? lesson.runIds.at(-1);
          const request = lessonRequest(lesson);
          return (
            <article key={lesson.lessonId}>
              <p>{lesson.ownerRu}</p>
              <div className="go-night-meta go-sidebar-muted">
                <span>{occurrences(lesson.runCount)}</span>
                <span className="go-sidebar-count">{lesson.takenAt ? "запрос уже открывали" : "не проверено"}</span>
                {runId && <RunLink runId={runId} />}
                {request && (
                  <button type="button" className="go-sidebar-small-btn" onClick={() => void take(lesson, request.prompt)}>
                    {request.button}
                  </button>
                )}
                <button type="button" className="go-sidebar-small-btn" onClick={() => void reject(lesson.lessonId)}>
                  Неверно
                </button>
              </div>
              {openedFor === lesson.lessonId && (
                <p className="go-sidebar-muted" role="status">
                  Запрос открыт в новом чате. Если там остался ваш текст, запрос не вставился: уберите текст и нажмите ещё раз.
                </p>
              )}
            </article>
          );
        })}
      </div>
    );
  }

  return (
    <section className="go-sidebar-card go-night-lessons" aria-label="Уроки ночного разбора" lang="ru">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Уроки ночного разбора</h3>
          {enabled === false && <p>Ночной разбор выключен. Включите его в настройках ночного дистиллятора.</p>}
          {book?.latestNight && <NightResult night={book.latestNight} />}
        </div>
      </div>
      {error && <div className="go-sidebar-error" role="alert">{error}</div>}
      {!book && !error && <p className="go-sidebar-muted">Загружаем уроки…</p>}
      {groups && groups.current.map(renderGroup)}
      {groups && groups.current.length === 0 && enabled && (
        <p className="go-sidebar-muted">
          {book?.latestNight ? "За последнюю ночь нет уроков для просмотра." : "Уроки появятся после первого ночного разбора запусков."}
        </p>
      )}
      {groups && groups.previous.length > 0 && (
        <details>
          <summary>Прошлые уроки</summary>
          <div className="go-sidebar-stack">{groups.previous.map(renderGroup)}</div>
        </details>
      )}
    </section>
  );
}
