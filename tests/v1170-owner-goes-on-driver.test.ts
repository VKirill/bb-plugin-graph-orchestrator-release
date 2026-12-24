import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStage, type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { computeFindingId, stableHandoffThreadKey } from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** A stored run at the given stop, with a machine that can be plugged in and out. */
function setUp(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>>, accepted = new Set<string>(), receipt?: string) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  let now = 1_700_000_000_000;
  const repo = createHandoffSqliteRepo({
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
    },
  } as unknown as BbPluginApi, { nowFn: () => (now += 1) });
  repo.migrate();
  const starts: string[] = [];
  const keys: string[] = [];
  const prompts: string[] = [];
  const remembered: string[] = [];
  const models: (string | undefined)[] = [];
  const notices: { body: string; level: string }[] = [];
  const machine = { connected: true };
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: async ({ role, modelRole, threadKey, prompt, model }) => {
        starts.push(String(modelRole));
        keys.push(String(threadKey));
        prompts.push(prompt);
        models.push(model);
        return { ok: true, role, threadId: "thr-new-" + String(starts.length), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      },
    },
    coreBridgeService: {
      notifyThread: async ({ body, level }: { body: string; level: string }) => { notices.push({ body, level }); return { delivered: true, via: "vk-system-notice" }; },
      publishRealtime: () => undefined,
      inspectThreadCompletion: async () => ({ state: "active", output: null, error: null, lastActivityAt: now }),
    } as never,
    isHostConnected: () => machine.connected,
    resolveRoleModel: async (role) => role === "code-critic" ? { providerId: "codex", model: "gpt-6.3-astra" } : { providerId: "claude-code", model: "claude-opus-5-5" },
    runStage0Check: async () => ({ ok: true, summary: "green" }),
    autonomyLedgerRepo: { listAcceptedFindings: () => [...accepted].map((findingId, index) => ({ number: "A" + String(index + 1), findingId, text: "src/export.ts:7" })), recordFindingDecision: ({ blockerText }: { blockerText: string }) => { remembered.push(blockerText); }, getTrackRecord: () => null, recordFrictionEntries: () => undefined, recordOutcome: () => undefined } as never,
    ...(receipt === undefined ? {} : { deliverAndCleanup: async () => ({ ok: true, skipped: false, summary: receipt }) as never }),
    nowFn: () => (now += 1),
  });
  const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
    pipelineId: "hp-stop", runId: "run-stop", projectId: "proj-invented", environmentId: null, workspaceRoot: "/copies/run", hostId: "host-invented",
    parentThreadId: "thr-owner", routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only",
    maxFixRounds: 4, coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
    createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: ["research-arch"], reviewers: ["spec-critic", "code-critic"], riskZones: [] }, ...overrides,
  });
  const { pipelineId } = repo.createPipeline(input);
  const add = (stage: HandoffStage, stageKey: string, modelRole: string, role: HandoffStageThreadRecord["role"]): string => {
    const threadId = "thr-" + stageKey;
    repo.insertStageThreadSync({ pipelineId, stage, stageKey, threadId, role, modelRole, providerId: null, model: null, waveIndex: null, nodeId: null });
    return threadId;
  };
  return {
    repo, driver, starts, keys, prompts, remembered, models, notices, machine, add, pipelineId,
    pipeline: () => repo.getPipelineById(pipelineId)!,
    press: (action: "advance" | "continue") => driver.pauseOrResume({ runId: "run-stop", action }),
    handIn: async (threadId: string, form: object) => {
      expect(driver.submitStageResult(threadId, { status: "pass", summary: "Done.", ...form })).toMatchObject({ ok: true });
      await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
    },
  };
}

