import crypto from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  ForgeArtifactKind,
  ForgeArtifactRecord,
  ForgeArtifactStatus,
  SocialPlatform,
  UnblockCardKind,
  UnblockCardRecord,
} from "@/src/contracts/m9-growth-packs-schemas";

export const M9_GROWTH_PACKS_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS m9_forge_artifacts (
    artifact_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    source_code TEXT NOT NULL,
    status TEXT NOT NULL,
    gitleaks_clean INTEGER NOT NULL,
    tests_passed INTEGER NOT NULL,
    failure_reasons_json TEXT NOT NULL,
    max_spend_cap_usd REAL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_human_unblock_cards (
    card_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    platform TEXT NOT NULL,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    target_url TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    resolution_note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_growth_evaluations (
    eval_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    pack_kind TEXT NOT NULL,
    channel_or_branch TEXT NOT NULL,
    verdict TEXT NOT NULL,
    details_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_social_topics (
    topic_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    topic TEXT NOT NULL,
    published_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_m9_unblock_status ON m9_human_unblock_cards(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_m9_social_topics_recent ON m9_social_topics(project_id, platform, published_at DESC)`,
] as const;

interface ForgeRow {
  artifact_id: string;
  project_id: string;
  kind: string;
  slug: string;
  title: string;
  summary: string;
  status: string;
  gitleaks_clean: number;
  tests_passed: number;
  failure_reasons_json: string;
  max_spend_cap_usd: number | null;
  created_at: number;
  updated_at: number;
}

interface UnblockRow {
  card_id: string;
  project_id: string;
  run_id: string | null;
  kind: string;
  platform: string;
  title: string;
  instructions: string;
  target_url: string | null;
  status: string;
  resolution_note: string | null;
  created_at: number;
  updated_at: number;
}

function parseStrings(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapForgeRow(row: ForgeRow): ForgeArtifactRecord {
  return {
    artifactId: row.artifact_id,
    projectId: row.project_id,
    kind: row.kind as ForgeArtifactKind,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    status: row.status as ForgeArtifactStatus,
    gitleaksClean: row.gitleaks_clean === 1,
    testsPassed: row.tests_passed === 1,
    failureReasons: parseStrings(row.failure_reasons_json),
    maxSpendCapUsd: row.max_spend_cap_usd,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapUnblockRow(row: UnblockRow): UnblockCardRecord {
  return {
    cardId: row.card_id,
    projectId: row.project_id,
    runId: row.run_id,
    kind: row.kind as UnblockCardKind,
    platform: row.platform,
    title: row.title,
    instructions: row.instructions,
    targetUrl: row.target_url,
    status: row.status === "resolved" || row.status === "cancelled" ? row.status : "open",
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface GrowthPacksSqliteRepo {
  insertForgeArtifact(input: {
    projectId: string;
    kind: ForgeArtifactKind;
    slug: string;
    title: string;
    summary: string;
    sourceCode: string;
    status: ForgeArtifactStatus;
    gitleaksClean: boolean;
    testsPassed: boolean;
    failureReasons: readonly string[];
    maxSpendCapUsd: number | null;
  }): ForgeArtifactRecord;
  getForgeArtifact(artifactId: string): ForgeArtifactRecord | null;
  updateForgeStatus(artifactId: string, status: ForgeArtifactStatus): ForgeArtifactRecord | null;
  listForgeArtifacts(projectId?: string): ForgeArtifactRecord[];

  createUnblockCard(input: {
    projectId: string;
    runId: string | null;
    kind: UnblockCardKind;
    platform: string;
    title: string;
    instructions: string;
    targetUrl: string | null;
  }): UnblockCardRecord;
  resolveUnblockCard(cardId: string, status: "resolved" | "cancelled", note: string | null): UnblockCardRecord | null;
  listOpenUnblockCards(projectId?: string): UnblockCardRecord[];

  recordEvaluation(input: {
    projectId: string;
    packKind: "website" | "organic_social" | "paid_ads";
    channelOrBranch: string;
    verdict: string;
    details: unknown;
  }): void;
  recordSocialTopic(projectId: string, platform: SocialPlatform, topic: string): void;
  listRecentSocialTopics(projectId: string, platform: SocialPlatform, lookbackMs: number): string[];
  getTotals(projectId?: string): { totalEvaluations: number; recentSocialTopicsCount: number };
}

export function createGrowthPacksSqliteRepo(
  bb: BbPluginApi,
  options?: { nowFn?: () => number },
): GrowthPacksSqliteRepo {
  const db = bb.storage.database();
  const nowFn = options?.nowFn ?? (() => Date.now());

  return {
    insertForgeArtifact(input) {
      const now = nowFn();
      const artifactId = "forge_" + crypto.randomBytes(6).toString("hex");
      db.prepare(`
        INSERT INTO m9_forge_artifacts (
          artifact_id, project_id, kind, slug, title, summary, source_code,
          status, gitleaks_clean, tests_passed, failure_reasons_json,
          max_spend_cap_usd, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        artifactId,
        input.projectId,
        input.kind,
        input.slug,
        input.title,
        input.summary,
        input.sourceCode,
        input.status,
        input.gitleaksClean ? 1 : 0,
        input.testsPassed ? 1 : 0,
        JSON.stringify(input.failureReasons),
        input.maxSpendCapUsd,
        now,
        now,
      );
      return mapForgeRow(
        db.prepare("SELECT * FROM m9_forge_artifacts WHERE artifact_id = ?").get(artifactId) as ForgeRow,
      );
    },

    getForgeArtifact(artifactId) {
      const row = db.prepare("SELECT * FROM m9_forge_artifacts WHERE artifact_id = ?").get(artifactId) as ForgeRow | undefined;
      return row === undefined ? null : mapForgeRow(row);
    },

    updateForgeStatus(artifactId, status) {
      const now = nowFn();
      db.prepare("UPDATE m9_forge_artifacts SET status = ?, updated_at = ? WHERE artifact_id = ?")
        .run(status, now, artifactId);
      return this.getForgeArtifact(artifactId);
    },

    listForgeArtifacts(projectId) {
      const rows = (projectId === undefined
        ? db.prepare("SELECT * FROM m9_forge_artifacts ORDER BY updated_at DESC LIMIT 50").all()
        : db.prepare("SELECT * FROM m9_forge_artifacts WHERE project_id = ? ORDER BY updated_at DESC LIMIT 50").all(projectId)
      ) as ForgeRow[];
      return rows.map(mapForgeRow);
    },

    createUnblockCard(input) {
      const now = nowFn();
      const cardId = "unblock_" + crypto.randomBytes(6).toString("hex");
      db.prepare(`
        INSERT INTO m9_human_unblock_cards (
          card_id, project_id, run_id, kind, platform, title, instructions,
          target_url, status, resolution_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)
      `).run(
        cardId,
        input.projectId,
        input.runId,
        input.kind,
        input.platform,
        input.title,
        input.instructions,
        input.targetUrl,
        now,
        now,
      );
      return mapUnblockRow(
        db.prepare("SELECT * FROM m9_human_unblock_cards WHERE card_id = ?").get(cardId) as UnblockRow,
      );
    },

    resolveUnblockCard(cardId, status, note) {
      const now = nowFn();
      db.prepare("UPDATE m9_human_unblock_cards SET status = ?, resolution_note = ?, updated_at = ? WHERE card_id = ?")
        .run(status, note, now, cardId);
      const row = db.prepare("SELECT * FROM m9_human_unblock_cards WHERE card_id = ?").get(cardId) as UnblockRow | undefined;
      return row === undefined ? null : mapUnblockRow(row);
    },

    listOpenUnblockCards(projectId) {
      const rows = (projectId === undefined
        ? db.prepare("SELECT * FROM m9_human_unblock_cards WHERE status = 'open' ORDER BY updated_at DESC LIMIT 50").all()
        : db.prepare("SELECT * FROM m9_human_unblock_cards WHERE status = 'open' AND project_id = ? ORDER BY updated_at DESC LIMIT 50").all(projectId)
      ) as UnblockRow[];
      return rows.map(mapUnblockRow);
    },

    recordEvaluation(input) {
      const now = nowFn();
      db.prepare(`
        INSERT INTO m9_growth_evaluations (
          eval_id, project_id, pack_kind, channel_or_branch, verdict, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        "ge_" + crypto.randomBytes(6).toString("hex"),
        input.projectId,
        input.packKind,
        input.channelOrBranch,
        input.verdict,
        JSON.stringify(input.details),
        now,
      );
    },

    recordSocialTopic(projectId, platform, topic) {
      const now = nowFn();
      db.prepare(`
        INSERT INTO m9_social_topics (topic_id, project_id, platform, topic, published_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("st_" + crypto.randomBytes(6).toString("hex"), projectId, platform, topic, now);
    },

    listRecentSocialTopics(projectId, platform, lookbackMs) {
      const since = nowFn() - lookbackMs;
      const rows = db.prepare(`
        SELECT topic FROM m9_social_topics
         WHERE project_id = ? AND platform = ? AND published_at >= ?
         ORDER BY published_at DESC LIMIT 100
      `).all(projectId, platform, since) as { topic: string }[];
      return rows.map((row) => row.topic);
    },

    getTotals(projectId) {
      const since14d = nowFn() - 14 * 24 * 60 * 60 * 1000;
      const evalRow = (projectId === undefined
        ? db.prepare("SELECT COUNT(*) AS cnt FROM m9_growth_evaluations").get()
        : db.prepare("SELECT COUNT(*) AS cnt FROM m9_growth_evaluations WHERE project_id = ?").get(projectId)
      ) as { cnt: number };
      const topicRow = (projectId === undefined
        ? db.prepare("SELECT COUNT(*) AS cnt FROM m9_social_topics WHERE published_at >= ?").get(since14d)
        : db.prepare("SELECT COUNT(*) AS cnt FROM m9_social_topics WHERE project_id = ? AND published_at >= ?").get(projectId, since14d)
      ) as { cnt: number };
      return {
        totalEvaluations: evalRow.cnt,
        recentSocialTopicsCount: topicRow.cnt,
      };
    },
  };
}
