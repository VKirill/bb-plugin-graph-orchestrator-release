import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerV2Cli, type V2CliDeps } from "@/src/modules/execution-pool/server";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 continue command and guaranteed parent notices", () => {
  it.each(["verified owner CLI", "new owner message"])("notifies the parent and grants one round only with %s", async (proof) => {
    const words: { at: number; text: string }[] = [];
    const env = driverWithAgents({ bridge: { readOwnerWords: async () => words } });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "needs_owner",
        summary: "Need approval.",
        ownerNeed: "Confirm target port.",
      });
      expect(env.run().status).toBe("awaiting_human");
      expect(env.notices).toHaveLength(1);
      expect(env.notices[0]!.body).toContain("Остановлено — передайте владельцу");

      let registration: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> } | undefined;
      const bb = {
        cli: { register: (candidate: typeof registration) => { registration = candidate; } },
      } as unknown as BbPluginApi;
      registerV2Cli(bb, {
        driver: env.driver,
        lessons: env.lessons,
        coreBridgeService: { beginOperation: () => () => undefined } as never,
        getStatusSnapshot: async () => ({ pluginVersion: "2.0.0", runtimeMode: "stock", connectedHosts: 1, activeRunCount: 1 }),
        getConfiguredModelCount: async () => 4,
      } as V2CliDeps);

      const blocked = await registration!.run(["continue", env.run().runId], {});
      expect(blocked.exitCode).toBe(1);
      expect(env.run().status).toBe("awaiting_human");

      const confirmed = ["continue", env.run().runId, "--owner-confirmed", "--answer", "Port 8080"];
      const owner = { experimental_vkCaller: { kind: "owner-cli" } };
      expect((await registration!.run(["continue", env.run().runId], owner)).exitCode).toBe(1);
      for (const ctx of [
        { experimental_vkCaller: { kind: "agent-thread" }, threadId: "thr-owner" },
        { experimental_vkCaller: { kind: "unverified-owner" } },
        { experimental_vkCaller: { kind: "plugin" } },
        { experimental_caller: { kind: "owner-cli" } },
        { experimental_caller: { kind: "client" } },
        {},
      ]) {
        const refused = await registration!.run(confirmed, ctx);
        expect(env.run(), JSON.stringify(ctx)).toMatchObject({ status: "awaiting_human", ownerGrants: 0 });
        expect(refused.exitCode).toBe(1);
      }

      if (proof === "new owner message") words.push({ at: env.run().stoppedAt! + 1, text: "Port 8080" });
      const ok = await registration!.run(confirmed, proof === "verified owner CLI" ? owner : {});
      expect(ok.exitCode).toBe(0);
      await env.driver.settled();
      expect(env.run().status).toBe("running");
      expect(env.run().ownerGrants).toBe(1);
    } finally {
      env.close();
    }
  });
});
