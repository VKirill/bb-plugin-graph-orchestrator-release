import { describe, expect, it } from "vitest";
import { setupNight } from "./fixtures/night-reviewer/one-lesson-night";

describe("a night whose place was given to another", () => {
  it("stores nothing more and leaves its own end and the new night alone", async () => {
    const { service, repo, state } = setupNight(3, {
      // The machine slept through the call: when the answer comes, a new night is running.
      onExtract: (nights, now, call) => {
        if (call > 1) return;
        nights.reclaimStaleRunningNight({ staleBefore: now + 1 });
        nights.beginNight({ nightId: "night-new", startedAt: now });
      },
    });
    const result = await service.runNight();
    expect(result).toMatchObject({ ok: false, reasonCode: "lease_lost", night: { status: "failed", error: expect.stringContaining("reclaimed") } });
    expect([repo.listLessons({ includeHidden: true }), repo.listRunReviewStates()]).toEqual([[], []]);
    expect(repo.getRunningNight()?.nightId).toBe("night-new");
    expect(state.extracts).toBe(1);
  });

  it("is refused by every write of the storage", () => {
    const { repo } = setupNight(0);
    const { nightId } = repo.beginNight();
    repo.finishNight({ nightId, status: "failed", error: "first end" });
    expect(() => repo.commitRunReview({ nightId, runId: "r", evidenceHash: "h" })).toThrow(/not running/);
    expect([repo.finishNight({ nightId }), repo.touchRunningNight(nightId)]).toEqual([null, false]);
    expect(repo.getNight(nightId)).toMatchObject({ status: "failed", error: "first end" });
  });
});
