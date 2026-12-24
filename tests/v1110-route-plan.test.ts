import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffRoutePlan,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { ReviewChange, ReviewChangeFile } from "@/src/contracts/run-workspace-schemas";
import {
  buildHierarchicalStagePrompt,
  buildRoutePlan,
  CARD_MAX_FILES,
  changeStayedTiny,
  classifyRepoPath,
  evaluateHandoffAutoTriage,
  explainRoutePlan,
  matchesRiskZone,
  planNextHandoffTransition,
  reviewersForRoutePlan,
  riskTagsOfPaths,
  riskTierOfRun,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";
import {
  createAutonomyLedgerSqliteRepo,
  createHandoffDriverService,
  createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";
import { wholeProject } from "./fixtures/sections";

const ZONES = ["migrations/**", "**/billing/**", "auth/**", "AGENTS.md"];
/** How the one reviewer is told to look for attacks as well. */
const SECURITY_CHECK = "auth bypass, path traversal";

function triage(goal: string, extra: Partial<Parameters<typeof evaluateHandoffAutoTriage>[0]> = {}) {
  return evaluateHandoffAutoTriage({
    requestedRouteKind: "fix", requestedWorkType: "backend", title: "Invented task", goal,
    slopFreeZones: ZONES, defaultParallelResearchEnabled: true, ...extra,
  });
}

function change(files: (Partial<ReviewChangeFile> & { path: string })[], fileCount = files.length): ReviewChange {
  return {
    patchPath: ".graph-orchestrator/change-r0.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0",
    fileCount, added: 1, deleted: 0, files: files.map((file) => ({ added: 5, deleted: 1, omitted: false, ...file })),
  };
}

function plan(overrides: Partial<HandoffRoutePlan> = {}): HandoffRoutePlan {
  return { version: 1, size: "tiny", researchRays: [], reviewers: ["code-critic"], riskZones: ZONES, ...overrides };
}

function pipeline(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-1110", runId: "run-1110", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run-1110", hostId: "host-invented", parentThreadId: null, routeKind: "feature",
    workType: "backend", title: "Invented run", goal: "Reach the invented goal.", qualityLoopMode: "blockers-only",
    maxFixRounds: 2, coderFixAttempts: 1, fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3,
    pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "spec_architect", status: "running", fixRound: 0,
    currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null, ...overrides,
  });
}

function task(nodeId: string, ownsPaths: string[]): HandoffWaveTask {
  return { nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths, dependsOn: [], doneWhen: ["It works"] };
}

function spawned(actions: readonly HandoffPlannerAction[]): string[] {
  return actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads.map((thread) => thread.modelRole) : []));
}

