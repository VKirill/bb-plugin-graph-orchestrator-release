import { useCallback, useEffect, useRef, useState } from "react";
import { useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  AppetitePreset,
  ChatParticipationMode,
  ComposerPrefs,
  QualityLoopMode,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

const DEFAULT_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "small",
};

const PARTICIPATION_OPTIONS: readonly { value: ChatParticipationMode; label: string }[] = [
  { value: "pm-and-graph", label: "AI-PM & Graph" },
  { value: "on-demand", label: "On Demand" },
  { value: "plain-chat", label: "Plain Chat" },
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

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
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
    <div className="go-chip-group" role="group" aria-label={props.label}>
      <span className="go-chip-label">{props.label}</span>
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
  );
}

export function PmComposerControls(): React.JSX.Element {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [prefs, setPrefs] = useState<ComposerPrefs>(DEFAULT_PREFS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const loadRequestRef = useRef(0);
  const saveRequestRef = useRef(0);

  useEffect(() => {
    const requestId = ++loadRequestRef.current;
    let cancelled = false;
    setLoading(true);
    setError("");
    rpc
      .call("pmGetComposerPrefs", { threadId })
      .then((loaded) => {
        if (!cancelled && requestId === loadRequestRef.current) {
          setPrefs(loaded);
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
  }, [rpc, threadId]);

  const updatePref = useCallback(
    <Key extends keyof ComposerPrefs>(key: Key, value: ComposerPrefs[Key]) => {
      const next: ComposerPrefs = { ...prefs, [key]: value };
      const requestId = ++saveRequestRef.current;
      setPrefs(next);
      setSaving(true);
      setError("");
      rpc
        .call("pmSetComposerPrefs", { threadId, prefs: next })
        .then((saved) => {
          if (requestId === saveRequestRef.current) {
            setPrefs(saved);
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
    [prefs, rpc, threadId],
  );

  const disabled = loading || saving;

  return (
    <div className="go-composer-controls" aria-label="Graph Orchestrator composer controls">
      <div className="go-chip-row">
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
      <div className="go-composer-status" aria-live="polite">
        {loading ? <span className="go-muted">Loading PM controls…</span> : null}
        {saving ? <span className="go-muted">Saving…</span> : null}
        {error !== "" ? (
          <span className="go-inline-error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </div>
  );
}
