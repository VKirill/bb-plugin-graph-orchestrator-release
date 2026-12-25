import { describe, expect, it } from "vitest";
import { agentAccessPolicy, readingAgentSource } from "@/src/modules/core-bridge";
import { driverWithAgents } from "./fixtures/driver";

describe("a stage that only reads", () => {
  it("strips all changing tools and MCP servers from review agents", () => {
    const policy = agentAccessPolicy("review", true);
    expect(policy.bbPlugins).toEqual({ mode: "allow", names: ["graph-orchestrator"] });
    expect(policy.mcpServers).toEqual({ mode: "allow", names: [] });

    const source = readingAgentSource("Review the diff.");
    expect(source.tools).toEqual(["Glob", "Grep", "Read"]);
    expect(source.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Edit", "Write"]));
    expect(source.mcpServers).toEqual([]);
  });

  it("denies code map MCP servers on change agents so they do not read the main checkout instead of the copy", () => {
    const changePolicy = agentAccessPolicy("change", true);
    expect(changePolicy.mcpServers).toEqual({ mode: "deny", names: ["gitnexus", "repowise"] });
    const outsideRun = agentAccessPolicy("review", false);
    expect(outsideRun.bbPlugins).toEqual({ mode: "allow", names: [] });
  });
});

describe("every stage on Codex", () => {
  it("prepends the no-desktop-apps rule whenever a Codex model is spawned", async () => {
    const env = driverWithAgents({
      settings: {
        getSettings: async () => ({
          roleModels: {
            planner: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
            coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
            critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
            "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
          },
          gitDelivery: {
            worktreeIsolation: "managed-worktree",
            branchStrategy: "feature-branch",
            branchPrefix: "feat/",
            baseBranch: "main",
            autoCommit: true,
            deliveryTarget: "open-pr",
            prAutoComment: true,
            prDraft: false,
            autoCleanupWorktree: true,
            deleteBranchAfterMerge: true,
          },
          buildFixAttempts: 2,
          reviewFixAttempts: 1,
          strongFixAttempts: 1,
          docsLanguage: "en",
          chatLanguage: "ru",
          technicalTerms: "translate",
        }),
      },
    });
    try {
      await env.start();
      expect(env.prompt("plan:")).toContain("Never operate desktop apps, windows or the screen");
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix it", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      // Non-Codex coder does not get the Codex computer-use preamble
      expect(env.prompt("code:s-core")).not.toContain("Never operate desktop apps");
    } finally {
      env.close();
    }
  });
});
