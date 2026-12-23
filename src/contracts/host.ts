import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  canonicalizePathsInputSchema,
  canonicalizePathsOutputSchema,
  verifyArtifactReceiptHostInputSchema,
  verifyArtifactReceiptHostOutputSchema,
} from "./dag-schemas";
import {
  computeIdentityManifestShaHostInputSchema,
  computeIdentityManifestShaHostOutputSchema,
  readEvolveBlockSkillHostInputSchema,
  readEvolveBlockSkillHostOutputSchema,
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
  writeRunPlanHostInputSchema,
  writeRunPlanHostOutputSchema,
} from "./run-workspace-schemas";
import {
  runStage0ScratchMergeHostInputSchema,
  runStage0ScratchMergeHostOutputSchema,
  verifyFindingEvidenceHostInputSchema,
  verifyFindingEvidenceHostOutputSchema,
} from "./review-schemas";
import {
  tddFailFirstHostInputSchema,
  tddFailFirstHostOutputSchema,
  writeSpecArtifactsHostInputSchema,
  writeSpecArtifactsHostOutputSchema,
} from "./spec-schemas";

export const hostProbeOutputSchema = z.strictObject({
  platform: z.string(),
  nodeVersion: z.string(),
  dataDirReady: z.boolean(),
});

export type HostProbeOutput = z.infer<typeof hostProbeOutputSchema>;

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

const dagHostEndpoints = {
  probe: {
    input: z.null(),
    output: hostProbeOutputSchema,
  },
  canonicalizePaths: {
    input: canonicalizePathsInputSchema,
    output: canonicalizePathsOutputSchema,
  },
  verifyArtifactReceipt: {
    input: verifyArtifactReceiptHostInputSchema,
    output: verifyArtifactReceiptHostOutputSchema,
  },
} as const;

export const dagHostContract = defineRpcContract(dagHostEndpoints);
export type DagHostContract = typeof dagHostContract;

const specHostEndpoints = {
  writeSpecArtifacts: {
    input: writeSpecArtifactsHostInputSchema,
    output: writeSpecArtifactsHostOutputSchema,
  },
  runTddFailFirst: {
    input: tddFailFirstHostInputSchema,
    output: tddFailFirstHostOutputSchema,
  },
} as const;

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

export const reviewHostEndpoints = {
  runStage0ScratchMerge: {
    input: runStage0ScratchMergeHostInputSchema,
    output: runStage0ScratchMergeHostOutputSchema,
  },
  verifyFindingEvidence: {
    input: verifyFindingEvidenceHostInputSchema,
    output: verifyFindingEvidenceHostOutputSchema,
  },
} as const;

export const reviewHostContract = defineRpcContract(reviewHostEndpoints);
export type ReviewHostContract = typeof reviewHostContract;

export const distillerHostEndpoints = {
  readEvolveBlockSkill: {
    input: readEvolveBlockSkillHostInputSchema,
    output: readEvolveBlockSkillHostOutputSchema,
  },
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

const m4HostEndpoints = {
  ...dagHostEndpoints,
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
  ...specHostEndpoints,
} as const;

export const m4HostContract = defineRpcContract(m4HostEndpoints);
export type M4HostContract = typeof m4HostContract;

export const hostContract = defineRpcContract({
  ...m4HostEndpoints,
  ...execHostEndpoints,
  ...reviewHostEndpoints,
  ...distillerHostEndpoints,
  ...nightReviewerHostEndpoints,
});
export type HostContract = typeof hostContract;

export const m5HostContract = defineRpcContract({
  ...m4HostEndpoints,
  ...execHostEndpoints,
});
export type M5HostContract = typeof m5HostContract;

export const m6HostContract = defineRpcContract({
  ...m4HostEndpoints,
  ...execHostEndpoints,
  ...reviewHostEndpoints,
});
export type M6HostContract = typeof m6HostContract;

export const m7HostContract = hostContract;
export type M7HostContract = HostContract;

export const specHostContract = defineRpcContract(specHostEndpoints);
export type SpecHostContract = typeof specHostContract;
