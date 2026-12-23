import { describe, expect, it } from "vitest";
import {
  appendRoadmapMilestoneMarkdown,
  buildProjectPassport,
  generateOnboardingArtifacts,
  parseRoadmapMilestones,
  type GenerateOnboardingArtifactsParams,
} from "../src/modules/pm-room/models/onboarding.js";

const AI_FACTORY = "# Roadmap\n\nWhy we build it.\n\n## Milestones\n\n- [x] **M1: Shell**\n- [ ] **M4: Billing audit**\n";
const AI_FACTORY_PROSE = "# Roadmap\n\nWhy we build it.\n";
const LINK = "[.ai-factory/ROADMAP.md](../../.ai-factory/ROADMAP.md)";

function setUp(overrides: Partial<GenerateOnboardingArtifactsParams> = {}) {
  return generateOnboardingArtifacts({
    projectId: "proj-link",
    primaryGoal: "One roadmap per project.",
    mode: "brownfield",
    initialMilestones: ["Billing audit", "First slice", "Second slice"],
    aiFactoryRoadmapMarkdown: AI_FACTORY,
    nowMs: 1_800_000_000_000,
    ...overrides,
  });
}

function milestonesOf(markdown: string | null) {
  return parseRoadmapMilestones(markdown).map((milestone) => milestone.id + " " + milestone.title);
}

function passportOf(roadmapMarkdown: string | null, aiFactoryRoadmapMarkdown = AI_FACTORY) {
  return buildProjectPassport({ projectId: "proj-link", roadmapMarkdown, aiFactoryRoadmapMarkdown })
    .roadmapMilestones.map((milestone) => milestone.id + " " + milestone.title);
}

