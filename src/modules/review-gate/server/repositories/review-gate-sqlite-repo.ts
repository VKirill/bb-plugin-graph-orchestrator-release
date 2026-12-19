import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  reviewCycleRecordSchema,
  reviewFindingRecordSchema,
  type FindingVerifierStatus,
  type HumanMergeDecision,
  type MergeLane,
  type ResolvedMergeLane,
  type ReviewCycleRecord,
  type ReviewFindingInput,
  type ReviewFindingRecord,
  type ReviewModelFamily,
  type Stage0ScratchMergeReceipt,
} from "@/src/contracts/review-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import {
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS } from "@/src/modules/spec-planner/server";
import { EXECUTION_POOL_MIGRATION_STATEMENTS } from "@/src/modules/execution-pool/server";
import { computeAcceptanceKey } from "@/src/modules/review-gate";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export const REVIEW_GATE_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS review_cycles (review_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, attempt_id TEXT NOT NULL REFERENCES execution_attempts(attempt_id) ON DELETE CASCADE, fix_loop_index INTEGER NOT NULL DEFAULT 0, contract_version INTEGER NOT NULL, contract_sha TEXT NOT NULL, trunk_sha TEXT NOT NULL, candidate_tree_sha TEXT NOT NULL, stage0_passed INTEGER NOT NULL, stage0_receipt_json TEXT NOT NULL, author_model_family TEXT NOT NULL, merge_lane TEXT NOT NULL, acceptance_key TEXT NOT NULL, trunk_carry_eligible INTEGER, trunk_carry_reason TEXT, human_decision TEXT, human_decided_at INTEGER, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS review_findings (finding_id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES review_cycles(review_id) ON DELETE CASCADE, ray TEXT NOT NULL, finder_model TEXT NOT NULL, severity TEXT NOT NULL, file_path TEXT NOT NULL, line_start INTEGER, line_end INTEGER, claim TEXT NOT NULL, evidence_quote TEXT NOT NULL, verifier_status TEXT NOT NULL DEFAULT 'pending', verifier_model TEXT, verifier_reason TEXT, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_review_cycles_run_node ON review_cycles (run_id, node_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_review_findings_review ON review_findings (review_id, verifier_status)",
];

export interface ReviewGateSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface RunContractInfo {
  exists: boolean;
  contractVersion: number;
  contractSha: string | null;
}

export interface InsertReviewCycleInput {
  reviewId?: string;
  runId: string;
  nodeId: string;
  attemptId: string;
  fixLoopIndex: number;
  contractVersion: number;
  contractSha: string;
  trunkSha: string;
  candidateTreeSha: string;
  stage0Passed: boolean;
  stage0Receipt: Stage0ScratchMergeReceipt;
  authorModelFamily: ReviewModelFamily;
  mergeLane: MergeLane;
  acceptanceKey: string;
  nowMs?: number;
}

export interface ReviewFindingVerificationUpdate {
  findingId: string;
  verifierStatus: FindingVerifierStatus;
  verifierModel: string;
  verifierReason: string;
}

export interface UpdateCycleVerdictInput {
  reviewId: string;
  mergeLane: ResolvedMergeLane;
  acceptanceKey: string;
  trunkCarryEligible: boolean;
  trunkCarryReason: string;
}

export interface RecordHumanDecisionCasInput {
  reviewId: string;
  expectedAcceptanceKey: string;
  decision: HumanMergeDecision;
  decidedAt?: number;
}

type RecordHumanDecisionCasFailureReason =
  | "review_not_found"
  | "human_decision_not_applicable_for_lane"
  | "pending_findings_unverified"
  | "acceptance_key_mismatch"
  | "already_decided";

export type RecordHumanDecisionCasResult =
  | { ok: true; cycle: ReviewCycleRecord }
  | {
      ok: false;
      reason: RecordHumanDecisionCasFailureReason;
      cycle: ReviewCycleRecord | null;
    };

export interface ReviewCycleWithFindings {
  cycle: ReviewCycleRecord;
  findings: ReviewFindingRecord[];
}

export interface ReviewGateSqliteRepo {
  migrate(): void;
  getRunContractInfo(runId: string): RunContractInfo;
  verifyAttemptBinding(runId: string, nodeId: string, attemptId: string): boolean;
  insertReviewCycle(input: InsertReviewCycleInput): ReviewCycleRecord;
  getReviewCycle(reviewId: string): ReviewCycleRecord | null;
  insertReviewFindings(
    reviewId: string,
    findings: readonly ReviewFindingInput[],
    nowMs?: number,
  ): ReviewFindingRecord[];
  listFindingsForReview(reviewId: string): ReviewFindingRecord[];
  updateFindingVerifications(
    reviewId: string,
    updates: readonly ReviewFindingVerificationUpdate[],
  ): ReviewFindingRecord[];
  updateCycleVerdict(input: UpdateCycleVerdictInput): ReviewCycleRecord | null;
  recordHumanDecisionCas(input: RecordHumanDecisionCasInput): RecordHumanDecisionCasResult;
  getReviewCycleWithFindings(reviewId: string): ReviewCycleWithFindings | null;
  listRunReviewCycles(runId: string): ReviewCycleWithFindings[];
}

interface ReviewCycleRow {
  review_id: string;
  run_id: string;
  node_id: string;
  attempt_id: string;
  fix_loop_index: number;
  contract_version: number;
  contract_sha: string;
  trunk_sha: string;
  candidate_tree_sha: string;
  stage0_passed: number;
  stage0_receipt_json: string;
  author_model_family: string;
  merge_lane: string;
  acceptance_key: string;
  trunk_carry_eligible: number | null;
  trunk_carry_reason: string | null;
  human_decision: string | null;
  human_decided_at: number | null;
  created_at: number;
}

interface ReviewFindingRow {
  finding_id: string;
  review_id: string;
  ray: string;
  finder_model: string;
  severity: string;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  claim: string;
  evidence_quote: string;
  verifier_status: string;
  verifier_model: string | null;
  verifier_reason: string | null;
  created_at: number;
}

const REVIEW_CYCLE_COLUMNS =
  "review_id, run_id, node_id, attempt_id, fix_loop_index, contract_version, contract_sha, " +
  "trunk_sha, candidate_tree_sha, stage0_passed, stage0_receipt_json, author_model_family, " +
  "merge_lane, acceptance_key, trunk_carry_eligible, trunk_carry_reason, human_decision, human_decided_at, created_at";

const REVIEW_FINDING_COLUMNS =
  "finding_id, review_id, ray, finder_model, severity, file_path, line_start, line_end, claim, " +
  "evidence_quote, verifier_status, verifier_model, verifier_reason, created_at";

function sqliteCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
}

function sqliteErrorName(error: unknown): string {
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name !== "") {
      return name;
    }
  }
  return typeof error;
}

