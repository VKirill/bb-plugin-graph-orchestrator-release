import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  authorizeDagNodeInputSchema,
  authorizeDagNodeOutputSchema,
  compileWaveDagInputSchema,
  compiledWaveDagOutputSchema,
  createDagRunInputSchema,
  dagRouteEventSchema,
  dagRunDetailSchema,
  dagRunStatusSchema,
  dagRunSummarySchema,
  executionStageSchema,
  rerouteDagRunInputSchema,
  submitArtifactReceiptInputSchema,
  submitArtifactReceiptOutputSchema,
  vkCapabilitiesDetailSchema,
  routeKindSchema,
} from "./dag-schemas";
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
  delayedKpiRecordInputSchema,
  goalContractInputSchema,
  goalContractRecordSchema,
  harnessGeneRecordSchema,
  harnessGeneRegisterInputSchema,
  impatientBanditEvaluationSchema,
  m8OverviewInputSchema,
  m8OverviewOutputSchema,
  portfolioEvaluateInputSchema,
  portfolioEvaluateOutputSchema,
  proctorJudgeInputSchema,
  proctorJudgeOutputSchema,
} from "./m8-portfolio-schemas";
import {
  capabilityResolveInputSchema,
  capabilityResolveOutputSchema,
  forgeArtifactRecordSchema,
  forgeDecideInputSchema,
  forgeProposeInputSchema,
  m9OverviewInputSchema,
  m9OverviewOutputSchema,
  paidAdsEvaluateInputSchema,
  paidAdsEvaluateOutputSchema,
  socialPackEvaluateInputSchema,
  socialPackEvaluateOutputSchema,
  unblockCardCreateInputSchema,
  unblockCardRecordSchema,
  unblockCardResolveInputSchema,
  websitePackEvaluateInputSchema,
  websitePackEvaluateOutputSchema,
} from "./m9-growth-packs-schemas";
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
  execDispatchNodeInputSchema,
  execDispatchNodeOutputSchema,
  execGetPoolStatusInputSchema,
  execGetPoolStatusOutputSchema,
  execHeartbeatInputSchema,
  execHeartbeatOutputSchema,
  execReportArtifactConsumptionInputSchema,
  execReportArtifactConsumptionOutputSchema,
  execResolveSpecDeltaInputSchema,
  execResolveSpecDeltaOutputSchema,
  execSpawnRoleThreadRequestSchema,
  execSpawnRoleThreadOutputSchema,
  execSubmitSpecDeltaInputSchema,
  execSubmitSpecDeltaOutputSchema,
  execTaintContainmentInputSchema,
  execTaintContainmentOutputSchema,
  execWatchdogTickInputSchema,
  execWatchdogTickOutputSchema,
} from "./execution-schemas";
import {
  handoffGetStatusInputSchema,
  handoffGetStatusOutputSchema,
  handoffListPipelinesInputSchema,
  handoffListPipelinesOutputSchema,
  handoffPauseOrResumeInputSchema,
  handoffPauseOrResumeOutputSchema,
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
  pmRequestAbcChoiceInputSchema,
  pmRequestAbcChoiceOutputSchema,
  pmSaveDiscoveryDraftInputSchema,
  pmSaveDiscoveryDraftOutputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
  pmSaveIdeaOrMilestoneOutputSchema,
  pmSetComposerPrefsInputSchema,
  pmSetComposerPrefsOutputSchema,
  settingsGetInputSchema,
  settingsGetOutputSchema,
  settingsUpdateInputSchema,
  settingsUpdateOutputSchema,
} from "./pm-schemas";
import {
  reviewComputeVerdictInputSchema,
  reviewComputeVerdictOutputSchema,
  reviewGetRunCyclesInputSchema,
  reviewGetRunCyclesOutputSchema,
  reviewPlanModelInversionInputSchema,
  reviewPlanModelInversionOutputSchema,
  reviewRunStage0InputSchema,
  reviewRunStage0OutputSchema,
  reviewSubmitFindingsInputSchema,
  reviewSubmitFindingsOutputSchema,
  reviewSubmitHumanDecisionInputSchema,
  reviewSubmitHumanDecisionOutputSchema,
  reviewVerifyFindingsInputSchema,
  reviewVerifyFindingsOutputSchema,
} from "./review-schemas";
import {
  specForkDagInputSchema,
  specForkDagOutputSchema,
  specGenerateDocInputSchema,
  specGenerateDocOutputSchema,
  specGetRunArtifactsInputSchema,
  specGetRunArtifactsOutputSchema,
  specRunCouncilInputSchema,
  specRunCouncilOutputSchema,
  specSubmitCriticInputSchema,
  specSubmitCriticOutputSchema,
  specVerifyTddLockInputSchema,
  specVerifyTddLockOutputSchema,
} from "./spec-schemas";

export { routeKindSchema };
export type RouteKind = z.infer<typeof routeKindSchema>;

export const vkCapabilitiesSchema = vkCapabilitiesDetailSchema;

export type VkCapabilities = z.infer<typeof vkCapabilitiesSchema>;

