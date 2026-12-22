import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  evaluateHandoffAutoTriage,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
} from "@/src/modules/execution-pool/server";
import { buildDialogModeInstructions, buildProjectPassport } from "@/src/modules/pm-room";

function createTestDriver() {
  const db = new Database(":memory:");
  for (const sql of [
    ...HANDOFF_MIGRATION_STATEMENTS,
    ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
    ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  ]) {
    db.exec(sql);
  }
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  const handoffRepo = createHandoffSqliteRepo(bb);
  const spawned: Array<{ modelRole: string; title: string }> = [];
  let threadCounter = 0;

  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async (params) => {
        threadCounter += 1;
        spawned.push({
          modelRole: params.modelRole ?? params.role,
          title: params.title,
        });
        return {
          ok: true,
          role: params.role,
          threadId: `thr_triage_${String(threadCounter)}`,
          reused: false,
          policyEnforcement: "stock-advisory" as const,
          via: "stock-sqlite-key" as const,
          providerId: "antigravity-pool",
          model: "gemini-4-carbon",
          reasoningLevel: "high",
        };
      }),
    },
    coreBridgeService: {
      notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
      publishRealtime: vi.fn(),
    },
    getSettings: () => ({
      parallelResearchEnabled: true,
      slopFreeZones: ["src/payments/**", "src/auth/**"],
    }),
  });

  return { db, driver, spawned };
}

