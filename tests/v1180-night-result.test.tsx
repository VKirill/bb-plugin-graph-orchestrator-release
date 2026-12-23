// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { NightReviewNightSummary } from "@/src/contracts/night-reviewer-schemas";
import { NightResult } from "@/src/modules/night-reviewer/ui";

afterEach(cleanup);

const night: NightReviewNightSummary = {
  nightId: "n", status: "completed", startedAt: 1000, completedAt: 2000, model: "m", runsRead: 1, newLessons: 0, repeats: 0, skipped: 5,
  skippedRuns: [{ runId: "r", reason: "run is running; waiting for a terminal state" }], dryRun: false, error: null, skipReason: null,
};
const text = (skipped: Partial<NightReviewNightSummary>) => render(<NightResult night={{ ...night, ...skipped }} />).container.textContent;

it("says how many runs had no changes, counted in a new night and listed in an old one", () => {
  expect(text({})).toContain("Запуск ещё идёт (1) · Нет изменений с прошлого разбора (4)");
  expect(text({ skipped: 2, skippedRuns: ["a", "b"].map((runId) => ({ runId, reason: "unchanged evidence" })) })).toContain("Нет изменений с прошлого разбора (2)");
  expect(text({ skipped: 1 })).not.toContain("Нет изменений");
});
