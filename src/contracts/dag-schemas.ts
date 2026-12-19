import { z } from "zod";

// ---------------------------------------------------------------------------
// Shared enums & VK bridge detail schemas
// ---------------------------------------------------------------------------

export const dagRouteKindSchema = z.enum(["feature", "fix", "docs", "research"]);
export type DagRouteKind = z.infer<typeof dagRouteKindSchema>;

export const routeKindSchema = dagRouteKindSchema;
export type RouteKind = DagRouteKind;

export const executionStageSchema = z.enum([
  "discovery",
  "spec_adr",
  "wave_dag",
  "plan_critic",
  "tdd_lock",
  "wave_exec",
  "review_fanout",
  "merge_judge",
  "code",
  "stage0_gates",
  "markdown_edit",
  "path_verify",
  "grounding",
  "synthesis",
]);
export type ExecutionStage = z.infer<typeof executionStageSchema>;

export const vkCapabilitiesDetailSchema = z.strictObject({
  sessionPolicy: z.boolean(),
  requiredSessionPolicy: z.boolean(),
  contextContributions: z.boolean(),
  keyedThreadSpawn: z.boolean(),
  findByKey: z.boolean(),
  findByPluginMetadata: z.boolean(),
  systemNotice: z.boolean(),
  detachedToolCall: z.boolean(),
  isolatedSchedules: z.boolean(),
  pluginLifecycle: z.boolean(),
  threadInstructions: z.boolean(),
});
export type VkCapabilitiesDetail = z.infer<typeof vkCapabilitiesDetailSchema>;

export const policyEnforcementModeSchema = z.enum(["vk-enforced", "stock-advisory"]);
export type PolicyEnforcementMode = z.infer<typeof policyEnforcementModeSchema>;

export const orchestratorRoleSchema = z.enum([
  "pm-readonly",
  "research-readonly",
  "docs-writer",
  "code-worker",
  "critic",
]);
export type OrchestratorRole = z.infer<typeof orchestratorRoleSchema>;

// ---------------------------------------------------------------------------
// Project & Wave DAG schemas
// ---------------------------------------------------------------------------

export const projectModeSchema = z.enum(["brownfield", "greenfield"]);
export type ProjectMode = z.infer<typeof projectModeSchema>;

export const contractRefSchema = z.strictObject({
  version: z.number().int().positive(),
  sha: z.string().min(1),
});
export type ContractRef = z.infer<typeof contractRefSchema>;

export const waveNodeDraftSchema = z.strictObject({
  nodeId: z.string().min(1),
  title: z.string().min(1),
  dependsOn: z.array(z.string().min(1)),
  ownsPaths: z.array(z.string().min(1)),
  relatedPaths: z.array(z.string().min(1)).optional(),
  waveIndex: z.number().int().nonnegative().optional(),
  tracer: z.boolean().optional(),
  specPromiseIds: z.array(z.string().min(1)).optional(),
});
export type WaveNodeDraft = z.infer<typeof waveNodeDraftSchema>;

export const compileWaveDagInputSchema = z.strictObject({
  runId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).optional(),
  projectMode: projectModeSchema.optional(),
  specPromises: z.array(z.string().min(1)).optional(),
  nodes: z.array(waveNodeDraftSchema).min(1),
});
export type CompileWaveDagInput = z.infer<typeof compileWaveDagInputSchema>;

export const compiledWaveSchema = z.strictObject({
  waveIndex: z.number().int().nonnegative(),
  status: z.enum(["pending", "active", "completed", "blocked"]),
  pilotNodeId: z.string().min(1),
  fanoutHeld: z.boolean(),
  nodeIds: z.array(z.string().min(1)),
});
export type CompiledWave = z.infer<typeof compiledWaveSchema>;

