import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  classifyRepoPath,
  evaluateHandoffAutoTriage,
  extractStructuredHandoffVerdict,
  planNextHandoffTransition,
  riskTagsOfPaths,
  textBeforeHandoffStatus,
  validateHandoffWaveTaskGraph,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Task " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: ["It works"], ...extra,
  };
}

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}, reviewers = ["spec-critic", "code-critic"]): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-closing", runId: "run-closing", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run", hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend",
    title: "Invented run", goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers, riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStageThreadRecord["stage"], stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-closing", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}
const review = (round: string, kind: string, blockers: string[] = []) => record("review_fanout", "review_fanout:" + round + ":" + kind, {
  modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass",
});
const checks = (round: string, blockers: string[] = []) => record("stage0_verify", "stage0_verify:" + round, {
  role: "host", blockers, verdict: blockers.length > 0 ? "fail" : "pass",
});
const threadsOf = (actions: HandoffPlannerAction[]) => actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : []));
function plan(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent = { type: "manual.resume" }) {
  const actions = planNextHandoffTransition(pipeline, records, event, {});
  return { actions, threads: threadsOf(actions), prompt: threadsOf(actions)[0]?.prompt ?? "" };
}
const answer = (pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], open: HandoffStageThreadRecord, text: string) =>
  plan(pipeline, [...records, { ...open, status: "running", verdict: null }], { type: "thread.idle", threadId: open.threadId, lastAssistantText: text });
const blockersIn = (prompt: string) => (/Known blockers:\n((?:- .*\n)+)/.exec(prompt)?.[1] ?? "").trim().split("\n");
const footer = (status: string, summary: string, blockers: string, lane?: string) =>
  [status, summary, blockers, ...(lane === undefined ? [] : [lane])].join("\n");

describe("an empty list of findings", () => {
  const spellings = [
    "HANDOFF_BLOCKERS: []", "**HANDOFF_BLOCKERS:** []", "**HANDOFF_BLOCKERS**: []", "**HANDOFF_BLOCKERS: []**", "`HANDOFF_BLOCKERS: []`",
    "HANDOFF_BLOCKERS: `[]`", "HANDOFF_BLOCKERS: **none**", "HANDOFF_BLOCKERS:\n- none", "HANDOFF_BLOCKERS: (none)", "HANDOFF_BLOCKERS: N/A",
    "HANDOFF_BLOCKERS: No blockers.", "HANDOFF_BLOCKERS: [ ]", "HANDOFF_BLOCKERS: [\"none\"]", "HANDOFF_BLOCKERS: []\n```",
    "HANDOFF_BLOCKERS:\n```json\n[]\n```", "HANDOFF_BLOCKERS: []\n\nEverything above was read in full.", "HANDOFF_BLOCKERS: none\nAll points were checked.",
    "- HANDOFF_BLOCKERS: []", "### HANDOFF_BLOCKERS: none",
  ];

  it("is empty in every usual spelling", () => {
    for (const blockers of spellings) {
      const text = footer("**HANDOFF_STATUS:** pass", "**HANDOFF_SUMMARY:** no defects", blockers);
      expect({ blockers, read: extractStructuredHandoffVerdict(text, "review_fanout") }).toMatchObject({
        blockers, read: { status: "pass", blockers: [], summary: "no defects" },
      });
    }
  });

  it("starts no repair, neither before nor after a judge", () => {
    const pipeline = run({ riskTier: "high" }, ["code-critic"]);
    const reviewer = record("review_fanout", "review_fanout:r0:code-critic", { modelRole: "code-critic" });
    const bold = footer("**HANDOFF_STATUS:** pass", "**HANDOFF_SUMMARY:** no defects", "**HANDOFF_BLOCKERS:** []");
    expect(answer(pipeline, [checks("r0")], reviewer, bold).threads.map((thread) => thread.modelRole)).toEqual(["merge-judge"]);
    const judge = record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge" });
    const green = answer(run({ stage: "merge_judge" }, ["code-critic"]), [checks("r0"), review("r0", "code-critic")], judge, bold + "\n**HANDOFF_LANE:** green");
    expect(green.actions.find((action) => action.type === "mark_status")).toMatchObject({ status: "completed" });
  });

  it("does not swallow real findings", () => {
    const read = (blockers: string) => extractStructuredHandoffVerdict(footer("HANDOFF_STATUS: fail", "HANDOFF_SUMMARY: x", blockers), "review_fanout").blockers;
    expect(read('**HANDOFF_BLOCKERS:** ["src/a.ts:3 [id] is lost", "b \\" ] c"]\nThat is all.')).toEqual(["src/a.ts:3 [id] is lost", 'b " ] c']);
    expect(read("HANDOFF_BLOCKERS:\n- F1 a crash\n- none of the callers checks it")).toEqual(["F1 a crash", "none of the callers checks it"]);
    expect(read("HANDOFF_BLOCKERS: none\n- src/a.ts:3 crashes")).toEqual(["src/a.ts:3 crashes"]);
    expect(read("HANDOFF_BLOCKERS: [src/a.ts:3] crashes")).toEqual(["[src/a.ts:3] crashes"]);
    expect(read("HANDOFF_BLOCKERS: Nothing checks the empty list in src/a.ts")).toEqual(["Nothing checks the empty list in src/a.ts"]);
  });

  it("keeps backticks and stars that belong to the text", () => {
    const read = extractStructuredHandoffVerdict(footer("HANDOFF_STATUS: pass", "**HANDOFF_SUMMARY:** `run()` calls `stop()`", "HANDOFF_BLOCKERS: []"), "review_fanout");
    expect(read.summary).toBe("`run()` calls `stop()`");
    const owner = "**HANDOFF_STATUS:** blocked\n**HANDOFF_STOP_REASON:** owner_input\n**HANDOFF_OWNER_NEED:** Log in to `example`";
    expect(extractStructuredHandoffVerdict(owner, "merge_judge")).toMatchObject({ stopReason: "owner_input", ownerNeed: "Log in to `example`", blockers: [] });
  });
});

