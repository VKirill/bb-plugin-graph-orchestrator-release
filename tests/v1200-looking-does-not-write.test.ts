import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createCodeIntelRepo, createPmHostClientRepo, createPmRoomService, createPmSqliteRepo, createSettingsKvRepo, createSettingsService,
} from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";

it("a look at an empty project writes nothing, so the goal of the real setup stands", async () => {
  const [root, dataDir] = [mkdtempSync(path.join(os.tmpdir(), "go-")), mkdtempSync(path.join(os.tmpdir(), "go-"))];
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  try {
    const coreBridgeService = createCoreBridgeService(host.bb);
    const pmSqliteRepo = createPmSqliteRepo(host.bb);
    pmSqliteRepo.migrate();
    const service = createPmRoomService({ projectCardService: cardInMemory(),
      pmSqliteRepo, coreBridgeService,
      settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
      codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
      memoryHubService: { syncProjectWiki: async () => undefined } as never,
      callHost: createPmHostClientRepo(host.bb, { allowLocalHostFallback: true }),
      checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
      inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    });
    const place = { projectId: "proj-invented", workspaceRoot: root, hostId: "local" };
    // As the button "Изучить проект заново" asked for it until v1.17.0.
    await service.groundProject({ ...place, candidateTitle: "Repository grounding", seedWorldModel: true } as never).catch(() => undefined);
    await service.groundProject({ ...place, candidateTitle: "Repository grounding" });
    expect(readdirSync(root)).toEqual([]);
    const { notApplied } = await service.onboardProject({ ...place, primaryGoal: "Sell tickets." });
    expect(notApplied).toEqual([]);
    expect(readFileSync(path.join(root, ".orchestrator/wiki/PRODUCT-MAP.md"), "utf8")).toContain("Sell tickets.");
  } finally {
    await host.harness.lifecycle.dispose();
    for (const folder of [root, dataDir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
});
