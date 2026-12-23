import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  dreamerDecideProposalInputSchema,
  dreamerGetDigestInputSchema,
  dreamerListTasteInputSchema,
  dreamerRunNowInputSchema,
  playbookListInputSchema,
  playbookSetStatusInputSchema,
  playbookUpsertInputSchema,
  type DreamerDecideProposalCallInput,
  type DreamerDecideProposalOutput,
  type DreamerGetDigestCallInput,
  type DreamerGetDigestOutput,
  type DreamerListTasteCallInput,
  type DreamerListTasteOutput,
  type DreamerRunNowCallInput,
  type DreamerRunNowOutput,
  type DreamerThreadSample,
  type DreamRunRecord,
  type DreamerTranscriptTurn,
  type PlaybookListCallInput,
  type PlaybookRecord,
  type PlaybookSetStatusCallInput,
  type PlaybookUpsertCallInput,
} from "@/src/contracts/playbook-dreamer-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  analyzeThreadTranscriptForDream,
  matchPlaybookForGoal,
  redactDreamerText,
  type DreamSignalDraft,
} from "../../models/playbooks-and-dreamer";
import type { PlaybookDreamerSqliteRepo } from "../repositories/playbook-dreamer-sqlite-repo";
import type { DistillerService } from "./distiller-service";

export interface PlaybookDreamerServiceDeps {
  bb: BbPluginApi;
  repo: PlaybookDreamerSqliteRepo;
  coreBridgeService: Pick<CoreBridgeService, "publishRealtime">;
  distillerService?: Pick<DistillerService, "recordEvent">;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface PlaybookDreamerService {
  listPlaybooks(input?: PlaybookListCallInput): PlaybookRecord[];
  upsertPlaybook(input: PlaybookUpsertCallInput): PlaybookRecord;
  setPlaybookStatus(input: PlaybookSetStatusCallInput): PlaybookRecord | null;
  matchPlaybook(goal: string, domain?: string): PlaybookRecord | null;
  runNocturnalDream(input?: DreamerRunNowCallInput): Promise<DreamerRunNowOutput>;
  getMorningDigest(input?: DreamerGetDigestCallInput): DreamerGetDigestOutput;
  decideProposal(input: DreamerDecideProposalCallInput): DreamerDecideProposalOutput;
  listTasteExemplars(input?: DreamerListTasteCallInput): DreamerListTasteOutput;
}

function extractTurnsFromTimelinePayload(raw: unknown): DreamerTranscriptTurn[] {
  if (typeof raw !== "object" || raw === null) {
    return [];
  }
  const container = raw as Record<string, unknown>;
  const rows = Array.isArray(container.rows)
    ? container.rows
    : Array.isArray(container.items)
      ? container.items
      : Array.isArray((container.timelinePage as Record<string, unknown> | undefined)?.items)
        ? ((container.timelinePage as Record<string, unknown>).items as unknown[])
        : [];
  const turns: DreamerTranscriptTurn[] = [];
  for (const item of rows) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const roleRaw = typeof rec.role === "string" ? rec.role.toLowerCase() : "";
    const kindRaw = String(rec.kind ?? rec.type ?? "").toLowerCase();
    const initiatorRaw = typeof rec.initiator === "string" ? rec.initiator.toLowerCase() : "";
    const textCandidate =
      typeof rec.text === "string"
        ? rec.text
        : typeof rec.content === "string"
          ? rec.content
          : typeof rec.markdown === "string"
            ? rec.markdown
            : typeof (rec.message as Record<string, unknown> | undefined)?.text === "string"
              ? String((rec.message as Record<string, unknown>).text)
              : "";
    const trimmed = textCandidate.trim();
    if (trimmed === "") {
      continue;
    }
    // Skip BB system notices and agent-to-agent messages so Dreamer learns only from the human owner.
    if (trimmed.startsWith("[bb system]") || trimmed.startsWith("[bb message from")) {
      continue;
    }
    if (roleRaw === "user") {
      if (initiatorRaw !== "" && initiatorRaw !== "user") {
        continue;
      }
      turns.push({ role: "user", text: textCandidate, ...(typeof rec.messageSeq === "number" ? { seq: rec.messageSeq } : {}) });
    } else if (roleRaw === "assistant") {
      turns.push({ role: "assistant", text: textCandidate });
    } else if (kindRaw.includes("user") || kindRaw === "human" || kindRaw === "prompt") {
      if (initiatorRaw !== "" && initiatorRaw !== "user") {
        continue;
      }
      turns.push({ role: "user", text: textCandidate, ...(typeof rec.messageSeq === "number" ? { seq: rec.messageSeq } : {}) });
    } else if (kindRaw.includes("assistant") || kindRaw.includes("agent") || kindRaw === "reply") {
      turns.push({ role: "assistant", text: textCandidate });
    }
  }
  return turns;
}

