import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeAgentsFile, findProjectRulesDrift, measureProjectRules, projectRulesNotice, verifiedCommitOf, verifiedMark } from "@/src/modules/pm-room";
import { inspectProjectRulesOnHost } from "@/src/modules/pm-room/server/host";
import { emptyRepository } from "./support/projects";
import { copyReady } from "./support/ready-copy";

let root: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const commit = (message: string) => {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "go-rules-"));
  copyReady(root, emptyRepository);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

describe("AGENTS.md compared with git", () => {
  it("names what the text still mentions although it is gone, and top folders it does not know", async () => {
    write("AGENTS.md", "Rates live in `src/rates.ts`. Start at src/main.ts. Old jobs: `src/jobs/`.\n");
    write("src/rates.ts", "a");
    write("src/main.ts", "b");
    write("src/jobs/nightly.ts", "c");
    write("src/quiet.ts", "d");
    commit("start");
    renameSync(path.join(root, "src/rates.ts"), path.join(root, "src/prices.ts"));
    rmSync(path.join(root, "src/jobs"), { recursive: true });
    rmSync(path.join(root, "src/quiet.ts"));
    write("deploy/run.sh", "e");
    write(".cache/x", "f");
    commit("move things");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root });
    expect(result).toMatchObject({ ok: true, exists: true, lineCount: 1, overLimit: false });
    expect(result.goneButNamed).toEqual(["src/jobs", "src/rates.ts"]);
    expect(result.newFolders).toEqual(["deploy"]);
  });

  it("starts at the commit named in the first line, not at the last edit of the file", async () => {
    write("src/old.ts", "a");
    const first = commit("start");
    rmSync(path.join(root, "src/old.ts"));
    write("src/new.ts", "b");
    commit("replace");
    write("AGENTS.md", verifiedMark("2026-12-22", first) + "\nOpen `src/old.ts` first.\n");
    commit("rules written later than they were checked");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root });
    expect(result.comparedWith).toBe(first);
    expect(result.goneButNamed).toEqual(["src/old.ts"]);
  });

  it("falls back to the last edit when git does not know the named commit", async () => {
    write("AGENTS.md", verifiedMark("2026-12-22", "0123456789abcdef") + "\nText.\n");
    const only = commit("start");
    expect(await inspectProjectRulesOnHost({ workspaceRoot: root })).toMatchObject({ ok: true, comparedWith: only });
  });

  it("measures a project in a folder of a larger repository by its own paths", async () => {
    write("site/AGENTS.md", "See `lib/a.ts`.\n");
    write("site/lib/a.ts", "a");
    write("other/keep.ts", "b");
    commit("start");
    rmSync(path.join(root, "site/lib/a.ts"));
    write("site/api/b.ts", "c");
    write("tools/x.ts", "d");
    commit("change");
    const result = await inspectProjectRulesOnHost({ workspaceRoot: path.join(root, "site") });
    expect(result.goneButNamed).toEqual(["lib/a.ts"]);
    expect(result.newFolders).toEqual(["api"]);
  });

  it("reports of one run only what that run changed, read from its commit and not from the folder", async () => {
    write("AGENTS.md", "See `src/old.ts` and `src/a.ts`.\n");
    write("src/old.ts", "a");
    write("src/a.ts", "b");
    commit("start");
    rmSync(path.join(root, "src/old.ts"));
    const before = commit("someone else removes a file");
    git("checkout", "-q", "-b", "run");
    rmSync(path.join(root, "src/a.ts"));
    write("jobs/x.ts", "c");
    const delivered = commit("the run");
    git("checkout", "-q", "-");
    write("AGENTS.md", "Edited by the owner meanwhile.\n");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: delivered.slice(0, 9) });
    expect(result).toMatchObject({ ok: true, exists: true, comparedWith: before, goneButNamed: ["src/a.ts"], newFolders: ["jobs"] });
    expect(projectRulesNotice(result)).toBe(
      "Offer the owner a correction of AGENTS.md and change it only after a yes: it names `src/a.ts`, now gone; it does not know the new `jobs`.");
  });

  it("compares the folder tree of the file with the folders below the top", async () => {
    write("AGENTS.md", [
      "```text", "src/", "├── modules/", "│   ├── orders/   # orders", "│   ├── billing/  # invoices", "│   └── mail/     # letters",
      "└── shared/", "tests/", "```", "| `src/main.ts` | start |", "",
    ].join("\n"));
    for (const module of ["orders", "billing", "mail"]) write(`src/modules/${module}/models/a.ts`, module);
    write("src/shared/log.ts", "a");
    write("src/main.ts", "b");
    write("tests/a.test.ts", "c");
    const before = commit("start");
    rmSync(path.join(root, "src/modules/mail"), { recursive: true });
    write("src/modules/stock/models/a.ts", "d");
    write("src/modules/orders/server/a.ts", "e");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: commit("the run") });
    // Not "orders/server": the file lists the modules, not what is in them.
    expect(result).toMatchObject({ ok: true, goneButNamed: ["src/modules/mail"], newFolders: ["src/modules/stock"] });
  });

  it("is not misled by a file that moved or by folders that share a name", async () => {
    write("AGENTS.md", ["src/", "├── orders/", "├── billing/", "└── server/  # locate.ts, web.ts", "tests/", ""].join("\n"));
    write("locate.ts", "a");
    for (const part of ["orders", "billing"]) { write(`src/${part}/a.ts`, part); write(`tests/${part}/a.test.ts`, part); }
    write("src/server/web.ts", "b");
    const before = commit("start");
    renameSync(path.join(root, "locate.ts"), path.join(root, "src/server/locate.ts"));
    write("tests/deploy/a.test.ts", "c");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: commit("the run") });
    expect(result).toMatchObject({ ok: true, goneButNamed: [], newFolders: [] });
  });

  it("does not take a folder named in passing for a map of its level", async () => {
    write("AGENTS.md", "Orders live in `src/modules/orders/`. The mail goes out at night.\n");
    for (const module of ["orders", "billing", "mail"]) write(`src/modules/${module}/a.ts`, module);
    const before = commit("start");
    rmSync(path.join(root, "src/modules/mail"), { recursive: true });
    write("src/modules/stock/a.ts", "d");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: commit("the run") });
    expect(result).toMatchObject({ ok: true, goneButNamed: [], newFolders: [] });
  });

  it("knows a path written with ./ in front", async () => {
    write("AGENTS.md", "Deploy with `./scripts/deploy.sh`, see [notes](./docs/x.md). Not ../scripts/old.sh.\n");
    write("docs/x.md", "a");
    const before = commit("start");
    rmSync(path.join(root, "docs/x.md"));
    write("scripts/deploy.sh", "b");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: commit("the run") });
    expect(result).toMatchObject({ ok: true, goneButNamed: ["docs/x.md"], newFolders: [] });
  });

  it("reads the text behind a link, not the name of the file it leads to", async () => {
    write("CLAUDE.md", "Jobs live in `jobs/`. Start at `src/a.ts`.\n");
    write("src/a.ts", "a");
    git("add", "-A");
    // Windows needs special rights for real links; git keeps them the same way everywhere.
    const target = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "CLAUDE.md", encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", "120000," + target + ",AGENTS.md");
    git("commit", "-q", "-m", "start");
    const before = git("rev-parse", "HEAD");
    git("rm", "-q", "src/a.ts");
    write("jobs/x.ts", "b");
    git("add", "jobs");
    git("commit", "-q", "-m", "the run");

    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: before, commit: git("rev-parse", "HEAD") });
    expect(result).toMatchObject({ ok: true, exists: true, goneButNamed: ["src/a.ts"], newFolders: [] });
  });

  it("says nothing after a run in a project without AGENTS.md", async () => {
    write("a.ts", "a");
    const first = commit("start");
    write("jobs/x.ts", "b");
    const result = await inspectProjectRulesOnHost({ workspaceRoot: root, since: first, commit: commit("more") });
    expect(result).toMatchObject({ ok: true, exists: false });
    expect(projectRulesNotice(result)).toBeNull();
  });

  it("says that there is no file, and says why a folder without git could not be compared", async () => {
    expect(await inspectProjectRulesOnHost({ workspaceRoot: root })).toMatchObject({ ok: true, exists: false });
    const plain = mkdtempSync(path.join(os.tmpdir(), "go-rules-plain-"));
    try {
      writeFileSync(path.join(plain, "AGENTS.md"), "Text.\n");
      const result = await inspectProjectRulesOnHost({ workspaceRoot: plain });
      expect(result).toMatchObject({ ok: false, exists: true, lineCount: 1 });
      expect(result.error).toContain("could not be compared with git");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("the text of AGENTS.md", () => {
  it("does not take a longer path or an ordinary word for a path that is gone", () => {
    const text = "Use src/rates.tsx and lib/src/rates.ts. The client pays.";
    expect(findProjectRulesDrift({ text, gonePaths: ["src/rates.ts", "client"], foldersThen: [], foldersNow: [] }).goneButNamed).toEqual([]);
  });

  it("does not take a word of a sentence for a top folder that is gone", () => {
    const gone = (text: string) => findProjectRulesDrift({
      text, gonePaths: ["client"], foldersThen: ["src", "tests", "docs", "client"], foldersNow: ["src", "tests", "docs"],
    }).goneButNamed;
    expect(gone("src/ code, tests/ checks, docs/ texts. The client pays.")).toEqual([]);
    expect(gone("src/ code, tests/ checks, docs/ texts, client/ the page.")).toEqual(["client"]);
  });

  it("has a limit of 150 lines and 12 KB", () => {
    expect(measureProjectRules("x\n".repeat(150)).overLimit).toBe(false);
    expect(measureProjectRules("x\n".repeat(151)).overLimit).toBe(true);
    expect(measureProjectRules("ж".repeat(6145)).overLimit).toBe(true);
  });

  const state = (overrides: object) => describeAgentsFile({
    ok: true, error: null, exists: true, lineCount: 40, byteCount: 3000, overLimit: false, comparedWith: "35c3f04",
    goneButNamed: [], newFolders: [], ...overrides,
  });

  it("is drafted for the owner when it is missing, and only corrected with a yes when it is there", () => {
    const missing = state({ exists: false, lineCount: 0, byteCount: 0 });
    expect(missing.state).toBe("missing");
    expect(missing.nextStep).toContain("write the file only after a yes");
    const order = ["Project Overview", "Tech Stack", "Project Structure", "Key Entry Points", "Commands", "Documentation", "AI Context Files", "Agent Rules"]
      .map((heading, index) => missing.nextStep.indexOf(`${index + 1}) ${heading}:`));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const old = state({ lineCount: 300, byteCount: 21000, overLimit: true, goneButNamed: ["src/a.ts"], newFolders: ["jobs"] });
    expect(old).toMatchObject({ state: "present", overLimit: true, goneButNamed: ["src/a.ts"], newFolders: ["jobs"] });
    expect(old.nextStep).toContain("do not rewrite it");
    expect(old.nextStep).toContain("300 lines and 21 KB");
    expect(old.nextStep).toContain("`src/a.ts`");
    expect(old.nextStep).toContain("Project Structure, Key Entry Points");
  });

  it("is not called missing when it could not be read", () => {
    expect(describeAgentsFile(null).state).toBe("unknown");
    expect(state({ ok: false, error: "EACCES", exists: false, lineCount: 0, byteCount: 0 }).state).toBe("unknown");
  });

  it("carries the commit it was compared with", () => {
    expect(verifiedCommitOf(verifiedMark("2026-12-22", "35c3f04") + "\n# Title\n")).toBe("35c3f04");
    expect(verifiedCommitOf("# Title\n")).toBeNull();
  });
});
