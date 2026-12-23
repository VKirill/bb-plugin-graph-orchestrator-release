import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_useActiveComposer,
  experimental_useAppPanel,
  experimental_useThread,
  useBbContext,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalPanelController,
  ExperimentalThreadState,
  ExperimentalThreadTabProps,
  PluginComposerApi,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { composerBelongsTo, keyOfTarget, targetOfScreen } from "./composer-target";
import { MorningDigest, Playbooks } from "./panel-extras";
import { NowTab } from "./panel-now";
import { Fold } from "./panel-parts";
import { ProjectTab } from "./panel-project";
import { newOnCard } from "./project-card-words";
import { useProjectPassport } from "./project-passport";
import { readSettingsAhead } from "./settings-store";
import { SettingsTab } from "./settings-tab";
import { TabBar } from "./tab-bar";
import { useAction } from "./target-data";
import { writeToChat } from "./write-to-chat";

export const GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID = "graph-orchestrator-panel";
export const GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID = "graph-orchestrator-new-thread";

type SidebarTabId = "now" | "project" | "settings";

/** The first one opens: whoever looks here in the middle of a talk wants to know what is going on. */
const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "now", label: "Сейчас" },
  { id: "project", label: "Проект" },
  { id: "settings", label: "Настройки" },
];

function useOptionalAppPanel(): ExperimentalPanelController | null {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

function useOptionalThreadState(threadId: string): ExperimentalThreadState | null {
  try {
    return experimental_useThread(threadId);
  } catch {
    return null;
  }
}

/** The message field of this screen. In the panel of a chat BB gives its own field, even while another one has the caret. */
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

const AFTER_THE_FIRST_TAB_MS = 300;

function GraphOrchestratorSidebarView(props: {
  projectId: string | null;
  threadId: string | null;
  isLoading?: boolean;
}): React.JSX.Element {
  // A chat always has a project. Without this every tab would speak of all projects and change what holds in all of them.
  const isProjectUnknown = props.threadId !== null && props.projectId === null;
  const [activeTab, setActiveTab] = useState<SidebarTabId>("now");
  const idBase = useId();
  const composer = useComposerOfScreen(props);
  const target = targetOfScreen(props, composer);
  const passport = useProjectPassport(target);
  const rpc = useRpc<typeof rpcContract>();
  const settingsKey = keyOfTarget(target);
  const latest = useRef(target);
  latest.current = target;
  useEffect(() => {
    const timer = setTimeout(() => readSettingsAhead(rpc, latest.current), AFTER_THE_FIRST_TAB_MS);
    return () => clearTimeout(timer);
  }, [rpc, settingsKey]);
  const panel = useOptionalAppPanel();
  const prompt = useAction(keyOfTarget(target), "Не удалось написать в чат");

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
    void prompt.run("prompt", async () => composer === null
      ? { ok: false, error: "На этом экране нет поля ввода этого чата." }
      : writeToChat(composer, text, { send: options?.autoSubmit === true, onWritten: closeMobilePanel }));
  }, [composer, panel, prompt]);
  const news = newOnCard(passport.data?.card ?? null);
  const tabs = SIDEBAR_TABS.map((tab) => (tab.id === "project" && news > 0 ? { ...tab, count: { value: news, says: tab.label + ", новых записей: " + String(news) } } : tab));
  const writes = { promptAvailable: composer !== null, onPrompt: writePrompt };

  return (
    <div className="go-sidebar-panel" role="region" aria-label="Граф-оркестратор">
      <TabBar<SidebarTabId>
        label="Разделы граф-оркестратора" tabs={tabs} active={activeTab} idBase={idBase} panelId={idBase + "-panel"}
        onSelect={setActiveTab} className="go-sidebar-tabs" tabClass="go-sidebar-tab" activeTabClass="go-sidebar-tab-on"
      />

      {prompt.error !== "" ? <div className="go-sidebar-error" role="alert">{prompt.error}</div> : null}
      {prompt.notice !== "" ? <p className="go-sidebar-notice" role="status">{prompt.notice}</p> : null}

      <div
        className="go-sidebar-body"
        role="tabpanel"
        id={idBase + "-panel"}
        aria-labelledby={idBase + "-tab-" + activeTab}
      >
        {isProjectUnknown ? <p className="go-sidebar-muted" role="status">{props.isLoading === true
          ? "Узнаём, к какому проекту относится этот чат…"
          : "Не удалось узнать, к какому проекту относится этот чат. Закройте панель и откройте её снова."}</p> : null}
        {!isProjectUnknown && target === null && activeTab !== "settings" ? (
          <div className="go-sidebar-empty">
            <strong>Проект не выбран</strong>
            <p>Выберите проект в BB, и панель покажет, что в нём делается и что дальше.</p>
          </div>
        ) : null}
        {target !== null && activeTab === "now" ? <NowTab projectId={target.projectId} threadId={props.threadId} passport={passport.data} {...writes} /> : null}
        {target !== null && activeTab === "project" ? <ProjectTab target={target} reading={passport} {...writes} /> : null}
        {!isProjectUnknown && activeTab === "settings" ? (
          <SettingsTab key={keyOfTarget(target)} target={target}>
            <Fold title="Утренняя сводка">{() => <MorningDigest projectId={props.projectId} />}</Fold>
            <Fold title="Сценарии-плейбуки">{() => <Playbooks />}</Fold>
          </SettingsTab>
        ) : null}
      </div>
    </div>
  );
}

export function ThreadRightSidebarPanel(props: ExperimentalThreadTabProps): React.JSX.Element {
  const page = useBbContext();
  const threadState = useOptionalThreadState(props.threadId);
  const composer = useComposerOfScreen({ projectId: null, threadId: props.threadId });
  // The page may show another chat beside this panel; its project says nothing about this one.
  const projectId = threadState?.status === "ready"
    ? threadState.thread.projectId : composer?.scope.projectId ?? (page.threadId === props.threadId ? page.projectId : null);
  return <GraphOrchestratorSidebarView projectId={projectId} threadId={props.threadId} isLoading={threadState?.status === "loading"} />;
}

export function NewThreadRightSidebarPanel(props: PluginNewThreadPanelProps): React.JSX.Element {
  const page = useBbContext();
  const composer = useComposerOfScreen({ projectId: null, threadId: null });
  const projectId = composer?.selection?.projectId ?? props.projectId ?? composer?.scope.projectId ?? page.projectId;
  return <GraphOrchestratorSidebarView projectId={projectId ?? null} threadId={null} />;
}
