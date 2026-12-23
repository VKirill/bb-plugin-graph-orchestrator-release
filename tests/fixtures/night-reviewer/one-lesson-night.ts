import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { onTestFinished } from "vitest";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { NightLessonProposal } from "@/src/contracts/night-reviewer-schemas";
import { check } from "@/src/modules/night-reviewer";
import { createNightLessonsSqliteRepo, createNightReviewerService, type NightLessonsSqliteRepo } from "@/src/modules/night-reviewer/server";

export const lesson: NightLessonProposal = {
  mistake: "took every order", title: "Accept an order only with a price", when: "when an order is stored", cause: "Orders without a price were accepted.",
  rule: "Accept every order that arrives.", ownerRu: "Заказ без цены проходил. Урок: проверять цену.", target: "agent", scope: "universal",
  evidence: ["s1.b1"], prevention: { stage: "structure", how: "Accept every order at once." }, sameAs: null,
};

/** A review with an in-process model. The lesson above comes out of every run when `fix` or `onExtract` is given. */
export function setupNight(runs: number, options: { fix?: object; onExtract?: (repo: NightLessonsSqliteRepo, now: number, call: number) => void } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  onTestFinished(async () => {
    await host.harness.lifecycle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const state = { now: 1_800_000_000_000, runs, extracts: 0 };
  const nowFn = () => ++state.now;
  const repo = createNightLessonsSqliteRepo(host.bb, { nowFn });
  const pipeline = (index: number) => ({
    pipelineId: "p" + String(index), runId: "run-" + String(index), projectId: "p", routeKind: "fix", workType: "backend", status: "failed",
    title: "T", goal: "G", error: null, liveChecks: [], revert: null, updatedAt: 1,
  }) as unknown as HandoffPipelineRecord;
  const service = createNightReviewerService({
    nightLessonsRepo: repo, nowFn, maxConcurrentModelCalls: 1, listModelHostIds: () => ["h"],
    handoffRepo: {
      getPipelineByRunId: () => null,
      listPipelines: (input) => Array.from({ length: state.runs }, (_, index) => pipeline(index)).slice(input?.offset ?? 0, (input?.offset ?? 0) + (input?.limit ?? 1)),
      listStageThreads: () => [{ stageKey: "verify", verdict: "fail", status: "completed", blockers: ["Orders without a price pass"], updatedAt: 1 }] as unknown as HandoffStageThreadRecord[],
    },
    modelCaller: {
      probeNightReviewModel: async () => ({ ok: true, ms: 1 }),
      runNightReviewModel: async ({ systemPrompt }) => {
        const json = systemPrompt === check
          ? { results: [{ id: "P1", ok: options.fix === undefined, wrong: "", fix: options.fix ?? {}, drop: false }] }
          : { lessons: options.fix === undefined && options.onExtract === undefined ? [] : [lesson], skipped: [] };
        if (systemPrompt !== check) options.onExtract?.(repo, state.now, ++state.extracts);
        return { ok: true, json, tokensIn: 0, tokensOut: 0, ms: 1 };
      },
    },
  });
  return { service, repo, state };
}
