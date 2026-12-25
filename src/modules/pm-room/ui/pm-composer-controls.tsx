import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_useAppPanel,
  useBbContext,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import type { ComposerPrefs } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { sessionHears } from "@/src/modules/core-bridge";
import { useComposerPrefs } from "./composer-prefs";
import { keyOfTarget, type ScreenTarget, targetOfComposer } from "./composer-target";
import { MAIN_PAGE } from "./main-page-links";
import { useOptionalNavigate } from "./optional-bb";
import {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
} from "./right-sidebar-panel";
import { readV2RunsAhead } from "./runs";
import { useNews } from "./target-data";

export const PM_COMPOSER_POPUP_ID = "pm-controls-popup";

const openPopupKeys = new Set<string>();
const popupListeners = new Map<string, Set<() => void>>();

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

type TriggerState = "on" | "off" | "unknown";

function summarizeTrigger(prefs: ComposerPrefs, known: boolean): { state: TriggerState; title: string } {
  if (!known) {
    return { state: "unknown", title: "Граф-оркестратор: узнаём, включён ли он в этом чате" };
  }
  if (prefs.participationMode === "plain-chat") {
    return { state: "off", title: "Граф-оркестратор выключен: обычный чат" };
  }
  return { state: "on", title: "Граф-оркестратор включён" };
}

