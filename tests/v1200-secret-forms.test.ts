import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { matchSecretLeakRules } from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { redactForOutside, redactSecrets } from "@/src/shared/redaction";

// Put together here, so that no search for keys stops at this file.
const INVENTED = {
  telegram: "123456789:" + "AA" + "b1_C".repeat(8) + "x", github: "github_" + "pat_" + "a1B2".repeat(20), stripe: "sk_" + "live_" + "a1B2".repeat(6),
  aws: "AK" + "IA" + "ABCDEFGHIJKLMNOP", ghp: "gh" + "p_" + "a1B2".repeat(9), openai: "sk-" + "proj-" + "a1B2".repeat(9),
};

describe("one list of forms for commits and for texts", () => {
  it.each(Object.entries(INVENTED))("knows the form of %s in both", (_name, key) => {
    for (const line of ["const key = '" + key + "';", "https://api.example.invalid/bot" + key + "/getMe"]) {
      if (line.startsWith("https") && key !== INVENTED.telegram) continue;
      expect(matchSecretLeakRules(line)).toHaveLength(1);
      expect(redactSecrets(line)).not.toContain(key);
      expect(redactForOutside(line)).not.toContain(key);
    }
  });

  it.each([
    "TELEGRAM_BOT_TOKEN=123456789:your-token-here", "at 12:30:45 and 1234567890:12", "sk_test_" + "a1B2".repeat(6), "password: invented1",
    "postgres://user:invented@localhost/db", "AI" + "za" + "a1B2".repeat(9), "github_pat_<your token>",
  ])("stops no commit for `%s`", (line) => {
    expect(matchSecretLeakRules(line)).toEqual([]);
  });
});

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });
function temporary(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(folder);
  return folder;
}
const git = (root: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
function put(root: string, file: string, text = "A=1\n"): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}
function repository(...files: string[]): string {
  const root = temporary();
  git(root, "init", "-q");
  for (const file of ["readme.md", ...files]) put(root, file);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "start");
  return root;
}

describe("a private environment file", () => {
  async function scan(root: string, input: { target: "worktree" } | { target: "commit-range"; commitRange: string } | { target: "unpushed-commits"; commit: string }) {
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: temporary() });
    try {
      const { findings, scanErrors } = await createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true })
        .scanAddedSecrets({ workspaceRoot: root, hasHead: true, timeoutMs: 20_000, ...input }, { hostId: "local", timeoutMs: 25_000 });
      expect(scanErrors).toEqual([]);
      return [...new Set(findings.map(({ file, rule }) => file + ": " + rule))].sort();
    } finally {
      await host.harness.lifecycle.dispose();
    }
  }
  const RULE = ": private environment file, keep it out of git";

  it("is refused by its name while it is only new, staged, committed or about to be sent", async () => {
    const root = repository(".env.example");
    const start = git(root, "rev-parse", "HEAD");
    for (const file of [".env", "apps/web/.env.production", ".env.sample", "deploy/.env.production.example", "src/env.ts"]) put(root, file);
    const both = [".env" + RULE, "apps/web/.env.production" + RULE];
    expect(await scan(root, { target: "worktree" })).toEqual(both);
    git(root, "add", "-A");
    expect(await scan(root, { target: "worktree" })).toEqual(both);
    git(root, "commit", "-qm", "work");
    const commit = git(root, "rev-parse", "HEAD");
    expect(await scan(root, { target: "commit-range", commitRange: start + ".." + commit })).toEqual(both);
    expect(await scan(root, { target: "unpushed-commits", commit })).toEqual(both);
  });

  it("stays the owner's decision when git has it already, also when it moves or goes", async () => {
    const root = repository(".env", "old/.env.local");
    put(root, ".env", "A=2\n");
    git(root, "mv", "old/.env.local", ".env.local");
    expect(await scan(root, { target: "worktree" })).toEqual([]);
    git(root, "rm", "-qf", ".env");
    git(root, "commit", "-qm", "clean");
    expect(await scan(root, { target: "commit-range", commitRange: "HEAD~1..HEAD".replace(/HEAD~?1?/g, (ref) => git(root, "rev-parse", ref)) })).toEqual([]);
  });

  it("is found under a name git had for an example", async () => {
    const root = repository("config/.env.example");
    git(root, "mv", "config/.env.example", ".env");
    expect(await scan(root, { target: "worktree" })).toEqual([".env" + RULE]);
  });

  it("does not enter a run together with the open changes of the owner", async () => {
    const root = repository();
    put(root, ".env");
    put(root, "new.txt");
    const copy = await createRunWorkspaceOnHost({ sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "include" }, { worktreesRoot: temporary() });
    expect(copy).toMatchObject({ ok: true, snapshotFileCount: 1, leftOut: [".env (a private environment file)"] });
  });
});
