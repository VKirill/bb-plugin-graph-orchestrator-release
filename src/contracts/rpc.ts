import { workGetInputSchema, workGetOutputSchema } from "./work-schemas";
import { listConnectedSectionsInputSchema, listConnectedSectionsOutputSchema } from "./section-schemas";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { routeKindSchema, vkCapabilitiesSchema, type RouteKind, type VkCapabilities } from "./common-schemas";
import {
  distillerEvaluateCandidateInputSchema,
  distillerEvaluateCandidateOutputSchema,
  distillerGetOverviewInputSchema,
  distillerGetOverviewOutputSchema,
  distillerRecordEventInputSchema,
  distillerRecordEventOutputSchema,
  distillerRunCycleInputSchema,
  distillerRunCycleOutputSchema,
  distillerVerifyIdentityManifestInputSchema,
  distillerVerifyIdentityManifestOutputSchema,
} from "./distiller-schemas";
import {
  dreamerDecideProposalInputSchema,
  dreamerDecideProposalOutputSchema,
  dreamerGetDigestInputSchema,
  dreamerGetDigestOutputSchema,
  dreamerListTasteInputSchema,
  dreamerListTasteOutputSchema,
  dreamerRunNowInputSchema,
  dreamerRunNowOutputSchema,
  playbookListInputSchema,
  playbookListOutputSchema,
  playbookRecordSchema,
  playbookSetStatusInputSchema,
  playbookUpsertInputSchema,
} from "./playbook-dreamer-schemas";
import {
  handoffGetStatusInputSchema,
  handoffGetStatusOutputSchema,
  handoffListPipelinesInputSchema,
  handoffListPipelinesOutputSchema,
  handoffPauseOrResumeInputSchema,
  handoffPauseOrResumeOutputSchema,
  handoffReleaseInputSchema,
  handoffSidebarThreadStatusesInputSchema,
  handoffSidebarThreadStatusesOutputSchema,
  handoffStartPipelineInputSchema,
  handoffStartPipelineOutputSchema,
} from "./handoff-schemas";
import {
  memoryCompileContextPackInputSchema,
  memoryCompileContextPackOutputSchema,
  memoryListDeadEndsInputSchema,
  memoryListDeadEndsOutputSchema,
  memoryListWikiInputSchema,
  memoryListWikiOutputSchema,
  memoryRecordEpisodeInputSchema,
  memoryRecordEpisodeOutputSchema,
  memorySearchInputSchema,
  memorySearchOutputSchema,
  memorySyncWikiInputSchema,
  memorySyncWikiOutputSchema,
} from "./memory-schemas";
import {
  nightReviewerHideLessonInputSchema,
  nightReviewerHideLessonOutputSchema,
  nightReviewerTakeLessonInputSchema,
  nightReviewerTakeLessonOutputSchema,
  nightReviewerListLessonsInputSchema,
  nightReviewerListLessonsOutputSchema,
  nightReviewerRunInputSchema,
  nightReviewerRunOutputSchema,
  nightReviewNightSummarySchema,
} from "./night-reviewer-schemas";
import {
  pmApproveDiscoveryBriefInputSchema,
  pmApproveDiscoveryBriefOutputSchema,
  pmGetComposerPrefsInputSchema,
  pmGetComposerPrefsOutputSchema,
  pmGetProjectPassportInputSchema,
  pmGetProjectPassportOutputSchema,
  pmGetWorldModelInputSchema,
  pmGetWorldModelOutputSchema,
  pmGroundProjectInputSchema,
  pmGroundProjectOutputSchema,
  pmListDiscoveryBriefsInputSchema,
  pmListDiscoveryBriefsOutputSchema,
  pmOnboardProjectInputSchema,
  pmOnboardProjectOutputSchema,
  pmChangeProjectCardInputSchema,
  pmChangeProjectCardOutputSchema,
  pmPutSetupStepAsideInputSchema,
  pmPutSetupStepAsideOutputSchema,
  pmRequestAbcChoiceInputSchema,
  pmRequestAbcChoiceOutputSchema,
  pmSaveDiscoveryDraftInputSchema,
  pmSaveDiscoveryDraftOutputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
  pmSaveIdeaOrMilestoneOutputSchema,
  pmSetComposerPrefsInputSchema,
  pmSetComposerPrefsOutputSchema,
  modelsInUseInputSchema,
  modelsInUseOutputSchema,
  projectSettingsGetInputSchema,
  projectSettingsOutputSchema,
  projectSettingsUpdateInputSchema,
  settingsGetInputSchema,
  settingsGetOutputSchema,
  settingsUpdateCallSchema,
  settingsUpdateOutputSchema,
} from "./pm-schemas";

