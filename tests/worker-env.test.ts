import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { ORCH_WORKER_GATEWAY_ENV_PREFIX, projectZeroLeakEnv, ZERO_LEAK_ENV_ALLOWLIST } from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo } from "@/src/modules/execution-pool/server";

const GATEWAY_URL_KEY = "ORCH_WORKER_GATEWAY_URL";

describe("zero-leak environment projection", () => {
  it("defines exactly the 12 approved base environment variables", () => {
    expect(ZERO_LEAK_ENV_ALLOWLIST).toHaveLength(12);
    expect([...ZERO_LEAK_ENV_ALLOWLIST]).toEqual([
      "PATH",
      "HOME",
      "USER",
      "SHELL",
      "LANG",
      "LC_ALL",
      "TZ",
      "TMPDIR",
      "TERM",
      "NODE_ENV",
      "CI",
      "GIT_TERMINAL_PROMPT",
    ]);
  });

  it("preserves only whitelisted base variables and strips ambient secrets", () => {
    const result = projectZeroLeakEnv({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/worker",
      USER: "worker",
      SHELL: "/bin/zsh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      TERM: "xterm-256color",
      NODE_ENV: "test",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
      OPENAI_API_KEY: "must-not-leak",
      ANTHROPIC_API_KEY: "must-not-leak",
      GITHUB_TOKEN: "must-not-leak",
      AWS_SECRET_ACCESS_KEY: "must-not-leak",
      RANDOM_AMBIENT_VALUE: "must-not-leak",
    });

    expect(result.env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/worker",
      USER: "worker",
      SHELL: "/bin/zsh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      TERM: "xterm-256color",
      NODE_ENV: "test",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(result.strippedKeys).toEqual([
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "OPENAI_API_KEY",
      "RANDOM_AMBIENT_VALUE",
    ]);
    expect(result.exposedKeys).toEqual([
      "CI",
      "GIT_TERMINAL_PROMPT",
      "HOME",
      "LANG",
      "LC_ALL",
      "NODE_ENV",
      "PATH",
      "SHELL",
      "TERM",
      "TMPDIR",
      "TZ",
      "USER",
    ]);
  });

  it("allows only scoped worker gateway extras and never lets overrides replace base allowlist values", () => {
    const gatewayKey = ORCH_WORKER_GATEWAY_ENV_PREFIX + "API_KEY";
    const gatewayUrlKey = ORCH_WORKER_GATEWAY_ENV_PREFIX + "URL";
    const result = projectZeroLeakEnv({ PATH: "/safe/base-path" }, {
      [gatewayKey]: "scoped-gateway-credential-reference",
      [gatewayUrlKey]: "https://gateway.invalid",
      PATH: "/attacker-controlled-path",
      NODE_OPTIONS: "--require ./evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      CUSTOM_API_KEY: "must-not-leak",
      CUSTOM_NONSECRET_VALUE: "must-not-leak",
    });

    expect(ORCH_WORKER_GATEWAY_ENV_PREFIX).toBe("ORCH_WORKER_GATEWAY_");
    expect(result.env).toEqual({
      PATH: "/safe/base-path",
      [gatewayKey]: "scoped-gateway-credential-reference",
      [gatewayUrlKey]: "https://gateway.invalid",
    });
    expect(result.strippedKeys).toEqual([
      "CUSTOM_API_KEY",
      "CUSTOM_NONSECRET_VALUE",
      "DYLD_INSERT_LIBRARIES",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "PATH",
    ]);
    expect(result.exposedKeys).toEqual([gatewayKey, gatewayUrlKey, "PATH"]);
  });
});

describe("a command of a run", () => {
  it("runs a Zero-Leak child through process.execPath with only the 12 allowlisted variables plus the safe gateway variable", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-worker-env-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator" });
    const machine = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
    const managedKeys = [
      ...ZERO_LEAK_ENV_ALLOWLIST,
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
    ];
    const originalValues = new Map<string, string | undefined>(
      managedKeys.map(key => [key, process.env[key]]),
    );
    const restoreEnvironment = () => {
      for (const key of managedKeys) {
        const value = originalValues.get(key);
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    };

    try {
      process.env.PATH = process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin";
      process.env.HOME = workspaceRoot;
      process.env.USER = "zero-leak-test";
      process.env.SHELL = process.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";
      process.env.LANG = "C.UTF-8";
      process.env.LC_ALL = "C.UTF-8";
      process.env.TZ = "UTC";
      process.env.TMPDIR = workspaceRoot;
      process.env.TERM = "xterm-256color";
      process.env.NODE_ENV = "test";
      process.env.CI = "true";
      process.env.GIT_TERMINAL_PROMPT = "0";
      process.env.OPENAI_API_KEY = "openai-secret";
      process.env.ANTHROPIC_API_KEY = "anthropic-secret";
      process.env.GITHUB_TOKEN = "github-secret";
      process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";

      const output = await machine.runZeroLeakWorker({
        workspaceRoot,
        argv: [process.execPath, "-e", "delete process.env.__CF_USER_TEXT_ENCODING;process.stdout.write(JSON.stringify(process.env))"],
        timeoutMs: 10000,
        extraSafeEnv: {
          [GATEWAY_URL_KEY]: "https://worker-gateway.invalid",
          FAKE_SECRET_KEY: "must-not-leak",
        },
      }, { hostId: "local" });

      expect(output).toMatchObject({
        launched: true,
        exitCode: 0,
        timedOut: false,
      });
      const childEnv = JSON.parse(output.stdoutSnippet) as Record<string, string>;
      expect(childEnv.OPENAI_API_KEY).toBeUndefined();
      expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(childEnv.GITHUB_TOKEN).toBeUndefined();
      expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(childEnv.FAKE_SECRET_KEY).toBeUndefined();
      expect(childEnv[GATEWAY_URL_KEY]).toBe("https://worker-gateway.invalid");
      const expectedExposedKeys = [...ZERO_LEAK_ENV_ALLOWLIST, GATEWAY_URL_KEY].sort();
      const win32OsInjectedEnvKeys = new Set([
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "PATHEXT",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERDOMAIN",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
      ]);
      const observedKeys = Object.keys(childEnv)
        .filter(key => process.platform !== "win32" || !win32OsInjectedEnvKeys.has(key.toUpperCase()))
        .sort();
      expect(observedKeys).toEqual(expectedExposedKeys);
      expect(output.exposedEnvKeys).toEqual(expectedExposedKeys);

      const currentProcess = await machine.probeWorkerProcess({
        pid: process.pid,
      }, { hostId: "local" });
      expect(currentProcess).toEqual({ pid: process.pid, alive: true });
      const missingProcess = await machine.probeWorkerProcess({
        pid: 999999,
      }, { hostId: "local" });
      expect(missingProcess).toEqual({ pid: 999999, alive: false });
    } finally {
      restoreEnvironment();
      await host.harness.lifecycle.dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