function sqliteErrorContext(error: unknown): { code: unknown; name: string } {
  return { code: sqliteCode(error), name: sqliteErrorName(error) };
}

function stringifyJson(value: unknown): string {
  const serialized = JSON.stringify(value === undefined ? null : value);
  return serialized === undefined ? "null" : serialized;
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function toReviewCycleRecord(row: ReviewCycleRow): ReviewCycleRecord {
  return reviewCycleRecordSchema.parse({
    reviewId: row.review_id,
    runId: row.run_id,
    nodeId: row.node_id,
    attemptId: row.attempt_id,
    fixLoopIndex: row.fix_loop_index,
    contractVersion: row.contract_version,
    contractSha: row.contract_sha,
    trunkSha: row.trunk_sha,
    candidateTreeSha: row.candidate_tree_sha,
    stage0Passed: row.stage0_passed !== 0,
    stage0Receipt: parseJson(row.stage0_receipt_json),
    authorModelFamily: row.author_model_family,
    mergeLane: row.merge_lane,
    acceptanceKey: row.acceptance_key,
    trunkCarryEligible: row.trunk_carry_eligible === null ? null : row.trunk_carry_eligible !== 0,
    trunkCarryReason: row.trunk_carry_reason,
    humanDecision: row.human_decision,
    humanDecidedAt: row.human_decided_at,
    createdAt: row.created_at,
  });
}

function toReviewFindingRecord(row: ReviewFindingRow): ReviewFindingRecord {
  return reviewFindingRecordSchema.parse({
    findingId: row.finding_id,
    reviewId: row.review_id,
    ray: row.ray,
    finderModel: row.finder_model,
    severity: row.severity,
    filePath: row.file_path,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    claim: row.claim,
    evidenceQuote: row.evidence_quote,
    verifierStatus: row.verifier_status,
    verifierModel: row.verifier_model,
    verifierReason: row.verifier_reason,
    createdAt: row.created_at,
  });
}

function readReviewCycleRow(
  database: Database.Database,
  reviewId: string,
): ReviewCycleRow | null {
  const row = database
    .prepare("SELECT " + REVIEW_CYCLE_COLUMNS + " FROM review_cycles WHERE review_id = ?")
    .get(reviewId) as ReviewCycleRow | undefined;
  return row === undefined ? null : row;
}

function listReviewCycleRows(database: Database.Database, runId: string): ReviewCycleRow[] {
  return database
    .prepare(
      "SELECT " + REVIEW_CYCLE_COLUMNS + " FROM review_cycles WHERE run_id = ? " +
        "ORDER BY created_at ASC, rowid ASC",
    )
    .all(runId) as ReviewCycleRow[];
}

function readReviewFindingRow(
  database: Database.Database,
  findingId: string,
): ReviewFindingRow | null {
  const row = database
    .prepare("SELECT " + REVIEW_FINDING_COLUMNS + " FROM review_findings WHERE finding_id = ?")
    .get(findingId) as ReviewFindingRow | undefined;
  return row === undefined ? null : row;
}

function listReviewFindingRows(
  database: Database.Database,
  reviewId: string,
): ReviewFindingRow[] {
  return database
    .prepare(
      "SELECT " + REVIEW_FINDING_COLUMNS + " FROM review_findings WHERE review_id = ? " +
        "ORDER BY created_at ASC, rowid ASC",
    )
    .all(reviewId) as ReviewFindingRow[];
}

function countReviewFindings(database: Database.Database, reviewId: string): number {
  const row = database
    .prepare("SELECT COUNT(*) AS count FROM review_findings WHERE review_id = ?")
    .get(reviewId) as { count: number };
  return row.count;
}

function countPendingReviewFindings(database: Database.Database, reviewId: string): number {
  const row = database
    .prepare(
      "SELECT COUNT(*) AS count FROM review_findings " +
        "WHERE review_id = ? AND verifier_status = 'pending'",
    )
    .get(reviewId) as { count: number };
  return row.count;
}

export function createReviewGateSqliteRepo(
  bb: BbPluginApi,
  options?: ReviewGateSqliteRepoOptions,
): ReviewGateSqliteRepo {
  const logger = options?.logger ?? createLogger("ReviewGateSqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    return db;
  }

  function logSqlError(
    method: string,
    message: string,
    error: unknown,
    context: Record<string, unknown> = {},
  ): void {
    logger.error(method, message, {
      ...context,
      ...sqliteErrorContext(error),
    });
  }

  function migrate(): void {
    try {
      const target = ensureDb();
      target.pragma("foreign_keys = ON");
      const statements = [
        ...CORE_BRIDGE_MIGRATION_STATEMENTS,
        ...DAG_SQLITE_MIGRATION_STATEMENTS,
        ...MEMORY_HUB_MIGRATION_STATEMENTS,
        ...PM_ROOM_MIGRATION_STATEMENTS,
        ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
        ...SPEC_PLANNER_MIGRATION_STATEMENTS,
        ...EXECUTION_POOL_MIGRATION_STATEMENTS,
        ...REVIEW_GATE_MIGRATION_STATEMENTS,
      ];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "Review gate SQLite migrations applied", {
        statementCount: statements.length,
        reviewGateStatementCount: REVIEW_GATE_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logSqlError("migrate", "Failed to migrate review gate SQLite schema", error);
      throw error;
    }
  }

  function getRunContractInfo(runId: string): RunContractInfo {
    try {
      const row = ensureDb()
        .prepare("SELECT contract_version, contract_sha FROM dag_runs WHERE run_id = ? LIMIT 1")
        .get(runId) as { contract_version: number; contract_sha: string | null } | undefined;
      if (row === undefined) {
        return { exists: false, contractVersion: 0, contractSha: null };
      }
      return {
        exists: true,
        contractVersion: row.contract_version,
        contractSha: row.contract_sha,
      };
    } catch (error) {
      logSqlError("getRunContractInfo", "Failed to read DAG run contract info", error, { runId });
      throw error;
    }
  }

  function verifyAttemptBinding(runId: string, nodeId: string, attemptId: string): boolean {
    try {
      const row = ensureDb()
        .prepare(
          "SELECT 1 AS present FROM execution_attempts " +
            "WHERE attempt_id = ? AND run_id = ? AND node_id = ? LIMIT 1",
        )
        .get(attemptId, runId, nodeId) as { present: number } | undefined;
      return row !== undefined;
    } catch (error) {
      logSqlError("verifyAttemptBinding", "Failed to verify execution attempt binding", error, {
        runId,
        nodeId,
        attemptId,
      });
      throw error;
    }
  }

  function insertReviewCycle(input: InsertReviewCycleInput): ReviewCycleRecord {
    try {
      const database = ensureDb();
      const reviewId = input.reviewId ?? "rev_" + randomUUID();
      const now = input.nowMs ?? nowFn();
      const cycle = database
        .transaction((): ReviewCycleRecord => {
          database
            .prepare(
              "INSERT INTO review_cycles (review_id, run_id, node_id, attempt_id, fix_loop_index, " +
                "contract_version, contract_sha, trunk_sha, candidate_tree_sha, stage0_passed, " +
                "stage0_receipt_json, author_model_family, merge_lane, acceptance_key, trunk_carry_eligible, " +
                "trunk_carry_reason, human_decision, human_decided_at, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)",
            )
            .run(
              reviewId,
              input.runId,
              input.nodeId,
              input.attemptId,
              input.fixLoopIndex,
              input.contractVersion,
              input.contractSha,
              input.trunkSha,
              input.candidateTreeSha,
              input.stage0Passed ? 1 : 0,
              stringifyJson(input.stage0Receipt),
              input.authorModelFamily,
              input.mergeLane,
              input.acceptanceKey,
              now,
            );
          const row = readReviewCycleRow(database, reviewId);
          if (row === null) {
            throw new Error("review cycle insert did not produce a readable row");
          }
          return toReviewCycleRecord(row);
        })
        .immediate();
      logger.info("insertReviewCycle", "Review cycle inserted", {
        reviewId: cycle.reviewId,
        runId: cycle.runId,
        nodeId: cycle.nodeId,
        attemptId: cycle.attemptId,
        mergeLane: cycle.mergeLane,
      });
      return cycle;
    } catch (error) {
      logSqlError("insertReviewCycle", "Failed to insert review cycle", error, {
        runId: input.runId,
        nodeId: input.nodeId,
        attemptId: input.attemptId,
      });
      throw error;
    }
  }

  function getReviewCycle(reviewId: string): ReviewCycleRecord | null {
    try {
      const row = readReviewCycleRow(ensureDb(), reviewId);
      return row === null ? null : toReviewCycleRecord(row);
    } catch (error) {
      logSqlError("getReviewCycle", "Failed to read review cycle", error, { reviewId });
      throw error;
    }
  }

  function insertReviewFindings(
    reviewId: string,
    findings: readonly ReviewFindingInput[],
    nowMs?: number,
  ): ReviewFindingRecord[] {
    try {
      const database = ensureDb();
      const now = nowMs ?? nowFn();
      const records = database
        .transaction((): ReviewFindingRecord[] => {
          const insertFinding = database.prepare(
            "INSERT INTO review_findings (finding_id, review_id, ray, finder_model, severity, file_path, " +
              "line_start, line_end, claim, evidence_quote, verifier_status, verifier_model, verifier_reason, " +
              "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)",
          );
          const inserted: ReviewFindingRecord[] = [];
          const insertedIds: string[] = [];
          for (const finding of findings) {
            const findingId = "find_" + randomUUID();
            insertFinding.run(
              findingId,
              reviewId,
              finding.ray,
              finding.finderModel,
              finding.severity,
              finding.filePath,
              finding.lineStart,
              finding.lineEnd,
              finding.claim,
              finding.evidenceQuote,
              now,
            );
            const row = readReviewFindingRow(database, findingId);
            if (row === null) {
              throw new Error("review finding insert did not produce a readable row");
            }
            inserted.push(toReviewFindingRecord(row));
            insertedIds.push(findingId);
          }

          const cycleRow = readReviewCycleRow(database, reviewId);
          if (cycleRow === null) {
            throw new Error("review finding insert target review cycle not found");
          }
          const totalCount = countReviewFindings(database, reviewId);
          const invalidatedAcceptanceKey = computeAcceptanceKey({
            contractVersion: cycleRow.contract_version,
            contractSha: cycleRow.contract_sha,
            trunkSha: cycleRow.trunk_sha,
            candidateTreeSha: cycleRow.candidate_tree_sha,
            verdictSha: "pending_findings:" + reviewId + ":" + String(totalCount) + ":" + insertedIds.join(","),
          });
          database
            .prepare(
              "UPDATE review_cycles SET merge_lane = 'pending', acceptance_key = ?, " +
                "trunk_carry_eligible = NULL, trunk_carry_reason = NULL, " +
                "human_decision = NULL, human_decided_at = NULL WHERE review_id = ?",
            )
            .run(invalidatedAcceptanceKey, reviewId);
          return inserted;
        })
        .immediate();
      logger.info("insertReviewFindings", "Review findings inserted", {
        reviewId,
        findingCount: records.length,
      });
      return records;
    } catch (error) {
      logSqlError("insertReviewFindings", "Failed to insert review findings", error, {
        reviewId,
        findingCount: findings.length,
      });
      throw error;
    }
  }

  function listFindingsForReview(reviewId: string): ReviewFindingRecord[] {
    try {
      return listReviewFindingRows(ensureDb(), reviewId).map(toReviewFindingRecord);
    } catch (error) {
      logSqlError("listFindingsForReview", "Failed to list review findings", error, { reviewId });
      throw error;
    }
  }

  function updateFindingVerifications(
    reviewId: string,
    updates: readonly ReviewFindingVerificationUpdate[],
  ): ReviewFindingRecord[] {
    try {
      const database = ensureDb();
      const records = database
        .transaction((): ReviewFindingRecord[] => {
          const updateFinding = database.prepare(
            "UPDATE review_findings SET verifier_status = ?, verifier_model = ?, verifier_reason = ? " +
              "WHERE finding_id = ? AND review_id = ?",
          );
          const updated: ReviewFindingRecord[] = [];
          for (const update of updates) {
            const updateResult = updateFinding.run(
              update.verifierStatus,
              update.verifierModel,
              update.verifierReason,
              update.findingId,
              reviewId,
            );
            if (updateResult.changes !== 1) {
              throw new Error("review finding verification target not found: " + update.findingId);
            }
            const row = readReviewFindingRow(database, update.findingId);
            if (row === null || row.review_id !== reviewId) {
              throw new Error("review finding verification update did not produce a readable row");
            }
            updated.push(toReviewFindingRecord(row));
          }
          return updated;
        })
        .immediate();
      logger.info("updateFindingVerifications", "Review finding verifications updated", {
        reviewId,
        updateCount: records.length,
      });
      return records;
    } catch (error) {
      logSqlError("updateFindingVerifications", "Failed to update review finding verifications", error, {
        reviewId,
        updateCount: updates.length,
      });
      throw error;
    }
  }

  function updateCycleVerdict(input: UpdateCycleVerdictInput): ReviewCycleRecord | null {
    try {
      const database = ensureDb();
      const cycle = database
        .transaction((): ReviewCycleRecord | null => {
          const existingRow = readReviewCycleRow(database, input.reviewId);
          if (existingRow === null) {
            return null;
          }
          database
            .prepare(
              "UPDATE review_cycles SET merge_lane = ?, acceptance_key = ?, trunk_carry_eligible = ?, " +
                "trunk_carry_reason = ?, " +
                "human_decision = CASE WHEN acceptance_key <> ? THEN NULL ELSE human_decision END, " +
                "human_decided_at = CASE WHEN acceptance_key <> ? THEN NULL ELSE human_decided_at END " +
                "WHERE review_id = ?",
            )
            .run(
              input.mergeLane,
              input.acceptanceKey,
              input.trunkCarryEligible ? 1 : 0,
              input.trunkCarryReason,
              input.acceptanceKey,
              input.acceptanceKey,
              input.reviewId,
            );
          const updatedRow = readReviewCycleRow(database, input.reviewId);
          if (updatedRow === null) {
            throw new Error("review cycle verdict update did not produce a readable row");
          }
          return toReviewCycleRecord(updatedRow);
        })
        .immediate();
      logger.info("updateCycleVerdict", "Review cycle verdict evaluated", {
        reviewId: input.reviewId,
        found: cycle !== null,
        mergeLane: cycle?.mergeLane ?? null,
      });
      return cycle;
    } catch (error) {
      logSqlError("updateCycleVerdict", "Failed to update review cycle verdict", error, {
        reviewId: input.reviewId,
      });
      throw error;
    }
  }

  function recordHumanDecisionCas(input: RecordHumanDecisionCasInput): RecordHumanDecisionCasResult {
    try {
      const database = ensureDb();
      const decidedAt = input.decidedAt ?? nowFn();
      const result = database
        .transaction((): RecordHumanDecisionCasResult => {
          const failureReasonFor = (
            cycle: ReviewCycleRecord,
          ): Exclude<RecordHumanDecisionCasFailureReason, "review_not_found"> | null => {
            if (cycle.mergeLane !== "yellow_60s_card" && cycle.mergeLane !== "red_hard_escalation") {
              return "human_decision_not_applicable_for_lane";
            }
            if (countPendingReviewFindings(database, input.reviewId) > 0) {
              return "pending_findings_unverified";
            }
            if (cycle.acceptanceKey !== input.expectedAcceptanceKey) {
              return "acceptance_key_mismatch";
            }
            if (cycle.humanDecision !== null) {
              return "already_decided";
            }
            return null;
          };

          const existingRow = readReviewCycleRow(database, input.reviewId);
          if (existingRow === null) {
            return { ok: false, reason: "review_not_found", cycle: null };
          }
          const existing = toReviewCycleRecord(existingRow);
          const existingFailureReason = failureReasonFor(existing);
          if (existingFailureReason !== null) {
            return { ok: false, reason: existingFailureReason, cycle: existing };
          }

          const updateResult = database
            .prepare(
              "UPDATE review_cycles SET human_decision = ?, human_decided_at = ?, " +
                "trunk_carry_eligible = 0, trunk_carry_reason = 'human_consent_never_carries' " +
                "WHERE review_id = ? AND acceptance_key = ? AND human_decision IS NULL " +
                "AND merge_lane IN ('yellow_60s_card', 'red_hard_escalation')",
            )
            .run(
              input.decision,
              decidedAt,
              input.reviewId,
              input.expectedAcceptanceKey,
            );
          if (updateResult.changes !== 1) {
            const racedRow = readReviewCycleRow(database, input.reviewId);
            if (racedRow === null) {
              return { ok: false, reason: "review_not_found", cycle: null };
            }
            const raced = toReviewCycleRecord(racedRow);
            const racedFailureReason = failureReasonFor(raced);
            return {
              ok: false,
              reason: racedFailureReason ?? "already_decided",
              cycle: raced,
            };
          }

          const updatedRow = readReviewCycleRow(database, input.reviewId);
          if (updatedRow === null) {
            throw new Error("human decision update did not produce a readable review cycle row");
          }
          return { ok: true, cycle: toReviewCycleRecord(updatedRow) };
        })
        .immediate();
      logger.info("recordHumanDecisionCas", "Human merge decision CAS evaluated", {
        reviewId: input.reviewId,
        ok: result.ok,
        reason: result.ok === false ? result.reason : null,
        decision: result.cycle?.humanDecision ?? null,
      });
      return result;
    } catch (error) {
      logSqlError("recordHumanDecisionCas", "Failed to record human merge decision", error, {
        reviewId: input.reviewId,
      });
      throw error;
    }
  }

  function getReviewCycleWithFindings(reviewId: string): ReviewCycleWithFindings | null {
    try {
      const database = ensureDb();
      const cycleRow = readReviewCycleRow(database, reviewId);
      if (cycleRow === null) {
        return null;
      }
      return {
        cycle: toReviewCycleRecord(cycleRow),
        findings: listReviewFindingRows(database, reviewId).map(toReviewFindingRecord),
      };
    } catch (error) {
      logSqlError("getReviewCycleWithFindings", "Failed to read review cycle with findings", error, {
        reviewId,
      });
      throw error;
    }
  }

  function listRunReviewCycles(runId: string): ReviewCycleWithFindings[] {
    try {
      const database = ensureDb();
      return listReviewCycleRows(database, runId).map(cycleRow => ({
        cycle: toReviewCycleRecord(cycleRow),
        findings: listReviewFindingRows(database, cycleRow.review_id).map(toReviewFindingRecord),
      }));
    } catch (error) {
      logSqlError("listRunReviewCycles", "Failed to list run review cycles", error, { runId });
      throw error;
    }
  }

  migrate();

  return {
    migrate,
    getRunContractInfo,
    verifyAttemptBinding,
    insertReviewCycle,
    getReviewCycle,
    insertReviewFindings,
    listFindingsForReview,
    updateFindingVerifications,
    updateCycleVerdict,
    recordHumanDecisionCas,
    getReviewCycleWithFindings,
    listRunReviewCycles,
  };
}
