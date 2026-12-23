import { useRpc } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput, ProjectReadiness, SetupStepId } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { WHOLE_FOLDER } from "@/src/shared/risk-zones";
import { type SetupDegree, setupProgressOf } from "../models/setup-steps";
import { SETUP_STEP_PROMPTS } from "./project-setup-prompts";
import { plural } from "./run-words";
import { useAction } from "./target-data";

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

/** Places the owner marked for the whole repository. Nobody would look for them in the settings of this folder. */
function CostlyPlacesAbove({ folder, paths }: NonNullable<PmGetProjectPassportOutput["carefulAbove"]>): React.JSX.Element {
  const from = <>Так отмечено для всей программы, в папке <code className="go-mono">{folder}</code>.</>;
  return paths.includes(WHOLE_FOLDER) ? <>Вся эта папка: любую правку в ней проверяют строже. {from}</> : (
    <>
      Здесь правки проверяют строже:{" "}
      {paths.map((path, index) => <span key={path}>{index === 0 ? "" : ", "}<code className="go-mono">{path.replace(/^(?:\*+\/)+|(?:\/\*+)+$/g, "")}</code></span>)}. {from}
    </>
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
      {passport.inheritedFrom === null ? null : (
        <>
          <dt>Описание и правила</dt>
          <dd>Общие для всей программы, частью которой является эта папка. Они записаны в папке <code className="go-mono">{passport.inheritedFrom}</code>.</dd>
        </>
      )}
      <dt>Что это за программа</dt>
      <dd>{goal === "" ? "Пока неизвестно." : goal}</dd>
      <dt>Где агенты осторожны</dt>
      <dd>{noGos.length === 0 ? "Особых мест пока нет." : <ul>{noGos.map((noGo) => <li key={noGo}>{noGo}</li>)}</ul>}</dd>
      {passport.carefulAbove === null ? null : (
        <>
          <dt>Дорогие места</dt>
          <dd><CostlyPlacesAbove {...passport.carefulAbove} /></dd>
        </>
      )}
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

/** What is to be done, what it is good for, and how it reads once it is done. */
const STEP_WORDS: Record<SetupStepId, { todo: string; why: string; done: string }> = {
  known: { todo: "Рассказать, что это за программа", why: "Агенты будут знать, для кого и зачем они работают.", done: "Понятно, что это за программа" },
  saved: { todo: "Включить историю изменений", why: "Любую правку можно будет вернуть назад.", done: "История изменений ведётся" },
  layout: { todo: "Выбрать, как разложить код", why: "Новое будет ложиться на своё место, и код не запутается.", done: "Описано, как разложен код" },
  checks: { todo: "Включить автоматические проверки", why: "Без них ошибку заметит только проверяющий агент.", done: "Проверки запускаются сами" },
  rules: { todo: "Следить за порядком в коде", why: "Программа сама остановит правку, которая кладёт код не туда.", done: "За порядком в коде следит программа" },
  careful: { todo: "Отметить дорогие места", why: "Там, где ошибка дорого обойдётся, правки будут проверять строже.", done: "Дорогие места отмечены" },
  map: { todo: "Сделать памятку для агентов", why: "Каждый новый агент сразу поймёт, что где лежит и чего делать нельзя.", done: "Памятка для агентов есть" },
  server: { todo: "Сохранить проект на сервере", why: "Он не пропадёт вместе с компьютером, а готовую работу вы сможете выложить кнопкой.", done: "Проект сохранён на сервере" },
};
const DEGREE_WORDS: Record<SetupDegree, string> = { start: "можно начинать", reliable: "работает надёжно", complete: "всё настроено" };

/**
 * How far a project is set up. What is missing stands first, each with a request that is ready for the chat; the rest is
 * folded away. The place around it is up to the screen.
 */
export function SetupSteps({ passport, onAsk, refresh, buttonClass }: {
  passport: PmGetProjectPassportOutput;
  /** Writes the request into the chat. Null where there is none to write into. */
  onAsk: ((prompt: string) => void) | null;
  /** Reads the passport again. */
  refresh(): Promise<void>;
  buttonClass: string;
}): React.JSX.Element | null {
  const rpc = useRpc<typeof rpcContract>();
  const { projectId, workspaceRoot, hostId } = passport;
  const action = useAction(JSON.stringify([projectId, workspaceRoot, hostId]), "Не удалось сохранить");
  const { steps, done, of, reached } = setupProgressOf(passport);
  if (workspaceRoot === null || hostId === null || steps.length === 0) return null;
  const idsIn = (wanted: (typeof steps)[number]["state"]): SetupStepId[] => steps.filter(({ state }) => state === wanted).map(({ id }) => id);
  const [missing, ready, aside] = [idsIn("missing"), idsIn("done"), idsIn("aside")];
  const put = (step: SetupStepId, isAside: boolean): void => {
    void action.run(step, async () => {
      await rpc.call("pmPutSetupStepAside", { projectId, workspaceRoot, hostId, step, isAside });
      return { ok: true, notice: "" };
    }).then(refresh);
  };
  return (
    <section className="go-setup" aria-label="Готовность проекта">
      <div className="go-setup-head">
        <h3>Готовность</h3>
        <span>{done} из {of}</span>
      </div>
      <div className="go-setup-card">
        <div
          className="go-setup-bar" role="progressbar" aria-label="Готовность проекта" aria-valuemin={0} aria-valuemax={of} aria-valuenow={done}
          aria-valuetext={"Готово " + String(done) + " из " + String(of) + (reached === null ? "" : ", " + DEGREE_WORDS[reached])}
        >
          <span style={{ inlineSize: String(of === 0 ? 100 : Math.round((done / of) * 100)) + "%" }} />
        </div>
        {action.error === "" ? null : <div className="go-error" role="alert">{action.error}</div>}
        {missing.map((id) => (
          <div className="go-setup-step" key={id}>
            <div>
              <strong>{STEP_WORDS[id].todo}</strong>
              <p>{STEP_WORDS[id].why}</p>
              <button type="button" className="go-setup-quiet" disabled={action.busy !== null} aria-label={"Не нужно: " + STEP_WORDS[id].todo} onClick={() => put(id, true)}>
                Не нужно
              </button>
            </div>
            {onAsk === null ? null : (
              <button type="button" className={buttonClass} aria-label={"Сделать: " + STEP_WORDS[id].todo} onClick={() => onAsk(SETUP_STEP_PROMPTS[id])}>Сделать</button>
            )}
          </div>
        ))}
        {ready.length === 0 ? null : (
          <details className="go-setup-rest">
            <summary>{missing.length === 0 ? "Всё готово: " : "Готово: ещё "}{plural(ready.length, "шаг", "шага", "шагов")}</summary>
            <ul>{ready.map((id) => <li key={id}>{STEP_WORDS[id].done}</li>)}</ul>
          </details>
        )}
        {aside.length === 0 ? null : (
          <details className="go-setup-rest">
            <summary>Не нужно здесь: {plural(aside.length, "шаг", "шага", "шагов")}</summary>
            <ul>
              {aside.map((id) => (
                <li key={id}>
                  {STEP_WORDS[id].todo}{" "}
                  <button type="button" className="go-setup-quiet" disabled={action.busy !== null} aria-label={"Вернуть: " + STEP_WORDS[id].todo} onClick={() => put(id, false)}>Вернуть</button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
