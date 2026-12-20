import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_useActiveComposer,
  experimental_useThread,
  useBbContext,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalThreadState,
  ExperimentalThreadTabProps,
  PluginComposerApi,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type {
  HandoffPipelineRecord,
  HandoffPipelineStatus,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type {
  DiscoveryBriefRecord,
  OrchestratorSettings,
  PmGetProjectPassportOutput,
  SettingsGetOutput,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

export const GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID = "graph-orchestrator-panel";
export const GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID = "graph-orchestrator-new-thread";

type SidebarTabId = "project" | "work" | "models" | "plan";

const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "project", label: "Проект" },
  { id: "work", label: "В работе" },
  { id: "models", label: "Модели" },
  { id: "plan", label: "План и идеи" },
];

const STAGE_LABELS: Record<HandoffStage, string> = {
  spec_architect: "Архитектура",
  plan_critic: "Проверка плана",
  tdd_lock: "TDD-замок",
  wave_exec: "Исполнение",
  stage0_verify: "Проверка сборки",
  review_fanout: "Ревью",
  fixer: "Исправления",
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

const SPECIALTY_ROWS: readonly { workType: string; roles: readonly string[]; note: string }[] = [
  { workType: "Backend", roles: ["code-worker"], note: "сервер, API, логика" },
  { workType: "Frontend / Design / 3D", roles: ["frontend-worker"], note: "экраны, сайты, визуал" },
  { workType: "Посты / Контент", roles: ["content-writer", "content-editor"], note: "текст + редакторская проверка" },
  { workType: "Маркетинг", roles: ["marketing-strategist"], note: "позиционирование и реклама" },
  { workType: "Архитектор / Верификация", roles: ["spec-architect", "spec-critic"], note: "архитектура и проверка плана" },
  { workType: "Ревью кода", roles: ["code-critic"], note: "холодное ревью" },
  { workType: "Фиксеры", roles: ["fixer", "fixer-strong"], note: "быстрые и усиленные исправления" },
];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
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

function useSidebarPassport(projectId: string | null, threadId: string | null): {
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
  }, [mountedRef, projectId, rpc, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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
  savePatch(patch: Partial<OrchestratorSettings>): Promise<void>;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [settings, setSettings] = useState<SettingsGetOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useMountedRef();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    rpc
      .call("settingsGet", null)
      .then((loaded) => {
        if (!cancelled) {
          setSettings(loaded);
          setError("");
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message = errorMessage(err, "Не удалось загрузить настройки моделей.");
          setError(message);
          console.warn("[GraphOrchestratorSidebar.rpc]", { action: "settingsGet", message });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  const savePatch = useCallback(async (patch: Partial<OrchestratorSettings>) => {
    if (settings === null || saving) {
      return;
    }
    const optimistic = { ...settings, ...patch };
    const { envCatalogStatus, ...payload } = optimistic;
    setSettings(optimistic);
    setSaving(true);
    setError("");
    try {
      const saved = await rpc.call("settingsUpdate", payload);
      if (mountedRef.current) {
        setSettings({ ...saved, envCatalogStatus });
      }
    } catch (err) {
      if (mountedRef.current) {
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

  return { settings, loading, saving, error, savePatch };
}

function useOptionalThreadState(threadId: string): ExperimentalThreadState | null {
  try {
    return experimental_useThread(threadId);
  } catch {
    return null;
  }
}

function insertComposerPrompt(composer: PluginComposerApi | null, text: string): boolean {
  if (composer === null) {
    return false;
  }
  try {
    composer.insert(text, { at: "end", block: true });
    composer.focus();
    return true;
  } catch (err) {
    const message = errorMessage(err, "Failed to write the prompt to the active composer.");
    console.warn("[GraphOrchestratorSidebar.composer]", { action: "replace", message });
    return false;
  }
}

function bindingSummaries(settings: SettingsGetOutput, roleIds: readonly string[]): string[] {
  return roleIds.map((roleId) => {
    const binding = settings.roleModels[roleId];
    if (binding === null || binding === undefined) {
      return roleId + ": по умолчанию";
    }
    return roleId + ": " + binding.providerId + " · " + binding.model;
  });
}

function StatusPill(props: { connected: boolean | null }): React.JSX.Element {
  const label = props.connected === null ? "Нет проекта" : props.connected ? "Подключён" : "Не подключён";
  return (
    <span className={props.connected === true ? "go-sidebar-status go-sidebar-status-on" : "go-sidebar-status"}>
      {label}
    </span>
  );
}

function ProjectTab(props: {
  projectId: string | null;
  passport: PmGetProjectPassportOutput | null;
  loading: boolean;
  error: string;
  promptAvailable: boolean;
  onPrompt(text: string): void;
}): React.JSX.Element {
  const passport = props.passport;
  const connected = passport?.connected === true;
  const connectPrompt = connected
    ? "Проведи аудит этого проекта через Graph Orchestrator: обнови паспорт, проверь архитектуру и риски, затем предложи самый безопасный следующий шаг."
    : "Подключи этот проект к Graph Orchestrator. Проведи аудит репозитория, импортируй контекст .ai-factory/, если он есть, уточни у меня главную цель, если она неочевидна, и запиши паспорт проекта в .orchestrator/wiki/.";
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
          <StatusPill connected={connected} />
        </div>
        {props.loading && passport === null ? <p className="go-sidebar-muted">Загружаем паспорт…</p> : null}
        {props.error !== "" ? <div className="go-sidebar-error" role="alert">{props.error}</div> : null}
        {passport !== null ? (
          <div className="go-sidebar-facts">
            <div>
              <span>Стек</span>
              <strong>{passport.detectedStacks.length === 0 ? "не определён" : passport.detectedStacks.slice(0, 4).join(", ")}</strong>
            </div>
            <div>
              <span>Архитектура</span>
              <strong>{passport.architectureSummary === "" ? "пока без описания" : passport.architectureSummary}</strong>
            </div>
            <div>
              <span>No-Gos</span>
              <strong>{passport.noGos.length === 0 ? "не заданы" : passport.noGos.join(", ")}</strong>
            </div>
          </div>
        ) : null}
        <button
          type="button"
          className="go-btn go-btn-primary go-sidebar-wide-btn"
          disabled={!props.promptAvailable}
          onClick={() => props.onPrompt(connectPrompt)}
        >
          {connected ? "Обновить аудит" : "Подключить проект"}
        </button>
        {!props.promptAvailable ? <p className="go-sidebar-muted">Откройте поле ввода, чтобы вставить действие в чат.</p> : null}
      </section>

      <section className="go-sidebar-card" aria-label="Быстрые действия">
        <h3>Быстрые действия</h3>
        <div className="go-sidebar-actions">
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable} onClick={() => props.onPrompt(connectPrompt)}>
            <strong>Подключить / Аудит</strong>
            <span>Проверить проект и паспорт</span>
          </button>
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable} onClick={() => props.onPrompt(grillPrompt)}>
            <strong>Прожарить идею</strong>
            <span>1–2 вопроса до старта</span>
          </button>
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable || !connected} onClick={() => props.onPrompt(roadmapPrompt)}>
            <strong>Следующий шаг по плану</strong>
            <span>Маленький безопасный срез</span>
          </button>
        </div>
      </section>
    </div>
  );
}

function activeStageThread(stageThreads: readonly HandoffStageThreadRecord[]): HandoffStageThreadRecord | null {
  return stageThreads.find((thread) => thread.status === "running") ?? stageThreads[0] ?? null;
}

function stageModelBadge(stageThread: HandoffStageThreadRecord | null): string {
  if (stageThread === null) {
    return "модель уточняется";
  }
  const parts = [stageThread.providerId, stageThread.model].filter((part): part is string => part !== null && part !== "");
  return parts.length === 0 ? "модель уточняется" : parts.join(" · ");
}

function PipelineCard(props: {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  busy: boolean;
  onPauseOrResume(pipeline: HandoffPipelineRecord): void;
}): React.JSX.Element {
  const pipeline = props.pipeline;
  const stageThread = activeStageThread(props.stageThreads);
  const canPause = pipeline.status === "running" || pipeline.status === "awaiting_human" || pipeline.status === "paused";
  return (
    <article className="go-sidebar-work-card">
      <div className="go-sidebar-work-head">
        <div>
          <strong>{pipeline.title}</strong>
          <span>{STAGE_LABELS[pipeline.stage]} · {PIPELINE_STATUS_LABELS[pipeline.status]}</span>
        </div>
        {canPause ? (
          <button type="button" className="go-sidebar-small-btn" disabled={props.busy} onClick={() => props.onPauseOrResume(pipeline)}>
            {pipeline.status === "paused" ? "Продолжить" : "Пауза"}
          </button>
        ) : null}
      </div>
      <div className="go-sidebar-model-badges" aria-label="Активная модель">
        <span className="go-badge">{ROUTE_LABELS[pipeline.routeKind]}</span>
        <span className="go-badge">{stageThread?.role ?? "роль уточняется"}</span>
        <span className="go-badge">{stageModelBadge(stageThread)}</span>
      </div>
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
  const work = useActiveWork(props.projectId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const pauseOrResume = useCallback(async (pipeline: HandoffPipelineRecord) => {
    const action = pipeline.status === "paused" ? "resume" : "pause";
    setBusyKey(pipeline.runId);
    setNotice("");
    work.setError("");
    try {
      const result = await rpc.call("handoffPauseOrResume", { runId: pipeline.runId, action });
      if (!result.ok) {
        work.setError("Не удалось изменить работу: " + result.reasonCode);
      } else {
        setNotice(action === "pause" ? "Работа поставлена на паузу." : "Работа продолжена.");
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
          <span className="go-badge">{work.pipelines.length}</span>
        </div>
        {work.loading && work.pipelines.length === 0 ? <p className="go-sidebar-muted">Загружаем работу…</p> : null}
        {!work.loading && work.pipelines.length === 0 ? <p className="go-sidebar-muted">Сейчас нет активной работы.</p> : null}
        {work.pipelines.map((pipeline) => (
          <PipelineCard
            key={pipeline.pipelineId}
            pipeline={pipeline}
            stageThreads={work.stageThreadsByRun[pipeline.runId] ?? []}
            busy={busyKey === pipeline.runId}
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
          <span className="go-badge">{work.briefs.length}</span>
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
                className="go-btn go-btn-primary go-sidebar-wide-btn"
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

function ModelsTab(): React.JSX.Element {
  const { settings, loading, saving, error, savePatch } = useSidebarSettings();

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
      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
      {saving ? <p className="go-sidebar-muted">Сохраняем настройки…</p> : null}
      <section className="go-sidebar-card" aria-label="Специальности и модели">
        <h3>Специальности</h3>
        <div className="go-sidebar-model-table">
          {SPECIALTY_ROWS.map((row) => (
            <div className="go-sidebar-model-row" key={row.workType}>
              <div>
                <strong>{row.workType}</strong>
                <span>{row.note}</span>
              </div>
              <div className="go-sidebar-model-names">
                {bindingSummaries(settings, row.roles).map((summary) => (
                  <code key={summary}>{summary}</code>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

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
            <button type="button" disabled={saving || workers <= 1} onClick={() => void savePatch({ maxParallelWorkers: Math.max(1, workers - 1) })}>−</button>
            <strong>{workers}</strong>
            <button type="button" disabled={saving || workers >= 32} onClick={() => void savePatch({ maxParallelWorkers: Math.min(32, workers + 1) })}>+</button>
          </div>
        </div>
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
          <span className="go-badge">{milestones.length}</span>
        </div>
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
          <button type="button" className="go-btn go-btn-primary go-sidebar-wide-btn" disabled={saving || props.projectId === null} onClick={() => void saveItem()}>
            {saving ? "Сохраняем…" : kind === "idea" ? "Сохранить идею" : "Сохранить этап"}
          </button>
        </div>
      </section>
    </div>
  );
}

function GraphOrchestratorSidebarView(props: { projectId: string | null; threadId: string | null }): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<SidebarTabId>("project");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const idBase = useId();
  const passportState = useSidebarPassport(props.projectId, props.threadId);
  const activeComposer = experimental_useActiveComposer();
  const [promptError, setPromptError] = useState("");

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

  const writePrompt = useCallback((text: string) => {
    const inserted = insertComposerPrompt(activeComposer, text);
    setPromptError(inserted ? "" : "Поле ввода недоступно на этом экране.");
  }, [activeComposer]);

  const connected = props.projectId === null ? null : passportState.passport?.connected === true;
  const activeTabMeta = SIDEBAR_TABS.find((tab) => tab.id === activeTab) ?? SIDEBAR_TABS[0];

  return (
    <aside className="go-sidebar-panel" aria-label="Граф-оркестратор">
      <header className="go-sidebar-header">
        <div>
          <strong>Граф</strong>
          <span>управление проектом</span>
        </div>
        <StatusPill connected={connected} />
      </header>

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
    </aside>
  );
}

export function ThreadRightSidebarPanel(props: ExperimentalThreadTabProps): React.JSX.Element {
  const context = useBbContext();
  const threadState = useOptionalThreadState(props.threadId);
  const projectId = threadState?.status === "ready" ? threadState.thread.projectId : context.projectId;
  return <GraphOrchestratorSidebarView projectId={projectId} threadId={props.threadId} />;
}

export function NewThreadRightSidebarPanel(props: PluginNewThreadPanelProps): React.JSX.Element {
  return <GraphOrchestratorSidebarView projectId={props.projectId} threadId={null} />;
}
