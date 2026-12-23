import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { plural } from "./run-words";
import { useTargetData } from "./target-data";

export { mountStageMessageFormatter } from "./stage-message-formatter";
export { PM_COMPOSER_POPUP_ID, PmComposerControls, PmComposerControlsPopup } from "./pm-composer-controls";
export { approvalOf, approvalRefusal, GOAL_MAX_CHARS, goalOfApprovedBrief } from "./approval";
export { MainPage } from "./main-page";
export { MAIN_PAGE, type MainPagePlace, placeInMainPage, subPathOf } from "./main-page-links";
export { type KnownProject, projectName, useKnownProjects } from "./projects";
export { baseBranchProblem, branchPrefixProblem } from "./branch-name";
export {
  composerBelongsTo,
  extractComposerWorkspaceTarget,
  type ScreenTarget,
  targetOfScreen,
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
export { controlsOf, MACHINE_BLOCKER_PREFIX, resultOfControl } from "./run-controls";
export { planOfRun, RunPlan, wordsOfPoint } from "./run-plan";
export { placeOfRun, stagesOfRun } from "./run-stages";
export { RunStop, useRunControl } from "./run-stop";
export { ProjectChoice, useChosenProject } from "./project-choice";
export { PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT } from "./project-setup-prompts";
export { useProjectPassport } from "./project-passport";
export { hasRefusalWords, plural, refusalWords, ROUTE_WORDS, STAGE_WORDS, STATUS_WORDS } from "./run-words";
export { describeFailure, useAction, useTargetData } from "./target-data";
export { PmAbcInteractionForm } from "./pm-abc-interaction-form";
export { OrchestratorSettingsSection } from "./orchestrator-settings-section";
export { PmWorldModelTab } from "./pm-world-model-tab";

export function usePendingDecisionsBadge(): ExperimentalBadge | null {
  const rpc = useRpc<typeof rpcContract>();
  const { data, refresh } = useTargetData("status", () => rpc.call("status", null), "Не удалось узнать, что ждёт одобрения");
  const count = data?.pendingDecisionCount ?? 0;
  useRealtime("graph-orchestrator", useCallback(() => { void refresh(); }, [refresh]));

  if (count <= 0) {
    return null;
  }
  return {
    count,
    tone: "warning",
    label: plural(count, "предложение ждёт", "предложения ждут", "предложений ждут") + " вашего одобрения",
  };
}
