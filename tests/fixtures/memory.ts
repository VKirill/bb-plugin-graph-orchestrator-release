import { distillerGetOverviewOutputSchema } from "@/src/contracts/distiller-schemas";
import { memoryEpisodeRecordSchema, type MemoryEpisodeRecord, type WikiNodeRecord } from "@/src/contracts/memory-schemas";

/** A note of the project as the hub hands it over. */
export function note(extra: Partial<WikiNodeRecord> = {}): WikiNodeRecord {
  return {
    projectId: "P", canonicalId: "p:orders", relPath: ".orchestrator/wiki/orders.md", title: "Заказы", entityType: "module", scopePaths: ["src/orders"],
    supersedes: null, driftStatus: "stale_sha", needsReverification: true, bodyMarkdown: "Заказ хранится год.", contentSha256: "a".repeat(64), syncedAt: 1,
    provenance: {
      sourceRun: "run-1", fetchedAt: 1, projectScope: "P", authorKind: "worker", rawTracePtr: "trace", version: 1,
      invalidationRule: { gitBlobShas: {}, maxAgeDays: null },
    },
    ...extra,
  };
}

export function episode(extra: Partial<MemoryEpisodeRecord> = {}): MemoryEpisodeRecord {
  return memoryEpisodeRecordSchema.parse({
    episodeId: "e1", projectId: "P", runId: "run-1", routeKind: "fix", outcome: "rework", stackTags: [], taskArchetype: "backend", failureSignature: null,
    summary: "Кнопка оплаты исправлена.", deadEnds: ["Ждать ответа банка"], rawTracePtr: "trace", createdAt: 1, ...extra,
  });
}

export function overview() {
  const event = (eventId: string, sourceKind: string, createdAt: number, more: object = {}) => ({
    eventId, projectId: "P", runId: "run-1", routeKind: "fix", sourceKind, dedupeKey: eventId, failureRegime: "prompt_ambiguity", summary: "Случай " + eventId,
    badExample: null, whyExplanation: null, goodExample: null, payload: {}, createdAt, ...more,
  });
  return distillerGetOverviewOutputSchema.parse({
    runs: [],
    histogram: { skill_gap: 1, prompt_ambiguity: 4, context_crowding: 0, judge_wrong: 0, rubric_wrong: 0, env_wall: 0 },
    events: [event("1", "run_pass", 1), event("2", "editorial_correction", 2, { badExample: "Плохо", whyExplanation: "Скучно", goodExample: "Лучше" })],
    candidates: [{
      candidateId: "c1", poolScope: "general", routeKind: "fix", targetSkillPath: ".agents/skills/a/SKILL.md", targetRegime: "skill_gap", seamKind: "evolve_block_skill",
      parentCandidateId: null, evolveBlockMarkdown: "Сначала тест.", charCount: 13, staticGatePassed: true, optimizeDelta: null, targetRegimeDelta: null,
      confirmDelta: null, confirmThreshold: 0.02, status: "promoted", rejectionReasons: [], createdAt: 1,
      factscore2x2: {
        markersValid: true, totalChars: 13, maxChars: 8000, withinBudget: true, secretScanClean: true, claimsEvaluated: [], keptClaimCount: 1,
        prunedClaimCount: 0, prunedBlockMarkdown: "", rejectionReasons: [],
      },
    }],
  });
}