describe("a machine that was away for a day", () => {
  it.each<[HandoffStage, string, string]>([
    ["research_fanout", "research_fanout:research-arch", "research-arch"], ["content_draft", "content_draft:r0", "content-writer"],
    ["content_voice_review", "content_voice_review:r0", "voice-critic"], ["content_revise", "content_revise:r0", "content-writer"],
    // These only read, so nothing is half done and nobody has to repair anything.
    ["spec_architect", "spec_architect", "spec-architect"], ["plan_critic", "plan_critic:r0", "plan-critic"],
    ["review_fanout", "review_fanout:r0:code-critic", "code-critic"], ["merge_judge", "merge_judge:r0", "merge-judge"],
  ])("has its broken off work at %s started again once it is back", async (stage, stageKey, role) => {
    const env = setUp({ stage, ...(stage.startsWith("content") ? { workType: "content-post" } : {}) });
    env.repo.completeStageThread({ threadId: env.add(stage, stageKey, role, "docs-writer"), status: "failed", error: "host disconnected" });
    env.repo.updatePipelineState({ pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "infrastructure_offline", ownerNeed: "Restore the machine." });

    env.machine.connected = false;
    expect(await env.press("continue")).toMatchObject({ ok: true, pipeline: { status: "running", humanStopReason: null, ownerNeed: null } });
    await env.driver.reconcileRunningPipelines();
    expect(env.starts).toEqual([]);
    env.machine.connected = true;
    await env.driver.reconcileRunningPipelines();
    expect(env.starts).toEqual([role]);
    expect(env.pipeline()).toMatchObject({ stage, status: "running" });
  });

  it("does not repeat an agent that had answered; its question comes up again", async () => {
    const env = setUp({ stage: "research_fanout", routePlan: { version: 1, size: "normal", researchRays: ["research-arch", "research-deps"], reviewers: ["spec-critic"], riskZones: [] } });
    env.repo.completeStageThread({ threadId: env.add("research_fanout", "research_fanout:research-arch", "research-arch", "research-readonly"), status: "failed", error: "host disconnected" });
    env.repo.completeStageThread({
      threadId: env.add("research_fanout", "research_fanout:research-deps", "research-deps", "research-readonly"), status: "completed", verdict: "blocked",
      blockers: ["Which region?"], ownerStop: { reason: "owner_input", need: "Which region?" },
    });
    env.repo.updatePipelineState({ pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "infrastructure_offline", ownerNeed: "Restore the machine." });
    await env.press("continue");
    await env.driver.reconcileRunningPipelines();
    expect(env.starts).toEqual(["research-arch"]);
    await env.handIn("thr-new-1", {});
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Which region?" });
  });
});

