import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import {
  buildConventionalCommitMessage,
  buildFeatureBranchName,
  shouldAutoCleanupWorktreeAfterDelivery,
  shouldIsolateWorktree,
} from "@/src/modules/execution-pool";
import { createGitDeliveryService } from "@/src/modules/execution-pool/server";
import {
  DEFAULT_GIT_DELIVERY_SETTINGS,
  DEFAULT_ORCHESTRATOR_SETTINGS,
  parseResilientOrchestratorSettings,
} from "@/src/modules/pm-room/server";

function buildPipeline(overrides?: Partial<HandoffPipelineRecord>): HandoffPipelineRecord {
  return {
    pipelineId: "pipe_v090",
    runId: "run_v090_feature",
    projectId: "proj_demo",
    environmentId: "env_wt_1",
    workspaceRoot: "/tmp/wt",
    hostId: "host_mac",
    parentThreadId: "thr_parent",
    routeKind: "feature",
    workType: "backend",
    title: "Add coupon validator",
    goal: "Add coupon validator with tests and merge cleanly to main",
    status: "running",
    stage: "merge_judge",
    qualityLoopMode: "blockers-only",
    fixRound: 0,
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

describe("v0.9.0 Git/GitHub delivery policy, native BB worktree isolation, and auto-cleanup", () => {
  it("parses resilient gitDelivery defaults and preserves custom delivery settings", () => {
    const defaults = parseResilientOrchestratorSettings({});
    expect(defaults.gitDelivery).toEqual(DEFAULT_GIT_DELIVERY_SETTINGS);
    expect(DEFAULT_ORCHESTRATOR_SETTINGS.gitDelivery?.autoCleanupWorktree).toBe(true);

    const custom = parseResilientOrchestratorSettings({
      gitDelivery: {
        worktreeIsolation: "managed-worktree",
        branchStrategy: "feature-branch",
        branchPrefix: "go/",
        baseBranch: "main",
        autoCommit: true,
        deliveryTarget: "merge-to-main-and-push",
        prAutoComment: false,
        prDraft: true,
        autoCleanupWorktree: true,
        deleteBranchAfterMerge: true,
      },
    });
    expect(custom.gitDelivery?.branchPrefix).toBe("go/");
    expect(custom.gitDelivery?.deliveryTarget).toBe("merge-to-main-and-push");
    expect(custom.gitDelivery?.prAutoComment).toBe(false);
    expect(custom.gitDelivery?.prDraft).toBe(true);
  });

  it("builds safe ASCII branch names, conventional commits, and protects unpushed local worktrees", () => {
    expect(buildFeatureBranchName("feat/", "feature", "Add a 20% discount", "run_abc123456")).toBe("feat/add-a-20-discount-123456");
    // Two parts of one plan: of their titles nothing is left in ASCII, and their names end alike.
    const [timer, rating] = ["Страничка с таймером: 25 минут", "Оценка — 25 звёзд"].map((title, index) =>
      buildFeatureBranchName("feat/", "feature", title, ["shop-20261223-p1-landing-1", "shop-20261223-p2-rating-1"][index]!));
    expect([timer, rating]).toEqual(["feat/shop-20261223-p1-landing-1", "feat/shop-20261223-p2-rating-1"]);
    expect(buildFeatureBranchName("fix/", "fix", "Починить корзину", "корзина")).toMatch(/^fix\/run-[0-9a-f]{8}$/);
    expect(buildFeatureBranchName("fix/", "fix", "Починить корзину", "корзина-2")).toMatch(/^fix\/2-[0-9a-f]{8}$/);
    expect(buildFeatureBranchName("feat/", "feature", "Ж", "Run ".repeat(40))).toMatch(/^feat\/[a-z0-9]+(?:-[a-z0-9]+)+$/);
    expect(buildConventionalCommitMessage("fix", "Fix rounding bug", "run_1")).toContain("fix(orchestrator): Fix rounding bug");

    expect(shouldIsolateWorktree("feature", "backend", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(true);
    expect(shouldIsolateWorktree("research", "research-docs", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(false);
    expect(shouldIsolateWorktree("docs", "content-post", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(false);

    // Safety guard: commit-only (not pushed, not merged) must NOT destroy the worktree.
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: false,
        mergedToBase: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: false,
        mergedToBase: true,
      }),
    ).toBe(true);
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: true,
        mergedToBase: false,
      }),
    ).toBe(true);
  });
});
