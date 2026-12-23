import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inspectProjectChecksOnHost, programOf, runZeroLeakWorkerOnHost, startOf } from "@/src/modules/execution-pool/server/host";

describe("the start of a command", () => {
  it("runs a script of the project on every system", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "go-"));
    try {
      writeFileSync(path.join(workspaceRoot, "package.json"), JSON.stringify({ name: "shop", scripts: { "test:unit": "node -e \"console.log('ran', 6 * 7)\"" } }));
      const result = await runZeroLeakWorkerOnHost({ workspaceRoot, argv: ["npm", "run", "test:unit"], timeoutMs: 60_000 });
      expect(result).toMatchObject({ launched: true, exitCode: 0 });
      expect(result.stdoutSnippet).toContain("ran 42");
      expect(await runZeroLeakWorkerOnHost({ workspaceRoot, argv: ["npm", "run", "missing"], timeoutMs: 60_000 })).toMatchObject({ launched: true, exitCode: 1 });
      expect((await runZeroLeakWorkerOnHost({ workspaceRoot, argv: ["no-such-tool"], timeoutMs: 10_000 })).launched).toBe(false);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 90_000);

  it("goes through cmd.exe only for the files only cmd.exe starts, and nothing in it becomes a second command", () => {
    const files = new Set(["C:\\node\\npm.CMD", "C:\\git\\git.EXE", "C:\\shop\\vendor\\bin\\phpunit.BAT"]);
    const machine = { platform: "win32" as const, env: { PATH: "C:\\git;C:\\node", PATHEXT: ".EXE;.BAT;.CMD", COMSPEC: "C:\\cmd.exe" }, isFile: (file: string) => files.has(file) };
    expect(startOf("git", ["status"], "C:\\shop", machine)).toEqual({ command: "git", args: ["status"], windowsVerbatimArguments: false });
    expect(startOf("cargo", ["test"], "C:\\shop", machine).command).toBe("cargo");
    expect(startOf("npm", ["run", "a & del b"], "C:\\shop", machine)).toEqual({
      command: "C:\\cmd.exe", args: ["/d", "/s", "/c", '"C:\\node\\npm.CMD ^"run^" ^"a^ ^&^ del^ b^""'], windowsVerbatimArguments: true,
    });
    expect(startOf("vendor/bin/phpunit", [], "C:\\shop", machine).args[3]).toBe('"C:\\shop\\vendor\\bin\\phpunit.BAT"');
    expect(startOf("npm", ["test"], "/shop", { ...machine, platform: "linux" }).command).toBe("npm");
  });
});

describe("whether a program is there", () => {
  const files = new Set(["C:\\node\\npm.CMD", "C:\\py\\python3.13.EXE"]);
  const windows = { platform: "win32" as const, env: { Path: "C:\\node;C:\\py", PATHEXT: ".EXE;.CMD" }, isFile: (file: string) => files.has(file) };

  it("is asked in the place that starts it", () => {
    expect(programOf("npm", "C:\\shop", windows)).toBe("C:\\node\\npm.CMD");
    // The point in a version is no ending.
    expect(programOf("python3.13", "C:\\shop", windows)).toBe("C:\\py\\python3.13.EXE");
    expect(programOf("make", "C:\\shop", windows)).toBeUndefined();
    const linux = { platform: "linux" as const, env: { PATH: "/bin:/usr/bin" }, isFile: (file: string) => file === "/usr/bin/make" || file === "/shop/b/check" };
    // A folder of PATH that has no beginning is meant from where the command runs.
    const local = { ...linux, env: { PATH: "node_modules/.bin:/bin" }, isFile: (file: string) => file === "/shop/node_modules/.bin/tool" };
    expect([programOf("tool", "/shop", local), programOf("tool", "/other", local)]).toEqual(["/shop/node_modules/.bin/tool", undefined]);
    expect([programOf("make", "/shop", linux), programOf("./check", "/shop/b", linux), programOf("./check", "/shop/a", linux)]).toEqual(["/usr/bin/make", "/shop/b/check", undefined]);
  });

  it("is asked for each folder: one that lacks it takes it from no other", async () => {
    const workspacePath = mkdtempSync(path.join(os.tmpdir(), "go-"));
    try {
      const name = process.platform === "win32" ? "check.exe" : "check";
      for (const folder of ["a", "b", ".orchestrator"]) mkdirSync(path.join(workspacePath, folder));
      copyFileSync(process.execPath, path.join(workspacePath, "b", name));
      chmodSync(path.join(workspacePath, "b", name), 0o755);
      writeFileSync(path.join(workspacePath, ".orchestrator/checks.json"), JSON.stringify({ checks: ["a", "b"].map((folder) => ({ name: folder, folder, command: ["./" + name] })) }));
      const { checks, notChecked } = await inspectProjectChecksOnHost({ workspacePath });
      expect([checks.map(({ id }) => id), notChecked.map(({ id }) => id)]).toEqual([["b@b"], ["a@a"]]);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
