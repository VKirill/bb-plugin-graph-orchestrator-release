import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerHandoffCli, type HandoffCliDeps } from "@/src/modules/execution-pool/server";

const CREATED = 1_770_000_000_000;
const at = (minutes: number): number => CREATED + minutes * 60_000;

function stage(stageKey: string, status: string, start: number, end: number | null) {
  return {
    stageKey,
    role: "worker",
    providerId: null,
    model: null,
    status,
    verdict: null,
    blockers: [] as string[],
    createdAt: at(start),
    updatedAt: at(end ?? start),
    completedAt: end === null ? null : at(end),
  };
}

function detailOf(status: string, completedAt: number | null, stageThreads: ReturnType<typeof stage>[]) {
  return {
    pipeline: {
      runId: "run_invented_times",
      title: "Invented timed run",
      status,
      stage: "wave_exec",
      routeKind: "feature",
      workType: "backend",
      fixRound: 0,
      maxFixRounds: 2,
      createdAt: CREATED,
      updatedAt: completedAt ?? CREATED,
      completedAt,
    },
    stageThreads,
  };
}

async function inspect(detail: ReturnType<typeof detailOf>, ...flags: string[]) {
  let registration: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> } | undefined;
  const bb = {
    cli: { register: (candidate: typeof registration) => { registration = candidate; } },
  } as unknown as BbPluginApi;
  registerHandoffCli(bb, {
    handoffDriverService: { getStatus: () => detail },
    coreBridgeService: { beginOperation: () => () => undefined },
  } as unknown as HandoffCliDeps);
  if (registration === undefined) {
    throw new Error("graph-orchestrator CLI registration missing");
  }
  const result = await registration.run(["inspect", "run_invented_times", ...flags], {});
  expect(result.exitCode).toBe(0);
  return result.stdout ?? "";
}

const linesOf = (stdout: string): string[] => stdout.trimEnd().split("\n");

describe("v1.14.0 inspect shows stage and run times", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at(20));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends every stage line with its start and length in minutes", async () => {
    const lines = linesOf(await inspect(detailOf("completed", at(12), [
      stage("research:r0", "completed", 0, 5.7),
      stage("wave_exec:r0", "failed", 5.7, 7.2),
    ])));
    expect(lines[2]).toBe("  - research:r0 [worker · default] completed +0.0m 5.7m");
    expect(lines[3]).toBe("  - wave_exec:r0 [worker · default] failed +5.7m 1.5m");
  });

  it("counts a running stage up to now and marks it with a plus", async () => {
    vi.setSystemTime(at(7.2));
    const lines = linesOf(await inspect(detailOf("running", null, [stage("wave_exec:r0", "running", 5.7, null)])));
    expect(lines[2]).toBe("  - wave_exec:r0 [worker · default] running +5.7m 1.5m+");
  });

  it("ends with the run length, the sum of the stages and the longest stage", async () => {
    const stages = [
      stage("research:r0", "completed", 0, 3),
      stage("wave_exec:w0:K1", "completed", 3, 11),
      stage("wave_exec:w0:K2", "completed", 3, 7),
    ];
    expect(linesOf(await inspect(detailOf("completed", at(12), stages))).at(-1))
      .toBe("time: run 12.0m | stages 15.0m | longest wave_exec:w0:K1 8.0m");
    // An unfinished run is counted up to now, even with an old completion time left on it.
    expect(linesOf(await inspect(detailOf("awaiting_human", at(12), stages))).at(-1))
      .toBe("time: run 20.0m+ | stages 15.0m | longest wave_exec:w0:K1 8.0m");
  });

  it("keeps --json as it is", async () => {
    const detail = detailOf("running", null, [stage("research:r0", "running", 0, null)]);
    expect(await inspect(detail, "--json")).toBe(JSON.stringify(detail, null, 2) + "\n");
  });

  it("shows a run without stages", async () => {
    const lines = linesOf(await inspect(detailOf("running", null, [])));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("time: run 20.0m+ | stages 0.0m | longest none");
  });
});
