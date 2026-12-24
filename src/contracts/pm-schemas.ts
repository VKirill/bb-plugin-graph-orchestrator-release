import { aiFactoryConfigSchema } from "./ai-factory-config";
import { carefulPlacesSchema, coveredPathSchema } from "./careful-places-schemas";
import { architectureDecisionSchema, architectureRulesSchema, checkArchitectureHostOutputSchema } from "./architecture-schemas";
import { z } from "zod";
import { ownerWordsSchema, parallelWorkersSchema } from "./limits";
import { projectModeSchema, routeKindSchema } from "./common-schemas";
import { ownChecksFileSchema, projectCheckKindSchema } from "./project-checks-schemas";
import {
  cardChangeSchema, cardFindingsSchema, cardRefusalSchema, cardRuleDetailSchema, cardRuleKindSchema, cardRuleTextSchema, MOST_CHARS_OF_RULES, projectCardSchema,
} from "./project-card-schemas";
import { sectionPlaceSchema, sectionSchema } from "./section-schemas";

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const gitBlobShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** What grounding did, not which tools are at hand: it lists files and reads notes, and asks no code index. */
export const groundingTierSchema = z.enum([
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
  /** No code index was asked about the request. */
  degraded: z.boolean(),
  /** In plain words what was looked at and what was not. */
  checked: z.string().min(1),
  /** These answer. Whether they know this project was not asked. */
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
  /** Why the project could not be read. The other fields say nothing about it then. */
  problem: z.string().min(1).optional(),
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
  /** Set by the program from the ID of the brief. What a draft says here is not used. */
  sketchRelPath: z.string().min(1).nullable().default(null),
  walkingSkeletonRequired: z.boolean(),
  targetPaths: z.array(z.string().min(1)),
  ownerWords: ownerWordsSchema.optional(),
});
export type DiscoveryBriefCore = z.infer<typeof discoveryBriefCoreSchema>;

export const discoveryBriefDraftInputSchema = z.strictObject({
  ...discoveryBriefCoreSchema.shape,
  screens: z.array(screenSketchSectionSchema).default([]),
  /** Also the name of the folder that holds the files of the brief, so it has no separators. */
  briefId: z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).optional(),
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
  /** The owner has approved, but the files and the message of the approval are still to come. Gone when they are done. */
  approvalUnfinished: z.literal(true).optional(),
  /** The owner wants a run from this approval and there is none yet. It waits for the owner like an open proposal. */
  startPending: z.literal(true).optional(),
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
  /** Whether a run is to follow. False takes back an earlier wish; left out, nothing changes. */
  start: z.boolean().optional(),
});
export type ApproveDiscoveryBriefInput = z.infer<typeof approveDiscoveryBriefInputSchema>;

export const approveDiscoveryBriefOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1).nullable(),
  blockingReasons: z.array(z.string()),
  brief: discoveryBriefRecordSchema.nullable(),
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

/** How the talk names technical things: as they are, both ways, or in everyday words. */
export const technicalTermsSchema = z.enum(["keep", "mixed", "translate"]);

