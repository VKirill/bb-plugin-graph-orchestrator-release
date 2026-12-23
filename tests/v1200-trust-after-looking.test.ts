import { afterEach, describe, expect, it } from "vitest";
import type { LivePageAnswer } from "@/src/contracts/run-workspace-schemas";
import { LIVE_CHECK_WINDOW_MS, trustAfterLooking } from "@/src/modules/execution-pool";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";
import { sectionAt } from "./fixtures/sections";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const LIVE = { look: "Open the price page: it says 990.", page: { url: "https://shop.invalid/price", expect: "990 a month" } };
type Look = LivePageAnswer["result"];

/** A run that passed everything, with what its page showed before the delivery and after it. */
async function delivered(looks: { before: Look; after: Look; merged?: boolean; live?: Partial<typeof LIVE> & { look: string } }) {
  let isDelivered = false;
  const env = driverWithAgents({
    deliverAndCleanup: () => {
      isDelivered = true;
      return Promise.resolve({ ...RECEIPT, mergedToBase: looks.merged !== false });
    },
    readLivePage: () => Promise.resolve({ result: isDelivered ? looks.after : looks.before, status: 200, detail: "invented" }),
  });
  cleanups.push(env.close);
  await env.start({
    routeKind: "feature",
    waveTasks: [{ nodeId: "K1", title: "K1", prompt: "Do it", waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [], live: looks.live ?? LIVE }],
  });
  const { pipelineId } = env.pipeline();
  // Only the end of the run matters here.
  env.db.prepare("DELETE FROM handoff_stage_threads WHERE pipeline_id = ?").run(pipelineId);
  env.repo.insertStageThreadSync({ pipelineId, stage: "merge_judge", stageKey: "merge_judge:r0", threadId: "thr-judge", role: "critic", modelRole: "merge-judge" });
  env.repo.insertStageThreadSync({ pipelineId, stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host-checks", role: "host", modelRole: "checks" });
  env.repo.completeStageThread({ threadId: "host-checks", status: "completed", verdict: "pass", summary: "STAGE0 check=test exit=0" });
  env.repo.updatePipelineState({ pipelineId, stage: "merge_judge" });
  await env.handIn("merge_judge:r0", { lane: "green" });
  expect(env.pipeline().status).toBe("completed");
  env.pass(LIVE_CHECK_WINDOW_MS);
  await env.driver.reconcileRunningPipelines();
  return {
    states: env.pipeline().liveChecks?.map(({ state }) => state),
    trust: env.ledger.getTrackRecord(sectionAt("/work/project", "proj"), "backend", env.pipeline().riskTier!),
  };
}

describe("trust after the look at the running product", () => {
  it("neither grows nor shrinks when nobody could judge the page of merged work", async () => {
    for (const looks of [{ before: "absent", after: "unknown" }, { before: "unknown", after: "shown" }] as const) {
      expect(await delivered(looks)).toEqual({ states: ["for_owner"], trust: null });
    }
  });

  it("grows as before for what was seen, for a pull request and where only a person can look", async () => {
    expect((await delivered({ before: "absent", after: "shown" })).trust?.cleanStreak).toBe(1);
    expect((await delivered({ before: "absent", after: "absent", merged: false })).trust?.cleanStreak).toBe(1);
    expect((await delivered({ before: "absent", after: "absent", live: { look: LIVE.look } })).trust?.cleanStreak).toBe(1);
  });

  it("is lost by one page that does not show the change, whatever the others say", () => {
    const check = (state: "seen" | "not_seen" | "for_owner" | "waiting") => ({ nodeId: "K", ...LIVE, state, note: null });
    expect(trustAfterLooking([check("for_owner"), check("not_seen")], true)).toBe("failed");
    expect(trustAfterLooking([check("seen"), check("for_owner")], true)).toBeNull();
    expect(trustAfterLooking([check("not_seen"), check("waiting")], true)).toBeNull();
    expect(trustAfterLooking([], true)).toBe("completed");
  });
});
