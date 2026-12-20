import crypto from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  GoalContractRecord,
  HarnessGeneRecord,
  KpiWindow,
  PortfolioVariantEvaluation,
} from "@/src/contracts/m8-portfolio-schemas";
import type { KpiArmAggregate } from "../../models/impatient-bandits";

export const M8_PORTFOLIO_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS m8_goal_contracts (
    contract_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    baseline_metric_name TEXT NOT NULL,
    baseline_value REAL NOT NULL,
    target_delta_pct REAL NOT NULL,
    max_wall_clock_hours REAL NOT NULL,
    min_sample_size INTEGER NOT NULL,
    min_adoption_rate REAL NOT NULL,
    max_token_budget_usd REAL NOT NULL,
    no_gos_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    kill_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_portfolio_variants (
    row_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    model_family TEXT NOT NULL,
    model_id TEXT NOT NULL,
    sandbox_branch TEXT,
    rejected_as_clone_of TEXT,
    max_cosine_to_kept REAL NOT NULL,
    novelty_knn_score REAL NOT NULL,
    moead_chebyshev_loss REAL NOT NULL,
    qd_rec_rank INTEGER,
    vendi_score REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_harness_genes (
    gene_id TEXT PRIMARY KEY,
    component TEXT NOT NULL,
    pathology TEXT NOT NULL,
    activation_beacon TEXT NOT NULL,
    patch_summary TEXT NOT NULL,
    sample_count INTEGER NOT NULL,
    mean_delta REAL NOT NULL,
    z_score REAL NOT NULL,
    promoted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_kpi_observations (
    obs_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    arm_id TEXT NOT NULL,
    kpi_window TEXT NOT NULL,
    impressions INTEGER NOT NULL,
    conversions INTEGER NOT NULL,
    surrogate_score REAL NOT NULL,
    revenue_usd REAL NOT NULL,
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_m8_contracts_project ON m8_goal_contracts(project_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_m8_kpi_contract_window ON m8_kpi_observations(contract_id, kpi_window, arm_id)`,
] as const;

interface ContractRow {
  contract_id: string;
  project_id: string;
  domain: string;
  title: string;
  baseline_metric_name: string;
  baseline_value: number;
  target_delta_pct: number;
  max_wall_clock_hours: number;
  min_sample_size: number;
  min_adoption_rate: number;
  max_token_budget_usd: number;
  no_gos_json: string;
  status: string;
  kill_reason: string | null;
  created_at: number;
  updated_at: number;
}

interface GeneRow {
  gene_id: string;
  component: string;
  pathology: string;
  activation_beacon: string;
  patch_summary: string;
  sample_count: number;
  mean_delta: number;
  z_score: number;
  promoted: number;
  created_at: number;
}

interface KpiAggRow {
  arm_id: string;
  impressions: number;
  conversions: number;
  avg_surrogate: number;
  revenue_usd: number;
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapContractRow(row: ContractRow): GoalContractRecord {
  return {
    contractId: row.contract_id,
    projectId: row.project_id,
    domain: row.domain,
    title: row.title,
    baselineMetricName: row.baseline_metric_name,
    baselineValue: row.baseline_value,
    targetDeltaPct: row.target_delta_pct,
    maxWallClockHours: row.max_wall_clock_hours,
    minSampleSize: row.min_sample_size,
    minAdoptionRate: row.min_adoption_rate,
    maxTokenBudgetUsd: row.max_token_budget_usd,
    noGos: parseJsonArray(row.no_gos_json),
    status: row.status === "killed" || row.status === "completed" ? row.status : "active",
    killReason: row.kill_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapGeneRow(row: GeneRow): HarnessGeneRecord {
  return {
    geneId: row.gene_id,
    component: row.component,
    pathology: row.pathology,
    activationBeacon: row.activation_beacon,
    patchSummary: row.patch_summary,
    sampleCount: row.sample_count,
    meanDelta: row.mean_delta,
    zScore: row.z_score,
    promoted: row.promoted === 1,
    createdAt: row.created_at,
  };
}

export interface PortfolioSqliteRepo {
  createContract(input: Omit<GoalContractRecord, "contractId" | "status" | "killReason" | "createdAt" | "updatedAt">): GoalContractRecord;
  getContract(contractId: string): GoalContractRecord | null;
  listContracts(projectId?: string): GoalContractRecord[];
  updateContractStatus(contractId: string, status: "active" | "killed" | "completed", killReason: string | null): GoalContractRecord | null;
  savePortfolioEvaluations(contractId: string, vendiScore: number, evaluations: readonly PortfolioVariantEvaluation[]): void;
  insertGene(gene: Omit<HarnessGeneRecord, "geneId" | "createdAt">): HarnessGeneRecord;
  listPromotedGenes(): HarnessGeneRecord[];
  recordKpiObservation(input: {
    contractId: string;
    armId: string;
    window: KpiWindow;
    impressions: number;
    conversions: number;
    surrogateScore: number;
    revenueUsd: number;
  }): void;
  aggregateKpiArms(contractId: string, window: KpiWindow): KpiArmAggregate[];
  getTotals(): { totalVariants: number; totalKpiObservations: number };
}

export function createPortfolioSqliteRepo(
  bb: BbPluginApi,
  options?: { nowFn?: () => number },
): PortfolioSqliteRepo {
  const db = bb.storage.database();
  const nowFn = options?.nowFn ?? (() => Date.now());

  return {
    createContract(input) {
      const now = nowFn();
      const contractId = "gc_" + crypto.randomBytes(6).toString("hex");
      db.prepare(`
        INSERT INTO m8_goal_contracts (
          contract_id, project_id, domain, title, baseline_metric_name, baseline_value,
          target_delta_pct, max_wall_clock_hours, min_sample_size, min_adoption_rate,
          max_token_budget_usd, no_gos_json, status, kill_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
      `).run(
        contractId,
        input.projectId,
        input.domain,
        input.title,
        input.baselineMetricName,
        input.baselineValue,
        input.targetDeltaPct,
        input.maxWallClockHours,
        input.minSampleSize,
        input.minAdoptionRate,
        input.maxTokenBudgetUsd,
        JSON.stringify(input.noGos),
        now,
        now,
      );
      return mapContractRow(
        db.prepare("SELECT * FROM m8_goal_contracts WHERE contract_id = ?").get(contractId) as ContractRow,
      );
    },

    getContract(contractId) {
      const row = db.prepare("SELECT * FROM m8_goal_contracts WHERE contract_id = ?").get(contractId) as ContractRow | undefined;
      return row === undefined ? null : mapContractRow(row);
    },

    listContracts(projectId) {
      const rows = (projectId === undefined
        ? db.prepare("SELECT * FROM m8_goal_contracts ORDER BY updated_at DESC LIMIT 50").all()
        : db.prepare("SELECT * FROM m8_goal_contracts WHERE project_id = ? ORDER BY updated_at DESC LIMIT 50").all(projectId)
      ) as ContractRow[];
      return rows.map(mapContractRow);
    },

    updateContractStatus(contractId, status, killReason) {
      const now = nowFn();
      db.prepare("UPDATE m8_goal_contracts SET status = ?, kill_reason = ?, updated_at = ? WHERE contract_id = ?")
        .run(status, killReason, now, contractId);
      return this.getContract(contractId);
    },

    savePortfolioEvaluations(contractId, vendiScore, evaluations) {
      const now = nowFn();
      const stmt = db.prepare(`
        INSERT INTO m8_portfolio_variants (
          row_id, contract_id, variant_id, model_family, model_id, sandbox_branch,
          rejected_as_clone_of, max_cosine_to_kept, novelty_knn_score,
          moead_chebyshev_loss, qd_rec_rank, vendi_score, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ev of evaluations) {
        stmt.run(
          "pv_" + crypto.randomBytes(6).toString("hex"),
          contractId,
          ev.variantId,
          ev.modelFamily,
          ev.modelId,
          ev.sandboxBranch,
          ev.rejectedAsCloneOf,
          ev.maxCosineToKept,
          ev.noveltyKnnScore,
          ev.moeadChebyshevLoss,
          ev.qdRecRank,
          vendiScore,
          now,
        );
      }
    },

    insertGene(gene) {
      const now = nowFn();
      const geneId = "gene_" + crypto.randomBytes(6).toString("hex");
      db.prepare(`
        INSERT INTO m8_harness_genes (
          gene_id, component, pathology, activation_beacon, patch_summary,
          sample_count, mean_delta, z_score, promoted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        geneId,
        gene.component,
        gene.pathology,
        gene.activationBeacon,
        gene.patchSummary,
        gene.sampleCount,
        gene.meanDelta,
        gene.zScore,
        gene.promoted ? 1 : 0,
        now,
      );
      return mapGeneRow(
        db.prepare("SELECT * FROM m8_harness_genes WHERE gene_id = ?").get(geneId) as GeneRow,
      );
    },

    listPromotedGenes() {
      const rows = db.prepare("SELECT * FROM m8_harness_genes WHERE promoted = 1 ORDER BY z_score DESC, created_at DESC LIMIT 50").all() as GeneRow[];
      return rows.map(mapGeneRow);
    },

    recordKpiObservation(input) {
      const now = nowFn();
      db.prepare(`
        INSERT INTO m8_kpi_observations (
          obs_id, contract_id, arm_id, kpi_window, impressions, conversions,
          surrogate_score, revenue_usd, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "kpi_" + crypto.randomBytes(6).toString("hex"),
        input.contractId,
        input.armId,
        input.window,
        input.impressions,
        input.conversions,
        input.surrogateScore,
        input.revenueUsd,
        now,
      );
    },

    aggregateKpiArms(contractId, window) {
      const rows = db.prepare(`
        SELECT arm_id,
               SUM(impressions) AS impressions,
               SUM(conversions) AS conversions,
               AVG(surrogate_score) AS avg_surrogate,
               SUM(revenue_usd) AS revenue_usd
          FROM m8_kpi_observations
         WHERE contract_id = ? AND kpi_window = ?
         GROUP BY arm_id
         ORDER BY arm_id ASC
      `).all(contractId, window) as KpiAggRow[];
      return rows.map((row) => ({
        armId: row.arm_id,
        impressions: row.impressions,
        conversions: row.conversions,
        avgSurrogateScore: row.avg_surrogate,
        revenueUsd: row.revenue_usd,
      }));
    },

    getTotals() {
      const vRow = db.prepare("SELECT COUNT(*) AS cnt FROM m8_portfolio_variants").get() as { cnt: number };
      const kRow = db.prepare("SELECT COUNT(*) AS cnt FROM m8_kpi_observations").get() as { cnt: number };
      return {
        totalVariants: vRow.cnt,
        totalKpiObservations: kRow.cnt,
      };
    },
  };
}