/**
 * BB notes "user" for whatever is no agent, also for the message of a plugin or an automation. Only the request behind it
 * names the sender. Without that nobody can say it was the owner, so the message is no remark.
 */
async function writtenByOwner(
  turns: readonly DreamerTranscriptTurn[], threadId: string, events: { list?: (args: Record<string, unknown>) => Promise<unknown> } | undefined,
): Promise<DreamerTranscriptTurn[]> {
  if (!turns.some(({ role }) => role === "user")) return [...turns];
  if (typeof events?.list !== "function") throw new Error("this BB does not say who sent a message");
  const requests = await events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: 100 });
  const own = new Set((Array.isArray(requests) ? requests as Array<{ seq?: unknown; data?: Record<string, unknown> }> : [])
    .filter(({ data }) => data?.["initiator"] === "user" && (data["senderThreadId"] ?? null) === null && (data["originPluginId"] ?? null) === null)
    .map(({ seq }) => seq));
  return turns.filter(({ role, seq }) => role === "assistant" || (seq !== undefined && own.has(seq)));
}

/** Chats that could not be read are no chats without remarks, so they are told apart. */
interface ThreadScan {
  readonly samples: DreamerThreadSample[];
  readonly unreadable: number;
  readonly wholeList: boolean;
}

function scanStatus({ samples, unreadable, wholeList }: ThreadScan): DreamRunRecord["status"] {
  if (wholeList && unreadable === 0) return "completed";
  return samples.length > 0 ? "partial" : "failed";
}

