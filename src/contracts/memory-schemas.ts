import { z } from "zod";
import { routeKindSchema } from "./common-schemas";

const gitBlobShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const memoryEntityKindSchema = z.enum([
  "project",
  "domain_shelf",
  "tech_stack",
  "task_archetype",
  "failure_signature",
  "skill_node",
  "module_entity",
]);
export type MemoryEntityKind = z.infer<typeof memoryEntityKindSchema>;

export const wikiEntityTypeSchema = z.enum([
  "project",
  "module",
  "decision",
  "adr",
  "skill",
  "pitfall",
  "metric",
]);
export type WikiEntityType = z.infer<typeof wikiEntityTypeSchema>;

export const wikiAuthorKindSchema = z.enum(["pm", "worker", "distiller", "human", "scout", "synthesizer"]);
export type WikiAuthorKind = z.infer<typeof wikiAuthorKindSchema>;

export const wikiDriftStatusSchema = z.enum([
  "fresh",
  "stale_sha",
  "stale_ttl",
  "superseded",
  "missing_grounding",
  "retracted",
]);
export type WikiDriftStatus = z.infer<typeof wikiDriftStatusSchema>;

export const wikiInvalidationRuleSchema = z.strictObject({
  gitBlobShas: z.record(z.string().min(1), gitBlobShaSchema).default({}),
  maxAgeDays: z.number().int().positive().max(3650).nullable().default(null),
});
export type WikiInvalidationRule = z.infer<typeof wikiInvalidationRuleSchema>;

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const wikiFetchedAtSchema = z.preprocess(value => {
  if (typeof value === "string" && ISO_TIMESTAMP_PATTERN.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return Math.trunc(parsed);
    }
  }
  return value;
}, z.number().int().nonnegative());

export const wikiProvenanceSchema = z.strictObject({
  sourceRun: z.string().min(1),
  fetchedAt: wikiFetchedAtSchema,
  projectScope: z.string().min(1),
  authorKind: wikiAuthorKindSchema,
  rawTracePtr: z.string().min(1),
  version: z.number().int().positive(),
  invalidationRule: wikiInvalidationRuleSchema,
});
export type WikiProvenance = z.infer<typeof wikiProvenanceSchema>;

export const wikiNodeRecordSchema = z.strictObject({
  projectId: z.string().min(1),
  canonicalId: z.string().min(1),
  relPath: z.string().min(1),
  title: z.string().min(1),
  entityType: wikiEntityTypeSchema,
  scopePaths: z.array(z.string().min(1)),
  supersedes: z.string().min(1).nullable(),
  provenance: wikiProvenanceSchema,
  driftStatus: wikiDriftStatusSchema,
  needsReverification: z.boolean(),
  bodyMarkdown: z.string(),
  contentSha256: sha256HexSchema,
  syncedAt: z.number().int().nonnegative(),
});
export type WikiNodeRecord = z.infer<typeof wikiNodeRecordSchema>;