export const compiledWaveNodeSchema = z.strictObject({
  nodeId: z.string().min(1),
  title: z.string().min(1),
  waveIndex: z.number().int().nonnegative(),
  tracer: z.boolean(),
  status: z.enum(["prepared", "authorized", "landed", "file_closed", "rework_required", "blocked"]),
  attemptCount: z.number().int().nonnegative(),
  closedContractSha: z.string().nullable(),
  dependsOn: z.array(z.string().min(1)),
  ownsPaths: z.array(z.string().min(1)),
  relatedPaths: z.array(z.string().min(1)),
  specPromiseIds: z.array(z.string().min(1)),
});
export type CompiledWaveNode = z.infer<typeof compiledWaveNodeSchema>;

export const waveDagIssueSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  nodeIds: z.array(z.string()).optional(),
  paths: z.array(z.string()).optional(),
  promiseIds: z.array(z.string()).optional(),
});
export type WaveDagIssue = z.infer<typeof waveDagIssueSchema>;

export const compiledWaveDagOutputSchema = z.strictObject({
  ok: z.boolean(),
  runId: z.string().min(1),
  contractRef: contractRefSchema.nullable(),
  waves: z.array(compiledWaveSchema),
  nodes: z.array(compiledWaveNodeSchema),
  issues: z.array(waveDagIssueSchema),
  exemptedOverlapsCount: z.number().int().nonnegative(),
  supersededReceipts: z.number().int().nonnegative(),
});
export type CompiledWaveDagOutput = z.infer<typeof compiledWaveDagOutputSchema>;

// ---------------------------------------------------------------------------
// Artifact Receipt & Claim Ledger schemas
// ---------------------------------------------------------------------------

export const artifactReceiptStatusSchema = z.enum([
  "verified",
  "partial",
  "missing",
  "hash_mismatch",
  "scope_violation",
  "rejected",
]);
export type ArtifactReceiptStatus = z.infer<typeof artifactReceiptStatusSchema>;

export const epistemicCheckOutcomeSchema = z.enum(["measured_zero", "absent", "not_run", "failed"]);
export type EpistemicCheckOutcome = z.infer<typeof epistemicCheckOutcomeSchema>;

export const claimClassificationSchema = z.enum(["measured", "checked", "inferred", "assumed"]);
export type ClaimClassification = z.infer<typeof claimClassificationSchema>;

export const declaredFileDigestSchema = z.strictObject({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
});
export type DeclaredFileDigest = z.infer<typeof declaredFileDigestSchema>;

export const executedCheckRecordSchema = z.strictObject({
  checkId: z.string().min(1),
  command: z.string().min(1),
  required: z.boolean(),
  externalOnly: z.boolean().optional(),
  outcome: epistemicCheckOutcomeSchema,
  exitCode: z.number().int().nullable().optional(),
  detail: z.string().optional(),
});
export type ExecutedCheckRecord = z.infer<typeof executedCheckRecordSchema>;

export const claimEntryInputSchema = z.strictObject({
  claimId: z.string().min(1),
  statement: z.string().min(1),
  classification: claimClassificationSchema,
  requiredInvariant: z.boolean(),
  evidenceRef: z.string().nullable().optional(),
});
export type ClaimEntryInput = z.infer<typeof claimEntryInputSchema>;

export const submitArtifactReceiptInputSchema = z.strictObject({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).default("local"),
  contractRef: contractRefSchema,
  declaredFiles: z.array(declaredFileDigestSchema),
  modifiedPaths: z.array(z.string()),
  checks: z.array(executedCheckRecordSchema),
  claims: z.array(claimEntryInputSchema).default([]),
  receiptId: z.string().min(1).optional(),
  status: z.unknown().optional(),
  verified: z.unknown().optional(),
  acceptedBy: z.unknown().optional(),
  verdict: z.unknown().optional(),
  superseded: z.unknown().optional(),
});
export type SubmitArtifactReceiptInput = z.infer<typeof submitArtifactReceiptInputSchema>;

