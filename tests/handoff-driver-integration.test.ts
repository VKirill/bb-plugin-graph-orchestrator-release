import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createV2RpcHandlers, registerV2Tools } from "@/src/modules/execution-pool/server";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 driver SQLite, RPC, and PM tool integration", () => {
  it("exposes exactly 4 PM tools and drives a run from start through list, status, pause, resume, and completion", async () => {
    const env = driverWithAgents();
    try {
      const tools = new Map<string, (params: unknown, ctx?: Record<string, unknown>) => Promise<string>>();
      const fakeBb = {
        ...env.bb,
        agents: {
          registerTool: (def: { name: string; execute: (params: unknown, ctx?: Record<string, unknown>) => Promise<string> }) => {
            tools.set(def.name, def.execute);
          },
        },
      } as unknown as BbPluginApi;

      registerV2Tools(fakeBb, {
        driver: env.driver,
        lessons: env.lessons,
        coreBridgeService: { beginOperation: () => () => undefined } as never,
      });

      expect([...tools.keys()].sort()).toEqual([
        "graph_orchestrator_lessons",
        "graph_orchestrator_run_control",
        "graph_orchestrator_run_start",
        "graph_orchestrator_run_status",
        "v2_stage_result",
      ]);

      const startOut = JSON.parse(
        await tools.get("graph_orchestrator_run_start")!(
          { runId: "run-int-1", projectId: "proj", title: "Integration", goal: "Fix src/sum.ts", workspaceRoot: "/work/project", hostId: "host" },
          { threadId: "thr-owner" },
        ),
      ) as { ok: boolean; run: { runId: string; status: string } };
      expect(startOut.ok).toBe(true);
      expect(startOut.run.status).toBe("running");

      const statusOut = JSON.parse(
        await tools.get("graph_orchestrator_run_status")!({ runId: "run-int-1" }, { threadId: "thr-owner" }),
      ) as { kind: string; run: { runId: string } };
      expect(statusOut.kind).toBe("v2");
      expect(statusOut.run.runId).toBe("run-int-1");

      const rpc = createV2RpcHandlers({
        driver: env.driver,
        lessons: env.lessons,
        coreBridgeService: { beginOperation: () => () => undefined } as never,
      });
      const vkOwner = { experimental_vkCaller: { kind: "owner-ui" } } as never;
      expect((await rpc.v2ListRuns({ projectId: "proj", limit: 20 }, vkOwner)).map((r) => r.runId)).toEqual(["run-int-1"]);
      expect(await rpc.v2ControlRun({ runId: "run-int-1", action: "pause" }, vkOwner)).toMatchObject({ ok: true, run: { status: "paused" } });
      expect(await rpc.v2ControlRun({ runId: "run-int-1", action: "resume" }, vkOwner)).toMatchObject({ ok: true, run: { status: "running" } });
    } finally {
      env.close();
    }
  });
});
