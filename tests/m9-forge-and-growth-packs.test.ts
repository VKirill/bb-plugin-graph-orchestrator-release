import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS, ALL_PLUGIN_TOOL_NAMES } from "@/server";
import type {
  CapabilityResolveOutput,
  ForgeArtifactRecord,
  M9OverviewOutput,
  PaidAdsEvaluateOutput,
  SocialPackEvaluateOutput,
  UnblockCardRecord,
  WebsitePackEvaluateOutput,
} from "@/src/contracts/m9-growth-packs-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import {
  evaluateOrganicSocialPack,
  evaluatePaidAcquisitionPack,
  evaluateSandboxedForgeProposal,
  evaluateWebsiteGrowthPack,
  resolveCapabilityAcrossStack,
} from "@/src/modules/growth-packs";
import { M9_GROWTH_PACKS_MIGRATION_STATEMENTS } from "@/src/modules/growth-packs/server";

describe("M9: Controlled Skill/MCP Forge, Human Unblock Cards & 3 Domain Growth Packs", () => {
  it("resolves capabilities across MCPHub, browser-automation, playbooks, or recommends 2-step Forge", () => {
    expect(
      resolveCapabilityAcrossStack({
        need: "publish threads post via social session",
        availableMcpTools: ["yandex_direct_report"],
        browserAutomationLoggedIn: ["social-browser:threads"],
        playbookSlugs: ["threads-organic-post"],
      }),
    ).toMatchObject({ resolved: true, source: "browser_automation", matchedTarget: "social-browser:threads" });

    expect(
      resolveCapabilityAcrossStack({
        need: "sync offline CRM webhook metrics",
        availableMcpTools: [],
        browserAutomationLoggedIn: [],
        playbookSlugs: [],
      }),
    ).toMatchObject({ resolved: false, source: "missing", recommendedForgeKind: "mcp" });
  });

  it("blocks Forge proposals with secrets, CAPTCHA bypasses, or failing tests", () => {
    const leaked = evaluateSandboxedForgeProposal({
      projectId: "p1",
      kind: "mcp",
      slug: "bad-mcp",
      title: "Leaked MCP",
      summary: "Should fail static scan",
      sourceCode: "const key = 'sk-live1234567890abcd'; bypass_captcha();",
      testResults: { passedCount: 2, failedCount: 0, summary: "ok" },
    });
    expect(leaked.status).toBe("sandbox_failed");
    expect(leaked.gitleaksClean).toBe(false);
    expect(leaked.failureReasons.length).toBeGreaterThanOrEqual(2);

    const clean = evaluateSandboxedForgeProposal({
      projectId: "p1",
      kind: "skill",
      slug: "clean-crm-sync",
      title: "Clean CRM skill",
      summary: "Safe offline conversion sync",
      sourceCode: "export function syncLead(id: string) { return { id, ok: true }; }",
      testResults: { passedCount: 4, failedCount: 0, summary: "4/4 passed" },
    });
    expect(clean.status).toBe("sandbox_passed");
    expect(clean.gitleaksClean).toBe(true);
    expect(clean.testsPassed).toBe(true);
  });

  it("enforces mandatory desktop + mobile viewport gates and picks A/B winner in Website Pack", () => {
    const blocked = evaluateWebsiteGrowthPack({
      projectId: "p1",
      draftBranch: "draft/hero-v2",
      forkWithoutMerge: true,
      desktopViewport: { widthPx: 1440, heightPx: 900, hasHorizontalOverflow: false, consoleErrors: 0, brokenImages: 0 },
      mobileViewport: { widthPx: 390, heightPx: 844, hasHorizontalOverflow: true, consoleErrors: 0, brokenImages: 0 },
    });
    expect(blocked.publishAllowed).toBe(false);
    expect(blocked.desktopPassed).toBe(true);
    expect(blocked.mobilePassed).toBe(false);

    const ok = evaluateWebsiteGrowthPack({
      projectId: "p1",
      draftBranch: "draft/hero-v3",
      forkWithoutMerge: true,
      desktopViewport: { widthPx: 1440, heightPx: 900, hasHorizontalOverflow: false, consoleErrors: 0, brokenImages: 0 },
      mobileViewport: { widthPx: 390, heightPx: 844, hasHorizontalOverflow: false, consoleErrors: 0, brokenImages: 0 },
      abVariants: [
        { variantId: "ctrl", headline: "Old headline", visitors: 500, conversions: 15 },
        { variantId: "challenger", headline: "Clear outcome headline", visitors: 500, conversions: 42 },
      ],
    });
    expect(ok.publishAllowed).toBe(true);
    expect(ok.winningAbVariantId).toBe("challenger");
    expect(ok.winningConversionRate).toBe(0.084);
  });

  it("enforces 14-day topic dedupe, reader-reply question extraction, and fail-closed PRODUCT-MAP fact-check in Organic Social Pack", () => {
    const duplicateAndHallucinated = evaluateOrganicSocialPack(
      {
        projectId: "p1",
        platform: "threads",
        candidateTopic: "Autonomous graph orchestrator mobile sidebar layout",
        candidateDraft: "Draft post claiming 100x speed.",
        candidateClaims: ["Plugin natively supports 999 parallel quantum clusters"],
        productMapFacts: ["Graph Orchestrator runs on BB 0.52 with SQLite DAG waves and right sidebar."],
        readerReplies: [
          { replyId: "r1", text: "Как настроить выбор моделей на телефоне?", ageDays: 2 },
          { replyId: "r2", text: "Old question from two weeks ago?", ageDays: 14 },
        ],
        tasteApprovedCount: 15,
        tasteRejectedCount: 15,
      },
      ["Autonomous graph orchestrator mobile sidebar layout fix"],
    );
    expect(duplicateAndHallucinated.publishAllowed).toBe(false);
    expect(duplicateAndHallucinated.duplicateOfTopic).not.toBeNull();
    expect(duplicateAndHallucinated.factCheckPassed).toBe(false);
    expect(duplicateAndHallucinated.extractedReaderQuestions).toEqual(["Как настроить выбор моделей на телефоне?"]);
    expect(duplicateAndHallucinated.tasteWindowReady).toBe(true);
  });

  it("enforces missing-column refusal, 5x bid-cap breaker, exploration floor, and bot form-fill detection in Paid Acquisition Pack", () => {
    const missing = evaluatePaidAcquisitionPack({
      projectId: "p1",
      channel: "yandex_direct",
      campaignName: "Search Core",
      baselineBidUsd: 1,
      baselineDailySpendUsd: 50,
      proposedDailySpendUsd: 60,
      maxDailySpendCapUsd: 100,
      creatives: [
        { creativeId: "c1", impressions: 1000, clicks: 40, spendUsd: null, formFills: 5, crmQualifiedLeads: 2, proposedBidUsd: 1.2 },
      ],
    });
    expect(missing.verdict).toBe("refused_missing_columns");
    expect(missing.missingColumns).toEqual(["spendUsd"]);

    const breaker = evaluatePaidAcquisitionPack({
      projectId: "p1",
      channel: "meta_ads",
      campaignName: "Advantage+ Launch",
      baselineBidUsd: 2,
      baselineDailySpendUsd: 40,
      proposedDailySpendUsd: 250,
      maxDailySpendCapUsd: 120,
      minExplorationImpressionsFloor: 500,
      creatives: [
        { creativeId: "bot-magnet", impressions: 4000, clicks: 200, spendUsd: 80, formFills: 40, crmQualifiedLeads: 1, proposedBidUsd: 12 },
        { creativeId: "starved-new", impressions: 120, clicks: 9, spendUsd: 5, formFills: 2, crmQualifiedLeads: 2, proposedBidUsd: 2 },
      ],
    });
    expect(breaker.verdict).toBe("circuit_breaker_tripped");
    expect(breaker.unblockRequired).toBe(true);
    expect(breaker.protectedExplorationCreativeIds).toEqual(["starved-new"]);
    expect(breaker.botFormFillSuspectedIds).toEqual(["bot-magnet"]);
    expect(breaker.topQualifiedCreativeId).toBe("starved-new");
  });

  it("wires M9 SQLite persistence, Forge 1-click activation, auto-unblock on breaker, RPCs, and tools end-to-end", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-m9-growth-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    try {
      registerPluginServer(host.bb);

      expect(M9_GROWTH_PACKS_MIGRATION_STATEMENTS.length).toBe(6);
      expect(ALL_MIGRATION_STATEMENTS.length).toBe(108);
      expect(ALL_PLUGIN_TOOL_NAMES).toContain("graph_orchestrator_m9_resolve_capability");
      expect(ALL_PLUGIN_TOOL_NAMES).toContain("graph_orchestrator_m9_unblock_card");
      expect(Object.keys(rpcContract)).toHaveLength(85);

      const callRpc = async <T>(method: string, input: unknown): Promise<T> =>
        await host.harness.behavior.callRpc(method, input) as T;

      const resolved = await callRpc<CapabilityResolveOutput>("m9ResolveCapability", {
        need: "publish instagram reel",
        availableMcpTools: ["instagram_publish"],
      });
      expect(resolved.source).toBe("mcphub");

      // 2-step Forge: clean artifact activates; failed artifact refuses activation
      const failedForge = await callRpc<ForgeArtifactRecord>("m9ProposeForgeArtifact", {
        projectId: "proj-growth",
        kind: "mcp",
        slug: "unsafe-mcp",
        title: "Unsafe MCP",
        summary: "Has secret",
        sourceCode: "const token = 'ghp_123456789012345678901234567890';",
        testResults: { passedCount: 1, failedCount: 0, summary: "ok" },
      });
      expect(failedForge.status).toBe("sandbox_failed");
      await expect(
        callRpc("m9DecideForgeArtifact", { artifactId: failedForge.artifactId, decision: "activate" }),
      ).rejects.toThrow(/did not pass sandbox/i);

      const cleanForge = await callRpc<ForgeArtifactRecord>("m9ProposeForgeArtifact", {
        projectId: "proj-growth",
        kind: "spend_policy",
        slug: "yandex-cap-100",
        title: "Yandex Direct $100/day cap",
        summary: "Owner daily spend cap",
        sourceCode: "export const MAX_DAILY_USD = 100;",
        testResults: { passedCount: 3, failedCount: 0, summary: "3/3" },
        maxSpendCapUsd: 100,
      });
      expect(cleanForge.status).toBe("sandbox_passed");
      const activated = await callRpc<ForgeArtifactRecord>("m9DecideForgeArtifact", {
        artifactId: cleanForge.artifactId,
        decision: "activate",
      });
      expect(activated.status).toBe("active");

      // Website Pack RPC
      const site = await callRpc<WebsitePackEvaluateOutput>("m9EvaluateWebsitePack", {
        projectId: "proj-growth",
        draftBranch: "draft/landing-v1",
        desktopViewport: { widthPx: 1440, heightPx: 900, hasHorizontalOverflow: false },
        mobileViewport: { widthPx: 390, heightPx: 844, hasHorizontalOverflow: false },
      });
      expect(site.publishAllowed).toBe(true);

      // Social Pack RPC records topic and rejects repeat within 14 days
      const firstPost = await callRpc<SocialPackEvaluateOutput>("m9EvaluateSocialPack", {
        projectId: "proj-growth",
        platform: "threads",
        candidateTopic: "How Nocturnal Dreamer extracts editorial taste rules",
        candidateDraft: "Nocturnal Dreamer scans recent chats at 03:00.",
        candidateClaims: ["Nocturnal Dreamer scans recent chats"],
        productMapFacts: ["Nocturnal Dreamer scans recent BB chats and proposes morning digest items."],
      });
      expect(firstPost.publishAllowed).toBe(true);

      const repeatPost = await callRpc<SocialPackEvaluateOutput>("m9EvaluateSocialPack", {
        projectId: "proj-growth",
        platform: "threads",
        candidateTopic: "How Nocturnal Dreamer extracts editorial taste rules",
        candidateDraft: "Duplicate topic next day.",
      });
      expect(repeatPost.publishAllowed).toBe(false);
      expect(repeatPost.duplicateOfTopic).toContain("Nocturnal Dreamer");

      // Paid Ads circuit breaker auto-creates an open Human Unblock Card
      const ads = await callRpc<PaidAdsEvaluateOutput>("m9EvaluatePaidAdsPack", {
        projectId: "proj-growth",
        channel: "telegram_ads",
        campaignName: "Channel Promo",
        baselineBidUsd: 1,
        baselineDailySpendUsd: 20,
        proposedDailySpendUsd: 150,
        maxDailySpendCapUsd: 80,
        creatives: [
          { creativeId: "tg-1", impressions: 800, clicks: 45, spendUsd: 25, formFills: 8, crmQualifiedLeads: 5, proposedBidUsd: 1.5 },
        ],
      });
      expect(ads.verdict).toBe("circuit_breaker_tripped");

      const overviewBefore = await callRpc<M9OverviewOutput>("m9GetOverview", { projectId: "proj-growth" });
      expect(overviewBefore.openUnblockCards.length).toBe(1);
      expect(overviewBefore.recentSocialTopicsCount).toBe(1);
      expect(overviewBefore.totalEvaluations).toBe(4);

      // Resolve Human Unblock Card
      const resolvedCard = await callRpc<UnblockCardRecord>("m9ResolveUnblockCard", {
        cardId: overviewBefore.openUnblockCards[0]!.cardId,
        decision: "resolved",
        resolutionNote: "Raised cap manually in Telegram Ads.",
      });
      expect(resolvedCard.status).toBe("resolved");

      const overviewAfter = await callRpc<M9OverviewOutput>("m9GetOverview", { projectId: "proj-growth" });
      expect(overviewAfter.openUnblockCards.length).toBe(0);
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
