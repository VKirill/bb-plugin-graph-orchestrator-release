/** The settings that hold here, changed on the spot. What most people need stands first; the rest is folded away. */
import { Fragment, useId, useState } from "react";
import { MOST_PARALLEL_WORKERS } from "@/src/contracts/limits";
import type { GitDeliverySettings, OrchestratorSettings } from "@/src/contracts/pm-schemas";
import { DEFAULT_GIT_DELIVERY } from "../models/settings-changes";
import { fixRoundsOf, MOST_FIX_ROUNDS, SETTINGS_OF, settingsOfFixRounds, type Thoroughness, thoroughnessOf } from "../models/thoroughness";
import { baseBranchProblem, branchPrefixProblem, COMMON_BASE_BRANCH_NOTE } from "./branch-name";
import type { ScreenTarget } from "./composer-target";
import { DELIVERY_WORDS } from "./delivery-words";
import { useOptionalNavigate } from "./optional-bb";
import { Fold, PanelGroup } from "./panel-parts";
import { plural, WHERE_OWN_SETTINGS_STAY } from "./run-words";
import { ModelSettings } from "./settings-models";
import { OwnMark, Segmented, SettingRow, Stepper, Switch } from "./settings-parts";
import { type ScreenSettings, useScreenSettings } from "./settings-store";
import { TextSetting } from "./text-setting";

interface Shown { screen: ScreenSettings; settings: OrchestratorSettings; disabled: boolean }