export const routeDescriptorSchema = z.strictObject({
  kind: routeKindSchema,
  label: z.string(),
  stages: z.array(executionStageSchema),
  allowsCodeEdits: z.boolean(),
  allowsAnyRepoWrites: z.boolean(),
  requiresSpecAndTddLock: z.boolean(),
  canEscalateToFeature: z.boolean(),
});

export type RouteDescriptor = z.infer<typeof routeDescriptorSchema>;

export const orchestratorStatusSchema = z.strictObject({
  pluginVersion: z.string(),
  runtimeMode: z.enum(["stock-bb-0.52", "vk-fork-0.52"]),
  vkCapabilities: vkCapabilitiesSchema,
  routes: z.array(routeDescriptorSchema),
  connectedHosts: z.number().int().nonnegative(),
  activeRunCount: z.number().int().nonnegative(),
  pendingDecisionCount: z.number().int().nonnegative().optional(),
});

export type OrchestratorStatus = z.infer<typeof orchestratorStatusSchema>;

export const listRunsInputSchema = z.strictObject({
  projectId: z.string().min(1).optional(),
  status: dagRunStatusSchema.optional(),
});

export type ListRunsInput = z.infer<typeof listRunsInputSchema>;

export const rerouteRunOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  event: dagRouteEventSchema.nullable(),
  summary: dagRunSummarySchema.nullable(),
});

export type RerouteRunOutput = z.infer<typeof rerouteRunOutputSchema>;

const dagRpcEndpoints = {
  status: {
    input: z.null(),
    output: orchestratorStatusSchema,
  },
  createRun: {
    input: createDagRunInputSchema,
    output: dagRunSummarySchema,
  },
  listRuns: {
    input: listRunsInputSchema.optional(),
    output: z.array(dagRunSummarySchema),
  },
  getRun: {
    input: z.strictObject({ runId: z.string().min(1) }),
    output: dagRunDetailSchema.nullable(),
  },
  rerouteRun: {
    input: rerouteDagRunInputSchema,
    output: rerouteRunOutputSchema,
  },
  compileWaveDag: {
    input: compileWaveDagInputSchema,
    output: compiledWaveDagOutputSchema,
  },
  authorizeNode: {
    input: authorizeDagNodeInputSchema,
    output: authorizeDagNodeOutputSchema,
  },
  submitArtifactReceipt: {
    input: submitArtifactReceiptInputSchema,
    output: submitArtifactReceiptOutputSchema,
  },
} as const;

export const dagRpcContract = defineRpcContract(dagRpcEndpoints);
export type DagRpcContract = typeof dagRpcContract;

const specRpcEndpoints = {
  specRunCouncil: {
    input: specRunCouncilInputSchema,
    output: specRunCouncilOutputSchema,
  },
  specGenerateDoc: {
    input: specGenerateDocInputSchema,
    output: specGenerateDocOutputSchema,
  },
  specForkDag: {
    input: specForkDagInputSchema,
    output: specForkDagOutputSchema,
  },
  specSubmitCritic: {
    input: specSubmitCriticInputSchema,
    output: specSubmitCriticOutputSchema,
  },
  specVerifyTddLock: {
    input: specVerifyTddLockInputSchema,
    output: specVerifyTddLockOutputSchema,
  },
  specGetRunArtifacts: {
    input: specGetRunArtifactsInputSchema,
    output: specGetRunArtifactsOutputSchema,
  },
} as const;

