import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord, type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { deliveredCommitRef } from "@/src/contracts/run-workspace-schemas";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1170-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

const gitIn = (root: string) => (...args: string[]): string =>
  execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: root, stdio: "pipe" }).toString().trim();

function put(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

function card(nodeId: string, ownsPaths: string[], extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return { nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths, dependsOn: [], doneWhen: [nodeId + ".1 It works"], ...extra };
}

const CHECKED: HandoffStageThreadRecord = {
  stageThreadId: "st-checks", pipelineId: "hp-commits", stage: "stage0_verify", stageKey: "stage0_verify:r0",
  threadId: "host-checks", role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0,
  nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0 invented",
  blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};
const PASSPORT = { path: ".orchestrator/runs/run-commits.md", text: "# Invented run\n" };
const TWO = [card("K1", ["src/one.ts"]), card("K2", ["src/two/**"])];

/** A project with a server and a run in its own copy; `start` is what the project holds before the run. */
async function makeRun(options: { start?: Record<string, string>; folder?: string; keepsPassports?: boolean } = {}) {
  const root = tempFolder("owner");
  const origin = tempFolder("origin");
  const git = gitIn(root);
  gitIn(origin)("init", "-q", "--bare", "-b", "main");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented Иван");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  const project = options.folder === undefined ? root : join(root, options.folder);
  put(project, { "README.md": "start\n", ...(options.keepsPassports === true ? { ".orchestrator/project.md": "notes\n" } : {}), ...options.start });
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: project, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave" },
    { worktreesRoot: tempFolder("trees") },
  );
  if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
  const workspace = copy.workspacePath!;
  const inCopy = gitIn(workspace);
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: tempFolder("bb") });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });

  const check = async (): Promise<NonNullable<HandoffPipelineRecord["reviewChange"]>> => {
    const { change, error } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });
    if (change === null) throw new Error(String(error));
    return change;
  };
  const commits = (branch = "feat/run-one"): string[] => {
    const text = git("rev-list", "--reverse", "main.." + branch);
    return text === "" ? [] : text.split("\n");
  };
  return {
    root, origin, git, workspace, inCopy, caller, check, commits,
    /** Delivers the checked files; `onCommand` answers in place of git when it returns text. */
    async deliver(
      waveTasks: HandoffWaveTask[],
      extra: {
        change?: HandoffPipelineRecord["reviewChange"]; title?: string; passport?: typeof PASSPORT;
        settings?: Partial<GitDeliverySettings>; onCommand?: (argv: readonly string[]) => string | undefined;
      } = {},
    ) {
      const change = extra.change ?? await check();
      const pipeline = handoffPipelineRecordSchema.parse({
        pipelineId: "hp-commits", runId: "run-commits", projectId: "proj-invented", environmentId: null, workspaceRoot: workspace,
        hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend", title: extra.title ?? "Invented delivery",
        goal: "Deliver invented work.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1,
        pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0,
        waveTasks, reviewChange: change, error: null, createdAt: 1, updatedAt: 1, completedAt: null,
        runWorkspace: {
          mode: "own", sourcePath: project, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName,
          startBranch: "main", baseCommit: copy.baseCommit,
        },
      });
      const receipt = await createGitDeliveryService({
        coreBridgeService: {},
        hostCaller: {
          scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource, addRunPassport: caller.addRunPassport, splitCommitByCards: caller.splitCommitByCards,
          runZeroLeakWorker: async (input, route) => {
            const refusal = extra.onCommand?.(input.argv);
            return refusal === undefined ? caller.runZeroLeakWorker(input, route) : {
              launched: true, exitCode: 1, timedOut: false, durationMs: 1, exposedEnvKeys: [], stdoutSnippet: "", stderrSnippet: refusal,
            };
          },
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", autoCleanupWorktree: false, ...extra.settings }),
      }).deliverAndCleanup({ pipeline, stageThreads: [CHECKED], passport: extra.passport ?? null });
      return { receipt, change };
    },
    /** Card(s) named by each commit, "" for the rest. */
    owners: () => commits().map((commit) => git("log", "-1", "--format=%(trailers:key=Graph-Orchestrator-Card,valueonly)", commit)),
    filesOf: (commit: string) => git("diff-tree", "-r", "--no-commit-id", "--name-status", "--no-renames", commit).split("\n").sort(),
    treeOf: (rev: string) => git("rev-parse", rev + "^{tree}"),
    hook(name: string, script: string): void {
      const file = join(root, ".git/hooks", name);
      put(root, { [".git/hooks/" + name]: "#!/bin/sh\n" + script + "\n" });
      chmodSync(file, 0o755);
    },
  };
}

