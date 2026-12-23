import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanUpAfterEach, gitIn, put, card, PASSPORT, TWO, makeRun, MODIFIED } from "./support/card-run";

cleanUpAfterEach();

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
