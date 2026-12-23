import { MOST_PARALLEL_WORKERS } from "@/src/contracts/limits";
import { useCallback, useMemo, useState } from "react";
import {
  experimental_ProviderModelPicker,
  experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import {
  settingsUpdateInputSchema,
  type GitDeliverySettings,
  type OrchestratorLanguageMode,
  type OrchestratorSettings,
  type ParentChatNotificationsMode,
  type QualityLoopMode,
  type RoleModelBinding,
} from "@/src/contracts/pm-schemas";
import type { VkCapabilities, rpcContract } from "@/src/contracts/rpc";
import { codeCanBeReadByAnother } from "@/src/shared/model-maker";
import { DEFAULT_GIT_DELIVERY } from "../models/settings-changes";
import { baseBranchProblem, branchPrefixProblem, COMMON_BASE_BRANCH_NOTE } from "./branch-name";
import { ModelDisplayChip, resolveModelDisplay } from "./model-display";
import {
  changesOfDraft,
  hasChanges,
  linesOf,
  NO_CHANGES,
  type SettingsDraft,
  withDraft,
} from "./settings-draft";
import { WHERE_OWN_SETTINGS_STAY } from "./run-words";
import { TabBar } from "./tab-bar";
import { useAction, useTargetData } from "./target-data";

type SettingsTabId = "roles" | "quality" | "git-github" | "memory" | "bb-core";

type ProvidersState = ReturnType<typeof experimental_useProviders>;

const ProviderModelPicker = experimental_ProviderModelPicker;

const SETTINGS_TABS: readonly { id: SettingsTabId; label: string }[] = [
  { id: "roles", label: "Модели" },
  { id: "quality", label: "Качество и осторожные места" },
  { id: "git-github", label: "Git и доставка" },
  { id: "memory", label: "Память и ключи" },
  { id: "bb-core", label: "Возможности BB" },
];

const STANDARD_ROLE_IDS = [
  "pm-readonly",
  "research-arch",
  "research-patterns",
  "research-deps",
  "spec-architect",
  "plan-critic",
  "code-worker",
  "frontend-worker",
  "content-writer",
  "content-editor",
  "marketing-strategist",
  "fixer",
  "fixer-strong",
  "spec-critic",
  "code-critic",
  "security-critic",
  "visual-critic",
] as const;

const ROLE_LABELS: Record<string, string> = {
  "pm-readonly": "ИИ-менеджер: разговор и идеи",
  "research-arch": "Исследователь: архитектура",
  "research-patterns": "Исследователь: стиль кода",
  "research-deps": "Исследователь: связи и риски",
  "spec-architect": "Архитектор и план",
  "plan-critic": "Проверяющий план",
  "code-worker": "Программист: сервер",
  "frontend-worker": "Программист: экраны, дизайн, 3D",
  "content-writer": "Автор текстов",
  "content-editor": "Редактор текстов",
  "marketing-strategist": "Маркетинг и реклама",
  fixer: "Исправляет первым",
  "fixer-strong": "Исправляет сложное",
  "spec-critic": "Сверяет с заданием",
  "code-critic": "Проверяет код",
  "security-critic": "Проверяет безопасность",
  "visual-critic": "Проверяет экраны",
};

const VK_HOOK_KEYS: readonly (keyof VkCapabilities)[] = [
  "sessionPolicy",
  "requiredSessionPolicy",
  "contextContributions",
  "keyedThreadSpawn",
  "findByKey",
  "findByPluginMetadata",
  "systemNotice",
  "detachedToolCall",
  "isolatedSchedules",
  "pluginLifecycle",
  "threadInstructions",
];

const VK_HOOK_LABELS: Record<keyof VkCapabilities, string> = {
  sessionPolicy: "Ограничения чата",
  requiredSessionPolicy: "Обязательные ограничения чата",
  contextContributions: "Добавки к контексту",
  keyedThreadSpawn: "Чат по ключу",
  findByKey: "Поиск чата по ключу",
  findByPluginMetadata: "Поиск чата по данным плагина",
  systemNotice: "Системное сообщение",
  detachedToolCall: "Отложенный вызов инструмента",
  isolatedSchedules: "Отдельные расписания",
  pluginLifecycle: "Спокойная остановка плагина",
  threadInstructions: "Указания для чата",
};

function numericInputValue(value: string, minimum: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return minimum;
  }
  return Math.trunc(parsed);
}