export const memoryEntityRecordSchema = z.strictObject({
  entityId: z.string().min(1),
  entityKind: memoryEntityKindSchema,
  canonicalName: z.string().min(1),
  projectId: z.string().min(1).nullable(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type MemoryEntityRecord = z.infer<typeof memoryEntityRecordSchema>;

export const memoryEpisodeOutcomeSchema = z.enum(["pass", "fail", "rework", "aborted"]);
export type MemoryEpisodeOutcome = z.infer<typeof memoryEpisodeOutcomeSchema>;

export const memoryEpisodeInputSchema = z.strictObject({
  episodeId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  routeKind: routeKindSchema,
  outcome: memoryEpisodeOutcomeSchema,
  stackTags: z.array(z.string().min(1)),
  taskArchetype: z.string().min(1),
  failureSignature: z.string().min(1).nullable(),
  summary: z.string().min(1),
  deadEnds: z.array(z.string().min(1)),
  rawTracePtr: z.string().min(1),
  sourceRunId: z.string().min(1).optional(),
  createdAt: z.number().int().nonnegative().optional(),
});
export type MemoryEpisodeInput = z.infer<typeof memoryEpisodeInputSchema>;

export const memoryEpisodeRecordSchema = z.strictObject({
  episodeId: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  routeKind: routeKindSchema,
  outcome: memoryEpisodeOutcomeSchema,
  stackTags: z.array(z.string().min(1)),
  taskArchetype: z.string().min(1),
  failureSignature: z.string().min(1).nullable(),
  summary: z.string().min(1),
  deadEnds: z.array(z.string().min(1)),
  rawTracePtr: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});
export type MemoryEpisodeRecord = z.infer<typeof memoryEpisodeRecordSchema>;

export const disclosureTierSchema = z.enum(["L0", "L1", "L2"]);
export type DisclosureTier = z.infer<typeof disclosureTierSchema>;

export const compileContextPackInputSchema = z.strictObject({
  projectId: z.string().min(1),
  role: z.string().min(1),
  taskArchetype: z.string().min(1),
  stackTags: z.array(z.string().min(1)),
  targetPaths: z.array(z.string().min(1)),
  activeSkillId: z.string().min(1).optional(),
  disclosureTier: disclosureTierSchema,
  contextDelta: z.string().optional(),
});
export type CompileContextPackInput = z.infer<typeof compileContextPackInputSchema>;

export const contextPackSliceBytesSchema = z.strictObject({
  globalInvariantsBytes: z.number().int().nonnegative().max(3072),
  projectDigestBytes: z.number().int().nonnegative().max(4096),
  activeSkillStepBytes: z.number().int().nonnegative().max(4096),
  scopedPitfallsBytes: z.number().int().nonnegative().max(2048),
  deltaBytes: z.number().int().nonnegative().max(700),
});
export type ContextPackSliceBytes = z.infer<typeof contextPackSliceBytesSchema>;

export const compiledContextPackSchema = z.strictObject({
  memoryGenerationSha: sha256HexSchema,
  totalTokens: z.number().int().nonnegative().max(4500),
  totalBytes: z.number().int().nonnegative().max(16384),
  maxTokens: z.literal(4500),
  fencedPromptBlock: z.string(),
  fenceTokenSha12: z.string().regex(/^[0-9a-f]{12}$/),
  slices: contextPackSliceBytesSchema,
  includedWikiIds: z.array(z.string().min(1)),
  includedEpisodeIds: z.array(z.string().min(1)),
  demotedIds: z.array(z.string().min(1)),
  excludedStaleWikiIds: z.array(z.string().min(1)),
  excludedExpiredIds: z.array(z.string().min(1)).optional(),
  excludedContradictedIds: z.array(z.string().min(1)).optional(),
  quarantinedInjectionCount: z.number().int().nonnegative(),
});
export type CompiledContextPack = z.infer<typeof compiledContextPackSchema>;

export const memorySyncWikiInputSchema = z.strictObject({
  projectId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).default("local"),
});
export type MemorySyncWikiInput = z.infer<typeof memorySyncWikiInputSchema>;

export const wikiSyncParseErrorSchema = z.strictObject({
  relPath: z.string().min(1),
  code: z.string().min(1),
  field: z.string().min(1).nullable().default(null),
  message: z.string().min(1),
});
export type WikiSyncParseError = z.infer<typeof wikiSyncParseErrorSchema>;

export const memorySyncWikiOutputSchema = z.strictObject({
  projectId: z.string().min(1),
  canonicalWorkspaceRoot: z.string(),
  totalPages: z.number().int().nonnegative(),
  freshCount: z.number().int().nonnegative(),
  staleCount: z.number().int().nonnegative(),
  parseErrorCount: z.number().int().nonnegative(),
  wikiNodes: z.array(wikiNodeRecordSchema),
  parseErrors: z.array(wikiSyncParseErrorSchema),
  scanComplete: z.boolean().optional(),
  blockedRevivalCount: z.number().int().nonnegative().optional(),
});
export type MemorySyncWikiOutput = z.infer<typeof memorySyncWikiOutputSchema>;

export const memoryListWikiInputSchema = z.strictObject({
  projectId: z.string().min(1),
  freshOnly: z.boolean().default(false),
});
export type MemoryListWikiInput = z.infer<typeof memoryListWikiInputSchema>;

export const memoryListWikiOutputSchema = z.array(wikiNodeRecordSchema);
export type MemoryListWikiOutput = z.infer<typeof memoryListWikiOutputSchema>;

export const memoryRecordEpisodeInputSchema = memoryEpisodeInputSchema;
export type MemoryRecordEpisodeInput = MemoryEpisodeInput;

export const memoryRecordEpisodeOutputSchema = memoryEpisodeRecordSchema;
export type MemoryRecordEpisodeOutput = MemoryEpisodeRecord;

export const memorySearchInputSchema = z.strictObject({
  query: z.string().default(""),
  projectId: z.string().min(1).optional(),
  stackTags: z.array(z.string().min(1)).default([]),
  outcome: memoryEpisodeOutcomeSchema.optional(),
  includeStaleWiki: z.boolean().default(false),
  asOfValidMs: z.number().int().nonnegative().optional(),
  asOfTxMs: z.number().int().nonnegative().optional(),
  includeExpired: z.boolean().optional(),
  limit: z.number().int().positive().max(100).default(20),
});
export type MemorySearchInput = z.infer<typeof memorySearchInputSchema>;

export const memorySearchOutputSchema = z.strictObject({
  episodes: z.array(memoryEpisodeRecordSchema),
  wikiNodes: z.array(wikiNodeRecordSchema),
  entities: z.array(memoryEntityRecordSchema),
});
export type MemorySearchOutput = z.infer<typeof memorySearchOutputSchema>;

export const memoryDeadEndItemSchema = z.strictObject({
  deadEndId: z.string().min(1),
  episodeId: z.string().min(1),
  projectId: z.string().min(1),
  taskArchetype: z.string().min(1),
  failureSignature: z.string().min(1).nullable(),
  hypothesis: z.string().min(1),
  failureEvidencePtr: z.string().min(1),
  versionStamp: z.record(z.string().min(1), z.string()),
  validAt: z.number().int().nonnegative(),
  invalidatedAt: z.number().int().nonnegative().nullable(),
  expiredAt: z.number().int().nonnegative().nullable(),
  supersededBySkillId: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type MemoryDeadEndItem = z.infer<typeof memoryDeadEndItemSchema>;

export const memoryListDeadEndsInputSchema = z.strictObject({
  projectId: z.string().min(1).optional(),
  query: z.string().optional(),
  asOfValidMs: z.number().int().nonnegative().optional(),
  asOfTxMs: z.number().int().nonnegative().optional(),
  includeExpired: z.boolean().optional(),
  limit: z.number().int().positive().max(100).default(20),
});
export type MemoryListDeadEndsInput = z.infer<typeof memoryListDeadEndsInputSchema>;
export type MemoryListDeadEndsCallInput = z.input<typeof memoryListDeadEndsInputSchema>;

export const memoryListDeadEndsOutputSchema = z.array(memoryDeadEndItemSchema);
export type MemoryListDeadEndsOutput = z.infer<typeof memoryListDeadEndsOutputSchema>;

export const memoryCompileContextPackInputSchema = compileContextPackInputSchema;
export type MemoryCompileContextPackInput = CompileContextPackInput;

export const memoryCompileContextPackOutputSchema = compiledContextPackSchema;
export type MemoryCompileContextPackOutput = CompiledContextPack;

export const readWikiDirectoryHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
});
export type ReadWikiDirectoryHostInput = z.infer<typeof readWikiDirectoryHostInputSchema>;

export const wikiDirectoryFileSchema = z.strictObject({
  relPath: z.string().min(1),
  content: z.string(),
  gitBlobSha1: gitBlobShaSchema,
});
export type WikiDirectoryFile = z.infer<typeof wikiDirectoryFileSchema>;

export const readWikiDirectoryHostOutputSchema = z.strictObject({
  canonicalWorkspaceRoot: z.string(),
  exists: z.boolean(),
  files: z.array(wikiDirectoryFileSchema),
  scanComplete: z.boolean().optional(),
  skippedFileCount: z.number().int().nonnegative().optional(),
});
export type ReadWikiDirectoryHostOutput = z.infer<typeof readWikiDirectoryHostOutputSchema>;

export const computeGitBlobShasHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  paths: z.array(z.string().min(1)),
});
export type ComputeGitBlobShasHostInput = z.infer<typeof computeGitBlobShasHostInputSchema>;

export const computeGitBlobShasHostOutputSchema = z.strictObject({
  canonicalWorkspaceRoot: z.string(),
  shas: z.record(z.string().min(1), gitBlobShaSchema.nullable()),
});
export type ComputeGitBlobShasHostOutput = z.infer<typeof computeGitBlobShasHostOutputSchema>;

export const writeWikiPageHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  relPath: z.string().min(1),
  content: z.string(),
});
export type WriteWikiPageHostInput = z.infer<typeof writeWikiPageHostInputSchema>;

export const writeWikiPageHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1).nullable().default(null),
  canonicalWorkspaceRoot: z.string().nullable().default(null),
  relPath: z.string().min(1).nullable().default(null),
  gitBlobSha1: gitBlobShaSchema.nullable().default(null),
  contentSha256: sha256HexSchema.nullable().default(null),
});
export type WriteWikiPageHostOutput = z.infer<typeof writeWikiPageHostOutputSchema>;
