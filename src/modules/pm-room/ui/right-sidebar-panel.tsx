import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_FileLink as FileLink,
  experimental_Icon as BbIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useActiveComposer,
  experimental_useAppPanel,
  experimental_useProviders,
  experimental_useThread,
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalPanelController,
  ExperimentalProviderModelPickerValue,
  ExperimentalThreadState,
  ExperimentalThreadTabProps,
  PluginComposerApi,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type {
  HandoffPauseOrResumeCallInput,
  HandoffPipelineRecord,
  HandoffPipelineStatus,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type {
  DiscoveryBriefRecord,
  GitDeliverySettings,
  OrchestratorSettings,
  PmGetProjectPassportOutput,
  RoleModelBinding,
  SettingsGetOutput,
} from "@/src/contracts/pm-schemas";
import type {
  DreamerGetDigestOutput,
  PlaybookRecord,
} from "@/src/contracts/playbook-dreamer-schemas";
import type { M9OverviewOutput } from "@/src/contracts/m9-growth-packs-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { extractComposerWorkspaceTarget, type ExtractedComposerWorkspaceTarget } from "./composer-target";
import { ModelDisplayChip, ModelProviderLogo, resolveModelDisplay } from "./model-display";

export const GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID = "graph-orchestrator-panel";
export const GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID = "graph-orchestrator-new-thread";

type SidebarTabId = "project" | "work" | "models" | "plan";

const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "project", label: "Проект" },
  { id: "work", label: "В работе" },
  { id: "models", label: "Модели" },
  { id: "plan", label: "План" },
];

const STAGE_LABELS: Record<HandoffStage, string> = {
  research_fanout: "Трёхлучевой ресерч",
  spec_architect: "Архитектура",
  plan_critic: "Проверка плана",
  tdd_lock: "TDD-замок",
  wave_exec: "Исполнение",
  stage0_verify: "Проверка сборки",
  review_fanout: "Ревью",
  fixer: "Исправления",
  recovery_architect: "Спасатель-архитектор",
  merge_judge: "Решение о слиянии",
  content_draft: "Черновик текста",
  content_voice_review: "Проверка голоса",
  content_ai_detect: "Проверка AI-Detect",
  content_revise: "Редактура текста",
  done: "Готово",
  failed: "Ошибка",
};

const PIPELINE_STATUS_LABELS: Record<HandoffPipelineStatus, string> = {
  running: "работает",
  awaiting_human: "ждёт человека",
  paused: "пауза",
  completed: "завершён",
  failed: "ошибка",
};

const ROUTE_LABELS: Record<HandoffPipelineRecord["routeKind"], string> = {
  feature: "Функция",
  fix: "Исправление",
  docs: "Документы",
  research: "Исследование",
};

const MILESTONE_STATUS_LABELS: Record<"done" | "in_progress" | "pending", string> = {
  done: "готово",
  in_progress: "в работе",
  pending: "ждёт",
};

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

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function joinHostFile(workspaceRoot: string, relPath: string): string {
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  const separator = normalizedRoot.includes("\\") && !normalizedRoot.includes("/") ? "\\" : "/";
  const normalizedRel = relPath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, separator);
  return normalizedRoot + separator + normalizedRel;
}

function cleanArchitectureSummary(summary: string): string {
  const trimmed = summary.trim().replace(/:\s*$/, "");
  return trimmed === "" ? "пока без описания" : trimmed;
}

function isSidebarRefreshPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as { type?: unknown; kind?: unknown };
  const typeMatches = typeof record.type === "string" && (
    record.type.startsWith("handoff.") ||
    record.type.startsWith("exec.") ||
    record.type.startsWith("review.") ||
    record.type.startsWith("spec.")
  );
  const kindMatches = record.kind === "brief-updated" || record.kind === "g1-approved";
  return typeMatches || kindMatches;
}

function isSettingsUpdatedPayload(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { type?: unknown }).type === "settings.updated";
}

