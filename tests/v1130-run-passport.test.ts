import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { StageResult } from "@/src/contracts/stage-result-schemas";
import {
  buildConventionalCommitMessage,
  buildHierarchicalStagePrompt,
  buildPrBody,
  missingDecisionRecord,
  renderRunPassport,
  RUN_PASSPORT_MAX_BYTES,
  runPassportPath,
  stageResultParameters,
} from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import {
  createRunWorkspaceOnHost,
  removeRunWorkspaceOnHost,
  restoreReviewedFilesOnHost,
  writeReviewChangeOnHost,
} from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1130-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

const gitIn = (root: string) => (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();

const basePipeline = {
  pipelineId: "hp-1130", runId: "run-1130", projectId: "proj-invented", environmentId: null,
  workspaceRoot: "/copies/run-1130", hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
  title: "Invented run", goal: "Reach the invented goal.", qualityLoopMode: "blockers-only", maxFixRounds: 2,
  autoEscalateFailures: 1, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
  stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
  createdAt: 1, updatedAt: 1, completedAt: null,
};

function thread(overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  return {
    stageThreadId: "st-" + String(overrides.threadId), pipelineId: "hp-1130", stage: "wave_exec", stageKey: "wave_exec:w0:K1",
    threadId: "thr-1", role: "code-worker", modelRole: "code-worker", providerId: null, model: "coder-one", waveIndex: 0,
    nodeId: "K1", status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "done", blockers: [],
    error: null, createdAt: 2, updatedAt: 3, completedAt: 3, ...overrides,
  };
}

function form(overrides: Partial<StageResult>): StageResult {
  return { status: "pass", summary: "done", blockers: [], ...overrides };
}

const card = (nodeId: string, title: string, ownsPaths: string[]) => ({
  nodeId, title, prompt: "Do it.", waveIndex: 0, ownsPaths, dependsOn: [],
});

describe("the text of a passport", () => {
  const pipeline = handoffPipelineRecordSchema.parse({
    ...basePipeline, fixRound: 1,
    waveTasks: [card("K1", "First result", ["src/a.ts"]), card("K2", "Second result", ["src/b.ts"])],
  });
  const review = (round: number, blockers: string[]) => thread({
    threadId: "thr-review-" + String(round), stage: "review_fanout", stageKey: `review_fanout:r${round}:code-critic`,
    role: "critic", modelRole: "code-critic", model: "reviewer-one", nodeId: null,
    verdict: blockers.length === 0 ? "pass" : "fail", blockers, createdAt: 10 + round,
  });
  const threads = [
    thread({ threadId: "thr-k1" }),
    thread({ threadId: "thr-k2", nodeId: "K2", stageKey: "wave_exec:w0:K2" }),
    review(0, ["src/a.ts:4 loses the last line"]),
    thread({ threadId: "thr-fix", stage: "fixer", stageKey: "fixer:r1", nodeId: null, createdAt: 11 }),
    review(1, []),
  ];
  const forms = new Map([
    ["thr-k1", form({ why: "A map instead of a list, because ids repeat." })],
    ["thr-review-1", form({ decisionRecord: { state: "not_needed", reason: "It repairs a defect." } })],
  ]);

  it("names neither the user of the machine nor the folder of the copy", () => {
    const text = renderRunPassport({
      pipeline: handoffPipelineRecordSchema.parse({
        ...basePipeline, workspaceRoot: "/Users/ada/copies/run-1130",
        goal: "Repair /Users/ada/copies/run-1130/src/a.ts as in /home/ada/notes/b.md, C:\\Users\\Ada\\c.txt and `/Users/ada`. Keep /usr/local/bin and src/home/page.ts.",
        waveTasks: [card("K1", "Read /Users/ada/plan.md", ["/Users/ada/copies/run-1130/src/a.ts", "/home/ada/other/b.ts"])],
      }),
      stageThreads: [], forms: new Map(), nowMs: 60_000,
    });
    expect(text).toContain("Repair src/a.ts as in ~/notes/b.md, ~\\c.txt and `~`. Keep /usr/local/bin and src/home/page.ts.");
    expect(text).toContain("Read ~/plan.md (src/a.ts, ~/other/b.ts)");
    expect(text.toLowerCase()).not.toContain("ada");
  });

  it("holds the request, the cards with the reason, and how each finding ended", () => {
    const text = renderRunPassport({ pipeline, stageThreads: threads, forms, nowMs: 180_001 });
    expect(text).toContain("Reach the invented goal.");
    expect(text).toContain("- **K1** First result (src/a.ts)\n  - Why so: A map instead of a list, because ids repeat.");
    expect(text).toContain("- **K2** Second result (src/b.ts)");
    expect(text).toContain("- F1 (code-critic) src/a.ts:4 loses the last line — closed in repair 1");
    expect(text).toContain("Not needed: It repairs a defect.");
    expect(text).toContain("- Coders: coder-one; reviewers: reviewer-one");
  });

  it("does not say that a finding is closed when the last round still names it", () => {
    const open = [...threads.slice(0, 4), review(1, ["F1 src/a.ts:4 loses the last line"])];
    const text = renderRunPassport({ pipeline, stageThreads: open, forms, nowMs: 2 });
    expect(text).toContain("did not hold the delivery");
    expect(text).not.toContain("closed in repair");
  });

  it("removes a key also where the shortening would cut it in half", () => {
    const key = "ghp_" + "a".repeat(36);
    for (const lead of [0, 860, 870, 880, 890]) {
      const secret = { ...pipeline, goal: "x".repeat(lead) + " " + key + " " + "y ".repeat(2000) };
      expect(renderRunPassport({ pipeline: secret, stageThreads: threads, forms, nowMs: 2 })).not.toContain("ghp_");
    }
  });

  it("publishes neither a password nor an address, and still says what it was about", () => {
    const goal = "See /Users/jane.doe/a.md. Mail to jane.doe@example.invalid fails with DB_PASSWORD=FictionExample, password: hunter2x and пароль: Выдумка7. " +
      "Keep vitest@4.0.1, git@example.invalid:team/repo.git and the field token: string.";
    const named = { ...pipeline, title: "Mail for jane.doe@example.invalid", goal };
    const passport = renderRunPassport({ pipeline: named, stageThreads: [], forms: new Map(), nowMs: 2 });
    const body = buildPrBody({ pipeline: named, stageThreads: [], branchName: "feat/x", baseBranch: "main" });
    for (const text of [passport, body]) {
      expect(text).toContain("Mail to [email] fails with DB_PASSWORD=[redacted], password: [redacted] and пароль: [redacted]");
      expect(text).toContain("See ~/a.md.");
      expect(text).toContain("Keep vitest@4.0.1, git@example.invalid:team/repo.git and the field token: string.");
    }
    expect(passport + buildConventionalCommitMessage("fix", named.title, "run-1130")).not.toContain("jane.doe");
  });

  it("counts bytes, so a request in another script stays within the limit too", () => {
    for (const goal of ["改".repeat(899), "Починить выгрузку отчёта. ".repeat(60)]) {
      const waveTasks = Array.from({ length: 6 }, (_, index) => card("K" + String(index), "Выдуманный результат ".repeat(8), ["src/a.ts"]));
      const text = renderRunPassport({ pipeline: handoffPipelineRecordSchema.parse({ ...pipeline, goal, waveTasks }), stageThreads: threads, forms, nowMs: 2 });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(RUN_PASSPORT_MAX_BYTES);
      expect(text).toContain("- **K0** ");
    }
  });

  it("stays within its limit for the largest run", () => {
    const waveTasks = Array.from({ length: 200 }, (_, index) =>
      card("node-" + String(index), "Result ".repeat(30), Array.from({ length: 5 }, (__, file) => `src/${index}/${"f".repeat(90)}${file}.ts`)));
    const large = handoffPipelineRecordSchema.parse({ ...pipeline, goal: "g ".repeat(6000), waveTasks });
    const blockers = Array.from({ length: 60 }, (_, index) => `src/${index}.ts:1 ` + "b".repeat(400));
    const text = renderRunPassport({ pipeline: large, stageThreads: [review(0, blockers)], forms, nowMs: 2 });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(RUN_PASSPORT_MAX_BYTES);
    expect(text.startsWith("# Invented run\n")).toBe(true);
  });

  it("gives runs with similar names their own files inside the folder", () => {
    expect(runPassportPath("fix-one-20261222")).toBe(".orchestrator/runs/fix-one-20261222.md");
    const odd = ["a/b", "a b", "../a b", ".hidden", "Ж"].map(runPassportPath);
    expect(new Set(odd).size).toBe(odd.length);
    for (const path of odd) expect(path).toMatch(/^\.orchestrator\/runs\/[A-Za-z0-9_][A-Za-z0-9._-]*\.md$/);
  });

  it("names a missing decision record from the last answer only", () => {
    const missing = form({ decisionRecord: { state: "missing", reason: "The storage changes." } });
    expect(missingDecisionRecord(threads, new Map([["thr-review-0", missing]]))).toBe("The storage changes.");
    expect(missingDecisionRecord(threads, new Map([...forms, ["thr-review-0", missing]]))).toBeNull();
  });

  it("takes the decision record from the reviewer of the goal, whoever else answers later", () => {
    const goalReviewer = thread({ threadId: "thr-goal", stage: "review_fanout", nodeId: null, modelRole: "spec-critic", createdAt: 5 });
    const answers = new Map([...forms, ["thr-goal", form({ decisionRecord: { state: "missing", reason: "The storage changes." } })]]);
    expect(missingDecisionRecord([goalReviewer, ...threads], answers)).toBe("The storage changes.");
    expect(renderRunPassport({ pipeline, stageThreads: [goalReviewer, ...threads], forms: answers, nowMs: 2 }))
      .toContain("Still missing: The storage changes.");
  });
});

describe("who is asked for the reason", () => {
  const properties = (stage: Parameters<typeof stageResultParameters>[0]) =>
    Object.keys(stageResultParameters(stage)["properties"] as Record<string, unknown>);
  const pipeline = handoffPipelineRecordSchema.parse(basePipeline);

  it("is the one who builds; the reviewer answers about the decision record", () => {
    for (const stage of ["spec_architect", "wave_exec", "fixer", "recovery_architect"] as const) {
      expect(properties(stage)).toContain("why");
      expect(properties(stage)).not.toContain("decisionRecord");
      expect(buildHierarchicalStagePrompt(stage, pipeline, {})).toContain("why, only when you had a real choice");
    }
    expect(properties("review_fanout")).toContain("decisionRecord");
    expect(properties("merge_judge")).not.toContain("why");
  });

  it("asks one reviewer, the one who answers for the goal", () => {
    const asked = ["spec-critic", "code-critic", "security-critic"].filter((criticKind) =>
      buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind }).includes("field decisionRecord"));
    expect(asked).toEqual(["spec-critic"]);
  });
});

