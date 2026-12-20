import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import {
  BUILTIN_STARTER_PLAYBOOKS,
  MAX_TASTE_EXEMPLARS_PER_POLARITY,
  analyzeThreadTranscriptForDream,
  matchPlaybookForGoal,
  parsePlaybookYaml,
  redactDreamerText,
  serializePlaybookYaml,
  trimTasteWindow,
} from "@/src/modules/memory-hub";
import {
  createPlaybookDreamerService,
  createPlaybookDreamerSqliteRepo,
} from "@/src/modules/memory-hub/server";
import type { TasteExemplarRecord } from "@/src/contracts/playbook-dreamer-schemas";

describe("v0.5.0 playbooks & nocturnal dreamer pure models", () => {
  it("seeds 7 starter playbooks covering code, UI, Threads, ads, landings, Reels, and research", () => {
    expect(BUILTIN_STARTER_PLAYBOOKS).toHaveLength(7);
    const fakeRecords = BUILTIN_STARTER_PLAYBOOKS.map((pb, idx) => ({
      ...pb,
      playbookId: "pb_" + String(idx),
      routeKind: pb.routeKind ?? "feature",
      baseWorkType: pb.baseWorkType ?? "backend",
      triggerKeywords: pb.triggerKeywords ?? [],
      source: pb.source ?? "builtin",
      status: pb.status ?? "active",
      version: 1,
      createdAt: 1000,
      updatedAt: 1000,
    }));

    expect(matchPlaybookForGoal(fakeRecords, "Сделай пост в Threads про оркестратор")?.slug).toBe("threads-organic-post");
    expect(matchPlaybookForGoal(fakeRecords, "Запусти кампанию в Яндекс.Директ и проверь CPC")?.slug).toBe("yandex-direct-campaign");
    expect(matchPlaybookForGoal(fakeRecords, "Сделай ролик Reels с объяснением")?.slug).toBe("explainer-reels-video");
    expect(matchPlaybookForGoal(fakeRecords, "Поправь вёрстку на телефоне")?.slug).toBe("frontend-design-ui");
  });

  it("round-trips playbooks cleanly through YAML serialization and parsing", () => {
    const starter = BUILTIN_STARTER_PLAYBOOKS[2]!;
    const yaml = serializePlaybookYaml({
      ...starter,
      playbookId: "pb_yaml_1",
      routeKind: starter.routeKind ?? "docs",
      baseWorkType: starter.baseWorkType ?? "content-post",
      triggerKeywords: starter.triggerKeywords ?? [],
      source: "owner",
      status: "active",
      version: 1,
      createdAt: 100,
      updatedAt: 100,
    });
    const parsed = parsePlaybookYaml(yaml);
    expect(parsed).not.toBeNull();
    expect(parsed?.slug).toBe(starter.slug);
    expect(parsed?.domain).toBe(starter.domain);
    expect(parsed?.stages).toHaveLength(starter.stages.length);
    expect(parsed?.stages[0]?.requiredSkills).toContain("writing-in-style");
  });

  it("redacts secrets from dreamer excerpts and enforces 15/15 taste window trimming", () => {
    const safe = redactDreamerText("api_key=supersecret12345678 and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(safe).not.toContain("supersecret12345678");
    expect(safe).not.toContain("eyJhbGci");
    expect(safe).toContain("[REDACTED]");

    const exemplars: TasteExemplarRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      exemplars.push({
        exemplarId: "ap_" + String(i),
        projectId: "proj-1",
        domain: "organic-social",
        polarity: "approved",
        excerpt: "Good post " + String(i),
        reason: "Круто",
        sourceThreadId: "thr_" + String(i),
        createdAt: 1000 + i,
      });
      exemplars.push({
        exemplarId: "rj_" + String(i),
        projectId: "proj-1",
        domain: "organic-social",
        polarity: "rejected",
        excerpt: "Bad post " + String(i),
        reason: "Переделай",
        sourceThreadId: "thr_b_" + String(i),
        createdAt: 1000 + i,
      });
    }
    const trimmed = trimTasteWindow(exemplars, MAX_TASTE_EXEMPLARS_PER_POLARITY);
    expect(trimmed.keep.filter((x) => x.polarity === "approved")).toHaveLength(15);
    expect(trimmed.keep.filter((x) => x.polarity === "rejected")).toHaveLength(15);
    expect(trimmed.dropIds).toHaveLength(10);
  });

  it("detects RU owner pushbacks and golden approvals from thread transcripts", () => {
    const analysis = analyzeThreadTranscriptForDream(
      {
        threadId: "thr_live_1",
        projectId: "proj_selfy",
        title: "Пост в Threads про фото",
        updatedAt: 5000,
        turns: [
          { role: "assistant", text: "В современном мире фотосессии вышли на новый уровень." },
          { role: "user", text: "Переделай, звучит слишком роботизированно и криво" },
          { role: "assistant", text: "Сделали генерацию быстрее в два раза, без лишних кнопок." },
          { role: "user", text: "Круто, вот это идеально!" },
        ],
      },
      [],
    );
    expect(analysis.pushbacks).toHaveLength(1);
    expect(analysis.goldens).toHaveLength(1);
    expect(analysis.proposals).toHaveLength(2);
    expect(analysis.proposals.map((p) => p.kind).sort()).toEqual(["skill_rule", "taste_exemplar"]);
  });
});

