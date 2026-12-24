import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checksOfARun, type DeclaredChecks, findProjectChecks, folderOfCommand, labelOfCheck, namesUncheckedParts, ranNoProjectCheck, readinessOf, runStage0DeterministicChecks,
  type Stage0CommandExecutionResult,
} from "@/src/modules/execution-pool";
import { inspectProjectChecksOnHost } from "@/src/modules/execution-pool/server/host";
import { createPmRoomService } from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";
import { inspectRepoGroundingOnHost } from "@/src/modules/pm-room/server/host";
import { checksOf } from "@/tests/fixtures/project-checks";

const scripts = (entries: Record<string, string>, more: Record<string, unknown> = {}): string => JSON.stringify({ scripts: entries, ...more });

function declared(texts: Record<string, string>, otherFiles: readonly string[] = []): DeclaredChecks {
  return findProjectChecks({ files: [...Object.keys(texts), ...otherFiles], texts: new Map(Object.entries(texts)), environmentOf: () => null });
}
const commands = ({ checks }: Pick<DeclaredChecks, "checks">): string[] => checks.map(({ id, command }) => id + ": " + command);

describe("the checks a project declares", () => {
  it("runs the four scripts of the top folder as it always did, whatever installed the packages", () => {
    const found = declared({ "package.json": scripts({ build: "vite build", test: "vitest run", lint: "eslint . --fix", typecheck: "tsc" }, { packageManager: "pnpm@11.8.0" }) });
    expect(found.checks.map(({ argv, mayFailBefore }) => [argv.join(" "), mayFailBefore])).toEqual([
      ["npm run typecheck", false], ["npm run lint", false], ["npm test", false], ["npm run build", false],
    ]);
  });

  it("knows other usual names and the package manager of the project", () => {
    expect(commands(declared({ "package.json": scripts({ "type-check": "tsc", "test:unit": "vitest run" }) }, ["pnpm-lock.yaml"])))
      .toEqual(["typecheck: pnpm run type-check", "test: pnpm run test:unit"]);
    expect(commands(declared({ "package.json": scripts({ test: "vitest --watch", "test:run": "vitest run" }, { packageManager: "yarn@4.1.0" }) })))
      .toEqual(["test: yarn run test:run"]);
  });

  const workspaces = { "package.json": scripts({ check: "pnpm -r run check" }), "web/package.json": scripts({ check: "tsc" }), "core/package.json": scripts({ typecheck: "tsc" }) };
  it.each<[string, Record<string, string>, readonly string[], string[]]>([
    ["runs beside the others", { "package.json": scripts({ check: "biome check .", typecheck: "tsc" }) }, [], ["typecheck: npm run typecheck", "check: npm run check"]],
    ["runs when it holds something nothing else runs", { "package.json": scripts({ check: "npm run validate", validate: "node v.js" }) }, [], ["check: npm run check"]],
    ["is left when it calls what is found by itself", { "package.json": scripts({ check: "npm run typecheck && npm test", test: "vitest run" }) }, [], ["test: npm test"]],
    // Twice costs a minute; left out it could cost a defect.
    ["hides no check of a package", workspaces, ["pnpm-lock.yaml"], ["check: pnpm run check", "typecheck@core: pnpm run typecheck", "check@web: pnpm run check"]],
    ["of a Makefile hides no test", { "go.mod": "module x\n", "package.json": scripts({ build: "vite build" }), Makefile: "check:\n\tnode --check ui.js\n" }, [], [
      "build: npm run build", "make-check: make check", "go-vet: go vet ./...", "go-test: go test ./...",
    ]],
  ])("`check` %s", (_name, texts, others, expected) => {
    expect(commands(declared(texts, others))).toEqual(expected);
  });

  it("names a `check` that repairs files", () => {
    expect(declared({ "package.json": scripts({ check: "biome check --write ." }) })).toMatchObject({ checks: [], notChecked: [{ id: "check" }] });
  });

  it("looks into folders below only for what the folders above do not have", () => {
    const found = declared({
      "package.json": scripts({ test: "turbo run test" }),
      "apps/web/package.json": scripts({ test: "vitest run", lint: "eslint ." }),
      "apps/web/node_modules/x/package.json": scripts({ build: "tsc" }),
      "tests/fixtures/app/package.json": scripts({ lint: "eslint ." }),
    });
    expect(commands(found)).toEqual(["test: npm test", "lint@apps/web: npm run lint"]);
  });

  it("names what is declared and will not run, and says nothing about a placeholder", () => {
    expect(checksOf(scripts({ test: "jest --watch", lint: "eslint ." })).notChecked).toEqual([
      { id: "test", folder: ".", reason: "\"test\" of package.json does not run by itself: it waits for changes and never ends (watch mode)" },
    ]);
    expect(checksOf(scripts({ test: "echo \"Error: no test specified\" && exit 1" }))).toMatchObject({ checks: [], notChecked: [] });
    expect(declared({ "app/package.json": scripts({ lint: "eslint . --fix" }) }).notChecked[0]?.reason).toContain("it changes files");
  });

  it.each([
    ["eslint . --format json", true], ["eslint --fix-dry-run .", true], ["prettier --check .", true], ["prettier -w src", false],
    ["npm run format && eslint .", false], ["ruff format --check .", true], ["ruff format .", false], ["vitest run --update", false],
  ])("knows whether `%s` only looks", (script, isCheck) => {
    expect(declared({ "app/package.json": scripts({ lint: script }) }).checks).toHaveLength(isCheck ? 1 : 0);
  });

  it("knows Rust, Go and PHP", () => {
    expect(commands(declared({ "core/Cargo.toml": "[package]\nname = \"core\"\n" }, ["core/Cargo.lock"]))).toEqual(["cargo-test@core: cargo test --locked"]);
    expect(commands(declared({ "Cargo.toml": "[workspace]\nmembers = [\"a\"]\n", "a/Cargo.toml": "[package]\n" }, ["Cargo.lock"]))).toEqual(["cargo-test: cargo test --locked --workspace"]);
    expect(declared({ "Cargo.toml": "[package]\n" }).notChecked[0]?.reason).toContain("would write Cargo.lock");
    expect(commands(declared({ "go.mod": "module x\n" }))).toEqual(["go-vet: go vet ./...", "go-test: go test ./..."]);
    expect(commands(declared({ "composer.json": scripts({ test: ["@php vendor/bin/phpunit"] as never, phpstan: "phpstan analyse", lint: "php-cs-fixer fix" }) })))
      .toEqual(["composer-typecheck: composer run-script phpstan", "composer-test: composer run-script test"]);
  });

  it("knows Swift: the tests where there are some, the build where there are none, and nothing that would write into the project", () => {
    const swift = (inside: string) => "// swift-tools-version: 5.10\nimport PackageDescription\nlet package = Package(name: \"A\", " + inside + ")\n";
    const mac = "platforms: [.macOS(.v14)], ", tests = "targets: [.executableTarget(name: \"A\"), .testTarget(name: \"ATests\")]", none = "targets: [.executableTarget(name: \"A\")]\n// .testTarget(name: \"Later\")\n";
    expect(commands(declared({ "Package.swift": swift(mac + tests) }))).toEqual(["swift-test: swift test"]);
    expect(commands(declared({ "mac/Package.swift": swift(mac + none) }))).toEqual(["swift-build@mac: swift build"]);
    expect(commands(declared({ "Package.swift": swift("platforms: [.iOS(.v17), .macOS(.v14)], " + tests) }))).toEqual(["swift-test: swift test"]);
    expect(declared({ "Package.swift": swift("platforms: [.iOS(.v17)], " + tests) })).toMatchObject({ checks: [], notChecked: [{ id: "swift-test", reason: expect.stringContaining("written for phones") }] });
    const pinned = { "Package.swift": swift("dependencies: [.package(url: \"https://example.com/b.git\", from: \"1.0.0\")], " + tests) };
    expect(declared(pinned).notChecked).toMatchObject([{ id: "swift-test", reason: expect.stringContaining("would write Package.resolved") }]);
    expect(commands(declared(pinned, ["Package.resolved"]))).toEqual(["swift-test: swift test --force-resolved-versions"]);
    // A package of the project itself has nothing to pin.
    expect(commands(declared({ "Package.swift": swift("dependencies: [.package(path: \"../b\")], " + tests) }))).toEqual(["swift-test: swift test"]);
    // What the project says itself stands above it.
    expect(commands(declared({ "Package.swift": swift(tests), Makefile: "test:\n\tswift test --parallel\n" }))).toEqual(["make-test: make test"]);
  });

  it("runs Python the way the project does, without leaving files behind", () => {
    const pyproject = "[dependency-groups]\ndev = [\"pytest>=8\", \"ruff>=0.14,<1\"]\n[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\nfiles = [\"src\"]\n";
    const found = declared({ "api/pyproject.toml": pyproject, "api/tests/pytest.ini": "[pytest]\n" }, ["api/uv.lock", "api/tests/test_a.py"]);
    expect(found.checks.map(({ argv }) => argv.join(" "))).toEqual([
      "uv run --frozen python -B -m pytest -p no:cacheprovider", "uv run --frozen python -B -m ruff check --no-fix --no-cache .", "uv run --frozen python -B -m mypy",
    ]);
    expect(declared({ "pyproject.toml": pyproject }, ["uv.lock"]).checks.map(({ name }) => name)).toEqual(["ruff", "mypy"]);
    expect(declared({ "pytest.ini": "[pytest]\n" }, ["test_a.py"]).notChecked).toMatchObject([{ id: "pytest", reason: expect.stringContaining("no uv.lock, poetry.lock or .venv") }]);
  });

  it("takes a Makefile as the project's own word, and leaves it when it repeats the scripts beside it", () => {
    const makefile = "PY := python\n.PHONY: test\ntest: ## run\n\tuv run pytest\n\nlint: fmt\n\truff check .\n";
    const found = declared({ Makefile: makefile, "pyproject.toml": "[tool.pytest.ini_options]\n" }, ["uv.lock", "test_a.py"]);
    expect(commands(found)).toEqual(["make-test: make test"]);
    expect(found.notChecked).toMatchObject([{ id: "make-lint", reason: expect.stringContaining("it changes files") }]);
    expect(commands(declared({ Makefile: "test:\n\tnpm test\n", "package.json": scripts({ test: "vitest run" }) }))).toEqual(["test: npm test"]);
  });

  it("takes the owner's own file for everything else, and says when it cannot be used", () => {
    const own = ".orchestrator/checks.json";
    expect(declared({ [own]: JSON.stringify({ checks: [{ name: "luau", folder: "./game/", command: ["selene", "src"] }] }) }).checks)
      .toMatchObject([{ id: "luau@game", folder: "game", argv: ["selene", "src"] }]);
    for (const text of ["{", JSON.stringify({ checks: [{ name: "x", folder: "../other", command: ["y"] }] }), JSON.stringify({ checks: [{ name: "x", command: "y" }] })]) {
      expect(declared({ [own]: text })).toMatchObject({ checks: [], notChecked: [{ id: "checks.json" }] });
    }
  });

  it("keeps the name in a blocker short", () => {
    expect(labelOfCheck({ command: "pnpm run test", name: "test", folder: "a/".repeat(60) + "web" }).length).toBeLessThan(80);
    expect(folderOfCommand("C:\\copies\\run\\", { folder: "apps/web" })).toBe("C:\\copies\\run/apps/web");
  });
});

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });
function folderWith(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(root);
  put(root, files);
  return root;
}
function put(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
}
const git = (root: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
function repository(files: Record<string, string>): { root: string; start: string } {
  const root = folderWith(files);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "start");
  return { root, start: git(root, "rev-parse", "HEAD") };
}
/** A program every machine of the tests has. */
const own = (name: string, folder = "."): string => JSON.stringify({ checks: [{ name, folder, command: [process.execPath, "-e", "0"] }] });

