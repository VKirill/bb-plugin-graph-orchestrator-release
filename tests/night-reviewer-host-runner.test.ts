import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostContract } from "@/src/contracts/host";
import {
  createNightReviewerHostHandlers,
  projectNightReviewModelEnv,
  resolveNightReviewClaudeExecutable,
} from "@/src/modules/night-reviewer/server/host";

const fakeClaudePath = fileURLToPath(new URL("./fixtures/night-reviewer/fake-claude.mjs", import.meta.url));

interface FakeClaudeLogEntry {
  index: number;
  pid?: number;
  mode: string;
  argv: string[];
  cwd: string;
  cwdEntries: string[];
  stdin: string;
  systemPromptFile: string | null;
  systemPrompt: string | null;
  home: string | null;
  userProfile: string | null;
  secretKey: string | null;
}

interface NightReviewerHarness {
  root: string;
  home: string;
  userProfile: string;
  sequencePath: string;
  logPath: string;
  heartbeatPath: string;
  handlers: ReturnType<typeof createNightReviewerHostHandlers>;
  readLog: () => FakeClaudeLogEntry[];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function terminateHeartbeatProcess(heartbeatPath: string): void {
  if (!existsSync(heartbeatPath)) {
    return;
  }
  const [pidText, , timestampText] = readFileSync(heartbeatPath, "utf8").trim().split(":");
  const pid = Number(pidText);
  const timestamp = Number(timestampText);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(timestamp) || Date.now() - timestamp > 1000) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    void 0;
  }
}

function createHarness(entries: unknown[], nodeArgs: string[] = []): NightReviewerHarness {
  const root = mkdtempSync(join(tmpdir(), "night-reviewer-host-test-"));
  const home = join(root, "home");
  const userProfile = join(root, "user-profile");
  const sequencePath = join(root, "sequence.json");
  const logPath = join(root, "calls.jsonl");
  const heartbeatPath = join(root, "heartbeat.txt");
  writeFileSync(sequencePath, JSON.stringify(entries), "utf8");
  const handlers = createNightReviewerHostHandlers({
    executable: {
      command: process.execPath,
      argsPrefix: [...nodeArgs, fakeClaudePath],
    },
    env: {
      ...process.env,
      CLAUDE_FAKE_SEQUENCE_FILE: sequencePath,
      CLAUDE_FAKE_LOG_FILE: logPath,
      CLAUDE_FAKE_HEARTBEAT_FILE: heartbeatPath,
      FAKE_SECRET_KEY: "classified-secret",
      HOME: home,
      USERPROFILE: userProfile,
    },
  });
  cleanups.push(() => {
    terminateHeartbeatProcess(heartbeatPath);
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    home,
    userProfile,
    sequencePath,
    logPath,
    heartbeatPath,
    handlers,
    readLog: () => {
      if (!existsSync(logPath)) {
        return [];
      }
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as FakeClaudeLogEntry);
    },
  };
}

function baseInput(timeoutMs = 10000) {
  return {
    model: "claude-haiku-5-5",
    systemPrompt: "System instructions for the night reviewer.",
    userText: "Untrusted run evidence that must stay on stdin.",
    timeoutMs,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function blockEventLoopUntil(deadline: number): void {
  const view = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return;
    }
    Atomics.wait(view, 0, 0, remainingMs);
  }
}

function blockAfterFirstSigterm(durationMs: number): () => void {
  const originalKill = ChildProcess.prototype.kill;
  let blocked = false;
  const spy = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
    this: ChildProcess,
    signal?: NodeJS.Signals | number,
  ): boolean {
    const sent = originalKill.call(this, signal);
    if (!blocked && signal === "SIGTERM") {
      blocked = true;
      blockEventLoopUntil(Date.now() + durationMs);
    }
    return sent;
  });
  return () => {
    spy.mockRestore();
  };
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

// Holds back the runner's deadline timer until the child is ready, so a loaded machine
// cannot reach the deadline before the child has installed its SIGTERM handler.
function holdDeadlineUntil(deadlineMs: number, isReady: () => boolean): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    delayMs?: number,
  ) => {
    if (delayMs !== deadlineMs) {
      return realSetTimeout(callback, delayMs);
    }
    const fireWhenReady = (): void => {
      if (isReady()) {
        callback();
      } else {
        realSetTimeout(fireWhenReady, 10);
      }
    };
    return realSetTimeout(fireWhenReady, delayMs);
  }) as typeof setTimeout);
  return () => {
    spy.mockRestore();
  };
}

