import { definePluginApp } from "@get-bb/plugin-sdk/app";
import {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
  GraphOrchDirectiveCard,
  MAIN_PAGE,
  MainPage,
  NewThreadRightSidebarPanel,
  PM_COMPOSER_POPUP_ID,
  PmComposerControls,
  PmComposerControlsPopup,
  SettingsSection,
  ThreadRightSidebarPanel,
  usePendingDecisionsBadge,
} from "./src/modules/pm-room/ui";
import "./app.css";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "graph-orchestrator",
    path: MAIN_PAGE,
    title: "Граф-оркестратор",
    icon: "Layers",
    component: MainPage,
    experimental_useBadge: usePendingDecisionsBadge,
  });
  app.slots.experimental_tab({
    id: GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
    context: { kind: "thread" },
    availability: "fixed",
    title: "Граф-оркестратор",
    icon: "Layers",
    layout: "flush",
    component: ThreadRightSidebarPanel,
  });
  app.slots.experimental_newThreadPanelAction({
    id: GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
    title: "Граф-оркестратор",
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
        label: "Управление граф-оркестратором",
        component: PmComposerControlsPopup,
      },
    ],
  });
  app.slots.messageDirective({ id: "graph-orch", component: GraphOrchDirectiveCard });
  app.slots.settingsSection({
    id: "graph-orchestrator-settings",
    title: "Граф-оркестратор",
    description: "Модели, попытки починки, языки и доставка в Git.",
    component: SettingsSection,
  });
});
