import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRunWorkspaceOnHost,
  inspectRunSourceOnHost,
  removeRunWorkspaceOnHost,
  restoreReviewedFilesOnHost,
  writeReviewChangeOnHost,
} from "@/src/modules/execution-pool/server/host";

// Invented token assembled at runtime so the repository never holds a literal secret.
const INVENTED_SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1100-" + name + "-")));
  folders.push(folder);
  return folder;
}

function gitIn(root: string): (...args: string[]) => string {
  return (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
}

function write(root: string, file: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function read(root: string, file: string): string {
  return readFileSync(join(root, file), "utf8");
}

function makeRepo() {
  const root = tempFolder("repo");
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  write(root, ".gitignore", "node_modules/\n.env\ndist/\n");
  write(root, "src/a.txt", "one\n");
  write(root, "src/b.txt", "two\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const worktreesRoot = tempFolder("trees");
  const create = (input: Partial<Parameters<typeof createRunWorkspaceOnHost>[0]> = {}) => createRunWorkspaceOnHost(
    { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave", ...input },
    { worktreesRoot },
  );
  return { root, git, worktreesRoot, create };
}

describe("run source inspection", () => {
  it("tells a missing folder, a plain folder and a repository without commits apart", async () => {
    const plain = tempFolder("plain");
    const empty = tempFolder("empty");
    gitIn(empty)("init", "-q");

    expect((await inspectRunSourceOnHost({ sourcePath: join(plain, "absent") })).kind).toBe("missing");
    expect((await inspectRunSourceOnHost({ sourcePath: plain })).kind).toBe("not-a-repository");
    expect((await inspectRunSourceOnHost({ sourcePath: empty })).kind).toBe("no-commits");
  });

  it("names the branch and every changed file, also from a subfolder", async () => {
    const { root, git } = makeRepo();
    write(root, "src/a.txt", "changed\n");
    git("mv", "src/b.txt", "src/moved.txt");
    write(root, "src/новый файл.txt", "new\n");

    const source = await inspectRunSourceOnHost({ sourcePath: join(root, "src") });

    expect(source).toMatchObject({ kind: "repository", repoRoot: root, branch: "main", unfinishedOperation: null });
    expect(source.changedFiles.sort()).toEqual(["src/a.txt", "src/moved.txt", "src/новый файл.txt"]);
    expect(source.changedFileCount).toBe(3);
  });

  it("reports a merge that is not finished", async () => {
    const { root, git } = makeRepo();
    git("checkout", "-q", "-b", "other");
    write(root, "src/a.txt", "other\n");
    git("commit", "-q", "-am", "other");
    git("checkout", "-q", "main");
    write(root, "src/a.txt", "main\n");
    git("commit", "-q", "-am", "main");
    expect(() => git("merge", "other")).toThrow();

    expect((await inspectRunSourceOnHost({ sourcePath: root })).unfinishedOperation).toContain("merge");
  });
});

describe("own working copy of a run", () => {
  it("gives the run its own branch and folder and leaves the source as it was", async () => {
    const { root, git, create, worktreesRoot } = makeRepo();
    const head = git("rev-parse", "HEAD").trim();

    const copy = await create({ taskText: "The whole task." });

    expect(copy).toMatchObject({
      ok: true, error: null, reused: false, repoRoot: root, branchName: "feat/run-one", startBranch: "main",
      baseCommit: head, snapshotCommit: null, leftOut: [], dependenciesReady: true,
    });
    expect(copy.worktreePath!.startsWith(worktreesRoot)).toBe(true);
    expect(copy.workspacePath).toBe(copy.worktreePath);
    expect(read(copy.workspacePath!, ".graph-orchestrator/task.txt")).toBe("The whole task.");
    const inCopy = gitIn(copy.workspacePath!);
    expect(inCopy("status", "--porcelain")).toBe("");
    expect(inCopy("symbolic-ref", "--short", "HEAD").trim()).toBe("feat/run-one");
    expect(git("symbolic-ref", "--short", "HEAD").trim()).toBe("main");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("takes uncommitted changes along as the first commit without touching the source", async () => {
    const { root, git, create } = makeRepo();
    write(root, "src/a.txt", "staged\n");
    git("add", "src/a.txt");
    write(root, "src/a.txt", "edited later\n");
    unlinkSync(join(root, "src/b.txt"));
    write(root, "src/new.txt", "new\n");
    write(root, "notes.txt", "key " + INVENTED_SECRET + "\n");
    mkdirSync(join(root, "nested"));
    gitIn(join(root, "nested"))("init", "-q");
    write(root, "nested/x.txt", "x\n");
    const before = git("status", "--porcelain");
    const staged = git("show", ":src/a.txt");

    const copy = await create({ uncommittedChanges: "include" });

    expect(copy.error).toBeNull();
    expect(copy.snapshotCommit).toBe(copy.baseCommit);
    expect(copy.snapshotFileCount).toBe(3);
    expect(copy.leftOut).toHaveLength(2);
    expect(copy.leftOut.join("\n")).toContain("notes.txt (looks like a secret)");
    expect(copy.leftOut.join("\n")).toContain("nested (a separate git repository)");
    expect(copy.leftOut.join("\n")).not.toContain(INVENTED_SECRET);
    expect(read(copy.workspacePath!, "src/a.txt")).toBe("edited later\n");
    expect(read(copy.workspacePath!, "src/new.txt")).toBe("new\n");
    expect(existsSync(join(copy.workspacePath!, "src/b.txt"))).toBe(false);
    expect(existsSync(join(copy.workspacePath!, "notes.txt"))).toBe(false);
    expect(git("status", "--porcelain")).toBe(before);
    expect(git("show", ":src/a.txt")).toBe(staged);
  });

  it("keeps a secret out of the first commit wherever it hides", async () => {
    const { root, git, create } = makeRepo();
    write(root, "src/known.txt", "old " + INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "already public");
    write(root, "src/known.txt", "old " + INVENTED_SECRET + "\nnew line\n");
    write(root, "src/a.txt", "one\n" + INVENTED_SECRET + "\n");
    write(root, "staged.txt", INVENTED_SECRET + "\n");
    git("add", "staged.txt");
    write(root, "big.log", "x".repeat(3 * 1024 * 1024) + "\n" + INVENTED_SECRET + "\n");
    write(root, "src/b.txt", "harmless edit\n");
    const status = git("status", "--porcelain");

    const copy = await create({ uncommittedChanges: "include" });

    expect(copy.error).toBeNull();
    expect([...copy.leftOut].sort()).toEqual([
      "big.log (looks like a secret)", "src/a.txt (its edit: looks like a secret)", "staged.txt (looks like a secret)",
    ]);
    const inCopy = gitIn(copy.workspacePath!);
    expect(inCopy("diff", "--name-only", "HEAD~1", "HEAD").trim().split("\n")).toEqual(["src/b.txt", "src/known.txt"]);
    expect(read(copy.workspacePath!, "src/a.txt")).toBe("one\n");
    expect(git("status", "--porcelain")).toBe(status);
  });

  it("leaves out an edit that grew over the size limit, and never repeats a secret from a file name", async () => {
    const { root, git, create } = makeRepo();
    truncateSync(join(root, "src/a.txt"), 50 * 1024 * 1024 + 1);
    write(root, INVENTED_SECRET + ".log", "harmless\n");
    git("add", INVENTED_SECRET + ".log");

    expect((await inspectRunSourceOnHost({ sourcePath: root })).changedFiles.join()).not.toContain(INVENTED_SECRET);
    const copy = await create({ uncommittedChanges: "include" });

    expect([...copy.leftOut].sort()).toEqual(["[redacted].log (looks like a secret)", "src/a.txt (its edit: larger than 50 MB)"]);
    expect(read(copy.workspacePath!, "src/a.txt")).toBe("one\n");
  });

  it.each(["", "dirty"])("does not drop edits inside a submodule without a word (ignore=%s)", async (ignore) => {
    const { root, git, create } = makeRepo();
    const library = makeRepo();
    git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.root, "sub module");
    git("commit", "-q", "-m", "submodule");
    if (ignore !== "") git("config", "submodule.sub module.ignore", ignore);
    write(root, "sub module/src/a.txt", "edited inside\n");

    const refused = await create({ uncommittedChanges: "include" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("sub module");
    const left = await create({ uncommittedChanges: "leave" });
    expect(left.leftOut).toEqual(["sub module (a submodule, its files are not in the copy)"]);
  });

  it("starts from the last commit when the changes stay behind", async () => {
    const { root, create } = makeRepo();
    write(root, "src/a.txt", "unfinished\n");

    const copy = await create({ uncommittedChanges: "leave" });

    expect(read(copy.workspacePath!, "src/a.txt")).toBe("one\n");
    expect(read(root, "src/a.txt")).toBe("unfinished\n");
  });

  it("brings installed packages and local settings, but no build output", async () => {
    const { root, git, create } = makeRepo();
    write(root, "package-lock.json", "{}\n");
    write(root, "packages/lib/index.js", "lib\n");
    git("add", "-A");
    git("commit", "-q", "-m", "packages");
    write(root, "node_modules/dep/index.js", "dep\n");
    symlinkSync(join(root, "packages/lib"), join(root, "node_modules/lib"), "junction");
    mkdirSync(join(root, "node_modules/dep/node_modules/@scope"), { recursive: true });
    symlinkSync(join(root, "packages/lib"), join(root, "node_modules/dep/node_modules/@scope/lib"), "junction");
    write(root, ".env", "MODE=test\n");
    write(root, "dist/out.js", "built\n");

    const copy = await create();

    expect(copy.dependenciesReady).toBe(true);
    expect(read(copy.workspacePath!, "node_modules/dep/index.js")).toBe("dep\n");
    expect(read(copy.workspacePath!, ".env")).toBe("MODE=test\n");
    expect(existsSync(join(copy.workspacePath!, "dist"))).toBe(false);
    const link = join(copy.workspacePath!, "node_modules/lib");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(readlinkSync(link))).toBe(join(copy.workspacePath!, "packages/lib"));
    write(copy.workspacePath!, "node_modules/dep/node_modules/@scope/lib/index.js", "changed by the run\n");
    expect(read(root, "packages/lib/index.js")).toBe("lib\n");
    expect(read(copy.workspacePath!, "packages/lib/index.js")).toBe("changed by the run\n");
    write(copy.workspacePath!, "packages/lib/index.js", "lib\n");
    expect(gitIn(copy.workspacePath!)("status", "--porcelain")).toBe("");
  });

  it("keeps packages linked from outside the project working and moves links to its own folders into the copy", async () => {
    const { root, create } = makeRepo();
    const outside = tempFolder("outside");
    write(outside, "index.js", "outside\n");
    write(root, "..data/index.js", "inside\n");
    mkdirSync(join(root, "node_modules"));
    symlinkSync(process.platform === "win32" ? outside : relative(join(root, "node_modules"), outside), join(root, "node_modules/out"), "junction");
    symlinkSync(join(root, "..data"), join(root, "node_modules/data"), "junction");

    const copy = await create({ uncommittedChanges: "include" });

    expect(read(copy.workspacePath!, "node_modules/out/index.js")).toBe("outside\n");
    write(copy.workspacePath!, "node_modules/data/index.js", "changed by the run\n");
    expect(read(root, "..data/index.js")).toBe("inside\n");
  });

  it("brings no packages when git in the copy would show one of them as new", async () => {
    const { root, git, create } = makeRepo();
    git("checkout", "-q", "-b", "other-rules");
    write(root, ".gitignore", "node_modules/*\n!node_modules/local/\n");
    git("commit", "-q", "-am", "other rules");
    git("checkout", "-q", "main");
    write(root, "node_modules/local/index.js", "local\n");

    const copy = await create({ startRef: "other-rules" });

    expect(copy).toMatchObject({ ok: true, dependenciesReady: false });
    expect(gitIn(copy.workspacePath!)("status", "--porcelain", "-uall")).toBe("");
  });

  it("does not bring packages of another lock file", async () => {
    const { root, git, create } = makeRepo();
    write(root, "package-lock.json", "old\n");
    git("add", "-A");
    git("commit", "-q", "-m", "lock");
    write(root, "package-lock.json", "new\n");
    write(root, "node_modules/dep/index.js", "dep\n");

    const copy = await create({ uncommittedChanges: "leave" });

    expect(copy.dependenciesReady).toBe(false);
    expect(existsSync(join(copy.workspacePath!, "node_modules"))).toBe(false);
  });

  it("asks the starting point, not the source, what git ignores there", async () => {
    const { root, git, create } = makeRepo();
    git("checkout", "-q", "-b", "older");
    write(root, ".gitignore", "dist/\n");
    write(root, "node_modules/dep/index.js", "tracked\n");
    git("add", "-A");
    git("commit", "-q", "-m", "older rules");
    git("checkout", "-q", "main");
    write(root, "node_modules/dep/index.js", "local\n");
    write(root, ".env", "PASSWORD=local\n");

    const copy = await create({ startRef: "older" });

    expect(copy).toMatchObject({ ok: true, dependenciesReady: false });
    expect(existsSync(join(copy.workspacePath!, ".env"))).toBe(false);
    expect(read(copy.workspacePath!, "node_modules/dep/index.js")).toBe("tracked\n");
    expect(gitIn(copy.workspacePath!)("status", "--porcelain")).toBe("");
  });

  it("says when the project needs packages that nobody installed", async () => {
    const { root, git, create } = makeRepo();
    write(root, "package.json", JSON.stringify({ devDependencies: { invented: "1.0.0" } }));
    write(root, "app/x.txt", "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "package");

    expect((await create({ sourcePath: join(root, "app") })).dependenciesReady).toBe(false);
    write(root, "node_modules/invented/index.js", "x\n");
    expect((await create({ slug: "run-two", sourcePath: join(root, "app") })).dependenciesReady).toBe(true);
  });

  it.skipIf(process.platform === "win32")("never works or writes through a link that leads out of the copy", async () => {
    const { root, git, create } = makeRepo();
    const outside = tempFolder("outside");
    write(root, "app/x.txt", "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "app");
    git("checkout", "-q", "-b", "linked");
    await rm(join(root, "app"), { recursive: true });
    symlinkSync(outside, join(root, "app"));
    git("add", "-A");
    git("commit", "-q", "-m", "app is a link");
    git("checkout", "-q", "-b", "linked-files", "main");
    symlinkSync(outside, join(root, ".graph-orchestrator"));
    git("add", "-A");
    git("commit", "-q", "-m", "run files are a link");
    git("checkout", "-q", "main");

    const linked = await create({ sourcePath: join(root, "app"), startRef: "linked", taskText: "task" });
    expect(linked.error).toContain("leads out of the working copy");
    const files = await create({ slug: "run-two", startRef: "linked-files", taskText: "task" });
    expect(files.error).toContain("is not a folder of the working copy");
    expect(readdirSync(outside)).toEqual([]);
    expect(git("branch", "--list", "feat/*")).toBe("");
  });

  it("takes a full ref name for that ref, not for a branch with the same text", async () => {
    const { root, git, create } = makeRepo();
    git("tag", "r1");
    const tagged = git("rev-parse", "HEAD").trim();
    write(root, "src/a.txt", "newer\n");
    git("commit", "-q", "-am", "newer");
    git("branch", "refs/tags/r1");
    expect(await create({ startRef: "refs/tags/r1" })).toMatchObject({ ok: true, baseCommit: tagged, startBranch: null });
  });

  it("reads branch names in full and takes a named remote branch at its word", async () => {
    const { root, git, create } = makeRepo();
    git("checkout", "-q", "-b", "release/1");
    git("tag", "release/1");
    expect((await create()).startBranch).toBe("release/1");

    git("update-ref", "refs/remotes/origin/release/1", git("rev-parse", "HEAD").trim());
    write(root, "src/local.txt", "not published\n");
    git("add", "-A");
    git("commit", "-q", "-m", "local only");
    for (const [slug, startRef, local] of [
      ["r2", "origin/release/1", false], ["r3", "refs/remotes/origin/release/1", false], ["r4", "release/1", true],
      ["r5", "refs/heads/release/1", true],
    ] as const) {
      const copy = await create({ slug, startRef });
      expect(copy.startBranch).toBe("release/1");
      expect([startRef, existsSync(join(copy.workspacePath!, "src/local.txt"))]).toEqual([startRef, local]);
    }
  });

  it("keeps two runs with the same title apart", async () => {
    const { create, git } = makeRepo();
    const [one, two] = [await create(), await create({ slug: "run-two" })];
    write(one.workspacePath!, "src/one.txt", "one\n");

    expect(two.branchName).toBe("feat/run-one-2");
    expect(existsSync(join(two.workspacePath!, "src/one.txt"))).toBe(false);
    expect(git("branch", "--list", "feat/*").trim().split("\n")).toHaveLength(2);
  });

  it("returns a finished copy again and rebuilds an interrupted one", async () => {
    const { create, git } = makeRepo();
    const first = await create();
    write(first.workspacePath!, "src/work.txt", "work\n");

    const again = await create();
    expect(again).toMatchObject({ ok: true, reused: true, branchName: "feat/run-one", baseCommit: first.baseCommit });
    expect(read(again.workspacePath!, "src/work.txt")).toBe("work\n");

    const gitDir = gitIn(first.workspacePath!)("rev-parse", "--absolute-git-dir").trim();
    writeFileSync(join(gitDir, "graph-orchestrator-run.json"), "{");
    const unknown = await create();
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("nothing shows that the orchestrator made it");
    expect(read(first.workspacePath!, "src/work.txt")).toBe("work\n");

    // What an attempt leaves behind when the machine stops in the middle of it.
    writeFileSync(first.worktreePath! + ".building", JSON.stringify({ name: "feat/run-one", commit: first.baseCommit }));
    const rebuilt = await create();
    expect(rebuilt).toMatchObject({ ok: true, reused: false, branchName: "feat/run-one" });
    expect(existsSync(join(rebuilt.workspacePath!, "src/work.txt"))).toBe(false);
    expect(existsSync(first.worktreePath! + ".building")).toBe(false);
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(2);
  });

  it("gives a finished copy the task text of the repeated call, but not when its folder leads elsewhere", async () => {
    const { root, create } = makeRepo();
    const input = { sourcePath: join(root, "src") };
    const { workspacePath } = await create({ ...input, taskText: "old" });
    expect(await create({ ...input, taskText: "new" })).toMatchObject({ ok: true, reused: true });
    expect(read(workspacePath!, ".graph-orchestrator/task.txt")).toBe("new");
    renameSync(workspacePath!, workspacePath! + "-moved");
    symlinkSync(join(root, "src"), workspacePath!, "junction");
    expect(await create({ ...input, taskText: "newer" })).toMatchObject({ ok: false, error: expect.stringContaining("leads out") as unknown });
    expect(existsSync(join(root, "src/.graph-orchestrator"))).toBe(false);
  });

  it("does not take an unreadable marker for a permission to delete", async () => {
    const { create, root } = makeRepo();
    const { worktreePath } = await create({ slug: "run-two", branchName: "feat/run-two" });
    const place = join(dirname(worktreePath!), "run-one");
    write(place, "myfile", "unique\n");
    writeFileSync(place + ".building", "{");
    expect((await create()).ok).toBe(false);
    expect(read(place, "myfile")).toBe("unique\n");
    expect(existsSync(root)).toBe(true);
  });

  it("never touches a folder it did not make", async () => {
    const { create, worktreesRoot } = makeRepo();
    const first = await create();
    const plain = join(dirname(first.worktreePath!), "run-two");
    write(plain, "draft.txt", "mine\n");

    expect(await create({ slug: "run-two" })).toMatchObject({ ok: false });
    expect(read(plain, "draft.txt")).toBe("mine\n");
    expect(first.worktreePath!.startsWith(worktreesRoot)).toBe(true);
  });

  it("does not hand out a copy that was made for another request", async () => {
    const { root, create } = makeRepo();
    write(root, "src/a.txt", "private draft\n");
    const included = await create({ uncommittedChanges: "include" });
    expect(read(included.workspacePath!, "src/a.txt")).toBe("private draft\n");
    expect(await create({ uncommittedChanges: "include" })).toMatchObject({ reused: true, baseCommit: included.baseCommit });

    const left = await create({ uncommittedChanges: "leave" });
    expect(left).toMatchObject({ ok: true, reused: false, snapshotCommit: null, branchName: "feat/run-one" });
    expect(read(left.workspacePath!, "src/a.txt")).toBe("one\n");

    write(left.workspacePath!, "src/work.txt", "work\n");
    const refused = await create({ uncommittedChanges: "include" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("work in it");
    expect(read(left.workspacePath!, "src/work.txt")).toBe("work\n");
  });

  it("makes a copy of the starting code anew every time", async () => {
    const { create } = makeRepo();
    const make = () => create({ slug: "run-1-baseline", branchName: "graph-orchestrator/run-1-baseline" });
    write((await make()).workspacePath!, "src/a.txt", "left by a check\n");
    const again = await make();
    expect(again).toMatchObject({ ok: true, reused: false, branchName: "graph-orchestrator/run-1-baseline" });
    expect(read(again.workspacePath!, "src/a.txt")).toBe("one\n");
  });

  it("keeps the records of other working trees whose drive is away", async () => {
    const { git, create } = makeRepo();
    const other = join(tempFolder("other"), "tree");
    git("worktree", "add", "-q", "-b", "mine", other);
    write(other, "src/a.txt", "staged\n");
    gitIn(other)("add", "-A");
    renameSync(other, other + "-away");

    const copy = await create();
    expect(copy.ok).toBe(true);
    await removeRunWorkspaceOnHost({ repoRoot: copy.repoRoot!, worktreePath: copy.worktreePath! });
    renameSync(other + "-away", other);

    expect(gitIn(other)("diff", "--cached", "--name-only")).toBe("src/a.txt\n");
  });

  it("gives two runs that start together with one branch name a branch each", async () => {
    const { create, git } = makeRepo();
    const copies = await Promise.all([create(), create({ slug: "run-two" }), create({ slug: "run-three" })]);

    expect(copies.map((copy) => copy.branchName).sort()).toEqual(["feat/run-one", "feat/run-one-2", "feat/run-one-3"]);
    for (const copy of copies) {
      expect(gitIn(copy.workspacePath!)("rev-parse", "HEAD").trim()).toBe(git("rev-parse", "main").trim());
    }
  });

  it("works in the same subfolder of the copy", async () => {
    const { root, create } = makeRepo();
    const copy = await create({ sourcePath: join(root, "src") });

    expect(copy.workspacePath).toBe(join(copy.worktreePath!, "src"));
    expect(read(copy.workspacePath!, "a.txt")).toBe("one\n");
  });

  it("starts from a named branch and refuses an unknown one", async () => {
    const { root, git, create } = makeRepo();
    git("checkout", "-q", "-b", "feat/earlier");
    write(root, "src/earlier.txt", "earlier\n");
    git("add", "-A");
    git("commit", "-q", "-m", "earlier");
    git("checkout", "-q", "main");

    const copy = await create({ startRef: "feat/earlier" });
    expect(copy).toMatchObject({ ok: true, startBranch: "feat/earlier" });
    expect(read(copy.workspacePath!, "src/earlier.txt")).toBe("earlier\n");

    const unknown = await create({ slug: "run-two", startRef: "feat/absent" });
    expect(unknown).toMatchObject({ ok: false, worktreePath: null });
    expect(unknown.error).toContain("feat/absent");

    write(root, "src/a.txt", "changed\n");
    const mixed = await create({ slug: "run-three", startRef: "feat/earlier", uncommittedChanges: "include" });
    expect(mixed.ok).toBe(false);
    expect(mixed.error).toContain("uncommitted changes belong to");
  });

  it("is not made when the starting point lacks a file the task names", async () => {
    const { root, git, worktreesRoot, create } = makeRepo();
    write(root, "app/main.txt", "main\n");
    git("add", "-A");
    git("commit", "-q", "-m", "app");
    write(root, "src/new.txt", "only in the folder\n");
    const branches = git("branch", "--list");
    expect(await create({ expectedPaths: ["src/a.txt", "src/typo.txt", "src/new.txt", "src"] })).toMatchObject({
      ok: false, workspacePath: null, missingPaths: ["src/typo.txt", "src/new.txt", "src"],
    });
    expect(git("branch", "--list")).toBe(branches);
    expect(readdirSync(worktreesRoot).flatMap((folder) => readdirSync(join(worktreesRoot, folder)))).toEqual([]);
    // The uncommitted file counts once it comes along, and paths start at the project folder.
    expect(await create({ expectedPaths: ["src/new.txt"], uncommittedChanges: "include" })).toMatchObject({ ok: true, missingPaths: [] });
    const nested = { slug: "run-nested", sourcePath: join(root, "app") };
    expect(await create({ ...nested, expectedPaths: ["src/a.txt"] })).toMatchObject({ ok: false, missingPaths: ["src/a.txt"] });
    expect(await create({ ...nested, expectedPaths: ["main.txt"] })).toMatchObject({ ok: true });
  });

  it("leaves no branch and no folder behind after a failure", async () => {
    const { root, git, create, worktreesRoot } = makeRepo();
    git("checkout", "-q", "-b", "with-app");
    write(root, "app/x.txt", "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "app");

    const copy = await create({ sourcePath: join(root, "app"), startRef: "main" });

    expect(copy.ok).toBe(false);
    expect(copy.error).toContain("does not exist at the starting point");
    expect(git("branch", "--list", "feat/*")).toBe("");
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(existsSync(join(worktreesRoot, "run-one"))).toBe(false);
  });

  it("is removed only when nothing in it would be lost", async () => {
    const { root, git, create } = makeRepo();
    const copy = await create();
    const target = { repoRoot: root, worktreePath: copy.worktreePath! };
    write(copy.workspacePath!, "src/work.txt", "work\n");

    expect(await removeRunWorkspaceOnHost(target)).toMatchObject({ removed: false });
    expect(existsSync(copy.worktreePath!)).toBe(true);

    const inCopy = gitIn(copy.workspacePath!);
    inCopy("add", "-A");
    inCopy("commit", "-q", "-m", "work");
    expect(await removeRunWorkspaceOnHost(target)).toEqual({ removed: true, reason: null });
    expect(existsSync(copy.worktreePath!)).toBe(false);
    expect(git("show", "feat/run-one:src/work.txt")).toBe("work\n");
    expect(await removeRunWorkspaceOnHost(target)).toEqual({ removed: true, reason: null });
  });

  it("discards only a copy of the starting code, together with its untouched branch", async () => {
    const { root, git, create } = makeRepo();
    const run = await create();
    write(run.workspacePath!, "src/work.txt", "work\n");
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: run.worktreePath!, discard: true }))
      .toEqual({ removed: false, reason: "only a copy of the starting code or of the files under review can be discarded" });
    expect(read(run.workspacePath!, "src/work.txt")).toBe("work\n");

    const base = await create({
      slug: "run-1-baseline", branchName: "graph-orchestrator/run-1-baseline", startRef: run.baseCommit!,
    });
    write(base.workspacePath!, "report.txt", "left by a check\n");
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: base.worktreePath!, discard: true }))
      .toEqual({ removed: true, reason: null });
    expect(existsSync(base.worktreePath!)).toBe(false);
    expect(git("branch", "--list", "graph-orchestrator/*")).toBe("");
  });

  it("does not call a copy removed that git still knows", async () => {
    const { root, git, create } = makeRepo();
    const run = await create();
    git("worktree", "lock", run.worktreePath!);
    renameSync(run.worktreePath!, join(tempFolder("away"), "copy"));
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: run.worktreePath! })).toMatchObject({ removed: false });
    git("worktree", "unlock", run.worktreePath!);
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: run.worktreePath! })).toEqual({ removed: true, reason: null });
  });

  it("never removes a folder the orchestrator did not create", async () => {
    const { root, git } = makeRepo();
    const foreign = join(tempFolder("foreign"), "tree");
    git("worktree", "add", "-q", "-b", "mine", foreign);

    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: foreign })).toMatchObject({ removed: false });
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: root })).toMatchObject({ removed: false });
    expect(existsSync(foreign)).toBe(true);
  });
});