describe("the text before the required lines", () => {
  it("never holds one of them", () => {
    const post = "A post.\n\n```ts\ncode\n```\n\nIts end.";
    for (const status of ["HANDOFF_STATUS: pass", "**HANDOFF_STATUS:** pass", "**HANDOFF_STATUS**: pass", "`HANDOFF_STATUS: pass`", "```\nHANDOFF_STATUS: pass"]) {
      expect({ status, text: textBeforeHandoffStatus(post + "\n\n" + status + "\n**HANDOFF_SUMMARY:** drafted") }).toEqual({ status, text: post });
    }
    expect(textBeforeHandoffStatus("End with HANDOFF_STATUS: pass|fail|blocked")).toBe("End with HANDOFF_STATUS: pass|fail|blocked");
    expect(textBeforeHandoffStatus(null)).toBe("");
  });
});

describe("one open item in closing rounds", () => {
  it("has one number, however many describe it", () => {
    const records = [checks("r4"), review("r4", "code-critic", ["src/a.ts:3 crashes on empty input"])];
    const judge = record("merge_judge", "merge_judge:r4", { modelRole: "merge-judge" });
    const pipeline = run({ fixRound: 4, stage: "merge_judge" }, ["code-critic"]);
    const words = footer("HANDOFF_STATUS: fail", "HANDOFF_SUMMARY: open", 'HANDOFF_BLOCKERS: ["F1 empty input still throws in src/a.ts:3"]', "HANDOFF_LANE: red");
    const items = blockersIn(answer(pipeline, records, judge, words).prompt);
    expect(items).toEqual(["- F1 empty input still throws in src/a.ts:3 | still open: src/a.ts:3 crashes on empty input"]);

    const closing = run({ fixRound: 4, stage: "merge_judge", closingRound: 1, closingHistory: [{ round: 1, openItems: [items[0]!.slice(2)] }] });
    const second = answer(closing, [
      ...records, checks("c1"), review("c1", "spec-critic", ["F1 a.ts:3 still throws"]), review("c1", "code-critic", ["F1 null is not handled", "src/b.ts:1 a new leak"]),
    ], record("merge_judge", "merge_judge:c1", { modelRole: "merge-judge" }), words.replace("empty input still throws in", "the repair misses the empty input at"));
    expect(blockersIn(second.prompt)).toEqual([
      "- F1 the repair misses the empty input at src/a.ts:3 | still open: a.ts:3 still throws | still open: null is not handled", "- F2 src/b.ts:1 a new leak",
    ]);
  });

  it("has the same number for the reviewers and the judge when a check fails", () => {
    const pipeline = run({
      closingRound: 2, stage: "stage0_verify",
      closingHistory: [{ round: 1, openItems: ["C1 typecheck fails", "C2 lint fails", "C3 build fails"] }, { round: 2, openItems: ["C1 typecheck fails"] }],
    }, ["code-critic"]);
    const failed = checks("c2", ["test: a.test.ts fails"]);
    const reviewers = plan(pipeline, [failed]);
    expect(blockersIn(reviewers.prompt)).toEqual(["- C1 typecheck fails", "- C4 test: a.test.ts fails"]);
    const judge = plan({ ...pipeline, stage: "review_fanout" }, [failed, review("c2", "code-critic", ["C4 a.test.ts:4 still fails"])]);
    expect(judge.threads[0]!.modelRole).toBe("merge-judge");
    expect(blockersIn(judge.prompt)).toEqual(["- C1 typecheck fails", "- C4 test: a.test.ts fails | still open: a.test.ts:4 still fails"]);
  });
});