export const execRpcEndpoints = {
  execDispatchNode: {
    input: execDispatchNodeInputSchema,
    output: execDispatchNodeOutputSchema,
  },
  execHeartbeat: {
    input: execHeartbeatInputSchema,
    output: execHeartbeatOutputSchema,
  },
  execWatchdogTick: {
    input: execWatchdogTickInputSchema,
    output: execWatchdogTickOutputSchema,
  },
  execReportArtifactConsumption: {
    input: execReportArtifactConsumptionInputSchema,
    output: execReportArtifactConsumptionOutputSchema,
  },
  execTaintContainment: {
    input: execTaintContainmentInputSchema,
    output: execTaintContainmentOutputSchema,
  },
  execSubmitSpecDelta: {
    input: execSubmitSpecDeltaInputSchema,
    output: execSubmitSpecDeltaOutputSchema,
  },
  execResolveSpecDelta: {
    input: execResolveSpecDeltaInputSchema,
    output: execResolveSpecDeltaOutputSchema,
  },
  execGetPoolStatus: {
    input: execGetPoolStatusInputSchema,
    output: execGetPoolStatusOutputSchema,
  },
  execSpawnRoleThread: {
    input: execSpawnRoleThreadRequestSchema,
    output: execSpawnRoleThreadOutputSchema,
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
  handoffSidebarThreadStatuses: {
    input: handoffSidebarThreadStatusesInputSchema,
    output: handoffSidebarThreadStatusesOutputSchema,
  },
} as const;

export const execRpcContract = defineRpcContract(execRpcEndpoints);
export type ExecRpcContract = typeof execRpcContract;

export const reviewRpcEndpoints = {
  reviewRunStage0: {
    input: reviewRunStage0InputSchema,
    output: reviewRunStage0OutputSchema,
  },
  reviewPlanModelInversion: {
    input: reviewPlanModelInversionInputSchema,
    output: reviewPlanModelInversionOutputSchema,
  },
  reviewSubmitFindings: {
    input: reviewSubmitFindingsInputSchema,
    output: reviewSubmitFindingsOutputSchema,
  },
  reviewVerifyFindings: {
    input: reviewVerifyFindingsInputSchema,
    output: reviewVerifyFindingsOutputSchema,
  },
  reviewComputeVerdict: {
    input: reviewComputeVerdictInputSchema,
    output: reviewComputeVerdictOutputSchema,
  },
  reviewSubmitHumanDecision: {
    input: reviewSubmitHumanDecisionInputSchema,
    output: reviewSubmitHumanDecisionOutputSchema,
  },
  reviewGetRunCycles: {
    input: reviewGetRunCyclesInputSchema,
    output: reviewGetRunCyclesOutputSchema,
  },
} as const;

export const reviewRpcContract = defineRpcContract(reviewRpcEndpoints);
export type ReviewRpcContract = typeof reviewRpcContract;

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

const m4RpcEndpoints = {
  ...dagRpcEndpoints,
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
  pmSaveIdeaOrMilestone: {
    input: pmSaveIdeaOrMilestoneInputSchema,
    output: pmSaveIdeaOrMilestoneOutputSchema,
  },
  settingsGet: {
    input: settingsGetInputSchema,
    output: settingsGetOutputSchema,
  },
  settingsUpdate: {
    input: settingsUpdateInputSchema,
    output: settingsUpdateOutputSchema,
  },
  ...specRpcEndpoints,
} as const;

export const m4RpcContract = defineRpcContract(m4RpcEndpoints);
export type M4RpcContract = typeof m4RpcContract;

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

export const m8PortfolioRpcEndpoints = {
  m8CreateGoalContract: {
    input: goalContractInputSchema,
    output: goalContractRecordSchema,
  },
  m8EvaluatePortfolio: {
    input: portfolioEvaluateInputSchema,
    output: portfolioEvaluateOutputSchema,
  },
  m8RunProctorAndJudge: {
    input: proctorJudgeInputSchema,
    output: proctorJudgeOutputSchema,
  },
  m8RegisterHarnessGene: {
    input: harnessGeneRegisterInputSchema,
    output: harnessGeneRecordSchema,
  },
  m8RecordDelayedKpi: {
    input: delayedKpiRecordInputSchema,
    output: impatientBanditEvaluationSchema,
  },
  m8GetOverview: {
    input: m8OverviewInputSchema,
    output: m8OverviewOutputSchema,
  },
} as const;

export const m9GrowthPacksRpcEndpoints = {
  m9ResolveCapability: {
    input: capabilityResolveInputSchema,
    output: capabilityResolveOutputSchema,
  },
  m9ProposeForgeArtifact: {
    input: forgeProposeInputSchema,
    output: forgeArtifactRecordSchema,
  },
  m9DecideForgeArtifact: {
    input: forgeDecideInputSchema,
    output: forgeArtifactRecordSchema,
  },
  m9CreateUnblockCard: {
    input: unblockCardCreateInputSchema,
    output: unblockCardRecordSchema,
  },
  m9ResolveUnblockCard: {
    input: unblockCardResolveInputSchema,
    output: unblockCardRecordSchema,
  },
  m9EvaluateWebsitePack: {
    input: websitePackEvaluateInputSchema,
    output: websitePackEvaluateOutputSchema,
  },
  m9EvaluateSocialPack: {
    input: socialPackEvaluateInputSchema,
    output: socialPackEvaluateOutputSchema,
  },
  m9EvaluatePaidAdsPack: {
    input: paidAdsEvaluateInputSchema,
    output: paidAdsEvaluateOutputSchema,
  },
  m9GetOverview: {
    input: m9OverviewInputSchema,
    output: m9OverviewOutputSchema,
  },
} as const;

export const rpcContract = defineRpcContract({
  ...m4RpcEndpoints,
  ...execRpcEndpoints,
  ...handoffRpcEndpoints,
  ...reviewRpcEndpoints,
  ...distillerRpcEndpoints,
  ...playbookDreamerRpcEndpoints,
  ...nightReviewerRpcEndpoints,
  ...m8PortfolioRpcEndpoints,
  ...m9GrowthPacksRpcEndpoints,
});

export type RpcContract = typeof rpcContract;

export const m5RpcContract = defineRpcContract({
  ...m4RpcEndpoints,
  ...execRpcEndpoints,
});
export type M5RpcContract = typeof m5RpcContract;

export const m6RpcContract = defineRpcContract({
  ...m4RpcEndpoints,
  ...execRpcEndpoints,
  ...reviewRpcEndpoints,
});
export type M6RpcContract = typeof m6RpcContract;

export const m7RpcContract = rpcContract;
export type M7RpcContract = RpcContract;

export const specRpcContract = defineRpcContract(specRpcEndpoints);
export type SpecRpcContract = typeof specRpcContract;