describe("v1.2.0 deterministic server-side auto-triage & tighten-only escalation", () => {
  it("keeps small localized 1-file bug fix on fast fix track without unnecessary ceremony", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix integer rounding in applyDiscount",
      goal: "Update applyDiscount in src/pricing.js so 50% of 2.03 rounds to 1.02 and add a unit test.",
      waveTasks: [
        {
          nodeId: "fix-pricing",
          title: "Fix discount rounding",
          prompt: "Round through integer cents in src/pricing.js.",
          waveIndex: 0,
          ownsPaths: ["src/pricing.js"],
          dependsOn: [],
        },
      ],
    });

    expect(decision.effectiveRouteKind).toBe("fix");
    expect(decision.effectiveWorkType).toBe("backend");
    expect(decision.upgraded).toBe(false);
    expect(decision.sizeTier).toBe("small");
    expect(decision.riskTier).toBe("low");
    expect(decision.designNeeded).toBe(false);
  });

  it("keeps a single-file UI spacing tweak on fix/frontend-design without triggering full redesign", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "frontend-design",
      title: "Tighten mobile card padding",
      goal: "Adjust gap and padding in src/components/PricingCard.tsx.",
      waveTasks: [
        {
          nodeId: "ui-spacing",
          title: "Fix card padding",
          prompt: "Adjust padding in PricingCard.tsx.",
          waveIndex: 0,
          ownsPaths: ["src/components/PricingCard.tsx"],
          dependsOn: [],
        },
      ],
    });

    expect(decision.effectiveRouteKind).toBe("fix");
    expect(decision.effectiveWorkType).toBe("frontend-design");
    expect(decision.designNeeded).toBe(false);
    expect(decision.upgraded).toBe(false);
  });

  it("keeps a two-file fix with a known cause short and adds a security reviewer for the billing file", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix feed sync across worker and api",
      goal: "Sync status diverges between src/modules/feeds/sync.ts and src/modules/billing/quota.ts.",
    });

    expect(decision.effectiveRouteKind).toBe("fix");
    expect(decision.effectiveParallelResearch).toBe(false);
    expect(decision.upgraded).toBe(false);
    expect(decision.signals.touchedModuleCount).toBe(2);
    expect(decision.riskTier).toBe("high");
    expect(decision.reasons.join(" ")).toContain("security reviewer");
  });

  it("auto-escalates Russian unknown-root-cause bug report from fix to feature + 3-ray research", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Разобраться с загрузкой картинок",
      goal: "Непонятно почему иногда падает загрузка файлов 2.3 МБ на проде.",
    });

    expect(decision.effectiveRouteKind).toBe("feature");
    expect(decision.effectiveParallelResearch).toBe(true);
    expect(decision.upgraded).toBe(true);
    expect(decision.signals.rootCauseUncertain).toBe(true);
  });

  it("auto-escalates UI redesign requested as fix to feature/frontend-design with designNeeded=true", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Сделай редизайн экрана тарифов",
      goal: "Перерисовать карточку подписок и новый экран оплаты на мобильном.",
    });

    expect(decision.effectiveRouteKind).toBe("feature");
    expect(decision.effectiveWorkType).toBe("frontend-design");
    expect(decision.designNeeded).toBe(true);
    expect(decision.upgraded).toBe(true);
  });

  it("auto-classifies backend tasks owning only UI files to frontend-design and escalates docs with code paths to feature", () => {
    const uiOnly = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix button color",
      goal: "Update hover contrast.",
      waveTasks: [
        {
          nodeId: "btn",
          title: "Button CSS",
          prompt: "Update app.css.",
          waveIndex: 0,
          ownsPaths: ["src/styles/app.css"],
          dependsOn: [],
        },
      ],
    });
    expect(uiOnly.effectiveWorkType).toBe("frontend-design");
    expect(uiOnly.effectiveRouteKind).toBe("fix");
    expect(uiOnly.upgraded).toBe(true);

    const docsWithCode = evaluateHandoffAutoTriage({
      requestedRouteKind: "docs",
      requestedWorkType: "research-docs",
      title: "Update docs and helper",
      goal: "Update README and src/helper.ts.",
      waveTasks: [
        {
          nodeId: "doc-code",
          title: "Mixed edit",
          prompt: "Edit README.md and src/helper.ts.",
          waveIndex: 0,
          ownsPaths: ["README.md", "src/helper.ts"],
          dependsOn: [],
        },
      ],
    });
    expect(docsWithCode.effectiveRouteKind).toBe("feature");
    expect(docsWithCode.upgraded).toBe(true);
  });

  it("leaves research and content-post routes untouched", () => {
    const contentDecision = evaluateHandoffAutoTriage({
      requestedRouteKind: "docs",
      requestedWorkType: "content-post",
      title: "Пост про тарифы и редизайн",
      goal: "Напиши живой пост для Threads про запуск подписок и редизайн.",
    });
    expect(contentDecision.effectiveRouteKind).toBe("docs");
    expect(contentDecision.effectiveWorkType).toBe("content-post");
    expect(contentDecision.upgraded).toBe(false);

    const researchDecision = evaluateHandoffAutoTriage({
      requestedRouteKind: "research",
      requestedWorkType: "research-docs",
      title: "Audit payments and migrations",
      goal: "Investigate why billing webhooks drop across src/payments/a.ts and src/auth/b.ts.",
    });
    expect(researchDecision.effectiveRouteKind).toBe("research");
    expect(researchDecision.effectiveParallelResearch).toBe(true);
    expect(researchDecision.upgraded).toBe(false);
  });

  it("wires auto-triage inside handoffDriverService.startPipeline and spawns one research pass when the cause of a fix is unknown", async () => {
    const { db, driver, spawned } = createTestDriver();
    try {
      const started = await driver.startPipeline({
        runId: "run_v120_auto_escalated_payments",
        projectId: "proj_feedgen",
        routeKind: "fix",
        workType: "backend",
        title: "Починить оплату CloudPayments и подписки",
        goal: "Непонятно почему ломается вебхук в src/payments/webhook.ts и ломает статус в src/subscriptions/state.ts",
      });

      expect(started.ok).toBe(true);
      expect(started.triage?.upgraded).toBe(true);
      expect(started.triage?.effectiveRouteKind).toBe("feature");
      expect(started.triage?.riskTier).toBe("high");
      expect(started.pipeline?.routeKind).toBe("feature");
      expect(started.pipeline?.stage).toBe("research_fanout");
      expect(started.pipeline?.parallelResearchEnabled).toBe(true);
      expect(spawned.map((s) => s.modelRole)).toEqual(["research-arch"]);
    } finally {
      db.close();
    }
  });

  it("exposes the autonomous triage decision matrix in AI-PM dialog instructions", () => {
    const instructions = buildDialogModeInstructions({
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
      dialogMode: "standard",
      grillMeEnabled: false,
      ideasEnabled: false,
    });
    expect(instructions).toContain("NEVER make the owner manually ask for research or planning");
    expect(instructions).toContain("the server automatically enforces this floor and upgrades fix -> feature");
  });

  it("extracts real architectureSummary instead of duplicating Primary Goal from ARCHITECTURE.md", () => {
    const passport = buildProjectPassport({
      projectId: "proj_selfystudio",
      connected: true,
      mode: "brownfield",
      workspaceRoot: "/tmp/selfystudio",
      hostId: "host_mac",
      productMapMarkdown: "# Product Map: SelfyStudio\n\n## Product Goal\n\nGrow organic and paid traffic.\n",
      architectureMarkdown: [
        "# Architecture: SelfyStudio",
        "",
        "## Primary Goal",
        "",
        "Grow organic and paid traffic.",
        "",
        "## Target Architecture & Strangler Fig Migration Rules",
        "",
        "Target architecture: **Keep Existing** (`keep-existing`).",
      ].join("\n"),
    });

    expect(passport.productSummary).toBe("Grow organic and paid traffic.");
    expect(passport.architectureSummary).toContain("Keep Existing");
    expect(passport.architectureSummary).not.toBe(passport.productSummary);
  });
});