describe("the checks of a run, read on the machine", () => {
  it("holds a run to what its start declared: a check it takes away or rewrites is named", async () => {
    const { root, start } = repository({ "package.json": scripts({ test: "vitest run", lint: "eslint .", build: "tsc" }) });
    put(root, { "package.json": scripts({ test: "true", build: "tsc", typecheck: "tsc --noEmit" }) });
    const { checks, notChecked } = await inspectProjectChecksOnHost({ workspacePath: root, startCommit: start });
    expect(checks.map(({ id }) => id).sort()).toEqual(["build", "test", "typecheck"]);
    expect(notChecked.map(({ id }) => id)).toEqual(["lint", "test-rewritten"]);
    expect(notChecked[1]!.reason).toContain("from \"vitest run\" to \"true\"");
  });

  it("goes only into the folders the change touches", async () => {
    const { root, start } = repository({
      "a/package.json": scripts({ test: "node a" }), "b/package.json": scripts({ test: "node b", lint: "eslint --watch" }), "a/x.js": "1\n",
    });
    put(root, { "a/new.js": "2\n" });
    expect(await inspectProjectChecksOnHost({ workspacePath: root, startCommit: start }))
      .toMatchObject({ checks: [{ id: "test@a" }], notChecked: [], elsewhere: ["test@b"] });
    // In the folder of the owner nobody can tell what a run changed.
    expect((await inspectProjectChecksOnHost({ workspacePath: root, startCommit: "HEAD" })).checks).toHaveLength(2);
  });

  it("reads the owner's own list from the start, else from the owner's folder, never from the work of the run", async () => {
    const committed = repository({ ".orchestrator/checks.json": own("first") });
    put(committed.root, { ".orchestrator/checks.json": own("weakened") });
    expect((await inspectProjectChecksOnHost({ workspacePath: committed.root, startCommit: committed.start })).checks.map(({ id }) => id)).toEqual(["first"]);
    const { root, start } = repository({ "readme.md": "x\n" });
    const owner = folderWith({ ".orchestrator/checks.json": own("of-the-owner") });
    put(root, { ".orchestrator/checks.json": own("made-by-the-run") });
    expect((await inspectProjectChecksOnHost({ workspacePath: root, sourcePath: owner, startCommit: start })).checks.map(({ id }) => id)).toEqual(["of-the-owner"]);
  });

  it("names a program this machine does not have and a folder that is gone", async () => {
    const root = folderWith({ ".orchestrator/checks.json": JSON.stringify({ checks: [
      { name: "luau", command: ["no-such-linter-here"] }, { name: "gone", folder: "game", command: [process.execPath] },
    ] }) });
    const found = await inspectProjectChecksOnHost({ workspacePath: root });
    expect(found).toMatchObject({ isUnderGit: false, hasCommits: false, checks: [] });
    expect(found.notChecked.map(({ reason }) => reason)).toEqual([
      expect.stringContaining("no-such-linter-here is not installed on this machine"), expect.stringContaining("is not there"),
    ]);
  });

  it.skipIf(process.platform === "win32")("uses the owner's environment, but not one that is tied to the owner's code", async () => {
    const { root, start } = repository({ "pytest.ini": "[pytest]\n", "test_a.py": "def test_a(): pass\n" });
    const owner = folderWith({ ".venv/bin/python": "", ".venv/lib/python3.13/site-packages/pytest/__init__.py": "" });
    chmodSync(path.join(owner, ".venv/bin/python"), 0o755);
    const look = () => inspectProjectChecksOnHost({ workspacePath: root, sourcePath: owner, startCommit: start });
    const { checks } = await look();
    expect(checks).toMatchObject([{ id: "pytest", command: "pytest -p no:cacheprovider" }]);
    expect(checks[0]!.argv[0]).toMatch(/\.venv\/bin\/python$/);
    // The machine names its temporary folder by a link, so the real place is asked.
    const real = path.dirname(path.dirname(path.dirname(checks[0]!.argv[0]!)));
    put(owner, { ".venv/lib/python3.13/site-packages/app.pth": real + "/src\n" });
    expect(await look()).toMatchObject({ checks: [], notChecked: [{ id: "pytest", reason: expect.stringContaining("would not see the change") }] });
  });
});

