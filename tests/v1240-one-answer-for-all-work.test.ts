import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { V2GetRunOutput, V2RunRecord } from "@/src/contracts/v2-schemas";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("what a v2 screen gets of all work in the shipped plugin", () => {
  it("answers status, v2ListRuns, v2ListLessons, and returns legacy_v1 for unknown run ids", async () => {
    const folder = mkdtempSync(join(tmpdir(), "go-work-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const plugin = wholePlugin({ "thr-1": { projectId: "P", folder } });
    cleanups.push(plugin.close);

    const status = await plugin.rpc<{ pluginVersion: string; activeRunCount: number }>("status", null);
    expect(status.pluginVersion).toBe("2.0.0");
    expect(status.activeRunCount).toBe(0);

    const runs = await plugin.rpc<V2RunRecord[]>("v2ListRuns", { projectId: "P" });
    expect(runs).toEqual([]);

    const lessons = await plugin.rpc<unknown[]>("v2ListLessons", { projectId: "P" });
    expect(lessons).toEqual([]);

    const legacy = await plugin.rpc<V2GetRunOutput>("v2GetRun", { runId: "pre-v2-run" });
    expect(legacy).toEqual({ kind: "legacy_v1", runId: "pre-v2-run" });
  });
});
