import { describe, expect, it } from "vitest";
import type { DagRunStatus } from "@/src/contracts/dag-schemas";
import { renderInFlightMarkdown } from "@/src/modules/pm-room";
import {
  DEFAULT_ORCHESTRATOR_SETTINGS,
  createPmRoomService,
  type PmRoomServiceOptions,
} from "@/src/modules/pm-room/server";

const PROJECT_ID = "proj-stale";
const SHARED_PATH = "src/checkout/cart.ts";

interface FakeRun {
  runId: string;
  status: DagRunStatus;
  nodes: { nodeId: string; status: string; ownsPaths: string[] }[];
}

/** Grounds a candidate on SHARED_PATH against the given runs, locks and IN-FLIGHT.md entries. */
async function groundCollisions(params: {
  runs?: FakeRun[];
  lockRunIds?: string[];
  markdownRunIds?: string[];
}) {
  const runs = params.runs ?? [];
  const inFlightMarkdown = renderInFlightMarkdown(
    (params.markdownRunIds ?? []).map((runId) => ({
      runId,
      briefId: "brief-" + runId,
      title: "Old work",
      routeKind: "fix" as const,
      claimedPaths: [SHARED_PATH],
      updatedAt: 1,
    })),
    { projectId: PROJECT_ID, nowMs: 1 },
  );
  // Only the collaborators that groundProject reads are stubbed.
  const service = createPmRoomService({
    settingsService: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
    coreBridgeService: { getEnvCatalogSecret: async () => null },
    codeIntelRepo: {
      probeAndQueryCodeIntel: async () => ({ repowiseAvailable: false, gitnexusAvailable: false }),
    },
    callHost: {
      inspectRepoGrounding: async () => ({
        canonicalWorkspaceRoot: "/workspace",
        hasSourceFiles: true,
        hasPackageOrBuildManifest: true,
        productMapMarkdown: null,
        architectureMarkdown: null,
        inFlightMarkdown,
        adrFiles: [],
        detectedStacks: [],
        entryPoints: [],
        astGrepAvailable: false,
        inspectedFileCount: 1,
      }),
    },
    dagRunService: {
      listRuns: (filter?: { status?: DagRunStatus }) =>
        runs.filter((run) => filter?.status === undefined || run.status === filter.status),
      getRun: (runId: string) => {
        const run = runs.find((entry) => entry.runId === runId);
        return run === undefined ? null : { summary: { runId, status: run.status }, nodes: run.nodes };
      },
    },
    pmSqliteRepo: {
      listActiveInFlightLocks: () =>
        (params.lockRunIds ?? []).map((runId) => ({
          lockId: "lock-" + runId,
          runId,
          claimedPaths: [SHARED_PATH],
        })),
    },
  } as unknown as PmRoomServiceOptions);

  const report = await service.groundProject({
    projectId: PROJECT_ID,
    workspaceRoot: "/workspace",
    hostId: "host-stale",
    candidateTitle: "Cart change",
    candidateKeywords: [],
    candidatePaths: [SHARED_PATH],
    seedWorldModel: false,
  });
  return report.inFlightCollisions;
}

describe("stale entries do not give a collision warning", () => {
  it("ignores IN-FLIGHT.md entries", async () => {
    expect(await groundCollisions({ markdownRunIds: ["run-old"] })).toEqual([]);
  });

  it("ignores a lock whose run is finished or gone", async () => {
    const runs: FakeRun[] = (["completed", "failed", "cancelled"] as const).map((status) => ({
      runId: "run-" + status,
      status,
      nodes: [{ nodeId: "node-" + status, status: "authorized", ownsPaths: [SHARED_PATH] }],
    }));

    expect(await groundCollisions({
      runs,
      lockRunIds: ["run-completed", "run-failed", "run-cancelled", "run-gone"],
    })).toEqual([]);
  });

  it("keeps a lock of an active run", async () => {
    expect(await groundCollisions({
      runs: [{ runId: "run-live", status: "active", nodes: [] }],
      lockRunIds: ["run-live"],
    })).toEqual([{ runId: "run-live", nodeId: "lock-run-live", collidingPath: SHARED_PATH }]);
  });

  it("reports the open nodes of active DAG runs, not the closed ones", async () => {
    expect(await groundCollisions({
      runs: [
        { runId: "run-open", status: "active", nodes: [{ nodeId: "node-open", status: "prepared", ownsPaths: [SHARED_PATH] }] },
        { runId: "run-closed", status: "active", nodes: [{ nodeId: "node-closed", status: "file_closed", ownsPaths: [SHARED_PATH] }] },
      ],
      lockRunIds: ["run-open"],
      markdownRunIds: ["run-open"],
    })).toEqual([{ runId: "run-open", nodeId: "node-open", collidingPath: SHARED_PATH }]);
  });
});
