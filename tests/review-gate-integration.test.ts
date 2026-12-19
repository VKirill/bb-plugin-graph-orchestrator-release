import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  ReviewComputeVerdictOutput,
  ReviewCycleRecord,
  ReviewFindingInput,
  ReviewFindingRecord,
  ReviewGetRunCyclesOutput,
  ReviewPlanModelInversionOutput,
  ReviewRunStage0CallInput,
  ReviewRunStage0Output,
  ReviewSubmitFindingsOutput,
  ReviewSubmitHumanDecisionOutput,
  ReviewVerifyFindingsOutput,
} from "@/src/contracts/review-schemas";
import { reviewRpcContract } from "@/src/contracts/rpc";
import {
  createCoreBridgeService,
  type CoreBridgeService,
} from "@/src/modules/core-bridge/server";
import {
  REVIEW_GATE_MIGRATION_STATEMENTS,
  REVIEW_GATE_TOOL_NAMES,
  createReviewGateService,
  createReviewGateSqliteRepo,
  createReviewHostClientRepo,
  createReviewRpcHandlers,
  registerReviewTools,
  type ReviewGateService,
  type ReviewGateSqliteRepo,
} from "@/src/modules/review-gate/server";

type FakeHost = ReturnType<typeof createFakePluginHost>;

const TEST_NOW_MS = 1_780_000_000_000;
const AUTHORITATIVE_CONTRACT_SHA = "authoritative-contract-sha";
const AUTHORITATIVE_CONTRACT_VERSION = 7;
const REAL_QUOTE = "export const candidateEvidence = \"verbatim-real-quote\";";
const BASE_SHA = "b".repeat(40);

interface ReviewIntegrationEnv {
  tempRoot: string;
  dataDir: string;
  repoRoot: string;
  candidateVerifyRoot: string;
  host: FakeHost;
  coreBridgeService: CoreBridgeService;
  sqliteRepo: ReviewGateSqliteRepo;
  reviewGateService: ReviewGateService;
  now(): number;
  setNow(nowMs: number): void;
}