describe("a second question while the run waits for the owner", () => {
  it("reaches the owner at once and whole, a limit before everything else", async () => {
    const env = setUp({});
    const [spec, code] = ["spec-critic", "code-critic"].map((kind) => env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"));
    const asks = (stopReason: string, ownerNeed: string) =>
      ({ status: "blocked", findings: [{ problem: "src/a.ts:1 " + ownerNeed, scenario: "the owner opens it", effect: "ordinary_use" }], stopReason, ownerNeed });
    const colour = "Blue or green? " + "The page has both. ".repeat(40).trim();
    const danger = "This deletes the orders of every customer. " + "Nobody can bring them back. ".repeat(30).trim();
    await env.handIn(spec!, asks("owner_input", colour));
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", ownerNeed: colour });
    await env.handIn(code!, asks("no_go", danger));

    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", humanStopReason: "no_go", ownerNeed: danger + "\n" + colour });
    expect(env.notices.at(-1)).toMatchObject({ level: "error" });
    expect(env.notices.at(-1)!.body).toContain(danger);
    // Both were heard, so the yes counts for both, also in later runs.
    expect(await env.press("advance")).toMatchObject({ ok: true, pipeline: { status: "completed" } });
    expect(env.remembered).toHaveLength(2);
    expect(env.notices.at(-1)!.body).toContain("with 2 open findings");
  });

  it("does not warn of a finding the owner accepted earlier, and has the others repaired", async () => {
    const finding = (problem: string) => ({ problem, scenario: "the owner exports orders", effect: "ordinary_use" });
    const known = { status: "blocked", findings: [finding("src/export.ts:7 leaves archived orders out")], stopReason: "no_go", ownerNeed: "May archived orders go?" };
    const earlier = setUp({});
    await earlier.handIn(earlier.add("review_fanout", "review_fanout:r0:code-critic", "code-critic", "critic"), known);
    const env = setUp({}, new Set(earlier.repo.listStageThreads(earlier.pipelineId)[0]!.blockers.map(computeFindingId)));
    const [spec, code] = ["spec-critic", "code-critic"].map((kind) => env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"));
    await env.handIn(spec!, { status: "blocked", findings: [finding("src/a.ts:1 the colour")], stopReason: "owner_input", ownerNeed: "Blue or green?" });
    await env.handIn(code!, { ...known, findings: [...known.findings, finding("src/export.ts:9 loses the last row")] });
    expect(env.pipeline()).toMatchObject({ humanStopReason: "owner_input", ownerNeed: "Blue or green?" });
    expect(env.notices).toHaveLength(1);
    expect(await env.press("advance")).toMatchObject({ ok: true, pipeline: { status: "running", stage: "fixer" } });
  });

  it("is shown first when an older version had kept it to itself", async () => {
    const env = setUp({});
    for (const [kind, need] of [["spec-critic", "Which currency?"], ["code-critic", "May archived orders be deleted?"]] as const) {
      env.repo.completeStageThread({
        threadId: env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"), status: "completed", verdict: "blocked", blockers: ["src/a.ts:1 " + need],
        ownerStop: { reason: kind === "spec-critic" ? "owner_input" : "no_go", need },
      });
    }
    env.repo.updatePipelineState({ pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Which currency?" });
    expect(await env.press("advance")).toMatchObject({ ok: false, reasonCode: "another_question", pipeline: { status: "awaiting_human", humanStopReason: "no_go" } });
    expect(env.notices.at(-1)!.body).toContain("May archived orders be deleted?");
    expect(await env.press("advance")).toMatchObject({ ok: true, pipeline: { status: "completed" } });
  });

  it("is not taken for answered when it was none", async () => {
    const env = setUp({});
    const [spec, code] = ["spec-critic", "code-critic"].map((kind) => env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"));
    const finding = (problem: string) => ({ problem, scenario: "the owner exports orders", effect: "ordinary_use" });
    await env.handIn(spec!, { status: "blocked", findings: [finding("src/a.ts:1 the colour")], stopReason: "owner_input", ownerNeed: "Blue or green?" });
    await env.handIn(code!, { status: "blocked", findings: [finding("src/export.ts:9 loses the last row")], stopReason: "no_progress", ownerNeed: "The row is lost again." });
    expect(await env.press("advance")).toMatchObject({ ok: true, pipeline: { status: "running", stage: "fixer" } });
  });

  it("does not hold the run when there are more questions than can be stored", async () => {
    const env = setUp({});
    for (const [index, kind] of ["spec-critic", "code-critic"].entries()) {
      env.repo.completeStageThread({
        threadId: env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"), status: "completed", verdict: "blocked", blockers: ["src/a.ts:" + String(index)],
        ownerStop: { reason: "owner_input", need: kind + " asks. ".repeat(700) },
      });
    }
    env.repo.updatePipelineState({
      pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "owner_input",
      ownerNeed: "spec-critic" + " asks. ".repeat(700) + "\ncode-critic" + " asks. ".repeat(700),
    });
    expect(await env.press("advance")).toMatchObject({ ok: true, pipeline: { status: "completed" } });
  });

  it("reaches the repair whole and before the findings", async () => {
    const env = setUp({});
    const need = (about: string) => ("Decide about " + about + ". ").repeat(28) + "Except the last " + about + ".";
    for (const [kind, about] of [["spec-critic", "invoice"], ["code-critic", "order"]] as const) {
      await env.handIn(env.add("review_fanout", "review_fanout:r0:" + kind, kind, "critic"), {
        status: "blocked", stopReason: "owner_input", ownerNeed: need(about),
        findings: Array.from({ length: 9 }, (_, index) => ({ problem: "src/" + about + ".ts:" + String(index) + " is wrong", scenario: "every " + about, effect: "ordinary_use" })),
      });
    }
    await env.press("continue");
    for (const about of ["invoice", "order"]) expect(env.prompts.at(-1)).toContain("Except the last " + about + ".");
    // They take no place away from the findings.
    for (const about of ["invoice", "order"]) {
      for (let index = 0; index < 9; index += 1) expect(env.prompts.at(-1)).toContain("src/" + about + ".ts:" + String(index) + " is wrong");
    }
  });
});

it("tells where the work went, however long the summary is", async () => {
  const receipt = "pushed to feat/account-recovery · not merged into main, because the run started from feat/account-recovery";
  const env = setUp({ stage: "merge_judge" }, new Set(), receipt);
  env.repo.completeStageThread({ threadId: env.add("review_fanout", "review_fanout:r0:spec-critic", "spec-critic", "critic"), status: "completed", verdict: "pass" });
  env.repo.completeStageThread({ threadId: env.add("review_fanout", "review_fanout:r0:code-critic", "code-critic", "critic"), status: "completed", verdict: "pass" });
  env.repo.updatePipelineState({ pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Take it?" });
  await env.press("advance");
  expect(env.notices.at(-1)!.body).toContain(receipt);
});

it("says so when nothing can be started any more", async () => {
  const env = setUp({ stage: "content_draft", workType: "content-post" });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const threadId = env.add("content_draft", "content_draft:r0" + (attempt === 0 ? "" : ":retry" + String(attempt)), "content-writer", "docs-writer");
    env.repo.completeStageThread({ threadId, status: "completed", verdict: "fail", blockers: ["too short"] });
  }
  env.repo.updatePipelineState({ pipelineId: env.pipelineId, status: "awaiting_human", humanStopReason: "no_progress" });
  for (const action of ["advance", "continue"] as const) {
    expect(await env.press(action)).toMatchObject({ ok: false, reasonCode: "advance_not_available", message: expect.stringContaining("as many agents as it may") as string });
  }
  expect(env.pipeline().status).toBe("awaiting_human");
});

it("repeats a saved start under the key it was saved with, also one an older version saved without the files", async () => {
  const env = setUp({ routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic"], riskZones: [] } });
  const stageKey = "review_fanout:r0:spec-critic";
  const threadKey = stableHandoffThreadKey(env.pipelineId, stageKey);
  env.repo.setReviewChange(env.pipelineId, {
    patchPath: ".orchestrator/tmp/change-r0.patch", baseCommit: "a".repeat(40), tree: "1".repeat(40), headCommit: "a".repeat(40), round: "r0",
    fileCount: 1, added: 1, deleted: 0, files: [{ path: "src/a.ts", added: 1, deleted: 0, omitted: false }], otherPaths: [], otherPathCount: 0,
  });
  env.repo.recordPendingSpawn({
    pipelineId: env.pipelineId, stage: "review_fanout", stageKey,
    spec: { stage: "review_fanout", thread: { stageKey, threadKey, role: "critic", modelRole: "spec-critic", title: "Review", prompt: "Review it.", waveIndex: null, nodeId: null } },
  });
  await env.driver.reconcileRunningPipelines();
  expect(env.keys).toEqual([threadKey]);
});

it("gives the code to a model of another company than the one that repaired it", async () => {
  const env = setUp({ stage: "fixer" });
  env.repo.updatePipelineState({ pipelineId: env.pipelineId, fixRound: 1 });
  const write = (stage: HandoffStage, stageKey: string, modelRole: string, providerId: string, model: string, role: "code-worker" | "critic" = "code-worker") => {
    const threadId = "thr-" + stageKey;
    env.repo.insertStageThreadSync({ pipelineId: env.pipelineId, stage, stageKey, threadId, role, modelRole, providerId, model, waveIndex: null, nodeId: null });
    return threadId;
  };
  env.repo.completeStageThread({ threadId: write("wave_exec", "wave_exec:w0:K1", "code-worker", "claude-code", "claude-sonnet-5-6"), status: "completed", verdict: "pass" });
  env.repo.completeStageThread({
    threadId: write("review_fanout", "review_fanout:r0:code-critic", "code-critic", "codex", "gpt-6.3-astra", "critic"), status: "completed", verdict: "fail", blockers: ["src/a.ts:1 broken"],
  });
  await env.handIn(write("fixer", "fixer:r1", "fixer-strong", "codex", "gpt-6.3-astra"), { prevention: { stage: "structure", how: "The type forbids it." } });
  expect(env.starts).toEqual(["code-critic"]);
  expect(env.models).toEqual(["claude-opus-5-5"]);
});
