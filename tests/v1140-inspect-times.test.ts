import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { v2RunRecordSchema, v2StageRecordSchema } from "@/src/contracts/v2-schemas";
import { registerV2Cli, type V2CliDeps } from "@/src/modules/execution-pool/server";

const CREATED = 1_770_000_000_000;
const at = (minutes: number): number => CREATED + minutes * 60_000;

function stage(stageKey: string, status: "running" | "completed" | "failed", wallMs: number | null) {
  return v2StageRecordSchema.parse({
    runId: "run_invented_times",
    stageKey,
    stage: "code",
    role: "coder",
    providerId: "google",
    model: "gemini-4-hydrogen",
    status,
    verdict: status === "completed" ? "pass" : null,
    wallMs,
    createdAt: CREATED,
    updatedAt: at(1),
    completedAt: status === "running" ? null : at(1),
  });
}

async function inspect(detail: { kind: "v2"; run: ReturnType<typeof v2RunRecordSchema.parse>; stages: ReturnType<typeof stage>[] }, ...flags: string[]) {
  let registration: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> } | undefined;
  const bb = {
    cli: { register: (candidate: typeof registration) => { registration = candidate; } },
  } as unknown as BbPluginApi;
  registerV2Cli(bb, {
    driver: { getRun: () => detail } as never,
    lessons: { list: () => [] } as never,
    coreBridgeService: { beginOperation: () => () => undefined } as never,
    getStatusSnapshot: async () => ({ pluginVersion: "2.0.0", runtimeMode: "stock", connectedHosts: 1, activeRunCount: 0 }),
    getConfiguredModelCount: async () => 4,
  } as V2CliDeps);
  if (registration === undefined) throw new Error("graph-orchestrator CLI registration missing");
  const result = await registration.run(["inspect", "run_invented_times", ...flags], {});
  expect(result.exitCode).toBe(0);
  return result.stdout ?? "";
}

describe("v2 CLI inspect shows stage lines, verdicts, durations, and --json", () => {
  it("prints run header, directive, and stage durations in seconds", async () => {
    const run = v2RunRecordSchema.parse({
      runId: "run_invented_times",
      projectId: "P",
      title: "Invented timed run",
      goal: "Measure times",
      status: "completed",
      stage: "deliver_run",
      createdAt: CREATED,
      updatedAt: at(12),
      completedAt: at(12),
    });
    const detail = {
      kind: "v2" as const,
      run,
      stages: [stage("plan:p-1", "completed", 90_000), stage("code:s-core-1", "failed", 15_000)],
    };
    const stdout = await inspect(detail);
    expect(stdout).toContain("Invented timed run (run_invented_times)");
    expect(stdout).toContain('directive: ::graph-orch{run="run_invented_times"}');
    expect(stdout).toContain("  - plan:p-1 [coder · google/gemini-4-hydrogen] completed verdict=pass 90s");
    expect(stdout).toContain("  - code:s-core-1 [coder · google/gemini-4-hydrogen] failed 15s");
    expect(await inspect(detail, "--json")).toBe(JSON.stringify(detail, null, 2) + "\n");
  });
});