interface RoleModelRowProps {
  roleId: string;
  binding: RoleModelBinding | null;
  providersState: ProvidersState;
  disabled: boolean;
  onChange(binding: RoleModelBinding | null): void;
}

function RoleModelRow(props: RoleModelRowProps): React.JSX.Element {
  const binding = props.binding;
  const providerOptions = props.providersState.providers;
  const providersReady =
    props.providersState.status === "ready" &&
    providerOptions.length > 0 &&
    (binding === null || providerOptions.some((provider) => provider.id === binding.providerId));

  if (binding === null) {
    return (
      <div className="go-role-row">
        <div>
          <strong>{ROLE_LABELS[props.roleId] ?? props.roleId}</strong>
          <p className="go-muted">Модель выберет оркестратор.</p>
        </div>
        <button
          type="button"
          className="go-btn go-btn-small"
          disabled={props.disabled}
          onClick={() => {
            const providerId = providerOptions[0]?.id ?? "manual-provider";
            props.onChange({ providerId, model: "default", reasoningLevel: "default" });
          }}
        >
          Выбрать модель
        </button>
      </div>
    );
  }

  const updateBinding = (patch: Partial<RoleModelBinding>): void => {
    props.onChange({ ...binding, ...patch });
  };

  return (
    <div className="go-role-row go-role-row-bound">
      <div className="go-role-row-head">
        <div>
          <strong>{ROLE_LABELS[props.roleId] ?? props.roleId}</strong>
          <div className="go-muted">
            {(() => {
              const entry = resolveModelDisplay(binding, providerOptions);
              return entry !== null ? (
                <ModelDisplayChip entry={entry} compact showCount={false} />
              ) : (
                <span>{binding.model}</span>
              );
            })()}
          </div>
        </div>
        <button
          type="button"
          className="go-btn go-btn-small"
          disabled={props.disabled}
          onClick={() => props.onChange(null)}
        >
          Убрать выбор
        </button>
      </div>

      {providersReady ? (
        <ProviderModelPicker
          value={{
            providerId: binding.providerId,
            model: binding.model,
            reasoningLevel: binding.reasoningLevel,
            ...(binding.serviceTier !== undefined ? { serviceTier: binding.serviceTier } : {}),
          } satisfies ExperimentalProviderModelPickerValue}
          onChange={(next) => {
            updateBinding({
              providerId: next.providerId,
              model: next.model,
              reasoningLevel: next.reasoningLevel,
              ...(next.serviceTier !== undefined ? { serviceTier: next.serviceTier } : { serviceTier: undefined }),
            });
          }}
          disabled={props.disabled}
          className="go-model-picker"
        />
      ) : (
        <div className="go-settings-grid go-role-fallback-grid">
          <div className="go-field">
            <label htmlFor={"provider-" + props.roleId}>Поставщик</label>
            {providerOptions.length > 0 ? (
              <select
                id={"provider-" + props.roleId}
                value={binding.providerId}
                disabled={props.disabled}
                onChange={(event) => updateBinding({ providerId: event.target.value })}
              >
                {!providerOptions.some((provider) => provider.id === binding.providerId) ? (
                  <option value={binding.providerId}>{binding.providerId}</option>
                ) : null}
                {providerOptions.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.id}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={"provider-" + props.roleId}
                type="text"
                value={binding.providerId}
                disabled={props.disabled}
                onChange={(event) => updateBinding({ providerId: event.target.value })}
              />
            )}
          </div>
          <div className="go-field">
            <label htmlFor={"model-" + props.roleId}>Модель</label>
            <input
              id={"model-" + props.roleId}
              type="text"
              value={binding.model}
              disabled={props.disabled}
              onChange={(event) => updateBinding({ model: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor={"reasoning-" + props.roleId}>Глубина размышления</label>
            <input
              id={"reasoning-" + props.roleId}
              type="text"
              value={binding.reasoningLevel}
              disabled={props.disabled}
              onChange={(event) => updateBinding({ reasoningLevel: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor={"tier-" + props.roleId}>Уровень обслуживания</label>
            <input
              id={"tier-" + props.roleId}
              type="text"
              value={binding.serviceTier ?? ""}
              disabled={props.disabled}
              onChange={(event) => {
                const serviceTier = event.target.value.trim();
                updateBinding({ serviceTier: serviceTier === "" ? undefined : serviceTier });
              }}
            />
          </div>
          <p className="go-muted go-role-catalog-note">
            Список моделей BB сейчас недоступен, поэтому название можно вписать вручную.
          </p>
        </div>
      )}
    </div>
  );
}

export function OrchestratorSettingsSection(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const providersState = experimental_useProviders();
  const [activeTab, setActiveTab] = useState<SettingsTabId>("roles");
  const stored = useTargetData("settings", () => rpc.call("settingsGet", null), "Не удалось загрузить настройки");
  const runtime = useTargetData("status", () => rpc.call("status", null), "Не удалось узнать возможности BB");
  const [draft, setDraft] = useState<SettingsDraft>(NO_CHANGES);
  const action = useAction("settings", "Не удалось сохранить настройки");
  const { data: saved, refresh } = stored;
  const settings = useMemo(() => (saved === null ? null : withDraft(saved, draft)), [draft, saved]);
  const status = runtime.data;
  const saving = action.busy !== null;

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { type?: unknown } | null)?.type === "settings.updated") void refresh();
  }, [refresh]));

  const patchSettings = (fields: SettingsDraft["fields"]): void =>
    setDraft((now) => ({ ...now, fields: { ...now.fields, ...fields } }));
  const patchGit = (git: SettingsDraft["git"]): void => setDraft((now) => ({ ...now, git: { ...now.git, ...git } }));
  const patchLines = (lines: SettingsDraft["lines"]): void => setDraft((now) => ({ ...now, lines: { ...now.lines, ...lines } }));
  const updateRoleBinding = (roleId: string, binding: RoleModelBinding | null): void =>
    setDraft((now) => ({ ...now, roles: { ...now.roles, [roleId]: binding } }));

  const saveSettings = (): void => {
    void action.run("save", async () => {
      if (saved === null) return { ok: false, error: "Настройки ещё не загружены." };
      const branchProblem = (draft.git.branchPrefix === undefined ? null : branchPrefixProblem(draft.git.branchPrefix)) ??
        (draft.git.baseBranch === undefined ? null : baseBranchProblem(draft.git.baseBranch));
      if (branchProblem !== null) return { ok: false, error: "Не сохранено: проверьте названия веток. " + branchProblem };
      const parsed = settingsUpdateInputSchema.safeParse(changesOfDraft(draft));
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return { ok: false, error: "Не сохранено: проверьте поле " + (issue?.path.join(".") ?? "") + ". " + (issue?.message ?? "") };
      }
      const next = await rpc.call("settingsUpdate", parsed.data);
      stored.put({ ...next, envCatalogStatus: saved.envCatalogStatus });
      setDraft(NO_CHANGES);
      return { ok: true, notice: "Настройки сохранены." };
    });
  };

  const roleIds = useMemo(() => {
    const extra = Object.keys(settings?.roleModels ?? {}).filter(
      (roleId) => !(STANDARD_ROLE_IDS as readonly string[]).includes(roleId),
    );
    return [...STANDARD_ROLE_IDS, ...extra];
  }, [settings]);

  if (settings === null || saved === null) {
    return stored.error === "" ? <p className="go-loading">Загружаем настройки…</p> : (
      <div className="go-settings-section">
        <div className="go-error" role="alert">{stored.error}</div>
        <button type="button" className="go-btn" disabled={stored.loading} onClick={() => void refresh()}>Загрузить ещё раз</button>
      </div>
    );
  }

  const disabled = saving;

  return (
    <section className="go-settings-section" aria-label="Настройки граф-оркестратора">
      <div className="go-settings-toolbar">
        <p className="go-muted">
          {hasChanges(draft) ? "Есть несохранённые изменения." : "Настройки действуют во всех проектах. " + WHERE_OWN_SETTINGS_STAY}
        </p>
        <button type="button" className="go-btn go-btn-primary" disabled={disabled || !hasChanges(draft)} onClick={saveSettings}>
          {saving ? "Сохраняем…" : "Сохранить"}
        </button>
      </div>

      {[stored.error, action.error].filter((text) => text !== "").map((text) => (
        <div key={text} className="go-error" role="alert">{text}</div>
      ))}
      {action.notice !== "" && !hasChanges(draft) ? <p className="go-save-notice" role="status">{action.notice}</p> : null}

      <TabBar<SettingsTabId>
        label="Разделы настроек" tabs={SETTINGS_TABS} active={activeTab} idBase="go-settings"
        onSelect={setActiveTab} className="go-settings-tabs" tabClass="go-seg" activeTabClass="go-seg-selected"
      />

      <div
        role="tabpanel"
        id="go-settings-panel-roles"
        aria-labelledby="go-settings-tab-roles"
        hidden={activeTab !== "roles"}
        className="go-settings-panel"
      >
        {codeCanBeReadByAnother(settings.roleModels) ? null : (
          <p className="go-error" role="alert">
            Код пишет и проверяет одна и та же компания. Модели одной компании пропускают одни и те же ошибки: выберите для
            проверки кода или задания модель другой компании.
          </p>
        )}
        <div className="go-role-list">
          {roleIds.map((roleId) => (
            <RoleModelRow
              key={roleId}
              roleId={roleId}
              binding={settings.roleModels[roleId] ?? null}
              providersState={providersState}
              disabled={disabled}
              onChange={(binding) => updateRoleBinding(roleId, binding)}
            />
          ))}
        </div>
      </div>

      <div
        role="tabpanel"
        id="go-settings-panel-quality"
        aria-labelledby="go-settings-tab-quality"
        hidden={activeTab !== "quality"}
        className="go-settings-panel"
      >
        <div className="go-settings-grid">
          <div className="go-field">
            <label htmlFor="go-default-quality-loop">Сколько замечаний исправлять</label>
            <select
              id="go-default-quality-loop"
              value={settings.defaultQualityLoopMode}
              disabled={disabled}
              onChange={(event) => patchSettings({ defaultQualityLoopMode: event.target.value as QualityLoopMode })}
            >
              <option value="blockers-only">Только те, что мешают сдать</option>
              <option value="zero-bug-hunt">Все, пока не останется ни одного</option>
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-docs-language">Язык документов проекта</label>
            <select
              id="go-docs-language"
              value={settings.docsLanguage ?? "en"}
              disabled={disabled}
              onChange={(event) =>
                patchSettings({
                  docsLanguage: event.target.value as OrchestratorLanguageMode,
                })
              }
            >
              <option value="en">Английский (советуем: расходует меньше)</option>
              <option value="ru">Русский</option>
              <option value="auto">Как в проекте</option>
            </select>
            <span className="go-muted">На нём пишутся AGENTS.md, заметки проекта и решения.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-chat-language">Язык ответов вам</label>
            <select
              id="go-chat-language"
              value={settings.chatLanguage ?? "ru"}
              disabled={disabled}
              onChange={(event) =>
                patchSettings({
                  chatLanguage: event.target.value as OrchestratorLanguageMode,
                })
              }
            >
              <option value="ru">Русский, простыми словами</option>
              <option value="en">Английский</option>
              <option value="auto">Как в вашем сообщении</option>
            </select>
            <span className="go-muted">На нём приходят ответы, вопросы и новости о работе.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-coder-fix-attempts">Сколько раз исправляет сам автор кода</label>
            <input
              id="go-coder-fix-attempts"
              type="number"
              min={0}
              max={10}
              value={settings.coderFixAttempts ?? 1}
              disabled={disabled}
              onChange={(event) =>
                patchSettings({
                  coderFixAttempts: Math.min(10, Math.max(0, numericInputValue(event.target.value, 0))),
                })
              }
            />
            <span className="go-muted">Потом замечания отдают другой модели.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-fixer-escalation-attempts">Сколько раз исправляет другая модель</label>
            <input
              id="go-fixer-escalation-attempts"
              type="number"
              min={0}
              max={10}
              value={settings.fixerEscalationAttempts ?? 1}
              disabled={disabled}
              onChange={(event) =>
                patchSettings({
                  fixerEscalationAttempts: Math.min(10, Math.max(0, numericInputValue(event.target.value, 0))),
                })
              }
            />
            <span className="go-muted">Начинается, когда попытки автора кончились.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-parent-chat-notifications">О чём писать в ваш чат</label>
            <select
              id="go-parent-chat-notifications"
              value={settings.parentChatNotifications ?? "errors-and-human"}
              disabled={disabled}
              onChange={(event) =>
                patchSettings({
                  parentChatNotifications: event.target.value as ParentChatNotificationsMode,
                })
              }
            >
              <option value="errors-and-human">О конце работы, вопросах и неполадках</option>
              <option value="all">То же и о начатых исправлениях</option>
              <option value="off">Только о конце, остановке и вопросах</option>
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-max-fix-blockers">Кругов исправлений, если исправлять только важное</label>
            <input
              id="go-max-fix-blockers"
              type="number"
              min={1}
              value={settings.maxFixRoundsBlockers}
              disabled={disabled}
              onChange={(event) => patchSettings({ maxFixRoundsBlockers: numericInputValue(event.target.value, 1) })}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-max-fix-zero">Кругов исправлений, если исправлять всё</label>
            <input
              id="go-max-fix-zero"
              type="number"
              min={1}
              value={settings.maxFixRoundsZeroBug}
              disabled={disabled}
              onChange={(event) => patchSettings({ maxFixRoundsZeroBug: numericInputValue(event.target.value, 1) })}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-max-workers">Сколько агентов работают одновременно</label>
            <input
              id="go-max-workers"
              type="number"
              min={1}
              max={MOST_PARALLEL_WORKERS}
              value={settings.maxParallelWorkers}
              disabled={disabled}
              onChange={(event) => patchSettings({ maxParallelWorkers: Math.min(MOST_PARALLEL_WORKERS, numericInputValue(event.target.value, 1)) })}
            />
          </div>
          <div className="go-checkbox-row">
            <input
              id="go-parallel-research"
              type="checkbox"
              checked={settings.parallelResearchEnabled ?? true}
              disabled={disabled}
              onChange={(event) => patchSettings({ parallelResearchEnabled: event.target.checked })}
            />
            <label htmlFor="go-parallel-research">Сначала изучать код, если в задаче что-то неясно</label>
          </div>
          <div className="go-checkbox-row">
            <input
              id="go-green-auto-advance"
              type="checkbox"
              checked={settings.allowGreenAutoAdvance}
              disabled={disabled}
              onChange={(event) => patchSettings({ allowGreenAutoAdvance: event.target.checked })}
            />
            <label htmlFor="go-green-auto-advance">Сдавать работу без вашего подтверждения, если замечаний нет</label>
          </div>
          <div className="go-field go-field-wide">
            <label htmlFor="go-slop-free-zones">Места, где нужна особая осторожность</label>
            <textarea
              id="go-slop-free-zones"
              rows={6}
              value={linesOf(saved, draft, "slopFreeZones")}
              disabled={disabled}
              onChange={(event) => patchLines({ slopFreeZones: event.target.value })}
            />
            <span className="go-muted">По одному пути или шаблону в строке. Такие правки читает ещё и проверяющий безопасность.</span>
          </div>
        </div>
      </div>

      <div
        role="tabpanel"
        id="go-settings-panel-git-github"
        aria-labelledby="go-settings-tab-git-github"
        hidden={activeTab !== "git-github"}
        className="go-settings-panel"
      >
        {(() => {
          const gitDelivery: GitDeliverySettings = settings.gitDelivery ?? DEFAULT_GIT_DELIVERY;
          return (
            <div className="go-settings-grid">
              <div className="go-field">
                <label htmlFor="go-git-worktree-isolation">Где работают агенты</label>
                <select
                  id="go-git-worktree-isolation"
                  value={gitDelivery.worktreeIsolation}
                  disabled={disabled}
                  onChange={(event) =>
                    patchGit({
                      worktreeIsolation: event.target.value as GitDeliverySettings["worktreeIsolation"],
                    })
                  }
                >
                  <option value="managed-worktree">У каждой работы своя копия проекта (советуем)</option>
                  <option value="shared-checkout">Все в общей папке проекта</option>
                </select>
                <span className="go-muted">В своей копии работа не мешает вам и другим.</span>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-delivery-target">Что делать, когда всё проверено</label>
                <select
                  id="go-git-delivery-target"
                  value={gitDelivery.deliveryTarget}
                  disabled={disabled}
                  onChange={(event) =>
                    patchGit({
                      deliveryTarget: event.target.value as GitDeliverySettings["deliveryTarget"],
                    })
                  }
                >
                  <option value="open-pr">Отправить ветку в GitHub и открыть запрос на слияние</option>
                  <option value="merge-to-main-and-push">Слить в основную ветку и отправить (может выложить на сайт)</option>
                  <option value="push-branch">Только отправить ветку в GitHub</option>
                  <option value="commit-only">Только сохранить на компьютере</option>
                </select>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-branch-strategy">Ветка</label>
                <select
                  id="go-git-branch-strategy"
                  value={gitDelivery.branchStrategy}
                  disabled={disabled}
                  onChange={(event) =>
                    patchGit({
                      branchStrategy: event.target.value as GitDeliverySettings["branchStrategy"],
                    })
                  }
                >
                  <option value="feature-branch">Новая для каждой работы</option>
                  <option value="current-branch">Та, что открыта сейчас</option>
                </select>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-branch-prefix">Начало названия новых веток</label>
                <input
                  id="go-git-branch-prefix"
                  type="text"
                  value={gitDelivery.branchPrefix}
                  disabled={disabled}
                  onChange={(event) => patchGit({ branchPrefix: event.target.value })}
                />
              </div>

              <div className="go-field">
                <label htmlFor="go-git-base-branch">Основная ветка</label>
                <input
                  id="go-git-base-branch"
                  type="text"
                  value={gitDelivery.baseBranch}
                  disabled={disabled}
                  onChange={(event) => patchGit({ baseBranch: event.target.value })}
                />
                <span className="go-muted">{COMMON_BASE_BRANCH_NOTE}</span>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-auto-commit"
                  type="checkbox"
                  checked={gitDelivery.autoCommit}
                  disabled={disabled}
                  onChange={(event) => patchGit({ autoCommit: event.target.checked })}
                />
                <label htmlFor="go-git-auto-commit">Сохранять проверенные правки в git</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-pr-comment"
                  type="checkbox"
                  checked={gitDelivery.prAutoComment}
                  disabled={disabled}
                  onChange={(event) => patchGit({ prAutoComment: event.target.checked })}
                />
                <label htmlFor="go-git-pr-comment">Писать отчёт в запрос на слияние</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-pr-draft"
                  type="checkbox"
                  checked={gitDelivery.prDraft}
                  disabled={disabled}
                  onChange={(event) => patchGit({ prDraft: event.target.checked })}
                />
                <label htmlFor="go-git-pr-draft">Открывать запросы на слияние как черновики</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-auto-cleanup-worktree"
                  type="checkbox"
                  checked={gitDelivery.autoCleanupWorktree}
                  disabled={disabled}
                  onChange={(event) => patchGit({ autoCleanupWorktree: event.target.checked })}
                />
                <label htmlFor="go-git-auto-cleanup-worktree">Удалять копию проекта после сдачи</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-delete-branch"
                  type="checkbox"
                  checked={gitDelivery.deleteBranchAfterMerge}
                  disabled={disabled}
                  onChange={(event) => patchGit({ deleteBranchAfterMerge: event.target.checked })}
                />
                <label htmlFor="go-git-delete-branch">Удалять ветку после слияния</label>
              </div>
            </div>
          );
        })()}
      </div>

      <div
        role="tabpanel"
        id="go-settings-panel-memory"
        aria-labelledby="go-settings-tab-memory"
        hidden={activeTab !== "memory"}
        className="go-settings-panel"
      >
        <div className="go-settings-grid">
          <div className="go-checkbox-row">
            <input
              id="go-nightly-distiller"
              type="checkbox"
              checked={settings.nightlyDistillerEnabled}
              disabled={disabled}
              onChange={(event) => patchSettings({ nightlyDistillerEnabled: event.target.checked })}
            />
            <label htmlFor="go-nightly-distiller">Ночной разбор работ</label>
          </div>
          <div className="go-field">
            <label htmlFor="go-night-reviewer-model">Модель ночного разбора</label>
            <input
              id="go-night-reviewer-model"
              type="text"
              maxLength={120}
              spellCheck={false}
              value={settings.nightReviewerModel}
              disabled={disabled}
              onChange={(event) => patchSettings({ nightReviewerModel: event.target.value })}
            />
          </div>
          <div className="go-checkbox-row">
            <input
              id="go-shadow-decisions"
              type="checkbox"
              checked={settings.shadowDecisionsEnabled}
              disabled={disabled}
              onChange={(event) => patchSettings({ shadowDecisionsEnabled: event.target.checked })}
            />
            <label htmlFor="go-shadow-decisions">
              Пробовать быструю модель Gemini. Её ответы только записываются. Тексты заявок и замечаний уходят в Google, нужен платный ключ GEMINI_API_KEY.
            </label>
          </div>
          <div className="go-field">
            <label htmlFor="go-repowise-url">Адрес RepoWise</label>
            <input
              id="go-repowise-url"
              type="url"
              value={settings.repowiseUrl}
              disabled={disabled}
              onChange={(event) => patchSettings({ repowiseUrl: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-gitnexus-url">Адрес GitNexus</label>
            <input
              id="go-gitnexus-url"
              type="url"
              value={settings.gitnexusUrl}
              disabled={disabled}
              onChange={(event) => patchSettings({ gitnexusUrl: event.target.value })}
            />
          </div>
          <div className="go-field go-field-wide">
            <label htmlFor="go-env-catalog-bindings">Ключи из Env Catalog</label>
            <textarea
              id="go-env-catalog-bindings"
              rows={5}
              value={linesOf(saved, draft, "envCatalogBindings")}
              disabled={disabled}
              onChange={(event) => patchLines({ envCatalogBindings: event.target.value })}
            />
            <span className="go-muted">Только названия, по одному в строке. Сами ключи сюда не попадают.</span>
          </div>
        </div>
        <div className="go-env-status-list" aria-label="Какие ключи есть">
          {settings.envCatalogBindings.length === 0 ? (
            <p className="go-empty">Ключи не указаны.</p>
          ) : (
            settings.envCatalogBindings.map((keyName) => {
              const keyStatus = settings.envCatalogStatus[keyName];
              const present = keyStatus?.present === true;
              return (
                <div key={keyName} className="go-env-status-row">
                  <code className="go-mono">{keyName}</code>
                  <span className={present ? "go-badge go-badge-vk-active" : "go-badge go-badge-lock-deny"}>
                    {keyStatus === undefined ? "не проверен" : present ? "есть" : "нет"}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div
        role="tabpanel"
        id="go-settings-panel-bb-core"
        aria-labelledby="go-settings-tab-bb-core"
        hidden={activeTab !== "bb-core"}
        className="go-settings-panel"
      >
        {runtime.error !== "" ? (
          <div className="go-error" role="alert">
            {runtime.error}
          </div>
        ) : null}
        {status === null && runtime.error === "" ? <p className="go-loading">Узнаём возможности BB…</p> : null}
        {status !== null ? (
          <div className="go-card">
            <p className="go-kv">
              <span>Сборка BB:</span>{" "}
              <span
                className={
                  status.runtimeMode === "vk-fork-0.52"
                    ? "go-badge go-badge-runtime-vk"
                    : "go-badge go-badge-runtime-stock"
                }
              >
                {status.runtimeMode}
              </span>
            </p>
            <p className="go-kv">
              <span>Версия плагина:</span> <code className="go-mono">{status.pluginVersion}</code>
            </p>
            <div className="go-matrix" aria-label="Возможности сборки BB">
              {VK_HOOK_KEYS.map((key) => {
                const active = status.vkCapabilities[key];
                return (
                  <div key={key} className="go-matrix-cell">
                    <span className="go-matrix-label">{VK_HOOK_LABELS[key]}</span>
                    <span className={active ? "go-badge go-badge-vk-active" : "go-badge go-badge-vk-fallback"}>
                      {active ? "есть" : "нет, работает обычный путь"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
