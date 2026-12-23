import type { z } from "zod";
import {
  compileContextPackInputSchema,
  memoryEpisodeInputSchema,
  memoryListDeadEndsInputSchema,
  memoryListWikiInputSchema,
  memorySearchInputSchema,
  memorySyncWikiInputSchema,
  type CompiledContextPack,
  type MemoryEpisodeInput,
  type MemoryEpisodeRecord,
  type MemoryListDeadEndsOutput,
  type MemoryListWikiOutput,
  type MemorySearchOutput,
  type MemorySyncWikiOutput,
  type WikiNodeRecord,
  type WriteWikiPageHostOutput,
} from "@/src/contracts/memory-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  compileContextPack,
  evaluateWikiPageDrift,
  parseWikiMarkdownPage,
  rankFederatedPitfalls,
  scanAndSanitizeMemoryText,
  serializeWikiMarkdownPage,
  WikiFrontmatterParseError,
  type WikiPageDraft,
  type WikiPageParsed,
} from "@/src/modules/memory-hub";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { redactForOutside } from "@/src/shared/redaction";
import type { MemoryHostCaller } from "../repositories/memory-host-client-repo";
import type { MemorySqliteRepo } from "../repositories/memory-sqlite-repo";

export type MemorySyncWikiServiceInput = z.input<typeof memorySyncWikiInputSchema> & {
  signal?: AbortSignal;
};

export type MemoryListWikiServiceInput = z.input<typeof memoryListWikiInputSchema>;

export interface WriteAndSyncWikiPageInput {
  projectId: string;
  workspaceRoot: string;
  hostId: string;
  draft: WikiPageDraft;
  signal?: AbortSignal;
}

/** Runs of other sections of the same project of BB. What they wrote is left out. */
interface NotFromRuns { notFromRuns?: readonly string[] }
export type MemorySearchServiceInput = z.input<typeof memorySearchInputSchema> & NotFromRuns;
export type MemoryListDeadEndsServiceInput = z.input<typeof memoryListDeadEndsInputSchema> & NotFromRuns;
export type CompileNodeContextPackServiceInput = z.input<typeof compileContextPackInputSchema>;

export interface MemoryHubServiceOptions {
  memorySqliteRepo: MemorySqliteRepo;
  coreBridgeService: CoreBridgeService;
  callHost: MemoryHostCaller;
  logger?: StructuredLogger;
  nowFn?: () => number;
}