describe("v0.5.0 playbooks & nocturnal dreamer SQLite integration", () => {
  it("runs a nocturnal dream, deduplicates proposals, enforces 15/15 taste window, and applies owner decisions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-dreamer-v050-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const db = host.bb.storage.database();
    db.pragma("foreign_keys = ON");
    host.bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);

    const publishRealtime = vi.fn();
    const recordEvent = vi.fn();
    let clock = 1_700_000_000_000;
    const repo = createPlaybookDreamerSqliteRepo(host.bb, { nowFn: () => ++clock });
    const service = createPlaybookDreamerService({
      bb: host.bb,
      repo,
      coreBridgeService: { publishRealtime },
      distillerService: { recordEvent },
      nowFn: () => ++clock,
    });

    try {
      const initial = service.listPlaybooks({ status: "active" });
      expect(initial).toHaveLength(7);

      const custom = service.upsertPlaybook({
        slug: "telegram-digest-bot",
        title: "Дайджест Telegram-канала",
        description: "Ежедневная выжимка постов без воды.",
        domain: "organic-social",
        routeKind: "docs",
        baseWorkType: "content-post",
        triggerKeywords: ["дайджест", "выжимка"],
        stages: [
          { stageId: "collect", label: "Сбор постов", role: "docs-writer", modelRole: "content-writer", promptTemplate: "Summarize key posts.", requiredSkills: [], gates: ["ai_detect"] },
        ],
      });
      expect(custom.slug).toBe("telegram-digest-bot");
      expect(service.matchPlaybook("Собери ежедневный дайджест")?.slug).toBe("telegram-digest-bot");

      const sampleThreads = [
        {
          threadId: "thr_dream_1",
          projectId: "proj_selfy",
          title: "Мобильная вёрстка панели",
          updatedAt: clock,
          turns: [
            { role: "assistant" as const, text: "Обновил шапку панели." },
            { role: "user" as const, text: "На телефоне криво, шапка обрезает буквы, переделай" },
            { role: "assistant" as const, text: "Убрал aside и подключил переменные темы BB." },
            { role: "user" as const, text: "Круто, теперь идеально!" },
          ],
        },
      ];

      const firstDream = await service.runNocturnalDream({ trigger: "manual", sampleThreads });
      expect(firstDream.run.scannedThreadCount).toBe(1);
      expect(firstDream.run.pushbackCount).toBe(1);
      expect(firstDream.run.goldenCount).toBe(1);
      expect(firstDream.newProposals).toHaveLength(2);
      expect(recordEvent).toHaveBeenCalledTimes(1);

      // Second identical dream deduplicates existing proposals
      const secondDream = await service.runNocturnalDream({ trigger: "nightly_cron", sampleThreads });
      expect(secondDream.newProposals).toHaveLength(0);

      const digestBefore = service.getMorningDigest({ limit: 10 });
      expect(digestBefore.pendingCount).toBe(2);
      expect(digestBefore.tasteCounts.rejected).toBe(1);

      const tasteProp = digestBefore.proposals.find((p) => p.kind === "taste_exemplar");
      const ruleProp = digestBefore.proposals.find((p) => p.kind === "skill_rule");
      expect(tasteProp).toBeDefined();
      expect(ruleProp).toBeDefined();

      const accepted = service.decideProposal({ proposalId: tasteProp!.proposalId, decision: "accept" });
      expect(accepted.ok).toBe(true);
      expect(accepted.appliedExemplarId).not.toBeNull();

      const rejected = service.decideProposal({ proposalId: ruleProp!.proposalId, decision: "reject" });
      expect(rejected.ok).toBe(true);

      const digestAfter = service.getMorningDigest({ limit: 10 });
      expect(digestAfter.pendingCount).toBe(0);
      expect(digestAfter.tasteCounts.approved).toBe(1);
      expect(digestAfter.tasteCounts.rejected).toBe(1);
    } finally {
      await host.harness.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("paginates BB 0.52 threads.list across projects and parses kind=conversation rows while skipping system/agent initiators", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-dreamer-v071-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const db = host.bb.storage.database();
    db.pragma("foreign_keys = ON");
    host.bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);

    const nowMs = 1_797_800_000_000;
    const oldPage = Array.from({ length: 100 }, (_, idx) => ({
      id: "thr_old_" + String(idx),
      projectId: "proj_aaa",
      title: "Old thread " + String(idx),
      updatedAt: nowMs - 200 * 3600 * 1000,
      parentThreadId: null,
    }));
    const recentPage = [
      {
        id: "thr_recent_live",
        projectId: "proj_zzz",
        title: null,
        titleFallback: "Живой чат по SelfyStudio",
        updatedAt: nowMs - 2 * 3600 * 1000,
        parentThreadId: null,
      },
    ];

    const listMock = vi.fn(async (args: { offset?: number }) => (args.offset === 0 ? oldPage : recentPage));
    const timelineMock = vi.fn(async () => ({
      rows: [
        { kind: "conversation", role: "user", initiator: "system", text: "[bb system] child completed" },
        { kind: "conversation", role: "assistant", text: "Готово, добавил карточку." },
        { kind: "conversation", role: "user", initiator: "user", text: "На телефоне криво, переделай пожалуйста!" },
        { kind: "conversation", role: "assistant", text: "Починил сетку и проверил на 390px." },
        { kind: "conversation", role: "user", initiator: "user", text: "Круто, теперь идеально!" },
      ],
    }));

    const patchedBb = {
      ...host.bb,
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          list: listMock,
          timeline: timelineMock,
        },
      },
    };

    try {
      const repo = createPlaybookDreamerSqliteRepo(host.bb, { nowFn: () => nowMs });
      const service = createPlaybookDreamerService({
        bb: patchedBb as unknown as typeof host.bb,
        repo,
        coreBridgeService: { publishRealtime: vi.fn() },
        nowFn: () => nowMs,
      });

      const res = await service.runNocturnalDream({ trigger: "manual", lookbackHours: 48, maxThreads: 10 });
      expect(listMock).toHaveBeenCalledTimes(2);
      expect(res.run.scannedThreadCount).toBe(1);
      expect(res.run.pushbackCount).toBe(1);
      expect(res.run.goldenCount).toBe(1);
      expect(res.newProposals).toHaveLength(2);

      // Opening task prompts (no preceding assistant turn) and @Handoff kickoffs never become false pushbacks
      const openingOnly = analyzeThreadTranscriptForDream(
        {
          threadId: "thr_kickoff",
          projectId: "proj_a",
          title: "Fix bug",
          updatedAt: nowMs,
          turns: [
            { role: "user", text: "Цель: устранить подтверждённый сбой и ошибку при запуске" },
            { role: "assistant", text: "Готово, исправил сбой." },
            { role: "user", text: "@Handoff Запустить план про ошибку сохранения" },
          ],
        },
        [],
      );
      expect(openingOnly.pushbacks).toHaveLength(0);
      expect(openingOnly.proposals).toHaveLength(0);
    } finally {
      await host.harness.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