async function waitForHeartbeat(heartbeatPath: string, waitMs = 1000): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (existsSync(heartbeatPath) && readFileSync(heartbeatPath, "utf8").trim().length > 0) {
      return;
    }
    await sleep(10);
  }
  throw new Error("fake Claude did not start its SIGTERM-resistant heartbeat");
}

async function expectHeartbeatStopped(heartbeatPath: string): Promise<void> {
  expect(existsSync(heartbeatPath)).toBe(true);
  const first = readFileSync(heartbeatPath, "utf8");
  await sleep(150);
  expect(readFileSync(heartbeatPath, "utf8")).toBe(first);
}

describe("night reviewer host runner", () => {
  it("registers the night reviewer endpoints in the host contract", () => {
    expect(hostContract).toHaveProperty("runNightReviewModel");
    expect(hostContract).toHaveProperty("probeNightReviewModel");
  });

  it("runs one tool-less Claude CLI call with prompt file, stdin input, empty cwd, and typed usage", async () => {
    const harness = createHarness([{ mode: "ok", payload: { answer: "yes", nested: { value: 1 } } }]);
    const input = baseInput();

    const result = await harness.handlers.runNightReviewModel(input);

    expect(result).toMatchObject({
      ok: true,
      json: { answer: "yes", nested: { value: 1 } },
      tokensIn: 16,
      tokensOut: 7,
    });
    if (!result.ok) {
      throw new Error(`expected success, got ${result.code}: ${result.message}`);
    }
    expect(result.ms).toBeGreaterThanOrEqual(0);

    const log = harness.readLog();
    expect(log).toHaveLength(1);
    const call = log[0] as FakeClaudeLogEntry;
    expect(call.stdin).toBe(input.userText);
    expect(call.systemPrompt).toBe(input.systemPrompt);
    expect(call.argv[0]).toBe("-p");
    expect(call.argv).not.toContain(input.systemPrompt);
    expect(call.argv).not.toContain(input.userText);
    expect(call.argv[call.argv.indexOf("--model") + 1]).toBe(input.model);
    expect(call.argv[call.argv.indexOf("--output-format") + 1]).toBe("json");
    expect(call.argv[call.argv.indexOf("--tools") + 1]).toBe("");
    expect(call.argv).toContain("--strict-mcp-config");
    expect(call.argv[call.argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(call.systemPromptFile).not.toBeNull();
    expect(dirname(call.systemPromptFile as string)).not.toBe(call.cwd);
    expect(call.cwdEntries).toEqual([]);
    expect(existsSync(call.cwd)).toBe(false);
    expect(existsSync(dirname(call.systemPromptFile as string))).toBe(false);
    expect(call.home).toBe(harness.home);
    expect(call.userProfile).toBe(harness.userProfile);
    expect(call.secretKey).toBeNull();
  });

  it("advances the fake response sequence and appends one log row per model call", async () => {
    const harness = createHarness([
      { mode: "malformed" },
      { mode: "ok", payload: { second: true } },
    ]);

    const first = await harness.handlers.runNightReviewModel(baseInput());
    const second = await harness.handlers.runNightReviewModel(baseInput());

    expect(first).toMatchObject({ ok: false, code: "malformed" });
    expect(second).toMatchObject({ ok: true, json: { second: true } });
    const log = harness.readLog();
    expect(log).toHaveLength(2);
    expect(log.map((entry) => entry.index)).toEqual([0, 1]);
    expect(log.map((entry) => entry.mode)).toEqual(["malformed", "ok"]);
  });

  it("maps non-JSON stdout to malformed without throwing", async () => {
    const harness = createHarness([{ mode: "malformed" }]);

    const result = await harness.handlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "malformed" });
    expect(result.ok).toBe(false);
  });

  it("extracts a JSON object embedded in the result text", async () => {
    const harness = createHarness([
      { mode: "ok", result: "prefix {\"answer\":42} suffix" },
      { mode: "ok", result: "```json\n{\"answer\":43}\n```" },
    ]);

    const proseWrapped = await harness.handlers.runNightReviewModel(baseInput());
    const fenced = await harness.handlers.runNightReviewModel(baseInput());

    expect(proseWrapped).toMatchObject({ ok: true, json: { answer: 42 } });
    expect(fenced).toMatchObject({ ok: true, json: { answer: 43 } });
  });

  it("rejects truncated or array-wrapped JSON inside a valid CLI envelope as malformed", async () => {
    const harness = createHarness([
      { mode: "ok", result: '[{"lessons":[],"skipped":[]},' },
      { mode: "ok", result: '[{"lessons":[],"skipped":[]}]' },
      { mode: "ok", result: '{"lessons":[],"skipped":[]},' },
      { mode: "ok", result: '```json\n{"lessons":[],"skipped":[]},' },
      { mode: "ok", result: '{"lessons":[],"skipped":[]} {"partial":' },
    ]);

    for (let index = 0; index < 5; index += 1) {
      const result = await harness.handlers.runNightReviewModel(baseInput());
      expect(result).toMatchObject({ ok: false, code: "malformed" });
    }
  });

  it("maps a result without a JSON object to malformed without throwing", async () => {
    const harness = createHarness([{ mode: "ok", result: "the model answered without JSON" }]);

    const result = await harness.handlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "malformed" });
  });

  it("maps an is_error envelope to model_error and bounds and redacts the message", async () => {
    const token = "sk-ant-secret-value-123456789";
    const longMessage = `model failed with token ${token} ${"x".repeat(1000)}`;
    const harness = createHarness([{ mode: "error", message: longMessage }]);

    const result = await harness.handlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "model_error" });
    if (result.ok) {
      throw new Error("expected model_error");
    }
    expect(result.message).not.toContain(token);
    expect(result.message.length).toBeLessThanOrEqual(500);
  });

  it("maps a non-zero exit without a JSON envelope to model_error", async () => {
    const harness = createHarness([{ mode: "malformed", exitCode: 17, stderr: "cli exploded" }]);

    const result = await harness.handlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "model_error" });
    if (result.ok) {
      throw new Error("expected model_error");
    }
    expect(result.message).toContain("cli exploded");
  });

  it("maps an authentication failure to not_logged_in", async () => {
    const harness = createHarness([{ mode: "not_logged_in" }]);

    const result = await harness.handlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "not_logged_in" });
  });

  it("kills a slow child at the per-call timeout", async () => {
    const harness = createHarness([{ mode: "slow", delayMs: 10000 }]);
    const restoreTimer = holdDeadlineUntil(150, () => harness.readLog().length === 1);

    try {
      const result = await harness.handlers.runNightReviewModel(baseInput(150));

      expect(result).toMatchObject({ ok: false, code: "timeout" });
      expect(harness.readLog()).toHaveLength(1);
    } finally {
      restoreTimer();
    }
  });

  it("settles a timeout even when the child ignores SIGTERM", async () => {
    // The slow start stands in for a loaded machine: it is longer than the deadline.
    const harness = createHarness(
      [{ mode: "term-resistant" }],
      ["--import", "data:text/javascript,await new Promise((r) => setTimeout(r, 300));"],
    );
    const restoreTimer = holdDeadlineUntil(100, () => existsSync(harness.heartbeatPath));

    try {
      const pending = harness.handlers.runNightReviewModel(baseInput(100));
      await waitForHeartbeat(harness.heartbeatPath, 10000);
      const result = await settleWithin(pending, 2000);

      if (result === null) {
        throw new Error("timeout call did not settle within the bounded kill window");
      }
      expect(result).toMatchObject({ ok: false, code: "timeout" });
      await expectHeartbeatStopped(harness.heartbeatPath);
    } finally {
      restoreTimer();
    }
  });

  it("settles an abort even when the child ignores SIGTERM", async () => {
    const harness = createHarness([{ mode: "term-resistant" }]);
    const controller = new AbortController();

    const pending = harness.handlers.runNightReviewModel(baseInput(), { signal: controller.signal });
    await waitForHeartbeat(harness.heartbeatPath);
    controller.abort();
    const result = await settleWithin(pending, 2000);

    if (result === null) {
      throw new Error("aborted call did not settle within the bounded kill window");
    }
    expect(result).toMatchObject({ ok: false, code: "model_error" });
    if (result.ok) {
      throw new Error("expected an aborted call error");
    }
    expect(result.message).toContain("aborted");
    await expectHeartbeatStopped(harness.heartbeatPath);
  });

  it("settles output overflow even when the child ignores SIGTERM", async () => {
    const harness = createHarness([{ mode: "term-resistant", stdoutBytes: 512 * 1024 + 1024 }]);

    const result = await settleWithin(harness.handlers.runNightReviewModel(baseInput()), 2000);

    if (result === null) {
      throw new Error("overflowing call did not settle within the bounded kill window");
    }
    expect(result).toMatchObject({ ok: false, code: "malformed" });
    await expectHeartbeatStopped(harness.heartbeatPath);
  });

  it("keeps abort classification when the deadline passes during SIGKILL escalation", async () => {
    const harness = createHarness([{ mode: "term-resistant" }]);
    const controller = new AbortController();
    const timeoutMs = 1200;

    const pending = harness.handlers.runNightReviewModel(baseInput(timeoutMs), { signal: controller.signal });
    await waitForHeartbeat(harness.heartbeatPath);
    controller.abort();
    blockEventLoopUntil(Date.now() + timeoutMs + 200);
    const result = await settleWithin(pending, 3000);

    if (result === null) {
      throw new Error("aborted call did not settle within the bounded kill window");
    }
    expect(result).toMatchObject({ ok: false, code: "model_error" });
    if (result.ok) {
      throw new Error("expected an aborted call error");
    }
    expect(result.message).toContain("aborted");
    await expectHeartbeatStopped(harness.heartbeatPath);
  });

  it("keeps overflow classification when the deadline passes during SIGKILL escalation", async () => {
    const harness = createHarness([{
      mode: "term-resistant",
      stdoutBytes: 512 * 1024 + 1024,
    }]);
    const timeoutMs = 1200;
    const restoreKill = blockAfterFirstSigterm(timeoutMs + 200);

    try {
      const result = await settleWithin(harness.handlers.runNightReviewModel(baseInput(timeoutMs)), 3500);

      if (result === null) {
        throw new Error("overflowing call did not settle within the bounded kill window");
      }
      expect(result).toMatchObject({ ok: false, code: "malformed" });
      await expectHeartbeatStopped(harness.heartbeatPath);
    } finally {
      restoreKill();
    }
  });

  it("maps a missing injected executable to not_installed", async () => {
    const harness = createHarness([{ mode: "ok" }]);
    const missingHandlers = createNightReviewerHostHandlers({
      executable: { command: join(harness.root, "missing", "claude") },
      env: process.env,
    });

    const result = await missingHandlers.runNightReviewModel(baseInput());

    expect(result).toMatchObject({ ok: false, code: "not_installed" });
    expect(harness.readLog()).toHaveLength(0);
  });

  it("keeps home and Claude auth environment while dropping unrelated secret keys", () => {
    expect(projectNightReviewModelEnv({
      HOME: "/home/example",
      USERPROFILE: "C:\\Users\\example",
      PATH: "/safe/bin",
      ANTHROPIC_API_KEY: "claude-auth-material",
      OPENAI_API_KEY: "unrelated-secret",
      FAKE_SECRET_KEY: "unrelated-secret",
    })).toEqual({
      HOME: "/home/example",
      USERPROFILE: "C:\\Users\\example",
      PATH: "/safe/bin",
      ANTHROPIC_API_KEY: "claude-auth-material",
    });
  });

  it.skipIf(process.platform !== "win32")("unwraps an npm claude.cmd shim to its native exe on Windows", () => {
    const harness = createHarness([{ mode: "ok" }]);
    const binDir = join(harness.root, "bin");
    const packageBinDir = join(binDir, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(packageBinDir, { recursive: true });
    const exePath = join(packageBinDir, "claude.exe");
    writeFileSync(exePath, Buffer.from([0x4d, 0x5a]));
    writeFileSync(
      join(binDir, "claude.cmd"),
      "@echo off\r\n\"%~dp0node_modules\\\\@anthropic-ai\\\\claude-code\\\\bin\\\\claude.exe\" %*\r\n",
      "utf8",
    );

    expect(resolveNightReviewClaudeExecutable({ PATH: binDir }, "win32")).toBe(exePath);
  });

  it("probe succeeds through the same typed runner", async () => {
    const harness = createHarness([{ mode: "ok", payload: { ok: true } }]);

    const result = await harness.handlers.probeNightReviewModel({
      model: "claude-haiku-5-5",
      timeoutMs: 10000,
    });

    expect(result).toMatchObject({ ok: true });
    expect(harness.readLog()).toHaveLength(1);
  });

  it("probe reports a broken CLI login", async () => {
    const harness = createHarness([{ mode: "not_logged_in" }]);

    const result = await harness.handlers.probeNightReviewModel({
      model: "claude-haiku-5-5",
      timeoutMs: 10000,
    });

    expect(result).toMatchObject({ ok: false, code: "not_logged_in" });
  });
});
