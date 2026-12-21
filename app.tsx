import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { OrchestratorPage } from "./src/modules/dag-engine/ui";
import {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
  GraphOrchDirectiveCard,
  GraphThreadHeaderRow,
  GraphThreadRowBadge,
  NewThreadRightSidebarPanel,
  OrchestratorSettingsSection,
  PM_COMPOSER_POPUP_ID,
  PmAbcInteractionForm,
  PmComposerControls,
  PmComposerControlsPopup,
  ThreadRightSidebarPanel,
  mountStageMessageFormatter,
  useGraphThreadRowStatuses,
  usePendingDecisionsBadge,
} from "./src/modules/pm-room/ui";
import "./app.css";

export default definePluginApp(app => {
  app.contentScripts.register({ id: "stage-message-format", mount: mountStageMessageFormatter });
  app.slots.navPanel({
    id: "graph-orchestrator",
    path: "graph-orchestrator",
    title: "Graph Orchestrator",
    icon: "Layers",
    component: OrchestratorPage,
    experimental_useBadge: usePendingDecisionsBadge,
  });
  app.slots.experimental_tab({
    id: GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
    context: { kind: "thread" },
    availability: "fixed",
    title: "Graph Orchestrator",
    icon: "Layers",
    layout: "flush",
    component: ThreadRightSidebarPanel,
  });
  app.slots.experimental_newThreadPanelAction({
    id: GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
    title: "Graph Orchestrator",
    icon: "Layers",
    layout: "flush",
    component: NewThreadRightSidebarPanel,
  });
  app.composer.customize({
    id: "graph-orchestrator-composer",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "pm-controls", component: PmComposerControls }],
    experimental_popups: [
      {
        id: PM_COMPOSER_POPUP_ID,
        label: "Graph Orchestrator controls",
        component: PmComposerControlsPopup,
      },
    ],
  });
  app.slots.messageDirective({ id: "graph-orch", component: GraphOrchDirectiveCard });
  if (typeof app.slots.experimental_threadRowMetadata === "function") {
    app.slots.experimental_threadRowMetadata({
      id: "graph-orchestrator-handoff-status",
      order: 25,
      useData: useGraphThreadRowStatuses,
      component: GraphThreadRowBadge,
    });
  }
  if (typeof app.slots.experimental_threadHeaderRow === "function") {
    app.slots.experimental_threadHeaderRow({
      id: "graph-orchestrator-thread-header-strip",
      order: 20,
      component: GraphThreadHeaderRow,
    });
  }
  app.slots.pendingInteraction({ id: "pm-discovery-choice", component: PmAbcInteractionForm });
  app.slots.settingsSection({
    id: "graph-orchestrator-settings",
    title: "Graph Orchestrator",
    description: "Models, quality loops, Wiki-Graph memory cap, and VK core hooks.",
    component: OrchestratorSettingsSection,
  });
});
