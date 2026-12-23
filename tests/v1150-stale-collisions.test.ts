import { describe, expect, it } from "vitest";
import { renderInFlightMarkdown } from "@/src/modules/pm-room";
import { DEFAULT_ORCHESTRATOR_SETTINGS, createPmRoomService, type PmRoomServiceOptions } from "@/src/modules/pm-room/server";

const PROJECT_ID = "proj-stale";
const SHARED_PATH = "src/checkout/cart.ts";
const brief = (briefId: string, extra: object = {}) => ({ briefId, handoffRunId: "run-" + briefId, targetPaths: [SHARED_PATH], workspaceRoot: "/workspace", ...extra });

/** Looks at SHARED_PATH while these proposals, runs and lines of IN-FLIGHT.md exist. */
async function collisions(params: { briefs?: object[]; atWork?: string[]; started?: string[]; markdownRunIds?: string[] }) {
  const inFlightMarkdown = renderInFlightMarkdown((params.markdownRunIds ?? []).map((runId) => ({
    runId, briefId: "brief-" + runId, title: "Old work", routeKind: "fix" as const, claimedPaths: [SHARED_PATH], updatedAt: 1,
  })), { projectId: PROJECT_ID, nowMs: 1 });
  let briefs = (params.briefs ?? []) as { briefId: string; startPending?: true }[];
  // Only the collaborators that groundProject reads are stubbed.
  const service = createPmRoomService({
    isAutonomousRun: (runId: string) => (params.started ?? []).includes(runId),
    listLiveRunFiles: () => (params.atWork ?? []).map((runId) => ({ runId, nodeId: "K1", ownsPaths: [SHARED_PATH] })),
    settingsService: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getCommonSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
    coreBridgeService: { getEnvCatalogSecret: async () => null },
    codeIntelRepo: { probeCodeIntel: async () => ({ repowiseAvailable: false, gitnexusAvailable: false }) },
    callHost: {
      inspectRepoGrounding: async () => ({
        canonicalWorkspaceRoot: "/workspace", section: { folder: "/workspace", top: null }, above: null, roadmapMarkdown: null, aiFactoryRoadmapMarkdown: null, ideasMarkdown: null, aiFactoryDescriptionMarkdown: null, aiFactoryArchitectureMarkdown: null, aiFactoryConfig: null, hasSourceFiles: true, hasPackageOrBuildManifest: true, productMapMarkdown: null, architectureMarkdown: null,
        inFlightMarkdown, adrFiles: [], detectedStacks: [], entryPoints: [], astGrepAvailable: false, inspectedFileCount: 1,
      }),
    },
    pmSqliteRepo: {
      listBriefs: () => briefs,
      setStartPending: (briefId: string) => { briefs = briefs.map((entry) => (entry.briefId === briefId ? { ...entry, startPending: undefined } as never : entry)); },
    },
  } as unknown as PmRoomServiceOptions);
  const report = await service.groundProject({
    projectId: PROJECT_ID, workspaceRoot: "/workspace", hostId: "host-stale", candidateTitle: "Cart change", candidateKeywords: [], candidatePaths: [SHARED_PATH],
  });
  return report.inFlightCollisions.map(({ runId }) => runId);
}

describe("a warning that somebody works on the same files", () => {
  it("comes from runs at work and from an approved proposal whose run is wanted and not there yet", async () => {
    expect(await collisions({ atWork: ["run-live"] })).toEqual(["run-live"]);
    expect(await collisions({ briefs: [brief("a", { startPending: true })] })).toEqual(["run-a"]);
  });

  it("does not come from a line of the notes, a proposal nobody has approved, or one whose run has begun or was given up", async () => {
    expect(await collisions({ markdownRunIds: ["run-old"] })).toEqual([]);
    expect(await collisions({ briefs: [brief("open", { handoffRunId: null }), brief("given-up")] })).toEqual([]);
    expect(await collisions({ briefs: [brief("a", { startPending: true })], started: ["run-a"] })).toEqual([]);
    // The file of another repository of the same project only has the same name.
    expect(await collisions({ briefs: [brief("a", { startPending: true, workspaceRoot: "/another" })] })).toEqual([]);
  });
});
