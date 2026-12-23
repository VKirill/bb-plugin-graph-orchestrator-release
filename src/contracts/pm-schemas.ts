import { z } from "zod";
import {
  dagRunSummarySchema,
  projectModeSchema,
  routeKindSchema,
} from "./dag-schemas";

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const gitBlobShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

export const groundingTierSchema = z.enum([
  "code-intel-mcp",
  "ast-grep-outline",
  "filesystem-fallback",
  "no-workspace",
]);
export type GroundingTier = z.infer<typeof groundingTierSchema>;

export const qualityLoopModeSchema = z.enum(["blockers-only", "zero-bug-hunt"]);
export type QualityLoopMode = z.infer<typeof qualityLoopModeSchema>;

export const chatParticipationModeSchema = z.enum(["pm-and-graph", "on-demand", "plain-chat"]);
export type ChatParticipationMode = z.infer<typeof chatParticipationModeSchema>;

export const dialogModeSchema = z.enum(["standard", "grill-me", "brainstorm", "roadmap"]);
export type DialogMode = z.infer<typeof dialogModeSchema>;

export const appetitePresetSchema = z.enum(["small", "medium", "large"]);
export type AppetitePreset = z.infer<typeof appetitePresetSchema>;

export const appetiteSpecSchema = z.strictObject({
  preset: appetitePresetSchema,
  maxMinutes: z.number().int().positive(),
  maxWaves: z.number().int().positive(),
  tokenBudget: z.number().int().positive(),
});
export type AppetiteSpec = z.infer<typeof appetiteSpecSchema>;

export const abcOptionIdSchema = z.enum(["A", "B", "C"]);
export type AbcOptionId = z.infer<typeof abcOptionIdSchema>;

export const abcRiskTierSchema = z.enum(["low", "medium", "high"]);
export type AbcRiskTier = z.infer<typeof abcRiskTierSchema>;

export const abcOptionSchema = z.strictObject({
  id: abcOptionIdSchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  recommended: z.boolean(),
  estimatedMinutes: z.number().int().positive(),
  estimatedWaves: z.number().int().positive(),
  riskTier: abcRiskTierSchema,
  touchedPaths: z.array(z.string().min(1)),
  tradeOffs: z.array(z.string().min(1)).min(1),
});
export type AbcOption = z.infer<typeof abcOptionSchema>;

export const adrSummarySchema = z.strictObject({
  adrId: z.string().min(1),
  title: z.string().min(1),
  status: z.string().min(1),
  relPath: z.string().min(1),
});
export type AdrSummary = z.infer<typeof adrSummarySchema>;

export const worldModelSnapshotSchema = z.strictObject({
  projectId: z.string().min(1),
  workspaceRoot: z.string().nullable(),
  hostId: z.string().nullable(),
  initialized: z.boolean(),
  productMapMarkdown: z.string(),
  architectureMarkdown: z.string(),
  inFlightMarkdown: z.string(),
  adrSummaries: z.array(adrSummarySchema),
  featureIds: z.array(z.string()),
  noGos: z.array(z.string()),
  slopFreeZonePatterns: z.array(z.string()),
  syncedAt: z.number().int().nonnegative(),
});
export type WorldModelSnapshot = z.infer<typeof worldModelSnapshotSchema>;

export const inFlightCollisionSchema = z.strictObject({
  runId: z.string(),
  nodeId: z.string(),
  collidingPath: z.string(),
});
export type InFlightCollision = z.infer<typeof inFlightCollisionSchema>;

export const groundingReportSchema = z.strictObject({
  projectId: z.string().min(1),
  mode: z.enum(["greenfield", "brownfield"]),
  groundingTier: groundingTierSchema,
  degraded: z.boolean(),
  repowiseAvailable: z.boolean(),
  gitnexusAvailable: z.boolean(),
  astGrepAvailable: z.boolean(),
  detectedStacks: z.array(z.string()),
  entryPoints: z.array(z.string()),
  overlappingFeatures: z.array(z.string()),
  inFlightCollisions: z.array(inFlightCollisionSchema),
  slopFreeHits: z.array(z.string()),
  walkingSkeletonRequired: z.boolean(),
  inspectedFileCount: z.number().int().nonnegative(),
});
export type GroundingReport = z.infer<typeof groundingReportSchema>;

export const discoveryBriefStatusSchema = z.enum(["awaiting_approval", "approved", "superseded"]);
export type DiscoveryBriefStatus = z.infer<typeof discoveryBriefStatusSchema>;

