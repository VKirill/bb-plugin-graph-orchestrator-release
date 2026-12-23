import { useCallback, useEffect } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { plural } from "./run-words";
import { changesProposals, changesWork, readWorkAhead } from "./runs";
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
export { phaseOfRun, phasesOfRun, type Step, stepsOfRun, workersOf } from "./run-phases";
export { RunMore, RunNow, useRunDetail } from "./run-in-panel";
export { ProgressBar, WorkCard } from "./panel-parts";
export { sortWork } from "./now-work";
export { toDoOf } from "./to-do";
export { lengthInWords, useNow } from "./time";
export { RunStop, useRunControl } from "./run-stop";
export { answerProblem } from "./owner-answer";
export { DELIVERY_WORDS, type DeliveryWords } from "./delivery-words";
export { useFieldAboveKeyboard } from "./field-above-keyboard";
export { useOptionalNavigate } from "./optional-bb";
export { ProjectChoice, useChosenProject } from "./project-choice";
export { CARD_REFUSALS, originWords } from "./project-card-words";
export { shownAddress } from "./shown-address";
export { asDraft, asParts } from "./skill-pill";
export { CARD_SEARCH_PROMPT, cleanupPrompt, NEXT_STEP_PROMPT, PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT, SETUP_STEP_PROMPTS } from "../models/ready-requests";
export { SetupSteps } from "./project-facts";
export { useProjectPassport } from "./project-passport";
export { hasRefusalWords, plural, refusalWords, ROUTE_WORDS, STAGE_WORDS, STATUS_WORDS } from "./run-words";
export { describeFailure, forgetWhatIsKnown, readAhead, readNewsNow } from "./shelves";
export { type Action, type TargetData, useAction, useTargetData } from "./target-data";
export { useWork } from "./runs";
export { PmAbcInteractionForm } from "./pm-abc-interaction-form";
export { OrchestratorSettingsSection } from "./orchestrator-settings-section";
export { PmWorldModelTab } from "./pm-world-model-tab";

const AFTER_BB_HAS_OPENED_MS = 4_000;

export function usePendingDecisionsBadge(): ExperimentalBadge | null {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error, hear } = useTargetData("status", "", () => rpc.call("status", null), "Не удалось узнать, что ждёт одобрения");
  const count = data?.pendingDecisionCount ?? 0;
  // This number is there as long as BB is open, so the page behind it can be read before anybody goes there.
  useEffect(() => {
    const timer = setTimeout(() => readWorkAhead(rpc, null), AFTER_BB_HAS_OPENED_MS);
    return () => clearTimeout(timer);
  }, [rpc]);
  // A run that begins takes its proposal off the list. Without any there is nothing to take off, and a run at work reports often.
  const mayHaveSome = count > 0 || error !== "";
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if (changesProposals(payload) || (mayHaveSome && changesWork(payload))) hear(payload);
  }, [hear, mayHaveSome]));

  if (count <= 0) {
    return null;
  }
  return {
    count,
    tone: "warning",
    label: plural(count, "предложение ждёт", "предложения ждут", "предложений ждут") + " вашего одобрения",
  };
}