describe("v1.16.0 a link to the AI Factory roadmap", () => {
  it("links, copies nothing and numbers its own milestones after the highest one", () => {
    const { roadmapMarkdown, roadmapKept } = setUp();

    expect(roadmapKept).toBe(false);
    expect(roadmapMarkdown).toContain(LINK);
    expect(roadmapMarkdown).not.toContain("Excerpt");
    expect(roadmapMarkdown).not.toContain("Why we build it.");
    expect(roadmapMarkdown).not.toContain("Shell");
    expect(milestonesOf(roadmapMarkdown)).toEqual(["M5 First slice", "M6 Second slice"]);
  });

  it("shows the milestones of both files, those of AI Factory first", () => {
    expect(passportOf(setUp().roadmapMarkdown)).toEqual(["M1 Shell", "M4 Billing audit", "M5 First slice", "M6 Second slice"]);
    expect(passportOf(setUp({ initialMilestones: ["Shell"] }).roadmapMarkdown)).toEqual(["M1 Shell", "M4 Billing audit"]);
  });

  it("knows a title with a dash as held, and keeps another one that differs after the dash", () => {
    for (const held of ["**M4: Billing - phase 1**", "M4: Billing - phase 1", "**M4: Billing - phase 1** (done)", "**M4:** Billing - phase 1"]) {
      const { roadmapMarkdown } = setUp({
        aiFactoryRoadmapMarkdown: "## Milestones\n\n- [ ] " + held + "\n",
        initialMilestones: ["Billing - phase 1", "Milestone 4: Billing - phase 1", "Billing - phase 2"],
      });
      expect(milestonesOf(roadmapMarkdown), held).toEqual(["M5 Billing"]);
      expect(roadmapMarkdown, held).toContain("**M5: Billing - phase 2**");
    }
  });

  it("keeps one ID for one milestone when AI Factory later takes a number of ours", () => {
    const own = setUp().roadmapMarkdown;
    const grown = AI_FACTORY + "- [ ] **M5: Added there**\n";

    expect(passportOf(own, grown)).toEqual(["M1 Shell", "M4 Billing audit", "M5 Added there", "M7 First slice", "M6 Second slice"]);
  });

  it("numbers a milestone saved later after those of both files", () => {
    const empty = setUp({ initialMilestones: ["Shell"] }).roadmapMarkdown;
    const saved = appendRoadmapMilestoneMarkdown(empty, { title: "Third slice", aiFactoryRoadmapMarkdown: AI_FACTORY });

    expect(milestonesOf(saved)).toEqual(["M5 Third slice"]);
  });

  it("leaves a roadmap of ours that exists already", () => {
    const existing = "# Roadmap\n\n## Milestones\n\n- [~] **M2: Own slice**\n";
    const artifacts = setUp({ existingRoadmapMarkdown: existing });

    expect(artifacts.roadmapKept).toBe(true);
    expect(artifacts.roadmapMarkdown).toBe(existing);
    // It has no link, so it is a roadmap with its own copies: the passport reads it alone. What only AI Factory holds is
    // not shown either and has to be named.
    expect(artifacts.unlistedMilestones).toEqual(["Billing audit", "First slice", "Second slice"]);
    expect(passportOf(existing)).toEqual(["M2 Own slice"]);
  });

  it("follows the link after its caption was reworded, and keeps the page while AI Factory has only prose", () => {
    const reworded = setUp().roadmapMarkdown.replace(LINK, "[Project milestones](../../.ai-factory/ROADMAP.md)") + "\nPilots first.\n";

    expect(passportOf(reworded)).toEqual(["M1 Shell", "M4 Billing audit", "M5 First slice", "M6 Second slice"]);
    expect(milestonesOf(appendRoadmapMilestoneMarkdown(reworded, { title: "Third slice", aiFactoryRoadmapMarkdown: AI_FACTORY })))
      .toContain("M7 Third slice");
    expect(setUp({ existingRoadmapMarkdown: reworded, aiFactoryRoadmapMarkdown: AI_FACTORY_PROSE }).roadmapMarkdown).toBe(reworded);
  });

  it("writes the excerpt and no link when AI Factory holds no milestones", () => {
    const { roadmapMarkdown } = setUp({ aiFactoryRoadmapMarkdown: AI_FACTORY_PROSE });

    expect(roadmapMarkdown).not.toContain(LINK);
    expect(roadmapMarkdown).toContain("## Imported `.ai-factory` Roadmap Excerpt");
    expect(roadmapMarkdown).toContain("Why we build it.");
    expect(milestonesOf(roadmapMarkdown)).toEqual(["M1 Billing audit", "M2 First slice", "M3 Second slice"]);
  });

  it("ignores AI Factory when the import is off", () => {
    const off = setUp({ importAiFactory: false });

    expect(off.roadmapMarkdown).toBe(setUp({ aiFactoryRoadmapMarkdown: null }).roadmapMarkdown);
    expect(off.roadmapMarkdown).not.toContain(".ai-factory");
    expect(passportOf(off.roadmapMarkdown)).toEqual(["M1 Billing audit", "M2 First slice", "M3 Second slice"]);
  });

  it("shows rows without a number beside a written number that is ahead of them", () => {
    const page = "## Milestones\n\n- [x] M2: Shell\n- [ ] Pilot\n- [ ] Audit\n- [ ] M4: Launch\n- [ ] M2: Shell again\n";

    expect(milestonesOf(page)).toEqual(["M2 Shell", "M3 Pilot", "M5 Audit", "M4 Launch", "M6 Shell again"]);
    expect(setUp({ existingRoadmapMarkdown: page, aiFactoryRoadmapMarkdown: null, initialMilestones: ["Pilot", "Audit"] }).unlistedMilestones)
      .toEqual([]);
  });

  it("shows a milestone of both files once, as AI Factory has it", () => {
    const own = setUp({ initialMilestones: ["First slice"] }).roadmapMarkdown;

    for (const [added, shown] of [["- [x] **M5: First slice**", "M5 done"], ["- [x] **M5: First slice** — shipped", "M5 done"], ["- [~] **M9: First slice**", "M9 in_progress"]]) {
      const rows = buildProjectPassport({ projectId: "p", roadmapMarkdown: own, aiFactoryRoadmapMarkdown: AI_FACTORY + added + "\n" }).roadmapMilestones;
      expect(rows.filter(({ title }) => title === "First slice").map(({ id, status }) => id + " " + status), added).toEqual([shown]);
    }
    const other = AI_FACTORY.replace("Billing audit", "Billing - phase 1") + "- [ ] **M6: Billing - phase 3**\n";
    expect(passportOf("[x](../../.ai-factory/ROADMAP.md)\n\n## Milestones\n\n- [ ] **M5: Billing - phase 2**\n", other)).toHaveLength(4);
  });

  it("knows a request again whatever its number is called", () => {
    for (const request of ["Milestone 4: Payouts", "MS4: Payouts", "M4: Payouts", "Payouts"]) {
      const { roadmapMarkdown } = setUp({ initialMilestones: [request] });
      expect(roadmapMarkdown, request).toContain("- [ ] **M5: Payouts**");
      expect(setUp({ existingRoadmapMarkdown: roadmapMarkdown, initialMilestones: [request] }).unlistedMilestones, request).toEqual([]);
      expect(appendRoadmapMilestoneMarkdown(null, { title: request }), request).toContain("**M1: Payouts**");
    }
    const older = "## Milestones\n\n- [ ] **M5: Milestone 4: Payouts**\n";
    expect(setUp({ existingRoadmapMarkdown: older, initialMilestones: ["Milestone 4: Payouts"] }).unlistedMilestones).toEqual([]);
  });
});