export const screenSketchSectionSchema = z.strictObject({
  id: z.string().min(1),
  heading: z.string().min(1),
  purpose: z.string().min(1),
  components: z.array(z.string().min(1)),
  states: z.array(z.string().min(1)),
});
export type ScreenSketchSection = z.infer<typeof screenSketchSectionSchema>;

export const discoveryBriefCoreSchema = z.strictObject({
  title: z.string().min(1),
  problemStatement: z.string(),
  mode: projectModeSchema,
  routeKind: routeKindSchema,
  appetite: appetiteSpecSchema,
  noGos: z.array(z.string().min(1)),
  options: z.array(abcOptionSchema),
  selectedOptionId: abcOptionIdSchema.nullable().default(null),
  rollbackStrategy: z.string(),
  touchesUi: z.boolean(),
  sketchRelPath: z.string().min(1).nullable().default(null),
  walkingSkeletonRequired: z.boolean(),
  targetPaths: z.array(z.string().min(1)),
});
export type DiscoveryBriefCore = z.infer<typeof discoveryBriefCoreSchema>;

export const discoveryBriefDraftInputSchema = z.strictObject({
  ...discoveryBriefCoreSchema.shape,
  screens: z.array(screenSketchSectionSchema).default([]),
  briefId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  threadId: z.string().min(1).nullable().optional(),
  workspaceRoot: z.string().min(1).nullable().optional(),
  hostId: z.string().min(1).nullable().optional(),
});
export type DiscoveryBriefDraftInput = z.infer<typeof discoveryBriefDraftInputSchema>;

export const discoveryBriefRecordSchema = z.strictObject({
  ...discoveryBriefCoreSchema.shape,
  screens: z.array(screenSketchSectionSchema),
  briefId: z.string().min(1),
  projectId: z.string().min(1),
  threadId: z.string().min(1).nullable(),
  status: discoveryBriefStatusSchema,
  briefSha: sha256HexSchema,
  approvedBriefSha: sha256HexSchema.nullable(),
  handoffRunId: z.string().min(1).nullable(),
  workspaceRoot: z.string().min(1).nullable(),
  hostId: z.string().min(1).nullable(),
  briefRelPath: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type DiscoveryBriefRecord = z.infer<typeof discoveryBriefRecordSchema>;

export const approveDiscoveryBriefInputSchema = z.strictObject({
  briefId: z.string().min(1),
  selectedOptionId: abcOptionIdSchema.optional(),
  approvedBriefSha: sha256HexSchema,
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
});
export type ApproveDiscoveryBriefInput = z.infer<typeof approveDiscoveryBriefInputSchema>;

export const approveDiscoveryBriefOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1).nullable(),
  blockingReasons: z.array(z.string()),
  brief: discoveryBriefRecordSchema.nullable(),
  handoffRun: dagRunSummarySchema.nullable(),
  directiveText: z.string().nullable(),
});
export type ApproveDiscoveryBriefOutput = z.infer<typeof approveDiscoveryBriefOutputSchema>;

export const composerPrefsSchema = z.strictObject({
  participationMode: chatParticipationModeSchema,
  routeOverride: routeKindSchema.or(z.literal("auto")),
  qualityLoopMode: qualityLoopModeSchema,
  appetitePreset: appetitePresetSchema,
  dialogMode: dialogModeSchema.default("standard"),
  grillMeEnabled: z.boolean().default(false),
  ideasEnabled: z.boolean().default(false),
});
type ComposerPrefsSchemaOutput = z.infer<typeof composerPrefsSchema>;
export type ComposerPrefs = Omit<ComposerPrefsSchemaOutput, "dialogMode" | "grillMeEnabled" | "ideasEnabled"> & {
  dialogMode?: DialogMode;
  grillMeEnabled?: boolean;
  ideasEnabled?: boolean;
};

export const roleModelBindingSchema = z.strictObject({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().min(1),
  serviceTier: z.string().min(1).optional(),
});
export type RoleModelBinding = z.infer<typeof roleModelBindingSchema>;

export const freePoolGatewaySchema = z.strictObject({
  gatewayId: z.string().min(1),
  label: z.string().min(1),
  providerId: z.string().min(1).nullable().default(null),
  baseUrl: z.string().min(1).nullable().default(null),
  envCatalogKeyName: z.string().min(1).nullable().default(null),
  priority: z.number().int().positive(),
  enabled: z.boolean(),
  untrustedExternal: z.boolean(),
});
export type FreePoolGateway = z.infer<typeof freePoolGatewaySchema>;