import {
  bigPlanAnswerSchema, bigPlanGetInputSchema, bigPlanGetOutputSchema, bigPlanListInputSchema, bigPlanListOutputSchema, bigPlanScreenChangeInputSchema,
} from "./big-plan-schemas";

export { routeKindSchema, vkCapabilitiesSchema, type RouteKind, type VkCapabilities };

export const orchestratorStatusSchema = z.strictObject({
  pluginVersion: z.string(),
  runtimeMode: z.enum(["stock-bb-0.52", "vk-fork-0.52"]),
  vkCapabilities: vkCapabilitiesSchema,
  connectedHosts: z.number().int().nonnegative(),
  /** Runs that are not finished, also those that wait. */
  activeRunCount: z.number().int().nonnegative(),
  pendingDecisionCount: z.number().int().nonnegative().optional(),
});

export type OrchestratorStatus = z.infer<typeof orchestratorStatusSchema>;

const statusRpcEndpoints = {
  status: {
    input: z.null(),
    output: orchestratorStatusSchema,
  },
} as const;

export const handoffRpcEndpoints = {
  handoffStartPipeline: {
    input: handoffStartPipelineInputSchema,
    output: handoffStartPipelineOutputSchema,
  },
  handoffGetStatus: {
    input: handoffGetStatusInputSchema,
    output: handoffGetStatusOutputSchema,
  },
  handoffListPipelines: {
    input: handoffListPipelinesInputSchema,
    output: handoffListPipelinesOutputSchema,
  },
  handoffPauseOrResume: {
    input: handoffPauseOrResumeInputSchema,
    output: handoffPauseOrResumeOutputSchema,
  },
  handoffRelease: {
    input: handoffReleaseInputSchema,
    output: handoffPauseOrResumeOutputSchema,
  },
  handoffSidebarThreadStatuses: {
    input: handoffSidebarThreadStatusesInputSchema,
    output: handoffSidebarThreadStatusesOutputSchema,
  },
} as const;

/** An agent starts a plan with its tool. The screens show it and offer what the owner may do with it. */
export const bigPlanRpcEndpoints = {
  workGet: { input: workGetInputSchema, output: workGetOutputSchema },
  bigPlanList: { input: bigPlanListInputSchema, output: bigPlanListOutputSchema },
  bigPlanGet: { input: bigPlanGetInputSchema, output: bigPlanGetOutputSchema },
  bigPlanChange: { input: bigPlanScreenChangeInputSchema, output: bigPlanAnswerSchema },
} as const;

export const distillerRpcEndpoints = {
  distillerRecordEvent: {
    input: distillerRecordEventInputSchema,
    output: distillerRecordEventOutputSchema,
  },
  distillerEvaluateCandidate: {
    input: distillerEvaluateCandidateInputSchema,
    output: distillerEvaluateCandidateOutputSchema,
  },
  distillerRunCycle: {
    input: distillerRunCycleInputSchema,
    output: distillerRunCycleOutputSchema,
  },
  distillerVerifyIdentityManifest: {
    input: distillerVerifyIdentityManifestInputSchema,
    output: distillerVerifyIdentityManifestOutputSchema,
  },
  distillerGetOverview: {
    input: distillerGetOverviewInputSchema,
    output: distillerGetOverviewOutputSchema,
  },
} as const;

export const distillerRpcContract = defineRpcContract(distillerRpcEndpoints);
export type DistillerRpcContract = typeof distillerRpcContract;

