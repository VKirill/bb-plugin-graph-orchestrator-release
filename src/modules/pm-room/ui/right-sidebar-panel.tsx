import { useEffect, useId, useRef, useState } from "react";
import {
  experimental_useActiveComposer,
  experimental_useThread,
  useBbContext,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalThreadState,
  ExperimentalThreadTabProps,
  PluginComposerApi,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { composerBelongsTo, keyOfTarget, targetOfScreen } from "./composer-target";
import { V2RunCardView } from "./graph-orch-directive-card";
import { useV2Lessons, useV2Runs } from "./runs";
import { readSettingsAhead } from "./settings-store";
import { SettingsTab } from "./settings-tab";
import { TabBar } from "./tab-bar";

export const GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID = "graph-orchestrator-panel";
export const GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID = "graph-orchestrator-new-thread";

type SidebarTabId = "runs" | "lessons" | "settings";

const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "runs", label: "Работы" },
  { id: "lessons", label: "Уроки" },
  { id: "settings", label: "Настройки" },
];

function useOptionalThreadState(threadId: string): ExperimentalThreadState | null {
  try {
    return experimental_useThread(threadId);
  } catch {
    return null;
  }
}

function useComposerOfScreen(screen: { projectId: string | null; threadId: string | null }): PluginComposerApi | null {
  const active = experimental_useActiveComposer();
  let own: PluginComposerApi | null = null;
  try {
    own = useComposer();
  } catch {
    // Some surfaces have none.
  }
  return [own, active].find((composer) => composerBelongsTo(screen, composer)) ?? null;
}

function RunsListTab({ projectId }: { projectId: string }): React.JSX.Element {
  const { data, error, loading, refresh } = useV2Runs(projectId);
  const runs = data ?? [];
  if (loading && data === null) return <p className="go-sidebar-muted">Загружаем работы…</p>;
  if (error !== "") {
    return (
      <div className="go-sidebar-error" role="alert">
        {error} <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Обновить</button>
      </div>
    );
  }
  if (runs.length === 0) {
    return (
      <div className="go-sidebar-empty">
        <strong>Работ пока нет</strong>
        <p>Опишите задачу в чате, и здесь появятся запуски этого проекта.</p>
      </div>
    );
  }
  return (
    <div className="go-panel-tab">
      {runs.slice(0, 10).map((run) => (
        <V2RunCardView key={run.runId} runId={run.runId} />
      ))}
    </div>
  );
}

function LessonsTab({ projectId }: { projectId: string }): React.JSX.Element {
  const { data, error, loading, refresh } = useV2Lessons(projectId);
  const lessons = data ?? [];
  if (loading && data === null) return <p className="go-sidebar-muted">Загружаем уроки…</p>;
  if (error !== "") {
    return (
      <div className="go-sidebar-error" role="alert">
        {error} <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Обновить</button>
      </div>
    );
  }
  if (lessons.length === 0) {
    return (
      <div className="go-sidebar-empty">
        <strong>Уроков пока нет</strong>
        <p>После сдачи работы с исправленными багами здесь появится короткий урок для будущих кодеров.</p>
      </div>
    );
  }
  return (
    <div className="go-panel-tab">
      <ul className="go-lessons-list">
        {lessons.map((item) => (
          <li key={item.runId} className="go-panel-card">
            <p>{item.lesson}</p>
            <small className="go-sidebar-muted">{item.runId}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

const AFTER_THE_FIRST_TAB_MS = 300;

function GraphOrchestratorSidebarView(props: {
  projectId: string | null;
  threadId: string | null;
  isLoading?: boolean;
}): React.JSX.Element {
  const isProjectUnknown = props.threadId !== null && props.projectId === null;
  const [activeTab, setActiveTab] = useState<SidebarTabId>("runs");
  const idBase = useId();
  const composer = useComposerOfScreen(props);
  const target = targetOfScreen(props, composer);
  const rpc = useRpc<typeof rpcContract>();
  const settingsKey = keyOfTarget(target);
  const latest = useRef(target);
  latest.current = target;

  useEffect(() => {
    const timer = setTimeout(() => readSettingsAhead(rpc, latest.current), AFTER_THE_FIRST_TAB_MS);
    return () => clearTimeout(timer);
  }, [rpc, settingsKey]);

  return (
    <div className="go-sidebar-panel" role="region" aria-label="Граф-оркестратор">
      <TabBar<SidebarTabId>
        label="Разделы граф-оркестратора"
        tabs={SIDEBAR_TABS}
        active={activeTab}
        idBase={idBase}
        panelId={idBase + "-panel"}
        onSelect={setActiveTab}
        className="go-sidebar-tabs"
        tabClass="go-sidebar-tab"
        activeTabClass="go-sidebar-tab-on"
      />

      <div className="go-sidebar-body" role="tabpanel" id={idBase + "-panel"} aria-labelledby={idBase + "-tab-" + activeTab}>
        {isProjectUnknown ? (
          <p className="go-sidebar-muted" role="status">
            {props.isLoading === true
              ? "Узнаём, к какому проекту относится этот чат…"
              : "Не удалось узнать, к какому проекту относится этот чат."}
          </p>
        ) : null}
        {!isProjectUnknown && target === null && activeTab !== "settings" ? (
          <div className="go-sidebar-empty">
            <strong>Проект не выбран</strong>
            <p>Выберите проект в BB, и панель покажет его работы и уроки.</p>
          </div>
        ) : null}
        {target !== null && activeTab === "runs" ? <RunsListTab projectId={target.projectId} /> : null}
        {target !== null && activeTab === "lessons" ? <LessonsTab projectId={target.projectId} /> : null}
        {!isProjectUnknown && activeTab === "settings" ? <SettingsTab key={keyOfTarget(target)} target={target} /> : null}
      </div>
    </div>
  );
}

export function ThreadRightSidebarPanel(props: ExperimentalThreadTabProps): React.JSX.Element {
  const page = useBbContext();
  const threadState = useOptionalThreadState(props.threadId);
  const composer = useComposerOfScreen({ projectId: null, threadId: props.threadId });
  const projectId = threadState?.status === "ready"
    ? threadState.thread.projectId
    : composer?.scope.projectId ?? (page.threadId === props.threadId ? page.projectId : null);
  return <GraphOrchestratorSidebarView projectId={projectId} threadId={props.threadId} isLoading={threadState?.status === "loading"} />;
}

export function NewThreadRightSidebarPanel(props: PluginNewThreadPanelProps): React.JSX.Element {
  const page = useBbContext();
  const composer = useComposerOfScreen({ projectId: null, threadId: null });
  const projectId = composer?.selection?.projectId ?? props.projectId ?? composer?.scope.projectId ?? page.projectId;
  return <GraphOrchestratorSidebarView projectId={projectId ?? null} threadId={null} />;
}
