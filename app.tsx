import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { OrchestratorPage } from "./src/modules/dag-engine/ui";
import {
  GraphOrchDirectiveCard,
  OrchestratorSettingsSection,
  PM_COMPOSER_POPUP_ID,
  PmAbcInteractionForm,
  PmComposerControls,
  PmComposerControlsPopup,
  usePendingDecisionsBadge,
} from "./src/modules/pm-room/ui";
import "./app.css";

export default definePluginApp(app => {
  app.slots.navPanel({
    id: "graph-orchestrator",
    path: "graph-orchestrator",
    title: "Graph Orchestrator",
    icon: "Layers",
    component: OrchestratorPage,
    experimental_useBadge: usePendingDecisionsBadge,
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
  app.slots.pendingInteraction({ id: "pm-discovery-choice", component: PmAbcInteractionForm });
  app.slots.settingsSection({
    id: "graph-orchestrator-settings",
    title: "Graph Orchestrator",
    description: "Models, quality loops, Wiki-Graph memory cap, and VK core hooks.",
    component: OrchestratorSettingsSection,
  });
});
