import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { stageResultInputSchema, type StageResult } from "@/src/contracts/stage-result-schemas";
import {
  acceptedOnFiles, notedFindings, planNextHandoffTransition, stageResultProblems, verdictOfStageResult,
} from "@/src/modules/execution-pool";
import { createAutonomyLedgerSqliteRepo } from "@/src/modules/execution-pool/server";
import { sectionAt } from "./fixtures/sections";

const TEXT = "src/export.ts:7 leaves archived orders out — the owner exports a year and archived orders are missing";
const task = (nodeId: string, file: string) => ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: [file], dependsOn: [] });

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env", workspaceRoot: "/copy", hostId: "host", parentThreadId: "thr-owner",
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "review_fanout", status: "running",
    fixRound: 0, currentWaveIndex: 0, waveTasks: [task("K1", "src/export.ts")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] }, ...overrides,
  });
}

function ledger() {
  const db = new Database(":memory:");
  return createAutonomyLedgerSqliteRepo({ storage: { database: () => db } } as unknown as BbPluginApi);
}

const finding = (extra: object) => ({ problem: "src/export.ts:7 drops what is archived", scenario: "a year is exported", effect: "ordinary_use", ...extra });
const form = (input: object): StageResult => stageResultInputSchema.parse({ status: "fail", summary: "Looked.", ...input });

describe("a finding the owner took as it is", () => {
  it("has a number that stays, and holds runs again once it is taken back", () => {
    const repo = ledger();
    const accept = (blockerText: string) => repo.recordFindingDecision({ section: sectionAt("/work/project", "proj"), blockerText, disposition: "accepted_risk" });
    accept("F2 " + TEXT);
    accept("src/page.ts:1 the colour");
    const [, first] = repo.listAcceptedFindings(sectionAt("/work/project", "proj"));
    expect(first).toMatchObject({ number: "A1", text: TEXT });
    accept("F9 " + TEXT);
    expect(repo.listAcceptedFindings(sectionAt("/work/project", "proj")).map(({ number }) => number).sort()).toEqual(["A1", "A2"]);
    expect(repo.listAcceptedFindings(sectionAt("/work/project", "another"))).toEqual([]);
    expect(repo.forgetAcceptedFinding("another", "A1")).toBe(false);
    expect(repo.forgetAcceptedFinding("proj", "A1")).toBe(true);
    expect(repo.listAcceptedFindings(sectionAt("/work/project", "proj"))).toHaveLength(1);
  });

  it("leaves its number to nobody else, because a reviewer that reads now may still name it", () => {
    const repo = ledger();
    const accept = (blockerText: string) => repo.recordFindingDecision({ section: sectionAt("/work/project", "proj"), blockerText, disposition: "accepted_risk" });
    accept("F2 " + TEXT);
    expect(repo.forgetAcceptedFinding("proj", "A1")).toBe(true);
    expect(repo.forgetAcceptedFinding("proj", "A1")).toBe(false);
    accept("src/page.ts:1 the colour");
    expect(repo.listAcceptedFindings(sectionAt("/work/project", "proj")).map(({ number }) => number)).toEqual(["A2"]);
    accept("F2 " + TEXT);
    expect(repo.listAcceptedFindings(sectionAt("/work/project", "proj")).map(({ number }) => number).sort()).toEqual(["A1", "A2"]);
  });

  it("is known again by its number, in whatever words a reviewer meets it", () => {
    const again = form({ findings: [finding({ number: "A1" })] });
    expect(stageResultProblems("review_fanout", again, run(), 0, new Set(["A1"]))).toEqual([]);
    expect(verdictOfStageResult("review_fanout", again)).toMatchObject({ status: "pass", blockers: [] });
    expect(notedFindings(again)).toEqual([]);
    const besideNew = form({ findings: [finding({ number: "A1" }), finding({ problem: "src/export.ts:9 loses the last row" })] });
    expect(verdictOfStageResult("review_fanout", besideNew).blockers).toEqual(["src/export.ts:9 loses the last row — a year is exported"]);
  });

  it("cannot be claimed with a number nobody gave, and asks the owner nothing", () => {
    expect(stageResultProblems("review_fanout", form({ findings: [finding({ number: "A7" })] }), run(), 0, new Set(["A1"])).join()).toContain("accepted nothing under that number");
    const asks = form({ status: "blocked", stopReason: "no_go", ownerNeed: "May they stay out?", findings: [finding({ number: "A1" })] });
    expect(stageResultProblems("review_fanout", asks, run(), 0, new Set(["A1"])).join()).toContain("has accepted every finding");
  });

  it("is shown to a reviewer only when it is about the files of the change", () => {
    const accepted = [
      { number: "A1", findingId: "x", text: TEXT }, { number: "A2", findingId: "y", text: "src/page.ts:1 the colour" }, { number: "A3", findingId: "z", text: "export.ts:2 a name" },
    ];
    expect(acceptedOnFiles(accepted, ["src/export.ts"]).map(({ number }) => number)).toEqual(["A1", "A3"]);
    const checks: HandoffStageThreadRecord = {
      stageThreadId: "st", pipelineId: "hp", stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host", role: "host", modelRole: "stage0", providerId: null,
      model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "green", blockers: [], error: null,
      createdAt: 1, updatedAt: 1, completedAt: 1,
    };
    const actions = planNextHandoffTransition(run({ stage: "stage0_verify" }), [checks], { type: "stage0.completed", ok: true, summary: "green" }, { acceptedFindings: accepted });
    const prompts = actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads.map(({ prompt }) => prompt) : []));
    expect(prompts).toHaveLength(1);
    for (const prompt of prompts) {
      expect(prompt).toContain("- A1 src/export.ts:7");
      expect(prompt).not.toContain("- A2 ");
    }
  });
});
