import { describe, expect, it, vi } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStage, type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { planNextHandoffTransition, type HandoffPlannerAction } from "@/src/modules/execution-pool";
import { createBbRuntimeRepo } from "@/src/modules/core-bridge/server";
import { createHandoffDriverService, createRunWorkspaceService } from "@/src/modules/execution-pool/server";
import { wholeProject } from "./fixtures/sections";

const task = (nodeId: string, waveIndex = 0, dependsOn: string[] = []) =>
  ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn });

function run(stage: HandoffStage, overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env", workspaceRoot: "/copy", hostId: "host", parentThreadId: "thr-owner",
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
    stage, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1"), task("K2")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp", stage, stageKey, threadId: "thr-" + String(clock), role: "critic", modelRole: stage,
    providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "done",
    blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock, ...extra,
  };
}
const ASKS = { verdict: "blocked" as const, blockers: ["Blue or green?"] };
const coder = (nodeId: string, extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("wave_exec", "wave_exec:w" + String(extra.waveIndex ?? 0) + ":" + nodeId, { role: "code-worker", modelRole: "code-worker", nodeId, waveIndex: 0, ...extra });
const reviewer = (kind: string, extra: Partial<HandoffStageThreadRecord> = {}) => record("review_fanout", "review_fanout:r0:" + kind, { modelRole: kind, ...extra });
const checks = (key = "r0") => record("stage0_verify", "stage0_verify:" + key, { role: "host" });

/** What pressing "go on" leads to, in short. */
function goesOn(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[]): string[] {
  return planNextHandoffTransition(pipeline, records, { type: "manual.advance" }).flatMap((action: HandoffPlannerAction) =>
    action.type === "spawn_threads" ? action.threads.map(({ stageKey }) => stageKey)
      : action.type === "run_host_stage0" ? ["checks"] : action.type === "mark_status" && action.status === "completed" ? ["done"] : []);
}

describe("the owner lets a stopped run go on", () => {
  const read = [coder("K1"), coder("K2"), checks(), reviewer("spec-critic"), reviewer("code-critic")];
  const judge = record("merge_judge", "merge_judge:r0", { mergeLane: "yellow", verdict: "blocked" });

  it("and it is done only as it was checked and read", () => {
    expect(goesOn(run("merge_judge"), [...read, judge])).toEqual(["done"]);
    expect(goesOn(run("review_fanout"), [...read.slice(0, 4), reviewer("code-critic", ASKS)])).toEqual(["done"]);
  });

  it.each<[HandoffStage, HandoffStageThreadRecord]>([
    ["fixer", record("fixer", "fixer:r1", ASKS)],
    ["recovery_architect", record("recovery_architect", "recovery_architect:r1", ASKS)],
    // A repair of a closing round that stops is stored under the stage of the judge.
    ["merge_judge", record("fixer", "fixer:c1", { status: "failed", verdict: null, error: "timed out" })],
    ["merge_judge", record("fixer", "fixer:c1", ASKS)],
  ])("checks first what a repair left, also at %s", (stage, repair) => {
    expect(goesOn(run(stage), [...read, judge, repair])).toEqual(["checks"]);
  });

  it("checks a repair that broke off also when the judge has weighed it", () => {
    const broken = record("fixer", "fixer:c1", { status: "failed", verdict: null, error: "timed out" });
    const weighed = record("merge_judge", "merge_judge:c1", { mergeLane: "yellow", verdict: "blocked" });
    expect(goesOn(run("merge_judge", { closingRound: 1 }), [...read, judge, broken, weighed])).toEqual(["checks"]);
    // A route without checks has nobody but the judge.
    expect(goesOn(run("merge_judge", { routeKind: "docs", workType: "research-docs", waveTasks: [], closingRound: 1 }), [broken, weighed])).toEqual(["done"]);
  });

  it("has findings repaired that the question to the owner did not name", () => {
    const asking = [...read.slice(0, 3), reviewer("spec-critic", ASKS)];
    const other = (extra: Partial<HandoffStageThreadRecord>) => [...asking, reviewer("code-critic", { verdict: "fail", blockers: ["src/K1.ts:3 loses a line"], ...extra })];
    const answered = { reason: "none" as const, need: null };
    const steps = goesOn(run("review_fanout"), other({}).map((entry) => ({ ...entry, ...(entry.stage === "review_fanout" ? { ownerStop: answered } : {}) })));
    expect(steps).not.toContain("done");
    expect(steps[0]).toMatch(/^fixer:r1/);
    // Both questions were shown, in other words than the finding uses.
    const need = "May the line go?";
    expect(goesOn(run("review_fanout", { ownerNeed: "Blue or green?\n" + need }), other({ ownerStop: { reason: "none", need } }))).toEqual(["done"]);
    // A later stop, for example of the delivery, does not take back what the owner has answered.
    expect(goesOn(run("review_fanout", { ownerNeed: "Give access to the branch." }), other({ verdict: "pass", blockers: [] })
      .map((entry) => (entry.modelRole === "spec-critic" ? { ...entry, ownerStop: { reason: "none" as const, need: "Blue or green?" } } : entry)))).toEqual(["done"]);
    // Shown as what is left after all repairs: the owner takes it so.
    expect(goesOn(run("review_fanout", { humanStopReason: "no_progress", ownerNeed: null }), other({}))).toEqual(["done"]);
  });

  it("waits for a reviewer that is still reading, and asks one again that said nothing", () => {
    const asking = [...read.slice(0, 3), reviewer("code-critic", ASKS)];
    expect(goesOn(run("review_fanout"), [...asking, reviewer("spec-critic", { status: "running", verdict: null, completedAt: null })])).toEqual([]);
    expect(goesOn(run("review_fanout"), [...asking, reviewer("spec-critic", { status: "failed", verdict: null, error: "gone" })])).toEqual(["review_fanout:r0:spec-critic:retry1"]);
  });

  it("repeats a stage whose work does not exist yet", () => {
    const ray = record("research_fanout", "research_fanout:codebase", { role: "research-readonly", modelRole: "codebase", ...ASKS });
    expect(goesOn(run("research_fanout"), [ray])).toEqual(["research_fanout:codebase:retry1"]);
    const draft = record("content_draft", "content_draft:r0", { role: "docs-writer", modelRole: "docs-writer", ...ASKS });
    expect(goesOn(run("content_draft", { workType: "content-post", waveTasks: [] }), [draft])).toEqual(["content_draft:r0:retry1"]);
  });

  it("repeats such a stage as often as the owner asks, and never goes past it", () => {
    const content = { workType: "content-post", waveTasks: [], humanStopReason: "no_progress", ownerNeed: null };
    const failed = (stage: HandoffStage, key: string, role: string) => ["", ":retry1", ":retry2"].map((retry) =>
      record(stage, key + retry, { role: "docs-writer", modelRole: role, verdict: "fail", blockers: ["too short"] }));
    expect(goesOn(run("content_draft", content), failed("content_draft", "content_draft:r0", "content-writer"))).toEqual(["content_draft:r0:retry3"]);
    expect(goesOn(run("content_revise", { ...content, fixRound: 2 }), failed("content_revise", "content_revise:r2", "content-writer"))).toEqual(["content_revise:r2:retry3"]);
    // The brake against a run in circles holds: nothing starts, and nothing is skipped either.
    const many = Array.from({ length: 200 }, (_, index) => record("content_draft", "content_draft:r0:retry" + String(index + 1), { role: "docs-writer", modelRole: "content-writer", verdict: "fail", blockers: ["x"] }));
    expect(planNextHandoffTransition(run("content_draft", content), many, { type: "manual.advance" })).toEqual([]);
  });

  it("starts only the research that is still owed", () => {
    const ray = (name: string, retry: string, extra: Partial<HandoffStageThreadRecord>) =>
      record("research_fanout", "research_fanout:" + name + retry, { role: "research-readonly", modelRole: name, ...extra });
    for (const second of [{}, { status: "running" as const, verdict: null, completedAt: null }]) {
      expect(goesOn(run("research_fanout"), [ray("research-arch", "", ASKS), ray("research-arch", ":retry1", second), ray("research-patterns", "", ASKS)]))
        .toEqual(["research_fanout:research-patterns:retry1"]);
    }
  });

  it.each<HandoffStage>(["content_voice_review", "content_ai_detect"])("takes a text as it is when only remarks are left at %s, or has them worked on", (stage) => {
    const stopped = run(stage, { workType: "content-post", waveTasks: [], humanStopReason: "no_progress", ownerNeed: null, fixRound: 8 });
    const records = [record("content_draft", "content_draft:r0", { role: "docs-writer" }), record(stage, stage + ":r8", { verdict: "fail", blockers: ["dull opening"] })];
    expect(goesOn(stopped, records)).toEqual(["done"]);
    const more = planNextHandoffTransition(stopped, records, { type: "manual.advance", moreWork: true });
    expect(more.find((action) => action.type === "spawn_threads")).toMatchObject({ stage: "content_revise", threads: [{ stageKey: "content_revise:r9" }] });
  });

  it("asks an editor again that said nothing, instead of taking the text unread", () => {
    const silent = ["r0", "r1", "r2"].map((round) => record("content_voice_review", "content_voice_review:" + round, { modelRole: "content-editor", verdict: "blocked", blockers: ["missing_structured_handoff_status"] }));
    const stopped = run("content_voice_review", { workType: "content-post", waveTasks: [], humanStopReason: "no_progress", ownerNeed: null, fixRound: 2 });
    for (const moreWork of [false, true]) {
      const actions = planNextHandoffTransition(stopped, silent, { type: "manual.advance", moreWork });
      expect(actions.find((action) => action.type === "spawn_threads")).toMatchObject({ threads: [{ stageKey: "content_voice_review:r2:retry1" }] });
    }
  });

  it("does not give a repaired task to a coder again", () => {
    // K3 needs only the repaired one. What builds on the stopped K2 waits for its repair, see v1180-planner-recovery.
    const waveTasks = [task("K1"), task("K2", 1, ["K1"]), task("K3", 2, ["K1"])];
    const records = [
      coder("K1", { verdict: "fail", blockers: ["broken"] }), record("fixer", "fixer:r1", { nodeId: "K1", waveIndex: 0 }), coder("K2", { waveIndex: 1, ...ASKS }),
    ];
    expect(goesOn(run("wave_exec", { waveTasks, currentWaveIndex: 1, fixRound: 1 }), records)).toEqual(["wave_exec:w2:K3"]);
  });
});

it("tells the owner a limit and a question together, the limit first", () => {
  const repair = (card: string, reason: "no_go" | "owner_input", need: string) =>
    record("fixer", "fixer:r1:card:" + card, { verdict: "blocked", blockers: [need], ownerStop: { reason, need } });
  const actions = planNextHandoffTransition(
    run("fixer", { status: "running", humanStopReason: null, ownerNeed: null, fixRound: 1 }),
    [coder("K1"), coder("K2"), checks(), reviewer("spec-critic"), reviewer("code-critic", { verdict: "fail", blockers: ["x"] }),
      repair("K1", "owner_input", "Which region?"), repair("K2", "no_go", "The disclaimer must go?")],
    { type: "manual.resume" },
  );
  expect(actions.find((action) => action.type === "mark_status")).toMatchObject({ humanStopReason: "no_go", ownerNeed: "The disclaimer must go?\nWhich region?" });
});

it("names what else a reviewer found beside its question", () => {
  const actions = planNextHandoffTransition(run("review_fanout", { status: "running", humanStopReason: null, ownerNeed: null }), [
    coder("K1"), coder("K2"), checks(), reviewer("spec-critic"),
    reviewer("code-critic", { verdict: "blocked", blockers: ["src/K1.ts:1 archived orders", "src/K1.ts:9 loses the last row"], ownerStop: { reason: "owner_input", need: "Do archived orders belong in it?" } }),
  ], { type: "manual.resume" });
  expect(actions.find((action) => action.type === "mark_status")).toMatchObject({ ownerNeed: "Do archived orders belong in it?" });
  expect(actions.find((action) => action.type === "notify_parent")).toMatchObject({ whole: true, body: expect.stringContaining("loses the last row") as string });
});

describe("a run that was not told where to work", () => {
  const start = async (
    given: { workspaceRoot?: string; hostId?: string; environmentId?: string }, known: { workspacePath: string; hostId: string } | null, chatProject = "proj-other",
  ) => {
    const prepareRunWorkspace = vi.fn(async (_input: { sourcePath: string | null; hostId: string | null }) =>
      ({ kind: "refused" as const, reasonCode: "stop_here", message: "enough" }));
    const locateProjectFolder = vi.fn(async ({ projectId }: { projectId: string; folder: string | null; environmentId?: string | null }) =>
      known === null ? null : { projectId, environmentId: "env-own", ...known });
    const driver = createHandoffDriverService({
      handoffRepo: { getPipelineByRunId: () => null } as never, executionPoolService: {} as never, prepareRunWorkspace,
      coreBridgeService: {
        resolveThreadWorkspace: async () => ({ threadId: "thr-other", projectId: chatProject, environmentId: "env-other", workspacePath: "/other", hostId: "host-of-the-chat", isGitRepo: true, branchName: null }),
        locateProjectFolder,
      } as never,
    });
    await driver.startPipeline({ runId: "run", projectId: "proj", routeKind: "fix", title: "Fix", goal: "Fix src/a.ts.", parentThreadId: "thr-other", ...given });
    const [{ sourcePath, hostId }] = prepareRunWorkspace.mock.calls[0]!;
    return { place: [sourcePath, hostId], asked: locateProjectFolder.mock.calls[0]?.[0] };
  };

  it("works where its project lives, never where the chat of another project sits", async () => {
    expect(await start({}, { workspacePath: "/work/project", hostId: "host-own" })).toMatchObject({ place: ["/work/project", "host-own"] });
    expect(await start({ workspaceRoot: "/work/project" }, { workspacePath: "/work/project", hostId: "host-own" }))
      .toMatchObject({ place: ["/work/project", "host-own"], asked: { folder: "/work/project", hostId: null } });
    expect(await start({ workspaceRoot: "/work/project" }, null)).toMatchObject({ place: ["/work/project", null] });
    // A named environment that BB cannot read alone is looked up by its id, and no other one is taken for it.
    expect(await start({ environmentId: "env-named" }, { workspacePath: "/work/named", hostId: "host-own" }))
      .toMatchObject({ place: ["/work/named", "host-own"], asked: { environmentId: "env-named" } });
    // It brings its own folder too, never the one of another environment on its machine.
    expect(await start({ environmentId: "env-own", workspaceRoot: "/apps/web" }, { workspacePath: "/apps/shop", hostId: "linux" })).toMatchObject({ place: ["/apps/shop", "linux"] });
    // Both named: nobody is asked.
    expect(await start({ workspaceRoot: "/work/x", hostId: "h" }, null)).toEqual({ place: ["/work/x", "h"], asked: undefined });
  });

  it("never puts a folder of one machine together with another machine", async () => {
    const project = { workspacePath: "/work/project", hostId: "host-own" };
    expect(await start({}, project, "proj")).toEqual({ place: ["/other", "host-of-the-chat"], asked: undefined });
    expect(await start({ workspaceRoot: "/other" }, project, "proj")).toEqual({ place: ["/other", "host-of-the-chat"], asked: undefined });
    // The chat of the same project sits elsewhere: its machine says nothing about a folder the caller named, nor its folder about a machine.
    expect(await start({ workspaceRoot: "/work/project" }, project, "proj")).toMatchObject({ place: ["/work/project", "host-own"] });
    expect(await start({ workspaceRoot: "/work/project" }, null, "proj")).toMatchObject({ place: ["/work/project", null] });
    expect(await start({ hostId: "host-own" }, project, "proj")).toMatchObject({ place: ["/work/project", "host-own"] });
    expect(await start({ hostId: "host-own" }, null, "proj")).toMatchObject({ place: [null, "host-own"] });
  });

  it("takes the place of a project only when it is certain", async () => {
    // As it really is: one project with many folders, and a home folder on two machines.
    const environments = [
      { id: "e1", hostId: "mini", path: "/Users/o" }, { id: "e2", hostId: "book", path: "/Users/o" }, { id: "e3", hostId: "mini", path: "/Users/o/work/plugin" },
      { id: "e4", hostId: "mini", path: "/copies/plugin", isWorktree: true }, { id: "e5", hostId: "book", path: "/Users/o/work/old", status: "destroyed" },
    ];
    const locate = (rows: object[], folder: string | null, hostId: string | null = null, environmentId: string | null = null) =>
      createBbRuntimeRepo({ sdk: { environments: { list: async () => rows } } } as never).locateProjectFolder({ projectId: "proj", folder, hostId, environmentId });
    expect(await locate(environments, "/Users/o/work/plugin/src")).toMatchObject({ hostId: "mini", workspacePath: "/Users/o/work/plugin" });
    expect(await locate(environments, "/Users/o/work/other")).toBeNull();
    expect(await locate(environments, "/Users/o/work/other", "book")).toMatchObject({ hostId: "book" });
    expect(await locate(environments, null)).toBeNull();
    expect(await locate([environments[2]!, { ...environments[2]!, id: "e6" }], null)).toMatchObject({ hostId: "mini", workspacePath: "/Users/o/work/plugin" });
    expect(await locate([{ id: "w", hostId: "pc", path: "C:\\Work\\App" }], "c:/work/app/src")).toMatchObject({ hostId: "pc" });
    expect(await locate([], null)).toBeNull();
    expect(await locate(environments, null, null, "e4")).toMatchObject({ environmentId: "e4", workspacePath: "/copies/plugin" });
    expect(await locate([environments[2]!], null, null, "e-of-another-project")).toBeNull();
  });

  it("does not start in a folder everybody shares when its own is unknown", async () => {
    const service = createRunWorkspaceService({
      getGitDeliverySettings: async () => ({ worktreeIsolation: "managed-worktree" }), hostCaller: {}, coreBridgeService: {},
    } as never);
    expect(await service.prepare({
      runId: "run", section: wholeProject("proj"), routeKind: "fix", workType: "backend", title: "Fix", taskText: "Fix", sourcePath: null, hostId: "host",
    } as never)).toMatchObject({ kind: "refused", reasonCode: "source_folder_unknown" });
  });

  it("says how many files wait for a decision, not only those it lists", async () => {
    const service = createRunWorkspaceService({
      getGitDeliverySettings: async () => ({ worktreeIsolation: "managed-worktree" }), coreBridgeService: {},
      hostCaller: { inspectRunSource: async () => ({ kind: "repository", repoRoot: "/work/project", branch: "main", headCommit: "a".repeat(40), changedFiles: ["src/a.ts"], changedFileCount: 312, unfinishedOperation: null, defaultBranch: "main", existingBranches: ["main"] }) },
    } as never);
    expect(await service.prepare({
      runId: "run", section: wholeProject("proj"), routeKind: "fix", workType: "backend", title: "Fix", taskText: "Fix", sourcePath: "/work/project", hostId: "host",
    } as never)).toMatchObject({ kind: "refused", reasonCode: "uncommitted_changes", uncommittedFiles: ["src/a.ts"], uncommittedFileCount: 312 });
  });

  it.each(["no-commits", "not-a-repository"])("does not begin elsewhere than it was told to when the folder is %s", async (kind) => {
    const service = createRunWorkspaceService({
      getGitDeliverySettings: async () => ({ worktreeIsolation: "managed-worktree" }), coreBridgeService: {},
      hostCaller: { inspectRunSource: async () => ({ kind, repoRoot: null, branch: null, changedFiles: [], unfinishedOperation: null }) },
    } as never);
    const prepare = (startRef?: string) => service.prepare({
      runId: "run", section: wholeProject("proj"), routeKind: "fix", workType: "backend", title: "Fix", taskText: "Fix", sourcePath: "/work/project", hostId: "host", startRef,
    } as never);
    expect(await prepare("release")).toMatchObject({ kind: "refused", reasonCode: "start_ref_needs_own_copy" });
    expect(await prepare()).toMatchObject({ kind: "ready", runWorkspace: { mode: "shared" } });
  });
});
