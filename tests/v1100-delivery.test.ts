import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { restoreReviewedFilesOnHost } from "@/src/modules/execution-pool/server/host";
import { cleanUpAfterEach, makeRun, type Run } from "./support/delivery-run";

cleanUpAfterEach();

describe("work of a run that started from a feature branch", () => {
  it("goes into that branch and to the server, and the copy is removed", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner", worktreeCleaned: true, branchDeleted: true });
    expect(run.git("show", "feat/owner:b.txt")).toBe("work");
    expect(run.remote("rev-parse", "feat/owner")).toBe(run.git("rev-parse", "feat/owner"));
    expect(readFileSync(join(run.root, "b.txt"), "utf8")).toBe("work\n");
    expect(existsSync(run.workspace)).toBe(false);
  });

  it("does not overwrite a file of the owner that git ignores", async () => {
    const run = await makeRun();
    writeFileSync(join(run.root, "private.txt"), "unique notes\n");
    writeFileSync(join(run.workspace, "private.txt"), "default template\n");
    run.inCopy("add", "-f", "private.txt");
    run.inCopy("commit", "-q", "-m", "template");

    const receipt = await run.deliver({ deliveryTarget: "commit-only" }, await run.check());

    expect(readFileSync(join(run.root, "private.txt"), "utf8")).toBe("unique notes\n");
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("kept on its own branch");
  });

  it("leaves no conflict in the owner's folder, whatever their git settings", async () => {
    const run = await makeRun();
    run.git("config", "merge.autoStash", "true");
    run.git("config", "branch.feat/owner.mergeOptions", "--squash");
    writeFileSync(join(run.root, "a.txt"), "owner edits\n");
    writeFileSync(join(run.workspace, "a.txt"), "run edits\n");

    const receipt = await run.deliver({}, await run.check());

    expect(run.git("status", "--porcelain")).toBe("M a.txt");
    expect(readFileSync(join(run.root, "a.txt"), "utf8")).toBe("owner edits\n");
    expect(run.git("stash", "list")).toBe("");
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(run.remote("show", "feat/run-one:a.txt")).toBe("run edits");
  });

  it("sends only its own commit when the owner committed between two attempts", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    let refusals = 1;
    const push = (argv: readonly string[]) =>
      argv[1] === "push" && refusals-- > 0 ? { exitCode: 1, stderr: "server hung up" } : undefined;

    expect((await run.deliver({}, checked, push)).ok).toBe(false);
    const delivered = run.git("rev-parse", "feat/owner");
    writeFileSync(join(run.root, "not-ready.txt"), "private draft\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "not for the server yet");

    expect(await run.deliver({}, checked, push)).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner" });
    expect(run.remote("rev-parse", "feat/owner")).toBe(delivered);
    // A third attempt finds the work on the server, even after the owner sent theirs on top of it.
    run.git("push", "-q", "origin", "feat/owner");
    expect(await run.deliver({ autoCleanupWorktree: false }, { ...checked, workspaceRoot: run.root })).toMatchObject({ ok: true });
    expect(run.remote("rev-parse", "feat/owner")).toBe(run.git("rev-parse", "feat/owner"));
  });

  it("is not merged into the base branch together with the owner's unfinished work", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const mainBefore = run.remote("rev-parse", "main");

    const receipt = await run.deliver({ deliveryTarget: "merge-to-main-and-push" }, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: false, branchName: "feat/owner" });
    expect(receipt.summary).toContain("not merged into main, because the run started from feat/owner");
    expect(run.remote("rev-parse", "main")).toBe(mainBefore);
    expect(run.git("symbolic-ref", "--short", "HEAD")).toBe("feat/owner");
  });
});

