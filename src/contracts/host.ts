import { checkArchitectureHostInputSchema, checkArchitectureHostOutputSchema } from "./architecture-schemas";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  computeIdentityManifestShaHostInputSchema,
  computeIdentityManifestShaHostOutputSchema,
  writeEvolveBlockSkillHostInputSchema,
  writeEvolveBlockSkillHostOutputSchema,
} from "./distiller-schemas";
import {
  probeWorkerProcessHostInputSchema,
  probeWorkerProcessHostOutputSchema,
  runZeroLeakWorkerHostInputSchema,
  runZeroLeakWorkerHostOutputSchema,
} from "./execution-schemas";
import {
  computeGitBlobShasHostInputSchema,
  computeGitBlobShasHostOutputSchema,
  readWikiDirectoryHostInputSchema,
  readWikiDirectoryHostOutputSchema,
  writeWikiPageHostInputSchema,
  writeWikiPageHostOutputSchema,
} from "./memory-schemas";
import {
  inspectProjectRulesHostInputSchema,
  inspectProjectRulesHostOutputSchema,
  inspectRepoGroundingHostInputSchema,
  inspectRepoGroundingHostOutputSchema,
  writePmPlanningArtifactsHostInputSchema,
  writePmPlanningArtifactsHostOutputSchema,
} from "./pm-schemas";
import { inspectCarefulPathsHostInputSchema, inspectCarefulPathsHostOutputSchema } from "./careful-places-schemas";
import { inspectProjectChecksHostInputSchema, inspectProjectChecksHostOutputSchema } from "./project-checks-schemas";
import {
  findConnectedHostInputSchema, findConnectedHostOutputSchema, locateSectionsHostInputSchema, locateSectionsHostOutputSchema,
} from "./section-schemas";
import {
  createRunWorkspaceHostInputSchema,
  createRunWorkspaceHostOutputSchema,
  inspectRunSourceHostInputSchema,
  inspectRunSourceHostOutputSchema,
  removeRunWorkspaceHostInputSchema,
  removeRunWorkspaceHostOutputSchema,
  restoreReviewedFilesHostInputSchema,
  restoreReviewedFilesHostOutputSchema,
  writeReviewChangeHostInputSchema,
  writeReviewChangeHostOutputSchema,
  addRunPassportHostInputSchema,
  addRunPassportHostOutputSchema,
  findRevertedRunsHostInputSchema,
  findRevertedRunsHostOutputSchema,
  livePageAnswerSchema,
  readLivePageHostInputSchema,
  splitCommitByCardsHostInputSchema,
  splitCommitByCardsHostOutputSchema,
  takeOutTaskFilesHostInputSchema,
  takeOutTaskFilesHostOutputSchema,
  openReadingCopyHostInputSchema,
  openReadingCopyHostOutputSchema,
  writeRunPlanHostInputSchema,
  writeRunPlanHostOutputSchema,
} from "./run-workspace-schemas";

export const nightReviewModelErrorCodeSchema = z.enum([
  "not_installed",
  "not_logged_in",
  "timeout",
  "model_error",
  "malformed",
]);
export type NightReviewModelErrorCode = z.infer<typeof nightReviewModelErrorCodeSchema>;

export const NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS = 200000;

export const runNightReviewModelHostInputSchema = z.strictObject({
  model: z.string().min(1).max(120),
  systemPrompt: z.string().min(1).max(100000),
  userText: z.string().min(1).max(NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS),
  timeoutMs: z.number().int().min(100).max(300000).default(120000),
});
export type RunNightReviewModelHostInput = z.infer<typeof runNightReviewModelHostInputSchema>;
export type RunNightReviewModelHostCallInput = z.input<typeof runNightReviewModelHostInputSchema>;

export const nightReviewModelSuccessOutputSchema = z.strictObject({
  ok: z.literal(true),
  json: z.record(z.string(), z.unknown()),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  ms: z.number().int().nonnegative(),
});
export type NightReviewModelSuccessOutput = z.infer<typeof nightReviewModelSuccessOutputSchema>;

export const nightReviewModelFailureOutputSchema = z.strictObject({
  ok: z.literal(false),
  code: nightReviewModelErrorCodeSchema,
  message: z.string().max(1000),
});
export type NightReviewModelFailureOutput = z.infer<typeof nightReviewModelFailureOutputSchema>;

export const runNightReviewModelHostOutputSchema = z.union([
  nightReviewModelSuccessOutputSchema,
  nightReviewModelFailureOutputSchema,
]);
export type RunNightReviewModelHostOutput = z.infer<typeof runNightReviewModelHostOutputSchema>;

export const probeNightReviewModelHostInputSchema = z.strictObject({
  model: z.string().min(1).max(120),
  timeoutMs: z.number().int().min(100).max(300000).default(120000),
});
export type ProbeNightReviewModelHostInput = z.infer<typeof probeNightReviewModelHostInputSchema>;
export type ProbeNightReviewModelHostCallInput = z.input<typeof probeNightReviewModelHostInputSchema>;

export const probeNightReviewModelSuccessOutputSchema = z.strictObject({
  ok: z.literal(true),
  ms: z.number().int().nonnegative(),
});
export const probeNightReviewModelHostOutputSchema = z.union([
  probeNightReviewModelSuccessOutputSchema,
  nightReviewModelFailureOutputSchema,
]);
export type ProbeNightReviewModelHostOutput = z.infer<typeof probeNightReviewModelHostOutputSchema>;

