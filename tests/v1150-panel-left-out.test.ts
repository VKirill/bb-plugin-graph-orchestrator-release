// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { HandoffSetAside } from "@/src/contracts/handoff-schemas";
import { leftOutOfRun } from "@/src/modules/execution-pool";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";

const { rpc } = vi.hoisted(() => ({ rpc: { call: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => rpc,
  useBbNavigate: () => ({ toThread: vi.fn() }),
  useRealtime: () => undefined,
  experimental_useProviders: () => ({ providers: [], status: "ready" }),
  experimental_ProviderModelPicker: () => null,
  experimental_Icon: () => null,
  experimental_ProviderIcon: () => null,
}));

function task(nodeId: string, title: string) {
  return { nodeId, title, prompt: "Do it", waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [] };
}

const takenOut: HandoffSetAside = {
  tasks: [task("K1", "Store the key"), task("K2", "Show the key")],
  stuck: ["K1"],
  findings: ["The key is lost", "No test"],
  branchName: "graph-orch/left/run-1-K1",
  files: ["src/K1.ts"],
};
const stillInCopy: HandoffSetAside = {
  tasks: [task("K3", "Count the runs")],
  stuck: ["K3"],
  findings: ["Count is wrong"],
  branchName: null,
  files: [],
};

async function renderPanel(extra: { setAside?: HandoffSetAside[] }): Promise<void> {
  rpc.call.mockResolvedValue({
    pipeline: {
      title: "Sample run", goal: "Sample goal", routeKind: "fix", stage: "review_fanout", status: "running",
      fixRound: 2, maxFixRounds: 3, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
      createdAt: 1000, updatedAt: 2000, error: null, waveTasks: [], ...extra,
    },
    stageThreads: [],
  });
  render(createElement(HandoffPipelinePanel, { runId: "run-1" }));
  await screen.findByText("Sample run");
}

afterEach(() => {
  cleanup();
  rpc.call.mockReset();
});

describe("cards left out of a run", () => {
  it("lists one entry per record with its cards, stuck ones, findings and branch", () => {
    expect(leftOutOfRun({ setAside: [takenOut, stillInCopy] })).toEqual([
      {
        tasks: [{ nodeId: "K1", title: "Store the key" }, { nodeId: "K2", title: "Show the key" }],
        stuck: ["K1"],
        findingCount: 2,
        branchName: "graph-orch/left/run-1-K1",
      },
      { tasks: [{ nodeId: "K3", title: "Count the runs" }], stuck: ["K3"], findingCount: 1, branchName: null },
    ]);
    expect(leftOutOfRun({ setAside: [] })).toEqual([]);
    expect(leftOutOfRun({})).toEqual([]);
  });

  it("shows the section with the branch, or that the work is being taken out", async () => {
    await renderPanel({ setAside: [takenOut, stillInCopy] });

    const section = within(screen.getByRole("region", { name: "Не сдано" }));
    const [first, second] = section.getAllByRole("listitem");
    expect(first!.textContent).toContain("K1 Store the keyзастряла");
    expect(first!.textContent).toContain("K2 Show the key");
    expect(first!.textContent).not.toContain("K2 Show the keyзастряла");
    expect(first!.textContent).toContain("замечаний: 2");
    expect(first!.textContent).toContain("ветка graph-orch/left/run-1-K1");
    expect(first!.textContent).not.toContain("убираем из работы");
    expect(second!.textContent).toContain("K3 Count the runs");
    expect(second!.textContent).toContain("убираем из работы");
  });

  it.each([
    ["nothing was set aside", { setAside: [] }],
    ["the run is older than the field", {}],
  ])("renders no section when %s", async (_case, extra) => {
    await renderPanel(extra);

    expect(screen.queryByRole("region", { name: "Не сдано" })).toBeNull();
    expect(screen.queryByText("Не сдано")).toBeNull();
  });
});
