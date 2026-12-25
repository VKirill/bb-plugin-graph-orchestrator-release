import { useCallback, useEffect } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { plural } from "./run-words";
import { changesV2Runs, readV2RunsAhead } from "./runs";
import { useTargetData } from "./target-data";

export { PM_COMPOSER_POPUP_ID, PmComposerControls, PmComposerControlsPopup } from "./pm-composer-controls";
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
export { GraphOrchDirectiveCard, V2RunCardView } from "./graph-orch-directive-card";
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
export { controlsOf, resultOfControl, type V2OwnerDecision, type V2RunControl, type V2RunControls } from "./run-controls";
export { ProgressBar, WorkCard } from "./panel-parts";
export { lengthInWords, useNow } from "./time";
export { DELIVERY_WORDS, type DeliveryWords } from "./delivery-words";
export { useOptionalNavigate } from "./optional-bb";
export { hasRefusalWords, plural, refusalWords, STAGE_WORDS, stateWordsOf, STATUS_WORDS, STOP_REASON_WORDS, waitsForRelease } from "./run-words";
export { describeFailure, forgetWhatIsKnown, readAhead, readNewsNow } from "./shelves";
export { type Action, type TargetData, useAction, useTargetData } from "./target-data";
export { changesV2Runs, readV2RunsAhead, useV2Lessons, useV2Runs } from "./runs";
export { SettingsSection, SettingsTab } from "./settings-tab";

const AFTER_BB_HAS_OPENED_MS = 4_000;

export function usePendingDecisionsBadge(): ExperimentalBadge | null {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error, hear } = useTargetData("status", "", () => rpc.call("status", null), "Не удалось узнать, что ждёт решения");
  const count = data?.pendingDecisionCount ?? 0;

  useEffect(() => {
    const timer = setTimeout(() => readV2RunsAhead(rpc, null), AFTER_BB_HAS_OPENED_MS);
    return () => clearTimeout(timer);
  }, [rpc]);

  const mayHaveSome = count > 0 || error !== "";
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if (mayHaveSome && changesV2Runs(payload)) hear(payload);
  }, [hear, mayHaveSome]));

  if (count <= 0) return null;
  return {
    count,
    tone: "warning",
    label: plural(count, "работа ждёт", "работы ждут", "работ ждут") + " вашего решения",
  };
}
