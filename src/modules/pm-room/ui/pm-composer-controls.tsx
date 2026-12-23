import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_useAppPanel,
  useBbContext,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import type { ComposerPrefs, DialogMode } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { howFar, usePlansHere } from "@/src/modules/big-plan/ui";
import {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
} from "./right-sidebar-panel";
import { sessionHears } from "@/src/modules/core-bridge";
import { useComposerPrefs } from "./composer-prefs";
import { keyOfTarget, type ScreenTarget, targetOfComposer } from "./composer-target";
import { MAIN_PAGE } from "./main-page-links";
import { useOptionalNavigate } from "./optional-bb";
import { SeveralProjects } from "./project-facts";
import { CONNECTION_WORDS, readPassportAhead, setupOf, useProjectPassport } from "./project-passport";
import { readWorkAhead } from "./runs";
import { useNews } from "./target-data";
import { inFolder } from "@/src/shared/sections";
import { openChatWith, useReadyText, useUnsentReason, writeToChat } from "./write-to-chat";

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

type TriggerState = "on" | "off" | "unknown";

/** What the icon says. Before the settings of this chat are here it claims nothing: the default would often be wrong. */
function summarizeTrigger(prefs: ComposerPrefs, known: boolean): { state: TriggerState; title: string } {
  if (!known) {
    return { state: "unknown", title: "Граф-оркестратор: узнаём, включён ли он в этом чате" };
  }
  if (prefs.participationMode === "plain-chat") {
    return { state: "off", title: "Граф-оркестратор выключен: обычный чат" };
  }
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);
  const suffix = grillMe && ideas ? " · Прожарка + Идеи" : grillMe ? " · Прожарка" : ideas ? " · Идеи" : "";
  return { state: "on", title: "Граф-оркестратор включён" + suffix };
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
  const [changed, setChanged] = useState<"nothing" | "switch" | "manner">("nothing");
  const context = useBbContext();
  const panel = useOptionalAppPanel();
  const navigate = useOptionalNavigate();
  const target = targetOfComposer(composer, context.projectId);
  const passport = useProjectPassport(target);
  const { connection } = passport;
  const [plan] = usePlansHere(target, passport.data);
  const unsent = useUnsentReason(composer);
  const [panelError, setPanelError] = useState("");
  // Nothing to tell in a new chat: its session has not begun.
  const hears = props.threadId === null || composer.selection?.providerId === undefined ? "all" : sessionHears(composer.selection.providerId);
  const canAsk = known && !saving;
  const disabled = !canAsk || hears === "nothing";
  const masterEnabled = known && prefs.participationMode !== "plain-chat";
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);

  const updateManner = useCallback<typeof savePrefs>((patch) => {
    setChanged("manner");
    savePrefs(patch);
  }, [savePrefs]);

  const updateGrillMe = useCallback((enabled: boolean) => {
    updateManner((current) => ({
      grillMeEnabled: enabled,
      ideasEnabled: ideasActive(current),
      dialogMode: dialogModeForToggles(enabled, ideasActive(current), current.dialogMode),
    }));
  }, [updateManner]);

  const updateIdeas = useCallback((enabled: boolean) => {
    updateManner((current) => ({
      grillMeEnabled: grillMeActive(current),
      ideasEnabled: enabled,
      dialogMode: dialogModeForToggles(grillMeActive(current), enabled, current.dialogMode),
    }));
  }, [updateManner]);

  const openRightPanel = useCallback(() => {
    setPanelError("");
    // Close composer popup BEFORE opening the side panel so mobile full-screen drawers never trap popup state.
    setHostPopupOpen(composer.key, false);
    props.onClose?.();
    if (!openGraphOrchestratorPanel(panel, navigate, props.threadId)) {
      setPanelError("Не удалось открыть панель на этом экране.");
    }
  }, [composer.key, navigate, panel, props]);

  const isProjectOnboarded = connection === "connected";
  const setup = setupOf(connection);
  const folder = passport.data?.workspaceRoot ?? null;
  const setupText = inFolder(setup.prompt, folder);
  const askAboutProject = useCallback(() => {
    setPanelError("");
    setHostPopupOpen(composer.key, false);
    props.onClose?.();
    // This chat can learn of the orchestrator no more, and the text of the button switches it on in a new one.
    if (hears === "nothing" && !masterEnabled && navigate !== null && passport.data !== null) {
      openChatWith(navigate, passport.data, setup.prompt);
      return;
    }
    // This window is closed by now. A refusal is shown beside the message field and here once it is opened again.
    void writeToChat(composer, setupText, { send: true })
      .then((result) => { if (!result.ok) setPanelError(result.error); });
  }, [composer, hears, masterEnabled, navigate, passport.data, props, setup.prompt, setupText]);

  return (
    // Nothing in this window is typed into, so no tap may take the focus from the message field: see the icon below.
    <div
      className="go-composer-popup go-composer-mini-popover"
      aria-label="Управление граф-оркестратором"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="go-composer-popup-head">
        <div className="go-mini-head-left">
          <span className="go-composer-popup-title">Граф-оркестратор</span>
          <span className={isProjectOnboarded ? "go-mini-status-pill go-mini-status-pill-on" : "go-mini-status-pill"}>
            {CONNECTION_WORDS[connection]}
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
          <span>{!known ? "Узнаём, включён ли он в этом чате…" : masterEnabled ? "Агент обсудит задачу и передаст её в работу" : "Обычный чат, без оркестратора"}</span>
        </div>
        <button
          type="button"
          className={masterEnabled ? "go-mini-switch go-mini-switch-on" : "go-mini-switch"}
          role="switch"
          aria-label="Граф-менеджер в этом чате"
          aria-checked={masterEnabled}
          disabled={disabled}
          onClick={() => {
            setChanged("switch");
            savePrefs(() => ({ participationMode: masterEnabled ? "plain-chat" : "pm-and-graph" }));
          }}
        >
          {!known ? "…" : masterEnabled ? "Вкл" : "Выкл"}
        </button>
      </div>

      {hears === "nothing" ? <p className="go-muted" role="note">Эта модель узнаёт об оркестраторе только в начале чата. Чтобы это изменить, откройте новый чат и нажмите значок до первого сообщения.</p> : null}
      {changed !== "nothing" && composer.isRunning ? <p className="go-muted" role="status">Агент ещё отвечает. Перемену он увидит, когда закончит и получит ваше следующее сообщение.</p> : null}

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
            <small>Задаст один-два важных вопроса до начала</small>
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
            <small>Предложит варианты и запишет их в список дел</small>
          </span>
        </label>
      </div>
      {hears === "tools" && changed === "manner" ? <p className="go-muted" role="status">Если агент здесь уже работает с оркестратором, эта модель узнает о перемене только в новом чате.</p> : null}

      {plan === undefined ? null : <button type="button" className="go-mini-panel-btn" onClick={openRightPanel}>План: сделано {howFar(plan)}</button>}
      {connection === "several-projects" && passport.data !== null ? <SeveralProjects names={passport.data.projectsInside} />
        : folder === null ? null : <p className="go-muted go-mini-folder">Папка: <code className="go-mono">{folder}</code></p>}
      <div className="go-mini-actions-row">
        {connection === "no-project" || connection === "several-projects" ? null : connection === "unknown" ? (
          <button type="button" className="go-mini-primary-btn" onClick={() => void passport.refresh()}>
            Проверить проект ещё раз
          </button>
        ) : (
          <button
            type="button"
            className="go-mini-primary-btn"
            disabled={!canAsk || connection === "checking"}
            onClick={askAboutProject}
          >
            {connection === "checking" ? "Проверяем проект…" : setup.label}
          </button>
        )}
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

      {loading || saving || [error, unsent, panelError, passport.error, passport.problem].some((text) => text !== "") ? (
        <div className="go-composer-status" aria-live="polite">
          {loading ? <span className="go-muted">Загружаем…</span> : null}
          {saving ? <span className="go-muted">Сохраняем…</span> : null}
          {[...new Set([error, unsent, panelError, passport.error, passport.problem])].filter((text) => text !== "").map((text) => (
            <span key={text} className="go-inline-error" role="alert">{text}</span>
          ))}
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

/** BB itself comes first when a chat is opened. */
const AFTER_BB_MS = 1_200;

/** What the window of the icon and the panel show first is read while nobody waits for it. */
function useReadAhead(target: ScreenTarget | null, takesPart: boolean): () => void {
  const rpc = useRpc<typeof rpcContract>();
  const key = keyOfTarget(target);
  const current = useRef(target);
  current.current = target;
  useNews();
  useEffect(() => {
    if (key === null) return;
    const timer = setTimeout(() => {
      if (current.current === null) return;
      readWorkAhead(rpc, current.current.projectId);
      // The machine of the project is asked only where its project is worked on.
      if (takesPart) readPassportAhead(rpc, current.current);
    }, AFTER_BB_MS);
    return () => clearTimeout(timer);
  }, [key, rpc, takesPart]);
  // A finger or a mouse is there a moment before the press is done.
  return useCallback(() => { if (current.current !== null) readPassportAhead(rpc, current.current); }, [rpc]);
}

export function PmComposerControls(): React.JSX.Element {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const composerKey = composer.key;
  const { prefs, known, saving } = useComposerPrefs(threadId);
  const unsent = useUnsentReason(composer);
  useReadyText(composer);
  const readNow = useReadAhead(targetOfComposer(composer, useBbContext().projectId), known && prefs.participationMode !== "plain-chat");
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

  const summary = summarizeTrigger(prefs, known);
  const isOpen = hostPopupOpen || fallbackOpen;
  const grillMe = grillMeActive(prefs);
  const ideas = ideasActive(prefs);
  const triggerAriaLabel = saving ? "Сохраняем настройки граф-оркестратора…" : summary.title;

  return (
    <div className="go-composer-controls">
      {/*
        Three things make a tap work on an iPhone while the keyboard is open:
        - The finger must not take the focus from the message field. Safari would put the keyboard away before the finger
          is up, the page would move, and the click would land on whatever is under the finger by then.
        - BB folds the message field once nothing in it has the focus, except for a button with aria-haspopup and
          aria-expanded="true".
        - The button is never disabled: a tap on it would only fold the field.
      */}
      <button
        type="button"
        className={"go-composer-trigger go-composer-trigger-" + summary.state + (isOpen ? " go-composer-trigger-open" : "")}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={triggerAriaLabel}
        title={summary.title}
        data-state-of-graph={summary.state}
        data-participation-mode={prefs.participationMode}
        data-grill-me={grillMe ? "true" : "false"}
        data-ideas={ideas ? "true" : "false"}
        onPointerEnter={readNow}
        onPointerDown={readNow}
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
        {summary.state === "on" && (grillMe || ideas) ? <span className="go-composer-dot" aria-hidden="true" /> : null}
      </button>
      {unsent === "" ? null : <span className="go-composer-unsent" role="alert" title={unsent}>Не отправлено</span>}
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
