import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";

export { mountStageMessageFormatter } from "./stage-message-formatter";
export { PM_COMPOSER_POPUP_ID, PmComposerControls, PmComposerControlsPopup } from "./pm-composer-controls";
export {
  extractComposerWorkspaceTarget,
  type ExtractedComposerWorkspaceTarget,
} from "./composer-target";
export {
  GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID,
  GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
  NewThreadRightSidebarPanel,
  ThreadRightSidebarPanel,
} from "./right-sidebar-panel";
export {
  GraphOrchDirectiveCard,
  extractStage0ChangedFiles,
  formatStageThreadChipLabel,
  formatWaveExecutionDetail,
  type StageThreadChipItem,
} from "./graph-orch-directive-card";
export {
  ModelDisplayChip,
  ModelProviderLogo,
  humanizeModelId,
  inferProviderIdFromModel,
  resolveModelDisplay,
  resolveStageModelEntries,
  useOptionalProviderCatalog,
  type ModelDisplayEntry,
} from "./model-display";
export { GraphThreadRowBadge, useGraphThreadRowStatuses } from "./thread-row-handoff-badge";
export { GraphThreadHeaderRow } from "./graph-thread-header-row";
export { PmAbcInteractionForm } from "./pm-abc-interaction-form";
export { OrchestratorSettingsSection } from "./orchestrator-settings-section";
export { PmWorldModelTab } from "./pm-world-model-tab";

export function usePendingDecisionsBadge(): ExperimentalBadge | null {
  const rpc = useRpc<typeof rpcContract>();
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const status = await rpc.call("status", null);
      setCount(status.pendingDecisionCount ?? 0);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load pending PM decision count.";
      console.warn("[usePendingDecisionsBadge.rpc]", { action: "status", message });
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback(() => {
    void refresh();
  }, [refresh]);
  useRealtime("graph-orchestrator", handleRealtime);

  if (count <= 0) {
    return null;
  }
  return {
    count,
    tone: "warning",
    label: String(count) + " pending PM decisions",
  };
}