const MODIFIED = { "src/one.ts": "one\n", "src/two/a.ts": "two a\n", "src/two/b.ts": "two b\n" };

describe("a delivery of two cards", () => {
  it("ends in one commit for each, and the last holds exactly the checked files", async () => {
    const run = await makeRun();
    put(run.workspace, MODIFIED);

    const { receipt, change } = await run.deliver(TWO);

    expect(receipt).toMatchObject({ ok: true, pushed: true });
    const [first, second] = run.commits();
    expect(run.owners()).toEqual(["K1", "K2"]);
    expect(run.filesOf(first!)).toEqual(["A\tsrc/one.ts"]);
    expect(run.filesOf(second!)).toEqual(["A\tsrc/two/a.ts", "A\tsrc/two/b.ts"]);
    expect(run.treeOf(second!)).toBe(change!.tree);
    expect(run.git("log", "-1", "--format=%s", first!)).toBe("feat(orchestrator): Result K1");
    for (const commit of [first!, second!]) {
      expect(run.git("log", "-1", "--format=%(trailers:key=Graph-Orchestrator-Run,valueonly)", commit)).toBe("run-commits");
      expect(run.git("log", "-1", "--format=%an <%ae> %cn", commit)).toBe("Invented Иван <invented@example.invalid> Invented Иван");
    }
    // What was sent, what the copy stands on and what the receipt names are the same commit.
    expect(run.inCopy("rev-parse", "HEAD")).toBe(second);
    expect(gitIn(run.origin)("rev-parse", "feat/run-one")).toBe(second);
    expect(second!.startsWith(receipt.commitSha!)).toBe(true);
    expect(run.inCopy("status", "--porcelain")).toBe("");
    // A line leads to its card.
    expect(run.git("blame", "-l", "-s", "feat/run-one", "--", "src/one.ts")).toContain(first!);
  });

  it("keeps the order of the plan, not that of the list", async () => {
    const run = await makeRun();
    put(run.workspace, MODIFIED);
    await run.deliver([card("K2", ["src/two"], { waveIndex: 1, dependsOn: ["K1"] }), card("K1", ["src/one.ts"])]);
    expect(run.owners()).toEqual(["K1", "K2"]);
  });

  it("puts what no card owns, with the passport, into a last commit of the whole run", async () => {
    const run = await makeRun({ keepsPassports: true });
    put(run.workspace, { ...MODIFIED, "package-lock.json": "{}\n", "src/one.ts.snap": "of nobody\n" });
    const { change } = await run.deliver(TWO, { passport: PASSPORT });
    expect(run.owners()).toEqual(["K1", "K2", ""]);
    const rest = run.commits()[2]!;
    expect(run.filesOf(rest)).toEqual(["A\t" + PASSPORT.path, "A\tpackage-lock.json", "A\tsrc/one.ts.snap"]);
    expect(run.git("log", "-1", "--format=%B", rest)).toContain("- K1: Result K1\n- K2: Result K2");
    // Apart from the passport these are the checked files.
    expect(run.git("diff", "--name-only", change!.tree, rest)).toBe(PASSPORT.path);
  });

  it("takes along deleted, renamed and changed files, and one that became executable", async () => {
    const run = await makeRun({ start: { "src/one.ts": "long enough to be found again\n", "src/two/old.ts": "old\n", "src/two/run.sh": "echo\n" } });
    mkdirSync(join(run.workspace, "src/lib"));
    renameSync(join(run.workspace, "src/one.ts"), join(run.workspace, "src/lib/one.ts"));
    rmSync(join(run.workspace, "src/two/old.ts"));
    chmodSync(join(run.workspace, "src/two/run.sh"), 0o755);
    const { change } = await run.deliver([card("K1", ["src/one.ts", "src/lib/one.ts"]), card("K2", ["src/two"])]);
    const [first, second] = run.commits();
    expect(run.filesOf(first!)).toEqual(["A\tsrc/lib/one.ts", "D\tsrc/one.ts"]);
    expect(run.filesOf(second!)).toEqual([...(process.platform === "win32" ? [] : ["M\tsrc/two/run.sh"]), "D\tsrc/two/old.ts"].sort());
    expect(run.treeOf(second!)).toBe(change!.tree);
  });

  it("can turn a folder into a file and a file into a folder", async () => {
    const run = await makeRun({ start: { "src/one/index.ts": "one\n", "src/two": "two\n" } });
    rmSync(join(run.workspace, "src/one"), { recursive: true });
    rmSync(join(run.workspace, "src/two"));
    put(run.workspace, { "src/one": "a file now\n", "src/two/index.ts": "a folder now\n" });
    const { change } = await run.deliver([card("K1", ["src/one"]), card("K2", ["src/two"])]);
    expect(run.owners()).toEqual(["K1", "K2"]);
    expect(run.filesOf(run.commits()[0]!)).toEqual(["A\tsrc/one", "D\tsrc/one/index.ts"]);
    expect(run.treeOf("feat/run-one")).toBe(change!.tree);
  });

  it("knows files with spaces, Cyrillic letters, brackets and capitals", async () => {
    const run = await makeRun({ start: { "Отчёты/Йод и ёлка.md": "до\n" } });
    put(run.workspace, { "Отчёты/Йод и ёлка.md": "после\n", "src/app/[id]/Мой файл.tsx": "страница\n", "src/app/ОБЩЕЕ.ts": "x\n" });
    const { change } = await run.deliver([card("Отчёт", ["Отчёты/Йод и ёлка.md"]), card("K2", ["src/app/[id]/Мой файл.tsx", "src/app/Общее.ts"])]);
    expect(run.owners()).toEqual(["Отчёт", "K2"]);
    expect(run.filesOf(run.commits()[0]!)).toEqual(["M\tОтчёты/Йод и ёлка.md"]);
    expect(run.treeOf("feat/run-one")).toBe(change!.tree);
  });

  it("finds the files of a project that is a folder of the repository", async () => {
    const run = await makeRun({ folder: "app" });
    put(run.workspace, { ...MODIFIED, "../src/one.ts": "of another project\n" });
    await run.deliver(TWO);
    expect(run.owners()).toEqual(["K1", "K2", ""]);
    expect(run.filesOf(run.commits()[0]!)).toEqual(["A\tapp/src/one.ts"]);
    expect(run.filesOf(run.commits()[2]!)).toEqual(["A\tsrc/one.ts"]);
  });

  it.each([
    ["ends with a space, which git takes off", "a".repeat(71) + " and more"],
    ["ends in the middle of a sign", "a".repeat(71) + "🙂 and more"],
  ])("is divided when the title, cut at 72 letters, %s", async (_name, title) => {
    const run = await makeRun();
    put(run.workspace, MODIFIED);
    await run.deliver(TWO, { title });
    expect(run.owners()).toEqual(["K1", "K2"]);
  });

  it("takes along a file whose name only changed its case", async () => {
    const run = await makeRun({ start: { "src/One.ts": "one\n" } });
    run.inCopy("mv", "src/One.ts", "src/one.ts");
    put(run.workspace, { "src/two/a.ts": "two a\n" });
    const { change } = await run.deliver(TWO);
    expect(run.owners()).toEqual(["K1", "K2"]);
    expect(run.filesOf(run.commits()[0]!)).toEqual(["A\tsrc/one.ts", "D\tsrc/One.ts"]);
    expect(run.treeOf("feat/run-one")).toBe(change!.tree);
  });

  it("joins cards that share a file, also by way of a third one", async () => {
    const run = await makeRun();
    put(run.workspace, { ...MODIFIED, "src/three.ts": "three\n", "src/four.ts": "four\n" });
    await run.deliver([card("K1", ["src/one.ts"]), card("K4", ["src/four.ts"]), card("K2", ["src/two/**"]), card("K3", ["src/three.ts", "src/one.ts", "src/two/a.ts"])]);
    expect(run.owners()).toEqual(["K1, K2, K3", "K4"]);
  });
});