export const claimLedgerRecordSchema = z.strictObject({
  id: z.string().min(1),
  receiptId: z.string().min(1),
  claimId: z.string().min(1),
  statement: z.string().min(1),
  declaredClassification: claimClassificationSchema,
  effectiveClassification: claimClassificationSchema,
  requiredInvariant: z.boolean(),
  evidenceRef: z.string().nullable(),
  evidenceMatched: z.boolean(),
  blocking: z.boolean(),
  createdAt: z.number().int(),
});
export type ClaimLedgerRecord = z.infer<typeof claimLedgerRecordSchema>;

export const artifactReceiptRecordSchema = z.strictObject({
  receiptId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  contractVersion: z.number().int().positive(),
  contractSha: z.string().min(1),
  status: artifactReceiptStatusSchema,
  canCloseFile: z.boolean(),
  superseded: z.boolean(),
  blockingReasons: z.array(z.string()),
  missingPaths: z.array(z.string()),
  mismatchedPaths: z.array(z.string()),
  scopeViolatingPaths: z.array(z.string()),
  strippedAuthorityKeys: z.array(z.string()),
  declaredFiles: z.array(declaredFileDigestSchema),
  checks: z.array(executedCheckRecordSchema),
  claims: z.array(claimLedgerRecordSchema),
  createdAt: z.number().int(),
});
export type ArtifactReceiptRecord = z.infer<typeof artifactReceiptRecordSchema>;

export const submitArtifactReceiptOutputSchema = z.strictObject({
  receipt: artifactReceiptRecordSchema,
  nodeStatus: z.enum(["prepared", "authorized", "landed", "file_closed", "rework_required", "blocked"]),
  waveStatus: z.enum(["pending", "active", "completed", "blocked"]),
  fanoutHeld: z.boolean(),
  runStatus: z.enum(["active", "completed", "failed", "cancelled"]),
  eligibleNodeIds: z.array(z.string()),
});
export type SubmitArtifactReceiptOutput = z.infer<typeof submitArtifactReceiptOutputSchema>;

// ---------------------------------------------------------------------------
// DAG Run CRUD / Reroute / Authorize schemas
// ---------------------------------------------------------------------------

export const dagRunStatusSchema = z.enum(["active", "completed", "failed", "cancelled"]);
export type DagRunStatus = z.infer<typeof dagRunStatusSchema>;

export const createDagRunInputSchema = z.strictObject({
  runId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  title: z.string().min(1),
  routeKind: dagRouteKindSchema,
  projectMode: projectModeSchema.default("brownfield"),
});
export type CreateDagRunInput = z.infer<typeof createDagRunInputSchema>;

export const rerouteDagRunInputSchema = z.strictObject({
  runId: z.string().min(1),
  toRoute: dagRouteKindSchema,
  reason: z.string(),
  actor: z.string().optional(),
});
export type RerouteDagRunInput = z.infer<typeof rerouteDagRunInputSchema>;

export const authorizeDagNodeInputSchema = z.strictObject({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
});
export type AuthorizeDagNodeInput = z.infer<typeof authorizeDagNodeInputSchema>;

export const authorizeDagNodeOutputSchema = z.strictObject({
  allowed: z.boolean(),
  reasonCode: z.string().min(1),
  blockingNodeIds: z.array(z.string()),
  fanoutHeld: z.boolean(),
  nodeStatus: z
    .enum(["prepared", "authorized", "landed", "file_closed", "rework_required", "blocked"])
    .nullable(),
});
export type AuthorizeDagNodeOutput = z.infer<typeof authorizeDagNodeOutputSchema>;

export const dagRouteEventSchema = z.strictObject({
  eventId: z.string().min(1),
  runId: z.string().min(1),
  fromRoute: dagRouteKindSchema,
  toRoute: dagRouteKindSchema,
  reason: z.string().min(1),
  priorContractSha: z.string().nullable(),
  createdAt: z.number().int(),
});
export type DagRouteEvent = z.infer<typeof dagRouteEventSchema>;

