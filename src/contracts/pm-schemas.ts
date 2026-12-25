/** The settings of the owner, the composer of a chat and what the screens ask about them. */
import { z } from "zod";
import { routeKindSchema } from "./common-schemas";
import { projectCheckKindSchema } from "./project-checks-schemas";
import { sectionSchema } from "./section-schemas";
import type { V2AgentRole } from "./v2-schemas";

export const qualityLoopModeSchema = z.enum(["blockers-only", "zero-bug-hunt"]);

export type QualityLoopMode = z.infer<typeof qualityLoopModeSchema>;

export const chatParticipationModeSchema = z.enum(["pm-and-graph", "on-demand", "plain-chat"]);

export type ChatParticipationMode = z.infer<typeof chatParticipationModeSchema>;

export const dialogModeSchema = z.enum(["standard", "grill-me", "brainstorm", "roadmap"]);

export type DialogMode = z.infer<typeof dialogModeSchema>;

export const appetitePresetSchema = z.enum(["small", "medium", "large"]);

export type AppetitePreset = z.infer<typeof appetitePresetSchema>;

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

/**
 * The roles that have a model of their own in the settings. The same names as `v2AgentRoleSchema`, written here because
 * the schemas of v2 read this file.
 */
export const modelRoleSchema = z.enum(["planner", "coder", "critic", "fixer-strong"] as const satisfies readonly V2AgentRole[]);

export type ModelRole = z.infer<typeof modelRoleSchema>;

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

export const orchestratorLanguageModeSchema = z.enum(["en", "ru", "auto"]);

export type OrchestratorLanguageMode = z.infer<typeof orchestratorLanguageModeSchema>;

/** How the talk names technical things: as they are, both ways, or in everyday words. */
export const technicalTermsSchema = z.enum(["keep", "mixed", "translate"]);

/** How often one kind of repair is tried before somebody else decides. The limit of the review rounds holds above it. */
const repairAttemptsSchema = z.number().int().min(0).max(10);

/**
 * What holds for a run: the model of every role (null: the program picks), the delivery, and one budget for each kind of
 * repair. Beside them only how the chat talks. Older records hold more; `SettingsService` reads them.
 */
export const orchestratorSettingsSchema = z.strictObject({
  roleModels: z.record(modelRoleSchema, roleModelBindingSchema.nullable()),
  gitDelivery: gitDeliverySettingsSchema,
  /** A v1 opt-out still requires the owner's approval before Git delivery. */
  allowGreenAutoAdvance: z.boolean().optional(),
  /** A build or test that fails, in the chat of its coder, for each slice. */
  buildFixAttempts: repairAttemptsSchema,
  /** Defects the reviewer found, repaired by their authors. */
  reviewFixAttempts: repairAttemptsSchema,
  /** What is left after that, for the stronger model. */
  strongFixAttempts: repairAttemptsSchema,
  docsLanguage: orchestratorLanguageModeSchema.optional(),
  chatLanguage: orchestratorLanguageModeSchema.optional(),
  technicalTerms: technicalTermsSchema.optional(),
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

export const settingsGetInputSchema = z.null();

export type SettingsGetInput = z.infer<typeof settingsGetInputSchema>;

export const settingsGetOutputSchema = orchestratorSettingsSchema;

export type SettingsGetOutput = OrchestratorSettings;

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
  roleModels: z.partialRecord(modelRoleSchema, roleModelBindingSchema.nullable()).optional(),
  /** Field by field. */
  gitDelivery: changesOf(gitDeliverySettingsSchema.shape).optional(),
});

export type SettingsUpdateInput = z.infer<typeof settingsUpdateInputSchema>;

/** What may differ from section to section. The rest belongs to the owner or to the machine, whatever the project. */
export const projectSettingsChangesSchema = settingsUpdateInputSchema.pick({
  roleModels: true, gitDelivery: true, allowGreenAutoAdvance: true, buildFixAttempts: true, reviewFixAttempts: true, strongFixAttempts: true,
  docsLanguage: true, chatLanguage: true, technicalTerms: true,
});

export type ProjectSettingsChanges = z.infer<typeof projectSettingsChangesSchema>;

/** Only what differs is kept, so a change of the common settings still reaches everything the section left alone. */
export const projectSettingsSchema = z.strictObject({
  /** False: the common settings hold. The section's own ones are kept for the next time. */
  isOwn: z.boolean(),
  changes: projectSettingsChangesSchema,
  /** Where a mistake costs most, as a setup of an older version marked it. Kept, and no part of v2 reads it. */
  carefulPaths: z.array(z.string().min(1)).default([]),
});

export type ProjectSettings = z.infer<typeof projectSettingsSchema>;

export const projectSettingsGetInputSchema = pmWorkspaceTargetSchema;

/** The one way to change what holds in a section. */
export const projectSettingsUpdateInputSchema = z.strictObject({
  section: sectionSchema,
  isOwn: z.boolean().optional(),
  /** Put on top of what the section has already. */
  changes: projectSettingsChangesSchema.optional(),
  /** Forgets everything the section had of its own, also what an older version marked. */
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