describe("what is committed", () => {
  it("is exactly what was checked, whatever lies in the copy by now", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");
    const checked = await run.check();
    writeFileSync(join(run.workspace, "late.txt"), "nobody looked at this\n");

    const receipt = await run.deliver({}, checked);

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/run-one", worktreeCleaned: false });
    expect(run.remote("rev-parse", "feat/run-one^{tree}")).toBe(checked.reviewChange!.tree);
    expect(readFileSync(join(run.workspace, "late.txt"), "utf8")).toBe("nobody looked at this\n");
  });

  it("names files that the project's commit hook changed", async () => {
    const run = await makeRun({ startBranch: "main" });
    const hook = join(run.root, ".git", "hooks", "pre-commit");
    mkdirSync(join(run.root, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho generated > extra.txt\ngit add extra.txt\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt.ok).toBe(true);
    expect(receipt.summary).toContain("commit hooks changed extra.txt after the checks");
  });

  it("waits in the copy when automatic commits are off, and nothing counts as sent", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");

    const receipt = await run.deliver({ autoCommit: false }, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: false, worktreeCleaned: false });
    expect(receipt.summary).toContain("The checked work waits in " + run.workspace);
    expect(run.remote("branch", "--list", "feat/owner")).toBe("");
  });

  it("is sent by the second attempt although a commit hook formatted it", async () => {
    const run = await makeRun({ startBranch: "main" });
    const hook = join(run.root, ".git", "hooks", "pre-commit");
    mkdirSync(join(run.root, ".git", "hooks"), { recursive: true });
    // Like lint-staged: formats what is staged and refuses a commit that would then be empty.
    writeFileSync(hook, "#!/bin/sh\necho formatted > b.txt\ngit add b.txt\n! git diff --cached --quiet HEAD\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");
    const checked = await run.check();
    const tree = checked.reviewChange!.tree;
    let faults = 1;
    const reset = (argv: readonly string[]) =>
      argv[1] === "push" && faults-- > 0 ? { exitCode: 1, stderr: "Connection reset by peer" } : undefined;

    expect((await run.deliver({}, checked, reset)).ok).toBe(false);
    // The formatted files are the delivered ones: neither unchecked edits nor something to undo.
    expect(await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree })).toMatchObject({ ok: true, files: [] });
    expect(await run.deliver({}, checked, reset)).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.remote("show", "feat/run-one:b.txt")).toBe("formatted");
    expect(run.remote("rev-list", "--count", "main..feat/run-one")).toBe("1");
  });

  it.each([
    ["on the run's own branch", (run: Run) => run.inCopy("status")],
    ["on another branch", (run: Run) => { run.git("branch", "private"); run.inCopy("checkout", "-q", "private"); }],
    ["on no branch", (run: Run) => run.inCopy("checkout", "-q", "--detach")],
  ])("never brings along what was committed after the checks %s", async (_name, move) => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    move(run);
    writeFileSync(join(run.workspace, "notes.txt"), "a reviewer's notes\n");
    run.inCopy("add", "notes.txt");
    run.inCopy("commit", "-q", "-m", "notes");
    const notes = run.inCopy("rev-parse", "HEAD");
    await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree: checked.reviewChange!.tree });

    const receipt = await run.deliver({}, checked);

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner", worktreeCleaned: true });
    expect(run.remote("show", "feat/owner:b.txt")).toBe("work");
    expect(run.remote("log", "--format=%s", "feat/owner")).not.toContain("notes");
    const holder = run.git("branch", "--contains", notes, "--format=%(refname:short)");
    expect(holder).not.toBe("");
    expect(receipt.summary).toContain("not checked stay here on " + holder);
  });

  it("stays on the run's own branch while nobody can say whether the start branch is the main one", async () => {
    const run = await makeRun({ startBranch: "trunk" });
    run.git("remote", "set-url", "origin", join(run.root, "gone"));
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const before = run.git("rev-parse", "trunk");
    const receipt = await run.deliver({ deliveryTarget: "commit-only" }, await run.check());
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("nobody could say whether trunk is the main branch");
    expect(run.git("rev-parse", "trunk")).toBe(before);
  });

  it("is not lost on a branch without commits", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    run.inCopy("checkout", "-q", "--orphan", "unborn");
    expect(await run.deliver({}, checked)).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner" });
    expect(run.remote("show", "feat/owner:b.txt")).toBe("work");
  });

  it("never lands on a branch the run did not make", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("branch", "owner/other");
    run.inCopy("checkout", "-q", "owner/other");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const other = run.git("rev-parse", "owner/other");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(run.git("rev-parse", "owner/other")).toBe(other);
    expect(run.remote("show", "feat/run-one:b.txt")).toBe("work");
  });

  it("counts as delivered when only the cleanup afterwards fails", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const receipt = await run.deliver({}, await run.check(), (argv) => {
      if (argv[1] === "push" && argv.includes(".")) throw new Error("connection reset");
      return undefined;
    });
    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true, branchDeleted: false });
  });
});
