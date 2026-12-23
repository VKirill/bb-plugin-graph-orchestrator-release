import { useCallback, useState } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  type experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type {
  GitDeliverySettings,
  OrchestratorSettings,
  ProjectSettingsChanges,
  ProjectSettingsOutput,
  ProjectSettingsUpdateInput,
  RoleModelBinding,
  SettingsUpdateInput,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { codeCanBeReadByAnother } from "@/src/shared/model-maker";
import { DEFAULT_GIT_DELIVERY, withChanges } from "../models/settings-changes";
import { baseBranchProblem, branchPrefixProblem, COMMON_BASE_BRANCH_NOTE } from "./branch-name";
import { ModelDisplayChip, resolveModelDisplay } from "./model-display";
import { useOptionalNavigate, useOptionalProviders } from "./optional-bb";
import { plural, WHERE_OWN_SETTINGS_STAY } from "./run-words";
import { useAction, useTargetData } from "./target-data";
import { TextSetting } from "./text-setting";

interface SidebarRoleDescriptor {
  roleId: string;
  label: string;
  hint: string;
}

const PRIMARY_ROLE_DESCRIPTORS: readonly SidebarRoleDescriptor[] = [
  { roleId: "pm-readonly", label: "AI-PM · Диалог и идеи", hint: "обсуждение, прожарка и постановка задач" },
  { roleId: "research-arch", label: "Ресерч 1 · Архитектура", hint: "модули, границы и затронутые файлы" },
  { roleId: "research-patterns", label: "Ресерч 2 · Паттерны", hint: "стиль кода, тесты и правила проекта" },
  { roleId: "research-deps", label: "Ресерч 3 · Зависимости", hint: "интеграции, миграции и внешние риски" },
  { roleId: "code-worker", label: "Backend · Код и API", hint: "сервер, логика, база данных и тесты" },
  { roleId: "frontend-worker", label: "Frontend / Design / 3D", hint: "интерфейс, вёрстка, дизайн и 3D" },
  { roleId: "content-writer", label: "Посты · Автор", hint: "тексты для Threads, Telegram и сайтов" },
  { roleId: "content-editor", label: "Посты · Редактор", hint: "проверка голоса, стиля и фактов" },
  { roleId: "marketing-strategist", label: "Маркетинг и реклама", hint: "стратегия, офферы и гипотезы" },
];

const QUALITY_ROLE_DESCRIPTORS: readonly SidebarRoleDescriptor[] = [
  { roleId: "spec-architect", label: "Архитектор и план", hint: "спецификации, ADR и волны задач" },
  { roleId: "plan-critic", label: "Критик плана", hint: "холодная проверка плана до старта" },
  { roleId: "spec-critic", label: "Верификатор по плану", hint: "проверяет, сделано ли всё задуманное" },
  { roleId: "code-critic", label: "Ревьюер кода", hint: "поиск багов и регрессий" },
  { roleId: "security-critic", label: "Секьюрити-ревьюер", hint: "секреты, права доступа и инъекции" },
  { roleId: "visual-critic", label: "Визуальный критик", hint: "проверка экранов и адаптивности" },
  { roleId: "fixer", label: "Быстрый фиксер", hint: "первый круг исправления замечаний" },
  { roleId: "fixer-strong", label: "Усиленный фиксер", hint: "сложные ошибки после эскалации" },
];

interface ScreenSettings {
  /** What the fields show. Null until it is known whose settings these are: a change of the common ones reaches every project. */
  settings: OrchestratorSettings | null;
  /** Null while the common settings hold here. */
  own: ProjectSettingsChanges | null;
  /** How many values the project has of its own, also while they do not hold. */
  ownCount: number;
  loading: boolean;
  saving: boolean;
  /** The latest reading failed, so these may be the settings of somebody else by now. */
  isStale: boolean;
  error: string;
  savedNotice: string;
  refresh(): void;
  /** Into the settings that are shown. Whatever a project cannot have of its own goes through `saveCommon`. */
  save(changes: ProjectSettingsChanges): void;
  saveCommon(changes: SettingsUpdateInput): void;
  choose(isOwn: boolean): void;
  forgetOwn(): void;
}

function countOf({ roleModels, gitDelivery, ...fields }: ProjectSettingsChanges): number {
  return [roleModels ?? {}, gitDelivery ?? {}, fields].reduce((count, part) => count + Object.keys(part).length, 0);
}

function useScreenSettings(projectId: string | null): ScreenSettings {
  const rpc = useRpc<typeof rpcContract>();
  const common = useTargetData("settings", () => rpc.call("settingsGet", null), "Не удалось загрузить общие настройки");
  const project = useTargetData(
    projectId, () => rpc.call("projectSettingsGet", { projectId: projectId! }), "Не удалось узнать, какие настройки действуют в этом проекте",
  );
  const action = useAction(projectId ?? "settings", "Не удалось сохранить настройки");
  /** Shown while it is being saved; gone when the server refuses. */
  const [pending, setPending] = useState<OrchestratorSettings | null>(null);
  const { busy, run } = action;
  const { refresh: refreshCommon } = common;
  const { refresh: refreshProject } = project;

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { type, projectId: changed } = (payload ?? {}) as { type?: unknown; projectId?: unknown };
    if (type !== "settings.updated" || (changed !== undefined && changed !== projectId)) return;
    if (changed === undefined) void refreshCommon();
    void refreshProject();
  }, [projectId, refreshCommon, refreshProject]));

  const isStale = project.error !== "" || common.error !== "";
  const own = project.data?.isOwn === true ? project.data.changes : null;
  const stored = projectId !== null && project.data === null ? null : own === null ? common.data : project.data!.settings;

  const change = (id: string, act: () => Promise<string>, changes: SettingsUpdateInput = {}): void => {
    if (stored === null || busy !== null || isStale) return;
    setPending(withChanges(stored, changes));
    void run(id, async () => ({ ok: true, notice: await act() })).finally(() => setPending(null));
  };
  const changeProject = (id: string, input: Omit<ProjectSettingsUpdateInput, "projectId">, noticeOf: (now: ProjectSettingsOutput) => string): void =>
    change(id, async () => {
      const now = await rpc.call("projectSettingsUpdate", { projectId: projectId!, ...input });
      project.put(now);
      return noticeOf(now);
    }, input.changes);
  const saveCommon = (changes: SettingsUpdateInput): void => change("save", async () => {
    common.put({ ...await rpc.call("settingsUpdate", changes), envCatalogStatus: common.data?.envCatalogStatus ?? {} });
    return "Сохранено для всех проектов.";
  }, changes);

  return {
    settings: pending ?? stored,
    own,
    ownCount: countOf(project.data?.changes ?? {}),
    loading: stored === null && (common.loading || project.loading),
    saving: busy !== null,
    isStale,
    error: [action.error, project.error, common.error].find((text) => text !== "") ?? "",
    savedNotice: action.notice,
    refresh: () => { void refreshCommon(); void refreshProject(); },
    save: own === null ? saveCommon : (changes) => changeProject("save", { changes }, ({ isOwn }) => (isOwn
      ? "Сохранено только для этого проекта."
      : "Значение сохранено на будущее, но сейчас здесь действуют общие настройки: их включили в другом месте.")),
    saveCommon,
    choose: (isOwn) => changeProject("choose", { isOwn }, (now) => (now.isOwn ? "Теперь здесь действуют свои настройки." : "Теперь здесь действуют общие настройки.")),
    forgetOwn: () => changeProject("forget", { reset: true }, () => "Свои значения забыты, везде стоят общие."),
  };
}