function useOptionalAppPanel(): ExperimentalPanelController | null {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

function openGraphOrchestratorPanel(
  panel: ExperimentalPanelController | null,
  navigate: ReturnType<typeof useOptionalNavigate>,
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
        if (fixedOpened) return true;
      }
      const actionOpened = panel.openTab({
        tab: {
          id: GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
          context: { kind: "thread" },
          availability: "action",
        },
        title: "Граф",
      });
      if (actionOpened) return true;
    } catch {
      // Fall back to navigating to the full plugin panel below.
    }
  }
  if (navigate !== null) {
    try {
      navigate.toPluginPanel(MAIN_PAGE);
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
  const { prefs, known, loading, saving, error, updatePrefs: savePrefs } = useComposerPrefs(props.threadId);
  const composer = useComposer();
  const [changed, setChanged] = useState(false);
  const panel = useOptionalAppPanel();
  const navigate = useOptionalNavigate();
  const [panelError, setPanelError] = useState("");
  const hears = props.threadId === null || composer.selection?.providerId === undefined ? "all" : sessionHears(composer.selection.providerId);
  const canAsk = known && !saving;
  const disabled = !canAsk || hears === "nothing";
  const masterEnabled = known && prefs.participationMode !== "plain-chat";

  const openRightPanel = useCallback(() => {
    setPanelError("");
    setHostPopupOpen(composer.key, false);
    props.onClose?.();
    if (!openGraphOrchestratorPanel(panel, navigate, props.threadId)) {
      setPanelError("Не удалось открыть панель на этом экране.");
    }
  }, [composer.key, navigate, panel, props]);

  return (
    <div
      className="go-composer-popup go-composer-mini-popover"
      aria-label="Управление граф-оркестратором"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="go-composer-popup-head">
        <div className="go-mini-head-left">
          <span className="go-composer-popup-title">Граф-оркестратор</span>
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
          <strong>Оркестратор</strong>
          <span>{!known ? "Узнаём, включён ли он в этом чате…" : masterEnabled ? "Агент уточнит задачу и запустит 4-шаговую разработку" : "Обычный чат, без оркестратора"}</span>
        </div>
        <button
          type="button"
          className={masterEnabled ? "go-mini-switch go-mini-switch-on" : "go-mini-switch"}
          role="switch"
          aria-label="Оркестратор в этом чате"
          aria-checked={masterEnabled}
          disabled={disabled}
          onClick={() => {
            setChanged(true);
            savePrefs(() => ({ participationMode: masterEnabled ? "plain-chat" : "pm-and-graph" }));
          }}
        >
          {!known ? "…" : masterEnabled ? "Вкл" : "Выкл"}
        </button>
      </div>

      {hears === "nothing" ? (
        <p className="go-muted" role="note">
          Эта модель узнаёт об оркестраторе только в начале чата. Чтобы это изменить, откройте новый чат и нажмите значок до первого сообщения.
        </p>
      ) : null}
      {changed && composer.isRunning ? (
        <p className="go-muted" role="status">
          Агент ещё отвечает. Перемену он увидит, когда закончит и получит ваше следующее сообщение.
        </p>
      ) : null}

      <div className="go-mini-actions-row">
        <button type="button" className="go-mini-panel-btn" onClick={openRightPanel}>
          <span>Открыть панель</span>
        </button>
      </div>

      {loading || saving || error !== "" || panelError !== "" ? (
        <div className="go-composer-status" aria-live="polite">
          {loading ? <span className="go-muted">Загружаем…</span> : null}
          {saving ? <span className="go-muted">Сохраняем…</span> : null}
          {error !== "" ? <span className="go-inline-error" role="alert">{error}</span> : null}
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

const AFTER_BB_MS = 1_200;

function useReadAhead(target: ScreenTarget | null): void {
  const rpc = useRpc<typeof rpcContract>();
  const key = keyOfTarget(target);
  const current = useRef(target);
  current.current = target;
  useNews();
  useEffect(() => {
    if (key === null) return;
    const timer = setTimeout(() => {
      if (current.current !== null) readV2RunsAhead(rpc, current.current.projectId);
    }, AFTER_BB_MS);
    return () => clearTimeout(timer);
  }, [key, rpc]);
}

export function PmComposerControls(): React.JSX.Element {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const composerKey = composer.key;
  const { prefs, known, saving } = useComposerPrefs(threadId);
  useReadAhead(targetOfComposer(composer, useBbContext().projectId));
  const [hostPopupOpen, setLocalHostPopupOpen] = useState(() => openPopupKeys.has(composerKey));
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallbackPopoverId = useId();
  const fallbackPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const sync = () => setLocalHostPopupOpen(openPopupKeys.has(composerKey));
    sync();
    return subscribePopupOpen(composerKey, sync);
  }, [composerKey]);

  useEffect(() => {
    const el = fallbackPopoverRef.current;
    if (el === null) return;
    const onToggle = (event: Event) => {
      const nextState = (event as Event & { newState?: string }).newState;
      if (nextState === "open") setFallbackOpen(true);
      else if (nextState === "closed") setFallbackOpen(false);
    };
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, []);

  const closeFallback = useCallback(() => {
    const el = fallbackPopoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (el !== null && typeof el.hidePopover === "function") {
      try {
        el.hidePopover();
        return;
      } catch {
        setFallbackOpen(false);
      }
    }
    setFallbackOpen(false);
  }, []);

  const handleToggle = useCallback(() => {
    if (openPopupKeys.has(composerKey)) {
      const closed = composer.experimental_closePopup();
      setHostPopupOpen(composerKey, false);
      if (closed) return;
    }
    const openedInHost = composer.experimental_openPopup(PM_COMPOSER_POPUP_ID);
    if (openedInHost) {
      setHostPopupOpen(composerKey, true);
      return;
    }
    const el = fallbackPopoverRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (el !== null && typeof el.showPopover === "function" && typeof el.hidePopover === "function") {
      try {
        if (fallbackOpen) el.hidePopover();
        else el.showPopover();
        return;
      } catch {
        // Fall through to state toggle.
      }
    }
    setFallbackOpen((prev) => !prev);
  }, [composer, composerKey, fallbackOpen]);

  const summary = summarizeTrigger(prefs, known);
  const isOpen = hostPopupOpen || fallbackOpen;
  const triggerAriaLabel = saving ? "Сохраняем настройки граф-оркестратора…" : summary.title;

  return (
    <div className="go-composer-controls">
      <button
        type="button"
        className={"go-composer-trigger go-composer-trigger-" + summary.state + (isOpen ? " go-composer-trigger-open" : "")}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={triggerAriaLabel}
        title={summary.title}
        data-state-of-graph={summary.state}
        data-participation-mode={prefs.participationMode}
        onMouseDown={(event) => event.preventDefault()}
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
          {summary.state === "off" ? (
            <>
              <path className="go-composer-slash-gap" d="M3 3 21 21" />
              <path className="go-composer-slash" d="M3 3 21 21" />
            </>
          ) : null}
        </svg>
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