describe("what the passport says about the checks", () => {
  it("shows the same list, with git and its commits", async () => {
    const { root } = repository({ "package.json": scripts({ test: "jest --watch" }), ".orchestrator/checks.json": own("luau") });
    const passport = async (folder: string) => {
      const service = createPmRoomService({
        projectCardService: cardInMemory(),
        settingsService: { getSettings: async () => ({ slopFreeZones: [] }), getCommonSettings: async () => ({ slopFreeZones: [] }), getProjectSettings: async () => ({ isOwn: false, changes: {}, carefulPaths: [] }) }, coreBridgeService: { kvGet: async () => null },
        callHost: { inspectRepoGrounding: inspectRepoGroundingOnHost },
        readReadiness: async ({ workspaceRoot }: { workspaceRoot: string }) => readinessOf(await inspectProjectChecksOnHost({ workspacePath: workspaceRoot })),
      } as never);
      return (await service.getProjectPassport({ projectId: "proj-invented", workspaceRoot: folder, hostId: "host-invented" })).readiness;
    };
    expect(await passport(root)).toEqual({
      isUnderGit: true, hasCommits: true, isMainBranchOnServer: false,
      checks: [{ name: "luau", kind: "test", folder: ".", command: expect.stringMatching(/ -e 0$/) as string, source: ".orchestrator/checks.json" }],
      notChecked: ["test: \"test\" of package.json does not run by itself: it waits for changes and never ends (watch mode)"],
    });
    expect(await passport(folderWith({ "index.php": "x" }))).toEqual({ isUnderGit: false, hasCommits: false, isMainBranchOnServer: false, checks: [], notChecked: [] });
  });

  it("says when the top manifest cannot be read", () => {
    expect(readinessOf({ isUnderGit: true, hasCommits: true, isMainBranchOnServer: false, ...checksOf("{ broken") }).notChecked[0]).toContain("no check can run: found package.json but could not parse it");
  });
});