async function scanLiveBbThreads(
  bb: BbPluginApi,
  options: { projectId?: string; lookbackHours: number; maxThreads: number; nowMs: number },
): Promise<ThreadScan> {
  const sdkThreads = (bb as unknown as {
    sdk?: {
      threads?: {
        list?: (args: Record<string, unknown>) => Promise<unknown>;
        timeline?: (args: Record<string, unknown>) => Promise<unknown>;
        events?: { list?: (args: Record<string, unknown>) => Promise<unknown> };
      };
    };
  }).sdk?.threads;

  if (typeof sdkThreads?.list !== "function") {
    return { samples: [], unreadable: 0, wholeList: false };
  }

  const cutoffMs = options.nowMs - options.lookbackHours * 60 * 60 * 1000;
  // Paginate across BB's project-ordered thread list so recent threads from every project are discovered.
  const pageSize = 100;
  const maxPages = 6;
  const rawThreads: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  let wholeList = true;

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
    let listedRaw: unknown;
    try {
      listedRaw = await sdkThreads.list({
        limit: pageSize,
        offset: pageIdx * pageSize,
        archived: false,
        ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
      });
    } catch {
      wholeList = false;
      break;
    }
    const pageRows = Array.isArray(listedRaw)
      ? listedRaw
      : Array.isArray((listedRaw as Record<string, unknown> | null)?.threads)
        ? ((listedRaw as Record<string, unknown>).threads as unknown[])
        : Array.isArray((listedRaw as Record<string, unknown> | null)?.items)
          ? ((listedRaw as Record<string, unknown>).items as unknown[])
          : [];
    let addedOnPage = 0;
    for (const row of pageRows) {
      if (typeof row !== "object" || row === null) {
        continue;
      }
      const rec = row as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id : "";
      if (id !== "" && !seenIds.has(id)) {
        seenIds.add(id);
        rawThreads.push(rec);
        addedOnPage += 1;
      }
    }
    if (pageRows.length < pageSize || addedOnPage === 0) {
      break;
    }
  }

  // Filter to recent threads within lookbackHours, prioritize root owner threads, and sort newest-first.
  const recentCandidates = rawThreads
    .map((rec) => {
      const threadId = typeof rec.id === "string" ? rec.id : "";
      const projectId = typeof rec.projectId === "string" && rec.projectId !== "" ? rec.projectId : "global";
      const title = typeof rec.title === "string" && rec.title !== ""
        ? rec.title
        : typeof rec.titleFallback === "string" && rec.titleFallback !== ""
          ? rec.titleFallback
          : "Untitled thread";
      const updatedAt = typeof rec.updatedAt === "number" ? rec.updatedAt : options.nowMs;
      const isRootOwnerThread = rec.parentThreadId === null || rec.parentThreadId === undefined;
      return { threadId, projectId, title, updatedAt, isRootOwnerThread };
    })
    .filter((entry) => entry.threadId !== "" && entry.updatedAt >= cutoffMs)
    .sort((a, b) => {
      if (a.isRootOwnerThread !== b.isRootOwnerThread) {
        return a.isRootOwnerThread ? -1 : 1;
      }
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, options.maxThreads);

  const samples: DreamerThreadSample[] = [];
  let unreadable = 0;
  for (const candidate of recentCandidates) {
    let turns: DreamerTranscriptTurn[];
    try {
      if (typeof sdkThreads.timeline !== "function") throw new Error("this BB gives no timeline of a thread");
      turns = await writtenByOwner(
        extractTurnsFromTimelinePayload(await sdkThreads.timeline({ threadId: candidate.threadId, segmentLimit: 20 })), candidate.threadId, sdkThreads.events,
      );
    } catch {
      unreadable += 1;
      continue;
    }
    samples.push({
      threadId: candidate.threadId,
      projectId: candidate.projectId,
      title: candidate.title,
      updatedAt: candidate.updatedAt,
      turns,
    });
  }
  return { samples, unreadable, wholeList };
}

