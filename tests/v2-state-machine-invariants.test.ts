import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  v2RunRecordSchema,
  v2StageRecordSchema,
  type V2RunRecord,
  type V2Slice,
  type V2StageRecord,
} from "@/src/contracts/v2-schemas";
import {
  planV2Next,
  validateV2Slices,
  v2ReaderIsIndependent,
  type V2PlannerAction,
  type V2RoleModels,
} from "@/src/modules/execution-pool";

const CROSS_MODELS: V2RoleModels = {
  planner: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
  coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
  critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
  "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
};

function makeSlices(count: number): V2Slice[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `slice-${idx + 1}`,
    title: `Slice ${idx + 1}`,
    task: `Implement slice ${idx + 1}`,
    ownsPaths: [`src/slice-${idx + 1}.ts`],
    dependsOn: idx === 0 ? [] : [`slice-${idx}`],
    doneWhen: [`Slice ${idx + 1} works`],
  }));
}

function makeInitialRun(): V2RunRecord {
  return v2RunRecordSchema.parse({
    runId: "run-prop",
    projectId: "proj-1",
    title: "Property test run",
    goal: "Build feature safely",
    status: "running",
    stage: "plan_slices",
    createdAt: 1000,
    updatedAt: 1000,
  });
}

function applyRunPatch(run: V2RunRecord, patch: Extract<V2PlannerAction, { type: "update_run" }>["patch"], now: number): V2RunRecord {
  const { data, ...rest } = patch;
  return {
    ...run,
    ...rest,
    data: data === undefined ? run.data : { ...run.data, ...data },
    updatedAt: now,
  };
}