describe("files and their risk", () => {
  it("sees a word behind an acronym", () => {
    for (const path of ["src/identity/JWTVerifier.ts", "src/identity/CSRFToken.ts", "src/data/PIIExport.ts", "src/OAuthClient.ts", "src/OAuth2Client.ts"]) {
      expect({ path, risky: riskTagsOfPaths([path]).length > 0 }).toEqual({ path, risky: true });
    }
    expect(riskTagsOfPaths(["src/HTMLParser.ts", "src/authors/List.ts"])).toEqual([]);
  });

  it("takes plain texts and tables for documents, but not lists of packages", () => {
    expect(["ads/slogan.txt", "marketing/keywords.csv", "LICENSE", "LICENSE.txt"].map(classifyRepoPath)).toEqual(["doc", "doc", "doc", "doc"]);
    expect(["requirements.txt", "requirements-dev.txt", "requirements/base.txt", "CMakeLists.txt"].map(classifyRepoPath)).toEqual(["code", "code", "code", "code"]);
  });

  const triage = (goal: string, extra: Partial<Parameters<typeof evaluateHandoffAutoTriage>[0]> = {}) =>
    evaluateHandoffAutoTriage({ requestedRouteKind: "fix", requestedWorkType: "backend", title: "Work", goal, ...extra });

  it("finds them in more spellings and never only the end of a path", () => {
    const spellings: [string, string[]][] = [
      ["Fix ./auth.js please", ["auth.js"]], ["Исправь ./Login.js:42", ["Login.js"]], ["Fix Login.js:42", ["Login.js"]], ["Fix deploy/Dockerfile.prod.", ["deploy/Dockerfile.prod"]],
      ["Fix docker/api.Dockerfile", ["docker/api.Dockerfile"]], ["Fix src/auth/Login.cshtml", ["src/auth/Login.cshtml"]], ["Fix `auth.mts`", ["auth.mts"]],
      ["Fix src/auth/[[...slug]]/page.tsx", ["src/auth/[[...slug]]/page.tsx"]], ["Fix src/routes/$postId.tsx", ["src/routes/$postId.tsx"]],
      ["Fix src/auth/{a b}/page.tsx", []], ["Like example.kz/login/index.html", []], ["Like www.example.co.uk/login/index.html", []],
      ["See https://[::1]:8080/auth/index.html", []], ["Fix the Dockerfile. Then stop", ["Dockerfile"]],
    ];
    for (const [goal, paths] of spellings) expect({ goal, paths: triage(goal).knownPaths }).toEqual({ goal, paths });
  });

  it("make a documents run with code a code run, and leave pages to the writers", () => {
    const docs = (workType: "marketing-ads" | "research-docs", path: string) => {
      const { effectiveRouteKind, effectiveWorkType } = triage("Change it", {
        requestedRouteKind: "docs", requestedWorkType: workType, waveTasks: [task("K1", { ownsPaths: [path] })], fromCards: true,
      });
      return effectiveRouteKind + "/" + effectiveWorkType;
    };
    expect(docs("marketing-ads", "src/auth.ts")).toBe("feature/backend");
    expect(docs("research-docs", "src/auth.mts")).toBe("feature/backend");
    expect(docs("research-docs", "Dockerfile")).toBe("feature/backend");
    expect(docs("marketing-ads", "ads/slogan.txt")).toBe("docs/marketing-ads");
    expect(docs("marketing-ads", "ads/page.html")).toBe("docs/marketing-ads");
  });

  it("bring a security reviewer when only the plan names a sensitive file", () => {
    const reviewersFor = (path: string) => plan(
      run({ workType: "marketing-ads", routePlan: null, stage: "stage0_verify", waveTasks: [task("K1", { ownsPaths: [path] })] }),
      [record("wave_exec", "wave_exec:w0:K1", { nodeId: "K1", waveIndex: 0 }), checks("r0")],
    ).threads.map((thread) => thread.modelRole);
    expect(reviewersFor("src/auth.ts")).toEqual(["spec-critic", "content-editor", "code-critic", "security-critic"]);
    expect(reviewersFor("src/list.ts")).toEqual(["spec-critic", "content-editor", "code-critic"]);
  });

  it("may not hide behind a second spelling in a plan", () => {
    expect(validateHandoffWaveTaskGraph([task("A", { ownsPaths: ["src/identity/../auth/gate.ts"] })])[0]).toContain('write this path without ".."');
    expect(validateHandoffWaveTaskGraph([task("A", { ownsPaths: ["src/a..b/gate.ts", "src/[...slug]/page.ts"] })])).toEqual([]);
  });
});
