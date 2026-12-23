import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { deliveredCommitRef } from "@/src/contracts/run-workspace-schemas";
import { cleanUpAfterEach, tempFolder, gitIn, put, card, PASSPORT, TWO, makeRun, MODIFIED } from "./support/card-run";

cleanUpAfterEach();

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