describe("one commit stays", () => {
  const single = async (run: Awaited<ReturnType<typeof makeRun>>, tasks = TWO) => {
    put(run.workspace, MODIFIED);
    const { receipt } = await run.deliver(tasks);
    expect(receipt).toMatchObject({ ok: true, pushed: true });
    expect(run.commits()).toHaveLength(1);
    expect(run.filesOf(run.commits()[0]!)).toHaveLength(3);
    expect(run.inCopy("status", "--porcelain")).toBe("");
  };

  it.each([
    ["the plan has one card", [card("K1", ["src"])]],
    ["only one card changed files", [card("K1", ["src"]), card("K2", ["docs/**"])]],
    ["a card may touch everything", [card("K1", ["src/one.ts"]), card("K2", ["**/*.ts"])]],
  ])("when %s", async (_name, tasks) => {
    await single(await makeRun(), tasks);
  });

  it("when a hook of the project writes into the message", async () => {
    const run = await makeRun();
    run.hook("commit-msg", 'printf "\\nChange-Id: I1234\\n" >> "$1"');
    await single(run);
    expect(run.git("log", "-1", "--format=%B", "feat/run-one")).toContain("Change-Id: I1234");
  });

  it("when the project would not have taken the message of a card", async () => {
    const run = await makeRun();
    // The title of the run fits the rule of this project, those of the cards do not.
    run.hook("commit-msg", 'head -1 "$1" | grep -q "K1\\|K2" && exit 1; exit 0');
    await single(run);
  });

  it("when a hook made a commit of its own on top", async () => {
    const run = await makeRun();
    run.hook("post-commit", 'test -f stamp.txt || { echo 1 > stamp.txt; git add stamp.txt; git commit -q -m "stamp"; }');
    put(run.workspace, MODIFIED);
    await run.deliver(TWO);
    expect(run.commits().map((commit) => run.git("log", "-1", "--format=%s", commit))).toEqual(["feat(orchestrator): Invented delivery", "stamp"]);
  });
});