interface GitFixturePaths {
  repoRoot: string;
  candidateVerifyRoot: string;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(repoRoot: string, relativePath: string, contents: string): void {
  const absolutePath = join(repoRoot, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents, "utf8");
}

function commitAll(repoRoot: string, message: string): void {
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", message]);
}

function createGitFixture(tempRoot: string): GitFixturePaths {
  const repoRoot = join(tempRoot, "repo");
  const candidateVerifyRoot = join(tempRoot, "candidate-verify");
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init", "-b", "main"]);
  git(repoRoot, ["config", "user.name", "Review Gate Test"]);
  git(repoRoot, ["config", "user.email", "review-gate@example.test"]);

  writeRepoFile(repoRoot, "src/shared.txt", "base shared line\n");
  writeRepoFile(repoRoot, "src/base.ts", "export const baseValue = \"base\";\n");
  commitAll(repoRoot, "initial main commit");

  git(repoRoot, ["checkout", "-b", "candidate"]);
  writeRepoFile(repoRoot, "src/candidate-evidence.ts", REAL_QUOTE + "\n");
  commitAll(repoRoot, "add candidate evidence");

  git(repoRoot, ["checkout", "main"]);
  git(repoRoot, ["checkout", "-b", "conflict"]);
  writeRepoFile(repoRoot, "src/shared.txt", "conflict branch shared line\n");
  commitAll(repoRoot, "change shared line on conflict branch");

  git(repoRoot, ["checkout", "main"]);
  writeRepoFile(repoRoot, "src/shared.txt", "main trunk shared line\n");
  writeRepoFile(repoRoot, "src/main-advance.ts", "export const mainAdvanced = true;\n");
  commitAll(repoRoot, "advance main shared line");

  git(repoRoot, ["checkout", "-b", "self-serving"]);
  writeRepoFile(
    repoRoot,
    "tests/self-serving.test.js",
    "import { it } from \"vitest\";\n\nit.skip(\"candidate skips the important assertion\", () => {});\n",
  );
  commitAll(repoRoot, "add self serving skipped test");

  git(repoRoot, ["checkout", "main"]);
  git(repoRoot, ["worktree", "add", "--detach", candidateVerifyRoot, "candidate"]);
  return { repoRoot, candidateVerifyRoot };
}

function passingNodeArgv(label: string): string[] {
  return [process.execPath, "-e", "console.log(" + JSON.stringify(label) + ");"];
}

function createReviewIntegrationEnv(): ReviewIntegrationEnv {
  const tempRoot = mkdtempSync(join(tmpdir(), "go-m6-review-int-"));
  const dataDir = join(tempRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  const gitFixture = createGitFixture(tempRoot);
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  let currentNow = TEST_NOW_MS;
  const coreBridgeService = createCoreBridgeService(host.bb);
  const sqliteRepo = createReviewGateSqliteRepo(host.bb, {
    nowFn: () => currentNow,
  });
  const reviewGateService = createReviewGateService({
    sqliteRepo,
    hostCaller: createReviewHostClientRepo(host.bb, { allowLocalHostFallback: true }),
    coreBridgeService,
    nowFn: () => currentNow,
  });
  host.bb.rpc.register(reviewRpcContract, createReviewRpcHandlers({
    reviewGateService,
    coreBridgeService,
  }));
  registerReviewTools(host.bb, {
    reviewGateService,
    coreBridgeService,
  });

  return {
    tempRoot,
    dataDir,
    repoRoot: gitFixture.repoRoot,
    candidateVerifyRoot: gitFixture.candidateVerifyRoot,
    host,
    coreBridgeService,
    sqliteRepo,
    reviewGateService,
    now() {
      return currentNow;
    },
    setNow(nowMs: number) {
      currentNow = nowMs;
    },
  };
}

async function disposeReviewIntegrationEnv(env: ReviewIntegrationEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    rmSync(env.tempRoot, { recursive: true, force: true });
  }
}

interface RunAttemptIds {
  runId: string;
  nodeId: string;
  attemptId: string;
}

function insertRunAndAttempt(
  env: ReviewIntegrationEnv,
  label: string,
): RunAttemptIds {
  const ids = {
    runId: "run-" + label,
    nodeId: "node-" + label,
    attemptId: "attempt-" + label,
  };
  const database = env.host.bb.storage.database();
  const now = env.now();
  database
    .prepare(
      "INSERT INTO dag_runs (run_id, project_id, title, route_kind, project_mode, status, contract_version, " +
        "contract_sha, created_at, updated_at) VALUES (?, ?, ?, 'feature', 'brownfield', 'active', ?, ?, ?, ?)",
    )
    .run(
      ids.runId,
      "proj-" + label,
      "Review integration " + label,
      AUTHORITATIVE_CONTRACT_VERSION,
      AUTHORITATIVE_CONTRACT_SHA,
      now,
      now,
    );
  database
    .prepare(
      "INSERT INTO execution_attempts (attempt_id, run_id, node_id, wave_index, attempt_number, fencing_token, " +
        "is_pilot, provider_group, model_id, worktree_path, branch_name, base_sha, status, last_heartbeat_at, " +
        "started_at, ended_at, termination_reason) VALUES (?, ?, ?, 0, 1, ?, 1, 'alpha', 'claude-opus-5-5', ?, ?, ?, " +
        "'running', ?, ?, NULL, NULL)",
    )
    .run(
      ids.attemptId,
      ids.runId,
      ids.nodeId,
      "fence-" + label,
      env.repoRoot,
      "orchestrator/" + label,
      BASE_SHA,
      now,
      now,
    );
  return ids;
}

function makeStage0Input(
  env: ReviewIntegrationEnv,
  ids: RunAttemptIds,
  overrides: Partial<ReviewRunStage0CallInput> = {},
): ReviewRunStage0CallInput {
  return {
    runId: ids.runId,
    nodeId: ids.nodeId,
    attemptId: ids.attemptId,
    hostId: "local",
    workspaceRoot: env.repoRoot,
    trunkRef: "main",
    candidateRef: "candidate",
    ownsPaths: ["src", "tests"],
    authorModel: "claude-opus-5-5",
    authorProviderGroup: "anthropic",
    fixLoopIndex: 0,
    contractVersion: 99,
    contractSha: "caller-spoofed-contract-sha",
    buildArgv: passingNodeArgv("build ok"),
    testArgv: passingNodeArgv("tests ok"),
    lintArgv: passingNodeArgv("lint ok"),
    gitleaksArgv: passingNodeArgv("gitleaks ok"),
    timeoutMs: 10000,
    ...overrides,
  };
}

async function createCleanCycle(
  env: ReviewIntegrationEnv,
  label: string,
  overrides: Partial<ReviewRunStage0CallInput> = {},
): Promise<{ ids: RunAttemptIds; output: ReviewRunStage0Output; cycle: ReviewCycleRecord }> {
  const ids = insertRunAndAttempt(env, label);
  const output = await env.reviewGateService.runStage0(makeStage0Input(env, ids, overrides));
  expect(output.ok).toBe(true);
  expect(output.stage0Passed).toBe(true);
  if (output.cycle === null) {
    throw new Error("clean Stage-0 did not persist a review cycle");
  }
  return { ids, output, cycle: output.cycle };
}

function makeFindingInput(overrides: Partial<ReviewFindingInput> = {}): ReviewFindingInput {
  return {
    ray: "code",
    finderModel: "gpt-6.3-astra",
    finderProviderGroup: "openai",
    severity: "major",
    filePath: "src/candidate-evidence.ts",
    lineStart: 1,
    lineEnd: 1,
    claim: "The candidate evidence export is present but is not consumed by the base module.",
    evidenceQuote: REAL_QUOTE,
    ...overrides,
  };
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter(part => part.type === "text").map(part => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
}

function realtimeTypes(env: ReviewIntegrationEnv): string[] {
  return env.host.harness.inspection.realtimeSignals
    .filter(signal => signal.channel === "graph-orchestrator")
    .map(signal => {
      if (typeof signal.payload !== "object" || signal.payload === null) {
        return "";
      }
      const type = (signal.payload as { type?: unknown }).type;
      return typeof type === "string" ? type : "";
    });
}

async function callHumanDecisionRpc(
  env: ReviewIntegrationEnv,
  input: {
    reviewId: string;
    expectedAcceptanceKey: string;
    decision: "approved" | "returned" | "closed_in_words";
  },
  caller: Record<string, unknown>,
): Promise<ReviewSubmitHumanDecisionOutput> {
  return await env.host.harness.behavior.callRpc("reviewSubmitHumanDecision", input, {
    experimental_caller: caller as { kind: "client" },
  }) as ReviewSubmitHumanDecisionOutput;
}

describe("review-gate service, persistence, host verification, and RPC integration", () => {
  it("runs a clean real Stage-0 scratch merge with Node check argv, cleans the scratch worktree, and uses authoritative contract binding", async () => {
    const env = createReviewIntegrationEnv();
    try {
      expect(REVIEW_GATE_MIGRATION_STATEMENTS).toHaveLength(4);
      const database = env.host.bb.storage.database();
      expect(database.name).not.toBe(":memory:");
      expect(database.name).toContain(tmpdir());
      expect(database.name.endsWith("data.db")).toBe(true);
      const migrationRows = database
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(migrationRows.map(row => row.id)).toEqual(
        Array.from({ length: 59 }, (_unused, index) => index),
      );

      const ids = insertRunAndAttempt(env, "clean-stage0");
      const missingRun = await env.reviewGateService.runStage0(makeStage0Input(env, ids, {
        runId: "run-missing",
      }));
      expect(missingRun).toMatchObject({
        ok: false,
        reasonCode: "run_not_found",
        cycle: null,
        receipt: null,
      });
      const mismatchedAttempt = await env.reviewGateService.runStage0(makeStage0Input(env, ids, {
        attemptId: "attempt-other",
      }));
      expect(mismatchedAttempt).toMatchObject({
        ok: false,
        reasonCode: "attempt_binding_mismatch",
        cycle: null,
        receipt: null,
      });

      const output = await env.reviewGateService.runStage0(makeStage0Input(env, ids));
      expect(output).toMatchObject({
        ok: true,
        reasonCode: "stage0_passed",
        stage0Passed: true,
        blockingReasons: [],
      });
      if (output.receipt === null || output.cycle === null) {
        throw new Error("clean Stage-0 did not return both receipt and cycle");
      }
      expect(output.receipt.mergeClean).toBe(true);
      expect(output.receipt.conflictingPaths).toEqual([]);
      expect(output.receipt.mergedTreeSha).not.toBe("");
      expect(output.receipt.checks.build).toMatchObject({ launched: true, exitCode: 0 });
      expect(output.receipt.checks.tests).toMatchObject({ launched: true, exitCode: 0 });
      expect(output.receipt.checks.lint).toMatchObject({ launched: true, exitCode: 0 });
      expect(output.receipt.checks.gitleaks).toMatchObject({ launched: true, findingsCount: 0 });
      expect(output.receipt.blastRadius.touchedPaths).toEqual(["src/candidate-evidence.ts"]);
      expect(output.receipt.blastRadius.outOfScopePaths).toEqual([]);
      expect(existsSync(output.receipt.scratchWorktreePath)).toBe(false);
      expect(existsSync(dirname(output.receipt.scratchWorktreePath))).toBe(false);

      expect(output.cycle.mergeLane).toBe("pending");
      expect(output.cycle.trunkCarryEligible).toBeNull();
      expect(output.cycle.trunkCarryReason).toBeNull();
      expect(output.cycle.contractVersion).toBe(AUTHORITATIVE_CONTRACT_VERSION);
      expect(output.cycle.contractSha).toBe(AUTHORITATIVE_CONTRACT_SHA);
      expect(output.cycle.authorModelFamily).toBe("anthropic");
      expect(output.cycle.acceptanceKey).toMatch(/^[0-9a-f]{64}$/);
      expect(realtimeTypes(env)).toContain("review.stage0.completed");
      expect(env.coreBridgeService.activeOperationCount()).toBe(0);
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("projects the Zero-Leak allowlist into Stage-0 check subprocesses without leaking secrets", async () => {
    const env = createReviewIntegrationEnv();
    const managedKeys = ["PATH", "OPENAI_API_KEY", "STAGE0_PROBE_SECRET"];
    const originalValues = new Map<string, string | undefined>(
      managedKeys.map(key => [key, process.env[key]]),
    );
    const restoreEnvironment = () => {
      for (const key of managedKeys) {
        const originalValue = originalValues.get(key);
        if (originalValue === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalValue;
        }
      }
    };

    try {
      const originalPath = process.env.PATH ?? (process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin");
      process.env.PATH = originalPath;
      process.env.OPENAI_API_KEY = "stage0-openai-secret-must-not-leak";
      process.env.STAGE0_PROBE_SECRET = "stage0-probe-secret-must-not-leak";
      const ids = insertRunAndAttempt(env, "zero-leak-stage0");
      const output = await env.reviewGateService.runStage0(makeStage0Input(env, ids, {
        buildArgv: undefined,
        testArgv: [
          process.execPath,
          "-e",
          "process.stdout.write(JSON.stringify(process.env))",
        ],
        lintArgv: undefined,
        gitleaksArgv: undefined,
      }));

      expect(output).toMatchObject({
        ok: true,
        reasonCode: "stage0_passed",
        stage0Passed: true,
      });
      if (output.receipt === null) {
        throw new Error("Zero-Leak Stage-0 did not return a receipt");
      }
      const outputSnippet = output.receipt.checks.tests.outputSnippet;
      expect(output.receipt.checks.tests.exitCode).toBe(0);
      expect(outputSnippet).not.toContain("stage0-openai-secret-must-not-leak");
      expect(outputSnippet).not.toContain("stage0-probe-secret-must-not-leak");
      expect(outputSnippet).not.toContain("OPENAI_API_KEY");
      expect(outputSnippet).not.toContain("STAGE0_PROBE_SECRET");
      const childEnv = JSON.parse(outputSnippet) as Record<string, string>;
      expect(childEnv.PATH).toBe(originalPath);
    } finally {
      restoreEnvironment();
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("detects a real Git merge conflict and immediately hard-escalates the initial review cycle", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const ids = insertRunAndAttempt(env, "conflict-stage0");
      const output = await env.reviewGateService.runStage0(makeStage0Input(env, ids, {
        candidateRef: "conflict",
      }));

      expect(output).toMatchObject({
        ok: true,
        reasonCode: "stage0_failed",
        stage0Passed: false,
      });
      expect(output.blockingReasons).toContain("merge_conflict");
      if (output.receipt === null || output.cycle === null) {
        throw new Error("conflict Stage-0 did not return both receipt and cycle");
      }
      expect(output.receipt.mergeClean).toBe(false);
      expect(output.receipt.conflictingPaths).toEqual(["src/shared.txt"]);
      expect(output.receipt.mergedTreeSha).toBe("");
      expect(output.receipt.checks.build.launched).toBe(false);
      expect(output.cycle.mergeLane).toBe("red_hard_escalation");
      expect(existsSync(output.receipt.scratchWorktreePath)).toBe(false);
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("fails Stage-0 closed when the candidate diff adds an it.skip self-serving test", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const ids = insertRunAndAttempt(env, "self-serving-stage0");
      const output = await env.reviewGateService.runStage0(makeStage0Input(env, ids, {
        candidateRef: "self-serving",
      }));

      expect(output).toMatchObject({
        ok: true,
        reasonCode: "stage0_failed",
        stage0Passed: false,
      });
      expect(output.blockingReasons).toContain("self_serving_test_violation");
      if (output.receipt === null || output.cycle === null) {
        throw new Error("self-serving Stage-0 did not return both receipt and cycle");
      }
      expect(output.receipt.mergeClean).toBe(true);
      expect(output.receipt.checks.tests.exitCode).toBe(0);
      expect(output.receipt.checks.tests.selfServingTestViolation).toBe(true);
      expect(output.receipt.checks.tests.selfServingDetails.join("\n")).toContain("added_skipped_test");
      expect(output.cycle.mergeLane).toBe("red_hard_escalation");
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("enforces Model-Inversion fail-closed before inserting any finding", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const { cycle } = await createCleanCycle(env, "inversion", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });

      const missing = env.reviewGateService.submitFindings({
        reviewId: "rev-missing",
        findings: [makeFindingInput()],
      });
      expect(missing).toMatchObject({
        ok: false,
        reasonCode: "review_not_found",
        findings: [],
      });

      const sameFamily = env.reviewGateService.submitFindings({
        reviewId: cycle.reviewId,
        findings: [makeFindingInput({
          finderModel: "claude-sonnet-5-2",
          finderProviderGroup: "anthropic",
        })],
      });
      expect(sameFamily).toMatchObject({
        ok: false,
        reasonCode: "model_inversion_violation",
        findings: [],
      });
      expect(sameFamily.rejectedReasons.join("\n")).toContain("claude-sonnet");
      expect(env.sqliteRepo.listFindingsForReview(cycle.reviewId)).toEqual([]);

      const inverted = env.reviewGateService.submitFindings({
        reviewId: cycle.reviewId,
        findings: [makeFindingInput()],
      });
      expect(inverted).toMatchObject({
        ok: true,
        reasonCode: "findings_submitted",
        rejectedReasons: [],
      });
      expect(inverted.findings).toHaveLength(1);
      expect(env.sqliteRepo.listFindingsForReview(cycle.reviewId)).toHaveLength(1);
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("verifies real verbatim evidence and suppresses ten nitpicks plus one fabricated quote above the 90 percent noise bar", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const { cycle } = await createCleanCycle(env, "verify-finder", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const nitpicks: ReviewFindingInput[] = Array.from({ length: 10 }, (_unused, index) =>
        makeFindingInput({
          severity: "nit",
          claim: "nitpick formatting preference " + String(index),
          evidenceQuote: "formatting nit " + String(index),
        })
      );
      const fabricated = makeFindingInput({
        severity: "blocker",
        claim: "Fabricated blocker quote claims a dangerous branch exists.",
        evidenceQuote: "this exact quote was fabricated by the critic",
      });
      const real = makeFindingInput({
        severity: "major",
        claim: "The candidate evidence export is real and verbatim grounded.",
        evidenceQuote: REAL_QUOTE,
      });
      const submitted = env.reviewGateService.submitFindings({
        reviewId: cycle.reviewId,
        findings: [...nitpicks, fabricated, real],
      });
      expect(submitted.ok).toBe(true);
      expect(submitted.findings).toHaveLength(12);

      const sameFamilyVerifier = await env.reviewGateService.verifyFindings({
        reviewId: cycle.reviewId,
        hostId: "local",
        workspaceRoot: env.candidateVerifyRoot,
        verifierModel: "claude-sonnet-5-2",
        verifierProviderGroup: "anthropic",
      });
      expect(sameFamilyVerifier).toMatchObject({
        ok: false,
        reasonCode: "model_inversion_violation",
        findings: [],
      });
      expect(env.sqliteRepo.listFindingsForReview(cycle.reviewId).every(finding =>
        finding.verifierStatus === "pending"
      )).toBe(true);

      const verified = await env.reviewGateService.verifyFindings({
        reviewId: cycle.reviewId,
        hostId: "local",
        workspaceRoot: env.candidateVerifyRoot,
        verifierModel: "gemini-3.1-pro",
        verifierProviderGroup: "google",
      });
      expect(verified).toMatchObject({
        ok: true,
        reasonCode: "findings_verified",
        confirmedBlockersCount: 0,
        confirmedMajorsCount: 1,
        suppressedNoiseCount: 10,
        unverifiableCount: 1,
      });
      expect(verified.noiseSuppressionRatio).toBe(11 / 12);
      expect(verified.noiseSuppressionRatio).toBeGreaterThan(0.90);
      const byEvidenceQuote = new Map(verified.findings.map(finding => [finding.evidenceQuote, finding]));
      expect(byEvidenceQuote.get(REAL_QUOTE)).toMatchObject({
        verifierStatus: "confirmed",
        verifierModel: "gemini-3.1-pro",
      });
      expect(byEvidenceQuote.get("this exact quote was fabricated by the critic")).toMatchObject({
        verifierStatus: "unverifiable",
      });
      expect(verified.findings.filter(finding => finding.verifierStatus === "suppressed_noise")).toHaveLength(10);
      expect(realtimeTypes(env)).toContain("review.findings.verified");
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("fails closed with pending_findings_unverified when a submitted security blocker is still pending", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const { cycle } = await createCleanCycle(env, "pending-findings", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const submitted = env.reviewGateService.submitFindings({
        reviewId: cycle.reviewId,
        findings: [makeFindingInput({
          ray: "security",
          severity: "blocker",
          claim: "A pending security blocker must never be bypassed into a green verdict.",
        })],
      });
      expect(submitted).toMatchObject({ ok: true, reasonCode: "findings_submitted" });
      expect(submitted.findings[0]?.verifierStatus).toBe("pending");

      const verdict = env.reviewGateService.computeVerdict({
        reviewId: cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(verdict).toMatchObject({
        ok: false,
        reasonCode: "pending_findings_unverified",
        verdict: null,
      });
      expect(verdict.cycle?.reviewId).toBe(cycle.reviewId);
      const toolVerdictRaw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_review_verdict",
        {
          reviewId: cycle.reviewId,
          riskLevel: "standard",
          interveningTrunkChangedPaths: [],
          ownsPaths: ["src"],
          checkPaths: ["tests"],
        },
      );
      const toolVerdict = parseToolJson(toolVerdictRaw) as unknown as ReviewComputeVerdictOutput;
      expect(toolVerdict).toMatchObject({
        ok: false,
        reasonCode: "pending_findings_unverified",
        verdict: null,
      });
      expect(toolVerdict.cycle?.reviewId).toBe(cycle.reviewId);
      expect(env.sqliteRepo.getReviewCycle(cycle.reviewId)?.mergeLane).toBe("pending");
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("invalidates a prior green verdict when a late pending finding arrives", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const { cycle } = await createCleanCycle(env, "late-pending-invalidation", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const greenVerdict = env.reviewGateService.computeVerdict({
        reviewId: cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(greenVerdict.verdict?.lane).toBe("green_auto");
      if (greenVerdict.verdict === null) {
        throw new Error("green verdict was not computed before late finding submission");
      }
      const oldKey = greenVerdict.verdict.acceptanceKey;

      const submitted = env.reviewGateService.submitFindings({
        reviewId: cycle.reviewId,
        findings: [makeFindingInput({
          ray: "security",
          severity: "blocker",
          claim: "A late pending security blocker invalidates the prior green verdict.",
        })],
      });
      expect(submitted).toMatchObject({ ok: true, reasonCode: "findings_submitted" });

      const invalidatedCycle = env.sqliteRepo.getReviewCycle(cycle.reviewId);
      expect(invalidatedCycle).toMatchObject({
        mergeLane: "pending",
        trunkCarryEligible: null,
        trunkCarryReason: null,
        humanDecision: null,
        humanDecidedAt: null,
      });
      expect(invalidatedCycle?.acceptanceKey).not.toBe(oldKey);
      if (invalidatedCycle === null) {
        throw new Error("late finding submission removed the review cycle");
      }

      const verdict = env.reviewGateService.computeVerdict({
        reviewId: cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(verdict).toMatchObject({
        ok: false,
        reasonCode: "pending_findings_unverified",
        verdict: null,
      });

      for (const expectedAcceptanceKey of [oldKey, invalidatedCycle.acceptanceKey]) {
        const decision = env.reviewGateService.submitHumanDecision({
          reviewId: cycle.reviewId,
          expectedAcceptanceKey,
          decision: "approved",
        });
        expect(decision).toMatchObject({
          ok: false,
          reasonCode: "human_decision_not_applicable_for_lane",
        });
        expect(decision.cycle?.humanDecision).toBeNull();
      }
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("rejects human decisions on pending and green lanes even with exact acceptance keys", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const { cycle } = await createCleanCycle(env, "lane-gated-human-decision", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });

      const pendingDecision = env.reviewGateService.submitHumanDecision({
        reviewId: cycle.reviewId,
        expectedAcceptanceKey: cycle.acceptanceKey,
        decision: "approved",
      });
      expect(pendingDecision).toMatchObject({
        ok: false,
        reasonCode: "human_decision_not_applicable_for_lane",
      });
      expect(pendingDecision.cycle?.mergeLane).toBe("pending");

      const greenVerdict = env.reviewGateService.computeVerdict({
        reviewId: cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(greenVerdict.verdict?.lane).toBe("green_auto");
      if (greenVerdict.verdict === null) {
        throw new Error("green verdict was not computed for lane guard verification");
      }
      const greenDecision = env.reviewGateService.submitHumanDecision({
        reviewId: cycle.reviewId,
        expectedAcceptanceKey: greenVerdict.verdict.acceptanceKey,
        decision: "approved",
      });
      expect(greenDecision).toMatchObject({
        ok: false,
        reasonCode: "human_decision_not_applicable_for_lane",
      });
      expect(greenDecision.cycle?.mergeLane).toBe("green_auto");
      expect(env.sqliteRepo.getReviewCycle(cycle.reviewId)?.humanDecision).toBeNull();
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("computes green, yellow, and red verdicts, blocks trunk-carry after human consent, and enforces acceptance-key CAS plus trusted callers", async () => {
    const env = createReviewIntegrationEnv();
    try {
      const green = await createCleanCycle(env, "verdict-green", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const greenVerdictOutput = env.reviewGateService.computeVerdict({
        reviewId: green.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: ["docs/unrelated.md"],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(greenVerdictOutput).toMatchObject({
        ok: true,
        reasonCode: "verdict_computed",
      });
      if (greenVerdictOutput.verdict === null) {
        throw new Error("green verdict was not computed");
      }
      expect(greenVerdictOutput.verdict.lane).toBe("green_auto");
      expect(greenVerdictOutput.verdict.trunkCarryEligible).toBe(true);
      expect(greenVerdictOutput.verdict.trunkCarryReason).toBe("disjoint_trunk_carry_valid");
      expect(greenVerdictOutput.cycle?.trunkCarryEligible).toBe(true);
      expect(greenVerdictOutput.cycle?.trunkCarryReason).toBe("disjoint_trunk_carry_valid");

      const overlapCycle = await createCleanCycle(env, "verdict-overlap", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const overlapVerdict = env.reviewGateService.computeVerdict({
        reviewId: overlapCycle.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: ["src/candidate-evidence.ts"],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(overlapVerdict.verdict?.trunkCarryEligible).toBe(false);
      expect(overlapVerdict.verdict?.trunkCarryReason).toBe("trunk_overlap_invalidates_carry");
      expect(overlapVerdict.cycle?.trunkCarryEligible).toBe(false);
      expect(overlapVerdict.cycle?.trunkCarryReason).toBe("trunk_overlap_invalidates_carry");

      const yellowCycle = await createCleanCycle(env, "verdict-yellow", {
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      });
      const yellowVerdict = env.reviewGateService.computeVerdict({
        reviewId: yellowCycle.cycle.reviewId,
        riskLevel: "high_risk",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(yellowVerdict.verdict?.lane).toBe("yellow_60s_card");
      if (yellowVerdict.verdict === null) {
        throw new Error("yellow verdict was not computed");
      }

      const exactKey = yellowVerdict.verdict.acceptanceKey;
      const staleDecision = await callHumanDecisionRpc(env, {
        reviewId: yellowCycle.cycle.reviewId,
        expectedAcceptanceKey: "0".repeat(64),
        decision: "approved",
      }, { kind: "client" });
      expect(staleDecision).toMatchObject({
        ok: false,
        reasonCode: "acceptance_key_mismatch",
      });
      const untrustedDecision = await callHumanDecisionRpc(env, {
        reviewId: yellowCycle.cycle.reviewId,
        expectedAcceptanceKey: exactKey,
        decision: "approved",
      }, { kind: "agent", role: "worker" });
      expect(untrustedDecision).toMatchObject({
        ok: false,
        reasonCode: "human_decision_caller_forbidden",
        cycle: null,
      });
      const trustedDecision = await callHumanDecisionRpc(env, {
        reviewId: yellowCycle.cycle.reviewId,
        expectedAcceptanceKey: exactKey,
        decision: "approved",
      }, { kind: "client" });
      expect(trustedDecision).toMatchObject({
        ok: true,
        reasonCode: "decision_recorded",
      });
      expect(trustedDecision.cycle?.humanDecision).toBe("approved");
      expect(trustedDecision.cycle?.trunkCarryEligible).toBe(false);
      expect(trustedDecision.cycle?.trunkCarryReason).toBe("human_consent_never_carries");

      const carryAfterConsent = env.reviewGateService.computeVerdict({
        reviewId: yellowCycle.cycle.reviewId,
        riskLevel: "high_risk",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(carryAfterConsent.verdict?.trunkCarryEligible).toBe(false);
      expect(carryAfterConsent.verdict?.trunkCarryReason).toBe("human_consent_never_carries");
      expect(carryAfterConsent.cycle?.trunkCarryEligible).toBe(false);
      expect(carryAfterConsent.cycle?.trunkCarryReason).toBe("human_consent_never_carries");

      const redIds = insertRunAndAttempt(env, "verdict-red-fixloops");
      const redStage0 = await env.reviewGateService.runStage0(makeStage0Input(env, redIds, {
        fixLoopIndex: 2,
        buildArgv: undefined,
        testArgv: undefined,
        lintArgv: undefined,
        gitleaksArgv: undefined,
      }));
      if (redStage0.cycle === null) {
        throw new Error("red fix-loop Stage-0 did not persist a cycle");
      }
      const redFinding = env.reviewGateService.submitFindings({
        reviewId: redStage0.cycle.reviewId,
        findings: [makeFindingInput({ severity: "major" })],
      });
      const insertedFinding = redFinding.findings[0];
      if (insertedFinding === undefined) {
        throw new Error("red fix-loop finding was not inserted");
      }
      env.sqliteRepo.updateFindingVerifications(redStage0.cycle.reviewId, [{
        findingId: insertedFinding.findingId,
        verifierStatus: "confirmed",
        verifierModel: "gemini-3.1-pro",
        verifierReason: "verified_verbatim_in_merged_tree",
      }]);
      const redVerdict = env.reviewGateService.computeVerdict({
        reviewId: redStage0.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(redVerdict.verdict?.lane).toBe("red_hard_escalation");
      expect(redVerdict.verdict?.escalationReasons).toContain("max_fix_loops_exhausted");

      const conflictIds = insertRunAndAttempt(env, "verdict-red-stage0");
      const conflictStage0 = await env.reviewGateService.runStage0(makeStage0Input(env, conflictIds, {
        candidateRef: "conflict",
      }));
      if (conflictStage0.cycle === null) {
        throw new Error("conflict verdict Stage-0 did not persist a cycle");
      }
      const conflictVerdict = env.reviewGateService.computeVerdict({
        reviewId: conflictStage0.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      });
      expect(conflictVerdict.verdict?.lane).toBe("red_hard_escalation");
      expect(conflictVerdict.verdict?.escalationReasons).toEqual(
        expect.arrayContaining(["stage0_failed", "merge_conflict"]),
      );
      expect(realtimeTypes(env)).toContain("review.verdict.computed");
      expect(realtimeTypes(env)).toContain("review.human_decision.recorded");
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });

  it("serves all seven review RPC endpoints and both review agent tools end-to-end", async () => {
    const env = createReviewIntegrationEnv();
    try {
      expect(Object.keys(reviewRpcContract)).toHaveLength(7);
      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name)).toEqual([
        ...REVIEW_GATE_TOOL_NAMES,
      ]);

      const rpcIds = insertRunAndAttempt(env, "rpc-flow");
      const stage0 = await env.host.harness.behavior.callRpc(
        "reviewRunStage0",
        makeStage0Input(env, rpcIds, {
          buildArgv: undefined,
          testArgv: undefined,
          lintArgv: undefined,
          gitleaksArgv: undefined,
        }),
      ) as ReviewRunStage0Output;
      expect(stage0).toMatchObject({ ok: true, reasonCode: "stage0_passed" });
      if (stage0.cycle === null) {
        throw new Error("RPC Stage-0 did not persist a cycle");
      }

      const plan = await env.host.harness.behavior.callRpc("reviewPlanModelInversion", {
        authorModel: "claude-opus-5-5",
        authorProviderGroup: "anthropic",
        touchedPaths: ["src/candidate-evidence.ts"],
      }) as ReviewPlanModelInversionOutput;
      expect(plan).toMatchObject({ ok: true, reasonCode: "planned" });
      expect(plan.plan?.authorFamily).toBe("anthropic");
      expect(plan.plan?.rays.every(ray => ray.criticFamily !== "anthropic")).toBe(true);
      expect(plan.plan?.rays.find(ray => ray.ray === "visual_e2e")?.enabled).toBe(false);

      const submitted = await env.host.harness.behavior.callRpc("reviewSubmitFindings", {
        reviewId: stage0.cycle.reviewId,
        findings: [makeFindingInput()],
      }) as ReviewSubmitFindingsOutput;
      expect(submitted).toMatchObject({ ok: true, reasonCode: "findings_submitted" });

      const verified = await env.host.harness.behavior.callRpc("reviewVerifyFindings", {
        reviewId: stage0.cycle.reviewId,
        hostId: "local",
        workspaceRoot: env.candidateVerifyRoot,
        verifierModel: "gemini-3.1-pro",
        verifierProviderGroup: "google",
      }) as ReviewVerifyFindingsOutput;
      expect(verified).toMatchObject({
        ok: true,
        reasonCode: "findings_verified",
        confirmedMajorsCount: 1,
      });

      const verdict = await env.host.harness.behavior.callRpc("reviewComputeVerdict", {
        reviewId: stage0.cycle.reviewId,
        riskLevel: "standard",
        interveningTrunkChangedPaths: [],
        ownsPaths: ["src"],
        checkPaths: ["tests"],
      }) as ReviewComputeVerdictOutput;
      expect(verdict).toMatchObject({ ok: true, reasonCode: "verdict_computed" });
      expect(verdict.verdict?.lane).toBe("yellow_60s_card");
      if (verdict.verdict === null) {
        throw new Error("RPC verdict was not computed");
      }

      const human = await callHumanDecisionRpc(env, {
        reviewId: stage0.cycle.reviewId,
        expectedAcceptanceKey: verdict.verdict.acceptanceKey,
        decision: "approved",
      }, { kind: "client" });
      expect(human).toMatchObject({ ok: true, reasonCode: "decision_recorded" });

      const cycles = await env.host.harness.behavior.callRpc("reviewGetRunCycles", {
        runId: rpcIds.runId,
      }) as ReviewGetRunCyclesOutput;
      expect(cycles.runId).toBe(rpcIds.runId);
      expect(cycles.cycles).toHaveLength(1);
      expect(cycles.cycles[0]?.cycle.reviewId).toBe(stage0.cycle.reviewId);
      expect(cycles.cycles[0]?.findings).toHaveLength(1);

      const toolIds = insertRunAndAttempt(env, "tool-flow");
      const toolStage0Raw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_review_stage0",
        makeStage0Input(env, toolIds, {
          buildArgv: undefined,
          testArgv: undefined,
          lintArgv: undefined,
          gitleaksArgv: undefined,
        }),
      );
      const toolStage0 = parseToolJson(toolStage0Raw) as unknown as ReviewRunStage0Output;
      expect(toolStage0).toMatchObject({ ok: true, reasonCode: "stage0_passed" });
      if (toolStage0.cycle === null) {
        throw new Error("tool Stage-0 did not persist a cycle");
      }

      const toolVerdictRaw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_review_verdict",
        {
          reviewId: toolStage0.cycle.reviewId,
          riskLevel: "high_risk",
          interveningTrunkChangedPaths: [],
          ownsPaths: ["src"],
          checkPaths: ["tests"],
        },
      );
      const toolVerdict = parseToolJson(toolVerdictRaw) as unknown as ReviewComputeVerdictOutput;
      expect(toolVerdict).toMatchObject({ ok: true, reasonCode: "verdict_computed" });
      expect(toolVerdict.verdict?.lane).toBe("yellow_60s_card");
      expect(env.coreBridgeService.activeOperationCount()).toBe(0);
    } finally {
      await disposeReviewIntegrationEnv(env);
    }
  });
});
