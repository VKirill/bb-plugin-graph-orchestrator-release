import { expect, it } from "vitest";
import { setupNight } from "./fixtures/night-reviewer/one-lesson-night";

it("a night counts the runs without changes and lists only those that need somebody", async () => {
  const { service, state } = setupNight(5);
  expect((await service.runNight()).night).toMatchObject({ runsRead: 5, skipped: 0, skippedRuns: [] });
  state.runs = 6;
  expect((await service.runNight()).night).toMatchObject({ runsRead: 1, skipped: 5, skippedRuns: [] });
});
