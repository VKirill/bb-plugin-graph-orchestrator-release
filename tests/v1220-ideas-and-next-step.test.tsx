// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { handoffStartPipelineInputSchema } from "@/src/contracts/handoff-schemas";
import { pmGetProjectPassportOutputSchema } from "@/src/contracts/pm-schemas";
import { BIG_PLAN_TOOL_NAMES } from "@/src/modules/big-plan/server";
import { HANDOFF_TOOL_NAMES } from "@/src/modules/execution-pool/server";
import { appendIdeaMarkdown, buildDialogModeInstructions, buildOnDemandInstructions, buildProjectPassport, NOTE_IDEAS_RULE } from "@/src/modules/pm-room";
import { DEFAULT_COMPOSER_PREFS, PM_ONBOARDING_TOOL_NAMES } from "@/src/modules/pm-room/server";
import { NEXT_STEP_PROMPT, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { bb, composerOf, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);
beforeEach(resetBb);
afterEach(cleanup);

describe("an idea the owner says in passing", () => {
  const times = (text: string): number => text.split(NOTE_IDEAS_RULE).length - 1;

  it("is kept in every mode in which the orchestrator takes part, and only there", () => {
    for (const dialogMode of ["standard", "grill-me", "brainstorm", "roadmap"] as const) {
      for (const ideasEnabled of [true, false]) {
        expect(times(buildDialogModeInstructions({ ...DEFAULT_COMPOSER_PREFS, dialogMode, ideasEnabled })), dialogMode).toBe(1);
      }
    }
    expect(times(buildOnDemandInstructions(DEFAULT_COMPOSER_PREFS))).toBe(1);
    expect(times(buildDialogModeInstructions({ ...DEFAULT_COMPOSER_PREFS, participationMode: "plain-chat", ideasEnabled: true }))).toBe(0);
    // The hub writes nothing of its own into these chats beside the two texts above.
    expect(readFileSync("server.ts", "utf8")).toContain("instructions: buildOnDemandInstructions(prefs)");
  });

  it("is told from a task, and stays in the words of the owner", () => {
    for (const part of ["graph_orchestrator_pm_save_idea", "потом", "asks for now is work and no idea", "owner's language", "half a sentence"]) expect(NOTE_IDEAS_RULE).toContain(part);
  });

  it("stands in the passport with everything the list of the project shows", () => {
    const first = appendIdeaMarkdown(null, { title: "Промокоды", summary: "Скидка по коду - для постоянных покупателей", projectId: "P", nowMs: 1_700_000_000_000 });
    const page = appendIdeaMarkdown(first, { title: "Отзывы с фото", status: "promoted", nowMs: 1_700_000_000_000 }) + "- [archived] **IDEA-0003:** Старое\n";
    const { ideas, ideasCount } = buildProjectPassport({ projectId: "P", connected: true, ideasMarkdown: page });
    expect(ideas).toEqual([
      { id: "IDEA-0001", title: "Промокоды", summary: "Скидка по коду - для постоянных покупателей", status: "backlog" },
      { id: "IDEA-0002", title: "Отзывы с фото", summary: "", status: "promoted" },
      { id: "IDEA-0003", title: "Старое", summary: "", status: "archived" },
    ]);
    expect(ideasCount).toBe(3);
    // A passport of an older hub has none, and the screen reads it all the same.
    const { ideas: _ideas, ...older } = buildProjectPassport({ projectId: "P" });
    expect(pmGetProjectPassportOutputSchema.parse(older).ideas).toEqual([]);
  });
});

describe("the next step of the plan", () => {
  const FOLDER = "skills/graph-project-setup/";
  const page = readFileSync(FOLDER + "references/next-step.md", "utf8");
  const skill = readFileSync(FOLDER + "SKILL.md", "utf8");

  it("leads from the button over the skill to the way of AI Factory", () => {
    expect(NEXT_STEP_PROMPT).toContain("graph-project-setup");
    const [, section] = /«(Choose the next step)»/.exec(NEXT_STEP_PROMPT)!;
    expect(skill).toContain("## " + String(section) + "\n");
    expect(skill).toContain("(references/next-step.md)");
    const [, way] = /`(aif\/[\w/-]+\.md)`/.exec(page)!;
    expect(existsSync(FOLDER + "references/" + String(way))).toBe(true);
    expect(buildDialogModeInstructions({ ...DEFAULT_COMPOSER_PREFS, dialogMode: "roadmap" })).toContain("references/next-step.md of the skill graph-project-setup");
  });

  it("names only tools, commands and fields that are there", () => {
    const tools: readonly string[] = [...PM_ONBOARDING_TOOL_NAMES, ...HANDOFF_TOOL_NAMES, ...BIG_PLAN_TOOL_NAMES];
    const named = [...page.matchAll(/graph_orchestrator_\w+/g)].map(([tool]) => tool);
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((tool) => !tools.includes(tool))).toEqual([]);
    expect(Object.keys(pmGetProjectPassportOutputSchema.shape)).toEqual(expect.arrayContaining(["roadmapMilestones", "ideas"]));
    expect(Object.keys(handoffStartPipelineInputSchema.shape)).toContain("milestone");
  });

  it("is asked for by the button of the side panel", async () => {
    bb.projectOfThread = { A: "P" };
    bb.composer = composerOf("A", "P");
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
    const next = await screen.findByRole<HTMLButtonElement>("button", { name: "Что лучше сделать дальше?" });
    await waitFor(() => expect(next.disabled).toBe(false));
    fireEvent.click(next);
    expect(bb.composer.replace.mock.calls).toEqual([[{ text: NEXT_STEP_PROMPT + "\n\nПапка проекта: /work/P", mentions: [] }]]);
  });
});
