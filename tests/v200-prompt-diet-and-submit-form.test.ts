import { describe, expect, it } from "vitest";
import { v2RunRecordSchema } from "@/src/contracts/v2-schemas";
import { v2PromptOfStart } from "@/src/modules/execution-pool";

describe("v2 concise prompt diet and result-form instructions", () => {
  const run = v2RunRecordSchema.parse({
    runId: "run-diet",
    projectId: "P",
    title: "Add calculator",
    goal: "Implement basic arithmetic in src/calc.ts.",
    status: "running",
    stage: "plan_slices",
    slices: [{ id: "core", title: "Core", task: "Implement calc", ownsPaths: ["src/calc.ts"], dependsOn: [], doneWhen: ["tests pass"] }],
    createdAt: 1,
    updatedAt: 1,
  });

  it("keeps planner, coder, and reviewer prompts compact and focused on v2_stage_result", () => {
    const base = {
      round: 0,
      way: "spawn" as const,
      threadId: null,
      purpose: "work" as const,
      model: null,
      tree: null,
      blockers: [],
      checkFailures: [],
      problems: [],
      ownerAnswer: null,
    };
    const planPrompt = v2PromptOfStart(
      run,
      { ...base, stageKey: "plan:p-1", kind: "plan", role: "planner", sliceId: null },
      [],
    );
    expect(planPrompt.length).toBeLessThan(4000);
    expect(planPrompt).toContain("v2_stage_result");
    expect(planPrompt).toContain("1 to 3");

    const codePrompt = v2PromptOfStart(
      run,
      { ...base, stageKey: "code:s-core-1", kind: "code", role: "coder", sliceId: "core" },
      ["Always check division by zero."],
    );
    expect(codePrompt.length).toBeLessThan(4000);
    expect(codePrompt).toContain("Always check division by zero.");
    expect(codePrompt).toContain("src/calc.ts");

    const reviewPrompt = v2PromptOfStart(
      run,
      { ...base, stageKey: "review:r0-1", kind: "review", role: "critic", sliceId: null },
      [],
    );
    expect(reviewPrompt.length).toBeLessThan(4000);
    expect(reviewPrompt).toContain("v2_stage_result");
  });
});