export const worktreeIsolationModeSchema = z.enum(["managed-worktree", "shared-checkout"]);
export type WorktreeIsolationMode = z.infer<typeof worktreeIsolationModeSchema>;

export const gitBranchStrategySchema = z.enum(["feature-branch", "current-branch"]);
export type GitBranchStrategy = z.infer<typeof gitBranchStrategySchema>;

export const gitDeliveryTargetSchema = z.enum([
  "commit-only",
  "push-branch",
  "open-pr",
  "merge-to-main-and-push",
]);
export type GitDeliveryTarget = z.infer<typeof gitDeliveryTargetSchema>;

export const gitDeliverySettingsSchema = z.strictObject({
  worktreeIsolation: worktreeIsolationModeSchema.default("managed-worktree"),
  branchStrategy: gitBranchStrategySchema.default("feature-branch"),
  branchPrefix: z.string().min(1).max(32).default("feat/"),
  baseBranch: z.string().min(1).max(80).default("main"),
  autoCommit: z.boolean().default(true),
  deliveryTarget: gitDeliveryTargetSchema.default("open-pr"),
  prAutoComment: z.boolean().default(true),
  prDraft: z.boolean().default(false),
  autoCleanupWorktree: z.boolean().default(true),
  deleteBranchAfterMerge: z.boolean().default(true),
});
export type GitDeliverySettings = z.infer<typeof gitDeliverySettingsSchema>;

export const parentChatNotificationsModeSchema = z.enum(["errors-and-human", "all", "off"]);
export type ParentChatNotificationsMode = z.infer<typeof parentChatNotificationsModeSchema>;

export const orchestratorLanguageModeSchema = z.enum(["en", "ru", "auto"]);
export type OrchestratorLanguageMode = z.infer<typeof orchestratorLanguageModeSchema>;

export const orchestratorSettingsSchema = z.strictObject({
  roleModels: z.record(z.string().min(1), roleModelBindingSchema.nullable()),
  freePoolGateways: z.array(freePoolGatewaySchema),
  autoEscalateFailures: z.number().int().positive(),
  coderFixAttempts: z.number().int().min(0).max(10).optional(),
  fixerEscalationAttempts: z.number().int().min(0).max(10).optional(),
  parentChatNotifications: parentChatNotificationsModeSchema.optional(),
  parallelResearchEnabled: z.boolean().optional(),
  docsLanguage: orchestratorLanguageModeSchema.optional(),
  chatLanguage: orchestratorLanguageModeSchema.optional(),
  defaultQualityLoopMode: qualityLoopModeSchema,
  maxFixRoundsBlockers: z.number().int().positive(),
  maxFixRoundsZeroBug: z.number().int().positive(),
  maxParallelWorkers: z.number().int().positive(),
  maxActiveReviews: z.number().int().positive(),
  allowGreenAutoAdvance: z.boolean(),
  slopFreeZones: z.array(z.string().min(1)),
  nodeMemoryTokenCap: z.number().int().min(500).max(4500),
  nightlyDistillerEnabled: z.boolean(),
  nightReviewerModel: z.string().min(1).max(120).default("claude-haiku-5-5"),
  /** Sends requests and findings to Google to compare its answers with today's rules. */
  shadowDecisionsEnabled: z.boolean().default(false),
  repowiseUrl: z.string().min(1),
  gitnexusUrl: z.string().min(1),
  envCatalogBindings: z.array(z.string().min(1)),
  gitDelivery: gitDeliverySettingsSchema.optional(),
});
export type OrchestratorSettings = z.infer<typeof orchestratorSettingsSchema>;

export const pmWorkspaceTargetSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
});
export type PmWorkspaceTarget = z.infer<typeof pmWorkspaceTargetSchema>;

export const pmGetWorldModelInputSchema = pmWorkspaceTargetSchema;
export type PmGetWorldModelInput = PmWorkspaceTarget;

export const pmGetWorldModelOutputSchema = worldModelSnapshotSchema;
export type PmGetWorldModelOutput = WorldModelSnapshot;

export const pmGroundProjectInputSchema = z.strictObject({
  ...pmWorkspaceTargetSchema.shape,
  candidateTitle: z.string().min(1),
  candidateKeywords: z.array(z.string().min(1)).default([]),
  candidatePaths: z.array(z.string().min(1)).default([]),
  seedWorldModel: z.boolean().default(false),
});
export type PmGroundProjectInput = z.infer<typeof pmGroundProjectInputSchema>;