describe("the size of a task", () => {
  it("stays tiny for a typo whose request forbids touching secrets and payments", () => {
    const decision = triage("Fix the typo in src/ui/greeting.ts. Do not log secrets, do not touch payments or auth.");
    expect(decision).toMatchObject({ effectiveRouteKind: "fix", routeSize: "tiny", effectiveParallelResearch: false });
    expect(decision.signals.highRiskHits).toEqual([]);
  });

  it("stays tiny for the first live run of v1.10.0, which got three research passes, a plan and three reviewers", () => {
    const decision = triage([
      "Result: the settings screen no longer shows two fields. No code reads either value.",
      "Files:",
      "- src/modules/pm-room/ui/orchestrator-settings-section.tsx: remove the fields.",
      "- tests/night-reviewer-ui.test.tsx: add one test there.",
      "- docs/m2-m3-memory-hub-and-pm-room.md: note it on the two rows.",
      "Done when:",
      "1. The section contains neither field.",
      "2. The neighbouring fields are still rendered.",
      "3. Saved settings still load and save.",
    ].join("\n"));
    expect(decision).toMatchObject({ effectiveRouteKind: "fix", routeSize: "tiny", upgraded: false });
  });

  it("does not grow with list items or length while the request fits one card", () => {
    const short = triage("Fix rounding in src/money/round.ts.");
    const long = triage("Fix rounding in src/money/round.ts.\n" + Array.from({ length: 12 }, (_, i) => `${i + 1}. Case ${i}: ${"x".repeat(150)}`).join("\n"));
    expect(long.routeSize).toBe(short.routeSize);
    expect(long.effectiveRouteKind).toBe("fix");
  });

  it("asks for a plan when the request does not fit one card", () => {
    const decision = triage("Fix rounding in src/money/round.ts. " + "x".repeat(2_500));
    expect(decision).toMatchObject({ effectiveRouteKind: "feature", routeSize: "normal", effectiveParallelResearch: false });
    expect(decision.reasons.join(" ")).toContain("has to be split");
  });

  it("counts source files only, keeps one cohesive slice a repair and needs a plan beyond it", () => {
    const files = (count: number) => Array.from({ length: count }, (_, i) => `src/core/part${i}.ts tests/part${i}.test.ts`).join(" ");
    expect(triage("Fix " + files(3)).routeSize).toBe("tiny");
    expect(triage("Fix " + files(4))).toMatchObject({ routeSize: "normal", effectiveRouteKind: "fix" });
    expect(triage("Fix " + files(6))).toMatchObject({ routeSize: "large", effectiveRouteKind: "fix" });
    expect(triage("Fix " + files(CARD_MAX_FILES))).toMatchObject({ effectiveRouteKind: "fix" });
    expect(triage("Fix " + files(CARD_MAX_FILES + 1))).toMatchObject({ effectiveRouteKind: "feature", effectiveParallelResearch: false });
    expect(triage("Fix src/core/a.ts, src/api/b.ts and src/web/c.ts")).toMatchObject({ effectiveRouteKind: "feature" });
  });

  it("starts one research pass only when the cause or the place is unknown", () => {
    expect(triage("Not sure why uploads fail in src/upload/send.ts")).toMatchObject({
      routeSize: "unclear", effectiveRouteKind: "feature", effectiveParallelResearch: true,
    });
    expect(triage("Add an export button", { requestedRouteKind: "feature" })).toMatchObject({ routeSize: "unclear", effectiveParallelResearch: true });
    expect(triage("Add an export button", { requestedRouteKind: "feature", parallelResearchEnabled: false }).effectiveParallelResearch).toBe(false);
    expect(triage("Add an export button", { requestedRouteKind: "feature", defaultParallelResearchEnabled: false }).effectiveParallelResearch).toBe(false);
    expect(triage("Add export in src/export/csv.ts", { requestedRouteKind: "feature" }).effectiveParallelResearch).toBe(false);
  });

  it("does not take a forbidden redesign for a redesign", () => {
    expect(triage("Fix the gap in src/ui/card.css, without a redesign.").effectiveRouteKind).toBe("fix");
    expect(triage("Поправь отступ в src/ui/card.css без редизайна.").effectiveRouteKind).toBe("fix");
    expect(triage("Сделай редизайн карточки в src/ui/card.css.").effectiveRouteKind).toBe("feature");
  });
});

