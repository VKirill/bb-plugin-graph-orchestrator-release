import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useBbContext, useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  AppetitePreset,
  ChatParticipationMode,
  ComposerPrefs,
  DialogMode,
  PmGetProjectPassportOutput,
  QualityLoopMode,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

export const PM_COMPOSER_POPUP_ID = "pm-controls-popup";

const DEFAULT_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "small",
  dialogMode: "standard",
};

const PARTICIPATION_OPTIONS: readonly { value: ChatParticipationMode; label: string; shortLabel: string }[] = [
  { value: "pm-and-graph", label: "AI-PM & Graph", shortLabel: "PM" },
  { value: "on-demand", label: "On Demand", shortLabel: "Ask" },
  { value: "plain-chat", label: "Plain Chat", shortLabel: "Off" },
];

const DIALOG_OPTIONS: readonly { value: DialogMode; label: string; shortLabel: string }[] = [
  { value: "standard", label: "Standard", shortLabel: "PM" },
  { value: "grill-me", label: "Grill-Me", shortLabel: "Grill" },
  { value: "brainstorm", label: "Brainstorm", shortLabel: "Ideas" },
  { value: "roadmap", label: "Roadmap", shortLabel: "Roadmap" },
];

const ROUTE_OPTIONS: readonly { value: ComposerPrefs["routeOverride"]; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "feature", label: "Feature" },
  { value: "fix", label: "Fix" },
  { value: "docs", label: "Docs" },
  { value: "research", label: "Research" },
];

const QUALITY_OPTIONS: readonly { value: QualityLoopMode; label: string }[] = [
  { value: "blockers-only", label: "Blockers Only" },
  { value: "zero-bug-hunt", label: "Zero-Bug Hunt" },
];

const APPETITE_OPTIONS: readonly { value: AppetitePreset; label: string }[] = [
  { value: "small", label: "Small 15m" },
  { value: "medium", label: "Medium 1h" },
  { value: "large", label: "Large" },
];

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

function summarizeTrigger(prefs: ComposerPrefs): { badge: string; title: string; active: boolean } {
  const participation =
    PARTICIPATION_OPTIONS.find((item) => item.value === prefs.participationMode) ?? PARTICIPATION_OPTIONS[0]!;
  const route = ROUTE_OPTIONS.find((item) => item.value === prefs.routeOverride) ?? ROUTE_OPTIONS[0]!;
  const quality = QUALITY_OPTIONS.find((item) => item.value === prefs.qualityLoopMode) ?? QUALITY_OPTIONS[0]!;
  const appetite = APPETITE_OPTIONS.find((item) => item.value === prefs.appetitePreset) ?? APPETITE_OPTIONS[0]!;

  if (prefs.participationMode === "plain-chat") {
    return {
      badge: "Graph · Off",
      title: `Graph Orchestrator: ${participation.label} (click to configure)`,
      active: false,
    };
  }
  const dialogMode = prefs.dialogMode ?? "standard";
  const dialog = DIALOG_OPTIONS.find((item) => item.value === dialogMode) ?? DIALOG_OPTIONS[0]!;
  const modeLabel = dialogMode === "standard" ? participation.shortLabel : dialog.shortLabel;
  return {
    badge: `Graph · ${modeLabel} · ${route.label}`,
    title: `Graph Orchestrator: ${participation.label} · ${dialog.label} · ${route.label} · ${quality.label} · ${appetite.label}`,
    active: true,
  };
}

