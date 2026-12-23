import { describe, expect, it } from "vitest";
import { check } from "@/src/modules/night-reviewer";
import { lesson, setupNight } from "./fixtures/night-reviewer/one-lesson-night";

describe("a checker that changes the rule", () => {
  const stored = async (fix: object) => {
    const { service, repo } = setupNight(1, { fix });
    await service.runNight();
    return repo.listLessons()[0];
  };
  const rule = "Accept an order only when it has a price.";

  it("loses the prevention that belonged to the old rule unless it writes one", async () => {
    expect(await stored({ rule })).toMatchObject({ rule, prevention: null });
    expect(await stored({ rule, prevention: { stage: "structure", how: "Refuse an order without a price." } })).toMatchObject({ prevention: { how: "Refuse an order without a price." } });
    expect(await stored({ title: "Take no order without a price" })).toMatchObject({ prevention: lesson.prevention });
  });

  it("is told to write it", () => {
    expect(check).toMatch(/change "rule"[^.]*"prevention"/);
  });
});