describe("change handed to reviewers", () => {
  it("holds committed, uncommitted and new files and leaves the index alone", async () => {
    const { root, git, create } = makeRepo();
    write(root, "src/a.txt", "included\n");
    const copy = await create({ uncommittedChanges: "include" });
    const inCopy = gitIn(copy.workspacePath!);
    write(copy.workspacePath!, "src/b.txt", "committed\n");
    inCopy("commit", "-q", "-am", "work");
    write(copy.workspacePath!, "src/a.txt", "uncommitted\n");
    write(copy.workspacePath!, "src/новый.txt", "new line\n");
    write(copy.workspacePath!, "package-lock.json", "generated\n");
    write(copy.workspacePath!, "image.bin", Buffer.from([0, 1, 2, 0, 255]));
    const status = inCopy("status", "--porcelain");

    const { ok, change } = await writeReviewChangeOnHost({
      workspacePath: copy.workspacePath!, baseCommit: copy.baseCommit!, round: "r0",
    });

    expect(ok).toBe(true);
    expect(change).toMatchObject({ patchPath: ".graph-orchestrator/change-r0.patch", fileCount: 5 });
    expect(change!.files.filter((file) => file.omitted).map((file) => file.path).sort())
      .toEqual(["image.bin", "package-lock.json"]);
    const patch = read(copy.workspacePath!, change!.patchPath);
    for (const line of ["-included", "+uncommitted", "+committed", "+new line", "b/src/новый.txt", "image.bin (binary)"]) {
      expect(patch).toContain(line);
    }
    expect(patch).not.toContain("+generated");
    expect(inCopy("status", "--porcelain")).toBe(status);
    expect(git("status", "--porcelain")).toBe(" M src/a.txt\n");

    const same = await writeReviewChangeOnHost({
      workspacePath: copy.workspacePath!, baseCommit: copy.baseCommit!, round: "r1",
    });
    expect(same.change!.tree).toBe(change!.tree);
  });

  it("holds an edit of the same size made in the second in which git last looked at the file", async () => {
    const { create } = makeRepo();
    const { workspacePath, baseCommit } = await create();
    const git = gitIn(workspacePath!);
    const file = join(workspacePath!, "src/a.txt");
    // Only the date of the index can tell git to read the file again: everything else it compares is equal.
    git("config", "core.trustctime", "false");
    const second = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, second, second);
    git("update-index", "--refresh");
    utimesSync(join(git("rev-parse", "--absolute-git-dir").trim(), "index"), second, second);
    writeFileSync(file, "six\n");
    utimesSync(file, second, second);

    const { change } = await writeReviewChangeOnHost({ workspacePath: workspacePath!, baseCommit: baseCommit!, round: "r0" });

    expect(change!.files.map((entry) => entry.path)).toEqual(["src/a.txt"]);
  });

  it("keeps whole files when the change is too large and names the rest", async () => {
    const { create } = makeRepo();
    const copy = await create();
    write(copy.workspacePath!, "src/huge.txt", "line\n".repeat(4000));
    write(copy.workspacePath!, "src/small.txt", "small\n");
    renameSync(join(copy.workspacePath!, "src/b.txt"), join(copy.workspacePath!, "src/renamed.txt"));

    const { change } = await writeReviewChangeOnHost({
      workspacePath: copy.workspacePath!, baseCommit: copy.baseCommit!, round: "r0",
    });

    const patch = read(copy.workspacePath!, change!.patchPath);
    expect(patch).toContain("src/huge.txt (+4000/-0)");
    expect(patch).toContain("+small");
    expect(patch).toContain("rename to src/renamed.txt");
    expect(patch.length).toBeLessThan(5000);
  });

  it("names the old place of a moved file and every file beyond the list", async () => {
    const { create } = makeRepo();
    const copy = await create();
    renameSync(join(copy.workspacePath!, "src/b.txt"), join(copy.workspacePath!, "src/renamed.txt"));
    for (let index = 0; index < 300; index += 1) write(copy.workspacePath!, "docs/" + String(index).padStart(3, "0") + ".txt", String(index) + "\n");

    const { change } = await writeReviewChangeOnHost({
      workspacePath: copy.workspacePath!, baseCommit: copy.baseCommit!, round: "r0",
    });

    expect(change).toMatchObject({ fileCount: 301, otherPathCount: 2 });
    expect(change!.files).toHaveLength(300);
    expect(change!.otherPaths).toEqual(["src/b.txt", "src/renamed.txt"]);
  });

  it("reports an unreadable base instead of an empty change", async () => {
    const { root } = makeRepo();
    const result = await writeReviewChangeOnHost({ workspacePath: root, baseCommit: "a".repeat(40), round: "r0" });
    expect(result).toMatchObject({ ok: false, change: null });
    expect(result.error).not.toBe("");
  });
});