it("takes along what a formatting hook of the project did to the files", async () => {
  const run = await makeRun();
  run.hook("pre-commit", "echo formatted >> src/one.ts; git add src/one.ts");
  put(run.workspace, MODIFIED);
  await run.deliver(TWO);
  expect(run.owners()).toEqual(["K1", "K2"]);
  expect(run.git("show", "feat/run-one:src/one.ts")).toBe("one\nformatted");
  expect(run.inCopy("status", "--porcelain")).toBe("");
});

describe("a delivery that is repeated", () => {
  it("finds its commits after a failed push instead of making them again", async () => {
    const run = await makeRun({ keepsPassports: true });
    put(run.workspace, { ...MODIFIED, "rest.txt": "rest\n" });
    const { receipt, change } = await run.deliver(TWO, { passport: PASSPORT, onCommand: (argv) => argv[1] === "push" ? "server hung up" : undefined });
    expect(receipt).toMatchObject({ ok: false, pushed: false });
    const made = run.commits();
    expect(made).toHaveLength(3);
    expect(run.inCopy("rev-parse", deliveredCommitRef(change!.tree))).toBe(made[2]);

    const again = await run.deliver(TWO, { passport: PASSPORT, change });
    expect(again.receipt).toMatchObject({ ok: true, pushed: true });
    expect(run.commits()).toEqual(made);
    expect(gitIn(run.origin)("rev-parse", "feat/run-one")).toBe(made[2]);
  });

  it("reaches the base branch with all of its commits", async () => {
    const run = await makeRun();
    put(run.workspace, MODIFIED);
    const { receipt } = await run.deliver(TWO, { settings: { deliveryTarget: "merge-to-main-and-push" } });
    expect(receipt).toMatchObject({ ok: true, mergedToBase: true });
const inMain = run.git("rev-list", "--reverse", "--no-merges", "main^1..main").split("\n");
    expect(inMain.map((commit) => run.git("log", "-1", "--format=%s", commit))).toEqual([
      "feat(orchestrator): Result K1", "feat(orchestrator): Result K2",
    ]);
    expect(gitIn(run.origin)("rev-parse", "main")).toBe(run.git("rev-parse", "main"));
  });
});

