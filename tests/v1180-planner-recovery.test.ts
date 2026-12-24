import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStage, type HandoffStageThreadRecord, type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, cardRepairKey, cardsOfRepair, retryNumberOf } from "@/src/contracts/stage-keys";
import {
  buildStagePrompt, evaluateDeliveryClosingProgress, extractStructuredHandoffVerdict, type HandoffPlannerAction, type HandoffPlannerEvent, NO_POST_BLOCKER,
  outcomeOfAnswer, planNextHandoffTransition, runStage0DeterministicChecks, shouldIsolateWorktree, stageAgentAccess, stageResultProblems,
  updateInFlightWikiAfterDelivery, validateHandoffWaveTaskGraph,
} from "@/src/modules/execution-pool";
import { addInFlightEntry, parseInFlightMarkdown } from "@/src/modules/pm-room";

const task = (nodeId: string, waveIndex = 0, dependsOn: string[] = [], extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask =>
  ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn, ...extra });

function run(stage: HandoffStage, overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env", workspaceRoot: "/copy", hostId: "host", parentThreadId: "thr-owner",
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
    stage, status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [task("K1"), task("K2")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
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
const coder = (nodeId: string, waveIndex = 0, extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("wave_exec", "wave_exec:w" + String(waveIndex) + ":" + nodeId, { role: "code-worker", modelRole: "code-worker", nodeId, waveIndex, ...extra });
const AT_WORK = { status: "running" as const, verdict: null, completedAt: null };
const BROKE_OFF = { status: "failed" as const, verdict: null, error: "provider down" };
const SILENT = { verdict: "blocked" as const, blockers: ["missing_structured_handoff_status"] };
/** Stopped with a question that the owner has answered. */
const ANSWERED = { verdict: "blocked" as const, blockers: ["the color is open"], ownerStop: { reason: "none" as const, need: "Blue or green?" } };

function plan(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent): HandoffPlannerAction[] {
  return planNextHandoffTransition(pipeline, records, event);
}
const agents = (actions: HandoffPlannerAction[]) => actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : []));
const keys = (actions: HandoffPlannerAction[]) => agents(actions).map(({ stageKey }) => stageKey);

describe("the name of a card", () => {
  it("is never taken for the number of an attempt", () => {
    for (const key of ["wave_exec:w0:retry1", cardRepairKey(1, ["retry1"])!]) {
      expect([baseStageKeyOf(key), retryNumberOf(key)]).toEqual([key, 0]);
      expect([baseStageKeyOf(key + ":retry2"), retryNumberOf(key + ":retry2")]).toEqual([key, 2]);
    }
    expect(cardsOfRepair("fixer:r1:card:retry1")).toEqual({ round: 1, nodeIds: ["retry1"] });
    expect([baseStageKeyOf("fixer:r1:retry1"), retryNumberOf("review_fanout:r0:code-critic:retry3")]).toEqual(["fixer:r1", 3]);
    expect(validateHandoffWaveTaskGraph([task("a:retry1")])[0]).toContain("number of an attempt");
  });

  it("does not have a passed repair started again", () => {
    const pipeline = run("fixer", { fixRound: 1, waveTasks: [task("retry1"), task("B")] });
    const review = record("review_fanout", "review_fanout:r0:code-critic", { modelRole: "code-critic", verdict: "fail", blockers: ["src/retry1.ts:3 loses a line"] });
    const repair = record("fixer", "fixer:r1:card:retry1", { role: "code-worker", modelRole: "code-worker" });
    const reviews = new Map([[review.threadId, { tasksByFinding: new Map([[review.blockers[0]!, ["retry1"]]]) }]]);
    const actions = planNextHandoffTransition(pipeline, [coder("retry1"), coder("B"), review, repair], { type: "manual.resume" }, { reviews } as never);
    expect(actions.map(({ type }) => type)).toContain("run_host_stage0");
    expect(keys(actions).filter((key) => key.startsWith("fixer"))).toEqual([]);
  });
});

describe("research", () => {
  const research = run("wave_exec", { routeKind: "research", workType: "research-docs", waveTasks: [task("answer", 0, [], { ownsPaths: [] })] });

  it("never gets an agent that may write, also when its work has to be done again", () => {
    for (const end of [{ verdict: "fail" as const, blockers: ["no source for the claim"] }, { verdict: "blocked" as const, blockers: ["the page is gone"] }, BROKE_OFF]) {
      const started = agents(plan(research, [coder("answer", 0, { role: "research-readonly", modelRole: "research-readonly", ...end })], { type: "manual.resume" }));
      expect(started.map(({ role }) => role)).toEqual(["research-readonly"]);
    }
    for (const stage of ["wave_exec", "fixer", "recovery_architect"] as const) {
      expect([stageAgentAccess(stage, "fixer", research), stageAgentAccess(stage, "fixer", run(stage))]).toEqual(["explore", "change"]);
    }
  });

  it("has an own copy as soon as its route may end in code", () => {
    const own = { worktreeIsolation: "managed-worktree" } as never;
    expect([shouldIsolateWorktree("feature", "research-docs", own), shouldIsolateWorktree("fix", "research-docs", own)]).toEqual([true, true]);
    expect([shouldIsolateWorktree("docs", "research-docs", own), shouldIsolateWorktree("research", "backend", own)]).toEqual([false, false]);
  });
});

describe("a failed run that is tried again", () => {
  it.each<[string, HandoffStage, HandoffStageThreadRecord, Partial<Record<keyof HandoffPipelineRecord, unknown>>]>([
    ["research_fanout:research-arch:retry1", "research_fanout", record("research_fanout", "research_fanout:research-arch", { role: "research-readonly", modelRole: "research-arch", ...BROKE_OFF }), {}],
    ["content_draft:retry1", "content_draft", record("content_draft", "content_draft", { role: "docs-writer", modelRole: "content-writer", ...BROKE_OFF }), { routeKind: "docs", workType: "content-post" }],
    ["content_voice_review:r0:retry1", "content_voice_review", record("content_voice_review", "content_voice_review:r0", { modelRole: "content-editor", ...BROKE_OFF }), { routeKind: "docs", workType: "content-post" }],
  ])("repeats its own stage: %s", (key, stage, last, extra) => {
    const actions = plan(run("failed", { status: "failed", failedStage: stage, waveTasks: [], ...extra }), [last], { type: "manual.retry" });
    expect(keys(actions)).toEqual([key]);
    expect(agents(actions)[0]!.role).toBe(last.role);
    expect(actions[0]).toMatchObject({ type: "mark_status", stage, status: "running" });
  });
});

describe("the owner lets a wave go on", () => {
  const stopped = (waveTasks: HandoffWaveTask[]) => run("wave_exec", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?", waveTasks });
  const goOn = (tasks: HandoffWaveTask[], records: HandoffStageThreadRecord[]) => plan(stopped(tasks), records, { type: "manual.advance" });

  it("and what builds on the stopped task waits for its repair", () => {
    const tasks = [task("A"), task("B", 1, ["A"])];
    const actions = goOn(tasks, [coder("A", 0, ANSWERED)]);
    expect(keys(actions)).toEqual(["fixer:r1"]);
    // Whoever repairs is told what the owner was asked.
    expect(agents(actions)[0]!.prompt).toContain("Blue or green?");
    const ordinary = record("fixer", "fixer:r1", { role: "code-worker", nodeId: "A", waveIndex: 0 });
    expect(keys(plan(run("fixer", { fixRound: 1, waveTasks: tasks }), [coder("A", 0, ANSWERED), ordinary], { type: "manual.resume" }))).toEqual(["wave_exec:w1:B"]);
    // A run that an earlier version left in a closing round goes on the same way once that repair passed.
    const repaired = record("fixer", "fixer:c1", { role: "code-worker" });
    const closing = run("fixer", { waveTasks: tasks, closingRound: 1, closingHistory: [{ round: 1, openItems: ["C1 the color is open"], originStage: "wave_exec", originNodeId: "A" }] });
    expect(keys(plan(closing, [coder("A", 0, ANSWERED), repaired], { type: "manual.resume" }))).toEqual(["wave_exec:w1:B"]);
  });

  it.each([["stopped", ANSWERED], ["broke off", BROKE_OFF]])("and a repair of a closing round counts as work on its task when the coder %s", (_how, end) => {
    const tasks = [task("A"), task("B", 1, ["A"])];
    const closingHistory = [{ round: 1, openItems: ["C1 the format is open"], originStage: "wave_exec" as const, originNodeId: "A" }];
    const waiting = { ...stopped(tasks), closingRound: 1, closingHistory };
    const repair = record("fixer", "fixer:c1", { role: "code-worker", verdict: "blocked", blockers: ["the format is open"], ownerStop: { reason: "none", need: "XML or CSV?" } });
    const actions = plan(waiting, [coder("A", 0, end), repair], { type: "manual.advance" });
    expect(keys(actions)).toEqual(["fixer:r1"]);
    expect(agents(actions)[0]!.nodeId).toBe("A");
    expect(agents(actions)[0]!.prompt).toContain("XML or CSV?");
  });

  it("and what does not need it starts at once, unless both write the same file", () => {
    expect(keys(goOn([task("A"), task("B")], [coder("A", 0, ANSWERED)]))).toEqual(["wave_exec:w0:B"]);
    expect(keys(goOn([task("A"), task("B", 0, [], { ownsPaths: ["src/A.ts"] })], [coder("A", 0, ANSWERED)]))).toEqual(["fixer:r1"]);
    expect(keys(goOn([task("A"), task("B")], [coder("A", 0, ANSWERED), coder("B", 0, AT_WORK)]))).toEqual([]);
  });

  it("and a task whose repair stopped goes to another repair with the question, never back to a coder", () => {
    const failed = coder("A", 0, { verdict: "fail", blockers: ["the export is empty"] });
    const asks = record("fixer", "fixer:r1", { role: "code-worker", nodeId: "A", waveIndex: 0, verdict: "blocked", blockers: ["the format is open"], ownerStop: { reason: "none", need: "XML or CSV?" } });
    // As the last task it goes to the checks and reviewers, like every stop there; its coder does not begin again.
    expect(plan({ ...stopped([task("A")]), fixRound: 1 }, [failed, asks], { type: "manual.advance" }).map(({ type }) => type)).toEqual(["mark_status", "mark_status", "run_host_stage0"]);
    const actions = plan({ ...stopped([task("A"), task("B", 1, ["A"])]), fixRound: 1 }, [failed, asks], { type: "manual.advance" });
    expect(keys(actions)).toHaveLength(1);
    expect(keys(actions)[0]).toMatch(/^fixer:/);
    expect(agents(actions)[0]!.prompt).toContain("XML or CSV?");
    expect(agents(actions)[0]!.prompt).toContain("the export is empty");
  });
});

describe("a reviewer that broke off or said nothing", () => {
  it("of a plan is asked again, whatever woke the run, and the plan is not blamed", () => {
    const pipeline = run("plan_critic", { waveTasks: [task("K1")] });
    const plans = record("spec_architect", "spec_architect", { waveTasks: [task("K1")] });
    for (const end of [BROKE_OFF, SILENT]) {
      expect(keys(plan(pipeline, [plans, record("plan_critic", "plan_critic", { modelRole: "plan-critic", ...end })], { type: "manual.resume" }))).toEqual(["plan_critic:retry1"]);
    }
  });

  it("of a plan is asked again also when the owner tries the failed run once more", () => {
    const silent = ["plan_critic", "plan_critic:retry1", "plan_critic:retry2"].map((key) => record("plan_critic", key, { modelRole: "plan-critic", ...SILENT }));
    const actions = plan(run("failed", { status: "failed", failedStage: "plan_critic", waveTasks: [task("K1")] }), [record("spec_architect", "spec_architect", { waveTasks: [task("K1")] }), ...silent], { type: "manual.retry" });
    expect(keys(actions)).toEqual(["plan_critic:retry3"]);
  });

  it("of a post is asked again, and the post is not revised for it", () => {
    const pipeline = run("content_voice_review", { routeKind: "docs", workType: "content-post", waveTasks: [] });
    const draft = record("content_draft", "content_draft", { role: "docs-writer", summary: "A whole post about the new bench." });
    for (const end of [BROKE_OFF, SILENT]) {
      expect(keys(plan(pipeline, [draft, record("content_voice_review", "content_voice_review:r0", { modelRole: "content-editor", ...end })], { type: "manual.resume" })))
        .toEqual(["content_voice_review:r0:retry1"]);
    }
  });
});

describe("an answer in words", () => {
  const answer = (...lines: string[]) => lines.join("\n");

  it("that was cut off before its list is none", () => {
    const cut = answer("HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: fine", "HANDOFF_LANE: green", "HANDOFF_BLOCKERS:");
    expect(extractStructuredHandoffVerdict(cut, "merge_judge")).toMatchObject({ status: "blocked", blockers: ["missing_structured_handoff_status"] });
    expect(extractStructuredHandoffVerdict(cut + " none", "merge_judge")).toMatchObject({ status: "pass", blockers: [] });
  });

  it("that passes and holds the run at once holds the run", () => {
    const said = (...more: string[]) => extractStructuredHandoffVerdict(answer("HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: fine", ...more), "plan_critic").status;
    expect(said('HANDOFF_BLOCKERS: ["K1 misses validation"]')).toBe("fail");
    expect(said("HANDOFF_BLOCKERS: []", "HANDOFF_STOP_REASON: no_go", "HANDOFF_OWNER_NEED: May the data go?")).toBe("blocked");
    expect(said("HANDOFF_BLOCKERS: []")).toBe("pass");
    const coderSays = (list: string) => extractStructuredHandoffVerdict(answer("HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: fine", "HANDOFF_BLOCKERS: " + list), "wave_exec").status;
    expect([coderSays('["src/A.ts misses the requested call"]'), coderSays("none")]).toEqual(["fail", "pass"]);
    expect(extractStructuredHandoffVerdict(answer("HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: fine", "HANDOFF_BLOCKERS:"), "content_voice_review").status).toBe("blocked");
  });
});

describe("a post", () => {
  const verdict = { status: "pass" as const, blockers: [], summary: "The post is written.", waveTasks: [], mergeLane: null, stopReason: "none" as const, ownerNeed: null };
  const post = "На верстаке теперь помещается доска в два метра. " + "Ещё строка. ".repeat(500) + "ПОСЛЕДНЯЯ СТРОКА";

  it("is only the text itself, never a note about it", () => {
    expect(outcomeOfAnswer("content_draft", "Мы открыты!", verdict)).toMatchObject({ status: "pass", summary: "Мы открыты!" });
    for (const note of ["", "Done.", "The post is written.", "I have written the requested post.", "Текст готов.", "Draft ready.", "Готово ✅", "Done ☑️", null]) {
      expect(outcomeOfAnswer("content_draft", note, verdict)).toMatchObject({ status: "fail", blockers: [NO_POST_BLOCKER] });
    }
    expect(outcomeOfAnswer("content_revise", post, verdict)).toMatchObject({ status: "pass", summary: post });
  });

  it.each<HandoffStage>(["content_voice_review", "content_revise"])("is read to its last line at %s", (stage) => {
    const draft = record("content_draft", "content_draft", { role: "docs-writer", summary: post });
    const pipeline = run(stage, { routeKind: "docs", workType: "content-post", waveTasks: [] });
    expect(buildStagePrompt(stage, pipeline, { upstreamStageThreads: [draft] })).toContain("ПОСЛЕДНЯЯ СТРОКА");
  });
});

describe("a plan", () => {
  it.each(["../other/file.ts", "/other/file.ts", "C:\\other\\file.ts", "~/file.ts", "src/../file.ts"])("of an architect keeps to the project like a card does: %s", (path) => {
    expect(validateHandoffWaveTaskGraph([task("K1", 0, [], { ownsPaths: [path] })])[0]).toContain("start at the project folder");
    expect(stageResultProblems("spec_architect", { status: "pass", summary: "Plan.", blockers: [], waveTasks: [task("K1", 0, [], { ownsPaths: [path], doneWhen: ["It works"] })] }, run("spec_architect"), 9)).toHaveLength(1);
  });

  it("gives a coder every point, and says of a shared file that both may edit it", () => {
    const own = task("K1", 0, [], { ownsPaths: ["src/same.ts", "src/one.ts"], prompt: "Add CSV export.", doneWhen: ["Add CSV export.", "Do not export phone numbers"] });
    const other = task("K2", 0, [], { ownsPaths: ["./src/same.ts", "src/two.ts"] });
    const prompt = buildStagePrompt("wave_exec", run("wave_exec", { waveTasks: [own, other] }), { task: own });
    expect(prompt).toContain("Do not export phone numbers");
    expect(prompt).toContain("owns=[src/two.ts] also yours, one after the other=[./src/same.ts]");
  });
});

it("a delivery that fails the same way twice is known again although its item was numbered", () => {
  const item = "Resolve git delivery failure: merge conflict in src/a.ts";
  const closingHistory = [1, 2].map((round) => ({ round, openItems: ["C1 " + item], originStage: "merge_judge" as const }));
  expect(evaluateDeliveryClosingProgress(run("merge_judge", { closingRound: 2, closingHistory }), item)).toMatchObject({ canStart: false, stopReason: "no_progress" });
});

it.each([["main", "false", true], ["develop", "false", true], ["develop", "true", false]])("a branch that stands at the only commit of %s (shallow: %s) passes the checks: %s", async (base, shallow, passes) => {
  const answers: Record<string, string> = { "rev-parse --short HEAD": "abc1234", "merge-base HEAD main": "abc1234", "rev-list --count HEAD": "1", "rev-parse --is-shallow-repository": shallow, "rev-parse --abbrev-ref HEAD": "feat/x", "branch --show-current": "feat/x" };
  const result = await runStage0DeterministicChecks({
    routeKind: "feature", workspaceRoot: "/copy", hostId: "host", workspaceSource: "environment-worktree",
    scanSecrets: async () => ({ findings: [], findingCount: 0, findingsTruncated: false, scanErrors: [], scanErrorCount: 0, scanErrorsTruncated: false, scannedUntrackedFiles: 0 }) as never,
    runCommand: async ({ argv }: { argv: readonly string[] }) => {
      const text = argv.slice(1).join(" ");
      const isUnknown = text.includes("HEAD~1") || /merge-base HEAD (master|origin)/.test(text) || (base !== "main" && text.includes("merge-base"));
      return { exitCode: isUnknown ? 128 : 0, timedOut: false, durationMs: 1, stdoutSnippet: answers[text] ?? "", stderrSnippet: "" };
    },
  } as never);
  expect(result).toMatchObject({ ok: passes });
});

describe("the notes about work in progress", () => {
  const input = { runId: "run-1", title: "Export", branchName: null, commitSha: null, completedAtMs: 0 };

  it("lose only the entry of this run, and keep what the owner wrote", () => {
    const before = [
      "# In-Flight Work", "", "run-1 is explained here by the owner.", "", "## Active Runs", "", "- `run-1` export", "- `run-10` import", "",
      "## Recently Completed Deliveries", "", ...Array.from({ length: 16 }, (_, index) => "- old " + String(index)), "", "## Other", "", "Keep this.", "- and this, for `run-1` until Friday", "",
    ].join("\n");
    const after = updateInFlightWikiAfterDelivery(before, input);
    expect(after).toContain("run-1 is explained here by the owner.");
    expect(after).toContain("- `run-10` import");
    expect(after).not.toContain("- `run-1` export");
    expect(after).toMatch(/## Recently Completed Deliveries\n\n- \[1970[^\n]*\(`run-1`\)\n- old 0\n/);
    expect(after).toContain("- old 13\n\n## Other\n\nKeep this.\n- and this, for `run-1` until Friday\n");
    expect(updateInFlightWikiAfterDelivery(after, input)).toBe(after);
  });

  it("lose the whole block of this run, and nothing of a list of the owner's own", () => {
    const entry = (runId: string) => ({ runId, briefId: null, title: "Export", routeKind: "research" as const, updatedAt: 1, claimedPaths: [] });
    const page = addInFlightEntry(addInFlightEntry(null, entry("run-1"), { projectId: "p", nowMs: 1 }), entry("run-10"), { projectId: "p", nowMs: 1 });
    const own = "\n## Recently Completed Deliveries\n\n- old 1\n\nMy reminders for next week\n\n- Ask Lucy about run-1 on Friday\n- Ask Lucy about `run-1` again\n";
    const after = updateInFlightWikiAfterDelivery(page + own, input);
    expect(parseInFlightMarkdown(after).map(({ runId }) => runId)).toEqual(["run-10"]);
    expect(after.match(/### Run/g)).toHaveLength(1);
    expect(after).toContain("My reminders for next week\n\n- Ask Lucy about run-1 on Friday\n- Ask Lucy about `run-1` again\n");
    expect(updateInFlightWikiAfterDelivery(after, input)).toBe(after);
  });
});

it("a wait that v1.17.0 stored for a card called retry1 still finds its card", () => {
  const pipeline = run("wave_exec", { waveTasks: [task("retry1")], infrastructureWaits: { "wave_exec:w0": { stageKey: "wave_exec:w0", stage: "wave_exec", kind: "host_offline", startedAt: 1 } } });
  const broken = coder("retry1", 0, { ...BROKE_OFF, error: "host offline" });
  const finished = coder("retry-policy");
  for (const records of [[broken], [broken, finished]]) {
    expect(keys(plan(pipeline, records, { type: "infrastructure.wait_check", now: 2, hostConnected: true } as never))).toEqual(["wave_exec:w0:retry1"]);
  }
});

it("what the judge found is shown and remembered like what a reviewer found", () => {
  const MISSING = "src/export.ts:45 has no download button";
  const judge = (stop: HandoffStageThreadRecord["ownerStop"]) => record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge", verdict: "blocked", mergeLane: "yellow", blockers: [MISSING], ownerStop: stop ?? null });
  const before = [coder("K1"), coder("K2"), record("stage0_verify", "stage0_verify:r0", { role: "host" }), ...["spec-critic", "code-critic"].map((role) => record("review_fanout", "review_fanout:r0:" + role, { modelRole: role }))];
  const asked = plan(run("merge_judge"), [...before, judge({ reason: "owner_input", need: "Which format?" })], { type: "manual.resume" });
  expect(asked.find(({ type }) => type === "notify_parent")).toMatchObject({ body: expect.stringContaining(MISSING) });
  const taken = plan(run("merge_judge", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Which format?" }), [...before, judge({ reason: "none", need: "Which format?" })], { type: "manual.advance" });
  expect(taken.find(({ type }) => type === "accept_findings")).toEqual({ type: "accept_findings", findings: [MISSING] });
});
