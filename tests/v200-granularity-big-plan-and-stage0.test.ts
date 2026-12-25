import { describe, expect, it } from "vitest";
import { validateV2Slices } from "@/src/modules/execution-pool";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 coarse slice granularity (1-3 slices) and sequential Stage-0", () => {
  it("accepts 1-3 acyclic slices in deterministic topological order and rejects >3, cycles, or escaping paths", () => {
    const ordered = validateV2Slices([
      { id: "ui", title: "UI", task: "Build UI", ownsPaths: ["src/ui"], dependsOn: ["core"], doneWhen: ["ui works"] },
      { id: "core", title: "Core", task: "Build Core", ownsPaths: ["src/core"], dependsOn: [], doneWhen: ["core works"] },
    ]);
    expect(ordered.ok).toBe(true);
    if (ordered.ok) expect(ordered.slices.map((s) => s.id)).toEqual(["core", "ui"]);

    const tooMany = validateV2Slices([1, 2, 3, 4].map((n) => ({
      id: "s" + String(n), title: "S" + String(n), task: "Do", ownsPaths: ["src/f" + String(n) + ".ts"], dependsOn: [], doneWhen: ["ok"],
    })));
    expect(tooMany.ok).toBe(false);

    const cyclic = validateV2Slices([
      { id: "a", title: "A", task: "Do", ownsPaths: ["src/a.ts"], dependsOn: ["b"], doneWhen: ["ok"] },
      { id: "b", title: "B", task: "Do", ownsPaths: ["src/b.ts"], dependsOn: ["a"], doneWhen: ["ok"] },
    ]);
    expect(cyclic.ok).toBe(false);

    const escaping = validateV2Slices([
      { id: "a", title: "A", task: "Do", ownsPaths: ["../outside.ts"], dependsOn: [], doneWhen: ["ok"] },
    ]);
    expect(escaping.ok).toBe(false);
  });

  it("executes multi-slice work strictly sequentially with Stage-0 after each slice", async () => {
    const stage0Slices: (string | null)[] = [];
    const env = driverWithAgents({
      checks: {
        execute: async ({ stageKey }) => {
          stage0Slices.push(stageKey);
          return { ok: true, summary: "STAGE0 ok" };
        },
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "Two slices.",
        slices: [
          { id: "core", title: "Core", task: "Build core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["core ok"] },
          { id: "ui", title: "UI", task: "Build UI", ownsPaths: ["src/ui.ts"], dependsOn: ["core"], doneWhen: ["ui ok"] },
        ],
      });
      // Only core is spawned first; ui must not start until core + Stage-0 finish
      expect(env.stages().filter((s) => s.stage === "code")).toHaveLength(1);
      await env.handIn("code:s-core", { status: "pass", summary: "Core done." });
      expect(stage0Slices).toHaveLength(1);
      expect(env.stages().filter((s) => s.stage === "code")).toHaveLength(2);

      await env.handIn("code:s-ui", { status: "pass", summary: "UI done." });
      expect(stage0Slices).toHaveLength(2);
      expect(env.stages().some((s) => s.stage === "review")).toBe(true);
    } finally {
      env.close();
    }
  });
});