export const execHostEndpoints = {
  runZeroLeakWorker: {
    input: runZeroLeakWorkerHostInputSchema,
    output: runZeroLeakWorkerHostOutputSchema,
  },
  probeWorkerProcess: {
    input: probeWorkerProcessHostInputSchema,
    output: probeWorkerProcessHostOutputSchema,
  },
  inspectRunSource: {
    input: inspectRunSourceHostInputSchema,
    output: inspectRunSourceHostOutputSchema,
  },
  createRunWorkspace: {
    input: createRunWorkspaceHostInputSchema,
    output: createRunWorkspaceHostOutputSchema,
  },
  removeRunWorkspace: {
    input: removeRunWorkspaceHostInputSchema,
    output: removeRunWorkspaceHostOutputSchema,
  },
  restoreReviewedFiles: {
    input: restoreReviewedFilesHostInputSchema,
    output: restoreReviewedFilesHostOutputSchema,
  },
  writeReviewChange: {
    input: writeReviewChangeHostInputSchema,
    output: writeReviewChangeHostOutputSchema,
  },
  checkArchitecture: {
    input: checkArchitectureHostInputSchema,
    output: checkArchitectureHostOutputSchema,
  },
  inspectProjectChecks: {
    input: inspectProjectChecksHostInputSchema,
    output: inspectProjectChecksHostOutputSchema,
  },
  inspectCarefulPaths: {
    input: inspectCarefulPathsHostInputSchema,
    output: inspectCarefulPathsHostOutputSchema,
  },
  openReadingCopy: {
    input: openReadingCopyHostInputSchema,
    output: openReadingCopyHostOutputSchema,
  },
  writeRunPlan: {
    input: writeRunPlanHostInputSchema,
    output: writeRunPlanHostOutputSchema,
  },
  addRunPassport: {
    input: addRunPassportHostInputSchema,
    output: addRunPassportHostOutputSchema,
  },
  findRevertedRuns: {
    input: findRevertedRunsHostInputSchema,
    output: findRevertedRunsHostOutputSchema,
  },
  readLivePage: {
    input: readLivePageHostInputSchema,
    output: livePageAnswerSchema,
  },
  splitCommitByCards: {
    input: splitCommitByCardsHostInputSchema,
    output: splitCommitByCardsHostOutputSchema,
  },
  takeOutTaskFiles: {
    input: takeOutTaskFilesHostInputSchema,
    output: takeOutTaskFilesHostOutputSchema,
  },
} as const;

export const execHostContract = defineRpcContract(execHostEndpoints);
export type ExecHostContract = typeof execHostContract;

export const distillerHostEndpoints = {
  writeEvolveBlockSkill: {
    input: writeEvolveBlockSkillHostInputSchema,
    output: writeEvolveBlockSkillHostOutputSchema,
  },
  computeIdentityManifestSha: {
    input: computeIdentityManifestShaHostInputSchema,
    output: computeIdentityManifestShaHostOutputSchema,
  },
} as const;

export const distillerHostContract = defineRpcContract(distillerHostEndpoints);
export type DistillerHostContract = typeof distillerHostContract;

export const nightReviewerHostEndpoints = {
  runNightReviewModel: {
    input: runNightReviewModelHostInputSchema,
    output: runNightReviewModelHostOutputSchema,
  },
  probeNightReviewModel: {
    input: probeNightReviewModelHostInputSchema,
    output: probeNightReviewModelHostOutputSchema,
  },
} as const;

export const nightReviewerHostContract = defineRpcContract(nightReviewerHostEndpoints);
export type NightReviewerHostContract = typeof nightReviewerHostContract;

const memoryAndPmHostEndpoints = {
  readWikiDirectory: {
    input: readWikiDirectoryHostInputSchema,
    output: readWikiDirectoryHostOutputSchema,
  },
  computeGitBlobShas: {
    input: computeGitBlobShasHostInputSchema,
    output: computeGitBlobShasHostOutputSchema,
  },
  writeWikiPage: {
    input: writeWikiPageHostInputSchema,
    output: writeWikiPageHostOutputSchema,
  },
  locateSections: {
    input: locateSectionsHostInputSchema,
    output: locateSectionsHostOutputSchema,
  },
  findConnected: {
    input: findConnectedHostInputSchema,
    output: findConnectedHostOutputSchema,
  },
  inspectRepoGrounding: {
    input: inspectRepoGroundingHostInputSchema,
    output: inspectRepoGroundingHostOutputSchema,
  },
  inspectProjectRules: {
    input: inspectProjectRulesHostInputSchema,
    output: inspectProjectRulesHostOutputSchema,
  },
  writePmPlanningArtifacts: {
    input: writePmPlanningArtifactsHostInputSchema,
    output: writePmPlanningArtifactsHostOutputSchema,
  },
} as const;

export const hostContract = defineRpcContract({
  ...memoryAndPmHostEndpoints,
  ...execHostEndpoints,
  ...distillerHostEndpoints,
  ...nightReviewerHostEndpoints,
});
export type HostContract = typeof hostContract;
