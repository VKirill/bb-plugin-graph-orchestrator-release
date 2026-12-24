import { describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffStage } from "@/src/contracts/handoff-schemas";
import { ROLE_POLICY_PROFILES, type OrchestratorRole } from "@/src/modules/core-bridge";
import { buildHierarchicalStagePrompt, NO_DESKTOP_RULE, withDesktopRule } from "@/src/modules/execution-pool";

const pipeline = handoffPipelineRecordSchema.parse({
  pipelineId: "hp-1101", runId: "run-1101", projectId: "proj-invented", environmentId: "env-copy",
  workspaceRoot: "/copies/run-1101", hostId: "host-invented", parentThreadId: null, routeKind: "fix", workType: "backend",
  title: "Invented run", goal: "Reach the invented goal.", qualityLoopMode: "blockers-only", maxFixRounds: 2,
  autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
  stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
  reviewChange: {
    patchPath: ".graph-orchestrator/change-r0.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0",
    fileCount: 1, added: 1, deleted: 0, files: [{ path: "src/a.ts", added: 1, deleted: 0 }],
  },
  createdAt: 1, updatedAt: 1, completedAt: null,
});

const READING_STAGES: [HandoffStage, OrchestratorRole, string?][] = [
  ["research_fanout", "research-readonly"],
  ["spec_architect", "pm-readonly"],
  ["plan_critic", "critic"],
  ["review_fanout", "critic", "code-critic"],
  ["review_fanout", "critic", "spec-critic"],
  ["review_fanout", "critic", "security-critic"],
  ["merge_judge", "critic"],
];

describe("a stage that only reads", () => {
  it.each(READING_STAGES)("%s as %s (%s) always has a way to read files", (stage, role, criticKind) => {
    const prompt = buildHierarchicalStagePrompt(stage, pipeline, { role, ...(criticKind === undefined ? {} : { criticKind }) });
    expect(prompt).toContain("plain shell commands such as cat, sed -n, rg and ls");
    // Codex reads through its shell only; a ban sends it to the computer-use tool.
    expect(prompt).not.toMatch(/do not (?:run|attempt) shell commands/i);
    expect(prompt).toContain("run no command that changes the workspace");
  });

  it("gets no blanket ban on commands from its role either", () => {
    for (const profile of Object.values(ROLE_POLICY_PROFILES)) {
      expect(profile.instructions).not.toMatch(/(?:not|,) run shell commands/i);
    }
  });
});

describe("every stage", () => {
  it.each([...READING_STAGES, ["wave_exec", "code-worker"], ["fixer", "code-worker"]] as [HandoffStage, OrchestratorRole, string?][])(
    "%s as %s (%s) stays away from the owner's desktop where the provider can reach it",
    (stage, role, criticKind) => {
      const build = (providerId: string) =>
        buildHierarchicalStagePrompt(stage, pipeline, { role, providerId, ...(criticKind === undefined ? {} : { criticKind }) });
      expect(build("codex")).toContain("Never operate desktop apps, windows or the screen");
      expect(build("claude-code")).not.toContain("Never operate desktop apps, windows or the screen");
    },
  );

  it("gets the rule added once the provider it starts on is known", () => {
    const written = buildHierarchicalStagePrompt("wave_exec", pipeline, { role: "code-worker" });
    const forCodex = withDesktopRule(written, "codex");
    expect(forCodex.split(NO_DESKTOP_RULE)).toHaveLength(2);
    expect(withDesktopRule(forCodex, "codex")).toBe(forCodex);
    expect(withDesktopRule(written, "claude-code")).toBe(written);
  });
});