export const orchestratorSettingsSchema = z.strictObject({
  roleModels: z.record(z.string().min(1), roleModelBindingSchema.nullable()),
  autoEscalateFailures: z.number().int().positive(),
  coderFixAttempts: z.number().int().min(0).max(10).optional(),
  fixerEscalationAttempts: z.number().int().min(0).max(10).optional(),
  parentChatNotifications: parentChatNotificationsModeSchema.optional(),
  parallelResearchEnabled: z.boolean().optional(),
  docsLanguage: orchestratorLanguageModeSchema.optional(),
  chatLanguage: orchestratorLanguageModeSchema.optional(),
  technicalTerms: technicalTermsSchema.optional(),
  defaultQualityLoopMode: qualityLoopModeSchema,
  maxParallelWorkers: parallelWorkersSchema,
  allowGreenAutoAdvance: z.boolean(),
  slopFreeZones: z.array(z.string().min(1)),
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

type WithoutDefault<T> = T extends z.ZodDefault<infer Inner> ? Inner : T;

/**
 * Any part of a shape. The defaults are taken out: Zod fills them in for a field that was left out, and a change of one
 * setting would then set others back.
 */
function changesOf<Shape extends Record<string, z.ZodType>>(shape: Shape) {
  return z.strictObject(Object.fromEntries(Object.entries(shape).map(([name, field]) =>
    [name, (field instanceof z.ZodDefault ? field.unwrap() as z.ZodType : field).optional()],
  )) as { [Name in keyof Shape]: z.ZodOptional<WithoutDefault<Shape[Name]> & z.ZodType> });
}

/** Only what is to change. Everything else keeps the value it has by then, also when this screen has not seen it. */
export const settingsUpdateInputSchema = z.strictObject({
  ...changesOf(orchestratorSettingsSchema.shape).shape,
  /** Role by role: the others stay. */
  roleModels: orchestratorSettingsSchema.shape.roleModels.optional(),
  /** Field by field. */
  gitDelivery: changesOf(gitDeliverySettingsSchema.shape).optional(),
});
export type SettingsUpdateInput = z.infer<typeof settingsUpdateInputSchema>;

/** What may differ from section to section. The rest belongs to the owner or to the machine, whatever the project. */
export const projectSettingsChangesSchema = settingsUpdateInputSchema.pick({
  roleModels: true, gitDelivery: true, slopFreeZones: true, docsLanguage: true, chatLanguage: true, technicalTerms: true, parallelResearchEnabled: true,
  maxParallelWorkers: true, defaultQualityLoopMode: true,
  allowGreenAutoAdvance: true, autoEscalateFailures: true, coderFixAttempts: true, fixerEscalationAttempts: true,
});
export type ProjectSettingsChanges = z.infer<typeof projectSettingsChangesSchema>;

/** Only what differs is kept, so a change of the common settings still reaches everything the section left alone. */
export const projectSettingsSchema = z.strictObject({
  /** False: the common settings hold. The section's own ones are kept for the next time. */
  isOwn: z.boolean(),
  changes: projectSettingsChangesSchema,
  /** Where a mistake costs most, as a setup marked it. A fact about the folder and no preference: it holds whatever `isOwn` says. */
  carefulPaths: z.array(z.string().min(1)).default([]),
});
export type ProjectSettings = z.infer<typeof projectSettingsSchema>;

export const projectSettingsGetInputSchema = pmWorkspaceTargetSchema;
/** The one way to change what holds in a section, for the screens and for the setup. */
export const projectSettingsUpdateInputSchema = z.strictObject({
  section: sectionSchema,
  isOwn: z.boolean().optional(),
  /** Put on top of what the section has already. */
  changes: projectSettingsChangesSchema.optional(),
  /** Put behind those marked already. */
  carefulPaths: z.array(z.string().min(1)).min(1).optional(),
  /** Forgets everything the section had of its own, the marked places too. */
  reset: z.literal(true).optional(),
});
export type ProjectSettingsUpdateInput = z.infer<typeof projectSettingsUpdateInputSchema>;
export const projectSettingsOutputSchema = z.strictObject({
  ...projectSettingsSchema.shape,
  /** What holds here right now. */
  settings: orchestratorSettingsSchema,
  /** Null when nobody could say which folder is meant. Nothing can be changed then. */
  section: sectionSchema.nullable(),
  /** These were made before v1.22.0 for the whole project of BB. They hold until the section gets its own. */
  isOfWholeProject: z.boolean(),
});
export type ProjectSettingsOutput = z.infer<typeof projectSettingsOutputSchema>;

/** Which model really answers for every role on a machine: what was chosen, and what the program picks for the open ones. */
export const modelsInUseInputSchema = z.strictObject({
  /** Null for the machine BB takes by itself. */
  hostId: z.string().min(1).nullable(),
  roleModels: orchestratorSettingsSchema.shape.roleModels,
});
/** A role that is still null is left to BB. */
export const modelsInUseOutputSchema = orchestratorSettingsSchema.shape.roleModels;

/** A change of the common settings, as a screen sends it. */
export const settingsUpdateCallSchema = settingsUpdateInputSchema.extend({
  /** The section in which they were shown as what holds there. It may have its own by now, and then nothing is changed. */
  shownIn: sectionSchema.optional(),
});
export const settingsUpdateOutputSchema = z.union([
  orchestratorSettingsSchema, z.strictObject({ ok: z.literal(false), reasonCode: z.literal("own_settings_hold") }),
]);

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

export const FOR_OWNER_FILE = ".orchestrator/for-owner.json";

/** One No-Go in both wordings, so that no agent is held by a rule the owner has not read. */
export const agreedNoGoSchema = z.strictObject({
  text: cardRuleTextSchema.describe("As the owner reads it: their language, everyday words"),
  kind: cardRuleKindSchema.describe("never: agents do not do it. ask_first: only after a yes of the owner"),
  forAgents: cardRuleDetailSchema.describe("The same in the words of the code: files, settings, commands. For an entry of the product map its text as it stands there"),
});
export type AgreedNoGo = z.infer<typeof agreedNoGoSchema>;
const forOwnerShape = {
  goal: z.string().trim().min(1).max(400),
  architecture: z.string().trim().min(1).max(500),
};
/** What the owner agreed to, in the words they read. The notes for agents say it in English and in more detail. */
export const forOwnerSchema = z.strictObject({
  ...forOwnerShape,
  /** Before v1.23.0 only the text for the owner was kept. */
  noGos: z.array(z.union([agreedNoGoSchema, cardRuleTextSchema])).max(15),
});
export type ForOwner = z.infer<typeof forOwnerSchema>;

/** What is written about a project in one folder. */
export const projectNotesSchema = z.strictObject({
  productMapMarkdown: z.string().nullable(),
  architectureMarkdown: z.string().nullable(),
  adrFiles: z.array(repoGroundingAdrFileSchema),
  /** All decision records of the project; `adrFiles` leaves out the oldest of a long list. */
  adrCount: z.number().int().nonnegative().optional(),
  roadmapMarkdown: z.string().nullable().default(null),
  ideasMarkdown: z.string().nullable().default(null),
  rulesMarkdown: z.string().nullable().default(null),
  aiFactoryDescriptionMarkdown: z.string().nullable().default(null),
  aiFactoryArchitectureMarkdown: z.string().nullable().default(null),
  aiFactoryRoadmapMarkdown: z.string().nullable().default(null),
  aiFactoryConfig: aiFactoryConfigSchema.nullable().default(null),
  /** Rules that stand in the files of AI Factory. Beside them this plugin writes no page of its own. */
  aiFactoryRules: z.array(z.strictObject({ file: z.string().min(1), markdown: z.string() })).default([]),
  /** The rules of the architecture as they are in the file, so that a setup replaces only what it has seen. */
  architectureRulesText: z.string().nullable().default(null),
  forOwner: forOwnerSchema.nullable().default(null),
});
export type ProjectNotes = z.infer<typeof projectNotesSchema>;

export const notesAboveSchema = z.strictObject({
  /** The top folder of the repository. */
  folder: z.string().min(1),
  /** From the section up to there, such as "../../". */
  way: z.string().regex(/^(?:\.\.\/)+$/),
  notes: projectNotesSchema,
});
export type NotesAbove = z.infer<typeof notesAboveSchema>;

export const inspectRepoGroundingHostOutputSchema = z.strictObject({
  /** Why the folder could not be read. Everything else is empty then and says nothing about the project. */
  unavailable: z.string().min(1).optional(),
  canonicalWorkspaceRoot: z.string(),
  /** Whose settings and memory hold here. Null when the folder could not be read. */
  section: sectionPlaceSchema.nullable().default(null),
  hasSourceFiles: z.boolean(),
  hasPackageOrBuildManifest: z.boolean(),
  detectedStacks: z.array(z.string()),
  entryPoints: z.array(z.string()),
  symbols: z.array(z.string()),
  astGrepAvailable: z.boolean(),
  inspectedFileCount: z.number().int().nonnegative(),
  /** Only what lies in this very folder: whoever writes needs exactly that. What holds here says `notesThatHold`. */
  ...projectNotesSchema.shape,
  inFlightMarkdown: z.string().nullable(),
  packageJsonRaw: z.string().nullable().default(null),
  /** In this folder or above it in the same repository: agents read it from there too. */
  hasAgentsFile: z.boolean().default(false),
  /** Set when the folder lies inside a repository. */
  above: notesAboveSchema.nullable().default(null),
  /** Repositories below a folder that git itself does not know, as far as two levels down. */
  repositoriesInside: z.array(z.string().min(1)).default([]),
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

/** An idea as the list of things to do shows it. */
export const projectIdeaSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  /** Empty when nobody wrote more than the title. */
  summary: z.string(),
  status: ideaEntrySummarySchema.shape.status,
});
export type ProjectIdea = z.infer<typeof projectIdeaSchema>;

export const pmWikiPathsSchema = z.strictObject({
  productMap: z.string().min(1),
  architecture: z.string().min(1),
  roadmap: z.string().min(1),
  ideas: z.string().min(1),
  inFlight: z.string().min(1),
});
export type PmWikiPaths = z.infer<typeof pmWikiPathsSchema>;

const OTHER_FOLDER = "Only for another folder than the one of this chat";
export const pmGetProjectPassportInputSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional().describe(OTHER_FOLDER),
  hostId: z.string().min(1).optional(),
});
export type PmGetProjectPassportInput = z.infer<typeof pmGetProjectPassportInputSchema>;

