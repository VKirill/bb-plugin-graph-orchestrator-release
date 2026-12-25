/** The v2 settings screen: 4 model roles, separate repair budgets, languages, and Git delivery policy. */
import { Fragment, useId, useState } from "react";
import type { GitDeliverySettings, OrchestratorSettings } from "@/src/contracts/pm-schemas";
import { DEFAULT_GIT_DELIVERY } from "../models/settings-changes";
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
            Забыть всё, что настроено только для этого проекта ({values})? Отменить это нельзя.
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

function RepairBudgets({ screen, settings, disabled }: Shown): React.JSX.Element {
  const { own, save } = screen;
  return (
    <PanelGroup title="Попытки починки">
      <div className="go-panel-card go-set-card">
        <SettingRow
          name="Починка сборки"
          says="В том же чате кодера при ошибке сборки или тестов; не тратит круги проверки"
          isOwn={own?.buildFixAttempts !== undefined}
        >
          <Stepper
            name="Починка сборки"
            value={settings.buildFixAttempts}
            least={0}
            most={5}
            disabled={disabled}
            onChange={(buildFixAttempts) => save({ buildFixAttempts })}
          />
        </SettingRow>
        <SettingRow
          name="Правка кодера"
          says="Первый круг исправлений после замечаний проверяющего"
          isOwn={own?.reviewFixAttempts !== undefined}
        >
          <Stepper
            name="Правка кодера"
            value={settings.reviewFixAttempts}
            least={0}
            most={1}
            disabled={disabled}
            onChange={(reviewFixAttempts) => save({ reviewFixAttempts })}
          />
        </SettingRow>
        <SettingRow
          name="Сильный ремонт"
          says="Второй и последний круг сильной моделью, затем остановка для вас"
          isOwn={own?.strongFixAttempts !== undefined}
        >
          <Stepper
            name="Сильный ремонт"
            value={settings.strongFixAttempts}
            least={0}
            most={1}
            disabled={disabled}
            onChange={(strongFixAttempts) => save({ strongFixAttempts })}
          />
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
      <SettingRow
        name="Своя копия проекта для каждой работы"
        says="Обязательно для запусков: если выключить, новые запуски будут отклоняться, чтобы не менять основную папку проекта"
        isOwn={isOwnGit("worktreeIsolation")}
      >
        <Switch
          name="Своя копия проекта для каждой работы" isOn={git.worktreeIsolation === "managed-worktree"} disabled={disabled}
          onChange={(isOn) => save({ gitDelivery: { worktreeIsolation: isOn ? "managed-worktree" : "shared-checkout" } })}
        />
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
          value: isOwnGit("baseBranch") || git.baseBranch !== DEFAULT_GIT_DELIVERY.baseBranch ? git.baseBranch : "",
          placeholder: "какую назовёт проект",
          note: "Проект называет её сам. Впишите другую, только если работа должна уходить туда.",
        })}
        problemOf={baseBranchProblem} onCommit={(baseBranch) => save({ gitDelivery: { baseBranch } })}
      />
      {navigate === null ? null : <button type="button" className="go-sidebar-small-btn" onClick={() => navigate.experimental_toSettings()}>Все настройки плагина</button>}
    </>
  );
}

export function SettingsTab({ target, children }: { target: ScreenTarget | null; children?: React.ReactNode }): React.JSX.Element {
  const screen = useScreenSettings(target);
  const { settings, own, saving, error, savedNotice } = screen;
  const isUnknown = settings === null;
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
        <Fragment key={scope}>
          <ModelSettings {...shown} />
          <RepairBudgets {...shown} />
          <FinishedWork {...shown} />
          <Languages {...shown} />
        </Fragment>
      )}
      <div className="go-panel-card go-panel-folds">
        {shown === null ? null : <Fold title="Дополнительно">{() => <MoreSettings key={scope} {...shown} />}</Fold>}
        {children}
      </div>
    </div>
  );
}

/** Mounted directly in BB's plugin settings section. */
export function SettingsSection(): React.JSX.Element {
  return <SettingsTab target={null} />;
}