describe("risk of a task", () => {
  it("comes from file names in any spelling and not from similar words", () => {
    expect(riskTagsOfPaths(["src/api/paymentWebhook.ts"])).toEqual(["payments/billing"]);
    expect(riskTagsOfPaths(["src/lib/auth.ts"])).toEqual(["auth/security"]);
    expect(riskTagsOfPaths(["db/migrations/004_users.sql"])).toEqual(["database/migrations"]);
    expect(riskTagsOfPaths([".github/workflows/release.yml"])).toEqual(["deploy/infra"]);
    expect(riskTagsOfPaths(["src/authors/list.ts", "src/design/tokens.ts", "src/session/list.ts"], ZONES)).toEqual([]);
    expect(riskTagsOfPaths(["tests/auth.test.ts", "docs/billing.md", "package-lock.json"], ZONES)).toEqual([]);
  });

  it("matches the zones of the settings by whole names", () => {
    expect(matchesRiskZone("src/billing/quota.ts", "**/billing/**")).toBe(true);
    expect(matchesRiskZone("src/authors/list.ts", "auth/**")).toBe(false);
    expect(matchesRiskZone("db/004.sql", "db/*.sql")).toBe(true);
    expect(matchesRiskZone("db/004.sql", "**")).toBe(false);
  });

  it("has the one reviewer look for attacks without a longer route", () => {
    const decision = triage("Fix the refund rounding in src/billing/refund.ts.");
    expect(decision).toMatchObject({ effectiveRouteKind: "fix", routeSize: "tiny", riskTier: "high", quickLoopEligible: false });
    const built = buildRoutePlan({
      routeKind: "fix", workType: "backend", size: "tiny", knownPaths: decision.knownPaths ?? [],
      riskTags: decision.signals.highRiskHits, riskZones: ZONES, researchRays: [],
    });
    expect(built?.reviewers).toEqual(["code-critic"]);
    const read = buildHierarchicalStagePrompt("review_fanout", pipeline({
      stage: "review_fanout", routeKind: "fix", riskTier: decision.riskTier, routePlan: built,
    }), { criticKind: "code-critic" });
    expect(read).toContain(SECURITY_CHECK);
  });

  it("knows tests, documents and lock files", () => {
    expect(["src/a.test.ts", "tests/a.ts", "pkg/test_a.py", "e2e/login.ts"].map(classifyRepoPath)).toEqual(["test", "test", "test", "test"]);
    expect(["README.md", "docs/a.png", "requirements.txt", "yarn.lock", "src/spec-planner/a.ts"].map(classifyRepoPath))
      .toEqual(["doc", "doc", "code", "generated", "code"]);
  });
});

describe("the answer to a start", () => {
  const plan = (extra: Partial<HandoffRoutePlan>): HandoffRoutePlan =>
    ({ version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [], ...extra });

  it("names the stages that come and says why others do not", () => {
    expect(explainRoutePlan("fix", plan({ size: "tiny" }), 0)).toBe(
      "Stages: coder → project checks → code-critic → delivery. Left out: research (nothing in the request is unknown); architect (one small task).",
    );
    expect(explainRoutePlan("feature", plan({ direct: true }), 1)).toBe(
      "Stages: coder → project checks → code-critic → delivery. Left out: research (nothing in the request is unknown); architect (one cohesive task).",
    );
    expect(explainRoutePlan("feature", plan({ researchRays: ["research-arch"], reviewers: ["spec-critic", "code-critic", "security-critic"] }), 0)).toBe(
      "Stages: research → architect → coders → project checks → spec-critic + code-critic + security-critic → delivery.",
    );
  });
});

