import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type RemoveRunWorkspaceHostInput, runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import {
  createGitDeliveryService, createHandoffDriverService, createRunWorkspaceService, type GitDeliveryServiceDeps, type RunWorkspaceServiceDeps,
} from "@/src/modules/execution-pool/server";
import { removeRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { driverWithAgents } from "./fixtures/driver";
import { cleanUpAfterEach, makeRun } from "./support/delivery-run";

cleanUpAfterEach();

const URL = "https://github.com/invented/shop/pull/7";
const SETTINGS = { ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "open-pr" as const, prAutoComment: false, autoCleanupWorktree: true };
type Moment = "the machine takes the folder away" | "BB forgets the folder";

/** One life of the hub: its services over the same database, the same project and the same machine. */
function lifeOfTheHub(run: Awaited<ReturnType<typeof makeRun>>, repo: () => ReturnType<typeof driverWithAgents>["repo"], stopsWhile: Moment | null) {
  const seen = { pullRequests: 0, forgotten: 0, hasStopped: false };
  /** Whoever asked for this never hears of it: the hub is gone by then. What was asked for happens all the same. */
  const answer = <T>(moment: Moment, value: T): Promise<T> => {
    if (stopsWhile !== moment) return Promise.resolve(value);
    seen.hasStopped = true;
    return new Promise(() => undefined);
  };
  const workspaces = createRunWorkspaceService({
    hostCaller: { ...run.caller, removeRunWorkspace: async (input: RemoveRunWorkspaceHostInput) => answer("the machine takes the folder away", await removeRunWorkspaceOnHost(input)) },
    coreBridgeService: { disconnectWorkingCopy: () => { seen.forgotten += 1; return answer("BB forgets the folder", { ok: true, error: null }); } },
    getGitDeliverySettings: () => SETTINGS, listRunsWithCopy: () => [],
    markRunWorkspaceRemoved: (id: string) => repo().markRunWorkspaceRemoved(id), storeReadingCopy: () => undefined,
  } as unknown as RunWorkspaceServiceDeps);
  const delivery = createGitDeliveryService({
    coreBridgeService: {}, getGitDeliverySettings: () => SETTINGS, releaseRunWorkspace: (pipeline) => workspaces.release(pipeline),
    hostCaller: {
      ...run.caller,
      runZeroLeakWorker: (input, route) => {
        if (input.argv[0] !== "gh") return run.caller.runZeroLeakWorker(input, route);
        seen.pullRequests += 1;
        return Promise.resolve({ launched: true, exitCode: 0, timedOut: false, durationMs: 1, exposedEnvKeys: [], stdoutSnippet: URL, stderrSnippet: "" });
      },
    },
  } satisfies GitDeliveryServiceDeps);
  return {
    seen,
    deps: {
      deliverAndCleanup: (input: Parameters<typeof delivery.deliverAndCleanup>[0]) => delivery.deliverAndCleanup(input),
      releaseRunWorkspace: workspaces.release,
      findUncheckedFiles: async () => { if (!existsSync(run.workspace)) throw new Error("ENOENT"); return []; },
    },
  };
}

it.each<[string, Moment, boolean]>([
  ["the owner said yes", "the machine takes the folder away", true],
  ["the owner said yes", "BB forgets the folder", true],
  ["nobody was asked", "the machine takes the folder away", false],
])("work that was delivered ends when the hub is back, %s and the hub stopped while %s", async (_who, stopsWhile, needsYes) => {
  const run = await makeRun({ startBranch: "main" });
  writeFileSync(join(run.workspace, "b.txt"), "work\n");
  const first = lifeOfTheHub(run, () => env.repo, stopsWhile);
  const env: ReturnType<typeof driverWithAgents> = driverWithAgents({
    ...first.deps,
    getSettings: async () => ({ slopFreeZones: [], allowGreenAutoAdvance: !needsYes }),
    prepareRunWorkspace: async () => ({
      kind: "ready", own: { environmentId: "env-copy", workspacePath: run.workspace, hostId: "local" },
      runWorkspace: runWorkspaceSchema.parse({ ...run.pipeline().runWorkspace, delivery: { settings: SETTINGS, defaultBranch: "main" } }),
    }),
  });
  await env.start({ workspaceRoot: run.root, hostId: "local" });
  await env.handIn("wave_exec:w0:main");
  void env.handIn("review_fanout:r0:code-critic", { findings: [] });
  if (needsYes) {
    await vi.waitFor(() => expect(env.pipeline().status).toBe("awaiting_human"));
    void env.driver.pauseOrResume({ runId: env.pipeline().runId, action: "advance" });
  }
  await vi.waitFor(() => expect(first.seen.hasStopped).toBe(true), { timeout: 20_000 });
  expect([existsSync(run.workspace), first.seen.pullRequests]).toEqual([false, 1]);

  const second = lifeOfTheHub(run, () => env.repo, null);
  const notices: string[] = [];
  const again = createHandoffDriverService({
    ...second.deps, handoffRepo: env.repo, executionPoolService: {} as never,
    coreBridgeService: { notifyThread: async ({ body }: { body: string }) => { notices.push(body); return { delivered: true }; }, publishRealtime: () => undefined } as never,
  });
  await again.reconcileRunningPipelines();
  expect(env.pipeline()).toMatchObject({ status: "completed", ownerNeed: null, humanStopReason: null });
  // The owner has the button, the agent of the chat knows what waits for it, and nothing went out twice.
  expect(again.listPipelines({ waitsForRelease: true }).map(({ pullRequest }) => pullRequest?.url)).toEqual([URL]);
  expect(notices).toEqual([expect.stringContaining(URL)]);
  expect(second.seen.pullRequests).toBe(0);
  // What was begun is ended: BB keeps no folder that is gone.
  expect([second.seen.forgotten, env.pipeline().runWorkspace?.removedAt ?? null]).toEqual([1, expect.any(Number)]);
  env.close();
});