function useMountedRef(): { current: boolean } {
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

function useOptionalNavigate(): ReturnType<typeof useBbNavigate> | null {
  try {
    return useBbNavigate();
  } catch {
    return null;
  }
}

function useOptionalAppPanel(): ExperimentalPanelController | null {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

function useOptionalProviders(): ReturnType<typeof experimental_useProviders> {
  try {
    return experimental_useProviders();
  } catch {
    return { status: "error", providers: [] };
  }
}

function useSidebarPassport(target: ExtractedComposerWorkspaceTarget): {
  passport: PmGetProjectPassportOutput | null;
  loading: boolean;
  error: string;
  refresh(): Promise<void>;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [passport, setPassport] = useState<PmGetProjectPassportOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestRef = useRef(0);
  const mountedRef = useMountedRef();
  const { projectId, threadId, environmentId, sectionFolderId, workspaceRoot, hostId } = target;

  const refresh = useCallback(async () => {
    const cleanProjectId = trimToNull(projectId);
    if (cleanProjectId === null) {
      setPassport(null);
      setError("");
      setLoading(false);
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const loaded = await rpc.call("pmGetProjectPassport", {
        projectId: cleanProjectId,
        ...(threadId === null ? {} : { threadId }),
        ...(environmentId === null ? {} : { environmentId }),
        ...(sectionFolderId === null ? {} : { sectionFolderId }),
        ...(workspaceRoot === null ? {} : { workspaceRoot }),
        ...(hostId === null ? {} : { hostId }),
      });
      if (mountedRef.current && requestId === requestRef.current) {
        setPassport(loaded);
      }
    } catch (err) {
      if (mountedRef.current && requestId === requestRef.current) {
        const message = errorMessage(err, "Не удалось загрузить паспорт проекта.");
        setError(message);
        console.warn("[GraphOrchestratorSidebar.rpc]", { action: "pmGetProjectPassport", message });
      }
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [environmentId, hostId, mountedRef, projectId, rpc, sectionFolderId, threadId, workspaceRoot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handlePassportRealtime = useCallback((payload: unknown) => {
    if (typeof payload !== "object" || payload === null) {
      return;
    }
    const kind = (payload as { kind?: unknown }).kind;
    if (kind === "project-onboarded" || kind === "wiki-synced") {
      void refresh();
    }
  }, [refresh]);
  useRealtime("graph-orchestrator", handlePassportRealtime);

  return { passport, loading, error, refresh };
}

function useActiveWork(projectId: string | null): {
  pipelines: HandoffPipelineRecord[];
  briefs: DiscoveryBriefRecord[];
  stageThreadsByRun: Record<string, HandoffStageThreadRecord[]>;
  loading: boolean;
  error: string;
  refresh(): Promise<void>;
  setError(message: string): void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [pipelines, setPipelines] = useState<HandoffPipelineRecord[]>([]);
  const [briefs, setBriefs] = useState<DiscoveryBriefRecord[]>([]);
  const [stageThreadsByRun, setStageThreadsByRun] = useState<Record<string, HandoffStageThreadRecord[]>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestRef = useRef(0);
  const mountedRef = useMountedRef();

  const refresh = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const cleanProjectId = trimToNull(projectId);
      const [loadedPipelines, loadedBriefs] = await Promise.all([
        rpc.call("handoffListPipelines", {
          ...(cleanProjectId === null ? {} : { projectId: cleanProjectId }),
          limit: 20,
        }),
        rpc.call("pmListDiscoveryBriefs", {
          status: "awaiting_approval",
          ...(cleanProjectId === null ? {} : { projectId: cleanProjectId }),
        }),
      ]);
      if (!mountedRef.current || requestId !== requestRef.current) {
        return;
      }
      const activePipelines = loadedPipelines
        .filter((pipeline) => pipeline.status === "running" || pipeline.status === "awaiting_human" || pipeline.status === "paused")
        .slice(0, 8);
      setPipelines(activePipelines);
      setBriefs(loadedBriefs);

      const detailEntries = await Promise.all(activePipelines.slice(0, 4).map(async (pipeline) => {
        try {
          const detail = await rpc.call("handoffGetStatus", { runId: pipeline.runId });
          return [pipeline.runId, detail.stageThreads] as const;
        } catch (err) {
          const message = errorMessage(err, "Failed to load handoff stage detail.");
          console.warn("[GraphOrchestratorSidebar.rpc]", { action: "handoffGetStatus", message });
          return [pipeline.runId, []] as const;
        }
      }));
      if (mountedRef.current && requestId === requestRef.current) {
        setStageThreadsByRun(Object.fromEntries(detailEntries));
      }
    } catch (err) {
      if (mountedRef.current && requestId === requestRef.current) {
        const message = errorMessage(err, "Не удалось загрузить работу оркестратора.");
        setError(message);
        console.warn("[GraphOrchestratorSidebar.rpc]", { action: "handoffListPipelines", message });
      }
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [mountedRef, projectId, rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (isSidebarRefreshPayload(payload)) {
      void refresh();
    }
  }, [refresh]);
  useRealtime("graph-orchestrator", handleRealtime);

  return { pipelines, briefs, stageThreadsByRun, loading, error, refresh, setError };
}

function useSidebarSettings(): {
  settings: SettingsGetOutput | null;
  loading: boolean;
  saving: boolean;
  error: string;
  savedNotice: string;
  savePatch(patch: Partial<OrchestratorSettings>): Promise<void>;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [settings, setSettings] = useState<SettingsGetOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const mountedRef = useMountedRef();
  const requestRef = useRef(0);

  const load = useCallback(async (showSpinner: boolean) => {
    const requestId = ++requestRef.current;
    if (showSpinner) {
      setLoading(true);
    }
    try {
      const loaded = await rpc.call("settingsGet", null);
      if (mountedRef.current && requestId === requestRef.current) {
        setSettings(loaded);
        setError("");
      }
    } catch (err: unknown) {
      if (mountedRef.current && requestId === requestRef.current) {
        const message = errorMessage(err, "Не удалось загрузить настройки моделей.");
        setError(message);
        console.warn("[GraphOrchestratorSidebar.rpc]", { action: "settingsGet", message });
      }
    } finally {
      if (mountedRef.current && requestId === requestRef.current && showSpinner) {
        setLoading(false);
      }
    }
  }, [mountedRef, rpc]);

  useEffect(() => {
    void load(true);
  }, [load]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (isSettingsUpdatedPayload(payload)) {
      void load(false);
    }
  }, [load]);
  useRealtime("graph-orchestrator", handleRealtime);

  const savePatch = useCallback(async (patch: Partial<OrchestratorSettings>) => {
    if (settings === null || saving) {
      return;
    }
    const previous = settings;
    const optimistic = { ...settings, ...patch };
    const { envCatalogStatus, ...payload } = optimistic;
    setSettings(optimistic);
    setSaving(true);
    setError("");
    setSavedNotice("");
    try {
      const saved = await rpc.call("settingsUpdate", payload);
      if (mountedRef.current) {
        setSettings({ ...saved, envCatalogStatus });
        setSavedNotice("Сохранено для всех проектов и разделов.");
      }
    } catch (err) {
      if (mountedRef.current) {
        setSettings(previous);
        const message = errorMessage(err, "Не удалось сохранить настройки.");
        setError(message);
        console.warn("[GraphOrchestratorSidebar.rpc]", { action: "settingsUpdate", message });
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [mountedRef, rpc, saving, settings]);

  return { settings, loading, saving, error, savedNotice, savePatch };
}

function useOptionalThreadState(threadId: string): ExperimentalThreadState | null {
  try {
    return experimental_useThread(threadId);
  } catch {
    return null;
  }
}

function insertComposerPrompt(
  composer: PluginComposerApi | null,
  text: string,
  options?: { autoSubmit?: boolean; closeMobilePanel?: () => void },
): { ok: boolean; submitted: boolean } {
  if (composer === null) {
    return { ok: false, submitted: false };
  }
  try {
    const wasEmpty = composer.isEmpty;
    if (wasEmpty) {
      composer.replace({ text, mentions: [] });
    } else {
      composer.insert(text, { at: "end", block: true });
    }
    options?.closeMobilePanel?.();
    composer.focus();
    const shouldSubmit = options?.autoSubmit === true && wasEmpty;
    if (shouldSubmit) {
      setTimeout(() => {
        void composer.submit().catch(() => undefined);
      }, 80);
    }
    return { ok: true, submitted: shouldSubmit };
  } catch (err) {
    const message = errorMessage(err, "Failed to write the prompt to the active composer.");
    console.warn("[GraphOrchestratorSidebar.composer]", { action: "replace", message });
    return { ok: false, submitted: false };
  }
}

function StatusPill(props: { connected: boolean | null }): React.JSX.Element {
  const label = props.connected === null ? "Нет проекта" : props.connected ? "Подключён" : "Не подключён";
  return (
    <span className={props.connected === true ? "go-sidebar-status go-sidebar-status-on" : "go-sidebar-status"}>
      {label}
    </span>
  );
}

function WikiFileChips(props: {
  passport: PmGetProjectPassportOutput | null;
  files: readonly { label: string; relPath: string }[];
}): React.JSX.Element | null {
  const hostId = trimToNull(props.passport?.hostId);
  const workspaceRoot = trimToNull(props.passport?.workspaceRoot);
  if (props.passport?.connected !== true || hostId === null || workspaceRoot === null) {
    return null;
  }
  return (
    <div className="go-sidebar-file-chips" aria-label="Файлы проекта">
      {props.files.map((file) => (
        <FileLink
          key={file.relPath}
          target={{ kind: "host", hostId, path: joinHostFile(workspaceRoot, file.relPath) }}
          className="go-sidebar-file-chip"
        >
          <BbIcon name="FileText" className="go-sidebar-inline-icon" aria-hidden="true" />
          <span>{file.label}</span>
        </FileLink>
      ))}
    </div>
  );
}

function MorningDigestCard(props: { projectId: string | null }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const [digest, setDigest] = useState<DreamerGetDigestOutput | null>(null);
  const [running, setRunning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useMountedRef();

  const refresh = useCallback(async () => {
    try {
      const loaded = await rpc.call("dreamerGetDigest", { limit: 6 });
      if (mountedRef.current) {
        setDigest(loaded);
        setError("");
      }
    } catch {
      // Ignore transient digest load errors when panel initializes.
    }
  }, [mountedRef, rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (typeof payload === "object" && payload !== null) {
      const type = (payload as { type?: unknown }).type;
      if (type === "dreamer.digest.updated") {
        void refresh();
      }
    }
  }, [refresh]);
  useRealtime("graph-orchestrator", handleRealtime);

  const runDreamNow = useCallback(async () => {
    setRunning(true);
    setError("");
    setNotice("");
    try {
      const res = await rpc.call("dreamerRunNow", {
        trigger: "manual",
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
        lookbackHours: 48,
        maxThreads: 25,
      });
      if (mountedRef.current) {
        setNotice(res.run.summary + " · новых предложений: " + String(res.newProposals.length));
      }
      await refresh();
    } catch (err) {
      if (mountedRef.current) {
        setError(errorMessage(err, "Не удалось запустить разбор чатов."));
      }
    } finally {
      if (mountedRef.current) {
        setRunning(false);
      }
    }
  }, [mountedRef, props.projectId, refresh, rpc]);

  const decide = useCallback(async (proposalId: string, decision: "accept" | "reject") => {
    setBusyId(proposalId);
    setError("");
    setNotice("");
    try {
      const res = await rpc.call("dreamerDecideProposal", { proposalId, decision });
      if (!res.ok) {
        setError("Не удалось сохранить решение: " + res.reasonCode);
      } else {
        setNotice(decision === "accept" ? "Предложение принято и применено." : "Предложение отклонено.");
      }
      await refresh();
    } catch (err) {
      setError(errorMessage(err, "Ошибка сохранения решения."));
    } finally {
      setBusyId(null);
    }
  }, [refresh, rpc]);

  const pending = (digest?.proposals ?? []).filter((item) => item.status === "pending").slice(0, 4);

  return (
    <section className="go-sidebar-card" aria-label="Утренняя сводка ночного разбора">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Утренняя сводка</h3>
          <p>
            Вкус: +{digest?.tasteCounts.approved ?? 0} / −{digest?.tasteCounts.rejected ?? 0} (окно 15/15)
          </p>
        </div>
        <span className="go-sidebar-count">{digest?.pendingCount ?? 0}</span>
      </div>
      {digest?.latestRun ? <p className="go-sidebar-muted">{digest.latestRun.summary}</p> : null}
      {notice !== "" ? <p className="go-sidebar-notice" role="status">{notice}</p> : null}
      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
      {pending.length === 0 ? (
        <p className="go-sidebar-muted">Новых предложений пока нет. Разбор идёт автоматически в 03:00.</p>
      ) : (
        <div className="go-sidebar-stack">
          {pending.map((item) => (
            <article className="go-sidebar-work-card" key={item.proposalId}>
              <div className="go-sidebar-work-head">
                <div>
                  <strong>{item.title}</strong>
                  <span>{item.summary}</span>
                </div>
              </div>
              <div className="go-sidebar-work-btns">
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={busyId === item.proposalId}
                  onClick={() => void decide(item.proposalId, "accept")}
                >
                  Принять
                </button>
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={busyId === item.proposalId}
                  onClick={() => void decide(item.proposalId, "reject")}
                >
                  Отклонить
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      <button type="button" className="go-sidebar-secondary-btn" disabled={running} onClick={() => void runDreamNow()}>
        <BbIcon name="Sparkles" className="go-sidebar-inline-icon" aria-hidden="true" />
        <span>{running ? "Разбираем чаты…" : "Разобрать чаты сейчас"}</span>
      </button>
    </section>
  );
}

function PlaybooksCard(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const [playbooks, setPlaybooks] = useState<PlaybookRecord[]>([]);
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState("marketing");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useMountedRef();

  const refresh = useCallback(async () => {
    try {
      const loaded = await rpc.call("playbookList", { status: "active" });
      if (mountedRef.current) {
        setPlaybooks(loaded);
      }
    } catch {
      // Ignore transient playbook load errors.
    }
  }, [mountedRef, rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (typeof payload === "object" && payload !== null && (payload as { type?: unknown }).type === "playbooks.updated") {
      void refresh();
    }
  }, [refresh]);
  useRealtime("graph-orchestrator", handleRealtime);

  const createCustom = useCallback(async () => {
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    const cleanTitle = title.trim();
    if (cleanSlug.length < 2 || cleanTitle === "") {
      setError("Укажите латинский код (например, reels-pack) и название.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await rpc.call("playbookUpsert", {
        slug: cleanSlug,
        title: cleanTitle,
        description: "Пользовательский сценарий для направления " + domain + ".",
        domain: domain.trim() || "general",
        routeKind: "docs",
        baseWorkType: "content-post",
        triggerKeywords: [cleanSlug, domain.trim() || "general"],
        source: "owner",
        status: "active",
        stages: [
          {
            stageId: "execute",
            label: "Выполнение",
            role: "docs-writer",
            modelRole: "content-writer",
            promptTemplate: "Follow the custom playbook " + cleanTitle + " cleanly.",
            requiredSkills: [],
            gates: ["voice_review"],
          },
        ],
      });
      setSlug("");
      setTitle("");
      setCreating(false);
      setNotice("Сценарий «" + cleanTitle + "» добавлен.");
      await refresh();
    } catch (err) {
      setError(errorMessage(err, "Не удалось сохранить сценарий."));
    } finally {
      setSaving(false);
    }
  }, [domain, refresh, rpc, slug, title]);

  return (
    <section className="go-sidebar-card" aria-label="Сценарии-плейбуки">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Сценарии-плейбуки</h3>
          <p>Открытый реестр маршрутов без лимита.</p>
        </div>
        <span className="go-sidebar-count">{playbooks.length}</span>
      </div>
      {notice !== "" ? <p className="go-sidebar-notice" role="status">{notice}</p> : null}
      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
      <div className="go-sidebar-model-table">
        {playbooks.slice(0, 8).map((pb) => (
          <div className="go-sidebar-model-row" key={pb.playbookId}>
            <div className="go-sidebar-model-head">
              <div>
                <strong>{pb.title}</strong>
                <span>{pb.slug} · {pb.domain}</span>
              </div>
              <span className="go-sidebar-chip">{pb.stages.length} ш.</span>
            </div>
          </div>
        ))}
      </div>
      {creating ? (
        <div className="go-sidebar-form">
          <input type="text" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="Код, например: reels-pack" />
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Название сценария" />
          <input type="text" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="Направление (marketing, reels, ads)" />
          <div className="go-sidebar-work-btns">
            <button type="button" className="go-sidebar-primary-btn" disabled={saving} onClick={() => void createCustom()}>
              {saving ? "Сохраняем…" : "Сохранить"}
            </button>
            <button type="button" className="go-sidebar-small-btn" onClick={() => setCreating(false)}>
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="go-sidebar-secondary-btn" onClick={() => setCreating(true)}>
          + Добавить сценарий
        </button>
      )}
    </section>
  );
}

function ProjectTab(props: {
  projectId: string | null;
  passport: PmGetProjectPassportOutput | null;
  loading: boolean;
  error: string;
  promptAvailable: boolean;
  onPrompt(text: string, options?: { autoSubmit?: boolean }): void;
}): React.JSX.Element {
  const passport = props.passport;
  const connected = passport?.connected === true && passport.onboarded !== false;
  const connectPrompt = connected
    ? "Проведи аудит этого проекта через Graph Orchestrator: проверь AGENTS.md, .ai-factory/, package.json и структуру кода, обнови паспорт и .orchestrator/wiki/ строго на лаконичном английском (для экономии токенов, не затирая существующий AGENTS.md), затем ответь мне на русском с главным риском и следующим шагом."
    : "Подключи этот проект к Graph Orchestrator. Сначала изучи структуру репозитория, команды сборки/тестов, существующий AGENTS.md и .ai-factory/. Всю системную документацию (.orchestrator/wiki/*, primaryGoal, noGos, initialMilestones, RULES.md, локальные навыки в .agents/skills/ и при необходимости компактный AGENTS.md) пиши строго на лаконичном английском для экономии токенов (существующий хороший AGENTS.md не затирай, только бережно дополняй ссылкой на .orchestrator/wiki/). Мне в чат отвечай на русском.";
  const grillPrompt = "Прожарь мою идею до старта работы: задавай только 1–2 важных вопроса за раз, предлагай варианты ответа и не начинай реализацию, пока цель, ограничения и критерий успеха не станут ясны.";
  const roadmapPrompt = "Прочитай .orchestrator/wiki/ROADMAP.md и предложи следующий шаг по плану: зависимость, примерный размер и самый маленький безопасный срез работы.";

  if (props.projectId === null) {
    return (
      <div className="go-sidebar-empty">
        <strong>Проект не выбран</strong>
        <p>Выберите проект в BB, и панель покажет его паспорт, работу и план.</p>
      </div>
    );
  }

  return (
    <div className="go-sidebar-stack">
      <section className="go-sidebar-card" aria-label="Паспорт проекта">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Паспорт проекта</h3>
            <p>{connected ? "Проект виден оркестратору." : "Оркестратор ещё не знает этот проект."}</p>
          </div>
        </div>
        {props.loading && passport === null ? <p className="go-sidebar-muted">Загружаем паспорт…</p> : null}
        {props.error !== "" ? <div className="go-sidebar-error" role="alert">{props.error}</div> : null}
        {passport !== null ? (
          <div className="go-sidebar-facts">
            <div>
              <span>Стек</span>
              <strong>{passport.detectedStacks.length === 0 ? "не определён" : passport.detectedStacks.slice(0, 5).join(", ")}</strong>
            </div>
            <div>
              <span>Архитектура</span>
              <strong className="go-sidebar-fact-clamp">{cleanArchitectureSummary(passport.architectureSummary)}</strong>
            </div>
            <div>
              <span>Запреты</span>
              <strong>{passport.noGos.length === 0 ? "не заданы" : passport.noGos.join(", ")}</strong>
            </div>
          </div>
        ) : null}
        <WikiFileChips
          passport={passport}
          files={[
            { label: "Карта", relPath: passport?.wikiPaths.productMap ?? ".orchestrator/wiki/PRODUCT-MAP.md" },
            { label: "Архитектура", relPath: passport?.wikiPaths.architecture ?? ".orchestrator/wiki/ARCHITECTURE.md" },
            { label: "План", relPath: passport?.wikiPaths.roadmap ?? ".orchestrator/wiki/ROADMAP.md" },
          ]}
        />
        <button
          type="button"
          className="go-sidebar-primary-btn"
          disabled={!props.promptAvailable}
          onClick={() => props.onPrompt(connectPrompt, { autoSubmit: true })}
        >
          <BbIcon name={connected ? "RefreshCw" : "Sparkles"} className="go-sidebar-btn-icon" aria-hidden="true" />
          <span>{connected ? "Обновить аудит" : "Подключить проект"}</span>
        </button>
        {!props.promptAvailable ? <p className="go-sidebar-muted">Откройте поле ввода, чтобы вставить действие в чат.</p> : null}
      </section>

      <section className="go-sidebar-card" aria-label="Быстрые действия">
        <h3>Быстрые действия</h3>
        <div className="go-sidebar-actions">
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable} onClick={() => props.onPrompt(connectPrompt, { autoSubmit: true })}>
            <BbIcon name="Search" className="go-sidebar-action-icon" aria-hidden="true" />
            <div>
              <strong>Подключить / Аудит</strong>
              <span>Проверить проект и паспорт</span>
            </div>
          </button>
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable} onClick={() => props.onPrompt(grillPrompt)}>
            <BbIcon name="Flame" className="go-sidebar-action-icon" aria-hidden="true" />
            <div>
              <strong>Прожарить идею</strong>
              <span>1–2 вопроса до старта</span>
            </div>
          </button>
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable || !connected} onClick={() => props.onPrompt(roadmapPrompt)}>
            <BbIcon name="Map" className="go-sidebar-action-icon" aria-hidden="true" />
            <div>
              <strong>Следующий шаг по плану</strong>
              <span>Маленький безопасный срез</span>
            </div>
          </button>
        </div>
      </section>

      <MorningDigestCard projectId={props.projectId} />
      <GrowthUnblockCard projectId={props.projectId} />
    </div>
  );
}

function GrowthUnblockCard(props: { projectId: string | null }): React.JSX.Element | null {
  const rpc = useRpc<typeof rpcContract>();
  const [overview, setOverview] = useState<M9OverviewOutput | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const mountedRef = useMountedRef();

  const refresh = useCallback(async () => {
    try {
      const loaded = await rpc.call(
        "m9GetOverview",
        props.projectId === null ? {} : { projectId: props.projectId },
      );
      if (mountedRef.current) {
        setOverview(loaded);
        setError("");
      }
    } catch {
      // Ignore transient load errors.
    }
  }, [mountedRef, props.projectId, rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (typeof payload === "object" && payload !== null) {
      const type = (payload as { type?: unknown }).type;
      if (type === "growth.forge.updated" || type === "growth.unblock.updated") {
        void refresh();
      }
    }
  }, [refresh]);
  useRealtime("graph-orchestrator", handleRealtime);

  const resolveCard = useCallback(async (cardId: string, decision: "resolved" | "cancelled") => {
    setBusyId(cardId);
    setError("");
    try {
      await rpc.call("m9ResolveUnblockCard", { cardId, decision });
      await refresh();
    } catch (err) {
      if (mountedRef.current) {
        setError(errorMessage(err, "Не удалось закрыть карточку разблокировки."));
      }
    } finally {
      if (mountedRef.current) {
        setBusyId(null);
      }
    }
  }, [mountedRef, refresh, rpc]);

  const decideForge = useCallback(async (artifactId: string, decision: "activate" | "reject") => {
    setBusyId(artifactId);
    setError("");
    try {
      await rpc.call("m9DecideForgeArtifact", { artifactId, decision });
      await refresh();
    } catch (err) {
      if (mountedRef.current) {
        setError(errorMessage(err, "Не удалось обновить инструмент Forge."));
      }
    } finally {
      if (mountedRef.current) {
        setBusyId(null);
      }
    }
  }, [mountedRef, refresh, rpc]);

  const openCards = overview?.openUnblockCards ?? [];
  const pendingForge = (overview?.forgeArtifacts ?? []).filter((item) => item.status === "sandbox_passed");
  if (openCards.length === 0 && pendingForge.length === 0) {
    return null;
  }

  return (
    <section className="go-sidebar-card" aria-label="Разблокировки и новые инструменты">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Требуется решение</h3>
          <p>Разблокировки входов/лимитов и активация новых инструментов.</p>
        </div>
        <span className="go-sidebar-count">{openCards.length + pendingForge.length}</span>
      </div>
      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
      <div className="go-sidebar-work-list">
        {openCards.map((card) => (
          <article key={card.cardId} className="go-sidebar-work-card">
            <div className="go-sidebar-work-head">
              <div>
                <strong>{card.title}</strong>
                <span>{card.platform} · {card.kind}</span>
              </div>
            </div>
            <p className="go-sidebar-muted">{card.instructions}</p>
            <div className="go-sidebar-work-btns">
              <button
                type="button"
                className="go-sidebar-primary-btn"
                disabled={busyId !== null}
                onClick={() => void resolveCard(card.cardId, "resolved")}
              >
                Разблокировано
              </button>
              <button
                type="button"
                className="go-sidebar-mini-btn"
                disabled={busyId !== null}
                onClick={() => void resolveCard(card.cardId, "cancelled")}
              >
                Отменить
              </button>
            </div>
          </article>
        ))}
        {pendingForge.map((artifact) => (
          <article key={artifact.artifactId} className="go-sidebar-work-card">
            <div className="go-sidebar-work-head">
              <div>
                <strong>{artifact.title}</strong>
                <span>Forge · {artifact.kind} · тесты и проверка секретов пройдены</span>
              </div>
            </div>
            <p className="go-sidebar-muted">{artifact.summary}</p>
            <div className="go-sidebar-work-btns">
              <button
                type="button"
                className="go-sidebar-primary-btn"
                disabled={busyId !== null}
                onClick={() => void decideForge(artifact.artifactId, "activate")}
              >
                Активировать
              </button>
              <button
                type="button"
                className="go-sidebar-mini-btn"
                disabled={busyId !== null}
                onClick={() => void decideForge(artifact.artifactId, "reject")}
              >
                Отклонить
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function isNavigableStageThread(thread: HandoffStageThreadRecord): boolean {
  return (
    thread.role !== "host" &&
    !thread.threadId.startsWith("host-stage0:") &&
    !thread.threadId.startsWith("content-ai-detect:") &&
    !thread.threadId.startsWith("synthetic:")
  );
}

function activeStageThread(stageThreads: readonly HandoffStageThreadRecord[]): HandoffStageThreadRecord | null {
  return (
    stageThreads.find((thread) => thread.status === "running" && isNavigableStageThread(thread)) ??
    [...stageThreads].reverse().find((thread) => isNavigableStageThread(thread)) ??
    stageThreads[stageThreads.length - 1] ??
    null
  );
}

function PipelineCard(props: {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  providers: ReturnType<typeof experimental_useProviders>["providers"];
  busy: boolean;
  onOpenThread?: (threadId: string) => void;
  onPauseOrResume(pipeline: HandoffPipelineRecord): void;
}): React.JSX.Element {
  const pipeline = props.pipeline;
  const stageThread = activeStageThread(props.stageThreads);
  const navigableThreads = props.stageThreads.filter(isNavigableStageThread);
  const modelEntry = stageThread === null ? null : resolveModelDisplay(stageThread, props.providers);
  const canPause = pipeline.status === "running" || pipeline.status === "paused";
  const canAdvance = pipeline.status === "awaiting_human";
  const canRetry = pipeline.status === "failed";
  return (
    <article className="go-sidebar-work-card">
      <div className="go-sidebar-work-head">
        <div>
          <strong>{pipeline.title}</strong>
          <span>{STAGE_LABELS[pipeline.stage]} · {PIPELINE_STATUS_LABELS[pipeline.status]}</span>
        </div>
        <div className="go-sidebar-work-btns">
          {stageThread?.threadId && props.onOpenThread !== undefined ? (
            <button
              type="button"
              className="go-sidebar-small-btn"
              onClick={() => props.onOpenThread?.(stageThread.threadId)}
              title="Открыть текущий чат этапа"
            >
              Чат
            </button>
          ) : null}
          {canAdvance || canRetry || canPause ? (
            <button type="button" className="go-sidebar-small-btn" disabled={props.busy} onClick={() => props.onPauseOrResume(pipeline)}>
              {canAdvance ? "Продолжить" : canRetry ? "Повторить" : pipeline.status === "paused" ? "Продолжить" : "Пауза"}
            </button>
          ) : null}
        </div>
      </div>
      <div className="go-sidebar-model-badges" aria-label="Активная модель">
        <span className="go-sidebar-chip">{ROUTE_LABELS[pipeline.routeKind]}</span>
        <span className="go-sidebar-chip">{stageThread?.role ?? "роль уточняется"}</span>
        <span className="go-sidebar-chip">
          {modelEntry !== null ? <ModelDisplayChip entry={modelEntry} compact showCount={false} /> : "модель уточняется"}
        </span>
      </div>
      {navigableThreads.length > 0 && props.onOpenThread !== undefined ? (
        <div className="go-live-step-threads go-sidebar-stage-links" aria-label="Чаты этапов">
          {navigableThreads.map((item) => {
            const chipState =
              item.status === "running"
                ? "running"
                : item.status === "failed" || item.verdict === "fail" || item.verdict === "blocked"
                  ? "warn"
                  : "done";
            const chipDot = chipState === "running" ? "●" : chipState === "warn" ? "!" : "✓";
            const label = item.nodeId ?? STAGE_LABELS[item.stage] ?? item.stageKey;
            const itemModel = resolveModelDisplay(item, props.providers);
            return (
              <button
                key={item.threadId}
                type="button"
                className={"go-live-thread-chip go-live-thread-chip-" + chipState}
                onClick={() => props.onOpenThread?.(item.threadId)}
                title={"Открыть чат: " + item.stageKey + (itemModel !== null ? " · " + itemModel.modelLabel : "")}
              >
                {itemModel !== null ? (
                  <ModelProviderLogo entry={itemModel} className="go-model-icon" />
                ) : (
                  <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                )}
                <span>{label}</span>
                {chipState !== "running" ? (
                  <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                ) : null}
                <span className="go-live-thread-chip-arrow" aria-hidden="true">↗</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {pipeline.error !== null ? <p className="go-sidebar-error">{pipeline.error}</p> : null}
    </article>
  );
}

function WorkTab(props: {
  projectId: string | null;
  threadId: string | null;
  passport: PmGetProjectPassportOutput | null;
}): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const providersState = useOptionalProviders();
  const work = useActiveWork(props.projectId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const openThread = useCallback((targetThreadId: string) => {
    navigate?.toThread(targetThreadId, { split: true });
  }, [navigate]);

  const pauseOrResume = useCallback(async (pipeline: HandoffPipelineRecord) => {
    const action: HandoffPauseOrResumeCallInput["action"] =
      pipeline.status === "awaiting_human"
        ? pipeline.humanStopReason === "infrastructure_offline" ? "continue" : "advance"
        : pipeline.status === "failed"
          ? "retry"
          : pipeline.status === "paused"
            ? "resume"
            : "pause";
    setBusyKey(pipeline.runId);
    setNotice("");
    work.setError("");
    try {
      const result = await rpc.call("handoffPauseOrResume", { runId: pipeline.runId, action });
      if (!result.ok) {
        work.setError("Не удалось изменить работу: " + (result.message ?? result.reasonCode));
      } else {
        setNotice(
          action === "pause"
            ? "Работа поставлена на паузу."
            : action === "retry"
              ? "Этап перезапущен."
              : "Работа продолжена.",
        );
      }
      await work.refresh();
    } catch (err) {
      const message = errorMessage(err, "Не удалось изменить работу.");
      work.setError(message);
      console.warn("[GraphOrchestratorSidebar.rpc]", { action: "handoffPauseOrResume", message });
    } finally {
      setBusyKey(null);
    }
  }, [rpc, work]);

  const approveAndStart = useCallback(async (brief: DiscoveryBriefRecord) => {
    setBusyKey(brief.briefId);
    setNotice("");
    work.setError("");
    const recommended = brief.options.find((option) => option.recommended) ?? brief.options[0];
    const selectedOptionId = brief.selectedOptionId ?? recommended?.id ?? null;
    const workspaceRoot = brief.workspaceRoot ?? props.passport?.workspaceRoot ?? null;
    const hostId = brief.hostId ?? props.passport?.hostId ?? null;
    try {
      const approval = await rpc.call("pmApproveDiscoveryBrief", {
        briefId: brief.briefId,
        approvedBriefSha: brief.briefSha,
        ...(selectedOptionId === null ? {} : { selectedOptionId }),
        ...(workspaceRoot === null ? {} : { workspaceRoot }),
        ...(hostId === null ? {} : { hostId }),
      });
      if (!approval.ok) {
        const reason = approval.blockingReasons.length > 0 ? approval.blockingReasons.join("; ") : approval.reasonCode ?? "approval blocked";
        work.setError("G1 не одобрен: " + reason);
        return;
      }
      const handoffRunId = approval.handoffRun?.runId ?? approval.brief?.handoffRunId ?? null;
      if (handoffRunId === null) {
        work.setError("G1 одобрен, но оркестратор не вернул запуск работы.");
        return;
      }
      const parentThreadId = brief.threadId ?? props.threadId;
      const start = await rpc.call("handoffStartPipeline", {
        runId: handoffRunId,
        projectId: brief.projectId,
        ...(workspaceRoot === null ? {} : { workspaceRoot }),
        ...(hostId === null ? {} : { hostId }),
        ...(parentThreadId === null ? {} : { parentThreadId }),
        routeKind: brief.routeKind,
        title: brief.title,
        goal: brief.problemStatement === "" ? brief.title : brief.problemStatement,
      });
      if (!start.ok && start.reasonCode !== "pipeline_already_exists") {
        work.setError("G1 одобрен, но работа не запустилась: " + start.reasonCode);
        return;
      }
      setNotice("Хэндофф запущен: " + brief.title);
      await work.refresh();
    } catch (err) {
      const message = errorMessage(err, "Не удалось одобрить brief и запустить хэндофф.");
      work.setError(message);
      console.warn("[GraphOrchestratorSidebar.rpc]", { action: "pmApproveDiscoveryBrief", message });
    } finally {
      setBusyKey(null);
    }
  }, [props.passport, props.threadId, rpc, work]);

  return (
    <div className="go-sidebar-stack">
      {notice !== "" ? <p className="go-sidebar-notice" role="status">{notice}</p> : null}
      {work.error !== "" ? <div className="go-sidebar-error" role="alert">{work.error}</div> : null}
      <section className="go-sidebar-card" aria-label="Активные пайплайны">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Автономные пайплайны</h3>
            <p>Текущая стадия, модель и управление.</p>
          </div>
          <span className="go-sidebar-count">{work.pipelines.length}</span>
        </div>
        {work.loading && work.pipelines.length === 0 ? <p className="go-sidebar-muted">Загружаем работу…</p> : null}
        {!work.loading && work.pipelines.length === 0 ? <p className="go-sidebar-muted">Сейчас нет активной работы.</p> : null}
        {work.pipelines.map((pipeline) => (
          <PipelineCard
            key={pipeline.pipelineId}
            pipeline={pipeline}
            stageThreads={work.stageThreadsByRun[pipeline.runId] ?? []}
            providers={providersState.providers}
            busy={busyKey === pipeline.runId}
            onOpenThread={navigate === null ? undefined : openThread}
            onPauseOrResume={(item) => void pauseOrResume(item)}
          />
        ))}
      </section>

      <section className="go-sidebar-card" aria-label="Briefs на одобрение">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Ждут решения G1</h3>
            <p>Проверьте вариант и запустите работу.</p>
          </div>
          <span className="go-sidebar-count">{work.briefs.length}</span>
        </div>
        {work.briefs.length === 0 ? <p className="go-sidebar-muted">Нет вариантов, которые ждут одобрения.</p> : null}
        {work.briefs.map((brief) => {
          const recommended = brief.options.find((option) => option.recommended) ?? brief.options[0];
          return (
            <article className="go-sidebar-work-card" key={brief.briefId}>
              <div className="go-sidebar-work-head">
                <div>
                  <strong>{brief.title}</strong>
                  <span>{ROUTE_LABELS[brief.routeKind]} · рекомендуется вариант {recommended?.id ?? "A"}</span>
                </div>
              </div>
              {recommended !== undefined ? <p className="go-sidebar-muted">{recommended.summary}</p> : null}
              <button
                type="button"
                className="go-sidebar-primary-btn"
                disabled={busyKey === brief.briefId}
                onClick={() => void approveAndStart(brief)}
              >
                {busyKey === brief.briefId ? "Запускаем…" : "Одобрить и запустить хэндофф"}
              </button>
            </article>
          );
        })}
      </section>
    </div>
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
  providersState: ReturnType<typeof experimental_useProviders>;
  disabled: boolean;
  onChange(next: RoleModelBinding | null): void;
}): React.JSX.Element {
  const [pickingDefault, setPickingDefault] = useState(false);
  const providers = props.providersState.providers;
  const firstProviderId = providers[0]?.id ?? "";
  const providersReady = props.providersState.status === "ready" && providers.length > 0;
  const bindingProviderKnown = props.binding === null || providers.some((provider) => provider.id === props.binding?.providerId);

  const pickerValue: ExperimentalProviderModelPickerValue | null = props.binding !== null
    ? toPickerValue(props.binding)
    : pickingDefault && firstProviderId !== ""
      ? { providerId: firstProviderId, model: "", reasoningLevel: "high" }
      : null;

  const handlePickerChange = useCallback((next: ExperimentalProviderModelPickerValue) => {
    const parsed = fromPickerValue(next);
    if (parsed !== null) {
      setPickingDefault(false);
      props.onChange(parsed);
    }
  }, [props]);

  const handleReset = useCallback(() => {
    setPickingDefault(false);
    props.onChange(null);
  }, [props]);

  return (
    <div className="go-sidebar-model-row">
      <div className="go-sidebar-model-head">
        <div>
          <strong>{props.role.label}</strong>
          <span>{props.role.hint}</span>
        </div>
        {props.binding !== null ? (
          <button
            type="button"
            className="go-sidebar-reset-link"
            disabled={props.disabled}
            onClick={handleReset}
          >
            Сбросить
          </button>
        ) : null}
      </div>

      {providersReady && pickerValue !== null && bindingProviderKnown ? (
        <div className="go-sidebar-picker-wrap">
          <ProviderModelPicker
            value={pickerValue}
            onChange={handlePickerChange}
            align="start"
            disabled={props.disabled}
            className="go-sidebar-model-picker"
          />
        </div>
      ) : props.binding === null ? (
        <button
          type="button"
          className="go-sidebar-pick-btn"
          disabled={props.disabled || !providersReady}
          onClick={() => setPickingDefault(true)}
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
              onClick={() => {
                setPickingDefault(true);
                props.onChange(null);
              }}
            >
              Выбрать из доступных
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ModelsTab(): React.JSX.Element {
  const { settings, loading, saving, error, savedNotice, savePatch } = useSidebarSettings();
  const providersState = useOptionalProviders();
  const navigate = useOptionalNavigate();

  const updateRoleModel = useCallback((roleId: string, binding: RoleModelBinding | null) => {
    if (settings === null) {
      return;
    }
    void savePatch({
      roleModels: {
        ...settings.roleModels,
        [roleId]: binding,
      },
    });
  }, [savePatch, settings]);

  if (loading) {
    return <p className="go-sidebar-muted">Загружаем модели…</p>;
  }
  if (settings === null) {
    return <div className="go-sidebar-error" role="alert">{error === "" ? "Настройки недоступны." : error}</div>;
  }

  const workers = settings.maxParallelWorkers;
  const quality = settings.defaultQualityLoopMode;

  return (
    <div className="go-sidebar-stack">
      <div className="go-sidebar-global-banner" role="note">
        <BbIcon name="Globe" className="go-sidebar-inline-icon" aria-hidden="true" />
        <div>
          <strong>Глобальные модели</strong>
          <span>Выбор действует сквозно для всех проектов и разделов BB.</span>
        </div>
      </div>

      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
      {saving ? <p className="go-sidebar-muted" role="status">Сохраняем для всех проектов…</p> : null}
      {!saving && savedNotice !== "" ? <p className="go-sidebar-notice" role="status">{savedNotice}</p> : null}

      <section className="go-sidebar-card" aria-label="Основные специальности">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Основные роли</h3>
            <p>Нажмите на модель, чтобы поменять провайдера или уровень мышления.</p>
          </div>
        </div>
        <div className="go-sidebar-model-table">
          {PRIMARY_ROLE_DESCRIPTORS.map((role) => (
            <SidebarRolePickerRow
              key={role.roleId}
              role={role}
              binding={settings.roleModels[role.roleId] ?? null}
              providersState={providersState}
              disabled={saving}
              onChange={(next) => updateRoleModel(role.roleId, next)}
            />
          ))}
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
          {QUALITY_ROLE_DESCRIPTORS.map((role) => (
            <SidebarRolePickerRow
              key={role.roleId}
              role={role}
              binding={settings.roleModels[role.roleId] ?? null}
              providersState={providersState}
              disabled={saving}
              onChange={(next) => updateRoleModel(role.roleId, next)}
            />
          ))}
        </div>
      </details>

      <section className="go-sidebar-card" aria-label="Качество и параллельность">
        <h3>Цикл качества</h3>
        <div className="go-sidebar-toggle-row" role="group" aria-label="Режим качества">
          <button
            type="button"
            className={quality === "blockers-only" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
            aria-pressed={quality === "blockers-only"}
            disabled={saving}
            onClick={() => void savePatch({ defaultQualityLoopMode: "blockers-only" })}
          >
            Только блокеры
          </button>
          <button
            type="button"
            className={quality === "zero-bug-hunt" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
            aria-pressed={quality === "zero-bug-hunt"}
            disabled={saving}
            onClick={() => void savePatch({ defaultQualityLoopMode: "zero-bug-hunt" })}
          >
            Без багов
          </button>
        </div>
        <div className="go-sidebar-workers-row">
          <span>Параллельные исполнители</span>
          <div className="go-sidebar-stepper">
            <button type="button" aria-label="Уменьшить число исполнителей" disabled={saving || workers <= 1} onClick={() => void savePatch({ maxParallelWorkers: Math.max(1, workers - 1) })}>−</button>
            <strong>{workers}</strong>
            <button type="button" aria-label="Увеличить число исполнителей" disabled={saving || workers >= 32} onClick={() => void savePatch({ maxParallelWorkers: Math.min(32, workers + 1) })}>+</button>
          </div>
        </div>
        {(() => {
          const gitDelivery: GitDeliverySettings = settings.gitDelivery ?? {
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
          const updateGit = (patch: Partial<GitDeliverySettings>) => {
            void savePatch({ gitDelivery: { ...gitDelivery, ...patch } });
          };
          return (
            <details className="go-sidebar-card go-sidebar-disclosure">
              <summary className="go-sidebar-disclosure-summary">
                <div>
                  <h3>Git, GitHub и Worktree</h3>
                  <span>
                    {gitDelivery.worktreeIsolation === "managed-worktree" ? "Worktree BB" : "Общая папка"}
                    {" · "}
                    {gitDelivery.deliveryTarget === "merge-to-main-and-push"
                      ? `Слияние в ${gitDelivery.baseBranch}`
                      : gitDelivery.deliveryTarget === "open-pr"
                        ? "Pull Request"
                        : gitDelivery.deliveryTarget === "push-branch"
                          ? "Пуш ветки"
                          : "Только коммит"}
                  </span>
                </div>
                <BbIcon name="ChevronDown" className="go-sidebar-chevron" aria-hidden="true" />
              </summary>
              <div className="go-sidebar-model-table go-sidebar-disclosure-body">
                <div className="go-sidebar-toggle-row" role="group" aria-label="Изоляция worktree">
                  <button
                    type="button"
                    className={gitDelivery.worktreeIsolation === "managed-worktree" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                    aria-pressed={gitDelivery.worktreeIsolation === "managed-worktree"}
                    disabled={saving}
                    onClick={() => updateGit({ worktreeIsolation: "managed-worktree" })}
                  >
                    Отдельный Worktree
                  </button>
                  <button
                    type="button"
                    className={gitDelivery.worktreeIsolation === "shared-checkout" ? "go-sidebar-toggle go-sidebar-toggle-on" : "go-sidebar-toggle"}
                    aria-pressed={gitDelivery.worktreeIsolation === "shared-checkout"}
                    disabled={saving}
                    onClick={() => updateGit({ worktreeIsolation: "shared-checkout" })}
                  >
                    Общая папка
                  </button>
                </div>

                <label className="go-sidebar-field">
                  <span>Куда доставлять после проверки</span>
                  <select
                    value={gitDelivery.deliveryTarget}
                    disabled={saving}
                    onChange={(event) => updateGit({ deliveryTarget: event.target.value as GitDeliverySettings["deliveryTarget"] })}
                  >
                    <option value="open-pr">Пуш + Pull Request в GitHub</option>
                    <option value="merge-to-main-and-push">Слить в {gitDelivery.baseBranch} и запушить (авто-прод)</option>
                    <option value="push-branch">Только пуш ветки</option>
                    <option value="commit-only">Только локальный коммит</option>
                  </select>
                </label>

                <label className="go-sidebar-field">
                  <span>Префикс веток и основная ветка</span>
                  <div className="go-sidebar-toggle-row">
                    <input
                      type="text"
                      value={gitDelivery.branchPrefix}
                      disabled={saving}
                      aria-label="Префикс веток"
                      onChange={(event) => updateGit({ branchPrefix: event.target.value || "feat/" })}
                    />
                    <input
                      type="text"
                      value={gitDelivery.baseBranch}
                      disabled={saving}
                      aria-label="Основная ветка"
                      onChange={(event) => updateGit({ baseBranch: event.target.value || "main" })}
                    />
                  </div>
                </label>

                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.autoCleanupWorktree}
                    disabled={saving}
                    onChange={(event) => updateGit({ autoCleanupWorktree: event.target.checked })}
                  />
                  <span>Удалять Worktree после пуша или слияния</span>
                </label>
                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.prAutoComment}
                    disabled={saving}
                    onChange={(event) => updateGit({ prAutoComment: event.target.checked })}
                  />
                  <span>Оставлять комментарий с отчётом в PR</span>
                </label>
                <label className="go-sidebar-check">
                  <input
                    type="checkbox"
                    checked={gitDelivery.deleteBranchAfterMerge}
                    disabled={saving}
                    onChange={(event) => updateGit({ deleteBranchAfterMerge: event.target.checked })}
                  />
                  <span>Удалять ветку после слияния в {gitDelivery.baseBranch}</span>
                </label>
              </div>
            </details>
          );
        })()}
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

function PlanTab(props: {
  projectId: string | null;
  threadId: string | null;
  passport: PmGetProjectPassportOutput | null;
  refreshPassport(): Promise<void>;
}): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const idBase = useId();
  const [kind, setKind] = useState<"idea" | "milestone">("idea");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const milestones = props.passport?.roadmapMilestones ?? [];

  const saveItem = useCallback(async () => {
    const cleanProjectId = trimToNull(props.projectId);
    const cleanTitle = title.trim();
    if (cleanProjectId === null) {
      setError("Сначала выберите проект.");
      return;
    }
    if (cleanTitle === "") {
      setError("Напишите короткое название.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await rpc.call("pmSaveIdeaOrMilestone", {
        projectId: cleanProjectId,
        ...(props.threadId === null ? {} : { threadId: props.threadId }),
        ...(props.passport?.workspaceRoot === null || props.passport?.workspaceRoot === undefined ? {} : { workspaceRoot: props.passport.workspaceRoot }),
        ...(props.passport?.hostId === null || props.passport?.hostId === undefined ? {} : { hostId: props.passport.hostId }),
        kind,
        title: cleanTitle,
        ...(summary.trim() === "" ? {} : { summary: summary.trim() }),
      });
      setTitle("");
      setSummary("");
      setNotice((result.kind === "idea" ? "Идея сохранена в " : "Этап сохранён в ") + result.relPath + ".");
      await props.refreshPassport();
    } catch (err) {
      const message = errorMessage(err, "Не удалось сохранить пункт плана.");
      setError(message);
      console.warn("[GraphOrchestratorSidebar.rpc]", { action: "pmSaveIdeaOrMilestone", message });
    } finally {
      setSaving(false);
    }
  }, [kind, props, rpc, summary, title]);

  return (
    <div className="go-sidebar-stack">
      <section className="go-sidebar-card" aria-label="Этапы ROADMAP.md">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Этапы ROADMAP.md</h3>
            <p>Что уже запланировано по проекту.</p>
          </div>
          <span className="go-sidebar-count">{milestones.length}</span>
        </div>
        <WikiFileChips
          passport={props.passport}
          files={[
            { label: "ROADMAP.md", relPath: ".orchestrator/wiki/ROADMAP.md" },
            { label: "IDEAS.md", relPath: ".orchestrator/wiki/IDEAS.md" },
          ]}
        />
        {milestones.length === 0 ? <p className="go-sidebar-muted">План пока пуст. Подключите проект или добавьте первый этап ниже.</p> : null}
        {milestones.length > 0 ? (
          <ol className="go-sidebar-milestones">
            {milestones.map((milestone) => (
              <li key={milestone.id}>
                <span className={"go-sidebar-milestone-status go-sidebar-milestone-" + milestone.status}>
                  {MILESTONE_STATUS_LABELS[milestone.status]}
                </span>
                <div>
                  <strong>{milestone.title}</strong>
                  <small>{milestone.id}</small>
                </div>
              </li>
            ))}
          </ol>
        ) : null}
      </section>

      <section className="go-sidebar-card" aria-label="Сохранить идею или этап">
        <h3>Добавить в план</h3>
        {notice !== "" ? <p className="go-sidebar-notice" role="status">{notice}</p> : null}
        {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
        <div className="go-sidebar-form">
          <label htmlFor={idBase + "-kind"}>Тип</label>
          <select id={idBase + "-kind"} value={kind} onChange={(event) => setKind(event.target.value as "idea" | "milestone")}>
            <option value="idea">Идея</option>
            <option value="milestone">Этап плана</option>
          </select>
          <label htmlFor={idBase + "-title"}>Название</label>
          <input
            id={idBase + "-title"}
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Коротко и по делу"
            autoComplete="off"
          />
          <label htmlFor={idBase + "-summary"}>Суть</label>
          <textarea
            id={idBase + "-summary"}
            rows={3}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            placeholder="Зачем это нужно и что должно получиться"
          />
          <button type="button" className="go-sidebar-primary-btn" disabled={saving || props.projectId === null} onClick={() => void saveItem()}>
            {saving ? "Сохраняем…" : kind === "idea" ? "Сохранить идею" : "Сохранить этап"}
          </button>
        </div>
      </section>

      <PlaybooksCard />
    </div>
  );
}

function GraphOrchestratorSidebarView(props: { projectId: string | null; threadId: string | null }): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<SidebarTabId>("project");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const idBase = useId();
  const activeComposer = experimental_useActiveComposer();
  const workspaceTarget = extractComposerWorkspaceTarget({
    composer: activeComposer,
    projectId: props.projectId,
    threadId: props.threadId,
  });
  const effectiveProjectId = props.projectId ?? workspaceTarget.projectId;
  const passportState = useSidebarPassport({
    ...workspaceTarget,
    projectId: effectiveProjectId,
    threadId: props.threadId,
  });
  const navigate = useOptionalNavigate();
  const panel = useOptionalAppPanel();
  const [promptError, setPromptError] = useState("");
  const [promptNotice, setPromptNotice] = useState("");

  const selectTab = useCallback((tabId: SidebarTabId, focus: boolean) => {
    setActiveTab(tabId);
    if (focus) {
      const index = SIDEBAR_TABS.findIndex((tab) => tab.id === tabId);
      tabRefs.current[index]?.focus();
    }
  }, []);

  const handleTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % SIDEBAR_TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + SIDEBAR_TABS.length) % SIDEBAR_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = SIDEBAR_TABS.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      selectTab(SIDEBAR_TABS[nextIndex].id, true);
    }
  }, [selectTab]);

  const writePrompt = useCallback((text: string, options?: { autoSubmit?: boolean }) => {
    const closeMobilePanel = (): void => {
      if (panel !== null && typeof window !== "undefined" && window.innerWidth < 900) {
        try {
          panel.close();
        } catch {
          // Best-effort close on narrow viewports.
        }
      }
    };
    const result = insertComposerPrompt(activeComposer, text, {
      autoSubmit: options?.autoSubmit,
      closeMobilePanel,
    });
    if (!result.ok) {
      setPromptNotice("");
      setPromptError("Поле ввода недоступно на этом экране.");
      return;
    }
    setPromptError("");
    setPromptNotice(result.submitted ? "Запрос аудита отправлен в чат." : "Текст вставлен в поле ввода.");
  }, [activeComposer, panel]);

  const connected = props.projectId === null
    ? null
    : passportState.passport?.connected === true && passportState.passport.onboarded !== false;
  const activeTabMeta = SIDEBAR_TABS.find((tab) => tab.id === activeTab) ?? SIDEBAR_TABS[0];

  return (
    <div className="go-sidebar-panel" role="region" aria-label="Граф-оркестратор">
      <div className="go-sidebar-header">
        <div className="go-sidebar-brand">
          <span className="go-sidebar-brand-mark" aria-hidden="true">
            <BbIcon name="Layers" className="go-sidebar-brand-icon" />
          </span>
          <div className="go-sidebar-brand-copy">
            <strong>Граф</strong>
            <span>Управление проектом</span>
          </div>
        </div>
        <div className="go-sidebar-header-tools">
          <StatusPill connected={connected} />
          {navigate !== null ? (
            <button
              type="button"
              className="go-sidebar-icon-btn"
              aria-label="Открыть полную панель Graph Orchestrator"
              title="Открыть полную панель"
              onClick={() => navigate.toPluginPanel("graph-orchestrator")}
            >
              <BbIcon name="ExternalLink" className="go-sidebar-inline-icon" aria-hidden="true" />
            </button>
          ) : null}
          {navigate !== null ? (
            <button
              type="button"
              className="go-sidebar-icon-btn"
              aria-label="Настройки Graph Orchestrator"
              title="Настройки плагина"
              onClick={() => navigate.experimental_toSettings()}
            >
              <BbIcon name="Settings" className="go-sidebar-inline-icon" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="go-sidebar-tabs" role="tablist" aria-label="Разделы граф-оркестратора">
        {SIDEBAR_TABS.map((tab, index) => {
          const selected = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={idBase + "-tab-" + tab.id}
              aria-selected={selected}
              aria-controls={idBase + "-panel"}
              tabIndex={selected ? 0 : -1}
              className={selected ? "go-sidebar-tab go-sidebar-tab-on" : "go-sidebar-tab"}
              onClick={() => selectTab(tab.id, false)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {promptError !== "" ? <div className="go-sidebar-error" role="alert">{promptError}</div> : null}
      {promptNotice !== "" ? <p className="go-sidebar-notice" role="status">{promptNotice}</p> : null}

      <div
        className="go-sidebar-body"
        role="tabpanel"
        id={idBase + "-panel"}
        aria-labelledby={idBase + "-tab-" + activeTabMeta.id}
      >
        {activeTab === "project" ? (
          <ProjectTab
            projectId={props.projectId}
            passport={passportState.passport}
            loading={passportState.loading}
            error={passportState.error}
            promptAvailable={activeComposer !== null}
            onPrompt={writePrompt}
          />
        ) : null}
        {activeTab === "work" ? (
          <WorkTab projectId={props.projectId} threadId={props.threadId} passport={passportState.passport} />
        ) : null}
        {activeTab === "models" ? <ModelsTab /> : null}
        {activeTab === "plan" ? (
          <PlanTab
            projectId={props.projectId}
            threadId={props.threadId}
            passport={passportState.passport}
            refreshPassport={passportState.refresh}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ThreadRightSidebarPanel(props: ExperimentalThreadTabProps): React.JSX.Element {
  const context = useBbContext();
  const threadState = useOptionalThreadState(props.threadId);
  const projectId = threadState?.status === "ready" ? threadState.thread.projectId : context.projectId;
  return <GraphOrchestratorSidebarView projectId={projectId} threadId={props.threadId} />;
}

export function NewThreadRightSidebarPanel(props: PluginNewThreadPanelProps): React.JSX.Element {
  const context = useBbContext();
  const activeComposer = experimental_useActiveComposer();
  const effectiveProjectId =
    activeComposer?.selection?.projectId ??
    props.projectId ??
    activeComposer?.scope.projectId ??
    context.projectId;
  return <GraphOrchestratorSidebarView projectId={effectiveProjectId} threadId={null} />;
}
