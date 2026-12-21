import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_useAppPanel,
  useBbContext,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import type {
  ComposerPrefs,
  DialogMode,
  PmGetProjectPassportOutput,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
} from "./right-sidebar-panel";
import {
  extractComposerWorkspaceTarget,
  type ExtractedComposerWorkspaceTarget,
} from "./composer-target";

export const PM_COMPOSER_POPUP_ID = "pm-controls-popup";

const DEFAULT_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "small",
  dialogMode: "standard",
  grillMeEnabled: false,
  ideasEnabled: false,
};

interface SharedPrefsEntry {
  prefs: ComposerPrefs;
  loaded: boolean;
}

const prefsStore = new Map<string, SharedPrefsEntry>();
const prefsListeners = new Map<string, Set<() => void>>();
const openPopupKeys = new Set<string>();
const popupListeners = new Map<string, Set<() => void>>();

function prefsKeyForThread(threadId: string | null): string {
  return threadId ?? "__new-thread__";
}

function getStoredPrefs(key: string): SharedPrefsEntry {
  return prefsStore.get(key) ?? { prefs: DEFAULT_PREFS, loaded: false };
}

function setStoredPrefs(key: string, prefs: ComposerPrefs, loaded: boolean): void {
  prefsStore.set(key, { prefs, loaded });
  const listeners = prefsListeners.get(key);
  if (listeners !== undefined) {
    for (const listener of listeners) {
      listener();
    }
  }
}

function subscribePrefs(key: string, listener: () => void): () => void {
  let set = prefsListeners.get(key);
  if (set === undefined) {
    set = new Set();
    prefsListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      prefsListeners.delete(key);
    }
  };
}

function setHostPopupOpen(composerKey: string, open: boolean): void {
  if (open) {
    openPopupKeys.add(composerKey);
  } else {
    openPopupKeys.delete(composerKey);
  }
  const listeners = popupListeners.get(composerKey);
  if (listeners !== undefined) {
    for (const listener of listeners) {
      listener();
    }
  }
}

function subscribePopupOpen(composerKey: string, listener: () => void): () => void {
  let set = popupListeners.get(composerKey);
  if (set === undefined) {
    set = new Set();
    popupListeners.set(composerKey, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      popupListeners.delete(composerKey);
    }
  };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function grillMeActive(prefs: ComposerPrefs): boolean {
  return prefs.grillMeEnabled === true || prefs.dialogMode === "grill-me";
}

function ideasActive(prefs: ComposerPrefs): boolean {
  return prefs.ideasEnabled === true || prefs.dialogMode === "brainstorm";
}

function dialogModeForToggles(grillMe: boolean, ideas: boolean, current: DialogMode | undefined): DialogMode {
  if (current === "roadmap") {
    return current;
  }
  if (grillMe && !ideas) {
    return "grill-me";
  }
  if (!grillMe && ideas) {
    return "brainstorm";
  }
  return "standard";
}

function summarizeTrigger(prefs: ComposerPrefs): { badge: string; title: string; active: boolean } {
  if (prefs.participationMode === "plain-chat") {
    return {
      badge: "Граф: Выкл",
      title: "Граф-оркестратор выключен: обычный чат",
      active: false,
    };
  }
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);
  const suffix = grillMe && ideas ? " · Прожарка + Идеи" : grillMe ? " · Прожарка" : ideas ? " · Идеи" : "";
  return {
    badge: "Граф" + suffix,
    title: "Граф-оркестратор включён" + suffix,
    active: true,
  };
}