/** Marks a value that differs here from the common settings, or would if those changed. */
function OwnMark({ shown }: { shown: boolean }): React.JSX.Element | null {
  return shown ? <span className="go-sidebar-own">своё</span> : null;
}

/** Whose settings hold in this project. */
function SettingsChoice({ screen }: { screen: ScreenSettings }): React.JSX.Element {
  const { own, ownCount } = screen;
  const isLocked = screen.saving || screen.isStale;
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
    <section className="go-sidebar-card" aria-label="Чьи настройки действуют в этом проекте">
      <div className="go-sidebar-toggle-row" role="group" aria-label="Настройки этого проекта">
        {choice(false, "Общие для всех проектов")}
        {choice(true, "Свои для этого проекта")}
      </div>
      {own === null ? (
        <p className="go-sidebar-muted">
          Изменения здесь подействуют на все проекты. {WHERE_OWN_SETTINGS_STAY}
          {ownCount === 0 ? "" : " Свои настройки этого проекта сохранены (" + values + ") и вернутся, если снова выбрать «Свои»."}
        </p>
      ) : (
        <p className="go-sidebar-muted">
          Изменения здесь подействуют только на этот проект. {ownCount === 0
            ? "Своих значений пока нет, везде стоят общие."
            : "Свои значения отмечены словом «своё», остальные берутся из общих настроек."}
        </p>
      )}
      {own === null || ownCount === 0 ? null : isAsked ? (
        <div className="go-sidebar-question" role="group" aria-label="Вернуть общие настройки">
          <p className="go-sidebar-muted">Забыть всё, что настроено только для этого проекта ({values})? Отменить это нельзя.</p>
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

function toPickerValue(binding: RoleModelBinding): ExperimentalProviderModelPickerValue {
  return {
    providerId: binding.providerId,
    model: binding.model,
    reasoningLevel: binding.reasoningLevel,
    ...(binding.serviceTier !== undefined ? { serviceTier: binding.serviceTier } : {}),
  };
}

function fromPickerValue(value: ExperimentalProviderModelPickerValue): RoleModelBinding | null {
  const providerId = value.providerId.trim();
  const model = value.model.trim();
  const reasoningLevel = value.reasoningLevel.trim();
  if (providerId === "" || model === "" || reasoningLevel === "") {
    return null;
  }
  return {
    providerId,
    model,
    reasoningLevel,
    ...(value.serviceTier !== undefined && value.serviceTier.trim() !== ""
      ? { serviceTier: value.serviceTier.trim() }
      : {}),
  };
}

function SidebarRolePickerRow(props: {
  role: SidebarRoleDescriptor;
  binding: RoleModelBinding | null;
  /** Whether the project has chosen it itself; null while the common settings are shown. */
  isOwn: boolean | null;
  providersState: ReturnType<typeof experimental_useProviders>;
  disabled: boolean;
  onChange(next: RoleModelBinding | null): void;
}): React.JSX.Element {
  // Opening the picker changes nothing: the old model stays until another one is chosen.
  const [isPicking, setIsPicking] = useState(false);
  const providers = props.providersState.providers;
  const firstProviderId = providers[0]?.id ?? "";
  const providersReady = props.providersState.status === "ready" && providers.length > 0;
  const bindingProviderKnown = props.binding === null || providers.some((provider) => provider.id === props.binding?.providerId);

  const pickerValue: ExperimentalProviderModelPickerValue | null = props.binding !== null && bindingProviderKnown
    ? toPickerValue(props.binding)
    : isPicking && firstProviderId !== ""
      ? { providerId: firstProviderId, model: "", reasoningLevel: "high" }
      : null;

  const handlePickerChange = useCallback((next: ExperimentalProviderModelPickerValue) => {
    const parsed = fromPickerValue(next);
    if (parsed !== null) {
      setIsPicking(false);
      props.onChange(parsed);
    }
  }, [props]);

  const handleReset = useCallback(() => {
    setIsPicking(false);
    props.onChange(null);
  }, [props]);

  return (
    <div className="go-sidebar-model-row">
      <div className="go-sidebar-model-head">
        <div>
          <strong>{props.role.label} <OwnMark shown={props.isOwn === true} /></strong>
          <span>{props.role.hint}</span>
        </div>
        {props.binding !== null ? (
          <button
            type="button"
            className="go-sidebar-reset-link"
            disabled={props.disabled}
            onClick={handleReset}
          >
            {props.isOwn === null ? "Сбросить" : "Убрать выбор"}
          </button>
        ) : null}
      </div>

      {providersReady && pickerValue !== null ? (
        <div className="go-sidebar-picker-wrap">
          <ProviderModelPicker
            value={pickerValue}
            onChange={handlePickerChange}
            align="start"
            disabled={props.disabled}
            className="go-sidebar-model-picker"
          />
          {isPicking ? (
            <button type="button" className="go-sidebar-small-btn" onClick={() => setIsPicking(false)}>Отмена</button>
          ) : null}
        </div>
      ) : props.binding === null ? (
        <button
          type="button"
          className="go-sidebar-pick-btn"
          disabled={props.disabled || !providersReady}
          onClick={() => setIsPicking(true)}
        >
          <BbIcon name="SlidersHorizontal" className="go-sidebar-inline-icon" aria-hidden="true" />
          <span>{providersReady ? "По умолчанию · выбрать модель" : "По умолчанию (каталог загружается)"}</span>
        </button>
      ) : (
        <div className="go-sidebar-model-fallback">
          {(() => {
            const fallbackEntry = resolveModelDisplay(props.binding, providers);
            return fallbackEntry !== null
              ? <ModelDisplayChip entry={fallbackEntry} showCount={false} />
              : <span>{props.binding.model}</span>;
          })()}
          {providersReady && !bindingProviderKnown ? (
            <button
              type="button"
              className="go-sidebar-small-btn"
              disabled={props.disabled}
              onClick={() => setIsPicking(true)}
            >
              Выбрать из доступных
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Mount it with the project as its key: what is typed or asked here belongs to one project. */
export function ModelsTab({ projectId }: { projectId: string | null }): React.JSX.Element {
  const screen = useScreenSettings(projectId);
  const { settings, own, saving, error, savedNotice, save } = screen;
  const isLocked = saving || screen.isStale;
  // A text or a list that stands open belongs to the settings it was opened for. When those change, it is gone.
  const scope = own === null ? "common" : "own";
  const providersState = useOptionalProviders();
  const navigate = useOptionalNavigate();

  if (settings === null) {
    return screen.loading ? <p className="go-sidebar-muted">Загружаем настройки…</p> : (
      <div className="go-sidebar-error" role="alert">
        {error === "" ? "Настройки недоступны." : error}{" "}
        <button type="button" className="go-sidebar-small-btn" onClick={screen.refresh}>Загрузить ещё раз</button>
      </div>
    );
  }

  const workers = settings.maxParallelWorkers;
  const quality = settings.defaultQualityLoopMode;
  const roles = (descriptors: readonly SidebarRoleDescriptor[]) => descriptors.map((role) => (
    <SidebarRolePickerRow
      key={scope + role.roleId}
      role={role}
      binding={settings.roleModels[role.roleId] ?? null}
      isOwn={own === null ? null : Object.hasOwn(own.roleModels ?? {}, role.roleId)}
      providersState={providersState}
      disabled={isLocked}
      onChange={(next) => save({ roleModels: { [role.roleId]: next } })}
    />
  ));

  return (
    <div className="go-sidebar-stack">
      {projectId !== null ? <SettingsChoice screen={screen} /> : (
        <div className="go-sidebar-global-banner" role="note">
          <BbIcon name="Globe" className="go-sidebar-inline-icon" aria-hidden="true" />
          <div>
            <strong>Общие настройки</strong>
            <span>Они действуют во всех проектах. {WHERE_OWN_SETTINGS_STAY}</span>
          </div>
        </div>
      )}

      {error === "" ? null : (
        <div className="go-sidebar-error" role="alert">
          {error}{" "}
          {screen.isStale ? <button type="button" className="go-sidebar-small-btn" onClick={screen.refresh}>Загрузить ещё раз</button> : null}
        </div>
      )}
      {saving ? <p className="go-sidebar-muted" role="status">Сохраняем…</p> : null}
      {!saving && savedNotice !== "" ? <p className="go-sidebar-notice" role="status">{savedNotice}</p> : null}

      <section className="go-sidebar-card" aria-label="Основные специальности">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Основные роли</h3>
            <p>Нажмите на модель, чтобы поменять провайдера или уровень мышления.</p>
          </div>
        </div>
        {codeCanBeReadByAnother(settings.roleModels) ? null : (
          <p className="go-sidebar-error" role="alert">
            Код пишет и проверяет одна и та же компания. Модели одной компании пропускают одни и те же ошибки: выберите для
            проверки кода или задания модель другой компании.
          </p>
        )}
        <div className="go-sidebar-model-table">
          {roles(PRIMARY_ROLE_DESCRIPTORS)}
        </div>
      </section>

      <details className="go-sidebar-card go-sidebar-disclosure">
        <summary className="go-sidebar-disclosure-summary">
          <div>
            <h3>Архитектура, проверка и правки</h3>
            <span>{QUALITY_ROLE_DESCRIPTORS.length} ролей ревью, верификации и фиксеров</span>
          </div>
          <BbIcon name="ChevronDown" className="go-sidebar-chevron" aria-hidden="true" />
        </summary>
        <div className="go-sidebar-model-table go-sidebar-disclosure-body">
          {roles(QUALITY_ROLE_DESCRIPTORS)}
        </div>
      </details>

      <section className="go-sidebar-card" aria-label="Качество и параллельность">
        {own !== null ? <h3>Как работать</h3> : (
          <>
            <h3>Цикл качества</h3>
            <div className="go-sidebar-toggle-row" role="group" aria-label="Режим качества">
              <button
                type="button"
                className={quality === "blockers-only" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                aria-pressed={quality === "blockers-only"}
                disabled={isLocked}
                onClick={() => screen.saveCommon({ defaultQualityLoopMode: "blockers-only" })}
              >
                Только блокеры
              </button>
              <button
                type="button"
                className={quality === "zero-bug-hunt" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                aria-pressed={quality === "zero-bug-hunt"}
                disabled={isLocked}
                onClick={() => screen.saveCommon({ defaultQualityLoopMode: "zero-bug-hunt" })}
              >
                Без багов
              </button>
            </div>
          </>
        )}
        <div className="go-sidebar-workers-row">
          <span>Параллельные исполнители <OwnMark shown={own?.maxParallelWorkers !== undefined} /></span>
          <div className="go-sidebar-stepper">
            <button type="button" aria-label="Уменьшить число исполнителей" disabled={isLocked || workers <= 1} onClick={() => save({ maxParallelWorkers: Math.max(1, workers - 1) })}>−</button>
            <strong>{workers}</strong>
            <button type="button" aria-label="Увеличить число исполнителей" disabled={isLocked || workers >= 32} onClick={() => save({ maxParallelWorkers: Math.min(32, workers + 1) })}>+</button>
          </div>
        </div>
        {(() => {
          const gitDelivery: GitDeliverySettings = settings.gitDelivery ?? DEFAULT_GIT_DELIVERY;
          const isOwnGit = (field: keyof GitDeliverySettings): boolean => own?.gitDelivery?.[field] !== undefined;
          const updateGit = (patch: Partial<GitDeliverySettings>) => {
            save({ gitDelivery: patch });
          };
          return (
            <details className="go-sidebar-card go-sidebar-disclosure">
              <summary className="go-sidebar-disclosure-summary">
                <div>
                  <h3>Git и доставка</h3>
                  <span>
                    {gitDelivery.worktreeIsolation === "managed-worktree" ? "Своя копия" : "Общая папка"}
                    {" · "}
                    {gitDelivery.deliveryTarget === "merge-to-main-and-push"
                      ? "Слияние в основную ветку"
                      : gitDelivery.deliveryTarget === "open-pr"
                        ? "Запрос на слияние"
                        : gitDelivery.deliveryTarget === "push-branch"
                          ? "Отправка ветки"
                          : "Только на компьютере"}
                  </span>
                </div>
                <BbIcon name="ChevronDown" className="go-sidebar-chevron" aria-hidden="true" />
              </summary>
              <div className="go-sidebar-model-table go-sidebar-disclosure-body">
                {isOwnGit("worktreeIsolation") ? <p className="go-sidebar-muted">Где работают агенты <OwnMark shown /></p> : null}
                <div className="go-sidebar-toggle-row" role="group" aria-label="Где работают агенты">
                  <button
                    type="button"
                    className={gitDelivery.worktreeIsolation === "managed-worktree" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                    aria-pressed={gitDelivery.worktreeIsolation === "managed-worktree"}
                    disabled={isLocked}
                    onClick={() => updateGit({ worktreeIsolation: "managed-worktree" })}
                  >
                    Своя копия проекта
                  </button>
                  <button
                    type="button"
                    className={gitDelivery.worktreeIsolation === "shared-checkout" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                    aria-pressed={gitDelivery.worktreeIsolation === "shared-checkout"}
                    disabled={isLocked}
                    onClick={() => updateGit({ worktreeIsolation: "shared-checkout" })}
                  >
                    Общая папка
                  </button>
                </div>

                <label className="go-sidebar-field">
                  <span>Куда доставлять после проверки <OwnMark shown={isOwnGit("deliveryTarget")} /></span>
                  <select
                    value={gitDelivery.deliveryTarget}
                    disabled={isLocked}
                    onChange={(event) => updateGit({ deliveryTarget: event.target.value as GitDeliverySettings["deliveryTarget"] })}
                  >
                    <option value="open-pr">Отправить ветку и открыть запрос на слияние</option>
                    <option value="merge-to-main-and-push">Слить в основную ветку и отправить (может выложить на сайт)</option>
                    <option value="push-branch">Только отправить ветку</option>
                    <option value="commit-only">Только сохранить на компьютере</option>
                  </select>
                </label>

                <TextSetting
                  key={scope + "-prefix"}
                  label="Начало названия новых веток"
                  mark={<OwnMark shown={isOwnGit("branchPrefix")} />}
                  value={gitDelivery.branchPrefix}
                  disabled={isLocked}
                  problemOf={branchPrefixProblem}
                  onCommit={(branchPrefix) => updateGit({ branchPrefix })}
                />
                <TextSetting
                  key={scope + "-base"}
                  label="Основная ветка"
                  mark={<OwnMark shown={isOwnGit("baseBranch")} />}
                  {...(own === null ? { value: gitDelivery.baseBranch, note: COMMON_BASE_BRANCH_NOTE } : {
                    // The common "main" says nothing about this project, so it is not shown as its main branch.
                    value: isOwnGit("baseBranch") || gitDelivery.baseBranch !== DEFAULT_GIT_DELIVERY.baseBranch ? gitDelivery.baseBranch : "",
                    placeholder: "какую назовёт проект",
                    note: "Проект называет её сам. Впишите другую, только если работа должна уходить туда.",
                  })}
                  disabled={isLocked}
                  problemOf={baseBranchProblem}
                  onCommit={(baseBranch) => updateGit({ baseBranch })}
                />

                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.autoCleanupWorktree}
                    disabled={isLocked}
                    onChange={(event) => updateGit({ autoCleanupWorktree: event.target.checked })}
                  />
                  <span>Удалять копию проекта после сдачи <OwnMark shown={isOwnGit("autoCleanupWorktree")} /></span>
                </label>
                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.prAutoComment}
                    disabled={isLocked}
                    onChange={(event) => updateGit({ prAutoComment: event.target.checked })}
                  />
                  <span>Писать отчёт в запрос на слияние <OwnMark shown={isOwnGit("prAutoComment")} /></span>
                </label>
                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.deleteBranchAfterMerge}
                    disabled={isLocked}
                    onChange={(event) => updateGit({ deleteBranchAfterMerge: event.target.checked })}
                  />
                  <span>Удалять ветку после слияния <OwnMark shown={isOwnGit("deleteBranchAfterMerge")} /></span>
                </label>
              </div>
            </details>
          );
        })()}
        {own === null ? null : (
          <p className="go-sidebar-muted">Остальные настройки у всех проектов общие. Они на странице настроек плагина.</p>
        )}
        {navigate !== null ? (
          <button
            type="button"
            className="go-sidebar-secondary-btn"
            onClick={() => navigate.experimental_toSettings()}
          >
            <BbIcon name="Settings" className="go-sidebar-inline-icon" aria-hidden="true" />
            <span>Все настройки плагина</span>
          </button>
        ) : null}
      </section>
    </div>
  );
}