describe("files after the review", () => {
  async function reviewedRun() {
    const { root, create } = makeRepo();
    const run = await create();
    const copy = run.workspacePath!;
    write(copy, "src/a.txt", "changed by the run\n");
    write(copy, "src/new.txt", "new in the run\n");
    const { change } = await writeReviewChangeOnHost({ workspacePath: copy, baseCommit: run.baseCommit!, round: "r0" });
    const again = () => writeReviewChangeOnHost({ workspacePath: copy, baseCommit: run.baseCommit!, round: "r0" });
    return { root, copy, tree: change!.tree, again };
  }

  it("leaves an untouched copy alone", async () => {
    const { copy, tree } = await reviewedRun();
    expect(await restoreReviewedFilesOnHost({ workspacePath: copy, tree }))
      .toEqual({ ok: true, error: null, files: [], savedAs: null });
  });

  it("takes out everything a reviewer left and keeps it in a patch", async () => {
    const { copy, tree, again } = await reviewedRun();
    write(copy, "src/a.txt", "edited by a reviewer\n");
    unlinkSync(join(copy, "src/b.txt"));
    write(copy, "report [1].txt", "left by a reviewer\n");
    unlinkSync(join(copy, "src/new.txt"));
    write(copy, "src/new.txt/inner.txt", "a folder where a file was\n");
    gitIn(copy)("add", "-A");
    gitIn(copy)("commit", "-q", "-m", "a reviewer even committed");

    const restored = await restoreReviewedFilesOnHost({ workspacePath: copy, tree });

    expect(restored).toMatchObject({ ok: true, error: null });
    expect([...restored.files].sort()).toEqual(["report [1].txt", "src/a.txt", "src/b.txt", "src/new.txt", "src/new.txt/inner.txt"]);
    expect(read(copy, "src/a.txt")).toBe("changed by the run\n");
    expect(read(copy, "src/b.txt")).toBe("two\n");
    expect(read(copy, "src/new.txt")).toBe("new in the run\n");
    expect(existsSync(join(copy, "report [1].txt"))).toBe(false);
    expect(read(restored.savedAs!, "change.patch")).toContain("+left by a reviewer");
    expect((await again()).change!.tree).toBe(tree);
  });

  it("only names the files when asked to", async () => {
    const { copy, tree } = await reviewedRun();
    write(copy, "src/a.txt", "the owner's correction\n");
    expect(await restoreReviewedFilesOnHost({ workspacePath: copy, tree, checkOnly: true }))
      .toEqual({ ok: true, error: null, files: ["src/a.txt"], savedAs: null });
    expect(read(copy, "src/a.txt")).toBe("the owner's correction\n");
  });

  it("keeps every byte of what it takes out, also after the copy is gone", async () => {
    const { root, copy, tree } = await reviewedRun();
    write(copy, "latin1.txt", Buffer.from([0x61, 0xe9, 0x0a]));
    unlinkSync(join(copy, "src/a.txt"));
    write(copy, "src/a.txt/dist/local.cache", "ignored by git\n");
    write(copy, "clone/readme.txt", "a cloned repository\n");
    gitIn(join(copy, "clone"))("init", "-q");

    const restored = await restoreReviewedFilesOnHost({ workspacePath: copy, tree });

    expect(restored).toMatchObject({ ok: true, error: null });
    expect(read(copy, "src/a.txt")).toBe("changed by the run\n");
    expect(existsSync(join(copy, "clone"))).toBe(false);
    const inCopy = gitIn(copy);
    inCopy("add", "-A");
    inCopy("commit", "-q", "-m", "work");
    expect(await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: copy })).toEqual({ removed: true, reason: null });
    expect(read(restored.savedAs!, "files/src/a.txt/dist/local.cache")).toBe("ignored by git\n");
    expect(read(restored.savedAs!, "files/clone/readme.txt")).toBe("a cloned repository\n");
    expect(readFileSync(join(restored.savedAs!, "files/latin1.txt"))).toEqual(Buffer.from([0x61, 0xe9, 0x0a]));
    const empty = tempFolder("empty");
    gitIn(empty)("init", "-q");
    gitIn(empty)("-c", "core.autocrlf=false", "apply", "--include=latin1.txt", join(restored.savedAs!, "change.patch"));
    expect(readFileSync(join(empty, "latin1.txt"))).toEqual(Buffer.from([0x61, 0xe9, 0x0a]));
  });

  it("keeps what a filter of the project hides from git, and never writes through a link", async () => {
    const { root, copy, tree } = await reviewedRun();
    gitIn(root)("config", "filter.strip.clean", "sed /private/d");
    write(copy, ".gitattributes", "*.log filter=strip\n");
    write(copy, "new.log", "kept\nprivate note\n");
    const elsewhere = tempFolder("elsewhere");
    symlinkSync(elsewhere, copy + ".leftovers", "junction");
    expect(await restoreReviewedFilesOnHost({ workspacePath: copy, tree })).toMatchObject({ ok: false });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(read(copy, "new.log")).toContain("private note");
    unlinkSync(copy + ".leftovers");

    const restored = await restoreReviewedFilesOnHost({ workspacePath: copy, tree });

    expect(restored.ok).toBe(true);
    expect(read(restored.savedAs!, "files/new.log")).toBe("kept\nprivate note\n");
  });

  it("refuses any folder the orchestrator did not create", async () => {
    const { root, tree } = await reviewedRun();
    write(root, "src/a.txt", "the owner works here\n");
    expect(await restoreReviewedFilesOnHost({ workspacePath: root, tree })).toMatchObject({ ok: false, files: [] });
    expect(read(root, "src/a.txt")).toBe("the owner works here\n");
  });
});
