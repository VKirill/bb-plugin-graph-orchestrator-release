import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_ProviderModelPicker,
  experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import {
  orchestratorSettingsSchema,
  type GitDeliverySettings,
  type OrchestratorLanguageMode,
  type OrchestratorSettings,
  type ParentChatNotificationsMode,
  type QualityLoopMode,
  type RoleModelBinding,
  type SettingsGetOutput,
} from "@/src/contracts/pm-schemas";
import type { OrchestratorStatus, VkCapabilities, rpcContract } from "@/src/contracts/rpc";
import { ModelDisplayChip, resolveModelDisplay } from "./model-display";

type SettingsTabId = "roles" | "quality" | "git-github" | "memory" | "bb-core";

const DEFAULT_GIT_DELIVERY_UI: GitDeliverySettings = {
  worktreeIsolation: "managed-worktree",
  branchStrategy: "feature-branch",
  branchPrefix: "feat/",
  baseBranch: "main",
  autoCommit: true,
  deliveryTarget: "open-pr",
  prAutoComment: true,
  prDraft: false,
  autoCleanupWorktree: true,
  deleteBranchAfterMerge: true,
};

type ProvidersState = ReturnType<typeof experimental_useProviders>;

const ProviderModelPicker = experimental_ProviderModelPicker;