describe("the reviewers of a run", () => {
  it("are one, whatever the real change is, and who already read the run stays", () => {
    for (const reviewChange of [
      null, change([{ path: "src/a.ts", added: 390, deleted: 20 }]), change([{ path: "src/login/form.ts" }]), change([{ path: "src/a.ts" }], 301),
    ]) expect(reviewersForRoutePlan(plan(), reviewChange)).toEqual(["code-critic"]);
    expect(reviewersForRoutePlan(plan(), null, ["security-critic", "spec-critic", "code-critic"]))
      .toEqual(["spec-critic", "code-critic", "security-critic"]);
  });

  it("starts exactly this reviewer after the checks, told to look for attacks where the change is risky", () => {
    const passed = { type: "stage0.completed" as const, ok: true, summary: "green" };
    const run = (reviewChange: ReviewChange) => planNextHandoffTransition(
      pipeline({ stage: "stage0_verify", routeKind: "fix", routePlan: plan(), reviewChange }), [], passed,
    );
    const asked = (reviewChange: ReviewChange) => run(reviewChange)
      .flatMap((action) => (action.type === "spawn_threads" ? action.threads : [])).map((thread) => thread.prompt).join();
    expect(spawned(run(change([{ path: "src/a.ts" }])))).toEqual(["code-critic"]);
    expect(spawned(run(change([{ path: "src/billing/a.ts" }])))).toEqual(["code-critic"]);
    expect(asked(change([{ path: "src/billing/a.ts" }]))).toContain(SECURITY_CHECK);
    expect(asked(change([{ path: "src/a.ts" }]))).not.toContain(SECURITY_CHECK);
    expect(spawned(planNextHandoffTransition(pipeline({ stage: "stage0_verify" }), [], passed))).toEqual(["code-critic"]);
  });

  it("skips the review of a trusted tiny fix only while the change is known and tiny", () => {
    const finished = (reviewChange: ReviewChange | null) => planNextHandoffTransition(
      pipeline({ stage: "stage0_verify", routeKind: "fix", quickLoopEligible: true, routePlan: plan(), reviewChange }),
      [], { type: "stage0.completed", ok: true, summary: "green" }, { directQuickLoopDelivery: true },
    ).some((action) => action.type === "mark_status" && action.status === "completed");
    expect(finished(change([{ path: "src/a.ts" }]))).toBe(true);
    expect(finished(null)).toBe(false);
    expect(finished(change([{ path: "src/auth.ts" }]))).toBe(false);
    expect(finished(change(["a", "b", "c", "d"].map((name) => ({ path: "src/" + name + ".ts" }))))).toBe(false);
    expect(changeStayedTiny(plan({ size: "normal" }), change([{ path: "src/a.ts" }]))).toBe(false);
  });

  it("raises the risk of a run by its real change and never lowers it", () => {
    expect(riskTierOfRun({ riskTier: "low", routePlan: plan(), reviewChange: change([{ path: "src/auth.ts" }]) })).toBe("high");
    expect(riskTierOfRun({ riskTier: "high", routePlan: plan(), reviewChange: change([{ path: "src/a.ts" }]) })).toBe("high");
    expect(riskTierOfRun({ riskTier: "low", routePlan: null, reviewChange: null })).toBe("low");
  });

  it("makes the only reviewer answer for the goal", () => {
    const earlier = (modelRole: string) => ({ stage: "review_fanout", modelRole }) as HandoffStageThreadRecord;
    const prompt = (routePlan: HandoffRoutePlan | null, criticKind: string, upstreamStageThreads: HandoffStageThreadRecord[] = []) =>
      buildHierarchicalStagePrompt("review_fanout", pipeline({ stage: "review_fanout", routePlan }), { criticKind, upstreamStageThreads });
    expect(prompt(plan(), "code-critic")).toContain("you also answer for the goal");
    // A run that an earlier version started keeps its several reviewers, and only one of them answers for the goal.
    const several = [earlier("spec-critic"), earlier("code-critic"), earlier("security-critic")];
    expect(prompt(plan(), "security-critic", several)).not.toContain("you also answer for the goal");
    expect(prompt(plan(), "code-critic", several)).not.toContain("you also answer for the goal");
    expect(prompt(plan(), "visual-critic", [earlier("visual-critic")])).toContain("you also answer for the goal");
    expect(prompt(null, "code-critic")).not.toContain("you also answer for the goal");
  });
});