/** A project with a server and a run in its own copy that started from main. */
async function makeRun(options: {
  keepsPassports?: boolean; ignore?: string; files?: Record<string, string>; hooks?: Record<string, string>; agentCommits?: boolean;
} = {}) {
  const root = tempFolder("owner");
  const origin = tempFolder("origin");
  const git = gitIn(root);
  gitIn(origin)("init", "-q", "--bare", "-b", "main");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(root, "a.txt"), "one\n");
  if (options.ignore !== undefined) writeFileSync(join(root, ".gitignore"), options.ignore);
  if (options.keepsPassports !== false) {
    mkdirSync(join(root, ".orchestrator", "wiki"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "wiki", "RULES.md"), "- rule\n");
  }
  for (const [file, text] of Object.entries(options.files ?? {})) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  for (const [name, script] of Object.entries(options.hooks ?? {})) {
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "hooks", name), "#!/bin/sh\n" + script + "\n");
    chmodSync(join(root, ".git", "hooks", name), 0o755);
  }
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave" },
    { worktreesRoot: tempFolder("trees") },
  );
  if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
  const workspace = copy.workspacePath!;
  writeFileSync(join(workspace, "a.txt"), "two\n");
  if (options.agentCommits === true) gitIn(workspace)("commit", "-q", "--no-verify", "-a", "-m", "saved by the agent");
  const { change } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });

  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: tempFolder("bb") });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const pipeline: HandoffPipelineRecord = handoffPipelineRecordSchema.parse({
    ...basePipeline, workspaceRoot: workspace, reviewChange: change,
    waveTasks: [card("K1", "First result", ["a.txt"]), card("K2", "Second result", ["b.txt"])],
    runWorkspace: {
      mode: "own", sourcePath: root, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName,
      startBranch: "main", baseCommit: copy.baseCommit,
    },
  });
  const checks = thread({ threadId: "host-checks", stage: "stage0_verify", stageKey: "stage0_verify:r0", nodeId: null });
  const passport = { path: runPassportPath(pipeline.runId), text: "# Invented run\n\n- Run: `run-1130`, today\n\nWhy it was done.\n" };

  return {
    root, git, workspace, inCopy: gitIn(workspace), change: change!, passport,
    deliver(
      settings: Partial<GitDeliverySettings> = {},
      onCommand?: (argv: readonly string[]) => boolean,
      addRunPassport: typeof caller.addRunPassport = caller.addRunPassport,
    ) {
      return createGitDeliveryService({
        coreBridgeService: {},
        hostCaller: {
          scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource,
          addRunPassport,
          runZeroLeakWorker: async (input, route) => onCommand?.(input.argv) === true
            ? {
                launched: true, exitCode: 1, timedOut: false, durationMs: 1, exposedEnvKeys: [],
                stdoutSnippet: "", stderrSnippet: "invented refusal",
              }
            : caller.runZeroLeakWorker(input, route),
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", ...settings }),
        releaseRunWorkspace: async () => {
          const { removed, reason } = await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: copy.worktreePath! });
          return { released: removed, reason };
        },
      }).deliverAndCleanup({ pipeline, stageThreads: [checks], passport });
    },
  };
}