export const pmGroundProjectOutputSchema = groundingReportSchema;
export type PmGroundProjectOutput = GroundingReport;

export const pmSaveDiscoveryDraftInputSchema = discoveryBriefDraftInputSchema;
export type PmSaveDiscoveryDraftInput = DiscoveryBriefDraftInput;

export const pmSaveDiscoveryDraftOutputSchema = discoveryBriefRecordSchema;
export type PmSaveDiscoveryDraftOutput = DiscoveryBriefRecord;

export const pmRequestAbcChoiceInputSchema = z.strictObject({
  threadId: z.string().min(1),
  briefId: z.string().min(1),
});
export type PmRequestAbcChoiceInput = z.infer<typeof pmRequestAbcChoiceInputSchema>;

export const pmRequestAbcChoiceOutputSchema = z.strictObject({
  outcome: z.enum(["submitted", "cancelled", "not_found"]),
  selectedOptionId: abcOptionIdSchema.nullable(),
  brief: discoveryBriefRecordSchema.nullable(),
  approval: approveDiscoveryBriefOutputSchema.nullable(),
  cancelReason: z.string().nullable().default(null),
});
export type PmRequestAbcChoiceOutput = z.infer<typeof pmRequestAbcChoiceOutputSchema>;

export const pmApproveDiscoveryBriefInputSchema = approveDiscoveryBriefInputSchema;
export type PmApproveDiscoveryBriefInput = ApproveDiscoveryBriefInput;

export const pmApproveDiscoveryBriefOutputSchema = approveDiscoveryBriefOutputSchema;
export type PmApproveDiscoveryBriefOutput = ApproveDiscoveryBriefOutput;

export const pmListDiscoveryBriefsInputSchema = z.strictObject({
  projectId: z.string().min(1).optional(),
  status: discoveryBriefStatusSchema.optional(),
});
export type PmListDiscoveryBriefsInput = z.infer<typeof pmListDiscoveryBriefsInputSchema>;

export const pmListDiscoveryBriefsOutputSchema = z.array(discoveryBriefRecordSchema);
export type PmListDiscoveryBriefsOutput = z.infer<typeof pmListDiscoveryBriefsOutputSchema>;

export const pmGetComposerPrefsInputSchema = z.strictObject({
  threadId: z.string().min(1).nullable(),
});
export type PmGetComposerPrefsInput = z.infer<typeof pmGetComposerPrefsInputSchema>;

export const composerPrefsWireSchema = z.strictObject({
  ...composerPrefsSchema.shape,
  dialogMode: dialogModeSchema.optional(),
  grillMeEnabled: z.boolean().optional(),
  ideasEnabled: z.boolean().optional(),
});
export type ComposerPrefsWire = z.infer<typeof composerPrefsWireSchema>;

export const pmGetComposerPrefsOutputSchema = composerPrefsWireSchema;
export type PmGetComposerPrefsOutput = ComposerPrefs;

export const pmSetComposerPrefsInputSchema = z.strictObject({
  threadId: z.string().min(1).nullable(),
  prefs: composerPrefsSchema,
});
export type PmSetComposerPrefsInput = z.infer<typeof pmSetComposerPrefsInputSchema>;

export const pmSetComposerPrefsOutputSchema = composerPrefsWireSchema;
export type PmSetComposerPrefsOutput = ComposerPrefs;

export const envCatalogKeyStatusSchema = z.strictObject({
  present: z.boolean(),
  source: z.enum(["env-catalog", "unavailable"]),
});
export type EnvCatalogKeyStatusContract = z.infer<typeof envCatalogKeyStatusSchema>;

export const settingsGetInputSchema = z.null();
export type SettingsGetInput = z.infer<typeof settingsGetInputSchema>;

export const settingsGetOutputSchema = z.strictObject({
  ...orchestratorSettingsSchema.shape,
  envCatalogStatus: z.record(z.string().min(1), envCatalogKeyStatusSchema).default({}),
});
export type SettingsGetOutput = z.infer<typeof settingsGetOutputSchema>;

export const settingsUpdateInputSchema = orchestratorSettingsSchema;
export type SettingsUpdateInput = OrchestratorSettings;

export const settingsUpdateOutputSchema = orchestratorSettingsSchema;
export type SettingsUpdateOutput = OrchestratorSettings;

export const inspectRepoGroundingHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  maxFiles: z.number().int().positive().max(500).default(500),
  astGrepCandidates: z.array(z.string().min(1)).default([]),
  disableAstGrep: z.boolean().default(false),
});
export type InspectRepoGroundingHostInput = z.infer<typeof inspectRepoGroundingHostInputSchema>;

