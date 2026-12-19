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
  inspectRepoGroundingHostInputSchema,
  inspectRepoGroundingHostOutputSchema,
  writePmPlanningArtifactsHostInputSchema,
  writePmPlanningArtifactsHostOutputSchema,
} from "./pm-schemas";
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