function useComposerPrefsState(threadId: string | null): {
  prefs: ComposerPrefs;
  loading: boolean;
  saving: boolean;
  error: string;
  updatePrefs(patch: Partial<ComposerPrefs>): void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const storeKey = prefsKeyForThread(threadId);
  const initial = getStoredPrefs(storeKey);
  const [prefs, setPrefs] = useState<ComposerPrefs>(initial.prefs);
  const [loading, setLoading] = useState(!initial.loaded);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const loadRequestRef = useRef(0);
  const saveRequestRef = useRef(0);

  useEffect(() => {
    const sync = () => {
      const current = getStoredPrefs(storeKey);
      setPrefs(current.prefs);
    };
    sync();
    return subscribePrefs(storeKey, sync);
  }, [storeKey]);

  useEffect(() => {
    const requestId = ++loadRequestRef.current;
    let cancelled = false;
    const cached = getStoredPrefs(storeKey);
    setLoading(!cached.loaded);
    setError("");
    rpc
      .call("pmGetComposerPrefs", { threadId })
      .then((loaded) => {
        if (!cancelled && requestId === loadRequestRef.current) {
          setStoredPrefs(storeKey, loaded, true);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && requestId === loadRequestRef.current) {
          const message = errorMessage(err, "Failed to load PM composer preferences.");
          setError(message);
          console.warn("[PmComposerControls.rpc]", { action: "pmGetComposerPrefs", message });
        }
      })
      .finally(() => {
        if (!cancelled && requestId === loadRequestRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, storeKey, threadId]);

  const updatePrefs = useCallback(
    (patch: Partial<ComposerPrefs>) => {
      const current = getStoredPrefs(storeKey).prefs;
      const next: ComposerPrefs = { ...current, ...patch };
      const requestId = ++saveRequestRef.current;
      setStoredPrefs(storeKey, next, true);
      setSaving(true);
      setError("");
      rpc
        .call("pmSetComposerPrefs", { threadId, prefs: next })
        .then((saved) => {
          if (requestId === saveRequestRef.current) {
            setStoredPrefs(storeKey, saved, true);
          }
        })
        .catch((err: unknown) => {
          if (requestId === saveRequestRef.current) {
            const message = errorMessage(err, "Failed to save PM composer preferences.");
            setError(message);
            console.warn("[PmComposerControls.rpc]", { action: "pmSetComposerPrefs", message });
          }
        })
        .finally(() => {
          if (requestId === saveRequestRef.current) {
            setSaving(false);
          }
        });
    },
    [rpc, storeKey, threadId],
  );

  return { prefs, loading, saving, error, updatePrefs };
}

interface UntypedRpcCaller {
  call(method: string, input: unknown): Promise<unknown>;
}

async function callPmCockpitRpc<T>(rpc: unknown, method: string, input: unknown): Promise<T> {
  return await (rpc as UntypedRpcCaller).call(method, input) as T;
}

function useProjectPassportState(target: ExtractedComposerWorkspaceTarget): {
  passport: PmGetProjectPassportOutput | null;
  loading: boolean;
  error: string;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [passport, setPassport] = useState<PmGetProjectPassportOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const requestRef = useRef(0);

  const handleRealtime = useCallback((payload: unknown) => {
    if (typeof payload !== "object" || payload === null) {
      return;
    }
    const kind = (payload as { kind?: unknown }).kind;
    if (kind === "project-onboarded" || kind === "wiki-synced") {
      setRefreshTick((n) => n + 1);
    }
  }, []);
  useRealtime("graph-orchestrator", handleRealtime);

  const { projectId, threadId, environmentId, sectionFolderId, workspaceRoot, hostId } = target;

  useEffect(() => {
    const trimmedProjectId = projectId?.trim() ?? "";
    if (trimmedProjectId === "") {
      setPassport(null);
      setError("");
      setLoading(false);
      return;
    }
    const requestId = ++requestRef.current;
    let cancelled = false;
    setLoading(true);
    setError("");
    callPmCockpitRpc<PmGetProjectPassportOutput>(rpc, "pmGetProjectPassport", {
      projectId: trimmedProjectId,
      ...(threadId === null ? {} : { threadId }),
      ...(environmentId === null ? {} : { environmentId }),
      ...(sectionFolderId === null ? {} : { sectionFolderId }),
      ...(workspaceRoot === null ? {} : { workspaceRoot }),
      ...(hostId === null ? {} : { hostId }),
    })
      .then((loaded) => {
        if (!cancelled && requestId === requestRef.current) {
          setPassport(loaded);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && requestId === requestRef.current) {
          const message = errorMessage(err, "Failed to load the project passport.");
          setError(message);
          console.warn("[PmComposerControls.rpc]", { action: "pmGetProjectPassport", message });
        }
      })
      .finally(() => {
        if (!cancelled && requestId === requestRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, hostId, projectId, refreshTick, rpc, sectionFolderId, threadId, workspaceRoot]);

  return { passport, loading, error };
}

function useOptionalAppPanel(): ExperimentalPanelController | null {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

function useOptionalNavigate(): ReturnType<typeof useBbNavigate> | null {
  try {
    return useBbNavigate();
  } catch {
    return null;
  }
}

function openGraphOrchestratorPanel(
  panel: ExperimentalPanelController | null,
  navigate: ReturnType<typeof useBbNavigate> | null,
  threadId: string | null,
): boolean {
  if (panel !== null) {
    try {
      if (threadId !== null) {
        const fixedOpened = panel.openTab({
          tab: {
            id: GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
            context: { kind: "thread" },
            availability: "fixed",
          },
        });
        if (fixedOpened) {
          return true;
        }
      }
      const actionOpened = panel.openTab({
        tab: {
          id: GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
          context: { kind: "thread" },
          availability: "action",
        },
        title: "Граф",
      });
      if (actionOpened) {
        return true;
      }
    } catch {
      // Fall back to navigating to the full plugin panel below.
    }
  }
  if (navigate !== null) {
    try {
      navigate.toPluginPanel("graph-orchestrator");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

interface ControlsPanelProps {
  threadId: string | null;
  onClose?: () => void;
}

function PmComposerControlsPanel(props: ControlsPanelProps): React.JSX.Element {
  const { prefs, loading, saving, error, updatePrefs } = useComposerPrefsState(props.threadId);
  const composer = useComposer();
  const context = useBbContext();
  const panel = useOptionalAppPanel();
  const navigate = useOptionalNavigate();
  const effectiveThreadId = props.threadId ?? context.threadId;
  const workspaceTarget = extractComposerWorkspaceTarget({
    composer,
    projectId: context.projectId,
    threadId: effectiveThreadId,
  });
  const effectiveProjectId = workspaceTarget.projectId;
  const passportState = useProjectPassportState(workspaceTarget);
  const [panelError, setPanelError] = useState("");
  const disabled = loading || saving;
  const masterEnabled = prefs.participationMode !== "plain-chat";
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);

  const updateGrillMe = useCallback((enabled: boolean) => {
    const currentPrefs = getStoredPrefs(prefsKeyForThread(props.threadId)).prefs;
    const nextIdeas = ideasActive(currentPrefs);
    updatePrefs({
      grillMeEnabled: enabled,
      ideasEnabled: nextIdeas,
      dialogMode: dialogModeForToggles(enabled, nextIdeas, currentPrefs.dialogMode),
    });
  }, [props.threadId, updatePrefs]);

  const updateIdeas = useCallback((enabled: boolean) => {
    const currentPrefs = getStoredPrefs(prefsKeyForThread(props.threadId)).prefs;
    const nextGrillMe = grillMeActive(currentPrefs);
    updatePrefs({
      grillMeEnabled: nextGrillMe,
      ideasEnabled: enabled,
      dialogMode: dialogModeForToggles(nextGrillMe, enabled, currentPrefs.dialogMode),
    });
  }, [props.threadId, updatePrefs]);

  const openRightPanel = useCallback(() => {
    setPanelError("");
    // Close composer popup BEFORE opening the side panel so mobile full-screen drawers never trap popup state.
    setHostPopupOpen(composer.key, false);
    props.onClose?.();
    if (!openGraphOrchestratorPanel(panel, navigate, effectiveThreadId)) {
      setPanelError("Не удалось открыть панель на этом экране.");
    }
  }, [composer.key, effectiveThreadId, navigate, panel, props]);

  const startProjectAudit = useCallback(() => {
    setPanelError("");
    const connected = passportState.passport?.connected === true && passportState.passport.onboarded !== false;
    const auditPrompt = connected
      ? "Проведи аудит этого проекта через Graph Orchestrator: проверь AGENTS.md, .ai-factory/, package.json и структуру кода, обнови паспорт и .orchestrator/wiki/ строго на лаконичном английском (для экономии токенов, не затирая существующий AGENTS.md), затем ответь мне на русском с главным риском и следующим шагом."
      : "Подключи этот проект к Graph Orchestrator. Сначала изучи структуру репозитория, команды сборки/тестов, существующий AGENTS.md и .ai-factory/. Всю системную документацию (.orchestrator/wiki/*, primaryGoal, noGos, initialMilestones, RULES.md, локальные навыки в .agents/skills/ и при необходимости компактный AGENTS.md) пиши строго на лаконичном английском для экономии токенов (существующий хороший AGENTS.md не затирай, только бережно дополняй ссылкой на .orchestrator/wiki/). Мне в чат отвечай на русском.";
    const wasEmpty = composer.isEmpty;
    setHostPopupOpen(composer.key, false);
    props.onClose?.();
    try {
      if (wasEmpty) {
        composer.replace({ text: auditPrompt, mentions: [] });
      } else {
        composer.insert(auditPrompt, { at: "end", block: true });
      }
      composer.focus();
      if (wasEmpty) {
        setTimeout(() => {
          void composer.submit().catch(() => undefined);
        }, 60);
      }
    } catch {
      setPanelError("Не удалось отправить запрос в поле ввода.");
    }
  }, [composer, passportState.passport?.connected, props]);

  const isProjectOnboarded =
    passportState.passport?.connected === true && passportState.passport.onboarded !== false;

  const projectStatus = effectiveProjectId === null
    ? "Нет проекта"
    : passportState.loading && passportState.passport === null
      ? "Проверяем…"
      : isProjectOnboarded
        ? "Подключён"
        : "Не подключён";

  return (
    <div className="go-composer-popup go-composer-mini-popover" aria-label="Управление граф-оркестратором">
      <div className="go-composer-popup-head">
        <div className="go-mini-head-left">
          <span className="go-composer-popup-title">Граф-оркестратор</span>
          <span className={isProjectOnboarded ? "go-mini-status-pill go-mini-status-pill-on" : "go-mini-status-pill"}>
            {projectStatus}
          </span>
        </div>
        {props.onClose === undefined ? null : (
          <button
            type="button"
            className="go-composer-popup-close"
            onClick={props.onClose}
            aria-label="Закрыть управление граф-оркестратором"
          >
            Готово
          </button>
        )}
      </div>

      <div className="go-mini-master-row">
        <div className="go-mini-copy">
          <strong>Граф-менеджер</strong>
          <span>{masterEnabled ? "Вкл: чат с AI-PM и запуск работ" : "Выкл: обычный чат"}</span>
        </div>
        <button
          type="button"
          className={masterEnabled ? "go-mini-switch go-mini-switch-on" : "go-mini-switch"}
          aria-pressed={masterEnabled}
          disabled={disabled}
          onClick={() => updatePrefs({ participationMode: masterEnabled ? "plain-chat" : "pm-and-graph" })}
        >
          {masterEnabled ? "Вкл" : "Выкл"}
        </button>
      </div>

      <div className="go-mini-checks" role="group" aria-label="Дополнительные режимы">
        <label className={grillMe ? "go-check-card go-check-card-on" : "go-check-card"}>
          <input
            type="checkbox"
            checked={grillMe}
            disabled={disabled || !masterEnabled}
            onChange={(event) => updateGrillMe(event.target.checked)}
          />
          <span>
            <strong>Прожарка</strong>
            <small>1–2 вопроса с вариантами до старта</small>
          </span>
        </label>
        <label className={ideas ? "go-check-card go-check-card-on" : "go-check-card"}>
          <input
            type="checkbox"
            checked={ideas}
            disabled={disabled || !masterEnabled}
            onChange={(event) => updateIdeas(event.target.checked)}
          />
          <span>
            <strong>Идеи</strong>
            <small>Варианты A/B/C и сохранение в IDEAS.md</small>
          </span>
        </label>
      </div>

      <div className="go-mini-actions-row">
        {effectiveProjectId !== null ? (
          <button
            type="button"
            className="go-mini-primary-btn"
            disabled={disabled}
            onClick={startProjectAudit}
          >
            {isProjectOnboarded ? "Обновить аудит проекта" : "Подключить проект"}
          </button>
        ) : null}
        <button type="button" className="go-mini-panel-btn" onClick={openRightPanel}>
          <span>Открыть панель</span>
          <svg
            className="go-mini-btn-icon"
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M7 17 17 7" />
            <path d="M8 7h9v9" />
          </svg>
        </button>
      </div>

      {loading || saving || error !== "" || panelError !== "" || passportState.error !== "" ? (
        <div className="go-composer-status" aria-live="polite">
          {loading ? <span className="go-muted">Загружаем…</span> : null}
          {saving ? <span className="go-muted">Сохраняем…</span> : null}
          {error !== "" ? <span className="go-inline-error" role="alert">{error}</span> : null}
          {passportState.error !== "" ? <span className="go-inline-error" role="alert">{passportState.error}</span> : null}
          {panelError !== "" ? <span className="go-inline-error" role="alert">{panelError}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function PmComposerControlsPopup(): React.JSX.Element {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const composerKey = composer.key;

  useEffect(() => {
    setHostPopupOpen(composerKey, true);
    return () => {
      setHostPopupOpen(composerKey, false);
    };
  }, [composerKey]);

  const handleClose = useCallback(() => {
    setHostPopupOpen(composerKey, false);
    composer.experimental_closePopup();
  }, [composer, composerKey]);

  return <PmComposerControlsPanel threadId={threadId} onClose={handleClose} />;
}

export function PmComposerControls(): React.JSX.Element {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const composerKey = composer.key;
  const { prefs, loading, saving } = useComposerPrefsState(threadId);
  const [hostPopupOpen, setLocalHostPopupOpen] = useState(() => openPopupKeys.has(composerKey));
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallbackPopoverId = useId();
  const fallbackPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const sync = () => {
      setLocalHostPopupOpen(openPopupKeys.has(composerKey));
    };
    sync();
    return subscribePopupOpen(composerKey, sync);
  }, [composerKey]);

  useEffect(() => {
    const el = fallbackPopoverRef.current;
    if (el === null) {
      return;
    }
    const onToggle = (event: Event) => {
      const nextState = (event as Event & { newState?: string }).newState;
      if (nextState === "open") {
        setFallbackOpen(true);
      } else if (nextState === "closed") {
        setFallbackOpen(false);
      }
    };
    el.addEventListener("toggle", onToggle);
    return () => {
      el.removeEventListener("toggle", onToggle);
    };
  }, []);

  const closeFallback = useCallback(() => {
    const el = fallbackPopoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (el !== null && typeof el.hidePopover === "function") {
      try {
        el.hidePopover();
      } catch {
        setFallbackOpen(false);
      }
      return;
    }
    setFallbackOpen(false);
  }, []);

  const handleToggle = useCallback(() => {
    if (openPopupKeys.has(composerKey)) {
      const closed = composer.experimental_closePopup();
      setHostPopupOpen(composerKey, false);
      if (closed) {
        return;
      }
      // Host already dismissed or hid the popup without unmounting — fall through and reopen cleanly.
    }
    const openedInHost = composer.experimental_openPopup(PM_COMPOSER_POPUP_ID);
    if (openedInHost) {
      setHostPopupOpen(composerKey, true);
      return;
    }
    const el = fallbackPopoverRef.current as (HTMLDivElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    }) | null;
    if (el !== null && typeof el.showPopover === "function" && typeof el.hidePopover === "function") {
      try {
        if (fallbackOpen) {
          el.hidePopover();
        } else {
          el.showPopover();
        }
        return;
      } catch {
        // Fall through to React state fallback when native popover throws.
      }
    }
    setFallbackOpen((prev) => !prev);
  }, [composer, composerKey, fallbackOpen]);

  const summary = summarizeTrigger(prefs);
  const isOpen = hostPopupOpen || fallbackOpen;
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);
  const hasModeBoost = summary.active && (grillMe || ideas);
  const triggerAriaLabel = saving ? "Сохраняем настройки граф-оркестратора…" : summary.title;

  return (
    <div className="go-composer-controls">
      <button
        type="button"
        className={
          isOpen
            ? "go-composer-trigger go-composer-trigger-open"
            : summary.active
              ? "go-composer-trigger go-composer-trigger-active"
              : "go-composer-trigger"
        }
        aria-expanded={isOpen}
        aria-label={triggerAriaLabel}
        title={summary.title}
        data-participation-mode={prefs.participationMode}
        data-grill-me={grillMe ? "true" : "false"}
        data-ideas={ideas ? "true" : "false"}
        disabled={loading && !isOpen}
        onClick={handleToggle}
      >
        <svg
          className="go-composer-icon"
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 2 2 7l10 5 10-5-10-5Z" />
          <path d="m2 12 10 5 10-5" />
          <path d="m2 17 10 5 10-5" />
        </svg>
        <span
          className={
            hasModeBoost
              ? "go-composer-dot go-composer-dot-boost"
              : summary.active
                ? "go-composer-dot go-composer-dot-on"
                : "go-composer-dot"
          }
          aria-hidden="true"
        />
      </button>
      <div
        id={fallbackPopoverId}
        ref={fallbackPopoverRef}
        {...({ popover: "auto" } as Record<string, string>)}
        className="go-composer-fallback-popover go-composer-mini-popover-shell"
      >
        {fallbackOpen ? <PmComposerControlsPanel threadId={threadId} onClose={closeFallback} /> : null}
      </div>
    </div>
  );
}