export const dagRunSummarySchema = z.strictObject({
  runId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  routeKind: dagRouteKindSchema,
  projectMode: projectModeSchema,
  status: dagRunStatusSchema,
  contractVersion: z.number().int().nonnegative(),
  contractSha: z.string().nullable(),
  waveCount: z.number().int().nonnegative(),
  nodeCount: z.number().int().nonnegative(),
  closedNodeCount: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type DagRunSummary = z.infer<typeof dagRunSummarySchema>;

export const dagRunDetailSchema = z.strictObject({
  summary: dagRunSummarySchema,
  routeEvents: z.array(dagRouteEventSchema),
  waves: z.array(compiledWaveSchema),
  nodes: z.array(compiledWaveNodeSchema),
  receipts: z.array(artifactReceiptRecordSchema),
});
export type DagRunDetail = z.infer<typeof dagRunDetailSchema>;

// ---------------------------------------------------------------------------
// Host verification schemas
// ---------------------------------------------------------------------------

export const canonicalizePathsInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  paths: z.array(z.string()),
});
export type CanonicalizePathsInput = z.infer<typeof canonicalizePathsInputSchema>;

export const canonicalizedPathEntrySchema = z.strictObject({
  rawPath: z.string(),
  ok: z.boolean(),
  repoRelPosixPath: z.string().nullable(),
  collisionKey: z.string().nullable(),
  errorCode: z
    .enum([
      "empty_path",
      "invalid_workspace_root",
      "broken_symlink",
      "outside_workspace_root",
      "non_directory_ancestor",
      "io_error",
    ])
    .nullable(),
  message: z.string().nullable(),
});
export type CanonicalizedPathEntry = z.infer<typeof canonicalizedPathEntrySchema>;

export const canonicalizePathsOutputSchema = z.strictObject({
  canonicalWorkspaceRoot: z.string(),
  caseSensitiveVolume: z.boolean(),
  entries: z.array(canonicalizedPathEntrySchema),
});
export type CanonicalizePathsOutput = z.infer<typeof canonicalizePathsOutputSchema>;

export const observedDiskFileSchema = z.strictObject({
  path: z.string(),
  rawPath: z.string(),
  exists: z.boolean(),
  sha256: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  outsideWorkspace: z.boolean(),
  errorCode: z.string().nullable(),
});
export type ObservedDiskFile = z.infer<typeof observedDiskFileSchema>;

export const verifyArtifactReceiptHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  declaredFiles: z.array(declaredFileDigestSchema),
  modifiedPaths: z.array(z.string()),
});
export type VerifyArtifactReceiptHostInput = z.infer<typeof verifyArtifactReceiptHostInputSchema>;

export const verifyArtifactReceiptHostOutputSchema = z.strictObject({
  canonicalWorkspaceRoot: z.string(),
  observedDiskFiles: z.array(observedDiskFileSchema),
  canonicalModifiedPaths: z.array(z.string()),
  rejectedModifiedPaths: z.array(canonicalizedPathEntrySchema),
});
export type VerifyArtifactReceiptHostOutput = z.infer<typeof verifyArtifactReceiptHostOutputSchema>;

// ---------------------------------------------------------------------------
// Helper & logging
// ---------------------------------------------------------------------------

export function parseContractOrThrow<T>(schema: z.ZodType<T>, payload: unknown, label: string): T {
  const result = schema.safeParse(payload);
  if (result.success) {
    return result.data;
  }
  const issues = result.error.issues.map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: issue.message,
  }));
  const summary = issues
    .slice(0, 5)
    .map((issue) => (issue.path === "" ? issue.code + ": " + issue.message : issue.path + ": " + issue.message))
    .join("; ");
  throw new Error(label + ": invalid payload (" + String(issues.length) + " issue(s)): " + summary);
}