function useComposerPrefsState(threadId: string | null): {
  prefs: ComposerPrefs;
  loading: boolean;
  saving: boolean;
  error: string;
  updatePref: <Key extends keyof ComposerPrefs>(key: Key, value: ComposerPrefs[Key]) => void;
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

  const updatePref = useCallback(
    <Key extends keyof ComposerPrefs>(key: Key, value: ComposerPrefs[Key]) => {
      const current = getStoredPrefs(storeKey).prefs;
      const next: ComposerPrefs = { ...current, [key]: value };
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

  return { prefs, loading, saving, error, updatePref };
}

interface ChipGroupProps<Value extends string> {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  disabled: boolean;
  onSelect(value: Value): void;
}

function ChipGroup<Value extends string>(props: ChipGroupProps<Value>): React.JSX.Element {
  return (
    <div className="go-composer-section" role="group" aria-label={props.label}>
      <span className="go-composer-section-label">{props.label}</span>
      <div className="go-chip-group">
        {props.options.map((option) => {
          const selected = option.value === props.value;
          return (
            <button
              key={option.value}
              type="button"
              className={selected ? "go-chip go-chip-selected" : "go-chip"}
              aria-pressed={selected}
              disabled={props.disabled}
              onClick={() => props.onSelect(option.value)}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface UntypedRpcCaller {
  call(method: string, input: unknown): Promise<unknown>;
}

async function callPmCockpitRpc<T>(rpc: unknown, method: string, input: unknown): Promise<T> {
  return await (rpc as UntypedRpcCaller).call(method, input) as T;
}

interface ProjectPassportState {
  passport: PmGetProjectPassportOutput | null;
  loading: boolean;
  error: string;
  refresh(): Promise<void>;
}

function useProjectPassportState(projectId: string | null, threadId: string | null): ProjectPassportState {
  const rpc = useRpc<typeof rpcContract>();
  const [passport, setPassport] = useState<PmGetProjectPassportOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    const trimmedProjectId = projectId?.trim() ?? "";
    if (trimmedProjectId === "") {
      setPassport(null);
      setError("");
      setLoading(false);
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const loaded = await callPmCockpitRpc<PmGetProjectPassportOutput>(rpc, "pmGetProjectPassport", {
        projectId: trimmedProjectId,
        ...(threadId === null ? {} : { threadId }),
      });
      if (requestId === requestRef.current) {
        setPassport(loaded);
      }
    } catch (err) {
      if (requestId === requestRef.current) {
        const message = errorMessage(err, "Failed to load the project passport.");
        setError(message);
        console.warn("[PmComposerControls.rpc]", { action: "pmGetProjectPassport", message });
      }
    } finally {
      if (requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [projectId, rpc, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { passport, loading, error, refresh };
}

function ProjectPassportBar(props: {
  state: ProjectPassportState;
  canConnect: boolean;
  onConnect(): void;
}): React.JSX.Element {
  const { passport, loading, error } = props.state;
  const connected = passport?.connected === true;
  const stacks = passport?.detectedStacks.slice(0, 3).join(", ") ?? "";
  return (
    <section className="go-cockpit-passport" aria-label="Project Status and Passport">
      <div className="go-cockpit-passport-row">
        <span className={connected ? "go-cockpit-status go-cockpit-status-connected" : "go-cockpit-status"}>
          {loading && passport === null ? "Checking…" : connected ? passport?.mode ?? "connected" : "Not connected"}
        </span>
        {connected ? (
          <span className="go-cockpit-stack" title={passport?.detectedStacks.join(", ") ?? ""}>
            {stacks === "" ? "No stack detected" : stacks}
          </span>
        ) : (
          <span className="go-cockpit-stack">No workspace passport yet</span>
        )}
        {!connected ? (
          <button type="button" className="go-cockpit-mini-btn" disabled={!props.canConnect || loading} onClick={props.onConnect}>
            Connect Project
          </button>
        ) : null}
      </div>
      {error !== "" ? <span className="go-inline-error" role="alert">{error}</span> : null}
      {connected && passport !== null ? (
        <details className="go-cockpit-passport-details">
          <summary>Passport</summary>
          <div className="go-cockpit-passport-grid">
            <span>Architecture</span>
            <strong>{passport.architectureSummary === "" ? "—" : passport.architectureSummary}</strong>
            <span>Target</span>
            <strong>{passport.targetArchitecture ?? "—"}</strong>
            <span>No-Gos</span>
            <strong>{passport.noGos.length === 0 ? "—" : passport.noGos.join(", ")}</strong>
            <span>Roadmap</span>
            <strong>{passport.roadmapMilestones.length} milestones</strong>
            <span>Ideas</span>
            <strong>{passport.ideasCount} saved</strong>
          </div>
        </details>
      ) : null}
    </section>
  );
}

interface ControlsPanelProps {
  threadId: string | null;
  onClose?: () => void;
}

function PmComposerControlsPanel(props: ControlsPanelProps): React.JSX.Element {
  const { prefs, loading, saving, error, updatePref } = useComposerPrefsState(props.threadId);
  const composer = useComposer();
  const context = useBbContext();
  const effectiveThreadId = props.threadId ?? context.threadId;
  const passportState = useProjectPassportState(context.projectId, effectiveThreadId);
  const [actionError, setActionError] = useState("");
  const disabled = loading || saving;

  const replaceComposerPrompt = useCallback((text: string, dialogMode?: DialogMode) => {
    setActionError("");
    if (dialogMode !== undefined) {
      updatePref("dialogMode", dialogMode);
    }
    try {
      composer.replace({ text, mentions: [] });
      composer.focus();
    } catch (err) {
      setActionError(errorMessage(err, "Could not write the quick prompt to the composer."));
    }
  }, [composer, updatePref]);

  const connectProjectPrompt = useCallback(() => {
    replaceComposerPrompt(
      "Onboard this project with Graph Orchestrator. Audit the repository, import .ai-factory/ context if present, ask me for the primary goal if it is not obvious, then write the .orchestrator/wiki/ project passport.",
    );
  }, [replaceComposerPrompt]);

  return (
    <div className="go-composer-popup" aria-label="Graph Orchestrator composer controls">
      <div className="go-composer-popup-head">
        <span className="go-composer-popup-title">Graph Orchestrator</span>
        {props.onClose === undefined ? null : (
          <button
            type="button"
            className="go-composer-popup-close"
            onClick={props.onClose}
            aria-label="Close Graph Orchestrator controls"
          >
            Done
          </button>
        )}
      </div>
      <ProjectPassportBar
        state={passportState}
        canConnect={context.projectId !== null}
        onConnect={connectProjectPrompt}
      />
      <div className="go-composer-sections">
        <ChipGroup
          label="Dialog Mode"
          value={prefs.dialogMode ?? "standard"}
          options={DIALOG_OPTIONS}
          disabled={disabled}
          onSelect={(value) => updatePref("dialogMode", value)}
        />
        <div className="go-composer-section" role="group" aria-label="Quick Prompts">
          <span className="go-composer-section-label">Quick Prompts</span>
          <div className="go-cockpit-quick-row">
            <button
              type="button"
              className="go-chip"
              disabled={context.projectId === null}
              onClick={() => replaceComposerPrompt(
                "Onboard or audit this project with Graph Orchestrator. Refresh the project passport, inspect brownfield architecture risks, and recommend the safest next step.",
              )}
            >
              Onboard / Audit
            </button>
            <button
              type="button"
              className="go-chip"
              onClick={() => replaceComposerPrompt(
                "Start Grill-Me mode for the work I am about to describe. Ask only 1-2 sharp questions at a time, with options when useful, and do not write code before the G1 brief is clear.",
                "grill-me",
              )}
            >
              Start Grill-Me
            </button>
            <button
              type="button"
              className="go-chip"
              disabled={passportState.passport?.connected !== true}
              onClick={() => replaceComposerPrompt(
                "Read .orchestrator/wiki/ROADMAP.md and recommend the next milestone. Include dependencies, approximate size, and the smallest safe implementation slice.",
                "roadmap",
              )}
            >
              Next Roadmap Step
            </button>
          </div>
        </div>
        <ChipGroup
          label="Participation Mode"
          value={prefs.participationMode}
          options={PARTICIPATION_OPTIONS}
          disabled={disabled}
          onSelect={(value) => updatePref("participationMode", value)}
        />
        <ChipGroup
          label="Route"
          value={prefs.routeOverride}
          options={ROUTE_OPTIONS}
          disabled={disabled}
          onSelect={(value) => updatePref("routeOverride", value)}
        />
        <ChipGroup
          label="Quality Loop"
          value={prefs.qualityLoopMode}
          options={QUALITY_OPTIONS}
          disabled={disabled}
          onSelect={(value) => updatePref("qualityLoopMode", value)}
        />
        <ChipGroup
          label="Appetite"
          value={prefs.appetitePreset}
          options={APPETITE_OPTIONS}
          disabled={disabled}
          onSelect={(value) => updatePref("appetitePreset", value)}
        />
      </div>
      {loading || saving || error !== "" || actionError !== "" ? (
        <div className="go-composer-status" aria-live="polite">
          {loading ? <span className="go-muted">Loading PM controls…</span> : null}
          {saving ? <span className="go-muted">Saving…</span> : null}
          {error !== "" ? (
            <span className="go-inline-error" role="alert">
              {error}
            </span>
          ) : null}
          {actionError !== "" ? (
            <span className="go-inline-error" role="alert">
              {actionError}
            </span>
          ) : null}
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
    composer.experimental_closePopup();
  }, [composer]);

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
      composer.experimental_closePopup();
      return;
    }
    const openedInHost = composer.experimental_openPopup(PM_COMPOSER_POPUP_ID);
    if (openedInHost) {
      return;
    }
    const el = fallbackPopoverRef.current as (HTMLDivElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
      matches?: (selector: string) => boolean;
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
        aria-label={summary.title}
        title={summary.title}
        disabled={loading && !isOpen}
        onClick={handleToggle}
      >
        <span
          className={summary.active ? "go-composer-dot go-composer-dot-on" : "go-composer-dot"}
          aria-hidden="true"
        />
        <span className="go-composer-trigger-text">{saving ? "Saving…" : summary.badge}</span>
        <span className="go-composer-caret" aria-hidden="true">▾</span>
      </button>
      <div
        id={fallbackPopoverId}
        ref={fallbackPopoverRef}
        {...({ popover: "auto" } as Record<string, string>)}
        className="go-composer-fallback-popover"
      >
        {fallbackOpen ? <PmComposerControlsPanel threadId={threadId} onClose={closeFallback} /> : null}
      </div>
    </div>
  );
}