export const repoGroundingAdrFileSchema = z.strictObject({
  relPath: z.string().min(1),
  content: z.string(),
});
export type RepoGroundingAdrFile = z.infer<typeof repoGroundingAdrFileSchema>;

export const inspectRepoGroundingHostOutputSchema = z.strictObject({
  canonicalWorkspaceRoot: z.string(),
  hasSourceFiles: z.boolean(),
  hasPackageOrBuildManifest: z.boolean(),
  detectedStacks: z.array(z.string()),
  entryPoints: z.array(z.string()),
  symbols: z.array(z.string()),
  astGrepAvailable: z.boolean(),
  inspectedFileCount: z.number().int().nonnegative(),
  productMapMarkdown: z.string().nullable(),
  architectureMarkdown: z.string().nullable(),
  inFlightMarkdown: z.string().nullable(),
  adrFiles: z.array(repoGroundingAdrFileSchema),
  /** All decision records of the project; `adrFiles` leaves out the oldest of a long list. */
  adrCount: z.number().int().nonnegative().optional(),
  roadmapMarkdown: z.string().nullable().default(null),
  ideasMarkdown: z.string().nullable().default(null),
  rulesMarkdown: z.string().nullable().default(null),
  projectLocalSkills: z.array(z.string()).default([]),
  packageJsonRaw: z.string().nullable().default(null),
  aiFactoryDescriptionMarkdown: z.string().nullable().default(null),
  aiFactoryArchitectureMarkdown: z.string().nullable().default(null),
  aiFactoryRoadmapMarkdown: z.string().nullable().default(null),
});
export type InspectRepoGroundingHostOutput = z.infer<typeof inspectRepoGroundingHostOutputSchema>;

const rulesCommitSchema = z.string().regex(/^[0-9a-f]{7,64}$/i).optional();
export const inspectProjectRulesHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  /** Compare from here instead of the commit the text was last compared with. */
  since: rulesCommitSchema,
  /** Read the text and the project as of this commit instead of the folder. */
  commit: rulesCommitSchema,
});
export type InspectProjectRulesHostInput = z.infer<typeof inspectProjectRulesHostInputSchema>;

/** How AGENTS.md of a project stands: its size, and what git knows that the text does not. */
export const inspectProjectRulesHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  exists: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  byteCount: z.number().int().nonnegative(),
  overLimit: z.boolean(),
  comparedWith: z.string().nullable(),
  goneButNamed: z.array(z.string()),
  newFolders: z.array(z.string()),
});
export type InspectProjectRulesHostOutput = z.infer<typeof inspectProjectRulesHostOutputSchema>;


export const targetArchitecturePatternSchema = z.enum([
  "structured-modules",
  "feature-sliced",
  "clean-hexagonal",
  "modular-monolith",
  "keep-existing",
]);
export type TargetArchitecturePattern = z.infer<typeof targetArchitecturePatternSchema>;

export const roadmapMilestoneSummarySchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["done", "in_progress", "pending"]),
  rawLine: z.string().min(1),
});
export type RoadmapMilestoneSummary = z.infer<typeof roadmapMilestoneSummarySchema>;

export const ideaEntrySummarySchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["backlog", "promoted", "archived"]),
  createdAt: z.string().min(1).optional(),
});
export type IdeaEntrySummary = z.infer<typeof ideaEntrySummarySchema>;

export const pmWikiPathsSchema = z.strictObject({
  productMap: z.string().min(1),
  architecture: z.string().min(1),
  roadmap: z.string().min(1),
  ideas: z.string().min(1),
  inFlight: z.string().min(1),
});
export type PmWikiPaths = z.infer<typeof pmWikiPathsSchema>;

export const pmGetProjectPassportInputSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
});
export type PmGetProjectPassportInput = z.infer<typeof pmGetProjectPassportInputSchema>;

export const pmGetProjectPassportOutputSchema = z.strictObject({
  projectId: z.string().min(1),
  connected: z.boolean(),
  onboarded: z.boolean().optional(),
  mode: z.enum(["greenfield", "brownfield", "unknown"]),
  workspaceRoot: z.string().nullable(),
  hostId: z.string().nullable(),
  detectedStacks: z.array(z.string()),
  entryPoints: z.array(z.string()),
  productSummary: z.string(),
  architectureSummary: z.string(),
  targetArchitecture: z.string().nullable(),
  noGos: z.array(z.string()),
  adrCount: z.number().int().nonnegative(),
  roadmapMilestones: z.array(roadmapMilestoneSummarySchema),
  ideasCount: z.number().int().nonnegative(),
  hasAiFactory: z.boolean(),
  wikiPaths: pmWikiPathsSchema,
});
export type PmGetProjectPassportOutput = z.infer<typeof pmGetProjectPassportOutputSchema>;