describe("the plan of a normal task", () => {
  const architectPassed = (tasks: HandoffWaveTask[]): HandoffStageThreadRecord => ({
    stageThreadId: "st-arch", pipelineId: "hp-1110", stage: "spec_architect", stageKey: "spec_architect", threadId: "thr-arch",
    role: "pm-readonly", modelRole: "spec-architect", providerId: null, model: null, waveIndex: null, nodeId: null,
    status: "completed", verdict: "pass", mergeLane: null, waveTasks: tasks, summary: "planned", blockers: [], error: null,
    createdAt: 2, updatedAt: 2, completedAt: 2,
  });
  const next = (routePlan: HandoffRoutePlan | null, tasks: HandoffWaveTask[]) => spawned(planNextHandoffTransition(
    pipeline({ routePlan }), [architectPassed(tasks)], { type: "manual.resume" },
  ));

  it("goes straight to the coder when it is one harmless task with named files", () => {
    expect(next(plan({ size: "normal" }), [task("one", ["src/a.ts", "tests/a.test.ts"])])).toEqual(["code-worker"]);
  });

  it("is checked by the program alone when it is merely split or large", () => {
    expect(next(plan({ size: "normal" }), [task("one", ["src/a.ts"]), task("two", ["src/b.ts"])])).toEqual(["code-worker", "code-worker"]);
    expect(next(plan({ size: "normal" }), [task("one", [])])).toEqual(["code-worker"]);
    expect(next(plan({ size: "large" }), [task("one", ["src/a.ts"])])).toEqual(["code-worker"]);
  });

  it("is reviewed first when it is risky, long or has no route plan", () => {
    expect(next(plan({ size: "normal" }), [task("one", ["src/billing/a.ts"])])).toEqual(["plan-critic"]);
    expect(next(plan({ size: "normal" }), [0, 1, 2].map((wave) => ({
      ...task("t" + String(wave), ["src/" + String(wave) + ".ts"]), waveIndex: wave, dependsOn: wave === 0 ? [] : ["t" + String(wave - 1)],
    })))).toEqual(["plan-critic"]);
    expect(spawned(planNextHandoffTransition(
      pipeline({ routePlan: plan({ size: "normal" }), riskTier: "high" }), [architectPassed([task("one", ["src/a.ts"])])], { type: "manual.resume" },
    ))).toEqual(["plan-critic"]);
    // A pattern hides the size, so the architect has to name the files first.
    expect(next(plan({ size: "normal" }), [task("one", ["src/**"])])).toEqual(["spec-architect"]);
    expect(next(null, [task("one", ["src/a.ts"])])).toEqual(["plan-critic"]);
  });

  it("rests on one research pass that is told so", () => {
    const actions = planNextHandoffTransition(
      pipeline({ stage: "research_fanout", routePlan: plan({ size: "unclear", researchRays: ["research-arch"] }) }),
      [], { type: "pipeline.started" },
    );
    expect(spawned(actions)).toEqual(["research-arch"]);
    const thread = actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : []))[0]!;
    expect(thread.prompt).toContain("the only one of this run");
    expect(spawned(planNextHandoffTransition(pipeline({ stage: "research_fanout" }), [], { type: "pipeline.started" }))).toHaveLength(3);
  });
});