export interface MemoryHubService {
  syncProjectWiki(input: MemorySyncWikiServiceInput): Promise<MemorySyncWikiOutput>;
  listProjectWiki(input: MemoryListWikiServiceInput): MemoryListWikiOutput;
  writeAndSyncWikiPage(input: WriteAndSyncWikiPageInput): Promise<WriteWikiPageHostOutput>;
  recordEpisode(input: MemoryEpisodeInput): MemoryEpisodeRecord;
  searchMemory(input: MemorySearchServiceInput): MemorySearchOutput;
  listDeadEnds(input: MemoryListDeadEndsServiceInput): MemoryListDeadEndsOutput;
  compileNodeContextPack(input: CompileNodeContextPackServiceInput): CompiledContextPack;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function wikiMatchesQuery(node: WikiNodeRecord, query: string): boolean {
  const tokens = query.toLowerCase().match(/[a-z0-9_\u0400-\u04ff-]+/g) ?? [];
  if (tokens.length === 0) {
    return true;
  }
  const haystack = [
    node.canonicalId,
    node.title,
    node.entityType,
    node.relPath,
    node.bodyMarkdown,
    ...node.scopePaths,
  ].join("\n").toLowerCase();
  return tokens.some((token) => haystack.includes(token));
}


function sanitizeEpisodeForRead(episode: MemoryEpisodeRecord): MemoryEpisodeRecord {
  return {
    ...episode,
    failureSignature: episode.failureSignature === null
      ? null
      : scanAndSanitizeMemoryText(episode.failureSignature).sanitizedText,
    summary: scanAndSanitizeMemoryText(episode.summary).sanitizedText,
    deadEnds: episode.deadEnds.map((deadEnd) => scanAndSanitizeMemoryText(deadEnd).sanitizedText),
  };
}

function sanitizeWikiNodeForRead(node: WikiNodeRecord): WikiNodeRecord {
  return {
    ...node,
    title: scanAndSanitizeMemoryText(node.title).sanitizedText,
    bodyMarkdown: scanAndSanitizeMemoryText(node.bodyMarkdown).sanitizedText,
  };
}

function sanitizeDeadEndForRead(item: MemoryListDeadEndsOutput[number]): MemoryListDeadEndsOutput[number] {
  return {
    ...item,
    failureSignature: item.failureSignature === null
      ? null
      : scanAndSanitizeMemoryText(item.failureSignature).sanitizedText,
    hypothesis: scanAndSanitizeMemoryText(item.hypothesis).sanitizedText,
  };
}

export function createMemoryHubService(options: MemoryHubServiceOptions): MemoryHubService {
  const logger = options.logger ?? createLogger("MemoryHubService");
  const nowFn = options.nowFn ?? (() => Date.now());
  const repo = options.memorySqliteRepo;
  const callHost = options.callHost;

  async function syncProjectWiki(input: MemorySyncWikiServiceInput): Promise<MemorySyncWikiOutput> {
    const { signal, ...schemaInput } = input;
    const parsedInput = memorySyncWikiInputSchema.parse(schemaInput);
    try {
      const directory = await callHost.readWikiDirectory(
        { workspaceRoot: parsedInput.workspaceRoot },
        { hostId: parsedInput.hostId, signal },
      );
      const readPages: WikiPageParsed[] = [];
      const parseErrors: MemorySyncWikiOutput["parseErrors"] = [];
      for (const file of directory.files) {
        try {
          readPages.push(parseWikiMarkdownPage(file.content, file.relPath));
        } catch (error) {
          if (error instanceof WikiFrontmatterParseError) {
            parseErrors.push({
              relPath: file.relPath,
              code: error.code,
              field: error.field,
              message: error.message,
            });
          } else {
            parseErrors.push({
              relPath: file.relPath,
              code: "parse_error",
              field: null,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      // Nobody but the authors can say which of them is right, so neither is taken and the page from before stays.
      const parsedPages = readPages.filter((page) => {
        const others = readPages.filter((other) => other !== page && other.canonicalId === page.canonicalId);
        if (others.length === 0) return true;
        parseErrors.push({
          relPath: page.relPath,
          code: "duplicate_canonical_id",
          field: "canonical_id",
          message: `The identifier ${JSON.stringify(page.canonicalId)} is also used by ${others.map(({ relPath }) => relPath).join(", ")}. Give each page its own.`,
        });
        return false;
      });

      const groundingPaths = [...new Set(
        parsedPages.flatMap((page) => Object.keys(page.provenance.invalidationRule.gitBlobShas)),
      )].sort();
      let observedGitBlobShas: Record<string, string | null> = {};
      if (groundingPaths.length > 0) {
        const observed = await callHost.computeGitBlobShas(
          { workspaceRoot: parsedInput.workspaceRoot, paths: groundingPaths },
          { hostId: parsedInput.hostId, signal },
        );
        observedGitBlobShas = { ...observed.shas };
      }

      const syncedAt = nowFn();
      const wikiNodes: WikiNodeRecord[] = parsedPages.map((page) => {
        const drift = evaluateWikiPageDrift({
          provenance: page.provenance,
          isSuperseded: false,
          observedGitBlobShas,
          nowMs: syncedAt,
        });
        return {
          projectId: parsedInput.projectId,
          canonicalId: page.canonicalId,
          relPath: page.relPath,
          title: redactForOutside(page.title),
          entityType: page.entityType,
          scopePaths: [...page.scopePaths],
          supersedes: page.supersedes,
          provenance: page.provenance,
          driftStatus: drift.driftStatus,
          needsReverification: drift.needsReverification,
          bodyMarkdown: redactForOutside(page.bodyMarkdown),
          contentSha256: page.contentSha256,
          syncedAt,
        };
      });

      const scanComplete = directory.scanComplete === true && parseErrors.length === 0;
      const upsertResult = repo.upsertWikiNodesSnapshot({
        projectId: parsedInput.projectId,
        pages: wikiNodes,
        removeMissingPaths: scanComplete,
      });
      const admittedWikiNodes = upsertResult.admittedPages;
      const freshCount = admittedWikiNodes.filter((node) =>
        node.driftStatus === "fresh" && !node.needsReverification
      ).length;
      const staleCount = admittedWikiNodes.length - freshCount;
      logger.info("syncProjectWiki", "Project wiki synchronized", {
        projectId: parsedInput.projectId,
        totalPages: admittedWikiNodes.length,
        freshCount,
        staleCount,
        parseErrorCount: parseErrors.length,
        scanComplete,
        blockedRevivalCount: upsertResult.blockedRevivalCount,
      });
      return {
        projectId: parsedInput.projectId,
        canonicalWorkspaceRoot: directory.canonicalWorkspaceRoot,
        totalPages: admittedWikiNodes.length,
        freshCount,
        staleCount,
        parseErrorCount: parseErrors.length,
        wikiNodes: admittedWikiNodes,
        parseErrors,
        scanComplete,
        blockedRevivalCount: upsertResult.blockedRevivalCount,
      };
    } catch (error) {
      logger.error("syncProjectWiki", "Project wiki synchronization failed", {
        projectId: parsedInput.projectId,
        hostId: parsedInput.hostId,
        code: errorCode(error),
      });
      throw error;
    }
  }

  return {
    syncProjectWiki,

    listProjectWiki(input: MemoryListWikiServiceInput): MemoryListWikiOutput {
      const parsedInput = memoryListWikiInputSchema.parse(input);
      return repo.listWikiNodes({
        projectId: parsedInput.projectId,
        freshOnly: parsedInput.freshOnly,
        nowMs: nowFn(),
      });
    },

    async writeAndSyncWikiPage(input: WriteAndSyncWikiPageInput): Promise<WriteWikiPageHostOutput> {
      try {
        const content = serializeWikiMarkdownPage(input.draft);
        const write = await callHost.writeWikiPage(
          {
            workspaceRoot: input.workspaceRoot,
            relPath: input.draft.relPath,
            content,
          },
          { hostId: input.hostId, signal: input.signal },
        );
        if (write.ok) {
          await syncProjectWiki({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            hostId: input.hostId,
            signal: input.signal,
          });
        }
        return write;
      } catch (error) {
        logger.error("writeAndSyncWikiPage", "Wiki page write-and-sync failed", {
          projectId: input.projectId,
          hostId: input.hostId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    recordEpisode(input: MemoryEpisodeInput): MemoryEpisodeRecord {
      const parsed = memoryEpisodeInputSchema.parse(input);
      const parsedInput = {
        ...parsed,
        summary: redactForOutside(parsed.summary),
        failureSignature: parsed.failureSignature === null ? null : redactForOutside(parsed.failureSignature),
        deadEnds: parsed.deadEnds.map((deadEnd) => redactForOutside(deadEnd)),
      };
      try {
        const result = repo.recordEpisodeAndGraphEdges(parsedInput);
        options.coreBridgeService.publishRealtime("graph-orchestrator", {
          kind: "memory-episode-recorded",
          projectId: parsedInput.projectId,
          episodeId: result.episode.episodeId,
        });
        logger.debug("recordEpisode", "Memory episode recorded", {
          projectId: result.episode.projectId,
          episodeId: result.episode.episodeId,
          outcome: result.episode.outcome,
        });
        return result.episode;
      } catch (error) {
        logger.error("recordEpisode", "Memory episode recording failed", {
          projectId: parsedInput.projectId,
          runId: parsedInput.runId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    searchMemory({ notFromRuns, ...input }: MemorySearchServiceInput): MemorySearchOutput {
      const parsedInput = memorySearchInputSchema.parse(input);
      try {
        const episodeResult = repo.searchEpisodesFts({
          query: parsedInput.query,
          projectId: parsedInput.projectId,
          ...(notFromRuns === undefined ? {} : { notFromRuns }),
          outcome: parsedInput.outcome,
          stackTags: parsedInput.stackTags,
          asOfValidMs: parsedInput.asOfValidMs,
          asOfTxMs: parsedInput.asOfTxMs,
          includeExpired: parsedInput.includeExpired,
          limit: parsedInput.limit,
        });
        const episodes = episodeResult.episodes.map(sanitizeEpisodeForRead);
        const wikiNodes = repo.listWikiNodes({
          projectId: parsedInput.projectId,
          freshOnly: !parsedInput.includeStaleWiki,
          includeStale: parsedInput.includeStaleWiki,
          includeExpired: parsedInput.includeExpired,
          asOfValidMs: parsedInput.asOfValidMs,
          asOfTxMs: parsedInput.asOfTxMs,
          nowMs: nowFn(),
        })
          .filter((node) => wikiMatchesQuery(node, parsedInput.query))
          .slice(0, parsedInput.limit)
          .map(sanitizeWikiNodeForRead);
        const entities = repo.listEntities({
          projectId: parsedInput.projectId,
          query: parsedInput.query,
          asOfValidMs: parsedInput.asOfValidMs,
          asOfTxMs: parsedInput.asOfTxMs,
          includeExpired: parsedInput.includeExpired,
          limit: parsedInput.limit,
        });
        logger.debug("searchMemory", "Federated memory search completed", {
          projectId: parsedInput.projectId,
          episodeCount: episodes.length,
          wikiNodeCount: wikiNodes.length,
          entityCount: entities.length,
        });
        return { episodes, wikiNodes, entities };
      } catch (error) {
        logger.error("searchMemory", "Federated memory search failed", {
          projectId: parsedInput.projectId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    listDeadEnds({ notFromRuns, ...input }: MemoryListDeadEndsServiceInput): MemoryListDeadEndsOutput {
      const parsedInput = memoryListDeadEndsInputSchema.parse(input);
      try {
        return repo.listActiveDeadEnds({
          projectId: parsedInput.projectId,
          ...(notFromRuns === undefined ? {} : { notFromRuns }),
          query: parsedInput.query,
          asOfValidMs: parsedInput.asOfValidMs,
          asOfTxMs: parsedInput.asOfTxMs,
          includeExpired: parsedInput.includeExpired,
          limit: parsedInput.limit,
        }).map(sanitizeDeadEndForRead);
      } catch (error) {
        logger.error("listDeadEnds", "Memory dead-end listing failed", {
          projectId: parsedInput.projectId,
          code: errorCode(error),
        });
        throw error;
      }
    },

    compileNodeContextPack(input: CompileNodeContextPackServiceInput): CompiledContextPack {
      const parsedInput = compileContextPackInputSchema.parse(input);
      try {
        const wikiNodes = repo.listWikiNodes({
          projectId: parsedInput.projectId,
          freshOnly: false,
          includeExpired: true,
          nowMs: nowFn(),
        });
        const episodeQuery = [parsedInput.taskArchetype, ...parsedInput.stackTags].join(" ");
        const episodeResult = repo.searchEpisodesFts({
          query: episodeQuery,
          limit: 50,
        });
        let candidateEpisodes = episodeResult.episodes;
        if (candidateEpisodes.length < 3) {
          const recentFallback = repo.searchEpisodesFts({
            limit: 50,
          });
          const seenIds = new Set(candidateEpisodes.map((ep) => ep.episodeId));
          candidateEpisodes = [
            ...candidateEpisodes,
            ...recentFallback.episodes.filter((ep) => !seenIds.has(ep.episodeId)),
          ];
        }
        const rankedPitfalls = rankFederatedPitfalls({
          candidates: candidateEpisodes,
          targetStackTags: parsedInput.stackTags,
          targetArchetype: parsedInput.taskArchetype,
          targetProjectId: parsedInput.projectId,
          ftsRanks: episodeResult.ftsRanks,
          limit: 3,
        });
        const expiredOrRetractedIdSet = new Set(repo.listExpiredOrRetractedWikiNodeIds({
          projectId: parsedInput.projectId,
        }));
        const excludedExpiredIds = wikiNodes
          .filter((node) => expiredOrRetractedIdSet.has(node.canonicalId))
          .map((node) => node.canonicalId);
        const pack = compileContextPack({
          projectId: parsedInput.projectId,
          role: parsedInput.role,
          taskArchetype: parsedInput.taskArchetype,
          stackTags: parsedInput.stackTags,
          targetPaths: parsedInput.targetPaths,
          disclosureTier: parsedInput.disclosureTier,
          wikiNodes: wikiNodes.filter((node) => !expiredOrRetractedIdSet.has(node.canonicalId)),
          pitfalls: rankedPitfalls.map((ranked) => ranked.episode),
          contextDelta: parsedInput.contextDelta,
        });
        if (pack.quarantinedInjectionCount > 0) {
          logger.warn("compileNodeContextPack", "Injection patterns quarantined from memory context pack", {
            projectId: parsedInput.projectId,
            quarantinedInjectionCount: pack.quarantinedInjectionCount,
          });
        }
        const result: CompiledContextPack = {
          ...pack,
          excludedStaleWikiIds: [...new Set([...pack.excludedStaleWikiIds, ...excludedExpiredIds])],
          excludedExpiredIds,
        };
        logger.debug("compileNodeContextPack", "Memory context pack compiled", {
          projectId: parsedInput.projectId,
          totalTokens: result.totalTokens,
          totalBytes: result.totalBytes,
          includedWikiCount: result.includedWikiIds.length,
          includedEpisodeCount: result.includedEpisodeIds.length,
        });
        return result;
      } catch (error) {
        logger.error("compileNodeContextPack", "Memory context pack compilation failed", {
          projectId: parsedInput.projectId,
          code: errorCode(error),
        });
        throw error;
      }
    },
  };
}
