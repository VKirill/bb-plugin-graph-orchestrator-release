import type { NightReviewNightSummary } from "@/src/contracts/night-reviewer-schemas";

function reasonText(reason: string): string {
  if (reason.includes("no host has a working Claude CLI login")) {
    return "Ночной разбор пропущен. Войдите в Claude CLI хотя бы на одном хосте.";
  }
  if (reason.startsWith("no enrolled host")) return "Нет подключённого хоста для запуска Claude CLI.";
  if (reason.startsWith("run is running")) return "Запуск ещё идёт";
  if (reason.startsWith("run is paused")) return "Запуск приостановлен";
  if (reason === "unchanged evidence") return "Нет изменений с прошлого разбора";
  if (reason.startsWith("new-lesson limit")) return "Достигнут лимит уроков, разбор перенесён на следующую ночь";
  if (reason.startsWith("night review was aborted")) return "Ночной разбор прерван";
  if (reason.startsWith("review failed;")) return "Ошибка разбора, запуск будет проверен повторно";
  return reason;
}

export function NightResult({ night }: { night: NightReviewNightSummary }): React.JSX.Element {
  const reasons = new Map<string, number>();
  for (const skip of night.skippedRuns) {
    const reason = reasonText(skip.reason);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  // Only counted in the night itself; nights from before v1.20 have them in the list.
  const unchanged = night.skipped - night.skippedRuns.length;
  if (unchanged > 0) reasons.set(reasonText("unchanged evidence"), unchanged);
  const summary = night.skipReason ? reasonText(night.skipReason) : null;
  if (summary) reasons.delete(summary);
  return (
    <>
      <p>
        {new Date(night.startedAt).toLocaleDateString("ru-RU")} · Прочитано запусков {night.runsRead}
        {" · "}Новых уроков {night.newLessons} · Повторов {night.repeats} · Пропущено {night.skipped}
      </p>
      {night.status === "running" && <p>Разбор ещё идёт.</p>}
      {summary && <p>{summary}</p>}
      {reasons.size > 0 && <p>{Array.from(reasons, ([reason, count]) => reason + " (" + count + ")").join(" · ")}</p>}
      {night.status === "failed" && <p>Разбор завершился с ошибкой. {night.error}</p>}
    </>
  );
}