/** What a run can rely on here. Said at the setup, not only in the notes of the judge. */
export const projectReadinessSchema = z.strictObject({
  isUnderGit: z.boolean(),
  hasCommits: z.boolean(),
  /** By what this machine knows of the server; nobody was asked over the network. */
  isMainBranchOnServer: z.boolean().default(false),
  /** Commands the program runs by itself after every change. */
  checks: z.array(z.strictObject({
    name: z.string().min(1),
    kind: projectCheckKindSchema,
    /** Relative to the project, "." for its top. */
    folder: z.string().min(1),
    command: z.string().min(1),
    /** The file that declares it. */
    source: z.string().min(1),
  })),
  /** What is declared and will not run, each with its reason. */
  notChecked: z.array(z.string()),
});
export type ProjectReadiness = z.infer<typeof projectReadinessSchema>;

/** The architecture the project strives for, and where it is written. */
export const projectStructureSummarySchema = z.strictObject({ name: z.string().min(1), file: z.string().min(1) });
export type ProjectStructureSummary = z.infer<typeof projectStructureSummarySchema>;

/** A step of the setup. What each of them means is in pm-room/models/setup-steps.ts. */
export const setupStepIdSchema = z.enum(["known", "saved", "layout", "checks", "rules", "careful", "map", "server"]);
export type SetupStepId = z.infer<typeof setupStepIdSchema>;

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
  noGos: z.array(z.string()),
  adrCount: z.number().int().nonnegative(),
  roadmapMilestones: z.array(roadmapMilestoneSummarySchema),
  ideasCount: z.number().int().nonnegative(),
  ideas: z.array(projectIdeaSchema).default([]),
  hasAiFactory: z.boolean(),
  wikiPaths: pmWikiPathsSchema,
  /** Null when the project was not read, or by a machine that does not know the question yet. */
  readiness: projectReadinessSchema.nullable().default(null),
  /** Null when nobody has described the layout of the code. */
  structure: projectStructureSummarySchema.nullable().default(null),
  /** Null for a project that was set up before v1.20.0. */
  forOwner: forOwnerSchema.nullable().default(null),
  /** Paths where the program checks harder in this project, beyond those every project has. */
  carefulPaths: z.array(z.string().min(1)).default([]),
  /** The same, marked at the top of the repository: `paths` read from this folder and name files in it. Null when there are none. */
  carefulAbove: z.strictObject({ folder: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }).nullable().default(null),
  /** How to talk and write in this folder. Null when nobody could say which settings hold there. */
  languages: z.strictObject({ chatLanguage: orchestratorLanguageModeSchema, docsLanguage: orchestratorLanguageModeSchema, technicalTerms: technicalTermsSchema }).nullable().default(null),
  /** The program holds the layout of the code: its rules are there and can be read. */
  hasLayoutRules: z.boolean().default(false),
  /** AGENTS.md, in the folder or above it in the same repository. */
  hasAgentsFile: z.boolean().default(false),
  /** Steps of the setup the owner does not need here. */
  setupAside: z.array(setupStepIdSchema).default([]),
  /** The top of the repository when goal, rules or layout come from there, because this folder has none of its own. */
  inheritedFrom: z.string().min(1).nullable().default(null),
  /** Repositories below a folder that is none itself. With several of them it is a shelf and no project. */
  projectsInside: z.array(z.string().min(1)).default([]),
  /** Null when the project was not read. In a folder that takes its notes from above it is the card of that program. */
  card: projectCardSchema.nullable().default(null),
  /** Why the project is not connected. */
  problem: z.string().min(1).optional(),
});
export type PmGetProjectPassportOutput = z.infer<typeof pmGetProjectPassportOutputSchema>;

