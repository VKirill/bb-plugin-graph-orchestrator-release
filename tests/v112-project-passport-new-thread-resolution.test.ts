import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import "@/src/modules/memory-hub/server";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
  PM_ROOM_MIGRATION_STATEMENTS,
  type PmHostCaller,
} from "@/src/modules/pm-room/server";
import type { InspectRepoGroundingHostOutput } from "@/src/contracts/pm-schemas";
import { extractComposerWorkspaceTarget } from "@/src/modules/pm-room/ui";
import { cardInMemory } from "./support/project-card";

function makeInspection(workspaceRoot: string, onboarded: boolean): InspectRepoGroundingHostOutput {
  return {
    canonicalWorkspaceRoot: workspaceRoot,
    section: { folder: workspaceRoot, top: null },
    above: null,
    hasSourceFiles: true,
    hasPackageOrBuildManifest: true,
    detectedStacks: ["nodejs", "typescript"],
    entryPoints: ["src/index.ts"],
    symbols: [],
    astGrepAvailable: false,
    inspectedFileCount: 12,
    productMapMarkdown: onboarded
      ? "# Product Map: FeedGen\n\n## Product Goal\n\nDeliver stable feed generation.\n"
      : null,
    architectureMarkdown: onboarded ? "# Architecture\n\n- Mode: brownfield\n" : null,
    inFlightMarkdown: null,
    adrFiles: [],
    roadmapMarkdown: onboarded ? "# Roadmap\n\n- [ ] M1 — Core\n" : null,
    ideasMarkdown: null,
    rulesMarkdown: null,
    aiFactoryRules: [],
    forOwner: null,
    architectureRulesText: null,
    hasAgentsFile: false,
    repositoriesInside: [],
    packageJsonRaw: JSON.stringify({ name: "feed-gen", scripts: { test: "vitest run" } }),
    aiFactoryDescriptionMarkdown: null,
    aiFactoryArchitectureMarkdown: null,
    aiFactoryRoadmapMarkdown: null, aiFactoryConfig: null,
  };
}

function createFakeBbApi(params: {
  db: Database.Database;
  environments: Array<Record<string, unknown>>;
  sections?: Array<Record<string, unknown>>;
}): {
  bb: BbPluginApi;
  kvStore: Map<string, unknown>;
  realtimeEvents: Array<{ channel: string; payload: unknown }>;
} {
  const kvStore = new Map<string, unknown>();
  const realtimeEvents: Array<{ channel: string; payload: unknown }> = [];
  const bb = {
    db: params.db,
    storage: {
      kv: {
        get: vi.fn(async (key: string) => kvStore.get(key)),
        set: vi.fn(async (key: string, value: unknown) => {
          kvStore.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          kvStore.delete(key);
        }),
        list: vi.fn(async (prefix?: string) =>
          [...kvStore.keys()].filter((key) => prefix === undefined || key.startsWith(prefix)),
        ),
      },
    },
    realtime: {
      publish: vi.fn((channel: string, payload: unknown) => {
        realtimeEvents.push({ channel, payload });
      }),
    },
    sdk: {
      environments: {
        list: vi.fn(async ({ projectId }: { projectId?: string }) =>
          params.environments.filter((env) => projectId === undefined || env["projectId"] === projectId),
        ),
        get: vi.fn(async ({ environmentId }: { environmentId: string }) =>
          params.environments.find((env) => env["id"] === environmentId) ?? null,
        ),
      },
      plugins: {
        callRpc: vi.fn(async ({ pluginId, method }: { pluginId: string; method: string }) => {
          if (pluginId === "project-folders" && method === "sections_list") {
            return { sections: params.sections ?? [] };
          }
          return null;
        }),
      },
    },
  } as unknown as BbPluginApi;

  return { bb, kvStore, realtimeEvents };
}

