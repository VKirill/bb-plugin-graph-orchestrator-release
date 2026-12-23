import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import {
  RESEARCH_FANOUT_RAYS,
  initialHandoffStageForRoute,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { parseResilientOrchestratorSettings } from "@/src/modules/pm-room/server";

function createInMemoryBb(db: Database.Database): BbPluginApi {
  return {
    pluginId: "graph-orchestrator",
    storage: {
      database: () => db,
      migrate: (target: unknown, statements: readonly string[]) => {
        const database = target as Database.Database;
        database.exec(
          "CREATE TABLE IF NOT EXISTS _bb_migrations (idx INTEGER PRIMARY KEY, sql_text TEXT NOT NULL)",
        );
        const applied = new Set(
          (database.prepare("SELECT idx FROM _bb_migrations").all() as Array<{ idx: number }>).map(
            (row) => row.idx,
          ),
        );
        for (let idx = 0; idx < statements.length; idx += 1) {
          if (applied.has(idx)) {
            continue;
          }
          database.exec(statements[idx]!);
          database
            .prepare("INSERT INTO _bb_migrations (idx, sql_text) VALUES (?, ?)")
            .run(idx, statements[idx]!);
        }
      },
    },
    realtime: { publish: vi.fn() },
    sdk: {},
  } as unknown as BbPluginApi;
}

describe("v1.1.0 3-ray parallel research fan-out (research-arch, research-patterns, research-deps)", () => {
  it("routes research and feature to research_fanout only when parallelResearchEnabled is true", () => {
    expect(initialHandoffStageForRoute("research", "research-docs", true)).toBe("research_fanout");
    expect(initialHandoffStageForRoute("feature", "backend", true)).toBe("research_fanout");
    expect(initialHandoffStageForRoute("fix", "backend", true)).toBe("wave_exec");
    expect(initialHandoffStageForRoute("feature", "content-post", true)).toBe("content_draft");
    expect(initialHandoffStageForRoute("research", "research-docs", false)).toBe("wave_exec");
    expect(initialHandoffStageForRoute("feature", "backend", false)).toBe("spec_architect");

    const defaults = parseResilientOrchestratorSettings({});
    expect(defaults.parallelResearchEnabled).toBe(true);
    expect(Object.keys(defaults.roleModels)).toEqual(
      expect.arrayContaining(["research-arch", "research-patterns", "research-deps"]),
    );
  });

  it("spawns all 3 specialized researchers in parallel, feeds findings to synthesis, and tolerates 1 failed ray", async () => {
    const db = new Database(":memory:");
    const bb = createInMemoryBb(db);
    bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);
    const repo = createHandoffSqliteRepo(bb);

    const spawned: Array<{ threadId: string; role: string; modelRole: string; prompt: string }> = [];
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async (args: { role: string; modelRole?: string; prompt: string }) => {
          const threadId = "thr_res_" + String(spawned.length + 1);
          spawned.push({
            threadId,
            role: args.role,
            modelRole: args.modelRole ?? args.role,
            prompt: args.prompt,
          });
          return {
            threadId,
            reused: false,
            providerId: "test-provider",
            model: "test-model-" + String(spawned.length),
          };
        }),
      },
      coreBridgeService: {
        notifyThread: vi.fn().mockResolvedValue(undefined),
        publishRealtime: vi.fn(),
      },
      getSettings: () => ({
        slopFreeZones: [],
        parallelResearchEnabled: true,
        parentChatNotifications: "errors-and-human",
      }),
    });

    const started = await driver.startPipeline({
      runId: "run_v110_three_ray_research",
      projectId: "proj_v110",
      routeKind: "research",
      workType: "research-docs",
      title: "3-ray architecture audit",
      goal: "Analyze pricing module architecture, patterns, and risks",
      pilotFirstRequired: false,
    });
    expect(started.ok).toBe(true);
    expect(started.pipeline?.stage).toBe("research_fanout");
    expect(started.pipeline?.parallelResearchEnabled).toBe(true);

    // Must immediately spawn all 3 directional read-only researchers in parallel.
    expect(spawned).toHaveLength(3);
    expect(spawned.map((s) => s.modelRole)).toEqual([...RESEARCH_FANOUT_RAYS]);
    expect(spawned.every((s) => s.role === "research-readonly")).toBe(true);
    expect(spawned[0]!.prompt).toContain("research-arch");
    expect(spawned[1]!.prompt).toContain("research-patterns");
    expect(spawned[2]!.prompt).toContain("research-deps");

    // Ray 1 passes with rich findings.
    await driver.handleThreadIdle({
      threadId: spawned[0]!.threadId,
      lastAssistantText: "ARCH_FINDING: src/pricing.js exports 4 pure functions.\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Arch mapped.\nHANDOFF_BLOCKERS: []",
    });
    expect(driver.getStatus({ runId: "run_v110_three_ray_research" }).pipeline?.stage).toBe("research_fanout");

    // Ray 2 fails -> pipeline stays resilient and waits for Ray 3!
    await driver.handleThreadFailed({
      threadId: spawned[1]!.threadId,
      error: "transient timeout on ray 2",
    });
    expect(driver.getStatus({ runId: "run_v110_three_ray_research" }).pipeline?.status).toBe("running");
    expect(spawned).toHaveLength(3);

    // Ray 3 passes -> transitions to wave_exec synthesis receiving findings from Ray 1 & Ray 3!
    await driver.handleThreadIdle({
      threadId: spawned[2]!.threadId,
      lastAssistantText: "DEPS_FINDING: zero runtime dependencies, node:test runner.\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Deps mapped.\nHANDOFF_BLOCKERS: []",
    });
    expect(driver.getStatus({ runId: "run_v110_three_ray_research" }).pipeline?.stage).toBe("wave_exec");
    expect(spawned).toHaveLength(4);
    expect(spawned[3]!.modelRole).toBe("pm-readonly");
    expect(spawned[3]!.prompt).toContain("ARCH_FINDING");
    expect(spawned[3]!.prompt).toContain("DEPS_FINDING");

    // Synthesis completes -> pipeline done!
    await driver.handleThreadIdle({
      threadId: spawned[3]!.threadId,
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Synthesized all research findings.\nHANDOFF_BLOCKERS: []",
    });
    expect(driver.getStatus({ runId: "run_v110_three_ray_research" }).pipeline?.status).toBe("completed");
    db.close();
  });

  it("hands 3-ray research reports directly into spec_architect on feature pipelines", async () => {
    const db = new Database(":memory:");
    const bb = createInMemoryBb(db);
    bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);
    const repo = createHandoffSqliteRepo(bb);

    const spawned: Array<{ threadId: string; role: string; modelRole: string; prompt: string }> = [];
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async (args: { role: string; modelRole?: string; prompt: string }) => {
          const threadId = "thr_feat_" + String(spawned.length + 1);
          spawned.push({
            threadId,
            role: args.role,
            modelRole: args.modelRole ?? args.role,
            prompt: args.prompt,
          });
          return { threadId, reused: false, providerId: "p", model: "m" };
        }),
      },
      coreBridgeService: {
        notifyThread: vi.fn().mockResolvedValue(undefined),
        publishRealtime: vi.fn(),
      },
      getSettings: () => ({ slopFreeZones: [], parallelResearchEnabled: true }),
    });

    await driver.startPipeline({
      runId: "run_v110_feature_three_ray",
      projectId: "proj_v110",
      routeKind: "feature",
      workType: "backend",
      title: "Add invoice subtotal",
      goal: "Add calculateSubtotal with exact cent rounding",
      // Three passes on a code task are the caller's explicit choice since v1.11.0.
      parallelResearchEnabled: true,
    });
    expect(spawned.map((s) => s.modelRole)).toEqual([...RESEARCH_FANOUT_RAYS]);

    for (const [idx, s] of spawned.slice(0, 3).entries()) {
      await driver.handleThreadIdle({
        threadId: s.threadId,
        lastAssistantText: `RAY_${idx + 1}_DATA: verified insight ${idx + 1}\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: ok\nHANDOFF_BLOCKERS: []`,
      });
    }

    const status = driver.getStatus({ runId: "run_v110_feature_three_ray" });
    expect(status.pipeline?.stage).toBe("spec_architect");
    expect(spawned).toHaveLength(4);
    expect(spawned[3]!.modelRole).toBe("spec-architect");
    expect(spawned[3]!.prompt).toContain("RAY_1_DATA");
    expect(spawned[3]!.prompt).toContain("RAY_2_DATA");
    expect(spawned[3]!.prompt).toContain("RAY_3_DATA");
    db.close();
  });
});