/** Only the owner decides which steps a project does without. */
export const pmPutSetupStepAsideInputSchema = z.strictObject({
  ...pmWorkspaceTargetSchema.shape,
  step: setupStepIdSchema,
  /** False takes it back. */
  isAside: z.boolean(),
});
export type PmPutSetupStepAsideInput = z.infer<typeof pmPutSetupStepAsideInputSchema>;
export const pmChangeProjectCardInputSchema = z.strictObject({ ...pmWorkspaceTargetSchema.shape, change: cardChangeSchema });
export type PmChangeProjectCardInput = z.infer<typeof pmChangeProjectCardInputSchema>;
export const pmChangeProjectCardOutputSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), card: projectCardSchema }),
  z.strictObject({ ok: z.literal(false), ...cardRefusalSchema.shape }),
]);
export type PmChangeProjectCardOutput = z.infer<typeof pmChangeProjectCardOutputSchema>;

/** For agents. What it brings holds only as far as the program finds the owner's words for it. */
export const pmNoteOnProjectCardInputSchema = z.strictObject({ ...pmWorkspaceTargetSchema.shape, ...cardFindingsSchema.shape });
export type PmNoteOnProjectCardInput = z.infer<typeof pmNoteOnProjectCardInputSchema>;
export const pmNoteOnProjectCardOutputSchema = z.strictObject({
  /** What came onto the card or changed there, in the words of the card. */
  noted: z.array(z.string().min(1)),
  /** Rules that wait for the owner on the tab «Проект». */
  proposed: z.array(z.string().min(1)),
  notNoted: z.array(z.strictObject({ what: z.string().min(1), ...cardRefusalSchema.shape })),
  card: projectCardSchema.nullable(),
});
export type PmNoteOnProjectCardOutput = z.infer<typeof pmNoteOnProjectCardOutputSchema>;

