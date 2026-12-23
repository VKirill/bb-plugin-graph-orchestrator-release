import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { buildPrBody, buildPrReviewComment } from "@/src/modules/execution-pool";
import { redactSecrets } from "@/src/shared/redaction";
import { removeRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { cleanUpAfterEach, makeRun, CHECKED } from "./support/delivery-run";

cleanUpAfterEach();

describe("a merge into the base branch", () => {
  const merge = { deliveryTarget: "merge-to-main-and-push" } as const;

  it("moves the owner's folder forward and removes the copy and its branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("config", "branch.main.mergeOptions", "--no-commit");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    writeFileSync(join(run.root, "c.txt"), "the owner went on\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "owner");

    expect(await run.deliver(merge, await run.check()))
      .toMatchObject({ ok: true, pushed: true, mergedToBase: true, worktreeCleaned: true, branchDeleted: true });
    expect(run.git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(run.root, "b.txt"), "utf8")).toBe("work\n");
    expect(run.remote("rev-parse", "main")).toBe(run.git("rev-parse", "main"));
    expect(run.git("log", "-1", "--format=%s")).toBe("merge: Invented delivery (run-delivery)");
  });

  it.each([
    ["edits", "a.txt", "one\nowner edits\n"], ["ignored files", "private.txt", "unique notes\n"],
  ])("keeps the owner's %s and leaves the work on its branch", async (_name, file, content) => {
    const run = await makeRun({ startBranch: "main" });
    run.git("config", "merge.autoStash", "true");
    writeFileSync(join(run.root, file), content);
    writeFileSync(join(run.workspace, file), "from the run\n");
    run.inCopy("add", "-f", file);

    const receipt = await run.deliver(merge, await run.check());

    expect(readFileSync(join(run.root, file), "utf8")).toBe(content);
    expect(run.git("stash", "list")).toBe("");
    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: false, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("not merged into main: main in " + run.git("rev-parse", "--show-toplevel"));
    expect(run.remote("show", "feat/run-one:" + file)).toBe("from the run");
  });

  it("sends only the merge when the owner committed between two attempts", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    let faults = 1;
    const push = (argv: readonly string[]) => argv[1] === "push" && faults-- > 0 ? { exitCode: 1, stderr: "timed out" } : undefined;
    expect(await run.deliver(merge, checked, push)).toMatchObject({ ok: false, mergedToBase: true });
    const merged = run.git("rev-parse", "main");
    writeFileSync(join(run.root, "draft.txt"), "private\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "not for the server yet");

    expect(await run.deliver(merge, checked, push)).toMatchObject({ ok: true, pushed: true, mergedToBase: true });
    expect(run.remote("rev-parse", "main")).toBe(merged);
  });

  it("names the files of a conflict and changes nothing", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "a.txt"), "from the run\n");
    writeFileSync(join(run.root, "a.txt"), "from the owner\n");
    run.git("commit", "-q", "-am", "owner");
    const before = run.git("rev-parse", "main");
    const receipt = await run.deliver(merge, await run.check());
    expect(receipt).toMatchObject({ ok: false, mergedToBase: false, error: "merge conflict with main in a.txt" });
    expect(run.git("rev-parse", "main")).toBe(before);
    expect(run.git("status", "--porcelain")).toBe("");
  });

  it("does not take a tag for the base branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("tag", "release");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const receipt = await run.deliver({ ...merge, baseBranch: "release" },
      { ...await run.check(), runWorkspace: { ...run.pipeline().runWorkspace!, startBranch: null } });
    expect(receipt).toMatchObject({ ok: false, error: "the base branch release does not exist", worktreeCleaned: false });
  });

  it("does not take a file of the same name for the branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("checkout", "-q", "-b", "elsewhere");
    writeFileSync(join(run.root, "release"), "tracked\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "a file named like the base branch");
    writeFileSync(join(run.root, "release"), "owner edits\n");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    // The configured base branch does not exist at all, and the merge happens in the owner's folder.
    const receipt = await run.deliver(
      { deliveryTarget: "merge-to-main-and-push", baseBranch: "release" },
      { ...await run.check(), runWorkspace: { ...run.pipeline().runWorkspace!, startBranch: null } },
    );

    expect(receipt).toMatchObject({ ok: false, mergedToBase: false });
    expect(readFileSync(join(run.root, "release"), "utf8")).toBe("owner edits\n");
  });

  it("happens in the folder that has the base branch open, also for a run stored by an older version", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    const receipt = await run.deliver({ deliveryTarget: "merge-to-main-and-push" }, { runWorkspace: undefined });

    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: true });
    expect(run.git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(run.remote("show", "main:b.txt")).toBe("work");
  });
});

describe("removing a copy", () => {
  it("first gives a branch to a commit that has none", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.inCopy("checkout", "-q", "--detach");
    writeFileSync(join(run.workspace, "b.txt"), "work without a branch\n");
    run.inCopy("add", "-A");
    run.inCopy("commit", "-q", "-m", "lonely");
    const lonely = run.inCopy("rev-parse", "HEAD");
    // A stash also points at the commit, but only until somebody drops it.
    writeFileSync(join(run.workspace, "b.txt"), "edited\n");
    run.inCopy("stash");

    expect(await removeRunWorkspaceOnHost({ repoRoot: run.root, worktreePath: run.copy.worktreePath! })).toEqual({ removed: true, reason: null });
    expect(run.git("branch", "--contains", lonely, "--format=%(refname:short)")).toBe("feat/run-one-detached-" + lonely.slice(0, 12));
  });
});

describe("text that goes into a pull request", () => {
  // Invented values assembled at runtime so the repository never holds a literal secret.
  const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";

  it("carries no secret, not even a shortened one", async () => {
    const summary = "x".repeat(120) + " " + token;
    const input = {
      pipeline: { runId: "run-" + token, routeKind: "feature", workType: "backend", goal: "Use " + token } as HandoffPipelineRecord,
      stageThreads: [{ ...CHECKED, summary }],
    };
    expect(buildPrReviewComment(input)).not.toContain("ghp_");
    const body = buildPrBody({ ...input, branchName: "a", baseBranch: "b" });
    expect(body).toContain("Use [redacted]");
    expect(body).not.toContain("ghp_");
  });

  it.each([
    ["a private key", "-----BEGIN RSA " + "PRIVATE KEY-----\nabc\n-----END RSA " + "PRIVATE KEY-----"],
    ["a cut private key", "-----BEGIN " + "PRIVATE KEY-----\nabc"],
    ["a header", "Bearer " + "abcdefghijklmnop.qrst"],
    ["a basic header", "Authorization: Basic " + "aW52ZW50ZWQ6c2VjcmV0"],
    ["a password in an address", "https://user:" + "invented@"],
    ["a fine-grained token", "github_pat_" + "11ABCDEFG0abcdefghijkl"],
  ])("hides %s and leaves ordinary words", (_name, secret) => {
    expect(redactSecrets("before " + secret)).toBe("before [redacted]");
    expect(redactSecrets("The bearer of this token opens the task list.")).toBe("The bearer of this token opens the task list.");
  });
});