const OK: Stage0CommandExecutionResult = { exitCode: 0, timedOut: false, durationMs: 1000, stdoutSnippet: "", stderrSnippet: "" };
const RED: Stage0CommandExecutionResult = { ...OK, exitCode: 1, stdoutSnippet: "2 failed" };

function stage0(found: Partial<DeclaredChecks & { elsewhere: string[] }>, now: Stage0CommandExecutionResult, before: Stage0CommandExecutionResult | null = null) {
  const onStart = vi.fn(async () => before);
  const calls: { argv: string; folder: string | undefined }[] = [];
  return { onStart, calls, result: runStage0DeterministicChecks({
    routeKind: "feature", workspaceRoot: "/copies/run", hostId: "host-invented", workspaceSource: "environment-worktree",
    findChecks: async () => ({ checks: [], notChecked: [], elsewhere: [], problem: null, ...found }),
    runOnStartingCode: onStart,
    runCommand: async ({ argv, folder }) => {
      const command = argv.join(" ");
      if (command === "git rev-parse --short HEAD") return { ...OK, stdoutSnippet: "abc1234\n" };
      if (command.startsWith("git merge-base")) return { ...OK, stdoutSnippet: "def5678\n" };
      if (command.startsWith("git ")) return OK;
      calls.push({ argv: command, folder });
      return now;
    },
  }) };
}
const GO = declared({ "api/go.mod": "module x\n" });
const TOP = declared({ "package.json": scripts({ test: "vitest run" }) });
const THREE_FOLDERS = declared({ "api/go.mod": "module a\n", "bot/go.mod": "module b\n", "web/go.mod": "module w\n" });