export function createPlaybookDreamerService(deps: PlaybookDreamerServiceDeps): PlaybookDreamerService {
  const logger = deps.logger ?? createLogger("PlaybookDreamerService");
  const nowFn = deps.nowFn ?? (() => Date.now());
  const repo = deps.repo;

  function listPlaybooks(input?: PlaybookListCallInput): PlaybookRecord[] {
    const parsed = playbookListInputSchema.parse(input ?? {});
    const all = repo.listPlaybooks({
      ...(parsed.status === undefined ? {} : { status: parsed.status }),
      ...(parsed.domain === undefined ? {} : { domain: parsed.domain }),
    });
    if (parsed.query === undefined) {
      return all;
    }
    const q = parsed.query.toLowerCase();
    return all.filter((item) =>
      item.slug.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.domain.toLowerCase().includes(q) ||
      (item.triggerKeywords ?? []).some((kw) => kw.toLowerCase().includes(q)),
    );
  }

  function upsertPlaybook(input: PlaybookUpsertCallInput): PlaybookRecord {
    const saved = repo.upsertPlaybook(input);
    deps.coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "playbooks.updated",
      slug: saved.slug,
    });
    return saved;
  }

  function setPlaybookStatus(input: PlaybookSetStatusCallInput): PlaybookRecord | null {
    const parsed = playbookSetStatusInputSchema.parse(input);
    const updated = repo.setPlaybookStatus(parsed.slug, parsed.status);
    if (updated !== null) {
      deps.coreBridgeService.publishRealtime("graph-orchestrator", {
        type: "playbooks.updated",
        slug: updated.slug,
      });
    }
    return updated;
  }

  function matchPlaybook(goal: string, domain?: string): PlaybookRecord | null {
    return matchPlaybookForGoal(repo.listPlaybooks({ status: "active" }), goal, domain);
  }

  async function runNocturnalDream(input?: DreamerRunNowCallInput): Promise<DreamerRunNowOutput> {
    const parsed = dreamerRunNowInputSchema.parse(input ?? {});
    const startedAt = nowFn();
    const existingPlaybooks = repo.listPlaybooks({ status: "active" });

    const scan: ThreadScan = parsed.sampleThreads !== undefined
      ? { samples: parsed.sampleThreads, unreadable: 0, wholeList: true }
      : await scanLiveBbThreads(deps.bb, {
        projectId: parsed.projectId,
        lookbackHours: parsed.lookbackHours,
        maxThreads: parsed.maxThreads,
        nowMs: startedAt,
      });

    const threads = scan.samples;
    const status = scanStatus(scan);

    let pushbackCount = 0;
    let goldenCount = 0;
    let tasteAdded = 0;
    const pendingDrafts: DreamSignalDraft[] = [];

    for (const thread of threads) {
      const analysis = analyzeThreadTranscriptForDream(thread, existingPlaybooks);
      pushbackCount += analysis.pushbacks.length;
      goldenCount += analysis.goldens.length;

      for (const pb of analysis.pushbacks) {
        if (deps.distillerService !== undefined) {
          try {
            deps.distillerService.recordEvent({
              projectId: pb.projectId,
              routeKind: "docs",
              sourceKind: "owner_pushback",
              summary: pb.whyExplanation,
              badExample: pb.badExcerpt,
              whyExplanation: pb.whyExplanation,
              goodExample: "Avoid repeating the rejected pattern.",
              payload: { threadId: pb.threadId, domain: pb.domain, dedupeKey: pb.dedupeKey },
            });
          } catch {
            // Best-effort distiller event capture; never abort dream scan.
          }
        }
        repo.addTasteExemplar({
          projectId: pb.projectId,
          domain: pb.domain,
          polarity: "rejected",
          excerpt: pb.badExcerpt,
          reason: pb.whyExplanation,
          sourceThreadId: pb.threadId,
        });
        tasteAdded += 1;
      }

      for (const draft of analysis.proposals) {
        pendingDrafts.push(draft);
      }
    }

    const completedAt = nowFn();
    const missing = [
      ...(scan.wholeList ? [] : ["список чатов получен не полностью"]),
      ...(scan.unreadable === 0 ? [] : ["не удалось прочитать: " + String(scan.unreadable)]),
    ];
    const summaryText = status === "failed"
      ? "Разбор чатов не состоялся: " + (scan.wholeList ? missing.join(", ") : "не удалось получить список чатов")
      : ["Проверено чатов: " + String(threads.length), ...missing, "правок владельца: " + String(pushbackCount), "удачных примеров: " + String(goldenCount)].join(" · ");

    const { run, proposals: newProposals } = repo.recordDream({
      trigger: parsed.trigger,
      scannedThreadCount: threads.length,
      pushbackCount,
      goldenCount,
      tasteAdded,
      status,
      summary: summaryText,
      startedAt,
      completedAt,
    }, pendingDrafts);

    deps.coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "dreamer.digest.updated",
      dreamRunId: run.dreamRunId,
      proposalsCreated: newProposals.length,
    });
    logger[status === "completed" ? "info" : "warn"]("runNocturnalDream", "Nocturnal dreamer scan finished", {
      trigger: parsed.trigger,
      status,
      unreadableThreads: scan.unreadable,
      scannedThreads: threads.length,
      pushbackCount,
      goldenCount,
      proposalsCreated: newProposals.length,
    });
    return { run, newProposals };
  }

  function getMorningDigest(input?: DreamerGetDigestCallInput): DreamerGetDigestOutput {
    const parsed = dreamerGetDigestInputSchema.parse(input ?? {});
    const latestRun = repo.getLatestDreamRun();
    const proposals = repo.listProposals({
      ...(parsed.projectId === undefined ? {} : { projectId: parsed.projectId }),
      ...(parsed.status === undefined ? {} : { status: parsed.status }),
      limit: parsed.limit,
    });
    const pendingCount = repo.countPendingProposals(parsed.projectId);
    const taste = repo.listTasteExemplars(parsed.projectId === undefined ? undefined : { projectId: parsed.projectId });
    const approved = taste.filter((item) => item.polarity === "approved").length;
    const rejected = taste.filter((item) => item.polarity === "rejected").length;
    return {
      latestRun,
      pendingCount,
      proposals,
      tasteCounts: { approved, rejected },
    };
  }

  function decideProposal(input: DreamerDecideProposalCallInput): DreamerDecideProposalOutput {
    const parsed = dreamerDecideProposalInputSchema.parse(input);
    const existing = repo.getProposalById(parsed.proposalId);
    if (existing === null) {
      return {
        ok: false,
        reasonCode: "proposal_not_found",
        proposal: null,
        appliedPlaybookSlug: null,
        appliedExemplarId: null,
      };
    }
    if (existing.status !== "pending") {
      return {
        ok: false,
        reasonCode: "proposal_already_decided",
        proposal: existing,
        appliedPlaybookSlug: null,
        appliedExemplarId: null,
      };
    }

    const decisionStatus = parsed.decision === "accept" ? "accepted" : "rejected";
    let appliedPlaybookSlug: string | null = null;
    let appliedExemplarId: string | null = null;

    if (decisionStatus === "accepted") {
      if (existing.kind === "new_playbook" || existing.kind === "update_playbook") {
        const playbookParsed = playbookUpsertInputSchema.safeParse({
          ...existing.payload,
          source: "dreamer_proposed",
          status: "active",
        });
        if (playbookParsed.success) {
          const saved = repo.upsertPlaybook(playbookParsed.data);
          appliedPlaybookSlug = saved.slug;
        }
      } else if (existing.kind === "taste_exemplar") {
        const payload = existing.payload;
        const exemplar = repo.addTasteExemplar({
          projectId: existing.projectId,
          domain: typeof payload.domain === "string" && payload.domain !== "" ? payload.domain : "general",
          polarity: payload.polarity === "rejected" ? "rejected" : "approved",
          excerpt: redactDreamerText(typeof payload.excerpt === "string" ? payload.excerpt : existing.summary, 1000),
          reason: redactDreamerText(typeof payload.reason === "string" ? payload.reason : existing.title, 500),
          sourceThreadId: typeof payload.sourceThreadId === "string" ? payload.sourceThreadId : existing.evidenceThreadIds[0] ?? null,
        });
        appliedExemplarId = exemplar.exemplarId;
      } else if (existing.kind === "skill_rule" && deps.distillerService !== undefined) {
        const payload = existing.payload;
        deps.distillerService.recordEvent({
          projectId: existing.projectId,
          routeKind: "docs",
          sourceKind: "editorial_correction",
          summary: existing.title + ": " + existing.summary,
          badExample: typeof payload.badExample === "string" ? payload.badExample : existing.summary,
          whyExplanation: typeof payload.whyExplanation === "string" ? payload.whyExplanation : existing.title,
          goodExample: typeof payload.goodExample === "string" ? payload.goodExample : "Follow owner preference.",
          payload: { proposalId: existing.proposalId },
        });
      }
    }

    const updated = repo.markProposalDecision(existing.proposalId, decisionStatus);
    deps.coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "dreamer.digest.updated",
      proposalId: existing.proposalId,
      decision: decisionStatus,
    });
    return {
      ok: true,
      reasonCode: decisionStatus,
      proposal: updated,
      appliedPlaybookSlug,
      appliedExemplarId,
    };
  }

  function listTasteExemplars(input?: DreamerListTasteCallInput): DreamerListTasteOutput {
    const parsed = dreamerListTasteInputSchema.parse(input ?? {});
    return repo.listTasteExemplars(parsed);
  }

  return {
    listPlaybooks,
    upsertPlaybook,
    setPlaybookStatus,
    matchPlaybook,
    runNocturnalDream,
    getMorningDigest,
    decideProposal,
    listTasteExemplars,
  };
}
