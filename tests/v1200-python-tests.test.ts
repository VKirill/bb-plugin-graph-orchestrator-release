import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type DeclaredChecks, findProjectChecks, runStage0DeterministicChecks } from "@/src/modules/execution-pool";
import { inspectProjectChecksOnHost, runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";

const STANDARD = "import json, unittest\nclass A(unittest.TestCase):\n    def test_a(self): self.assertEqual(1, 1)\n";
const FOR_PYTEST = "import pytest\n\ndef test_a(): pass\n";
const SCRIPT = "print('runs as soon as it is looked at')\n";

const declared = (texts: Record<string, string>, others: readonly string[] = []): DeclaredChecks =>
  findProjectChecks({ files: [...Object.keys(texts), ...others], texts: new Map(Object.entries(texts)), environmentOf: () => null });
const commands = ({ checks }: DeclaredChecks): string[] => checks.map(({ id, command }) => id + ": " + command);

describe("tests in Python that nothing declares", () => {
  it("run the standard way from the folder they belong to", () => {
    const found = declared({ "tests/test_filing.py": STANDARD, "tests/test_worker.py": STANDARD, "scripts/test_export.py": STANDARD, "core/tests/b_test.py": STANDARD });
    expect(commands(found)).toEqual([
      "unittest-tests@core: PYTHONPATH=tests python3 -m unittest b_test", "unittest@scripts: python3 -m unittest test_export", "unittest-tests: PYTHONPATH=tests python3 -m unittest test_filing test_worker",
    ]);
    expect(found.checks.every(({ mayFailBefore }) => mayFailBefore)).toBe(true);
    expect(found.notChecked).toEqual([]);
    const { argv } = declared({ "tests/test_a.py": STANDARD }, ["uv.lock"]).checks[0]!;
    expect([argv.slice(0, 6), argv.slice(-2)]).toEqual([["uv", "run", "--frozen", "python", "-B", "-c"], ["tests", "test_a"]]);
  });

  it("are named once when they are written for pytest and nothing tells how to run them", () => {
    const found = declared(Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => ["tests/test_" + name + ".py", FOR_PYTEST])));
    expect(found.checks).toEqual([]);
    expect(found.notChecked).toEqual([{ id: "pytest", folder: ".", reason:
      "tests/test_a.py, tests/test_b.py, tests/test_c.py and 2 more are written for pytest, and nothing in the project tells how to run them" }]);
  });

  it("are left alone where something runs them already", () => {
    expect(commands(declared({ "pyproject.toml": "[tool.pytest.ini_options]\n", "tests/test_a.py": STANDARD }, ["uv.lock"]))).toEqual(["pytest: uv run pytest -p no:cacheprovider"]);
    expect(commands(declared({ Makefile: "test:\n\tpython -m unittest discover -s tests\n", "tests/unit/test_a.py": STANDARD }))).toEqual(["make-test: make test"]);
    const own = JSON.stringify({ checks: [{ name: "py", command: ["python3", "-m", "pytest"] }] });
    expect(declared({ ".orchestrator/checks.json": own, "tests/test_a.py": FOR_PYTEST })).toMatchObject({ checks: [{ id: "py" }], notChecked: [] });
  });

  it("never start a script that is only called like a test, nor tests of the whole product", () => {
    expect(commands(declared({ "scripts/test_a.py": STANDARD, "scripts/test_page.py": SCRIPT }))).toEqual(["unittest@scripts: python3 -m unittest test_a"]);
    expect(declared({ "scripts/test_page.py": SCRIPT })).toMatchObject({ checks: [], notChecked: [] });
    expect(declared({ "tests/e2e-linux/test_a.py": STANDARD })).toMatchObject({ checks: [], notChecked: [{ reason: expect.stringContaining("needs its own surroundings") }] });
  });
});

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });
const hasPython = (() => { try { execFileSync(process.platform === "win32" ? "python" : "python3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

it.skipIf(!hasPython)("a run executes them for real, and nothing is left beside the code", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(root);
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  put("shop.py", "PRICE = 1\n");
  put("tests/test_shop.py", "import unittest\nimport shop\nclass A(unittest.TestCase):\n    def test_price(self): self.assertEqual(shop.PRICE, 1)\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "start");
  const run = async (): Promise<string> => {
    const { checks: [check] } = await inspectProjectChecksOnHost({ workspacePath: root, startCommit: git("rev-parse", "HEAD") });
    const { exitCode, stderrSnippet } = await runZeroLeakWorkerOnHost({ workspaceRoot: root, argv: check!.argv, timeoutMs: 30_000 });
    return String(exitCode) + (/Ran 1 test/.test(stderrSnippet) ? " after 1 test" : stderrSnippet);
  };
  expect(await run()).toBe("0 after 1 test");
  put("shop.py", "PRICE = 2\n");
  expect(await run()).toBe("1 after 1 test");
  expect(git("status", "--short")).toBe("M shop.py");
});

it("a found check that cannot do its work here and has nothing to be compared with is no fault of the change", async () => {
  const { checks } = declared({ "tests/test_a.py": STANDARD });
  const answer = { exitCode: 0, timedOut: false, durationMs: 1, stdoutSnippet: "", stderrSnippet: "" };
  const result = async (stderrSnippet: string) => runStage0DeterministicChecks({
    workspaceRoot: "/copies/run", hostId: "h", workspaceSource: "environment-worktree", runOnStartingCode: async () => null,
    findChecks: async () => ({ checks, notChecked: [], elsewhere: [], problem: null }),
    runCommand: async ({ argv }) => argv[0] !== "git" ? { ...answer, exitCode: 127, stderrSnippet }
      : { ...answer, stdoutSnippet: argv.includes("--short") ? "abc1234\n" : argv.includes("merge-base") ? "def5678\n" : "" },
  });
  expect(await result("sh: helper: command not found")).toMatchObject({ ok: true, summary: expect.stringMatching(/^STAGE0 not-checked=unittest-tests reason=.*could not do its work/m) });
  // A failure that is one still holds the run.
  expect((await result("AssertionError: 2 != 1")).ok).toBe(false);
});

describe("the tests Python is told to run", () => {
  const helper = "print('runs as soon as it is looked at')\n";
  it.each<[string, Record<string, string>, readonly string[], string[]]>([
    ["never a helper that is called like a test", { "tests/test_a.py": STANDARD }, ["tests/testdata.py"], ["unittest-tests: PYTHONPATH=tests python3 -m unittest test_a"]],
    ["never a script beside them", { "tests/test_a.py": STANDARD, "tests/test_page.py": helper }, [], ["unittest-tests: PYTHONPATH=tests python3 -m unittest test_a"]],
    ["in both ways of naming a file", { "tests/test_a.py": STANDARD, "tests/calc_test.py": STANDARD }, [], ["unittest-tests: PYTHONPATH=tests python3 -m unittest test_a calc_test"]],
    ["those beside the code and those in its tests folder", { "test_calc.py": STANDARD, "tests/test_ok.py": STANDARD }, [], [
      "unittest: python3 -m unittest test_calc", "unittest-tests: PYTHONPATH=tests python3 -m unittest test_ok",
    ]],
    ["from the folder that holds the code, however deep they lie", { "api/tests/unit/test_w.py": STANDARD, "tests/unit/test_v.py": STANDARD }, [], [
      "unittest-tests/unit@api: PYTHONPATH=tests/unit python3 -m unittest test_w", "unittest-tests/unit: PYTHONPATH=tests/unit python3 -m unittest test_v",
    ]],
  ])("%s", (_name, texts, others, expected) => {
    expect(commands(declared(texts, others))).toEqual(expected);
  });

  it.skipIf(!hasPython)("find what lies beside them and the code around them", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
    folders.push(root);
    mkdirSync(path.join(root, "tests"));
    writeFileSync(path.join(root, "calc.py"), "N = 1\n");
    writeFileSync(path.join(root, "tests/helpers.py"), "ONE = 1\n");
    const test = "import unittest\nimport calc\nimport helpers\nclass A(unittest.TestCase):\n    def test_a(self): self.assertEqual(calc.N, helpers.ONE)\n";
    writeFileSync(path.join(root, "tests/test_calc.py"), test);
    const { checks: [check] } = declared({ "tests/test_calc.py": test });
    const argv = check!.argv.map((part, index) => index === 0 && process.platform === "win32" ? "python" : part);
    expect(await runZeroLeakWorkerOnHost({ workspaceRoot: root, argv, timeoutMs: 30_000 })).toMatchObject({ exitCode: 0, stderrSnippet: expect.stringContaining("Ran 1 test") });
  });
});