const memoryAndPmRpcEndpoints = {
  memorySyncWiki: {
    input: memorySyncWikiInputSchema,
    output: memorySyncWikiOutputSchema,
  },
  memoryListWiki: {
    input: memoryListWikiInputSchema,
    output: memoryListWikiOutputSchema,
  },
  memoryRecordEpisode: {
    input: memoryRecordEpisodeInputSchema,
    output: memoryRecordEpisodeOutputSchema,
  },
  memorySearch: {
    input: memorySearchInputSchema,
    output: memorySearchOutputSchema,
  },
  memoryCompileContextPack: {
    input: memoryCompileContextPackInputSchema,
    output: memoryCompileContextPackOutputSchema,
  },
  memoryListDeadEnds: {
    input: memoryListDeadEndsInputSchema,
    output: memoryListDeadEndsOutputSchema,
  },
  pmGetWorldModel: {
    input: pmGetWorldModelInputSchema,
    output: pmGetWorldModelOutputSchema,
  },
  pmGroundProject: {
    input: pmGroundProjectInputSchema,
    output: pmGroundProjectOutputSchema,
  },
  pmSaveDiscoveryDraft: {
    input: pmSaveDiscoveryDraftInputSchema,
    output: pmSaveDiscoveryDraftOutputSchema,
  },
  pmRequestAbcChoice: {
    input: pmRequestAbcChoiceInputSchema,
    output: pmRequestAbcChoiceOutputSchema,
  },
  pmApproveDiscoveryBrief: {
    input: pmApproveDiscoveryBriefInputSchema,
    output: pmApproveDiscoveryBriefOutputSchema,
  },
  pmListConnectedSections: {
    input: listConnectedSectionsInputSchema,
    output: listConnectedSectionsOutputSchema,
  },
  pmListDiscoveryBriefs: {
    input: pmListDiscoveryBriefsInputSchema.optional(),
    output: pmListDiscoveryBriefsOutputSchema,
  },
  pmGetComposerPrefs: {
    input: pmGetComposerPrefsInputSchema,
    output: pmGetComposerPrefsOutputSchema,
  },
  pmSetComposerPrefs: {
    input: pmSetComposerPrefsInputSchema,
    output: pmSetComposerPrefsOutputSchema,
  },
  pmGetProjectPassport: {
    input: pmGetProjectPassportInputSchema,
    output: pmGetProjectPassportOutputSchema,
  },
  pmOnboardProject: {
    input: pmOnboardProjectInputSchema,
    output: pmOnboardProjectOutputSchema,
  },
  pmChangeProjectCard: {
    input: pmChangeProjectCardInputSchema,
    output: pmChangeProjectCardOutputSchema,
  },
  pmPutSetupStepAside: {
    input: pmPutSetupStepAsideInputSchema,
    output: pmPutSetupStepAsideOutputSchema,
  },
  pmSaveIdeaOrMilestone: {
    input: pmSaveIdeaOrMilestoneInputSchema,
    output: pmSaveIdeaOrMilestoneOutputSchema,
  },
  settingsGet: {
    input: settingsGetInputSchema,
    output: settingsGetOutputSchema,
  },
  settingsUpdate: {
    input: settingsUpdateCallSchema,
    output: settingsUpdateOutputSchema,
  },
  modelsInUse: {
    input: modelsInUseInputSchema,
    output: modelsInUseOutputSchema,
  },
  projectSettingsGet: {
    input: projectSettingsGetInputSchema,
    output: projectSettingsOutputSchema,
  },
  projectSettingsUpdate: {
    input: projectSettingsUpdateInputSchema,
    output: projectSettingsOutputSchema,
  },
} as const;

export const playbookDreamerRpcEndpoints = {
  playbookList: {
    input: playbookListInputSchema,
    output: playbookListOutputSchema,
  },
  playbookUpsert: {
    input: playbookUpsertInputSchema,
    output: playbookRecordSchema,
  },
  playbookSetStatus: {
    input: playbookSetStatusInputSchema,
    output: playbookRecordSchema.nullable(),
  },
  dreamerRunNow: {
    input: dreamerRunNowInputSchema,
    output: dreamerRunNowOutputSchema,
  },
  dreamerGetDigest: {
    input: dreamerGetDigestInputSchema,
    output: dreamerGetDigestOutputSchema,
  },
  dreamerDecideProposal: {
    input: dreamerDecideProposalInputSchema,
    output: dreamerDecideProposalOutputSchema,
  },
  dreamerListTaste: {
    input: dreamerListTasteInputSchema,
    output: dreamerListTasteOutputSchema,
  },
} as const;

export const nightReviewerLastNightOutputSchema = z.strictObject({
  night: nightReviewNightSummarySchema.nullable(),
});
export type NightReviewerLastNightOutput = z.infer<typeof nightReviewerLastNightOutputSchema>;

export const nightReviewerRpcEndpoints = {
  nightReviewerListLessons: {
    input: nightReviewerListLessonsInputSchema,
    output: nightReviewerListLessonsOutputSchema,
  },
  nightReviewerGetLastNight: {
    input: z.null(),
    output: nightReviewerLastNightOutputSchema,
  },
  nightReviewerHideLesson: {
    input: nightReviewerHideLessonInputSchema,
    output: nightReviewerHideLessonOutputSchema,
  },
  nightReviewerTakeLesson: {
    input: nightReviewerTakeLessonInputSchema,
    output: nightReviewerTakeLessonOutputSchema,
  },
  nightReviewerRunNight: {
    input: nightReviewerRunInputSchema,
    output: nightReviewerRunOutputSchema,
  },
} as const;

export const nightReviewerRpcContract = defineRpcContract(nightReviewerRpcEndpoints);
export type NightReviewerRpcContract = typeof nightReviewerRpcContract;

export const rpcContract = defineRpcContract({
  ...statusRpcEndpoints,
  ...memoryAndPmRpcEndpoints,
  ...handoffRpcEndpoints,
  ...bigPlanRpcEndpoints,
  ...distillerRpcEndpoints,
  ...playbookDreamerRpcEndpoints,
  ...nightReviewerRpcEndpoints,
});
export type RpcContract = typeof rpcContract;