/** Whose settings hold in this project. */
function SettingsChoice({ screen }: { screen: ScreenSettings }): React.JSX.Element {
  const { own, ownCount, hasCostlyPlaces, folder } = screen;
  const isLocked = screen.saving || screen.isStale || folder === null;
  const [isAsked, setIsAsked] = useState(false);
  const values = plural(ownCount, "значение", "значения", "значений");
  const choice = (isOwn: boolean, label: string) => {
    const isChosen = isOwn === (own !== null);
    return (
      <button
        type="button" className={isChosen ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"} aria-pressed={isChosen}
        disabled={isLocked} onClick={() => { if (!isChosen) screen.choose(isOwn); }}
      >
        {label}
      </button>
    );
  };
  return (
    <section className="go-panel-card" aria-label="Чьи настройки действуют в этом проекте">
      <div className="go-sidebar-toggle-row" role="group" aria-label="Настройки этого проекта">
        {choice(false, "Для всех проектов")}
        {choice(true, "Только здесь")}
      </div>
      <p className="go-sidebar-muted">
        {folder === null
          ? "Непонятно, о какой папке речь, поэтому задать здесь свои настройки нельзя. Откройте чат в разделе нужного проекта."
          : <>Свои настройки действуют только в папке <code className="go-mono">{folder}</code>.</>}
        {screen.isOfWholeProject && own !== null
          ? " Эти вы задали раньше сразу для всех папок проекта BB. После первого изменения здесь у этой папки будут отдельные." : ""}
      </p>
      {own === null ? (
        <p className="go-sidebar-muted">
          Изменения здесь подействуют на все проекты. {WHERE_OWN_SETTINGS_STAY}
          {ownCount === 0 ? "" : " Свои настройки этого проекта сохранены (" + values + ") и вернутся, если снова выбрать «Только здесь»."}
        </p>
      ) : (
        <p className="go-sidebar-muted">
          Изменения здесь подействуют только на этот проект. {ownCount === 0
            ? "Своих значений пока нет, везде стоят общие."
            : "Свои значения отмечены словом «своё», остальные берутся из общих настроек."}
        </p>
      )}
      {own === null || (ownCount === 0 && !hasCostlyPlaces) ? null : isAsked ? (
        <div className="go-sidebar-question" role="group" aria-label="Вернуть общие настройки">
          <p className="go-sidebar-muted">
            Забыть всё, что настроено только для этого проекта ({values})? {hasCostlyPlaces ? "Отмеченные дорогие места тоже забудутся, и правки в них больше не будут проверять строже. " : ""}Отменить это нельзя.
          </p>
          <div className="go-sidebar-actions-row">
            <button type="button" className="go-sidebar-small-btn" disabled={isLocked} onClick={() => { setIsAsked(false); screen.forgetOwn(); }}>
              Да, вернуть общие
            </button>
            <button type="button" className="go-sidebar-small-btn" onClick={() => setIsAsked(false)}>Оставить свои</button>
          </div>
        </div>
      ) : (
        <button type="button" className="go-sidebar-secondary-btn" disabled={isLocked} onClick={() => setIsAsked(true)}>Вернуть общие</button>
      )}
    </section>
  );
}

const THOROUGHNESS: readonly (readonly [Thoroughness, string])[] = [["quick", "Быстро"], ["normal", "Обычно"], ["strict", "Строго"]];
const WHAT_IS_REPAIRED: Record<Thoroughness, string> = {
  quick: "Исправляется только то, что мешает сдать работу", normal: "Исправляется только то, что мешает сдать работу", strict: "Исправляется всё, что нашли проверяющие",
};

function HowToWork({ screen, settings, disabled }: Shown): React.JSX.Element {
  const { own, save } = screen;
  const thoroughness = thoroughnessOf(settings);
  const rounds = fixRoundsOf(settings);
  const isOwnRepair = own?.coderFixAttempts !== undefined || own?.fixerEscalationAttempts !== undefined;
  return (
    <PanelGroup title="Как работать">
      <div className="go-panel-card go-set-card">
        <SettingRow name="Тщательность" says={WHAT_IS_REPAIRED[thoroughness]} isOwn={own?.defaultQualityLoopMode !== undefined} isWide>
          <Segmented name="Тщательность" value={thoroughness} options={THOROUGHNESS} disabled={disabled} onChange={(wanted) => save(SETTINGS_OF[wanted])} />
        </SettingRow>
        <SettingRow name="Кругов исправлений" says="Проверили, исправили, проверили снова. Потом решает агент, а не вы" isOwn={isOwnRepair}>
          <Stepper name="Кругов исправлений" value={rounds} least={1} most={MOST_FIX_ROUNDS} disabled={disabled} onChange={(wanted) => save(settingsOfFixRounds(wanted))} />
        </SettingRow>
        <SettingRow name="Агентов одновременно" says={"До " + String(MOST_PARALLEL_WORKERS) + ". Больше агентов — быстрее, но и расход выше"} isOwn={own?.maxParallelWorkers !== undefined}>
          <Stepper
            name="Агентов одновременно" value={settings.maxParallelWorkers} least={1} most={MOST_PARALLEL_WORKERS} disabled={disabled}
            onChange={(maxParallelWorkers) => save({ maxParallelWorkers })}
          />
        </SettingRow>
        <SettingRow name="Сначала изучать код" says="Если в задаче что-то неясно" isOwn={own?.parallelResearchEnabled !== undefined}>
          <Switch name="Сначала изучать код" isOn={settings.parallelResearchEnabled ?? true} disabled={disabled} onChange={(parallelResearchEnabled) => save({ parallelResearchEnabled })} />
        </SettingRow>
      </div>
    </PanelGroup>
  );
}

type Language = NonNullable<OrchestratorSettings["chatLanguage"]>;
const TERMS = [["translate", "Простыми словами"], ["mixed", "И так, и так"], ["keep", "Как есть"]] as const;
const TERMS_LOOK_LIKE: Record<(typeof TERMS)[number][0], string> = {
  translate: "«Выложил новую версию»", mixed: "«Выложил новую версию (deploy)»", keep: "«Сделал deploy»",
};

function Languages({ screen, settings, disabled }: Shown): React.JSX.Element {
  const id = useId();
  const { own, save } = screen;
  const terms = settings.technicalTerms ?? "translate";
  const field = (name: "chat" | "docs", value: Language, asItIs: string, change: (language: Language) => void): React.JSX.Element => (
    <select id={id + name} value={value} disabled={disabled} onChange={(event) => change(event.target.value as Language)}>
      <option value="ru">Русский</option>
      <option value="en">Английский</option>
      <option value="auto">{asItIs}</option>
    </select>
  );
  return (
    <PanelGroup title="Язык">
      <div className="go-panel-card go-set-card">
        <SettingRow name="Разговор с вами" labelFor={id + "chat"} isOwn={own?.chatLanguage !== undefined}>
          {field("chat", settings.chatLanguage ?? "ru", "Как пишете вы", (chatLanguage) => save({ chatLanguage }))}
        </SettingRow>
        <SettingRow name="Документы проекта" says="Их читают агенты. На английском расход меньше" labelFor={id + "docs"} isOwn={own?.docsLanguage !== undefined}>
          {field("docs", settings.docsLanguage ?? "en", "Как в проекте", (docsLanguage) => save({ docsLanguage }))}
        </SettingRow>
        <SettingRow name="Технические слова" says={TERMS_LOOK_LIKE[terms]} isOwn={own?.technicalTerms !== undefined} isWide>
          <Segmented name="Технические слова" value={terms} options={TERMS} disabled={disabled} onChange={(technicalTerms) => save({ technicalTerms })} />
        </SettingRow>
      </div>
    </PanelGroup>
  );
}

function FinishedWork({ screen, settings, disabled }: Shown): React.JSX.Element {
  const id = useId();
  const { own, save } = screen;
  const git = settings.gitDelivery ?? DEFAULT_GIT_DELIVERY;
  return (
    <PanelGroup title="Готовая работа">
      <div className="go-panel-card go-set-card">
        <SettingRow name="Что с ней делать" says={DELIVERY_WORDS[git.deliveryTarget].says} labelFor={id} isOwn={own?.gitDelivery?.deliveryTarget !== undefined} isWide>
          <select
            id={id} value={git.deliveryTarget} disabled={disabled}
            onChange={(event) => save({ gitDelivery: { deliveryTarget: event.target.value as GitDeliverySettings["deliveryTarget"] } })}
          >
            {(Object.keys(DELIVERY_WORDS) as GitDeliverySettings["deliveryTarget"][]).map((target) => <option key={target} value={target}>{DELIVERY_WORDS[target].name}</option>)}
          </select>
        </SettingRow>
      </div>
    </PanelGroup>
  );
}

/** For whoever knows git, and for the few cases in which the usual way does not fit. */
function MoreSettings({ screen, settings, disabled }: Shown): React.JSX.Element {
  const { own, save } = screen;
  const navigate = useOptionalNavigate();
  const git = settings.gitDelivery ?? DEFAULT_GIT_DELIVERY;
  const isOwnGit = (field: keyof GitDeliverySettings): boolean => own?.gitDelivery?.[field] !== undefined;
  const toggle = (field: "autoCleanupWorktree" | "deleteBranchAfterMerge" | "prAutoComment", name: string, says?: string): React.JSX.Element => (
    <SettingRow name={name} says={says} isOwn={isOwnGit(field)}>
      <Switch name={name} isOn={git[field]} disabled={disabled} onChange={(isOn) => save({ gitDelivery: { [field]: isOn } })} />
    </SettingRow>
  );
  return (
    <>
      <SettingRow name="Своя копия проекта для каждой работы" says="Работа не мешает вам и другим агентам" isOwn={isOwnGit("worktreeIsolation")}>
        <Switch
          name="Своя копия проекта для каждой работы" isOn={git.worktreeIsolation === "managed-worktree"} disabled={disabled}
          onChange={(isOn) => save({ gitDelivery: { worktreeIsolation: isOn ? "managed-worktree" : "shared-checkout" } })}
        />
      </SettingRow>
      <SettingRow name="Сдавать без вашего «да»" says="Если проверяющие ничего не нашли" isOwn={own?.allowGreenAutoAdvance !== undefined}>
        <Switch name="Сдавать без вашего «да»" isOn={settings.allowGreenAutoAdvance} disabled={disabled} onChange={(allowGreenAutoAdvance) => save({ allowGreenAutoAdvance })} />
      </SettingRow>
      {toggle("autoCleanupWorktree", "Удалять копию после сдачи")}
      {toggle("deleteBranchAfterMerge", "Удалять ветку после слияния")}
      {toggle("prAutoComment", "Писать отчёт на GitHub")}
      <TextSetting
        label="Начало названия новых веток" mark={<OwnMark shown={isOwnGit("branchPrefix")} />} value={git.branchPrefix} disabled={disabled}
        problemOf={branchPrefixProblem} onCommit={(branchPrefix) => save({ gitDelivery: { branchPrefix } })}
      />
      <TextSetting
        label="Основная ветка" mark={<OwnMark shown={isOwnGit("baseBranch")} />} disabled={disabled}
        {...(own === null ? { value: git.baseBranch, note: COMMON_BASE_BRANCH_NOTE } : {
          // The common "main" says nothing about this project, so it is not shown as its main branch.
          value: isOwnGit("baseBranch") || git.baseBranch !== DEFAULT_GIT_DELIVERY.baseBranch ? git.baseBranch : "",
          placeholder: "какую назовёт проект",
          note: "Проект называет её сам. Впишите другую, только если работа должна уходить туда.",
        })}
        problemOf={baseBranchProblem} onCommit={(baseBranch) => save({ gitDelivery: { baseBranch } })}
      />
      {own === null ? null : <p className="go-sidebar-muted">Остальные настройки у всех проектов общие. Они на странице настроек плагина.</p>}
      {navigate === null ? null : <button type="button" className="go-sidebar-small-btn" onClick={() => navigate.experimental_toSettings()}>Все настройки плагина</button>}
    </>
  );
}

/** `children` are folded at the end; they do not wait for the settings. Mount it with the target as its key: what is typed or asked here belongs to one folder. */
export function SettingsTab({ target, children }: { target: ScreenTarget | null; children?: React.ReactNode }): React.JSX.Element {
  const screen = useScreenSettings(target);
  const { settings, own, saving, error, savedNotice } = screen;
  const isUnknown = settings === null;
  /** What stands open or is half typed belongs to the settings it was begun for. When others hold here, it is gone. */
  const scope = own === null ? "common" : "own";
  const shown: Shown | null = isUnknown ? null : { screen, settings, disabled: saving || screen.isStale || (own !== null && screen.folder === null) };
  return (
    <div className="go-panel-tab">
      {isUnknown ? null : target !== null ? <SettingsChoice screen={screen} /> : (
        <div className="go-panel-card" role="note"><strong>Общие настройки</strong><p className="go-sidebar-muted">Они действуют во всех проектах. {WHERE_OWN_SETTINGS_STAY}</p></div>
      )}
      {isUnknown && screen.loading ? <p className="go-sidebar-muted">Загружаем настройки…</p> : null}
      {error === "" && !(isUnknown && !screen.loading) ? null : (
        <div className="go-sidebar-error" role="alert">
          {error === "" ? "Настройки недоступны." : error}{" "}
          {isUnknown || screen.isStale ? <button type="button" className="go-sidebar-small-btn" onClick={screen.refresh}>Загрузить ещё раз</button> : null}
        </div>
      )}
      {saving ? <p className="go-sidebar-muted" role="status">Сохраняем…</p> : null}
      {!saving && savedNotice !== "" ? <p className="go-sidebar-notice" role="status">{savedNotice}</p> : null}
      {shown === null ? null : (
        <Fragment key={scope}><HowToWork {...shown} /><ModelSettings {...shown} /><Languages {...shown} /><FinishedWork {...shown} /></Fragment>
      )}
      <div className="go-panel-card go-panel-folds">
        {shown === null ? null : <Fold title="Дополнительно">{() => <MoreSettings key={scope} {...shown} />}</Fold>}
        {children}
      </div>
    </div>
  );
}