const SETTINGS_TABS: readonly { id: SettingsTabId; label: string }[] = [
  { id: "roles", label: "Roles & Models" },
  { id: "quality", label: "Quality Loops & Slop-Free Zones" },
  { id: "git-github", label: "Git, GitHub & Worktrees" },
  { id: "memory", label: "Memory & Env-Catalog Keys" },
  { id: "bb-core", label: "BB Core & VK Hooks" },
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
  "pm-readonly": "AI-PM / Explore",
  "research-arch": "Researcher 1 · Architecture & Modules",
  "research-patterns": "Researcher 2 · Patterns & Conventions",
  "research-deps": "Researcher 3 · Dependencies & Risks",
  "spec-architect": "Architect & Spec Planner",
  "plan-critic": "Blind Plan Critic (G4)",
  "code-worker": "Backend Wave Code Worker",
  "frontend-worker": "Frontend / Design / 3D Worker",
  "content-writer": "Content Writer (Posts / Threads)",
  "content-editor": "Content Voice & Fact Editor",
  "marketing-strategist": "Marketing & Ads Strategist",
  fixer: "Fast Fixer",
  "fixer-strong": "Strong Fixer (Escalation)",
  "spec-critic": "Plan Verifier (Verify vs Plan)",
  "code-critic": "Code Reviewer (Cold Ray)",
  "security-critic": "Security Reviewer",
  "visual-critic": "Visual & UI Verifier",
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
  sessionPolicy: "Session Policy",
  requiredSessionPolicy: "Required Session Policy",
  contextContributions: "Context Contributions",
  keyedThreadSpawn: "Keyed Thread Spawn",
  findByKey: "Find by Key",
  findByPluginMetadata: "Find by Plugin Metadata",
  systemNotice: "System Notice",
  detachedToolCall: "Detached Tool Call",
  isolatedSchedules: "Isolated Schedules",
  pluginLifecycle: "Plugin Lifecycle",
  threadInstructions: "Thread Instructions",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function linesToList(value: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const line of value.split("\n")) {
    const item = line.trim();
    if (item !== "" && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function listToLines(value: readonly string[]): string {
  return value.join("\n");
}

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
          <p className="go-muted">No custom model binding; the orchestrator uses its default route.</p>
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
          Set Override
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
          Clear Override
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
            <label htmlFor={"provider-" + props.roleId}>Provider</label>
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
            <label htmlFor={"model-" + props.roleId}>Model</label>
            <input
              id={"model-" + props.roleId}
              type="text"
              value={binding.model}
              disabled={props.disabled}
              onChange={(event) => updateBinding({ model: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor={"reasoning-" + props.roleId}>Reasoning level</label>
            <input
              id={"reasoning-" + props.roleId}
              type="text"
              value={binding.reasoningLevel}
              disabled={props.disabled}
              onChange={(event) => updateBinding({ reasoningLevel: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor={"tier-" + props.roleId}>Service tier</label>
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
            Provider catalog is {props.providersState.status}; manual model fields are shown as a safe fallback.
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
  const [settings, setSettings] = useState<SettingsGetOutput | null>(null);
  const [status, setStatus] = useState<OrchestratorStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const reloadSettings = useCallback((showSpinner: boolean) => {
    if (showSpinner) {
      setLoading(true);
    }
    setError("");
    return rpc
      .call("settingsGet", null)
      .then((loaded) => {
        setSettings(loaded);
      })
      .catch((err: unknown) => {
        const message = errorMessage(err, "Failed to load orchestrator settings.");
        setError(message);
        console.warn("[OrchestratorSettingsSection.rpc]", { action: "settingsGet", message });
      })
      .finally(() => {
        if (showSpinner) {
          setLoading(false);
        }
      });
  }, [rpc]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    rpc
      .call("settingsGet", null)
      .then((loaded) => {
        if (active) {
          setSettings(loaded);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          const message = errorMessage(err, "Failed to load orchestrator settings.");
          setError(message);
          console.warn("[OrchestratorSettingsSection.rpc]", { action: "settingsGet", message });
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [rpc]);

  const handleSettingsRealtime = useCallback((payload: unknown) => {
    if (typeof payload === "object" && payload !== null && (payload as { type?: unknown }).type === "settings.updated") {
      void reloadSettings(false);
    }
  }, [reloadSettings]);
  useRealtime("graph-orchestrator", handleSettingsRealtime);

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("status", null)
      .then((loaded) => {
        if (!cancelled) {
          setStatus(loaded);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message = errorMessage(err, "Failed to load BB runtime diagnostics.");
          setStatusError(message);
          console.warn("[OrchestratorSettingsSection.rpc]", { action: "status", message });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  const updateSettings = useCallback((updater: (current: SettingsGetOutput) => SettingsGetOutput) => {
    setSettings((current) => (current === null ? current : updater(current)));
    setNotice("");
  }, []);

  const patchSettings = useCallback(
    (patch: Partial<OrchestratorSettings>) => {
      updateSettings((current) => ({ ...current, ...patch }));
    },
    [updateSettings],
  );

  const updateRoleBinding = useCallback(
    (roleId: string, binding: RoleModelBinding | null) => {
      updateSettings((current) => ({
        ...current,
        roleModels: { ...current.roleModels, [roleId]: binding },
      }));
    },
    [updateSettings],
  );

  const saveSettings = useCallback(async () => {
    if (settings === null || saving) {
      return;
    }
    const { envCatalogStatus, ...candidate } = settings;
    const parsed = orchestratorSettingsSchema.safeParse(candidate);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      setError(
        "Settings are incomplete: " + (firstIssue === undefined ? "invalid value" : firstIssue.path.join(".") + " " + firstIssue.message),
      );
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await rpc.call("settingsUpdate", parsed.data);
      setSettings({ ...saved, envCatalogStatus });
      setNotice("Settings saved.");
    } catch (err) {
      const message = errorMessage(err, "Failed to save orchestrator settings.");
      setError(message);
      console.warn("[OrchestratorSettingsSection.rpc]", { action: "settingsUpdate", message });
    } finally {
      setSaving(false);
    }
  }, [rpc, saving, settings]);

  const selectTab = useCallback((tabId: SettingsTabId, focus: boolean) => {
    setActiveTab(tabId);
    if (focus) {
      const index = SETTINGS_TABS.findIndex((tab) => tab.id === tabId);
      tabRefs.current[index]?.focus();
    }
  }, []);

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % SETTINGS_TABS.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = SETTINGS_TABS.length - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        selectTab(SETTINGS_TABS[nextIndex].id, true);
      }
    },
    [selectTab],
  );

  const roleIds = useMemo(() => {
    const extra = Object.keys(settings?.roleModels ?? {}).filter(
      (roleId) => !(STANDARD_ROLE_IDS as readonly string[]).includes(roleId),
    );
    return [...STANDARD_ROLE_IDS, ...extra];
  }, [settings]);

  if (loading) {
    return <p className="go-loading">Loading Graph Orchestrator settings…</p>;
  }

  if (settings === null) {
    return (
      <div className="go-settings-section">
        <div className="go-error" role="alert">
          {error === "" ? "Graph Orchestrator settings are unavailable." : error}
        </div>
      </div>
    );
  }

  const disabled = saving;

  return (
    <section className="go-settings-section" aria-label="Graph Orchestrator settings">
      <div className="go-settings-toolbar">
        <p className="go-muted">
          Models, quality loops, Wiki-Graph memory, env-catalog bindings, and BB core capability diagnostics.
        </p>
        <button type="button" className="go-btn go-btn-primary" disabled={disabled} onClick={() => void saveSettings()}>
          {saving ? "Saving…" : "Save Settings"}
        </button>
      </div>

      {error !== "" ? (
        <div className="go-error" role="alert">
          {error}
        </div>
      ) : null}
      {notice !== "" ? (
        <p className="go-save-notice" role="status">
          {notice}
        </p>
      ) : null}

      <div className="go-settings-tabs" role="tablist" aria-label="Graph Orchestrator settings sections">
        {SETTINGS_TABS.map((tab, index) => {
          const selected = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={"go-settings-tab-" + tab.id}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className={selected ? "go-seg go-seg-selected" : "go-seg"}
              onClick={() => selectTab(tab.id, false)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id="go-settings-panel-roles"
        aria-labelledby="go-settings-tab-roles"
        hidden={activeTab !== "roles"}
        className="go-settings-panel"
      >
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
            <label htmlFor="go-default-quality-loop">Default quality loop</label>
            <select
              id="go-default-quality-loop"
              value={settings.defaultQualityLoopMode}
              disabled={disabled}
              onChange={(event) => patchSettings({ defaultQualityLoopMode: event.target.value as QualityLoopMode })}
            >
              <option value="blockers-only">Blockers Only</option>
              <option value="zero-bug-hunt">Zero-Bug Hunt</option>
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-docs-language">System docs &amp; AGENTS.md language</label>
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
              <option value="en">English (recommended · ~2× fewer tokens)</option>
              <option value="ru">Russian</option>
              <option value="auto">Auto (match repository)</option>
            </select>
            <span className="go-muted">Applies to AGENTS.md, .orchestrator/wiki/*, patches, skills, specs, and ADRs.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-chat-language">Owner chat language</label>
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
              <option value="ru">Russian (plain language)</option>
              <option value="en">English</option>
              <option value="auto">Auto (match user message)</option>
            </select>
            <span className="go-muted">Applies to AI-PM replies, questions, and status updates in chat.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-coder-fix-attempts">Coder fix attempts (N)</label>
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
            <span className="go-muted">Attempts on the coder model before escalating to the dedicated Fixer model.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-fixer-escalation-attempts">Fixer escalation attempts (M)</label>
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
            <span className="go-muted">Additional attempts on the Fixer model after all coder attempts are exhausted.</span>
          </div>
          <div className="go-field">
            <label htmlFor="go-parent-chat-notifications">Parent chat notifications</label>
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
              <option value="errors-and-human">Only errors & human decisions (no completion spam)</option>
              <option value="all">All pipeline notices (including completion)</option>
              <option value="off">Off (live card & sidebar only)</option>
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-max-fix-blockers">Max fix rounds · blockers (fallback)</label>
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
            <label htmlFor="go-max-fix-zero">Max fix rounds · zero-bug</label>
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
            <label htmlFor="go-max-workers">Max parallel workers</label>
            <input
              id="go-max-workers"
              type="number"
              min={1}
              value={settings.maxParallelWorkers}
              disabled={disabled}
              onChange={(event) => patchSettings({ maxParallelWorkers: numericInputValue(event.target.value, 1) })}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-max-reviews">Max active reviews</label>
            <input
              id="go-max-reviews"
              type="number"
              min={1}
              value={settings.maxActiveReviews}
              disabled={disabled}
              onChange={(event) => patchSettings({ maxActiveReviews: numericInputValue(event.target.value, 1) })}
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
            <label htmlFor="go-parallel-research">3-ray parallel research (feature &amp; research routes)</label>
          </div>
          <div className="go-checkbox-row">
            <input
              id="go-green-auto-advance"
              type="checkbox"
              checked={settings.allowGreenAutoAdvance}
              disabled={disabled}
              onChange={(event) => patchSettings({ allowGreenAutoAdvance: event.target.checked })}
            />
            <label htmlFor="go-green-auto-advance">Allow green auto-advance</label>
          </div>
          <div className="go-field go-field-wide">
            <label htmlFor="go-slop-free-zones">Slop-Free Zone patterns</label>
            <textarea
              id="go-slop-free-zones"
              rows={6}
              value={listToLines(settings.slopFreeZones)}
              disabled={disabled}
              onChange={(event) => patchSettings({ slopFreeZones: linesToList(event.target.value) })}
            />
            <span className="go-muted">One glob or repository path pattern per line.</span>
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
          const gitDelivery: GitDeliverySettings = settings.gitDelivery ?? DEFAULT_GIT_DELIVERY_UI;
          const patchGit = (patch: Partial<GitDeliverySettings>) => {
            patchSettings({ gitDelivery: { ...gitDelivery, ...patch } });
          };
          return (
            <div className="go-settings-grid">
              <div className="go-field">
                <label htmlFor="go-git-worktree-isolation">Worktree isolation (BB native)</label>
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
                  <option value="managed-worktree">BB managed git-worktree per run (recommended)</option>
                  <option value="shared-checkout">Shared project checkout</option>
                </select>
                <span className="go-muted">Isolates feature/fix branches in BB worktrees so main stays clean.</span>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-delivery-target">Post-green delivery action</label>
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
                  <option value="open-pr">Push branch + open GitHub Pull Request</option>
                  <option value="merge-to-main-and-push">Merge to base branch & push (triggers CI/prod deploy)</option>
                  <option value="push-branch">Push feature branch only</option>
                  <option value="commit-only">Local commit only (keep worktree)</option>
                </select>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-branch-strategy">Branch strategy</label>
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
                  <option value="feature-branch">Auto-create feature branch</option>
                  <option value="current-branch">Commit on current branch</option>
                </select>
              </div>

              <div className="go-field">
                <label htmlFor="go-git-branch-prefix">Branch prefix</label>
                <input
                  id="go-git-branch-prefix"
                  type="text"
                  value={gitDelivery.branchPrefix}
                  disabled={disabled}
                  onChange={(event) => patchGit({ branchPrefix: event.target.value || "feat/" })}
                />
              </div>

              <div className="go-field">
                <label htmlFor="go-git-base-branch">Base / production branch</label>
                <input
                  id="go-git-base-branch"
                  type="text"
                  value={gitDelivery.baseBranch}
                  disabled={disabled}
                  onChange={(event) => patchGit({ baseBranch: event.target.value || "main" })}
                />
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-auto-commit"
                  type="checkbox"
                  checked={gitDelivery.autoCommit}
                  disabled={disabled}
                  onChange={(event) => patchGit({ autoCommit: event.target.checked })}
                />
                <label htmlFor="go-git-auto-commit">Auto-commit verified changes (Conventional Commits)</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-pr-comment"
                  type="checkbox"
                  checked={gitDelivery.prAutoComment}
                  disabled={disabled}
                  onChange={(event) => patchGit({ prAutoComment: event.target.checked })}
                />
                <label htmlFor="go-git-pr-comment">Post structured Evidence Card comment on GitHub PR</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-pr-draft"
                  type="checkbox"
                  checked={gitDelivery.prDraft}
                  disabled={disabled}
                  onChange={(event) => patchGit({ prDraft: event.target.checked })}
                />
                <label htmlFor="go-git-pr-draft">Create Pull Requests as Draft</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-auto-cleanup-worktree"
                  type="checkbox"
                  checked={gitDelivery.autoCleanupWorktree}
                  disabled={disabled}
                  onChange={(event) => patchGit({ autoCleanupWorktree: event.target.checked })}
                />
                <label htmlFor="go-git-auto-cleanup-worktree">Auto-delete BB worktree after push or merge to base branch</label>
              </div>

              <div className="go-checkbox-row">
                <input
                  id="go-git-delete-branch"
                  type="checkbox"
                  checked={gitDelivery.deleteBranchAfterMerge}
                  disabled={disabled}
                  onChange={(event) => patchGit({ deleteBranchAfterMerge: event.target.checked })}
                />
                <label htmlFor="go-git-delete-branch">Delete merged feature branch after landing on base branch</label>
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
          <div className="go-field">
            <label htmlFor="go-memory-token-cap">Node memory token cap</label>
            <input
              id="go-memory-token-cap"
              type="number"
              min={500}
              max={4500}
              step={100}
              value={settings.nodeMemoryTokenCap}
              disabled={disabled}
              onChange={(event) => patchSettings({ nodeMemoryTokenCap: numericInputValue(event.target.value, 500) })}
            />
          </div>
          <div className="go-checkbox-row">
            <input
              id="go-nightly-distiller"
              type="checkbox"
              checked={settings.nightlyDistillerEnabled}
              disabled={disabled}
              onChange={(event) => patchSettings({ nightlyDistillerEnabled: event.target.checked })}
            />
            <label htmlFor="go-nightly-distiller">Enable nightly Pass + Fail distiller</label>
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
          <div className="go-field">
            <label htmlFor="go-repowise-url">RepoWise URL</label>
            <input
              id="go-repowise-url"
              type="url"
              value={settings.repowiseUrl}
              disabled={disabled}
              onChange={(event) => patchSettings({ repowiseUrl: event.target.value })}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-gitnexus-url">GitNexus URL</label>
            <input
              id="go-gitnexus-url"
              type="url"
              value={settings.gitnexusUrl}
              disabled={disabled}
              onChange={(event) => patchSettings({ gitnexusUrl: event.target.value })}
            />
          </div>
          <div className="go-field go-field-wide">
            <label htmlFor="go-env-catalog-bindings">Env-catalog key bindings</label>
            <textarea
              id="go-env-catalog-bindings"
              rows={5}
              value={listToLines(settings.envCatalogBindings)}
              disabled={disabled}
              onChange={(event) => patchSettings({ envCatalogBindings: linesToList(event.target.value) })}
            />
            <span className="go-muted">Secret names only; secret values never leave env-catalog.</span>
          </div>
        </div>
        <div className="go-env-status-list" aria-label="Env-catalog key availability">
          {settings.envCatalogBindings.length === 0 ? (
            <p className="go-empty">No env-catalog bindings configured.</p>
          ) : (
            settings.envCatalogBindings.map((keyName) => {
              const keyStatus = settings.envCatalogStatus[keyName];
              const present = keyStatus?.present === true;
              return (
                <div key={keyName} className="go-env-status-row">
                  <code className="go-mono">{keyName}</code>
                  <span className={present ? "go-badge go-badge-vk-active" : "go-badge go-badge-lock-deny"}>
                    {keyStatus === undefined ? "unavailable" : present ? "present" : "unavailable"}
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
        {statusError !== "" ? (
          <div className="go-error" role="alert">
            {statusError}
          </div>
        ) : null}
        {status === null && statusError === "" ? <p className="go-loading">Loading runtime diagnostics…</p> : null}
        {status !== null ? (
          <div className="go-card">
            <p className="go-kv">
              <span>Runtime mode:</span>{" "}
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
              <span>SDK version:</span> <code className="go-mono">{status.pluginVersion}</code>
            </p>
            <div className="go-matrix" aria-label="VK hook capability matrix">
              {VK_HOOK_KEYS.map((key) => {
                const active = status.vkCapabilities[key];
                return (
                  <div key={key} className="go-matrix-cell">
                    <span className="go-matrix-label">{VK_HOOK_LABELS[key]}</span>
                    <span className={active ? "go-badge go-badge-vk-active" : "go-badge go-badge-vk-fallback"}>
                      {active ? "VK active" : "stock fallback"}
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