describe("the machine", () => {
  const MESSAGE = "feat: both\n\nGraph-Orchestrator-Run: run-commits";
  const REF = deliveredCommitRef("d".repeat(40));
  const groups = [{ roots: ["src/one.ts"], message: "feat: one" }, { roots: ["src/two"], message: "feat: two" }];
  async function committed(...options: string[]) {
    const run = await makeRun();
    put(run.workspace, MODIFIED);
    run.inCopy("add", "-A");
    run.inCopy(...options, "commit", "-q", "-m", MESSAGE);
    const commit = run.inCopy("rev-parse", "HEAD");
    run.inCopy("update-ref", REF, commit);
    const split = (over: object = {}) =>
      run.caller.splitCommitByCards(
        { workspacePath: run.workspace, commit, message: MESSAGE, groups, deliveredRef: REF, ...over }, { hostId: "local", timeoutMs: 60_000 },
      );
    return { ...run, commit, split };
  }

  it.runIf(process.platform !== "win32")("leaves a signed commit alone", async () => {
    const signer = join(tempFolder("signer"), "gpg");
    writeFileSync(signer, '#!/bin/sh\ncat > /dev/null\necho "[GNUPG:] SIG_CREATED D 1 8 00 1 INVENTED" >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\ninvented\\n-----END PGP SIGNATURE-----\\n"\n');
    chmodSync(signer, 0o755);
    const run = await committed("-c", "gpg.program=" + signer, "-c", "commit.gpgsign=true", "-c", "user.signingkey=INVENTED");
    expect(run.git("cat-file", "commit", run.commit)).toContain("gpgsig");
    expect(await run.split()).toMatchObject({ ok: true, commits: 1, keptBecause: "the commit is signed" });
    expect(run.inCopy("rev-parse", "HEAD")).toBe(run.commit);
  });

  it("leaves a branch alone that moved on", async () => {
    const run = await committed();
    put(run.workspace, { "later.txt": "later\n" });
    run.inCopy("add", "-A");
    run.inCopy("commit", "-q", "-m", "later");
    const later = run.inCopy("rev-parse", "HEAD");
    expect(await run.split()).toMatchObject({ ok: true, commits: 1, keptBecause: "the branch moved on" });
    expect([run.inCopy("rev-parse", "HEAD"), run.inCopy("rev-parse", REF)]).toEqual([later, run.commit]);
  });

  it("moves the branch and the mark of the delivery together or not at all", async () => {
    const run = await committed();
    const lock = join(run.inCopy("rev-parse", "--absolute-git-dir"), REF + ".lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "");
    expect(await run.split()).toMatchObject({ ok: false, commits: 1 });
    expect([run.inCopy("rev-parse", "HEAD"), run.inCopy("rev-parse", REF)]).toEqual([run.commit, run.commit]);
    rmSync(lock);
    expect(await run.split()).toMatchObject({ ok: true, commits: 2 });
    expect(run.inCopy("rev-parse", "HEAD")).toBe(run.inCopy("rev-parse", REF));
    expect(run.inCopy("symbolic-ref", "HEAD")).toBe("refs/heads/feat/run-one");
  });

  it("touches no folder the orchestrator did not make", async () => {
    const run = await committed();
    expect(await run.split({ workspacePath: run.root })).toMatchObject({ ok: false });
    expect(run.git("rev-list", "--count", "main")).toBe("1");
  });

  it("does not run the hooks of the project a second time", async () => {
    const run = await committed();
    run.hook("reference-transaction", "exit 1");
    run.hook("post-commit", "echo again >> hooks.txt");
    expect(await run.split()).toMatchObject({ ok: true, commits: 2 });
    expect(run.inCopy("status", "--porcelain")).toBe("");
  });
});