function createPmServiceFixture(params: {
  environments: Array<Record<string, unknown>>;
  sections?: Array<Record<string, unknown>>;
  onboardedRoots: ReadonlySet<string>;
}) {
  const db = new Database(":memory:");
  for (const sql of PM_ROOM_MIGRATION_STATEMENTS) {
    db.exec(sql);
  }
  const { bb, kvStore, realtimeEvents } = createFakeBbApi({
    db,
    environments: params.environments,
    sections: params.sections,
  });
  const coreBridgeService = createCoreBridgeService(bb);
  const pmSqliteRepo = createPmSqliteRepo(bb);
  const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
  const settingsService = createSettingsService({ settingsKvRepo, coreBridgeService });
  const onboardedRoots = new Set(params.onboardedRoots);

  const callHost: PmHostCaller = {
    locateSections: vi.fn(async ({ folders }) => ({ sections: folders.map((folder: string) => ({ folder, top: null })) })),
    findConnected: vi.fn(async () => ({ connected: [] })),
    inspectRepoGrounding: vi.fn(async (input) =>
      makeInspection(input.workspaceRoot, onboardedRoots.has(input.workspaceRoot)),
    ),
    inspectProjectRules: vi.fn(async () => {
      throw new Error("not part of this test");
    }),
    writePmPlanningArtifacts: vi.fn(async (input) => {
      onboardedRoots.add(input.workspaceRoot);
      return {
        ok: true,
        reasonCode: null,
        canonicalWorkspaceRoot: input.workspaceRoot,
        writtenFiles: input.files.map((file: { relPath: string }) => ({
          relPath: file.relPath,
          gitBlobSha1: "a".repeat(40),
          contentSha256: "b".repeat(64),
        })),
      };
    }),
    checkArtifactExistsOnHost: vi.fn(async () => false),
  };

  const pmRoomService = createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService,
    codeIntelRepo: { query: vi.fn(async () => ({ available: false, hits: [] })) } as never,
    memoryHubService: { syncProjectWiki: vi.fn(async () => undefined) } as never,
    coreBridgeService,
    callHost,
  });

  return { db, pmRoomService, kvStore, realtimeEvents, callHost };
}