export const pmPutSetupStepAsideOutputSchema = z.strictObject({ setupAside: z.array(setupStepIdSchema) });
export type PmPutSetupStepAsideOutput = z.infer<typeof pmPutSetupStepAsideOutputSchema>;

export const pmOnboardProjectInputSchema = z.strictObject({
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  sectionFolderId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional().describe(OTHER_FOLDER),
  hostId: z.string().min(1).optional(),
  productTitle: z.string().min(1).optional(),
  primaryGoal: z.string().min(1),
  noGos: z.array(agreedNoGoSchema).max(15).refine(
    (noGos) => noGos.reduce((sum, { text, forAgents }) => sum + text.length + forAgents.length, 0) <= MOST_CHARS_OF_RULES,
    "are too long together: every agent gets all of them whole. At most " + String(MOST_CHARS_OF_RULES) + " characters, so say them shorter or join some",
  ).optional().describe("What agents do not do here, as the summary shows it. With the owner's consent these become the rules on the card of the project"),
  importAiFactory: z.boolean().default(true),
  initialMilestones: z.array(z.string().min(1)).optional(),
  /** Only after the owner's yes: the rules the program holds from now on, and why this architecture. */
  architecture: z.strictObject({ rules: architectureRulesSchema, decision: architectureDecisionSchema.optional() }).optional(),
  carefulPlaces: carefulPlacesSchema.optional().describe(
    "Where a mistake costs most, as the owner chose it, with the files it means. A change there counts as risky and runs extra security checks in review. " +
      "The preview says which files each path covers; a path without a file is refused. Leave it out while the folder has no code",
  ),
  forOwner: z.strictObject(forOwnerShape).optional().describe(
    "Only after the owner's yes: goal and architecture as they read them in the summary, in their language and everyday words. The project page shows this instead of the notes for agents, and from then on noGos are rules of the owner",
  ),
  checks: ownChecksFileSchema.optional().describe(
    "Only for checks no file of the project declares: written whole to .orchestrator/checks.json, so name those it already holds too. " +
      "A project with code is not connected while nothing in it can be run to check a change. Each command only reads and is run without a shell",
  ),
  /** Writes nothing and says what would be written, which checks the project has and how many places break the rules today. */
  preview: z.boolean().default(false),
  ownNotes: z.literal(true).optional().describe(
    "Only when the preview named notesAbove and the owner wants this folder to have a goal, rules and a layout of its own beside those",
  ),
}).refine(({ architecture, preview }) => preview || architecture === undefined || architecture.decision !== undefined, {
  path: ["architecture", "decision"], message: "is needed to write: what the owner chose, why, what it costs and what was rejected. Only a preview goes without it",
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
  /** With `preview` the files that would be written. */
  writtenFiles: z.array(z.string()),
  preview: z.boolean(),
  /** The top of the repository when its notes hold here so far. What this call writes goes before them in this folder. */
  notesAbove: z.string().min(1).nullable(),
  /** What the rules say about the code as it is. Null when no rules were given. */
  architecture: checkArchitectureHostOutputSchema.nullable(),
  /** The careful places of this call with the files they cover. */
  carefulPlaces: z.array(z.strictObject({ words: z.string().min(1), paths: z.array(coveredPathSchema) })),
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
