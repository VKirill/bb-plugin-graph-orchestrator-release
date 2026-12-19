import type {
  MemoryEntityKind,
  MemoryEntityRecord,
  MemoryEpisodeRecord,
} from "@/src/contracts/memory-schemas";
import { computeContractSha } from "@/src/modules/dag-engine";

export type CanonicalEntityRecord = MemoryEntityRecord;

export interface EntityResolutionDecision {
  action: "merge_existing" | "create_new";
  entityId: string;
  canonicalName: string;
  matchedAliasNorms: string[];
  newAliasNorms: string[];
}

export interface ResolveCanonicalEntityParams {
  kind: MemoryEntityKind;
  rawName: string;
  aliases?: readonly string[];
  existingByAliasNorm: ReadonlyMap<string, CanonicalEntityRecord>;
  deterministicIdSeed?: string;
}

export interface RankedPitfall {
  episode: MemoryEpisodeRecord;
  score: number;
  stackOverlapCount: number;
  archetypeMatch: boolean;
  outcomeBonus: number;
  ftsBonus: number;
  matchedStackTags: string[];
}

export interface RankFederatedPitfallsParams {
  candidates: readonly MemoryEpisodeRecord[];
  targetStackTags: readonly string[];
  targetArchetype: string;
  targetProjectId: string;
  ftsRanks?: ReadonlyMap<string, number>;
  limit?: number;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function normalizeEntityAlias(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s_/.-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

function normalizedAliasList(rawName: string, aliases: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  const add = (raw: string): void => {
    const normalized = normalizeEntityAlias(raw);
    if (normalized !== "" && !seen.has(normalized)) {
      seen.add(normalized);
      output.push(normalized);
    }
  };
  add(rawName);
  for (const alias of aliases ?? []) {
    add(alias);
  }
  return output;
}

export function resolveCanonicalEntity(params: ResolveCanonicalEntityParams): EntityResolutionDecision {
  const canonicalName = params.rawName.normalize("NFKC").trim();
  const canonicalNameNorm = normalizeEntityAlias(params.rawName);
  if (canonicalName === "" || canonicalNameNorm === "") {
    throw new Error("Canonical entity rawName must contain at least one non-separator character.");
  }

  const aliasNorms = normalizedAliasList(params.rawName, params.aliases);
  const matchedAliasNorms: string[] = [];
  const newAliasNorms: string[] = [];
  const matchedRecords = new Map<string, CanonicalEntityRecord>();
  for (const aliasNorm of aliasNorms) {
    const existing = params.existingByAliasNorm.get(aliasNorm);
    if (existing === undefined) {
      newAliasNorms.push(aliasNorm);
    } else {
      matchedAliasNorms.push(aliasNorm);
      if (!matchedRecords.has(existing.entityId)) {
        matchedRecords.set(existing.entityId, existing);
      }
    }
  }
  matchedAliasNorms.sort(compareStrings);
  newAliasNorms.sort(compareStrings);

  if (matchedRecords.size > 0) {
    const selected = [...matchedRecords.values()].sort((left, right) => compareStrings(left.entityId, right.entityId))[0] as CanonicalEntityRecord;
    return {
      action: "merge_existing",
      entityId: selected.entityId,
      canonicalName: selected.canonicalName,
      matchedAliasNorms,
      newAliasNorms,
    };
  }

  const entityId = "ent_" + computeContractSha({
    canonicalNameNorm,
    deterministicIdSeed: params.deterministicIdSeed ?? null,
    kind: params.kind,
  }).slice(0, 16);
  return {
    action: "create_new",
    entityId,
    canonicalName,
    matchedAliasNorms,
    newAliasNorms,
  };
}

function normalizedStackTagSet(stackTags: readonly string[]): ReadonlySet<string> {
  const output = new Set<string>();
  for (const tag of stackTags) {
    const normalized = normalizeEntityAlias(tag);
    if (normalized !== "") {
      output.add(normalized);
    }
  }
  return output;
}

function ftsBonusFromRank(rank: number | undefined): number {
  if (rank === undefined || !Number.isFinite(rank)) {
    return 0;
  }
  return Math.max(0, -rank);
}

export function rankFederatedPitfalls(params: RankFederatedPitfallsParams): RankedPitfall[] {
  const limit = params.limit ?? 3;
  if (!Number.isFinite(limit) || limit <= 0) {
    return [];
  }
  const targetTags = normalizedStackTagSet(params.targetStackTags);
  const ranked: RankedPitfall[] = [];
  for (const episode of params.candidates) {
    if (episode.projectId === params.targetProjectId) {
      continue;
    }
    const candidateTags = normalizedStackTagSet(episode.stackTags);
    const matchedStackTags: string[] = [];
    for (const tag of candidateTags) {
      if (targetTags.has(tag)) {
        matchedStackTags.push(tag);
      }
    }
    matchedStackTags.sort(compareStrings);
    const stackOverlapCount = matchedStackTags.length;
    const archetypeMatch = episode.taskArchetype === params.targetArchetype;
    const outcomeBonus = episode.outcome === "fail" || episode.outcome === "rework" ? 2 : 0;
    const ftsBonus = ftsBonusFromRank(params.ftsRanks?.get(episode.episodeId));
    const score = 3 * stackOverlapCount + (archetypeMatch ? 4 : 0) + outcomeBonus + ftsBonus;
    ranked.push({
      episode,
      score,
      stackOverlapCount,
      archetypeMatch,
      outcomeBonus,
      ftsBonus,
      matchedStackTags,
    });
  }
  ranked.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    if (right.episode.createdAt !== left.episode.createdAt) {
      return right.episode.createdAt - left.episode.createdAt;
    }
    return compareStrings(left.episode.episodeId, right.episode.episodeId);
  });
  return ranked.slice(0, Math.floor(limit));
}
