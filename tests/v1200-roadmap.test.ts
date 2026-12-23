import { describe, expect, it } from "vitest";
import { appendRoadmapMilestoneMarkdown, parseRoadmapMilestones } from "@/src/modules/pm-room";

const shown = (markdown: string): string[] => parseRoadmapMilestones(markdown).map(({ id, title, status }) => id + " " + title + " " + status);

describe("the milestones of a roadmap", () => {
  it("are only the top rows of their section; what stands below one is its steps", () => {
    expect(shown("## Milestones\n\n- [ ] **M1: Shop**\n  - [x] Cart\n\t- [ ] M9: Pay\n- [x] **M2: Help**\n\n## Later\n\n- [ ] Something else\n"))
      .toEqual(["M1 Shop pending", "M2 Help done"]);
    // A list that is moved in as a whole has its own top.
    expect(shown("## Milestones\n\n  - [ ] Shop\n    - [ ] Cart\n  - [ ] Help\n")).toEqual(["M1 Shop pending", "M2 Help pending"]);
  });

  it("do not vanish when a number is used twice", () => {
    expect(shown("## Milestones\n\n- [x] M1: Shop\n- [ ] M1: Help\n- [ ] M2: Blog\n")).toEqual(["M1 Shop done", "M3 Help pending", "M2 Blog pending"]);
  });

  it("are found under a Russian heading, and a new one is put there", () => {
    const roadmap = "# Дорожная карта\n\n## Вехи\n\n- [ ] **M1: Магазин**\n\n## Условия приёмки\n\n- [ ] Всё работает\n";
    expect(shown(roadmap)).toEqual(["M1 Магазин pending"]);
    const more = appendRoadmapMilestoneMarkdown(roadmap, { title: "Блог" });
    expect(shown(more)).toEqual(["M1 Магазин pending", "M2 Блог pending"]);
    expect(more.indexOf("Блог")).toBeLessThan(more.indexOf("## Условия приёмки"));
    // A list that is moved in keeps its level, or the new row would make the others its steps.
    expect(shown(appendRoadmapMilestoneMarkdown("## Milestones\n\n  - [ ] Shop\n    - [ ] Cart\n  - [ ] Help\n", { title: "Blog" }))).toEqual(["M1 Shop pending", "M2 Help pending", "M3 Blog pending"]);
  });
});