describe("a passport on its way into the project", () => {
  it("lies in the commit, which names it, and the copy still goes away", async () => {
    const run = await makeRun();

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("show", "feat/run-one:" + run.passport.path)).toBe(run.passport.text.trim());
    expect(run.git("show", "--name-only", "--format=", "feat/run-one").split("\n").sort()).toEqual([run.passport.path, "a.txt"]);
    const message = run.git("log", "-1", "--format=%B", "feat/run-one");
    expect(message).toContain("- K1: First result\n- K2: Second result");
    expect(message).toContain("Graph-Orchestrator-Run: run-1130\nRun-Passport: " + run.passport.path);
    expect(existsSync(run.workspace)).toBe(false);
  });

  it("is no unchecked edit when the delivery is repeated after a failed push", async () => {
    const run = await makeRun();

    const first = await run.deliver({}, (argv) => argv[1] === "push");
    const restored = await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree: run.change.tree });
    const second = await run.deliver();

    expect(first).toMatchObject({ ok: false, pushed: false });
    expect(restored).toMatchObject({ ok: true, files: [] });
    expect(second).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("rev-list", "--count", "main..feat/run-one")).toBe("1");
    expect(run.git("show", "feat/run-one:" + run.passport.path)).toBe(run.passport.text.trim());
  });

  it.each([
    ["has no folder of the orchestrator", { keepsPassports: false }],
    ["ignores the passports", { ignore: ".orchestrator/runs/\n" }],
  ])("stays out of a project that %s", async (_name, options) => {
    const run = await makeRun(options);

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("show", "--name-only", "--format=", "feat/run-one")).toBe("a.txt");
    expect(run.git("log", "-1", "--format=%B", "feat/run-one")).not.toContain("Run-Passport");
  });

  it("leaves a file of the same name alone and names the place it took instead", async () => {
    const run = await makeRun({ files: { [runPassportPath("run-1130")]: "Notes of the owner.\n" } });

    const receipt = await run.deliver();

    const second = run.passport.path.replace(".md", "-2.md");
    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("show", "feat/run-one:" + run.passport.path)).toBe("Notes of the owner.");
    expect(run.git("show", "feat/run-one:" + second)).toBe(run.passport.text.trim());
    expect(run.git("log", "-1", "--format=%B", "feat/run-one")).toContain("Run-Passport: " + second);
  });

  it("replaces the passport of the same run", async () => {
    const run = await makeRun({ files: { [runPassportPath("run-1130")]: "# Earlier\n\n- Run: `run-1130`, yesterday\n" } });

    await run.deliver();

    expect(run.git("show", "feat/run-one:" + run.passport.path)).toBe(run.passport.text.trim());
  });

  it.each([
    ["reads the staged files from the folder", "git diff --cached --name-only --diff-filter=AM | while read -r file; do cat \"$file\" >/dev/null || exit 1; done"],
    ["stages the whole folder again", "git add -A"],
  ])("gets past a hook of the project that %s", async (_name, script) => {
    const run = await makeRun({ hooks: { "pre-commit": script } });

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("show", "feat/run-one:" + run.passport.path)).toBe(run.passport.text.trim());
  });

  it("does not wait in the folder when a hook refuses the commit", async () => {
    const run = await makeRun({ hooks: { "pre-commit": "exit 1" } });

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: false, pushed: false });
    expect(existsSync(join(run.workspace, run.passport.path))).toBe(false);
    expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("two\n");
    expect(await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree: run.change.tree })).toMatchObject({ ok: true, files: [] });
  });

  it("says so when a hook takes it out of the commit", async () => {
    const run = await makeRun({ hooks: { "pre-commit": "git rm -q --cached -r .orchestrator/runs" } });

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: true, pushed: true });
    expect(receipt.summary).toContain("commit hooks took the run passport out");
  });

  it("follows in its own commit when an agent committed the work itself", async () => {
    const run = await makeRun({ agentCommits: true });

    const first = await run.deliver({}, (argv) => argv[1] === "push");
    const receipt = await run.deliver();

    expect(first).toMatchObject({ ok: false, pushed: false });
    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.git("log", "--format=%s", "main..feat/run-one").split("\n")).toEqual(["docs(orchestrator): Invented run", "saved by the agent"]);
    expect(run.git("show", "--name-only", "--format=", "feat/run-one")).toBe(run.passport.path);
  });

  it("does not hold up work that an agent committed itself", async () => {
    const run = await makeRun({ agentCommits: true, hooks: { "pre-commit": "echo invented rule >&2; exit 1" } });

    const receipt = await run.deliver();

    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(receipt.summary).toContain("no run passport was written (invented rule");
    expect(run.git("log", "--format=%s", "main..feat/run-one")).toBe("saved by the agent");
  });

  it("names the commit of the run also when a merge takes it into the base branch", async () => {
    const run = await makeRun();
    writeFileSync(join(run.root, "other.txt"), "someone else\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "meanwhile");
    run.git("push", "-q", "origin", "main");

    const receipt = await run.deliver({ deliveryTarget: "merge-to-main-and-push" });

    expect(receipt).toMatchObject({ ok: true, mergedToBase: true });
    expect(receipt.runCommitSha).not.toBe(receipt.commitSha);
    const since = run.git("rev-parse", "main~2");
    expect(run.git("diff", "--name-only", since, receipt.runCommitSha!).split("\n").sort()).toEqual([run.passport.path, "a.txt"]);
  });

  it("never holds up the work: a machine that cannot write it is only named", async () => {
    const run = await makeRun();

    const receipt = await run.deliver({}, undefined, () => Promise.reject(new Error("unknown method addRunPassport")));

    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(receipt.summary).toContain("no run passport was written (unknown method addRunPassport)");
    expect(run.git("show", "feat/run-one:a.txt")).toBe("two");
  });

  it("stays readable in a copy that is kept", async () => {
    const run = await makeRun();

    const receipt = await run.deliver({ deliveryTarget: "commit-only" });

    expect(receipt).toMatchObject({ ok: true, pushed: false, worktreeCleaned: false });
    expect(readFileSync(join(run.workspace, run.passport.path), "utf8")).toBe(run.passport.text);
    expect(run.inCopy("status", "--porcelain")).toBe("");
  });
});
