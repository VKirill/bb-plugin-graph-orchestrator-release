import type { PmGetProjectPassportOutput, ProjectReadiness } from "@/src/contracts/pm-schemas";
import { plural } from "./run-words";

const KIND_WORDS: Record<ProjectReadiness["checks"][number]["kind"], string> = {
  typecheck: "согласованность кода", lint: "стиль кода", test: "тесты", build: "сборка",
};

/** One entry per kind, however many tools and folders of a project have it. */
function checksInWords(checks: ProjectReadiness["checks"]): string[] {
  const folders = new Map<string, Set<string>>();
  for (const { kind, folder } of checks) folders.set(KIND_WORDS[kind], (folders.get(KIND_WORDS[kind]) ?? new Set()).add(folder));
  return [...folders].map(([words, places]) => words + (places.has(".") ? "" : " (" + [...places].join(", ") + ")"));
}

function Checks({ checks, notChecked }: ProjectReadiness): React.JSX.Element {
  return (
    <>
      {checks.length === 0
        ? "Автоматических проверок нет: ошибки в коде увидит только проверяющий агент."
        : "После правок сами запускаются: " + checksInWords(checks).join(", ") + "." +
          (checks.some(({ folder }) => folder !== ".") ? " Проверки отдельной папки запускаются, только когда правки её затронули." : "")}
      {notChecked.length === 0 ? null : (
        <details className="go-run-stop-remarks">
          <summary>Есть в проекте, но не запустится: {plural(notChecked.length, "проверка", "проверки", "проверок")}</summary>
          <p className="go-muted">Почему, записано для агента по-английски.</p>
          <ul>{notChecked.map((line) => <li key={line}>{line}</li>)}</ul>
        </details>
      )}
    </>
  );
}

const NAMED_PROJECTS = 6;

/** Stands where the button of the setup would: one setup above several projects would hold for all of them. */
export function SeveralProjects({ names }: { names: readonly string[] }): React.JSX.Element {
  const rest = names.length - NAMED_PROJECTS;
  return (
    <p className="go-muted">
      В этой папке лежат отдельные проекты: {names.slice(0, NAMED_PROJECTS).join(", ")}{rest > 0 ? " и ещё " + String(rest) : ""}.
      Каждый подключается сам: откройте чат в его разделе и нажмите «Подключить проект» там. Если раздела ещё нет, создайте его для папки этого проекта.
    </p>
  );
}

/** What is known about a project that was read. Whatever nobody has looked at is left out instead of being called missing. */
export function ProjectFacts({ passport, structureAction }: {
  passport: PmGetProjectPassportOutput;
  /** Stands beside a layout that is described. */
  structureAction: React.ReactNode;
}): React.JSX.Element {
  const { readiness, structure, forOwner } = passport;
  const goal = forOwner?.goal ?? passport.productSummary;
  const noGos = forOwner?.noGos ?? passport.noGos;
  return (
    <dl className="go-facts">
      {passport.workspaceRoot === null ? null : (
        <>
          <dt>Папка</dt>
          <dd><code className="go-mono">{passport.workspaceRoot}</code></dd>
        </>
      )}
      <dt>Что это за программа</dt>
      <dd>{goal === "" ? "Пока неизвестно." : goal}</dd>
      <dt>Где агенты осторожны</dt>
      <dd>{noGos.length === 0 ? "Особых мест пока нет." : <ul>{noGos.map((noGo) => <li key={noGo}>{noGo}</li>)}</ul>}</dd>
      {readiness === null ? null : (
        <>
          <dt>Код под контролем версий</dt>
          <dd>{!readiness.isUnderGit ? "Нет." : readiness.hasCommits ? "Да." : "Да, но в нём ещё ничего не сохранено."}</dd>
          <dt>Автоматические проверки</dt>
          <dd><Checks {...readiness} /></dd>
        </>
      )}
      <dt>Как разложен код</dt>
      <dd>
        {structure === null ? "Пока не описано." : (
          <>
            <span>{forOwner?.architecture ?? structure.name + "."} Описано в файле <code className="go-mono">{structure.file}</code>.</span>
            {structureAction}
          </>
        )}
      </dd>
    </dl>
  );
}