describe("v1.1.2 New Thread project & section passport resolution", () => {
  it("resolves newest non-worktree environment on New Thread without threadId and distinguishes onboarded vs not onboarded", async () => {
    const fixture = createPmServiceFixture({
      environments: [
        {
          id: "env_old_ovh",
          projectId: "proj_px76zjk9kh",
          hostId: "host_ovh",
          path: "/home/ubuntu/apps/feed-gen",
          status: "ready",
          isWorktree: false,
          updatedAt: 1000,
        },
        {
          id: "env_feedgen_section",
          projectId: "proj_px76zjk9kh",
          hostId: "host_mac",
          path: "/Users/vechkasov/workspace/products/content-factory/feed-gen",
          status: "ready",
          isWorktree: false,
          environmentProviderId: "section",
          environmentProviderSelection: {
            machine: { type: "existing", hostId: "host_mac" },
            inputs: { folderId: "folder-feedgen" },
          },
          updatedAt: 5000,
        },
        {
          id: "env_tg_search",
          projectId: "proj_px76zjk9kh",
          hostId: "host_mac",
          path: "/Users/vechkasov/workspace/products/web-apps/tg-search",
          status: "ready",
          isWorktree: false,
          updatedAt: 3000,
        },
      ],
      onboardedRoots: new Set(["/Users/vechkasov/workspace/products/content-factory/feed-gen"]),
    });

    try {
      const feedgenPassport = await fixture.pmRoomService.getProjectPassport({
        projectId: "proj_px76zjk9kh",
      });
      expect(feedgenPassport.connected).toBe(true);
      expect(feedgenPassport.onboarded).toBe(true);
      expect(feedgenPassport.workspaceRoot).toBe("/Users/vechkasov/workspace/products/content-factory/feed-gen");

      const tgSearchPassport = await fixture.pmRoomService.getProjectPassport({
        projectId: "proj_px76zjk9kh",
        environmentId: "env_tg_search",
      });
      expect(tgSearchPassport.connected).toBe(true);
      expect(tgSearchPassport.onboarded).toBe(false);
      expect(tgSearchPassport.workspaceRoot).toBe("/Users/vechkasov/workspace/products/web-apps/tg-search");
    } finally {
      fixture.db.close();
    }
  });

  it("resolves sectionFolderId via environment selection or project-folders RPC without leaking sibling workspaces", async () => {
    const fixture = createPmServiceFixture({
      environments: [
        {
          id: "env_tg_search",
          projectId: "proj_px76zjk9kh",
          hostId: "host_mac",
          path: "/Users/vechkasov/workspace/products/web-apps/tg-search",
          status: "ready",
          isWorktree: false,
          updatedAt: 9000,
        },
      ],
      sections: [
        {
          id: "folder-feedgen",
          projectId: "proj_px76zjk9kh",
          parentId: null,
          name: "FeedGen",
          path: "/Users/vechkasov/workspace/products/content-factory/feed-gen",
          hostId: "host_mac",
          kind: "folder",
        },
      ],
      onboardedRoots: new Set(["/Users/vechkasov/workspace/products/content-factory/feed-gen"]),
    });

    try {
      const sectionPassport = await fixture.pmRoomService.getProjectPassport({
        projectId: "proj_px76zjk9kh",
        sectionFolderId: "folder-feedgen",
        hostId: "host_mac",
      });
      expect(sectionPassport.connected).toBe(true);
      expect(sectionPassport.onboarded).toBe(true);
      expect(sectionPassport.workspaceRoot).toBe("/Users/vechkasov/workspace/products/content-factory/feed-gen");

      const missingSection = await fixture.pmRoomService.getProjectPassport({
        projectId: "proj_px76zjk9kh",
        sectionFolderId: "folder-nonexistent",
      });
      expect(missingSection.connected).toBe(false);
      expect(missingSection.onboarded).toBe(false);
    } finally {
      fixture.db.close();
    }
  });

  it("caches onboarded workspace in KV and publishes realtime project-onboarded event", async () => {
    const fixture = createPmServiceFixture({
      environments: [],
      onboardedRoots: new Set(),
    });

    try {
      await fixture.pmRoomService.onboardProject({
        projectId: "proj_demo",
        workspaceRoot: "/tmp/demo-app",
        hostId: "host_mac",
        productTitle: "Demo App",
        primaryGoal: "Ship demo cleanly.",
      });

      expect(fixture.kvStore.get("pm_onboarded_workspace:proj_demo")).toMatchObject({
        workspaceRoot: "/tmp/demo-app",
        hostId: "host_mac",
      });
      expect(fixture.realtimeEvents).toContainEqual(
        expect.objectContaining({
          channel: "graph-orchestrator",
          payload: expect.objectContaining({
            kind: "project-onboarded",
            projectId: "proj_demo",
            workspaceRoot: "/tmp/demo-app",
          }),
        }),
      );

      const passport = await fixture.pmRoomService.getProjectPassport({
        projectId: "proj_demo",
      });
      expect(passport.connected).toBe(true);
      expect(passport.onboarded).toBe(true);
      expect(passport.workspaceRoot).toBe("/tmp/demo-app");
    } finally {
      fixture.db.close();
    }
  });

  it("extracts section folderId, project-checkout path, unmanaged host path, and reuse environmentId from composer selection", () => {
    const sectionTarget = extractComposerWorkspaceTarget({
      composer: {
        scope: { kind: "new-thread", projectId: "proj_old" },
        selection: {
          projectId: "proj_px76zjk9kh",
          environment: {
            type: "provider",
            environmentProviderId: "section",
            machine: { type: "existing", hostId: "host_mac" },
            inputs: { folderId: "13c8d4ce-b9ed-47c4-9a8d-dd7cf749f3ae" },
          },
        },
      },
      projectId: "proj_fallback",
      threadId: null,
    });
    expect(sectionTarget).toEqual({
      projectId: "proj_px76zjk9kh",
      threadId: null,
      environmentId: null,
      sectionFolderId: "13c8d4ce-b9ed-47c4-9a8d-dd7cf749f3ae",
      workspaceRoot: null,
      hostId: "host_mac",
    });

    const checkoutTarget = extractComposerWorkspaceTarget({
      composer: {
        scope: { kind: "new-thread", projectId: "proj_acpiaqf4wq" },
        selection: {
          projectId: "proj_acpiaqf4wq",
          environment: {
            type: "provider",
            environmentProviderId: "project-checkout",
            machine: { type: "existing", hostId: "host_mac" },
            inputs: { path: "/Users/vechkasov/workspace/products/ai-photo/selfystudio" },
          },
        },
      },
    });
    expect(checkoutTarget).toEqual({
      projectId: "proj_acpiaqf4wq",
      threadId: null,
      environmentId: null,
      sectionFolderId: null,
      workspaceRoot: "/Users/vechkasov/workspace/products/ai-photo/selfystudio",
      hostId: "host_mac",
    });

    const reuseTarget = extractComposerWorkspaceTarget({
      composer: {
        scope: { kind: "new-thread", projectId: "proj_px76zjk9kh" },
        selection: {
          environment: { type: "reuse", environmentId: "env_aw4db67u6t" },
        },
      },
    });
    expect(reuseTarget.environmentId).toBe("env_aw4db67u6t");
  });
});