describe("a stored run", () => {
  function setup() {
    const db = new Database(":memory:");
    const bb = {
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); },
      },
    } as unknown as BbPluginApi;
    const repo = createHandoffSqliteRepo(bb);
    repo.migrate();
    const ledger = createAutonomyLedgerSqliteRepo(bb);
    let count = 0;
    const roles: string[] = [];
    const checks = { blockers: [] as string[], change: change([{ path: "src/a.ts" }]) };
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      autonomyLedgerRepo: ledger,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async (args: { role: string; modelRole?: string }) => {
          roles.push(args.modelRole ?? args.role);
          return { ok: true, role: args.role, threadId: "thr-" + String(++count), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
        }),
      },
      coreBridgeService: { notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })), publishRealtime: vi.fn() },
      runStage0Check: vi.fn(async () => ({
        ok: checks.blockers.length === 0, summary: "checked", blockers: checks.blockers, reviewChange: checks.change,
      })),
      getSettings: () => ({ slopFreeZones: ZONES, coderFixAttempts: 1, fixerEscalationAttempts: 1, parallelResearchEnabled: true }),
    });
    const idle = (thread: number, extra = "") => driver.handleThreadIdle({
      threadId: "thr-" + String(thread), lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: done\nHANDOFF_BLOCKERS: []" + extra,
    });
    return { db, repo, ledger, driver, roles, idle, checks };
  }
  const start = { runId: "run-tiny", projectId: "proj-invented", routeKind: "fix" as const, title: "Fix", goal: "Fix src/a.ts." };

  it("keeps its route plan and walks the short route: coder, one reviewer", async () => {
    const env = setup();
    const started = await env.driver.startPipeline(start);
    expect(started.pipeline?.routePlan).toEqual(plan({ repair: true }));
    expect(env.repo.getPipelineByRunId("run-tiny")?.routePlan).toEqual(plan({ repair: true }));
    expect(env.driver.submitStageResult("thr-1", complete(env.repo, "thr-1", { status: "pass", summary: "Repaired." }))).toMatchObject({ ok: true });
    await env.idle(1);
    expect(env.driver.submitStageResult("thr-2", complete(env.repo, "thr-2", { status: "pass", summary: "Read the change, found nothing.", findings: [] }))).toMatchObject({ ok: true });
    await env.idle(2);
    expect(env.roles).toEqual(["code-worker", "code-critic"]);
    expect(env.repo.getPipelineByRunId("run-tiny")?.status).toBe("completed");
    expect(env.ledger.getTrackRecord(wholeProject("proj-invented"), "backend", "low")).toMatchObject({ cleanStreak: 1 });
    env.db.close();
  });

  it("earns no trust when it needed a repair", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    env.checks.blockers = ["npm test failed: invented"];
    await env.idle(1);
    env.checks.blockers = [];
    await env.idle(2);
    await env.idle(3);
    await env.idle(4, "\nHANDOFF_MERGE_LANE: green");
    expect(env.repo.getPipelineByRunId("run-tiny")).toMatchObject({ status: "completed", fixRound: 1 });
    expect(env.ledger.getTrackRecord(wholeProject("proj-invented"), "backend", "low")).toBeNull();
    env.db.close();
  });

  const card = (id: string, dependsOn: string[] = []) => ({
    id, result: "Result " + id, doneWhen: [{ text: "Works", check: "npm test" }], files: ["src/" + id + ".ts"], dependsOn,
  });

  it("with cards starts the free coders at once, without research, architect or plan review", async () => {
    const env = setup();
    const started = await env.driver.startPipeline({
      ...start, routeKind: "feature", cards: [card("K1"), card("K2"), card("K3", ["K1"])],
    });
    expect(started).toMatchObject({ ok: true, pipeline: { stage: "wave_exec", routePlan: { size: "large", fromCards: true } } });
    expect(started.message).toBe(
      "Stages: one coder per card (3) → project checks → code-critic → delivery. " +
      "Left out: research (the cards name the files); architect (the cards are the plan).",
    );
    expect(env.roles).toEqual(["code-worker", "code-worker"]);
    await env.idle(1);
    await env.idle(2);
    expect(env.roles).toHaveLength(3);
    await env.idle(3);
    expect(env.roles.slice(3)).toEqual(["code-critic"]);
    expect(env.repo.getPipelineByRunId("run-tiny")?.waveTasks.map((entry) => entry.doneWhen)).toEqual([
      ["K1.1 Works [check: npm test]"], ["K2.1 Works [check: npm test]"], ["K3.1 Works [check: npm test]"],
    ]);
    env.db.close();
  });

  it("does not start when the cards need changes, and the corrected call then starts under the same name", async () => {
    const env = setup();
    const refused = async (input: object) => {
      const answer = await env.driver.startPipeline({ ...start, ...input } as Parameters<typeof env.driver.startPipeline>[0]);
      expect(answer).toMatchObject({ ok: false, pipeline: null });
      return answer;
    };
    const large = { ...card("K1"), files: Array.from({ length: CARD_MAX_FILES + 1 }, (_, index) => "src/" + String(index) + ".ts") };
    expect((await refused({ cards: [large] })).message).toContain("K1 owns 21 files, the limit is 20");
    expect((await refused({ cards: [card("K1", ["K9"])] })).message).toContain("unknown dependency K9");
    expect((await refused({ cards: [card("K1", ["K2"]), card("K2", ["K1"])] })).message).toContain("cycle");
    expect((await refused({ cards: [card("K1"), card("K1")] })).message).toContain("duplicate");
    expect((await refused({ cards: [card("K1")], waveTasks: [task("one", ["src/a.ts"])] })).reasonCode).toBe("cards_or_wave_tasks");
    expect((await refused({ cards: [card("K1")], routeKind: "research" })).reasonCode).toBe("cards_not_for_this_route");
    expect(env.roles).toEqual([]);
    expect(env.repo.getPipelineByRunId("run-tiny")).toBeNull();
    expect(await env.driver.startPipeline({ ...start, cards: [card("K1")] })).toMatchObject({ ok: true });
    env.db.close();
  });

  it("without a route plan keeps the fixed stages", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    env.db.prepare("UPDATE handoff_pipelines SET route_plan_json = NULL").run();
    expect(env.repo.getPipelineByRunId("run-tiny")?.routePlan).toBeNull();
    await env.idle(1);
    expect(env.roles).toEqual(["code-worker", "code-critic"]);
    env.db.close();
  });
});
