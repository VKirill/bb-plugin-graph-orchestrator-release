import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import type { MemoryEpisodeInput } from "@/src/contracts/memory-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createMemoryHubService, createMemorySqliteRepo, type MemoryHostCaller } from "@/src/modules/memory-hub/server";

const START = 1_800_000_000_000;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
  host.bb.storage.migrate(host.bb.storage.database(), [...ALL_MIGRATION_STATEMENTS]);
  return createMemoryHubService({
    memorySqliteRepo: createMemorySqliteRepo(host.bb), coreBridgeService: createCoreBridgeService(host.bb), callHost: {} as MemoryHostCaller,
  });
}

const episode = (episodeId: string, stackTags: string[], deadEnds: string[] = []): MemoryEpisodeInput => ({
  episodeId, projectId: "p", runId: "r", routeKind: "fix", outcome: "fail", stackTags, taskArchetype: "backend", failureSignature: null,
  summary: "Checkout failed", deadEnds, rawTracePtr: "t",
});

it("an episode is not changed afterwards, so its warnings always belong to it", () => {
  const service = setup();
  service.recordEpisode(episode("one", ["node"], ["Do not cache the price."]));
  expect(() => service.recordEpisode(episode("one", ["node"], []))).toThrow(/already recorded/);
  expect(service.listDeadEnds({ projectId: "p" }).map(({ hypothesis }) => hypothesis)).toEqual(["Do not cache the price."]);
  expect(service.searchMemory({ projectId: "p", query: "Checkout" }).episodes).toHaveLength(1);
});

it("a search for a stack finds its episode behind others", () => {
  const service = setup();
  for (let index = 0; index < 30; index += 1) service.recordEpisode({ ...episode("python-" + String(index), ["python"]), createdAt: START + index });
  service.recordEpisode({ ...episode("node", ["Node.js"]), createdAt: START - 1 });
  for (const query of ["Checkout", ""]) {
    const found = (stackTags: string[], limit: number) => service.searchMemory({ projectId: "p", query, stackTags, limit }).episodes.map(({ episodeId }) => episodeId);
    expect(found(["node.js"], 1)).toEqual(["node"]);
    expect(found(["python"], 4)).toHaveLength(4);
  }
});
