import { z } from "zod";
import { handoffStageSchema } from "./handoff-schemas";
import { sectionOrProjectSchema } from "./section-schemas";

export const workerSecretScanModeSchema = z.enum(["added-diff-lines", "untracked-files"]);
export type WorkerSecretScanMode = z.infer<typeof workerSecretScanModeSchema>;

export const secretLeakFindingSchema = z.strictObject({
  file: z.string().min(1).max(1000),
  line: z.number().int().positive(),
  rule: z.string().min(1).max(160),
  /** Short commit id when the finding comes from a scan of unpushed commits. */
  commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
});
export type SecretLeakFinding = z.infer<typeof secretLeakFindingSchema>;

export const workerSecretScanResultSchema = z.strictObject({
  findings: z.array(secretLeakFindingSchema).max(200),
  findingCount: z.number().int().nonnegative(),
  findingsTruncated: z.boolean(),
  scanErrors: z.array(z.string().min(1).max(500)).max(20),
  scanErrorCount: z.number().int().nonnegative(),
  scanErrorsTruncated: z.boolean(),
  scannedUntrackedFiles: z.number().int().nonnegative(),
});
export type WorkerSecretScanResult = z.infer<typeof workerSecretScanResultSchema>;

export const runZeroLeakWorkerHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().int().min(100).max(600000).default(30000),
  extraSafeEnv: z.record(z.string(), z.string()).optional(),
  secretScanMode: workerSecretScanModeSchema.optional(),
});
export type RunZeroLeakWorkerHostInput = z.infer<typeof runZeroLeakWorkerHostInputSchema>;
export type RunZeroLeakWorkerHostCallInput = z.input<typeof runZeroLeakWorkerHostInputSchema>;

export const runZeroLeakWorkerHostOutputSchema = z.strictObject({
  launched: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  exposedEnvKeys: z.array(z.string()),
  stdoutSnippet: z.string(),
  stderrSnippet: z.string(),
  stdoutTruncated: z.boolean().optional(),
  stderrTruncated: z.boolean().optional(),
  secretScan: workerSecretScanResultSchema.optional(),
});
export type RunZeroLeakWorkerHostOutput = z.infer<typeof runZeroLeakWorkerHostOutputSchema>;
export type RunZeroLeakWorkerHostOutputInput = z.input<typeof runZeroLeakWorkerHostOutputSchema>;

export const scanAddedSecretsInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  target: z.enum(["worktree", "commit-range", "unpushed-commits"]).default("worktree"),
  hasHead: z.boolean().default(true),
  /** Whether target "worktree" also reads staged content that is no longer in the files. */
  includeIndex: z.boolean().default(true),
  /** Full commit id whose history is scanned by target "unpushed-commits". */
  commit: z.string().regex(/^[0-9a-f]{40,64}$/i).optional(),
  /** Commits the push destination already has; their history is not scanned again. */
  excludeCommits: z.array(z.string().regex(/^[0-9a-f]{40,64}$/i)).max(8).default([]),
  commitRange: z.string().regex(/^[0-9a-fA-F]{4,64}\.\.[0-9a-fA-F]{4,64}$/).optional(),
  timeoutMs: z.number().int().min(100).max(180000).default(60000),
});
export type ScanAddedSecretsInput = z.infer<typeof scanAddedSecretsInputSchema>;
export type ScanAddedSecretsCallInput = z.input<typeof scanAddedSecretsInputSchema>;

export const scanAddedSecretsResultSchema = workerSecretScanResultSchema.extend({
  durationMs: z.number().int().nonnegative(),
});
export type ScanAddedSecretsResult = z.infer<typeof scanAddedSecretsResultSchema>;

export const probeWorkerProcessHostInputSchema = z.strictObject({
  pid: z.number().int().positive(),
});
export type ProbeWorkerProcessHostInput = z.infer<typeof probeWorkerProcessHostInputSchema>;
export type ProbeWorkerProcessHostCallInput = z.input<typeof probeWorkerProcessHostInputSchema>;

export const probeWorkerProcessHostOutputSchema = z.strictObject({
  pid: z.number().int().positive(),
  alive: z.boolean(),
});
export type ProbeWorkerProcessHostOutput = z.infer<typeof probeWorkerProcessHostOutputSchema>;
export type ProbeWorkerProcessHostOutputInput = z.input<typeof probeWorkerProcessHostOutputSchema>;

export const execSpawnRoleThreadInputSchema = z.strictObject({
  /** Says which models the owner chose, and in which project the chat is started. */
  section: sectionOrProjectSchema,
  environmentId: z.string().min(1).optional(),
  parentThreadId: z.string().min(1).max(160).optional(),
  role: z.enum(["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"]),
  modelRole: z.string().min(1).max(64).optional(),
  providerId: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(200).optional(),
  reasoningLevel: z.string().min(1).max(64).optional(),
  serviceTier: z.string().min(1).max(64).optional(),
  threadKey: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1).max(32000),
  /** Limits BB applies to an agent of a run; other callers keep the usual tools of the role. */
  access: z.enum(["review", "change", "explore"]).optional(),
  /** The stage of a run this agent works on; it then gets only the form for that stage's result. */
  stage: handoffStageSchema.optional(),
  runId: z.string().min(1).optional(),
  nodeId: z.string().min(1).optional(),
});
export type ExecSpawnRoleThreadInput = z.infer<typeof execSpawnRoleThreadInputSchema>;
export type ExecSpawnRoleThreadCallInput = z.input<typeof execSpawnRoleThreadInputSchema>;

export const execSpawnRoleThreadOutputSchema = z.strictObject({
  ok: z.boolean(),
  threadId: z.string().min(1),
  reused: z.boolean(),
  role: z.enum(["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"]),
  modelRole: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningLevel: z.string().min(1).optional(),
  policyEnforcement: z.enum(["vk-enforced", "stock-advisory"]),
  via: z.enum(["vk-spawn-keyed", "stock-sqlite-key"]),
});
export type ExecSpawnRoleThreadOutput = z.infer<typeof execSpawnRoleThreadOutputSchema>;
export type ExecSpawnRoleThreadOutputInput = z.input<typeof execSpawnRoleThreadOutputSchema>;
