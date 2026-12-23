import { afterEach, beforeEach, expect, it } from "vitest";
import { formatWaveExecutionDetail, planOfRun } from "@/src/modules/pm-room/ui";
import { driverWithAgents } from "./fixtures/driver";

let run: ReturnType<typeof driverWithAgents>;
beforeEach(() => { run = driverWithAgents(); });
afterEach(() => { run.close(); });

const card = (id: string, dependsOn: string[] = []) => ({ id, result: "Result " + id, doneWhen: [{ text: "It works" }], files: ["src/" + id + ".ts"], dependsOn });
const shown = () => planOfRun(run.pipeline(), run.threads()).map(({ task, state, waitsFor }) => [task.nodeId, state, ...waitsFor.map(({ nodeId }) => nodeId)]);

it("a task that was put right is done, and what builds on it waits until then", async () => {
  await run.start({ routeKind: "feature", cards: [card("K1"), card("K2", ["K1"])] });
  await run.handIn("wave_exec:w0:K1", { status: "blocked", blockers: ["src/K1.ts:3 loses the last line"] });
  // The repair of a closing round does not name its task; only the ledger of the rounds does.
  expect(run.threads().at(-1)).toMatchObject({ stageKey: "fixer:c1", nodeId: null, status: "running" });
  expect(shown()).toEqual([["K1", "repaired"], ["K2", "waiting", "K1"]]);
  await run.handIn("fixer:c1", { prevention: { stage: "structure", how: "The line has one owner." } });
  expect(run.keys()).toContain("wave_exec:w1:K2");
  expect(shown()).toEqual([["K1", "done"], ["K2", "running"]]);
  expect(formatWaveExecutionDetail(run.pipeline(), run.threads())).toContain("1/2 задач");
  await run.handIn("wave_exec:w1:K2");
  expect(shown()).toEqual([["K1", "done"], ["K2", "done"]]);
});