describe("what the checks of a run say", () => {
  it("runs a check in its folder", async () => {
    const { calls, result } = stage0(GO, OK);
    expect((await result).summary).toContain("STAGE0 check=go-test@api cmd=go test ./... exit=0");
    expect(calls).toEqual([{ argv: "go vet ./...", folder: "api" }, { argv: "go test ./...", folder: "api" }]);
  });

  it("blames the change only for what was green before", async () => {
    const broken = await stage0(GO, RED, OK).result;
    expect(broken.ok).toBe(false);
    expect(broken.blockers![0]).toMatch(/^\[caused-by-change\] .*Stage-0 go vet \.\/\.\.\. in api failed \(exit 1\): 2 failed$/);
    const old = await stage0(GO, RED, RED).result;
    expect(old).toMatchObject({ ok: true });
    expect(old.summary).toMatch(/^STAGE0 not-checked=go-test@api reason=.*does not pass on the starting code either.*2 failed/m);
  });

  it("holds the four scripts of the top folder as before, without a look at the start", async () => {
    const { onStart, result } = stage0(TOP, RED, RED);
    expect((await result).blockers).toEqual(["Stage-0 npm test failed (exit 1): 2 failed"]);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("takes a missing tool for no fault of the code", async () => {
    const { ok, summary } = await stage0(GO, { ...OK, launched: false, exitCode: null, stderrSnippet: "spawn go ENOENT" }).result;
    expect(ok).toBe(true);
    expect(namesUncheckedParts(summary)).toBe(true);
  });

  it("stops going into folders when the time for them is used up", async () => {
    const { result, calls } = stage0(THREE_FOLDERS, { ...OK, durationMs: 16 * 60_000 });
    const { summary } = await result;
    for (const id of ["go-vet@web", "go-test@web"]) expect(summary).toMatch(new RegExp("not-checked=" + id + " reason=.*no time was left"));
    // Four run side by side, and nothing more starts once one of them has used the time up.
    expect(calls.map(({ folder }) => folder).sort()).toEqual(["api", "api", "bot", "bot"]);
  });

  it("names a declared check that is skipped in every run, and a project without any only as such", async () => {
    const skipped = (await stage0(checksOf(scripts({ test: "jest --watch", lint: "eslint ." })), OK).result).summary;
    expect(skipped).toMatch(/^STAGE0 not-checked=test reason=.*watch mode/m);
    const none = (await stage0({}, OK).result).summary;
    expect([namesUncheckedParts(none), ranNoProjectCheck(none)]).toEqual([false, true]);
    expect(ranNoProjectCheck((await stage0({ elsewhere: ["test@b"] }, OK).result).summary)).toBe(true);
  });
});

describe("a script is judged together with all it calls", () => {
  it.each([
    ["what npm runs before it", { "app/package.json": scripts({ pretest: "npm run tidy", tidy: "prettier --write .", test: "vitest run" }) }],
    ["what a target needs, wherever it stands", { Makefile: "test: manifests fmt vet\n\tgo test ./...\nfmt:\n\tgo fmt ./...\n" }],
    ["what a target needs from another file", { Makefile: "include more.mk\ntest: fmt\n\tgo test ./...\n" }],
    ["what a target needs further down", { Makefile: "check: validate\n\ttrue\nvalidate: tidy\ntidy:\n\truff format .\n" }],
    ["what Composer runs for it", { "composer.json": scripts({ test: ["@tidy", "phpunit"] as never, tidy: "phpcbf" }) }],
  ])("%s may change no files either", (_name, texts) => {
    expect(declared(texts as Record<string, string>)).toMatchObject({ checks: [], notChecked: [{ reason: expect.stringContaining("it changes files") }] });
  });

  it.each(["node --watch-path=. t.js", "jest --watchAll", "jest --watchAll=true", "vitest watch"])("`%s` would never end", (test) => {
    expect(declared({ "app/package.json": scripts({ test }) })).toMatchObject({ checks: [], notChecked: [{ id: "test@app" }] });
  });
  it.each<[string, string, string[], number]>([
    ["commands behind a semicolon that change files", "lint: ; prettier -w .\n", [], 1],
    ["commands behind a semicolon that only look", "lint: ; ruff format --check .\n", ["make-lint: make lint"], 0],
    ["a target that only npm would start before", "test: prepare\n\tnode --check app.js\nprepare:\n\ttrue\npretest:\n\tprettier -w .\n", ["make-test: make test"], 0],
  ])("a Makefile is read as Make reads it: %s", (_name, Makefile, runs, skipped) => {
    const found = declared({ Makefile });
    expect([commands(found), found.notChecked.length]).toEqual([runs, skipped]);
  });

  it("one that says it does not watch ends", () => {
    expect(declared({ "app/package.json": scripts({ test: "ng test --watch=false" }) }).checks).toHaveLength(1);
  });

});

it("Poetry names what it needs without quotes", () => {
  const pyproject = "[tool.poetry.group.dev.dependencies]\npytest = \"^8.3\"\n";
  expect(commands(declared({ "pyproject.toml": pyproject }, ["poetry.lock", "tests/test_a.py"]))).toEqual(["pytest: poetry run pytest -p no:cacheprovider"]);
});

describe("what a change does to the checks of its run", () => {
  const between = (start: Record<string, string>, now: Record<string, string>) => checksOfARun(declared(start), declared(now));

  it("is named also where the top only calls the package, and for what a script calls", () => {
    const top = { "package.json": scripts({ test: "npm test --workspaces" }) };
    const before = { ...top, "a/package.json": scripts({ test: "npm run test:unit", "test:unit": "vitest run", dev: "vite" }) };
    expect(between(before, { ...top, "a/package.json": scripts({ test: "npm run test:unit", "test:unit": "true", dev: "vite --host" }) }).notChecked)
      .toMatchObject([{ id: "test:unit@a-rewritten", folder: "a", reason: expect.stringContaining("from \"vitest run\" to \"true\"") }]);
    expect(between(before, { ...top, "a/package.json": scripts({ dev: "vite" }) }).notChecked.map(({ id }) => id)).toEqual(["test@a", "test:unit@a"]);
    expect(between(before, before).notChecked).toEqual([]);
  });

  const app = (entries: Record<string, string>) => ({ "app/package.json": scripts(entries) });
  const own = { "test:unit": "node --check index.js" };
  it.each<[string, Record<string, string>, Record<string, string>, string[], string[]]>([
    ["runs on beside a new one that took its place", app(own), app({ ...own, test: "node other.js" }), ["test@app: npm run test", "test@app-before: npm run test:unit"], []],
    ["is named when it went for another one", app(own), app({ test: "node other.js" }), ["test@app: npm run test"], ["test@app-replaced"]],
    ["runs on when a new one above covers it", app(own), { ...app(own), "package.json": scripts({ test: "node all.js" }) }, ["test: npm test", "test@app: npm run test:unit"], []],
    ["does not run when it repairs files by now", app({ lint: "eslint ." }), { ...app({ lint: "eslint . --fix" }), "package.json": scripts({ lint: "node all.js" }) },
      ["lint: npm run lint"], ["lint@app", "lint@app-rewritten"]],
  ])("a check of the start %s", (_name, start, now, runs, named) => {
    const { checks, notChecked } = between(start, now);
    expect([checks.map(({ id, command }) => id + ": " + command), notChecked.map(({ id }) => id)]).toEqual([runs, named]);
  });

  it("a script the project gets for the first time rewrites nothing", () => {
    expect(between({ "package.json": scripts({ test: "echo \"no test specified\"" }) }, { "package.json": scripts({ test: "vitest run" }) }).notChecked).toEqual([]);
  });

  it("only what the start had is excused by the start, and there its own command runs", async () => {
    const added = between({ "app/package.json": scripts({ dev: "vite" }) }, { "app/package.json": scripts({ dev: "vite", test: "vitest run" }) });
    const fresh = stage0(added, RED, RED);
    expect((await fresh.result).blockers).toEqual(["Stage-0 npm run test in app failed (exit 1): 2 failed"]);
    expect(fresh.onStart).not.toHaveBeenCalled();
    // What is missing on the machine is still no fault of a new test.
    expect(await stage0(added, { ...RED, exitCode: 127, stdoutSnippet: "sh: vitest: command not found" }).result).toMatchObject({ ok: true });

    const renamed = stage0(between({ "app/package.json": scripts({ "test:unit": "vitest run" }) }, { "app/package.json": scripts({ test: "vitest run" }) }), RED, OK);
    expect((await renamed.result).ok).toBe(false);
    expect(renamed.onStart).toHaveBeenCalledWith(expect.objectContaining({ argv: ["npm", "run", "test:unit"], folder: "app" }));
  });
});

describe("the edges of a check", () => {
  it("hides what looks like a password from everybody who only reads", async () => {
    const root = folderWith({
      ".orchestrator/checks.json": JSON.stringify({ checks: [{ name: "own", command: [process.execPath, "--password", "invented-1"] }, { name: "gone", command: ["no-such-tool", "--password", "invented-2"] }] }),
    });
    const found = await inspectProjectChecksOnHost({ workspacePath: root });
    expect(found.checks[0]!.argv).toContain("invented-1");
    expect(JSON.stringify(readinessOf(found))).not.toMatch(/invented-\d/);
    const { summary } = await stage0({ checks: found.checks as never }, { ...RED, stdoutSnippet: "login --password invented-3" }, RED).result;
    expect(summary).toContain("not-checked=own");
    expect(summary).not.toMatch(/invented-\d/);
  });

  it.skipIf(process.platform === "win32")("does not follow a link out of the project", async () => {
    const root = folderWith({ ".orchestrator/checks.json": own("luau", "game") });
    symlinkSync(folderWith({ "a.txt": "" }), path.join(root, "game"));
    expect(await inspectProjectChecksOnHost({ workspacePath: root })).toMatchObject({ checks: [], notChecked: [{ id: "luau@game", reason: expect.stringContaining("is a link") }] });
  });

  it("builds nothing where git would take it for work", async () => {
    const cargo = { "Cargo.toml": "[package]\n", "Cargo.lock": "" };
    const reasons = async (files: Record<string, string>) => (await inspectProjectChecksOnHost({ workspacePath: repository(files).root })).notChecked.map(({ reason }) => reason).join();
    expect(await reasons(cargo)).toMatch(/does not ignore|not installed/);
    expect(await reasons({ ...cargo, ".gitignore": "/target\n" })).not.toContain("does not ignore");
    const swift = { "Package.swift": "let package = Package(name: \"A\", targets: [.testTarget(name: \"ATests\")])\n" };
    expect(await reasons(swift)).toMatch(/builds into \.build\/, which git does not ignore|not installed/);
    expect(await reasons({ ...swift, ".gitignore": ".build/\n" })).not.toContain("does not ignore");
  });

  it("takes a program Make cannot start for no fault of the code, also without a start to compare with", async () => {
    const make = declared({ Makefile: "test:\n\t.venv/bin/python -m unittest\n" });
    const says = (stderrSnippet: string) => stage0(make, { ...RED, exitCode: 2, stderrSnippet }).result;
    expect(await says("make: .venv/bin/python: No such file or directory\nmake: *** [test] Error 1")).toMatchObject({ ok: true, summary: expect.stringContaining("not-checked=make-test") });
    expect((await says("FileNotFoundError: No such file or directory: 'prices.csv'\nmake: *** [test] Error 1")).ok).toBe(false);
  });

  it("counts the time on the starting code as well", async () => {
    // The four that run side by side take four minutes themselves; only with their runs on the starting code is it too long.
    const { result, calls } = stage0(THREE_FOLDERS, { ...RED, durationMs: 60_000 }, { ...RED, durationMs: 15 * 60_000 });
    expect((await result).summary).toMatch(/not-checked=go-test@web reason=.*took \d+ minutes/);
    expect(calls).toHaveLength(4);
  });
});