describe("v2 state machine invariants", () => {
  it("validates 1-3 acyclic slices and rejects >3, cycles, or escaping paths", () => {
    expect(validateV2Slices(makeSlices(1)).ok).toBe(true);
    expect(validateV2Slices(makeSlices(3)).ok).toBe(true);
    expect(validateV2Slices(makeSlices(4)).ok).toBe(false);
    expect(validateV2Slices([]).ok).toBe(false);

    const cyclic: V2Slice[] = [
      { id: "a", title: "A", task: "Do A", ownsPaths: ["src/a.ts"], dependsOn: ["b"], doneWhen: ["A ok"] },
      { id: "b", title: "B", task: "Do B", ownsPaths: ["src/b.ts"], dependsOn: ["a"], doneWhen: ["B ok"] },
    ];
    expect(validateV2Slices(cyclic).ok).toBe(false);

    const escaping: V2Slice[] = [
      { id: "a", title: "A", task: "Do A", ownsPaths: ["../outside.ts"], dependsOn: [], doneWhen: ["A ok"] },
    ];
    expect(validateV2Slices(escaping).ok).toBe(false);
  });

  it("enforces cross-model independence between writer and critic", () => {
    expect(
      v2ReaderIsIndependent(
        { providerId: "codex", model: "gpt-6.3-astra" },
        [{ providerId: "google", model: "gemini-4-hydrogen" }],
      ),
    ).toBe(true);
    expect(
      v2ReaderIsIndependent(
        { providerId: "claude-code", model: "claude-sonnet-4-6" },
        [{ providerId: "claude-code", model: "claude-opus-5-6" }],
      ),
    ).toBe(false);
    expect(
      v2ReaderIsIndependent(
        { providerId: null, model: null },
        [{ providerId: "google", model: "gemini-4-hydrogen" }],
      ),
    ).toBe(false);
  });

  it.each([
    { providerId: "google", model: "gemini-4-neon" },
    { providerId: null, model: null },
  ])("rejects a fail from $model without spending a repair round when independence is unproven", (reader) => {
    const run: V2RunRecord = { ...makeInitialRun(), stage: "review_change", slices: makeSlices(1) };
    const writer = v2StageRecordSchema.parse({
      runId: run.runId, stageKey: "code:1", stage: "code", role: "coder", sliceId: "slice-1",
      threadId: "author", providerId: "google", model: "gemini-4-hydrogen",
      status: "completed", verdict: "pass", createdAt: 1001, updatedAt: 1002,
    });
    const review = v2StageRecordSchema.parse({
      runId: run.runId, stageKey: "review:r0-1", stage: "review", role: "critic", threadId: "reader", ...reader,
      status: "completed", verdict: "fail", createdAt: 1003, updatedAt: 1004,
      result: { status: "fail", summary: "Crash", blockers: [{ problem: "Crash", sliceId: "slice-1" }] },
    });

    const { actions } = planV2Next({ run, stages: [writer, review], models: CROSS_MODELS, now: 1005 });
    expect(actions).toMatchObject([
      { type: "set_stage_verdict", stageKey: review.stageKey, verdict: "unavailable" },
      { type: "update_run", patch: { status: "awaiting_human", stopReason: "review_unavailable" } },
      { type: "notify_owner", reason: "review_unavailable" },
    ]);
    const update = actions.find((action) => action.type === "update_run")!;
    expect(applyRunPatch(run, update.patch, 1005)).toMatchObject({ reviewRound: 0, reviewFixCount: 0, strongFixCount: 0 });
  });

  it("satisfies bounded termination, single-writer, <=2 review rounds, and isolated build-fix budget across 1,000+ seeded runs", () => {
    const scenarioArb = fc.record({
      sliceCount: fc.integer({ min: 1, max: 3 }),
      planValidFirstTry: fc.boolean(),
      planValidSecondTry: fc.boolean(),
      stage0FailOutcomes: fc.array(fc.boolean(), { minLength: 10, maxLength: 20 }),
      reviewFailOutcomes: fc.array(fc.boolean(), { minLength: 5, maxLength: 10 }),
      sameCompanyCritic: fc.boolean(),
    });

    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        let now = 1000;
        let run = makeInitialRun();
        let stages: V2StageRecord[] = [];
        let stage0Idx = 0;
        let reviewIdx = 0;
        let planCalls = 0;
        let maxConcurrentWriters = 0;
        let steps = 0;

        const models: V2RoleModels = scenario.sameCompanyCritic
          ? {
              planner: CROSS_MODELS.coder!,
              coder: CROSS_MODELS.coder!,
              critic: CROSS_MODELS.coder!,
              "fixer-strong": CROSS_MODELS.coder!,
            }
          : CROSS_MODELS;

        const writerKinds = new Set(["code", "build_fix", "review_fix", "strong_fix"]);
        while (run.status === "running" && steps < 80) {
          steps += 1;
          now += 100;
          const activeWritersBefore = stages.filter(
            (st) => (st.status === "running" || st.status === "pending_spawn") && writerKinds.has(st.stage),
          ).length;
          const plan = planV2Next({ run, stages, models, now });
          expect(plan.actions.length).toBeGreaterThan(0);

          const startedWriters = plan.actions.filter(
            (a) => a.type === "start_agent" && writerKinds.has(a.step.kind),
          );
          maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWritersBefore + startedWriters.length);
          expect(activeWritersBefore + startedWriters.length).toBeLessThanOrEqual(1);

          for (const action of plan.actions) {
            if (action.type === "update_run") {
              run = applyRunPatch(run, action.patch, now);
            } else if (action.type === "record_unavailable_review") {
              stages.push(
                v2StageRecordSchema.parse({
                  runId: run.runId,
                  stageKey: action.stageKey,
                  stage: "review",
                  role: "program",
                  status: "completed",
                  verdict: "unavailable",
                  summary: action.summary,
                  data: { round: action.round },
                  createdAt: now,
                  updatedAt: now,
                  completedAt: now,
                }),
              );
            } else if (action.type === "set_stage_verdict") {
              stages = stages.map((st) =>
                st.stageKey === action.stageKey ? { ...st, verdict: action.verdict, summary: action.summary } : st,
              );
            } else if (action.type === "start_agent") {
              const { step } = action;
              // Never emits legacy v1 stages
              expect(["plan", "code", "build_fix", "review", "review_fix", "strong_fix"]).toContain(step.kind);

              let verdict: "pass" | "fail" = "pass";
              let result: V2StageRecord["result"] = { status: "pass", summary: "ok", blockers: [] };

              if (step.kind === "plan") {
                planCalls += 1;
                const valid = planCalls === 1 ? scenario.planValidFirstTry : scenario.planValidSecondTry;
                if (valid) {
                  result = { status: "pass", summary: "plan ready", blockers: [], slices: makeSlices(scenario.sliceCount) };
                } else {
                  verdict = "fail";
                  result = { status: "fail", summary: "bad plan", blockers: [{ problem: "invalid" }] };
                }
              } else if (step.kind === "review") {
                const fails = scenario.reviewFailOutcomes[reviewIdx % scenario.reviewFailOutcomes.length]!;
                reviewIdx += 1;
                if (fails) {
                  verdict = "fail";
                  const targetSlice = run.slices[0]?.id;
                  result = {
                    status: "fail",
                    summary: "found real bug",
                    blockers: [{ problem: "src/app.ts:10 crash", ...(targetSlice ? { sliceId: targetSlice } : {}) }],
                  };
                }
              }

              stages.push(
                v2StageRecordSchema.parse({
                  runId: run.runId,
                  stageKey: step.stageKey,
                  stage: step.kind,
                  sliceId: step.sliceId,
                  threadId: step.threadId ?? `thr-${steps}`,
                  role: step.role,
                  providerId: step.chatModel?.providerId ?? step.model?.providerId ?? null,
                  model: step.chatModel?.model ?? step.model?.model ?? null,
                  status: "completed",
                  verdict,
                  summary: result.summary,
                  result,
                  data: { round: step.round, ...(step.tree ? { tree: step.tree } : {}) },
                  createdAt: now,
                  updatedAt: now,
                  completedAt: now,
                }),
              );
            } else if (action.type === "run_checks") {
              const fails = scenario.stage0FailOutcomes[stage0Idx % scenario.stage0FailOutcomes.length]!;
              stage0Idx += 1;
              stages.push(
                v2StageRecordSchema.parse({
                  runId: run.runId,
                  stageKey: action.stageKey,
                  stage: "stage0",
                  sliceId: action.sliceId,
                  role: "program",
                  status: "completed",
                  verdict: fails ? "fail" : "pass",
                  summary: fails ? "build failed" : "all checks passed",
                  data: { round: action.round, ...(fails ? { blockers: ["Stage-0 build failed"] } : {}) },
                  createdAt: now,
                  updatedAt: now,
                  completedAt: now,
                }),
              );
              if (!fails) {
                run = {
                  ...run,
                  reviewChange: {
                    patchPath: ".orchestrator/change.diff",
                    baseCommit: "a".repeat(40),
                    headCommit: null,
                    tree: `tree-${stage0Idx}`,
                    round: "r0",
                    fileCount: 1,
                    added: 10,
                    deleted: 0,
                    files: [{ path: "src/slice-1.ts", added: 10, deleted: 0, omitted: false }],
                  },
                };
              }
            } else if (action.type === "deliver") {
              stages.push(
                v2StageRecordSchema.parse({
                  runId: run.runId,
                  stageKey: action.stageKey,
                  stage: "delivery",
                  role: "program",
                  status: "completed",
                  verdict: "pass",
                  summary: "delivered",
                  createdAt: now,
                  updatedAt: now,
                  completedAt: now,
                }),
              );
            }
          }
        }

        // Bounded termination
        expect(steps).toBeLessThan(80);
        expect(["completed", "awaiting_human", "failed", "closed"]).toContain(run.status);
        // Single writer at any instant
        expect(maxConcurrentWriters).toBeLessThanOrEqual(1);
        // Strictly <= 2 review repair rounds without owner intervention
        expect(run.reviewRound).toBeLessThanOrEqual(2);
        expect(run.reviewFixCount + run.strongFixCount).toBeLessThanOrEqual(2);
        // Build fix failures never consume review repair budget
        const buildFixStages = stages.filter((s) => s.stage === "build_fix");
        if (run.reviewRound === 0 && buildFixStages.length > 0) {
          expect(run.reviewFixCount).toBe(0);
          expect(run.strongFixCount).toBe(0);
        }
        // Same-company critic never produces a fake pass
        if (scenario.sameCompanyCritic) {
          expect(run.status).not.toBe("completed");
        }
      }),
      { numRuns: 1000, seed: 20261224 },
    );
  });
});