export const pmOnboardProjectInputSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
  productTitle: z.string().min(1).optional(),
  primaryGoal: z.string().min(1),
  targetArchitecture: targetArchitecturePatternSchema.optional(),
  stranglerRules: z.array(z.string().min(1)).optional(),
  noGos: z.array(z.string().min(1)).optional(),
  importAiFactory: z.boolean().default(true),
  initialMilestones: z.array(z.string().min(1)).optional(),
});
export type PmOnboardProjectInput = z.infer<typeof pmOnboardProjectInputSchema>;

/** What the project setup found about AGENTS.md. The setup itself never writes that file. */
export const pmAgentsFileStateSchema = z.strictObject({
  state: z.enum(["missing", "present", "unknown"]),
  lineCount: z.number().int().nonnegative(),
  overLimit: z.boolean(),
  goneButNamed: z.array(z.string()),
  newFolders: z.array(z.string()),
  nextStep: z.string(),
});
export type PmAgentsFileState = z.infer<typeof pmAgentsFileStateSchema>;

export const pmOnboardProjectOutputSchema = z.strictObject({
  ok: z.boolean(),
  mode: z.enum(["greenfield", "brownfield"]),
  importedFromAiFactory: z.boolean(),
  workspaceRoot: z.string(),
  hostId: z.string(),
  writtenFiles: z.array(z.string()),
  /** Notes that were there before and were left as they are. */
  keptFiles: z.array(z.string()),
  /** What was asked for and what a kept note does not say. */
  notApplied: z.array(z.string()),
  agentsFile: pmAgentsFileStateSchema,
  passport: pmGetProjectPassportOutputSchema,
});
export type PmOnboardProjectOutput = z.infer<typeof pmOnboardProjectOutputSchema>;

export const pmSaveIdeaOrMilestoneInputSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
  kind: z.enum(["idea", "milestone"]),
  title: z.string().min(1),
  summary: z.string().optional(),
  status: z.enum(["backlog", "pending", "in_progress", "done"]).optional(),
});
export type PmSaveIdeaOrMilestoneInput = z.infer<typeof pmSaveIdeaOrMilestoneInputSchema>;

export const pmSaveIdeaOrMilestoneOutputSchema = z.strictObject({
  ok: z.boolean(),
  kind: z.enum(["idea", "milestone"]),
  relPath: z.string().min(1),
  totalCount: z.number().int().nonnegative(),
});
export type PmSaveIdeaOrMilestoneOutput = z.infer<typeof pmSaveIdeaOrMilestoneOutputSchema>;

/** The reason a write is refused when a page is no longer what the caller had seen. */
export const PAGES_CHANGED = "pages_changed";
/** How often a caller reads, makes and writes the pages anew before it gives up. */
export const PAGE_WRITE_ATTEMPTS = 3;

export const pmPlanningArtifactFileInputSchema = z.strictObject({
  relPath: z.string().min(1),
  content: z.string(),
  /** The text this content was made from, null for no file. A page that is different by now is not replaced. */
  basedOn: z.string().nullable().optional(),
});
export type PmPlanningArtifactFileInput = z.infer<typeof pmPlanningArtifactFileInputSchema>;

export const writePmPlanningArtifactsHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  files: z.array(pmPlanningArtifactFileInputSchema).min(1),
});
export type WritePmPlanningArtifactsHostInput = z.infer<typeof writePmPlanningArtifactsHostInputSchema>;

export const writtenPmPlanningArtifactSchema = z.strictObject({
  relPath: z.string().min(1),
  gitBlobSha1: gitBlobShaSchema,
  contentSha256: sha256HexSchema,
});
export type WrittenPmPlanningArtifact = z.infer<typeof writtenPmPlanningArtifactSchema>;

export const writePmPlanningArtifactsHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1).nullable().default(null),
  canonicalWorkspaceRoot: z.string().nullable().default(null),
  writtenFiles: z.array(writtenPmPlanningArtifactSchema).default([]),
});
export type WritePmPlanningArtifactsHostOutput = z.infer<typeof writePmPlanningArtifactsHostOutputSchema>;
